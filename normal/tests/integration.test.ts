import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  HelperTransport,
  NativePipeClient,
  NativePipeServer,
  PolicyDeniedError,
  PolicyEngine,
  WindowsComputerUseClient,
  WindowsDesktopClient,
  createOpenCuaRuntime,
  helperPath,
} from "../dist/index.js";

const HELPER_EXE = helperPath();

function createMcpRpcHarness(input: PassThrough, output: PassThrough) {
  let nextId = 0;
  let buffer = "";
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message));
        } else {
          waiter.resolve(msg.result);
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

  function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    return request("tools/call", { name, arguments: args });
  }

  return { request, callTool };
}

test("E2E read-only: HelperTransport + WindowsComputerUseClient + PolicyEngine against real open-cua-helper.exe", async (t) => {
  assert.equal(existsSync(HELPER_EXE), true, `Expected native helper at ${HELPER_EXE}`);
  const tempRoot = await mkdtemp(join(tmpdir(), "open-cua-e2e-policy-"));
  const transport = new HelperTransport({
    helperPath: HELPER_EXE,
    args: ["--no-overlay"],
  });
  const policyEngine = new PolicyEngine({
    persistentStorePath: join(tempRoot, "approvals.json"),
  });
  const client = new WindowsComputerUseClient(transport, { policyEngine });

  t.after(async () => {
    await client.close().catch(() => undefined);
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  const diag = await client.diagnostic_state();
  assert.equal(diag.escapeHookInstalled, true);
  assert.equal(typeof diag.dpiAwareness, "string");

  const apps = await client.list_apps();
  assert.ok(Array.isArray(apps));
  assert.ok(apps.length > 0, "Expected installed Windows apps");

  const windows = await client.list_windows();
  assert.ok(Array.isArray(windows));

  // Verify PolicyEngine denies sensitive credential managers BEFORE any input hits the helper.
  await assert.rejects(
    client.press_key({
      window: { app: "1Password.exe", id: 999999, processName: "1password.exe" },
      key: "Return",
    }),
    PolicyDeniedError,
  );

  if (windows.length > 0) {
    const state = await client.get_window_state({
      window: windows[0],
      include_screenshot: true,
      include_text: true,
    });
    assert.equal(state.window.id, windows[0].id);
    assert.ok(state.snapshotRevision >= 1);
    assert.ok(state.screenshots.length >= 1);
    assert.ok(state.screenshots[0].url.startsWith("data:image/jpeg;base64,"));
    assert.ok(state.accessibility !== null);
    assert.equal(typeof state.accessibility.tree, "string");
  }

  await client.end_turn({ session_id: "e2e-session", turn_id: "e2e-turn-1" });
});

test("E2E read-only: WindowsDesktopClient captures real JPEG screenshot to temp and cleans up on close", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "open-cua-e2e-desktop-"));
  const transport = new HelperTransport({
    helperPath: HELPER_EXE,
    args: ["--no-overlay"],
  });
  const desktop = new WindowsDesktopClient(transport, {
    writeScreenshotsToTemp: true,
    tempRoot,
  });

  t.after(async () => {
    await desktop.close().catch(() => undefined);
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  const shot = await desktop.get_screenshot();
  assert.ok(shot.width > 0 && shot.height > 0);
  assert.ok(shot.bytes instanceof Uint8Array);
  assert.equal(shot.bytes[0], 0xff);
  assert.equal(shot.bytes[1], 0xd8);
  assert.equal(shot.bytes[2], 0xff);
  assert.ok(shot.filepath);
  assert.equal(existsSync(shot.filepath), true);
  const sessionDir = dirname(shot.filepath);

  await desktop.close();
  assert.equal(existsSync(sessionDir), false, "Expected desktop screenshot temp directory to be removed on close");
});

test("E2E read-only: NativePipeServer + NativePipeClient proxy real open-cua-helper.exe over Windows named pipe", async (t) => {
  const pipePath = `\\\\.\\pipe\\open-cua-e2e-${randomUUID()}`;
  const server = new NativePipeServer({
    pipePath,
    transportFactory: () =>
      new HelperTransport({
        helperPath: HELPER_EXE,
        args: ["--no-overlay"],
      }),
  });
  await server.listen();
  const client = new NativePipeClient({ pipePath });

  t.after(async () => {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  });

  const pong = (await client.ping()) as { pong?: boolean; ok?: boolean };
  assert.ok(pong.pong === true || pong.ok === true);

  const diag = (await client.request("diagnostic_state", {})) as { escapeHookInstalled: boolean };
  assert.equal(diag.escapeHookInstalled, true);

  const windows = (await client.request("list_windows", {})) as unknown[];
  assert.ok(Array.isArray(windows));
});

test("E2E read-only: createOpenCuaRuntime + OpenCuaMcpServer execute live tools and preloaded cua REPL cells", async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const tempRoot = await mkdtemp(join(tmpdir(), "open-cua-e2e-runtime-"));

  const runtime = createOpenCuaRuntime({
    surfaces: ["computer"],
    helperPath: HELPER_EXE,
    noOverlay: true,
    policyOptions: { persistentStorePath: join(tempRoot, "approvals.json") },
    mcpInput: input,
    mcpOutput: output,
    mcpErrorOutput: errorOutput,
  });
  runtime.mcpServer.start();
  const rpc = createMcpRpcHarness(input, output);

  t.after(async () => {
    await runtime.close().catch(() => undefined);
    input.end();
    output.end();
    errorOutput.end();
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  const init = await rpc.request("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.protocolVersion, "2025-06-18");

  const listed = await rpc.request("tools/list");
  const toolNames = listed.tools.map((tool: { name: string }) => tool.name);
  assert.ok(toolNames.includes("js"));
  assert.ok(toolNames.includes("cua_list_windows"));
  assert.ok(toolNames.includes("cua_desktop_screenshot"));

  const windowsTool = await rpc.callTool("cua_list_windows");
  assert.equal(windowsTool.isError, false);

  const screenshotTool = await rpc.callTool("cua_desktop_screenshot");
  assert.equal(screenshotTool.isError, false);
  const imageItem = screenshotTool.content.find((entry: { type: string }) => entry.type === "image");
  assert.ok(imageItem, "Expected MCP image content item from cua_desktop_screenshot");
  assert.equal(imageItem.mimeType, "image/jpeg");
  assert.ok(Buffer.from(imageItem.data, "base64").length > 1000);

  const replResult = await rpc.callTool("js", {
    code: "const wins = await cua.listWindows(); const diag = await cua.diagnosticState(); ({ count: wins.length, hook: diag.escapeHookInstalled })",
  });
  assert.equal(replResult.isError, false);
  assert.match(replResult.content[0].text, /hook:\s*true/);

  const turnEnd1 = await rpc.callTool("turn_ended", {
    hook_event_name: "Stop",
    session_id: "e2e-mcp-session",
    turn_id: "e2e-mcp-turn-1",
  });
  const turnEnd2 = await rpc.callTool("turn_ended", {
    hook_event_name: "Stop",
    session_id: "e2e-mcp-session",
    turn_id: "e2e-mcp-turn-1",
  });
  assert.equal(turnEnd1.isError, false);
  assert.equal(turnEnd2.isError, false);
});
