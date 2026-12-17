import type { Readable, Writable } from "node:stream";
import { normalizeAction } from "./cortex.js";
import { SkydiveRunner } from "./engine.js";
import type { Action, CortexConfig, Frame, Preset } from "./types.js";
import { WinDaemonClient, mapFrameActionToScreen } from "./win-bridge.js";

const PROTOCOL_VERSION = "2025-06-18";

export interface ThunderMcpServerOptions {
  daemon?: WinDaemonClient;
  cortexConfig?: CortexConfig;
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "thunder_observe",
    description:
      "START HERE: Returns open windows + a fast resized JPEG screenshot (~30ms) in ONE call. All click/move/drag x,y coordinates in thunder_act use NORMALIZED 0..1000 coords (0,0=top-left, 1000,1000=bottom-right of the returned image).",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        window: { anyOf: [{ type: "string" }, { type: "integer" }], description: "Optional window title substring or ID to capture (omit for full screen)." },
        max_side: { type: "integer", minimum: 128, maximum: 1920 },
      },
    },
  },
  {
    name: "thunder_act",
    description:
      "PREFERRED ACTION TOOL: Focuses window (if given), runs an atomic batch of actions, and AUTOMATICALLY returns a fresh screenshot after executing (1 turn instead of 2!). " +
      "All x,y coords are NORMALIZED 0..1000 of the last observed frame. " +
      "Examples: [{\"op\":\"click\",\"x\":500,\"y\":350}, {\"op\":\"type_human\",\"text\":\"Hello!\",\"wpm\":80}] or [{\"op\":\"key\",\"keys\":[\"ctrl\",\"a\"]}, {\"op\":\"type\",\"text\":\"hi\"}]. " +
      "Ops: click({op:'click',x,y,button?,count?}), move, drag({op:'drag',from_x,from_y,to_x,to_y}), scroll({op:'scroll',x?,y?,notches}), " +
      "type({op:'type',text,human?,wpm?,typo_rate?}), type_human({op:'type_human',text,wpm?,typo_rate?}), key({op:'key',keys:['ctrl','c']}), " +
      "hold_key({op:'hold_key',key?|keys?,duration_ms}), hold_mouse({op:'hold_mouse',button?,duration_ms}), move_relative({op:'move_relative',dx,dy,steps?}), " +
      "jump_place({op:'jump_place',count?}), activate({op:'activate',window}), launch({op:'launch',app}), wait({op:'wait',ms}).",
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
        abort_on_escape: { type: "boolean" },
      },
    },
  },
  {
    name: "thunder_windows",
    description: "List open visible windows with bounds and focus state (Windows & macOS).",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "thunder_capture",
    description: "Capture a fast resized JPEG screenshot (~30ms) with perceptual dHash and focus status.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        window: { anyOf: [{ type: "string" }, { type: "integer" }] },
        max_side: { type: "integer", minimum: 128, maximum: 1920 },
        quality: { type: "integer", minimum: 30, maximum: 95 },
      },
    },
  },
  {
    name: "thunder_exec",
    description:
      "Execute an atomic native batch of desktop/3D actions (normalized 0..1000 coords mapped to the target window or display). " +
      "Supported ops: click({op:'click',x,y,button?,count?}), move, drag, scroll, type({op:'type',text,human?,wpm?,typo_rate?}), type_human({op:'type_human',text,wpm?,typo_rate?}), key({op:'key',keys:['ctrl','c']}), " +
      "hold_key({op:'hold_key',key?|keys?,duration_ms}), hold_mouse({op:'hold_mouse',button?,duration_ms}), move_relative({op:'move_relative',dx,dy,steps?}), " +
      "jump_place({op:'jump_place',count?}), activate({op:'activate',window}), launch({op:'launch',app}), wait({op:'wait',ms}).",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["actions"],
      properties: {
        actions: { type: "array", items: { type: "object" }, minItems: 1 },
        window: { anyOf: [{ type: "string" }, { type: "integer" }] },
        abort_on_escape: { type: "boolean" },
      },
    },
  },
  {
    name: "thunder_run",
    description: "Run Thunder's autonomous async speculative-prefetch loop for a goal using the configured Cortex LLM.",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["goal"],
      properties: {
        goal: { type: "string", minLength: 1 },
        preset: { type: "string", enum: ["desktop", "minecraft"] },
        window: { anyOf: [{ type: "string" }, { type: "integer" }] },
        max_steps: { type: "integer", minimum: 1, maximum: 500 },
        max_cost: { type: "number", minimum: 0.001, maximum: 20 },
      },
    },
  },
  {
    name: "thunder_release_all",
    description: "Release all potentially held movement keys and mouse buttons.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];

export class ThunderMcpServer {
  private readonly daemon: WinDaemonClient;
  private readonly ownsDaemon: boolean;
  private readonly cortexConfig?: CortexConfig;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly errorOutput: Writable;
  private lastFrame?: Frame;
  private buf = "";
  private active = false;

  constructor(options: ThunderMcpServerOptions = {}) {
    this.daemon = options.daemon ?? new WinDaemonClient();
    this.ownsDaemon = !options.daemon;
    this.cortexConfig = options.cortexConfig;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errorOutput = options.errorOutput ?? process.stderr;
  }

  private readonly onData = (chunk: string) => {
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl === -1) break;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) void this.handleLine(line);
    }
  };

  start(): void {
    if (this.active) return;
    this.active = true;
    this.input.setEncoding("utf8");
    this.input.on("data", this.onData);
    this.input.resume?.();
  }

  async close(): Promise<void> {
    this.input.removeListener("data", this.onData);
    this.active = false;
    if (this.ownsDaemon) await this.daemon.close().catch(() => {});
  }

  private write(msg: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private async handleLine(line: string): Promise<void> {
    let req: JsonRpcReq;
    try {
      req = JSON.parse(line) as JsonRpcReq;
    } catch {
      this.write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") return;
    const isNotif = req.id === undefined;
    try {
      const result = await this.dispatch(req.method, req.params ?? {});
      if (!isNotif) this.write({ jsonrpc: "2.0", id: req.id ?? null, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isNotif) this.errorOutput.write(`[thunder-mcp] ${message}\n`);
      else this.write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32603, message } });
    }
  }

  async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "riprod-thunder", version: "1.0.0" },
          instructions:
            "FAST WORKFLOW (do NOT inspect files or write scripts): 1) Call thunder_observe() once to see windows + screen. 2) Call thunder_act({window, actions:[...]}) — it uses 0..1000 normalized coords and auto-returns the updated screenshot in 1 turn! Use type_human for natural real-time typing, type for instant text, key for chords.",
        };
      case "notifications/initialized":
      case "initialized":
        return undefined;
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOLS };
      case "tools/call":
        return this.callTool(String(params.name ?? ""), (params.arguments ?? {}) as Record<string, unknown>);
      default:
        if (method.startsWith("notifications/")) return undefined;
        throw new Error(`Method not found: ${method}`);
    }
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<Record<string, unknown>>; isError: boolean }> {
    try {
      if (name === "thunder_observe") {
        const wins = await this.daemon.windows();
        const f = await this.daemon.capture({
          window: args.window as string | number | undefined,
          maxSide: typeof args.max_side === "number" ? args.max_side : 768,
          quality: 72,
        });
        this.lastFrame = f;
        const summary = {
          coords: "0..1000 normalized (0,0=top-left, 1000,1000=bottom-right)",
          frame: { width: f.width, height: f.height, rect: f.rect, focused: f.focused, dhash: f.dhash, captureMs: f.captureMs },
          windows: wins.slice(0, 12).map((w) => ({ id: w.id, title: w.title, process: w.process, focused: w.focused })),
        };
        return {
          content: [
            { type: "text", text: JSON.stringify(summary) },
            { type: "image", data: f.base64, mimeType: "image/jpeg" },
          ],
          isError: false,
        };
      }
      if (name === "thunder_act") {
        const rawActions = Array.isArray(args.actions) ? (args.actions as Array<Record<string, unknown>>) : [];
        if (rawActions.length === 0) throw new Error("actions must be a non-empty array");
        if (args.window !== undefined) {
          await this.daemon.activate(args.window as string | number).catch(() => {});
        }
        const frame =
          this.lastFrame ??
          (await this.daemon.capture({
            window: args.window as string | number | undefined,
            maxSide: 640,
            quality: 65,
          }));
        const mapped: Array<Record<string, unknown>> = [];
        for (const item of rawActions) {
          const act: Action | null = normalizeAction(item);
          if (act && act.op !== "done") mapped.push(mapFrameActionToScreen(act, frame));
        }
        const res = await this.daemon.exec(mapped, args.abort_on_escape !== false);
        if (args.observe_after === false) {
          return { content: [{ type: "text", text: JSON.stringify(res) }], isError: false };
        }
        const settleMs = typeof args.settle_ms === "number" ? args.settle_ms : 150;
        if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
        const after = await this.daemon.capture({
          window: args.window as string | number | undefined,
          maxSide: 768,
          quality: 72,
        });
        this.lastFrame = after;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                exec: res,
                frame: { width: after.width, height: after.height, focused: after.focused, dhash: after.dhash, captureMs: after.captureMs },
              }),
            },
            { type: "image", data: after.base64, mimeType: "image/jpeg" },
          ],
          isError: false,
        };
      }
      if (name === "thunder_windows") {
        const wins = await this.daemon.windows();
        return { content: [{ type: "text", text: JSON.stringify(wins, null, 2) }], isError: false };
      }
      if (name === "thunder_capture") {
        const f = await this.daemon.capture({
          window: args.window as string | number | undefined,
          maxSide: typeof args.max_side === "number" ? args.max_side : 640,
          quality: typeof args.quality === "number" ? args.quality : 72,
        });
        this.lastFrame = f;
        const meta = { width: f.width, height: f.height, rect: f.rect, focused: f.focused, dhash: f.dhash, bytesLen: f.bytesLen, captureMs: f.captureMs };
        return {
          content: [
            { type: "text", text: JSON.stringify(meta) },
            { type: "image", data: f.base64, mimeType: "image/jpeg" },
          ],
          isError: false,
        };
      }
      if (name === "thunder_exec") {
        const rawActions = Array.isArray(args.actions) ? (args.actions as Array<Record<string, unknown>>) : [];
        if (rawActions.length === 0) throw new Error("actions must be a non-empty array");
        if (args.window !== undefined) {
          await this.daemon.activate(args.window as string | number).catch(() => {});
        }
        const frame =
          this.lastFrame ??
          (await this.daemon.capture({
            window: args.window as string | number | undefined,
            maxSide: 512,
            quality: 60,
          }));
        const mapped: Array<Record<string, unknown>> = [];
        for (const item of rawActions) {
          const act: Action | null = normalizeAction(item);
          if (act && act.op !== "done") mapped.push(mapFrameActionToScreen(act, frame));
        }
        const res = await this.daemon.exec(mapped, args.abort_on_escape !== false);
        return { content: [{ type: "text", text: JSON.stringify(res) }], isError: false };
      }
      if (name === "thunder_run") {
        if (!this.cortexConfig?.apiKey && !this.cortexConfig?.baseUrl?.includes("localhost") && !this.cortexConfig?.baseUrl?.includes("127.0.0.1")) {
          throw new Error("thunder_run requires SKYDIVE_BASE_URL / SKYDIVE_MODEL / SKYDIVE_API_KEY (run 'riprod setup'). Or drive thunder_capture + thunder_exec directly with your client's own LLM!");
        }
        const runner = new SkydiveRunner({ cortex: this.cortexConfig, daemon: this.daemon, captureDaemon: this.daemon, enableMotors: false });
        const rep = await runner.run({
          goal: String(args.goal ?? ""),
          preset: (args.preset as Preset | undefined) ?? "desktop",
          windowHint: args.window as string | number | undefined,
          maxSteps: typeof args.max_steps === "number" ? args.max_steps : 30,
          maxCostUsd: typeof args.max_cost === "number" ? args.max_cost : 0.15,
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ completed: rep.completed, summary: rep.summary, steps: rep.stepCount, actions: rep.totalActions, avgTtfaMs: rep.avgTtfaMs, costUsd: rep.totalCostUsd }) }],
          isError: false,
        };
      }
      if (name === "thunder_release_all") {
        const res = await this.daemon.releaseAll();
        return { content: [{ type: "text", text: JSON.stringify(res) }], isError: false };
      }
      throw new Error(`Unknown tool: ${name}`);
    } catch (err) {
      return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  }
}
