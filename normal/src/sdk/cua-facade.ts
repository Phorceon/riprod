import type {
  AppInfo,
  BrowserRef,
  PasteFormat,
  Point,
  SurfaceName,
  TabRef,
  WindowRef,
} from "../shared/index.js";

import { WindowsComputerUseClient } from "./windows-client.js";
import { WindowsDesktopClient } from "./desktop-client.js";
import {
  errorMessage,
  isRecord,
  type BrowserProviderLike,
  type CuaState,
  type NativeAppHandle,
  type NativeClickOptions,
  type NativeDragOptions,
  type NativeScrollOptions,
  type Observation,
  type TabReference,
} from "./types.js";

export interface CreateCuaFacadeOptions {
  surfaces: SurfaceName[];
  computer?: WindowsComputerUseClient;
  desktop?: WindowsDesktopClient;
  browserProvider?: BrowserProviderLike;
}

export interface CuaFacade {
  getState(options?: Record<string, unknown>): Promise<CuaState>;
  computer?: WindowsComputerUseClient;
  desktop?: WindowsDesktopClient;
  listApps?(options?: Record<string, unknown>): Promise<AppInfo[]>;
  listWindows?(options?: Record<string, unknown>): Promise<WindowRef[]>;
  getApp?(reference: { windowId: number | string }): Promise<NativeAppHandle>;
  browser?: BrowserProviderLike;
  getBrowser?(options?: Record<string, unknown>): Promise<BrowserRef>;
  listBrowsers?(options?: Record<string, unknown>): Promise<BrowserRef[]>;
  listTabs?(options?: Record<string, unknown>): Promise<TabRef[]>;
  createBrowserTab?(
    browserId: string,
    url?: string,
    options?: Record<string, unknown>,
  ): Promise<TabRef>;
  getTab?(reference: TabReference, options?: Record<string, unknown>): Promise<TabRef>;
}

class NativeApp implements NativeAppHandle {
  private currentWindow: WindowRef;
  private currentObservation: Observation | null = null;

  constructor(
    private readonly computer: WindowsComputerUseClient,
    window: WindowRef,
  ) {
    this.currentWindow = window;
  }

  get window(): WindowRef {
    return this.currentWindow;
  }

  get observation(): Observation | null {
    return this.currentObservation;
  }

  get revision(): number | null {
    return this.currentObservation?.revision ?? null;
  }

  get screenshotId(): string | undefined {
    return this.currentObservation?.screenshotId;
  }

  async observe(options: { includeScreenshot?: boolean; includeText?: boolean } = {}): Promise<Observation> {
    const state = await this.computer.get_window_state({
      window: this.currentWindow,
      include_screenshot: options.includeScreenshot ?? true,
      include_text: options.includeText ?? true,
    });
    this.currentWindow = state.window;
    this.currentObservation = {
      window: state.window,
      screenshots: state.screenshots,
      accessibility: state.accessibility,
      revision: state.snapshotRevision,
      screenshotId: state.screenshots.length === 1 ? state.screenshots[0].id : undefined,
      capturedAt: state.capturedAt,
    };
    return this.currentObservation;
  }

  click(point: Point, options: NativeClickOptions = {}): Promise<unknown> {
    return this.computer.click({
      window: this.currentWindow,
      x: point.x,
      y: point.y,
      screenshotId: options.screenshotId ?? this.screenshotId,
      mouse_button: options.mouseButton,
      click_count: options.clickCount,
    });
  }

  clickElement(
    elementIndex: number,
    options: { mouseButton?: "left" | "right" | "middle"; clickCount?: number } = {},
  ): Promise<unknown> {
    return this.computer.click_element({
      window: this.currentWindow,
      element_index: elementIndex,
      mouse_button: options.mouseButton,
      click_count: options.clickCount,
    });
  }

  type(text: string): Promise<unknown> {
    return this.computer.type_text({ window: this.currentWindow, text });
  }

  pressKey(key: string): Promise<unknown> {
    return this.computer.press_key({ window: this.currentWindow, key });
  }

  paste(text: string, options: { format?: PasteFormat } = {}): Promise<unknown> {
    return this.computer.paste({ window: this.currentWindow, text, format: options.format });
  }

  scroll(point: Point, options: NativeScrollOptions = {}): Promise<unknown> {
    return this.computer.scroll({
      window: this.currentWindow,
      x: point.x,
      y: point.y,
      screenshotId: options.screenshotId ?? this.screenshotId,
      scrollX: options.scrollX,
      scrollY: options.scrollY,
    });
  }

  drag(from: Point, to: Point, options: NativeDragOptions = {}): Promise<unknown> {
    return this.computer.drag({
      window: this.currentWindow,
      from_x: from.x,
      from_y: from.y,
      to_x: to.x,
      to_y: to.y,
      screenshotId: options.screenshotId ?? this.screenshotId,
    });
  }

  setValue(elementIndex: number, value: string): Promise<unknown> {
    return this.computer.set_value({
      window: this.currentWindow,
      element_index: elementIndex,
      value,
    });
  }

  performAction(elementIndex: number, action: string): Promise<unknown> {
    return this.computer.perform_secondary_action({
      window: this.currentWindow,
      element_index: elementIndex,
      action,
    });
  }

  activate(): Promise<unknown> {
    return this.computer.activate_window({ window: this.currentWindow });
  }
}

function normalizeSurfaces(surfaces: SurfaceName[]): SurfaceName[] {
  if (!Array.isArray(surfaces) || surfaces.length === 0) {
    throw new TypeError("surfaces must be a non-empty array");
  }
  const normalized = [...new Set(surfaces)];
  for (const surface of normalized) {
    if (surface !== "computer" && surface !== "browser") {
      throw new TypeError(`Unsupported computer-use surface: ${surface}`);
    }
  }
  return normalized;
}

function windowIdFrom(reference: unknown): number | string {
  if (!isRecord(reference) || (typeof reference.windowId !== "number" && typeof reference.windowId !== "string")) {
    throw new TypeError("getApp requires { windowId }");
  }
  return reference.windowId;
}

export function createCuaFacade(options: CreateCuaFacadeOptions): CuaFacade {
  const surfaces = normalizeSurfaces(options.surfaces);
  const computerEnabled = surfaces.includes("computer");
  const browserEnabled = surfaces.includes("browser");

  if (computerEnabled && !options.computer) {
    throw new TypeError("computer surface requires a WindowsComputerUseClient");
  }
  if (browserEnabled && !options.browserProvider) {
    throw new TypeError("browser surface requires a BrowserProviderLike");
  }

  const computer = computerEnabled ? options.computer : undefined;
  const desktop = computerEnabled ? options.desktop : undefined;
  const browserProvider = browserEnabled ? options.browserProvider : undefined;

  const getState = async (): Promise<CuaState> => {
    const apps: AppInfo[] = [];
    const windows: WindowRef[] = [];
    const browsers: Array<BrowserRef & { tabs: TabRef[] }> = [];
    const errors: string[] = [];

    if (computer) {
      try {
        apps.push(...(await computer.list_apps()));
      } catch (error) {
        errors.push(`apps: ${errorMessage(error)}`);
      }
      try {
        windows.push(...(await computer.list_windows()));
      } catch (error) {
        errors.push(`windows: ${errorMessage(error)}`);
      }
    }

    if (browserProvider) {
      let browserList: BrowserRef[] = [];
      let tabs: TabRef[] = [];
      try {
        browserList = await browserProvider.listBrowsers();
      } catch (error) {
        errors.push(`browsers: ${errorMessage(error)}`);
      }
      try {
        tabs = await browserProvider.listTabs();
      } catch (error) {
        errors.push(`tabs: ${errorMessage(error)}`);
      }
      browsers.push(
        ...browserList.map((browser) => ({
          ...browser,
          tabs: tabs.filter((tab) => tab.browserId === browser.browserId),
        })),
      );
    }

    return {
      surfaces: [...surfaces],
      apps,
      windows,
      browsers,
      ...(errors.length > 0 ? { errors } : {}),
    };
  };

  const facade: CuaFacade = { getState };

  if (computer) {
    facade.computer = computer;
    if (desktop) {
      facade.desktop = desktop;
    }
    facade.listApps = () => computer.list_apps();
    facade.listWindows = () => computer.list_windows();
    facade.getApp = async (reference) => {
      const id = windowIdFrom(reference);
      const window = await computer.get_window({ id });
      return new NativeApp(computer, window);
    };
  }

  if (browserProvider) {
    facade.browser = browserProvider;
    facade.getBrowser = (browserOptions) => browserProvider.getBrowser(browserOptions);
    facade.listBrowsers = (listOptions) => browserProvider.listBrowsers(listOptions);
    facade.listTabs = (listOptions) => browserProvider.listTabs(listOptions);
    facade.createBrowserTab = (browserId, url, tabOptions) =>
      browserProvider.createTab(browserId, url, tabOptions);
    facade.getTab = (reference, tabOptions) => browserProvider.getTab(reference, tabOptions);
  }

  return Object.freeze(facade);
}
