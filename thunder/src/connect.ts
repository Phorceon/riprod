import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKYDIVE_NATIVE_ROOT } from "./win-bridge.js";

export interface ConnectOptions {
  homeDir?: string;
  appDataDir?: string;
  platform?: NodeJS.Platform;
  mode?: "thunder" | "normal" | "both";
  dryRun?: boolean;
  repoRoot?: string;
  nodeBin?: string;
}

export interface ConnectResult {
  client: string;
  path: string;
  status: "updated" | "would_update" | "skipped";
}

function readJsonObj(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function mergeJsonMcp(
  filePath: string,
  rootKey: string,
  entries: Record<string, Record<string, unknown>>,
  dryRun: boolean,
): "updated" | "would_update" {
  const cur = readJsonObj(filePath);
  const existing = cur[rootKey] && typeof cur[rootKey] === "object" && !Array.isArray(cur[rootKey])
    ? { ...(cur[rootKey] as Record<string, unknown>) }
    : {};
  for (const [k, v] of Object.entries(entries)) existing[k] = v;
  cur[rootKey] = existing;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(cur, null, 2) + "\n", "utf8");
  }
  return dryRun ? "would_update" : "updated";
}

function mergeCodexToml(
  filePath: string,
  nodeBin: string,
  riprodMjs: string,
  dryRun: boolean,
): "updated" | "would_update" | "skipped" {
  const cur = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  if (/^\s*\[mcp_servers\.riprod\]/m.test(cur)) return "skipped";
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const block = `\n[mcp_servers.riprod]\ncommand = "${esc(nodeBin)}"\nargs = ["${esc(riprodMjs)}", "mcp"]\n`;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, cur.trimEnd() + "\n" + block, "utf8");
  }
  return dryRun ? "would_update" : "updated";
}

export function connectCodingAssistants(opts: ConnectOptions = {}): ConnectResult[] {
  const home = opts.homeDir ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const appData = opts.appDataDir ?? process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const repoRoot = opts.repoRoot ?? path.resolve(SKYDIVE_NATIVE_ROOT, "..");
  const nodeBin = opts.nodeBin ?? process.execPath;
  const riprodMjs = path.join(repoRoot, "bin", "riprod.mjs");
  const mode = opts.mode ?? "thunder";
  const dryRun = Boolean(opts.dryRun);

  const stdEntries: Record<string, Record<string, unknown>> = {};
  if (mode === "thunder" || mode === "both") {
    stdEntries["riprod"] = { command: nodeBin, args: [riprodMjs, "mcp"] };
  }
  if ((mode === "normal" || mode === "both") && platform === "win32") {
    stdEntries["riprod-normal"] = {
      command: nodeBin,
      args: [riprodMjs, "normal", "mcp"],
      env: { OPEN_CUA_APPROVAL_MODE: "auto-session" },
    };
  }

  const openCodeEntries: Record<string, Record<string, unknown>> = {};
  if (mode === "thunder" || mode === "both") {
    openCodeEntries["riprod"] = { type: "local", command: [nodeBin, riprodMjs, "mcp"], enabled: true };
  }
  if ((mode === "normal" || mode === "both") && platform === "win32") {
    openCodeEntries["riprod-normal"] = {
      type: "local",
      command: [nodeBin, riprodMjs, "normal", "mcp"],
      environment: { OPEN_CUA_APPROVAL_MODE: "auto-session" },
      enabled: true,
    };
  }

  const targets: Array<{ client: string; detectDir: string; file: string; kind: "json" | "opencode" | "codex"; rootKey?: string }> = [
    {
      client: "Claude Desktop",
      detectDir: platform === "darwin" ? path.join(home, "Library", "Application Support", "Claude") : path.join(appData, "Claude"),
      file: platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : path.join(appData, "Claude", "claude_desktop_config.json"),
      kind: "json",
      rootKey: "mcpServers",
    },
    { client: "Claude Code", detectDir: path.join(home, ".claude"), file: path.join(home, ".claude.json"), kind: "json", rootKey: "mcpServers" },
    { client: "Cursor", detectDir: path.join(home, ".cursor"), file: path.join(home, ".cursor", "mcp.json"), kind: "json", rootKey: "mcpServers" },
    { client: "Windsurf", detectDir: path.join(home, ".codeium", "windsurf"), file: path.join(home, ".codeium", "windsurf", "mcp_config.json"), kind: "json", rootKey: "mcpServers" },
    { client: "Devin CLI", detectDir: path.join(home, ".config", "devin"), file: path.join(home, ".config", "devin", "mcp.json"), kind: "json", rootKey: "mcpServers" },
    { client: "OpenCode", detectDir: path.join(home, ".config", "opencode"), file: path.join(home, ".config", "opencode", "opencode.json"), kind: "opencode", rootKey: "mcp" },
    { client: "Codex", detectDir: path.join(home, ".codex"), file: path.join(home, ".codex", "config.toml"), kind: "codex" },
  ];

  const results: ConnectResult[] = [];
  for (const t of targets) {
    if (!fs.existsSync(t.detectDir) && !fs.existsSync(t.file)) {
      results.push({ client: t.client, path: t.file, status: "skipped" });
      continue;
    }
    if (t.kind === "codex") {
      results.push({ client: t.client, path: t.file, status: mergeCodexToml(t.file, nodeBin, riprodMjs, dryRun) });
    } else if (t.kind === "opencode") {
      results.push({ client: t.client, path: t.file, status: mergeJsonMcp(t.file, t.rootKey!, openCodeEntries, dryRun) });
    } else {
      results.push({ client: t.client, path: t.file, status: mergeJsonMcp(t.file, t.rootKey!, stdEntries, dryRun) });
    }
  }

  const skillSrc = path.join(repoRoot, "skills", "riprod", "SKILL.md");
  if (fs.existsSync(skillSrc)) {
    const skillDirs = [
      path.join(home, ".agents", "skills", "riprod"),
      path.join(home, ".claude", "skills", "riprod"),
      path.join(home, ".config", "devin", "skills", "riprod"),
    ];
    for (const dir of skillDirs) {
      const dst = path.join(dir, "SKILL.md");
      if (!dryRun) {
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(skillSrc, dst);
      }
      results.push({ client: "Agent Skill", path: dst, status: dryRun ? "would_update" : "updated" });
    }
  }

  return results;
}
