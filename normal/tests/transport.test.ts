import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import {
  HelperTransport,
  NativePipeClient,
  NativePipeServer,
  PipeFrameParser,
  PolicyEngine,
  encodePipeFrame,
  type ITransport,
} from "../dist/transport/index.js";
import { PhysicalEscapeInterruptError } from "../dist/shared/protocol.js";

const MOCK_HELPER_SOURCE = String.raw`
import { createInterface } from "node:readline";
const mode = process.env.MOCK_MODE || "echo";
let requestCount = 0;
function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
console.error("helper-ready:" + process.pid);
send({ event: "ready", payload: { pid: process.pid }, timestamp: Date.now() });
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "close") {
    send({ id: message.id, ok: true, result: { closed: true } });
    setTimeout(() => process.exit(0), 5);
    return;
  }
  if (message.method === "end_turn") {
    send({ event: "end_turn", payload: { meta: message.meta ?? null }, timestamp: Date.now() });
    send({ id: message.id, ok: true, result: { ended: true } });
    return;
  }
  requestCount += 1;
  if (mode === "exit130") {
    setTimeout(() => process.exit(130), 10);
    return;
  }
  if (mode === "interrupt-event") {
    send({ event: "interrupt", payload: { reason: "escape" }, timestamp: Date.now() });
    return;
  }
  if (mode === "hold-first" && message.method === "hang") {
    return;
  }
  if (mode === "hold") {
    return;
  }
  send({ event: "received", payload: { method: message.method, ordinal: requestCount }, timestamp: Date.now() });
  if (mode === "approval" && !message.meta?.["x-open-cua-approved-app"]) {
    send({
      id: message.id,
      ok: false,
      approvalRequest: {
        app: "contoso-app",
        displayName: "Contoso App",
        riskLevel: "medium",
        allowPersistentApproval: true,
        action: message.method,
        actionDigest: "test-digest"
      }
    });
    return;
  }
  const delay = mode === "slow" ? 80 : 0;
  setTimeout(() => {
    send({
      id: message.id,
      ok: true,
      result: { method: message.method, params: message.params, meta: message.meta ?? null, pid: process.pid, requestCount }
    });
  }, delay);
});
`;

interface HelperFixture {
  directory: string;
  scriptPath: string;
  cacheDir: string;
  cleanup: () => Promise<void>;
}

async function createHelperFixture(): Promise<HelperFixture> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "open-cua-transport-test-"));
  const scriptPath = path.join(directory, "mock-helper.mjs");
  const cacheDir = path.join(directory, "interrupt-cache");
  await fs.writeFile(scriptPath, MOCK_HELPER_SOURCE, "utf8");
  return {
    directory,
    scriptPath,
    cacheDir,
    cleanup: () => fs.rm(directory, { recursive: true, force: true }),
  };
}

function helperOptions(fixture: HelperFixture, mode: string, extra: Record<string, unknown> = {}) {
  return {
    helperPath: process.execPath,
    args: [fixture.scriptPath],
    env: { MOCK_MODE: mode },
    interruptCacheDir: fixture.cacheDir,
    passParentPid: false,
    ...extra,
  } as ConstructorParameters<typeof HelperTransport>[0];
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test("HelperTransport performs normal requests, forwards events, and echoes metadata", async () => {
  const fixture = await createHelperFixture();
  const events: string[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "echo"),
    onEvent: (event) => events.push(event.event),
  });
  try {
    const result = await transport.request("list_apps", { filter: "all" }, { session_id: "s1", turn_id: "t1" }) as {
      method: string;
      params: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    assert.equal(result.method, "list_apps");
    assert.deepEqual(result.params, { filter: "all" });
    assert.equal(result.meta.session_id, "s1");
    assert.ok(events.includes("ready"));
    assert.ok(events.includes("received"));
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport serializes concurrent requests in strict single-flight order", async () => {
  const fixture = await createHelperFixture();
  const received: number[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "echo"),
    onEvent: (event) => {
      if (event.event === "received") {
        received.push(Number(event.payload?.ordinal));
      }
    },
  });
  try {
    const [first, second] = await Promise.all([
      transport.request("first", {}, { session_id: "s", turn_id: "t" }),
      transport.request("second", {}, { session_id: "s", turn_id: "t" }),
    ]);
    assert.equal((first as { method: string }).method, "first");
    assert.equal((second as { method: string }).method, "second");
    assert.deepEqual(received, [1, 2]);
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport kills a timed-out helper by default and respawns it", async () => {
  const fixture = await createHelperFixture();
  const stderrLines: string[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "hold-first", { defaultTimeoutMs: 150 }),
    onStderr: (line) => stderrLines.push(line),
  });
  try {
    await assert.rejects(transport.request("hang"), /timed out/);
    const result = await transport.request("after_restart") as { requestCount: number };
    assert.equal(result.requestCount, 1);
    assert.equal(stderrLines.filter((line) => line.startsWith("helper-ready:")).length, 2);
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport preserves a timed-out helper when preserveHelperOnTimeout is enabled", async () => {
  const fixture = await createHelperFixture();
  const stderrLines: string[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "hold-first", { defaultTimeoutMs: 60, preserveHelperOnTimeout: true }),
    onStderr: (line) => stderrLines.push(line),
  });
  try {
    await assert.rejects(transport.request("hang"), /timed out/);
    const result = await transport.request("same_process") as { requestCount: number };
    assert.equal(result.requestCount, 2);
    assert.equal(stderrLines.filter((line) => line.startsWith("helper-ready:")).length, 1);
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport completes the approval round-trip and retries with approval metadata", async () => {
  const fixture = await createHelperFixture();
  const seenApps: string[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "approval"),
    elicitationHandler: async (approval) => {
      seenApps.push(approval.app);
      return { approved: true, persist: "session" };
    },
  });
  try {
    const result = await transport.request("launch_app", { app: "contoso-app" }, { session_id: "s", turn_id: "t" }) as {
      meta: Record<string, unknown>;
    };
    assert.deepEqual(seenApps, ["contoso-app"]);
    assert.equal(result.meta["x-open-cua-approved-app"], "contoso-app");
    assert.equal(result.meta["x-open-cua-approval-persist"], "session");
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport sends end_turn automatically when the active turn changes", async () => {
  const fixture = await createHelperFixture();
  const events: string[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "echo"),
    onEvent: (event) => events.push(event.event),
  });
  try {
    await transport.request("one", {}, { session_id: "s", turn_id: "turn-a" });
    await transport.request("two", {}, { session_id: "s", turn_id: "turn-b" });
    assert.equal(events.filter((event) => event === "end_turn").length, 1);
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport turns exit code 130 into a durable physical-escape interruption", async () => {
  const fixture = await createHelperFixture();
  const transport = new HelperTransport(helperOptions(fixture, "exit130"));
  try {
    await assert.rejects(
      transport.request("click", {}, { session_id: "safe-session", turn_id: "safe-turn" }),
      (error: unknown) => error instanceof PhysicalEscapeInterruptError,
    );
    const marker = path.join(fixture.cacheDir, "safe-session", "safe-turn");
    await waitForFile(marker);
    await assert.rejects(
      transport.request("click_again", {}, { session_id: "safe-session", turn_id: "safe-turn" }),
      (error: unknown) => error instanceof PhysicalEscapeInterruptError,
    );
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

test("HelperTransport treats an interrupt event as a physical-escape interruption", async () => {
  const fixture = await createHelperFixture();
  const events: string[] = [];
  const transport = new HelperTransport({
    ...helperOptions(fixture, "interrupt-event"),
    onEvent: (event) => events.push(event.event),
  });
  try {
    await assert.rejects(
      transport.request("type", {}, { session_id: "event-session", turn_id: "event-turn" }),
      (error: unknown) => error instanceof PhysicalEscapeInterruptError,
    );
    assert.ok(events.includes("interrupt"));
    await waitForFile(path.join(fixture.cacheDir, "event-session", "event-turn"));
  } finally {
    await transport.close();
    await fixture.cleanup();
  }
});

class EchoTransport implements ITransport {
  closed = false;
  async request(method: string, params: Record<string, unknown> = {}, meta?: Record<string, unknown>): Promise<unknown> {
    return { method, params, meta: meta ?? null };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function testPipePath(): string {
  return `\\\\.\\pipe\\open-cua-test-${randomUUID()}`;
}

async function connectRawPipe(pipePath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
  });
}

async function readFrames(socket: net.Socket, minimum: number, timeoutMs = 2_000): Promise<unknown[]> {
  const parser = new PipeFrameParser();
  const messages: unknown[] = [];
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (messages.length >= minimum) {
        clearInterval(timer);
        socket.off("data", onData);
        resolve(messages);
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        socket.off("data", onData);
        reject(new Error("Timed out waiting for pipe frames"));
      }
    }, 5);
    const onData = (chunk: Buffer) => messages.push(...parser.push(chunk));
    socket.on("data", onData);
  });
}

test("NativePipeServer and framing handle split and coalesced frames plus ping and request", async () => {
  const pipePath = testPipePath();
  const transport = new EchoTransport();
  const server = new NativePipeServer({ pipePath, transport });
  await server.listen();
  const socket = await connectRawPipe(pipePath);
  try {
    const ping = encodePipeFrame({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
    socket.write(ping.subarray(0, 3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.write(ping.subarray(3));

    const requestA = encodePipeFrame({
      jsonrpc: "2.0",
      id: 2,
      method: "request",
      params: { method: "list_apps", params: { a: 1 }, codexTurnMetadata: { session_id: "s", turn_id: "t" } },
    });
    const requestB = encodePipeFrame({ jsonrpc: "2.0", id: 3, method: "ping", params: {} });
    socket.write(Buffer.concat([requestA, requestB]));

    const frames = await readFrames(socket, 3) as Array<{ id: number; result: { pong?: boolean; method?: string } }>;
    assert.equal(frames.find((frame) => frame.id === 1)?.result.pong, true);
    assert.equal(frames.find((frame) => frame.id === 2)?.result.method, "list_apps");
    assert.equal(frames.find((frame) => frame.id === 3)?.result.pong, true);
  } finally {
    socket.destroy();
    await server.dispose();
  }
});

test("NativePipeServer destroys sockets that send oversize frames", async () => {
  const pipePath = testPipePath();
  const server = new NativePipeServer({ pipePath, transport: new EchoTransport() });
  await server.listen();
  const socket = await connectRawPipe(pipePath);
  try {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(64 * 1024 * 1024 + 1, 0);
    const closed = new Promise<boolean>((resolve) => socket.once("close", () => resolve(true)));
    socket.write(header);
    assert.equal(await closed, true);
  } finally {
    await server.dispose();
  }
});

test("NativePipeClient relays server approval requests while suspending request timers", async () => {
  const fixture = await createHelperFixture();
  const pipePath = testPipePath();
  const server = new NativePipeServer({
    pipePath,
    helper: helperOptions(fixture, "approval"),
  });
  await server.listen();
  const client = new NativePipeClient({
    pipePath,
    defaultTimeoutMs: 300,
    elicitationHandler: async (approval) => {
      assert.equal(approval.app, "contoso-app");
      await new Promise((resolve) => setTimeout(resolve, 450));
      return { approved: true, persist: "session" };
    },
  });
  try {
    const result = await client.request("launch_app", { app: "contoso-app" }, { session_id: "pipe-s", turn_id: "pipe-t" }) as {
      meta: Record<string, unknown>;
    };
    assert.equal(result.meta["x-open-cua-approved-app"], "contoso-app");
  } finally {
    await client.close();
    await server.dispose();
    await fixture.cleanup();
  }
});

test("NativePipeClient rejects pending requests when the connection closes", async () => {
  const pipePath = testPipePath();
  const transport = new EchoTransport();
  transport.request = () => new Promise(() => undefined);
  const server = new NativePipeServer({ pipePath, transport });
  await server.listen();
  const client = new NativePipeClient({ pipePath, defaultTimeoutMs: 5_000 });
  await client.connect();
  const pending = client.request("never_finishes");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await server.dispose();
  await assert.rejects(pending, /closed|disposed/i);
  await client.close();
});

test("PolicyEngine denies sensitive processes and URL surfaces", () => {
  const engine = new PolicyEngine({ persistentStorePath: path.join(os.tmpdir(), `policy-${randomUUID()}.json`) });
  const processDecision = engine.evaluate({
    surface: "computer",
    method: "launch_app",
    params: {},
    app: "1Password.exe",
  });
  assert.equal(processDecision.kind, "deny");
  const urlDecision = engine.evaluate({
    surface: "browser",
    method: "navigate",
    params: {},
    url: "file:///C:/secret.txt",
  });
  assert.equal(urlDecision.kind, "deny");
});

test("PolicyEngine makes high-risk actions non-persistent confirmations", () => {
  const engine = new PolicyEngine({ persistentStorePath: path.join(os.tmpdir(), `policy-${randomUUID()}.json`) });
  const input = {
    surface: "computer" as const,
    method: "click",
    params: { label: "Pay now and place order" },
    sessionId: "s",
  };
  const first = engine.evaluate(input);
  assert.equal(first.kind, "confirm");
  if (first.kind === "confirm") {
    assert.equal(first.riskLevel, "high");
    assert.equal(first.allowPersistentApproval, false);
  }
  engine.recordApproval(input, "persistent");
  const second = engine.evaluate(input);
  assert.equal(second.kind, "confirm");
});

test("PolicyEngine supports deterministic digests and session/persistent approvals", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "open-cua-policy-test-"));
  const storePath = path.join(directory, "approvals.json");
  try {
    const inputA = {
      surface: "computer" as const,
      method: "click",
      params: { x: 1, nested: { b: 2, a: 1 } },
      app: "notepad.exe",
      sessionId: "session-a",
    };
    const inputB = {
      ...inputA,
      params: { nested: { a: 1, b: 2 }, x: 1 },
    };
    const engine = new PolicyEngine({ persistentStorePath: storePath });
    assert.equal(engine.actionDigest(inputA), engine.actionDigest(inputB));

    const sessionDigest = engine.actionDigest(inputA);
    engine.recordApproval(inputA, "session");
    assert.equal(engine.evaluate(inputA).kind, "allow");
    engine.revokeApproval(sessionDigest, "session");
    assert.equal(engine.evaluate(inputA).kind, "confirm");

    engine.recordApproval(inputA, "persistent");
    const reloaded = new PolicyEngine({ persistentStorePath: storePath });
    const decision = reloaded.evaluate(inputA);
    assert.equal(decision.kind, "allow");
    if (decision.kind === "allow") {
      assert.equal(decision.source, "persistent");
    }
    assert.equal(reloaded.listApprovals("persistent").length, 1);
    assert.equal(reloaded.revokeApproval(sessionDigest, "persistent"), true);
    assert.equal(reloaded.evaluate(inputA).kind, "confirm");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
