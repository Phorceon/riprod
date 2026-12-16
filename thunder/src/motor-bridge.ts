import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKYDIVE_NATIVE_ROOT } from "./win-bridge.js";

export interface Game3dResult {
  chunks: number;
  elapsed_s: number;
  avg_infer_ms: number;
  last_action: string;
  aborted: boolean;
}

export interface DexterPointerResult {
  how: string;
  seconds: number;
  elapsed_ms: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

class NdjsonWorker {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private buf = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly pythonExe: string,
    private readonly scriptPath: string,
    private readonly envExtra: Record<string, string> = {},
    private readonly label = "worker",
  ) {}

  isAvailable(): boolean {
    return fs.existsSync(this.pythonExe) && fs.existsSync(this.scriptPath);
  }

  async start(): Promise<void> {
    if (this.ready) return this.ready;
    if (!this.isAvailable()) {
      throw new Error(`${this.label} unavailable (${this.pythonExe} / ${this.scriptPath})`);
    }
    this.ready = new Promise<void>((resolve, reject) => {
      const child = spawn(this.pythonExe, ["-u", this.scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, ...this.envExtra },
      });
      this.child = child;
      let settled = false;
      const errTail: string[] = [];
      child.stderr?.on("data", (d: Buffer) => {
        const s = d.toString("utf8").trim();
        if (s) {
          errTail.push(s);
          if (errTail.length > 10) errTail.shift();
        }
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        this.buf += chunk;
        for (;;) {
          const nl = this.buf.indexOf("\n");
          if (nl === -1) break;
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.event === "ready") {
            if (!settled) {
              settled = true;
              resolve();
            }
            continue;
          }
          const id = typeof msg.id === "number" ? msg.id : -1;
          const p = this.pending.get(id);
          if (!p) continue;
          this.pending.delete(id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else {
            const errObj = msg.error;
            const errMsg = typeof errObj === "object" && errObj && "message" in errObj
              ? String((errObj as Record<string, unknown>).message)
              : String(errObj ?? `${this.label} error`);
            p.reject(new Error(errMsg));
          }
        }
      });
      child.once("exit", (code) => {
        const err = new Error(`${this.label} exited (${code ?? "null"}): ${errTail.slice(-3).join(" | ")}`);
        if (!settled) {
          settled = true;
          reject(err);
        }
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.child = undefined;
        this.ready = undefined;
      });
    });
    return this.ready;
  }

  async rpc<T>(payloadKey: "op" | "method", name: string, params: Record<string, unknown> = {}, timeoutMs = 90_000): Promise<T> {
    await this.start();
    if (!this.child?.stdin) throw new Error(`${this.label} stdin closed`);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label}.${name} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify({ id, [payloadKey]: name, params })}\n`);
    });
  }

  async close(payloadKey: "op" | "method" = "op"): Promise<void> {
    if (!this.child) return;
    try {
      await this.rpc(payloadKey, "close", {}, 3000);
    } catch {
      // ignore
    }
    try {
      this.child?.kill();
    } catch {
      // ignore
    }
    this.child = undefined;
    this.ready = undefined;
  }
}

export class GameScalingClient {
  private readonly worker: NdjsonWorker;

  constructor(options: { pythonExe?: string; scriptPath?: string; model?: string; device?: string; hfHome?: string } = {}) {
    const defaultPy = path.resolve(SKYDIVE_NATIVE_ROOT, "..", "open-skydive", "vendor", "dexter", "src", "server", ".venv", "Scripts", "python.exe");
    const defaultScript = path.join(SKYDIVE_NATIVE_ROOT, "scripts", "gamescaling_worker.py");
    this.worker = new NdjsonWorker(
      options.pythonExe ?? defaultPy,
      options.scriptPath ?? defaultScript,
      {
        HF_HOME: options.hfHome ?? process.env.HF_HOME ?? path.join(os.homedir(), ".cache", "huggingface"),
        ...(options.model ? { GAMESCALING_MODEL: options.model } : {}),
        ...(options.device ? { GAMESCALING_DEVICE: options.device } : {}),
      },
      "gamescaling",
    );
  }

  isAvailable(): boolean {
    return this.worker.isAvailable();
  }

  ping(): Promise<{ ok: boolean; model: string; device: string; vram_mb: number; load_ms: number }> {
    return this.worker.rpc("op", "ping", {}, 120_000);
  }

  run3d(params: { instruction: string; window?: string; game?: string; seconds?: number; maxSide?: number }): Promise<Game3dResult> {
    return this.worker.rpc(
      "op",
      "run_3d",
      {
        instruction: params.instruction,
        window: params.window ?? "Minecraft",
        game: params.game ?? "Minecraft",
        seconds: params.seconds ?? 3.0,
        ...(params.maxSide ? { max_side: params.maxSide } : {}),
      },
      120_000,
    );
  }

  close(): Promise<void> {
    return this.worker.close("op");
  }
}

export class DexterPointerClient {
  private readonly worker: NdjsonWorker;
  private readonly wsUrl: string;
  private connected = false;

  constructor(options: { pythonExe?: string; scriptPath?: string; wsUrl?: string } = {}) {
    const defaultPy = path.resolve(SKYDIVE_NATIVE_ROOT, "..", "open-skydive", "vendor", "dexter", ".venv", "Scripts", "python.exe");
    const defaultScript = path.resolve(SKYDIVE_NATIVE_ROOT, "..", "open-skydive", "scripts", "dexter_worker.py");
    this.wsUrl = options.wsUrl ?? process.env.DEXTER_URL ?? "ws://127.0.0.1:8765/ws";
    this.worker = new NdjsonWorker(options.pythonExe ?? defaultPy, options.scriptPath ?? defaultScript, {}, "dexter");
  }

  isAvailable(): boolean {
    return this.worker.isAvailable();
  }

  async pointer(params: { instruction: string; window?: string | number; timeoutS?: number }): Promise<DexterPointerResult> {
    if (!this.connected) {
      await this.worker.rpc("method", "connect", { url: this.wsUrl, takeover_s: 0.35, ready_within_s: 15 }, 25_000);
      this.connected = true;
    }
    return this.worker.rpc(
      "method",
      "pointer",
      {
        instruction: params.instruction,
        ...(params.window !== undefined ? { window: params.window } : {}),
        timeout_s: params.timeoutS ?? 10,
      },
      30_000,
    );
  }

  async close(): Promise<void> {
    this.connected = false;
    await this.worker.close("method");
  }
}
