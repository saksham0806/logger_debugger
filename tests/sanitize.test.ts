import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeValue, sanitizeIngestBatch } from '../src/sanitize.ts';

test('summarizes numeric arrays longer than 32 elements', () => {
  const vec = Array.from({ length: 1536 }, (_, i) => i * 0.5);
  const out = sanitizeValue(vec) as Record<string, unknown>;
  assert.equal(out.__ldbg, 'vector');
  assert.equal(out.len, 1536);
  assert.equal(out.min, 0);
  assert.equal(out.max, 1535 * 0.5);
  assert.deepEqual(out.sample, [0, 0.5, 1, 1.5, 2, 2.5]);
});

test('summarizes TypedArrays longer than 32 elements', () => {
  const vec = new Float32Array(1536);
  for (let i = 0; i < vec.length; i++) vec[i] = i * 0.25;
  const out = sanitizeValue(vec) as Record<string, unknown>;
  assert.equal(out.__ldbg, 'vector');
  assert.equal(out.len, 1536);
  assert.equal(out.dtype, 'Float32Array');
  assert.equal(out.min, 0);
  assert.equal(out.max, 1535 * 0.25);
  assert.deepEqual(out.sample, [0, 0.25, 0.5, 0.75, 1, 1.25]);
});

test('truncates strings above 256KB and preserves smaller RAG chunks', () => {
  const big = 'a'.repeat(262_144 + 100);
  const out = sanitizeValue(big) as string;
  assert.ok(out.startsWith('a'.repeat(100)));
  assert.match(out, /\[truncated 100 chars\]$/);

  const chunk = 'Retrieved RAG chunk with context.';
  assert.equal(sanitizeValue(chunk), chunk);
});

test('caps general arrays at 50 items with overflow marker', () => {
  const arr = Array.from({ length: 65 }, (_, i) => `item-${i}`);
  const out = sanitizeValue(arr) as unknown[];
  assert.equal(out.length, 51);
  assert.equal(out[0], 'item-0');
  assert.equal(out[49], 'item-49');
  assert.equal(out[50], '... (+15 more)');
});

test('redacts secret keys and bearer/sk tokens', () => {
  const out = sanitizeIngestBatch({
    events: [{
      runId: 'r1', project: 'p1', level: 'info', source: 'sdk',
      message: 'Auth Bearer secret-jwt-123 and key sk-proj-abcdef123456',
      data: { authorization: 'Bearer xyz', apiKey: '12345', safe: 'ok' },
      createdAt: 1000,
    }],
  });
  const ev = out.events![0];
  assert.equal((ev.data as Record<string, unknown>).authorization, '[REDACTED]');
  assert.equal((ev.data as Record<string, unknown>).apiKey, '[REDACTED]');
  assert.equal((ev.data as Record<string, unknown>).safe, 'ok');
  assert.ok(!ev.message.includes('secret-jwt-123'));
  assert.ok(!ev.message.includes('sk-proj-abcdef123456'));
});

test('handles circular refs, NaN, Infinity, BigInt, and depth > 8 safely', () => {
  const a: Record<string, unknown> = { num: Number.NaN, inf: Infinity, big: 42n };
  a.self = a;
  let deep: Record<string, unknown> = { leaf: 'v' };
  for (let i = 0; i < 12; i++) deep = { nested: deep };
  const out = sanitizeValue({ a, deep }) as Record<string, Record<string, unknown>>;
  assert.equal(out.a.self, '[Circular]');
  assert.equal(out.a.num, 'NaN');
  assert.equal(out.a.inf, 'Infinity');
  assert.equal(out.a.big, '42');
  assert.ok(JSON.stringify(out).includes('[MaxDepth]'));
});

test('preserves LLM token-usage metrics while redacting real token secrets and guarding __proto__', () => {
  const protoInput = Object.defineProperty(
    {
      prompt_tokens: 120,
      completion_tokens: 45,
      max_tokens: 2048,
      tokenCount: 165,
      input_tokens: 100,
      output_tokens: 45,
      total_tokens: 165,
      cached_tokens: 20,
      auth_token: 'secret-auth',
      accessToken: 'secret-access',
      api_token: 'secret-api',
      token: 'secret-raw',
    },
    '__proto__',
    { value: { polluted: true }, enumerable: true },
  );

  const out = sanitizeValue(protoInput) as Record<string, unknown>;
  assert.equal(out.prompt_tokens, 120);
  assert.equal(out.completion_tokens, 45);
  assert.equal(out.max_tokens, 2048);
  assert.equal(out.tokenCount, 165);
  assert.equal(out.input_tokens, 100);
  assert.equal(out.output_tokens, 45);
  assert.equal(out.total_tokens, 165);
  assert.equal(out.cached_tokens, 20);
  assert.equal(out.auth_token, '[REDACTED]');
  assert.equal(out.accessToken, '[REDACTED]');
  assert.equal(out.api_token, '[REDACTED]');
  assert.equal(out.token, '[REDACTED]');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('does not double-truncate pre-capped helper strings and 51-item arrays', () => {
  const preTruncated = `${'x'.repeat(262_144)} [truncated 500 chars]`;
  assert.equal(sanitizeValue(preTruncated), preTruncated);

  const preTruncatedWithBearer = `Bearer secret-jwt-val ${'x'.repeat(262_144 - 22)} [truncated 500 chars]`;
  const redactedOut = sanitizeValue(preTruncatedWithBearer) as string;
  assert.ok(!redactedOut.includes('secret-jwt-val'));
  assert.ok(redactedOut.startsWith('Bearer [REDACTED] '));
  assert.match(redactedOut, / \[truncated 500 chars\]$/);

  const preCappedArray = [
    ...Array.from({ length: 50 }, (_, i) => `item-${i}`),
    '... (+25 more)',
  ];
  const arrOut = sanitizeValue(preCappedArray) as unknown[];
  assert.equal(arrOut.length, 51);
  assert.equal(arrOut[50], '... (+25 more)');

  const raw51Array = Array.from({ length: 51 }, (_, i) => `item-${i}`);
  const rawArrOut = sanitizeValue(raw51Array) as unknown[];
  assert.equal(rawArrOut.length, 51);
  assert.equal(rawArrOut[50], '... (+1 more)');
});
