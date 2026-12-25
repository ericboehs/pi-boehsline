// Nexus plan meter: the API key against a local test server only. Synthetic keys; no real network.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer, Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nexusDisplay, nexusOverageNote } from "../extensions/provider-usage/nexus.ts";
import { backgroundPollOnce, backgroundPollPlan, PROVIDER_USAGE_DEFAULTS, resolveUsageDriver, safariCookiesFrom } from "../extensions/provider-usage/index.ts";
import { fetchJson } from "../extensions/provider-usage/drivers.ts";

const HOUR = 3_600_000;
const now = Date.UTC(2030, 0, 1, 12);
const iso = ms => new Date(ms).toISOString();

// ---------- formatting ----------

test("Nexus display: rollingWindow is 5H, monthly is 1M, usedPercent is a percent, resets from endTime", () => {
  const result = nexusDisplay({
    rollingWindow: { startTime: iso(now - HOUR), endTime: iso(now + 4 * HOUR), usedPercent: 0.678 },
    monthly: { startTime: iso(Date.UTC(2030, 0, 1)), endTime: iso(Date.UTC(2030, 1, 1)), usedPercent: 12.4 },
    overageStatus: "OVERAGE_STATUS_ACTIVE",
    name: "accounts/acct/users/me/nexusPlanUsage",
  }, now);
  assert.equal(result.value, "5H: <1% 1M: 12%");
  assert.equal(result.commandText, `Session: <1% · resets ${iso(now + 4 * HOUR)}\nMonthly: 12% · resets 2030-02-01T00:00:00.000Z`);
  assert.deepEqual(result.windows, [
    { label: "5h", percent: 1, resets_at: iso(now + 4 * HOUR) },
    { label: "1m", percent: 12, resets_at: "2030-02-01T00:00:00.000Z" },
  ]);
});

test("Nexus display: an omitted usedPercent (proto3 zero) is 0%; no rollingWindow shows the month only", () => {
  const result = nexusDisplay({ monthly: { endTime: iso(Date.UTC(2030, 1, 1)) } }, now);
  assert.equal(result.value, "1M: 0%");
  assert.deepEqual(result.windows, [{ label: "1m", percent: 0, resets_at: "2030-02-01T00:00:00.000Z" }]);
});

test("Nexus display: a long rolling window is 'session'; >100% caps the snapshot; no monthly throws", () => {
  const long = nexusDisplay({
    rollingWindow: { startTime: iso(now - 20 * HOUR), endTime: iso(now + 4 * HOUR), usedPercent: 10 },
    monthly: { usedPercent: 140 },
  }, now);
  assert.equal(long.value, "session: 10% 1M: 140%");
  assert.equal(long.windows[1].percent, 100);
  // Without a startTime, a reset within six hours still reads as the 5h window.
  assert.equal(nexusDisplay({ rollingWindow: { endTime: iso(now + HOUR), usedPercent: 3 }, monthly: {} }, now).value, "5H: 3% 1M: 0%");
  assert.throws(() => nexusDisplay({ rollingWindow: { usedPercent: 1 } }, now), /no monthly window/);
  assert.throws(() => nexusDisplay({ monthly: { usedPercent: "lots" } }, now), /no monthly window/);
});

test("Nexus display: overageStatus shows only when it is not ACTIVE or unset", () => {
  assert.equal(nexusOverageNote("OVERAGE_STATUS_ACTIVE"), undefined);
  assert.equal(nexusOverageNote("OVERAGE_STATUS_UNSPECIFIED"), undefined);
  assert.equal(nexusOverageNote(undefined), undefined);
  assert.equal(nexusOverageNote("<script>"), undefined);
  assert.equal(nexusOverageNote("OVERAGE_STATUS_DISABLED"), "overage off");
  const result = nexusDisplay({ monthly: { usedPercent: 50 }, overageStatus: "OVERAGE_STATUS_DISABLED" }, now);
  assert.equal(result.value, "1M: 50% (overage off)");
  assert.match(result.commandText, /\nOverage: off$/);
});

// ---------- live driver: a local test server ----------

const KEY_ENV = "FIREWORKS_NEXUS_API_KEY";
const USER = "accounts/acct-fixture/users/me-fixture";
const usageBody = () => ({
  rollingWindow: { startTime: iso(Date.now() - HOUR), endTime: iso(Date.now() + 4 * HOUR), usedPercent: 0.1928 },
  monthly: { startTime: iso(Date.now() - 10 * 24 * HOUR), endTime: iso(Date.now() + 20 * 24 * HOUR), usedPercent: 12.4 },
  overageStatus: "OVERAGE_STATUS_ACTIVE",
  name: `${USER}/nexusPlanUsage`,
});

/** A gateway that answers like api.fireworks.ai for one key; `routes` may override a path per test. */
async function setupNexus(t, { key, secretCommand, offline = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nexus-"));
  const config = join(dir, "boehsline.json");
  writeFileSync(config, JSON.stringify({ secrets: { command: secretCommand ?? [] } }));
  const requests = [];
  const routes = new Map();
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers });
    const override = routes.get(url.pathname);
    if (override) return override(req, res);
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.statusCode = 401;
      return res.end('{"error":"unauthorized"}');
    }
    if (url.pathname === "/verifyApiKey") {
      res.setHeader("x-fireworks-account-id", "acct-fixture");
      res.setHeader("x-fireworks-developer-email", "me@example.test");
      return res.end();
    }
    if (url.pathname === "/v1/accounts/acct-fixture/users") {
      assert.equal(url.searchParams.get("filter"), 'email="me@example.test"');
      return res.end(JSON.stringify({ users: [{ name: USER, email: "me@example.test" }] }));
    }
    if (url.pathname === "/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage") return res.end(JSON.stringify(usageBody()));
    res.statusCode = 404;
    res.end("{}");
  });
  if (!offline) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const keys = ["PI_CODING_AGENT_DIR", "BOEHSLINE_CONFIG", KEY_ENV, "NEXUS_GATEWAY_URL"];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: dir, BOEHSLINE_CONFIG: config, NEXUS_GATEWAY_URL: offline ? "" : `http://127.0.0.1:${server.address().port}`,
  });
  delete process.env[KEY_ENV];
  if (key && !secretCommand) process.env[KEY_ENV] = key;
  t.after(async () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const userFile = join(dir, "nexus-user.json");
  return { dir, requests, routes, userFile, paths: () => requests.map(r => r.path) };
}

const driver = resolveUsageDriver("fireworks-nexus");
const ctx = { modelRegistry: { isUsingOAuth: () => false } };
const noCookies = requests => {
  for (const r of requests) assert.equal(r.headers.cookie, undefined, `no Cookie header on ${r.path}`);
};

test("Nexus fetch: verify → users → nexusPlanUsage with the key as a Bearer token, then caches the user name", async t => {
  const env = await setupNexus(t, { key: "key-fixture-flow" });
  assert.equal(resolveUsageDriver("nexus"), driver);
  assert.ok(driver.isActive({ model: { provider: "fireworks-nexus" } }));
  const display = await driver.fetch(ctx);
  assert.equal(display.value, "5H: <1% 1M: 12%");
  assert.deepEqual(display.windows.map(w => w.label), ["5h", "1m"]);
  assert.ok(Date.parse(display.windows[1].resets_at) > Date.now() + 19 * 24 * HOUR);
  assert.deepEqual(env.paths(), ["/verifyApiKey", "/v1/accounts/acct-fixture/users", "/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage"]);
  for (const r of env.requests) {
    assert.equal(r.method, "GET");
    assert.equal(r.headers.authorization, "Bearer key-fixture-flow");
  }
  noCookies(env.requests);
  // The cache holds the resource name only.
  const cached = readFileSync(env.userFile, "utf8");
  assert.deepEqual(JSON.parse(cached), { name: USER });
  assert.ok(!cached.includes("key-fixture"));
});

test("Nexus fetch: a cached user name skips the lookup", async t => {
  const env = await setupNexus(t, { key: "key-fixture-cached" });
  writeFileSync(env.userFile, JSON.stringify({ name: USER }));
  assert.equal((await driver.fetch(ctx)).value, "5H: <1% 1M: 12%");
  assert.deepEqual(env.paths(), ["/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage"]);
  noCookies(env.requests);
});

test("Nexus fetch: a cached user the key cannot read is looked up again, once", async t => {
  const env = await setupNexus(t, { key: "key-fixture-stale" });
  writeFileSync(env.userFile, JSON.stringify({ name: "accounts/other/users/someone" }));
  env.routes.set("/v1/accounts/other/users/someone/nexusPlanUsage", (_req, res) => { res.statusCode = 403; res.end("{}"); });
  assert.equal((await driver.fetch(ctx)).value, "5H: <1% 1M: 12%");
  assert.deepEqual(env.paths(), [
    "/v1/accounts/other/users/someone/nexusPlanUsage", "/verifyApiKey", "/v1/accounts/acct-fixture/users",
    "/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage",
  ]);
  assert.deepEqual(JSON.parse(readFileSync(env.userFile, "utf8")), { name: USER });
});

test("Nexus fetch: 401 is 'Nexus API key rejected', without the key, and is not retried in a hot loop", async t => {
  const env = await setupNexus(t, { key: "the-right-key" });
  process.env[KEY_ENV] = "key-fixture-rejected";
  const rejected = err => err.message === "Nexus API key rejected" && !err.message.includes("key-fixture");
  await assert.rejects(driver.fetch(ctx), rejected);
  assert.deepEqual(env.paths(), ["/verifyApiKey"]);
  // The next turn's refresh does not call the API again with the same key.
  await assert.rejects(driver.fetch(ctx), rejected);
  assert.equal(env.requests.length, 1);
  assert.ok(!existsSync(env.userFile));
  // A different key is tried at once.
  process.env[KEY_ENV] = "the-right-key";
  assert.equal((await driver.fetch(ctx)).value, "5H: <1% 1M: 12%");
  noCookies(env.requests);
});

test("Nexus fetch: a 401 on nexusPlanUsage with a cached user is also a rejection", async t => {
  const env = await setupNexus(t, { key: "the-server-key" });
  process.env[KEY_ENV] = "key-fixture-revoked";
  writeFileSync(env.userFile, JSON.stringify({ name: USER }));
  await assert.rejects(driver.fetch(ctx), /^Error: Nexus API key rejected$/);
  assert.deepEqual(env.paths(), ["/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage"]);
});

test("Nexus fetch: server errors and a keyless (service-account) verify are clear, without the key", async t => {
  const env = await setupNexus(t, { key: "key-fixture-errors" });
  env.routes.set("/verifyApiKey", (_req, res) => { res.statusCode = 200; res.end(); });
  await assert.rejects(driver.fetch(ctx), err => /no developer user/.test(err.message) && !err.message.includes("key-fixture"));
  env.routes.set("/verifyApiKey", (_req, res) => { res.statusCode = 503; res.end("key-fixture-errors"); });
  await assert.rejects(driver.fetch(ctx), err => err.message === "Nexus request failed (verify 503)");
  writeFileSync(env.userFile, JSON.stringify({ name: USER }));
  env.routes.set("/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage", (_req, res) => { res.statusCode = 500; res.end(); });
  await assert.rejects(driver.fetch(ctx), err => err.message === "Nexus request failed (500)");
  env.routes.set("/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage", (_req, res) => res.end("<html>"));
  await assert.rejects(driver.fetch(ctx), err => err.message === "invalid Nexus response");
});

test("Nexus fetch: the key from the secret command when the env var is unset", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-secret-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-secret");
  writeFileSync(script, `#!/bin/sh\n[ "$1" = "${KEY_ENV}" ] && echo key-fixture-from-secret\n`, { mode: 0o755 });
  const env = await setupNexus(t, { key: "key-fixture-from-secret", secretCommand: [script] });
  assert.equal(process.env[KEY_ENV], undefined);
  assert.equal((await driver.fetch(ctx)).value, "5H: <1% 1M: 12%");
  assert.equal(env.requests[0].headers.authorization, "Bearer key-fixture-from-secret");
});

test("Nexus background: polls every 15 minutes by default; no key is signed out, silently, with no request", async t => {
  assert.deepEqual(backgroundPollPlan(PROVIDER_USAGE_DEFAULTS).find(p => p.driver === driver)?.intervalMs, 15 * 60_000);
  const env = await setupNexus(t);
  await assert.rejects(driver.fetch(ctx), err => err.constructor.name === "MissingBillingCredential" && /no Nexus API key/.test(err.message));
  assert.equal(await backgroundPollOnce(ctx, driver, 15 * 60_000), "signed-out");
  assert.equal(env.requests.length, 0);
  assert.throws(() => readFileSync(join(env.dir, "provider-usage.log"), "utf8"));
});

test("Nexus background: with a key and no OAuth, the poll fetches and caches the chips only", async t => {
  const env = await setupNexus(t, { key: "key-fixture-bg" });
  assert.equal(await backgroundPollOnce(ctx, driver, 15 * 60_000), "fetched");
  const raw = readFileSync(join(env.dir, "usage-cache.json"), "utf8");
  assert.equal(JSON.parse(raw)["fireworks-nexus-window"].value, "5H: <1% 1M: 12%");
  assert.ok(!raw.includes("key-fixture"));
  noCookies(env.requests);
});

test("Nexus fetch: a hanging server times out without echoing the key", async t => {
  const env = await setupNexus(t, { key: "key-fixture-timeout" });
  env.routes.set("/verifyApiKey", () => {});
  const real = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => real(Math.min(ms, 50)));
  await assert.rejects(driver.fetch(ctx), err => /Nexus request timed out/.test(err.message) && !err.message.includes("key-fixture"));
  assert.deepEqual(env.paths(), ["/verifyApiKey"]);
});

test("Nexus fetch: a redirect fails without a second request", async t => {
  const env = await setupNexus(t, { key: "key-fixture-redirect" });
  env.routes.set("/verifyApiKey", (_req, res) => {
    res.statusCode = 302;
    res.setHeader("location", "/v1/redirected");
    res.end();
  });
  await assert.rejects(driver.fetch(ctx), /Nexus request failed: network/);
  assert.deepEqual(env.paths(), ["/verifyApiKey"]);
});

test("Nexus fetch: a non-loopback http override falls back to the default https host", async t => {
  const env = await setupNexus(t, { key: "key-fixture-override" });
  process.env.NEXUS_GATEWAY_URL = "http://example.test:1234";
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    seen.push(String(url));
    throw new Error("stubbed");
  });
  await assert.rejects(driver.fetch(ctx), /Nexus request failed: network/);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].startsWith("https://api.fireworks.ai/verifyApiKey"), seen[0]);
});

test("Nexus fetch: a fixture timeout after headers uses the same safe message", async t => {
  t.mock.method(Server.prototype, "listen", () => assert.fail("mock stream must not listen"));
  const env = await setupNexus(t, { key: "key-fixture-stream", offline: true });
  writeFileSync(env.userFile, JSON.stringify({ name: USER }));
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException("fixture details", "TimeoutError")); },
  })));
  await assert.rejects(driver.fetch(ctx), /^Error: Nexus request timed out after \d+s$/);
});

test("Nexus fetch: a chunked fixture over the byte cap is cancelled without content-length", async t => {
  t.mock.method(Server.prototype, "listen", () => assert.fail("mock stream must not listen"));
  const env = await setupNexus(t, { key: "key-fixture-stream", offline: true });
  writeFileSync(env.userFile, JSON.stringify({ name: USER }));
  let cancelled = false;
  const chunk = Buffer.from("é".repeat(262145));
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(controller) {
      if (sent++ < 2) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  await assert.rejects(driver.fetch(ctx), /invalid Nexus response/);
  assert.equal(cancelled, true);
});

test("Nexus fetch: an oversized body is rejected by content-length before reading", async t => {
  const env = await setupNexus(t, { key: "key-fixture-big" });
  writeFileSync(env.userFile, JSON.stringify({ name: USER }));
  env.routes.set("/v1/accounts/acct-fixture/users/me-fixture/nexusPlanUsage", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) });
    res.end("{");
  });
  await assert.rejects(driver.fetch(ctx), /invalid Nexus response/);
});

test("fetchJson logs only the status, never the error body", async t => {
  const env = await setupNexus(t, { key: "key-fixture-json" });
  env.routes.set("/verifyApiKey", (_req, res) => {
    res.statusCode = 500;
    res.end("body-secret-fixture");
  });
  await assert.rejects(
    fetchJson(`${process.env.NEXUS_GATEWAY_URL}/verifyApiKey`, {}),
    err => err.message === "usage request failed (500)" && !err.message.includes("body-secret-fixture"),
  );
});

test("Nexus: the driver never reads Safari or a NEXUS_COOKIE", async t => {
  const env = await setupNexus(t);
  const saved = process.env.NEXUS_COOKIE;
  process.env.NEXUS_COOKIE = "auth_v2_access_token=cookie-fixture";
  t.after(() => { if (saved === undefined) delete process.env.NEXUS_COOKIE; else process.env.NEXUS_COOKIE = saved; });
  await assert.rejects(driver.fetch(ctx), /no Nexus API key/);
  assert.equal(env.requests.length, 0);
  const source = readFileSync(new URL("../extensions/provider-usage/drivers.ts", import.meta.url), "utf8");
  const nexus = source.slice(source.indexOf("// ---------- fireworks-nexus ----------"));
  assert.doesNotMatch(nexus, /safariCookies|NEXUS_COOKIE|RSC|set-cookie/i);
});

// ---------- the Safari reader other drivers still use ----------

/** A binarycookies-shaped blob: binary record headers then domain\0name\0path\0value\0. */
function blob(records) {
  const parts = [Buffer.from("cook\0\0\0\x01")];
  for (const [domain, name, value] of records) {
    parts.push(Buffer.from([0, 0, 0, 0, 0x38, 0x41, 0xc4, 0x7e]), Buffer.from(`${domain}\0${name}\0/\0${value}\0`, "latin1"));
  }
  return Buffer.concat(parts);
}

test("Safari reader: only the named cookies on the domain", () => {
  const data = blob([
    ["example.test", "session", "one"], [".example.test", "other", "two"], ["example.test", "unrelated", "nope"],
    ["evil.example", "session", "wrong-domain"],
    [".ollama.com", "__Secure-session", "A".repeat(120)], ["ollama.com", "__Secure-session", "short"],
  ]);
  const found = safariCookiesFrom(data, "example.test", ["session", "other", "missing"], () => true);
  assert.deepEqual(Object.fromEntries(found), { session: "one", other: "two" });
  const ollama = safariCookiesFrom(data, "ollama.com", ["__Secure-session"], v => /^[A-Za-z0-9_=\-]{100,2000}$/.test(v));
  assert.equal(ollama.get("__Secure-session"), "A".repeat(120));
  assert.equal(safariCookiesFrom(blob([["example.test", "x_session", "v"]]), "example.test", ["session"], () => true).size, 0);
});
