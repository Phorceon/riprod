import { Buffer } from "node:buffer";

import type {
  AccessibilityState,
  AppInfo,
  ApprovalDecision,
  ApprovalRequestPayload,
  BrowserRef,
  MouseButton,
  PasteFormat,
  Point,
  PolicyDecision,
  PolicyEvaluationInput,
  ScreenshotRegion,
  ScrollDirection,
  SurfaceName,
  TabRef,
  TrustedServiceRequest,
  TurnMetadata,
  WindowRef,
} from "../shared/index.js";
import { PhysicalEscapeInterruptError, PolicyDeniedError } from "../shared/index.js";

export type {
  AccessibilityState,
  AppInfo,
  ApprovalDecision,
  ApprovalRequestPayload,
  BrowserRef,
  DesktopScreenshotResult,
  DiagnosticState,
  MouseButton,
  PasteFormat,
  Point,
  PolicyDecision,
  PolicyEvaluationInput,
  Rect,
  ScreenshotRegion,
  ScrollDirection,
  SurfaceName,
  TabRef,
  TrustedServiceRequest,
  TrustedServiceResponse,
  TurnMetadata,
  WindowRef,
  WindowStateResult,
} from "../shared/index.js";
export {
  PHYSICAL_ESCAPE_MESSAGE,
  PhysicalEscapeInterruptError,
  PolicyDeniedError,
  StaleReferenceError,
} from "../shared/index.js";

export interface HelperTransportLike {
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    meta?: TurnMetadata,
  ): Promise<T>;
  close(): Promise<void>;
  endTurn?(meta?: TurnMetadata): Promise<unknown>;
}

export interface PolicyEngineLike {
  evaluate(input: PolicyEvaluationInput): PolicyDecision;
  recordApproval?(
    input: PolicyEvaluationInput,
    scope?: "session" | "always" | "persistent",
  ): unknown;
}

export type ApprovalHandler = (
  request: ApprovalRequestPayload,
  meta?: TurnMetadata,
) => Promise<ApprovalDecision> | ApprovalDecision;

export type ImageEmitter = (
  urlOrBytes: string | Uint8Array,
  detail?: "low" | "high" | "original",
) => Promise<void> | void;

export type TabReference =
  | string
  | {
      tabId?: string;
      mention?: string;
      url?: string;
      browserId?: string;
    };

export interface BrowserProviderLike {
  listBrowsers(options?: Record<string, unknown>): Promise<BrowserRef[]>;
  listTabs(options?: Record<string, unknown>): Promise<TabRef[]>;
  createTab(
    browserId: string,
    url?: string,
    options?: Record<string, unknown>,
  ): Promise<TabRef>;
  getTab(reference: TabReference, options?: Record<string, unknown>): Promise<TabRef>;
  getBrowser(options?: Record<string, unknown>): Promise<BrowserRef>;
  close(): Promise<void>;
}

export interface WindowsClientOptions {
  emitImage?: ImageEmitter;
  policyEngine?: PolicyEngineLike;
  approvalHandler?: ApprovalHandler;
  turnMetadata?: TurnMetadata;
}

export interface WindowStateOptions {
  window: WindowRef;
  include_screenshot?: boolean;
  include_text?: boolean;
}

export interface CoordinateInput {
  window: WindowRef;
  x: number;
  y: number;
  screenshotId?: string;
}

export interface ClickInput extends CoordinateInput {
  mouse_button?: MouseButton;
  click_count?: number;
}

export type MoveInput = CoordinateInput;

export interface DragInput {
  window: WindowRef;
  from_x: number;
  from_y: number;
  to_x: number;
  to_y: number;
  screenshotId?: string;
}

export interface ScrollInput extends CoordinateInput {
  scrollX?: number;
  scrollY?: number;
}

export interface ElementInput {
  window: WindowRef;
  element_index: number;
}

export interface ClickElementInput extends ElementInput {
  mouse_button?: MouseButton;
  click_count?: number;
}

export interface ScrollElementInput extends ElementInput {
  direction: ScrollDirection;
  pages?: number;
}

export interface SetValueInput extends ElementInput {
  value: string;
}

export interface SecondaryActionInput extends ElementInput {
  action: string;
}

export interface KeyInput {
  window: WindowRef;
  key: string;
}

export interface TextInput {
  window: WindowRef;
  text: string;
}

export interface PasteInput extends TextInput {
  format?: PasteFormat;
}

export interface CachedWindowObservation {
  revision: number;
  screenshotIds: string[];
  hasAccessibility: boolean;
  accessibilityRevision?: number;
  capturedAt: number;
}

export interface DesktopClientOptions {
  emitImage?: ImageEmitter;
  policyEngine?: PolicyEngineLike;
  approvalHandler?: ApprovalHandler;
  turnMetadata?: TurnMetadata;
  writeScreenshotsToTemp?: boolean;
  tempRoot?: string;
}

export interface DesktopPointInput {
  x: number;
  y: number;
}

export interface DesktopClickInput extends DesktopPointInput {
  mouse_button?: MouseButton;
  click_count?: number;
}

export interface DesktopScrollInput extends DesktopPointInput {
  notches?: number;
  notches_x?: number;
  notches_y?: number;
  delta_x?: number;
  delta_y?: number;
}

export interface DesktopDragHandle {
  start(point: DesktopPointInput): Promise<unknown>;
  move_to(point: DesktopPointInput): Promise<unknown>;
  end(point?: DesktopPointInput): Promise<unknown>;
}

export interface SkyTrustedServiceOptions {
  target?: string;
  methods?: string[];
}

export interface NodeReplRpcLike {
  rpc(service: string, request: TrustedServiceRequest): Promise<unknown>;
}

export interface Observation {
  window: WindowRef;
  screenshots: ScreenshotRegion[];
  accessibility: AccessibilityState | null;
  revision: number;
  screenshotId?: string;
  capturedAt: number;
}

export interface NativeClickOptions {
  screenshotId?: string;
  mouseButton?: MouseButton;
  clickCount?: number;
}

export interface NativeScrollOptions {
  screenshotId?: string;
  scrollX?: number;
  scrollY?: number;
}

export interface NativeDragOptions {
  screenshotId?: string;
}

export interface NativeAppHandle {
  readonly window: WindowRef;
  readonly observation: Observation | null;
  readonly revision: number | null;
  readonly screenshotId: string | undefined;
  observe(options?: {
    includeScreenshot?: boolean;
    includeText?: boolean;
  }): Promise<Observation>;
  click(point: Point, options?: NativeClickOptions): Promise<unknown>;
  clickElement(
    elementIndex: number,
    options?: { mouseButton?: MouseButton; clickCount?: number },
  ): Promise<unknown>;
  type(text: string): Promise<unknown>;
  pressKey(key: string): Promise<unknown>;
  paste(text: string, options?: { format?: PasteFormat }): Promise<unknown>;
  scroll(point: Point, options?: NativeScrollOptions): Promise<unknown>;
  drag(from: Point, to: Point, options?: NativeDragOptions): Promise<unknown>;
  setValue(elementIndex: number, value: string): Promise<unknown>;
  performAction(elementIndex: number, action: string): Promise<unknown>;
  activate(): Promise<unknown>;
}

export interface CuaState {
  surfaces: SurfaceName[];
  apps: AppInfo[];
  windows: WindowRef[];
  browsers: Array<BrowserRef & { tabs: TabRef[] }>;
  errors?: string[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodeDataUrlToBytes(url: string, expectedMimeType = "image/jpeg"): Uint8Array {
  const prefix = `data:${expectedMimeType};base64,`;
  if (!url.startsWith(prefix)) {
    throw new Error(`Expected a ${expectedMimeType} base64 data URL`);
  }
  const encoded = url.slice(prefix.length);
  if (encoded.length === 0) {
    throw new Error("Screenshot data URL is empty");
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error("Screenshot data URL contains invalid base64");
  }
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

export function errorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === "string") {
    return error.code;
  }
  if (error instanceof Error) {
    return error.name;
  }
  return "UNKNOWN_ERROR";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isPhysicalEscapeError(error: unknown): boolean {
  return (
    error instanceof PhysicalEscapeInterruptError ||
    errorCode(error) === "PHYSICAL_ESCAPE_INTERRUPT" ||
    errorMessage(error).includes("physical Escape key")
  );
}

export function asPolicyDenied(error: PolicyDecision & { kind: "deny" }): PolicyDeniedError {
  return new PolicyDeniedError(error.reason, error.rule);
}
