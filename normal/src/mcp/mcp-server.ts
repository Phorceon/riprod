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
      "Use cua_list_windows / cua_window_state / cua_desktop_screenshot / cua_action for direct Computer Use, or the js tool for persistent JavaScript execution with globals: cua, nodeRepl (including nodeRepl.emitImage), Buffer, setTimeout, clearTimeout, sleep(ms), and await importModule(specifier). Use js_reset for a fresh kernel.";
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

  private async callCuaAction(args: Record<string, unknown>, meta?: TurnMetadata): Promise<Record<string, unknown>> {
    try {
      const value = await this.invokeSky(args.method as string, args.params, meta);
      return { content: [textContent(formatTextValue(value ?? {}))], isError: false };
    } catch (error) {
      return this.trustedCallError(error);
    }
  }
}
