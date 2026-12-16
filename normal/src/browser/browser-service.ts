import { randomUUID } from "node:crypto";
import {
  parseKeyChord,
  PolicyDeniedError,
  type BrowserAxSnapshot,
  type BrowserRef,
  type BrowserScreenshot,
  type DocumentKey,
  type MouseButton,
  type TabRef,
  type TrustedServiceRequest,
  type TrustedServiceResponse,
} from "../shared/index.js";
import { buildCompactAxSnapshot, SnapshotRegistry, type RawAxNode } from "./ax-snapshot.js";
import { CdpBrowserAdapter, type CdpSession, type CdpTargetInfo } from "./cdp-adapter.js";

export type BrowserAuthority = "navigate" | "act" | "observe" | "data" | "transfer" | "raw_cdp";

export interface BrowserAuthorityContext {
  authority: BrowserAuthority;
  method: string;
  url?: string;
  sessionId: string;
  turnId: string;
}

export interface BrowserAuthorityGate {
  assert(context: BrowserAuthorityContext): void | Promise<void>;
}

export interface DefaultBrowserAuthorityGateOptions {
  blockedHosts?: string[];
  blockedOrigins?: string[];
  allowedSchemes?: string[];
}

const DEFAULT_ALLOWED_SCHEMES = new Set(["http", "https"]);
const EXPLICITLY_DENIED_SCHEMES = new Set(["file", "javascript", "data", "vbscript", "chrome", "edge", "chrome-error"]);

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
}

function normalizeOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\/+$/, "");
}

export class DefaultBrowserAuthorityGate implements BrowserAuthorityGate {
  private readonly blockedHosts: Set<string>;
  private readonly blockedOrigins: Set<string>;
  private readonly allowedSchemes: Set<string>;

  constructor(options: DefaultBrowserAuthorityGateOptions = {}) {
    this.blockedHosts = new Set((options.blockedHosts ?? []).map(normalizeHost));
    this.blockedOrigins = new Set((options.blockedOrigins ?? []).map(normalizeOrigin));
    this.allowedSchemes = new Set((options.allowedSchemes ?? [...DEFAULT_ALLOWED_SCHEMES]).map((s) => s.toLowerCase()));
  }

  assert(context: BrowserAuthorityContext): void {
    const url = context.url?.trim();
    if (!url) return;
    if (url.toLowerCase() === "about:blank") return;

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new PolicyDeniedError(`Malformed browser URL is denied for ${context.authority}`, "url.invalid");
    }

    const scheme = parsed.protocol.slice(0, -1).toLowerCase();
    const lowerUrl = url.toLowerCase();
    if (
      lowerUrl.startsWith("chrome://settings/passwords") ||
      lowerUrl.startsWith("edge://settings/passwords")
    ) {
      throw new PolicyDeniedError(`Access to browser password settings is denied: ${url}`, "browser.password_settings");
    }
    if (EXPLICITLY_DENIED_SCHEMES.has(scheme)) {
      throw new PolicyDeniedError(`URL scheme ${scheme}: is denied for browser automation`, `scheme.${scheme}`);
    }
    if (!this.allowedSchemes.has(scheme)) {
      throw new PolicyDeniedError(`URL scheme ${scheme}: is not in the browser allowlist`, "scheme.not_allowed");
    }

    const host = normalizeHost(parsed.hostname);
    if (host) {
      for (const blocked of this.blockedHosts) {
        if (host === blocked || host.endsWith(`.${blocked}`)) {
          throw new PolicyDeniedError(`Browser host ${host} is denied`, `host.${blocked}`);
        }
      }
    }

    const origin = normalizeOrigin(parsed.origin);
    if (this.blockedOrigins.has(origin)) {
      throw new PolicyDeniedError(`Browser origin ${origin} is denied`, `origin.${origin}`);
    }
  }
}

export interface BrowserServiceOptions extends DefaultBrowserAuthorityGateOptions {
  adapter?: CdpBrowserAdapter;
  cdpUrl?: string;
  authorityGate?: BrowserAuthorityGate;
  sessionId?: string;
  turnId?: string;
  cleanupAgentCreatedTabsOnTurnEnd?: boolean;
  cleanupAgentCreatedTabsOnClose?: boolean;
  discoverOptions?: Parameters<typeof CdpBrowserAdapter.discoverOrLaunch>[0];
  snapshotMaxNodes?: number;
  snapshotMaxChars?: number;
}

export interface BrowserSetupParams {
  sessionId?: string;
  turnId?: string;
  cleanupAgentCreatedTabsOnTurnEnd?: boolean;
}

export interface ScreenshotOptions {
  format?: "jpeg" | "png";
  quality?: number;
  fullPage?: boolean;
}

export interface ClickOptions {
  button?: MouseButton;
  clickCount?: number;
}

export interface ClickElementOptions extends ClickOptions {
  snapshotId?: string;
}

export interface SelectorQueryResult {
  selector: string;
  found: boolean;
  nodeId?: number;
  backendNodeId?: number;
}

interface ManagedTab {
  ref: TabRef;
  session: CdpSession;
  closed: boolean;
  documentKey: DocumentKey | null;
  revision: number;
}

interface FrameTreeResult {
  frameTree?: {
    frame?: {
      id?: string;
      loaderId?: string;
      url?: string;
      name?: string;
    };
  };
}

interface BoxModelResult {
  model?: {
    content?: number[];
    border?: number[];
  };
}

const EXECUTABLE_METHODS = new Set([
  "listBrowsers",
  "listTabs",
  "createTab",
  "claimTab",
  "closeTab",
  "goto",
  "back",
  "forward",
  "reload",
  "snapshot",
  "screenshot",
  "clickElement",
  "click",
  "scroll",
  "typeText",
  "pressKey",
  "querySelector",
  "clickSelector",
  "fillSelector",
  "getText",
]);

function copyTabRef(ref: TabRef): TabRef {
  return { ...ref };
}

function requireFiniteNumber(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
}

function mouseButton(button: MouseButton | undefined): MouseButton {
  return button ?? "left";
}

function centerFromQuad(quad: number[]): { x: number; y: number } {
  if (quad.length < 8) throw new Error("CDP box model quad is incomplete");
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const x = (Math.min(...xs) + Math.max(...xs)) / 2;
  const y = (Math.min(...ys) + Math.max(...ys)) / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("CDP box model did not produce a stable point");
  return { x, y };
}

function normalizeError(error: unknown): { code: string; message: string; retryable?: boolean } {
  if (error instanceof PolicyDeniedError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    const coded = error as Error & { code?: unknown; retryable?: unknown };
    return {
      code: typeof coded.code === "string" ? coded.code : error.name || "BROWSER_ERROR",
      message: error.message,
      retryable: typeof coded.retryable === "boolean" ? coded.retryable : undefined,
    };
  }
  return { code: "BROWSER_ERROR", message: String(error) };
}

const KEY_DEFS: Record<string, { key: string; code: string; virtualKey: number; text?: string }> = {
  Return: { key: "Enter", code: "Enter", virtualKey: 13 },
  Escape: { key: "Escape", code: "Escape", virtualKey: 27 },
  Tab: { key: "Tab", code: "Tab", virtualKey: 9 },
  space: { key: " ", code: "Space", virtualKey: 32, text: " " },
  BackSpace: { key: "Backspace", code: "Backspace", virtualKey: 8 },
  Delete: { key: "Delete", code: "Delete", virtualKey: 46 },
  Insert: { key: "Insert", code: "Insert", virtualKey: 45 },
  Home: { key: "Home", code: "Home", virtualKey: 36 },
  End: { key: "End", code: "End", virtualKey: 35 },
  Page_Up: { key: "PageUp", code: "PageUp", virtualKey: 33 },
  Page_Down: { key: "PageDown", code: "PageDown", virtualKey: 34 },
  Up: { key: "ArrowUp", code: "ArrowUp", virtualKey: 38 },
  Down: { key: "ArrowDown", code: "ArrowDown", virtualKey: 40 },
  Left: { key: "ArrowLeft", code: "ArrowLeft", virtualKey: 37 },
  Right: { key: "ArrowRight", code: "ArrowRight", virtualKey: 39 },
  Control_L: { key: "Control", code: "ControlLeft", virtualKey: 17 },
  Control_R: { key: "Control", code: "ControlRight", virtualKey: 17 },
  Alt_L: { key: "Alt", code: "AltLeft", virtualKey: 18 },
  Alt_R: { key: "Alt", code: "AltRight", virtualKey: 18 },
  Shift_L: { key: "Shift", code: "ShiftLeft", virtualKey: 16 },
  Shift_R: { key: "Shift", code: "ShiftRight", virtualKey: 16 },
  Super_L: { key: "Meta", code: "MetaLeft", virtualKey: 91 },
  Super_R: { key: "Meta", code: "MetaRight", virtualKey: 91 },
};

function keyDefinition(key: string): { key: string; code: string; virtualKey: number; text?: string } {
  const known = KEY_DEFS[key];
  if (known) return known;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) {
    const number = Number(key.slice(1));
    return { key, code: key, virtualKey: 111 + number };
  }
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isLetter = upper >= "A" && upper <= "Z";
    return {
      key,
      code: isLetter ? `Key${upper}` : key,
      virtualKey: isLetter ? upper.charCodeAt(0) : key.charCodeAt(0),
      text: key,
    };
  }
  return { key, code: key, virtualKey: 0 };
}

function modifierBits(modifiers: string[]): number {
  let bits = 0;
  for (const modifier of modifiers) {
    if (modifier.startsWith("Alt_")) bits |= 1;
    else if (modifier.startsWith("Control_")) bits |= 2;
    else if (modifier.startsWith("Super_")) bits |= 4;
    else if (modifier.startsWith("Shift_")) bits |= 8;
  }
  return bits;
}

export class BrowserService {
  private adapterInstance: CdpBrowserAdapter | null;
  private adapterPromise: Promise<CdpBrowserAdapter> | null = null;
  private readonly options: BrowserServiceOptions;
  private readonly authorityGate: BrowserAuthorityGate;
  private readonly registry: SnapshotRegistry;
  private readonly tabs = new Map<string, ManagedTab>();
  private sessionId: string;
  private turnId: string;
  private cleanupAgentCreatedTabsOnTurnEnd: boolean;
  private cleanupAgentCreatedTabsOnClose: boolean;
  private targetEventsWired = false;
  private closed = false;

  constructor(options: BrowserServiceOptions = {}) {
    this.options = options;
    this.adapterInstance = options.adapter ?? null;
    this.authorityGate =
      options.authorityGate ??
      new DefaultBrowserAuthorityGate({
        blockedHosts: options.blockedHosts,
        blockedOrigins: options.blockedOrigins,
        allowedSchemes: options.allowedSchemes,
      });
    this.registry = new SnapshotRegistry();
    this.sessionId = options.sessionId ?? "default-session";
    this.turnId = options.turnId ?? "default-turn";
    this.cleanupAgentCreatedTabsOnTurnEnd = options.cleanupAgentCreatedTabsOnTurnEnd ?? true;
    this.cleanupAgentCreatedTabsOnClose = options.cleanupAgentCreatedTabsOnClose ?? true;
  }

  static async connect(cdpUrl: string, options: Omit<BrowserServiceOptions, "adapter" | "cdpUrl"> = {}): Promise<BrowserService> {
    const adapter = await CdpBrowserAdapter.connect(cdpUrl, options.discoverOptions);
    return new BrowserService({ ...options, adapter, cdpUrl });
  }

  get snapshots(): SnapshotRegistry {
    return this.registry;
  }

  get currentSessionId(): string {
    return this.sessionId;
  }

  get currentTurnId(): string {
    return this.turnId;
  }

  async setup(params: BrowserSetupParams = {}): Promise<Record<string, unknown>> {
    this.assertOpen();
    if (params.sessionId) this.sessionId = params.sessionId;
    if (params.turnId) this.turnId = params.turnId;
    if (typeof params.cleanupAgentCreatedTabsOnTurnEnd === "boolean") {
      this.cleanupAgentCreatedTabsOnTurnEnd = params.cleanupAgentCreatedTabsOnTurnEnd;
    }
    await this.adapter();
    return {
      sessionId: this.sessionId,
      turnId: this.turnId,
      backendType: "cdp",
      authorityClasses: ["navigate", "act", "observe", "data", "transfer", "raw_cdp"],
      methods: [...EXECUTABLE_METHODS],
    };
  }

  async execute(method: string, args: unknown[] = []): Promise<unknown> {
    this.assertOpen();
    if (!EXECUTABLE_METHODS.has(method)) {
      throw new Error(`Unsupported browser service method: ${method}`);
    }
    const fn = (this as unknown as Record<string, unknown>)[method];
    if (typeof fn !== "function") throw new Error(`Browser service method is not implemented: ${method}`);
    return await (fn as (...values: unknown[]) => unknown).apply(this, args);
  }

  async turnEnded(sessionId: string, turnId: string, _event = "turnEnded"): Promise<{ closedTabIds: string[]; releasedTabIds: string[] }> {
    if (this.sessionId !== "default-session" && sessionId !== this.sessionId) {
      return { closedTabIds: [], releasedTabIds: [] };
    }
    this.turnId = turnId;
    const closedTabIds: string[] = [];
    const releasedTabIds: string[] = [];
    if (this.tabs.size === 0) return { closedTabIds, releasedTabIds };
    const adapter = this.adapterInstance;
    if (!adapter) throw new Error("Browser tab ledger is inconsistent: no connected adapter");

    for (const [tabId, tab] of [...this.tabs]) {
      if (this.sessionId !== "default-session" && tab.ref.sessionId !== sessionId) continue;
      if (tab.ref.ownership === "agent-created" && this.cleanupAgentCreatedTabsOnTurnEnd) {
        await adapter.closeTarget(tabId).catch(() => undefined);
        this.markTabClosed(tabId);
        closedTabIds.push(tabId);
      } else {
        await tab.session.close().catch(() => undefined);
        tab.closed = true;
        this.registry.closeTab(tabId);
        this.tabs.delete(tabId);
        releasedTabIds.push(tabId);
      }
    }

    return { closedTabIds, releasedTabIds };
  }

  async handleRequest(request: TrustedServiceRequest): Promise<TrustedServiceResponse> {
    try {
      switch (request.type) {
        case "setup":
          return { ok: true, value: await this.setup(request.params ?? {}) };
        case "execute":
          return { ok: true, value: await this.execute(request.method, request.args) };
        case "turnEnded":
          return { ok: true, value: await this.turnEnded(request.sessionId, request.turnId, request.event) };
        case "afterCell":
          return { ok: true, value: undefined };
        default:
          return { ok: false, error: { code: "UNSUPPORTED_REQUEST", message: `Unsupported browser request type` } };
      }
    } catch (error) {
      return { ok: false, error: normalizeError(error) };
    }
  }

  async listBrowsers(): Promise<BrowserRef[]> {
    this.assertOpen();
    await this.assertAuthority("data", undefined, "listBrowsers");
    const adapter = await this.adapter();
    return [adapter.ref];
  }

  async listTabs(): Promise<TabRef[]> {
    this.assertOpen();
    await this.assertAuthority("data", undefined, "listTabs");
    const adapter = await this.adapter();
    const targets = await adapter.listTargets();
    const result: TabRef[] = [];
    for (const target of targets.filter((candidate) => candidate.type === "page")) {
      const managed = this.tabs.get(target.targetId);
      if (managed && !managed.closed) {
        managed.ref.url = target.url ?? managed.ref.url;
        managed.ref.title = target.title ?? managed.ref.title;
        result.push(copyTabRef(managed.ref));
      } else {
        result.push({
          browserId: adapter.browserId,
          tabId: target.targetId,
          sessionId: this.sessionId,
          url: target.url ?? "",
          title: target.title ?? "",
          ownership: "external",
        });
      }
    }
    return result;
  }

  async createTab(url = "about:blank"): Promise<TabRef> {
    this.assertOpen();
    await this.assertAuthority("navigate", url, "createTab");
    const adapter = await this.adapter();
    const targetId = await adapter.createTarget(url);
    return await this.attachManagedTab(targetId, "agent-created", { targetId, type: "page", url, title: "" });
  }

  async claimTab(tabId: string): Promise<TabRef> {
    this.assertOpen();
    const existing = this.tabs.get(tabId);
    if (existing && !existing.closed) return copyTabRef(existing.ref);

    const adapter = await this.adapter();
    const info = (await adapter.listTargets()).find((target) => target.targetId === tabId && target.type === "page");
    if (!info) throw new Error(`Browser tab ${tabId} does not exist`);
    await this.assertAuthority("act", info.url ?? "", "claimTab");
    return await this.attachManagedTab(tabId, "user-claimed", info);
  }

  async closeTab(tabId: string): Promise<void> {
    this.assertOpen();
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "closeTab");
    const adapter = await this.adapter();
    await adapter.closeTarget(tabId);
    this.markTabClosed(tabId);
  }

  async goto(tabId: string, url: string): Promise<Record<string, unknown>> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("navigate", url, "goto");
    const result = (await tab.session.send("Page.navigate", { url })) as Record<string, unknown>;
    tab.ref.url = url;
    this.invalidateTab(tab, "navigation-command");
    return result;
  }

  async back(tabId: string): Promise<Record<string, unknown>> {
    return await this.navigateHistory(tabId, -1, "back");
  }

  async forward(tabId: string): Promise<Record<string, unknown>> {
    return await this.navigateHistory(tabId, 1, "forward");
  }

  async reload(tabId: string): Promise<void> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("navigate", tab.ref.url, "reload");
    await tab.session.send("Page.reload", { ignoreCache: false });
    this.invalidateTab(tab, "reload-command");
  }

  async snapshot(tabId: string): Promise<BrowserAxSnapshot> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("observe", tab.ref.url, "snapshot");
    const [frameResult, axResult] = await Promise.all([
      tab.session.send<FrameTreeResult>("Page.getFrameTree"),
      tab.session.send<{ nodes?: RawAxNode[] }>("Accessibility.getFullAXTree"),
    ]);
    const frame = frameResult.frameTree?.frame;
    const frameId = frame?.id ?? tab.documentKey?.frameId ?? "unknown-frame";
    const documentId = frame?.loaderId ?? tab.documentKey?.documentId ?? `doc-${randomUUID()}`;
    const documentKey = { frameId, documentId };
    tab.documentKey = documentKey;
    tab.revision += 1;
    if (frame?.url) tab.ref.url = frame.url;
    if (!tab.ref.title && frame?.name) tab.ref.title = frame.name;

    const rendered = buildCompactAxSnapshot(axResult.nodes ?? [], {
      browserId: tab.ref.browserId,
      tabId: tab.ref.tabId,
      sessionId: tab.ref.sessionId,
      documentKey,
      revision: tab.revision,
      url: tab.ref.url,
      title: tab.ref.title,
      maxNodes: this.options.snapshotMaxNodes,
      maxChars: this.options.snapshotMaxChars,
    });
    this.registry.store(rendered.snapshot, rendered.elements);
    return rendered.snapshot;
  }

  async screenshot(tabId: string, options: ScreenshotOptions = {}): Promise<BrowserScreenshot> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("observe", tab.ref.url, "screenshot");
    const format = options.format ?? "jpeg";
    const captureParams: Record<string, unknown> = { format };
    if (format === "jpeg") captureParams.quality = options.quality ?? 80;
    if (options.fullPage) captureParams.captureBeyondViewport = true;

    const [metrics, capture] = await Promise.all([
      tab.session.send<Record<string, unknown>>("Page.getLayoutMetrics"),
      tab.session.send<{ data: string }>("Page.captureScreenshot", captureParams),
    ]);
    const viewport = (metrics.cssVisualViewport ?? metrics.visualViewport ?? {}) as Record<string, unknown>;
    const content = (metrics.cssContentSize ?? metrics.contentSize ?? {}) as Record<string, unknown>;
    const width = Math.round(Number(viewport.clientWidth ?? viewport.width ?? content.width ?? 0));
    const height = Math.round(Number(viewport.clientHeight ?? viewport.height ?? content.height ?? 0));
    const deviceScaleFactor = Number(viewport.scale ?? 1) || 1;
    const bytes = new Uint8Array(Buffer.from(capture.data, "base64"));
    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    return {
      browserId: tab.ref.browserId,
      tabId: tab.ref.tabId,
      snapshotId: this.registry.getLatest(tab.ref.tabId, tab.ref.sessionId)?.snapshotId ?? `visual-${randomUUID()}`,
      url: `data:${mimeType};base64,${capture.data}`,
      mimeType,
      width,
      height,
      deviceScaleFactor,
      bytes,
    };
  }

  async clickElement(tabId: string, elementIndex: number, options: ClickElementOptions = {}): Promise<{ x: number; y: number }> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "clickElement");
    const latestSnapshotId = this.registry.getLatest(tab.ref.tabId, tab.ref.sessionId)?.snapshotId;
    const element = this.registry.resolveElement(
      tab.ref.tabId,
      tab.ref.sessionId,
      elementIndex,
      options.snapshotId ?? latestSnapshotId,
    );
    if (!Number.isInteger(element.backendDOMNodeId) || element.backendDOMNodeId <= 0) {
      throw new Error(`Accessibility element ${elementIndex} has no actionable DOM node`);
    }

    await tab.session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: element.backendDOMNodeId });
    const box = await tab.session.send<BoxModelResult>("DOM.getBoxModel", { backendNodeId: element.backendDOMNodeId });
    const quad = box.model?.content ?? box.model?.border;
    if (!quad) throw new Error(`Accessibility element ${elementIndex} has no visible box model`);
    const point = centerFromQuad(quad);
    await this.dispatchClick(tab, point.x, point.y, options);
    return point;
  }

  async click(tabId: string, x: number, y: number, options: ClickOptions = {}): Promise<void> {
    requireFiniteNumber(x, "x");
    requireFiniteNumber(y, "y");
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "click");
    await this.dispatchClick(tab, x, y, options);
  }

  async scroll(tabId: string, x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    for (const [value, name] of [
      [x, "x"],
      [y, "y"],
      [deltaX, "deltaX"],
      [deltaY, "deltaY"],
    ] as const) {
      requireFiniteNumber(value, name);
    }
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "scroll");
    await tab.session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
  }

  async typeText(tabId: string, text: string): Promise<void> {
    if (typeof text !== "string") throw new TypeError("text must be a string");
    if (text.length === 0) return;
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "typeText");
    await tab.session.send("Input.insertText", { text });
  }

  async pressKey(tabId: string, chord: string): Promise<{ normalized: string }> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "pressKey");
    const parsed = parseKeyChord(chord);
    const definition = keyDefinition(parsed.key);
    const modifiers = modifierBits(parsed.modifiers);
    const printable = definition.text !== undefined && (modifiers & (1 | 2 | 4)) === 0;
    const text = printable && (modifiers & 8) !== 0 && definition.text?.match(/^[a-z]$/)
      ? definition.text.toUpperCase()
      : definition.text;
    const base = {
      key: definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.virtualKey,
      nativeVirtualKeyCode: definition.virtualKey,
      modifiers,
    };
    await tab.session.send("Input.dispatchKeyEvent", {
      ...base,
      type: "keyDown",
      ...(printable ? { text, unmodifiedText: definition.text } : {}),
    });
    await tab.session.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    return { normalized: parsed.normalized };
  }

  async querySelector(tabId: string, selector: string): Promise<SelectorQueryResult> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("observe", tab.ref.url, "querySelector");
    return await this.resolveSelector(tab, selector);
  }

  async clickSelector(tabId: string, selector: string, options: ClickOptions = {}): Promise<{ x: number; y: number }> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "clickSelector");
    const resolved = await this.resolveSelector(tab, selector);
    const nodeReference = resolved.nodeId
      ? { nodeId: resolved.nodeId }
      : resolved.backendNodeId
        ? { backendNodeId: resolved.backendNodeId }
        : null;
    if (!resolved.found || !nodeReference) throw new Error(`Selector did not match an element: ${selector}`);
    await tab.session.send("DOM.scrollIntoViewIfNeeded", nodeReference);
    const box = await tab.session.send<BoxModelResult>("DOM.getBoxModel", nodeReference);
    const quad = box.model?.content ?? box.model?.border;
    if (!quad) throw new Error(`Selector matched an element without a visible box: ${selector}`);
    const point = centerFromQuad(quad);
    await this.dispatchClick(tab, point.x, point.y, options);
    return point;
  }

  async fillSelector(tabId: string, selector: string, value: string): Promise<void> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("act", tab.ref.url, "fillSelector");
    const expression = `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return false;
      element.focus();
      element.value = ${JSON.stringify(value)};
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`;
    const result = await tab.session.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(`Unable to fill selector ${selector}`);
    if (result.result?.value !== true) throw new Error(`Selector did not match an element: ${selector}`);
  }

  async getText(tabId: string, selector?: string): Promise<string> {
    const tab = this.requireTab(tabId);
    await this.assertAuthority("observe", tab.ref.url, "getText");
    const expression = selector
      ? `document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`
      : `document.body?.innerText ?? document.documentElement?.innerText ?? ""`;
    const result = await tab.session.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error("Unable to read browser text");
    return typeof result.result?.value === "string" ? result.result.value : "";
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    let adapter = this.adapterInstance;
    if (!adapter && this.adapterPromise) {
      adapter = await this.adapterPromise.catch(() => null);
    }
    if (adapter) {
      for (const [tabId, tab] of [...this.tabs]) {
        if (tab.ref.ownership === "agent-created" && this.cleanupAgentCreatedTabsOnClose) {
          await adapter.closeTarget(tabId).catch(() => undefined);
        } else {
          await tab.session.close().catch(() => undefined);
        }
        this.registry.closeTab(tabId);
      }
      this.tabs.clear();
      await adapter.close().catch(() => undefined);
    }
    this.registry.clear();
  }

  private async adapter(): Promise<CdpBrowserAdapter> {
    if (this.adapterInstance) return this.adapterInstance;
    if (!this.adapterPromise) {
      const discoverOptions = { ...(this.options.discoverOptions ?? {}) };
      if (this.options.cdpUrl) discoverOptions.cdpUrl = this.options.cdpUrl;
      this.adapterPromise = CdpBrowserAdapter.discoverOrLaunch(discoverOptions);
    }
    const promise = this.adapterPromise;
    try {
      const adapter = await promise;
      this.adapterInstance = adapter;
      return adapter;
    } catch (error) {
      if (this.adapterPromise === promise) this.adapterPromise = null;
      throw error;
    }
  }

  private async assertAuthority(authority: BrowserAuthority, url: string | undefined, method: string): Promise<void> {
    await this.authorityGate.assert({
      authority,
      method,
      url,
      sessionId: this.sessionId,
      turnId: this.turnId,
    });
  }

  private async attachManagedTab(
    targetId: string,
    ownership: TabRef["ownership"],
    info?: CdpTargetInfo,
  ): Promise<TabRef> {
    const adapter = await this.adapter();
    this.wireTargetEvents(adapter);
    const session = await adapter.attachTarget(targetId);
    try {
      await Promise.all([
        session.send("Page.enable"),
        session.send("DOM.enable"),
        session.send("Runtime.enable"),
        session.send("Accessibility.enable"),
      ]);
    } catch (error) {
      await session.close().catch(() => undefined);
      throw error;
    }

    const ref: TabRef = {
      browserId: adapter.browserId,
      tabId: targetId,
      sessionId: this.sessionId,
      url: info?.url ?? "",
      title: info?.title ?? "",
      ownership,
    };
    const managed: ManagedTab = { ref, session, closed: false, documentKey: null, revision: 0 };
    this.tabs.set(targetId, managed);
    this.wireInvalidationEvents(managed);
    return copyTabRef(ref);
  }

  private wireInvalidationEvents(tab: ManagedTab): void {
    const invalidate = (reason: string) => this.invalidateTab(tab, reason);
    tab.session.on("Page.frameNavigated", (params) => {
      const frame = (params as { frame?: { id?: string; parentId?: string; url?: string } } | undefined)?.frame;
      if (frame?.parentId) return;
      if (frame?.url) tab.ref.url = frame.url;
      invalidate("frame-navigated");
    });
    tab.session.on("Page.documentUpdated", () => invalidate("document-updated"));
  }

  private wireTargetEvents(adapter: CdpBrowserAdapter): void {
    if (this.targetEventsWired) return;
    this.targetEventsWired = true;
    adapter.rootSession.on("Target.targetDestroyed", (params) => {
      const targetId = (params as { targetId?: unknown } | undefined)?.targetId;
      if (typeof targetId === "string") this.markTabClosed(targetId);
    });
  }

  private invalidateTab(tab: ManagedTab, reason: string): void {
    this.registry.invalidate(tab.ref.tabId, tab.ref.sessionId, reason);
  }

  private markTabClosed(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.closed = true;
      void tab.session.close().catch(() => undefined);
    }
    this.registry.closeTab(tabId);
    this.tabs.delete(tabId);
  }

  private requireTab(tabId: string): ManagedTab {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.closed) throw new Error(`Browser tab ${tabId} is not controlled by this service or is closed`);
    return tab;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("BrowserService is closed");
  }

  private async navigateHistory(tabId: string, delta: number, method: string): Promise<Record<string, unknown>> {
    const tab = this.requireTab(tabId);
    const history = await tab.session.send<{
      currentIndex?: number;
      entries?: Array<{ id: number; url?: string; title?: string }>;
    }>("Page.getNavigationHistory");
    const currentIndex = history.currentIndex ?? 0;
    const entry = history.entries?.[currentIndex + delta];
    if (!entry) throw new Error(`No browser history entry available for ${method}`);
    await this.assertAuthority("navigate", entry.url ?? tab.ref.url, method);
    const result = (await tab.session.send("Page.navigateToHistoryEntry", { entryId: entry.id })) as Record<string, unknown>;
    if (entry.url) tab.ref.url = entry.url;
    this.invalidateTab(tab, `${method}-command`);
    return result;
  }

  private async resolveSelector(tab: ManagedTab, selector: string): Promise<SelectorQueryResult> {
    if (!selector || typeof selector !== "string") throw new TypeError("selector must be a non-empty string");
    const document = await tab.session.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 1 });
    const rootNodeId = document.root?.nodeId;
    if (!rootNodeId) throw new Error("Unable to resolve browser document root");
    const result = await tab.session.send<{ nodeId?: number; backendNodeId?: number }>("DOM.querySelector", {
      nodeId: rootNodeId,
      selector,
    });
    return {
      selector,
      found: Boolean(result.nodeId),
      nodeId: result.nodeId,
      backendNodeId: result.backendNodeId,
    };
  }

  private async dispatchClick(tab: ManagedTab, x: number, y: number, options: ClickOptions): Promise<void> {
    const button = mouseButton(options.button);
    const clickCount = options.clickCount ?? 1;
    await tab.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await tab.session.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
    await tab.session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
  }
}
