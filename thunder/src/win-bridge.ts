import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Action, Frame, ScreenRect, WindowInfo } from "./types.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKYDIVE_NATIVE_ROOT = path.resolve(THIS_DIR, "..");

export function defaultWinDaemonPath(): string {
  if (process.platform === "darwin") {
    return path.join(SKYDIVE_NATIVE_ROOT, "bin", "riprod-mac");
  }
  return path.join(SKYDIVE_NATIVE_ROOT, "bin", "skydive-win.exe");
}

export function dhashDistance(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return 64;
  let xor = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let bits = 0;
  while (xor > 0n) {
    bits += Number(xor & 1n);
    xor >>= 1n;
  }
  return bits;
}

export function mapFrameActionToScreen(action: Action, frame: Frame): Record<string, unknown> {
  const clamp = (v: number) => Math.max(0, Math.min(1000, v));
  const mapX = (nx: number) => frame.rect.x + Math.round((clamp(nx) / 1000) * Math.max(0, frame.rect.w - 1));
  const mapY = (ny: number) => frame.rect.y + Math.round((clamp(ny) / 1000) * Math.max(0, frame.rect.h - 1));

  switch (action.op) {
    case "click":
      return { op: "click", x: mapX(action.x), y: mapY(action.y), button: action.button ?? "left", count: action.count ?? 1 };
    case "move":
      return { op: "move", x: mapX(action.x), y: mapY(action.y) };
    case "drag":
      return {
        op: "drag",
        from_x: mapX(action.from_x),
        from_y: mapY(action.from_y),
        to_x: mapX(action.to_x),
        to_y: mapY(action.to_y),
        steps: action.steps ?? 12,
      };
    case "scroll":
      return {
        op: "scroll",
        ...(action.x !== undefined ? { x: mapX(action.x) } : {}),
        ...(action.y !== undefined ? { y: mapY(action.y) } : {}),
        notches: action.notches,
      };
    default:
      return action as unknown as Record<string, unknown>;
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class WinDaemonClient {
  private readonly exePath: string;
  private child?: ChildProcess;
  private readyPromise?: Promise<void>;
  private lineBuf = "";
  private nextId = 1;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(exePath = defaultWinDaemonPath()) {
    this.exePath = exePath;
  }

  async start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    if (!fs.existsSync(this.exePath)) {
      throw new Error(`Native daemon missing at ${this.exePath}. Run 'npm run build:native'.`);
    }
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(this.exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      this.child = child;
      let settled = false;
      const stderr: string[] = [];

      child.stderr?.on("data", (d: Buffer) => {
        const s = d.toString("utf8").trim();
        if (s) stderr.push(s);
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        this.lineBuf += chunk;
        for (;;) {
          const nl = this.lineBuf.indexOf("\n");
          if (nl === -1) break;
          const line = this.lineBuf.slice(0, nl).trim();
          this.lineBuf = this.lineBuf.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.event === "ready") {
            if (!settled) {
              settled = true;
              resolve();
            }
            continue;
          }
          const id = typeof msg.id === "number" ? msg.id : -1;
          const p = this.pending.get(id);
          if (!p) continue;
          this.pending.delete(id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new Error(String(msg.error ?? "skydive-win error")));
        }
      });
      child.once("exit", (code) => {
        const err = new Error(`skydive-win exited (${code ?? "null"}): ${stderr.slice(-4).join(" | ")}`);
        if (!settled) {
          settled = true;
          reject(err);
        }
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.child = undefined;
        this.readyPromise = undefined;
      });
    });
    return this.readyPromise;
  }

  private async rpc<T>(op: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    await this.start();
    if (!this.child?.stdin) throw new Error("skydive-win stdin closed");
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`skydive-win.${op} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify({ id, op, params })}\n`);
    });
  }

  ping(): Promise<{ pid: number; ok: boolean }> {
    return this.rpc("ping");
  }

  windows(): Promise<WindowInfo[]> {
    return this.rpc("windows");
  }

  activate(window: string | number): Promise<{ id: number; activated: boolean }> {
    return this.rpc("activate", { window });
  }

  launch(app: string): Promise<{ launched: string; pid: number }> {
    return this.rpc("launch", { app });
  }

  async capture(params: { window?: string | number; maxSide?: number; quality?: number } = {}): Promise<Frame> {
    const raw = await this.rpc<{
      width: number;
      height: number;
      rect: ScreenRect;
      focused?: boolean;
      dhash: string;
      bytes_len: number;
      capture_ms: number;
      base64: string;
    }>("capture", {
      ...(params.window !== undefined ? { window: params.window } : {}),
      max_side: params.maxSide ?? 512,
      quality: params.quality ?? 72,
    });
    this.seq += 1;
    return {
      seq: this.seq,
      width: raw.width,
      height: raw.height,
      rect: raw.rect,
      focused: raw.focused ?? true,
      dhash: raw.dhash,
      bytesLen: raw.bytes_len,
      captureMs: raw.capture_ms,
      base64: raw.base64,
      dataUrl: `data:image/jpeg;base64,${raw.base64}`,
    };
  }

  releaseAll(): Promise<{ released: boolean }> {
    return this.rpc("release_all", {}, 5000);
  }

  exec(actions: Array<Record<string, unknown>>, abortOnEscape = true): Promise<{ steps: Array<{ op: string; ok: boolean; ms: number }>; elapsed_ms: number }> {
    let estMs = 0;
    for (const a of actions) {
      const op = String(a.op ?? "").toLowerCase();
      if (op === "type_human" || (op === "type" && a.human)) {
        const len = String(a.text ?? "").length;
        const wpm = Math.max(20, Number(a.wpm ?? 75));
        estMs += Math.round((len * 60000) / (wpm * 5) * 1.6);
      } else if (op === "hold_key" || op === "hold_mouse" || op === "wait") {
        estMs += Number(a.duration_ms ?? a.ms ?? 500);
      }
    }
    return this.rpc("exec", { actions, abort_on_escape: abortOnEscape }, Math.max(30_000, estMs + 30_000));
  }

  async close(): Promise<void> {
    if (!this.child) return;
    try {
      await this.rpc("close", {}, 2000);
    } catch {
      // fallback kill
    }
    try {
      this.child?.kill();
    } catch {
      // ignore
    }
    this.child = undefined;
    this.readyPromise = undefined;
  }
}
