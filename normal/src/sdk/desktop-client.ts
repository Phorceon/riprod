import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { DesktopScreenshotResult, TurnMetadata } from "../shared/index.js";
import { parseKeyChord, PolicyDeniedError, StaleReferenceError } from "../shared/index.js";

import {
  asPolicyDenied,
  decodeDataUrlToBytes,
  errorCode,
  errorMessage,
  isPhysicalEscapeError,
  isRecord,
  type ApprovalHandler,
  type DesktopClickInput,
  type DesktopClientOptions,
  type DesktopDragHandle,
  type DesktopPointInput,
  type DesktopScrollInput,
  type HelperTransportLike,
  type ImageEmitter,
  type PolicyEngineLike,
} from "./types.js";

const MOUSE_BUTTONS = new Set(["left", "right", "middle"]);

function validationError(message: string): TypeError {
  return new TypeError(message);
}

function finiteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw validationError(`${name} must be a finite number`);
  }
  return value;
}

function finiteRounded(value: unknown, name: string): number {
  return Math.round(finiteNumber(value, name));
}

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw validationError(`${name} must be a non-empty string`);
  }
  return value;
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw validationError(`${name} must be a positive integer`);
  }
  return value;
}

function normalizePoint(point: DesktopPointInput): { x: number; y: number } {
  return {
    x: finiteRounded(point?.x, "x"),
    y: finiteRounded(point?.y, "y"),
  };
}

function isTimeoutError(error: unknown): boolean {
  const code = errorCode(error).toUpperCase();
  return (
    code.includes("TIMEOUT") ||
    code === "ETIMEDOUT" ||
    errorMessage(error).toLowerCase().includes("timed out") ||
    errorMessage(error).toLowerCase().includes("timeout")
  );
}

export class WindowsDesktopClient {
  private readonly transport: HelperTransportLike;
  private readonly emitImage?: ImageEmitter;
  private readonly policyEngine?: PolicyEngineLike;
  private readonly approvalHandler?: ApprovalHandler;
  private readonly turnMetadata?: TurnMetadata;
  private readonly writeScreenshotsToTemp: boolean;
  private readonly tempRoot: string;
  private readonly sessionId = randomUUID();
  private tempDirPath?: string;
  private captureInFlight: Promise<DesktopScreenshotResult> | null = null;
  private inputChain: Promise<void> = Promise.resolve();
  private activeOperationId?: string;
  private activeDragId?: string;
  private hasScreenshot = false;
  private closed = false;

  constructor(transport: HelperTransportLike, options: DesktopClientOptions = {}) {
    this.transport = transport;
    this.emitImage = options.emitImage;
    this.policyEngine = options.policyEngine;
    this.approvalHandler = options.approvalHandler;
    this.turnMetadata = options.turnMetadata;
    this.writeScreenshotsToTemp = options.writeScreenshotsToTemp ?? true;
    this.tempRoot = options.tempRoot ?? tmpdir();
  }

  get tempDirectory(): string | undefined {
    return this.tempDirPath;
  }

  get screenshotInFlight(): boolean {
    return this.captureInFlight !== null;
  }

  async get_screenshot(): Promise<DesktopScreenshotResult> {
    this.assertOpen();
    if (this.captureInFlight) {
      return this.captureInFlight;
    }

    const capture = (async () => {
      let response: unknown;
      try {
        response = await this.transport.request(
          "desktop_get_screenshot",
          {},
          this.mergeMeta(),
        );
      } catch (error) {
        if (isPhysicalEscapeError(error)) {
          await this.closeAfterEscape();
        }
        throw error;
      }
      const screenshot = await this.normalizeScreenshot(response);
      this.hasScreenshot = true;
      if (this.emitImage) {
        await this.emitImage(screenshot.url, "original");
      }
      return screenshot;
    })();

    this.captureInFlight = capture;
    try {
      return await capture;
    } finally {
      if (this.captureInFlight === capture) {
        this.captureInFlight = null;
      }
    }
  }

  async click(input: DesktopClickInput): Promise<unknown> {
    const point = normalizePoint(input);
    const button = input.mouse_button ?? "left";
    if (!MOUSE_BUTTONS.has(button)) {
      throw validationError("mouse_button must be left, right, or middle");
    }
    const count = input.click_count === undefined ? 1 : positiveInteger(input.click_count, "click_count");
    if (count > 3) {
      throw validationError("click_count must be between 1 and 3");
    }
    if (button === "right" && count > 1) {
      throw validationError("Right double-click is not supported");
    }
    return this.input("desktop_click", { ...point, mouse_button: button, click_count: count }, true);
  }

  async move(input: DesktopPointInput): Promise<unknown> {
    return this.input("desktop_move", normalizePoint(input), true);
  }

  async scroll(input: DesktopScrollInput): Promise<unknown> {
    const point = normalizePoint(input);
    let deltaX = input.delta_x === undefined ? 0 : finiteNumber(input.delta_x, "delta_x");
    let deltaY = input.delta_y === undefined ? 0 : finiteNumber(input.delta_y, "delta_y");
    if (input.notches !== undefined) {
      deltaY += finiteNumber(input.notches, "notches") * 120;
    }
    if (input.notches_x !== undefined) {
      deltaX += finiteNumber(input.notches_x, "notches_x") * 120;
    }
    if (input.notches_y !== undefined) {
      deltaY += finiteNumber(input.notches_y, "notches_y") * 120;
    }
    if (deltaX === 0 && deltaY === 0) {
      throw validationError("scroll requires a non-zero notch or delta");
    }
    return this.input("desktop_scroll", { ...point, delta_x: deltaX, delta_y: deltaY }, true);
  }

  async drag(input: { path: DesktopPointInput[] }): Promise<unknown> {
    if (!Array.isArray(input?.path) || input.path.length < 2) {
      throw validationError("drag path must contain at least two points");
    }
    const path = input.path.map(normalizePoint);
    const dragId = randomUUID();
    return this.input("desktop_drag", { path, drag_id: dragId }, true, dragId);
  }

  drag_handle(): DesktopDragHandle {
    const dragId = randomUUID();
    let started = false;
    let ended = false;

    const requireStarted = (): void => {
      if (!started) {
        throw new Error("Drag has not been started");
      }
      if (ended) {
        throw new Error("Drag has already ended");
      }
    };

    return {
      start: async (point) => {
        if (started) {
          throw new Error("Drag has already been started");
        }
        started = true;
        try {
          return await this.input(
            "desktop_drag_start",
            { ...normalizePoint(point), drag_id: dragId },
            true,
            dragId,
            true,
          );
        } catch (error) {
          started = false;
          throw error;
        }
      },
      move_to: async (point) => {
        requireStarted();
        return this.input(
          "desktop_drag_move",
          { ...normalizePoint(point), drag_id: dragId },
          true,
          dragId,
          true,
        );
      },
      end: async (point) => {
        requireStarted();
        ended = true;
        return this.input(
          "desktop_drag_end",
          { ...(point ? normalizePoint(point) : {}), drag_id: dragId },
          true,
          dragId,
        );
      },
    };
  }

  async type_text(input: { text: string }): Promise<unknown> {
    if (typeof input?.text !== "string" || input.text.length === 0) {
      throw validationError("text must be a non-empty string");
    }
    return this.input("desktop_type_text", { text: input.text }, false);
  }

  async press_key(input: { key: string }): Promise<unknown> {
    const key = parseKeyChord(nonEmptyString(input?.key, "key")).normalized;
    return this.input("desktop_press_key", { key }, false);
  }

  async paste(input: { text: string }): Promise<unknown> {
    const text = nonEmptyString(input?.text, "text");
    return this.input("desktop_paste", { text }, false);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.transport.close();
    } finally {
      await this.cleanupTempDirectory();
    }
  }

  private async input(
    method: string,
    params: Record<string, unknown>,
    requiresScreenshot: boolean,
    dragId?: string,
    keepDragActive = false,
  ): Promise<unknown> {
    await this.preflight(method, params);
    const run = this.inputChain.then(async () => {
      this.assertInputAllowed(requiresScreenshot);
      const operationId = randomUUID();
      this.activeOperationId = operationId;
      if (dragId) {
        this.activeDragId = dragId;
      }
      try {
        return await this.transport.request(
          method,
          { ...params, operation_id: operationId },
          this.mergeMeta(),
        );
      } catch (error) {
        if (isTimeoutError(error)) {
          await this.cancelActiveOperation();
        }
        if (isPhysicalEscapeError(error)) {
          await this.closeAfterEscape();
        }
        throw error;
      } finally {
        if (this.activeOperationId === operationId) {
          this.activeOperationId = undefined;
        }
        if (dragId && !keepDragActive && this.activeDragId === dragId) {
          this.activeDragId = undefined;
        }
      }
    });
    this.inputChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private assertInputAllowed(requiresScreenshot: boolean): void {
    this.assertOpen();
    if (this.captureInFlight) {
      throw new Error("Input is not allowed while desktop_get_screenshot is in flight");
    }
    if (requiresScreenshot && !this.hasScreenshot) {
      throw new StaleReferenceError("A desktop screenshot is required before coordinate input");
    }
  }

  private async cancelActiveOperation(): Promise<void> {
    const params: Record<string, unknown> = {};
    if (this.activeOperationId) {
      params.operation_id = this.activeOperationId;
    }
    if (this.activeDragId) {
      params.drag_id = this.activeDragId;
    }
    await this.transport.request("desktop_cancel", params, this.mergeMeta()).catch(() => undefined);
  }

  private async closeAfterEscape(): Promise<void> {
    if (!this.closed) {
      await this.transport.request("desktop_close", {}, this.mergeMeta()).catch(() => undefined);
    }
    this.closed = true;
    await this.cleanupTempDirectory();
  }

  private async normalizeScreenshot(value: unknown): Promise<DesktopScreenshotResult> {
    const candidate = Array.isArray(value) ? value[0] : value;
    if (!isRecord(candidate)) {
      throw validationError("desktop_get_screenshot result must be an object");
    }
    const urlValue = candidate.url ?? candidate.data_url;
    const url = nonEmptyString(urlValue, "screenshot url");
    const bytes = decodeDataUrlToBytes(url);
    for (const field of ["width", "height", "originX", "originY", "scaleFactor", "revision"] as const) {
      if (typeof candidate[field] !== "number" || !Number.isFinite(candidate[field])) {
        throw validationError(`screenshot.${field} must be finite`);
      }
    }

    const result: DesktopScreenshotResult = {
      ...(candidate as unknown as DesktopScreenshotResult),
      id: typeof candidate.id === "string" && candidate.id.length > 0 ? candidate.id : randomUUID(),
      url,
      bytes,
    };
    if (this.writeScreenshotsToTemp) {
      const directory = await this.ensureTempDirectory();
      const filepath = join(directory, `screenshot-${result.revision}.jpg`);
      await writeFile(filepath, bytes, { mode: 0o600 });
      result.filepath = filepath;
    }
    return result;
  }

  private async ensureTempDirectory(): Promise<string> {
    if (!this.tempDirPath) {
      this.tempDirPath = join(this.tempRoot, `open-cua-desktop-${this.sessionId}`);
      await mkdir(this.tempDirPath, { recursive: true, mode: 0o700 });
    }
    return this.tempDirPath;
  }

  private async cleanupTempDirectory(): Promise<void> {
    if (!this.tempDirPath) {
      return;
    }
    const directory = this.tempDirPath;
    this.tempDirPath = undefined;
    await rm(directory, { recursive: true, force: true });
  }

  private async preflight(method: string, params: Record<string, unknown>): Promise<void> {
    if (!this.policyEngine) {
      return;
    }
    const policyInput = {
      surface: "computer" as const,
      method,
      params,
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
        app: "windows-desktop",
        displayName: "Windows desktop",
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

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("WindowsDesktopClient is closed");
    }
  }
}
