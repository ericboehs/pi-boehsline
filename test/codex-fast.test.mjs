import assert from "node:assert/strict";
import test from "node:test";
import codexFast from "../extensions/codex-fast/index.ts";

function mount(value, provider = "openai-codex") {
  const handlers = {};
  const statuses = new Map();
  const ctx = { model: { provider }, ui: { setStatus: (key, text) => statuses.set(key, text) } };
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
    request: (payload) => handlers.before_provider_request({ payload }, ctx),
    toggle: () => handlers.fast("", ctx),
    status: () => statuses.get("codex-fast"),
  };
}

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
