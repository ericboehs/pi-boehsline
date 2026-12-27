/** Codex resets saved on the account: shown, dated when possible, never used. fetch is stubbed. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { codex, fakeRegistry } from './fixtures/codex-account.mjs';
import { fetchCodex, formatUsageCacheReport, summarizeUsageCache, usageDetail } from "../extensions/provider-usage/index.ts";
import { savedResetsNote } from "../lib/saved-resets.ts";

process.env.TZ = "America/Chicago";
const USAGE = "https://chatgpt.com/backend-api/wham/usage";
const CREDITS = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

function setup(t, count, credits) {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-saved-"));
  const saved = { ...process.env };
  Object.assign(process.env, { PI_CODING_AGENT_DIR: dir, BOEHSLINE_CONFIG: path.join(dir, "boehsline.json") });
  delete process.env.PI_AGENT_DIR;
  writeFileSync(process.env.BOEHSLINE_CONFIG, JSON.stringify({ "provider-usage": { codexAnnouncedResets: false } }));
  const env = { calls: [], usage: { rate_limit_reset_credits: { available_count: count, applicable_available_count: count } }, credits, file: path.join(dir, "usage-codex-saved.json") };
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.body, undefined);
    if (String(url) === USAGE) {
      env.usageHeaders = init.headers;
      return Response.json({ ...env.usage, rate_limit: { primary_window: { used_percent: 14, limit_window_seconds: 7 * 86_400, reset_after_seconds: 86_400 } } });
    }
    assert.equal(String(url), CREDITS);
    env.calls.push(init);
    return typeof env.credits === "function" ? env.credits(init) : Response.json(env.credits);
  });
  env.hourLater = () => {
    const state = JSON.parse(readFileSync(env.file, "utf8"));
    writeFileSync(env.file, JSON.stringify({ ...state, checkedAt: state.checkedAt - 3_600_000 }));
  };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });
  return env;
}
const dateLabel = ms => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(ms);

test("count and soonest expiry travel without ids; used and expired ones don't count", async (t) => {
  const soon = Date.now() + 5 * DAY;
  const env = setup(t, 2, { credits: [
    { id: "credit-id-1", status: "available", expires_at: iso(soon + DAY) },
    { id: "credit-id-2", status: "available", expires_at: iso(soon) },
    { id: "credit-id-3", status: "redeemed", expires_at: iso(soon - DAY) },
    { id: "credit-id-4", status: "available", expires_at: iso(Date.now() - DAY) },
    { id: "credit-id-5", status: "available" },
  ] });
  const display = await codex();
  assert.deepEqual(display.savedResets, { count: 3, expiresAt: soon });
  assert.doesNotMatch(JSON.stringify(display) + readFileSync(env.file, "utf8"), /credit-id|made-up/);
  assert.deepEqual(env.calls[0].headers, env.usageHeaders, "the usage read's headers");
  assert.ok(usageDetail(display).endsWith(`\n3 saved resets, first expires ${dateLabel(soon)}`));
  const rows = (entry) => formatUsageCacheReport(summarizeUsageCache({ "codex-window": { ...entry, fetchedAt: Date.now() } }, Date.now()));
  assert.match(rows(display), /\n3 saved resets, first expires/);
  assert.doesNotMatch(rows({ ...display, savedResets: undefined }), /saved/, "an older cache");
});

test("nothing at 0 or for another shape, and the dates aren't asked for", async (t) => {
  const env = setup(t, 0, { credits: [] });
  assert.equal((await codex()).savedResets, undefined);
  for (const odd of [undefined, null, 3, { available_count: "2" }, { available_count: -1 }, { available_count: 1.5 }, []]) {
    env.usage = { rate_limit_reset_credits: odd };
    const display = await codex();
    assert.equal(display.savedResets, undefined);
    assert.doesNotMatch(usageDetail(display), /saved/);
  }
  assert.equal(env.calls.length, 0);
});

test("asked at most once an hour; a changed count drops the old date", async (t) => {
  const at = Date.now() + 5 * DAY;
  const env = setup(t, 1, { credits: [{ status: "available", expires_at: iso(at) }] });
  assert.deepEqual((await codex()).savedResets, { count: 1, expiresAt: at });
  assert.deepEqual((await codex()).savedResets, { count: 1, expiresAt: at });
  env.usage = { rate_limit_reset_credits: { available_count: 2 } };
  assert.deepEqual((await codex()).savedResets, { count: 2 });
  assert.equal(env.calls.length, 1);
  env.hourLater();
  await codex();
  assert.equal(env.calls.length, 2);
  env.usage = { rate_limit_reset_credits: { available_count: 1 } };
  env.hourLater();
  env.credits = { credits: [{ status: "available", expires_at: iso(at) }] };
  await codex();
  env.hourLater();
  env.credits = () => new Response("", { status: 500 });
  assert.deepEqual((await codex()).savedResets, { count: 1, expiresAt: at }, "a failed read keeps the last dates");
  assert.equal(env.calls.length, 4);
});

test("a dates answer that is down, broken, slow or odd leaves the count alone, for an hour", async (t) => {
  const env = setup(t, 1);
  const answers = {
    down: () => new Response("", { status: 500 }),
    "broken JSON": () => new Response("{"),
    "another shape": () => Response.json({ credits: "none" }),
    "an odd credit": () => Response.json({ credits: [7] }),
    "an odd date": () => Response.json({ credits: [{ status: "available", expires_at: "soon" }] }),
    slow: (init) => new Promise((_, reject) => {
      const keepAlive = setTimeout(() => {}, 20_000);
      init.signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(init.signal.reason); });
    }),
  };
  for (const [name, answer] of Object.entries(answers)) {
    rmSync(env.file, { force: true });
    env.credits = answer;
    const started = performance.now();
    assert.deepEqual((await codex()).savedResets, { count: 1 }, name);
    assert.ok(performance.now() - started < 4_000, name);
    await codex();
  }
  assert.equal(env.calls.length, Object.keys(answers).length, "a failure holds off the next one");
});

for (const changed of [0, 2]) test(`1 to ${changed} to 1 forgets dates, not the hourly stamp`, async t => {
  const env = setup(t, 1, { credits: [{ status: "available", expires_at: iso(Date.now() + DAY) }] });
  assert.ok((await codex()).savedResets.expiresAt);
  const { checkedAt, scope } = JSON.parse(readFileSync(env.file));
  env.usage.rate_limit_reset_credits.available_count = changed;
  assert.deepEqual((await codex()).savedResets, changed ? { count: changed } : undefined);
  assert.deepEqual(JSON.parse(readFileSync(env.file)), { checkedAt, scope });
  env.usage.rate_limit_reset_credits.available_count = 1;
  assert.deepEqual((await codex()).savedResets, { count: 1 });
  assert.equal(env.calls.length, 1);
});

test('a pending dates answer cannot undo a count change in a temporary folder', async t => {
  const pending = Promise.withResolvers();
  const env = setup(t, 1, () => pending.promise);
  const ctx = { modelRegistry: fakeRegistry() };
  const tasks = [];
  assert.deepEqual((await fetchCodex(ctx, task => tasks.push(task))).savedResets, { count: 1 });
  const work = Promise.all(tasks.map(task => task()));
  env.usage.rate_limit_reset_credits.available_count = 0;
  assert.equal((await fetchCodex(ctx)).savedResets, undefined);
  env.usage.rate_limit_reset_credits.available_count = 1;
  pending.resolve(Response.json({ credits: [{ status: 'available', expires_at: iso(Date.now() + DAY) }] }));
  await work;
  assert.equal(JSON.parse(readFileSync(env.file)).expiries, undefined);
  assert.deepEqual((await codex()).savedResets, { count: 1 });
  assert.equal(env.calls.length, 1);
});

test("failed lookup with only expired dates keeps the fresh count", async t => {
  const env = setup(t, 1, () => new Response(null, { status: 500 }));
  await codex();
  const { scope } = JSON.parse(readFileSync(env.file));
  writeFileSync(env.file, JSON.stringify({ scope, seen: 1, expiries: [Date.now() - DAY] }));
  assert.deepEqual((await codex()).savedResets, { count: 1 });
});

test("credit calendar rejects a non-leap February 29", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-27T01:35:00Z"));
  setup(t, 1, { credits: [{ status: "available", expires_at: "2027-02-29T09:00:00+01:00" }] });
  assert.deepEqual((await codex()).savedResets, { count: 1 });
});

test("future credit check waits exactly one new hour", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const env = setup(t, 1, { credits: [] });
  writeFileSync(env.file, JSON.stringify({ checkedAt: now + DAY }));
  await codex();
  now += 3_599_999;
  await codex();
  assert.equal(env.calls.length, 0);
  now++;
  await codex();
  assert.equal(env.calls.length, 1);
});

test("report omits an unrepresentable saved expiry", () => {
  const now = Date.now();
  const cache = { "codex-window": { value: "14%", fetchedAt: now, savedResets: { count: 1, expiresAt: 1e25 } } };
  assert.match(formatUsageCacheReport(summarizeUsageCache(cache, now)), /1 saved reset(?!,)/);
});

test("the line: singular, plural, no date, and one that has run out", () => {
  const now = Date.parse("2026-12-27T01:35:00.000Z");
  const at = new Date(2027, 0, 14, 12).getTime();
  assert.equal(savedResetsNote({ count: 1, expiresAt: at }, now), `1 saved reset, expires ${dateLabel(at)}`);
  assert.equal(savedResetsNote({ count: 2, expiresAt: at }, now), `2 saved resets, first expires ${dateLabel(at)}`);
  assert.equal(savedResetsNote({ count: 1 }, now), "1 saved reset");
  assert.equal(savedResetsNote({ count: 1, expiresAt: now }, now), undefined);
  assert.equal(savedResetsNote({ count: 2, expiresAt: now }, now), "1 saved reset");
  for (const odd of [undefined, "2", {}, { count: 0 }, { count: "1" }]) assert.equal(savedResetsNote(odd, now), undefined);
});
