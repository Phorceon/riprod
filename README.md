# riprod

Fast, clean-room **Computer Use** for **Windows & macOS** — works standalone with **any LLM API** (OpenRouter, OpenAI, Ollama, Groq, Together, etc.) OR plugged straight into **any MCP / ACP client** (Claude Desktop, Cursor, OpenCode, Devin, Codex, Zed, T3 Code).

## 1-Line Install (No Git Needed)

### macOS (Terminal)
```bash
curl -fsSL https://raw.githubusercontent.com/Phorceon/riprod/main/install.sh | bash
```
> First time on macOS: grant **Screen Recording** and **Accessibility** permissions to your Terminal (or Claude/Cursor) in **System Settings → Privacy & Security**.

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/Phorceon/riprod/main/install.ps1 | iex
```

The installer downloads Riprod, compiles the native OS helper (`skydive-win.exe` on Windows / `riprod-mac` Swift binary on macOS), adds `riprod` to your PATH, and launches **`riprod setup`** so you can plug in your LLM or copy-paste your MCP/ACP config.

---

## Two Modes

| Mode | Platforms | Best For | Command |
|---|---|---|---|
| **`thunder`** (`thunder/`) | **Windows & macOS** | Fast, cheap async visual loops (speculative prefetch, `~0.5ms` gaps, `~2¢/100 steps`), **real-time human-cadence typing**, + universal **MCP & ACP** server | `riprod run "..."`, `riprod mcp`, `riprod acp` |
| **`normal`** (`normal/`) | **Windows** | Complex desktop & browser automation with full Windows UIA accessibility tree + Chrome/Edge CDP bridge + persistent JS REPL | `riprod normal mcp` |

### Real-Time Human Typing (`type_human`)
Instead of only instant copy-paste, Thunder supports **character-by-character real-time human typing** on both Windows and macOS with organic keystroke jitter, realistic key-hold dwell, punctuation pauses, instant `Escape` abort, and optional realistic typo + backspace correction:
```json
{"op": "type_human", "text": "Hello from Riprod!", "wpm": 75, "typo_rate": 0.02}
```
(Or pass `{"op": "type", "text": "...", "human": true, "wpm": 80}` — available via standalone CLI, MCP `thunder_exec`, and ACP!)

---

## Plug Into Any Client (MCP & ACP)

### Any MCP Client (Claude Desktop, Cursor, OpenCode, Codex, Devin, T3 Code)
Uses your client's own LLM — **no extra API key needed**:
```json
{
  "mcpServers": {
    "riprod-thunder": {
      "command": "riprod",
      "args": ["mcp"]
    }
  }
}
```
Exposes `thunder_windows`, `thunder_capture` (~30ms resized JPEG + `dHash`), `thunder_exec` (0..1000 normalized batch actions + `type_human`), `thunder_run`, and `thunder_release_all`.

For Windows UIA + browser CDP (`normal` mode):
```json
{
  "mcpServers": {
    "riprod-normal": {
      "command": "riprod",
      "args": ["normal", "mcp"],
      "env": { "OPEN_CUA_APPROVAL_MODE": "auto-session" }
    }
  }
}
```

### Any ACP Host (Zed, T3 Code `acpRegistry`, custom ACP harness)
Run Thunder itself as a native ACP stdio agent (after running `riprod setup`):
```bash
riprod acp
```

### Standalone CLI (Bring Your Own LLM)
```bash
riprod setup                                   # pick OpenRouter / OpenAI / Ollama / Custom
riprod doctor                                  # verify native helper & permissions
riprod run "Open Calculator and compute 1337 * 42" --no-motors
riprod mc --window "Minecraft 1.21.11" --no-motors --reasoning low
```
Press physical **`Escape`** at any time for instant human takeover.
