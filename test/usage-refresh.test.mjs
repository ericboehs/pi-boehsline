import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquire, readMap } from '../lib/usage-lease.ts';
import { writeCacheEntry } from '../extensions/opt-in/cursor-agent/usage-cache.ts';
import { refresh, interval, drivers } from '../extensions/provider-usage/headless.ts';
import { readSecret } from '../lib/secrets.ts';
import { MissingBillingCredential } from '../extensions/provider-usage/billing.ts';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'refresh-'));
  const file = join(dir, 'usage-cache.json');
  const env = process.env;
  process.env = { PATH: env.PATH, HOME: dir, PI_AGENT_DIR: dir, BOEHSLINE_CONFIG: join(dir, 'config.json') };
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file, lock: join(dir, 'usage-cache.lock') };
}

test('Cursor and batch serialize atomic writes; a displaced holder cannot publish or release', async t => {
  const { file, lock } = fixture(t);
  const a = acquire(file);
  const cursor = writeCacheEntry({ value: 'cursor' }, file);
  a.merge({ other: { value: 'first' } });
  a.release();
  await cursor;
  assert.deepEqual(Object.keys(readMap(file)), ['other', 'cursor-usage']);
  const b = acquire(file);
  const old = new Date(Date.now() - 120000);
  utimesSync(lock, old, old);
  assert.equal(acquire(file), undefined, 'live holder');
  renameSync(lock, `${lock}.moved`);
  mkdirSync(lock);
  utimesSync(lock, old, old);
  const successor = acquire(file);
  assert.ok(successor);
  assert.throws(() => b.merge({ lost: {} }));
  b.release();
  assert.ok(existsSync(lock));
  successor.release();
  assert.ok(!existsSync(lock));
});

test('mock drivers start concurrently, coalesce forced batches, preserve last good rows and never use auth', async t => {
  const { dir, file } = fixture(t);
  const auth = join(dir, 'auth.json');
  writeFileSync(auth, '{');
  const mtime = statSync(auth).mtimeMs;
  const ids = Object.keys(drivers);
  assert.ok(!ids.includes('cerebras-window'));
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected HTTP'));
  for (const id of ids) t.mock.method(drivers, id, async () => {
    count++;
    await delay(40);
    assert.equal(count, ids.length);
    if (id === 'baseten-usage') throw new Error('offline');
    return { value: 'fresh' };
  });
  writeFileSync(file, JSON.stringify({ 'baseten-usage': { value: 'old', fetchedAt: 1 } }));
  const start = Date.now();
  let final;
  await Promise.all([true, true].map(force => refresh(force, start, states => { final = { ...states }; })));
  assert.equal(count, ids.length);
  assert.equal(final['baseten-usage'], 'failed');
  assert.equal(readMap(file)['baseten-usage'].fetchedAt, 1);
  assert.equal(Object.keys(readMap(file)).length, ids.length);
  await refresh(false, Date.now() + 1, () => {});
  assert.equal(count, ids.length);
  assert.equal(statSync(auth).mtimeMs, mtime);
  assert.ok(!existsSync(`${auth}.lock`));
  writeFileSync(file, '{');
  await assert.rejects(refresh(true, start, () => {}));
  assert.equal(readFileSync(file, 'utf8'), '{');
});

test('billing floor, longer overrides and OpenRouter file TTL', t => {
  fixture(t);
  writeFileSync(process.env.BOEHSLINE_CONFIG, JSON.stringify({ 'provider-usage': { backgroundPollMinutes: { baseten: 90, fireworks: 1 } } }));
  assert.equal(interval('baseten-usage'), 90 * 60000);
  assert.equal(interval('fireworks-usage'), 3600000);
  assert.equal(interval('openrouter-usage'), 300000);
});

test('a hanging synthetic secret command is stamped before lookup and skipped after 10 seconds', async t => {
  const { dir } = fixture(t);
  let calls = 0;
  for (const id in drivers) t.mock.method(drivers, id, async () => {
    if (id === 'baseten-usage') {
      calls++;
      assert.equal(readMap(join(dir, 'usage-attempts.json'))[id].state, 'pending');
      const value = await readSecret('fixture', { command: [process.execPath, '-e', 'setInterval(()=>{},1000)'], timeoutMs: 10000 });
      assert.equal(value, undefined);
    }
    throw new MissingBillingCredential();
  });
  let final;
  const start = Date.now();
  await refresh(false, start, states => { final = { ...states }; });
  assert.equal(final['baseten-usage'], 'skipped');
  assert.ok(Date.now() - start >= 9900);
  await refresh(false, Date.now() + 1, () => {});
  assert.equal(calls, 1);
});

test('isolated launcher closes its pipeline while a synthetic worker finishes once', async t => {
  const { dir } = fixture(t);
  // No provider code or credentials in this installation.
  for (const folder of ['bin', 'lib', 'extensions/provider-usage']) mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  for (const name of ['bin/pi-usage-refresh', 'lib/usage-worker.ts', 'lib/usage-cache.ts']) copyFileSync(name, join(dir, name));
  writeFileSync(join(dir, 'extensions/provider-usage/billing.ts'), 'export const BASETEN_TIMEOUT_MS = 90000;');
  writeFileSync(join(dir, 'extensions/provider-usage/headless.ts'), `
    import { appendFileSync } from 'node:fs';
    export const drivers = { fixture: true };
    export async function refresh(force, since, emit) {
      emit({ fixture: 'pending' });
      await new Promise(resolve => setTimeout(resolve, 1400));
      appendFileSync('done', '1');
      emit({ fixture: 'updated' });
    }`);
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['bin/pi-usage-refresh', '--budget-ms', '500'], {
    cwd: dir, env: process.env, timeout: 3000,
  });
  assert.equal(stderr, '');
  assert.equal(JSON.parse(stdout).complete, false);
  const done = join(dir, 'done');
  assert.ok(!existsSync(done));
  for (let i = 0; i < 50 && !existsSync(done); i++) await delay(100);
  assert.equal(readFileSync(done, 'utf8'), '1');
  await delay(100);
});
