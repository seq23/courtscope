#!/usr/bin/env node
// Admin sign-in hardening: safe redirect target and a failing-closed attempt limit.
// usage: node --experimental-strip-types scripts/validate-login-guard.mjs  (from the repo root)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_NEXT, MAX_GLOBAL, MAX_PER_NETWORK, WINDOW_SECONDS, reserveAttempt, safeNext,
} from '../src/lib/admin/login-guard.ts';

let checks = 0;
const test = async (name, fn) => {
  try { await fn(); checks += 1; } catch (error) { console.error(`FAIL ${name}\n${error.message}`); process.exit(1); }
};

// ---- redirect target ----
const bad = {
  'protocol-relative': '//evil.example',
  'protocol-relative path': '//evil.example/admin',
  'backslash after slash': '/\\evil.example',
  'leading backslash': '\\\\evil.example',
  'backslash anywhere': '/admin\\..\\x',
  'absolute https': 'https://evil.example/admin',
  'absolute http': 'http://evil.example',
  'javascript scheme': 'javascript:alert(1)',
  'data scheme': 'data:text/html,hi',
  'no leading slash': 'evil.example/admin',
  'tab inside': '/\t/evil.example',
  'newline inside': '/\n/evil.example',
  'carriage return': '/\r/evil.example',
  'nul byte': '/admin\u0000',
  'leading space': ' //evil.example',
  'empty': '',
  'only slashes': '//',
  'too long': `/${'a'.repeat(3000)}`,
};
for (const [name, value] of Object.entries(bad)) {
  await test(`safeNext rejects ${name}`, () => assert.equal(safeNext(value), DEFAULT_NEXT, JSON.stringify(value)));
}
for (const [name, value] of [['null', null], ['undefined', undefined], ['number', 5], ['object', {}]]) {
  await test(`safeNext rejects non-string ${name}`, () => assert.equal(safeNext(value), DEFAULT_NEXT));
}
for (const good of ['/admin', '/admin/submissions', '/admin?tab=2', '/admin/x?u=https://a.example', '/%2f/x', '/']) {
  await test(`safeNext keeps ${good}`, () => assert.equal(safeNext(good), good));
}

// ---- attempt limit ----
function memoryStore({ failGet = false, failPut = false, seed = {} } = {}) {
  const data = new Map(Object.entries(seed));
  const ttls = [];
  return {
    data, ttls,
    async get(k) { if (failGet) throw new Error('kv down'); return data.has(k) ? data.get(k) : null; },
    async put(k, v, o) { if (failPut) throw new Error('kv down'); ttls.push(o?.expirationTtl); data.set(k, v); },
    async delete(k) { data.delete(k); },
  };
}
const T0 = 1_700_000_000_000;

await test('per-network lockout after the limit, password never reached', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PER_NETWORK; i += 1) assert.equal((await reserveAttempt(store, '203.0.113.5', T0 + i)).ok, true, `attempt ${i + 1}`);
  const sixth = await reserveAttempt(store, '203.0.113.5', T0 + 10);
  assert.deepEqual(sixth, { ok: false, reason: 'locked' });
});
await test('another network is not locked by the first', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PER_NETWORK + 1; i += 1) await reserveAttempt(store, '203.0.113.5', T0);
  assert.equal((await reserveAttempt(store, '203.0.113.6', T0)).ok, true);
});
await test('lockout ends after the window', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PER_NETWORK + 1; i += 1) await reserveAttempt(store, '203.0.113.5', T0);
  assert.equal((await reserveAttempt(store, '203.0.113.5', T0 + WINDOW_SECONDS * 1000 - 1000)).ok, false);
  assert.equal((await reserveAttempt(store, '203.0.113.5', T0 + WINDOW_SECONDS * 1000 + 1000)).ok, true);
});
await test('global limit locks every network (many addresses guessing)', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_GLOBAL; i += 1) assert.equal((await reserveAttempt(store, `198.51.100.${i}`, T0)).ok, true, `global ${i}`);
  assert.deepEqual(await reserveAttempt(store, '192.0.2.99', T0), { ok: false, reason: 'locked' });
});
await test('a correct password clears this network and returns its global count', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PER_NETWORK - 1; i += 1) await reserveAttempt(store, '203.0.113.5', T0);
  const last = await reserveAttempt(store, '203.0.113.5', T0);
  await last.release(true);
  for (let i = 0; i < MAX_PER_NETWORK; i += 1) assert.equal((await reserveAttempt(store, '203.0.113.5', T0)).ok, true, `after success ${i}`);
});
await test('a wrong password keeps its count (release(false) changes nothing)', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PER_NETWORK; i += 1) { const g = await reserveAttempt(store, '203.0.113.5', T0); await g.release(false); }
  assert.equal((await reserveAttempt(store, '203.0.113.5', T0)).ok, false);
});
await test('no address header shares one strict bucket, never a free pass', async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PER_NETWORK; i += 1) await reserveAttempt(store, undefined, T0);
  assert.equal((await reserveAttempt(store, null, T0)).ok, false);
  assert.equal((await reserveAttempt(store, '  ', T0)).ok, false);
});
await test('raw addresses are never stored', async () => {
  const store = memoryStore();
  await reserveAttempt(store, '203.0.113.5', T0);
  assert.ok(![...store.data.keys()].some((k) => k.includes('203.0.113.5')));
});
await test('counter expiry is set (never stored forever, never under KV minimum 60s)', async () => {
  const store = memoryStore();
  await reserveAttempt(store, '203.0.113.5', T0);
  assert.ok(store.ttls.length >= 2 && store.ttls.every((t) => t >= 60 && t <= WINDOW_SECONDS), String(store.ttls));
});

// ---- outage: ends refused, never approved ----
await test('no store bound is refused', async () => {
  assert.deepEqual(await reserveAttempt(undefined, '203.0.113.5', T0), { ok: false, reason: 'unavailable' });
  assert.deepEqual(await reserveAttempt(null, '203.0.113.5', T0), { ok: false, reason: 'unavailable' });
});
await test('store read failure is refused', async () => {
  assert.deepEqual(await reserveAttempt(memoryStore({ failGet: true }), '203.0.113.5', T0), { ok: false, reason: 'unavailable' });
});
await test('store write failure is refused', async () => {
  assert.deepEqual(await reserveAttempt(memoryStore({ failPut: true }), '203.0.113.5', T0), { ok: false, reason: 'unavailable' });
});
await test('unreadable counter is refused, not reset', async () => {
  const store = memoryStore({ seed: { 'login-attempts:global': 'not json' } });
  assert.deepEqual(await reserveAttempt(store, '203.0.113.5', T0), { ok: false, reason: 'unavailable' });
  const store2 = memoryStore({ seed: { 'login-attempts:global': '{"count":-3,"start":1}' } });
  assert.deepEqual(await reserveAttempt(store2, '203.0.113.5', T0), { ok: false, reason: 'unavailable' });
});

// ---- the real route is wired to both ----
const route = fs.readFileSync('src/pages/api/admin/login.ts', 'utf8');
await test('route reserves an attempt before it checks the password', () => {
  const reserve = route.indexOf('reserveAttempt(');
  const verify = route.indexOf('verifyPassword(');
  assert.ok(reserve > 0 && verify > reserve, 'reserveAttempt must come before verifyPassword');
  assert.match(route, /env\.SESSION/);
  assert.match(route, /if \(!guard\.ok\) return/);
});
await test('route redirects only to the sanitised next, never the raw field', () => {
  assert.match(route, /const next = safeNext\(form\.get\('next'\)\)/);
  assert.doesNotMatch(route, /form\.get\('next'\)\s*\|\|/);
  assert.match(route, /location: next/);
});
const page = fs.readFileSync('src/pages/admin/login.astro', 'utf8');
await test('sign-in page re-sanitises next and says locked / unavailable', () => {
  assert.match(page, /safeNext\(Astro\.url\.searchParams\.get\('next'\)\)/);
  assert.match(page, /error === 'locked'/);
  assert.match(page, /error === 'unavailable'/);
});

console.log(`login-guard validation PASS (${checks} checks).`);
