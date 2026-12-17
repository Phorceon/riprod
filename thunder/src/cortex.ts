import type { Action, CortexConfig, Frame, Preset, StepMetrics } from "./types.js";

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export interface HistoryItem {
  step: number;
  summary: string;
}

function buildSystemPrompt(preset: Preset, enableMotors = true): string {
  if (preset === "minecraft") {
    return [
      "You are Skydive-Native playing Minecraft Java at high speed. Output ONLY NDJSON lines (1 compact JSON object per line, NO markdown, NO prose):",
      'Line 1: {"t":"<5 words max>"}',
      "Lines 2..4 (keep batches SHORT: 1-3 snappy actions so you get fast visual feedback every 1-2s!):",
      ...(enableMotors
        ? [
            '{"op":"game3d","instruction":"walk toward oak forest","seconds":2.5} (LOCAL RTX 5060 30Hz 3D movement — max 1 per turn)',
            '{"op":"dexter","instruction":"click Create New World"} (LOCAL RTX 5060 30Hz 2D pointer for menus/crafting)',
          ]
        : []),
      '{"op":"move_relative","dx":180,"dy":0,"steps":6} (+dx right, +dy down; ~240px=90deg)',
      '{"op":"hold_key","key":"w","duration_ms":800} (w/a/s/d/shift; only pass "keys":["w","space"] when actually jumping up a 1-block ledge)',
      '{"op":"hold_mouse","button":"left","duration_ms":1600} (mine/attack: wood ~1600ms, dirt ~500ms; right=use/place 180ms or eat 1800ms)',
      '{"op":"jump_place","count":3} (native simultaneous jump+right-click pillar when looking straight down dy:+450)',
      '{"op":"key","keys":["1"]}..["9"] hotbar, ["e"] inventory, ["escape"] pause/close UI',
      '{"op":"click","x":500,"y":360,"button":"left","count":1} (NORMALIZED 0..1000 coords in shown frame: 0,0=top-left, 1000,1000=bottom-right; Back to Game is ~500,360)',
      '{"op":"wait","ms":250}',
      '{"op":"done","summary":"short result"} (ONLY emit done ALONE on its own turn after you visibly see the goal complete)',
      "Rules: ZERO trailing wait ops during 3D gameplay. Keep batches to 1-3 actions (max 1 hold_mouse per turn) for fast reaction. If Game Menu is shown, click Back to Game (~500,360). Never combine done with other actions. Keep t <=4 words.",
    ].join("\n");
  }
  return [
    "You are Skydive-Native, a low-latency Windows agent. Output ONLY NDJSON lines (1 compact JSON object per line, NO markdown, NO prose):",
    'Line 1: {"t":"<6 words max>"}',
    "Lines 2..6 (batch 1-5 sequential actions; action 1 executes while remaining lines stream):",
    ...(enableMotors
      ? [
          '{"op":"dexter","instruction":"click Submit button"} (LOCAL RTX 5060 30Hz 2D pointer — best for tricky/small/moving GUI targets)',
          '{"op":"game3d","instruction":"walk forward and shoot enemies","seconds":3.5} (LOCAL RTX 5060 30Hz 3D WASD+mouse policy — best for 3D games)',
        ]
      : []),
    '{"op":"click","x":500,"y":500,"button":"left"|"right","count":1|2} (NORMALIZED 0..1000 coords: 0,0=top-left, 1000,1000=bottom-right of shown frame)',
    '{"op":"move","x":500,"y":500}',
    '{"op":"drag","from_x":100,"from_y":200,"to_x":750,"to_y":200,"steps":12}',
    '{"op":"scroll","x":500,"y":500,"notches":-3}',
    '{"op":"type","text":"hello"} or {"op":"type_human","text":"hello world","wpm":75} (real-time human cadence typing with optional typo_rate)',
    '{"op":"key","keys":["ctrl","a"]}',
    '{"op":"hold_key","keys":["w","space"],"duration_ms":800}',
    '{"op":"hold_mouse","button":"left","duration_ms":1000}',
    '{"op":"move_relative","dx":120,"dy":0,"steps":8}',
    '{"op":"launch","app":"notepad.exe"}',
    '{"op":"activate","window":"Chrome"}',
    '{"op":"wait","ms":250}',
    '{"op":"done","summary":"short result"} (ONLY emit done ALONE after you visibly see the goal complete in the current screenshot)',
    "Rules: keep t <=6 words, NEVER combine done with other actions, stop batch before needing fresh visual feedback, never repeat a failing action.",
  ].join("\n");
}

function normalizeEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
}

export function normalizeAction(raw: Record<string, unknown>): Action | null {
  const op = typeof raw.op === "string" ? raw.op.trim().toLowerCase() : "";
  if (!op) return null;
  if (op === "key" || op === "press_key") {
    const keys = Array.isArray(raw.keys)
      ? raw.keys.flatMap((k) => String(k).split("+")).map((s) => s.trim()).filter(Boolean)
      : typeof raw.key === "string"
        ? raw.key.split("+").map((s) => s.trim()).filter(Boolean)
        : [];
    return keys.length ? { op: "key", keys } : null;
  }
  if (op === "look") {
    return { op: "move_relative", dx: Number(raw.dx ?? 0), dy: Number(raw.dy ?? 0), steps: Number(raw.steps ?? 8) };
  }
  return { ...raw, op } as unknown as Action;
}

export class IncrementalActionParser {
  thought?: string;
  readonly actions: Action[] = [];
  private buf = "";

  feed(chunk: string, onAction?: (a: Action) => void): void {
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl === -1) break;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      this.tryParseLine(line, onAction);
    }
  }

  flush(onAction?: (a: Action) => void): void {
    const tail = this.buf.trim();
    this.buf = "";
    if (!tail) return;
    if (!this.tryParseLine(tail, onAction)) {
      const s = tail.indexOf("{");
      const e = tail.lastIndexOf("}");
      if (s !== -1 && e > s) {
        this.tryParseLine(tail.slice(s, e + 1), onAction);
      }
    }
  }

  private tryParseLine(line: string, onAction?: (a: Action) => void): boolean {
    if (!line || line.startsWith("```")) return false;
    const s = line.indexOf("{");
    const e = line.lastIndexOf("}");
    if (s === -1 || e <= s) return false;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line.slice(s, e + 1)) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (typeof obj.t === "string") this.thought = obj.t;
    if (typeof obj.thought === "string") this.thought = obj.thought;

    if (typeof obj.op === "string") {
      const act = normalizeAction(obj);
      if (act) {
        this.actions.push(act);
        onAction?.(act);
      }
      return true;
    }
    const batch = Array.isArray(obj.a) ? obj.a : Array.isArray(obj.actions) ? obj.actions : null;
    if (batch) {
      for (const item of batch) {
        if (!item || typeof item !== "object") continue;
        const act = normalizeAction(item as Record<string, unknown>);
        if (act) {
          this.actions.push(act);
          onAction?.(act);
        }
      }
      return true;
    }
    return this.thought !== undefined;
  }
}

function sleepAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class StreamingCortex {
  private readonly cfg: Required<Pick<CortexConfig, "baseUrl" | "apiKey" | "model" | "preset" | "imageDetail" | "maxTokens" | "temperature" | "timeoutMs" | "maxRetries" | "historyWindow">> & {
    provider?: CortexConfig["provider"];
    reasoningEffort?: CortexConfig["reasoningEffort"];
  };

  constructor(config: CortexConfig) {
    if (!config.baseUrl?.trim()) throw new Error("CortexConfig.baseUrl is required");
    if (!config.model?.trim()) throw new Error("CortexConfig.model is required");
    const preset: Preset = config.preset ?? "desktop";
    const defaultMaxTokens = config.reasoningEffort && config.reasoningEffort !== "none" ? 1024 : (preset === "minecraft" ? 260 : 320);
    this.cfg = {
      baseUrl: config.baseUrl.trim(),
      apiKey: config.apiKey ?? "",
      model: config.model.trim(),
      preset,
      provider: config.provider,
      reasoningEffort: config.reasoningEffort,
      imageDetail: config.imageDetail ?? "low",
      maxTokens: config.maxTokens ?? defaultMaxTokens,
      temperature: config.temperature ?? 0.1,
      timeoutMs: config.timeoutMs ?? 30_000,
      maxRetries: config.maxRetries ?? 4,
      historyWindow: config.historyWindow ?? 5,
    };
  }

  buildMessages(params: { goal: string; preset?: Preset; enableMotors?: boolean; frame: Frame; history: HistoryItem[]; stuckHint?: string }): Array<Record<string, unknown>> {
    const preset = params.preset ?? this.cfg.preset;
    const recent = params.history.slice(-this.cfg.historyWindow);
    const hist = recent.length ? recent.map((h) => `[${h.step}] ${h.summary.slice(0, 96)}`).join("\n") : "none";
    const lines = [
      `G: ${params.goal}`,
      `COORDS: 0..1000 normalized (${params.frame.width}x${params.frame.height} view)`,
      params.stuckHint ? params.stuckHint : "",
      `H:\n${hist}`,
    ].filter(Boolean);

    return [
      { role: "system", content: buildSystemPrompt(preset, params.enableMotors ?? true) },
      {
        role: "user",
        content: [
          { type: "text", text: lines.join("\n") },
          { type: "image_url", image_url: { url: params.frame.dataUrl, detail: this.cfg.imageDetail } },
        ],
      },
    ];
  }

  async streamPlan(params: {
    goal: string;
    preset?: Preset;
    enableMotors?: boolean;
    frame: Frame;
    history: HistoryItem[];
    stuckHint?: string;
    signal?: AbortSignal;
    onAction?: (action: Action) => void;
  }): Promise<{ thought?: string; actions: Action[]; rawText: string; metrics: StepMetrics }> {
    const url = normalizeEndpoint(this.cfg.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    const isOpenAiOfficial = this.cfg.baseUrl.includes("api.openai.com");
    let forceNoReasoning = false;

    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.cfg.maxRetries; attempt++) {
      const payload: Record<string, unknown> = {
        model: this.cfg.model,
        messages: this.buildMessages(params),
        max_tokens: this.cfg.maxTokens,
        temperature: this.cfg.temperature,
        stream: true,
        stream_options: { include_usage: true },
      };
      if (this.cfg.provider) payload.provider = this.cfg.provider;
      const effort = forceNoReasoning ? "none" : this.cfg.reasoningEffort;
      if (effort) {
        if (isOpenAiOfficial) {
          if (effort !== "none") payload.reasoning_effort = effort;
        } else {
          payload.reasoning = { effort };
        }
      }
      const body = JSON.stringify(payload);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error(`Cortex timeout after ${this.cfg.timeoutMs}ms`)), this.cfg.timeoutMs);
      const onAbort = () => ac.abort(params.signal?.reason);
      params.signal?.addEventListener("abort", onAbort, { once: true });

      const t0 = performance.now();
      let firstTokenAt: number | null = null;
      let firstActionAt: number | null = null;
      let rawText = "";
      let promptTokens = 0;
      let cachedTokens = 0;
      let outputTokens = 0;
      let costUsd = 0;
      const parser = new IncrementalActionParser();
      const emit = (a: Action) => {
        if (firstActionAt === null) firstActionAt = performance.now();
        params.onAction?.(a);
      };

      try {
        const res = await fetch(url, { method: "POST", headers, body, signal: ac.signal });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (RETRYABLE.has(res.status) && attempt < this.cfg.maxRetries) {
            const ra = Number(res.headers.get("retry-after"));
            const delay = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(8000, 450 * Math.pow(2, attempt));
            lastErr = new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
            await sleepAbort(delay + Math.floor(Math.random() * 200), params.signal);
            continue;
          }
          throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 320)}`);
        }

        const readUsage = (u: Record<string, unknown> | undefined) => {
          if (!u) return;
          if (typeof u.prompt_tokens === "number") promptTokens = u.prompt_tokens;
          if (typeof u.completion_tokens === "number") outputTokens = u.completion_tokens;
          if (typeof u.cost === "number") costUsd = u.cost;
          const d = u.prompt_tokens_details as Record<string, unknown> | undefined;
          if (d && typeof d.cached_tokens === "number") cachedTokens = d.cached_tokens;
        };

        const ct = res.headers.get("content-type") ?? "";
        if (!ct.includes("text/event-stream") || !res.body) {
          const j = (await res.json()) as Record<string, unknown>;
          firstTokenAt = performance.now();
          const c0 = Array.isArray(j.choices) ? (j.choices[0] as Record<string, unknown> | undefined) : undefined;
          const msg = c0?.message as Record<string, unknown> | undefined;
          rawText = typeof msg?.content === "string" ? msg.content : "";
          parser.feed(rawText, emit);
          readUsage(j.usage as Record<string, unknown> | undefined);
        } else {
          const reader = res.body.getReader();
          const dec = new TextDecoder("utf-8");
          let sse = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            sse += dec.decode(value, { stream: true });
            for (;;) {
              const nl = sse.indexOf("\n");
              if (nl === -1) break;
              const line = sse.slice(0, nl).trim();
              sse = sse.slice(nl + 1);
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (!data || data === "[DONE]") continue;
              let parsed: Record<string, unknown>;
              try {
                parsed = JSON.parse(data) as Record<string, unknown>;
              } catch {
                continue;
              }
              readUsage(parsed.usage as Record<string, unknown> | undefined);
              const c0 = Array.isArray(parsed.choices) ? (parsed.choices[0] as Record<string, unknown> | undefined) : undefined;
              const delta = c0?.delta as Record<string, unknown> | undefined;
              const piece = typeof delta?.content === "string" ? delta.content : "";
              if (piece) {
                if (firstTokenAt === null) firstTokenAt = performance.now();
                rawText += piece;
                parser.feed(piece, emit);
              }
            }
          }
        }

        parser.flush(emit);
        if (parser.actions.length === 0) {
          if (attempt < this.cfg.maxRetries) {
            forceNoReasoning = true;
            lastErr = new Error(`Empty/unparseable Cortex output (${rawText.slice(0, 120)})`);
            await sleepAbort(200, params.signal);
            continue;
          }
          throw new Error(`No valid actions parsed from Cortex output: ${rawText.slice(0, 200)}`);
        }

        const tEnd = performance.now();
        const totalLlmMs = Math.max(1, tEnd - t0);
        const ttftMs = firstTokenAt === null ? totalLlmMs : Math.max(1, firstTokenAt - t0);
        const ttfaMs = firstActionAt === null ? totalLlmMs : Math.max(1, firstActionAt - t0);
        const decodeMs = firstTokenAt === null ? 0 : Math.max(0.5, tEnd - firstTokenAt);
        const estOut = outputTokens > 0 ? outputTokens : Math.max(1, Math.ceil(rawText.length / 4));
        const tps = decodeMs > 0 ? Math.round((estOut / (decodeMs / 1000)) * 10) / 10 : 0;

        return {
          thought: parser.thought,
          actions: parser.actions,
          rawText,
          metrics: {
            ttftMs: Math.round(ttftMs * 10) / 10,
            ttfaMs: Math.round(ttfaMs * 10) / 10,
            decodeMs: Math.round(decodeMs * 10) / 10,
            totalLlmMs: Math.round(totalLlmMs * 10) / 10,
            promptTokens,
            cachedTokens,
            outputTokens: estOut,
            costUsd,
            tps,
          },
        };
      } finally {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "Cortex failed"));
  }
}
