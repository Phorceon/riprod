/**
 * Shared clean-room wire protocol and domain contracts for open-cua.
 * Used across the native Windows helper (NDJSON stdio), named-pipe supervisor
 * (4-byte LE length-prefixed JSON-RPC 2.0), PolicyEngine, Sky/CUA SDK,
 * CDP Browser Bridge, and MCP persistent JS REPL server.
 */

export type MouseButton = "left" | "right" | "middle";
export type ScrollDirection = "up" | "down" | "left" | "right";
export type PasteFormat = "text" | "md" | "html";
export type WindowsTargetMode = "windows" | "windows_desktop";
export type SurfaceName = "computer" | "browser";

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowRef {
  app: string;
  id: number;
  title?: string;
  processId?: number;
  processName?: string;
  bounds?: Rect;
  focused?: boolean;
  minimized?: boolean;
  dpi?: number;
}

export interface AppInfo {
  id: string;
  displayName?: string;
  executablePath?: string;
  isRunning: boolean;
  windows: WindowRef[];
}

export interface ScreenshotRegion {
  id: string;
  zIndex: number;
  url: string; // data:image/jpeg;base64,...
  originX: number;
  originY: number;
  width: number;
  height: number;
  scaleFactor?: number;
  revision?: number;
  filepath?: string;
  bytes?: Uint8Array;
}

export interface AccessibilityState {
  tree: string;
  focused_element?: string;
  selected_text?: string;
  selected_elements?: string[];
  document_text?: string;
  revision?: number;
  element_count?: number;
  diffed?: boolean;
}

export interface WindowStateResult {
  window: WindowRef;
  screenshots: ScreenshotRegion[];
  accessibility: AccessibilityState | null;
  snapshotRevision: number;
  capturedAt: number;
}

export interface DesktopScreenshotResult {
  id: string;
  url: string;
  width: number;
  height: number;
  originX: number;
  originY: number;
  scaleFactor: number;
  revision: number;
  filepath?: string;
  bytes?: Uint8Array;
}

export interface DiagnosticState {
  pid: number;
  parentPid: number | null;
  dpiAwareness: string;
  snapshotRevision: number;
  accessibilityRevision: number;
  cachedWindows: number;
  cachedScreenshots: number;
  activeTurn: TurnMetadata | null;
  overlayActive: boolean;
  escapeHookInstalled: boolean;
  desktopLocked: boolean;
  lastInvalidationReason: string | null;
}

// ---------------------------------------------------------------------------
// Turn metadata & helper NDJSON wire protocol
// ---------------------------------------------------------------------------

export interface TurnMetadata {
  session_id?: string;
  turn_id?: string;
  model?: string;
  [key: string]: unknown;
}

export interface HelperRequestMeta extends TurnMetadata {
  "x-open-cua-request-budget-ms"?: number;
  "x-open-cua-approved-app"?: string;
}

export interface HelperRequest {
  protocol_version?: number;
  id: number;
  method: string;
  params: Record<string, unknown>;
  meta?: HelperRequestMeta;
}

export interface ApprovalRequestPayload {
  app: string;
  displayName: string;
  riskLevel: "low" | "medium" | "high";
  allowPersistentApproval: boolean;
  action?: string;
  reason?: string;
  actionDigest?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  persist?: "none" | "session" | "always";
  reason?: string;
}

export type HelperResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string; code?: string; retryable?: boolean }
  | { id: number; ok: false; approvalRequest: ApprovalRequestPayload };

export interface HelperEvent {
  event: string;
  payload?: Record<string, unknown>;
  timestamp?: number;
}

export type HelperWireMessage = HelperResponse | HelperEvent;

export function isHelperEvent(msg: unknown): msg is HelperEvent {
  return (
    typeof msg === "object" &&
    msg !== null &&
    typeof (msg as Record<string, unknown>).id !== "number" &&
    typeof (msg as Record<string, unknown>).event === "string"
  );
}

// ---------------------------------------------------------------------------
// Named-pipe 4-byte LE length-prefixed JSON-RPC 2.0 protocol
// ---------------------------------------------------------------------------

export const PIPE_MAX_OUTBOUND_BYTES = 8 * 1024 * 1024; // 8 MiB
export const PIPE_MAX_INBOUND_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: number | string;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: number | string | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcSuccess | JsonRpcError;

// ---------------------------------------------------------------------------
// Policy engine contracts
// ---------------------------------------------------------------------------

export type PolicyDecision =
  | { kind: "allow"; source: "default" | "session" | "persistent" | "rule" }
  | { kind: "deny"; reason: string; rule: string }
  | {
      kind: "confirm";
      riskLevel: "low" | "medium" | "high";
      reason: string;
      actionDigest: string;
      allowPersistentApproval: boolean;
    };

export interface PolicyEvaluationInput {
  surface: SurfaceName;
  method: string;
  params: Record<string, unknown>;
  app?: string;
  displayName?: string;
  processName?: string;
  windowTitle?: string;
  url?: string;
  sessionId?: string;
  turnId?: string;
}

// ---------------------------------------------------------------------------
// Trusted service & NodeREPL contracts
// ---------------------------------------------------------------------------

export type TrustedServiceRequest =
  | { type: "setup"; params?: Record<string, unknown> }
  | { type: "execute"; method: string; args: unknown[] }
  | { type: "drag_start"; handleId: string; point: Point; window?: WindowRef }
  | { type: "drag_move"; handleId: string; point: Point }
  | { type: "drag_end"; handleId: string; point?: Point }
  | { type: "turnEnded"; sessionId: string; turnId: string; event: string }
  | { type: "afterCell"; executionId: string };

export type TrustedServiceResponse =
  | { ok: true; value?: unknown }
  | { ok: false; error: { code: string; message: string; retryable?: boolean } };

export interface OutputEvent {
  type: "text" | "image" | "contentItem";
  text?: string;
  stream?: "stdout" | "stderr" | "write";
  itemId?: string;
  bytes?: Uint8Array;
  mimeType?: string;
  detail?: "low" | "high" | "original";
}

export type ElicitationHandler = (
  request: ApprovalRequestPayload,
  meta?: TurnMetadata
) => Promise<ApprovalDecision>;

export interface NodeReplUserApi {
  readonly env: Readonly<Record<string, string>>;
  readonly requestMeta: Readonly<TurnMetadata>;
  readonly cwd: string;
  readonly tmpDir: string;
  write(value: unknown, itemId?: string): void;
  emitImage(value: unknown, detail?: "low" | "high" | "original"): Promise<void>;
  emitContentItem(text: string): void;
  rpc(service: string, request: TrustedServiceRequest): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Browser bridge contracts
// ---------------------------------------------------------------------------

export interface BrowserRef {
  browserId: string;
  backendType: "cdp";
  wsEndpoint: string;
  capabilities: string[];
}

export interface TabRef {
  browserId: string;
  tabId: string;
  sessionId: string;
  url: string;
  title: string;
  ownership: "agent-created" | "user-claimed" | "external";
}

export interface DocumentKey {
  frameId: string;
  documentId: string;
}

export interface BrowserAxSnapshot {
  browserId: string;
  tabId: string;
  sessionId: string;
  snapshotId: string;
  documentKey: DocumentKey;
  revision: number;
  url: string;
  title: string;
  tree: string;
  elementCount: number;
  capturedAt: number;
}

export interface BrowserScreenshot {
  browserId: string;
  tabId: string;
  snapshotId: string;
  url: string; // data:image/jpeg;base64,... or png
  mimeType: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
  bytes: Uint8Array;
}

// ---------------------------------------------------------------------------
// Physical Escape interruption sentinel
// ---------------------------------------------------------------------------

export const PHYSICAL_ESCAPE_EXIT_CODE = 130;
export const PHYSICAL_ESCAPE_MESSAGE =
  "Computer Use was stopped by the user with the physical Escape key. Stop your work, do not call further Computer Use tools in this turn, and inform the user.";

export class PhysicalEscapeInterruptError extends Error {
  readonly code = "PHYSICAL_ESCAPE_INTERRUPT";
  readonly exitCode = PHYSICAL_ESCAPE_EXIT_CODE;
  constructor(message = PHYSICAL_ESCAPE_MESSAGE) {
    super(message);
    this.name = "PhysicalEscapeInterruptError";
  }
}

export class StaleReferenceError extends Error {
  readonly code = "STALE_REFERENCE";
  constructor(message: string) {
    super(message);
    this.name = "StaleReferenceError";
  }
}

export class PolicyDeniedError extends Error {
  readonly code = "POLICY_DENIED";
  readonly rule: string;
  constructor(message: string, rule: string) {
    super(message);
    this.name = "PolicyDeniedError";
    this.rule = rule;
  }
}
