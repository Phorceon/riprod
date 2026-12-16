import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserRef } from "../shared/index.js";

export class CdpError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "CdpError";
    this.code = code;
    this.data = data;
  }
}

export class CdpTimeoutError extends Error {
  readonly code = "CDP_TIMEOUT";

  constructor(method: string, timeoutMs: number) {
    super(`CDP command ${method} timed out after ${timeoutMs}ms`);
    this.name = "CdpTimeoutError";
  }
}

export class CdpConnectionClosedError extends Error {
  readonly code = "CDP_CONNECTION_CLOSED";

  constructor(message = "CDP connection is closed") {
    super(message);
    this.name = "CdpConnectionClosedError";
  }
}

export class CdpPayloadTooLargeError extends Error {
  readonly code = "CDP_PAYLOAD_TOO_LARGE";

  constructor(limit: number) {
    super(`CDP payload exceeds the ${limit} byte limit`);
    this.name = "CdpPayloadTooLargeError";
  }
}

export interface CdpEvent {
  method: string;
  params: unknown;
  sessionId?: string;
}

export type CdpEventCallback = (params: unknown, event: CdpEvent) => void;

export interface CdpSessionOptions {
  timeoutMs?: number;
  maxMessageBytes?: number;
}

interface PendingRequest {
  owner: CdpSession | null;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

interface Listener {
  scope: string | undefined;
  callback: CdpEventCallback;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function asError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback);
}

class CdpConnection {
  readonly socket: WebSocket;
  readonly maxMessageBytes: number;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly sessions = new Map<string | undefined, Set<CdpSession>>();
  private readonly openPromise: Promise<void>;
  private closed = false;

  constructor(socket: WebSocket, maxMessageBytes: number) {
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;

    this.openPromise = new Promise<void>((resolve, reject) => {
      const cleanupOpenListeners = () => {
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onInitialError);
        socket.removeEventListener("close", onInitialClose);
      };
      const onOpen = () => {
        cleanupOpenListeners();
        resolve();
      };
      const failOpen = () => {
        cleanupOpenListeners();
        reject(new Error(`Unable to connect to CDP WebSocket ${socket.url}`));
      };
      const onInitialError = failOpen;
      const onInitialClose = failOpen;
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("error", onInitialError, { once: true });
      socket.addEventListener("close", onInitialClose, { once: true });
    });

    socket.addEventListener("message", (event) => {
      void this.handleMessage(event.data);
    });
    socket.addEventListener("close", () => {
      this.handleClose(new CdpConnectionClosedError("CDP WebSocket closed"));
    });
  }

  waitOpen(): Promise<void> {
    return this.openPromise;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  registerSession(session: CdpSession): void {
    const key = session.sessionId;
    let set = this.sessions.get(key);
    if (!set) {
      set = new Set();
      this.sessions.set(key, set);
    }
    set.add(session);
  }

  unregisterSession(session: CdpSession): void {
    const set = this.sessions.get(session.sessionId);
    if (!set) return;
    set.delete(session);
    if (set.size === 0) this.sessions.delete(session.sessionId);
  }

  request(
    owner: CdpSession | null,
    method: string,
    params: Record<string, unknown> | undefined,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new CdpConnectionClosedError());
    }

    const id = this.nextId++;
    const message: Record<string, unknown> = { id, method };
    if (params !== undefined) message.params = params;
    if (sessionId !== undefined) message.sessionId = sessionId;
    const encoded = JSON.stringify(message);
    if (byteLength(encoded) > this.maxMessageBytes) {
      return Promise.reject(new CdpPayloadTooLargeError(this.maxMessageBytes));
    }

    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpTimeoutError(method, timeoutMs));
      }, timeoutMs);

      this.pending.set(id, { owner, method, resolve, reject, timeout });
      try {
        this.socket.send(encoded);
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(asError(error, `Unable to send CDP command ${method}`));
      }
    });
  }

  addListener(scope: string | undefined, method: string, callback: CdpEventCallback): () => void {
    let listeners = this.listeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(method, listeners);
    }
    const listener: Listener = { scope, callback };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(method);
    };
  }

  closeTransport(): void {
    this.handleClose(new CdpConnectionClosedError());
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      try {
        this.socket.close();
      } catch {
      }
    }
  }

  rejectForOwner(owner: CdpSession, error: Error): void {
    for (const [id, request] of this.pending) {
      if (request.owner !== owner) continue;
      clearTimeout(request.timeout);
      this.pending.delete(id);
      request.reject(error);
    }
  }

  private async handleMessage(data: unknown): Promise<void> {
    let text: string;
    try {
      if (typeof data === "string") {
        text = data;
      } else if (data instanceof ArrayBuffer) {
        text = Buffer.from(data).toString("utf8");
      } else if (ArrayBuffer.isView(data)) {
        text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        text = await data.text();
      } else {
        return;
      }
    } catch {
      return;
    }

    if (byteLength(text) > this.maxMessageBytes) {
      const error = new CdpPayloadTooLargeError(this.maxMessageBytes);
      this.handleClose(error);
      try {
        this.socket.close();
      } catch {
      }
      return;
    }

    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof message.id === "number") {
      const request = this.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timeout);
      this.pending.delete(message.id);
      const failure = message.error as { message?: unknown; code?: unknown; data?: unknown } | undefined;
      if (failure) {
        request.reject(
          new CdpError(
            typeof failure.message === "string" ? failure.message : `CDP command ${request.method} failed`,
            typeof failure.code === "number" ? failure.code : undefined,
            failure.data,
          ),
        );
      } else {
        request.resolve(message.result);
      }
      return;
    }

    if (typeof message.method !== "string") return;
    const method = message.method;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    const event: CdpEvent = { method, params: message.params, sessionId };

    if (method === "Target.detachedFromTarget" && sessionId === undefined) {
      const detached = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof detached === "string") this.markSessionsClosed(detached);
    }

    const listeners = this.listeners.get(method);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      if (listener.scope !== sessionId) continue;
      try {
        listener.callback(message.params, event);
      } catch {
      }
    }
  }

  private markSessionsClosed(sessionId: string): void {
    const error = new CdpConnectionClosedError(`CDP target session ${sessionId} was detached`);
    for (const session of [...(this.sessions.get(sessionId) ?? [])]) {
      session.markClosedFromTransport(error);
    }
  }

  private handleClose(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, request] of this.pending) {
      clearTimeout(request.timeout);
      this.pending.delete(id);
      request.reject(error);
    }
    for (const sessions of this.sessions.values()) {
      for (const session of sessions) session.markClosedFromTransport(error);
    }
  }
}

export class CdpSession {
  readonly sessionId?: string;
  private readonly connection: CdpConnection;
  private readonly defaultTimeoutMs: number;
  private closed = false;

  private constructor(connection: CdpConnection, sessionId: string | undefined, timeoutMs: number) {
    this.connection = connection;
    this.sessionId = sessionId;
    this.defaultTimeoutMs = timeoutMs;
    connection.registerSession(this);
  }

  static async connect(wsUrl: string, options: CdpSessionOptions = {}): Promise<CdpSession> {
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch (error) {
      throw asError(error, `Invalid CDP WebSocket URL: ${wsUrl}`);
    }
    const connection = new CdpConnection(socket, options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const session = new CdpSession(connection, undefined, timeoutMs);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`)), timeoutMs);
        connection.waitOpen().then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    } catch (error) {
      connection.closeTransport();
      throw error;
    }
    return session;
  }

  get isClosed(): boolean {
    return this.closed || this.connection.isClosed;
  }

  createChildSession(sessionId: string): CdpSession {
    return new CdpSession(this.connection, sessionId, this.defaultTimeoutMs);
  }

  async send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    if (this.closed) {
      throw new CdpConnectionClosedError(
        this.sessionId ? `CDP target session ${this.sessionId} is closed` : "CDP browser session is closed",
      );
    }
    return (await this.connection.request(this, method, params, this.sessionId, timeoutMs)) as T;
  }

  on(method: string, callback: CdpEventCallback): () => void {
    return this.connection.addListener(this.sessionId, method, callback);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const error = new CdpConnectionClosedError(
      this.sessionId ? `CDP target session ${this.sessionId} closed` : "CDP browser session closed",
    );
    this.closed = true;
    this.connection.unregisterSession(this);
    this.connection.rejectForOwner(this, error);

    if (!this.sessionId) {
      this.connection.closeTransport();
      return;
    }

    await this.connection
      .request(null, "Target.detachFromTarget", { sessionId: this.sessionId }, undefined, 1_000)
      .catch(() => undefined);
  }

  markClosedFromTransport(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.connection.unregisterSession(this);
    this.connection.rejectForOwner(this, error);
  }
}

export interface CdpTargetInfo {
  targetId: string;
  type: string;
  title?: string;
  url?: string;
  attached?: boolean;
  openerId?: string;
  browserContextId?: string;
}

export interface CdpConnectOptions extends CdpSessionOptions {
  timeoutMs?: number;
}

export interface DiscoverOrLaunchOptions extends CdpConnectOptions {
  cdpUrl?: string;
  browserPath?: string;
  headless?: boolean;
  userDataDir?: string;
  extraArgs?: string[];
  connectTimeoutMs?: number;
  launchTimeoutMs?: number;
}

interface LaunchState {
  child: ChildProcess;
  profileDir: string;
  ownsProfileDir: boolean;
}

async function fetchJson(url: URL, timeoutMs: number): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`${url.pathname} returned HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function browserExecutableCandidates(): string[] {
  if (process.platform === "win32") {
    const programRoots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter(
      (value): value is string => Boolean(value),
    );
    const candidates = programRoots.flatMap((root) => [
      join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(root, "Google", "Chrome", "Application", "chrome.exe"),
    ]);
    if (process.env.LOCALAPPDATA) {
      candidates.push(
        join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe"),
        join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env.LOCALAPPDATA, "Programs", "Microsoft", "Edge", "Application", "msedge.exe"),
        join(process.env.LOCALAPPDATA, "Programs", "Google", "Chrome", "Application", "chrome.exe"),
      );
    }
    return candidates;
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ];
  }
  return [
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
}

export function findBrowserExecutable(explicitPath?: string): string | null {
  const candidates = explicitPath ? [explicitPath, ...browserExecutableCandidates()] : browserExecutableCandidates();
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export class CdpBrowserAdapter {
  readonly browserId: string;
  readonly wsEndpoint: string;
  private readonly root: CdpSession;
  private readonly launchState: LaunchState | null;
  private closed = false;

  private constructor(root: CdpSession, wsEndpoint: string, launchState: LaunchState | null) {
    this.root = root;
    this.wsEndpoint = wsEndpoint;
    this.launchState = launchState;
    this.browserId = `cdp-${randomUUID()}`;
  }

  static async connect(httpOrWsUrl: string, options: CdpConnectOptions = {}): Promise<CdpBrowserAdapter> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    if (/^https?:\/\//i.test(httpOrWsUrl)) {
      const base = new URL(httpOrWsUrl);
      const versionUrl = new URL("/json/version", base);
      const version = await fetchJson(versionUrl, timeoutMs);
      const wsEndpoint = version.webSocketDebuggerUrl;
      if (typeof wsEndpoint !== "string" || !wsEndpoint.startsWith("ws")) {
        throw new Error("CDP /json/version did not return webSocketDebuggerUrl");
      }
      const root = await CdpSession.connect(wsEndpoint, options);
      return new CdpBrowserAdapter(root, wsEndpoint, null);
    }

    if (!/^wss?:\/\//i.test(httpOrWsUrl)) {
      throw new Error(`Unsupported CDP endpoint URL: ${httpOrWsUrl}`);
    }
    const root = await CdpSession.connect(httpOrWsUrl, options);
    return new CdpBrowserAdapter(root, httpOrWsUrl, null);
  }

  static async discoverOrLaunch(options: DiscoverOrLaunchOptions = {}): Promise<CdpBrowserAdapter> {
    const endpoint = options.cdpUrl ?? process.env.OPEN_CUA_CDP_URL ?? "http://127.0.0.1:9222";
    const connectTimeoutMs = options.connectTimeoutMs ?? 1_500;
    const connectPromise = CdpBrowserAdapter.connect(endpoint, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 5_000, connectTimeoutMs),
    });
    try {
      return await withTimeout(
        connectPromise,
        connectTimeoutMs,
        `Connect to CDP endpoint ${endpoint}`,
      );
    } catch (connectError) {
      void connectPromise.then((adapter) => adapter.close()).catch(() => undefined);
      const executable = findBrowserExecutable(options.browserPath);
      if (!executable) {
        throw new Error(
          `Could not connect to ${endpoint} and no Microsoft Edge or Google Chrome executable was found`,
          { cause: connectError },
        );
      }

      const ownsProfileDir = !options.userDataDir;
      const profileDir = options.userDataDir ?? (await mkdtemp(join(tmpdir(), "open-cua-cdp-")));
      const args = [
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        ...(options.headless ? ["--headless=new", "--disable-gpu"] : []),
        ...(options.extraArgs ?? []),
        "about:blank",
      ];
      const child = spawn(executable, args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      const launchState: LaunchState = { child, profileDir, ownsProfileDir };

      try {
        const wsEndpoint = await CdpBrowserAdapter.waitForDevToolsEndpoint(child, options.launchTimeoutMs ?? 10_000);
        const adapter = await CdpBrowserAdapter.connect(wsEndpoint, options);
        return new CdpBrowserAdapter(adapter.root, wsEndpoint, launchState);
      } catch (error) {
        if (child.exitCode === null) child.kill();
        if (ownsProfileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
  }

  private static waitForDevToolsEndpoint(child: ChildProcess, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => {
        reject(new Error(`Browser did not report a DevTools endpoint within ${timeoutMs}ms. stderr: ${stderr}`));
      }, timeoutMs);
      const finish = (wsEndpoint: string) => {
        clearTimeout(timer);
        resolve(wsEndpoint);
      };
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
        if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (match) finish(match[1]);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Browser exited before DevTools startup (code ${code ?? "null"}, signal ${signal ?? "null"})`));
      });
    });
  }

  get ref(): BrowserRef {
    return {
      browserId: this.browserId,
      backendType: "cdp",
      wsEndpoint: this.wsEndpoint,
      capabilities: [
        "tabs",
        "navigation",
        "accessibility",
        "screenshots",
        "input",
        "selectors",
        "raw_cdp",
      ],
    };
  }

  get rootSession(): CdpSession {
    return this.root;
  }

  async listTargets(): Promise<CdpTargetInfo[]> {
    const result = await this.root.send<{ targetInfos?: CdpTargetInfo[] }>("Target.getTargets");
    return result.targetInfos ?? [];
  }

  async createTarget(url = "about:blank"): Promise<string> {
    const result = await this.root.send<{ targetId: string }>("Target.createTarget", { url });
    return result.targetId;
  }

  async attachTarget(targetId: string): Promise<CdpSession> {
    const result = await this.root.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return this.root.createChildSession(result.sessionId);
  }

  async closeTarget(targetId: string): Promise<void> {
    await this.root.send("Target.closeTarget", { targetId });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.root.close().catch(() => undefined);

    if (!this.launchState) return;
    const { child, profileDir, ownsProfileDir } = this.launchState;
    if (child.exitCode === null && !child.killed) {
      child.kill();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (ownsProfileDir) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
