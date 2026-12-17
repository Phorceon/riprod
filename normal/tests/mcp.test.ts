import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { OpenCuaMcpServer, ReplKernel, TrustedServiceBridge } from "../dist/mcp/index.js";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

interface HarnessOptions {
  bannerCode?: string;
  withSky?: boolean;
  skyHandle?: (request: any, meta?: any) => Promise<unknown>;
}

function createHarness(options: HarnessOptions = {}) {
  const bridge = new TrustedServiceBridge();
  const skyCalls: any[] = [];
  if (options.withSky !== false) {
    bridge.register({
      name: "sky",
      calls: skyCalls,
      async handle(request: any, meta?: any) {
        skyCalls.push({ request, meta });
        if (options.skyHandle) {
          return options.skyHandle(request, meta);
        }
        if (request.type === "execute" && request.method === "list_windows") {
          return [{ id: 7, app: "C:\\Apps\\demo.exe", title: "Demo" }];
        }
        if (request.type === "execute" && request.method === "get_window_state") {
          return {
            window: { id: 7, app: "C:\\Apps\\demo.exe", title: "Demo" },
            screenshots: [{ id: "shot-1", bytes: PNG_BYTES, mimeType: "image/png", width: 2, height: 2 }],
            accessibility: { tree: "window [7] Demo" },
            snapshotRevision: 3,
            capturedAt: 123,
          };
        }
        if (request.type === "execute" && request.method === "desktop_get_screenshot") {
          return { id: "desktop-1", bytes: JPEG_BYTES, mimeType: "image/jpeg", width: 3, height: 2 };
        }
        if (request.type === "execute") {
          return { method: request.method, args: request.args };
        }
        return {};
      },
    } as any);
  }
  const kernel = new ReplKernel({ bridge, bannerCode: options.bannerCode });
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const server = new OpenCuaMcpServer({ kernel, bridge, input, output, errorOutput });
  server.start();

  let nextId = 0;
  let buffer = "";
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  output.on("data", (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error) {
          waiter.reject(new Error(message.error.message));
        } else {
          waiter.resolve(message.result);
        }
      }
    }
  });

  function request(method: string, params?: unknown): Promise<any> {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    return request("tools/call", { name, arguments: args });
  }

  function close(): void {
    server.close();
    input.end();
    output.end();
    errorOutput.end();
  }

  return { bridge, kernel, server, skyCalls, request, callTool, close };
}

test("MCP initialize negotiates 2025-06-18 and lists exact core plus CUA tools", async () => {
  const h = createHarness();
  try {
    const initialized = await h.request("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(initialized.protocolVersion, "2025-06-18");
    assert.deepEqual(initialized.serverInfo, { name: "open-cua", version: "1.0.0" });
    assert.equal(initialized.capabilities.tools.listChanged, true);
    assert.equal(typeof initialized.instructions, "string");

    const listed = await h.request("tools/list");
    const tools = new Map<string, any>(listed.tools.map((tool: any) => [tool.name, tool]));
    for (const name of ["js", "js_add_node_module_dir", "js_reset", "turn_ended", "cua_observe", "cua_act", "cua_list_windows", "cua_window_state", "cua_desktop_screenshot", "cua_action"]) {
      assert.ok(tools.has(name), `${name} is exposed`);
    }

    const js = tools.get("js");
    assert.deepEqual(js.inputSchema.required, ["code"]);
    assert.equal(js.inputSchema.additionalProperties, false);
    assert.equal(js.inputSchema.properties.code.type, "string");
    assert.equal(js.inputSchema.properties.timeout_ms.type, "integer");
    assert.equal(js.inputSchema.properties.timeout_ms.minimum, 1);
    assert.equal(js.inputSchema.properties.title.minLength, 1);
    assert.equal(js.inputSchema.properties.title.maxLength, 80);

    const addDir = tools.get("js_add_node_module_dir");
    assert.deepEqual(addDir.inputSchema.required, ["path"]);
    assert.equal(addDir.inputSchema.additionalProperties, false);
    assert.deepEqual(addDir.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });

    const reset = tools.get("js_reset");
    assert.equal(reset.inputSchema.additionalProperties, false);
    assert.deepEqual(reset.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });

    const turnEnded = tools.get("turn_ended");
    assert.deepEqual(turnEnded.inputSchema.required, ["hook_event_name", "session_id", "turn_id"]);
    assert.equal(turnEnded.inputSchema.additionalProperties, false);
    assert.equal(turnEnded.annotations.idempotentHint, true);
    assert.deepEqual(turnEnded._meta, { ui: { visibility: [] } });

    for (const name of ["cua_list_windows", "cua_window_state", "cua_desktop_screenshot"]) {
      assert.equal(tools.get(name).inputSchema.type, "object");
      assert.equal(tools.get(name).inputSchema.additionalProperties, false);
    }
  } finally {
    h.close();
  }
});

test("js persists cells, permits redeclaration, supports top-level await, and captures console/write output", async () => {
  const h = createHarness();
  try {
    let result = await h.callTool("js", { code: "const a = 1; let b = 2; var c = 3; async function plus() { return a + b + c }; await plus()" });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "6");

    result = await h.callTool("js", { code: "const a = 10; a + b + c" });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "15");

    result = await h.callTool("js", {
      code: "nodeRepl.write('A1', 'a'); nodeRepl.write('A2', 'a'); nodeRepl.write('B1', 'b'); nodeRepl.write('D'); console.log('C', { n: 1 })",
    });
    assert.equal(result.isError, false);
    assert.deepEqual(result.content.map((entry: any) => entry.text), ["A1A2", "B1", "DC { n: 1 }"]);
  } finally {
    h.close();
  }
});

test("nodeRepl is frozen and non-configurable, process is unavailable, and eval is blocked", async () => {
  const h = createHarness();
  try {
    let result = await h.callTool("js", {
      code: "Object.isFrozen(nodeRepl) && Object.getOwnPropertyDescriptor(globalThis, 'nodeRepl').configurable === false",
    });
    assert.equal(result.content[0].text, "true");

    result = await h.callTool("js", { code: "typeof process" });
    assert.equal(result.content[0].text, "undefined");

    result = await h.callTool("js", { code: "eval('1 + 1')" });
    assert.equal(result.isError, true);
    assert.match(result.content.at(-1).text, /Code generation from strings disallowed/);

    result = await h.callTool("js", { code: "await importModule('process')" });
    assert.equal(result.isError, true);
    assert.match(result.content.at(-1).text, /not allowed/);

    result = await h.callTool("js", { code: "import fs from 'node:fs'" });
    assert.equal(result.isError, true);
    assert.match(result.content.at(-1).text, /Static import statements are not supported/);
  } finally {
    h.close();
  }
});

test("nodeRepl.emitImage maps PNG/JPEG bytes and data URLs to MCP image content", async () => {
  const h = createHarness();
  try {
    const pngBase64 = Buffer.from(PNG_BYTES).toString("base64");
    const jpegBase64 = Buffer.from(JPEG_BYTES).toString("base64");
    const code = `
      await nodeRepl.emitImage(new Uint8Array([${PNG_BYTES.join(",")}]));
      await nodeRepl.emitImage('data:image/jpeg;base64,${jpegBase64}', 'low');
    `;
    const result = await h.callTool("js", { code });
    assert.equal(result.isError, false);
    const images = result.content.filter((entry: any) => entry.type === "image");
    assert.equal(images.length, 2);
    assert.equal(images[0].data, pngBase64);
    assert.equal(images[0].mimeType, "image/png");
    assert.equal(images[1].data, jpegBase64);
    assert.equal(images[1].mimeType, "image/jpeg");
    assert.equal(images[1]._meta["codex/imageDetail"], "low");
  } finally {
    h.close();
  }
});

test("js_add_node_module_dir returns true then false and survives js_reset", async () => {
  const h = createHarness();
  try {
    const dir = process.cwd();
    let result = await h.callTool("js_add_node_module_dir", { path: dir });
    assert.equal(result.content[0].text, "true");
    result = await h.callTool("js_add_node_module_dir", { path: dir });
    assert.equal(result.content[0].text, "false");
    result = await h.callTool("js_reset");
    assert.equal(result.content[0].text, "js kernel reset");
    result = await h.callTool("js_add_node_module_dir", { path: dir });
    assert.equal(result.content[0].text, "false");
  } finally {
    h.close();
  }
});

test("js_reset clears bindings and re-runs the startup banner", async () => {
  const h = createHarness({ bannerCode: "globalThis.bannerValue = 42" });
  try {
    let result = await h.callTool("js", { code: "bannerValue" });
    assert.equal(result.content[0].text, "42");
    await h.callTool("js", { code: "const temporary = 1" });
    result = await h.callTool("js_reset");
    assert.equal(result.content[0].text, "js kernel reset");
    result = await h.callTool("js", { code: "typeof temporary" });
    assert.equal(result.content[0].text, "undefined");
    result = await h.callTool("js", { code: "bannerValue" });
    assert.equal(result.content[0].text, "42");
  } finally {
    h.close();
  }
});

test("execution timeout returns isError, resets the kernel, and the next cell starts clean", async () => {
  const h = createHarness();
  try {
    await h.callTool("js", { code: "const beforeTimeout = 9" });
    const timedOut = await h.callTool("js", { code: "await new Promise(() => {})", timeout_ms: 25 });
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.content.at(-1).text, /Execution timed out after 25ms/);
    assert.equal(timedOut._meta["codex/telemetry.error_code"], "execution_timeout");

    const next = await h.callTool("js", { code: "typeof beforeTimeout" });
    assert.equal(next.isError, false);
    assert.equal(next.content[0].text, "undefined");
  } finally {
    h.close();
  }
});

test("turn_ended is idempotent and propagates once to trusted services", async () => {
  const h = createHarness();
  try {
    const args = { hook_event_name: "Stop", session_id: "s1", turn_id: "t1" };
    const first = await h.callTool("turn_ended", args);
    const second = await h.callTool("turn_ended", args);
    assert.equal(first.isError, false);
    assert.equal(first.content[0].text, "{}");
    assert.equal(second.content[0].text, "{}");
    const turnEvents = h.skyCalls.filter((call) => call.request.type === "turnEnded");
    assert.equal(turnEvents.length, 1);
    assert.equal(turnEvents[0].request.sessionId, "s1");
    assert.equal(turnEvents[0].request.turnId, "t1");
    assert.equal(turnEvents[0].request.event, "Stop");
  } finally {
    h.close();
  }
});

test("nodeRepl.rpc reaches trusted sky service with structured success and error responses", async () => {
  const h = createHarness();
  try {
    let result = await h.callTool("js", {
      code: "(await nodeRepl.rpc('sky', { type: 'execute', method: 'list_windows', args: [] })).value[0].id",
    });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "7");

    result = await h.callTool("js", {
      code: "await nodeRepl.rpc('missing', { type: 'execute', method: 'x', args: [] })",
    });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text.includes("UNKNOWN_SERVICE"), true);
  } finally {
    h.close();
  }
});

test("direct CUA MCP tools call the trusted sky service and return text plus image content", async () => {
  const h = createHarness();
  try {
    const windows = await h.callTool("cua_list_windows");
    assert.equal(windows.isError, false);
    assert.match(windows.content[0].text, /Demo/);

    const state = await h.callTool("cua_window_state", { window_id: 7, app: "C:\\Apps\\demo.exe", include_screenshot: true, include_text: true });
    assert.equal(state.isError, false);
    assert.equal(state.content[0].type, "text");
    assert.match(state.content[0].text, /snapshotRevision/);
    const stateImage = state.content.find((entry: any) => entry.type === "image");
    assert.equal(stateImage.mimeType, "image/png");
    assert.equal(stateImage.data, Buffer.from(PNG_BYTES).toString("base64"));

    const desktop = await h.callTool("cua_desktop_screenshot");
    assert.equal(desktop.isError, false);
    const desktopImage = desktop.content.find((entry: any) => entry.type === "image");
    assert.equal(desktopImage.mimeType, "image/jpeg");
    assert.equal(desktopImage.data, Buffer.from(JPEG_BYTES).toString("base64"));

    const action = await h.callTool("cua_action", { method: "click", params: { x: 1, y: 2 } });
    assert.equal(action.isError, false);
    assert.match(action.content[0].text, /click/);
    const clickCall = h.skyCalls.find((call) => call.request.method === "click");
    assert.deepEqual(clickCall.request.args, [{ x: 1, y: 2 }]);
  } finally {
    h.close();
  }
});

test("tool argument validation rejects unknown properties and invalid values", async () => {
  const h = createHarness();
  try {
    await assert.rejects(
      h.callTool("js", { code: "1", extra: true }),
      /Unexpected argument: extra/,
    );
    await assert.rejects(
      h.callTool("js", { code: "1", timeout_ms: 0 }),
      /timeout_ms/,
    );
    await assert.rejects(
      h.callTool("turn_ended", { hook_event_name: "", session_id: "s", turn_id: "t" }),
      /hook_event_name/,
    );
  } finally {
    h.close();
  }
});

test("destructuring, semicolonless final expressions, and function hoisting persist cleanly", async () => {
  const h = createHarness();
  try {
    let result = await h.callTool("js", {
      code: "const {a: x, b = 2, c: {d}, ...rest} = {a: 1, c: {d: 3}, z: 4}\nx + b + d + rest.z",
    });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "10");

    result = await h.callTool("js", { code: "function hoisted() { return x + 5 }\nhoisted()" });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, "6");
  } finally {
    h.close();
  }
});

test("kernel exposes frozen env and per-cell request metadata", async () => {
  const kernel = new ReplKernel({
    env: { OPEN_CUA_ONE: "1", CUA_TWO: "2", LANG: "en", TZ: "UTC", SECRET: "hidden", EXTRA_KEY: "yes" },
    extraEnvKeys: ["EXTRA_KEY"],
  });
  const result = await kernel.execute(
    "Object.isFrozen(nodeRepl.env) && nodeRepl.env.OPEN_CUA_ONE === '1' && nodeRepl.env.CUA_TWO === '2' && nodeRepl.env.EXTRA_KEY === 'yes' && nodeRepl.env.SECRET === undefined && nodeRepl.requestMeta.session_id",
    { meta: { session_id: "session-meta" } },
  );
  assert.equal(result.isError, false);
  assert.equal(result.value, "session-meta");
});

test("emitImage accepts an existing local image file path", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "open-cua-image-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const imagePath = path.join(tempDir, "pixel.png");
  fs.writeFileSync(imagePath, PNG_BYTES);
  const kernel = new ReplKernel();
  const result = await kernel.execute(`await nodeRepl.emitImage(${JSON.stringify(imagePath)})`);
  assert.equal(result.isError, false);
  assert.equal(result.outputs[0].type, "image");
  assert.equal(result.outputs[0].mimeType, "image/png");
  assert.deepEqual([...(result.outputs[0].bytes ?? new Uint8Array())], [...PNG_BYTES]);
});

test("reset refreshes the controlled module cache while preserving module directories", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "open-cua-module-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const moduleDir = path.join(tempDir, "node_modules");
  const packageDir = path.join(moduleDir, "cache-probe");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "cache-probe", type: "module", main: "index.js" }));
  const modulePath = path.join(packageDir, "index.js");
  fs.writeFileSync(modulePath, "export const value = 1");

  const kernel = new ReplKernel();
  assert.equal(kernel.addModuleDir(moduleDir), true);
  let result = await kernel.execute("(await importModule('cache-probe')).value");
  assert.equal(result.value, 1);

  fs.writeFileSync(modulePath, "export const value = 2");
  result = await kernel.execute("(await importModule('cache-probe')).value");
  assert.equal(result.value, 1);
  await kernel.reset();
  result = await kernel.execute("(await importModule('cache-probe')).value");
  assert.equal(result.value, 2);
});

test("trusted bridge validates envelopes and returns structured service errors", async () => {
  const bridge = new TrustedServiceBridge();
  const unknownService = await bridge.rpc("missing", { type: "execute", method: "x", args: [] });
  if (unknownService.ok) {
    assert.fail("missing services must not succeed");
  }
  assert.equal(unknownService.error.code, "UNKNOWN_SERVICE");
  const invalidRequest = await bridge.rpc("missing", { type: "execute", method: "x" });
  if (invalidRequest.ok) {
    assert.fail("invalid requests must not succeed");
  }
  assert.equal(invalidRequest.error.code, "INVALID_TRUSTED_REQUEST");

  const coded = new Error("denied") as Error & { code: string; retryable: boolean };
  coded.code = "POLICY_DENIED";
  coded.retryable = false;
  bridge.register({
    name: "mock",
    async handle() {
      throw coded;
    },
  });
  const response = await bridge.rpc("mock", { type: "execute", method: "x", args: [] });
  if (response.ok) {
    assert.fail("coded service failures must not succeed");
  }
  assert.equal(response.error.code, "POLICY_DENIED");
});

test("cua_observe and cua_act run 1-turn observe+act batches with normalized coords and type_human", async () => {
  const h = createHarness();
  try {
    const obs = await h.callTool("cua_observe", { window: "Demo" });
    assert.equal(obs.isError, false);
    assert.equal(obs.content[1].type, "image");
    assert.ok(obs.content[0].text.includes("0..1000 normalized"));

    const acted = await h.callTool("cua_act", {
      window: "Demo",
      settle_ms: 0,
      actions: [
        { op: "click", x: 500, y: 500 },
        { op: "type_human", text: "hi there", wpm: 200, typo_rate: 0 },
      ],
    });
    assert.equal(acted.isError, false);
    assert.equal(acted.content[1].type, "image");
    assert.ok(h.skyCalls.some((c: any) => c.request.method === "click"));
    assert.ok(h.skyCalls.some((c: any) => c.request.method === "press_key" && c.request.args[0]?.key === "Space"));
    assert.ok(h.skyCalls.filter((c: any) => c.request.method === "type_text").length >= 7);
  } finally {
    h.close();
  }
});
