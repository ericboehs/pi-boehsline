import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import autoSessionName from "../extensions/auto-session-name/index.ts";
import { stubPi } from "./helpers/stub-pi.mjs";

process.env.PI_AUTO_ICON = "0";
const prompt = "repair the garden hose";
const tick = () => new Promise((resolve) => setImmediate(resolve));
const message = (role, content) => ({ role, content, timestamp: Date.now() });

async function tempFork(t, parent, title = "Garden Hose Plumber") {
  const dir = mkdtempSync(join(tmpdir(), "fake-fork-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (!parent) {
    parent = SessionManager.create(dir, dir);
    parent.appendMessage(message("user", "build a bird house"));
    parent.appendSessionInfo("Bird House Builder");
    parent.appendMessage(message("assistant", "Done"));
  }
  const file = parent.getSessionFile();
  const child = SessionManager.open(file, dir);
  child.createBranchedSession(parent.getLeafId());
  const calls = [], writes = [];
  const gate = Promise.withResolvers();
  const ctx = {
    sessionManager: child,
    modelRegistry: {
      find: (provider, id) => ({ provider, id }),
      complete: async (_, req) => {
        calls.push(req.messages[0].content);
        await gate.promise;
        return { content: [{ type: "text", text: title }] };
      },
    },
  };
  const s = stubPi();
  const fire = (type, data = {}) => s.fire(type, data, ctx);
  const rename = (name) => {
    child.appendSessionInfo(name);
    return fire("session_info_changed", { name });
  };
  s.pi.getSessionName = () => child.getSessionName();
  s.pi.setSessionName = (name) => {
    writes.push(name);
    void rename(name);
  };
  autoSessionName(s.pi);
  await fire("session_start", { reason: "fork", previousSessionFile: file });
  assert.equal(child.getSessionName(), parent.getSessionName());
  await fire("agent_settled");
  assert.deepEqual(calls, []);
  const start = async (text = prompt) => {
    await fire("before_agent_start", { messageType: "user", prompt: text });
    child.appendMessage(message("user", text));
  };
  const finish = async () => {
    gate.resolve();
    await tick();
    const reply = message("assistant", "Check for leaks");
    child.appendMessage(reply);
    await fire("message_end", { message: reply });
    await tick();
    await fire("agent_settled");
    await tick();
  };
  return { child, file, calls, writes, start, finish, fire, rename };
}

test("fork keeps the inherited title until its opening prompt is named once", async (t) => {
  const f = await tempFork(t);
  await f.start();
  assert.deepEqual(f.calls, [`user: ${prompt}`]);
  assert.equal(f.child.getSessionName(), "Bird House Builder");
  await f.finish();
  assert.deepEqual(f.writes, ["Garden Hose Plumber"]);
  assert.equal(f.calls.length, 1);
});

test("fork of a fork uses only the newest branch for a thin prompt", async (t) => {
  const first = await tempFork(t);
  await first.start();
  await first.finish();
  const f = await tempFork(t, first.child, "Leak Detective");
  await f.start("how?");
  assert.deepEqual(f.calls, []);
  await f.finish();
  assert.deepEqual(f.calls, ["user: how?\n\nassistant: Check for leaks"]);
  assert.deepEqual(f.writes, ["Leak Detective"]);
  assert.equal(first.child.getSessionName(), "Garden Hose Plumber");
});

test("a hand-given fork name wins even while the model is answering", async (t) => {
  const f = await tempFork(t);
  await f.start();
  await f.rename("pi-garden");
  await f.finish();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.writes, []);
  assert.equal(f.child.getSessionName(), "pi-garden");
});

test("a manual fork name before the prompt costs no call, even if identical", async (t) => {
  const f = await tempFork(t);
  await f.rename("Bird House Builder");
  await f.start();
  await f.finish();
  assert.deepEqual([f.calls, f.writes], [[], []]);
});

test("reload before the first prompt still names a fresh temporary session", async t => {
  const f = await tempFork(t);
  f.child.newSession();
  assert.deepEqual(f.child.getBranch(), []);
  await f.fire("session_start", { reason: "reload" });
  await f.start();
  await f.finish();
  assert.deepEqual(f.calls, [`user: ${prompt}`]);
  assert.deepEqual(f.writes, ["Garden Hose Plumber"]);
});

for (const event of ["resume", "reload", "session_compact", "session_tree"]) {
  test(`${event} does not retitle a fork`, async (t) => {
    const f = await tempFork(t);
    await f.start();
    await f.finish();
    if (event.startsWith("session_")) await f.fire(event);
    else await f.fire("session_start", { reason: event });
    await f.start("switch to something else");
    await f.finish();
    assert.deepEqual(f.calls, [`user: ${prompt}`]);
    assert.deepEqual(f.writes, ["Garden Hose Plumber"]);
  });
}

test("naming a fork leaves its parent file untouched", async (t) => {
  const f = await tempFork(t);
  const before = SessionManager.open(f.file).getEntries();
  await f.start();
  await f.finish();
  assert.equal(f.child.getSessionName(), "Garden Hose Plumber");
  assert.deepEqual(SessionManager.open(f.file).getEntries(), before);
});

test("leaving a fork cancels its pending title", async (t) => {
  const f = await tempFork(t);
  await f.start();
  await f.fire("session_shutdown", { reason: "resume" });
  await f.finish();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.writes, []);
});

for (const flag of ["PI_SUBAGENT_CHILD", "PI_BOTSUN_PARENT"]) {
  test(`${flag} keeps its starting title in a fork`, async (t) => {
    process.env[flag] = flag === "PI_SUBAGENT_CHILD" ? "1" : "Bird@devbox";
    t.after(() => delete process.env[flag]);
    const f = await tempFork(t);
    await f.start();
    await f.finish();
    assert.deepEqual([f.calls, f.writes], [[], []]);
  });
}
