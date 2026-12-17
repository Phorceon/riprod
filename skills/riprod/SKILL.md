---
name: riprod
description: Fast cross-platform Windows & macOS Computer Use via Riprod (Thunder and Normal MCP). Zero guesswork, 1-turn observe+act, normalized 0..1000 coords, and real-time human typing. Use whenever automating desktop apps, browsers, Google Docs, forms, or games.
---

# Riprod — Agent Quick Reference (Normal & Thunder)

Do NOT inspect source files, probe `Object.keys(cua)`, or write temp wrapper scripts. Use the 2-tool loop directly:

## 1. Which tools to call
- **In Normal mode (`open-cua` MCP):** `cua_observe` → `cua_act`
- **In Thunder mode (`riprod-thunder` MCP):** `thunder_observe` → `thunder_act`

Both have the **exact same interface**:
1. **Observe once:** Call `cua_observe()` or `thunder_observe()` (optionally pass `{ window: "Chrome" }`). Returns open windows + screenshot + `0..1000` coord mapping in **1 call**.
2. **Act + auto-observe (1 call per step!):** Call `cua_act({ window: "Chrome", actions: [...] })` or `thunder_act({ window: "Chrome", actions: [...] })`.
   - Auto-focuses the window, runs your entire batch atomically, and **automatically returns the fresh screenshot** (`observe_after: true` by default).
   - **All `x, y` coordinates are NORMALIZED `0..1000`** (`0,0` = top-left, `1000,1000` = bottom-right of the last screenshot).

## 2. Action Cheat Sheet
- Click: `{"op":"click","x":500,"y":350,"button":"left","count":1}`
- Real-time human typing (character-by-character jitter + pauses + optional typo/backspace): `{"op":"type_human","text":"Hello world","wpm":80,"typo_rate":0.02}`
- Instant Unicode typing: `{"op":"type","text":"fast text"}`
- Key shortcut: `{"op":"key","keys":["ctrl","a"]}` (use `"cmd"` on macOS)
- Drag: `{"op":"drag","from_x":200,"from_y":500,"to_x":750,"to_y":500}`
- Scroll: `{"op":"scroll","x":500,"y":500,"notches":-3}`
- Launch / Focus app: `{"op":"launch","app":"calc.exe"}` / `{"op":"activate","window":"Chrome"}`
- 3D games: `{"op":"move_relative","dx":180,"dy":0,"steps":6}`, `{"op":"hold_key","key":"w","duration_ms":900}`, `{"op":"hold_mouse","button":"left","duration_ms":1600}` (and `jump_place` in Thunder)
- Accessibility click (Normal mode only, pass `include_text: true` to `cua_observe`): `{"op":"click_element","element_index":4}`

## 3. Speed Rules
- Batch 2–5 sequential actions in one `act` call (e.g. click field → `ctrl+a` → `type_human` → `enter`).
- Stop a batch right before an action whose new screen you need to see first.
- Press physical `Escape` anytime to abort immediately.
