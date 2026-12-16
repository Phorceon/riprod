# open-cua-thunder

Two clean-room Windows Computer Use engines in one repository:

- **`normal/` (`open-cua`)** — Regular Codex REA-style Windows Computer Use system: native UIA accessibility/capture/input C# helper, policy-enforcing transport & named-pipe supervisor, Sky/CUA SDK, CDP browser automation bridge, and MCP persistent JavaScript REPL server. Best for complex desktop & browser tasks where accessibility trees and frontier-model accuracy matter.
- **`thunder/` (`thunder-cua`)** — Hardened async Skydive-style low-latency engine: 19 KB native Win32 C# daemon (`BitBlt` + GDI+ downscale, 64-bit perceptual `dHash`, scan-code WASD/Space + lossless Unicode `SendInput`, native simultaneous `jump_place`, focus checking, and physical `Escape` takeover), dual-daemon concurrent capture + incremental NDJSON SSE streaming Cortex with speculative async prefetch (`~0.5–1.4ms` inter-step gaps, `~58 actions/min`, `~$0.022/100 steps` on DeepSeek V4.1 Flash via OpenRouter `modal/fast`).

## Quick Start (Windows, Node >= 22)

### 1. Normal (`normal/`)
```bash
cd normal
npm install
npm test        # compiles native open-cua-helper.exe, TS, and runs unit/E2E tests
npm run doctor  # verifies Node, native helper, and Chrome/Edge
npm run mcp     # starts the open-cua MCP server over stdio
```
Set `OPEN_CUA_APPROVAL_MODE=auto-session` in your MCP client environment if your client does not implement MCP elicitation.

### 2. Thunder (`thunder/`)
```bash
cd thunder
cp .env.example .env   # add your OpenRouter / OpenAI-compatible API key
npm install
npm test               # compiles native skydive-win.exe, TS, and runs tests
npm run doctor         # verifies native daemon, capture latency, and config

# Fast desktop task (pure async, no local GPU motor required)
node dist/cli.js run "Open Calculator and compute 1337 * 42" --no-motors

# Fast async Minecraft preset
node dist/cli.js mc --window "Minecraft 1.21.11" --no-motors --reasoning low --max-cost 0.15
```
