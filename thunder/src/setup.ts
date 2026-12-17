import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { SKYDIVE_NATIVE_ROOT } from "./win-bridge.js";

const PROVIDERS: Record<string, { label: string; baseUrl: string; defaultModel: string; providerOnly?: string; reasoning?: string; needsKey: boolean }> = {
  "1": {
    label: "OpenRouter (Recommended — DeepSeek V4.1 Flash on Modal Fast, ~2c per 100 steps)",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "deepseek/deepseek-v4.1-flash-1214",
    providerOnly: "modal/fast",
    reasoning: "low",
    needsKey: true,
  },
  "2": {
    label: "OpenAI (gpt-4o / gpt-4.1 / o4-mini)",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    needsKey: true,
  },
  "3": {
    label: "Ollama / Local OpenAI-compatible server (no API key needed)",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5vl:7b",
    needsKey: false,
  },
  "4": {
    label: "Custom OpenAI-compatible endpoint (Groq, Together, vLLM, LM Studio, etc.)",
    baseUrl: "",
    defaultModel: "",
    needsKey: true,
  },
};

function printClientSnippets(): void {
  const cliJs = path.join(SKYDIVE_NATIVE_ROOT, "dist", "cli.js");
  const nodeBin = process.execPath;
  const mcpSnippet = {
    mcpServers: {
      "riprod-thunder": {
        command: nodeBin,
        args: [cliJs, "mcp"],
      },
    },
  };
  const acpSnippet = {
    command: nodeBin,
    args: [cliJs, "acp"],
  };

  console.log("\n=== Plug Riprod Thunder into ANY MCP Client (Claude Desktop, Cursor, OpenCode, Codex, Devin) ===");
  console.log(JSON.stringify(mcpSnippet, null, 2));
  console.log("\n=== Or run Riprod Thunder directly as an ACP Agent (Zed, T3 Code acpRegistry, etc.) ===");
  console.log(JSON.stringify(acpSnippet, null, 2));
}

export async function runSetupWizard(): Promise<void> {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("\n==========================================");
    console.log("  Welcome to Riprod Setup (Windows & Mac)");
    console.log("==========================================\n");
    console.log("How do you want to use Riprod?");
    console.log("  1) Standalone Thunder mode (plug in your own LLM API key & run 'riprod run \"...\"')");
    console.log("  2) Inside Claude Desktop / Cursor / OpenCode / T3 Code / ACP (MCP server — uses your client's LLM!)");
    const modeChoice = ((await rl.question("\nChoose [1 or 2] (default 1): ")).trim() || "1");

    if (modeChoice === "2") {
      printClientSnippets();
      if (process.platform === "darwin") {
        console.log("\nmacOS tip: Grant Screen Recording + Accessibility permissions to your terminal/app in System Settings -> Privacy & Security.");
      }
      console.log("\nAll set! Run 'riprod doctor' anytime to verify everything works.");
      return;
    }

    console.log("\nPick your LLM provider:");
    for (const [k, p] of Object.entries(PROVIDERS)) {
      console.log(`  ${k}) ${p.label}`);
    }
    const pChoice = ((await rl.question("\nChoose [1-4] (default 1): ")).trim() || "1");
    const preset = PROVIDERS[pChoice] ?? PROVIDERS["1"];

    const baseUrl =
      preset.baseUrl ||
      (await rl.question("OpenAI-compatible Base URL (e.g. https://api.groq.com/openai/v1): ")).trim();
    const modelPrompt = preset.defaultModel ? `Model ID (Enter for ${preset.defaultModel}): ` : "Model ID: ";
    const model = (await rl.question(modelPrompt)).trim() || preset.defaultModel;
    const apiKey = preset.needsKey
      ? (await rl.question("API Key (saved locally in .env, never uploaded): ")).trim()
      : "";

    const envLines = [
      `SKYDIVE_BASE_URL=${baseUrl}`,
      `SKYDIVE_API_KEY=${apiKey}`,
      `SKYDIVE_MODEL=${model}`,
      ...(preset.providerOnly ? [`SKYDIVE_PROVIDER_ONLY=${preset.providerOnly}`, "SKYDIVE_ALLOW_FALLBACKS=false"] : []),
      ...(preset.reasoning ? [`SKYDIVE_REASONING_EFFORT=${preset.reasoning}`] : []),
      "SKYDIVE_IMAGE_DETAIL=low",
      "SKYDIVE_MAX_COST_USD=0.15",
      "",
    ];

    const envPath = path.join(SKYDIVE_NATIVE_ROOT, ".env");
    fs.writeFileSync(envPath, envLines.join("\n"), { mode: 0o600 });
    console.log(`\nSaved config to: ${envPath}`);

    const claudeCfgPath =
      process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
    if (fs.existsSync(path.dirname(claudeCfgPath))) {
      const ans = ((await rl.question("\nDetected Claude Desktop! Auto-register riprod-thunder MCP in Claude Desktop? [y/N]: ")).trim().toLowerCase());
      if (ans === "y" || ans === "yes") {
        const cur = fs.existsSync(claudeCfgPath) ? (JSON.parse(fs.readFileSync(claudeCfgPath, "utf8")) as Record<string, unknown>) : {};
        const servers = (cur.mcpServers && typeof cur.mcpServers === "object" ? cur.mcpServers : {}) as Record<string, unknown>;
        servers["riprod-thunder"] = {
          command: process.execPath,
          args: [path.join(SKYDIVE_NATIVE_ROOT, "dist", "cli.js"), "mcp"],
        };
        cur.mcpServers = servers;
        fs.writeFileSync(claudeCfgPath, JSON.stringify(cur, null, 2) + "\n");
        console.log(`Updated ${claudeCfgPath} — restart Claude Desktop to use riprod-thunder!`);
      }
    }

    printClientSnippets();
    if (process.platform === "darwin") {
      console.log("\nmacOS permissions: System Settings -> Privacy & Security -> grant Screen Recording & Accessibility to your terminal.");
    }
    console.log('\nReady! Try: riprod run "Open Calculator and compute 1337 * 42"');
  } finally {
    rl.close();
  }
}
