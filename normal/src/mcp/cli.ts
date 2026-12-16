#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { Writable } from "node:stream";
import { inspect } from "node:util";
import type { ApprovalRequestPayload, TrustedServiceRequest, TrustedServiceResponse, TurnMetadata } from "../shared/index.js";
import { HelperTransport, PolicyEngine } from "../transport/index.js";
import { SkyTrustedService, WindowsComputerUseClient, WindowsDesktopClient } from "../sdk/index.js";
import { BrowserService } from "../browser/index.js";
import { OpenCuaMcpServer } from "./mcp-server.js";
import { ReplKernel } from "./repl-kernel.js";
import { TrustedServiceBridge, type TrustedServiceHandler } from "./trusted-bridge.js";

interface HelperReply {
  id: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  approvalRequest?: unknown;
  event?: string;
}

function pathFromFileUrl(url: string): string {
  let pathname = decodeURIComponent(url.slice("file://".length));
  if (/^\/[A-Za-z]:\//.test(pathname)) {
    pathname = pathname.slice(1);
  }
  return pathname.replace(/\//g, path.sep);
}

function projectRoot(): string {
  return path.resolve(path.dirname(pathFromFileUrl(import.meta.url)), "..", "..");
}

function helperPath(root = projectRoot()): string {
  return path.join(root, "bin", "open-cua-helper.exe");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapServiceResponse(response: TrustedServiceResponse): unknown {
  if (response.ok) {
    return response.value;
  }
  const error = new Error(response.error.message) as Error & { code?: string; retryable?: boolean };
  error.code = response.error.code;
  error.retryable = response.error.retryable;
  throw error;
}

const DESKTOP_METHOD_MAP: Record<string, string> = {
  desktop_get_screenshot: "get_screenshot",
  desktop_click: "click",
  desktop_move: "move",
  desktop_scroll: "scroll",
  desktop_drag: "drag",
  desktop_drag_handle: "drag_handle",
  desktop_type_text: "type_text",
  desktop_press_key: "press_key",
  desktop_paste: "paste",
  desktop_close: "close",
};

export interface CreateNativeSkyServiceOptions {
  helperPath?: string;
  policyEngine?: PolicyEngine;
  noOverlay?: boolean;
  writeScreenshotsToTemp?: boolean;
  approvalMode?: "strict" | "auto-low-medium" | "auto-session";
}

function resolveApprovalMode(explicit?: CreateNativeSkyServiceOptions["approvalMode"]): "strict" | "auto-low-medium" | "auto-session" {
  if (explicit) return explicit;
  const raw = (process.env.OPEN_CUA_APPROVAL_MODE ?? "strict").trim().toLowerCase();
  if (raw === "auto-session" || raw === "auto-low-medium") {
    return raw;
  }
  return "strict";
}

export function createNativeSkyService(
  bridge: TrustedServiceBridge,
  warn: (message: string) => void,
  options: CreateNativeSkyServiceOptions = {},
): TrustedServiceHandler | undefined {
  const executablePath = options.helperPath ?? helperPath();
  if (!fs.existsSync(executablePath)) {
    warn(`sky service disabled because helper is missing: ${executablePath}`);
    return undefined;
  }

  const approvalMode = resolveApprovalMode(options.approvalMode);
  const elicitationHandler = async (request: ApprovalRequestPayload, meta?: TurnMetadata) => {
    if (bridge.getElicitationHandler()) {
      return bridge.requestElicitation(request, meta);
    }
    if (approvalMode === "auto-session") {
      return { approved: true, persist: "session" as const, reason: "Approved via OPEN_CUA_APPROVAL_MODE=auto-session" };
    }
    if (approvalMode === "auto-low-medium" && request.riskLevel !== "high") {
      return { approved: true, persist: "session" as const, reason: "Approved via OPEN_CUA_APPROVAL_MODE=auto-low-medium" };
    }
    return bridge.requestElicitation(request, meta);
  };
  const policyEngine = options.policyEngine ?? new PolicyEngine();
  const args = options.noOverlay ? ["--no-overlay"] : [];
  const transport = new HelperTransport({
    helperPath: executablePath,
    args,
    elicitationHandler,
    onStderr: (line: string) => warn(`helper: ${line}`),
  });
  const computer = new WindowsComputerUseClient(transport, {
    policyEngine,
    approvalHandler: elicitationHandler,
  });
  const desktop = new WindowsDesktopClient(transport, {
    policyEngine,
    approvalHandler: elicitationHandler,
    writeScreenshotsToTemp: options.writeScreenshotsToTemp ?? false,
  });
  const windowService = new SkyTrustedService(computer, { target: "windows" });
  const desktopService = new SkyTrustedService(desktop, { target: "windows_desktop" });

  return {
    name: "sky",
    async handle(request: TrustedServiceRequest): Promise<unknown> {
      if (request.type === "drag_start" || request.type === "drag_move" || request.type === "drag_end") {
        return unwrapServiceResponse(await desktopService.handleRpc(request));
      }
      if (request.type === "execute" && request.method.startsWith("desktop_")) {
        const mapped = DESKTOP_METHOD_MAP[request.method];
        if (!mapped) {
          throw new Error(`Unsupported desktop sky method: ${request.method}`);
        }
        return unwrapServiceResponse(
          await desktopService.handleRpc({
            type: "execute",
            method: mapped,
            args: request.args,
          }),
        );
      }
      return unwrapServiceResponse(await windowService.handleRpc(request));
    },
    async close(): Promise<void> {
      await desktop.close().catch(() => undefined);
      await computer.close().catch(() => undefined);
    },
  };
}

export function createCdpBrowserService(): TrustedServiceHandler {
  const service = new BrowserService();
  return {
    name: "browser",
    async handle(request: TrustedServiceRequest): Promise<unknown> {
      return unwrapServiceResponse(await service.handleRequest(request));
    },
    close: () => service.close(),
  };
}

export function createCuaBanner(): string {
  return `
{
  const rpc = async (service, request) => {
    const response = await nodeRepl.rpc(service, request);
    if (!response.ok) {
      throw new Error(response.error.message);
    }
    return response.value;
  };
  globalThis.cua = Object.freeze({
    listWindows: async () => rpc("sky", { type: "execute", method: "list_windows", args: [] }),
    listApps: async () => rpc("sky", { type: "execute", method: "list_apps", args: [] }),
    diagnosticState: async () => rpc("sky", { type: "execute", method: "diagnostic_state", args: [] }),
    launchApp: async (app) => rpc("sky", { type: "execute", method: "launch_app", args: [{ app }] }),
    activateWindow: async (window) => rpc("sky", { type: "execute", method: "activate_window", args: [{ window }] }),
    getWindowState: async (window, options = {}) => rpc("sky", {
      type: "execute",
      method: "get_window_state",
      args: [{ window, include_screenshot: options.include_screenshot !== false, include_text: options.include_text !== false }],
    }),
    desktopScreenshot: async () => rpc("sky", { type: "execute", method: "desktop_get_screenshot", args: [] }),
    action: async (method, params = {}) => rpc("sky", { type: "execute", method, args: [params] }),
    browser: Object.freeze({
      rpc: async (request) => rpc("browser", request),
      exec: async (method, ...args) => rpc("browser", { type: "execute", method, args }),
      setup: async (params = {}) => rpc("browser", { type: "setup", params }),
      listBrowsers: async () => rpc("browser", { type: "execute", method: "listBrowsers", args: [] }),
      listTabs: async () => rpc("browser", { type: "execute", method: "listTabs", args: [] }),
      createTab: async (url) => rpc("browser", { type: "execute", method: "createTab", args: url === undefined ? [] : [url] }),
      claimTab: async (tabId) => rpc("browser", { type: "execute", method: "claimTab", args: [tabId] }),
      closeTab: async (tabId) => rpc("browser", { type: "execute", method: "closeTab", args: [tabId] }),
      goto: async (tabId, url) => rpc("browser", { type: "execute", method: "goto", args: [tabId, url] }),
      back: async (tabId) => rpc("browser", { type: "execute", method: "back", args: [tabId] }),
      forward: async (tabId) => rpc("browser", { type: "execute", method: "forward", args: [tabId] }),
      reload: async (tabId) => rpc("browser", { type: "execute", method: "reload", args: [tabId] }),
      snapshot: async (tabId) => rpc("browser", { type: "execute", method: "snapshot", args: [tabId] }),
      screenshot: async (tabId, options) => rpc("browser", { type: "execute", method: "screenshot", args: options === undefined ? [tabId] : [tabId, options] }),
      clickElement: async (tabId, elementIndex, options) => rpc("browser", { type: "execute", method: "clickElement", args: options === undefined ? [tabId, elementIndex] : [tabId, elementIndex, options] }),
      click: async (tabId, x, y, options) => rpc("browser", { type: "execute", method: "click", args: options === undefined ? [tabId, x, y] : [tabId, x, y, options] }),
      scroll: async (tabId, x, y, deltaX, deltaY) => rpc("browser", { type: "execute", method: "scroll", args: [tabId, x, y, deltaX, deltaY] }),
      typeText: async (tabId, text) => rpc("browser", { type: "execute", method: "typeText", args: [tabId, text] }),
      pressKey: async (tabId, chord) => rpc("browser", { type: "execute", method: "pressKey", args: [tabId, chord] }),
      querySelector: async (tabId, selector) => rpc("browser", { type: "execute", method: "querySelector", args: [tabId, selector] }),
      clickSelector: async (tabId, selector, options) => rpc("browser", { type: "execute", method: "clickSelector", args: options === undefined ? [tabId, selector] : [tabId, selector, options] }),
      fillSelector: async (tabId, selector, value) => rpc("browser", { type: "execute", method: "fillSelector", args: [tabId, selector, value] }),
      getText: async (tabId, selector) => rpc("browser", { type: "execute", method: "getText", args: selector === undefined ? [tabId] : [tabId, selector] }),
    }),
  });
}
`;
}

export function createWiredBridge(
  errorOutput: Writable,
  options: CreateNativeSkyServiceOptions = {},
): TrustedServiceBridge {
  const bridge = new TrustedServiceBridge();
  const warn = (message: string) => errorOutput.write(`[open-cua] ${message}\n`);
  const sky = createNativeSkyService(bridge, warn, options);
  if (sky) {
    bridge.register(sky);
  }
  bridge.register(createCdpBrowserService());
  return bridge;
}

export async function createServer(
  errorOutput: Writable,
  options: CreateNativeSkyServiceOptions = {},
): Promise<OpenCuaMcpServer> {
  const bridge = createWiredBridge(errorOutput, options);
  const kernel = new ReplKernel({ bridge, bannerCode: createCuaBanner() });
  return new OpenCuaMcpServer({
    bridge,
    kernel,
    input: process.stdin,
    output: process.stdout,
    errorOutput,
    instructions:
      "Use the initialized cua API for Windows and browser Computer Use automation. The js kernel is persistent; use js_reset for a fresh state.",
  });
}

function runHelperRequests(
  executablePath: string,
  methods: string[],
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, ["--parent-pid", String(process.pid), "--no-overlay"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const replies = new Map<number, HelperReply>();
    const events: Array<Record<string, unknown>> = [];
    let stdoutBuffer = "";
    let stderr = "";
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) {
        reject(error);
      } else {
        resolve({
          replies: Object.fromEntries([...replies.entries()].map(([id, reply]) => [methods[id - 1] ?? String(id), reply])),
          events,
          stderr,
        });
      }
    };
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for helper after ${timeoutMs}ms`)), timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      for (;;) {
        const newline = stdoutBuffer.indexOf("\n");
        if (newline === -1) {
          break;
        }
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) {
          continue;
        }
        try {
          const message = JSON.parse(line) as HelperReply;
          if (typeof message.id === "number") {
            replies.set(message.id, message);
          } else if (message.event) {
            events.push(message as unknown as Record<string, unknown>);
          }
        } catch {
          events.push({ event: "unparsed_stdout", line });
        }
      }
      if (replies.size >= methods.length) {
        finish();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish(error));
    child.on("exit", () => {
      if (replies.size >= methods.length) {
        finish();
      } else {
        finish(new Error(`Helper exited before answering all requests: ${stderr.trim() || "no stderr"}`));
      }
    });

    for (let index = 0; index < methods.length; index++) {
      child.stdin.write(`${JSON.stringify({ protocol_version: 1, id: index + 1, method: methods[index], params: {} })}\n`);
    }
  });
}

function browserBinaryStatus(): Record<string, string | undefined> {
  const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
  const candidates = {
    edge: ["Microsoft\\Edge\\Application\\msedge.exe"],
    chrome: ["Google\\Chrome\\Application\\chrome.exe"],
  };
  const result: Record<string, string | undefined> = {};
  for (const [name, relatives] of Object.entries(candidates)) {
    result[name] = undefined;
    for (const root of roots) {
      for (const relative of relatives) {
        const candidate = path.join(root, relative);
        if (fs.existsSync(candidate)) {
          result[name] = candidate;
          break;
        }
      }
      if (result[name]) {
        break;
      }
    }
  }
  return result;
}

function summarizeScreenshot(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const screenshot = { ...value };
  if (screenshot.bytes) {
    const bytes = screenshot.bytes as { byteLength?: number; length?: number };
    screenshot.bytes = { bytes: bytes.byteLength ?? bytes.length ?? "unknown" };
  }
  if (typeof screenshot.url === "string" && screenshot.url.startsWith("data:")) {
    screenshot.url = `<data URL, ${screenshot.url.length} chars>`;
  }
  return screenshot;
}

async function doctor(json: boolean): Promise<void> {
  const helper = helperPath();
  const status: Record<string, unknown> = {
    node: { version: process.version, supported: Number(process.versions.node.split(".")[0]) >= 22 },
    helper: { path: helper, present: fs.existsSync(helper) },
    browsers: browserBinaryStatus(),
  };
  if ((status.helper as { present: boolean }).present) {
    try {
      const probe = await runHelperRequests(helper, ["diagnostic_state", "close"]);
      status.helper = { ...(status.helper as Record<string, unknown>), diagnostic_state: (probe.replies as Record<string, unknown>).diagnostic_state };
    } catch (error) {
      status.helper = { ...(status.helper as Record<string, unknown>), error: error instanceof Error ? error.message : String(error) };
    }
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  } else {
    process.stdout.write(`Node: ${(status.node as Record<string, unknown>).version} (${(status.node as Record<string, unknown>).supported ? "supported" : "unsupported"})\n`);
    process.stdout.write(`Helper: ${(status.helper as Record<string, unknown>).present ? "present" : "missing"} at ${helper}\n`);
    process.stdout.write(`Edge: ${(status.browsers as Record<string, unknown>).edge ?? "not found"}\n`);
    process.stdout.write(`Chrome: ${(status.browsers as Record<string, unknown>).chrome ?? "not found"}\n`);
    const diagnosticReply = (status.helper as Record<string, unknown>).diagnostic_state as HelperReply | undefined;
    const diagnostic = diagnosticReply?.result;
    if (isRecord(diagnostic)) {
      process.stdout.write(
        `Helper diagnostic: dpi=${String(diagnostic.dpiAwareness)}, escapeHook=${String(diagnostic.escapeHookInstalled)}, activeTurn=${String(Boolean(diagnostic.activeTurn))}\n`,
      );
    }
    if ((status.helper as Record<string, unknown>).error) {
      process.stdout.write(`Helper diagnostic error: ${(status.helper as Record<string, unknown>).error}\n`);
    }
  }
  if (!(status.node as Record<string, unknown>).supported || !(status.helper as Record<string, unknown>).present) {
    process.exitCode = 1;
  }
}

async function probe(): Promise<void> {
  const helper = helperPath();
  if (!fs.existsSync(helper)) {
    throw new Error(`Helper executable not found: ${helper}`);
  }
  const result = await runHelperRequests(helper, ["diagnostic_state", "list_windows", "desktop_get_screenshot", "close"], 15_000);
  const replies = result.replies as Record<string, HelperReply>;
  const screenshot = replies.desktop_get_screenshot?.result;
  process.stdout.write(`${JSON.stringify({
    diagnostic_state: replies.diagnostic_state?.result ?? replies.diagnostic_state?.error,
    list_windows: replies.list_windows?.result ?? replies.list_windows?.error,
    desktop_get_screenshot: summarizeScreenshot(screenshot ?? replies.desktop_get_screenshot?.error),
    close: replies.close?.result ?? replies.close?.error,
  }, null, 2)}\n`);
}

async function interactiveRepl(): Promise<void> {
  const bridge = createWiredBridge(process.stderr);
  const kernel = new ReplKernel({ bridge, bannerCode: createCuaBanner() });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "open-cua> " });
  let closed = false;
  const shutdown = async () => {
    if (closed) {
      return;
    }
    closed = true;
    await bridge.close().catch(() => undefined);
  };
  rl.on("close", () => {
    void shutdown();
  });
  process.stdout.write("open-cua JavaScript REPL (cua preloaded); .exit exits, .reset resets\n");
  rl.prompt();
  rl.on("line", (line) => {
    void (async () => {
      const trimmed = line.trim();
      if (trimmed === ".exit") {
        rl.close();
        return;
      }
      if (trimmed === ".reset") {
        process.stdout.write(`${await kernel.reset()}\n`);
        rl.prompt();
        return;
      }
      const result = await kernel.execute(line);
      for (const output of result.outputs) {
        if (output.type === "text" || output.type === "contentItem") {
          process.stdout.write(output.text ?? "");
        } else if (output.type === "image") {
          process.stdout.write(`<image ${output.mimeType}, ${output.bytes?.byteLength ?? 0} bytes>\n`);
        }
      }
      if (result.isError) {
        process.stdout.write(`Error: ${result.error}\n`);
      } else if (result.value !== undefined) {
        process.stdout.write(`${inspect(result.value, { depth: 4, colors: true })}\n`);
      }
      rl.prompt();
    })();
  });
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const command = argv[0] ?? "help";
  const json = argv.includes("--json");
  switch (command) {
    case "mcp": {
      const server = await createServer(process.stderr);
      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) {
          return;
        }
        shuttingDown = true;
        server.close();
        void server.bridge.close().catch(() => undefined);
      };
      process.stdin.once("end", shutdown);
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      server.start();
      return;
    }
    case "doctor":
      await doctor(json);
      return;
    case "probe":
      await probe();
      return;
    case "repl":
      await interactiveRepl();
      return;
    case "help":
    case "--help":
    case "-h":
      process.stdout.write("Usage: open-cua <mcp|doctor|probe|repl> [--json]\n");
      return;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === path.resolve(pathFromFileUrl(import.meta.url))) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

export { main, projectRoot, helperPath, runHelperRequests, createServer as createOpenCuaMcpServer };
