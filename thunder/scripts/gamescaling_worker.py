"""Clean-room 30 Hz local RTX 5060 worker for THUSI-Lab/GameScaling-0.8B-S3.

Persistent NDJSON stdio daemon:
- Loads THUSI-Lab/GameScaling-0.8B-S3 (Qwen3.5-0.8B bf16, ~2.2 GB VRAM) on cuda:0
- Runs closed-loop 30 Hz (6 x 33ms steps per 200ms chunk) keyboard + relative mouse control via Win32 SendInput
- Keeps key/mouse holds continuous across chunk boundaries and aborts immediately on physical Escape.
"""

from __future__ import annotations

import base64
import ctypes
import ctypes.wintypes as wt
import io
import json
import os
import re
import sys
import time
import traceback
from collections import deque
from typing import Any

import torch
from PIL import Image, ImageGrab
from transformers import AutoModelForImageTextToText, AutoProcessor, StoppingCriteria, StoppingCriteriaList

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

user32 = ctypes.windll.user32

MODEL_ID = os.environ.get("GAMESCALING_MODEL", "THUSI-Lab/GameScaling-0.8B-S3")
DEVICE = os.environ.get("GAMESCALING_DEVICE", "cuda:0")
NO_OP_ACTION = "<|action_start|>0 0 0 ; ; ; ; ; ; <|action_end|>"

# Win32 SendInput structs
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_SCANCODE = 0x0008

ULONG_PTR = ctypes.c_uint64 if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_uint32


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wt.LONG),
        ("dy", wt.LONG),
        ("mouseData", wt.DWORD),
        ("dwFlags", wt.DWORD),
        ("time", wt.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wt.WORD),
        ("wScan", wt.WORD),
        ("dwFlags", wt.DWORD),
        ("time", wt.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wt.DWORD), ("wParamL", wt.WORD), ("wParamH", wt.WORD)]


class INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wt.DWORD), ("u", INPUT_UNION)]


# GameScaling 74-token vocabulary -> Win32 VK codes (mouse tokens handled separately)
TOKEN_TO_VK: dict[str, int] = {
    **{chr(c): c for c in range(ord("A"), ord("Z") + 1)},
    "zero": 0x30, "one": 0x31, "two": 0x32, "three": 0x33, "four": 0x34,
    "five": 0x35, "six": 0x36, "seven": 0x37, "eight": 0x38, "nine": 0x39,
    "One": 0x70, "Two": 0x71, "Three": 0x72, "Four": 0x73, "Five": 0x74, "Six": 0x75,
    "Seven": 0x76, "Eight": 0x77, "Nine": 0x78, "Ten": 0x79, "Eleven": 0x7A, "Twelve": 0x7B,
    "Up": 0x26, "Down": 0x28, "Left": 0x25, "Right": 0x27,
    "Shift": 0x10, "Ctrl": 0x11, "Alt": 0x12, "Tab": 0x09, "Caps": 0x14,
    "Space": 0x20, "Enter": 0x0D, "Back": 0x08, "Delete": 0x2E,
    "Insert": 0x2D, "Home": 0x24, "End": 0x23, "Pause": 0x13,
    "Equal": 0xBB, "Minus": 0xBD, "Period": 0xBE, "Slash": 0xBF, "Quote": 0xDE,
}
EXTENDED_VKS = {0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x24, 0x23}
MOUSE_TOKENS = {
    "LB": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    "RB": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
    "MB": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
}


def send_key(vk: int, up: bool) -> None:
    scan = user32.MapVirtualKeyW(vk, 0)
    flags = KEYEVENTF_SCANCODE | (KEYEVENTF_KEYUP if up else 0)
    if vk in EXTENDED_VKS:
        flags |= KEYEVENTF_EXTENDEDKEY
    inp = INPUT(type=INPUT_KEYBOARD, u=INPUT_UNION(ki=KEYBDINPUT(wVk=vk, wScan=scan, dwFlags=flags)))
    user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


def send_mouse(flags: int, dx: int = 0, dy: int = 0, data: int = 0) -> None:
    inp = INPUT(type=INPUT_MOUSE, u=INPUT_UNION(mi=MOUSEINPUT(dx=dx, dy=dy, mouseData=data, dwFlags=flags)))
    user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


def find_window(substr: str) -> tuple[int, tuple[int, int, int, int]] | None:
    needle = substr.lower()
    found: list[tuple[int, tuple[int, int, int, int]]] = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb(hwnd: int, _lp: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        if n <= 0:
            return True
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        if needle in buf.value.lower():
            r = wt.RECT()
            if user32.GetWindowRect(hwnd, ctypes.byref(r)) and (r.right - r.left) > 100 and (r.bottom - r.top) > 100:
                found.append((hwnd, (r.left, r.top, r.right, r.bottom)))
                return False
        return True

    user32.EnumWindows(cb, 0)
    return found[0] if found else None


def build_system_prompt(game_name: str, objective: str) -> str:
    return (
        f"You are a gaming expert, and you are currently playing {game_name}. "
        "You are proficient in keyboard and mouse operations. You understand game mechanics and combat pacing, "
        "can quickly extract key information from the current screen, and can think and make precise decisions at critical moments. "
        "Based on the current screen, plan the next 200ms of actions, consisting of 6 steps spaced 33ms apart. "
        "Each step lasts 33ms, until the next step begins. If the current situation continues the previous strategy, output the action directly. "
        "Think only when the situation changes significantly, the previous analysis is no longer valid, or a new objective appears.\n"
        "**Game Rules**\n"
        f"Current objective: {objective}\n"
        "First-person 3D gameplay. Keep crosshair on target block/mob when mining or attacking. Avoid hazards, swim up with Space if underwater, and jump over 1-block ledges.\n"
        f"**Common Keys in {game_name}**\n"
        "- W -> Move forward\n"
        "- A -> Strafe left\n"
        "- S -> Move backward\n"
        "- D -> Strafe right\n"
        "- Space -> Jump / swim up\n"
        "- Shift -> Sneak\n"
        "- Ctrl -> Sprint\n"
        "- LB -> Mine / break block / attack\n"
        "- RB -> Use / place block / eat / interact\n"
        "- E -> Open or close inventory\n"
        "- one -> Hotbar slot 1\n"
        "- two -> Hotbar slot 2\n"
        "- three -> Hotbar slot 3\n"
        "- four -> Hotbar slot 4\n"
        "- Mouse X Y -> aim / rotate the camera (X>0 right, Y>0 down)\n"
        "**Output Format**\n"
        "**Action only (usual)**\n"
        "<think></think><|action_start|>X Y Z ; k1 k2 k3 ; k4 k5 ; k6 ; k7 ; k8 ; k9 k10<|action_end|>\n"
        "**Thinking + action (when necessary)**\n"
        "<think>reasoning</think><|action_start|>X Y Z ; k1 k2 k3 ; k4 k5 ; k6 ; k7 ; k8 ; k9 k10<|action_end|>\n"
        "**Explanation**\n"
        "1. **Mouse Movement**: First, specify the relative displacement X, Y (X>0 means move right, Y>0 means move down) and scroll amount Z (Z>0 means scroll up).\n"
        "2. **Key Sequence**: Then list 6 groups of keys; within each group, keys are separated by spaces, and groups are separated by semicolons.\n"
        "- Each group can contain up to 4 keys.\n"
        "- If a group has no keys, leave it empty but keep the `;`.\n"
        "3. Only output a plain string that conforms to the above format — no line breaks and no quotation marks.\n"
        "**Key Naming Rules**\n"
        "- Number keys `0-9`: use lowercase English words, e.g., `zero` for `0`, `one` for `1`, ... `nine` for `9`.\n"
        "- Function keys `F1-F12`: use capitalized English words, e.g., `One` represents `F1`, `Two` represents `F2`, and so on.\n"
        "- Mouse buttons: use `LB`, `RB`, `MB` for the left, right, and middle mouse button.\n"
        "- Letters: use the uppercase letter, e.g., `A`, `D`, `W`, `S`.\n"
        "- Arrow keys: use `Up`, `Down`, `Left`, `Right`.\n"
        "- Modifier/special keys: `Shift`, `Ctrl`, `Alt`, `Tab`, `Caps`, `Esc`, `Space`, `Enter`, `Back` (backspace), `Delete`, `Insert`, `Home`, `End`, `Pause`."
    )


def parse_action(raw: str) -> dict[str, Any]:
    text = raw
    if "</think>" in text:
        text = text.rsplit("</think>", 1)[1]
    m = re.search(r"<\|action_start\|>(.*?)(?:<\|action_end\|>|$)", text, re.S)
    body = (m.group(1) if m else text).strip()
    parts = [p.strip() for p in body.split(";")]
    if len(parts) < 2:
        return {"parsed": False, "mouse": (0, 0, 0), "steps": [[] for _ in range(6)], "canonical": NO_OP_ACTION}
    nums = re.findall(r"-?\d+", parts[0])
    if len(nums) < 3:
        return {"parsed": False, "mouse": (0, 0, 0), "steps": [[] for _ in range(6)], "canonical": NO_OP_ACTION}
    mx = max(-1000, min(1000, int(nums[0])))
    my = max(-1000, min(1000, int(nums[1])))
    mz = max(-5, min(5, int(nums[2])))
    steps: list[list[str]] = []
    for i in range(1, 7):
        raw_g = parts[i] if i < len(parts) else ""
        toks = [t for t in raw_g.split() if t in TOKEN_TO_VK or t in MOUSE_TOKENS][:4]
        steps.append(toks)
    canonical = "<|action_start|>" + f"{mx} {my} {mz} ; " + " ; ".join(" ".join(g) for g in steps) + "<|action_end|>"
    return {"parsed": True, "mouse": (mx, my, mz), "steps": steps, "canonical": canonical}


class ContinuousExecutor:
    def __init__(self) -> None:
        self.held: set[str] = set()

    def apply_step(self, desired: list[str], step_dx: int, step_dy: int) -> None:
        want = set(desired)
        for tok in list(self.held - want):
            self._set_token(tok, False)
            self.held.discard(tok)
        for tok in want - self.held:
            self._set_token(tok, True)
            self.held.add(tok)
        if step_dx or step_dy:
            send_mouse(MOUSEEVENTF_MOVE, dx=step_dx, dy=step_dy)

    def _set_token(self, tok: str, down: bool) -> None:
        if tok in MOUSE_TOKENS:
            send_mouse(MOUSE_TOKENS[tok][0 if down else 1])
        elif tok in TOKEN_TO_VK:
            send_key(TOKEN_TO_VK[tok], up=not down)

    def release_all(self) -> None:
        for tok in list(self.held):
            self._set_token(tok, False)
        self.held.clear()


class StopOnActionEnd(StoppingCriteria):
    def __init__(self, tokenizer, prompt_len: int) -> None:
        self.tokenizer = tokenizer
        self.prompt_len = prompt_len

    def __call__(self, input_ids: torch.LongTensor, scores: torch.FloatTensor, **kwargs) -> bool:
        gen = input_ids[0, self.prompt_len:]
        if gen.shape[0] < 6:
            return False
        tail = self.tokenizer.decode(gen[-8:], skip_special_tokens=False)
        return "<|action_end|>" in tail


class GameScalingWorker:
    def __init__(self) -> None:
        self.model = None
        self.processor = None

    def ensure_loaded(self) -> None:
        if self.model is not None:
            return
        t0 = time.perf_counter()
        self.processor = AutoProcessor.from_pretrained(MODEL_ID)
        self.model = AutoModelForImageTextToText.from_pretrained(
            MODEL_ID,
            dtype=torch.bfloat16,
            device_map=DEVICE,
        ).eval()
        self.load_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    def infer_chunk(
        self,
        system_prompt: str,
        history: deque[tuple[Image.Image, str]],
        frame: Image.Image,
    ) -> tuple[dict[str, Any], float]:
        self.ensure_loaded()
        assert self.processor is not None and self.model is not None
        messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
        images: list[Image.Image] = []
        for h_img, h_act in history:
            messages.append({
                "role": "user",
                "content": [{"type": "text", "text": "current game screen"}, {"type": "image"}],
            })
            images.append(h_img)
            messages.append({"role": "assistant", "content": f"<think>\n\n</think>\n\n{h_act}"})
        messages.append({
            "role": "user",
            "content": [{"type": "text", "text": "current game screen"}, {"type": "image"}],
        })
        images.append(frame)

        prompt = self.processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        # Prefill empty think block so model outputs the 200ms action chunk immediately
        if not prompt.endswith("<think>\n\n</think>\n\n"):
            if prompt.endswith("<think>\n"):
                prompt += "\n</think>\n\n<|action_start|>"
            else:
                prompt += "<think>\n\n</think>\n\n<|action_start|>"

        inputs = self.processor(text=[prompt], images=images, return_tensors="pt").to(self.model.device)
        prompt_len = int(inputs["input_ids"].shape[1])
        stopper = StoppingCriteriaList([StopOnActionEnd(self.processor.tokenizer, prompt_len)])
        t0 = time.perf_counter()
        with torch.inference_mode():
            out_ids = self.model.generate(
                **inputs,
                max_new_tokens=36,
                do_sample=True,
                temperature=0.8,
                top_p=0.95,
                stopping_criteria=stopper,
                pad_token_id=self.processor.tokenizer.eos_token_id,
            )
        gen = out_ids[0][inputs["input_ids"].shape[1]:]
        text = "<|action_start|>" + self.processor.tokenizer.decode(gen, skip_special_tokens=False)
        if "<|action_end|>" in text:
            text = text.split("<|action_end|>", 1)[0] + "<|action_end|>"
        infer_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return parse_action(text), infer_ms

    def handle_ping(self) -> dict[str, Any]:
        self.ensure_loaded()
        vram = round(torch.cuda.memory_allocated(0) / (1024 * 1024), 1) if torch.cuda.is_available() else 0.0
        return {"ok": True, "model": MODEL_ID, "device": DEVICE, "vram_mb": vram, "load_ms": getattr(self, "load_ms", 0.0)}

    def handle_step_once(self, params: dict[str, Any]) -> dict[str, Any]:
        raw = base64.b64decode(params["base64"])
        img = Image.open(io.BytesIO(raw)).convert("RGB")
        max_side = int(params.get("max_side", 448))
        if max(img.width, img.height) > max_side:
            s = max_side / max(img.width, img.height)
            img = img.resize((int(img.width * s), int(img.height * s)), Image.Resampling.BILINEAR)
        sys_p = build_system_prompt(str(params.get("game", "Minecraft")), str(params.get("instruction", "Explore and gather wood")))
        act, infer_ms = self.infer_chunk(sys_p, deque(), img)
        return {"action": act, "infer_ms": infer_ms}

    def handle_run_3d(self, params: dict[str, Any]) -> dict[str, Any]:
        self.ensure_loaded()
        win_hint = str(params.get("window", "Minecraft"))
        instruction = str(params.get("instruction", "Play and accomplish the current goal"))
        game_name = str(params.get("game", "Minecraft"))
        seconds = max(0.4, min(float(params.get("seconds", 3.0)), 15.0))
        max_side = int(params.get("max_side", 336))
        history_len = max(0, min(int(params.get("history_len", 1)), 3))

        found = find_window(win_hint)
        if not found:
            raise RuntimeError(f"Window not found: {win_hint}")
        hwnd, bbox = found
        user32.SetForegroundWindow(hwnd)
        w = max(1, bbox[2] - bbox[0])
        h = max(1, bbox[3] - bbox[1])

        sys_p = build_system_prompt(game_name, instruction)
        history: deque[tuple[Image.Image, str]] = deque(maxlen=history_len)
        executor = ContinuousExecutor()
        t_start = time.perf_counter()
        deadline = t_start + seconds
        chunks = 0
        infer_times: list[float] = []
        last_canonical = NO_OP_ACTION
        aborted = False

        try:
            while time.perf_counter() < deadline:
                if (user32.GetAsyncKeyState(0x1B) & 0x8000) != 0:
                    aborted = True
                    break
                grab = ImageGrab.grab(bbox=bbox).convert("RGB")
                if max(grab.width, grab.height) > max_side:
                    s = max_side / max(grab.width, grab.height)
                    grab = grab.resize((int(grab.width * s), int(grab.height * s)), Image.Resampling.BILINEAR)

                act, infer_ms = self.infer_chunk(sys_p, history, grab)
                infer_times.append(infer_ms)
                chunks += 1
                last_canonical = act["canonical"]
                if history_len > 0:
                    history.append((grab, last_canonical))

                mx, my, mz = act["mouse"]
                total_dx = int(round((mx / 1000.0) * w))
                total_dy = int(round((my / 1000.0) * h))
                if mz:
                    send_mouse(MOUSEEVENTF_WHEEL, data=int(mz * 120) & 0xFFFFFFFF)

                sent_x = 0
                sent_y = 0
                for idx, grp in enumerate(act["steps"], start=1):
                    if (user32.GetAsyncKeyState(0x1B) & 0x8000) != 0:
                        aborted = True
                        break
                    tx = int(round(total_dx * (idx / 6.0)))
                    ty = int(round(total_dy * (idx / 6.0)))
                    executor.apply_step(grp, tx - sent_x, ty - sent_y)
                    sent_x, sent_y = tx, ty
                    time.sleep(0.033)
                if aborted:
                    break
        finally:
            executor.release_all()

        elapsed = round(time.perf_counter() - t_start, 2)
        avg_infer = round(sum(infer_times) / max(1, len(infer_times)), 1)
        return {
            "chunks": chunks,
            "elapsed_s": elapsed,
            "avg_infer_ms": avg_infer,
            "last_action": last_canonical,
            "aborted": aborted,
        }


def main() -> None:
    worker = GameScalingWorker()
    sys.stdout.write(json.dumps({"event": "ready", "model": MODEL_ID, "device": DEVICE}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            op = req.get("op")
            params = req.get("params") or {}
            if op == "ping":
                res = worker.handle_ping()
            elif op == "step_once":
                res = worker.handle_step_once(params)
            elif op == "run_3d":
                res = worker.handle_run_3d(params)
            elif op == "close":
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"closed": True}}) + "\n")
                sys.stdout.flush()
                return
            else:
                raise ValueError(f"Unknown op: {op}")
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": res}) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({
                "id": req_id,
                "ok": False,
                "error": f"{exc}",
                "trace": traceback.format_exc()[-400:],
            }) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
