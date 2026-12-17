#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const first = args[0] ?? "help";

let entry;
let passArgs;

if (first === "normal") {
  if (process.platform !== "win32") {
    console.error("riprod normal (Windows UIA + CDP helper) currently runs on Windows. Use 'riprod mcp' or 'riprod run' (Thunder) on macOS!");
    process.exit(1);
  }
  entry = path.join(root, "normal", "dist", "mcp", "cli.js");
  passArgs = args.slice(1);
  if (passArgs.length === 0) passArgs = ["help"];
} else {
  entry = path.join(root, "thunder", "dist", "cli.js");
  passArgs = first === "thunder" ? args.slice(1) : args;
}

if (!fs.existsSync(entry)) {
  console.error(`Missing compiled entrypoint: ${entry}\nRun the installer or 'npm run build' in ${path.dirname(path.dirname(entry))}.`);
  process.exit(1);
}

const child = spawn(process.execPath, [entry, ...passArgs], { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
