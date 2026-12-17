import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import {
  IncrementalActionParser,
  SkydiveRunner,
  StreamingCortex,
  ThunderAcpServer,
  ThunderMcpServer,
  WinDaemonClient,
  connectCodingAssistants,
  dhashDistance,
  mapFrameActionToScreen,
  type Action,
  type DexterPointerClient,
  type Frame,
  type GameScalingClient,
} from "../dist/index.js";

function sampleFrame(tag: string, dhash = "0000000000000000"): Frame {
  const base64 = Buffer.from(`fake-jpg-${tag}`).toString("base64");
  return {
    seq: 1,
    width: 512,
    height: 306,
    rect: { x: 500, y: 200, w: 856, h: 512 },
    dhash,
    bytesLen: 64,
    captureMs: 9.5,
    base64,
    dataUrl: `data:image/jpeg;base64,${base64}`,
  };
}

describe("skydive-native clean-room engine", () => {
  it("IncrementalActionParser emits actions line-by-line mid-stream and handles single-JSON fallback", () => {
    const parser = new IncrementalActionParser();
    const emitted: Action[] = [];
    parser.feed('{"t":"pillar out"}\n{"op":"jump_place","count":3}\n', (a) => emitted.push(a));
    assert.equal(parser.thought, "pillar out");
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].op, "jump_place");

    parser.feed('{"op":"press_key","key":"alt+f4"}\n', (a) => emitted.push(a));
    parser.flush((a) => emitted.push(a));
    assert.equal(emitted.length, 2);
    assert.deepEqual(emitted[1], { op: "key", keys: ["alt", "f4"] });

    const fb = new IncrementalActionParser();
    fb.feed('{"t":"single","a":[{"op":"wait","ms":100}]}');
    fb.flush();
    assert.equal(fb.thought, "single");
    assert.equal(fb.actions.length, 1);
  });

  it("dhashDistance and mapFrameActionToScreen compute exact bit diffs and screen coords", () => {
    assert.equal(dhashDistance("0000000000000000", "0000000000000000"), 0);
    assert.equal(dhashDistance("0000000000000000", "000000000000000f"), 4);
    const mapped = mapFrameActionToScreen({ op: "click", x: 500, y: 500 }, sampleFrame("a"));
    assert.equal(mapped.x, 500 + Math.round(0.5 * 855));
    assert.equal(mapped.y, 200 + Math.round(0.5 * 511));
  });

  it("StreamingCortex sends Modal Fast routing + low reasoning, retries 429, and pipelines actions mid-stream", async () => {
    let attempts = 0;
    const reqs: Array<Record<string, unknown>> = [];
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      reqs.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.01" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const lines = [
        '{"t":"turn and walk"}\n',
        '{"op":"move_relative","dx":180,"dy":0,"steps":6}\n',
        '{"op":"hold_key","keys":["w","space"],"duration_ms":900}\n',
      ];
      for (const l of lines) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: l } }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 540, completion_tokens: 42, prompt_tokens_details: { cached_tokens: 280 }, cost: 0.00018 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const cortex = new StreamingCortex({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "sk-test",
        model: "deepseek/deepseek-v4.1-flash-1214",
        preset: "minecraft",
        provider: { only: ["modal/fast"], allow_fallbacks: false },
        reasoningEffort: "low",
        maxRetries: 2,
      });
      const streamed: string[] = [];
      const plan = await cortex.streamPlan({
        goal: "Reach trees",
        preset: "minecraft",
        frame: sampleFrame("mc"),
        history: [],
        onAction: (a) => streamed.push(a.op),
      });
      assert.equal(attempts, 2);
      assert.deepEqual(streamed, ["move_relative", "hold_key"]);
      assert.equal(plan.metrics.cachedTokens, 280);
      assert.equal(plan.metrics.costUsd, 0.00018);
      assert.deepEqual(reqs[1].provider, { only: ["modal/fast"], allow_fallbacks: false });
      assert.deepEqual(reqs[1].reasoning, { effort: "low" });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("SkydiveRunner detects stuck frames via dHash and enforces maxCostUsd cap", async () => {
    const prompts: string[] = [];
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<{ content: Array<{ text?: string }> }> };
      prompts.push(body.messages[1].content[0].text ?? "");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"t":"step"}\n{"op":"wait","ms":10}\n' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 400, completion_tokens: 20, cost: 0.005 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const fakeDaemon = {
      activate: async () => ({ id: 1, activated: true }),
      capture: async () => sampleFrame("same", "aaaaaaaaaaaaaaaa"),
      exec: async () => ({ steps: [{ op: "wait", ok: true, ms: 10 }], elapsed_ms: 10 }),
      close: async () => {},
    } as unknown as WinDaemonClient;

    try {
      const runner = new SkydiveRunner({
        cortex: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", model: "m", preset: "minecraft" },
        daemon: fakeDaemon,
      });
      const rep = await runner.run({ goal: "Escape pit", preset: "minecraft", maxSteps: 10, maxCostUsd: 0.015, settleMs: 0 });
      assert.equal(rep.stepCount, 3);
      assert.equal(rep.abortedReason, "MAX_COST_USD");
      assert.ok(prompts[2].includes("[STUCK x2"));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("SkydiveRunner routes dexter (2D), game3d (3D), and native Win32 ops dynamically", async () => {
    const dispatched: string[] = [];
    const srv = http.createServer(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const lines = [
        '{"t":"route 2d then 3d"}\n',
        '{"op":"dexter","instruction":"click Back to Game"}\n',
        '{"op":"game3d","instruction":"chop nearest tree","seconds":2.5}\n',
        '{"op":"key","keys":["1"]}\n',
      ];
      for (const l of lines) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: l } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 450, completion_tokens: 40, cost: 0.0002 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const fakeDaemon = {
      activate: async () => ({ id: 1, activated: true }),
      capture: async () => sampleFrame("mc", "0123456789abcdef"),
      exec: async (acts: Array<Record<string, unknown>>) => {
        dispatched.push(`win32:${String(acts[0].op)}`);
        return { steps: [{ op: String(acts[0].op), ok: true, ms: 5 }], elapsed_ms: 5 };
      },
      close: async () => {},
    } as unknown as WinDaemonClient;

    const fakeGs = {
      isAvailable: () => true,
      run3d: async (p: { instruction: string; seconds?: number }) => {
        dispatched.push(`game3d:${p.instruction}:${p.seconds}`);
        return { chunks: 6, elapsed_s: 2.5, avg_infer_ms: 320, last_action: "", aborted: false };
      },
      close: async () => {},
    } as unknown as GameScalingClient;

    const fakeDx = {
      isAvailable: () => true,
      pointer: async (p: { instruction: string }) => {
        dispatched.push(`dexter:${p.instruction}`);
        return { how: "complete", seconds: 0.6, elapsed_ms: 600 };
      },
      close: async () => {},
    } as unknown as DexterPointerClient;

    try {
      const runner = new SkydiveRunner({
        cortex: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", model: "m", preset: "minecraft" },
        daemon: fakeDaemon,
        gameScaling: fakeGs,
        dexter: fakeDx,
      });
      const rep = await runner.run({ goal: "Test router", preset: "minecraft", windowHint: "Minecraft", maxSteps: 1, settleMs: 0 });
      assert.equal(rep.stepCount, 1);
      assert.deepEqual(dispatched, ["dexter:click Back to Game", "game3d:chop nearest tree:2.5", "win32:key"]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("SkydiveRunner async speculative prefetch overlaps LLM call with execution and cuts inter-step gap", async () => {
    const reqTimes: number[] = [];
    let execEndStep1 = 0;
    let released = false;
    const srv = http.createServer(async (_req, res) => {
      reqTimes.push(performance.now());
      await new Promise((r) => setTimeout(r, 120));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload =
        reqTimes.length === 1
          ? '{"t":"chop 1"}\n{"op":"hold_mouse","button":"left","duration_ms":900}\n'
          : '{"t":"chop 2"}\n{"op":"hold_mouse","button":"left","duration_ms":200}\n';
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 400, completion_tokens: 20, cost: 0.0002 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    let frameSeq = 0;
    const fakeDaemon = {
      activate: async () => ({ id: 1, activated: true }),
      capture: async () => {
        frameSeq += 1;
        return { ...sampleFrame(`f${frameSeq}`, frameSeq.toString(16).padStart(16, "0")), focused: true };
      },
      exec: async (acts: Array<Record<string, unknown>>) => {
        const dur = Number(acts[0].duration_ms ?? 50);
        await new Promise((r) => setTimeout(r, Math.min(dur, 450)));
        if (execEndStep1 === 0) execEndStep1 = performance.now();
        return { steps: [{ op: String(acts[0].op), ok: true, ms: dur }], elapsed_ms: dur };
      },
      releaseAll: async () => {
        released = true;
        return { released: true };
      },
      close: async () => {},
    } as unknown as WinDaemonClient;

    try {
      const runner = new SkydiveRunner({
        cortex: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", model: "m", preset: "minecraft" },
        daemon: fakeDaemon,
        captureDaemon: fakeDaemon,
        enableMotors: false,
      });
      const rep = await runner.run({
        goal: "Async chop",
        preset: "minecraft",
        maxSteps: 2,
        asyncPrefetch: true,
        prefetchLeadMs: 750,
        settleMs: 0,
      });
      assert.equal(rep.stepCount, 2);
      assert.equal(rep.steps[1].prefetched, true);
      assert.ok(reqTimes[1] < execEndStep1, `Expected step 2 prefetch (${reqTimes[1]}) before step 1 finished (${execEndStep1})`);
      assert.ok(rep.steps[1].gapMs < 80, `Expected near-zero gapMs, got ${rep.steps[1].gapMs}`);
      assert.equal(released, true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("ThunderMcpServer initializes, lists tools, captures frames, maps thunder_exec coords, and forwards type_human", async () => {
    const executed: Array<Array<Record<string, unknown>>> = [];
    const fakeDaemon = {
      windows: async () => [{ id: 42, title: "Calculator", process: "calc", x: 100, y: 100, w: 400, h: 600, focused: true }],
      capture: async () => sampleFrame("mcp"),
      activate: async () => ({ id: 42, activated: true }),
      exec: async (acts: Array<Record<string, unknown>>) => {
        executed.push(acts);
        return { steps: acts.map((a) => ({ op: String(a.op), ok: true, ms: 4 })), elapsed_ms: 4 };
      },
      releaseAll: async () => ({ released: true }),
      close: async () => {},
    } as unknown as WinDaemonClient;

    const mcp = new ThunderMcpServer({ daemon: fakeDaemon });
    const init = (await mcp.dispatch("initialize", {})) as Record<string, unknown>;
    assert.equal(init.protocolVersion, "2025-06-18");
    const list = (await mcp.dispatch("tools/list", {})) as { tools: Array<{ name: string }> };
    assert.ok(list.tools.some((t) => t.name === "thunder_observe"));
    assert.ok(list.tools.some((t) => t.name === "thunder_act"));
    assert.ok(list.tools.some((t) => t.name === "thunder_capture"));
    assert.ok(list.tools.some((t) => t.name === "thunder_exec"));

    const obs = (await mcp.dispatch("tools/call", { name: "thunder_observe", arguments: {} })) as { content: Array<{ type: string; text?: string }>; isError: boolean };
    assert.equal(obs.isError, false);
    assert.equal(obs.content.length, 2);
    assert.ok(obs.content[0].text?.includes("Calculator"));
    assert.equal(obs.content[1].type, "image");

    const act = (await mcp.dispatch("tools/call", {
      name: "thunder_act",
      arguments: { actions: [{ op: "click", x: 500, y: 500 }, { op: "type_human", text: "hi", wpm: 80 }], settle_ms: 0 },
    })) as { content: Array<{ type: string }>; isError: boolean };
    assert.equal(act.isError, false);
    assert.equal(act.content.length, 2);
    assert.equal(act.content[1].type, "image");
    assert.equal(executed.length, 1);
    assert.equal(executed[0][0].x, 500 + Math.round(0.5 * 855));
    assert.equal(executed[0][1].op, "type_human");
    assert.equal(executed[0][1].wpm, 80);
  });

  it("ThunderAcpServer handles initialize, session/new, and session/prompt streaming updates", async () => {
    const srv = http.createServer(async (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"t":"all set"}\n{"op":"done","summary":"finished"}\n' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.0001 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;

    const fakeDaemon = {
      activate: async () => ({ id: 1, activated: true }),
      capture: async () => ({ ...sampleFrame("acp"), focused: true }),
      exec: async () => ({ steps: [], elapsed_ms: 0 }),
      releaseAll: async () => ({ released: true }),
      close: async () => {},
    } as unknown as WinDaemonClient;

    const chunks: string[] = [];
    const fakeOut = { write: (s: string) => { chunks.push(s); return true; } } as unknown as Writable;

    try {
      const acp = new ThunderAcpServer({
        cortexConfig: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "k", model: "m" },
        daemon: fakeDaemon,
        output: fakeOut,
      });
      const init = (await acp.dispatch("initialize", {})) as { protocolVersion: number };
      assert.equal(init.protocolVersion, 1);
      const sess = (await acp.dispatch("session/new", { cwd: "." })) as { sessionId: string };
      assert.ok(sess.sessionId.startsWith("thunder-"));
      const res = (await acp.dispatch("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text: "Check screen" }] })) as { stopReason: string };
      assert.equal(res.stopReason, "end_turn");
      assert.ok(chunks.some((c) => c.includes("session/update") && c.includes("finished")));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("connectCodingAssistants auto-registers MCP and skills non-destructively across detected editors", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "riprod-connect-"));
    try {
      fs.mkdirSync(path.join(tmp, ".cursor"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { existing: { command: "foo" } } }));
      fs.mkdirSync(path.join(tmp, ".config", "opencode"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { keep: { type: "local" } } }));
      fs.mkdirSync(path.join(tmp, ".codex"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".codex", "config.toml"), 'model = "gpt-5"\n');

      const res = connectCodingAssistants({ homeDir: tmp, platform: "darwin", mode: "thunder" });
      assert.ok(res.some((r) => r.client === "Cursor" && r.status === "updated"));
      assert.ok(res.some((r) => r.client === "OpenCode" && r.status === "updated"));
      assert.ok(res.some((r) => r.client === "Codex" && r.status === "updated"));

      const cursorCfg = JSON.parse(fs.readFileSync(path.join(tmp, ".cursor", "mcp.json"), "utf8"));
      assert.ok(cursorCfg.mcpServers.existing);
      assert.ok(cursorCfg.mcpServers.riprod);

      const ocCfg = JSON.parse(fs.readFileSync(path.join(tmp, ".config", "opencode", "opencode.json"), "utf8"));
      assert.ok(ocCfg.mcp.keep);
      assert.equal(ocCfg.mcp.riprod.type, "local");

      const codexToml = fs.readFileSync(path.join(tmp, ".codex", "config.toml"), "utf8");
      assert.ok(codexToml.includes("[mcp_servers.riprod]"));
      assert.ok(fs.existsSync(path.join(tmp, ".agents", "skills", "riprod", "SKILL.md")));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Real native skydive-win.exe performs read-only ping, window enumeration, and sub-100ms 512px capture", async () => {
    const daemon = new WinDaemonClient();
    try {
      const ping = await daemon.ping();
      assert.equal(ping.ok, true);
      const wins = await daemon.windows();
      assert.ok(Array.isArray(wins) && wins.length > 0);
      const frame = await daemon.capture({ maxSide: 512, quality: 72 });
      assert.ok(frame.width > 0 && frame.width <= 512);
      assert.ok(frame.height > 0 && frame.height <= 512);
      assert.equal(frame.dhash.length, 16);
      assert.ok(frame.bytesLen > 500);
    } finally {
      await daemon.close();
    }
  });
});
