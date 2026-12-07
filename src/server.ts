import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { LdbgDatabase } from './db.js';
import type {
  EventLevel,
  EventSource,
  FinishRunPayload,
  IngestPayload,
  QueryFilters,
  SpanStatus,
  StreamDelta,
} from './types.js';

export interface ServerOptions {
  db: LdbgDatabase;
  port?: number;
  host?: string;
  webDistDir?: string;
  retentionIntervalMs?: number;
}

export interface LdbgServer {
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4319;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SSE_KEEPALIVE_MS = 20_000;
const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

const LEVEL_RANK: Record<EventLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const VALID_STATUSES = new Set<SpanStatus>(['running', 'ok', 'error']);
const VALID_LEVELS = new Set<EventLevel>(['debug', 'info', 'warn', 'error']);
const VALID_SOURCES = new Set<EventSource>([
  'sdk',
  'stdout',
  'stderr',
  'browser_console',
  'unhandled_error',
]);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

interface SseClient {
  res: ServerResponse;
  project?: string;
  runId?: string;
  minLevel?: number;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, traceparent, x-ldbg-trace-id',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
  headOnly = false,
): void {
  if (res.writableEnded || res.destroyed) return;
  setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(headOnly ? undefined : body);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function nonEmpty(val: string | null): string | undefined {
  return val !== null && val.length > 0 ? val : undefined;
}

function parseOptionalInt(
  raw: string | null,
  name: string,
  min?: number,
): number | undefined {
  if (raw === null || raw.length === 0) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new HttpError(400, `Invalid integer query parameter: ${name}`);
  }
  const intVal = Math.floor(num);
  if (min !== undefined && intVal < min) {
    throw new HttpError(400, `Query parameter ${name} must be >= ${min}`);
  }
  return intVal;
}

function parseQueryFilters(params: URLSearchParams): QueryFilters {
  const filters: QueryFilters = {};
  const project = nonEmpty(params.get('project'));
  if (project) filters.project = project;

  const runId = nonEmpty(params.get('runId') ?? params.get('run_id'));
  if (runId) filters.runId = runId;

  const status = nonEmpty(params.get('status'));
  if (status) {
    if (!VALID_STATUSES.has(status as SpanStatus)) {
      throw new HttpError(400, `Invalid status filter: ${status}`);
    }
    filters.status = status as SpanStatus;
  }

  const level = nonEmpty(params.get('level'));
  if (level) {
    if (!VALID_LEVELS.has(level as EventLevel)) {
      throw new HttpError(400, `Invalid level filter: ${level}`);
    }
    filters.level = level as EventLevel;
  }

  const source = nonEmpty(params.get('source'));
  if (source) {
    if (!VALID_SOURCES.has(source as EventSource)) {
      throw new HttpError(400, `Invalid source filter: ${source}`);
    }
    filters.source = source as EventSource;
  }

  const gitCommit = nonEmpty(
    params.get('gitCommit') ?? params.get('git_commit'),
  );
  if (gitCommit) filters.gitCommit = gitCommit;

  const q = nonEmpty(params.get('q'));
  if (q) filters.q = q;

  const sinceMs = parseOptionalInt(
    params.get('sinceMs') ?? params.get('since_ms'),
    'sinceMs',
  );
  if (sinceMs !== undefined) filters.sinceMs = sinceMs;

  const limit = parseOptionalInt(params.get('limit'), 'limit', 1);
  if (limit !== undefined) filters.limit = limit;

  const offset = parseOptionalInt(params.get('offset'), 'offset', 0);
  if (offset !== undefined) filters.offset = offset;

  return filters;
}

async function readJsonBody(
  req: IncomingMessage,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      throw new HttpError(413, 'Request body exceeds 4 MB limit');
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      req.resume();
      throw new HttpError(413, 'Request body exceeds 4 MB limit');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'Expected non-empty JSON object body');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }

  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }

  return parsed;
}

function validateIngestPayload(body: Record<string, unknown>): IngestPayload {
  if (body.run !== undefined && !isPlainObject(body.run)) {
    throw new HttpError(400, 'Field "run" must be an object');
  }
  for (const key of ['traces', 'spans', 'events'] as const) {
    const val = body[key];
    if (val !== undefined) {
      if (!Array.isArray(val) || !val.every(isPlainObject)) {
        throw new HttpError(400, `Field "${key}" must be an array of objects`);
      }
    }
  }
  return body as IngestPayload;
}

function matchesSseFilter(delta: StreamDelta, client: SseClient): boolean {
  if (client.project && delta.project !== client.project) {
    return false;
  }
  if (client.runId && delta.runId !== client.runId) {
    return false;
  }
  if (client.minLevel !== undefined) {
    if (delta.kind === 'event') {
      const rank = LEVEL_RANK[delta.level ?? 'info'] ?? 1;
      if (rank < client.minLevel) return false;
    } else if (delta.kind === 'trace' || delta.kind === 'span') {
      if (client.minLevel >= LEVEL_RANK.warn && delta.status !== 'error') {
        return false;
      }
    } else if (client.minLevel >= LEVEL_RANK.warn) {
      return false;
    }
  }
  return true;
}

function hasTraversalSegment(rawPath: string): boolean {
  if (rawPath.includes('\0')) return true;
  const check = (value: string): boolean =>
    value.split(/[/\\]/).some((seg) => seg === '..');
  if (check(rawPath)) return true;
  try {
    return check(decodeURIComponent(rawPath));
  } catch {
    return true;
  }
}

function resolveRealRoot(webDistDir: string): string | null {
  try {
    return fs.realpathSync(path.resolve(webDistDir));
  } catch {
    return null;
  }
}

function serveStaticFile(
  filePath: string,
  realRoot: string,
  res: ServerResponse,
  headOnly: boolean,
): boolean {
  let realFile: string;
  let stat: fs.Stats;
  try {
    realFile = fs.realpathSync(filePath);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return true;
    }
    stat = fs.statSync(realFile);
  } catch {
    return false;
  }

  if (!stat.isFile()) {
    return false;
  }

  const ext = path.extname(realFile).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const content = headOnly ? Buffer.alloc(0) : fs.readFileSync(realFile);
  setCorsHeaders(res);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
  });
  res.end(headOnly ? undefined : content);
  return true;
}

function handleStaticRequest(
  rawPathname: string,
  decodedPathname: string,
  webDistDir: string | undefined,
  res: ServerResponse,
  headOnly: boolean,
): void {
  if (hasTraversalSegment(rawPathname)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  if (!webDistDir) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const webRoot = path.resolve(webDistDir);
  const realRoot = resolveRealRoot(webDistDir);
  if (!realRoot) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const relPath = decodedPathname.replace(/^\/+/, '');
  const resolved = path.resolve(webRoot, relPath);
  if (resolved !== webRoot && !resolved.startsWith(webRoot + path.sep)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  const targetFile =
    resolved === webRoot ? path.join(webRoot, 'index.html') : resolved;
  if (serveStaticFile(targetFile, realRoot, res, headOnly)) {
    return;
  }

  // Try directory index.html if target is a subdirectory
  try {
    if (fs.statSync(resolved).isDirectory()) {
      if (
        serveStaticFile(
          path.join(resolved, 'index.html'),
          realRoot,
          res,
          headOnly,
        )
      ) {
        return;
      }
    }
  } catch {
    // Fall through to SPA fallback check
  }

  // SPA fallback only for non-/v1/ routes when index.html exists
  const indexHtml = path.join(webRoot, 'index.html');
  if (serveStaticFile(indexHtml, realRoot, res, headOnly)) {
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

/**
 * Starts the local HTTP collector, query API, SSE live stream, and optional
 * static Web UI server backed by `LdbgDatabase`.
 */
export async function startServer(opts: ServerOptions): Promise<LdbgServer> {
  const { db } = opts;
  const host = opts.host ?? DEFAULT_HOST;
  const requestedPort = opts.port ?? DEFAULT_PORT;
  const retentionIntervalMs =
    opts.retentionIntervalMs ?? DEFAULT_RETENTION_INTERVAL_MS;

  const sseClients = new Set<SseClient>();

  const broadcastDeltas = (deltas: StreamDelta[]): void => {
    if (sseClients.size === 0 || deltas.length === 0) return;
    for (const delta of deltas) {
      let frame: string | null = null;
      for (const client of sseClients) {
        if (!matchesSseFilter(delta, client)) continue;
        if (client.res.writableEnded || client.res.destroyed) {
          sseClients.delete(client);
          continue;
        }
        try {
          frame ??= `data: ${JSON.stringify(delta)}\n\n`;
          client.res.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    }
  };

  const keepaliveTimer = setInterval(() => {
    for (const client of sseClients) {
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_KEEPALIVE_MS);
  keepaliveTimer.unref();

  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  if (retentionIntervalMs > 0) {
    retentionTimer = setInterval(() => {
      try {
        db.pruneRetention();
      } catch {
        // Ignore transient pruning failures (e.g., during shutdown)
      }
    }, retentionIntervalMs);
    retentionTimer.unref();
  }

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

    let url: URL;
    let decodedPathname: string;
    try {
      url = new URL(rawUrl, 'http://127.0.0.1');
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }

    // Check API routes (/v1/*)
    if (decodedPathname === '/v1/health' && method === 'GET') {
      sendJson(res, 200, db.getHealth());
      return;
    }

    if (decodedPathname === '/v1/ingest' && method === 'POST') {
      const body = await readJsonBody(req);
      const payload = validateIngestPayload(body);
      let result: { traceIds: string[]; deltas: StreamDelta[] };
      try {
        result = db.ingest(payload);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Ingest failed';
        throw new HttpError(400, msg);
      }
      broadcastDeltas(result.deltas);
      sendJson(res, 200, { ok: true, traceIds: result.traceIds });
      return;
    }

    const finishMatch = /^\/v1\/runs\/([^/]+)\/finish$/.exec(rawPathname);
    if (finishMatch && method === 'POST') {
      let runId: string;
      try {
        runId = decodeURIComponent(finishMatch[1]);
      } catch {
        throw new HttpError(400, 'Malformed runId');
      }
      const body = await readJsonBody(req, true);
      const finishPayload: FinishRunPayload = {};
      if (body.endedAt !== undefined) {
        if (typeof body.endedAt !== 'number' || !Number.isFinite(body.endedAt)) {
          throw new HttpError(400, 'Field "endedAt" must be a finite number');
        }
        finishPayload.endedAt = body.endedAt;
      }
      if (body.exitCode !== undefined) {
        if (
          body.exitCode !== null &&
          (typeof body.exitCode !== 'number' || !Number.isFinite(body.exitCode))
        ) {
          throw new HttpError(
            400,
            'Field "exitCode" must be a finite number or null',
          );
        }
        finishPayload.exitCode = body.exitCode;
      }

      const { synthesizedTraceId } = db.finishRun(runId, finishPayload);
      if (synthesizedTraceId) {
        const detail = db.getTraceDetail(synthesizedTraceId);
        if (detail) {
          broadcastDeltas([
            {
              kind: 'trace',
              project: detail.trace.project,
              runId: detail.trace.runId,
              traceId: detail.trace.traceId,
              status: detail.trace.status,
              record: detail.trace,
            },
          ]);
        }
      }
      sendJson(res, 200, { ok: true, runId, synthesizedTraceId });
      return;
    }

    if (decodedPathname === '/v1/projects' && method === 'GET') {
      sendJson(res, 200, { projects: db.listProjects() });
      return;
    }

    if (decodedPathname === '/v1/runs' && method === 'GET') {
      const project = nonEmpty(url.searchParams.get('project'));
      const limit = parseOptionalInt(url.searchParams.get('limit'), 'limit', 1);
      sendJson(res, 200, { runs: db.listRuns(project, limit) });
      return;
    }

    if (decodedPathname === '/v1/traces' && method === 'GET') {
      const filters = parseQueryFilters(url.searchParams);
      sendJson(res, 200, { traces: db.queryTraces(filters) });
      return;
    }

    const traceMatch = /^\/v1\/traces\/([^/]+)$/.exec(rawPathname);
    if (traceMatch && method === 'GET') {
      let traceId: string;
      try {
        traceId = decodeURIComponent(traceMatch[1]);
      } catch {
        throw new HttpError(400, 'Malformed traceId');
      }
      const detail = db.getTraceDetail(traceId);
      if (!detail) {
        sendJson(res, 404, { error: 'Trace not found' });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    if (decodedPathname === '/v1/events' && method === 'GET') {
      const filters = parseQueryFilters(url.searchParams);
      sendJson(res, 200, { events: db.queryEvents(filters) });
      return;
    }

    if (decodedPathname === '/v1/stream' && method === 'GET') {
      const project = nonEmpty(url.searchParams.get('project'));
      const runId = nonEmpty(
        url.searchParams.get('runId') ?? url.searchParams.get('run_id'),
      );
      const levelRaw = nonEmpty(url.searchParams.get('level'));
      let minLevel: number | undefined;
      if (levelRaw) {
        if (!VALID_LEVELS.has(levelRaw as EventLevel)) {
          throw new HttpError(400, `Invalid level filter: ${levelRaw}`);
        }
        minLevel = LEVEL_RANK[levelRaw as EventLevel];
      }

      setCorsHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');

      const client: SseClient = { res, project, runId, minLevel };
      sseClients.add(client);
      const cleanup = (): void => {
        sseClients.delete(client);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (decodedPathname === '/v1/clear' && method === 'POST') {
      const body = await readJsonBody(req);
      const project =
        typeof body.project === 'string' && body.project.length > 0
          ? body.project
          : undefined;
      const runIdRaw = body.runId ?? body.run_id;
      const runId =
        typeof runIdRaw === 'string' && runIdRaw.length > 0
          ? runIdRaw
          : undefined;
      const all = body.all === true;

      if (!all && !project && !runId) {
        throw new HttpError(
          400,
          'Clear request must specify "all": true, "project", or "runId"',
        );
      }

      db.clearData({ all, project, runId });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (decodedPathname.startsWith('/v1/')) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'application/json; charset=utf-8', JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    handleStaticRequest(
      rawPathname,
      decodedPathname,
      opts.webDistDir,
      res,
      method === 'HEAD',
    );
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) {
        if (err.status === 413 && !res.headersSent) {
          res.setHeader('Connection', 'close');
        }
        sendJson(res, err.status, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal server error';
      sendJson(res, 500, { error: message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${formattedHost}:${port}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve, reject) => {
      clearInterval(keepaliveTimer);
      if (retentionTimer) {
        clearInterval(retentionTimer);
        retentionTimer = null;
      }
      for (const client of sseClients) {
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.end();
          }
        } catch {
          // Ignore errors closing client sockets
        }
      }
      sseClients.clear();

      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });
    return closePromise;
  };

  return { server, port, url, close };
}
