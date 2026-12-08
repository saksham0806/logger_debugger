#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventLevel, EventRecord, HealthInfo, StreamDelta } from './types.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4319;
const DEFAULT_TAIL_LIMIT = 50;
const HEALTH_POLL_TIMEOUT_MS = 3000;
const HEALTH_POLL_INTERVAL_MS = 50;
const STOP_TIMEOUT_MS = 3000;

const VALID_LEVELS = new Set<EventLevel>(['debug', 'info', 'warn', 'error']);

export type ParsedCliArgs =
  | { command: 'help' }
  | { command: 'version' }
  | { command: 'start'; port?: number; bg: boolean }
  | { command: 'stop'; port?: number }
  | { command: 'status'; port?: number }
  | { command: 'mcp'; dbPath?: string }
  | {
      command: 'run';
      project?: string;
      noAutostart: boolean;
      port?: number;
      cmd: string[];
    }
  | {
      command: 'tail';
      project?: string;
      level?: EventLevel;
      runId?: string;
      limit?: number;
      port?: number;
      follow: boolean;
    }
  | {
      command: 'clear';
      project?: string;
      runId?: string;
      port?: number;
      all: boolean;
    };

interface CollectorState {
  pid: number;
  port: number;
  url: string;
  dbPath: string;
  startedAt: number;
}

let warningFilterInstalled = false;

/**
 * Suppresses Node's ExperimentalWarning for node:sqlite before ./db.js is imported.
 */
function suppressSqliteExperimentalWarning(): void {
  if (warningFilterInstalled) return;
  warningFilterInstalled = true;
  const origEmit = process.emit;
  process.emit = function (event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'warning') {
      const warning = args[0] as
        | { name?: unknown; message?: unknown }
        | string
        | undefined;
      const name =
        typeof warning === 'object' && warning !== null
          ? String(warning.name ?? '')
          : '';
      const message =
        typeof warning === 'object' && warning !== null
          ? String(warning.message ?? '')
          : String(warning ?? '');
      if (name === 'ExperimentalWarning' && message.includes('SQLite')) {
        return false;
      }
    }
    return Reflect.apply(origEmit, process, [event, ...args]) as boolean;
  } as typeof process.emit;
}

function readFlagValue(
  argv: string[],
  index: number,
  flagName: string,
): { value: string; nextIndex: number } {
  const token = argv[index];
  const eqIdx = token.indexOf('=');
  if (eqIdx !== -1) {
    const val = token.slice(eqIdx + 1);
    if (val.length === 0) {
      throw new Error(`Missing value for ${flagName}`);
    }
    return { value: val, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parsePortValue(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid port: ${raw}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port (expected 0-65535): ${raw}`);
  }
  return port;
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for ${flagName}: ${raw}`);
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`${flagName} must be >= 1: ${raw}`);
  }
  return num;
}

function matchesFlag(token: string, name: string): boolean {
  return token === name || token.startsWith(`${name}=`);
}

/**
 * Parses CLI arguments (excluding node and script path) into a structured command object.
 */
export function parseCliArgs(argv: string[]): ParsedCliArgs {
  if (argv.length === 0) {
    return { command: 'help' };
  }

  const first = argv[0];
  if (first === '--help' || first === '-h' || first === 'help') {
    return { command: 'help' };
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    return { command: 'version' };
  }

  const rest = argv.slice(1);

  switch (first) {
    case 'mcp': {
      let dbPath: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (matchesFlag(arg, '--db')) {
          const parsed = readFlagValue(rest, i, '--db');
          dbPath = parsed.value.trim();
          if (!dbPath || (arg === '--db' && dbPath.startsWith('-'))) {
            throw new Error('Missing value for --db');
          }
          i = parsed.nextIndex;
        } else if (arg === '--help' || arg === '-h') {
          return { command: 'help' };
        } else {
          throw new Error(`Unknown option for mcp: ${arg}`);
        }
      }
      return { command: 'mcp', ...(dbPath !== undefined ? { dbPath } : {}) };
    }

    case 'start': {
      let port: number | undefined;
      let bg = false;

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--bg') {
          bg = true;
        } else if (matchesFlag(arg, '--port') || arg === '-p') {
          const parsed = readFlagValue(rest, i, '--port');
          port = parsePortValue(parsed.value);
          i = parsed.nextIndex;
        } else if (arg === '--help' || arg === '-h') {
          return { command: 'help' };
        } else {
          throw new Error(`Unknown option for start: ${arg}`);
        }
      }

      return {
        command: 'start',
        ...(port !== undefined ? { port } : {}),
        bg,
      };
    }

    case 'stop':
    case 'status': {
      let port: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (matchesFlag(arg, '--port') || arg === '-p') {
          const parsed = readFlagValue(rest, i, '--port');
          port = parsePortValue(parsed.value);
          i = parsed.nextIndex;
        } else if (arg === '--help' || arg === '-h') {
          return { command: 'help' };
        } else {
          throw new Error(`Unknown option for ${first}: ${arg}`);
        }
      }
      return {
        command: first,
        ...(port !== undefined ? { port } : {}),
      };
    }

    case 'run': {
      let project: string | undefined;
      let noAutostart = false;
      let port: number | undefined;
      let cmd: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--') {
          cmd = rest.slice(i + 1);
          break;
        }
        if (!arg.startsWith('-')) {
          cmd = rest.slice(i);
          break;
        }
        if (arg === '--no-autostart') {
          noAutostart = true;
        } else if (matchesFlag(arg, '--project')) {
          const parsed = readFlagValue(rest, i, '--project');
          project = parsed.value;
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--port')) {
          const parsed = readFlagValue(rest, i, '--port');
          port = parsePortValue(parsed.value);
          i = parsed.nextIndex;
        } else if (arg === '--help' || arg === '-h') {
          return { command: 'help' };
        } else {
          throw new Error(`Unknown option for run: ${arg}`);
        }
      }

      if (cmd.length === 0) {
        throw new Error(
          'Missing command to execute. Usage: ldbg run [--project NAME] [--no-autostart] -- <cmd...>',
        );
      }

      return {
        command: 'run',
        ...(project !== undefined ? { project } : {}),
        noAutostart,
        ...(port !== undefined ? { port } : {}),
        cmd,
      };
    }

    case 'tail': {
      let project: string | undefined;
      let level: EventLevel | undefined;
      let runId: string | undefined;
      let limit: number | undefined;
      let port: number | undefined;
      let follow = false;

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--follow' || arg === '-f') {
          follow = true;
        } else if (matchesFlag(arg, '--project')) {
          const parsed = readFlagValue(rest, i, '--project');
          project = parsed.value;
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--level')) {
          const parsed = readFlagValue(rest, i, '--level');
          if (!VALID_LEVELS.has(parsed.value as EventLevel)) {
            throw new Error(
              `Invalid level "${parsed.value}" (expected debug, info, warn, or error)`,
            );
          }
          level = parsed.value as EventLevel;
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--run-id') || matchesFlag(arg, '--runId')) {
          const parsed = readFlagValue(rest, i, '--run-id');
          runId = parsed.value;
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--limit') || arg === '-n') {
          const parsed = readFlagValue(rest, i, '--limit');
          limit = parsePositiveInt(parsed.value, '--limit');
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--port')) {
          const parsed = readFlagValue(rest, i, '--port');
          port = parsePortValue(parsed.value);
          i = parsed.nextIndex;
        } else if (arg === '--help' || arg === '-h') {
          return { command: 'help' };
        } else {
          throw new Error(`Unknown option for tail: ${arg}`);
        }
      }

      return {
        command: 'tail',
        ...(project !== undefined ? { project } : {}),
        ...(level !== undefined ? { level } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(port !== undefined ? { port } : {}),
        follow,
      };
    }

    case 'clear': {
      let project: string | undefined;
      let runId: string | undefined;
      let port: number | undefined;
      let all = false;

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--all') {
          all = true;
        } else if (matchesFlag(arg, '--project')) {
          const parsed = readFlagValue(rest, i, '--project');
          project = parsed.value;
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--run-id') || matchesFlag(arg, '--runId')) {
          const parsed = readFlagValue(rest, i, '--run-id');
          runId = parsed.value;
          i = parsed.nextIndex;
        } else if (matchesFlag(arg, '--port')) {
          const parsed = readFlagValue(rest, i, '--port');
          port = parsePortValue(parsed.value);
          i = parsed.nextIndex;
        } else if (arg === '--help' || arg === '-h') {
          return { command: 'help' };
        } else {
          throw new Error(`Unknown option for clear: ${arg}`);
        }
      }

      if (!all && !project && !runId) {
        throw new Error(
          'clear requires --all, --project NAME, or --run-id ID',
        );
      }
      if (all && (project || runId)) {
        throw new Error(
          'clear --all cannot be combined with --project or --run-id',
        );
      }

      return {
        command: 'clear',
        ...(project !== undefined ? { project } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(port !== undefined ? { port } : {}),
        all,
      };
    }

    default:
      throw new Error(`Unknown command: ${first}`);
  }
}

function resolveLdbgHome(): string {
  const envHome = process.env.LDBG_HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.local', 'share', 'ldbg');
}

function resolveDbPath(): string {
  const envDb = process.env.LDBG_DB_PATH?.trim();
  if (envDb) {
    return path.resolve(envDb);
  }
  return path.join(resolveLdbgHome(), 'ldbg.db');
}

function getRuntimePaths(): {
  ldbgHome: string;
  dbPath: string;
  pidFile: string;
  stateFile: string;
  logFile: string;
} {
  const ldbgHome = resolveLdbgHome();
  return {
    ldbgHome,
    dbPath: resolveDbPath(),
    pidFile: path.join(ldbgHome, 'ldbg.pid'),
    stateFile: path.join(ldbgHome, 'collector.json'),
    logFile: path.join(ldbgHome, 'collector.log'),
  };
}

function resolveWebDistDir(): string | undefined {
  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(cliDir, '../web'),
    path.resolve(cliDir, '../../dist/web'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

function readPackageVersion(): string {
  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(cliDir, '../package.json'),
    path.resolve(cliDir, '../../package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        version?: unknown;
      };
      if (typeof parsed.version === 'string' && parsed.version.length > 0) {
        return parsed.version;
      }
    } catch {
      // Try next candidate
    }
  }
  return '0.1.0';
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const state = stat.slice(rparen + 2, rparen + 3);
        if (state === 'Z' || state === 'X') {
          return false;
        }
      }
    } catch {
      // Ignore /proc read failures (e.g. process exited concurrently)
    }
  }
  return true;
}

function readPidFile(pidFile: string): number | null {
  try {
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function readStateFile(stateFile: string): CollectorState | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(stateFile, 'utf8'),
    ) as Partial<CollectorState>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.port === 'number' &&
      typeof parsed.url === 'string'
    ) {
      return parsed as CollectorState;
    }
    return null;
  } catch {
    return null;
  }
}

function removeRuntimeFiles(
  pidFile: string,
  stateFile: string,
  expectedPid?: number,
): void {
  if (expectedPid !== undefined) {
    const current = readPidFile(pidFile);
    if (current !== null && current !== expectedPid) {
      return;
    }
  }
  fs.rmSync(pidFile, { force: true });
  fs.rmSync(stateFile, { force: true });
}

function isLocalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '::1' ||
      u.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function resolveDefaultPort(): number {
  const envPort = process.env.LDBG_PORT?.trim();
  if (envPort) {
    return parsePortValue(envPort);
  }
  return DEFAULT_PORT;
}

function resolveCollectorTarget(portOverride?: number): {
  url: string;
  port: number;
  pid: number | null;
  isLocal: boolean;
} {
  const { pidFile, stateFile } = getRuntimePaths();
  const pid = readPidFile(pidFile);
  const alivePid = pid !== null && isProcessAlive(pid) ? pid : null;

  if (portOverride !== undefined) {
    return {
      url: `http://${DEFAULT_HOST}:${portOverride}`,
      port: portOverride,
      pid: alivePid,
      isLocal: true,
    };
  }

  const envUrl = process.env.LDBG_URL?.trim();
  if (envUrl) {
    const cleanUrl = envUrl.replace(/\/+$/, '');
    let port = resolveDefaultPort();
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.port) port = Number(parsed.port);
    } catch {
      // Fallback to default port
    }
    return {
      url: cleanUrl,
      port,
      pid: alivePid,
      isLocal: isLocalUrl(cleanUrl),
    };
  }

  const state = readStateFile(stateFile);
  if (state && isProcessAlive(state.pid)) {
    return {
      url: state.url.replace(/\/+$/, ''),
      port: state.port,
      pid: state.pid,
      isLocal: true,
    };
  }

  const defaultPort = resolveDefaultPort();
  return {
    url: `http://${DEFAULT_HOST}:${defaultPort}`,
    port: defaultPort,
    pid: alivePid,
    isLocal: true,
  };
}

async function fetchHealth(
  baseUrl: string,
  timeoutMs = 500,
): Promise<HealthInfo | null> {
  try {
    const res = await fetch(`${baseUrl}/v1/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as HealthInfo;
  } catch {
    return null;
  }
}

function buildChildExecArgv(): string[] {
  const valueFlags = new Set([
    '--import',
    '--require',
    '-r',
    '--loader',
    '--experimental-loader',
    '--conditions',
    '-C',
    '--env-file',
  ]);
  const boolFlags = new Set([
    '--no-warnings',
    '--experimental-strip-types',
    '--enable-source-maps',
  ]);

  const out: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (boolFlags.has(arg)) {
      out.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (valueFlags.has(flagName)) {
      if (eqIdx !== -1) {
        out.push(arg);
      } else if (argv[i + 1] !== undefined) {
        out.push(arg, argv[i + 1]);
        i++;
      }
    }
  }
  return out;
}

function readLogTail(logFile: string, maxLines = 20): string {
  try {
    const content = fs.readFileSync(logFile, 'utf8').trim();
    if (!content) return '';
    return content.split('\n').slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startForegroundServer(opts: {
  port?: number;
}): Promise<void> {
  const { ldbgHome, dbPath, pidFile, stateFile } = getRuntimePaths();
  fs.mkdirSync(ldbgHome, { recursive: true });

  const existingPid = readPidFile(pidFile);
  if (existingPid !== null) {
    if (isProcessAlive(existingPid)) {
      throw new Error(`Collector is already running (pid ${existingPid})`);
    }
    removeRuntimeFiles(pidFile, stateFile);
  }

  const { openDatabase } = await import('./db.js');
  const { startServer } = await import('./server.js');

  const db = openDatabase(dbPath);
  let server;
  try {
    server = await startServer({
      db,
      port: opts.port ?? resolveDefaultPort(),
      host: DEFAULT_HOST,
      webDistDir: resolveWebDistDir(),
    });
  } catch (err) {
    db.close();
    throw err;
  }

  const state: CollectorState = {
    pid: process.pid,
    port: server.port,
    url: server.url,
    dbPath,
    startedAt: Date.now(),
  };

  fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');

  process.stdout.write(`ldbg collector listening on ${server.url}\n`);

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    removeRuntimeFiles(pidFile, stateFile, process.pid);
    try {
      await server.close();
    } finally {
      db.close();
    }
  };

  await new Promise<void>((resolve) => {
    const onSignal = (): void => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      void shutdown().then(resolve, resolve);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });
}

async function startBackgroundDaemon(opts: {
  port?: number;
}): Promise<{ pid: number; url: string }> {
  const { ldbgHome, pidFile, stateFile, logFile } = getRuntimePaths();
  fs.mkdirSync(ldbgHome, { recursive: true });

  const requestedPort = opts.port ?? resolveDefaultPort();

  const existingPid = readPidFile(pidFile);
  if (existingPid !== null) {
    if (isProcessAlive(existingPid)) {
      const state = readStateFile(stateFile);
      const existingUrl =
        state?.url ?? `http://${DEFAULT_HOST}:${state?.port ?? requestedPort}`;
      const health = await fetchHealth(existingUrl, 500);
      if (health) {
        return { pid: existingPid, url: existingUrl };
      }
      throw new Error(
        `Collector process ${existingPid} is running but health check failed at ${existingUrl}`,
      );
    }
    removeRuntimeFiles(pidFile, stateFile);
  }

  const cliPath = fileURLToPath(import.meta.url);
  const childArgs = [
    ...buildChildExecArgv(),
    cliPath,
    'start',
    '--port',
    String(requestedPort),
  ];

  const logFd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env },
    });
  } finally {
    fs.closeSync(logFd);
  }

  if (!child.pid) {
    throw new Error('Failed to spawn background collector process');
  }
  const childPid = child.pid;

  let exitReason: string | null = null;
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exitReason = signal
      ? `terminated by signal ${signal}`
      : `exited with code ${code ?? 1}`;
  };
  const onError = (err: Error): void => {
    exitReason = err.message;
  };
  child.once('exit', onExit);
  child.once('error', onError);
  child.unref();

  const deadline = Date.now() + HEALTH_POLL_TIMEOUT_MS;
  try {
    while (Date.now() < deadline) {
      if (exitReason !== null) {
        const logTail = readLogTail(logFile);
        throw new Error(
          `Collector daemon ${exitReason}.${logTail ? `\n${logTail}` : ''}`,
        );
      }

      const state = readStateFile(stateFile);
      const pidOnDisk = readPidFile(pidFile);
      const candidateUrl =
        requestedPort > 0
          ? `http://${DEFAULT_HOST}:${requestedPort}`
          : state?.pid === childPid
            ? state.url
            : null;

      if (candidateUrl && pidOnDisk === childPid) {
        const health = await fetchHealth(candidateUrl, 300);
        if (health) {
          return { pid: childPid, url: candidateUrl };
        }
      }

      await sleep(HEALTH_POLL_INTERVAL_MS);
    }

    if (isProcessAlive(childPid)) {
      try {
        process.kill(childPid, 'SIGTERM');
      } catch {
        // Ignore cleanup failure
      }
    }
    removeRuntimeFiles(pidFile, stateFile, childPid);
    const logTail = readLogTail(logFile);
    throw new Error(
      `Timed out waiting for collector health check after ${HEALTH_POLL_TIMEOUT_MS}ms.${
        logTail ? `\n${logTail}` : ''
      }`,
    );
  } finally {
    child.off('exit', onExit);
    child.off('error', onError);
  }
}

async function stopDaemon(): Promise<void> {
  const { pidFile, stateFile } = getRuntimePaths();
  const pid = readPidFile(pidFile);

  if (pid === null) {
    removeRuntimeFiles(pidFile, stateFile);
    process.stdout.write('Collector is not running.\n');
    return;
  }

  if (!isProcessAlive(pid)) {
    removeRuntimeFiles(pidFile, stateFile);
    process.stdout.write(`Removed stale PID file (pid ${pid}).\n`);
    return;
  }

  process.kill(pid, 'SIGTERM');

  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await sleep(HEALTH_POLL_INTERVAL_MS);
  }

  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process may have just exited
    }
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      await sleep(25);
    }
  }

  removeRuntimeFiles(pidFile, stateFile);
  process.stdout.write(`Collector stopped (pid ${pid}).\n`);
}

async function printStatus(portOverride?: number): Promise<number> {
  const { pidFile, stateFile } = getRuntimePaths();
  const target = resolveCollectorTarget(portOverride);
  const health = await fetchHealth(target.url, 1000);

  if (!health) {
    if (target.pid === null && fs.existsSync(pidFile)) {
      removeRuntimeFiles(pidFile, stateFile);
    }
    process.stdout.write(`Collector is not running (${target.url}).\n`);
    return 1;
  }

  const pidLabel = target.pid !== null ? ` (pid ${target.pid})` : '';
  const uptimeSec = (health.uptimeMs / 1000).toFixed(1);
  process.stdout.write(
    `Collector running at ${target.url}${pidLabel}\n` +
      `Database: ${health.dbPath}\n` +
      `Uptime: ${uptimeSec}s\n` +
      `Counts: runs=${health.counts.runs} traces=${health.counts.traces} spans=${health.counts.spans} events=${health.counts.events}\n`,
  );
  return 0;
}

/**
 * Ensures a local collector daemon is running, starting one in the background if needed.
 */
async function ensureCollectorRunning(portOverride?: number): Promise<string> {
  const target = resolveCollectorTarget(portOverride);
  const health = await fetchHealth(target.url, 400);
  if (health) {
    return target.url;
  }

  if (!target.isLocal) {
    return target.url;
  }

  const started = await startBackgroundDaemon({ port: target.port });
  return started.url;
}

async function runCommand(args: Extract<ParsedCliArgs, { command: 'run' }>): Promise<number> {
  let collectorUrl = resolveCollectorTarget(args.port).url;

  if (!args.noAutostart) {
    try {
      collectorUrl = await ensureCollectorRunning(args.port);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ldbg: warning: failed to autostart collector: ${msg}\n`);
    }
  }

  const { runWrappedProcess } = await import('./runner.js');
  return await runWrappedProcess({
    command: args.cmd[0],
    args: args.cmd.slice(1),
    project: args.project,
    collectorUrl,
  });
}

function formatEventLine(event: EventRecord): string {
  const ts = new Date(event.createdAt).toISOString();
  const level = event.level.toUpperCase().padEnd(5, ' ');
  const loc =
    event.sourceFile && event.sourceLine !== undefined && event.sourceLine !== null
      ? ` (${event.sourceFile}:${event.sourceLine})`
      : event.sourceFile
        ? ` (${event.sourceFile})`
        : '';
  const burst =
    event.burstCount && event.burstCount > 1 ? ` [x${event.burstCount}]` : '';
  return `${ts} [${level}] [${event.project}]${loc}${burst} ${event.message}`;
}

async function tailCommand(args: Extract<ParsedCliArgs, { command: 'tail' }>): Promise<void> {
  const target = resolveCollectorTarget(args.port);
  const query = new URLSearchParams();
  if (args.project) query.set('project', args.project);
  if (args.level) query.set('level', args.level);
  if (args.runId) query.set('runId', args.runId);
  query.set('limit', String(args.limit ?? DEFAULT_TAIL_LIMIT));

  const res = await fetch(`${target.url}/v1/events?${query.toString()}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to fetch events (${res.status}): ${text}`);
  }

  const payload = (await res.json()) as { events: EventRecord[] };
  const initialEvents = payload.events.slice().reverse();
  const seenIds = new Set<number>();

  for (const ev of initialEvents) {
    if (typeof ev.id === 'number') {
      seenIds.add(ev.id);
    }
    process.stdout.write(`${formatEventLine(ev)}\n`);
  }

  if (!args.follow) {
    return;
  }

  const streamParams = new URLSearchParams();
  if (args.project) streamParams.set('project', args.project);
  if (args.level) streamParams.set('level', args.level);
  if (args.runId) streamParams.set('runId', args.runId);

  const ac = new AbortController();
  const onStop = (): void => {
    ac.abort();
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);

  try {
    const streamRes = await fetch(
      `${target.url}/v1/stream?${streamParams.toString()}`,
      {
        headers: { Accept: 'text/event-stream' },
        signal: ac.signal,
      },
    );
    if (!streamRes.ok || !streamRes.body) {
      throw new Error(`Failed to open event stream (${streamRes.status})`);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];

    const flushSseFrame = (): void => {
      if (dataLines.length === 0) return;
      const raw = dataLines.join('\n');
      dataLines = [];
      let delta: StreamDelta;
      try {
        delta = JSON.parse(raw) as StreamDelta;
      } catch {
        return;
      }
      if (delta.kind !== 'event') return;
      const ev = delta.record as EventRecord;
      if (typeof ev.id === 'number') {
        if (seenIds.has(ev.id)) return;
        seenIds.add(ev.id);
        if (seenIds.size > 4096) {
          const oldest = seenIds.values().next().value;
          if (oldest !== undefined) seenIds.delete(oldest);
        }
      }
      process.stdout.write(`${formatEventLine(ev)}\n`);
    };

    for await (const chunk of streamRes.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line.length === 0) {
          flushSseFrame();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    flushSseFrame();
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
  }
}

async function clearCommand(args: Extract<ParsedCliArgs, { command: 'clear' }>): Promise<void> {
  const target = resolveCollectorTarget(args.port);
  const body = args.all
    ? { all: true }
    : {
        ...(args.project ? { project: args.project } : {}),
        ...(args.runId ? { runId: args.runId } : {}),
      };

  const health = await fetchHealth(target.url, 500);
  if (health) {
    const res = await fetch(`${target.url}/v1/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Failed to clear data (${res.status}): ${text}`);
    }
  } else if (args.port === undefined && !process.env.LDBG_URL?.trim()) {
    const { openDatabase } = await import('./db.js');
    const db = openDatabase(resolveDbPath());
    try {
      db.clearData(body);
    } finally {
      db.close();
    }
  } else {
    throw new Error(`Collector is not reachable at ${target.url}`);
  }

  if (args.all) {
    process.stdout.write('Cleared all ldbg data.\n');
  } else if (args.project) {
    process.stdout.write(`Cleared ldbg data for project "${args.project}".\n`);
  } else if (args.runId) {
    process.stdout.write(`Cleared ldbg data for run "${args.runId}".\n`);
  }
}

function printHelp(): void {
  process.stdout.write(
    `ldbg - Local personal debugger assistant\n\n` +
      `Usage:\n` +
      `  ldbg start [--port N] [--bg]\n` +
      `  ldbg stop\n` +
      `  ldbg status\n` +
      `  ldbg mcp [--db PATH]\n` +
      `  ldbg run [--project NAME] [--no-autostart] -- <cmd...>\n` +
      `  ldbg tail [--project NAME] [--level LEVEL] [--follow]\n` +
      `  ldbg clear [--project NAME | --all]\n\n` +
      `Options:\n` +
      `  -h, --help       Show help\n` +
      `  -v, --version    Show version\n\n` +
      `Environment:\n` +
      `  LDBG_PORT        Collector port (default: 4319)\n` +
      `  LDBG_HOME        Data directory (default: ~/.local/share/ldbg)\n` +
      `  LDBG_DB_PATH     SQLite database file path\n` +
      `  LDBG_URL         Collector base URL override\n`,
  );
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  suppressSqliteExperimentalWarning();

  const parsed = parseCliArgs(argv);

  switch (parsed.command) {
    case 'help':
      printHelp();
      return 0;

    case 'version':
      process.stdout.write(`${readPackageVersion()}\n`);
      return 0;

    case 'mcp': {
      const { runMcpStdioServer } = await import('./mcp.js');
      await runMcpStdioServer({
        dbPath: parsed.dbPath ?? resolveDbPath(),
        collectorUrl: () => resolveCollectorTarget().url,
      });
      return 0;
    }

    case 'start':
      if (parsed.bg) {
        const started = await startBackgroundDaemon({
          port: parsed.port,
        });
        process.stdout.write(
          `ldbg collector running at ${started.url} (pid ${started.pid})\n`,
        );
      } else {
        await startForegroundServer({
          port: parsed.port,
        });
      }
      return 0;

    case 'stop':
      await stopDaemon();
      return 0;

    case 'status':
      return await printStatus(parsed.port);

    case 'run':
      return await runCommand(parsed);

    case 'tail':
      await tailCommand(parsed);
      return 0;

    case 'clear':
      await clearCommand(parsed);
      return 0;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      fs.realpathSync(entry) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().then(
    (code) => {
      if (code !== 0) {
        process.exitCode = code;
      }
    },
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ldbg: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
