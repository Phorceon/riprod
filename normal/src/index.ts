import type { Readable, Writable } from "node:stream";
import type {
  ApprovalDecision,
  ApprovalRequestPayload,
  BrowserRef,
  ElicitationHandler,
  SurfaceName,
  TabRef,
  TrustedServiceRequest,
  TrustedServiceResponse,
  TurnMetadata,
} from "./shared/index.js";
import {
  HelperTransport,
  PolicyEngine,
  type HelperTransportOptions,
  type PolicyEngineOptions,
} from "./transport/index.js";
import {
  SkyTrustedService,
  WindowsComputerUseClient,
  WindowsDesktopClient,
  createCuaFacade,
  type BrowserProviderLike,
  type CuaFacade,
  type TabReference,
} from "./sdk/index.js";
import {
  BrowserClient,
  BrowserService,
  type BrowserServiceOptions,
} from "./browser/index.js";
import {
  OpenCuaMcpServer,
  ReplKernel,
  TrustedServiceBridge,
  createCuaBanner,
  helperPath,
} from "./mcp/index.js";

export * from "./shared/index.js";
export * from "./transport/index.js";
export {
  WindowsComputerUseClient,
  WindowsDesktopClient,
  SkyTrustedService,
  createSkyProxy,
  createCuaFacade,
  normalizeWindowRef,
  decodeDataUrlToBytes,
  isPhysicalEscapeError,
  type HelperTransportLike,
  type PolicyEngineLike,
  type ApprovalHandler,
  type ImageEmitter,
  type TabReference,
  type BrowserProviderLike,
  type WindowsClientOptions,
  type WindowStateOptions,
  type CoordinateInput,
  type ClickInput,
  type MoveInput,
  type DragInput,
  type ScrollInput,
  type ElementInput,
  type ClickElementInput,
  type ScrollElementInput,
  type SetValueInput,
  type SecondaryActionInput,
  type KeyInput,
  type TextInput,
  type PasteInput,
  type CachedWindowObservation,
  type DesktopClientOptions,
  type DesktopPointInput,
  type DesktopClickInput,
  type DesktopScrollInput,
  type DesktopDragHandle,
  type SkyTrustedServiceOptions,
  type NodeReplRpcLike,
  type Observation,
  type NativeClickOptions,
  type NativeScrollOptions,
  type NativeDragOptions,
  type NativeAppHandle,
  type CuaState,
  type CreateCuaFacadeOptions,
  type CuaFacade,
} from "./sdk/index.js";
export * from "./browser/index.js";
export * from "./mcp/index.js";

export function createBrowserProviderAdapter(client: BrowserClient): BrowserProviderLike {
  return {
    listBrowsers: () => client.listBrowsers(),
    listTabs: () => client.listTabs(),
    createTab: async (_browserId: string, url?: string): Promise<TabRef> => {
      const handle = await client.createTab(url);
      return { ...handle.ref };
    },
    getTab: async (reference: TabReference): Promise<TabRef> => {
      const tabs = await client.listTabs();
      if (typeof reference === "string") {
        const match = tabs.find((tab) => tab.tabId === reference || tab.url === reference);
        if (!match) {
          throw new Error(`Browser tab not found: ${reference}`);
        }
        return match;
      }
      const match = tabs.find((tab) => {
        if (reference.tabId && tab.tabId === reference.tabId) return true;
        if (reference.url && tab.url === reference.url) return true;
        if (reference.browserId && tab.browserId === reference.browserId && !reference.tabId && !reference.url) {
          return true;
        }
        return false;
      });
      if (!match) {
        throw new Error("Browser tab matching reference was not found");
      }
      return match;
    },
    getBrowser: async (): Promise<BrowserRef> => {
      const browsers = await client.listBrowsers();
      if (browsers.length === 0) {
        throw new Error("No browser backend is currently available");
      }
      return browsers[0];
    },
    close: () => client.close(),
  };
}

export interface OpenCuaRuntimeOptions {
  surfaces?: SurfaceName[];
  helperPath?: string;
  noOverlay?: boolean;
  transportOptions?: Omit<HelperTransportOptions, "helperPath" | "elicitationHandler">;
  policyOptions?: PolicyEngineOptions;
  policyEngine?: PolicyEngine;
  approvalHandler?: ElicitationHandler;
  browserOptions?: BrowserServiceOptions;
  writeDesktopScreenshotsToTemp?: boolean;
  mcpInput?: Readable;
  mcpOutput?: Writable;
  mcpErrorOutput?: Writable;
}

export interface OpenCuaRuntime {
  readonly transport: HelperTransport;
  readonly policyEngine: PolicyEngine;
  readonly computer: WindowsComputerUseClient;
  readonly desktop: WindowsDesktopClient;
  readonly browserService: BrowserService;
  readonly browserClient: BrowserClient;
  readonly browserProvider: BrowserProviderLike;
  readonly cua: CuaFacade;
  readonly bridge: TrustedServiceBridge;
  readonly kernel: ReplKernel;
  readonly mcpServer: OpenCuaMcpServer;
  close(): Promise<void>;
}

function unwrapEnvelope(response: TrustedServiceResponse): unknown {
  if (response.ok) {
    return response.value;
  }
  const error = new Error(response.error.message) as Error & { code?: string; retryable?: boolean };
  error.code = response.error.code;
  error.retryable = response.error.retryable;
  throw error;
}

const DESKTOP_METHOD_MAP: Record<string, string> = {
  desktop_get_screenshot: "get_screenshot",
  desktop_click: "click",
  desktop_move: "move",
  desktop_scroll: "scroll",
  desktop_drag: "drag",
  desktop_drag_handle: "drag_handle",
  desktop_type_text: "type_text",
  desktop_press_key: "press_key",
  desktop_paste: "paste",
  desktop_close: "close",
};

export function createOpenCuaRuntime(options: OpenCuaRuntimeOptions = {}): OpenCuaRuntime {
  const surfaces: SurfaceName[] = options.surfaces ?? ["computer", "browser"];
  const policyEngine = options.policyEngine ?? new PolicyEngine(options.policyOptions);
  const bridge = new TrustedServiceBridge();
  if (options.approvalHandler) {
    bridge.setElicitationHandler(options.approvalHandler);
  }
  const approvalHandler = (
    request: ApprovalRequestPayload,
    meta?: TurnMetadata,
  ): Promise<ApprovalDecision> => bridge.requestElicitation(request, meta);

  const args = [
    ...(options.transportOptions?.args ?? []),
    ...(options.noOverlay ? ["--no-overlay"] : []),
  ];
  const transport = new HelperTransport({
    ...options.transportOptions,
    helperPath: options.helperPath ?? helperPath(),
    args,
    elicitationHandler: approvalHandler,
  });

  const computer = new WindowsComputerUseClient(transport, {
    policyEngine,
    approvalHandler,
  });
  const desktop = new WindowsDesktopClient(transport, {
    policyEngine,
    approvalHandler,
    writeScreenshotsToTemp: options.writeDesktopScreenshotsToTemp ?? false,
  });
  const windowService = new SkyTrustedService(computer, { target: "windows" });
  const desktopService = new SkyTrustedService(desktop, { target: "windows_desktop" });

  const browserService = new BrowserService(options.browserOptions);
  const browserClient = new BrowserClient({ service: browserService });
  const browserProvider = createBrowserProviderAdapter(browserClient);

  const cua = createCuaFacade({
    surfaces,
    computer: surfaces.includes("computer") ? computer : undefined,
    desktop: surfaces.includes("computer") ? desktop : undefined,
    browserProvider: surfaces.includes("browser") ? browserProvider : undefined,
  });

  if (surfaces.includes("computer")) {
    bridge.register({
      name: "sky",
      async handle(request: TrustedServiceRequest): Promise<unknown> {
        if (request.type === "drag_start" || request.type === "drag_move" || request.type === "drag_end") {
          return unwrapEnvelope(await desktopService.handleRpc(request));
        }
        if (request.type === "execute" && request.method.startsWith("desktop_")) {
          const mapped = DESKTOP_METHOD_MAP[request.method];
          if (!mapped) {
            throw new Error(`Unsupported desktop sky method: ${request.method}`);
          }
          return unwrapEnvelope(
            await desktopService.handleRpc({
              type: "execute",
              method: mapped,
              args: request.args,
            }),
          );
        }
        return unwrapEnvelope(await windowService.handleRpc(request));
      },
      async close(): Promise<void> {
        await desktop.close().catch(() => undefined);
        await computer.close().catch(() => undefined);
      },
    });
  }

  if (surfaces.includes("browser")) {
    bridge.register({
      name: "browser",
      async handle(request: TrustedServiceRequest): Promise<unknown> {
        return unwrapEnvelope(await browserService.handleRequest(request));
      },
      close: () => browserService.close(),
    });
  }

  const kernel = new ReplKernel({ bridge, bannerCode: createCuaBanner() });
  const mcpServer = new OpenCuaMcpServer({
    bridge,
    kernel,
    input: options.mcpInput,
    output: options.mcpOutput,
    errorOutput: options.mcpErrorOutput,
    instructions:
      "Use the initialized cua API for Windows and browser Computer Use automation. The js kernel is persistent; use js_reset for a fresh state.",
  });

  return {
    transport,
    policyEngine,
    computer,
    desktop,
    browserService,
    browserClient,
    browserProvider,
    cua,
    bridge,
    kernel,
    mcpServer,
    async close(): Promise<void> {
      mcpServer.close();
      await bridge.close();
    },
  };
}
