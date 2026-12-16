import type {
  ApprovalDecision,
  ApprovalRequestPayload,
  ElicitationHandler,
  Point,
  TrustedServiceRequest,
  TrustedServiceResponse,
  TurnMetadata,
  WindowRef,
} from "../shared/index.js";

export interface TrustedServiceHandler {
  name: string;
  handle(req: TrustedServiceRequest, meta?: TurnMetadata): Promise<unknown>;
  close?(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPoint(value: unknown): value is Point {
  return isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

function isWindowRef(value: unknown): value is WindowRef {
  return (
    isRecord(value) &&
    typeof value.app === "string" &&
    typeof value.id === "number" &&
    Number.isInteger(value.id)
  );
}

export function validateTrustedServiceRequest(value: unknown): TrustedServiceRequest {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new TypeError("Trusted service request must be an object with a type");
  }

  switch (value.type) {
    case "setup":
      if (value.params !== undefined && !isRecord(value.params)) {
        throw new TypeError("setup.params must be an object");
      }
      return value as TrustedServiceRequest;
    case "execute":
      if (!isNonEmptyString(value.method)) {
        throw new TypeError("execute.method must be a non-empty string");
      }
      if (!Array.isArray(value.args)) {
        throw new TypeError("execute.args must be an array");
      }
      return value as TrustedServiceRequest;
    case "drag_start":
      if (!isNonEmptyString(value.handleId) || !isPoint(value.point)) {
        throw new TypeError("drag_start requires handleId and a finite point");
      }
      if (value.window !== undefined && !isWindowRef(value.window)) {
        throw new TypeError("drag_start.window must be a window reference");
      }
      return value as TrustedServiceRequest;
    case "drag_move":
      if (!isNonEmptyString(value.handleId) || !isPoint(value.point)) {
        throw new TypeError("drag_move requires handleId and a finite point");
      }
      return value as TrustedServiceRequest;
    case "drag_end":
      if (!isNonEmptyString(value.handleId)) {
        throw new TypeError("drag_end requires handleId");
      }
      if (value.point !== undefined && !isPoint(value.point)) {
        throw new TypeError("drag_end.point must be a finite point");
      }
      return value as TrustedServiceRequest;
    case "turnEnded":
      if (
        !isNonEmptyString(value.sessionId) ||
        !isNonEmptyString(value.turnId) ||
        !isNonEmptyString(value.event)
      ) {
        throw new TypeError("turnEnded requires non-empty sessionId, turnId, and event");
      }
      return value as TrustedServiceRequest;
    case "afterCell":
      if (!isNonEmptyString(value.executionId)) {
        throw new TypeError("afterCell requires a non-empty executionId");
      }
      return value as TrustedServiceRequest;
    default:
      throw new TypeError(`Unknown trusted service request type: ${value.type}`);
  }
}

function errorResponse(code: string, message: string, retryable = false): TrustedServiceResponse {
  return { ok: false, error: { code, message, retryable } };
}

function isTrustedServiceResponse(value: unknown): value is TrustedServiceResponse {
  if (!isRecord(value) || typeof value.ok !== "boolean") {
    return false;
  }
  return value.ok ? "value" in value || Object.keys(value).length === 1 : isRecord(value.error);
}

export class TrustedServiceBridge {
  private readonly services = new Map<string, TrustedServiceHandler>();
  private readonly completedTurns = new Set<string>();
  private elicitationHandler: ElicitationHandler | undefined;

  register(service: TrustedServiceHandler): void {
    if (!service || !isNonEmptyString(service.name) || typeof service.handle !== "function") {
      throw new TypeError("Trusted services require a name and handle method");
    }
    if (this.services.has(service.name)) {
      throw new Error(`Trusted service already registered: ${service.name}`);
    }
    this.services.set(service.name, service);
  }

  unregister(name: string): boolean {
    return this.services.delete(name);
  }

  hasService(name: string): boolean {
    return this.services.has(name);
  }

  listServices(): string[] {
    return [...this.services.keys()].sort();
  }

  setElicitationHandler(handler: ElicitationHandler | undefined): void {
    this.elicitationHandler = handler;
  }

  getElicitationHandler(): ElicitationHandler | undefined {
    return this.elicitationHandler;
  }

  async requestElicitation(
    request: ApprovalRequestPayload,
    meta?: TurnMetadata,
  ): Promise<ApprovalDecision> {
    if (!this.elicitationHandler) {
      return { approved: false, reason: "No elicitation handler is registered" };
    }
    return this.elicitationHandler(request, meta);
  }

  async rpc(
    serviceName: string,
    request: unknown,
    meta?: TurnMetadata,
  ): Promise<TrustedServiceResponse> {
    if (!isNonEmptyString(serviceName)) {
      return errorResponse("INVALID_SERVICE", "Service name must be a non-empty string");
    }

    let validated: TrustedServiceRequest;
    try {
      validated = validateTrustedServiceRequest(request);
    } catch (error) {
      return errorResponse(
        "INVALID_TRUSTED_REQUEST",
        error instanceof Error ? error.message : String(error),
      );
    }

    const service = this.services.get(serviceName);
    if (!service) {
      return errorResponse("UNKNOWN_SERVICE", `Unknown trusted service: ${serviceName}`);
    }

    try {
      const value = await service.handle(validated, meta);
      return isTrustedServiceResponse(value) ? value : { ok: true, value };
    } catch (error) {
      const coded = error as { code?: unknown; retryable?: unknown } | undefined;
      return errorResponse(
        typeof coded?.code === "string" ? coded.code : "TRUSTED_SERVICE_ERROR",
        error instanceof Error ? error.message : String(error),
        typeof coded?.retryable === "boolean" ? coded.retryable : false,
      );
    }
  }

  async broadcastTurnEnded(
    sessionId: string,
    turnId: string,
    event: string,
    meta?: TurnMetadata,
  ): Promise<TrustedServiceResponse> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(turnId) || !isNonEmptyString(event)) {
      return errorResponse(
        "INVALID_TRUSTED_REQUEST",
        "turnEnded requires non-empty sessionId, turnId, and event",
      );
    }

    const key = JSON.stringify([sessionId, turnId]);
    if (this.completedTurns.has(key)) {
      return { ok: true, value: { deduplicated: true, notified: [] } };
    }
    this.completedTurns.add(key);

    const request: TrustedServiceRequest = { type: "turnEnded", sessionId, turnId, event };
    const notified: string[] = [];
    const failures: Record<string, string> = {};

    await Promise.all(
      [...this.services.values()].map(async (service) => {
        try {
          const value = await service.handle(request, meta);
          if (isTrustedServiceResponse(value) && !value.ok) {
            throw new Error(value.error.message);
          }
          notified.push(service.name);
        } catch (error) {
          failures[service.name] = error instanceof Error ? error.message : String(error);
        }
      }),
    );

    if (Object.keys(failures).length > 0) {
      return errorResponse(
        "TRUSTED_SERVICE_ERROR",
        `turnEnded failed for ${Object.keys(failures).sort().join(", ")}`,
      );
    }
    return { ok: true, value: { deduplicated: false, notified: notified.sort() } };
  }

  resetTurnDedup(): void {
    this.completedTurns.clear();
  }

  async close(): Promise<void> {
    const services = [...this.services.values()];
    await Promise.all(
      services.map(async (service) => {
        if (service.close) {
          await service.close();
        }
      }),
    );
  }
}
