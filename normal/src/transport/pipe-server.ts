import net from "node:net";
import { randomUUID } from "node:crypto";
import {
  PIPE_MAX_INBOUND_BYTES,
  PIPE_MAX_OUTBOUND_BYTES,
  type ApprovalDecision,
  type ApprovalRequestPayload,
  type ElicitationHandler,
  type JsonRpcError,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcSuccess,
  type TurnMetadata,
} from "../shared/protocol.js";
import { HelperTransport, type HelperTransportOptions } from "./helper-transport.js";

export interface ITransport {
  request(method: string, params?: Record<string, unknown>, meta?: TurnMetadata): Promise<unknown>;
  close(): Promise<void>;
}

export class PipeFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PipeFrameError";
  }
}

export function encodePipeFrame(message: JsonRpcMessage): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.byteLength > PIPE_MAX_OUTBOUND_BYTES) {
    throw new PipeFrameError(`Outbound pipe frame exceeds ${PIPE_MAX_OUTBOUND_BYTES} bytes`);
  }
  const frame = Buffer.allocUnsafe(4 + payload.byteLength);
  frame.writeUInt32LE(payload.byteLength, 0);
  payload.copy(frame, 4);
  return frame;
}

/** Incremental parser for arbitrarily split or coalesced pipe chunks. */
export class PipeFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxInboundBytes = PIPE_MAX_INBOUND_BYTES) {}

  push(chunk: Buffer): JsonRpcMessage[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: JsonRpcMessage[] = [];

    for (;;) {
      if (this.buffer.length < 4) {
        return messages;
      }
      const length = this.buffer.readUInt32LE(0);
      if (length > this.maxInboundBytes) {
        throw new PipeFrameError(`Inbound pipe frame exceeds ${this.maxInboundBytes} bytes`);
      }
      if (this.buffer.length < 4 + length) {
        return messages;
      }
      const payload = this.buffer.subarray(4, 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(4 + length);
      try {
        messages.push(JSON.parse(payload) as JsonRpcMessage);
      } catch {
        throw new PipeFrameError("Inbound pipe frame is not valid JSON");
      }
    }
  }
}

type TransportFactory = (elicitationHandler: ElicitationHandler) => ITransport;

export interface NativePipeServerOptions {
  pipePath?: string;
  transport?: ITransport;
  transportFactory?: TransportFactory;
  helper?: HelperTransportOptions;
  approvalTimeoutMs?: number;
}

interface PendingApproval {
  socket: net.Socket;
  resolve: (decision: ApprovalDecision) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface SocketState {
  activeTurns: Set<string>;
}

export class NativePipeServer {
  readonly pipePath: string;
  private readonly options: NativePipeServerOptions;
  private server: net.Server | null = null;
  private readonly sockets = new Map<net.Socket, SocketState>();
  private readonly parsers = new Map<net.Socket, PipeFrameParser>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private transport: ITransport | null = null;
  private requestInFlight = false;
  private requestSocket: net.Socket | null = null;
  private nextApprovalId = 1;
  private disposed = false;

  constructor(options: NativePipeServerOptions = {}) {
    this.options = { approvalTimeoutMs: 5 * 60_000, ...options };
    this.pipePath = options.pipePath ?? `\\\\.\\pipe\\open-cua-${randomUUID()}`;
  }

  async listen(): Promise<string> {
    if (this.server) {
      return this.pipePath;
    }
    this.server = net.createServer((socket) => this.acceptSocket(socket));
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server!.once("error", onError);
      this.server!.listen(this.pipePath, () => {
        this.server!.off("error", onError);
        resolve();
      });
    });
    return this.pipePath;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.rejectAllApprovals(new Error("Native pipe server disposed"));

    const transport = this.transport;
    this.transport = null;
    if (transport) {
      await transport.close().catch(() => undefined);
    }

    for (const socket of this.sockets.keys()) {
      socket.destroy();
    }
    this.sockets.clear();
    this.parsers.clear();

    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  close(): Promise<void> {
    return this.dispose();
  }

  private acceptSocket(socket: net.Socket): void {
    socket.setNoDelay(true);
    this.sockets.set(socket, { activeTurns: new Set() });
    this.parsers.set(socket, new PipeFrameParser());

    socket.on("data", (chunk) => {
      void this.handleData(socket, chunk);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      void this.handleSocketClose(socket);
    });
  }

  private async handleData(socket: net.Socket, chunk: Buffer): Promise<void> {
    let messages: JsonRpcMessage[];
    try {
      messages = this.parsers.get(socket)!.push(chunk);
    } catch {
      socket.destroy();
      return;
    }

    for (const message of messages) {
      if (this.isResponse(message)) {
        this.handleApprovalResponse(message);
      } else if (this.isRequest(message)) {
        void this.handleRequest(socket, message);
      } else {
        socket.destroy();
        return;
      }
    }
  }

  private async handleRequest(socket: net.Socket, request: JsonRpcRequest): Promise<void> {
    try {
      const result = await this.executeRequest(socket, request);
      this.write(socket, { jsonrpc: "2.0", id: request.id, result });
    } catch (error) {
      this.write(socket, {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async executeRequest(socket: net.Socket, request: JsonRpcRequest): Promise<unknown> {
    if (this.disposed) {
      throw new Error("Native pipe server is disposed");
    }
    if (request.method === "ping") {
      return { pong: true };
    }
    if (request.method === "close") {
      const transport = this.transport;
      this.transport = null;
      if (transport) {
        await transport.close();
      }
      return { closed: true };
    }
    if (request.method !== "request") {
      throw new Error(`Unknown method: ${request.method}`);
    }
    if (this.requestInFlight) {
      throw new Error("Another Computer Use request is already active");
    }

    const params = request.params ?? {};
    const method = params.method;
    const helperParams = params.params;
    if (typeof method !== "string" || method.length === 0) {
      throw new Error("Pipe request requires a non-empty method");
    }
    if (helperParams !== undefined && (!helperParams || typeof helperParams !== "object" || Array.isArray(helperParams))) {
      throw new Error("Pipe request params must be an object");
    }
    const meta = params.codexTurnMetadata as TurnMetadata | undefined;
    const key = meta?.session_id && meta?.turn_id ? `${meta.session_id}\u0000${meta.turn_id}` : null;
    const state = this.sockets.get(socket);

    if (method === "end_turn" && (!this.transport || (key && state && !state.activeTurns.has(key)))) {
      return { ignored: true };
    }

    this.requestInFlight = true;
    this.requestSocket = socket;
    try {
      if (method !== "end_turn" && key && state) {
        state.activeTurns.clear();
        state.activeTurns.add(key);
      }
      const result = await this.getTransport().request(method, (helperParams ?? {}) as Record<string, unknown>, meta);
      if (method === "end_turn" && key && state) {
        state.activeTurns.delete(key);
      }
      return result;
    } finally {
      this.requestInFlight = false;
      this.requestSocket = null;
    }
  }

  private getTransport(): ITransport {
    if (this.transport) {
      return this.transport;
    }
    const approvalHandler: ElicitationHandler = (approval, meta) => this.requestApproval(approval, meta);
    if (this.options.transportFactory) {
      this.transport = this.options.transportFactory(approvalHandler);
    } else if (this.options.helper) {
      this.transport = new HelperTransport({ ...this.options.helper, elicitationHandler: approvalHandler });
    } else if (this.options.transport) {
      this.transport = this.options.transport;
    } else {
      throw new Error("No helper transport is configured");
    }
    return this.transport;
  }

  private requestApproval(approval: ApprovalRequestPayload, meta?: TurnMetadata): Promise<ApprovalDecision> {
    const socket = this.requestSocket ?? this.sockets.keys().next().value;
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error("No connected pipe client is available for approval"));
    }
    const id = `computer-use-approval:${this.nextApprovalId++}`;
    return new Promise<ApprovalDecision>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(id);
        reject(new Error("Computer Use approval timed out"));
      }, this.options.approvalTimeoutMs ?? 5 * 60_000);
      this.pendingApprovals.set(id, { socket, resolve, reject, timer });
      try {
        this.write(socket, {
          jsonrpc: "2.0",
          id,
          method: "requestComputerUseApproval",
          params: { ...approval, ...(meta ? { codexTurnMetadata: meta } : {}) },
        });
      } catch (error) {
        clearTimeout(timer);
        this.pendingApprovals.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleApprovalResponse(message: JsonRpcSuccess | JsonRpcError): void {
    if (message.id === null) {
      return;
    }
    const pending = this.pendingApprovals.get(String(message.id));
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(String(message.id));
    if ("error" in message) {
      pending.reject(new Error(message.error.message));
    } else {
      pending.resolve(message.result as ApprovalDecision);
    }
  }

  private async handleSocketClose(socket: net.Socket): Promise<void> {
    this.sockets.delete(socket);
    this.parsers.delete(socket);
    for (const [id, approval] of Array.from(this.pendingApprovals)) {
      if (approval.socket === socket) {
        clearTimeout(approval.timer);
        this.pendingApprovals.delete(id);
        approval.reject(new Error("Pipe client disconnected during approval"));
      }
    }
    if (this.sockets.size === 0 && this.transport && !this.disposed) {
      const transport = this.transport;
      this.transport = null;
      await transport.close().catch(() => undefined);
    }
  }

  private rejectAllApprovals(error: Error): void {
    for (const approval of this.pendingApprovals.values()) {
      clearTimeout(approval.timer);
      approval.reject(error);
    }
    this.pendingApprovals.clear();
  }

  private write(socket: net.Socket, message: JsonRpcMessage): void {
    if (!socket.destroyed) {
      socket.write(encodePipeFrame(message));
    }
  }

  private isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
    return "method" in message && typeof message.method === "string";
  }

  private isResponse(message: JsonRpcMessage): message is JsonRpcSuccess | JsonRpcError {
    return !("method" in message) && ("result" in message || "error" in message);
  }
}
