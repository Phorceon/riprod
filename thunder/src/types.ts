export type Preset = "desktop" | "minecraft";

export interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WindowInfo {
  id: number;
  title: string;
  process: string;
  x: number;
  y: number;
  w: number;
  h: number;
  focused: boolean;
}

export interface Frame {
  seq: number;
  width: number;
  height: number;
  rect: ScreenRect;
  focused?: boolean;
  dhash: string;
  bytesLen: number;
  captureMs: number;
  base64: string;
  dataUrl: string;
}

export type Action =
  | { op: "click"; x: number; y: number; button?: "left" | "right" | "middle"; count?: number }
  | { op: "move"; x: number; y: number }
  | { op: "drag"; from_x: number; from_y: number; to_x: number; to_y: number; steps?: number }
  | { op: "scroll"; x?: number; y?: number; notches: number }
  | { op: "type"; text: string; human?: boolean; wpm?: number; typo_rate?: number }
  | { op: "type_human"; text: string; wpm?: number; typo_rate?: number }
  | { op: "key"; keys: string[] }
  | { op: "hold_key"; key?: string; keys?: string[]; duration_ms: number }
  | { op: "hold_mouse"; button?: "left" | "right"; duration_ms: number }
  | { op: "move_relative"; dx: number; dy: number; steps?: number }
  | { op: "jump_place"; count?: number }
  | { op: "game3d"; instruction: string; seconds?: number; game?: string }
  | { op: "dexter"; instruction: string; timeout_s?: number }
  | { op: "wait"; ms: number }
  | { op: "activate"; window: string | number }
  | { op: "launch"; app: string }
  | { op: "done"; summary?: string };

export interface ProviderRouting {
  only?: string[];
  order?: string[];
  allow_fallbacks?: boolean;
}

export interface CortexConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  preset?: Preset;
  provider?: ProviderRouting;
  reasoningEffort?: "none" | "low" | "medium" | "high";
  imageDetail?: "low" | "high" | "auto";
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  maxRetries?: number;
  historyWindow?: number;
}

export interface StepMetrics {
  ttftMs: number;
  ttfaMs: number;
  decodeMs: number;
  totalLlmMs: number;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  tps: number;
}

export interface StepRecord {
  step: number;
  captureMs: number;
  gapMs: number;
  prefetched: boolean;
  dhashDistance: number;
  stuckCount: number;
  thought?: string;
  actions: Action[];
  execMs: number;
  totalStepMs: number;
  metrics: StepMetrics;
  error?: string;
}

export interface RunOptions {
  goal: string;
  preset?: Preset;
  windowHint?: string | number;
  maxSteps?: number;
  maxSide?: number;
  jpegQuality?: number;
  maxCostUsd?: number;
  maxTotalTokens?: number;
  settleMs?: number;
  asyncPrefetch?: boolean;
  prefetchLeadMs?: number;
  pauseOnExit?: boolean;
  recordPath?: string;
  saveFramesDir?: string;
  signal?: AbortSignal;
  onStep?: (step: StepRecord) => void;
}

export interface RunReport {
  kind: "skydive-native";
  startedAt: string;
  completedAt: string;
  goal: string;
  preset: Preset;
  model: string;
  completed: boolean;
  summary: string;
  abortedReason?: string;
  elapsedSec: number;
  stepCount: number;
  totalActions: number;
  avgStepMs: number;
  avgCaptureMs: number;
  avgTtftMs: number;
  avgTtfaMs: number;
  avgTps: number;
  actionsPerMin: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  steps: StepRecord[];
}
