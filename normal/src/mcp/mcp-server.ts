import { inspect } from "node:util";
import type { Readable, Writable } from "node:stream";
import type { OutputEvent, TrustedServiceResponse, TurnMetadata } from "../shared/index.js";
import { ReplKernel } from "./repl-kernel.js";
import { TrustedServiceBridge } from "./trusted-bridge.js";

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "open-cua";
const SERVER_VERSION = "1.0.0";

type JsonRpcId = string | number | null;

interface JsonRpcIncoming {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface OpenCuaMcpServerOptions {
  kernel?: ReplKernel;
  bridge?: TrustedServiceBridge;
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
  instructions?: string;
}

class InvalidParamsError extends Error {}

class MethodNotFoundError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertObject(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new InvalidParamsError(`${name} arguments must be an object`);
  }
  return value;
}

function assertExactKeys(args: Record<string, unknown>, allowed: string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new InvalidParamsError(`Unexpected argument: ${key}`);
    }
  }
}

function assertString(value: unknown, name: string, minLength = 0, maxLength = Infinity): string {
  if (typeof value !== "string" || value.length < minLength || value.length > maxLength) {
    const length = minLength > 0 ? ` with length ${minLength}..${maxLength === Infinity ? "unbounded" : maxLength}` : "";
    throw new InvalidParamsError(`${name} must be a string${length}`);
  }
  return value;
}

function assertBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new InvalidParamsError(`${name} must be a boolean`);
  }
  return value;
}

function textContent(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

function normalizeText(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function bytesFromUnknown(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "number")) {
    return new Uint8Array(value);
  }
  return undefined;
}

function imageFromDataUrl(url: string): { bytes: Uint8Array; mimeType: string } | undefined {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(url);
  if (!match) {
    return undefined;
  }
  return { bytes: new Uint8Array(Buffer.from(match[2], "base64")), mimeType: match[1].toLowerCase() };
}

function imageContent(bytes: Uint8Array, mimeType: string, detail?: string): Record<string, unknown> {
  return {
    type: "image",
    data: Buffer.from(bytes).toString("base64"),
    mimeType,
    ...(detail ? { _meta: { "codex/imageDetail": detail } } : {}),
  };
}

function outputsToMcpContent(outputs: OutputEvent[]): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown> & { groupKey?: string }> = [];
  for (const output of outputs) {
    if (output.type === "image" && output.bytes && output.mimeType) {
      content.push(imageContent(output.bytes, output.mimeType, output.detail));
      continue;
    }
    const text = output.type === "text" || output.type === "contentItem" ? output.text : undefined;
    if (text === undefined) {
      continue;
    }

    const groupKey = output.type === "text" ? `text:${output.itemId ?? ""}` : `content-item:${content.length}`;
    const previous = content[content.length - 1];
    if (previous?.type === "text" && previous.groupKey === groupKey) {
      previous.text = `${previous.text as string}${text}`;
    } else {
      content.push({ type: "text", text, groupKey });
    }
  }
  return content.map(({ groupKey: _groupKey, ...entry }) => {
    if (entry.type === "text" && typeof entry.text === "string") {
      entry.text = normalizeText(entry.text);
    }
    return entry;
  });
}

function formatTextValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return inspect(value, { depth: 5, colors: false, compact: 3, breakLength: 100 });
}

function stripLargeImageFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripLargeImageFields);
  }
  if (!isRecord(value)) {
    if (value instanceof Uint8Array) {
      return `<${value.byteLength} bytes>`;
    }
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "bytes" && bytesFromUnknown(entry)) || (key === "url" && typeof entry === "string" && entry.startsWith("data:image/"))) {
      result[key] = key === "bytes" ? `<${bytesFromUnknown(entry)?.byteLength ?? 0} bytes>` : "<image data URL>";
    } else {
      result[key] = stripLargeImageFields(entry);
    }
  }
  return result;
}

function trustedErrorText(response: TrustedServiceResponse): string {
  return response.ok ? "" : `${response.error.code}: ${response.error.message}`;
}

export class OpenCuaMcpServer {
  readonly kernel: ReplKernel;
  readonly bridge: TrustedServiceBridge;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly errorOutput: Writable;
  private readonly instructions: string;
  private buffer = "";
  private listening = false;
  private lastObserved?: { window?: Record<string, unknown>; screenshotId?: string; width: number; height: number };
  private readonly onData = (chunk: string): void => {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) {
        break;
      }
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) {
        void this.handleLine(line);
      }
    }
  };

  constructor(options: OpenCuaMcpServerOptions = {}) {
    this.bridge = options.bridge ?? options.kernel?.bridge ?? new TrustedServiceBridge();
    this.kernel = options.kernel ?? new ReplKernel({ bridge: this.bridge });
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errorOutput = options.errorOutput ?? process.stderr;
    this.instructions =
      options.instructions ??
      "FAST WORKFLOW (do NOT inspect files or write scripts): 1) Call cua_observe() once to see open windows + screenshot. 2) Call cua_act({window, actions:[...]}) — it focuses the window, maps 0..1000 normalized coords automatically, supports type_human for real-time human typing, and auto-returns the updated screenshot in 1 turn! Use js / cua_action only when you need custom scripting or CDP browser control.";
  }

  start(): void {
    if (this.listening) {
      return;
    }
    this.listening = true;
    this.input.setEncoding("utf8");
    this.input.on("data", this.onData);
    this.input.resume?.();
  }

  close(): void {
    this.input.removeListener("data", this.onData);
    this.listening = false;
  }

  private logDiagnostic(message: string): void {
    this.errorOutput.write(`[open-cua-mcp] ${message}\n`);
  }

  private writeMessage(message: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private writeError(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  private async handleLine(line: string): Promise<void> {
    let message: JsonRpcIncoming;
    try {
      message = JSON.parse(line) as JsonRpcIncoming;
    } catch {
      this.writeError(null, -32700, "Parse error");
      return;
    }

    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      if (message.id !== undefined) {
        this.writeError(this.normalizeId(message.id), -32600, "Invalid JSON-RPC request");
      }
      return;
    }

    const isNotification = message.id === undefined;
    try {
      const result = await this.handleRequest(message.method, message.params);
      if (!isNotification) {
        this.writeMessage({ jsonrpc: "2.0", id: this.normalizeId(message.id), result });
      }
    } catch (error) {
      if (isNotification) {
        this.logDiagnostic(error instanceof Error ? error.message : String(error));
        return;
      }
      if (error instanceof InvalidParamsError) {
        this.writeError(this.normalizeId(message.id), -32602, error.message);
      } else if (error instanceof MethodNotFoundError) {
        this.writeError(this.normalizeId(message.id), -32601, error.message);
      } else {
        this.writeError(this.normalizeId(message.id), -32603, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private normalizeId(id: unknown): JsonRpcId {
    if (typeof id === "string" || typeof id === "number" || id === null) {
      return id;
    }
    return String(id);
  }

  private async handleRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: this.instructions,
        };
      case "notifications/initialized":
      case "initialized":
        return undefined;
      case "ping":
        return {};
      case "tools/list":
        return { tools: this.toolDefinitions() };
      case "tools/call":
        return this.callTool(params);
      default:
        if (method.startsWith("notifications/")) {
          return undefined;
        }
        throw new MethodNotFoundError(`Method not found: ${method}`);
    }
  }

  private toolDefinitions(): Array<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = [
      {
        name: "js",
        description:
          "Execute JavaScript in the persistent REPL kernel. Preloaded globals: cua (listWindows, listApps, launchApp, activateWindow, getWindowState, desktopScreenshot, action, browser), " +
          "nodeRepl (emitImage, write, cwd, tmpDir, env, rpc), Buffer, setTimeout, clearTimeout, sleep(ms), and await importModule('node:fs').",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["code"],
          properties: {
            code: { type: "string" },
            timeout_ms: { type: "integer", minimum: 1 },
            title: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
      },
      {
        name: "js_add_node_module_dir",
        description: "Add a Node module search directory to the REPL kernel.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["path"],
          properties: { path: { type: "string", minLength: 1 } },
        },
      },
      {
        name: "js_reset",
        description: "Reset the persistent JavaScript kernel.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        inputSchema: { type: "object", additionalProperties: false, properties: {} },
      },
      {
        name: "turn_ended",
        description: "Notify trusted services that an agent turn ended.",
        annotations: { idempotentHint: true },
        _meta: { ui: { visibility: [] } },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["hook_event_name", "session_id", "turn_id"],
          properties: {
            hook_event_name: { type: "string", minLength: 1 },
            session_id: { type: "string", minLength: 1 },
            turn_id: { type: "string", minLength: 1 },
          },
        },
      },
    ];

    if (this.bridge.hasService("sky")) {
      tools.push(
        {
          name: "cua_observe",
          description:
            "START HERE: Returns open windows + a screenshot (and optional UIA accessibility text) in ONE call. All click/move/drag x,y coords in cua_act use NORMALIZED 0..1000 coords (0,0=top-left, 1000,1000=bottom-right of the returned image).",
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              window: { anyOf: [{ type: "string" }, { type: "integer" }], description: "Optional window title substring or numeric ID (omit for full desktop)." },
              include_text: { type: "boolean", description: "Include UIA accessibility element tree (default: false for speed)." },
            },
          },
        },
        {
          name: "cua_act",
          description:
            "PREFERRED ACTION TOOL: Focuses window (if given), runs an atomic batch of actions, and AUTOMATICALLY returns a fresh screenshot after executing (1 turn instead of 2!). " +
            "All x,y coords are NORMALIZED 0..1000 of the last observed frame. " +
            "Examples: [{\"op\":\"click\",\"x\":500,\"y\":350}, {\"op\":\"type_human\",\"text\":\"Hello!\",\"wpm\":80}] or [{\"op\":\"key\",\"keys\":[\"ctrl\",\"a\"]}, {\"op\":\"type\",\"text\":\"hi\"}]. " +
            "Ops: click({op:'click',x,y,button?,count?}), click_element({op:'click_element',element_index}), move, drag({op:'drag',from_x,from_y,to_x,to_y}), scroll({op:'scroll',x?,y?,notches}), " +
            "type({op:'type',text}), type_human({op:'type_human',text,wpm?,typo_rate?}), paste({op:'paste',text}), key({op:'key',keys:['ctrl','c']}), " +
            "hold_key({op:'hold_key',key?|keys?,duration_ms}), hold_mouse({op:'hold_mouse',button?,duration_ms}), move_relative({op:'move_relative',dx,dy,steps?}), " +
            "activate({op:'activate',window}), launch({op:'launch',app}), wait({op:'wait',ms}).",
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["actions"],
            properties: {
              actions: { type: "array", items: { type: "object" }, minItems: 1 },
              window: { anyOf: [{ type: "string" }, { type: "integer" }] },
              observe_after: { type: "boolean", description: "Return fresh screenshot after actions finish (default: true)." },
              settle_ms: { type: "integer", minimum: 0, maximum: 5000, description: "Wait ms before post-action screenshot (default: 150)." },
            },
          },
        },
        {
          name: "cua_list_windows",
          description: "List open Windows windows available for Computer Use.",
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { type: "object", additionalProperties: false, properties: {} },
        },
        {
          name: "cua_window_state",
          description: "Capture screenshot and accessibility state for a Windows window.",
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["window_id"],
            properties: {
              window_id: { type: "integer", minimum: 0 },
              app: { type: "string", minLength: 1 },
              include_screenshot: { type: "boolean" },
              include_text: { type: "boolean" },
            },
          },
        },
        {
          name: "cua_desktop_screenshot",
          description: "Capture the full desktop screenshot.",
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { type: "object", additionalProperties: false, properties: {} },
        },
        {
          name: "cua_action",
          description:
            "Dispatch a validated window or desktop action through the trusted sky service. " +
            "Supported snake_case methods: list_windows, list_apps, launch_app({app}), activate_window({window}), " +
            "get_window_state({window,include_screenshot?,include_text?}), click({window,x,y,mouse_button?,click_count?,screenshotId?}), " +
            "move({window,x,y,screenshotId?}), drag({window,from_x,from_y,to_x,to_y,screenshotId?}), scroll({window,x,y,scrollX?,scrollY?,screenshotId?}), " +
            "click_element({window,element_index,mouse_button?,click_count?}), scroll_element({window,element_index,direction,pages?}), " +
            "set_value({window,element_index,value}), perform_secondary_action({window,element_index,action}), " +
            "press_key({window,key}), hold_key({window,key?|keys?,duration_ms}), hold_mouse({window,mouse_button?,duration_ms}), " +
            "move_relative({window,dx,dy,steps?}), type_text({window,text}), paste({window,text,format?}), diagnostic_state(). " +
            "Pass window as the {id,app,...} object from cua_list_windows.",
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["method", "params"],
            properties: {
              method: { type: "string", minLength: 1 },
              params: { type: "object" },
            },
          },
        },
      );
    }
    return tools;
  }

  private validateToolArguments(name: string, args: Record<string, unknown>): void {
    switch (name) {
      case "js":
        assertExactKeys(args, ["code", "timeout_ms", "title"]);
        assertString(args.code, "code");
        if (args.timeout_ms !== undefined && (!Number.isInteger(args.timeout_ms) || (args.timeout_ms as number) < 1)) {
          throw new InvalidParamsError("timeout_ms must be an integer greater than or equal to 1");
        }
        if (args.title !== undefined) {
          assertString(args.title, "title", 1, 80);
        }
        return;
      case "js_add_node_module_dir":
        assertExactKeys(args, ["path"]);
        assertString(args.path, "path", 1);
        return;
      case "js_reset":
      case "cua_list_windows":
      case "cua_desktop_screenshot":
        assertExactKeys(args, []);
        return;
      case "turn_ended":
        assertExactKeys(args, ["hook_event_name", "session_id", "turn_id"]);
        assertString(args.hook_event_name, "hook_event_name", 1);
        assertString(args.session_id, "session_id", 1);
        assertString(args.turn_id, "turn_id", 1);
        return;
      case "cua_observe":
        assertExactKeys(args, ["window", "include_text"]);
        if (args.include_text !== undefined) {
          assertBoolean(args.include_text, "include_text");
        }
        return;
      case "cua_act":
        assertExactKeys(args, ["actions", "window", "observe_after", "settle_ms"]);
        if (!Array.isArray(args.actions) || args.actions.length === 0) {
          throw new InvalidParamsError("actions must be a non-empty array");
        }
        if (args.observe_after !== undefined) {
          assertBoolean(args.observe_after, "observe_after");
        }
        return;
      case "cua_window_state":
        assertExactKeys(args, ["window_id", "app", "include_screenshot", "include_text"]);
        if (!Number.isInteger(args.window_id) || (args.window_id as number) < 0) {
          throw new InvalidParamsError("window_id must be a non-negative integer");
        }
        if (args.app !== undefined) {
          assertString(args.app, "app", 1);
        }
        if (args.include_screenshot !== undefined) {
          assertBoolean(args.include_screenshot, "include_screenshot");
        }
        if (args.include_text !== undefined) {
          assertBoolean(args.include_text, "include_text");
        }
        return;
      case "cua_action":
        assertExactKeys(args, ["method", "params"]);
        assertString(args.method, "method", 1);
        if (!isRecord(args.params)) {
          throw new InvalidParamsError("params must be an object");
        }
        return;
      default:
        throw new InvalidParamsError(`Unknown tool: ${name}`);
    }
  }

  private async callTool(params: unknown): Promise<Record<string, unknown>> {
    const call = assertObject(params, "tools/call");
    const name = assertString(call.name, "name", 1);
    const args = assertObject(call.arguments ?? {}, "tool");
    const meta = isRecord(call._meta) ? (call._meta as TurnMetadata) : undefined;
    this.validateToolArguments(name, args);

    if (name.startsWith("cua_") && !this.bridge.hasService("sky")) {
      throw new InvalidParamsError(`Unknown tool: ${name}`);
    }

    switch (name) {
      case "js":
        return this.callJs(args, meta);
      case "js_add_node_module_dir":
        return {
          content: [textContent(String(this.kernel.addModuleDir(args.path as string)))],
          isError: false,
        };
      case "js_reset":
        return { content: [textContent(await this.kernel.reset())], isError: false };
      case "turn_ended":
        return this.callTurnEnded(args);
      case "cua_observe":
        return this.callCuaObserve(args, meta);
      case "cua_act":
        return this.callCuaAct(args, meta);
      case "cua_list_windows":
        return this.callCuaListWindows(meta);
      case "cua_window_state":
        return this.callCuaWindowState(args, meta);
      case "cua_desktop_screenshot":
        return this.callCuaDesktopScreenshot(meta);
      case "cua_action":
        return this.callCuaAction(args, meta);
      default:
        throw new InvalidParamsError(`Unknown tool: ${name}`);
    }
  }

  private async callJs(args: Record<string, unknown>, meta?: TurnMetadata): Promise<Record<string, unknown>> {
    const result = await this.kernel.execute(args.code as string, {
      timeoutMs: args.timeout_ms as number | undefined,
      title: args.title as string | undefined,
      meta,
    });
    const content = outputsToMcpContent(result.outputs);
    if (!result.isError && content.length === 0) {
      content.push(textContent(result.value === undefined ? "" : formatTextValue(result.value)));
    }
    if (result.isError) {
      content.push(textContent(result.error ?? "Unknown JavaScript execution error"));
    }
    return {
      content,
      isError: result.isError,
      _meta: {
        "codex/nodeReplExecutionDurationMs": result.durationMs,
        ...(result.isError ? { "codex/telemetry.error_code": result.timedOut ? "execution_timeout" : "javascript_error" } : {}),
      },
    };
  }

  private async callTurnEnded(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.bridge.broadcastTurnEnded(
      args.session_id as string,
      args.turn_id as string,
      args.hook_event_name as string,
    );
    if (!response.ok) {
      return { content: [textContent(trustedErrorText(response))], isError: true };
    }
    return { content: [textContent("{}")], isError: false };
  }

  private async invokeSky(method: string, params?: unknown, meta?: TurnMetadata): Promise<unknown> {
    const response = await this.bridge.rpc("sky", {
      type: "execute",
      method,
      args: params === undefined ? [] : [params],
    }, meta);
    if (!response.ok) {
      throw new Error(trustedErrorText(response));
    }
    return response.value;
  }

  private trustedCallError(error: unknown): Record<string, unknown> {
    return { content: [textContent(error instanceof Error ? error.message : String(error))], isError: true };
  }

  private async callCuaListWindows(meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const windows = await this.invokeSky("list_windows", undefined, meta);
      return { content: [textContent(formatTextValue(windows ?? []))], isError: false };
    } catch (error) {
      return this.trustedCallError(error);
    }
  }

  private async callCuaWindowState(args: Record<string, unknown>, meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const includeScreenshot = args.include_screenshot !== false;
      const includeText = args.include_text !== false;
      let window: Record<string, unknown> = { id: args.window_id, ...(args.app ? { app: args.app } : {}) };
      if (!args.app) {
        const windows = await this.invokeSky("list_windows", undefined, meta);
        const match = Array.isArray(windows)
          ? windows.find((candidate) => isRecord(candidate) && candidate.id === args.window_id)
          : undefined;
        if (!isRecord(match)) {
          throw new Error(`No open window found with window_id ${args.window_id as number}`);
        }
        window = match;
      }
      const state = await this.invokeSky("get_window_state", {
        window,
        include_screenshot: includeScreenshot,
        include_text: includeText,
      }, meta);
      return this.windowStateContent(state, includeScreenshot);
    } catch (error) {
      return this.trustedCallError(error);
    }
  }

  private windowStateContent(state: unknown, includeScreenshot: boolean): Record<string, unknown> {
    const content: Array<Record<string, unknown>> = [];
    if (isRecord(state) && includeScreenshot && Array.isArray(state.screenshots)) {
      for (const screenshot of state.screenshots) {
        if (!isRecord(screenshot)) {
          continue;
        }
        const bytes = bytesFromUnknown(screenshot.bytes);
        if (bytes) {
          content.push(imageContent(bytes, typeof screenshot.mimeType === "string" ? screenshot.mimeType : "image/jpeg"));
          continue;
        }
        if (typeof screenshot.url === "string") {
          const decoded = imageFromDataUrl(screenshot.url);
          if (decoded) {
            content.push(imageContent(decoded.bytes, decoded.mimeType));
          }
        }
      }
    }
    content.unshift(textContent(formatTextValue(stripLargeImageFields(state ?? {}))));
    return { content, isError: false };
  }

  private async callCuaDesktopScreenshot(meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const screenshot = await this.invokeSky("desktop_get_screenshot", undefined, meta);
      const content: Array<Record<string, unknown>> = [];
      if (isRecord(screenshot)) {
        const bytes = bytesFromUnknown(screenshot.bytes);
        const decoded = !bytes && typeof screenshot.url === "string" ? imageFromDataUrl(screenshot.url) : undefined;
        const imageBytes = bytes ?? decoded?.bytes;
        if (imageBytes) {
          content.push(imageContent(imageBytes, decoded?.mimeType ?? (typeof screenshot.mimeType === "string" ? screenshot.mimeType : "image/jpeg")));
        }
      }
      content.unshift(textContent(formatTextValue(stripLargeImageFields(screenshot ?? {}))));
      return { content, isError: false };
    } catch (error) {
      return this.trustedCallError(error);
    }
  }

  private async resolveWindowHint(hint: unknown, meta?: TurnMetadata): Promise<{ list: Array<Record<string, unknown>>; target?: Record<string, unknown> }> {
    const raw = await this.invokeSky("list_windows", undefined, meta);
    const list = Array.isArray(raw) ? raw.filter((entry): entry is Record<string, unknown> => isRecord(entry)) : [];
    if (hint === undefined || hint === null || hint === "") {
      return { list };
    }
    if (typeof hint === "number") {
      return { list, target: list.find((w) => w.id === hint) };
    }
    const needle = String(hint).trim().toLowerCase();
    const numeric = Number(needle);
    const target = list.find((w) =>
      (Number.isInteger(numeric) && w.id === numeric) ||
      String(w.title ?? "").toLowerCase().includes(needle) ||
      String(w.processName ?? "").toLowerCase().includes(needle),
    );
    return { list, target };
  }

  private async callCuaObserve(args: Record<string, unknown>, meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const includeText = args.include_text === true;
      const { list, target } = await this.resolveWindowHint(args.window, meta);
      const compactWins = list.slice(0, 12).map((w) => ({
        id: w.id,
        title: w.title,
        processName: w.processName,
        focused: w.focused,
        bounds: w.bounds,
      }));
      if (target) {
        const state = await this.invokeSky("get_window_state", { window: target, include_screenshot: true, include_text: includeText }, meta);
        const shot = isRecord(state) && Array.isArray(state.screenshots) && isRecord(state.screenshots[0]) ? state.screenshots[0] : undefined;
        const w = typeof shot?.width === "number" ? shot.width : (isRecord(target.bounds) && typeof target.bounds.width === "number" ? target.bounds.width : 1920);
        const h = typeof shot?.height === "number" ? shot.height : (isRecord(target.bounds) && typeof target.bounds.height === "number" ? target.bounds.height : 1080);
        this.lastObserved = { window: target, screenshotId: typeof shot?.id === "string" ? shot.id : undefined, width: w, height: h };
        const res = this.windowStateContent(state, true);
        const content = (res.content as Array<Record<string, unknown>>) ?? [];
        const header = {
          coords: "0..1000 normalized (0,0=top-left, 1000,1000=bottom-right)",
          target: { id: target.id, title: target.title, width: w, height: h, screenshotId: this.lastObserved.screenshotId },
          windows: compactWins,
          ...(includeText && isRecord(state) ? { accessibility: state.accessibility } : {}),
        };
        content[0] = textContent(JSON.stringify(header));
        return { content, isError: false };
      }
      const shot = await this.invokeSky("desktop_get_screenshot", undefined, meta);
      const w = isRecord(shot) && typeof shot.width === "number" ? shot.width : 1920;
      const h = isRecord(shot) && typeof shot.height === "number" ? shot.height : 1080;
      this.lastObserved = { window: undefined, screenshotId: isRecord(shot) && typeof shot.id === "string" ? shot.id : undefined, width: w, height: h };
      const content: Array<Record<string, unknown>> = [
        textContent(JSON.stringify({ coords: "0..1000 normalized (0,0=top-left, 1000,1000=bottom-right)", desktop: { width: w, height: h }, windows: compactWins })),
      ];
      if (isRecord(shot)) {
        const bytes = bytesFromUnknown(shot.bytes);
        const decoded = !bytes && typeof shot.url === "string" ? imageFromDataUrl(shot.url) : undefined;
        const imageBytes = bytes ?? decoded?.bytes;
        if (imageBytes) {
          content.push(imageContent(imageBytes, decoded?.mimeType ?? (typeof shot.mimeType === "string" ? shot.mimeType : "image/jpeg")));
        }
      }
      return { content, isError: false };
    } catch (error) {
      return this.trustedCallError(error);
    }
  }

  private async typeHumanViaSky(
    text: string,
    wpm: number,
    typoRate: number,
    win: Record<string, unknown> | undefined,
    meta?: TurnMetadata,
  ): Promise<void> {
    const clampedWpm = Math.max(20, Math.min(200, Math.round(wpm)));
    const baseMs = 60_000 / (clampedWpm * 5);
    const qwerty: Record<string, string> = {
      a: "qwsz", b: "vghn", c: "xdfv", d: "erfcxs", e: "wsdr", f: "rtgvcd", g: "tyhbvf",
      h: "yujnbg", i: "ujko", j: "uikmnh", k: "iolmj", l: "opk", m: "njk", n: "bhjm",
      o: "iklp", p: "ol", q: "wa", r: "edft", s: "wedxza", t: "rfgy", u: "yhji",
      v: "cfgb", w: "qase", x: "zsdc", y: "tghu", z: "asx",
    };
    const neighborKey = (ch: string) => {
      const pool = qwerty[ch.toLowerCase()] ?? "etaoin";
      const pick = pool[Math.floor(Math.random() * pool.length)];
      return ch === ch.toUpperCase() && ch !== ch.toLowerCase() ? pick.toUpperCase() : pick;
    };
    const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());
    const sendChar = async (ch: string) => {
      if (ch === "\n") {
        await this.invokeSky(win ? "press_key" : "desktop_press_key", win ? { window: win, key: "Enter" } : { key: "Enter" }, meta);
      } else if (ch === " ") {
        await this.invokeSky(win ? "press_key" : "desktop_press_key", win ? { window: win, key: "Space" } : { key: "Space" }, meta);
      } else if (ch === "\t") {
        await this.invokeSky(win ? "press_key" : "desktop_press_key", win ? { window: win, key: "Tab" } : { key: "Tab" }, meta);
      } else {
        await this.invokeSky(win ? "type_text" : "desktop_type_text", win ? { window: win, text: ch } : { text: ch }, meta);
      }
    };

    const chars = Array.from(text.replace(/\r/g, ""));
    let burstMult = 1.0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (i % 7 === 0) burstMult = 0.78 + Math.random() * 0.44;

      if (typoRate > 0 && /[a-zA-Z]/.test(ch) && Math.random() < typoRate) {
        const overshoot = Math.min(chars.length - i - 1, Math.random() < 0.45 ? 0 : (Math.random() < 0.7 ? 1 : 2));
        await sendChar(neighborKey(ch));
        await sleep(Math.round(baseMs * (0.7 + Math.random() * 0.5)));
        for (let k = 1; k <= overshoot; k++) {
          await sendChar(chars[i + k]);
          await sleep(Math.round(baseMs * (0.65 + Math.random() * 0.5)));
        }
        await sleep(160 + Math.floor(Math.random() * 260));
        for (let b = 0; b <= overshoot; b++) {
          await this.invokeSky(win ? "press_key" : "desktop_press_key", win ? { window: win, key: "BackSpace" } : { key: "BackSpace" }, meta);
          await sleep(55 + Math.floor(Math.random() * 75));
        }
        await sleep(90 + Math.floor(Math.random() * 140));
      }

      const sendStart = Date.now();
      await sendChar(ch);
      const sendElapsed = Date.now() - sendStart;

      let targetGap = baseMs * burstMult * (0.65 + (Math.random() + Math.random()) * 0.35);
      const next = chars[i + 1];
      if ((ch === "." || ch === "!" || ch === "?") && (next === " " || next === "\n" || next === undefined)) {
        targetGap += Math.random() < 0.25 ? (2200 + Math.random() * 2200) : (550 + Math.random() * 1500);
      } else if (ch === "," || ch === ";" || ch === ":") {
        targetGap += 180 + Math.random() * 360;
      } else if (ch === "\n") {
        targetGap += next === "\n" ? (150 + Math.random() * 250) : (1400 + Math.random() * 2400);
      } else if (ch === " " && Math.random() < 0.05) {
        targetGap += 450 + Math.random() * 900;
      }
      await sleep(Math.round(targetGap - sendElapsed));
    }
  }

  private async callCuaAct(args: Record<string, unknown>, meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const actions = args.actions as Array<Record<string, unknown>>;
      let win = this.lastObserved?.window;
      if (args.window !== undefined) {
        const resolved = await this.resolveWindowHint(args.window, meta);
        if (resolved.target) {
          win = resolved.target;
          await this.invokeSky("activate_window", { window: win }, meta);
        }
      }
      const frameW = this.lastObserved?.width ?? (win && isRecord(win.bounds) && typeof win.bounds.width === "number" ? win.bounds.width : 1920);
      const frameH = this.lastObserved?.height ?? (win && isRecord(win.bounds) && typeof win.bounds.height === "number" ? win.bounds.height : 1080);
      const mapX = (nx: number) => Math.round((Math.max(0, Math.min(1000, nx)) / 1000) * Math.max(1, frameW - 1));
      const mapY = (ny: number) => Math.round((Math.max(0, Math.min(1000, ny)) / 1000) * Math.max(1, frameH - 1));
      const sid = this.lastObserved?.screenshotId;
      const results: Array<{ op: string; ok: boolean }> = [];

      for (const item of actions) {
        if (!isRecord(item) || typeof item.op !== "string") continue;
        const op = item.op.trim().toLowerCase();
        switch (op) {
          case "launch":
            await this.invokeSky("launch_app", { app: String(item.app ?? "") }, meta);
            break;
          case "activate": {
            const res = await this.resolveWindowHint(item.window, meta);
            if (res.target) {
              win = res.target;
              await this.invokeSky("activate_window", { window: win }, meta);
            }
            break;
          }
          case "click": {
            const x = mapX(Number(item.x ?? 500));
            const y = mapY(Number(item.y ?? 500));
            const btn = typeof item.button === "string" ? item.button : "left";
            const count = typeof item.count === "number" ? item.count : 1;
            await this.invokeSky(
              win ? "click" : "desktop_click",
              win ? { window: win, x, y, mouse_button: btn, click_count: count, ...(sid ? { screenshotId: sid } : {}) } : { x, y, mouse_button: btn, click_count: count },
              meta,
            );
            break;
          }
          case "click_element":
            if (!win) throw new Error("click_element requires a target window");
            await this.invokeSky("click_element", { window: win, element_index: Number(item.element_index), mouse_button: item.button ?? "left", click_count: item.count ?? 1 }, meta);
            break;
          case "move": {
            const x = mapX(Number(item.x ?? 500));
            const y = mapY(Number(item.y ?? 500));
            await this.invokeSky(win ? "move" : "desktop_move", win ? { window: win, x, y, ...(sid ? { screenshotId: sid } : {}) } : { x, y }, meta);
            break;
          }
          case "drag": {
            const fx = mapX(Number(item.from_x ?? 0)), fy = mapY(Number(item.from_y ?? 0));
            const tx = mapX(Number(item.to_x ?? 0)), ty = mapY(Number(item.to_y ?? 0));
            await this.invokeSky(
              win ? "drag" : "desktop_drag",
              win ? { window: win, from_x: fx, from_y: fy, to_x: tx, to_y: ty, ...(sid ? { screenshotId: sid } : {}) } : { path: [{ x: fx, y: fy }, { x: tx, y: ty }] },
              meta,
            );
            break;
          }
          case "scroll": {
            const x = mapX(Number(item.x ?? 500));
            const y = mapY(Number(item.y ?? 500));
            const notches = Number(item.notches ?? -3);
            await this.invokeSky(
              win ? "scroll" : "desktop_scroll",
              win ? { window: win, x, y, scrollY: notches, ...(sid ? { screenshotId: sid } : {}) } : { x, y, notches },
              meta,
            );
            break;
          }
          case "type":
          case "type_human": {
            const txt = String(item.text ?? "");
            const human = op === "type_human" || item.human === true;
            if (human) {
              const typoRate = item.typo_rate !== undefined ? Number(item.typo_rate) : 0.035;
              await this.typeHumanViaSky(txt, Number(item.wpm ?? 75), typoRate, win, meta);
            } else {
              await this.invokeSky(win ? "type_text" : "desktop_type_text", win ? { window: win, text: txt } : { text: txt }, meta);
            }
            break;
          }
          case "paste":
            await this.invokeSky(win ? "paste" : "desktop_paste", win ? { window: win, text: String(item.text ?? "") } : { text: String(item.text ?? "") }, meta);
            break;
          case "key":
          case "press_key": {
            const keyStr = Array.isArray(item.keys) ? item.keys.map(String).join("+") : String(item.key ?? "");
            await this.invokeSky(win ? "press_key" : "desktop_press_key", win ? { window: win, key: keyStr } : { key: keyStr }, meta);
            break;
          }
          case "hold_key":
            if (!win) throw new Error("hold_key requires a target window");
            await this.invokeSky("hold_key", { window: win, key: item.key, keys: item.keys, duration_ms: Number(item.duration_ms ?? 500) }, meta);
            break;
          case "hold_mouse":
            if (!win) throw new Error("hold_mouse requires a target window");
            await this.invokeSky("hold_mouse", { window: win, mouse_button: item.button ?? "left", duration_ms: Number(item.duration_ms ?? 500) }, meta);
            break;
          case "move_relative":
            if (!win) throw new Error("move_relative requires a target window");
            await this.invokeSky("move_relative", { window: win, dx: Number(item.dx ?? 0), dy: Number(item.dy ?? 0), steps: Number(item.steps ?? 8) }, meta);
            break;
          case "wait":
            await new Promise((r) => setTimeout(r, Math.max(10, Math.min(10_000, Number(item.ms ?? 250)))));
            break;
          default:
            throw new Error(`Unsupported cua_act op: ${op}`);
        }
        results.push({ op, ok: true });
      }

      if (args.observe_after === false) {
        return { content: [textContent(JSON.stringify({ steps: results }))], isError: false };
      }
      const settleMs = typeof args.settle_ms === "number" ? args.settle_ms : 150;
      if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
      const obs = await this.callCuaObserve({ window: win ? win.id : args.window, include_text: false }, meta);
      const content = (obs.content as Array<Record<string, unknown>>) ?? [];
      if (content[0] && typeof content[0].text === "string") {
        content[0].text = JSON.stringify({ steps: results, observed: JSON.parse(content[0].text) });
      }
      return { content, isError: Boolean(obs.isError) };
    } catch (error) {
      return this.trustedCallError(error);
    }
  }

  private async callCuaAction(args: Record<string, unknown>, meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const value = await this.invokeSky(args.method as string, args.params, meta);
      return { content: [textContent(formatTextValue(value ?? {}))], isError: false };
    } catch (error) {
      return this.trustedCallError(error);
    }
  }
}
