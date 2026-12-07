import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { detectProjectContext } from './git.js';
import type { EventLevel, EventRecord, EventSource, RunRecord } from './types.js';

const DEFAULT_IDLE_FLUSH_MS = 150;
const HTTP_TIMEOUT_MS = 500;
const MAX_QUEUED_EVENTS = 5000;
const MAX_BATCH_EVENTS = 100;
const MAX_BATCH_BYTES = 1024 * 1024;

// Strips CSI (\x1b[... / \x9b...), OSC (\x1b]...BEL|ST), and single-char/charset ESC codes.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /(?:\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()#%*+\-./][A-Za-z0-9]|\u001b[@-Z\\-_])/g;

const PYTHON_TRACEBACK_START_RE = /^Traceback \(most recent call last\):\s*$/;
const PYTHON_CHAINED_LINES = new Set([
  'During handling of the above exception, another exception occurred:',
  'The above exception was the direct cause of the following exception:',
]);
const PYTHON_FRAME_RE = /^\s*File "([^"]+)", line (\d+)/;

const JS_ERROR_HEADER_RE =
  /^(?:Uncaught\s+)?(?:[A-Z][A-Za-z0-9_]*Error|Error)(?:\s*\[[^\]]+\])?:\s*.*$/;
const JS_STACK_LINE_RE = /^\s+at\s+/;
const JS_PAREN_FRAME_RE = /^\s+at\s+.*?\((.+?):(\d+)(?::\d+)?\)\s*$/;
const JS_BARE_FRAME_RE = /^\s+at\s+(?:async\s+)?(.+?):(\d+)(?::\d+)?\s*$/;

const LEVEL_MAP: Record<string, EventLevel> = {
  trace: 'debug',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  warning: 'warn',
  err: 'error',
  error: 'error',
  fatal: 'error',
  critical: 'error',
};

export interface StackTraceAccumulatorOptions {
  runId: string;
  project: string;
  rootDir?: string;
  idleFlushMs?: number;
  onEvents: (events: EventRecord[]) => void;
}

export interface RunWrappedProcessOptions {
  command: string;
  args: string[];
  project?: string;
  collectorUrl: string;
  cwd?: string;
  streamStdout?: NodeJS.WritableStream;
  streamStderr?: NodeJS.WritableStream;
}

type StreamChannel = Extract<EventSource, 'stdout' | 'stderr'>;

interface ParsedFrame {
  file: string;
  line: number;
}

interface PendingBlock {
  kind: 'python' | 'js';
  lines: string[];
  startedAt: number;
}

/**
 * Strips ANSI escape sequences (colors, cursor control, OSC links) from text.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function normalizeFrameFile(rawFile: string): string {
  if (rawFile.startsWith('file://')) {
    try {
      return fileURLToPath(rawFile);
    } catch {
      return rawFile;
    }
  }
  return rawFile;
}

function isExternalFrame(file: string): boolean {
  if (file.startsWith('node:') || file.startsWith('internal/') || file.startsWith('<')) {
    return true;
  }
  if (/[/\\](?:node_modules|site-packages|dist-packages|\.venv|venv)[/\\]/.test(file)) {
    return true;
  }
  if (/^(?:node_modules|site-packages|dist-packages|\.venv|venv)[/\\]/.test(file)) {
    return true;
  }
  if (/\/lib\/python\d*(?:\.\d+)?\/|\\lib\\python/i.test(file)) {
    return true;
  }
  return false;
}

function isProjectFrame(file: string, rootDir?: string): boolean {
  if (isExternalFrame(file)) return false;
  if (!rootDir) return true;
  if (!path.isAbsolute(file)) return true;

  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(file);
  return (
    resolvedFile === resolvedRoot ||
    resolvedFile.startsWith(resolvedRoot + path.sep)
  );
}

function parsePythonFrames(lines: string[]): ParsedFrame[] {
  const frames: ParsedFrame[] = [];
  for (const line of lines) {
    const match = PYTHON_FRAME_RE.exec(line);
    if (!match) continue;
    const lineNum = Number(match[2]);
    if (Number.isFinite(lineNum)) {
      frames.push({ file: match[1], line: lineNum });
    }
  }
  return frames;
}

function parseJsFrames(lines: string[]): ParsedFrame[] {
  const frames: ParsedFrame[] = [];
  for (const line of lines) {
    const match = JS_PAREN_FRAME_RE.exec(line) ?? JS_BARE_FRAME_RE.exec(line);
    if (!match) continue;
    const lineNum = Number(match[2]);
    if (Number.isFinite(lineNum)) {
      frames.push({ file: normalizeFrameFile(match[1]), line: lineNum });
    }
  }
  return frames;
}

function pickSourceFrame(
  lines: string[],
  kind: 'python' | 'js',
  rootDir?: string,
): ParsedFrame | null {
  const frames = kind === 'python' ? parsePythonFrames(lines) : parseJsFrames(lines);
  if (frames.length === 0) return null;

  if (kind === 'python') {
    // Python tracebacks are outermost -> innermost; pick last project frame.
    for (let i = frames.length - 1; i >= 0; i--) {
      if (isProjectFrame(frames[i].file, rootDir)) {
        return frames[i];
      }
    }
  } else {
    // JS/Node stack traces are innermost -> outermost; pick first project frame.
    for (let i = 0; i < frames.length; i++) {
      if (isProjectFrame(frames[i].file, rootDir)) {
        return frames[i];
      }
    }
  }

  return frames[0];
}

function parseEventLevel(raw: unknown, fallback: EventLevel): EventLevel {
  if (typeof raw === 'string') {
    return LEVEL_MAP[raw.trim().toLowerCase()] ?? fallback;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 20) return 'debug';
    if (raw <= 30) return 'info';
    if (raw <= 40) return 'warn';
    return 'error';
  }
  return fallback;
}

function parseJsonLogLine(
  trimmed: string,
  runId: string,
  project: string,
  source: StreamChannel,
  createdAt: number,
): EventRecord | null {
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const defaultLevel: EventLevel = source === 'stderr' ? 'error' : 'info';
  const level = parseEventLevel(obj.level ?? obj.severity ?? obj.lvl, defaultLevel);

  const rawMsg = obj.msg ?? obj.message ?? obj.err ?? obj.error;
  const message =
    typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : trimmed;

  const sourceFile =
    typeof obj.sourceFile === 'string' && obj.sourceFile.length > 0
      ? obj.sourceFile
      : undefined;
  const sourceLine =
    typeof obj.sourceLine === 'number' && Number.isFinite(obj.sourceLine)
      ? Math.floor(obj.sourceLine)
      : undefined;

  return {
    runId,
    project,
    level,
    source,
    message,
    ...(sourceFile ? { sourceFile } : {}),
    ...(sourceLine !== undefined ? { sourceLine } : {}),
    data: obj,
    createdAt,
  };
}

/**
 * Buffers partial pipe chunks per stream, parses structured JSON log lines,
 * and folds multi-line Python and Node/JS stack traces into single error events.
 */
export class StackTraceAccumulator {
  private readonly runId: string;
  private readonly project: string;
  private readonly rootDir?: string;
  private readonly idleFlushMs: number;
  private readonly onEvents: (events: EventRecord[]) => void;

  private readonly decoders: Record<StreamChannel, StringDecoder> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };
  private readonly lineBuffers: Record<StreamChannel, string> = {
    stdout: '',
    stderr: '',
  };
  private readonly pendingBlocks: Record<StreamChannel, PendingBlock | null> = {
    stdout: null,
    stderr: null,
  };
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: StackTraceAccumulatorOptions) {
    this.runId = opts.runId;
    this.project = opts.project;
    this.rootDir = opts.rootDir;
    this.idleFlushMs = opts.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS;
    this.onEvents = opts.onEvents;
  }

  push(source: StreamChannel, chunk: string | Buffer, timestamp = Date.now()): void {
    const text =
      typeof chunk === 'string' ? chunk : this.decoders[source].write(chunk);
    if (text.length === 0) return;

    this.lineBuffers[source] += text;
    const parts = this.lineBuffers[source].split('\n');
    this.lineBuffers[source] = parts.pop() ?? '';

    const batch: EventRecord[] = [];
    for (const rawLine of parts) {
      this.processLine(source, rawLine, timestamp, batch);
    }

    this.syncIdleTimer();

    if (batch.length > 0) {
      this.onEvents(batch);
    }
  }

  flush(timestamp = Date.now()): void {
    this.clearIdleTimer();

    const batch: EventRecord[] = [];
    for (const source of ['stdout', 'stderr'] as const) {
      const decodedTail = this.decoders[source].end();
      if (decodedTail.length > 0) {
        this.lineBuffers[source] += decodedTail;
      }
      if (this.lineBuffers[source].length > 0) {
        const remaining = this.lineBuffers[source];
        this.lineBuffers[source] = '';
        this.processLine(source, remaining, timestamp, batch);
      }
      this.flushPendingBlock(source, batch);
    }

    if (batch.length > 0) {
      this.onEvents(batch);
    }
  }

  private processLine(
    source: StreamChannel,
    rawLine: string,
    timestamp: number,
    out: EventRecord[],
  ): void {
    const line = stripAnsi(rawLine.replace(/\r$/, ''));
    const pending = this.pendingBlocks[source];

    if (pending?.kind === 'python') {
      if (line.trim().length === 0) {
        return;
      }
      if (
        /^\s+/.test(line) ||
        PYTHON_CHAINED_LINES.has(line.trim()) ||
        PYTHON_TRACEBACK_START_RE.test(line)
      ) {
        pending.lines.push(line);
        return;
      }
      pending.lines.push(line);
      this.flushPendingBlock(source, out);
      return;
    }

    if (pending?.kind === 'js') {
      if (JS_STACK_LINE_RE.test(line)) {
        pending.lines.push(line);
        return;
      }
      this.flushPendingBlock(source, out);
      // Fall through to handle the new non-stack line normally.
    }

    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }

    if (PYTHON_TRACEBACK_START_RE.test(line)) {
      this.pendingBlocks[source] = {
        kind: 'python',
        lines: [line],
        startedAt: timestamp,
      };
      return;
    }

    if (JS_ERROR_HEADER_RE.test(line)) {
      this.pendingBlocks[source] = {
        kind: 'js',
        lines: [line],
        startedAt: timestamp,
      };
      return;
    }

    const jsonEvent = parseJsonLogLine(
      trimmed,
      this.runId,
      this.project,
      source,
      timestamp,
    );
    if (jsonEvent) {
      out.push(jsonEvent);
      return;
    }

    out.push({
      runId: this.runId,
      project: this.project,
      level: source === 'stderr' ? 'error' : 'info',
      source,
      message: line,
      createdAt: timestamp,
    });
  }

  private flushPendingBlock(source: StreamChannel, out: EventRecord[]): void {
    const pending = this.pendingBlocks[source];
    if (!pending) return;
    this.pendingBlocks[source] = null;

    const frame = pickSourceFrame(pending.lines, pending.kind, this.rootDir);
    out.push({
      runId: this.runId,
      project: this.project,
      level: 'error',
      source,
      message: pending.lines.join('\n'),
      ...(frame ? { sourceFile: frame.file, sourceLine: frame.line } : {}),
      createdAt: pending.startedAt,
    });
  }

  private syncIdleTimer(): void {
    const hasPending =
      this.pendingBlocks.stdout !== null || this.pendingBlocks.stderr !== null;
    this.clearIdleTimer();
    if (!hasPending) return;

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const batch: EventRecord[] = [];
      this.flushPendingBlock('stdout', batch);
      this.flushPendingBlock('stderr', batch);
      if (batch.length > 0) {
        this.onEvents(batch);
      }
    }, this.idleFlushMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

async function safePostJson(url: string, body: unknown): Promise<void> {
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch {
    // Swallow network/timeout failures so the wrapped process is never disrupted.
  }
}

function resolveExitCode(
  code: number | null,
  signal: NodeJS.Signals | null,
): number {
  if (code !== null) return code;
  if (signal !== null) {
    const sigNum = os.constants.signals[signal];
    return typeof sigNum === 'number' ? 128 + sigNum : 1;
  }
  return 1;
}

/**
 * Spawns a child command, tees stdout/stderr live, captures parsed events and
 * folded stack traces to the collector, forwards termination signals, and
 * finishes the run before returning the child's exit code.
 */
export async function runWrappedProcess(
  opts: RunWrappedProcessOptions,
): Promise<number> {
  const baseUrl = opts.collectorUrl.replace(/\/+$/, '');
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const ctx = detectProjectContext(cwd, opts.project);
  const runId = crypto.randomUUID();
  const startedAt = Date.now();
  const outStream = opts.streamStdout ?? process.stdout;
  const errStream = opts.streamStderr ?? process.stderr;

  const runRecord: RunRecord = {
    id: runId,
    project: ctx.project,
    rootDir: ctx.rootDir,
    gitBranch: ctx.gitBranch,
    gitCommit: ctx.gitCommit,
    gitDirty: ctx.gitDirty,
    runtime: 'cli',
    startedAt,
  };

  await safePostJson(`${baseUrl}/v1/ingest`, { run: runRecord });

  let queuedEvents: EventRecord[] = [];
  let drainPromise: Promise<void> | null = null;

  const drainEvents = (): Promise<void> => {
    if (!drainPromise) {
      drainPromise = (async () => {
        try {
          while (queuedEvents.length > 0) {
            let count = 0;
            let approxBytes = 16;
            while (count < queuedEvents.length && count < MAX_BATCH_EVENTS) {
              const itemBytes =
                Buffer.byteLength(JSON.stringify(queuedEvents[count])) + 1;
              if (count > 0 && approxBytes + itemBytes > MAX_BATCH_BYTES) {
                break;
              }
              approxBytes += itemBytes;
              count += 1;
            }
            const batch = queuedEvents.splice(0, count);
            await safePostJson(`${baseUrl}/v1/ingest`, { events: batch });
          }
        } finally {
          drainPromise = null;
        }
      })();
    }
    return drainPromise;
  };

  const acc = new StackTraceAccumulator({
    runId,
    project: ctx.project,
    rootDir: ctx.rootDir,
    onEvents: (events) => {
      if (events.length === 0) return;
      if (events.length >= MAX_QUEUED_EVENTS) {
        queuedEvents = events.slice(-MAX_QUEUED_EVENTS);
      } else {
        const overflow = queuedEvents.length + events.length - MAX_QUEUED_EVENTS;
        if (overflow > 0) {
          queuedEvents.splice(0, overflow);
        }
        queuedEvents.push(...events);
      }
      void drainEvents();
    },
  });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LDBG_URL: baseUrl,
    LDBG_PROJECT: ctx.project,
    LDBG_RUN_ID: runId,
  };

  return await new Promise<number>((resolve) => {
    const child = spawn(opts.command, opts.args, {
      cwd,
      env: childEnv,
      stdio: ['inherit', 'pipe', 'pipe'],
    });

    let settled = false;

    const forwardSignal = (sig: NodeJS.Signals): void => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(sig);
        } catch {
          // Child already exited.
        }
      }
    };

    const onSigInt = (): void => forwardSignal('SIGINT');
    const onSigTerm = (): void => forwardSignal('SIGTERM');

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    const cleanupSignals = (): void => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };

    const finalize = async (exitCode: number): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanupSignals();

      acc.flush();
      while (drainPromise || queuedEvents.length > 0) {
        await drainEvents();
      }

      await safePostJson(
        `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/finish`,
        {
          endedAt: Date.now(),
          exitCode,
        },
      );

      resolve(exitCode);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      outStream.write(chunk);
      acc.push('stdout', chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      errStream.write(chunk);
      acc.push('stderr', chunk);
    });

    child.on('error', (err) => {
      const msg = `${err.message}\n`;
      errStream.write(msg);
      acc.push('stderr', msg);
      void finalize(1);
    });

    child.on('close', (code, signal) => {
      void finalize(resolveExitCode(code, signal));
    });
  });
}
