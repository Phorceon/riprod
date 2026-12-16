import {
  PolicyDeniedError,
  StaleReferenceError,
  type BrowserAxSnapshot,
  type BrowserRef,
  type BrowserScreenshot,
  type NodeReplUserApi,
  type TabRef,
  type TrustedServiceRequest,
  type TrustedServiceResponse,
} from "../shared/index.js";
import {
  BrowserService,
  type BrowserServiceOptions,
  type BrowserSetupParams,
  type ClickElementOptions,
  type ClickOptions,
  type ScreenshotOptions,
  type SelectorQueryResult,
} from "./browser-service.js";

type RpcFunction = NodeReplUserApi["rpc"];

export interface BrowserClientOptions {
  service?: BrowserService;
  rpc?: RpcFunction;
  setup?: BrowserSetupParams;
  autoSetup?: boolean;
}

function isServiceEnvelope(value: unknown): value is TrustedServiceResponse {
  return typeof value === "object" && value !== null && typeof (value as { ok?: unknown }).ok === "boolean";
}

function remoteError(error: { code: string; message: string; retryable?: boolean }): Error {
  if (error.code === "POLICY_DENIED") return new PolicyDeniedError(error.message, "remote");
  if (error.code === "STALE_REFERENCE") return new StaleReferenceError(error.message);
  const result = new Error(error.message) as Error & { code?: string; retryable?: boolean };
  result.code = error.code;
  result.retryable = error.retryable;
  return result;
}

function unwrapRpcValue(value: unknown): unknown {
  if (!isServiceEnvelope(value)) return value;
  if (value.ok) return value.value;
  throw remoteError(value.error);
}

function withOptionalArg(args: unknown[], optional: unknown): unknown[] {
  return optional === undefined ? args : [...args, optional];
}

export class BrowserClient {
  private readonly service: BrowserService | null;
  private readonly rpc: RpcFunction | null;
  private readonly setupParams: BrowserSetupParams;
  private readonly autoSetup: boolean;
  private readonly lastKnownTabs = new Map<string, TabRef>();
  private setupPromise: Promise<unknown> | null = null;

  constructor(options: BrowserService | BrowserClientOptions = {}) {
    const clientOptions = options instanceof BrowserService ? { service: options } : options;
    this.service = clientOptions.service ?? null;
    this.rpc = clientOptions.rpc ?? null;
    this.setupParams = clientOptions.setup ?? {};
    this.autoSetup = clientOptions.autoSetup ?? true;
    if (!this.service && !this.rpc) {
      throw new Error("BrowserClient requires a BrowserService or trusted nodeRepl RPC transport");
    }
  }

  static trusted(options: Omit<BrowserClientOptions, "service" | "rpc"> = {}): BrowserClient {
    const nodeRepl = (globalThis as { nodeRepl?: NodeReplUserApi }).nodeRepl;
    if (!nodeRepl || typeof nodeRepl.rpc !== "function") {
      throw new Error("Trusted browser use requires globalThis.nodeRepl.rpc");
    }
    return new BrowserClient({ ...options, rpc: nodeRepl.rpc.bind(nodeRepl) });
  }

  static async connect(
    cdpUrl: string,
    serviceOptions: Omit<BrowserServiceOptions, "adapter" | "cdpUrl"> = {},
    clientOptions: Omit<BrowserClientOptions, "service" | "rpc"> = {},
  ): Promise<BrowserClient> {
    const service = await BrowserService.connect(cdpUrl, serviceOptions);
    return new BrowserClient({ ...clientOptions, service });
  }

  get isTrustedReplMode(): boolean {
    return this.service === null;
  }

  async setup(params: BrowserSetupParams = {}): Promise<unknown> {
    const merged = { ...this.setupParams, ...params };
    const promise = this.invokeDirect("setup", merged) as Promise<unknown>;
    this.setupPromise = promise.catch((error) => {
      this.setupPromise = null;
      throw error;
    });
    return await promise;
  }

  async listBrowsers(): Promise<BrowserRef[]> {
    return (await this.executeMethod("listBrowsers", [])) as BrowserRef[];
  }

  async listTabs(): Promise<TabRef[]> {
    const tabs = (await this.executeMethod("listTabs", [])) as TabRef[];
    for (const tab of tabs) this.lastKnownTabs.set(tab.tabId, { ...tab });
    return tabs;
  }

  async createTab(url?: string): Promise<BrowserTabHandle> {
    const ref = (await this.executeMethod("createTab", withOptionalArg([], url))) as TabRef;
    return new BrowserTabHandle(this, ref);
  }

  async claimTab(tabId: string): Promise<BrowserTabHandle> {
    const ref = (await this.executeMethod("claimTab", [tabId])) as TabRef;
    return new BrowserTabHandle(this, ref);
  }

  tab(tabIdOrRef: string | TabRef): BrowserTabHandle {
    if (typeof tabIdOrRef !== "string") return new BrowserTabHandle(this, { ...tabIdOrRef });
    const cached = this.lastKnownTabs.get(tabIdOrRef);
    if (cached) return new BrowserTabHandle(this, { ...cached });
    return new BrowserTabHandle(this, {
      browserId: "",
      tabId: tabIdOrRef,
      sessionId: "",
      url: "",
      title: "",
      ownership: "external",
    });
  }

  async getTab(tabId: string): Promise<BrowserTabHandle> {
    const tabs = await this.listTabs();
    const ref = tabs.find((tab) => tab.tabId === tabId);
    if (!ref) throw new Error(`Browser tab ${tabId} does not exist`);
    return new BrowserTabHandle(this, ref);
  }

  async close(): Promise<void> {
    if (this.service) await this.service.close();
  }

  async executeMethod(method: string, args: unknown[] = []): Promise<unknown> {
    await this.ensureSetup();
    const value = await this.invokeDirect("execute", { method, args });
    if ((method === "createTab" || method === "claimTab") && typeof value === "object" && value !== null) {
      const ref = value as TabRef;
      if (typeof ref.tabId === "string") this.lastKnownTabs.set(ref.tabId, { ...ref });
    }
    return value;
  }

  private async ensureSetup(): Promise<void> {
    if (!this.autoSetup) return;
    this.setupPromise ??= this.invokeDirect("setup", this.setupParams).catch((error) => {
      this.setupPromise = null;
      throw error;
    }) as Promise<unknown>;
    await this.setupPromise;
  }

  private async invokeDirect(type: "setup", params: BrowserSetupParams): Promise<unknown>;
  private async invokeDirect(type: "execute", params: { method: string; args: unknown[] }): Promise<unknown>;
  private async invokeDirect(
    type: "setup" | "execute",
    params: BrowserSetupParams | { method: string; args: unknown[] },
  ): Promise<unknown> {
    if (this.service) {
      if (type === "setup") return await this.service.setup(params as BrowserSetupParams);
      const executeParams = params as { method: string; args: unknown[] };
      return await this.service.execute(executeParams.method, executeParams.args);
    }

    if (!this.rpc) throw new Error("BrowserClient has no RPC transport");
    const request: TrustedServiceRequest =
      type === "setup"
        ? { type, params: params as unknown as Record<string, unknown> }
        : { type, ...(params as { method: string; args: unknown[] }) };
    return unwrapRpcValue(await this.rpc("browser", request));
  }
}

export class BrowserTabHandle {
  readonly ref: TabRef;
  private readonly client: BrowserClient;

  constructor(client: BrowserClient, ref: TabRef) {
    this.client = client;
    this.ref = { ...ref };
  }

  get tabId(): string {
    return this.ref.tabId;
  }

  get url(): string {
    return this.ref.url;
  }

  get title(): string {
    return this.ref.title;
  }

  async goto(url: string): Promise<Record<string, unknown>> {
    this.ref.url = url;
    return (await this.client.executeMethod("goto", [this.tabId, url])) as Record<string, unknown>;
  }

  async back(): Promise<Record<string, unknown>> {
    return (await this.client.executeMethod("back", [this.tabId])) as Record<string, unknown>;
  }

  async forward(): Promise<Record<string, unknown>> {
    return (await this.client.executeMethod("forward", [this.tabId])) as Record<string, unknown>;
  }

  async reload(): Promise<void> {
    await this.client.executeMethod("reload", [this.tabId]);
  }

  async snapshot(): Promise<BrowserAxSnapshot> {
    return (await this.client.executeMethod("snapshot", [this.tabId])) as BrowserAxSnapshot;
  }

  async screenshot(options?: ScreenshotOptions): Promise<BrowserScreenshot> {
    return (await this.client.executeMethod("screenshot", withOptionalArg([this.tabId], options))) as BrowserScreenshot;
  }

  async clickElement(elementIndex: number, options?: ClickElementOptions): Promise<{ x: number; y: number }> {
    return (await this.client.executeMethod(
      "clickElement",
      withOptionalArg([this.tabId, elementIndex], options),
    )) as { x: number; y: number };
  }

  async click(x: number, y: number, options?: ClickOptions): Promise<void> {
    await this.client.executeMethod("click", withOptionalArg([this.tabId, x, y], options));
  }

  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.client.executeMethod("scroll", [this.tabId, x, y, deltaX, deltaY]);
  }

  async typeText(text: string): Promise<void> {
    await this.client.executeMethod("typeText", [this.tabId, text]);
  }

  async pressKey(chord: string): Promise<{ normalized: string }> {
    return (await this.client.executeMethod("pressKey", [this.tabId, chord])) as { normalized: string };
  }

  async querySelector(selector: string): Promise<SelectorQueryResult> {
    return (await this.client.executeMethod("querySelector", [this.tabId, selector])) as SelectorQueryResult;
  }

  async clickSelector(selector: string, options?: ClickOptions): Promise<{ x: number; y: number }> {
    return (await this.client.executeMethod(
      "clickSelector",
      withOptionalArg([this.tabId, selector], options),
    )) as { x: number; y: number };
  }

  async fillSelector(selector: string, value: string): Promise<void> {
    await this.client.executeMethod("fillSelector", [this.tabId, selector, value]);
  }

  async getText(selector?: string): Promise<string> {
    return (await this.client.executeMethod("getText", withOptionalArg([this.tabId], selector))) as string;
  }

  locator(selector: string): BrowserLocator {
    return new BrowserLocator(this, selector);
  }

  async close(): Promise<void> {
    await this.client.executeMethod("closeTab", [this.tabId]);
  }
}

export class BrowserLocator {
  readonly selector: string;
  private readonly tab: BrowserTabHandle;

  constructor(tab: BrowserTabHandle, selector: string) {
    if (!selector) throw new TypeError("BrowserLocator selector must be non-empty");
    this.tab = tab;
    this.selector = selector;
  }

  async query(): Promise<SelectorQueryResult> {
    return await this.tab.querySelector(this.selector);
  }

  async exists(): Promise<boolean> {
    return (await this.query()).found;
  }

  async click(options?: ClickOptions): Promise<{ x: number; y: number }> {
    return await this.tab.clickSelector(this.selector, options);
  }

  async fill(value: string): Promise<void> {
    await this.tab.fillSelector(this.selector, value);
  }

  async text(): Promise<string> {
    return await this.tab.getText(this.selector);
  }
}
