import type {
  AppInfo,
  DiagnosticState,
  ScrollDirection,
  TurnMetadata,
  WindowRef,
  WindowStateResult,
} from "../shared/index.js";
import {
  parseKeyChord,
  PolicyDeniedError,
  StaleReferenceError,
} from "../shared/index.js";

import {
  asPolicyDenied,
  isRecord,
  type ApprovalHandler,
  type CachedWindowObservation,
  type ClickElementInput,
  type ClickInput,
  type DragInput,
  type ElementInput,
  type HelperTransportLike,
  type ImageEmitter,
  type KeyInput,
  type MoveInput,
  type PasteInput,
  type PolicyEngineLike,
  type ScrollElementInput,
  type ScrollInput,
  type SecondaryActionInput,
  type SetValueInput,
  type TextInput,
  type WindowsClientOptions,
  type WindowStateOptions,
} from "./types.js";

const MOUSE_BUTTONS = new Set(["left", "right", "middle"]);
const SCROLL_DIRECTIONS = new Set<ScrollDirection>(["up", "down", "left", "right"]);
const PASTE_FORMATS = new Set(["text", "md", "html"]);

function validationError(message: string): TypeError {
  return new TypeError(message);
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw validationError(`${name} must be an object`);
  }
  return value;
}

function finiteRounded(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw validationError(`${name} must be a finite number`);
  }
  return Math.round(value);
}

function nonNegativeInteger(value: unknown, name: string): number {
  const numeric = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isInteger(numeric) || numeric < 0) {
    throw validationError(`${name} must be a non-negative integer`);
  }
  return numeric;
}

function positiveInteger(value: unknown, name: string): number {
  const numeric = nonNegativeInteger(value, name);
  if (numeric === 0) {
    throw validationError(`${name} must be positive`);
  }
  return numeric;
}

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw validationError(`${name} must be a non-empty string`);
  }
  return value;
}

export function normalizeWindowRef(value: unknown): WindowRef {
  const raw = requireObject(value, "window");
  const app = nonEmptyString(raw.app, "window.app");
  const id = nonNegativeInteger(raw.id, "window.id");
  return { ...(raw as unknown as WindowRef), app, id };
}

function normalizeMouseAndCount(
  mouseButton: unknown,
  clickCount: unknown,
): { mouse_button: "left" | "right" | "middle"; click_count: number } {
  const button = mouseButton === undefined ? "left" : mouseButton;
  if (typeof button !== "string" || !MOUSE_BUTTONS.has(button)) {
    throw validationError("mouse_button must be left, right, or middle");
  }
  const count = clickCount === undefined ? 1 : positiveInteger(clickCount, "click_count");
  if (button === "right" && count > 1) {
    throw validationError("Right double-click is not supported");
  }
  return { mouse_button: button as "left" | "right" | "middle", click_count: count };
}

function normalizeElementIndex(value: unknown): number {
  return nonNegativeInteger(value, "element_index");
}

function normalizeWindowedInput<T extends { window: WindowRef }>(input: T): T {
  if (!isRecord(input)) {
    throw validationError("input must be an object");
  }
  return { ...input, window: normalizeWindowRef(input.window) };
}

export class WindowsComputerUseClient {
  private readonly transport: HelperTransportLike;
  private readonly emitImage?: ImageEmitter;
  private readonly policyEngine?: PolicyEngineLike;
  private readonly approvalHandler?: ApprovalHandler;
  private readonly turnMetadata?: TurnMetadata;
  private readonly observations = new Map<number, CachedWindowObservation>();
  private latestRevision = 0;
  private closed = false;

  constructor(transport: HelperTransportLike, options: WindowsClientOptions = {}) {
    this.transport = transport;
    this.emitImage = options.emitImage;
    this.policyEngine = options.policyEngine;
    this.approvalHandler = options.approvalHandler;
    this.turnMetadata = options.turnMetadata;
  }

  get snapshotRevision(): number {
    return this.latestRevision;
  }

  observationFor(window: WindowRef): CachedWindowObservation | undefined {
    const normalized = normalizeWindowRef(window);
    return this.observations.get(normalized.id);
  }

  async get_window_state(input: WindowStateOptions): Promise<WindowStateResult> {
    const window = normalizeWindowRef(input?.window);
    const includeScreenshot = input.include_screenshot ?? true;
    const includeText = input.include_text ?? false;
    if (typeof includeScreenshot !== "boolean" || typeof includeText !== "boolean") {
      throw validationError("include_screenshot and include_text must be boolean");
    }
    if (!includeScreenshot && !includeText) {
      throw validationError("get_window_state requires include_screenshot or include_text");
    }

    const result = await this.request<unknown>("get_window_state", {
      window,
      include_screenshot: includeScreenshot,
      include_text: includeText,
    });
    const state = this.validateWindowState(result);

    this.latestRevision = state.snapshotRevision;
    this.observations.set(state.window.id, {
      revision: state.snapshotRevision,
      screenshotIds: state.screenshots.map((shot) => shot.id),
      hasAccessibility: state.accessibility !== null,
      accessibilityRevision: state.accessibility?.revision,
      capturedAt: state.capturedAt,
    });

    if (this.emitImage) {
      for (const screenshot of state.screenshots) {
        await this.emitImage(screenshot.url, "original");
      }
    }
    return state;
  }

  async click(input: ClickInput): Promise<unknown> {
    const click = normalizeMouseAndCount(input?.mouse_button, input?.click_count);
    const normalized = this.normalizeCoordinateInput(input);
    const params = { ...normalized, ...click };
    await this.preflight("click", params, normalized.window);
    return this.request("click", params);
  }

  async move(input: MoveInput): Promise<unknown> {
    const normalized = this.normalizeCoordinateInput(input);
    await this.preflight("move", normalized, normalized.window);
    return this.request("move", normalized);
  }

  async drag(input: DragInput): Promise<unknown> {
    const window = normalizeWindowRef(input?.window);
    const normalized = {
      window,
      from_x: finiteRounded(input.from_x, "from_x"),
      from_y: finiteRounded(input.from_y, "from_y"),
      to_x: finiteRounded(input.to_x, "to_x"),
      to_y: finiteRounded(input.to_y, "to_y"),
      screenshotId: this.validateScreenshotReference(window, input.screenshotId),
    };
    await this.preflight("drag", normalized, window);
    return this.request("drag", normalized);
  }

  async scroll(input: ScrollInput): Promise<unknown> {
    const normalized = this.normalizeCoordinateInput(input);
    const scrollX = finiteRounded(input.scrollX ?? 0, "scrollX");
    const scrollY = finiteRounded(input.scrollY ?? 0, "scrollY");
    if (scrollX === 0 && scrollY === 0) {
      throw validationError("scroll requires a non-zero scrollX or scrollY");
    }
    const params = { ...normalized, scrollX, scrollY };
    await this.preflight("scroll", params, normalized.window);
    return this.request("scroll", params);
  }

  async click_element(input: ClickElementInput): Promise<unknown> {
    const window = normalizeWindowRef(input?.window);
    const elementIndex = normalizeElementIndex(input.element_index);
    const click = normalizeMouseAndCount(input.mouse_button, input.click_count);
    this.requireAccessibilityObservation(window);
    const params = { window, element_index: elementIndex, ...click };
    await this.preflight("click_element", params, window);
    return this.request("click_element", params);
  }

  async scroll_element(input: ScrollElementInput): Promise<unknown> {
    const window = normalizeWindowRef(input?.window);
    const elementIndex = normalizeElementIndex(input.element_index);
    if (!SCROLL_DIRECTIONS.has(input.direction)) {
      throw validationError("direction must be up, down, left, or right");
    }
    const pages = input.pages === undefined ? 1 : positiveInteger(input.pages, "pages");
    this.requireAccessibilityObservation(window);
    const params = { window, element_index: elementIndex, direction: input.direction, pages };
    await this.preflight("scroll_element", params, window);
    return this.request("scroll_element", params);
  }

  async set_value(input: SetValueInput): Promise<unknown> {
    const window = normalizeWindowRef(input?.window);
    const elementIndex = normalizeElementIndex(input.element_index);
    if (typeof input.value !== "string") {
      throw validationError("value must be a string");
    }
    this.requireAccessibilityObservation(window);
    const params = { window, element_index: elementIndex, value: input.value };
    await this.preflight("set_value", params, window);
    return this.request("set_value", params);
  }

  async perform_secondary_action(input: SecondaryActionInput): Promise<unknown> {
    const window = normalizeWindowRef(input?.window);
    const elementIndex = normalizeElementIndex(input.element_index);
    const action = nonEmptyString(input.action, "action");
    this.requireAccessibilityObservation(window);
    const params = { window, element_index: elementIndex, action };
    await this.preflight("perform_secondary_action", params, window);
    return this.request("perform_secondary_action", params);
  }

  async press_key(input: KeyInput): Promise<unknown> {
    const normalized = normalizeWindowedInput(input);
    const chord = parseKeyChord(nonEmptyString(input.key, "key")).normalized;
    const params = { ...normalized, key: chord };
    await this.preflight("press_key", params, normalized.window);
    return this.request("press_key", params);
  }

  async hold_key(input: {
    window: WindowRef;
    key?: string;
    keys?: string[];
    duration_ms: number;
  }): Promise<unknown> {
    const normalized = normalizeWindowedInput(input);
    const durationMs = positiveInteger(input.duration_ms, "duration_ms");
    if (durationMs < 10 || durationMs > 10000) {
      throw validationError("duration_ms must be between 10 and 10000");
    }
    const params: Record<string, unknown> = { window: normalized.window, duration_ms: durationMs };
    if (Array.isArray(input.keys) && input.keys.length > 0) {
      params.keys = input.keys.map((token, idx) => nonEmptyString(token, `keys[${idx}]`));
    } else {
      params.key = nonEmptyString(input.key, "key");
    }
    await this.preflight("hold_key", params, normalized.window);
    return this.request("hold_key", params);
  }

  async hold_mouse(input: {
    window: WindowRef;
    mouse_button?: "left" | "right" | "middle";
    duration_ms: number;
  }): Promise<unknown> {
    const normalized = normalizeWindowedInput(input);
    const click = normalizeMouseAndCount(input.mouse_button, 1);
    const durationMs = positiveInteger(input.duration_ms, "duration_ms");
    if (durationMs < 10 || durationMs > 10000) {
      throw validationError("duration_ms must be between 10 and 10000");
    }
    const params = { window: normalized.window, mouse_button: click.mouse_button, duration_ms: durationMs };
    await this.preflight("hold_mouse", params, normalized.window);
    return this.request("hold_mouse", params);
  }

  async move_relative(input: {
    window: WindowRef;
    dx: number;
    dy: number;
    steps?: number;
  }): Promise<unknown> {
    const normalized = normalizeWindowedInput(input);
    const dx = finiteRounded(input.dx, "dx");
    const dy = finiteRounded(input.dy, "dy");
    if (dx === 0 && dy === 0) {
      throw validationError("move_relative requires a non-zero dx or dy");
    }
    const steps = input.steps === undefined ? 10 : positiveInteger(input.steps, "steps");
    const params = { window: normalized.window, dx, dy, steps };
    await this.preflight("move_relative", params, normalized.window);
    return this.request("move_relative", params);
  }

  async type_text(input: TextInput): Promise<unknown> {
    const normalized = normalizeWindowedInput(input);
    if (typeof input.text !== "string" || input.text.length === 0) {
      throw validationError("text must be a non-empty string");
    }
    const params = { ...normalized, text: input.text };
    await this.preflight("type_text", params, normalized.window);
    return this.request("type_text", params);
  }

  async paste(input: PasteInput): Promise<unknown> {
    const normalized = normalizeWindowedInput(input);
    const text = nonEmptyString(input.text, "text");
    const format = input.format ?? "text";
    if (!PASTE_FORMATS.has(format)) {
      throw validationError("format must be text, md, or html");
    }
    const params = { ...normalized, text, format };
    await this.preflight("paste", params, normalized.window);
    return this.request("paste", params);
  }

  async list_apps(): Promise<AppInfo[]> {
    return this.request<AppInfo[]>("list_apps");
  }

  async list_windows(): Promise<WindowRef[]> {
    return this.request<WindowRef[]>("list_windows");
  }

  async get_window(input: { id: number | string; app?: string }): Promise<WindowRef> {
    const id = nonNegativeInteger(input?.id, "id");
    const params: Record<string, unknown> = { id };
    if (input.app !== undefined) {
      params.app = nonEmptyString(input.app, "app");
    }
    return this.request<WindowRef>("get_window", params);
  }

  async launch_app(input: { app: string }): Promise<unknown> {
    const app = nonEmptyString(input?.app, "app");
    await this.preflight("launch_app", { app });
    return this.request("launch_app", { app });
  }

  async activate_window(input: { window: WindowRef }): Promise<unknown> {
    const window = normalizeWindowRef(input?.window);
    await this.preflight("activate_window", { window }, window);
    return this.request("activate_window", { window });
  }

  async diagnostic_state(): Promise<DiagnosticState> {
    return this.request<DiagnosticState>("diagnostic_state");
  }

  async end_turn(meta?: TurnMetadata): Promise<void> {
    this.assertOpen();
    if (this.transport.endTurn) {
      await this.transport.endTurn(this.mergeMeta(meta));
      return;
    }
    await this.request("end_turn", {}, meta);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.transport.close();
  }

  private normalizeCoordinateInput(input: ClickInput | MoveInput | ScrollInput): {
    window: WindowRef;
    x: number;
    y: number;
    screenshotId?: string;
  } {
    const window = normalizeWindowRef(input?.window);
    return {
      window,
      x: finiteRounded(input.x, "x"),
      y: finiteRounded(input.y, "y"),
      screenshotId: this.validateScreenshotReference(window, input.screenshotId),
    };
  }

  private validateScreenshotReference(window: WindowRef, screenshotId?: string): string | undefined {
    const observation = this.observations.get(window.id);
    if (!observation || observation.screenshotIds.length === 0) {
      throw new StaleReferenceError(`No current screenshot observation is available for window ${window.id}`);
    }
    if (screenshotId !== undefined) {
      nonEmptyString(screenshotId, "screenshotId");
      if (!observation.screenshotIds.includes(screenshotId)) {
        throw new StaleReferenceError(
          `screenshotId "${screenshotId}" is not part of revision ${observation.revision} for window ${window.id}`,
        );
      }
      return screenshotId;
    }
    if (observation.screenshotIds.length > 1) {
      throw new StaleReferenceError(
        `Window ${window.id} has ${observation.screenshotIds.length} screenshot regions; screenshotId is required`,
      );
    }
    return undefined;
  }

  private requireAccessibilityObservation(window: WindowRef): void {
    const observation = this.observations.get(window.id);
    if (!observation?.hasAccessibility) {
      throw new StaleReferenceError(`No current accessibility observation is available for window ${window.id}`);
    }
  }

  private validateWindowState(value: unknown): WindowStateResult {
    const raw = requireObject(value, "get_window_state result");
    const window = normalizeWindowRef(raw.window);
    if (!Array.isArray(raw.screenshots)) {
      throw validationError("get_window_state result screenshots must be an array");
    }
    const screenshots = raw.screenshots.map((entry, index) => {
      const shot = requireObject(entry, `screenshots[${index}]`);
      const id = nonEmptyString(shot.id, `screenshots[${index}].id`);
      const url = nonEmptyString(shot.url, `screenshots[${index}].url`);
      for (const field of ["zIndex", "originX", "originY", "width", "height"] as const) {
        if (typeof shot[field] !== "number" || !Number.isFinite(shot[field])) {
          throw validationError(`screenshots[${index}].${field} must be finite`);
        }
      }
      if (
        !Number.isInteger(shot.zIndex) ||
        typeof shot.width !== "number" ||
        shot.width <= 0 ||
        typeof shot.height !== "number" ||
        shot.height <= 0
      ) {
        throw validationError(`screenshots[${index}] has invalid dimensions or zIndex`);
      }
      return { ...(shot as object), id, url } as WindowStateResult["screenshots"][number];
    });

    let accessibility = raw.accessibility;
    if (accessibility !== null && accessibility !== undefined) {
      const ax = requireObject(accessibility, "accessibility");
      if (typeof ax.tree !== "string") {
        throw validationError("accessibility.tree must be a string");
      }
      accessibility = ax;
    } else {
      accessibility = null;
    }

    const snapshotRevision = nonNegativeInteger(raw.snapshotRevision, "snapshotRevision");
    const capturedAt =
      typeof raw.capturedAt === "number" && Number.isFinite(raw.capturedAt) ? raw.capturedAt : Date.now();
    return {
      ...(raw as unknown as WindowStateResult),
      window,
      screenshots,
      accessibility: accessibility as WindowStateResult["accessibility"],
      snapshotRevision,
      capturedAt,
    };
  }

  private async preflight(
    method: string,
    params: Record<string, unknown>,
    window?: WindowRef,
  ): Promise<void> {
    if (!this.policyEngine) {
      return;
    }
    const policyInput = {
      surface: "computer" as const,
      method,
      params,
      app: window?.app,
      windowTitle: window?.title,
      processName: window?.processName,
      sessionId: typeof this.turnMetadata?.session_id === "string" ? this.turnMetadata.session_id : undefined,
      turnId: typeof this.turnMetadata?.turn_id === "string" ? this.turnMetadata.turn_id : undefined,
    };
    const decision = this.policyEngine.evaluate(policyInput);
    if (decision.kind === "allow") {
      return;
    }
    if (decision.kind === "deny") {
      throw asPolicyDenied(decision);
    }
    if (!this.approvalHandler) {
      throw new PolicyDeniedError(`Action requires confirmation: ${decision.reason}`, "confirmation-unavailable");
    }
    const approval = await this.approvalHandler(
      {
        app: window?.app ?? "computer",
        displayName: window?.title ?? window?.app ?? "Computer use",
        riskLevel: decision.riskLevel,
        allowPersistentApproval: decision.allowPersistentApproval,
        action: method,
        reason: decision.reason,
        actionDigest: decision.actionDigest,
      },
      this.turnMetadata,
    );
    if (!approval.approved) {
      throw new PolicyDeniedError(approval.reason ?? `Action was not approved: ${decision.reason}`, "approval-rejected");
    }
    if (approval.persist === "session") {
      this.policyEngine.recordApproval?.(policyInput, "session");
    } else if (approval.persist === "always" && decision.allowPersistentApproval) {
      this.policyEngine.recordApproval?.(policyInput, "always");
    }
  }

  private mergeMeta(meta?: TurnMetadata): TurnMetadata | undefined {
    if (!this.turnMetadata && !meta) {
      return undefined;
    }
    return { ...this.turnMetadata, ...meta };
  }

  private async request<T>(
    method: string,
    params: Record<string, unknown> = {},
    meta?: TurnMetadata,
  ): Promise<T> {
    this.assertOpen();
    return this.transport.request<T>(method, params, this.mergeMeta(meta));
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("WindowsComputerUseClient is closed");
    }
  }
}
