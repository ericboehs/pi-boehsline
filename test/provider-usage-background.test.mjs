/**
 * Background polls (backgroundPollMinutes): a provider no session is using
 * still refreshes its shared-cache entry, once per interval machine-wide, and
 * only with credentials. fetch is stubbed; nothing leaves the box.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import providerUsage, {
  PROVIDER_USAGE_DEFAULTS,
  backgroundPollOnce,
  backgroundTimerCount,
  backgroundPollPlan,
  resolveUsageDriver,
} from "../extensions/provider-usage/index.ts";

const MINUTE = 60_000;
const INTERVAL = 30 * MINUTE;
const grok = resolveUsageDriver("xai");

/** A SuperGrok weekly-credits body: 47% of a week that started two days ago. */
function creditsBody() {
  const start = Date.now() - 2 * 86_400_000;
  return {
    config: {
      currentPeriod: { type: "WEEKLY", start: new Date(start).toISOString(), end: new Date(start + 7 * 86_400_000).toISOString() },
      creditUsagePercent: 47,
    },
  };
}

/** A fresh agent dir and a counting fetch stub, restored after the test. */
function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "usage-bg-"));
  const saved = { agentDir: process.env.PI_CODING_AGENT_DIR, config: process.env.BOEHSLINE_CONFIG, fetch: globalThis.fetch };
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.BOEHSLINE_CONFIG = path.join(dir, "boehsline.json");
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    // A beat of latency so concurrent pollers overlap.
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (String(url) === "https://api.fireworks.ai/verifyApiKey") {
      return new Response(null, { headers: { "x-fireworks-account-id": "acct", "x-fireworks-developer-email": "me@example.test" } });
    }
    if (String(url).startsWith("https://api.fireworks.ai/v1/accounts/acct/users?")) {
      return Response.json({ users: [{ name: "accounts/acct/users/me" }] });
    }
    if (String(url).endsWith("/nexusPlanUsage")) {
      return Response.json({ rollingWindow: { usedPercent: 3 }, monthly: { usedPercent: 4 } });
    }
    return new Response(JSON.stringify(creditsBody()), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.agentDir], ["BOEHSLINE_CONFIG", saved.config]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const cacheFile = path.join(dir, "usage-cache.json");
  return {
    dir,
    calls,
    writeCache: (fetchedAt) => writeFileSync(cacheFile, JSON.stringify({ "grok-window": { value: "1.0/7D: 10%", fetchedAt } })),
    readCache: () => JSON.parse(readFileSync(cacheFile, "utf8")),
  };
}

/** ctx with an xAI credential: "oauth" (a SuperGrok sign-in), "key" (an xai- API key), or none. */
function ctxWith(auth, extra = {}) {
  const authCalls = [];
  return {
    authCalls,
    mode: "tui",
    hasUI: true,
    model: { provider: "anthropic", id: "claude-opus-5-5" },
    modelRegistry: {
      isUsingOAuth: (model) => auth === "oauth" && model.provider === "xai",
      getProviderAuth: async (provider) => {
        authCalls.push(provider);
        if (auth === "oauth") return { auth: { apiKey: "oauth-access-token" } };
        if (auth === "key") return { auth: { apiKey: "xai-paid-api-key" } };
        return undefined;
      },
    },
    ui: { setStatus() {}, notify() {} },
    ...extra,
  };
}

test("backgroundPollPlan: xai every 30 minutes, billing hourly, with separate floors", () => {
  const plan = backgroundPollPlan(PROVIDER_USAGE_DEFAULTS);
  const billing = ["openai-api-usage", "anthropic-api-usage", "fireworks-usage", "baseten-usage"];
  assert.deepEqual(plan.map((p) => [p.driver.id, p.intervalMs]), [
    ["grok-window", INTERVAL], ...billing.map(id => [id, 60 * MINUTE]), ["fireworks-nexus-window", 15 * MINUTE],
  ]);
  const nexus = backgroundPollPlan({ backgroundPollMinutes: { nexus: 1 } });
  assert.deepEqual(nexus.map(p => [p.driver.id, p.intervalMs]), [["fireworks-nexus-window", 15 * MINUTE]], "the scrape floor holds");
  const floors = backgroundPollPlan({ backgroundPollMinutes: Object.fromEntries(billing.map(id => [id, 1])) });
  assert.deepEqual(floors.map(p => p.intervalMs), billing.map(() => 60 * MINUTE));
  assert.deepEqual(backgroundPollPlan({ backgroundPollMinutes: { xai: 0 } }), [], "0 turns it off");
  assert.deepEqual(backgroundPollPlan({}), []);
  const custom = backgroundPollPlan({ backgroundPollMinutes: { grok: 60, codex: 1, anthropic: 30, cerebras: 10, openrouter: 10 } });
  assert.deepEqual(
    custom.map((p) => [p.driver.id, p.intervalMs]),
    [["grok-window", 60 * MINUTE], ["codex-window", 5 * MINUTE]],
    "aliases resolve, the floor holds, and non-billing key/cookie providers and Claude subscriptions never poll in the background",
  );
});

test("no sign-in: no auth lookup and no fetch", async (t) => {
  const env = setup(t);
  const ctx = ctxWith(undefined);
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL), "signed-out");
  assert.deepEqual(ctx.authCalls, []);
  assert.equal(env.calls.length, 0);
});

test("an xai- API key: no fetch, whether or not pi reports it as OAuth", async (t) => {
  const env = setup(t);
  assert.equal(await backgroundPollOnce(ctxWith("key"), grok, INTERVAL), "signed-out");
  // Belt and braces: even if the sign-in check let a key through, fetchGrok refuses it.
  const leaky = ctxWith("key");
  leaky.modelRegistry.isUsingOAuth = () => true;
  assert.equal(await backgroundPollOnce(leaky, grok, INTERVAL), "failed");
  assert.equal(env.calls.length, 0);
  const log = readFileSync(path.join(env.dir, "provider-usage.log"), "utf8");
  assert.match(log, /background poll failed: xAI API keys are not SuperGrok/);
});

test("a fresh cache entry: no fetch", async (t) => {
  const env = setup(t);
  env.writeCache(Date.now() - 10 * MINUTE);
  const ctx = ctxWith("oauth");
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL), "fresh");
  assert.equal(env.calls.length, 0);
  assert.deepEqual(ctx.authCalls, [], "no token refresh either");
});

test("a stale cache entry: one fetch through pi's auth, then quiet for the interval", async (t) => {
  const env = setup(t);
  const old = Date.now() - 12 * 86_400_000;
  env.writeCache(old);
  const ctx = ctxWith("oauth");
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL), "fetched");
  assert.equal(env.calls.length, 1);
  assert.deepEqual(ctx.authCalls, ["xai"], "getProviderAuth: pi refreshes the token itself");
  const entry = env.readCache()["grok-window"];
  assert.ok(entry.fetchedAt > old);
  assert.match(entry.value, /D: 47%$/);
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL), "fresh");
  assert.equal(env.calls.length, 1);
});

test("a failed poll keeps the last value and is not retried within the interval", async (t) => {
  const env = setup(t);
  const old = Date.now() - 12 * 86_400_000;
  env.writeCache(old);
  const ctx = ctxWith("oauth");
  ctx.modelRegistry.getProviderAuth = async (provider) => {
    ctx.authCalls.push(provider);
    throw new Error("token refresh failed");
  };
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL), "failed");
  assert.equal(await backgroundPollOnce(ctxWith("oauth"), grok, INTERVAL), "fresh", "another pi waits out the interval too");
  assert.deepEqual(ctx.authCalls, ["xai"]);
  assert.equal(env.calls.length, 0);
  assert.equal(env.readCache()["grok-window"].fetchedAt, old, "the last value and its age stay");
});

test("two pi instances polling at once: one fetch", async (t) => {
  const env = setup(t);
  env.writeCache(Date.now() - 2 * INTERVAL);
  const results = await Promise.all([
    backgroundPollOnce(ctxWith("oauth"), grok, INTERVAL),
    backgroundPollOnce(ctxWith("oauth"), grok, INTERVAL),
  ]);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(results.toSorted(), ["fetched", "locked"]);
  // The loser's next tick sees the winner's fresh entry.
  assert.equal(await backgroundPollOnce(ctxWith("oauth"), grok, INTERVAL), "fresh");
  assert.equal(env.calls.length, 1);
});

test("a hung fetch times out and counts as failed; the cache lock stays held, kept fresh, until the fetch settles", async (t) => {
  const env = setup(t);
  env.writeCache(Date.now() - 2 * INTERVAL);
  const ctx = ctxWith("oauth");
  // An OAuth refresh that hasn't answered yet.
  let answer;
  ctx.modelRegistry.getProviderAuth = () => new Promise((resolve) => { answer = resolve; });
  const lock = path.join(env.dir, "usage-cache.lock");
  const started = Date.now();
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL, 50, 20), "failed");
  assert.ok(Date.now() - started < 2_000);
  // backgroundPollOnce awaits its log line, so it is on disk once the poll returns.
  assert.match(readFileSync(path.join(env.dir, "provider-usage.log"), "utf8"), /background poll failed: timed out/);
  assert.equal(existsSync(lock), true, "still held: the refresh is still running");
  // Kept fresh while it runs: another pi doesn't take it for a crashed fetcher.
  const old = new Date(Date.now() - 10 * MINUTE);
  utimesSync(lock, old, old);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(Date.now() - statSync(lock).mtimeMs < MINUTE, "mtime refreshed");
  // The refresh settles: the lock goes.
  answer({ auth: { apiKey: "oauth-access-token" } });
  const deadline = Date.now() + 2_000;
  while (existsSync(lock) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(existsSync(lock), false, "released once the fetch settled");
});

test("a fetch that times out after its lock's hold cap is still a failed poll, with its own reason", async (t) => {
  const env = setup(t);
  env.writeCache(Date.now() - 2 * INTERVAL);
  // Another driver's id: a failure is logged once a streak, and grok's is under way above.
  const slow = { ...grok, id: "codex-window", fetch: () => new Promise(() => {}) };
  assert.equal(await backgroundPollOnce(ctxWith("oauth"), slow, INTERVAL, 120, 5, 20), "failed");
  assert.match(readFileSync(path.join(env.dir, "provider-usage.log"), "utf8"), /\[codex-window\] background poll failed: timed out/);
});

test("a fetch hung past the hold cap stops being kept fresh, and its lock is no longer released by it", async (t) => {
  const env = setup(t);
  env.writeCache(Date.now() - 2 * INTERVAL);
  const ctx = ctxWith("oauth");
  let answer;
  ctx.modelRegistry.getProviderAuth = () => new Promise((resolve) => { answer = resolve; });
  const lock = path.join(env.dir, "usage-cache.lock");
  assert.equal(await backgroundPollOnce(ctx, grok, INTERVAL, 30, 10, 40), "failed");
  await new Promise((resolve) => setTimeout(resolve, 80));
  const old = new Date(Date.now() - 10 * MINUTE);
  utimesSync(lock, old, old);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(Date.now() - statSync(lock).mtimeMs >= 9 * MINUTE, "no longer touched");
  // Another pi takes the stale lock; the old fetch settling later must not release that one's.
  rmSync(lock, { recursive: true });
  mkdirSync(lock);
  answer({ auth: { apiKey: "oauth-access-token" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(existsSync(lock), true, "the other pi's lock stays");
});

/**
 * Run session_start under fake timers, jump past the first background tick,
 * and count fetches plus live background timers (after start, after shutdown).
 */
async function fetchesAfterStart(t, ctx, waitFor) {
  const originalEnv = process.env;
  process.env = { ...originalEnv };
  t.after(() => { process.env = originalEnv; });
  const env = setup(t);
  // The real env's HOME (os.homedir() reads it, not the copy): no driver may see the real Safari store.
  const realHome = originalEnv.HOME;
  originalEnv.HOME = env.dir;
  t.after(() => { originalEnv.HOME = realHome; });
  for (const key of ["OPENAI_ADMIN_KEY", "ANTHROPIC_ADMIN_KEY", "FIREWORKS_API_KEY", "FIREWORKS_ACCOUNT_ID", "BASETEN_API_KEY", "FIREWORKS_NEXUS_API_KEY"]) {
    if (waitFor) process.env[key] = "fake";
    else delete process.env[key];
  }
  writeFileSync(process.env.BOEHSLINE_CONFIG, JSON.stringify({ secrets: { command: [] } }));
  ctx.model = { provider: "unrelated", id: "other" };
  env.writeCache(Date.now() - 2 * INTERVAL);
  const handlers = new Map();
  const pi = {
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    events: { on() {}, emit() {} },
    registerCommand() {},
    registerTool() {},
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
  };
  const fire = async (name) => {
    for (const handler of handlers.get(name) ?? []) await handler({}, ctx);
  };
  providerUsage(pi);
  const baseline = backgroundTimerCount();
  let timers;
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await fire("session_start");
    timers = backgroundTimerCount() - baseline;
    mock.timers.tick(20_000);
  } finally {
    mock.timers.reset();
  }
  const deadline = Date.now() + (timers > 0 ? 2_000 : 200);
  while (Date.now() < deadline) {
    if (waitFor ? env.readCache()[waitFor]?.fetchedAt > 0 : env.calls.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await fire("session_shutdown");
  if (waitFor) {
    assert.ok(env.readCache()[waitFor]?.fetchedAt > 0);
    return env.calls.map(url => new URL(url).hostname);
  }
  return { fetches: env.calls.length, timers, afterShutdown: backgroundTimerCount() - baseline };
}

test("the extension polls xai in the background shortly after session start, and shutdown clears its timers", async (t) => {
  assert.deepEqual(await fetchesAfterStart(t, ctxWith("oauth")), { fetches: 1, timers: 2, afterShutdown: 0 });
});

test("the first sequential tick reaches and caches Baseten and Nexus after the other billing providers", async t => {
  const hosts = await fetchesAfterStart(t, ctxWith("oauth"), "fireworks-nexus-window");
  assert.deepEqual([...new Set(hosts)], ["cli-chat-proxy.grok.com", "api.openai.com", "api.anthropic.com", "api.fireworks.ai", "api.baseten.co"]);
  // Nexus (on api.fireworks.ai, with its own key) comes after Baseten.
  assert.equal(hosts.at(-1), "api.fireworks.ai");
  assert.ok(hosts.lastIndexOf("api.fireworks.ai") > hosts.indexOf("api.baseten.co"));
});

test("print mode never starts the background poll", async (t) => {
  assert.deepEqual(await fetchesAfterStart(t, ctxWith("oauth", { mode: "print", hasUI: false })), { fetches: 0, timers: 0, afterShutdown: 0 });
});

test("json mode never starts the background poll", async (t) => {
  assert.deepEqual(await fetchesAfterStart(t, ctxWith("oauth", { mode: "json", hasUI: false })), { fetches: 0, timers: 0, afterShutdown: 0 });
});
