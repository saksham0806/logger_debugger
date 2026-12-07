import type {
  EventRecord,
  IngestPayload,
  RunRecord,
  SpanRecord,
  TraceIngestInput,
} from './types.js';

export interface SanitizeOptions {
  maxStringChars?: number;
  maxArrayItems?: number;
  maxDepth?: number;
}

const DEFAULT_MAX_STRING_CHARS = 262_144;
const DEFAULT_MAX_ARRAY_ITEMS = 50;
const DEFAULT_MAX_DEPTH = 8;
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
const TRUNCATED_SUFFIX_RE = / \[truncated \d+ chars\]$/;
const ARRAY_OVERFLOW_RE = /^\.\.\. \(\+\d+ more\)$/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;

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
 * Redacts known secret token patterns (Bearer tokens, sk-* keys) from free text.
 */
export function redactText(text: string): string {
  return text
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SK_TOKEN_RE, '[REDACTED]');
}

function sanitizeString(text: string, maxStringChars: number): string {
  const suffixMatch = TRUNCATED_SUFFIX_RE.exec(text);
  if (suffixMatch && suffixMatch.index <= maxStringChars) {
    const redactedPrefix = redactText(text.slice(0, suffixMatch.index));
    if (redactedPrefix.length <= maxStringChars) {
      return `${redactedPrefix}${suffixMatch[0]}`;
    }
    const omittedMatch = /(\d+)/.exec(suffixMatch[0]);
    const origOmitted = omittedMatch ? Number(omittedMatch[1]) : 0;
    const extra = redactedPrefix.length - maxStringChars;
    return `${redactedPrefix.slice(0, maxStringChars)} [truncated ${origOmitted + extra} chars]`;
  }
  const redacted = redactText(text);
  if (redacted.length <= maxStringChars) {
    return redacted;
  }
  const omitted = redacted.length - maxStringChars;
  return `${redacted.slice(0, maxStringChars)} [truncated ${omitted} chars]`;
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
  maxArrayItems: number,
): unknown[] {
  if (totalLen > maxArrayItems) {
    items.push(`... (+${totalLen - maxArrayItems} more)`);
  }
  return items;
}

/**
 * Recursively sanitizes an arbitrary payload value for safe JSON serialization
 * and bounded storage: summarizes dense vectors, masks secrets, caps strings,
 * arrays, and nesting depth, and neutralizes cycles/non-JSON primitives.
 */
export function sanitizeValue(
  value: unknown,
  opts?: SanitizeOptions,
): unknown {
  const maxStringChars = opts?.maxStringChars ?? DEFAULT_MAX_STRING_CHARS;
  const maxArrayItems = opts?.maxArrayItems ?? DEFAULT_MAX_ARRAY_ITEMS;
  const maxDepth = opts?.maxDepth ?? DEFAULT_MAX_DEPTH;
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
      return sanitizeString(val, maxStringChars);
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
    if (depth > maxDepth) {
      return '[MaxDepth]';
    }

    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
    }
    if (val instanceof RegExp) {
      return val.toString();
    }
    if (val instanceof ArrayBuffer) {
      return { __ldbg: 'bytes', byteLength: val.byteLength };
    }
    if (ArrayBuffer.isView(val)) {
      if (val instanceof DataView) {
        return { __ldbg: 'bytes', byteLength: val.byteLength };
      }
      const typed = val as unknown as ArrayLike<number | bigint>;
      const dtype = val.constructor?.name || 'TypedArray';
      if (typed.length > VECTOR_SUMMARIZE_THRESHOLD) {
        return summarizeNumericSequence(typed, dtype);
      }
      const limit = Math.min(typed.length, maxArrayItems);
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
      return capSequence(out, typed.length, maxArrayItems);
    }

    seen.add(val);
    try {
      if (Array.isArray(val)) {
        if (isNumericVector(val)) {
          return summarizeNumericSequence(val);
        }
        const last = val[val.length - 1];
        const hasOverflowMarker =
          maxArrayItems === DEFAULT_MAX_ARRAY_ITEMS &&
          val.length === maxArrayItems + 1 &&
          typeof last === 'string' &&
          ARRAY_OVERFLOW_RE.test(last);
        const limit = hasOverflowMarker
          ? maxArrayItems
          : Math.min(val.length, maxArrayItems);
        const out: unknown[] = [];
        for (let i = 0; i < limit; i++) {
          out.push(walk(val[i], depth + 1));
        }
        if (hasOverflowMarker) {
          out.push(last);
          return out;
        }
        return capSequence(out, val.length, maxArrayItems);
      }

      if (val instanceof Error) {
        const errOut: Record<string, unknown> = {
          name: val.name,
          message: sanitizeString(val.message, maxStringChars),
        };
        if (val.stack) {
          errOut.stack = sanitizeString(val.stack, maxStringChars);
        }
        if ('cause' in val && val.cause !== undefined) {
          errOut.cause = walk(val.cause, depth + 1);
        }
        return errOut;
      }

      if (val instanceof Set) {
        const out: unknown[] = [];
        let i = 0;
        for (const item of val) {
          if (i >= maxArrayItems) break;
          out.push(walk(item, depth + 1));
          i++;
        }
        return capSequence(out, val.size, maxArrayItems);
      }

      if (val instanceof Map) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of val.entries()) {
          const key = String(k);
          setSafeProp(
            out,
            key,
            isSensitiveKey(key) ? '[REDACTED]' : walk(v, depth + 1),
          );
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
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

function sanitizeRun(run: RunRecord): RunRecord {
  return {
    ...run,
    project: sanitizeString(run.project, DEFAULT_MAX_STRING_CHARS),
    rootDir:
      typeof run.rootDir === 'string'
        ? sanitizeString(run.rootDir, DEFAULT_MAX_STRING_CHARS)
        : run.rootDir,
    gitBranch:
      typeof run.gitBranch === 'string'
        ? sanitizeString(run.gitBranch, DEFAULT_MAX_STRING_CHARS)
        : run.gitBranch,
    gitCommit:
      typeof run.gitCommit === 'string'
        ? sanitizeString(run.gitCommit, DEFAULT_MAX_STRING_CHARS)
        : run.gitCommit,
  };
}

function sanitizeTrace(trace: TraceIngestInput): TraceIngestInput {
  return {
    ...trace,
    name: sanitizeString(trace.name, DEFAULT_MAX_STRING_CHARS),
  };
}

function sanitizeSpan(span: SpanRecord): SpanRecord {
  return {
    ...span,
    name: sanitizeString(span.name, DEFAULT_MAX_STRING_CHARS),
    input: span.input !== undefined ? sanitizeValue(span.input) : undefined,
    output: span.output !== undefined ? sanitizeValue(span.output) : undefined,
    meta:
      span.meta !== undefined
        ? (sanitizeValue(span.meta) as Record<string, unknown> | null)
        : undefined,
    error: span.error !== undefined ? sanitizeValue(span.error) : undefined,
  };
}

function sanitizeEvent(event: EventRecord): EventRecord {
  return {
    ...event,
    message: sanitizeString(String(event.message), DEFAULT_MAX_STRING_CHARS),
    data: event.data !== undefined ? sanitizeValue(event.data) : undefined,
  };
}

/**
 * Sanitizes an entire ingest batch before persistence or broadcast.
 */
export function sanitizeIngestBatch(payload: IngestPayload): IngestPayload {
  const out: IngestPayload = {};
  if (payload.run) {
    out.run = sanitizeRun(payload.run);
  }
  if (payload.traces) {
    out.traces = payload.traces.map(sanitizeTrace);
  }
  if (payload.spans) {
    out.spans = payload.spans.map(sanitizeSpan);
  }
  if (payload.events) {
    out.events = payload.events.map(sanitizeEvent);
  }
  return out;
}
