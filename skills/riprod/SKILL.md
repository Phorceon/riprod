---
name: riprod
description: Fast cross-platform Windows & macOS Computer Use via Riprod Thunder MCP (zero guesswork, 1-turn act+observe, real-time human typing). Use whenever automating desktop apps, browsers, forms, or games with Riprod.
---

# Riprod Thunder — Agent Quick Reference

Never inspect source files or write wrapper scripts when `riprod-thunder` MCP tools are available. Follow this exact 2-tool loop:

1. **See screen + windows (1 call):**
   Call `thunder_observe()` (or `thunder_observe({ window: "Chrome" })`).
2. **Act + auto-observe (1 call per step!):**
   Call `thunder_act({ window: "Chrome", actions: [...] })`.
   - It focuses the window, executes your whole batch atomically, and **automatically returns the fresh screenshot** (`observe_after: true` by default).
   - **Coordinates are ALWAYS normalized `0..1000`** (`0,0` = top-left, `1000,1000` = bottom-right of the image you just saw).

## Action Cheat Sheet
- Click: `{"op":"click","x":500,"y":350,"button":"left","count":1}`
- Real-time human typing (character-by-character with jitter & pauses): `{"op":"type_human","text":"Hello world","wpm":80,"typo_rate":0.02}`
- Instant Unicode typing: `{"op":"type","text":"fast text"}`
- Key shortcut: `{"op":"key","keys":["ctrl","a"]}` (use `"cmd"` on macOS)
- Drag: `{"op":"drag","from_x":200,"from_y":500,"to_x":750,"to_y":500}`
- Scroll: `{"op":"scroll","x":500,"y":500,"notches":-3}`
- Launch / Focus app: `{"op":"launch","app":"calc.exe"}` / `{"op":"activate","window":"Chrome"}`
- 3D games: `{"op":"move_relative","dx":180,"dy":0,"steps":6}`, `{"op":"hold_key","key":"w","duration_ms":900}`, `{"op":"hold_mouse","button":"left","duration_ms":1600}`, `{"op":"jump_place","count":3}`

## Speed Rules
- Batch 2–5 sequential actions in one `thunder_act` call (e.g. click input → `ctrl+a` → `type_human` → press `enter`).
- Stop a batch right before an action whose new UI you need to see first.
- Press physical `Escape` anytime to abort immediately.
