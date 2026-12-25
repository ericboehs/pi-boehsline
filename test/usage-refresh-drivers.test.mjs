// Headless sign-in, Copilot, scrape and Nexus drivers: synthetic auth.json,
// synthetic Safari cookies, fake keys and a mocked fetch only. No real sign-ins.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { refresh, drivers, heldBack, interval, OAUTH_MIN_REMAINING_MS } from '../extensions/provider-usage/headless.ts';
import { readMap } from '../lib/usage-lease.ts';

const SAFARI = 'Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies';
const CODEX = 'https://chatgpt.com/backend-api/wham/usage';
const CLAUDE = 'https://api.anthropic.com/api/oauth/usage';
const GROK = 'https://cli-chat-proxy.grok.com/v1/billing';
const OPENCODE = 'https://opencode.ai/zen/go/v1/usage';
const NEXUS_VERIFY = 'https://api.fireworks.ai/verifyApiKey';
const NEXUS_USERS = 'https://api.fireworks.ai/v1/accounts/acct-fixture/users?';
const NEXUS_USAGE = 'https://api.fireworks.ai/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage';
const SECRET_ENV = /KEY|COOKIE|TOKEN|SECRET|ADMIN|BASETEN|FIREWORKS|OPENCODE|OPENROUTER|NEXUS|OLLAMA/;

function jwt(payload) {
  return ['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.');
}

function fixture(t, { auth, cache = {}, records } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'refresh-drivers-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  if (records) {
    mkdirSync(dirname(join(home, SAFARI)), { recursive: true });
    writeFileSync(join(home, SAFARI), records);
  }
  const config = join(dir, 'boehsline.json');
  writeFileSync(config, JSON.stringify({ secrets: { command: [] } }));
  // Mutate in place: os.homedir() reads the real HOME, so a replaced env object would reach Eric's Safari store.
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (SECRET_ENV.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: home, PI_AGENT_DIR: dir, PI_CODING_AGENT_DIR: dir, BOEHSLINE_CONFIG: config });
  assert.equal(homedir(), home);
  const authFile = join(dir, 'auth.json');
  if (auth !== undefined) writeFileSync(authFile, typeof auth === 'string' ? auth : JSON.stringify(auth));
  writeFileSync(join(dir, 'usage-cache.json'), JSON.stringify(cache));
  const calls = [];
  const routes = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, headers: { ...init.headers } });
    for (const [prefix, respond] of routes) if (href.startsWith(prefix)) return respond(href, init);
    return new Response('not found', { status: 404 });
  });
  // Poll for pi's lock directory for the whole test, every 5 ms.
  const lockSeen = [];
  const poll = setInterval(() => { if (existsSync(`${authFile}.lock`)) lockSeen.push(Date.now()); }, 5);
  t.after(() => {
    clearInterval(poll);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, authFile, calls, routes, lockSeen, file: join(dir, 'usage-cache.json') };
}

const json = body => () => Response.json(body);
const later = minutes => Date.now() + minutes * 60_000;

async function run(force = true) {
  let final;
  await refresh(force, Date.now(), (states, reasons) => { final = { states: { ...states }, reasons: { ...reasons } }; });
  return final;
}

function assertUntouched(ctx, before) {
  assert.equal(statSync(ctx.authFile).mtimeMs, before.mtime, 'auth.json mtime unchanged');
  assert.equal(readFileSync(ctx.authFile, 'utf8'), before.text, 'auth.json bytes unchanged');
  assert.equal(ctx.lockSeen.length, 0, 'auth.json.lock never created');
  assert.ok(!existsSync(`${ctx.authFile}.lock`));
  for (const { url } of ctx.calls) assert.doesNotMatch(url, /token|oauth\/(authorize|access)|login\/oauth|auth\.openai\.com|console\.anthropic\.com|accounts\.x\.ai/);
}
const snapshot = ctx => ({ mtime: statSync(ctx.authFile).mtimeMs, text: readFileSync(ctx.authFile, 'utf8') });

test('sign-ins: valid access tokens fetch once; near-expiry and expired skip; auth.json, its lock and token endpoints untouched', async t => {
  const codexToken = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-fixture' } });
  const ctx = fixture(t, {
    auth: {
      'openai-codex': { type: 'oauth', access: codexToken, refresh: 'codex-refresh-fixture', expires: later(60) },
      anthropic: { type: 'oauth', access: 'claude-access-fixture', refresh: 'r', expires: later(9) },
      xai: { type: 'oauth', access: 'grok-access-fixture', refresh: 'r', expires: later(-5) },
      'github-copilot': { type: 'oauth', access: 'expired-copilot-access', refresh: 'gh-token-fixture', expires: later(-60), enterpriseUrl: 'https://ghe.example.com' },
      'opencode-go': { type: 'api_key', key: 'opencode-key-fixture' },
    },
  });
  ctx.routes.set(CODEX, json({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_after_seconds: 3600 } } }));
  ctx.routes.set('https://api.ghe.example.com/copilot_internal/user', json({
    quota_reset_date: '2099-01-01',
    quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 150, percent_remaining: 50 } },
  }));
  ctx.routes.set(OPENCODE, json({ usage: { rolling: { percent: 10, resetsAt: new Date(later(60)).toISOString() } } }));
  const before = snapshot(ctx);
  const { states, reasons } = await run();
  assert.equal(states['codex-window'], 'updated');
  assert.equal(states['copilot-window'], 'updated');
  assert.equal(states['opencode-go-window'], 'updated');
  assert.equal(states['claude-window'], 'skipped');
  assert.equal(reasons['claude-window'], 'token-expiring');
  assert.equal(states['grok-window'], 'skipped');
  assert.equal(reasons['grok-window'], 'token-expiring');
  assert.ok(OAUTH_MIN_REMAINING_MS === 600_000);
  // Cookie and billing drivers have no source in the fixture.
  for (const id of ['ollama-usage', 'fireworks-nexus-window', 'baseten-usage', 'openrouter-usage']) {
    assert.equal(states[id], 'skipped', id);
    assert.equal(reasons[id], 'secret-unavailable', id);
  }
  const codex = ctx.calls.filter(c => c.url === CODEX);
  assert.equal(codex.length, 1);
  assert.equal(codex[0].headers.authorization, `Bearer ${codexToken}`);
  assert.equal(codex[0].headers['chatgpt-account-id'], 'acct-fixture');
  const copilot = ctx.calls.filter(c => c.url.includes('copilot_internal'));
  assert.deepEqual(copilot.map(c => c.url), ['https://api.ghe.example.com/copilot_internal/user']);
  assert.equal(copilot[0].headers.authorization, 'Bearer gh-token-fixture', 'the GitHub token, not the expired access');
  assert.equal(ctx.calls.filter(c => c.url.startsWith(CLAUDE) || c.url.startsWith(GROK)).length, 0);
  const cache = readMap(ctx.file);
  assert.match(cache['codex-window'].value, /25%/);
  assert.match(cache['copilot-window'].value, /50%/);
  // A skipped sign-in holds nobody back: pi may refresh the token and fetch at once.
  assert.equal(heldBack(ctx.file, 'claude-window', Date.now() + 1, false), undefined);
  assert.equal(heldBack(ctx.file, 'grok-window', Date.now() + 1, false), undefined);
  assertUntouched(ctx, before);
  // Nothing secret reaches the cache or the attempt stamps.
  const disk = readFileSync(ctx.file, 'utf8') + readFileSync(join(ctx.dir, 'usage-attempts.json'), 'utf8');
  for (const secret of [codexToken, 'gh-token-fixture', 'opencode-key-fixture', 'claude-access-fixture']) assert.ok(!disk.includes(secret));
});

test('half-written, missing and api_key auth.json skip every sign-in driver without a request', async t => {
  for (const [auth, reason] of [
    ['{"openai-codex": {"type": "oau', 'auth-unreadable'],
    ['', 'auth-unreadable'],
    [{ anthropic: { type: 'api_key', key: 'sk-fixture' }, 'openai-codex': { type: 'api_key', key: 'k' },
      xai: { type: 'api_key', key: 'xai-fixture' }, 'github-copilot': { type: 'api_key', key: 'k' } }, 'not-signed-in'],
    [{ 'github-copilot': { type: 'oauth', access: 'a', expires: later(60) } }, 'not-signed-in'],
  ]) {
    await t.test(String(reason), async t => {
      const ctx = fixture(t, { auth });
      const before = snapshot(ctx);
      const { states, reasons } = await run();
      const sign = ['codex-window', 'claude-window', 'grok-window', 'copilot-window'];
      if (typeof auth === 'object' && !auth.anthropic) {
        assert.equal(reasons['copilot-window'], 'not-signed-in', 'copilot without a GitHub token');
      } else {
        for (const id of sign) {
          assert.equal(states[id], 'skipped', id);
          assert.equal(reasons[id], reason, id);
        }
      }
      assert.equal(ctx.calls.length, 0);
      assertUntouched(ctx, before);
    });
  }
  await t.test('no auth.json at all', async t => {
    const ctx = fixture(t);
    const { reasons } = await run();
    assert.equal(reasons['codex-window'], 'not-signed-in');
    assert.ok(!existsSync(ctx.authFile), 'never created');
    assert.equal(ctx.lockSeen.length, 0);
  });
});

test('auth.json is read once per batch, and not at all when every row is fresh', async t => {
  const fresh = id => [id, { value: 'cached', fetchedAt: Date.now() - 1000 }];
  const ctx = fixture(t, { auth: '{', cache: Object.fromEntries(Object.keys(drivers).map(fresh)) });
  const reads = [];
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (path, ...rest) {
    if (String(path) === ctx.authFile) reads.push(path);
    return original.call(this, path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync.mock.restore(); syncBuiltinESMExports(); });
  const { states } = await run(false);
  for (const id of Object.keys(drivers)) assert.equal(states[id], 'fresh');
  assert.equal(reads.length, 0, 'no credential read for fresh rows');
  writeFileSync(ctx.file, JSON.stringify({}));
  const second = await run(false);
  assert.equal(second.reasons['codex-window'], 'auth-unreadable');
  assert.equal(second.reasons['grok-window'], 'auth-unreadable');
  assert.equal(reads.length, 1, 'one unlocked read for every due driver that looks at it');
  assert.equal(ctx.calls.length, 0);
});

test('a 401 is a failure with no retry and no token call; Copilot defaults to api.github.com', async t => {
  const ctx = fixture(t, {
    auth: {
      'openai-codex': { type: 'oauth', access: jwt({}), expires: later(60) },
      xai: { type: 'oauth', access: 'grok-access-fixture', expires: later(60) },
      'github-copilot': { type: 'oauth', refresh: 'gh-token-fixture', access: 'x', expires: later(60) },
    },
  });
  ctx.routes.set(CODEX, () => new Response('nope', { status: 401 }));
  ctx.routes.set(GROK, () => new Response('nope', { status: 401 }));
  ctx.routes.set('https://api.github.com/copilot_internal/user', () => new Response('slow down', { status: 429 }));
  const before = snapshot(ctx);
  const { states } = await run();
  assert.equal(states['codex-window'], 'failed');
  assert.equal(states['grok-window'], 'failed');
  assert.equal(states['copilot-window'], 'failed');
  assert.equal(ctx.calls.filter(c => c.url === CODEX).length, 1);
  assert.equal(ctx.calls.filter(c => c.url.startsWith(GROK)).length, 1);
  assert.deepEqual(ctx.calls.filter(c => c.url.includes('copilot_internal')).map(c => c.url), ['https://api.github.com/copilot_internal/user']);
  assertUntouched(ctx, before);
  // The failure cooldown (30 s, not the full interval) applies to the next stale run.
  const attempts = readMap(join(ctx.dir, 'usage-attempts.json'));
  assert.ok(attempts['codex-window'].until - attempts['codex-window'].end <= 30_000);
  const again = await run(false);
  assert.equal(again.states['codex-window'], 'cooldown');
  assert.equal(ctx.calls.filter(c => c.url === CODEX).length, 1);
});

test('Claude: one request refreshes each family entry pi keeps, filtered per family', async t => {
  const reset = new Date(later(120)).toISOString();
  const ctx = fixture(t, {
    auth: { anthropic: { type: 'oauth', access: 'claude-access-fixture', expires: later(30) } },
    cache: { 'claude-window:opus': { value: 'old', fetchedAt: 1 }, 'claude-window:sonnet': { value: 'old', fetchedAt: 1 } },
  });
  ctx.routes.set(CLAUDE, json({ limits: [
    { kind: 'session', percent: 10, resets_at: reset },
    { kind: 'weekly_opus', percent: 40, resets_at: reset },
    { kind: 'weekly_sonnet', percent: 70, resets_at: reset },
  ] }));
  const { states } = await run(false);
  assert.equal(states['claude-window'], 'updated');
  assert.equal(ctx.calls.filter(c => c.url === CLAUDE).length, 1);
  assert.equal(ctx.calls[0].headers.authorization, 'Bearer claude-access-fixture');
  const cache = readMap(ctx.file);
  assert.match(cache['claude-window:opus'].value, /40%/);
  assert.doesNotMatch(cache['claude-window:opus'].value, /70%/);
  assert.match(cache['claude-window:sonnet'].value, /70%/);
  assert.equal(cache['claude-window'], undefined, 'no base entry when families exist');
  // Eligibility uses the newest family entry.
  assert.equal((await run(false)).states['claude-window'], 'fresh');
});

test('Nexus: the API key with no auth.json, from the env or a non-interactive secret command; no key is a skip', async t => {
  function nexusRoutes(ctx) {
    ctx.routes.set(NEXUS_VERIFY, () => new Response(null, { headers: { 'x-fireworks-account-id': 'acct-fixture', 'x-fireworks-developer-email': 'me@example.test' } }));
    ctx.routes.set(NEXUS_USERS, json({ users: [{ name: 'accounts/acct-fixture/users/me-fixture' }] }));
    ctx.routes.set(NEXUS_USAGE, json({
      rollingWindow: { startTime: new Date(later(-60)).toISOString(), endTime: new Date(later(240)).toISOString(), usedPercent: 5 },
      monthly: { endTime: new Date(later(60 * 24 * 20)).toISOString(), usedPercent: 12 },
    }));
  }
  const nexusCalls = ctx => ctx.calls.filter(c => c.url.startsWith('https://api.fireworks.ai/verifyApiKey') || c.url.includes('/users'));
  await t.test('$FIREWORKS_NEXUS_API_KEY', async t => {
    const ctx = fixture(t);
    assert.ok(!existsSync(ctx.authFile));
    process.env.FIREWORKS_NEXUS_API_KEY = 'nexus-key-env-fixture';
    nexusRoutes(ctx);
    const { states } = await run();
    assert.equal(states['fireworks-nexus-window'], 'updated');
    const calls = nexusCalls(ctx);
    assert.deepEqual(calls.map(c => c.url.split('?')[0]), [NEXUS_VERIFY, NEXUS_USERS.slice(0, -1), NEXUS_USAGE]);
    for (const call of calls) {
      assert.equal(call.headers.authorization, 'Bearer nexus-key-env-fixture');
      assert.equal(call.headers.cookie, undefined);
    }
    assert.equal(readMap(ctx.file)['fireworks-nexus-window'].value, '5H: 5% 1M: 12%');
    const disk = ['usage-cache.json', 'usage-attempts.json', 'nexus-user.json'].map(f => readFileSync(join(ctx.dir, f), 'utf8')).join('');
    assert.ok(!disk.includes('nexus-key-env-fixture'), 'the key is never written');
  });
  await t.test('secret command, stdin closed', async t => {
    const ctx = fixture(t);
    const script = join(ctx.dir, 'fake-secret');
    // Fails unless stdin is closed/non-interactive, as the refresher runs it.
    writeFileSync(script, '#!/bin/sh\n[ -t 0 ] && exit 1\n[ "$1" = FIREWORKS_NEXUS_API_KEY ] && echo nexus-key-secret-fixture\n', { mode: 0o755 });
    writeFileSync(process.env.BOEHSLINE_CONFIG, JSON.stringify({ secrets: { command: [script] } }));
    nexusRoutes(ctx);
    const { states } = await run();
    assert.equal(states['fireworks-nexus-window'], 'updated');
    assert.equal(ctx.calls.find(c => c.url === NEXUS_USAGE).headers.authorization, 'Bearer nexus-key-secret-fixture');
  });
  await t.test('no key', async t => {
    const ctx = fixture(t);
    nexusRoutes(ctx);
    const { states, reasons } = await run();
    assert.equal(states['fireworks-nexus-window'], 'skipped');
    assert.equal(reasons['fireworks-nexus-window'], 'secret-unavailable');
    assert.equal(nexusCalls(ctx).length, 0);
  });
});

test('TTLs: windows 2 min, Claude 110 s, scrapes 60 s, Nexus 15 min floor with longer overrides', t => {
  const ctx = fixture(t);
  assert.equal(interval('codex-window'), 120_000);
  assert.equal(interval('copilot-window'), 120_000);
  assert.equal(interval('grok-window'), 120_000);
  assert.equal(interval('claude-window'), 110_000);
  assert.equal(interval('ollama-usage'), 60_000);
  assert.equal(interval('opencode-go-window'), 60_000);
  assert.equal(interval('fireworks-nexus-window'), 15 * 60_000);
  writeFileSync(process.env.BOEHSLINE_CONFIG, JSON.stringify({ secrets: { command: [] }, 'provider-usage': { backgroundPollMinutes: { 'fireworks-nexus': 40 } } }));
  assert.equal(interval('fireworks-nexus-window'), 40 * 60_000);
  assert.ok(ctx.dir);
});

test('registry: every non-Cerebras driver, and no pi, typebox or tool-search in the headless import graph', () => {
  assert.deepEqual(Object.keys(drivers).sort(), [
    'anthropic-api-usage', 'baseten-usage', 'claude-window', 'codex-window', 'copilot-window', 'fireworks-nexus-window',
    'fireworks-usage', 'grok-window', 'ollama-usage', 'openai-api-usage', 'opencode-go-window', 'openrouter-usage',
  ]);
  const seen = new Set();
  const bare = [];
  const walk = file => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const [, kind, spec] of text.matchAll(/^\s*(import(?: type)?|export \*)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
      if (kind === 'import type' || /^import \{\s*type /.test(spec)) continue;
      if (spec.startsWith('.')) walk(resolve(dirname(file), spec));
      else if (!spec.startsWith('node:')) bare.push(`${file}: ${spec}`);
    }
  };
  walk(resolve('bin/pi-usage-refresh'));
  walk(resolve('lib/usage-worker.ts'));
  assert.deepEqual(bare, []);
  assert.ok([...seen].some(f => f.endsWith('drivers.ts')));
  assert.ok(![...seen].some(f => f.endsWith('provider-usage/index.ts')));
});
