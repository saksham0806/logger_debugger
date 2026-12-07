/**
 * Zero-dependency single-file TypeScript/Browser helper for the ldbg local debugger.
 * Works identically in modern browsers (Vite/React/Next) and Node.js 22+ without
 * static `node:*` imports.
 */

export type RunRuntime = 'cli' | 'python' | 'node' | 'browser';
export type SpanKind = 'browser' | 'http' | 'rag' | 'llm' | 'ml' | 'fn' | 'cli';
export type SpanStatus = 'running' | 'ok' | 'error';
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';
export type EventSource =
  | 'sdk'
  | 'stdout'
  | 'stderr'
  | 'browser_console'
  | 'unhandled_error';

export interface InitOptions {
  project?: string;
  url?: string;
  runId?: string;
  captureFetch?: boolean;
  captureErrors?: boolean;
  captureConsole?: boolean;
  captureConsoleErrors?: boolean;
  propagateOrigins?: string[];
}

export interface StepOptions {
  kind?: SpanKind;
  input?: unknown;
  meta?: Record<string, unknown>;
}

export interface StepHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  setInput(input: unknown): void;
  setOutput(output: unknown): void;
  setMeta(meta: Record<string, unknown>): void;
}

export interface LogOptions {
  level?: EventLevel;
}

export interface IncomingMessageLike {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers?: Record<string, string | string[] | undefined>;
}

export interface ServerResponseLike {
  statusCode?: number;
  once?: (event: string, listener: () => void) => unknown;
  on?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
}

export type NextFunction = (err?: unknown) => void;

export type HttpMiddleware = (
  req: IncomingMessageLike,
  res: ServerResponseLike,
  next?: NextFunction,
) => void;

interface RunRecord {
  id: string;
  project: string;
  rootDir?: string | null;
  gitBranch?: string | null;
  gitCommit?: string | null;
  gitDirty?: boolean;
  runtime: RunRuntime;
  startedAt: number;
}

interface SpanRecord {
  spanId: string;
  traceId: string;
  parentSpanId?: string | null;
  runId: string;
  project: string;
  kind: SpanKind;
  name: string;
  status: SpanStatus;
  startedAt: number;
  durationMs?: number | null;
  sourceFile?: string | null;
  sourceLine?: number | null;
  input?: unknown;
  output?: unknown;
  meta?: Record<string, unknown> | null;
  error?: unknown;
}

interface EventRecord {
  runId: string;
  traceId?: string | null;
  spanId?: string | null;
  project: string;
  level: EventLevel;
  source: EventSource;
  message: string;
  sourceFile?: string | null;
  sourceLine?: number | null;
  data?: unknown;
  createdAt: number;
}

type QueueItem =
  | { kind: 'run'; record: RunRecord }
  | { kind: 'span'; record: SpanRecord }
  | { kind: 'event'; record: EventRecord };

interface TraceContext {
  traceId: string;
  spanId: string;
}

interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

interface NodeProcessLike {
  env?: Record<string, string | undefined>;
  versions?: { node?: string };
  cwd?: () => string;
  getBuiltinModule?: (id: string) => unknown;
}

interface WindowLocationLike {
  origin?: string;
  href?: string;
  hostname?: string;
}

interface UnhandledRejectionEventLike {
  reason?: unknown;
}

type OnErrorHandler = (
  message: unknown,
  source?: string,
  lineno?: number,
  colno?: number,
  error?: unknown,
) => unknown;

interface WindowLike {
  location?: WindowLocationLike;
  onerror?: OnErrorHandler | null;
  onunhandledrejection?: ((ev: UnhandledRejectionEventLike) => unknown) | null;
  addEventListener?: (
    type: string,
    listener: (ev: UnhandledRejectionEventLike) => void,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: (ev: UnhandledRejectionEventLike) => void,
  ) => void;
}

interface DocumentLike {
  visibilityState?: string;
  addEventListener?: (type: string, listener: (ev: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (ev: unknown) => void) => void;
}

interface PatchedFunction {
  __ldbgPatched?: boolean;
}

type FetchFn = typeof fetch;

interface SourceLocation {
  sourceFile: string | null;
  sourceLine: number | null;
}

const DEFAULT_PORT = '4319';
const MAX_QUEUE_SIZE = 1000;
const BATCH_MAX_ITEMS = 20;
const BATCH_WINDOW_MS = 100;
const KEEPALIVE_MAX_BYTES = 60_000;
const HTTP_TIMEOUT_MS = 400;
const ERROR_PREVIEW_BYTES = 4096;
const ERROR_BODY_TIMEOUT_MS = 250;
const GIT_TIMEOUT_MS = 500;

const MAX_STRING_CHARS = 262_144;
const MAX_ARRAY_ITEMS = 50;
const MAX_DEPTH = 8;
const VECTOR_SUMMARIZE_THRESHOLD = 32;
const VECTOR_SAMPLE_LEN = 6;

const SECRET_KEY_CORE_RE =
  /authorization|cookie|set[-_]?cookie|api[-_]?key|apikey|secret|password|credential/i;
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g;
const NON_ALNUM_RE = /[^a-z0-9]+/g;
const TOKEN_SAFE_CONTEXT_WORDS = new Set([
  'count',
  'counts',
  'limit',
  'limits',
  'usage',
  'rate',
  'budget',
  'length',
  'speed',
  'prompt',
  'completion',
  'max',
  'input',
  'output',
  'total',
  'cached',
]);

const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
const QUERY_SECRET_RE =
  /([?&](?:api[_-]?key|apikey|token|access_token|secret|password|authorization)=)[^&#]*/gi;

const TRACEPARENT_RE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const HEX32_RE = /^[0-9a-f]{32}$/i;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

const JS_PAREN_FRAME_RE = /^\s+at\s+.*?\((.+?):(\d+)(?::\d+)?\)\s*$/;
const JS_BARE_FRAME_RE = /^\s+at\s+(?:async\s+)?(.+?):(\d+)(?::\d+)?\s*$/;
const FF_SAFARI_FRAME_RE = /^\s*.*?@(.+?):(\d+)(?::\d+)?\s*$/;

function getGlobalObject(): Record<string, unknown> {
  return globalThis as Record<string, unknown>;
}

function getWindow(): WindowLike | undefined {
  const w = getGlobalObject().window;
  if (w && typeof w === 'object') {
    return w as WindowLike;
  }
  return undefined;
}

function getDocument(): DocumentLike | undefined {
  const d = getGlobalObject().document;
  if (d && typeof d === 'object') {
    return d as DocumentLike;
  }
  return undefined;
}

const cachedTextEncoder =
  typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
  if (cachedTextEncoder) {
    return cachedTextEncoder.encode(text).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function getNodeProcess(): NodeProcessLike | undefined {
  const p = getGlobalObject().process;
  if (p && typeof p === 'object') {
    const proc = p as NodeProcessLike;
    if (typeof proc.versions?.node === 'string') {
      return proc;
    }
  }
  return undefined;
}

function getEnv(): Record<string, string | undefined> | undefined {
  const p = getGlobalObject().process;
  if (p && typeof p === 'object') {
    const env = (p as NodeProcessLike).env;
    if (env && typeof env === 'object') {
      return env;
    }
  }
  return undefined;
}

function isBrowserEnvironment(): boolean {
  return getWindow() !== undefined;
}

function createAsyncLocalStorage(): AsyncLocalStorageLike<TraceContext> | null {
  const proc = getNodeProcess();
  if (!proc?.getBuiltinModule) return null;
  try {
    const mod = proc.getBuiltinModule('node:async_hooks') as
      | { AsyncLocalStorage?: new <T>() => AsyncLocalStorageLike<T> }
      | undefined;
    if (mod?.AsyncLocalStorage) {
      return new mod.AsyncLocalStorage<TraceContext>();
    }
  } catch {
    // Ignore when node:async_hooks is unavailable.
  }
  return null;
}

const alsInstance = createAsyncLocalStorage();
const fallbackContextStack: TraceContext[] = [];

function getActiveContext(): TraceContext | undefined {
  if (alsInstance) {
    return alsInstance.getStore();
  }
  return fallbackContextStack.length > 0
    ? fallbackContextStack[fallbackContextStack.length - 1]
    : undefined;
}

function isPromiseLike<T>(val: unknown): val is PromiseLike<T> {
  return (
    (typeof val === 'object' || typeof val === 'function') &&
    val !== null &&
    typeof (val as { then?: unknown }).then === 'function'
  );
}

function runInContext<R>(ctx: TraceContext, fn: () => R): R {
  if (alsInstance) {
    return alsInstance.run(ctx, fn);
  }
  fallbackContextStack.push(ctx);
  let asyncHandled = false;
  try {
    const result = fn();
    if (isPromiseLike(result)) {
      asyncHandled = true;
      return Promise.resolve(result).finally(() => {
        const idx = fallbackContextStack.lastIndexOf(ctx);
        if (idx !== -1) {
          fallbackContextStack.splice(idx, 1);
        }
      }) as unknown as R;
    }
    return result;
  } finally {
    if (!asyncHandled) {
      const idx = fallbackContextStack.lastIndexOf(ctx);
      if (idx !== -1) {
        fallbackContextStack.splice(idx, 1);
      }
    }
  }
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoObj = getGlobalObject().crypto as
    | { getRandomValues?: (arr: Uint8Array) => Uint8Array }
    | undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i++) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function newTraceId(): string {
  const hex = bytesToHex(randomBytes(16));
  return hex === ZERO_TRACE_ID ? '00000000000000000000000000000001' : hex;
}

function newSpanId(): string {
  const hex = bytesToHex(randomBytes(8));
  return hex === ZERO_SPAN_ID ? '0000000000000001' : hex;
}

function newUuid(): string {
  const cryptoObj = getGlobalObject().crypto as
    | { randomUUID?: () => string }
    | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function monotonicNowMs(): number {
  const perf = getGlobalObject().performance as
    | { now?: () => number }
    | undefined;
  if (perf && typeof perf.now === 'function') {
    return perf.now();
  }
  return Date.now();
}

function isSensitiveKey(key: string): boolean {
  if (SECRET_KEY_CORE_RE.test(key)) {
    return true;
  }
  const normalized = key.replace(CAMEL_SPLIT_RE, '$1_$2').toLowerCase();
  const words = normalized.split(NON_ALNUM_RE).filter(Boolean);
  if (
    (words.includes('token') || words.includes('tokens')) &&
    !words.some((w) => TOKEN_SAFE_CONTEXT_WORDS.has(w))
  ) {
    return true;
  }
  return false;
}

function redactText(text: string): string {
  return text
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SK_TOKEN_RE, '[REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]');
}

function sanitizeString(
  text: string,
  maxChars = MAX_STRING_CHARS,
): string {
  const redacted = redactText(text);
  if (redacted.length <= maxChars) {
    return redacted;
  }
  const omitted = redacted.length - maxChars;
  return `${redacted.slice(0, maxChars)} [truncated ${omitted} chars]`;
}

function summarizeNumericSequence(
  seq: ArrayLike<number | bigint>,
  dtype?: string,
): Record<string, unknown> {
  let min: number | null = null;
  let max: number | null = null;

  for (let i = 0; i < seq.length; i++) {
    const raw = seq[i];
    const num = typeof raw === 'bigint' ? Number(raw) : raw;
    if (!Number.isFinite(num)) continue;
    if (min === null || num < min) min = num;
    if (max === null || num > max) max = num;
  }

  const sampleCount = Math.min(seq.length, VECTOR_SAMPLE_LEN);
  const sample: Array<number | string> = [];
  for (let i = 0; i < sampleCount; i++) {
    const raw = seq[i];
    if (typeof raw === 'bigint') {
      sample.push(raw.toString());
    } else {
      sample.push(Number.isFinite(raw) ? raw : String(raw));
    }
  }

  const summary: Record<string, unknown> = {
    __ldbg: 'vector',
    len: seq.length,
    min,
    max,
    sample,
  };
  if (dtype) {
    summary.dtype = dtype;
  }
  return summary;
}

function isNumericVector(arr: unknown[]): arr is number[] {
  if (arr.length <= VECTOR_SUMMARIZE_THRESHOLD) return false;
  for (let i = 0; i < arr.length; i++) {
    if (typeof arr[i] !== 'number') return false;
  }
  return true;
}

function capSequence(
  items: unknown[],
  totalLen: number,
  maxItems: number,
): unknown[] {
  if (totalLen > maxItems) {
    items.push(`... (+${totalLen - maxItems} more)`);
  }
  return items;
}

function setSafeProp(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

/**
 * Recursively sanitizes an arbitrary value for bounded, secret-free JSON
 * serialization.
 */
export function sanitizeValue(value: unknown): unknown {
  const seen = new WeakSet<object>();

  function walk(val: unknown, depth: number): unknown {
    if (val === null || val === undefined || typeof val === 'boolean') {
      return val;
    }
    if (typeof val === 'number') {
      return Number.isFinite(val) ? val : String(val);
    }
    if (typeof val === 'bigint') {
      return val.toString();
    }
    if (typeof val === 'string') {
      return sanitizeString(val);
    }
    if (typeof val === 'symbol') {
      return val.toString();
    }
    if (typeof val === 'function') {
      return '[Function]';
    }
    if (typeof val !== 'object') {
      return String(val);
    }

    if (seen.has(val)) {
      return '[Circular]';
    }
    if (depth > MAX_DEPTH) {
      return '[MaxDepth]';
    }

    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
    }
    if (val instanceof RegExp) {
      return val.toString();
    }
    if (typeof ArrayBuffer !== 'undefined' && val instanceof ArrayBuffer) {
      return { __ldbg: 'bytes', byteLength: val.byteLength };
    }
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(val)) {
      if (typeof DataView !== 'undefined' && val instanceof DataView) {
        return { __ldbg: 'bytes', byteLength: val.byteLength };
      }
      const typed = val as unknown as ArrayLike<number | bigint>;
      const dtype = val.constructor?.name || 'TypedArray';
      if (typed.length > VECTOR_SUMMARIZE_THRESHOLD) {
        return summarizeNumericSequence(typed, dtype);
      }
      const limit = Math.min(typed.length, MAX_ARRAY_ITEMS);
      const out: Array<number | string> = [];
      for (let i = 0; i < limit; i++) {
        const item = typed[i];
        out.push(
          typeof item === 'bigint'
            ? item.toString()
            : Number.isFinite(item)
              ? item
              : String(item),
        );
      }
      return capSequence(out, typed.length, MAX_ARRAY_ITEMS);
    }

    seen.add(val);
    try {
      if (Array.isArray(val)) {
        if (isNumericVector(val)) {
          return summarizeNumericSequence(val);
        }
        const limit = Math.min(val.length, MAX_ARRAY_ITEMS);
        const out: unknown[] = [];
        for (let i = 0; i < limit; i++) {
          try {
            out.push(walk(val[i], depth + 1));
          } catch {
            out.push('[Unserializable]');
          }
        }
        return capSequence(out, val.length, MAX_ARRAY_ITEMS);
      }

      if (val instanceof Error) {
        try {
          const errOut: Record<string, unknown> = {
            name: safeToString(val.name),
            message: sanitizeString(safeToString(val.message)),
          };
          if (val.stack) {
            errOut.stack = sanitizeString(safeToString(val.stack));
          }
          if ('cause' in val && val.cause !== undefined) {
            errOut.cause = walk(val.cause, depth + 1);
          }
          return errOut;
        } catch {
          return '[Unserializable]';
        }
      }

      if (val instanceof Set) {
        const out: unknown[] = [];
        let i = 0;
        try {
          for (const item of val) {
            if (i >= MAX_ARRAY_ITEMS) break;
            out.push(walk(item, depth + 1));
            i++;
          }
        } catch {
          return '[Unserializable]';
        }
        return capSequence(out, val.size, MAX_ARRAY_ITEMS);
      }

      if (val instanceof Map) {
        const out: Record<string, unknown> = {};
        try {
          for (const [k, v] of val.entries()) {
            const key = safeToString(k);
            setSafeProp(
              out,
              key,
              isSensitiveKey(key) ? '[REDACTED]' : walk(v, depth + 1),
            );
          }
        } catch {
          return '[Unserializable]';
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      let entries: Array<[string, unknown]>;
      try {
        entries = Object.entries(val);
      } catch {
        return '[Unserializable]';
      }
      for (const [k, v] of entries) {
        setSafeProp(
          out,
          k,
          isSensitiveKey(k) ? '[REDACTED]' : walk(v, depth + 1),
        );
      }
      return out;
    } finally {
      seen.delete(val);
    }
  }

  return walk(value, 0);
}

function normalizeFrameFile(rawFile: string): string {
  if (rawFile.startsWith('file://')) {
    const proc = getNodeProcess();
    if (proc?.getBuiltinModule) {
      try {
        const urlMod = proc.getBuiltinModule('node:url') as
          | { fileURLToPath?: (u: string) => string }
          | undefined;
        if (urlMod?.fileURLToPath) {
          return urlMod.fileURLToPath(rawFile);
        }
      } catch {
        // Fallback below.
      }
    }
  }
  return rawFile;
}

function isInternalFrameFile(file: string): boolean {
  if (
    file.startsWith('node:') ||
    file.startsWith('internal/') ||
    file === '<anonymous>' ||
    file === 'native'
  ) {
    return true;
  }
  return /(?:^|[/\\])ldbg\.(?:ts|js|mjs|cjs)$/i.test(file);
}

function parseStackLine(line: string): SourceLocation | null {
  const match =
    JS_PAREN_FRAME_RE.exec(line) ??
    JS_BARE_FRAME_RE.exec(line) ??
    FF_SAFARI_FRAME_RE.exec(line);
  if (!match) return null;
  const lineNum = Number(match[2]);
  if (!Number.isFinite(lineNum) || lineNum <= 0) return null;
  const file = normalizeFrameFile(match[1].trim());
  if (!file || file === '<anonymous>') return null;
  return { sourceFile: file, sourceLine: lineNum };
}

function extractLocationFromStack(
  stack: string | undefined,
  skipLines = 0,
): SourceLocation {
  if (!stack) return { sourceFile: null, sourceLine: null };
  const lines = stack.split('\n');
  let seenFrames = 0;
  let fallback: SourceLocation | null = null;
  for (const line of lines) {
    const parsed = parseStackLine(line);
    if (!parsed) continue;
    if (seenFrames < skipLines) {
      seenFrames++;
      continue;
    }
    seenFrames++;
    fallback ??= parsed;
    if (parsed.sourceFile && !isInternalFrameFile(parsed.sourceFile)) {
      return parsed;
    }
  }
  return fallback ?? { sourceFile: null, sourceLine: null };
}

function captureCallerLocation(
  boundaryFn?: (...args: never[]) => unknown,
): SourceLocation {
  const holder: { stack?: string } = {};
  const errCtor = Error as {
    captureStackTrace?: (target: object, ctor?: unknown) => void;
  };
  if (typeof errCtor.captureStackTrace === 'function' && boundaryFn) {
    errCtor.captureStackTrace(holder, boundaryFn);
    return extractLocationFromStack(holder.stack, 0);
  }
  const err = new Error();
  return extractLocationFromStack(err.stack, 2);
}

function resolveCollectorUrl(explicitUrl?: string): string {
  if (explicitUrl && explicitUrl.trim()) {
    return explicitUrl.trim().replace(/\/+$/, '');
  }
  const env = getEnv();
  const envUrl = env?.LDBG_URL?.trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }
  const port = env?.LDBG_PORT?.trim() || DEFAULT_PORT;
  return `http://127.0.0.1:${port}`;
}

interface ProjectMeta {
  project: string;
  rootDir: string | null;
  gitBranch: string | null;
  gitCommit: string | null;
  gitDirty: boolean;
}

function detectNodeProjectContext(explicitProject?: string): ProjectMeta {
  const proc = getNodeProcess();
  const env = getEnv();
  const envProject = env?.LDBG_PROJECT?.trim();
  const chosenExplicit = explicitProject?.trim() || envProject || '';

  if (!proc?.getBuiltinModule || !proc.cwd) {
    const win = getWindow();
    return {
      project: chosenExplicit || win?.location?.hostname || 'browser',
      rootDir: null,
      gitBranch: null,
      gitCommit: null,
      gitDirty: false,
    };
  }

  let cwd = '.';
  try {
    cwd = proc.cwd();
  } catch {
    cwd = '.';
  }

  let pathMod:
    | { basename: (p: string) => string; resolve: (p: string) => string }
    | undefined;
  let fsMod: { realpathSync: (p: string) => string } | undefined;
  let cpMod:
    | {
        execFileSync: (
          file: string,
          args: string[],
          opts: Record<string, unknown>,
        ) => string;
      }
    | undefined;

  try {
    pathMod = proc.getBuiltinModule('node:path') as typeof pathMod;
    fsMod = proc.getBuiltinModule('node:fs') as typeof fsMod;
    cpMod = proc.getBuiltinModule('node:child_process') as typeof cpMod;
  } catch {
    // Ignore missing optional builtins.
  }

  const runGit = (args: string[]): string | null => {
    if (!cpMod?.execFileSync) return null;
    try {
      return cpMod.execFileSync('git', args, {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  };

  const resolveRoot = (): string => {
    const resolved = pathMod ? pathMod.resolve(cwd) : cwd;
    try {
      return fsMod ? fsMod.realpathSync(resolved) : resolved;
    } catch {
      return resolved;
    }
  };

  const baseName = (dir: string): string => {
    if (pathMod) return pathMod.basename(dir) || 'default';
    const parts = dir.split(/[/\\]/).filter(Boolean);
    return parts[parts.length - 1] || 'default';
  };

  const topLevel = runGit(['rev-parse', '--show-toplevel'])?.trim();
  if (!topLevel) {
    const rootDir = resolveRoot();
    return {
      project: chosenExplicit || baseName(rootDir),
      rootDir,
      gitBranch: null,
      gitCommit: null,
      gitDirty: false,
    };
  }

  const branchRaw = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const commitRaw = runGit(['rev-parse', '--short', 'HEAD']);
  const statusRaw = runGit(['status', '--porcelain']);

  return {
    project: chosenExplicit || baseName(topLevel),
    rootDir: topLevel,
    gitBranch: branchRaw?.trim() || null,
    gitCommit: commitRaw?.trim() || null,
    gitDirty: statusRaw !== null && statusRaw.trim().length > 0,
  };
}

function normalizeOrigins(origins?: string[]): Set<string> {
  const out = new Set<string>();
  if (!origins) return out;
  for (const raw of origins) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      out.add(new URL(trimmed).origin);
    } catch {
      out.add(trimmed.replace(/\/+$/, ''));
    }
  }
  return out;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

function safeFetchWithTimeout(
  rawFetch: FetchFn,
  url: string,
  body: string,
  timeoutMs: number,
): Promise<Response> {
  const abortSig = AbortSignal as {
    timeout?: (ms: number) => AbortSignal;
  };
  if (typeof abortSig?.timeout === 'function') {
    return rawFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: abortSig.timeout(timeoutMs),
    });
  }

  if (typeof AbortController !== 'undefined') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    unrefTimer(timer);
    return rawFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
  }

  return rawFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

function normalizeLevel(level?: string): EventLevel {
  switch (String(level ?? 'info').trim().toLowerCase()) {
    case 'debug':
      return 'debug';
    case 'warn':
    case 'warning':
      return 'warn';
    case 'error':
    case 'err':
    case 'fatal':
    case 'critical':
      return 'error';
    default:
      return 'info';
  }
}

function safeToString(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val instanceof Error) {
    return val.message ? `${val.name}: ${val.message}` : val.name;
  }
  try {
    return String(val);
  } catch {
    return '[Unprintable]';
  }
}

function parseTraceContextFromHeaders(
  headers?: Record<string, string | string[] | undefined>,
): { traceId: string; parentSpanId: string | null } {
  const readHeader = (target: string): string | undefined => {
    if (!headers) return undefined;
    const direct = headers[target];
    if (direct !== undefined) {
      return Array.isArray(direct) ? direct[0] : direct;
    }
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && v !== undefined) {
        return Array.isArray(v) ? v[0] : v;
      }
    }
    return undefined;
  };

  const traceparent = readHeader('traceparent')?.trim();
  if (traceparent) {
    const m = TRACEPARENT_RE.exec(traceparent);
    if (m) {
      const ver = m[1].toLowerCase();
      const tid = m[2].toLowerCase();
      const pid = m[3].toLowerCase();
      if (ver !== 'ff' && tid !== ZERO_TRACE_ID && pid !== ZERO_SPAN_ID) {
        return { traceId: tid, parentSpanId: pid };
      }
    }
  }

  const xTrace = readHeader('x-ldbg-trace-id')?.trim();
  if (xTrace && HEX32_RE.test(xTrace)) {
    const tid = xTrace.toLowerCase();
    if (tid !== ZERO_TRACE_ID) {
      return { traceId: tid, parentSpanId: null };
    }
  }

  return { traceId: newTraceId(), parentSpanId: null };
}

async function readErrorBodyPreview(res: Response): Promise<string | undefined> {
  if (typeof res.clone !== 'function') return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cloned = res.clone();
    if (typeof cloned.text !== 'function') return undefined;
    const timeoutPromise = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(''), ERROR_BODY_TIMEOUT_MS);
      unrefTimer(timer);
    });
    const text = await Promise.race([cloned.text(), timeoutPromise]);
    if (!text) return undefined;
    const sliced =
      text.length > ERROR_PREVIEW_BYTES
        ? `${text.slice(0, ERROR_PREVIEW_BYTES)}... [truncated]`
        : text;
    return sanitizeString(sliced);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface IngestBatchPayload {
  run?: RunRecord;
  spans?: SpanRecord[];
  events?: EventRecord[];
}

function buildIngestPayload(items: QueueItem[]): IngestBatchPayload {
  const payload: IngestBatchPayload = {};
  for (const item of items) {
    if (item.kind === 'run') {
      payload.run = item.record;
    } else if (item.kind === 'span') {
      payload.spans ??= [];
      payload.spans.push(item.record);
    } else {
      payload.events ??= [];
      payload.events.push(item.record);
    }
  }
  return payload;
}

class LdbgClient {
  initialized = false;
  resetEpoch = 0;
  collectorUrl = `http://127.0.0.1:${DEFAULT_PORT}`;
  collectorOrigin: string | null = `http://127.0.0.1:${DEFAULT_PORT}`;
  ingestUrl = `http://127.0.0.1:${DEFAULT_PORT}/v1/ingest`;
  project = 'default';
  runId = '';
  propagateOrigins = new Set<string>();
  captureFetchEnabled = false;
  captureErrorsEnabled = false;
  captureConsoleEnabled = false;

  private queue: QueueItem[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private activeDrain: Promise<void> | null = null;
  private pendingDrains = new Set<Promise<void>>();

  private rawFetch: FetchFn | null = null;
  private origConsoleError: ((...args: unknown[]) => void) | null = null;
  private inConsoleHook = false;
  private origOnError: OnErrorHandler | null | undefined = undefined;
  private hasOrigOnError = false;
  private hookedWindow: WindowLike | null = null;
  private unhandledRejectionListener:
    | ((ev: UnhandledRejectionEventLike) => void)
    | null = null;
  private origOnUnhandledRejection:
    | ((ev: UnhandledRejectionEventLike) => unknown)
    | null
    | undefined = undefined;
  private hasOrigOnUnhandledRejection = false;
  private unloadWindow: WindowLike | null = null;
  private unloadDocument: DocumentLike | null = null;
  private pagehideListener: (() => void) | null = null;
  private visibilityChangeListener: (() => void) | null = null;

  configure(opts?: InitOptions): void {
    this.clearTimer();
    const prevQueue = this.initialized ? this.queue.splice(0) : [];
    const prevIngestUrl = this.ingestUrl;
    if (prevQueue.length > 0) {
      this.trackDrain(this.drainItemsToUrl(prevQueue, prevIngestUrl, this.resetEpoch));
    }

    const browser = isBrowserEnvironment();
    const env = getEnv();
    const url = resolveCollectorUrl(opts?.url);
    const meta = detectNodeProjectContext(opts?.project);
    const runId = opts?.runId?.trim() || env?.LDBG_RUN_ID?.trim() || newUuid();

    this.collectorUrl = url;
    this.ingestUrl = `${url}/v1/ingest`;
    try {
      this.collectorOrigin = new URL(url).origin;
    } catch {
      this.collectorOrigin = null;
    }

    this.project = meta.project;
    this.runId = runId;
    this.propagateOrigins = normalizeOrigins(opts?.propagateOrigins);
    this.captureFetchEnabled = opts?.captureFetch ?? browser;
    this.captureErrorsEnabled = opts?.captureErrors ?? browser;
    this.captureConsoleEnabled =
      opts?.captureConsole ?? opts?.captureConsoleErrors ?? browser;
    this.initialized = true;

    this.syncHooks();

    this.enqueue({
      kind: 'run',
      record: {
        id: runId,
        project: meta.project,
        rootDir: meta.rootDir,
        gitBranch: meta.gitBranch,
        gitCommit: meta.gitCommit,
        gitDirty: meta.gitDirty,
        runtime: browser ? 'browser' : 'node',
        startedAt: Date.now(),
      },
    });
  }

  ensureInitialized(): void {
    if (!this.initialized) {
      this.configure();
    }
  }

  reset(): void {
    this.clearTimer();
    this.resetEpoch++;
    this.queue = [];
    this.activeDrain = null;
    this.pendingDrains.clear();
    this.initialized = false;
    this.captureFetchEnabled = false;
    this.captureErrorsEnabled = false;
    this.captureConsoleEnabled = false;
    this.restoreHooks();
  }

  enqueue(item: QueueItem): void {
    if (!this.initialized) return;
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      return;
    }
    this.queue.push(item);

    if (this.queue.length >= BATCH_MAX_ITEMS) {
      this.clearTimer();
      void this.drainQueue();
      return;
    }

    if (this.batchTimer === null) {
      const epoch = this.resetEpoch;
      this.batchTimer = setTimeout(() => {
        this.batchTimer = null;
        if (this.resetEpoch === epoch) {
          void this.drainQueue();
        }
      }, BATCH_WINDOW_MS);
      unrefTimer(this.batchTimer);
    }
  }

  async flush(timeoutMs = 1000): Promise<void> {
    this.clearTimer();
    const drainAll = async (): Promise<void> => {
      while (
        this.queue.length > 0 ||
        this.activeDrain !== null ||
        this.pendingDrains.size > 0
      ) {
        await Promise.all([
          this.drainQueue(),
          ...Array.from(this.pendingDrains),
        ]);
      }
    };
    const drainPromise = drainAll();
    if (timeoutMs <= 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      unrefTimer(timer);
    });
    try {
      await Promise.race([drainPromise, timeoutPromise]);
    } catch {
      // Never propagate transport flush errors.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private clearTimer(): void {
    if (this.batchTimer !== null) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
  }

  private trackDrain(promise: Promise<void>): void {
    this.pendingDrains.add(promise);
    void promise.finally(() => {
      this.pendingDrains.delete(promise);
    });
  }

  private getRawFetch(): FetchFn | null {
    if (this.rawFetch) return this.rawFetch;
    const current = getGlobalObject().fetch as FetchFn | undefined;
    return typeof current === 'function' ? current : null;
  }

  private drainQueue(): Promise<void> {
    if (this.activeDrain) {
      return this.activeDrain;
    }
    if (this.queue.length === 0) {
      return Promise.resolve();
    }
    const epoch = this.resetEpoch;
    const run = (async () => {
      while (this.resetEpoch === epoch && this.queue.length > 0) {
        const items = this.queue.splice(0, BATCH_MAX_ITEMS);
        await this.sendBatch(items, this.ingestUrl, epoch);
      }
    })().finally(() => {
      if (this.resetEpoch === epoch) {
        this.activeDrain = null;
        if (this.queue.length > 0) {
          void this.drainQueue();
        }
      }
    });

    this.activeDrain = run;
    return run;
  }

  private async drainItemsToUrl(
    items: QueueItem[],
    ingestUrl: string,
    epoch: number,
  ): Promise<void> {
    for (let i = 0; i < items.length; i += BATCH_MAX_ITEMS) {
      if (this.resetEpoch !== epoch) return;
      await this.sendBatch(items.slice(i, i + BATCH_MAX_ITEMS), ingestUrl, epoch);
    }
  }

  private async sendBatch(
    items: QueueItem[],
    ingestUrl: string,
    epoch: number,
  ): Promise<void> {
    if (items.length === 0 || this.resetEpoch !== epoch) return;
    const rawFetch = this.getRawFetch();
    if (!rawFetch) return;

    const payload = buildIngestPayload(items);

    let body: string;
    try {
      body = JSON.stringify(payload);
    } catch {
      return;
    }

    try {
      await safeFetchWithTimeout(rawFetch, ingestUrl, body, HTTP_TIMEOUT_MS);
    } catch {
      // Silent drop when collector is offline or times out.
    }
  }

  private flushKeepalive(): void {
    if (!this.initialized || this.queue.length === 0) return;
    this.clearTimer();
    const rawFetch = this.getRawFetch();
    if (!rawFetch) return;

    const items = this.queue.splice(0);
    const ingestUrl = this.ingestUrl;
    const chunks: QueueItem[][] = [];
    let currentChunk: QueueItem[] = [];
    let currentBytes = 32;
    let currentHasRun = false;

    for (const item of items) {
      let recordJson: string;
      try {
        recordJson = JSON.stringify(item.record);
      } catch {
        continue;
      }
      const itemBytes = utf8ByteLength(recordJson) + 1;
      const conflictsRun = item.kind === 'run' && currentHasRun;
      if (
        currentChunk.length > 0 &&
        (conflictsRun || currentBytes + itemBytes > KEEPALIVE_MAX_BYTES)
      ) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentBytes = 32;
        currentHasRun = false;
      }
      currentChunk.push(item);
      currentBytes += itemBytes;
      if (item.kind === 'run') {
        currentHasRun = true;
      }
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    for (const chunk of chunks) {
      let body: string;
      try {
        body = JSON.stringify(buildIngestPayload(chunk));
      } catch {
        continue;
      }
      try {
        const reqPromise = Promise.resolve(
          rawFetch(ingestUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            keepalive: true,
          }),
        ).then(
          () => undefined,
          () => undefined,
        );
        this.trackDrain(reqPromise);
      } catch {
        // Ignore synchronous transport failures on page unload.
      }
    }
  }

  private syncHooks(): void {
    if (this.captureFetchEnabled) {
      this.installFetchHook();
    } else {
      this.restoreFetchHook();
    }

    if (this.captureConsoleEnabled) {
      this.installConsoleHook();
    } else {
      this.restoreConsoleHook();
    }

    if (this.captureErrorsEnabled) {
      this.installWindowErrorHooks();
    } else {
      this.restoreWindowErrorHooks();
    }

    if (isBrowserEnvironment()) {
      this.installUnloadHooks();
    } else {
      this.restoreUnloadHooks();
    }
  }

  private restoreHooks(): void {
    this.restoreFetchHook();
    this.restoreConsoleHook();
    this.restoreWindowErrorHooks();
    this.restoreUnloadHooks();
  }

  private installUnloadHooks(): void {
    const win = getWindow();
    const doc = getDocument();

    if (this.unloadWindow && this.unloadWindow !== win && this.pagehideListener) {
      if (typeof this.unloadWindow.removeEventListener === 'function') {
        this.unloadWindow.removeEventListener('pagehide', this.pagehideListener);
      }
      this.pagehideListener = null;
      this.unloadWindow = null;
    }

    if (
      this.unloadDocument &&
      this.unloadDocument !== doc &&
      this.visibilityChangeListener
    ) {
      if (typeof this.unloadDocument.removeEventListener === 'function') {
        this.unloadDocument.removeEventListener(
          'visibilitychange',
          this.visibilityChangeListener,
        );
      }
      this.visibilityChangeListener = null;
      this.unloadDocument = null;
    }

    if (win && typeof win.addEventListener === 'function' && !this.pagehideListener) {
      const onPageHide = (): void => {
        this.flushKeepalive();
      };
      this.pagehideListener = onPageHide;
      this.unloadWindow = win;
      win.addEventListener('pagehide', onPageHide);
    }

    if (
      doc &&
      typeof doc.addEventListener === 'function' &&
      !this.visibilityChangeListener
    ) {
      const onVisibilityChange = (): void => {
        if (getDocument()?.visibilityState === 'hidden') {
          this.flushKeepalive();
        }
      };
      this.visibilityChangeListener = onVisibilityChange;
      this.unloadDocument = doc;
      doc.addEventListener('visibilitychange', onVisibilityChange);
    }
  }

  private restoreUnloadHooks(): void {
    const win = this.unloadWindow ?? getWindow();
    if (win && this.pagehideListener && typeof win.removeEventListener === 'function') {
      win.removeEventListener('pagehide', this.pagehideListener);
    }
    const doc = this.unloadDocument ?? getDocument();
    if (
      doc &&
      this.visibilityChangeListener &&
      typeof doc.removeEventListener === 'function'
    ) {
      doc.removeEventListener('visibilitychange', this.visibilityChangeListener);
    }
    this.unloadWindow = null;
    this.unloadDocument = null;
    this.pagehideListener = null;
    this.visibilityChangeListener = null;
  }

  private installFetchHook(): void {
    const g = getGlobalObject();
    const currentFetch = g.fetch as (FetchFn & PatchedFunction) | undefined;
    if (typeof currentFetch !== 'function' || currentFetch.__ldbgPatched) {
      return;
    }

    this.rawFetch = currentFetch;
    const client = this;

    const wrappedFetch = async function ldbgFetchWrapper(
      input: RequestInfo | URL,
      fetchInit?: RequestInit,
    ): Promise<Response> {
      const baseFetch = client.rawFetch ?? currentFetch;
      if (!client.initialized || !client.captureFetchEnabled) {
        return baseFetch(input, fetchInit);
      }

      const isReq = typeof Request !== 'undefined' && input instanceof Request;
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : isReq
              ? input.url
              : String(input);

      const method = String(
        fetchInit?.method ?? (isReq ? input.method : 'GET'),
      ).toUpperCase();

      const win = getWindow();
      const pageHref = win?.location?.href || win?.location?.origin;
      let pageOrigin = win?.location?.origin;
      if (!pageOrigin && pageHref) {
        try {
          pageOrigin = new URL(pageHref).origin;
        } catch {
          pageOrigin = undefined;
        }
      }

      let targetUrl: URL | null = null;
      try {
        targetUrl = pageHref ? new URL(rawUrl, pageHref) : new URL(rawUrl);
      } catch {
        targetUrl = null;
      }

      if (
        targetUrl &&
        client.collectorOrigin &&
        targetUrl.origin === client.collectorOrigin
      ) {
        return baseFetch(input, fetchInit);
      }

      const isSameOrigin = targetUrl
        ? Boolean(pageOrigin && targetUrl.origin === pageOrigin)
        : rawUrl.startsWith('/') && !rawUrl.startsWith('//');

      const host = targetUrl?.hostname.toLowerCase();
      const isLoopback =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '[::1]' ||
        host === '::1';
      const isAllowedOrigin = targetUrl
        ? client.propagateOrigins.has(targetUrl.origin)
        : false;
      const shouldInject = isSameOrigin || isLoopback || isAllowedOrigin;

      const active = getActiveContext();
      const traceId = active ? active.traceId : newTraceId();
      const parentSpanId = active ? active.spanId : null;
      const spanId = newSpanId();

      let nextInit = fetchInit;
      if (shouldInject) {
        const headers = new Headers(
          fetchInit?.headers ?? (isReq ? input.headers : undefined),
        );
        if (!headers.has('traceparent')) {
          headers.set('traceparent', `00-${traceId}-${spanId}-01`);
        }
        nextInit = { ...(fetchInit ?? {}), headers };
      }

      const startedAt = Date.now();
      const startMono = monotonicNowMs();
      const displayPath = targetUrl
        ? isSameOrigin
          ? targetUrl.pathname
          : `${targetUrl.origin}${targetUrl.pathname}`
        : rawUrl.split('?')[0] || rawUrl;
      const sanitizedUrl = sanitizeString(
        targetUrl
          ? `${targetUrl.origin}${targetUrl.pathname}${targetUrl.search}`
          : rawUrl,
      );

      try {
        const res = await baseFetch(input, nextInit);
        const durationMs = Math.max(0, Math.round(monotonicNowMs() - startMono));
        const isErr = res.status >= 400;
        let errorPayload: Record<string, unknown> | undefined;

        if (isErr) {
          const bodyPreview = await readErrorBodyPreview(res);
          errorPayload = {
            name: 'HttpError',
            message: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`,
            status: res.status,
            statusText: res.statusText || undefined,
            body: bodyPreview,
          };
        }

        client.enqueue({
          kind: 'span',
          record: {
            spanId,
            traceId,
            parentSpanId,
            runId: client.runId,
            project: client.project,
            kind: 'browser',
            name: sanitizeString(`${method} ${displayPath}`),
            status: isErr ? 'error' : 'ok',
            startedAt,
            durationMs,
            meta: {
              method,
              url: sanitizedUrl,
              statusCode: res.status,
            },
            error: errorPayload,
          },
        });

        return res;
      } catch (err) {
        const durationMs = Math.max(0, Math.round(monotonicNowMs() - startMono));
        client.enqueue({
          kind: 'span',
          record: {
            spanId,
            traceId,
            parentSpanId,
            runId: client.runId,
            project: client.project,
            kind: 'browser',
            name: sanitizeString(`${method} ${displayPath}`),
            status: 'error',
            startedAt,
            durationMs,
            meta: {
              method,
              url: sanitizedUrl,
            },
            error: sanitizeValue(err),
          },
        });
        throw err;
      }
    } as FetchFn & PatchedFunction;

    wrappedFetch.__ldbgPatched = true;
    g.fetch = wrappedFetch;
  }

  private restoreFetchHook(): void {
    const g = getGlobalObject();
    const current = g.fetch as (FetchFn & PatchedFunction) | undefined;
    if (this.rawFetch && current?.__ldbgPatched) {
      g.fetch = this.rawFetch;
    }
    this.rawFetch = null;
  }

  private installConsoleHook(): void {
    const c = getGlobalObject().console as
      | { error?: ((...args: unknown[]) => void) & PatchedFunction }
      | undefined;
    if (!c || typeof c.error !== 'function' || c.error.__ldbgPatched) {
      return;
    }

    this.origConsoleError = c.error;
    const client = this;

    const wrappedConsoleError = function ldbgConsoleError(
      ...args: unknown[]
    ): void {
      const orig = client.origConsoleError;
      if (orig) {
        orig.apply(c, args);
      }
      if (client.inConsoleHook || !client.initialized || !client.captureConsoleEnabled) {
        return;
      }
      client.inConsoleHook = true;
      try {
        const firstErr = args.find((a): a is Error => a instanceof Error);
        const loc = firstErr?.stack
          ? extractLocationFromStack(firstErr.stack, 0)
          : captureCallerLocation(wrappedConsoleError as (...a: never[]) => unknown);
        const messageText = args.map(safeToString).join(' ').trim() || 'console.error';
        const stackText =
          firstErr?.stack ?? new Error().stack;

        client.emitEvent({
          level: 'error',
          source: 'browser_console',
          message: messageText,
          sourceFile: loc.sourceFile,
          sourceLine: loc.sourceLine,
          data: {
            args,
            stack: stackText,
          },
        });
      } catch {
        // Never break console.error callers.
      } finally {
        client.inConsoleHook = false;
      }
    } as ((...args: unknown[]) => void) & PatchedFunction;

    wrappedConsoleError.__ldbgPatched = true;
    c.error = wrappedConsoleError;
  }

  private restoreConsoleHook(): void {
    const c = getGlobalObject().console as
      | { error?: ((...args: unknown[]) => void) & PatchedFunction }
      | undefined;
    if (this.origConsoleError && c?.error?.__ldbgPatched) {
      c.error = this.origConsoleError;
    }
    this.origConsoleError = null;
  }

  private installWindowErrorHooks(): void {
    const win = getWindow();
    if (!win) return;
    if (this.hookedWindow && this.hookedWindow !== win) {
      this.restoreWindowErrorHooks();
    }
    this.hookedWindow = win;
    const client = this;

    const currentOnError = win.onerror as
      | (OnErrorHandler & PatchedFunction)
      | null
      | undefined;
    if (!currentOnError || !currentOnError.__ldbgPatched) {
      this.origOnError = currentOnError;
      this.hasOrigOnError = true;

      const wrappedOnError: OnErrorHandler & PatchedFunction = function (
        this: unknown,
        message: unknown,
        source?: string,
        lineno?: number,
        colno?: number,
        err?: unknown,
      ): unknown {
        try {
          if (client.initialized && client.captureErrorsEnabled) {
            const evLike =
              typeof message === 'object' && message !== null
                ? (message as {
                    message?: unknown;
                    filename?: unknown;
                    lineno?: unknown;
                    error?: unknown;
                  })
                : undefined;
            const resolvedErr = err ?? evLike?.error;
            const errObj = resolvedErr instanceof Error ? resolvedErr : undefined;
            const resolvedSource =
              typeof source === 'string' && source.length > 0
                ? source
                : typeof evLike?.filename === 'string' && evLike.filename.length > 0
                  ? evLike.filename
                  : undefined;
            const resolvedLine =
              typeof lineno === 'number' && Number.isFinite(lineno) && lineno > 0
                ? lineno
                : typeof evLike?.lineno === 'number' &&
                    Number.isFinite(evLike.lineno) &&
                    evLike.lineno > 0
                  ? evLike.lineno
                  : null;
            const loc = resolvedSource
              ? {
                  sourceFile: resolvedSource,
                  sourceLine: resolvedLine,
                }
              : errObj?.stack
                ? extractLocationFromStack(errObj.stack, 0)
                : { sourceFile: null, sourceLine: null };

            const msg = errObj
              ? safeToString(errObj)
              : typeof message === 'string'
                ? message
                : typeof evLike?.message === 'string'
                  ? evLike.message
                  : 'Uncaught error';

            client.emitEvent({
              level: 'error',
              source: 'unhandled_error',
              message: msg,
              sourceFile: loc.sourceFile,
              sourceLine: loc.sourceLine,
              data: {
                error: errObj ?? resolvedErr,
                source: resolvedSource,
                lineno: resolvedLine ?? undefined,
                colno,
                stack: errObj?.stack,
              },
            });
          }
        } catch {
          // Never interfere with host error handler.
        }
        if (typeof client.origOnError === 'function') {
          return client.origOnError.call(this, message, source, lineno, colno, err);
        }
        return false;
      };
      wrappedOnError.__ldbgPatched = true;
      win.onerror = wrappedOnError;
    }

    if (typeof win.addEventListener === 'function') {
      if (!this.unhandledRejectionListener) {
        const listener = (ev: UnhandledRejectionEventLike): void => {
          try {
            if (!client.initialized || !client.captureErrorsEnabled) return;
            client.captureUnhandledRejection(ev?.reason);
          } catch {
            // Never throw from unhandledrejection listener.
          }
        };
        this.unhandledRejectionListener = listener;
        win.addEventListener('unhandledrejection', listener);
      }
    } else {
      const currentRej = win.onunhandledrejection as
        | (((ev: UnhandledRejectionEventLike) => unknown) & PatchedFunction)
        | null
        | undefined;
      if (!currentRej || !currentRej.__ldbgPatched) {
        this.origOnUnhandledRejection = currentRej;
        this.hasOrigOnUnhandledRejection = true;
        const wrappedRej: ((ev: UnhandledRejectionEventLike) => unknown) &
          PatchedFunction = function (
          this: unknown,
          ev: UnhandledRejectionEventLike,
        ): unknown {
          try {
            if (client.initialized && client.captureErrorsEnabled) {
              client.captureUnhandledRejection(ev?.reason);
            }
          } catch {
            // Ignore.
          }
          if (typeof client.origOnUnhandledRejection === 'function') {
            return client.origOnUnhandledRejection.call(this, ev);
          }
          return undefined;
        };
        wrappedRej.__ldbgPatched = true;
        win.onunhandledrejection = wrappedRej;
      }
    }
  }

  private captureUnhandledRejection(reason: unknown): void {
    const errObj = reason instanceof Error ? reason : undefined;
    const loc = errObj?.stack
      ? extractLocationFromStack(errObj.stack, 0)
      : { sourceFile: null, sourceLine: null };
    const message = errObj
      ? safeToString(errObj)
      : reason !== undefined
        ? `Unhandled rejection: ${safeToString(reason)}`
        : 'Unhandled promise rejection';

    this.emitEvent({
      level: 'error',
      source: 'unhandled_error',
      message,
      sourceFile: loc.sourceFile,
      sourceLine: loc.sourceLine,
      data: errObj
        ? { error: errObj, stack: errObj.stack }
        : { reason },
    });
  }

  private restoreWindowErrorHooks(): void {
    const win = this.hookedWindow ?? getWindow();
    if (win) {
      const curOnError = win.onerror as
        | (OnErrorHandler & PatchedFunction)
        | null
        | undefined;
      if (this.hasOrigOnError && curOnError?.__ldbgPatched) {
        win.onerror = this.origOnError ?? null;
      }
      if (
        this.unhandledRejectionListener &&
        typeof win.removeEventListener === 'function'
      ) {
        win.removeEventListener(
          'unhandledrejection',
          this.unhandledRejectionListener,
        );
      }
      const curRej = win.onunhandledrejection as
        | (((ev: UnhandledRejectionEventLike) => unknown) & PatchedFunction)
        | null
        | undefined;
      if (this.hasOrigOnUnhandledRejection && curRej?.__ldbgPatched) {
        win.onunhandledrejection = this.origOnUnhandledRejection ?? null;
      }
    }
    this.hookedWindow = null;
    this.origOnError = undefined;
    this.hasOrigOnError = false;
    this.unhandledRejectionListener = null;
    this.origOnUnhandledRejection = undefined;
    this.hasOrigOnUnhandledRejection = false;
  }

  emitSpan(span: SpanRecord): void {
    this.ensureInitialized();
    this.enqueue({ kind: 'span', record: span });
  }

  emitEvent(opts: {
    level: EventLevel;
    source: EventSource;
    message: string;
    sourceFile?: string | null;
    sourceLine?: number | null;
    data?: unknown;
    traceId?: string | null;
    spanId?: string | null;
  }): void {
    this.ensureInitialized();
    const active = getActiveContext();
    const record: EventRecord = {
      runId: this.runId,
      traceId: opts.traceId !== undefined ? opts.traceId : active?.traceId ?? null,
      spanId: opts.spanId !== undefined ? opts.spanId : active?.spanId ?? null,
      project: this.project,
      level: opts.level,
      source: opts.source,
      message: sanitizeString(opts.message),
      createdAt: Date.now(),
    };
    if (opts.sourceFile) {
      record.sourceFile = opts.sourceFile;
    }
    if (opts.sourceLine && opts.sourceLine > 0) {
      record.sourceLine = opts.sourceLine;
    }
    if (opts.data !== undefined) {
      record.data = sanitizeValue(opts.data);
    }
    this.enqueue({ kind: 'event', record });
  }
}

const client = new LdbgClient();

/**
 * Initializes or reconfigures the ldbg helper for Node.js or Browser.
 */
export function init(opts?: InitOptions): void {
  client.configure(opts);
}

/**
 * Restores patched globals (`fetch`, `console.error`, `window.onerror`) and
 * clears pending state (primarily for unit tests).
 */
export function reset(): void {
  client.reset();
}

/**
 * Wraps a synchronous or asynchronous function in an ldbg span, tracking
 * parent/child context automatically and capturing source location and errors.
 */
export function step<T>(
  name: string,
  fn: (span: StepHandle) => T,
  opts?: StepOptions,
): T {
  client.ensureInitialized();
  const loc = captureCallerLocation(step as (...args: never[]) => unknown);
  const active = getActiveContext();
  const traceId = active ? active.traceId : newTraceId();
  const parentSpanId = active ? active.spanId : null;
  const spanId = newSpanId();
  const kind: SpanKind = opts?.kind ?? 'fn';

  let inputVal: unknown;
  try {
    inputVal = opts?.input !== undefined ? sanitizeValue(opts.input) : undefined;
  } catch {
    inputVal = '[Unserializable]';
  }
  let outputVal: unknown;
  let hasOutput = false;
  let metaVal: Record<string, unknown> | undefined;

  if (opts?.meta !== undefined) {
    try {
      const sanitized = sanitizeValue(opts.meta);
      if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
        metaVal = sanitized as Record<string, unknown>;
      }
    } catch {
      // Ignore unserializable meta.
    }
  }

  const handle: StepHandle = {
    traceId,
    spanId,
    parentSpanId,
    setInput(val: unknown): void {
      try {
        inputVal = sanitizeValue(val);
      } catch {
        inputVal = '[Unserializable]';
      }
    },
    setOutput(val: unknown): void {
      try {
        outputVal = sanitizeValue(val);
        hasOutput = true;
      } catch {
        outputVal = '[Unserializable]';
        hasOutput = true;
      }
    },
    setMeta(data: Record<string, unknown>): void {
      try {
        const sanitized = sanitizeValue(data);
        if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
          metaVal = metaVal ? { ...metaVal, ...sanitized } : (sanitized as Record<string, unknown>);
        }
      } catch {
        // Ignore unserializable meta.
      }
    },
  };

  const startedAt = Date.now();
  const startMono = monotonicNowMs();
  let emitted = false;

  const finishSpan = (status: SpanStatus, err?: unknown): void => {
    if (emitted) return;
    emitted = true;
    try {
      const durationMs = Math.max(0, Math.round(monotonicNowMs() - startMono));
      const span: SpanRecord = {
        spanId,
        traceId,
        parentSpanId,
        runId: client.runId,
        project: client.project,
        kind,
        name: sanitizeString(safeToString(name)),
        status,
        startedAt,
        durationMs,
      };
      if (loc.sourceFile) span.sourceFile = loc.sourceFile;
      if (loc.sourceLine) span.sourceLine = loc.sourceLine;
      if (inputVal !== undefined) span.input = inputVal;
      if (hasOutput) span.output = outputVal;
      if (metaVal !== undefined) span.meta = metaVal;
      if (err !== undefined) {
        try {
          span.error = sanitizeValue(err);
        } catch {
          span.error = safeToString(err);
        }
      }
      client.emitSpan(span);
    } catch {
      // Never propagate telemetry errors to caller.
    }
  };

  const recordOutputAndFinish = (val: unknown): void => {
    try {
      if (!hasOutput && val !== undefined) {
        outputVal = sanitizeValue(val);
        hasOutput = true;
      }
    } catch {
      outputVal = '[Unserializable]';
      hasOutput = true;
    }
    finishSpan('ok');
  };

  return runInContext({ traceId, spanId }, () => {
    let result: T;
    try {
      result = fn(handle);
    } catch (err) {
      finishSpan('error', err);
      throw err;
    }

    if (isPromiseLike(result)) {
      return Promise.resolve(result).then(
        (resolved) => {
          recordOutputAndFinish(resolved);
          return resolved;
        },
        (err) => {
          finishSpan('error', err);
          throw err;
        },
      ) as unknown as T;
    }

    recordOutputAndFinish(result);
    return result;
  });
}

/**
 * Emits a structured log event attached to the active trace/span.
 */
export function log(msg: unknown, data?: unknown, opts?: LogOptions): void {
  const loc = captureCallerLocation(log as (...args: never[]) => unknown);
  client.emitEvent({
    level: normalizeLevel(opts?.level),
    source: 'sdk',
    message: safeToString(msg),
    sourceFile: loc.sourceFile,
    sourceLine: loc.sourceLine,
    data,
  });
}

/**
 * Emits an error event attached to the active trace/span.
 */
export function error(err: unknown, data?: unknown): void {
  const isErr = err instanceof Error;
  const loc =
    isErr && err.stack
      ? extractLocationFromStack(err.stack, 0)
      : captureCallerLocation(error as (...args: never[]) => unknown);
  const message = safeToString(err);

  let payload: unknown = data;
  if (isErr) {
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      payload = { ...(data as Record<string, unknown>), error: err };
    } else if (data !== undefined) {
      payload = { data, error: err };
    } else {
      payload = { error: err };
    }
  }

  client.emitEvent({
    level: 'error',
    source: 'sdk',
    message,
    sourceFile: loc.sourceFile,
    sourceLine: loc.sourceLine,
    data: payload,
  });
}

/**
 * Flushes queued runs, spans, and events to the collector, resolving cleanly
 * within `timeoutMs` even if the collector is unreachable.
 */
export function flush(timeoutMs = 1000): Promise<void> {
  return client.flush(timeoutMs);
}

/**
 * Node HTTP / Express / Connect middleware that extracts W3C `traceparent`
 * (or `x-ldbg-trace-id` fallback), runs downstream inside trace context, and
 * emits an `'http'` span on response completion.
 */
export function httpMiddleware(): HttpMiddleware {
  return function ldbgHttpMiddleware(
    req: IncomingMessageLike,
    res: ServerResponseLike,
    next?: NextFunction,
  ): void {
    client.ensureInitialized();
    const { traceId, parentSpanId } = parseTraceContextFromHeaders(req.headers);
    const spanId = newSpanId();
    const method = String(req.method || 'GET').toUpperCase();
    const rawUrl = String(req.originalUrl ?? req.url ?? '/');
    const pathOnly = rawUrl.split('?')[0] || '/';
    const startedAt = Date.now();
    const startMono = monotonicNowMs();

    let finished = false;
    const cleanup = (): void => {
      const remove = res.off ?? res.removeListener;
      if (typeof remove === 'function') {
        remove.call(res, 'finish', onFinish);
        remove.call(res, 'close', onClose);
      }
    };

    const complete = (thrownErr?: unknown): void => {
      if (finished) return;
      finished = true;
      cleanup();
      const durationMs = Math.max(0, Math.round(monotonicNowMs() - startMono));
      const statusCode =
        typeof res.statusCode === 'number' ? res.statusCode : undefined;
      const isErr =
        thrownErr !== undefined ||
        (statusCode !== undefined && statusCode >= 500);

      client.emitSpan({
        spanId,
        traceId,
        parentSpanId,
        runId: client.runId,
        project: client.project,
        kind: 'http',
        name: sanitizeString(`${method} ${pathOnly}`),
        status: isErr ? 'error' : 'ok',
        startedAt,
        durationMs,
        meta: {
          method,
          path: pathOnly,
          ...(statusCode !== undefined ? { statusCode } : {}),
        },
        error:
          thrownErr !== undefined
            ? sanitizeValue(thrownErr)
            : isErr
              ? { name: 'HttpError', message: `HTTP ${statusCode}` }
              : undefined,
      });
    };

    const onFinish = (): void => complete();
    const onClose = (): void => complete();

    if (typeof res.once === 'function') {
      res.once('finish', onFinish);
      res.once('close', onClose);
    } else if (typeof res.on === 'function') {
      res.on('finish', onFinish);
      res.on('close', onClose);
    }

    if (typeof next !== 'function') {
      return;
    }

    runInContext({ traceId, spanId }, () => {
      try {
        next();
      } catch (err) {
        complete(err);
        throw err;
      }
    });
  };
}
