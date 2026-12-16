import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { inspect } from "node:util";
import { createRequire, isBuiltin } from "node:module";
import type { NodeReplUserApi, OutputEvent, TrustedServiceRequest, TurnMetadata } from "../shared/index.js";
import { TrustedServiceBridge } from "./trusted-bridge.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64_000;
const TRUNCATION_NOTE = "[output truncated]";
const RESULT_IDENTIFIER = "__openCuaCellResult";

export interface ReplKernelOptions {
  bridge?: TrustedServiceBridge;
  cwd?: string;
  tmpDir?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  extraEnvKeys?: string[];
  bannerCode?: string;
  maxOutputChars?: number;
  defaultTimeoutMs?: number;
  moduleDirs?: string[];
}

export interface ReplExecuteOptions {
  timeoutMs?: number;
  meta?: TurnMetadata;
  title?: string;
}

export interface ReplExecuteResult {
  isError: boolean;
  value?: unknown;
  error?: string;
  outputs: OutputEvent[];
  durationMs: number;
  timedOut?: boolean;
}

interface Token {
  value: string;
  start: number;
  end: number;
  braceDepth: number;
  parenDepth: number;
  bracketDepth: number;
  newlineBefore: boolean;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function isIdentifierStart(ch: string): boolean {
  return /[$_\p{ID_Start}]/u.test(ch);
}

function isIdentifierPart(ch: string): boolean {
  return /[$\u200c\u200d\p{ID_Continue}]/u.test(ch);
}

function scanQuoted(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
    } else if (source[i] === quote) {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return source.length;
}

function scanTemplateEnd(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      return i + 1;
    }
    if (ch === "$" && source[i + 1] === "{") {
      i = skipTemplateExpression(source, i + 2);
      continue;
    }
    i += 1;
  }
  return source.length;
}

function skipTemplateExpression(source: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = scanQuoted(source, i, ch);
      continue;
    }
    if (ch === "`") {
      i = scanTemplateEnd(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return source.length;
}

function scanRegexEnd(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      i += 1;
      while (i < source.length && /[a-z]/i.test(source[i])) {
        i += 1;
      }
      return i;
    } else if (ch === "\n") {
      return i;
    }
    i += 1;
  }
  return source.length;
}

function regexCanStart(previous: Token | undefined): boolean {
  if (!previous) {
    return true;
  }
  if (["(", "{", "[", ",", ";", "=", ":", "!", "?", "+", "-", "*", "/", "%", "&", "|", "^", "~", "<", ">"].includes(previous.value)) {
    return true;
  }
  return ["return", "throw", "case", "typeof", "void", "delete", "in", "of", "yield", "await", "else", "do"].includes(previous.value);
}

function lexJavaScript(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < source.length) {
    let whitespaceNewline = false;
    while (i < source.length) {
      const ch = source[i];
      if (/\s/.test(ch)) {
        whitespaceNewline ||= ch === "\n" || ch === "\r";
        i += 1;
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        const end = source.indexOf("\n", i + 2);
        i = end === -1 ? source.length : end;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        const end = source.indexOf("*/", i + 2);
        const commentEnd = end === -1 ? source.length : end + 2;
        whitespaceNewline ||= source.slice(i, commentEnd).includes("\n");
        i = commentEnd;
        continue;
      }
      break;
    }
    if (i >= source.length) {
      break;
    }

    const start = i;
    const tokenNewlineBefore = whitespaceNewline;
    const ch = source[i];
    let value = "";

    if (isIdentifierStart(ch)) {
      i += 1;
      while (i < source.length && isIdentifierPart(source[i])) {
        i += 1;
      }
      value = source.slice(start, i);
    } else if (ch === "'" || ch === '"') {
      i = scanQuoted(source, i, ch);
      value = source.slice(start, i);
    } else if (ch === "`") {
      i = scanTemplateEnd(source, i);
      value = source.slice(start, i);
    } else if (/\d/.test(ch) || (ch === "." && /\d/.test(source[i + 1] ?? ""))) {
      i += 1;
      while (i < source.length && /[\w.]/.test(source[i])) {
        i += 1;
      }
      value = source.slice(start, i);
    } else if (ch === "/" && regexCanStart(tokens[tokens.length - 1])) {
      i = scanRegexEnd(source, i);
      value = source.slice(start, i);
    } else {
      const three = source.slice(i, i + 3);
      const two = source.slice(i, i + 2);
      if (["===", "!==", "**=", "<<=", ">>=", ">>>", "...", "??="].includes(three)) {
        value = three;
        i += 3;
      } else if (["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "++", "--", "<<", ">>", "**"].includes(two)) {
        value = two;
        i += 2;
      } else {
        value = ch;
        i += 1;
      }
    }

    const token: Token = {
      value,
      start,
      end: i,
      braceDepth,
      parenDepth,
      bracketDepth,
      newlineBefore: tokenNewlineBefore,
    };
    tokens.push(token);

    if (value === "{") braceDepth += 1;
    if (value === "}") braceDepth = Math.max(0, braceDepth - 1);
    if (value === "(") parenDepth += 1;
    if (value === ")") parenDepth = Math.max(0, parenDepth - 1);
    if (value === "[") bracketDepth += 1;
    if (value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
  }
  return tokens;
}

function atTopLevel(token: Token): boolean {
  return token.braceDepth === 0 && token.parenDepth === 0 && token.bracketDepth === 0;
}

function previousToken(tokens: Token[], index: number): Token | undefined {
  return index > 0 ? tokens[index - 1] : undefined;
}

function closesTopLevelBlock(token: Token): boolean {
  return token.value === "}" && token.braceDepth === 1 && token.parenDepth === 0 && token.bracketDepth === 0;
}

function isStatementStart(tokens: Token[], index: number): boolean {
  const previous = previousToken(tokens, index);
  if (!previous) {
    return true;
  }
  return (previous.value === ";" && atTopLevel(previous)) || closesTopLevelBlock(previous);
}

function addEdit(edits: Edit[], start: number, end: number, text: string): void {
  edits.push({ start, end, text });
}

function isBindingIdentifier(token: Token | undefined): boolean {
  return token !== undefined && /^[A-Za-z_$][\w$]*$/.test(token.value) && !["true", "false", "null", "undefined"].includes(token.value);
}

interface BindingParse {
  names: string[];
  next: number;
}

function skipBalancedToken(tokens: Token[], index: number, open: string, close: string): number {
  let depth = 0;
  for (let i = index; i < tokens.length; i++) {
    if (tokens[i].value === open) {
      depth += 1;
    } else if (tokens[i].value === close) {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return tokens.length;
}

function skipPatternDefault(tokens: Token[], index: number, terminators: Set<string>): number {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = index; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (paren === 0 && brace === 0 && bracket === 0 && terminators.has(value)) {
      return i;
    }
    if (value === "(") paren += 1;
    if (value === ")") paren -= 1;
    if (value === "{") brace += 1;
    if (value === "}") brace -= 1;
    if (value === "[") bracket += 1;
    if (value === "]") bracket -= 1;
  }
  return tokens.length;
}

function parseBindingPattern(tokens: Token[], index: number): BindingParse | undefined {
  const token = tokens[index];
  if (!token) {
    return undefined;
  }

  if (isBindingIdentifier(token)) {
    return { names: [token.value], next: index + 1 };
  }

  if (token.value === "[") {
    const names: string[] = [];
    let i = index + 1;
    while (i < tokens.length && tokens[i].value !== "]") {
      if (tokens[i].value === ",") {
        i += 1;
        continue;
      }
      if (tokens[i].value === "...") {
        i += 1;
      }
      const nested = parseBindingPattern(tokens, i);
      if (!nested) {
        return undefined;
      }
      names.push(...nested.names);
      i = nested.next;
      if (tokens[i]?.value === "=") {
        i = skipPatternDefault(tokens, i + 1, new Set([",", "]"]));
      }
      if (tokens[i]?.value === ",") {
        i += 1;
      }
    }
    return tokens[i]?.value === "]" ? { names, next: i + 1 } : undefined;
  }

  if (token.value === "{") {
    const names: string[] = [];
    let i = index + 1;
    while (i < tokens.length && tokens[i].value !== "}") {
      if (tokens[i].value === ",") {
        i += 1;
        continue;
      }

      if (tokens[i].value === "...") {
        const rest = parseBindingPattern(tokens, i + 1);
        if (!rest) {
          return undefined;
        }
        names.push(...rest.names);
        i = rest.next;
      } else {
        let shorthandName: string | undefined;
        if (isBindingIdentifier(tokens[i])) {
          shorthandName = tokens[i].value;
          i += 1;
        } else if (tokens[i].value === "[") {
          i = skipBalancedToken(tokens, i, "[", "]");
        } else {
          i += 1;
        }

        if (tokens[i]?.value === ":") {
          const nested = parseBindingPattern(tokens, i + 1);
          if (!nested) {
            return undefined;
          }
          names.push(...nested.names);
          i = nested.next;
        } else if (shorthandName) {
          names.push(shorthandName);
        }
      }

      if (tokens[i]?.value === "=") {
        i = skipPatternDefault(tokens, i + 1, new Set([",", "}"]));
      }
      if (tokens[i]?.value === ",") {
        i += 1;
      }
    }
    return tokens[i]?.value === "}" ? { names, next: i + 1 } : undefined;
  }

  return undefined;
}

function skipInitializer(tokens: Token[], index: number): number {
  return skipPatternDefault(tokens, index, new Set([",", ";"]));
}

function collectVariableDeclaration(tokens: Token[], keywordIndex: number): string[] {
  const names: string[] = [];
  let i = keywordIndex + 1;
  while (i < tokens.length) {
    const binding = parseBindingPattern(tokens, i);
    if (!binding) {
      break;
    }
    names.push(...binding.names);
    i = binding.next;
    if (tokens[i]?.value === "=") {
      i = skipInitializer(tokens, i + 1);
    }
    if (tokens[i]?.value !== ",") {
      break;
    }
    i += 1;
  }
  return names;
}

function persistentBindingNames(tokens: Token[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!atTopLevel(token) || previousToken(tokens, i)?.value === ".") {
      continue;
    }

    if (token.value === "const" || token.value === "let" || token.value === "var") {
      names.push(...collectVariableDeclaration(tokens, i));
      continue;
    }

    if (token.value === "class" && isStatementStart(tokens, i) && isBindingIdentifier(tokens[i + 1])) {
      names.push(tokens[i + 1].value);
      continue;
    }

    if (token.value === "function" && isStatementStart(tokens, i)) {
      let nameIndex = i + 1;
      if (tokens[nameIndex]?.value === "*") {
        nameIndex += 1;
      }
      if (isBindingIdentifier(tokens[nameIndex])) {
        names.push(tokens[nameIndex].value);
      }
      continue;
    }

    if (token.value === "async" && tokens[i + 1]?.value === "function" && isStatementStart(tokens, i)) {
      let nameIndex = i + 2;
      if (tokens[nameIndex]?.value === "*") {
        nameIndex += 1;
      }
      if (isBindingIdentifier(tokens[nameIndex])) {
        names.push(tokens[nameIndex].value);
      }
    }
  }
  return [...new Set(names)];
}

function continuesPreviousExpression(previous: Token | undefined, current: Token): boolean {
  if (!previous) {
    return false;
  }
  if (["const", "let", "var", "function", "class", "async"].includes(previous.value)) {
    return true;
  }
  if ([".", ",", ";", "(", "[", "{", ":", "?", "=", "=>", "+", "-", "*", "/", "%", "&&", "||", "??", "&", "|", "^", "!", "~", "typeof", "void", "delete", "await", "new", "in", "of", "instanceof"].includes(previous.value)) {
    return true;
  }
  if ([".", ",", ";", "(", "[", "`", ":", "?", "+", "-", "*", "/", "%", "&&", "||", "??", "&", "|", "^", "=>", ")", "]", "}", "instanceof", "in", "of"].includes(current.value)) {
    return true;
  }
  return false;
}

function expressionEdit(tokens: Token[]): Edit[] | undefined {
  if (tokens.length === 0) {
    return undefined;
  }

  let startIndex = 0;
  let lastCompletedStart = -1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (i > startIndex && token.newlineBefore && atTopLevel(token) && !continuesPreviousExpression(tokens[i - 1], token)) {
      startIndex = i;
    }
    if (token.value === ";" && atTopLevel(token)) {
      if (i > startIndex) {
        lastCompletedStart = startIndex;
      }
      startIndex = i + 1;
    }
  }

  const finalStart = startIndex < tokens.length ? startIndex : lastCompletedStart;
  if (finalStart < 0 || finalStart >= tokens.length) {
    return undefined;
  }

  let finalEndExclusive = tokens.length;
  if (tokens[tokens.length - 1]?.value === ";" && atTopLevel(tokens[tokens.length - 1])) {
    finalEndExclusive = tokens.length - 1;
  }
  if (finalStart >= finalEndExclusive) {
    return undefined;
  }

  const first = tokens[finalStart];
  const last = tokens[finalEndExclusive - 1];
  const disqualified = new Set([
    "const", "let", "var", "function", "class", "if", "for", "while", "switch", "try",
    "catch", "finally", "throw", "return", "break", "continue", "do", "import", "export",
    "debugger", "{",
  ]);
  if (disqualified.has(first.value)) {
    return undefined;
  }
  if (first.value === "async" && tokens[finalStart + 1]?.value === "function") {
    return undefined;
  }

  return [
    { start: first.start, end: first.start, text: `${RESULT_IDENTIFIER} = (` },
    { start: last.end, end: last.end, text: ")" },
  ];
}

function isLiteralPropertyName(tokens: Token[], index: number): boolean {
  const previous = previousToken(tokens, index);
  const next = tokens[index + 1];
  return next?.value === ":" && (previous?.value === "{" || previous?.value === ",");
}

function findOpeningBraceIndex(tokens: Token[], index: number): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (tokens[i].value === "}") {
      depth += 1;
    } else if (tokens[i].value === "{") {
      if (depth === 0) {
        return i;
      }
      depth -= 1;
    }
  }
  return -1;
}

function findClosingParenIndex(tokens: Token[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    if (tokens[i].value === "(") {
      depth += 1;
    } else if (tokens[i].value === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function isObjectOrClassBrace(tokens: Token[], openBraceIndex: number): boolean {
  const previous = previousToken(tokens, openBraceIndex);
  if (!previous) {
    return false;
  }
  if (["=", "(", "[", ",", ":", "?", "return", "throw", "case", "typeof", "void", "delete", "await", "&&", "||", "??", "!", "~"].includes(previous.value)) {
    return true;
  }
  for (let i = openBraceIndex - 1; i >= 0; i--) {
    if (tokens[i].value === "class") {
      return true;
    }
    if ((tokens[i].value === ";" && atTopLevel(tokens[i])) || closesTopLevelBlock(tokens[i])) {
      return false;
    }
  }
  return false;
}

function isKeywordMethodDefinition(tokens: Token[], index: number): boolean {
  if (tokens[index + 1]?.value !== "(") {
    return false;
  }
  const closingParen = findClosingParenIndex(tokens, index + 1);
  if (closingParen === -1 || tokens[closingParen + 1]?.value !== "{") {
    return false;
  }
  const openBrace = findOpeningBraceIndex(tokens, index);
  return openBrace !== -1 && isObjectOrClassBrace(tokens, openBrace);
}

export function transformCellSource(source: string): string {
  const tokens = lexJavaScript(source);
  const edits: Edit[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      token.value !== "import" ||
      previousToken(tokens, i)?.value === "." ||
      isLiteralPropertyName(tokens, i) ||
      isKeywordMethodDefinition(tokens, i)
    ) {
      continue;
    }
    const next = tokens[i + 1];
    if (next?.value === "(") {
      addEdit(edits, token.start, token.end, "importModule");
    } else {
      throw new SyntaxError("Static import statements are not supported in REPL cells; use await importModule(specifier)");
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    if (
      tokens[i].value === "export" &&
      previousToken(tokens, i)?.value !== "." &&
      !isLiteralPropertyName(tokens, i) &&
      !isKeywordMethodDefinition(tokens, i)
    ) {
      throw new SyntaxError("export statements are not supported in REPL cells");
    }
  }

  const bindingNames = persistentBindingNames(tokens);
  const expressionEdits = expressionEdit(tokens);
  if (Array.isArray(expressionEdits)) {
    edits.push(...expressionEdits);
  }

  const ordered = edits
    .filter((edit, index) => edits.findIndex((other) => other.start === edit.start && other.end === edit.end) === index)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let output = "";
  let cursor = 0;
  for (const edit of ordered) {
    if (edit.start < cursor) {
      continue;
    }
    output += source.slice(cursor, edit.start);
    output += edit.text;
    cursor = edit.end;
  }
  output += source.slice(cursor);

  const persistBindings = bindingNames
    .map((name) => `globalThis[${JSON.stringify(name)}] = ${name};`)
    .join("\n");
  return `let ${RESULT_IDENTIFIER};\n${output}\n;\n${persistBindings}\nreturn ${RESULT_IDENTIFIER};`;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return inspect(value, { depth: 4, colors: false, compact: 3, breakLength: 100 });
}

function detectImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

function extractImageReference(value: unknown): unknown {
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["url", "data_url", "image_url"]) {
    if (typeof record[key] === "string") {
      return record[key];
    }
    if (record[key] && typeof record[key] === "object") {
      const nested = extractImageReference(record[key]);
      if (typeof nested === "string") {
        return nested;
      }
    }
  }
  return value;
}

function fileUrlForPath(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, "/");
  return `file:///${encodeURI(normalized).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

function pathFromFileUrl(specifier: string): string {
  let pathname = decodeURIComponent(specifier.slice("file://".length));
  if (/^\/[A-Za-z]:\//.test(pathname)) {
    pathname = pathname.slice(1);
  }
  return pathname.replace(/\//g, path.sep);
}

function withModuleCacheKey(url: string, generation: number): string {
  const hashIndex = url.indexOf("#");
  const base = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : url.slice(hashIndex);
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}openCuaReplGeneration=${generation}${fragment}`;
}

function truncateOutputs(outputs: OutputEvent[], maxChars: number): OutputEvent[] {
  let remaining = maxChars;
  const result: OutputEvent[] = [];
  let truncated = false;

  for (const output of outputs) {
    if (output.type !== "text" || output.text === undefined) {
      result.push(output);
      continue;
    }
    if (truncated) {
      continue;
    }
    if (output.text.length <= remaining) {
      remaining -= output.text.length;
      result.push(output);
    } else {
      const kept = output.text.slice(0, Math.max(0, remaining));
      result.push({ ...output, text: `${kept}\n${TRUNCATION_NOTE}` });
      truncated = true;
    }
  }
  return result;
}

export class ReplKernel {
  readonly bridge: TrustedServiceBridge;
  private readonly cwd: string;
  private readonly tmpDir: string;
  private readonly env: Readonly<Record<string, string>>;
  private readonly bannerCode?: string;
  private readonly maxOutputChars: number;
  private readonly defaultTimeoutMs: number;
  private readonly moduleDirs = new Set<string>();
  private context: vm.Context | undefined;
  private generation = 0;
  private activeGeneration = -1;
  private activeOutputs: OutputEvent[] | undefined;
  private readonly requestMetaByGeneration = new Map<number, { meta: Readonly<TurnMetadata> }>();
  private queue: Promise<void> = Promise.resolve();
  private ready: Promise<void>;
  private bannerError: string | undefined;

  constructor(options: ReplKernelOptions = {}) {
    this.bridge = options.bridge ?? new TrustedServiceBridge();
    this.cwd = options.cwd ?? process.cwd();
    this.tmpDir = options.tmpDir ?? os.tmpdir();
    this.env = this.buildEnv(options.env ?? process.env, options.extraEnvKeys ?? []);
    this.bannerCode = options.bannerCode;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    for (const dir of options.moduleDirs ?? []) {
      this.moduleDirs.add(path.resolve(dir));
    }
    this.ready = this.initializeContextAndBanner();
  }

  private buildEnv(source: Record<string, string | undefined>, extraKeys: string[]): Readonly<Record<string, string>> {
    const extras = new Set(extraKeys);
    const selected: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
      if (
        value !== undefined &&
        (key.startsWith("OPEN_CUA_") || key.startsWith("CUA_") || key === "LANG" || key === "TZ" || extras.has(key))
      ) {
        selected[key] = value;
      }
    }
    return Object.freeze(selected);
  }

  private async initializeContextAndBanner(): Promise<void> {
    this.createContext();
    if (this.bannerCode) {
      this.bannerError = undefined;
      try {
        await this.runCell(this.bannerCode, this.defaultTimeoutMs);
      } catch (error) {
        this.bannerError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  getBannerError(): string | undefined {
    return this.bannerError;
  }

  private createContext(): void {
    this.generation += 1;
    const generation = this.generation;
    for (const oldGeneration of this.requestMetaByGeneration.keys()) {
      if (oldGeneration !== generation) {
        this.requestMetaByGeneration.delete(oldGeneration);
      }
    }
    this.requestMetaByGeneration.set(generation, { meta: Object.freeze({}) });

    const contextObject: Record<string, unknown> = {};
    const context = vm.createContext(contextObject, {
      codeGeneration: { strings: false, wasm: false },
    });
    this.context = context;

    const kernel = this;
    const write = (value: unknown, itemId?: string): void => {
      if (generation !== kernel.activeGeneration || !kernel.activeOutputs) {
        return;
      }
      const text = formatValue(value);
      if (itemId !== undefined) {
        const existing = kernel.activeOutputs.find((output) => output.type === "text" && output.stream === "write" && output.itemId === itemId);
        if (existing) {
          existing.text = `${existing.text ?? ""}${text}`;
        } else {
          kernel.activeOutputs.push({ type: "text", text, stream: "write", itemId });
        }
      } else {
        kernel.activeOutputs.push({ type: "text", text, stream: "write" });
      }
    };

    const consoleLike = Object.freeze({
      log: (...args: unknown[]) => kernel.emitConsole(generation, "stdout", args),
      info: (...args: unknown[]) => kernel.emitConsole(generation, "stdout", args),
      warn: (...args: unknown[]) => kernel.emitConsole(generation, "stderr", args),
      error: (...args: unknown[]) => kernel.emitConsole(generation, "stderr", args),
      debug: (...args: unknown[]) => kernel.emitConsole(generation, "stdout", args),
      dir: (value: unknown) => kernel.emitConsole(generation, "stdout", [value]),
    });

    const api: NodeReplUserApi = {
      env: this.env,
      get requestMeta() {
        return kernel.requestMetaByGeneration.get(generation)?.meta ?? Object.freeze({});
      },
      cwd: this.cwd,
      tmpDir: this.tmpDir,
      write,
      emitImage: async (value: unknown, detail: "low" | "high" | "original" = "original") => {
        if (generation !== kernel.activeGeneration || !kernel.activeOutputs) {
          throw new Error("Cannot emit an image outside the owning active REPL cell");
        }
        kernel.activeOutputs.push(await kernel.decodeImage(value, detail));
      },
      emitContentItem: (text: string) => {
        if (generation !== kernel.activeGeneration || !kernel.activeOutputs) {
          return;
        }
        kernel.activeOutputs.push({ type: "contentItem", text: String(text) });
      },
      rpc: async (service: string, request: TrustedServiceRequest) => {
        if (generation !== kernel.generation) {
          throw new Error("The REPL kernel was reset while this operation was pending");
        }
        const meta = kernel.requestMetaByGeneration.get(generation)?.meta;
        return kernel.bridge.rpc(service, request, meta);
      },
    };

    Object.defineProperty(context, "nodeRepl", {
      value: Object.freeze(api),
      writable: false,
      configurable: false,
    });
    Object.defineProperty(context, "console", {
      value: consoleLike,
      writable: false,
      configurable: true,
    });
    Object.defineProperty(context, "importModule", {
      value: (specifier: string) => kernel.importModule(specifier),
      writable: false,
      configurable: false,
    });
    Object.defineProperty(context, "Buffer", {
      value: Buffer,
      writable: false,
      configurable: true,
    });
    Object.defineProperty(context, "setTimeout", {
      value: setTimeout,
      writable: false,
      configurable: true,
    });
    Object.defineProperty(context, "clearTimeout", {
      value: clearTimeout,
      writable: false,
      configurable: true,
    });
    Object.defineProperty(context, "sleep", {
      value: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      writable: false,
      configurable: true,
    });
  }

  private emitConsole(generation: number, stream: "stdout" | "stderr", args: unknown[]): void {
    if (generation !== this.activeGeneration || !this.activeOutputs) {
      return;
    }
    this.activeOutputs.push({
      type: "text",
      text: `${args.map(formatValue).join(" ")}\n`,
      stream,
    });
  }

  private async decodeImage(value: unknown, detail: "low" | "high" | "original"): Promise<OutputEvent> {
    const reference = extractImageReference(value);

    if (ArrayBuffer.isView(reference)) {
      const view = reference as Uint8Array;
      const bytes = new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
      if (bytes.length === 0) {
        throw new Error("Image byte array must not be empty");
      }
      const mimeType = detectImageMime(bytes);
      if (!mimeType) {
        throw new Error("Image bytes must be PNG, JPEG, or WebP");
      }
      return { type: "image", bytes, mimeType, detail };
    }

    if (typeof reference !== "string" || reference.length === 0) {
      throw new Error("emitImage expects image bytes, a data URL, an image URL object, or a local image path");
    }

    const dataUrl = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(reference);
    if (dataUrl) {
      const bytes = new Uint8Array(Buffer.from(dataUrl[2], "base64"));
      if (bytes.length === 0) {
        throw new Error("Image data URL must not be empty");
      }
      return { type: "image", bytes, mimeType: dataUrl[1].toLowerCase(), detail };
    }

    let filePath: string | undefined;
    if (reference.startsWith("file://")) {
      filePath = pathFromFileUrl(reference);
    } else if (
      path.isAbsolute(reference) ||
      reference.includes("/") ||
      reference.includes("\\") ||
      fs.existsSync(path.resolve(this.cwd, reference))
    ) {
      filePath = path.isAbsolute(reference) ? reference : path.resolve(this.cwd, reference);
    }
    if (filePath && fs.existsSync(filePath)) {
      const bytes = new Uint8Array(await fs.promises.readFile(filePath));
      const mimeType = detectImageMime(bytes);
      if (!mimeType) {
        throw new Error("Image file must contain PNG, JPEG, or WebP bytes");
      }
      return { type: "image", bytes, mimeType, detail };
    }

    throw new Error("emitImage string values must be PNG/JPEG/WebP data URLs or existing local image paths");
  }

  private async importModule(specifier: string): Promise<unknown> {
    if (typeof specifier !== "string" || specifier.length === 0) {
      throw new TypeError("Module specifier must be a non-empty string");
    }
    if (specifier === "process" || specifier === "node:process") {
      throw new Error("Importing process is not allowed in the REPL kernel");
    }
    if (isBuiltin(specifier)) {
      return import(specifier);
    }

    if (specifier.startsWith("file://")) {
      return import(withModuleCacheKey(specifier, this.generation));
    }
    if (specifier.startsWith("./") || specifier.startsWith("../") || path.isAbsolute(specifier)) {
      const resolved = path.isAbsolute(specifier) ? specifier : path.resolve(this.cwd, specifier);
      return import(withModuleCacheKey(fileUrlForPath(resolved), this.generation));
    }

    let lastResolutionError: unknown;
    for (const moduleDir of this.moduleDirs) {
      const bases = [moduleDir, path.join(moduleDir, "node_modules")];
      for (const base of bases) {
        try {
          const requireFromBase = createRequire(path.join(base, "__repl__.js"));
          const resolved = requireFromBase.resolve(specifier);
          return await import(withModuleCacheKey(fileUrlForPath(resolved), this.generation));
        } catch (error) {
          lastResolutionError = error;
        }
      }
    }
    const detail = lastResolutionError instanceof Error ? `: ${lastResolutionError.message}` : "";
    throw new Error(`Cannot resolve module "${specifier}" from configured REPL module directories${detail}`);
  }

  private async runCell(code: string, timeoutMs: number): Promise<unknown> {
    if (!this.context) {
      throw new Error("REPL kernel context is not initialized");
    }
    const transformed = transformCellSource(code);
    const wrapped = `(async () => {\n${transformed}\n})()`;
    const script = new vm.Script(wrapped, { filename: "repl-cell.js" });
    const result = script.runInContext(this.context, { timeout: timeoutMs, displayErrors: true }) as Promise<unknown>;
    if (!result || typeof result.then !== "function") {
      return result;
    }
    return result;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.queue.then(work, work);
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async execute(code: string, options: ReplExecuteOptions = {}): Promise<ReplExecuteResult> {
    if (typeof code !== "string") {
      throw new TypeError("REPL code must be a string");
    }
    return this.enqueue(async () => {
      await this.ready;
      const started = Date.now();
      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
        return {
          isError: true,
          error: "timeoutMs must be an integer greater than or equal to 1",
          outputs: [],
          durationMs: Date.now() - started,
        };
      }

      const outputs: OutputEvent[] = [];
      const generation = this.generation;
      const metaState = this.requestMetaByGeneration.get(generation);
      if (metaState) {
        metaState.meta = Object.freeze({ ...(options.meta ?? {}) });
      }
      this.activeGeneration = generation;
      this.activeOutputs = outputs;

      let timedOut = false;
      let timeout: NodeJS.Timeout | undefined;
      try {
        const cellPromise = this.runCell(code, timeoutMs);
        const result = await new Promise<unknown>((resolve, reject) => {
          timeout = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Execution timed out after ${timeoutMs}ms; the kernel was reset`));
          }, timeoutMs);
          Promise.resolve(cellPromise).then(resolve, reject);
        });
        return {
          isError: false,
          value: result,
          outputs: truncateOutputs(outputs, this.maxOutputChars),
          durationMs: Date.now() - started,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const vmTimedOut = /timed out/i.test(message);
        timedOut ||= vmTimedOut;
        if (timedOut) {
          await this.resetInternal();
          return {
            isError: true,
            error: message.includes("kernel was reset")
              ? message
              : `Execution timed out after ${timeoutMs}ms; the kernel was reset`,
            outputs: truncateOutputs(outputs, this.maxOutputChars),
            durationMs: Date.now() - started,
            timedOut: true,
          };
        }
        return {
          isError: true,
          error: message,
          outputs: truncateOutputs(outputs, this.maxOutputChars),
          durationMs: Date.now() - started,
        };
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
        if (this.activeGeneration === generation) {
          this.activeGeneration = -1;
          this.activeOutputs = undefined;
        }
      }
    });
  }

  executeCell(code: string, options: ReplExecuteOptions = {}): Promise<ReplExecuteResult> {
    return this.execute(code, options);
  }

  addModuleDir(dir: string): boolean {
    if (typeof dir !== "string" || dir.length === 0) {
      throw new TypeError("Module directory must be a non-empty path");
    }
    const resolved = path.resolve(dir);
    const had = this.moduleDirs.has(resolved);
    this.moduleDirs.add(resolved);
    return !had;
  }

  getModuleDirs(): string[] {
    return [...this.moduleDirs];
  }

  private async resetInternal(): Promise<void> {
    this.activeGeneration = -1;
    this.activeOutputs = undefined;
    this.ready = this.initializeContextAndBanner();
    await this.ready;
  }

  async reset(): Promise<string> {
    return this.enqueue(async () => {
      await this.resetInternal();
      return "js kernel reset";
    });
  }
}
