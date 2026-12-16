import type { Point, TrustedServiceRequest, TrustedServiceResponse } from "../shared/index.js";

import {
  decodeDataUrlToBytes,
  errorCode,
  errorMessage,
  isRecord,
  type DesktopDragHandle,
  type SkyTrustedServiceOptions,
} from "./types.js";

const WINDOW_METHODS = [
  "list_apps",
  "list_windows",
  "get_window",
  "get_window_state",
  "launch_app",
  "activate_window",
  "click",
  "move",
  "drag",
  "scroll",
  "click_element",
  "scroll_element",
  "set_value",
  "perform_secondary_action",
  "press_key",
  "hold_key",
  "hold_mouse",
  "move_relative",
  "type_text",
  "paste",
  "diagnostic_state",
  "end_turn",
  "close",
];

const DESKTOP_METHODS = [
  "get_screenshot",
  "click",
  "move",
  "scroll",
  "drag",
  "drag_handle",
  "type_text",
  "press_key",
  "paste",
  "close",
];

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function requirePoint(value: unknown): Point {
  if (
    !isRecord(value) ||
    typeof value.x !== "number" ||
    !Number.isFinite(value.x) ||
    typeof value.y !== "number" ||
    !Number.isFinite(value.y)
  ) {
    throw new TypeError("point must contain finite x and y numbers");
  }
  return { x: Math.round(value.x), y: Math.round(value.y) };
}

function dataUrlMimeType(url: string): string {
  const match = /^data:([^;,]+);base64,/.exec(url);
  if (!match) {
    throw new Error("Expected a base64 data URL");
  }
  return match[1];
}

function mediaWithBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(mediaWithBytes);
  }
  if (!isRecord(value)) {
    return value;
  }

  const copy: Record<string, unknown> = { ...value };
  for (const field of ["url", "data_url"] as const) {
    const url = copy[field];
    if (typeof url === "string" && url.startsWith("data:")) {
      copy.bytes = decodeDataUrlToBytes(url, dataUrlMimeType(url));
    }
  }
  if (Array.isArray(copy.screenshots)) {
    copy.screenshots = copy.screenshots.map(mediaWithBytes);
  }
  return copy;
}

function isDragHandle(value: unknown): value is DesktopDragHandle {
  return (
    isRecord(value) &&
    typeof value.start === "function" &&
    typeof value.move_to === "function" &&
    typeof value.end === "function"
  );
}

export class SkyTrustedService {
  private readonly client: object;
  private readonly target: string;
  private readonly methods: string[];
  private readonly dragHandles = new Map<string, DesktopDragHandle>();

  constructor(client: object, options: SkyTrustedServiceOptions = {}) {
    this.client = client;
    const desktop = typeof (client as { get_screenshot?: unknown }).get_screenshot === "function";
    this.target = options.target ?? (desktop ? "windows_desktop" : "windows");
    const defaultMethods = desktop ? DESKTOP_METHODS : WINDOW_METHODS;
    this.methods = [...(options.methods ?? defaultMethods)].filter(
      (method) => typeof (client as Record<string, unknown>)[method] === "function",
    );
  }

  async handleRpc(request: TrustedServiceRequest): Promise<TrustedServiceResponse> {
    try {
      return { ok: true, value: await this.dispatch(request) };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: errorCode(error),
          message: errorMessage(error),
          retryable: isRecord(error) && typeof error.retryable === "boolean" ? error.retryable : undefined,
        },
      };
    }
  }

  private async dispatch(request: TrustedServiceRequest): Promise<unknown> {
    if (!isRecord(request) || typeof request.type !== "string") {
      throw new TypeError("Trusted service request must be an object with a type");
    }

    switch (request.type) {
      case "setup":
        return { target: this.target, methods: [...this.methods] };
      case "execute":
        return this.execute(request.method, request.args);
      case "drag_start":
        return this.dragStart(request.handleId, request.point);
      case "drag_move":
        return this.dragMove(request.handleId, request.point);
      case "drag_end":
        return this.dragEnd(request.handleId, request.point);
      case "turnEnded":
        return this.turnEnded(request.sessionId, request.turnId);
      case "afterCell":
        return undefined;
      default:
        throw new TypeError(`Unsupported trusted service request type: ${(request as { type: string }).type}`);
    }
  }

  private async execute(methodValue: unknown, argsValue: unknown): Promise<unknown> {
    const method = requireString(methodValue, "method");
    if (!this.methods.includes(method)) {
      throw new Error(`Method is not exposed by the sky service: ${method}. Available methods: ${this.methods.join(", ")}`);
    }
    if (!Array.isArray(argsValue)) {
      throw new TypeError("execute args must be an array");
    }
    const fn = (this.client as Record<string, unknown>)[method];
    if (typeof fn !== "function") {
      throw new Error(`Client does not implement method: ${method}`);
    }
    const result = await Reflect.apply(fn, this.client, argsValue);
    return mediaWithBytes(result);
  }

  private async dragStart(handleIdValue: unknown, pointValue: unknown): Promise<unknown> {
    const handleId = requireString(handleIdValue, "handleId");
    if (this.dragHandles.has(handleId)) {
      throw new Error(`Drag handle already exists: ${handleId}`);
    }
    const point = requirePoint(pointValue);
    const factory = (this.client as Record<string, unknown>).drag_handle;
    if (typeof factory !== "function") {
      throw new Error("The configured client does not support drag handles");
    }
    const handle = await Reflect.apply(factory, this.client, []);
    if (!isDragHandle(handle)) {
      throw new Error("drag_handle() did not return a valid drag handle");
    }
    this.dragHandles.set(handleId, handle);
    try {
      return await handle.start(point);
    } catch (error) {
      this.dragHandles.delete(handleId);
      throw error;
    }
  }

  private async dragMove(handleIdValue: unknown, pointValue: unknown): Promise<unknown> {
    const handle = this.requireDragHandle(handleIdValue);
    return handle.move_to(requirePoint(pointValue));
  }

  private async dragEnd(handleIdValue: unknown, pointValue: unknown): Promise<unknown> {
    const handleId = requireString(handleIdValue, "handleId");
    const handle = this.requireDragHandle(handleId);
    try {
      return await handle.end(pointValue === undefined ? undefined : requirePoint(pointValue));
    } finally {
      this.dragHandles.delete(handleId);
    }
  }

  private requireDragHandle(handleIdValue: unknown): DesktopDragHandle {
    const handleId = requireString(handleIdValue, "handleId");
    const handle = this.dragHandles.get(handleId);
    if (!handle) {
      throw new Error(`Unknown or expired drag handle: ${handleId}`);
    }
    return handle;
  }

  private async turnEnded(sessionId: unknown, turnId: unknown): Promise<void> {
    const endTurn = (this.client as Record<string, unknown>).end_turn;
    if (typeof endTurn === "function") {
      await Reflect.apply(endTurn, this.client, [
        {
          session_id: requireString(sessionId, "sessionId"),
          turn_id: requireString(turnId, "turnId"),
        },
      ]);
    }
  }
}
