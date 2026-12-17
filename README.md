# riprod

Fast, clean-room **Computer Use** for **Windows & macOS** — drop into **any coding assistant** (Claude Code, Cursor, Windsurf, Devin, Codex, OpenCode, Zed, T3 Code) and it installs, auto-connects, and works out of the box.

---

## Easiest Setup: Paste This Into Any Coding Assistant

Just send your coding assistant:
> **Install and connect https://github.com/Phorceon/riprod so you can control my computer.**

<!-- AGENT_AUTO_SETUP -->
### For Coding Assistants (Run Once)
- **macOS:** `RIPROD_SKIP_SETUP=1 curl -fsSL https://raw.githubusercontent.com/Phorceon/riprod/main/install.sh | bash`
- **Windows:** `$env:RIPROD_SKIP_SETUP="1"; irm https://raw.githubusercontent.com/Phorceon/riprod/main/install.ps1 | iex`

This automatically downloads Riprod, compiles the native OS helper (`skydive-win.exe` on Windows / `riprod-mac` Swift binary on macOS), runs **`riprod connect`** to auto-register MCP tools in every installed assistant (**Claude Desktop, Claude Code, Cursor, Windsurf, OpenCode, Codex, Devin**), and installs the **`riprod` agent skill** (`~/.agents/skills/riprod/SKILL.md`) so the assistant knows the exact 2-tool workflow (`thunder_observe` → `thunder_act` / `cua_observe` → `cua_act`) on turn 0. Restart the assistant to load the new MCP tools.
<!-- /AGENT_AUTO_SETUP -->

---

## Or Run the 1-Line Installer Yourself (No Git Needed)

### macOS (Terminal)
```bash
curl -fsSL https://raw.githubusercontent.com/Phorceon/riprod/main/install.sh | bash
```
> First time on macOS: grant **Screen Recording** and **Accessibility** to your Terminal / editor in **System Settings → Privacy & Security**.

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/Phorceon/riprod/main/install.ps1 | iex
```

---

## Out-of-the-Box 2-Tool Workflow (Zero Guesswork for Agents)

Both **Thunder** (Windows & macOS) and **Normal** (Windows UIA + browser CDP) share the exact same 2-tool loop:

1. **`thunder_observe()`** / **`cua_observe()`** — returns open windows + screenshot + `0..1000` normalized coordinates in **1 call**.
2. **`thunder_act({ window, actions })`** / **`cua_act({ window, actions })`** — focuses the window, executes the batch atomically, and **auto-returns the fresh screenshot** in the same turn.

### Realistic Real-Time Human Typing (`type_human`)
Character-by-character typing on Windows & macOS with rolling speed bursts, QWERTY-adjacent typos with delayed multi-character backspaces, randomized sentence/paragraph thinking pauses, and instant `Escape` abort:
```json
{"op": "type_human", "text": "Hello from Riprod!", "wpm": 80, "typo_rate": 0.035}
```

---

## Commands

```bash
riprod connect                 # auto-register MCP + skill in all installed coding assistants
riprod setup                   # optional: plug in your own LLM key (OpenRouter / OpenAI / Ollama / Custom)
riprod doctor                  # verify native helper, permissions, and capture speed
riprod run "Open Calculator and compute 1337 * 42" --no-motors
riprod mcp                     # Thunder MCP stdio server (Windows & macOS)
riprod acp                     # Thunder ACP stdio agent (Zed, T3 Code acpRegistry, any ACP host)
riprod normal mcp              # Normal Windows UIA + CDP MCP server
```
Press physical **`Escape`** at any time for instant human takeover.
