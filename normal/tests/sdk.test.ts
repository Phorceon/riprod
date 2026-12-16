import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Buffer } from "node:buffer";

import {
  PhysicalEscapeInterruptError,
  PolicyDeniedError,
  SkyTrustedService,
  StaleReferenceError,
  WindowsComputerUseClient,
  WindowsDesktopClient,
  createCuaFacade,
  createSkyProxy,
  type BrowserProviderLike,
  type HelperTransportLike,
  type PolicyEngineLike,
  type ScreenshotRegion,
  type TrustedServiceRequest,
  type TurnMetadata,
  type WindowRef,
  type WindowStateResult,
} from "../dist/sdk/index.js";

type Handler = (
  method: string,
  params: Record<string, unknown>,
  meta?: TurnMetadata,
) => unknown | Promise<unknown>;

class MockTransport implements HelperTransportLike {
  readonly calls: Array<{ method: string; params: Record<string, unknown>; meta?: TurnMetadata }> = [];
  closeCalls = 0;

  constructor(private readonly handler: Handler = () => ({})) {}

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    meta?: TurnMetadata,
  ): Promise<T> {
    this.calls.push({ method, params, meta });
    return (await this.handler(method, params, meta)) as T;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

const windowRef: WindowRef = {
  app: "notepad.exe",
  id: 42,
  title: "Untitled - Notepad",
  processName: "notepad.exe",
};

function jpegUrl(fill = 255): string {
  return `data:image/jpeg;base64,${Buffer.from([fill, 0, 1, 2]).toString("base64")}`;
}

function screenshot(id: string, zIndex = 0): ScreenshotRegion {
  return {
    id,
    zIndex,
    url: jpegUrl(zIndex + 200),
    originX: 10,
    originY: 20,
    width: 640,
    height: 480,
    revision: 1,
  };
}

function windowState(options: { shots?: number; accessibility?: boolean; revision?: number } = {}): WindowStateResult {
  const shots = options.shots ?? 1;
  return {
    window: { ...windowRef },
    screenshots: Array.from({ length: shots }, (_, index) => screenshot(`shot-${index}`, index)),
    accessibility:
      (options.accessibility ?? true)
        ? { tree: "window\n  button [0] Save", focused_element: "button [0]", revision: options.revision ?? 1 }
        : null,
    snapshotRevision: options.revision ?? 1,
    capturedAt: 123456,
  };
}

function desktopScreenshot(revision = 1) {
  return {
    id: `desktop-${revision}`,
    url: jpegUrl(240),
    width: 1280,
    height: 720,
    originX: 0,
    originY: 0,
    scaleFactor: 1,
    revision,
  };
}

function windowTransport(state: WindowStateResult = windowState()): MockTransport {
  return new MockTransport((method) => {
    if (method === "get_window_state") {
      return state;
    }
    if (method === "get_window") {
      return { ...windowRef };
    }
    if (method === "list_apps") {
      return [];
    }
    if (method === "list_windows") {
      return [{ ...windowRef }];
    }
    return {};
  });
}

async function primeWindow(client: WindowsComputerUseClient): Promise<void> {
  await client.get_window_state({ window: windowRef, include_screenshot: true, include_text: true });
}

test("windows client validates WindowRef values and normalizes numeric string ids", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);

  await assert.rejects(
    client.click({ window: { app: "app", id: -1 }, x: 0, y: 0 }),
    TypeError,
  );
  await assert.rejects(
    client.click({ window: { app: "", id: 1 }, x: 0, y: 0 }),
    TypeError,
  );

  await client.get_window_state({
    window: { ...windowRef, id: "42" as unknown as number },
    include_screenshot: true,
  });
  const observed = transport.calls.find((call) => call.method === "get_window_state");
  assert.equal((observed?.params.window as WindowRef).id, 42);
});

test("windows client rejects both-false state requests, bad chords, and invalid text input", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);

  await assert.rejects(
    client.get_window_state({ window: windowRef, include_screenshot: false, include_text: false }),
    /include_screenshot or include_text/,
  );
  await assert.rejects(client.press_key({ window: windowRef, key: "ctrl+notakey" }), /Unsupported key token/);
  await assert.rejects(client.type_text({ window: windowRef, text: "" }), /non-empty/);
  await assert.rejects(client.paste({ window: windowRef, text: "x", format: "rtf" as never }), /format/);
  assert.equal(transport.calls.length, 0);
});

test("windows client normalizes key chords and paste formats", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);

  await client.press_key({ window: windowRef, key: "ctrl+a" });
  await client.paste({ window: windowRef, text: "<b>hello</b>", format: "html" });

  assert.equal(transport.calls[0].params.key, "Control_L+a");
  assert.equal(transport.calls[1].method, "paste");
  assert.equal(transport.calls[1].params.format, "html");
});

test("windows client validates malformed get_window_state responses", async () => {
  const transport = new MockTransport(() => ({
    window: windowRef,
    screenshots: null,
    accessibility: null,
    snapshotRevision: 1,
  }));
  const client = new WindowsComputerUseClient(transport);

  await assert.rejects(
    client.get_window_state({ window: windowRef, include_screenshot: true }),
    /screenshots must be an array/,
  );
});

test("windows coordinate input requires a current observation", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);

  await assert.rejects(client.click({ window: windowRef, x: 1, y: 2 }), StaleReferenceError);
  await assert.rejects(client.move({ window: windowRef, x: 1, y: 2 }), StaleReferenceError);
  assert.equal(transport.calls.length, 0);
});

test("windows coordinate input enforces multi-region screenshotId and rejects stale ids", async () => {
  const transport = windowTransport(windowState({ shots: 2, revision: 9 }));
  const client = new WindowsComputerUseClient(transport);
  await primeWindow(client);

  await assert.rejects(client.click({ window: windowRef, x: 1, y: 2 }), /screenshotId is required/);
  await assert.rejects(
    client.click({ window: windowRef, x: 1, y: 2, screenshotId: "old-shot" }),
    StaleReferenceError,
  );

  await client.click({ window: windowRef, x: 10.6, y: 20.4, screenshotId: "shot-1" });
  const click = transport.calls.find((call) => call.method === "click");
  assert.equal(click?.params.x, 11);
  assert.equal(click?.params.y, 20);
  assert.equal(click?.params.screenshotId, "shot-1");
});

test("windows client rejects right double-click before dispatch", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);
  await primeWindow(client);

  await assert.rejects(
    client.click({ window: windowRef, x: 1, y: 2, mouse_button: "right", click_count: 2 }),
    /Right double-click/,
  );
  assert.equal(transport.calls.filter((call) => call.method === "click").length, 0);
});

test("windows element input requires a cached accessibility observation", async () => {
  let state = windowState({ accessibility: false });
  const transport = new MockTransport((method) => (method === "get_window_state" ? state : {}));
  const client = new WindowsComputerUseClient(transport);

  await assert.rejects(client.click_element({ window: windowRef, element_index: 0 }), StaleReferenceError);

  await client.get_window_state({ window: windowRef, include_screenshot: true, include_text: false });
  await assert.rejects(client.click_element({ window: windowRef, element_index: 0 }), StaleReferenceError);

  state = windowState({ accessibility: true, revision: 2 });
  await primeWindow(client);
  await client.click_element({ window: windowRef, element_index: 0 });
  assert.equal(transport.calls.some((call) => call.method === "click_element"), true);
});

test("windows client validates element indexes and scroll directions", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);
  await primeWindow(client);

  await assert.rejects(client.click_element({ window: windowRef, element_index: -1 }), TypeError);
  await assert.rejects(
    client.scroll_element({ window: windowRef, element_index: 0, direction: "sideways" as never }),
    /direction/,
  );
  await assert.rejects(client.set_value({ window: windowRef, element_index: 0, value: 4 as never }), TypeError);
  await assert.rejects(
    client.perform_secondary_action({ window: windowRef, element_index: 0, action: "" }),
    /non-empty/,
  );
});

test("windows policy engine denies and confirms mutating calls before dispatch", async () => {
  const denyEngine: PolicyEngineLike = {
    evaluate: () => ({ kind: "deny", reason: "blocked", rule: "test-rule" }),
  };
  const deniedTransport = windowTransport();
  const denied = new WindowsComputerUseClient(deniedTransport, { policyEngine: denyEngine });
  await primeWindow(denied);
  await assert.rejects(denied.click({ window: windowRef, x: 1, y: 1 }), PolicyDeniedError);
  assert.equal(deniedTransport.calls.filter((call) => call.method === "click").length, 0);

  const confirmEngine: PolicyEngineLike = {
    evaluate: () => ({
      kind: "confirm",
      riskLevel: "medium",
      reason: "needs approval",
      actionDigest: "digest",
      allowPersistentApproval: false,
    }),
  };
  const confirmTransport = windowTransport();
  let approvalSeen = false;
  const confirmed = new WindowsComputerUseClient(confirmTransport, {
    policyEngine: confirmEngine,
    approvalHandler: async (request) => {
      approvalSeen = true;
      assert.equal(request.action, "click");
      return { approved: true };
    },
  });
  await primeWindow(confirmed);
  await confirmed.click({ window: windowRef, x: 1, y: 1 });
  assert.equal(approvalSeen, true);
  assert.equal(confirmTransport.calls.filter((call) => call.method === "click").length, 1);
});

test("windows client emits screenshot urls and exposes the latest snapshot revision", async () => {
  const emitted: string[] = [];
  const transport = windowTransport(windowState({ shots: 2, revision: 12 }));
  const client = new WindowsComputerUseClient(transport, {
    emitImage: (url) => {
      emitted.push(String(url));
    },
  });

  const state = await client.get_window_state({ window: windowRef, include_screenshot: true });
  assert.equal(client.snapshotRevision, 12);
  assert.deepEqual(emitted, state.screenshots.map((shot) => shot.url));
  assert.deepEqual(client.observationFor(windowRef)?.screenshotIds, ["shot-0", "shot-1"]);
});

test("desktop client requires a screenshot before coordinate input", async () => {
  const client = new WindowsDesktopClient(new MockTransport(), { writeScreenshotsToTemp: false });
  await assert.rejects(client.click({ x: 1, y: 2 }), StaleReferenceError);
  await assert.rejects(client.move({ x: 1, y: 2 }), StaleReferenceError);
});

test("desktop client rejects input while a screenshot is in flight", async () => {
  let releaseCapture!: (value: unknown) => void;
  const captureGate = new Promise((resolve) => {
    releaseCapture = resolve;
  });
  const transport = new MockTransport((method) =>
    method === "desktop_get_screenshot" ? captureGate : {},
  );
  const client = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });

  const pendingCapture = client.get_screenshot();
  assert.equal(client.screenshotInFlight, true);
  await assert.rejects(client.type_text({ text: "hello" }), /in flight/);

  releaseCapture(desktopScreenshot());
  const shot = await pendingCapture;
  assert.equal(shot.id, "desktop-1");
  assert.equal(client.screenshotInFlight, false);
});

test("desktop client converts wheel notches to 120-unit deltas", async () => {
  const transport = new MockTransport((method) =>
    method === "desktop_get_screenshot" ? desktopScreenshot() : {},
  );
  const client = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });
  await client.get_screenshot();

  await client.scroll({ x: 100, y: 200, notches: 2 });
  const scroll = transport.calls.find((call) => call.method === "desktop_scroll");
  assert.equal(scroll?.params.delta_y, 240);
  assert.equal(scroll?.params.delta_x, 0);

  await client.scroll({ x: 100, y: 200, delta_x: -120 });
  const raw = transport.calls.filter((call) => call.method === "desktop_scroll")[1];
  assert.equal(raw.params.delta_x, -120);
});

test("desktop drag_handle uses one drag id through start, move, and end", async () => {
  const transport = new MockTransport((method) =>
    method === "desktop_get_screenshot" ? desktopScreenshot() : {},
  );
  const client = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });
  await client.get_screenshot();

  const handle = client.drag_handle();
  await handle.start({ x: 1, y: 2 });
  await handle.move_to({ x: 10, y: 20 });
  await handle.end({ x: 30, y: 40 });

  const dragCalls = transport.calls.filter((call) => call.method.startsWith("desktop_drag_"));
  assert.deepEqual(
    dragCalls.map((call) => call.method),
    ["desktop_drag_start", "desktop_drag_move", "desktop_drag_end"],
  );
  assert.equal(new Set(dragCalls.map((call) => call.params.drag_id)).size, 1);
  assert.ok(dragCalls.every((call) => typeof call.params.operation_id === "string"));
});

test("desktop client cancels the active operation on timeout", async () => {
  const transport = new MockTransport((method) => {
    if (method === "desktop_get_screenshot") {
      return desktopScreenshot();
    }
    if (method === "desktop_click") {
      const error = new Error("request timed out") as Error & { code?: string };
      error.code = "TIMEOUT";
      throw error;
    }
    return {};
  });
  const client = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });
  await client.get_screenshot();

  await assert.rejects(client.click({ x: 1, y: 1 }), /timed out/);
  const click = transport.calls.find((call) => call.method === "desktop_click");
  const cancel = transport.calls.find((call) => call.method === "desktop_cancel");
  assert.equal(cancel?.params.operation_id, click?.params.operation_id);
});

test("desktop client sends desktop_close after physical Escape", async () => {
  const transport = new MockTransport((method) => {
    if (method === "desktop_type_text") {
      throw new PhysicalEscapeInterruptError();
    }
    return {};
  });
  const client = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });

  await assert.rejects(client.type_text({ text: "hello" }), PhysicalEscapeInterruptError);
  assert.equal(transport.calls.some((call) => call.method === "desktop_close"), true);
  await assert.rejects(client.paste({ text: "x" }), /closed/);
});

test("desktop client decodes screenshots, writes temp JPEGs, and cleans them on close", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "open-cua-sdk-test-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const transport = new MockTransport((method) =>
    method === "desktop_get_screenshot" ? desktopScreenshot(7) : {},
  );
  const client = new WindowsDesktopClient(transport, { tempRoot: root });

  const shot = await client.get_screenshot();
  assert.ok(shot.bytes instanceof Uint8Array);
  assert.deepEqual([...shot.bytes], [...Buffer.from([240, 0, 1, 2])]);
  assert.ok(shot.filepath);
  assert.equal(existsSync(shot.filepath), true);
  const directory = dirname(shot.filepath);

  await client.close();
  assert.equal(transport.closeCalls, 1);
  assert.equal(existsSync(directory), false);
});

test("sky proxy delegates directly in standalone mode", async () => {
  const globalWithRepl = globalThis as { nodeRepl?: unknown };
  delete globalWithRepl.nodeRepl;
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);

  const proxy = createSkyProxy(client);
  assert.strictEqual(proxy, client);
  await proxy.list_windows();
  assert.equal(transport.calls[0].method, "list_windows");
});

test("sky trusted service executes methods, post-processes screenshots, and ends turns", async () => {
  const transport = windowTransport();
  const client = new WindowsComputerUseClient(transport);
  const service = new SkyTrustedService(client);

  const setup = await service.handleRpc({ type: "setup" });
  assert.equal(setup.ok, true);
  if (setup.ok) {
    const value = setup.value as { target: string; methods: string[] };
    assert.equal(value.target, "windows");
    assert.ok(value.methods.includes("get_window_state"));
  }

  const response = await service.handleRpc({
    type: "execute",
    method: "get_window_state",
    args: [{ window: windowRef, include_screenshot: true, include_text: true }],
  });
  assert.equal(response.ok, true);
  if (response.ok) {
    const state = response.value as WindowStateResult;
    assert.ok(state.screenshots[0].bytes instanceof Uint8Array);
    assert.deepEqual([...state.screenshots[0].bytes], [...Buffer.from([200, 0, 1, 2])]);
  }

  const ended = await service.handleRpc({
    type: "turnEnded",
    sessionId: "session-1",
    turnId: "turn-1",
    event: "turnEnded",
  });
  assert.equal(ended.ok, true);
  assert.equal(transport.calls.some((call) => call.method === "end_turn"), true);
});

test("sky proxy round-trips through trusted nodeRepl rpc including drag handles", async (t) => {
  const transport = new MockTransport((method) =>
    method === "desktop_get_screenshot" ? desktopScreenshot() : {},
  );
  const underlying = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });
  const service = new SkyTrustedService(underlying);
  const requests: TrustedServiceRequest[] = [];
  const globalWithRepl = globalThis as {
    nodeRepl?: { rpc(service: string, request: TrustedServiceRequest): Promise<unknown> };
  };
  globalWithRepl.nodeRepl = {
    rpc: async (serviceName, request) => {
      assert.equal(serviceName, "sky");
      requests.push(request);
      return service.handleRpc(request);
    },
  };
  t.after(() => {
    delete globalWithRepl.nodeRepl;
  });

  const proxy = createSkyProxy(underlying);
  assert.equal(requests.length, 0);

  const shot = await proxy.get_screenshot();
  assert.ok(shot.bytes instanceof Uint8Array);
  await proxy.click({ x: 10, y: 10 });

  const drag = proxy.drag_handle();
  await drag.start({ x: 1, y: 1 });
  await drag.move_to({ x: 5, y: 5 });
  await drag.end({ x: 9, y: 9 });

  assert.deepEqual(
    requests.map((request) => request.type),
    ["setup", "execute", "execute", "drag_start", "drag_move", "drag_end"],
  );
  assert.equal(
    requests.some((request) => request.type === "execute" && request.method === "drag_handle"),
    false,
  );
  const dragCalls = transport.calls.filter((call) => call.method.startsWith("desktop_drag_"));
  assert.equal(dragCalls.length, 3);
});

test("sky trusted service returns structured errors", async () => {
  const service = new SkyTrustedService(new WindowsDesktopClient(new MockTransport(), {
    writeScreenshotsToTemp: false,
  }));
  const response = await service.handleRpc({ type: "execute", method: "not_exposed", args: [] });
  assert.equal(response.ok, false);
  if (!response.ok) {
    assert.equal(typeof response.error.code, "string");
    assert.match(response.error.message, /not exposed/);
  }
});

test("cua facade omits browser surface members when only computer is enabled", () => {
  const facade = createCuaFacade({
    surfaces: ["computer"],
    computer: new WindowsComputerUseClient(windowTransport()),
  });

  assert.equal("computer" in facade, true);
  assert.equal("listApps" in facade, true);
  assert.equal("browser" in facade, false);
  assert.equal("listBrowsers" in facade, false);
  assert.equal("createBrowserTab" in facade, false);
});

test("cua facade omits computer surface members when only browser is enabled", async () => {
  const browser = {
    browserId: "browser-1",
    backendType: "cdp" as const,
    wsEndpoint: "ws://localhost",
    capabilities: [],
  };
  const tab = {
    browserId: "browser-1",
    tabId: "tab-1",
    sessionId: "session-1",
    url: "https://example.test/",
    title: "Example",
    ownership: "agent-created" as const,
  };
  const provider: BrowserProviderLike = {
    listBrowsers: async () => [browser],
    listTabs: async () => [tab],
    createTab: async () => tab,
    getTab: async () => tab,
    getBrowser: async () => browser,
    close: async () => undefined,
  };

  const facade = createCuaFacade({ surfaces: ["browser"], browserProvider: provider });
  assert.equal("browser" in facade, true);
  assert.equal("computer" in facade, false);
  assert.equal("listApps" in facade, false);
  assert.equal("getApp" in facade, false);

  const state = await facade.getState();
  assert.deepEqual(state.surfaces, ["browser"]);
  assert.equal(state.browsers[0].browserId, "browser-1");
  assert.equal(state.browsers[0].tabs[0].tabId, "tab-1");
});

test("cua facade native app handle observes and acts with remembered screenshot state", async () => {
  const transport = windowTransport(windowState({ revision: 22 }));
  const client = new WindowsComputerUseClient(transport);
  const facade = createCuaFacade({ surfaces: ["computer"], computer: client, desktop: undefined });

  assert.ok(facade.getApp);
  const app = await facade.getApp({ windowId: "42" });
  assert.equal((transport.calls.find((call) => call.method === "get_window")?.params.id), 42);

  const observation = await app.observe();
  assert.equal(observation.revision, 22);
  assert.equal(app.revision, 22);
  assert.equal(app.screenshotId, "shot-0");

  await app.click({ x: 10.4, y: 20.6 });
  await app.clickElement(0);
  await app.type("hello");
  await app.pressKey("ctrl+a");
  await app.paste("plain");

  const click = transport.calls.find((call) => call.method === "click");
  assert.equal(click?.params.screenshotId, "shot-0");
  assert.equal(click?.params.x, 10);
  assert.equal(click?.params.y, 21);
  assert.equal(transport.calls.some((call) => call.method === "click_element"), true);
  assert.equal(transport.calls.find((call) => call.method === "press_key")?.params.key, "Control_L+a");
  assert.equal(transport.calls.some((call) => call.method === "paste"), true);
});

test("cua facade summarizes computer and browser state while isolating inventory errors", async () => {
  const transport = new MockTransport((method) => {
    if (method === "list_apps") {
      throw new Error("apps unavailable");
    }
    if (method === "list_windows") {
      return [{ ...windowRef }];
    }
    return {};
  });
  const browser = {
    browserId: "browser-1",
    backendType: "cdp" as const,
    wsEndpoint: "ws://localhost",
    capabilities: [],
  };
  const provider: BrowserProviderLike = {
    listBrowsers: async () => [browser],
    listTabs: async () => [],
    createTab: async () => {
      throw new Error("unused");
    },
    getTab: async () => {
      throw new Error("unused");
    },
    getBrowser: async () => browser,
    close: async () => undefined,
  };
  const facade = createCuaFacade({
    surfaces: ["computer", "browser"],
    computer: new WindowsComputerUseClient(transport),
    browserProvider: provider,
  });

  const state = await facade.getState();
  assert.equal(state.windows.length, 1);
  assert.equal(state.browsers.length, 1);
  assert.equal(state.errors?.length, 1);
  assert.match(state.errors?.[0] ?? "", /apps unavailable/);
});

test("sky trusted service rejects duplicate and unknown drag handles", async () => {
  const transport = new MockTransport((method) =>
    method === "desktop_get_screenshot" ? desktopScreenshot() : {},
  );
  const client = new WindowsDesktopClient(transport, { writeScreenshotsToTemp: false });
  const service = new SkyTrustedService(client);
  const handleId = randomUUID();

  const missing = await service.handleRpc({ type: "drag_move", handleId, point: { x: 0, y: 0 } });
  assert.equal(missing.ok, false);

  await client.get_screenshot();
  const started = await service.handleRpc({ type: "drag_start", handleId, point: { x: 0, y: 0 } });
  assert.equal(started.ok, true);
  const duplicate = await service.handleRpc({ type: "drag_start", handleId, point: { x: 0, y: 0 } });
  assert.equal(duplicate.ok, false);
  const ended = await service.handleRpc({ type: "drag_end", handleId, point: { x: 1, y: 1 } });
  assert.equal(ended.ok, true);
  const expired = await service.handleRpc({ type: "drag_end", handleId });
  assert.equal(expired.ok, false);
});
