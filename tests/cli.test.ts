import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseCliArgs } from '../src/cli.js';

const execFileAsync = promisify(execFile);

const CLI_TS_PATH = path.resolve(import.meta.dirname, '../src/cli.ts');

function makeTempDir(t: test.TestContext, prefix = 'ldbg-cli-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    // Intentionally omit --no-warnings to verify cli.ts suppresses SQLite ExperimentalWarning itself.
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', CLI_TS_PATH, ...args],
      { env, timeout: 15_000 },
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as {
      code?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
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
      // Ignore
    }
  }
  return true;
}

test('parseCliArgs parses all subcommands and flags cleanly', () => {
  assert.deepEqual(
    parseCliArgs([
      'run',
      '--project',
      'rag-app',
      '--no-autostart',
      '--',
      'python',
      'eval.py',
      '--port',
      '9000',
    ]),
    {
      command: 'run',
      project: 'rag-app',
      noAutostart: true,
      cmd: ['python', 'eval.py', '--port', '9000'],
    },
  );

  assert.deepEqual(parseCliArgs(['start', '--port', '4400', '--bg']), {
    command: 'start',
    port: 4400,
    bg: true,
  });

  assert.deepEqual(parseCliArgs(['tail', '--level', 'error', '--follow']), {
    command: 'tail',
    level: 'error',
    follow: true,
  });

  assert.deepEqual(parseCliArgs(['clear', '--all']), {
    command: 'clear',
    all: true,
  });

  assert.deepEqual(parseCliArgs(['clear', '--project', 'my-app']), {
    command: 'clear',
    project: 'my-app',
    all: false,
  });

  assert.deepEqual(parseCliArgs(['stop']), { command: 'stop' });
  assert.deepEqual(parseCliArgs(['status']), { command: 'status' });
  assert.deepEqual(parseCliArgs(['--help']), { command: 'help' });
  assert.deepEqual(parseCliArgs([]), { command: 'help' });

  assert.throws(() => parseCliArgs(['start', '--port', 'abc']), /port/i);
  assert.throws(() => parseCliArgs(['start', '--host', '0.0.0.0']), /unknown option for start/i);
  assert.throws(() => parseCliArgs(['start', '--host=0.0.0.0']), /unknown option for start/i);
  assert.throws(() => parseCliArgs(['tail', '--level', 'verbose']), /level/i);
  assert.throws(() => parseCliArgs(['clear']), /clear/i);
  assert.throws(() => parseCliArgs(['clear', '--all', '--project', 'x']), /cannot be combined/i);
  assert.throws(() => parseCliArgs(['run', '--project', 'x']), /command/i);
  assert.throws(() => parseCliArgs(['unknown-cmd']), /unknown/i);
});

test('parseCliArgs validates mcp options', () => {
  assert.deepEqual(parseCliArgs(['mcp']), { command: 'mcp' });
  assert.deepEqual(parseCliArgs(['mcp', '--db', '/tmp/a.db']), {
    command: 'mcp',
    dbPath: '/tmp/a.db',
  });
  assert.deepEqual(parseCliArgs(['mcp', '--db= /tmp/a.db ']), {
    command: 'mcp',
    dbPath: '/tmp/a.db',
  });
  assert.deepEqual(parseCliArgs(['mcp', '--help']), { command: 'help' });
  assert.deepEqual(parseCliArgs(['mcp', '-h']), { command: 'help' });
  assert.throws(() => parseCliArgs(['mcp', '--db']), /--db/i);
  assert.throws(() => parseCliArgs(['mcp', '--db=']), /--db/i);
  assert.throws(() => parseCliArgs(['mcp', '--db', '   ']), /--db/i);
  assert.throws(() => parseCliArgs(['mcp', '--db', '--unknown']), /--db/i);
  assert.throws(() => parseCliArgs(['mcp', '--unknown']), /unknown option/i);
});

test('CLI daemon lifecycle: start --bg, status, run, tail, clear --all, and stop', async (t) => {
  const ldbgHome = makeTempDir(t, 'ldbg-cli-home-');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LDBG_HOME: ldbgHome,
  };
  delete env.LDBG_DB_PATH;
  delete env.LDBG_URL;

  const pidFile = path.join(ldbgHome, 'ldbg.pid');
  t.after(async () => {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited
        }
      }
    }
    await runCli(['stop'], env);
  });

  // 1. start --bg
  const startRes = await runCli(['start', '--port', String(port), '--bg'], env);
  assert.equal(startRes.code, 0, `start failed: ${startRes.stderr}`);
  assert.equal(startRes.stderr.includes('ExperimentalWarning'), false);
  assert.equal(fs.existsSync(pidFile), true);
  const daemonPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);
  assert.equal(isPidAlive(daemonPid), true);

  // 2. status prints running URL and zero ExperimentalWarning
  const statusRes = await runCli(['status'], env);
  assert.equal(statusRes.code, 0, `status failed: ${statusRes.stderr}`);
  assert.ok(statusRes.stdout.includes(baseUrl), statusRes.stdout);
  assert.equal(statusRes.stdout.includes('ExperimentalWarning'), false);
  assert.equal(statusRes.stderr.includes('ExperimentalWarning'), false);

  // 3. run wrapped script against running collector
  const runRes = await runCli(
    [
      'run',
      '--project',
      'cli-e2e',
      '--no-autostart',
      '--',
      process.execPath,
      '-e',
      "console.log('hello from cli'); console.error('boom from cli');",
    ],
    env,
  );
  assert.equal(runRes.code, 0, `run failed: ${runRes.stderr}`);
  assert.ok(runRes.stdout.includes('hello from cli'));
  assert.ok(runRes.stderr.includes('boom from cli'));
  assert.equal(runRes.stderr.includes('ExperimentalWarning'), false);

  // 4. tail filters events
  const tailAll = await runCli(['tail', '--project', 'cli-e2e'], env);
  assert.equal(tailAll.code, 0, `tail failed: ${tailAll.stderr}`);
  assert.ok(tailAll.stdout.includes('hello from cli'));
  assert.ok(tailAll.stdout.includes('boom from cli'));

  const tailErr = await runCli(
    ['tail', '--project', 'cli-e2e', '--level', 'error'],
    env,
  );
  assert.equal(tailErr.code, 0, `tail --level error failed: ${tailErr.stderr}`);
  assert.equal(tailErr.stdout.includes('hello from cli'), false);
  assert.ok(tailErr.stdout.includes('boom from cli'));

  // 5. clear --all clears collector data
  const clearRes = await runCli(['clear', '--all'], env);
  assert.equal(clearRes.code, 0, `clear failed: ${clearRes.stderr}`);
  assert.equal(clearRes.stderr.includes('ExperimentalWarning'), false);

  const afterClearRes = await fetch(`${baseUrl}/v1/events`);
  assert.equal(afterClearRes.status, 200);
  const afterClearJson = (await afterClearRes.json()) as { events: unknown[] };
  assert.equal(afterClearJson.events.length, 0);

  // 6. stop terminates daemon cleanly and removes PID file
  const stopRes = await runCli(['stop'], env);
  assert.equal(stopRes.code, 0, `stop failed: ${stopRes.stderr}`);
  assert.equal(fs.existsSync(pidFile), false);
  assert.equal(isPidAlive(daemonPid), false);

  const stoppedStatus = await runCli(['status'], env);
  assert.notEqual(stoppedStatus.code, 0);
});

test('ldbg run autostarts collector when not running and tail --follow streams new events', async (t) => {
  const ldbgHome = makeTempDir(t, 'ldbg-cli-auto-');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LDBG_HOME: ldbgHome,
  };
  delete env.LDBG_DB_PATH;
  delete env.LDBG_URL;

  const pidFile = path.join(ldbgHome, 'ldbg.pid');
  t.after(async () => {
    await runCli(['stop'], env);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited
        }
      }
    }
  });

  // Autostart via ldbg run
  const runRes = await runCli(
    [
      'run',
      '--project',
      'auto-proj',
      '--port',
      String(port),
      '--',
      process.execPath,
      '-e',
      "console.log('autostart ok');",
    ],
    env,
  );
  assert.equal(runRes.code, 0, `autostart run failed: ${runRes.stderr}`);
  assert.equal(fs.existsSync(pidFile), true);

  const health = await fetch(`${baseUrl}/v1/health`);
  assert.equal(health.status, 200);

  // tail --follow receives newly ingested SSE events
  const tailProc = spawn(
    process.execPath,
    ['--import', 'tsx', CLI_TS_PATH, 'tail', '--project', 'auto-proj', '--follow'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => {
    if (tailProc.exitCode === null && tailProc.signalCode === null) {
      tailProc.kill('SIGKILL');
    }
  });

  let tailOut = '';
  tailProc.stdout.on('data', (chunk: Buffer) => {
    tailOut += chunk.toString('utf8');
  });

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for initial tail output: ${tailOut}`));
    }, 5000);
    const check = (): void => {
      if (tailOut.includes('autostart ok')) {
        clearTimeout(timeout);
        resolve();
      }
    };
    tailProc.stdout.on('data', check);
    check();
  });

  // Give SSE connection a moment to register, then ingest a live event
  await new Promise((r) => setTimeout(r, 150));
  const ingestRes = await fetch(`${baseUrl}/v1/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [
        {
          runId: 'live-run-1',
          project: 'auto-proj',
          level: 'warn',
          source: 'sdk',
          message: 'streamed live warning',
          createdAt: Date.now(),
        },
      ],
    }),
  });
  assert.equal(ingestRes.status, 200);

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for streamed event: ${tailOut}`));
    }, 5000);
    const check = (): void => {
      if (tailOut.includes('streamed live warning')) {
        clearTimeout(timeout);
        resolve();
      }
    };
    tailProc.stdout.on('data', check);
    check();
  });

  tailProc.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    tailProc.once('close', () => resolve());
  });
});

test('LDBG_PORT env var controls default port for start, status, and stop', async (t) => {
  const ldbgHome = makeTempDir(t, 'ldbg-cli-envport-');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LDBG_HOME: ldbgHome,
    LDBG_PORT: String(port),
  };
  delete env.LDBG_DB_PATH;
  delete env.LDBG_URL;

  const pidFile = path.join(ldbgHome, 'ldbg.pid');
  t.after(async () => {
    await runCli(['stop'], env);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited
        }
      }
    }
  });

  // Invalid LDBG_PORT is rejected cleanly
  const badRes = await runCli(['status'], { ...env, LDBG_PORT: 'not-a-port' });
  assert.notEqual(badRes.code, 0);
  assert.match(badRes.stderr, /invalid port/i);

  // start --bg without --port uses LDBG_PORT and binds strictly to 127.0.0.1
  const startRes = await runCli(['start', '--bg'], env);
  assert.equal(startRes.code, 0, `start failed: ${startRes.stderr}`);
  assert.ok(startRes.stdout.includes(baseUrl), startRes.stdout);

  // status without collector.json fallback (test against fresh env with LDBG_PORT only)
  const statusRes = await runCli(['status'], env);
  assert.equal(statusRes.code, 0, `status failed: ${statusRes.stderr}`);
  assert.ok(statusRes.stdout.includes(baseUrl), statusRes.stdout);

  const stopRes = await runCli(['stop'], env);
  assert.equal(stopRes.code, 0, `stop failed: ${stopRes.stderr}`);
  assert.equal(fs.existsSync(pidFile), false);
});
