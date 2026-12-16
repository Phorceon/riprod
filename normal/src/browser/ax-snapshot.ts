import { randomUUID } from "node:crypto";
import {
  StaleReferenceError,
  type BrowserAxSnapshot,
  type DocumentKey,
} from "../shared/index.js";

export interface AxValueLike {
  type?: string;
  value?: unknown;
}

export interface AxPropertyLike {
  name?: string;
  value?: AxValueLike;
}

export interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValueLike;
  name?: AxValueLike;
  value?: AxValueLike;
  properties?: AxPropertyLike[];
  childIds?: string[];
  backendDOMNodeId?: number;
  parentId?: string;
}

export interface BuildAxSnapshotMeta {
  browserId: string;
  tabId: string;
  sessionId: string;
  documentKey: DocumentKey;
  revision: number;
  url: string;
  title: string;
  snapshotId?: string;
  capturedAt?: number;
  maxNodes?: number;
  maxChars?: number;
}

export interface AxElementEntry {
  backendDOMNodeId: number;
  role: string;
  name: string;
}

export interface BuildAxSnapshotResult {
  snapshot: BrowserAxSnapshot;
  elements: Map<number, AxElementEntry>;
}

interface NormalizedNode {
  role: string;
  name: string;
  states: string[];
  backendDOMNodeId: number;
  ignored: boolean;
  children: NormalizedNode[];
}

const DEFAULT_MAX_NODES = 300;
const DEFAULT_MAX_CHARS = 20_000;
const TRUNCATION_MARKER = "[truncated: output limit reached]";

const INDEXABLE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "treeitem",
  "heading",
]);

const GENERIC_ROLES = new Set([
  "generic",
  "group",
  "none",
  "presentation",
  "ignored",
  "container",
  "div",
  "section",
]);

const TEXT_ROLES = new Set(["text", "statictext", "inlinetextbox", "labeltext"]);
const STATE_ORDER = ["focused", "selected", "expanded", "checked", "disabled", "required"] as const;

function valueText(value: AxValueLike | undefined): string {
  const raw = value?.value;
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

function normalizeRole(value: AxValueLike | undefined): string {
  const raw = valueText(value).toLowerCase().replace(/[\s_-]+/g, "");
  if (!raw) return "generic";
  if (raw === "statictext" || raw === "inlinetextbox" || raw === "labeltext") return "text";
  if (raw === "pushbutton") return "button";
  if (raw === "input" || raw === "textarea") return "textbox";
  return raw;
}

function truthyState(value: AxValueLike | undefined): string | null {
  const raw = value?.value;
  if (raw === true) return "true";
  if (typeof raw === "string" && raw !== "false" && raw !== "0" && raw.length > 0) return raw;
  if (typeof raw === "number" && raw !== 0) return String(raw);
  return null;
}

function collectStates(node: RawAxNode): string[] {
  const found = new Map<string, string>();
  for (const property of node.properties ?? []) {
    if (!property.name) continue;
    const key = property.name.toLowerCase();
    const state = truthyState(property.value);
    if (state) found.set(key, state);
  }
  const result: string[] = [];
  for (const name of STATE_ORDER) {
    const value = found.get(name);
    if (value === "true") result.push(name);
    else if (value) result.push(`${name}=${value}`);
  }
  return result;
}

function normalizeNodes(nodes: RawAxNode[]): { roots: NormalizedNode[] } {
  const byId = new Map<string, RawAxNode>();
  const order = new Map<string, number>();
  nodes.forEach((node, index) => {
    byId.set(node.nodeId, node);
    order.set(node.nodeId, index);
  });

  const visiting = new Set<string>();
  const converted = new Map<string, NormalizedNode>();
  const convert = (raw: RawAxNode): NormalizedNode => {
    const existing = converted.get(raw.nodeId);
    if (existing) return existing;
    if (visiting.has(raw.nodeId)) {
      return {
        role: "generic",
        name: "",
        states: [],
        backendDOMNodeId: raw.backendDOMNodeId ?? 0,
        ignored: true,
        children: [],
      };
    }
    visiting.add(raw.nodeId);
    const children = (raw.childIds ?? [])
      .map((childId) => byId.get(childId))
      .filter((child): child is RawAxNode => Boolean(child))
      .sort((a, b) => (order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0))
      .map(convert);
    visiting.delete(raw.nodeId);

    const normalized: NormalizedNode = {
      role: normalizeRole(raw.role),
      name: valueText(raw.name),
      states: collectStates(raw),
      backendDOMNodeId: raw.backendDOMNodeId ?? 0,
      ignored: raw.ignored === true,
      children,
    };
    converted.set(raw.nodeId, normalized);
    return normalized;
  };

  const referenced = new Set(nodes.flatMap((node) => node.childIds ?? []));
  const roots = nodes
    .filter((node) => !referenced.has(node.nodeId))
    .sort((a, b) => (order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0))
    .map(convert);

  return { roots };
}

function isIndexable(node: NormalizedNode): boolean {
  return INDEXABLE_ROLES.has(node.role);
}

function shouldKeep(node: NormalizedNode): boolean {
  if (isIndexable(node)) return true;
  if (TEXT_ROLES.has(node.role)) return node.name.length > 0;
  if (node.ignored && node.states.length === 0) return false;
  if (GENERIC_ROLES.has(node.role)) return node.states.length > 0;
  if (node.role === "document" || node.role === "main" || node.role === "form") return true;
  return node.name.length > 0 || node.states.length > 0;
}

function flattenNode(node: NormalizedNode, parent?: NormalizedNode): NormalizedNode[] {
  const flattenedChildren = node.children.flatMap((child) => flattenNode(child, node));
  node.children = mergeAdjacentText(flattenedChildren);

  const duplicateText =
    parent &&
    TEXT_ROLES.has(node.role) &&
    TEXT_ROLES.has(parent.role) &&
    node.children.length === 0 &&
    node.name.length > 0 &&
    (parent.name === node.name || parent.name.includes(node.name));

  if (duplicateText || !shouldKeep(node)) return node.children;
  return [node];
}

function mergeAdjacentText(nodes: NormalizedNode[]): NormalizedNode[] {
  const merged: NormalizedNode[] = [];
  for (const node of nodes) {
    const previous = merged[merged.length - 1];
    const isTextLeaf = TEXT_ROLES.has(node.role) && node.children.length === 0 && !isIndexable(node);
    const previousIsTextLeaf =
      previous && TEXT_ROLES.has(previous.role) && previous.children.length === 0 && !isIndexable(previous);
    if (isTextLeaf && previousIsTextLeaf) {
      if (node.name && node.name !== previous.name && !previous.name.endsWith(node.name)) {
        previous.name = [previous.name, node.name].filter(Boolean).join(" ");
      }
      previous.states = Array.from(new Set([...previous.states, ...node.states]));
    } else {
      merged.push(node);
    }
  }
  return merged;
}

function formatLine(node: NormalizedNode, depth: number, index: number | null): string {
  const indexText = index === null ? "" : `[${index}] `;
  const nameText = node.name ? ` ${JSON.stringify(node.name)}` : "";
  const stateText = node.states.length > 0 ? ` (${node.states.join(", ")})` : "";
  return `${"  ".repeat(depth)}${indexText}${node.role}${nameText}${stateText}`;
}

export function buildCompactAxSnapshot(nodes: RawAxNode[], meta: BuildAxSnapshotMeta): BuildAxSnapshotResult {
  const { roots } = normalizeNodes(nodes);
  const flattenedRoots = mergeAdjacentText(roots.flatMap((root) => flattenNode(root)));
  const maxNodes = Math.max(1, meta.maxNodes ?? DEFAULT_MAX_NODES);
  const maxChars = Math.max(TRUNCATION_MARKER.length, meta.maxChars ?? DEFAULT_MAX_CHARS);
  const renderedLines: Array<{ text: string; elementIndex: number | null; entry: AxElementEntry | null }> = [];
  let nextElementIndex = 1;

  const visit = (node: NormalizedNode, depth: number): void => {
    const elementIndex = isIndexable(node) ? nextElementIndex++ : null;
    const entry =
      elementIndex === null
        ? null
        : {
            backendDOMNodeId: node.backendDOMNodeId,
            role: node.role,
            name: node.name,
          };
    renderedLines.push({ text: formatLine(node, depth, elementIndex), elementIndex, entry });
    for (const child of node.children) visit(child, depth + 1);
  };

  for (const root of flattenedRoots) visit(root, 0);

  const chosen = renderedLines.slice(0, maxNodes);
  let truncated = renderedLines.length > maxNodes;
  let outputLength = 0;
  let cutoff = 0;
  for (; cutoff < chosen.length; cutoff++) {
    const separatorLength = cutoff > 0 ? 1 : 0;
    const nextLength = outputLength + separatorLength + chosen[cutoff].text.length;
    if (nextLength > maxChars) {
      truncated = true;
      break;
    }
    outputLength = nextLength;
  }
  const visibleLines = chosen.slice(0, cutoff);

  const joinedLength = () => visibleLines.reduce((total, line, index) => total + line.text.length + (index > 0 ? 1 : 0), 0);
  if (truncated) {
    while (visibleLines.length > 0 && joinedLength() + 1 + TRUNCATION_MARKER.length > maxChars) {
      visibleLines.pop();
    }
    visibleLines.push({ text: TRUNCATION_MARKER, elementIndex: null, entry: null });
  }

  const elements = new Map<number, AxElementEntry>();
  for (const line of visibleLines) {
    if (line.elementIndex !== null && line.entry) elements.set(line.elementIndex, line.entry);
  }
  const lines = visibleLines.map((line) => line.text);

  const snapshot: BrowserAxSnapshot = {
    browserId: meta.browserId,
    tabId: meta.tabId,
    sessionId: meta.sessionId,
    snapshotId: meta.snapshotId ?? `ax-${randomUUID()}`,
    documentKey: { ...meta.documentKey },
    revision: meta.revision,
    url: meta.url,
    title: meta.title,
    tree: lines.join("\n"),
    elementCount: elements.size,
    capturedAt: meta.capturedAt ?? Date.now(),
  };
  return { snapshot, elements };
}

export interface ResolvedAxElement extends AxElementEntry {
  elementIndex: number;
  snapshotId: string;
  documentKey: DocumentKey;
  revision: number;
}

interface SnapshotRecord {
  snapshot: BrowserAxSnapshot;
  elements: Map<number, AxElementEntry>;
  invalidatedReason: string | null;
  tabClosed: boolean;
}

function registryKey(tabId: string, sessionId: string): string {
  return `${sessionId}\u0000${tabId}`;
}

export class SnapshotRegistry {
  private readonly records = new Map<string, SnapshotRecord>();

  store(snapshot: BrowserAxSnapshot, elements: Map<number, AxElementEntry>): void {
    this.records.set(registryKey(snapshot.tabId, snapshot.sessionId), {
      snapshot: { ...snapshot, documentKey: { ...snapshot.documentKey } },
      elements: new Map(elements),
      invalidatedReason: null,
      tabClosed: false,
    });
  }

  getLatest(tabId: string, sessionId: string): BrowserAxSnapshot | null {
    const record = this.records.get(registryKey(tabId, sessionId));
    if (!record || record.invalidatedReason || record.tabClosed) return null;
    return record.snapshot;
  }

  invalidate(tabId: string, sessionId: string, reason = "document-changed"): void {
    const record = this.records.get(registryKey(tabId, sessionId));
    if (record) record.invalidatedReason = reason;
  }

  invalidateDocument(
    tabId: string,
    sessionId: string,
    documentKey?: DocumentKey,
    reason = "document-navigated",
  ): void {
    const record = this.records.get(registryKey(tabId, sessionId));
    if (!record) return;
    if (
      !documentKey ||
      (record.snapshot.documentKey.frameId === documentKey.frameId &&
        record.snapshot.documentKey.documentId === documentKey.documentId)
    ) {
      record.invalidatedReason = reason;
    }
  }

  closeTab(tabId: string): void {
    for (const [key, record] of this.records) {
      if (key.endsWith(`\u0000${tabId}`)) record.tabClosed = true;
    }
  }

  resolveElement(
    tabId: string,
    sessionId: string,
    elementIndex: number,
    expectedSnapshotId?: string,
  ): ResolvedAxElement {
    const record = this.records.get(registryKey(tabId, sessionId));
    if (!record) {
      throw new StaleReferenceError(`No accessibility snapshot exists for tab ${tabId}; capture a fresh snapshot`);
    }
    if (record.tabClosed) {
      throw new StaleReferenceError(`Tab ${tabId} is closed; accessibility element ${elementIndex} is stale`);
    }
    if (record.invalidatedReason) {
      throw new StaleReferenceError(
        `Accessibility element ${elementIndex} is stale because the document changed (${record.invalidatedReason})`,
      );
    }
    if (expectedSnapshotId && expectedSnapshotId !== record.snapshot.snapshotId) {
      throw new StaleReferenceError(
        `Accessibility snapshot ${expectedSnapshotId} does not match current snapshot ${record.snapshot.snapshotId}`,
      );
    }

    const element = record.elements.get(elementIndex);
    if (!element) {
      throw new RangeError(`Accessibility element ${elementIndex} is not present in snapshot ${record.snapshot.snapshotId}`);
    }
    return {
      ...element,
      elementIndex,
      snapshotId: record.snapshot.snapshotId,
      documentKey: { ...record.snapshot.documentKey },
      revision: record.snapshot.revision,
    };
  }

  clear(): void {
    this.records.clear();
  }
}
