import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import codexFast from "../extensions/codex-fast/index.ts";

beforeEach((t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-fast-"));
  const original = process.env;
  process.env = { ...original, PI_CODING_AGENT_DIR: dir };
  delete process.env.PI_CODEX_FAST_MAX_WEEK;
  t.after(() => {
    process.env = original;
    rmSync(dir, { recursive: true, force: true });
  });
});

function usage(percent, age = 0) {
  const windows = [{ label: "5h", percent: 99 }, { label: "week", percent }];
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "usage-cache.json"), JSON.stringify({
    "codex-window": { windows, fetchedAt: Date.now() - age },
  }));
}

function mount(value, provider = "openai-codex") {
  const handlers = {};
  const statuses = new Map();
  const notices = [];
  const ctx = { model: { provider }, ui: { setStatus: (key, text) => statuses.set(key, text), notify: (text) => notices.push(text) } };
  const original = process.env.PI_CODEX_FAST;
  try {
    process.env.PI_CODEX_FAST = value;
    codexFast({
      on: (event, fn) => (handlers[event] = fn),
      registerCommand: (name, command) => (handlers[name] = command.handler),
    });
  } finally {
    if (original === undefined) delete process.env.PI_CODEX_FAST;
    else process.env.PI_CODEX_FAST = original;
  }
  handlers.session_start({}, ctx);
  return {
    notices,
    request: (payload) => handlers.before_provider_request({ payload }, ctx),
    toggle: () => handlers.fast("", ctx),
    status: () => statuses.get("codex-fast"),
  };
}

function assertTier(h, enabled, notices = []) {
  assert.deepEqual(h.request({}), enabled ? { service_tier: "priority" } : undefined);
  assert.equal(h.status(), enabled ? "⚡fast" : undefined);
  assert.deepEqual(h.notices, notices);
}

test("Codex Fast under the weekly threshold ignores the five-hour window", () => {
  usage(49);
  assertTier(mount("1"), true);
});

test("Fast rechecks the weekly limit on requests every ten minutes", (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  usage(20);
  const h = mount("1");
  usage(80);
  now += 599999;
  assertTier(h, true);
  now++;
  assertTier(h, false, ["Fast skipped: Codex week at 80%"]);
});

test("Fast consumes its startup flag instead of exporting it to children", () => {
  process.env.PI_CODEX_FAST = "1";
  codexFast({ on() {}, registerCommand() {} });
  assert.equal(process.env.PI_CODEX_FAST, undefined);
});

test("Fast treats usage far in the future as unknown", () => {
  usage(90, -120000);
  assertTier(mount("1"), true, ["Fast: usage unknown"]);
});

test("zero cutoff disables Fast even without usage or at zero usage", () => {
  process.env.PI_CODEX_FAST_MAX_WEEK = "0";
  assert.equal(mount("1").request({}), undefined);
  usage(0);
  assert.equal(mount("1").request({}), undefined);
});

test("Codex Fast allows exactly 50 percent", () => {
  usage(50);
  assertTier(mount("1"), true);
});

test("Codex Fast skips over the weekly threshold at startup", () => {
  usage(63);
  assertTier(mount("1"), false, ["Fast skipped: Codex week at 63%"]);
});

test("/fast reads weekly usage again on each enable", async () => {
  usage(63);
  const h = mount("0");
  assertTier(h, false);
  await h.toggle();
  assertTier(h, false, ["Fast skipped: Codex week at 63%"]);
  usage(12);
  await h.toggle();
  assertTier(h, true, ["Fast skipped: Codex week at 63%"]);
});

test("Codex Fast allows stale usage with notice", () => {
  usage(99, 6 * 3600000 + 1);
  assertTier(mount("1"), true, ["Fast: usage unknown"]);
});

test("Codex Fast allows missing usage with notice", () => {
  assertTier(mount("1"), true, ["Fast: usage unknown"]);
});

test("Codex Fast allows unreadable usage with notice", () => {
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "usage-cache.json"), "{");
  assertTier(mount("1"), true, ["Fast: usage unknown"]);
});

test("Codex Fast respects the weekly override including both endpoints", () => {
  usage(63);
  for (const max of ["63", "100", "0"]) {
    process.env.PI_CODEX_FAST_MAX_WEEK = max;
    assertTier(mount("1"), max !== "0", max === "0" ? ["Fast skipped: weekly cutoff is 0%"] : []);
  }
});

test("Codex Fast ignores invalid weekly overrides", () => {
  for (const max of ["101", "99.5", "91x", "-1", ""]) {
    process.env.PI_CODEX_FAST_MAX_WEEK = max;
    usage(63);
    assertTier(mount("1"), false, ["Fast skipped: Codex week at 63%"]);
    usage(49);
    assertTier(mount("1"), true);
  }
});

test("Codex Fast replaces only the tier on startup", () => {
  const h = mount("1");
  const payload = Object.freeze({ model: "gpt-6.3-astra", input: [], service_tier: "default" });
  assert.deepEqual(h.request(payload), { ...payload, service_tier: "priority" });
  assert.equal(h.status(), "⚡fast");
});

test("Codex Fast off preserves the original payload", () => {
  const h = mount("0");
  assert.equal(h.request(Object.freeze({ service_tier: "flex" })), undefined);
  assert.equal(h.status(), undefined);
});

test("Codex Fast never rewrites another provider's payload", () => {
  const h = mount("1", "openai");
  assert.equal(h.request(Object.freeze({ model: "gpt-6.3-astra" })), undefined);
});

test("Codex Fast skips malformed payloads", () => {
  const h = mount("1");
  for (const payload of [null, "text", []]) assert.equal(h.request(payload), undefined);
});

test("/fast toggles Codex priority and its footer marker together", async () => {
  const h = mount("0");
  await h.toggle();
  assert.equal(h.status(), "⚡fast");
  assert.deepEqual(h.request({}), { service_tier: "priority" });
  await h.toggle();
  assert.equal(h.status(), undefined);
  assert.equal(h.request({}), undefined);
});
