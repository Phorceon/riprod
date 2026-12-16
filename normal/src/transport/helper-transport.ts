import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  PHYSICAL_ESCAPE_EXIT_CODE,
  PhysicalEscapeInterruptError,
  isHelperEvent,
  type ApprovalDecision,
  type ElicitationHandler,
  type HelperEvent,
  type HelperRequest,
  type HelperRequestMeta,
  type HelperResponse,
  type TurnMetadata,
} from "../shared/protocol.js";

const INTERRUPT_CACHE_CAP_BYTES = 500 * 1024 * 1024;
const METHOD_TIMEOUTS_MS: Readonly<Record<string, number>> = {
  launch_app: 15_000,
  desktop_get_screenshot: 15_000,
  desktop_type_text: 15_000,
  desktop_paste: 15_000,
  get_window_state: 15_000,
};

export interface HelperTransportOptions {
  helperPath: string;
  args?: string[];
  env?: Record<string, string>;
  defaultTimeoutMs?: number;
  preserveHelperOnTimeout?: boolean;
  interruptCacheDir?: string;
  elicitationHandler?: ElicitationHandler;
  onEvent?: (event: HelperEvent) => void;
  onStderr?: (line: string) => void;
  /** Set false only for helper executables that do not accept a parent-pid argument. */
  passParentPid?: boolean;
}

interface PendingWireRequest {
  resolve: (response: HelperResponse) => void;
  reject: (error: Error) => void;
  method: string;
  meta?: HelperRequestMeta;
}

export class HelperTransport {
  private readonly options: HelperTransportOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private tail: Promise<void> = Promise.resolve();
  private readonly pending = new Map<number, PendingWireRequest>();
  private activeTurnKey: string | null = null;
  private activeTurnMeta: TurnMetadata | undefined;
  private readonly interruptedTurns = new Set<string>();
  private readonly intentionallyKilled = new WeakSet<ChildProcessWithoutNullStreams>();
  private closed = false;
  private closeWasRequested = false;

  constructor(options: HelperTransportOptions) {
    if (!options.helperPath) {
      throw new Error("helperPath is required");
    }
    this.options = { defaultTimeoutMs: 10_000, passParentPid: true, ...options };
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}, meta?: HelperRequestMeta): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Helper transport is closed"));
    }
    return this.enqueue(() => this.performRequest(method, params, meta)) as Promise<T>;
  }

  endTurn(meta?: TurnMetadata): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("Helper transport is closed"));
    }
    return this.enqueue(async () => {
      if (!this.activeTurnKey) {
        return undefined;
      }
      if (meta && turnKey(meta) !== this.activeTurnKey) {
        return undefined;
      }
      const endMeta = this.activeTurnMeta;
      const response = await this.sendAndWait("end_turn", {}, endMeta, this.timeoutFor("end_turn"));
      this.activeTurnKey = null;
      this.activeTurnMeta = undefined;
      return unwrapHelperResponse(response);
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeWasRequested = true;
    const child = this.child;
    if (!child) {
      this.rejectAllPending(new Error("Helper transport is closed"));
      return;
    }

    try {
      if (!child.killed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ protocol_version: 1, id: this.nextId++, method: "close", params: {} })}\n`);
      }
    } catch {
      // The process is already gone; the exit handling below is sufficient.
    }

    const exited = await waitForExit(child, 1_000);
    if (!exited) {
      child.kill();
      if (!(await waitForExit(child, 1_000))) {
        child.kill("SIGKILL");
        await waitForExit(child, 1_000);
      }
    }
    this.rejectAllPending(new Error("Helper transport is closed"));
  }

  dispose(): Promise<void> {
    return this.close();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async performRequest(
    method: string,
    params: Record<string, unknown>,
    meta?: HelperRequestMeta,
  ): Promise<unknown> {
    if (this.closed) {
      throw new Error("Helper transport is closed");
    }

    const key = meta?.session_id && meta?.turn_id ? turnKey(meta) : null;
    if (key && key !== this.activeTurnKey && this.activeTurnKey && method !== "end_turn") {
      try {
        await unwrapHelperResponse(
          await this.sendAndWait("end_turn", {}, this.activeTurnMeta, this.timeoutFor("end_turn")),
        );
      } finally {
        this.activeTurnKey = null;
        this.activeTurnMeta = undefined;
      }
    }

    if (key && method !== "end_turn" && (this.interruptedTurns.has(key) || (await this.hasPhysicalEscapeMarker(meta)))) {
      this.interruptedTurns.add(key);
      throw new PhysicalEscapeInterruptError();
    }

    if (key) {
      this.activeTurnKey = key;
      this.activeTurnMeta = meta;
    }

    const response = await this.performWithApproval(method, params, meta);
    return unwrapHelperResponse(response);
  }

  private async performWithApproval(
    method: string,
    params: Record<string, unknown>,
    meta?: HelperRequestMeta,
  ): Promise<HelperResponse> {
    const timeoutMs = this.timeoutFor(method);
    let deadline = Date.now() + timeoutMs;
    let requestMeta: HelperRequestMeta | undefined = meta ? { ...meta } : undefined;

    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw this.timeoutError(method, timeoutMs);
      }
      const responsePromise = this.sendAndWait(method, params, requestMeta, remaining);
      const response = await responsePromise;
      if (!("approvalRequest" in response) || response.ok !== false) {
        return response;
      }

      if (!this.options.elicitationHandler) {
        throw new Error(`Approval required for ${response.approvalRequest.displayName}, but no elicitation handler is configured`);
      }
      const approvalStartedAt = Date.now();
      const decision = await this.options.elicitationHandler(response.approvalRequest, requestMeta);
      deadline += Date.now() - approvalStartedAt;
      if (!decision.approved) {
        throw new Error(decision.reason ?? `Approval denied for ${response.approvalRequest.displayName}`);
      }
      requestMeta = {
        ...requestMeta,
        "x-open-cua-approved-app": response.approvalRequest.app,
      };
      if (decision.persist && decision.persist !== "none") {
        requestMeta["x-open-cua-approval-persist"] = decision.persist;
      }
    }
  }

  private sendAndWait(
    method: string,
    params: Record<string, unknown>,
    meta: HelperRequestMeta | undefined,
    timeoutMs: number,
  ): Promise<HelperResponse> {
    this.ensureSpawned();
    const child = this.child;
    if (!child) {
      return Promise.reject(new Error("Helper process is unavailable"));
    }

    const id = this.nextId++;
    const effectiveMeta: HelperRequestMeta = {
      ...(meta ?? {}),
      "x-open-cua-request-budget-ms": Math.max(1, Math.round(timeoutMs)),
    };
    const message: HelperRequest = { protocol_version: 1, id, method, params, meta: effectiveMeta };

    return new Promise<HelperResponse>((resolve, reject) => {
      let settled = false;
      const finishReject = (error: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      };
      const timer = setTimeout(() => {
        const error = this.timeoutError(method, timeoutMs);
        void this.recordInterrupt(meta, "timeout");
        finishReject(error);
        if (!this.options.preserveHelperOnTimeout) {
          this.killProcess();
        }
      }, timeoutMs);

      this.pending.set(id, {
        method,
        meta,
        resolve: (response) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.pending.delete(id);
            resolve(response);
          }
        },
        reject: finishReject,
      });

      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          finishReject(error);
        }
      });
    });
  }

  private ensureSpawned(): void {
    if (this.child && !this.child.killed) {
      return;
    }

    const args = [...(this.options.args ?? [])];
    if (this.options.passParentPid !== false && !args.includes("--parent-pid")) {
      args.push("--parent-pid", String(process.pid));
    }

    const child = spawn(this.options.helperPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...this.options.env },
    });
    this.child = child;

    child.once("error", (error) => {
      this.failAll(new Error(`Failed to start helper: ${error.message}`));
    });

    child.once("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
      }
      if (code === PHYSICAL_ESCAPE_EXIT_CODE) {
        void this.handlePhysicalEscape();
      } else if (!this.closeWasRequested && !this.intentionallyKilled.has(child)) {
        this.failAll(new Error(`Helper process exited unexpectedly (code ${code ?? "null"}, signal ${signal ?? "none"})`));
      }
    });

    const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutLines.on("line", (line) => this.handleStdoutLine(line));
    stdoutLines.on("error", (error) => this.failAll(error));

    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrLines.on("line", (line) => this.options.onStderr?.(line));
  }

  private handleStdoutLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.failAll(new Error("Helper emitted malformed JSON"));
      this.killProcess();
      return;
    }

    if (isHelperEvent(parsed)) {
      if (parsed.event === "interrupt") {
        void this.handlePhysicalEscape();
      }
      this.options.onEvent?.(parsed);
      return;
    }

    const response = parsed as HelperResponse;
    if (typeof response.id !== "number") {
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    pending.resolve(response);
  }

  private async handlePhysicalEscape(meta?: TurnMetadata): Promise<void> {
    const key = this.activeTurnKey ?? (meta?.session_id && meta?.turn_id ? turnKey(meta) : null);
    if (key) {
      this.interruptedTurns.add(key);
    }
    const error = new PhysicalEscapeInterruptError();
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    await this.recordInterrupt(this.activeTurnMeta ?? meta, "physical_escape");
  }

  private timeoutFor(method: string): number {
    return METHOD_TIMEOUTS_MS[method] ?? this.options.defaultTimeoutMs ?? 10_000;
  }

  private timeoutError(method: string, timeoutMs: number): Error {
    const error = new Error(`Helper request "${method}" timed out after ${timeoutMs}ms`);
    error.name = "HelperTimeoutError";
    return error;
  }

  private markerPathFor(meta?: TurnMetadata): { root: string; sessionDir: string; markerPath: string } {
    const root = path.resolve(
      this.options.interruptCacheDir ?? path.join(os.tmpdir(), "open-cua", "interrupts"),
    );
    const session = safePathComponent(String(meta?.session_id ?? "unknown-session"));
    const turn = safePathComponent(String(meta?.turn_id ?? "unknown-turn"));
    const sessionDir = path.resolve(root, session);
    const markerPath = path.resolve(sessionDir, turn);
    assertContained(root, markerPath);
    return { root, sessionDir, markerPath };
  }

  private async hasPhysicalEscapeMarker(meta?: TurnMetadata): Promise<boolean> {
    if (!meta?.session_id || !meta?.turn_id) {
      return false;
    }
    try {
      const { markerPath } = this.markerPathFor(meta);
      const raw = await fs.readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw) as { reason?: string };
      return parsed.reason === "physical_escape";
    } catch {
      return false;
    }
  }

  private async recordInterrupt(
    meta?: TurnMetadata,
    reason: "physical_escape" | "timeout" = "physical_escape",
  ): Promise<void> {
    const { root, sessionDir, markerPath } = this.markerPathFor(meta);

    try {
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(
        markerPath,
        JSON.stringify({
          reason,
          sessionId: meta?.session_id ?? null,
          turnId: meta?.turn_id ?? null,
          createdAt: new Date().toISOString(),
        }),
        "utf8",
      );
      await enforceInterruptCacheCap(root);
    } catch {
      // Interrupt durability must never mask the interrupt itself.
    }
  }

  private killProcess(): void {
    const child = this.child;
    if (!child || child.killed) {
      return;
    }
    this.intentionallyKilled.add(child);
    child.kill();
  }

  private failAll(error: Error): void {
    this.rejectAllPending(error);
  }

  private rejectAllPending(error: Error): void {
    for (const pending of Array.from(this.pending.values())) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function unwrapHelperResponse(response: HelperResponse): unknown {
  if (response.ok) {
    return response.result;
  }
  if ("approvalRequest" in response) {
    throw new Error(`Approval required for ${response.approvalRequest.displayName}`);
  }
  const error = new Error(response.error);
  if (response.code) {
    (error as Error & { code?: string }).code = response.code;
  }
  throw error;
}

function turnKey(meta: TurnMetadata): string {
  return `${String(meta.session_id ?? "")}\u0000${String(meta.turn_id ?? "")}`;
}

function safePathComponent(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+$/, "_");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned.slice(0, 128) : "_";
}

function assertContained(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Interrupt marker path escapes the interrupt cache directory");
  }
}

async function enforceInterruptCacheCap(root: string): Promise<void> {
  const entries: Array<{ file: string; size: number; mtimeMs: number }> = [];
  async function walk(directory: string): Promise<void> {
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      const fullPath = path.resolve(directory, child.name);
      assertContained(root, fullPath);
      if (child.isDirectory()) {
        await walk(fullPath);
      } else if (child.isFile()) {
        const stat = await fs.stat(fullPath);
        entries.push({ file: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }

  await walk(root);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    if (total <= INTERRUPT_CACHE_CAP_BYTES) {
      break;
    }
    assertContained(root, entry.file);
    await fs.rm(entry.file, { force: true });
    total -= entry.size;
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .filter((key) => typeof object[key] !== "function" && object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

interface RegistryEntry {
  transport: HelperTransport;
  refs: number;
}

/**
 * Refcounted process-sharing registry. Function-valued options are intentionally
 * excluded from the share key because functions cannot be serialized; callers
 * that need distinct callbacks should not share a transport instance.
 */
export class HelperTransportRegistry {
  private static readonly shared = new HelperTransportRegistry();
  private readonly entries = new Map<string, RegistryEntry>();

  acquire(options: HelperTransportOptions): HelperTransport {
    const key = stableSerialize(options);
    const existing = this.entries.get(key);
    if (existing) {
      existing.refs += 1;
      return existing.transport;
    }
    const transport = new HelperTransport(options);
    this.entries.set(key, { transport, refs: 1 });
    return transport;
  }

  release(transport: HelperTransport): Promise<void> | undefined {
    for (const [key, entry] of this.entries) {
      if (entry.transport === transport) {
        entry.refs -= 1;
        if (entry.refs <= 0) {
          this.entries.delete(key);
          return transport.close();
        }
        return undefined;
      }
    }
    return undefined;
  }

  static acquire(options: HelperTransportOptions): HelperTransport {
    return HelperTransportRegistry.shared.acquire(options);
  }

  static release(transport: HelperTransport): Promise<void> | undefined {
    return HelperTransportRegistry.shared.release(transport);
  }
}
