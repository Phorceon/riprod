import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import test from "node:test";
import {
  BrowserClient,
  BrowserService,
  CdpBrowserAdapter,
  CdpConnectionClosedError,
  CdpPayloadTooLargeError,
  CdpSession,
  CdpTimeoutError,
  buildCompactAxSnapshot,
  type RawAxNode,
} from "../dist/browser/index.js";
import { PolicyDeniedError, StaleReferenceError, type NodeReplUserApi } from "../dist/shared/index.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

class MockWebSocketPeer {
  readonly socket: Duplex;
  private buffer = Buffer.alloc(0);
  private readonly onText: (text: string) => void;

  constructor(socket: Duplex, onText: (text: string) => void) {
    this.socket = socket;
    this.onText = onText;
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.processFrames();
    });
  }

  sendJson(value: unknown): void {
    this.sendFrame(1, Buffer.from(JSON.stringify(value), "utf8"));
  }

  sendFrame(opcode: number, payload: Buffer): void {
    if (this.socket.destroyed || this.socket.writableEnded) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      return;
    }
  }

  destroy(): void {
    this.socket.destroy();
  }

  private processFrames(): void {
    for (;;) {
      if (this.buffer.length < 2) return;
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;

      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
        for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
      }
      this.buffer = this.buffer.subarray(offset + length);

      if (opcode === 8) {
        this.sendFrame(8, Buffer.alloc(0));
        this.socket.end();
        return;
      }
      if (opcode === 9) {
        this.sendFrame(10, payload);
        continue;
      }
      if (opcode === 1) this.onText(payload.toString("utf8"));
    }
  }
}

interface MockTarget {
  targetId: string;
  title: string;
  url: string;
  frameId: string;
  loaderCounter: number;
  axNodes: RawAxNode[];
  selectors: Record<string, { nodeId: number; backendNodeId: number }>;
  inputEvents: Array<Record<string, unknown>>;
  fills: Array<{ selector: string; value: string }>;
  history: Array<{ id: number; url: string; title: string }>;
  historyIndex: number;
}

function ax(value: string): { type: string; value: string } {
  return { type: "string", value };
}

function defaultAxNodes(title: string): RawAxNode[] {
  return [
    {
      nodeId: "1",
      role: ax("RootWebArea"),
      name: ax(title),
      childIds: ["2"],
      backendDOMNodeId: 1,
    },
    {
      nodeId: "2",
      parentId: "1",
      ignored: true,
      role: ax("generic"),
      childIds: ["3", "4", "5", "7"],
      backendDOMNodeId: 2,
    },
    {
      nodeId: "3",
      parentId: "2",
      role: ax("StaticText"),
      name: ax("Welcome to Example"),
      childIds: ["6"],
      backendDOMNodeId: 3,
    },
    {
      nodeId: "4",
      parentId: "2",
      role: ax("button"),
      name: ax("Submit"),
      backendDOMNodeId: 10,
      properties: [{ name: "focused", value: { type: "boolean", value: true } }],
    },
    {
      nodeId: "5",
      parentId: "2",
      role: ax("textbox"),
      name: ax("Email"),
      backendDOMNodeId: 11,
      properties: [{ name: "required", value: { type: "boolean", value: true } }],
    },
    {
      nodeId: "6",
      parentId: "3",
      role: ax("InlineTextBox"),
      name: ax("Welcome to Example"),
      backendDOMNodeId: 4,
    },
    {
      nodeId: "7",
      parentId: "2",
      role: ax("heading"),
      name: ax("Details"),
      backendDOMNodeId: 12,
    },
  ];
}

function createTarget(targetId: string, url: string, title: string): MockTarget {
  return {
    targetId,
    title,
    url,
    frameId: `frame-${targetId}`,
    loaderCounter: 1,
    axNodes: defaultAxNodes(title),
    selectors: {
      "#email": { nodeId: 20, backendNodeId: 11 },
      button: { nodeId: 21, backendNodeId: 10 },
    },
    inputEvents: [],
    fills: [],
    history: [{ id: 1, url, title }],
    historyIndex: 0,
  };
}

function extractSelector(expression: string): string | null {
  const match = /document\.querySelector\(("(?:\\.|[^"])*")\)/.exec(expression);
  if (!match) return null;
  try {
    return JSON.parse(match[1]) as string;
  } catch {
    return null;
  }
}

class MockCdpServer {
  readonly peers = new Set<MockWebSocketPeer>();
  private readonly http: HttpServer;
  private readonly targets = new Map<string, MockTarget>();
  private readonly sessions = new Map<string, { peer: MockWebSocketPeer; targetId: string }>();
  private port = 0;
  private targetCounter = 1;
  private sessionCounter = 1;
  private historyCounter = 1;

  private constructor() {
    this.targets.set("target-1", createTarget("target-1", "https://example.test/", "Test Page"));
    this.http = createServer((request, response) => {
      if (request.url === "/json/version") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ webSocketDebuggerUrl: this.wsUrl }));
        return;
      }
      if (request.url === "/json/list") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify([...this.targets.values()].map((target) => this.targetInfo(target))));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    this.http.on("upgrade", (request, socket: Duplex, head) => {
      if (!request.url?.startsWith("/devtools/") || socket.destroyed) {
        socket.destroy();
        return;
      }
      const key = request.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (head.length > 0) socket.unshift(head);
      const peer = new MockWebSocketPeer(socket, (text) => this.handleMessage(peer, text));
      this.peers.add(peer);
      socket.on("close", () => this.peers.delete(peer));
    });
  }

  static async start(): Promise<MockCdpServer> {
    const server = new MockCdpServer();
    await new Promise<void>((resolve, reject) => {
      server.http.once("error", reject);
      server.http.listen(0, "127.0.0.1", () => resolve());
    });
    server.port = (server.http.address() as AddressInfo).port;
    return server;
  }

  get httpUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get wsUrl(): string {
    return `ws://127.0.0.1:${this.port}/devtools/browser/mock`;
  }

  target(targetId: string): MockTarget {
    const target = this.targets.get(targetId);
    if (!target) throw new Error(`Unknown mock target ${targetId}`);
    return target;
  }

  emitBrowserEvent(method: string, params: unknown): void {
    for (const peer of this.peers) peer.sendJson({ method, params });
  }

  navigateTarget(targetId: string, url: string): void {
    const target = this.target(targetId);
    this.applyNavigation(target, url);
    for (const [sessionId, session] of this.sessions) {
      if (session.targetId !== targetId) continue;
      this.emitNavigation(session.peer, sessionId, target);
    }
  }

  async close(): Promise<void> {
    for (const peer of this.peers) peer.destroy();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private targetInfo(target: MockTarget): Record<string, unknown> {
    return {
      targetId: target.targetId,
      type: "page",
      title: target.title,
      url: target.url,
      attached: [...this.sessions.values()].some((session) => session.targetId === target.targetId),
    };
  }

  private handleMessage(peer: MockWebSocketPeer, text: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = message.id;
    const method = message.method;
    if (typeof id !== "number" || typeof method !== "string") return;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (sessionId) this.handleTargetCommand(peer, id, sessionId, method, params);
    else this.handleBrowserCommand(peer, id, method, params);
  }

  private respond(peer: MockWebSocketPeer, id: number, result: unknown, sessionId?: string): void {
    peer.sendJson({ id, result, ...(sessionId ? { sessionId } : {}) });
  }

  private handleBrowserCommand(peer: MockWebSocketPeer, id: number, method: string, params: Record<string, unknown>): void {
    if (method === "NeverRespond") return;
    if (method === "Target.getTargets") {
      this.respond(peer, id, { targetInfos: [...this.targets.values()].map((target) => this.targetInfo(target)) });
      return;
    }
    if (method === "Target.createTarget") {
      const targetId = `target-${++this.targetCounter}`;
      const url = typeof params.url === "string" ? params.url : "about:blank";
      this.targets.set(targetId, createTarget(targetId, url, "New Tab"));
      this.respond(peer, id, { targetId });
      return;
    }
    if (method === "Target.attachToTarget") {
      const targetId = String(params.targetId ?? "");
      if (!this.targets.has(targetId)) {
        peer.sendJson({ id, error: { code: -32602, message: "No such target" } });
        return;
      }
      const sessionId = `session-${++this.sessionCounter}`;
      this.sessions.set(sessionId, { peer, targetId });
      this.respond(peer, id, { sessionId });
      return;
    }
    if (method === "Target.detachFromTarget") {
      if (typeof params.sessionId === "string") this.sessions.delete(params.sessionId);
      this.respond(peer, id, {});
      return;
    }
    if (method === "Target.closeTarget") {
      const targetId = String(params.targetId ?? "");
      const existed = this.targets.delete(targetId);
      this.respond(peer, id, { success: existed });
      if (existed) peer.sendJson({ method: "Target.targetDestroyed", params: { targetId } });
      return;
    }
    this.respond(peer, id, {});
  }

  private handleTargetCommand(
    peer: MockWebSocketPeer,
    id: number,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === "NeverRespond") return;
    const session = this.sessions.get(sessionId);
    const target = session ? this.targets.get(session.targetId) : undefined;
    if (!session || !target) {
      peer.sendJson({ id, sessionId, error: { code: -32000, message: "No such target session" } });
      return;
    }

    switch (method) {
      case "Page.enable":
      case "DOM.enable":
      case "Runtime.enable":
      case "Accessibility.enable":
      case "DOM.scrollIntoViewIfNeeded":
        this.respond(peer, id, {}, sessionId);
        return;
      case "Page.getFrameTree":
        this.respond(
          peer,
          id,
          {
            frameTree: {
              frame: {
                id: target.frameId,
                loaderId: this.loaderId(target),
                url: target.url,
                name: target.title,
              },
            },
          },
          sessionId,
        );
        return;
      case "Accessibility.getFullAXTree":
        this.respond(peer, id, { nodes: target.axNodes }, sessionId);
        return;
      case "Page.navigate": {
        const url = String(params.url ?? "about:blank");
        this.applyNavigation(target, url);
        this.respond(peer, id, { frameId: target.frameId, loaderId: this.loaderId(target) }, sessionId);
        this.emitNavigation(peer, sessionId, target);
        return;
      }
      case "Page.getNavigationHistory":
        this.respond(peer, id, { currentIndex: target.historyIndex, entries: target.history }, sessionId);
        return;
      case "Page.navigateToHistoryEntry": {
        const entry = target.history.find((candidate) => candidate.id === Number(params.entryId));
        if (entry) {
          target.historyIndex = target.history.indexOf(entry);
          target.url = entry.url;
          target.loaderCounter += 1;
        }
        this.respond(peer, id, {}, sessionId);
        if (entry) this.emitNavigation(peer, sessionId, target);
        return;
      }
      case "Page.reload":
        target.loaderCounter += 1;
        this.respond(peer, id, {}, sessionId);
        this.emitNavigation(peer, sessionId, target);
        return;
      case "Page.getLayoutMetrics":
        this.respond(
          peer,
          id,
          {
            cssVisualViewport: { clientWidth: 1280, clientHeight: 720, scale: 1 },
            cssContentSize: { width: 1280, height: 1600 },
          },
          sessionId,
        );
        return;
      case "Page.captureScreenshot": {
        const format = params.format === "png" ? "png" : "jpeg";
        this.respond(peer, id, { data: Buffer.from(`mock-${format}-image`).toString("base64") }, sessionId);
        return;
      }
      case "DOM.getBoxModel":
        this.respond(
          peer,
          id,
          {
            model: {
              content: [100, 100, 300, 100, 300, 140, 100, 140],
              border: [98, 98, 302, 98, 302, 142, 98, 142],
            },
          },
          sessionId,
        );
        return;
      case "Input.dispatchMouseEvent":
      case "Input.insertText":
      case "Input.dispatchKeyEvent":
        target.inputEvents.push({ method, ...params });
        this.respond(peer, id, {}, sessionId);
        return;
      case "DOM.getDocument":
        this.respond(peer, id, { root: { nodeId: 1, backendNodeId: 1 } }, sessionId);
        return;
      case "DOM.querySelector": {
        const selector = String(params.selector ?? "");
        const match = target.selectors[selector];
        this.respond(
          peer,
          id,
          match ? { nodeId: match.nodeId, backendNodeId: match.backendNodeId } : { nodeId: 0 },
          sessionId,
        );
        return;
      }
      case "Runtime.evaluate":
        this.respond(peer, id, this.evaluate(target, String(params.expression ?? "")), sessionId);
        return;
      default:
        this.respond(peer, id, {}, sessionId);
    }
  }

  private evaluate(target: MockTarget, expression: string): Record<string, unknown> {
    if (expression === "document.title") return { result: { type: "string", value: target.title } };
    if (expression === "window.devicePixelRatio || 1") return { result: { type: "number", value: 1 } };
    const selector = extractSelector(expression);
    if (expression.includes("element.value =")) {
      if (!selector || !target.selectors[selector]) return { result: { type: "boolean", value: false } };
      const valueMatch = /element\.value = ("(?:\\.|[^"])*");/.exec(expression);
      let value = "";
      try {
        value = valueMatch ? (JSON.parse(valueMatch[1]) as string) : "";
      } catch {
        value = "";
      }
      target.fills.push({ selector, value });
      return { result: { type: "boolean", value: true } };
    }
    if (selector) {
      return {
        result: {
          type: "string",
          value: target.selectors[selector] ? `Text for ${selector}` : "",
        },
      };
    }
    return { result: { type: "string", value: "Welcome to Example\nSubmit" } };
  }

  private loaderId(target: MockTarget): string {
    return `loader-${target.targetId}-${target.loaderCounter}`;
  }

  private applyNavigation(target: MockTarget, url: string): void {
    target.url = url;
    target.loaderCounter += 1;
    target.history = target.history.slice(0, target.historyIndex + 1);
    target.history.push({ id: ++this.historyCounter, url, title: target.title });
    target.historyIndex = target.history.length - 1;
  }

  private emitNavigation(peer: MockWebSocketPeer, sessionId: string, target: MockTarget): void {
    const frame = { id: target.frameId, loaderId: this.loaderId(target), url: target.url, name: target.title };
    peer.sendJson({ method: "Page.frameNavigated", params: { frame }, sessionId });
    peer.sendJson({ method: "Page.documentUpdated", params: {}, sessionId });
  }
}

async function harness(options: ConstructorParameters<typeof BrowserService>[0] = {}) {
  const server = await MockCdpServer.start();
  const adapter = await CdpBrowserAdapter.connect(server.httpUrl, { timeoutMs: 1_000 });
  const service = new BrowserService({
    adapter,
    sessionId: "test-session",
    turnId: "turn-1",
    ...options,
  });
  return {
    server,
    adapter,
    service,
    async close() {
      await service.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

async function settleEvents(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("CdpSession handles responses, events, timeouts, and close rejection", async (t) => {
  const server = await MockCdpServer.start();
  const session = await CdpSession.connect(server.wsUrl, { timeoutMs: 40 });
  t.after(async () => {
    await session.close().catch(() => undefined);
    await server.close();
  });

  const targets = await session.send<{ targetInfos: Array<{ targetId: string }> }>("Target.getTargets");
  assert.equal(targets.targetInfos[0]?.targetId, "target-1");

  const eventPromise = new Promise<unknown>((resolve) => {
    const off = session.on("Test.event", (params) => {
      off();
      resolve(params);
    });
  });
  server.emitBrowserEvent("Test.event", { value: 42 });
  assert.deepEqual(await eventPromise, { value: 42 });

  await assert.rejects(session.send("NeverRespond", {}, 25), CdpTimeoutError);
  const pending = session.send("NeverRespond", {}, 5_000);
  const rejection = assert.rejects(pending, CdpConnectionClosedError);
  await session.close();
  await rejection;

  const limited = await CdpSession.connect(server.wsUrl, { timeoutMs: 100, maxMessageBytes: 512 });
  await assert.rejects(limited.send("Target.getTargets", { padding: "x".repeat(1_024) }), CdpPayloadTooLargeError);
  const oversizedPending = limited.send("NeverRespond", {}, 5_000);
  const oversizedRejection = assert.rejects(oversizedPending, CdpPayloadTooLargeError);
  server.emitBrowserEvent("Big.event", { payload: "x".repeat(2_048) });
  await oversizedRejection;
  await limited.close().catch(() => undefined);
});

test("buildCompactAxSnapshot normalizes roles, collapses wrappers, merges text, and truncates", () => {
  const meta = {
    browserId: "browser-1",
    tabId: "tab-1",
    sessionId: "session-1",
    documentKey: { frameId: "frame", documentId: "document" },
    revision: 1,
    url: "https://example.test/",
    title: "Test Page",
  };
  const result = buildCompactAxSnapshot(defaultAxNodes("Test Page"), meta);
  assert.match(result.snapshot.tree, /rootwebarea "Test Page"/);
  assert.match(result.snapshot.tree, / {2}text "Welcome to Example"/);
  assert.match(result.snapshot.tree, / {2}\[1\] button "Submit" \(focused\)/);
  assert.match(result.snapshot.tree, / {2}\[2\] textbox "Email" \(required\)/);
  assert.match(result.snapshot.tree, / {2}\[3\] heading "Details"/);
  assert.equal(result.snapshot.tree.includes("generic"), false);
  assert.equal((result.snapshot.tree.match(/Welcome to Example/g) ?? []).length, 1);
  assert.equal(result.snapshot.elementCount, 3);
  assert.deepEqual(result.elements.get(1), { backendDOMNodeId: 10, role: "button", name: "Submit" });

  const truncated = buildCompactAxSnapshot(defaultAxNodes("Test Page"), { ...meta, maxNodes: 2, maxChars: 500 });
  assert.match(truncated.snapshot.tree, /\[truncated: output limit reached\]/);
  assert.ok(truncated.snapshot.tree.length <= 500);
});

test("BrowserService completes the full CDP automation pipeline", async (t) => {
  const environment = await harness();
  t.after(() => environment.close());
  const { service, server } = environment;

  const browsers = await service.listBrowsers();
  assert.equal(browsers[0]?.backendType, "cdp");
  const tab = await service.createTab();
  assert.equal(tab.ownership, "agent-created");
  const target = server.target(tab.tabId);
  await service.goto(tab.tabId, "https://example.test/form");
  await service.back(tab.tabId);
  assert.equal(target.url, "about:blank");
  await service.forward(tab.tabId);
  assert.equal(target.url, "https://example.test/form");
  await service.reload(tab.tabId);

  const snapshot = await service.snapshot(tab.tabId);
  assert.equal(snapshot.tabId, tab.tabId);
  assert.equal(snapshot.elementCount, 3);
  assert.match(snapshot.tree, /\[1\] button "Submit"/);

  const clickPoint = await service.clickElement(tab.tabId, 1);
  assert.deepEqual(clickPoint, { x: 200, y: 120 });
  assert.ok(
    target.inputEvents.some(
      (event) => event.type === "mousePressed" && event.x === 200 && event.y === 120 && event.button === "left",
    ),
  );

  const screenshot = await service.screenshot(tab.tabId, { format: "png" });
  assert.equal(screenshot.mimeType, "image/png");
  assert.equal(screenshot.width, 1280);
  assert.equal(screenshot.height, 720);
  assert.ok(screenshot.url.startsWith("data:image/png;base64,"));
  assert.ok(screenshot.bytes.length > 0);

  await service.click(tab.tabId, 20, 30);
  await service.scroll(tab.tabId, 20, 30, 0, 240);
  await service.typeText(tab.tabId, "hello@example.test");
  const key = await service.pressKey(tab.tabId, "ctrl+a");
  assert.equal(key.normalized, "Control_L+a");
  assert.ok(target.inputEvents.some((event) => event.method === "Input.insertText"));
  assert.ok(
    target.inputEvents.some(
      (event) => event.method === "Input.dispatchKeyEvent" && event.type === "keyDown" && event.modifiers === 2,
    ),
  );
  assert.ok(target.inputEvents.some((event) => event.type === "mouseWheel" && event.deltaY === 240));

  const query = await service.querySelector(tab.tabId, "#email");
  assert.equal(query.found, true);
  await service.clickSelector(tab.tabId, "#email");
  await service.fillSelector(tab.tabId, "#email", "person@example.test");
  assert.deepEqual(target.fills.at(-1), { selector: "#email", value: "person@example.test" });
  assert.equal(await service.getText(tab.tabId), "Welcome to Example\nSubmit");
  assert.equal(await service.getText(tab.tabId, "#email"), "Text for #email");

  const tabs = await service.listTabs();
  assert.ok(tabs.some((candidate) => candidate.tabId === tab.tabId));
  const claimed = await service.claimTab("target-1");
  assert.equal(claimed.ownership, "user-claimed");
});

test("SnapshotRegistry rejects stale elements after navigation and snapshot mismatch", async (t) => {
  const environment = await harness();
  t.after(() => environment.close());
  const { service, server } = environment;
  const tab = await service.createTab("https://example.test/start");
  const first = await service.snapshot(tab.tabId);
  assert.equal(first.elementCount, 3);

  server.navigateTarget(tab.tabId, "https://example.test/elsewhere");
  await settleEvents();
  await assert.rejects(service.clickElement(tab.tabId, 1), StaleReferenceError);

  const refreshed = await service.snapshot(tab.tabId);
  await assert.rejects(
    service.clickElement(tab.tabId, 1, { snapshotId: first.snapshotId }),
    StaleReferenceError,
  );
  assert.notEqual(refreshed.snapshotId, first.snapshotId);

  await service.closeTab(tab.tabId);
  assert.throws(
    () => service.snapshots.resolveElement(tab.tabId, tab.sessionId, 1, refreshed.snapshotId),
    StaleReferenceError,
  );
});

test("BrowserService policy denies dangerous schemes and configured hosts", async (t) => {
  const environment = await harness({ blockedHosts: ["blocked.test"] });
  t.after(() => environment.close());
  const { service } = environment;

  await assert.rejects(service.createTab("file:///C:/secret.txt"), PolicyDeniedError);
  await assert.rejects(service.createTab("javascript:alert(1)"), PolicyDeniedError);
  await assert.rejects(service.createTab("chrome://settings/passwords"), PolicyDeniedError);
  await assert.rejects(service.createTab("https://blocked.test/"), PolicyDeniedError);
  await assert.rejects(service.createTab("https://sub.blocked.test/"), PolicyDeniedError);

  const tab = await service.createTab("https://example.test/");
  await assert.rejects(service.goto(tab.tabId, "file:///C:/secret.txt"), PolicyDeniedError);
});

test("BrowserClient handles and locators work standalone and through trusted RPC", async (t) => {
  const standaloneEnvironment = await harness();
  t.after(() => standaloneEnvironment.close());
  const standalone = new BrowserClient({ service: standaloneEnvironment.service });
  const tab = await standalone.createTab("https://example.test/app");
  assert.equal(tab.ref.ownership, "agent-created");
  await tab.goto("https://example.test/app2");
  const snapshot = await tab.snapshot();
  assert.match(snapshot.tree, /button "Submit"/);
  const email = tab.locator("#email");
  assert.equal(await email.exists(), true);
  await email.click();
  await email.fill("client@example.test");
  assert.equal(await email.text(), "Text for #email");
  assert.deepEqual(standaloneEnvironment.server.target(tab.tabId).fills.at(-1), {
    selector: "#email",
    value: "client@example.test",
  });

  const rpcEnvironment = await harness();
  t.after(() => rpcEnvironment.close());
  const requests: unknown[] = [];
  const rpc: NodeReplUserApi["rpc"] = async (serviceName, request) => {
    assert.equal(serviceName, "browser");
    requests.push(request);
    return await rpcEnvironment.service.handleRequest(request);
  };
  const rpcClient = new BrowserClient({ rpc, setup: { sessionId: "rpc-session", turnId: "rpc-turn" } });
  const rpcTab = await rpcClient.createTab();
  assert.equal(rpcTab.ref.sessionId, "rpc-session");
  assert.equal(rpcTab.ref.url, "about:blank");
  await rpcTab.locator("#email").fill("rpc@example.test");
  assert.deepEqual(rpcEnvironment.server.target(rpcTab.tabId).fills.at(-1), {
    selector: "#email",
    value: "rpc@example.test",
  });
  assert.ok(requests.some((request) => (request as { type?: string }).type === "setup"));
  assert.ok(requests.some((request) => (request as { type?: string }).type === "execute"));

  const priorRepl = (globalThis as { nodeRepl?: NodeReplUserApi }).nodeRepl;
  (globalThis as { nodeRepl?: NodeReplUserApi }).nodeRepl = { rpc } as NodeReplUserApi;
  try {
    const trusted = BrowserClient.trusted();
    assert.equal(trusted.isTrustedReplMode, true);
  } finally {
    if (priorRepl) (globalThis as { nodeRepl?: NodeReplUserApi }).nodeRepl = priorRepl;
    else delete (globalThis as { nodeRepl?: NodeReplUserApi }).nodeRepl;
  }
});

test("TrustedServiceRequest setup/execute/turnEnded envelopes and cleanup work", async (t) => {
  const environment = await harness({ cleanupAgentCreatedTabsOnTurnEnd: true });
  t.after(() => environment.close());
  const { service, server } = environment;

  const setup = await service.handleRequest({ type: "setup", params: { sessionId: "rpc-session", turnId: "rpc-turn" } });
  assert.equal(setup.ok, true);
  const created = await service.handleRequest({
    type: "execute",
    method: "createTab",
    args: ["https://example.test/envelope"],
  });
  assert.equal(created.ok, true);
  const tab = (created as { value: { tabId: string } }).value;
  assert.ok(server.target(tab.tabId));

  const ended = await service.handleRequest({ type: "turnEnded", sessionId: "rpc-session", turnId: "rpc-turn", event: "turnEnded" });
  assert.equal(ended.ok, true);
  const cleanup = (ended as { value: { closedTabIds: string[] } }).value;
  assert.deepEqual(cleanup.closedTabIds, [tab.tabId]);
  assert.throws(() => server.target(tab.tabId), /Unknown mock target/);
});
