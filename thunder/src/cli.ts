#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ThunderAcpServer } from "./acp-server.js";
import { connectCodingAssistants } from "./connect.js";
import { SkydiveRunner } from "./engine.js";
import { ThunderMcpServer } from "./mcp-server.js";
import { DexterPointerClient, GameScalingClient } from "./motor-bridge.js";
import { runSetupWizard } from "./setup.js";
import type { CortexConfig, Preset, StepRecord } from "./types.js";
import { SKYDIVE_NATIVE_ROOT, WinDaemonClient, defaultWinDaemonPath } from "./win-bridge.js";

function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

function loadConfigEnv(): void {
  loadEnvFile(path.join(SKYDIVE_NATIVE_ROOT, ".env"));
  loadEnvFile(path.resolve(SKYDIVE_NATIVE_ROOT, "..", ".env"));
}

function parseCli(argv: string[]) {
  const args = argv.slice(2);
  const cmd = args[0] ?? "help";
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < args.length; i++) {
    const tok = args[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      else if (args[i + 1] && !args[i + 1].startsWith("--")) flags[tok.slice(2)] = args[++i];
      else flags[tok.slice(2)] = true;
    } else {
      pos.push(tok);
    }
  }
  return { cmd, pos, flags };
}

const fStr = (f: Record<string, string | boolean>, k: string, fb?: string) => (typeof f[k] === "string" ? (f[k] as string) : fb);
const fNum = (f: Record<string, string | boolean>, k: string, fb: number) => {
  const s = fStr(f, k);
  const n = s !== undefined ? Number(s) : NaN;
  return Number.isFinite(n) ? n : fb;
};

function buildCortex(flags: Record<string, string | boolean>, preset: Preset): CortexConfig {
  const baseUrl = fStr(flags, "base-url", process.env.SKYDIVE_BASE_URL ?? process.env.OPENAI_BASE_URL ?? "https://openrouter.ai/api/v1")!;
  const apiKey = fStr(flags, "api-key", process.env.SKYDIVE_API_KEY ?? process.env.OPENROUTER_API_KEY ?? process.env.OPENAI_API_KEY) ?? "";
  const model = fStr(flags, "model", process.env.SKYDIVE_MODEL ?? process.env.OPENAI_MODEL ?? "deepseek/deepseek-v4.1-flash-1214")!;
  const isOpenRouter = baseUrl.includes("openrouter.ai");
  const provOnly = fStr(flags, "provider-only", process.env.SKYDIVE_PROVIDER_ONLY ?? (isOpenRouter ? "modal/fast" : undefined));
  const allowFb = fStr(flags, "allow-fallbacks", process.env.SKYDIVE_ALLOW_FALLBACKS ?? "false")?.toLowerCase() === "true";
  const effort = fStr(
    flags,
    "reasoning",
    process.env.SKYDIVE_REASONING_EFFORT ?? (isOpenRouter ? (preset === "minecraft" ? "none" : "low") : undefined),
  ) as CortexConfig["reasoningEffort"];
  return {
    baseUrl,
    apiKey,
    model,
    preset,
    provider: provOnly ? { only: provOnly.split(",").map((s) => s.trim()).filter(Boolean), allow_fallbacks: allowFb } : undefined,
    reasoningEffort: effort,
    imageDetail: (fStr(flags, "image-detail", preset === "minecraft" ? "low" : "auto") as CortexConfig["imageDetail"]) ?? "auto",
    maxTokens: fNum(flags, "max-tokens", effort && effort !== "none" ? 1024 : (preset === "minecraft" ? 260 : 320)),
  };
}

function formatStep(s: StepRecord): string {
  const m = s.metrics;
  const ops = s.actions.map((a) => a.op).join("->");
  const pf = s.prefetched ? " [ASYNC]" : "";
  return `[step ${s.step}]${pf} ${s.totalStepMs}ms | gap=${s.gapMs}ms cap=${s.captureMs}ms dH=${s.dhashDistance} | ttft=${m.ttftMs}ms ttfa=${m.ttfaMs}ms (${m.tps} tok/s | in=${m.promptTokens} cache=${m.cachedTokens} out=${m.outputTokens} $${m.costUsd.toFixed(5)}) | exec=${s.execMs}ms | "${s.thought ?? ""}" [${ops}]`;
}

async function cmdDoctor(): Promise<void> {
  const exe = defaultWinDaemonPath();
  const gs = new GameScalingClient();
  const dx = new DexterPointerClient();
  console.log("=== riprod thunder doctor ===");
  console.log(`Platform:   ${process.platform} (${process.arch})`);
  console.log(`Root:       ${SKYDIVE_NATIVE_ROOT}`);
  console.log(`Native bin: ${fs.existsSync(exe) ? "OK" : "MISSING"} (${exe})`);
  console.log(`Model:      ${process.env.SKYDIVE_MODEL ?? "deepseek/deepseek-v4.1-flash-1214"} @ ${process.env.SKYDIVE_BASE_URL ?? "https://openrouter.ai/api/v1"}`);
  console.log(`API key:    ${process.env.SKYDIVE_API_KEY || process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY ? "CONFIGURED" : "NOT SET (run 'riprod setup' or use via MCP/ACP)"}`);
  if (process.platform === "win32") {
    console.log(`Opt motors: GameScaling=${gs.isAvailable() ? "READY" : "off"} | Dexter=${dx.isAvailable() ? "READY" : "off"}`);
  }
  if (fs.existsSync(exe)) {
    const d = new WinDaemonClient(exe);
    try {
      const p = await d.ping();
      const wins = await d.windows();
      console.log(`Daemon PID: ${p.pid} | Visible windows: ${wins.length}`);
      try {
        const f = await d.capture({ maxSide: 512, quality: 72 });
        console.log(`Capture:    OK (${f.width}x${f.height} JPEG ${f.bytesLen}B in ${f.captureMs}ms, dHash=${f.dhash})`);
      } catch (err) {
        console.log(`Capture:    WARN (${err instanceof Error ? err.message : String(err)})`);
      }
    } finally {
      await d.close();
    }
  }
}

function cmdCompare(aPath: string, bPath: string): void {
  const base = JSON.parse(fs.readFileSync(aPath, "utf8")) as Record<string, unknown>;
  const sky = JSON.parse(fs.readFileSync(bPath, "utf8")) as Record<string, unknown>;
  console.log("=== BASELINE vs THUNDER ===");
  console.log(`Baseline: ${String(base.elapsedSec)}s | ${String(base.toolCalls)} tool calls | ${String(base.avgSecPerToolCall)}s/call | ${String(base.toolCallsPerMin)} calls/min | errors=${String(base.errors)}`);
  console.log(`Thunder:  ${String(sky.elapsedSec)}s | ${String(sky.stepCount)} steps (${String(sky.totalActions)} actions) | avgStep=${String(sky.avgStepMs)}ms | avgTTFA=${String(sky.avgTtfaMs)}ms | ${String(sky.actionsPerMin)} actions/min | cost=$${Number(sky.totalCostUsd ?? 0).toFixed(5)}`);
}

async function main(): Promise<void> {
  loadConfigEnv();
  const { cmd, pos, flags } = parseCli(process.argv);

  if (cmd === "setup") return runSetupWizard();
  if (cmd === "connect") {
    const mode = (fStr(flags, "mode", "thunder") as "thunder" | "normal" | "both") ?? "thunder";
    const dryRun = Boolean(flags["dry-run"]);
    const results = connectCodingAssistants({ mode, dryRun });
    const touched = results.filter((r) => r.status !== "skipped");
    console.log(`=== riprod connect (${dryRun ? "dry-run" : "applied"}, mode=${mode}) ===`);
    for (const r of touched) console.log(`  [${r.status}] ${r.client}: ${r.path}`);
    if (touched.length === 0) console.log("  No installed coding assistants detected yet. Re-run 'riprod connect' anytime.");
    else console.log("\nRestart your coding assistant(s) to load the 'riprod' MCP tools immediately.");
    return;
  }
  if (cmd === "doctor") return cmdDoctor();
  if (cmd === "mcp") {
    process.on("unhandledRejection", (r) => process.stderr.write(`[thunder-mcp] unhandledRejection: ${String(r)}\n`));
    const cortexConfig = buildCortex(flags, "desktop");
    const server = new ThunderMcpServer({ cortexConfig });
    const stop = () => void server.close().then(() => process.exit(0));
    process.stdin.once("end", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    server.start();
    return;
  }
  if (cmd === "acp") {
    process.on("unhandledRejection", (r) => process.stderr.write(`[thunder-acp] unhandledRejection: ${String(r)}\n`));
    const cortexConfig = buildCortex(flags, "desktop");
    const server = new ThunderAcpServer({ cortexConfig });
    const stop = () => { server.close(); process.exit(0); };
    process.stdin.once("end", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    server.start();
    return;
  }
  if (cmd === "compare") {
    if (pos.length < 2) {
      console.error("Usage: riprod compare <baseline.json> <thunder-run.json>");
      process.exitCode = 1;
      return;
    }
    cmdCompare(pos[0], pos[1]);
    return;
  }
  if (cmd === "run" || cmd === "mc") {
    const isMc = cmd === "mc";
    const preset: Preset = isMc ? "minecraft" : ((fStr(flags, "preset", "desktop") as Preset) ?? "desktop");
    const goal = pos.join(" ").trim() || (isMc ? "Unpause, gather wood and cobblestone, craft Stone Age tools, and stay alive." : "");
    if (!goal) {
      console.error('Usage: riprod run "<goal>" [--window ...] | riprod mc ["<goal>"]');
      process.exitCode = 1;
      return;
    }
    const cortex = buildCortex(flags, preset);
    const isLocal = cortex.baseUrl.includes("127.0.0.1") || cortex.baseUrl.includes("localhost");
    if (!cortex.apiKey && !isLocal) {
      console.error("Missing API key. Run 'riprod setup' first (or set SKYDIVE_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY).");
      process.exitCode = 1;
      return;
    }
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort("SIGINT"));
    const enableMotors = !(flags["no-motors"] === true || flags["no-motors"] === "true");
    const runner = new SkydiveRunner({ cortex, enableMotors });
    const recordPath = fStr(flags, "record", path.join(SKYDIVE_NATIVE_ROOT, "runs", `${preset}-${Date.now()}.json`));
    try {
      const rep = await runner.run({
        goal,
        preset,
        windowHint: fStr(flags, "window", isMc ? "Minecraft" : undefined),
        maxSteps: fNum(flags, "max-steps", isMc ? 40 : 25),
        maxSide: fNum(flags, "max-side", isMc ? 512 : 640),
        maxCostUsd: fNum(flags, "max-cost", 0.15),
        asyncPrefetch: flags["no-async"] ? false : isMc || Boolean(flags["async"]),
        prefetchLeadMs: fNum(flags, "prefetch-lead-ms", 650),
        pauseOnExit: isMc && !flags["no-pause"],
        recordPath,
        saveFramesDir: fStr(flags, "save-frames"),
        signal: ac.signal,
        onStep: (s) => console.log(formatStep(s)),
      });
      console.log("\n=== THUNDER SUMMARY ===");
      console.log(`Completed: ${rep.completed} (${rep.summary})`);
      console.log(`Steps: ${rep.stepCount} (${rep.totalActions} actions, ${rep.actionsPerMin}/min) | Avg Step: ${rep.avgStepMs}ms | Avg TTFT: ${rep.avgTtftMs}ms | Avg TTFA: ${rep.avgTtfaMs}ms | Avg Cap: ${rep.avgCaptureMs}ms`);
      console.log(`Tokens: in=${rep.totalPromptTokens} (cached=${rep.totalCachedTokens}) out=${rep.totalOutputTokens} | Cost: $${rep.totalCostUsd.toFixed(5)}`);
      console.log(`Saved run: ${recordPath}`);
    } finally {
      await runner.close();
    }
    return;
  }
  console.log(`riprod thunder — Cross-platform (Windows & macOS) fast async Computer Use

Commands:
  riprod connect [--mode both]   Auto-register Riprod MCP + skill in Claude, Cursor, Windsurf, OpenCode, Codex, Devin
  riprod setup                   Interactive setup wizard (pick LLM provider & MCP/ACP client config)
  riprod doctor                  Check native daemon, permissions, capture latency, and LLM config
  riprod run "<goal>" [flags]    Run standalone Thunder async loop with your own LLM
  riprod mc ["<goal>"] [flags]   Run Thunder Minecraft preset
  riprod mcp                     Start MCP stdio server (Claude Desktop, Cursor, OpenCode, Devin, Codex, T3 Code)
  riprod acp                     Start ACP stdio agent server (Zed, T3 Code acpRegistry, any ACP host)
  riprod normal mcp              Start Normal (Codex REA-style open-cua) MCP server [Windows]
`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
