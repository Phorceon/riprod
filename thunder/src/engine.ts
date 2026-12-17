import fs from "node:fs";
import path from "node:path";
import { StreamingCortex, type HistoryItem } from "./cortex.js";
import { DexterPointerClient, GameScalingClient } from "./motor-bridge.js";
import type { Action, CortexConfig, Frame, Preset, RunOptions, RunReport, StepMetrics, StepRecord } from "./types.js";
import { WinDaemonClient, dhashDistance, mapFrameActionToScreen } from "./win-bridge.js";

function summarizeAction(a: Action): string {
  switch (a.op) {
    case "click": return `click(${a.x},${a.y})`;
    case "move": return `move(${a.x},${a.y})`;
    case "drag": return `drag(${a.from_x},${a.from_y}->${a.to_x},${a.to_y})`;
    case "scroll": return `scroll(${a.notches})`;
    case "type": return `type(${JSON.stringify(a.text.slice(0, 24))}${a.human ? `,human@${a.wpm ?? 75}wpm` : ""})`;
    case "type_human": return `type_human(${JSON.stringify(a.text.slice(0, 24))},${a.wpm ?? 75}wpm)`;
    case "key": return `key(${a.keys.join("+")})`;
    case "hold_key": return `hold(${(a.keys ?? [a.key ?? ""]).join("+")},${a.duration_ms}ms)`;
    case "hold_mouse": return `hold_mouse(${a.button ?? "left"},${a.duration_ms}ms)`;
    case "move_relative": return `move_relative(${a.dx},${a.dy})`;
    case "jump_place": return `jump_place(${a.count ?? 1})`;
    case "game3d": return `game3d(${JSON.stringify(a.instruction.slice(0, 32))},${a.seconds ?? 3}s)`;
    case "dexter": return `dexter(${JSON.stringify(a.instruction.slice(0, 32))})`;
    case "wait": return `wait(${a.ms}ms)`;
    case "activate": return `activate(${a.window})`;
    case "launch": return `launch(${a.app})`;
    case "done": return `done(${a.summary ?? ""})`;
  }
}

function estimateBatchDurationMs(actions: Action[]): number {
  let total = 0;
  for (const a of actions) {
    switch (a.op) {
      case "hold_key":
      case "hold_mouse":
        total += Math.max(40, Math.min(8000, a.duration_ms || 300));
        break;
      case "wait":
        total += Math.max(0, Math.min(8000, a.ms || 0));
        break;
      case "move_relative":
        total += Math.max(1, a.steps ?? 8) * 12;
        break;
      case "jump_place":
        total += (a.count ?? 1) * 470;
        break;
      case "game3d":
        total += (a.seconds ?? 3) * 1000;
        break;
      case "type_human":
        total += Math.round((a.text.length * 60000) / (Math.max(20, a.wpm ?? 75) * 5));
        break;
      case "type":
        total += a.human ? Math.round((a.text.length * 60000) / (Math.max(20, a.wpm ?? 75) * 5)) : 40;
        break;
      case "click":
      case "key":
        total += 60;
        break;
      default:
        total += 40;
    }
  }
  return total;
}

function isPrefetchEligible(actions: Action[]): boolean {
  if (actions.length === 0) return false;
  for (const a of actions) {
    if (a.op === "done" || a.op === "click" || a.op === "launch" || a.op === "activate" || a.op === "dexter") {
      return false;
    }
    if (a.op === "key" && a.keys.some((k) => ["e", "escape", "esc", "tab", "f4"].includes(k.toLowerCase()))) {
      return false;
    }
  }
  return true;
}

interface PrefetchedPlan {
  frame: Frame;
  abort: AbortController;
  planPromise: Promise<{ thought?: string; actions: Action[]; rawText: string; metrics: StepMetrics }>;
}

export interface SkydiveRunnerOptions {
  cortex: CortexConfig | StreamingCortex;
  daemon?: WinDaemonClient;
  captureDaemon?: WinDaemonClient;
  gameScaling?: GameScalingClient;
  dexter?: DexterPointerClient;
  enableMotors?: boolean;
}

export class SkydiveRunner {
  private readonly cortex: StreamingCortex;
  private readonly execDaemon: WinDaemonClient;
  private readonly captureDaemon: WinDaemonClient;
  private readonly ownsExecDaemon: boolean;
  private readonly ownsCaptureDaemon: boolean;
  private readonly gameScaling?: GameScalingClient;
  private readonly ownsGameScaling: boolean;
  private readonly dexter?: DexterPointerClient;
  private readonly ownsDexter: boolean;
  private readonly modelName: string;

  constructor(options: SkydiveRunnerOptions) {
    if (options.cortex instanceof StreamingCortex) {
      this.cortex = options.cortex;
      this.modelName = "custom";
    } else {
      this.cortex = new StreamingCortex(options.cortex);
      this.modelName = options.cortex.model;
    }
    this.execDaemon = options.daemon ?? new WinDaemonClient();
    this.ownsExecDaemon = !options.daemon;
    if (options.captureDaemon) {
      this.captureDaemon = options.captureDaemon;
      this.ownsCaptureDaemon = false;
    } else if (options.daemon) {
      this.captureDaemon = options.daemon;
      this.ownsCaptureDaemon = false;
    } else {
      // Dedicated read-only capture daemon enables true concurrent capture during SendInput holds
      this.captureDaemon = new WinDaemonClient();
      this.ownsCaptureDaemon = true;
    }

    if (options.gameScaling) {
      this.gameScaling = options.gameScaling;
      this.ownsGameScaling = false;
    } else if (options.enableMotors !== false) {
      const gs = new GameScalingClient();
      this.gameScaling = gs.isAvailable() ? gs : undefined;
      this.ownsGameScaling = Boolean(this.gameScaling);
    } else {
      this.ownsGameScaling = false;
    }
    if (options.dexter) {
      this.dexter = options.dexter;
      this.ownsDexter = false;
    } else if (options.enableMotors !== false) {
      const dx = new DexterPointerClient();
      this.dexter = dx.isAvailable() ? dx : undefined;
      this.ownsDexter = Boolean(this.dexter);
    } else {
      this.ownsDexter = false;
    }
  }

  private async safeCapture(
    daemon: WinDaemonClient,
    params: { window?: string | number; maxSide: number; quality: number; requireFocus?: boolean },
  ): Promise<Frame> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const f = await daemon.capture({ window: params.window, maxSide: params.maxSide, quality: params.quality });
        if (params.requireFocus && params.window !== undefined && f.focused === false && attempt < 3) {
          await this.execDaemon.activate(params.window).catch(() => {});
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }
        return f;
      } catch (err) {
        lastErr = err;
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "Capture failed"));
  }

  async run(options: RunOptions): Promise<RunReport> {
    const preset: Preset = options.preset ?? "desktop";
    const maxSteps = options.maxSteps ?? 40;
    const maxSide = options.maxSide ?? (preset === "minecraft" ? 512 : 640);
    const jpegQuality = options.jpegQuality ?? 72;
    const settleMs = options.settleMs ?? (preset === "minecraft" ? 0 : 80);
    const asyncPrefetch = options.asyncPrefetch ?? (preset === "minecraft");
    const prefetchLeadMs = options.prefetchLeadMs ?? 650;
    const enableMotors = Boolean(this.gameScaling || this.dexter);
    const startedAt = new Date().toISOString();
    const runT0 = performance.now();

    if (options.saveFramesDir) fs.mkdirSync(options.saveFramesDir, { recursive: true });
    if (options.windowHint !== undefined) {
      await this.execDaemon.activate(options.windowHint).catch(() => {});
      await new Promise((r) => setTimeout(r, 120));
    }

    const steps: StepRecord[] = [];
    const history: HistoryItem[] = [];
    let prevHash = "";
    let stuckCount = 0;
    let consecutivePlanErrors = 0;
    let totalPrompt = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalCost = 0;
    let totalActions = 0;
    let completed = false;
    let summary = "Reached maxSteps";
    let abortedReason: string | undefined;
    let lastExecEndAt = performance.now();
    let prefetched: PrefetchedPlan | undefined;

    const cancelPrefetch = () => {
      if (!prefetched) return;
      prefetched.abort.abort("CANCELLED");
      prefetched.planPromise.catch(() => {});
      prefetched = undefined;
    };

    try {
      for (let stepNum = 1; stepNum <= maxSteps; stepNum++) {
        if (options.signal?.aborted) {
          abortedReason = String(options.signal.reason ?? "ABORTED");
          summary = `Aborted: ${abortedReason}`;
          break;
        }
        if (options.maxCostUsd !== undefined && totalCost >= options.maxCostUsd) {
          abortedReason = "MAX_COST_USD";
          summary = `Stopped at cost cap ($${totalCost.toFixed(5)} >= $${options.maxCostUsd.toFixed(4)})`;
          break;
        }
        if (options.maxTotalTokens !== undefined && totalPrompt + totalOutput >= options.maxTotalTokens) {
          abortedReason = "MAX_TOTAL_TOKENS";
          summary = `Stopped at token cap (${totalPrompt + totalOutput} >= ${options.maxTotalTokens})`;
          break;
        }

        const stepT0 = performance.now();
        let frame: Frame;
        let usedPrefetch = false;
        let plan: { thought?: string; actions: Action[]; rawText: string; metrics: StepMetrics };
        let execQueue: Promise<void> = Promise.resolve();
        let execMs = 0;
        let firstExecAt: number | null = null;
        let doneSummary: string | undefined;
        let dispatchedNonDone = 0;
        let game3dUsedThisStep = false;
        let execError: string | undefined;
        let userInterrupted = false;

        const scheduleAction = (action: Action, activeFrame: Frame) => {
          if (doneSummary !== undefined || userInterrupted || execError) return;
          if (action.op === "done") {
            if (dispatchedNonDone === 0) doneSummary = action.summary ?? "Completed";
            return;
          }
          if (action.op === "game3d") {
            if (game3dUsedThisStep) return;
            game3dUsedThisStep = true;
          }
          dispatchedNonDone += 1;
          execQueue = execQueue.then(async () => {
            if (userInterrupted || execError) return;
            const et0 = performance.now();
            if (firstExecAt === null) firstExecAt = et0;
            try {
              if (action.op === "game3d") {
                if (!this.gameScaling) throw new Error("GameScaling 3D motor unavailable");
                const res = await this.gameScaling.run3d({
                  instruction: action.instruction,
                  window: typeof options.windowHint === "string" ? options.windowHint : "Minecraft",
                  game: action.game ?? (preset === "minecraft" ? "Minecraft" : "Game"),
                  seconds: action.seconds ?? 3.0,
                });
                if (res.aborted) userInterrupted = true;
              } else if (action.op === "dexter") {
                if (!this.dexter) throw new Error("Dexter 2D pointer motor unavailable");
                await this.dexter.pointer({
                  instruction: action.instruction,
                  window: options.windowHint,
                  timeoutS: action.timeout_s ?? 10,
                });
              } else {
                if (preset === "minecraft" && action.op === "click" && action.x > 880 && action.y < 85) {
                  return;
                }
                const mapped = mapFrameActionToScreen(action, activeFrame);
                await this.execDaemon.exec([mapped], true);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (msg.includes("USER_ESCAPE_INTERRUPT") || msg.includes("USER_TOOK_CONTROL")) userInterrupted = true;
              else execError = msg;
            } finally {
              execMs += performance.now() - et0;
            }
          });
        };

        let dist = 64;
        try {
          if (prefetched && stuckCount < 2) {
            const pf = prefetched;
            prefetched = undefined;
            frame = pf.frame;
            dist = prevHash ? dhashDistance(prevHash, frame.dhash) : 64;
            prevHash = frame.dhash;
            stuckCount = dist <= 2 ? stuckCount + 1 : 0;
            usedPrefetch = true;
            plan = await pf.planPromise;
            for (const a of plan.actions) scheduleAction(a, frame);
          } else {
            cancelPrefetch();
            frame = await this.safeCapture(this.captureDaemon, {
              window: options.windowHint,
              maxSide,
              quality: jpegQuality,
              requireFocus: options.windowHint !== undefined,
            });
            dist = prevHash ? dhashDistance(prevHash, frame.dhash) : 64;
            prevHash = frame.dhash;
            stuckCount = dist <= 2 ? stuckCount + 1 : 0;
            const stuckHint = stuckCount >= 2 ? `[STUCK x${stuckCount}: frame unchanged — turn 90deg or change strategy now]` : undefined;
            plan = await this.cortex.streamPlan({
              goal: options.goal,
              preset,
              enableMotors,
              frame,
              history,
              stuckHint,
              signal: options.signal,
              onAction: (a) => scheduleAction(a, frame),
            });
          }
          consecutivePlanErrors = 0;
        } catch (err) {
          cancelPrefetch();
          consecutivePlanErrors += 1;
          if (consecutivePlanErrors >= 3) throw err;
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }

        if (options.saveFramesDir) {
          fs.writeFileSync(
            path.join(options.saveFramesDir, `step-${String(stepNum).padStart(3, "0")}.jpg`),
            Buffer.from(frame.base64, "base64"),
          );
        }

        const stepSummary = plan.actions.map(summarizeAction).join(" -> ");
        let prefetchTimer: NodeJS.Timeout | undefined;
        const estMs = estimateBatchDurationMs(plan.actions);

        if (
          asyncPrefetch &&
          stepNum < maxSteps &&
          doneSummary === undefined &&
          stuckCount < 2 &&
          estMs >= 800 &&
          isPrefetchEligible(plan.actions)
        ) {
          const delay = Math.max(120, estMs - prefetchLeadMs);
          const projectedHistory = [...history, { step: stepNum, summary: stepSummary }];
          prefetchTimer = setTimeout(() => {
            if (options.signal?.aborted || userInterrupted || execError) return;
            const ac = new AbortController();
            const onOuterAbort = () => ac.abort(options.signal?.reason);
            options.signal?.addEventListener("abort", onOuterAbort, { once: true });
            void this.safeCapture(this.captureDaemon, {
              window: options.windowHint,
              maxSide,
              quality: jpegQuality,
              requireFocus: false,
            })
              .then((nextFrame) => {
                if (ac.signal.aborted || nextFrame.focused === false) return;
                const planPromise = this.cortex.streamPlan({
                  goal: options.goal,
                  preset,
                  enableMotors,
                  frame: nextFrame,
                  history: projectedHistory,
                  signal: ac.signal,
                });
                planPromise.catch(() => {});
                prefetched = { frame: nextFrame, abort: ac, planPromise };
              })
              .catch(() => {})
              .finally(() => options.signal?.removeEventListener("abort", onOuterAbort));
          }, delay);
        }

        await execQueue;
        if (prefetchTimer) clearTimeout(prefetchTimer);
        if (execError || userInterrupted) cancelPrefetch();

        const execDoneAt = performance.now();
        const gapMs = stepNum === 1 ? 0 : Math.max(0, Math.round(((firstExecAt ?? execDoneAt) - lastExecEndAt) * 10) / 10);
        lastExecEndAt = execDoneAt;

        if (settleMs > 0 && !doneSummary && !userInterrupted && !prefetched) {
          await new Promise((r) => setTimeout(r, settleMs));
        }

        totalPrompt += plan.metrics.promptTokens;
        totalCached += plan.metrics.cachedTokens;
        totalOutput += plan.metrics.outputTokens;
        totalCost += plan.metrics.costUsd;
        totalActions += plan.actions.length;

        const rec: StepRecord = {
          step: stepNum,
          captureMs: frame.captureMs,
          gapMs,
          prefetched: usedPrefetch,
          dhashDistance: dist,
          stuckCount,
          thought: plan.thought,
          actions: plan.actions,
          execMs: Math.round(execMs * 10) / 10,
          totalStepMs: Math.round((performance.now() - stepT0) * 10) / 10,
          metrics: plan.metrics,
          error: execError,
        };
        steps.push(rec);
        history.push({
          step: stepNum,
          summary: `${stepSummary}${execError ? ` [ERR:${execError}]` : ""}`,
        });
        options.onStep?.(rec);

        if (userInterrupted) {
          abortedReason = "USER_ESCAPE_INTERRUPT";
          summary = "Stopped immediately by physical Escape";
          break;
        }
        if (doneSummary !== undefined) {
          completed = true;
          summary = doneSummary;
          break;
        }
      }
    } finally {
      cancelPrefetch();
      if (typeof this.execDaemon.releaseAll === "function") {
        await this.execDaemon.releaseAll().catch(() => {});
      }
      if (options.pauseOnExit && preset === "minecraft" && !abortedReason?.includes("ESCAPE")) {
        await this.execDaemon.exec([{ op: "key", keys: ["escape"] }], false).catch(() => {});
      }
    }

    const elapsedSec = Math.round(((performance.now() - runT0) / 1000) * 100) / 100;
    const avg = (fn: (s: StepRecord) => number) =>
      steps.length ? Math.round((steps.reduce((acc, s) => acc + fn(s), 0) / steps.length) * 10) / 10 : 0;

    const report: RunReport = {
      kind: "skydive-native",
      startedAt,
      completedAt: new Date().toISOString(),
      goal: options.goal,
      preset,
      model: this.modelName,
      completed,
      summary,
      abortedReason,
      elapsedSec,
      stepCount: steps.length,
      totalActions,
      avgStepMs: avg((s) => s.totalStepMs),
      avgCaptureMs: avg((s) => s.captureMs),
      avgTtftMs: avg((s) => s.metrics.ttftMs),
      avgTtfaMs: avg((s) => s.metrics.ttfaMs),
      avgTps: avg((s) => s.metrics.tps),
      actionsPerMin: elapsedSec > 0 ? Math.round((totalActions / (elapsedSec / 60)) * 10) / 10 : 0,
      totalPromptTokens: totalPrompt,
      totalCachedTokens: totalCached,
      totalOutputTokens: totalOutput,
      totalCostUsd: Math.round(totalCost * 1e6) / 1e6,
      steps,
    };

    if (options.recordPath) {
      fs.mkdirSync(path.dirname(options.recordPath), { recursive: true });
      fs.writeFileSync(options.recordPath, JSON.stringify(report, null, 2));
    }
    return report;
  }

  async close(): Promise<void> {
    if (this.ownsGameScaling && this.gameScaling) await this.gameScaling.close();
    if (this.ownsDexter && this.dexter) await this.dexter.close();
    if (this.ownsCaptureDaemon) await this.captureDaemon.close();
    if (this.ownsExecDaemon) await this.execDaemon.close();
  }
}
