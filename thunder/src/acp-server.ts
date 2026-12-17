import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { SkydiveRunner } from "./engine.js";
import type { CortexConfig, Preset, StepRecord } from "./types.js";
import { WinDaemonClient } from "./win-bridge.js";

/**
 * Minimal Agent Client Protocol (ACP) JSON-RPC 2.0 stdio adapter for Thunder.
 * Compatible with any ACP host (Zed, T3 Code acpRegistry, Devin CLI, custom ACP clients).
 */

export interface ThunderAcpServerOptions {
  cortexConfig?: CortexConfig;
  daemon?: WinDaemonClient;
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
}

interface AcpMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface AcpSession {
  id: string;
  cwd: string;
  preset: Preset;
  activeAbort?: AbortController;
}

export class ThunderAcpServer {
  private readonly cortexConfig?: CortexConfig;
  private readonly daemon?: WinDaemonClient;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly errorOutput: Writable;
  private readonly sessions = new Map<string, AcpSession>();
  private buf = "";
  private active = false;

  constructor(options: ThunderAcpServerOptions = {}) {
    this.cortexConfig = options.cortexConfig;
    this.daemon = options.daemon;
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

  close(): void {
    this.input.removeListener("data", this.onData);
    this.active = false;
    for (const s of this.sessions.values()) s.activeAbort?.abort("SERVER_CLOSED");
  }

  private write(msg: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private emitUpdate(sessionId: string, text: string): void {
    this.write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
  }

  private extractPromptText(params: Record<string, unknown>): string {
    const prompt = params.prompt;
    if (typeof prompt === "string") return prompt;
    if (Array.isArray(prompt)) {
      return prompt
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object" && "text" in item) return String((item as Record<string, unknown>).text ?? "");
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }

  private async handleLine(line: string): Promise<void> {
    let req: AcpMessage;
    try {
      req = JSON.parse(line) as AcpMessage;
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
      if (isNotif) this.errorOutput.write(`[thunder-acp] ${message}\n`);
      else this.write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32603, message } });
    }
  }

  async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "riprod-thunder", title: "Riprod Thunder", version: "1.0.0" },
          agentCapabilities: { loadSession: false, promptCapabilities: { image: true } },
        };
      case "authenticate":
        return {};
      case "session/new": {
        const id = `thunder-${randomUUID().slice(0, 8)}`;
        const cwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
        this.sessions.set(id, { id, cwd, preset: "desktop" });
        return { sessionId: id };
      }
      case "session/cancel": {
        const sid = String(params.sessionId ?? "");
        this.sessions.get(sid)?.activeAbort?.abort("CANCELLED");
        return {};
      }
      case "session/prompt": {
        const sid = String(params.sessionId ?? "");
        const session = this.sessions.get(sid);
        if (!session) throw new Error(`Unknown ACP session: ${sid}`);
        const goal = this.extractPromptText(params).trim();
        if (!goal) throw new Error("Empty prompt");
        if (!this.cortexConfig?.baseUrl || !this.cortexConfig?.model) {
          throw new Error("Thunder ACP requires SKYDIVE_BASE_URL and SKYDIVE_MODEL (run 'riprod setup').");
        }
        const preset: Preset = /\bminecraft\b/i.test(goal) ? "minecraft" : session.preset;
        const ac = new AbortController();
        session.activeAbort = ac;
        const runner = new SkydiveRunner({
          cortex: this.cortexConfig,
          daemon: this.daemon,
          captureDaemon: this.daemon,
          enableMotors: false,
        });
        try {
          const rep = await runner.run({
            goal,
            preset,
            maxSteps: preset === "minecraft" ? 60 : 30,
            maxCostUsd: 0.25,
            signal: ac.signal,
            onStep: (s: StepRecord) => {
              const ops = s.actions.map((a) => a.op).join("->");
              this.emitUpdate(sid, `[step ${s.step}] ${s.thought ?? ops} (${ops}, ${s.metrics.ttfaMs}ms)\n`);
            },
          });
          this.emitUpdate(
            sid,
            `\nDone (${rep.completed ? "completed" : rep.abortedReason ?? "stopped"}): ${rep.summary} — ${rep.stepCount} steps, ${rep.totalActions} actions, $${rep.totalCostUsd.toFixed(5)}.\n`,
          );
          return { stopReason: ac.signal.aborted ? "cancelled" : "end_turn" };
        } finally {
          session.activeAbort = undefined;
          await runner.close();
        }
      }
      default:
        throw new Error(`Unsupported ACP method: ${method}`);
    }
  }
}
