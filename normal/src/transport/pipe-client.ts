import net from "node:net";
import {
  type ApprovalDecision,
  type ElicitationHandler,
  type JsonRpcError,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcSuccess,
  type TurnMetadata,
} from "../shared/protocol.js";
import { encodePipeFrame, PipeFrameParser, type ITransport } from "./pipe-server.js";

const METHOD_TIMEOUTS_MS: Readonly<Record<string, number>> = {
  launch_app: 15_000,
  desktop_get_screenshot: 15_000,
  desktop_type_text: 15_000,
  desktop_paste: 15_000,
  get_window_state: 15_000,
};

export interface NativePipeClientOptions {
  pipePath: string;
  elicitationHandler?: ElicitationHandler;
  defaultTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  remainingMs: number;
  startedAt: number;
}

export class NativePipeClient implements ITransport {
  private readonly options: NativePipeClientOptions;
  private socket: net.Socket | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly parser = new PipeFrameParser();
  private readonly pending = new Map<number | string, PendingRpc>();
  private nextId = 1;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: NativePipeClientOptions) {
    if (!options.pipePath) {
      throw new Error("pipePath is required");
    }
    this.options = { defaultTimeoutMs: 10_000, ...options };
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(this.options.pipePath);
      const onError = (error: Error) => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        this.attachSocket(socket);
        resolve();
      });
    }).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  request(method: string, params: Record<string, unknown> = {}, meta?: TurnMetadata): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("Native pipe client is closed"));
    }
    return this.enqueue(async () => {
      await this.connect();
      return this.sendRpc(
        "request",
        { method, params, ...(meta ? { codexTurnMetadata: meta } : {}) },
        METHOD_TIMEOUTS_MS[method] ?? this.options.defaultTimeoutMs ?? 10_000,
      );
    });
  }

  ping(): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("Native pipe client is closed"));
    }
    return this.enqueue(async () => {
      await this.connect();
      return this.sendRpc("ping", {}, this.options.defaultTimeoutMs ?? 10_000);
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const socket = this.socket;
    if (socket && !socket.destroyed) {
      try {
        await this.sendRpc("close", {}, 1_000);
      } catch {
        // Closing the local endpoint is still required when the server is gone.
      }
      socket.end();
      socket.destroy();
    }
    this.rejectAllPending(new Error("Native pipe client is closed"));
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

  private attachSocket(socket: net.Socket): void {
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on("data", (chunk) => void this.handleData(chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
      }
      this.rejectAllPending(new Error("Native pipe connection closed"));
    });
  }

  private async handleData(chunk: Buffer): Promise<void> {
    let messages: JsonRpcMessage[];
    try {
      messages = this.parser.push(chunk);
    } catch (error) {
      this.rejectAllPending(error instanceof Error ? error : new Error(String(error)));
      this.socket?.destroy();
      return;
    }

    for (const message of messages) {
      if (this.isServerRequest(message)) {
        await this.handleServerRequest(message);
      } else {
        this.handleResponse(message as JsonRpcSuccess | JsonRpcError);
      }
    }
  }

  private async handleServerRequest(request: JsonRpcRequest): Promise<void> {
    if (request.method !== "requestComputerUseApproval") {
      this.write({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: `Unsupported server request: ${request.method}` },
      });
      return;
    }

    this.pausePendingTimers();
    try {
      if (!this.options.elicitationHandler) {
        throw new Error("Computer Use approval UI is unavailable");
      }
      const params = (request.params ?? {}) as Record<string, unknown>;
      const meta = params.codexTurnMetadata as TurnMetadata | undefined;
      const decision = await this.options.elicitationHandler(
        {
          app: String(params.app ?? ""),
          displayName: String(params.displayName ?? params.app ?? "application"),
          riskLevel: (params.riskLevel as "low" | "medium" | "high") ?? "medium",
          allowPersistentApproval: Boolean(params.allowPersistentApproval),
          action: params.action as string | undefined,
          reason: params.reason as string | undefined,
          actionDigest: params.actionDigest as string | undefined,
        },
        meta,
      );
      this.write({ jsonrpc: "2.0", id: request.id, result: decision satisfies ApprovalDecision });
    } catch (error) {
      this.write({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      this.resumePendingTimers();
    }
  }

  private handleResponse(message: JsonRpcSuccess | JsonRpcError): void {
    if (message.id === null) {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    if ("error" in message) {
      pending.reject(new Error(message.error.message));
    } else {
      pending.resolve(message.result);
    }
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error("Native pipe client is not connected"));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRpc = {
        resolve,
        reject,
        timer: null,
        remainingMs: timeoutMs,
        startedAt: Date.now(),
      };
      pending.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pipe request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, pending);
      try {
        socket.write(encodePipeFrame({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private pausePendingTimers(): void {
    const now = Date.now();
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
        pending.remainingMs = Math.max(0, pending.remainingMs - (now - pending.startedAt));
      }
    }
  }

  private resumePendingTimers(): void {
    for (const [id, pending] of this.pending) {
      if (!pending.timer) {
        pending.startedAt = Date.now();
        const remaining = Math.max(1, pending.remainingMs);
        pending.timer = setTimeout(() => {
          this.pending.delete(id);
          pending.reject(new Error(`Pipe request timed out after approval wait`));
        }, remaining);
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
    this.pending.clear();
  }

  private write(message: JsonRpcMessage): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(encodePipeFrame(message));
    }
  }

  private isServerRequest(message: JsonRpcMessage): message is JsonRpcRequest {
    return "method" in message && typeof message.method === "string";
  }
}
