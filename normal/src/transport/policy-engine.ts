import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { PolicyDecision, PolicyEvaluationInput } from "../shared/protocol.js";

export interface ApprovalRecord {
  actionDigest: string;
  surface: string;
  method: string;
  app?: string;
  url?: string;
  scope: "session" | "persistent";
  sessionId?: string;
  createdAt: string;
}

export interface PolicyEngineOptions {
  persistentStorePath?: string;
  deniedProcesses?: string[];
  additionalDeniedProcesses?: string[];
  deniedUrlPrefixes?: string[];
  additionalDeniedUrlPrefixes?: string[];
}

const DEFAULT_DENIED_PROCESSES = [
  "1password",
  "1password.exe",
  "keepass",
  "keepass.exe",
  "bitwarden",
  "bitwarden.exe",
  "credentialuibroker",
  "credentialuibroker.exe",
  "consent.exe",
  "logonui.exe",
];

const DEFAULT_DENIED_URL_PREFIXES = ["file://", "chrome://settings/passwords"];

type ApprovalScope = "session" | "persistent";

interface PersistentStoreFile {
  version: 1;
  approvals: Record<string, ApprovalRecord>;
}

export class PolicyEngine {
  private readonly persistentStorePath: string;
  private readonly deniedProcesses: Set<string>;
  private readonly deniedUrlPrefixes: string[];
  private readonly sessionApprovals = new Map<string, ApprovalRecord>();
  private persistentApprovals = new Map<string, ApprovalRecord>();

  constructor(options: PolicyEngineOptions = {}) {
    this.persistentStorePath =
      options.persistentStorePath ?? path.join(os.homedir(), ".open-cua", "approvals.json");
    this.deniedProcesses = new Set(
      [...(options.deniedProcesses ?? DEFAULT_DENIED_PROCESSES), ...(options.additionalDeniedProcesses ?? [])].map(normalizeProcessName),
    );
    this.deniedUrlPrefixes = [
      ...(options.deniedUrlPrefixes ?? DEFAULT_DENIED_URL_PREFIXES),
      ...(options.additionalDeniedUrlPrefixes ?? []),
    ].map((value) => value.toLowerCase());
    this.loadPersistentApprovals();
  }

  evaluate(input: PolicyEvaluationInput): PolicyDecision {
    const actionDigest = this.actionDigest(input);
    const denied = this.denialFor(input);
    if (denied) {
      return denied;
    }

    const highRisk = this.highRiskReason(input);
    if (highRisk) {
      return {
        kind: "confirm",
        riskLevel: "high",
        reason: highRisk,
        actionDigest,
        allowPersistentApproval: false,
      };
    }

    const sessionKey = this.sessionKey(input, actionDigest);
    if (this.sessionApprovals.has(sessionKey)) {
      return { kind: "allow", source: "session" };
    }
    if (this.persistentApprovals.has(actionDigest)) {
      return { kind: "allow", source: "persistent" };
    }

    return {
      kind: "confirm",
      riskLevel: isPassiveMethod(input.method) ? "low" : "medium",
      reason: isPassiveMethod(input.method)
        ? "Computer Use wants to inspect the screen or system state."
        : "Computer Use wants to control an application or perform input.",
      actionDigest,
      allowPersistentApproval: true,
    };
  }

  actionDigest(input: PolicyEvaluationInput): string {
    const boundAction = {
      surface: input.surface,
      method: input.method,
      app: input.app ?? null,
      url: input.url ?? null,
      params: input.params ?? {},
    };
    return createHash("sha256").update(stableStringify(boundAction), "utf8").digest("hex");
  }

  recordApproval(input: PolicyEvaluationInput, scope: "session" | "always" | "persistent" = "session"): ApprovalRecord {
    const actionDigest = this.actionDigest(input);
    const normalizedScope: ApprovalScope = scope === "session" ? "session" : "persistent";
    const record: ApprovalRecord = {
      actionDigest,
      surface: input.surface,
      method: input.method,
      ...(input.app ? { app: input.app } : {}),
      ...(input.url ? { url: input.url } : {}),
      scope: normalizedScope,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      createdAt: new Date().toISOString(),
    };

    if (normalizedScope === "session") {
      this.sessionApprovals.set(this.sessionKey(input, actionDigest), record);
    } else {
      this.persistentApprovals.set(actionDigest, record);
      this.savePersistentApprovals();
    }
    return record;
  }

  revokeApproval(actionDigest: string, scope: "session" | "persistent" | "both" = "both"): boolean {
    let removed = false;
    if (scope === "session" || scope === "both") {
      for (const key of Array.from(this.sessionApprovals.keys())) {
        if (key.endsWith(`:${actionDigest}`)) {
          removed = this.sessionApprovals.delete(key) || removed;
        }
      }
    }
    if (scope === "persistent" || scope === "both") {
      const persistentRemoved = this.persistentApprovals.delete(actionDigest);
      if (persistentRemoved) {
        removed = true;
        this.savePersistentApprovals();
      }
    }
    return removed;
  }

  listApprovals(scope: "session" | "persistent" | "all" = "all"): ApprovalRecord[] {
    const session = scope === "persistent" ? [] : Array.from(this.sessionApprovals.values());
    const persistent = scope === "session" ? [] : Array.from(this.persistentApprovals.values());
    return [...session, ...persistent].map((record) => ({ ...record }));
  }

  private denialFor(input: PolicyEvaluationInput): Extract<PolicyDecision, { kind: "deny" }> | null {
    const processCandidates = [input.app, input.processName, input.displayName]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(normalizeProcessName);
    for (const candidate of processCandidates) {
      if (this.deniedProcesses.has(candidate) || this.deniedProcesses.has(candidate.replace(/\.exe$/, ""))) {
        return {
          kind: "deny",
          reason: "Credential managers, Windows security prompts, and sign-in surfaces are not eligible for Computer Use control.",
          rule: "sensitive-process-denylist",
        };
      }
    }

    const url = input.url?.toLowerCase();
    if (url) {
      for (const prefix of this.deniedUrlPrefixes) {
        if (url.startsWith(prefix)) {
          return {
            kind: "deny",
            reason: "This URL or browser security surface is denied by policy.",
            rule: "sensitive-url-denylist",
          };
        }
      }
    }
    return null;
  }

  private highRiskReason(input: PolicyEvaluationInput): string | null {
    const method = input.method.toLowerCase();
    const text = `${method}\n${input.url ?? ""}\n${input.windowTitle ?? ""}\n${stableStringify(input.params ?? {})}`.toLowerCase();

    if (/\b(captcha|recaptcha|hcaptcha)\b/.test(text)) {
      return "CAPTCHA or human-verification interaction requires explicit confirmation every time.";
    }
    if (/\b(payment|checkout|credit card|debit card|card number|cvv|purchase|place order|pay now)\b/.test(text)) {
      return "Payment or checkout activity requires explicit confirmation every time.";
    }
    if (/\b(permanently delete|empty trash|format disk|erase all|irreversible|rm -rf)\b/.test(text)) {
      return "Potentially irreversible deletion or erasure requires explicit confirmation every time.";
    }
    if (/\b(password|passcode|one-time code|otp|2fa|mfa|security code|credential)\b/.test(text)) {
      return "Credential or authentication-code entry requires explicit confirmation every time.";
    }
    if (/clipboard|paste|upload|download|file transfer|drag file|drop file/.test(text)) {
      return "Clipboard or file-transfer activity requires explicit confirmation every time.";
    }
    return null;
  }

  private sessionKey(input: PolicyEvaluationInput, actionDigest: string): string {
    return `${input.sessionId ?? ""}:${actionDigest}`;
  }

  private loadPersistentApprovals(): void {
    try {
      const raw = fs.readFileSync(this.persistentStorePath, "utf8");
      const parsed = JSON.parse(raw) as PersistentStoreFile;
      if (parsed.version !== 1 || !parsed.approvals || typeof parsed.approvals !== "object") {
        return;
      }
      this.persistentApprovals = new Map(
        Object.values(parsed.approvals)
          .filter((record) => typeof record.actionDigest === "string")
          .map((record) => [record.actionDigest, record]),
      );
    } catch {
      this.persistentApprovals = new Map();
    }
  }

  private savePersistentApprovals(): void {
    const directory = path.dirname(this.persistentStorePath);
    fs.mkdirSync(directory, { recursive: true });
    const contents: PersistentStoreFile = {
      version: 1,
      approvals: Object.fromEntries(this.persistentApprovals),
    };
    fs.writeFileSync(this.persistentStorePath, `${JSON.stringify(contents, null, 2)}\n`, "utf8");
  }
}

function normalizeProcessName(value: string): string {
  return path.basename(value.trim().toLowerCase());
}

function isPassiveMethod(method: string): boolean {
  return /^(get_|list_|diagnostic_|service_info|ping)/.test(method);
}

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return "null";
  }
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}
