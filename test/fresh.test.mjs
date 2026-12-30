import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fresh, { prepareFresh } from "../extensions/fresh/index.ts";
import { trackChild } from "../lib/children.ts";
import { continuityId } from "../lib/fresh.ts";
import { pushStash, stashStack } from "../lib/stash-store.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-fresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return SessionManager.create(dir, dir);
}

const user = content => ({ role: "user", content, timestamp: 1 });
const assistant = content => ({ role: "assistant", provider: "test", model: "m", content, timestamp: 2 });
const reopen = sm => SessionManager.open(prepareFresh(sm), sm.getSessionDir());

test("fresh preserves the exact projection through multiple compactions, edits and a fork", t => {
  const sm = fixture(t);
  sm.appendSessionInfo("Botsun Builder");
  sm.appendCustomEntry("session-icon", { look: "star" });
  sm.appendThinkingLevelChange("high");
  sm.appendModelChange("test", "old");
  sm.appendMessage(user("discard".repeat(1000)));
  const initial = sm.appendMessage(user("first boundary"));
  sm.appendCompaction("old summary", initial, 9000);
  sm.appendMessage({ role: "system", content: "system snapshot", timestamp: 3 });
  const kept = sm.appendMessage(user("inspect this"));
  sm.appendMessage(assistant([{ type: "toolCall", id: "call", name: "read", arguments: { path: "a" } }]));
  sm.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "read", isError: false,
    content: [{ type: "text", text: "result" }], timestamp: 4 });
  sm.appendCustomEntry("example", { retained: true });
  sm.appendCustomMessageEntry("note", "from extension", true);
  const checkpoint = sm.appendCompaction("latest summary", kept, 12000, { readFiles: ["a"] });
  sm.appendMessage(user("not this branch"));
  sm.appendLabelChange(kept, "important");
  sm.branch(checkpoint);
  sm.appendContextEdit?.(kept, { content: "inspect a" });
  sm.appendModelChange("test", "next");
  sm.appendMessage(user("after"));
  const before = readFileSync(sm.getSessionFile());
  const next = reopen(sm);
  assert.deepEqual(next.buildSessionContext().messages, sm.buildSessionContext().messages);
  assert.deepEqual(next.buildSessionContext(), sm.buildSessionContext());
  assert.equal(next.getHeader().parentSession, sm.getSessionFile());
  assert.equal(next.getSessionName(), "Botsun Builder");
  assert.equal(next.getLabel(kept), "important");
  assert.equal(next.getEntry(checkpoint).firstKeptEntryId, kept);
  assert.deepEqual(next.getBranch().filter(e => e.type === "custom").map(e => e.customType), ["session-icon", "example"]);
  assert.equal(next.getEntry(initial), undefined);
  assert.ok(statSync(next.getSessionFile()).size < before.length);
  assert.deepEqual(readFileSync(sm.getSessionFile()), before);
  assert.notEqual(next.getSessionId(), sm.getSessionId());
  assert.equal(continuityId(reopen(next)), sm.getSessionId());
});

test("verification accepts undefined optional fields in live tool calls and results", t => {
  const sm = fixture(t);
  const kept = sm.appendMessage(user("list files"));
  sm.appendMessage({ ...assistant([{ type: "toolCall", id: "call", name: "ls", arguments: {} }]), errorMessage: undefined });
  sm.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "ls", isError: false,
    content: [{ type: "text", text: "a" }], details: undefined, timestamp: 3 });
  sm.appendCompaction("summary", kept, 200);
  assert.deepEqual(reopen(sm).buildSessionContext(), JSON.parse(JSON.stringify(sm.buildSessionContext())));
});

test("continuity requires a complete, matching and acyclic parent chain", t => {
  const sm = fixture(t);
  sm.appendCompaction("summary", sm.appendMessage(user("keep")), 200);
  const parent = reopen(sm);
  const child = reopen(parent);
  const root = sm.getSessionId();
  assert.equal(continuityId(child), root);
  const rewrite = changes => writeFileSync(parent.getSessionFile(), JSON.stringify({ ...parent.getHeader(), ...changes }) + "\n");
  rewrite({ freshRoot: "unrelated" });
  assert.equal(continuityId(child), child.getSessionId());
  rewrite({ parentSession: child.getSessionFile() });
  assert.equal(continuityId(child), child.getSessionId());
  rewrite({});
  rmSync(sm.getSessionFile());
  assert.equal(continuityId(child), child.getSessionId());
  assert.equal(continuityId(parent), parent.getSessionId());
});

test("an older compaction can be the kept boundary", t => {
  const sm = fixture(t);
  const a = sm.appendMessage(user("a"));
  const c1 = sm.appendCompaction("s1", a, 100);
  sm.appendMessage(user("b"));
  sm.appendCompaction("s2", c1, 200);
  sm.appendMessage(user("c"));
  const next = reopen(sm);
  assert.deepEqual(next.buildSessionContext(), sm.buildSessionContext());
  assert.ok(next.getEntry(c1));
});

test("keeps a branch summary but not a bookmark on a discarded assistant", t => {
  const sm = fixture(t);
  const old = sm.appendMessage(assistant([]));
  const kept = sm.appendMessage(user("keep"));
  sm.branchWithSummary(kept, "side branch");
  sm.appendLabelChange(old, "discard");
  sm.appendCompaction("summary", kept, 200);
  const next = reopen(sm);
  assert.deepEqual(next.buildSessionContext(), sm.buildSessionContext());
  assert.ok(next.getBranch().some(e => e.type === "branch_summary"));
  assert.equal(next.getLabel(old), undefined);
});

test("a staging failure exposes no jsonl and leaves no temporary file", t => {
  const sm = fixture(t);
  sm.appendCompaction("summary", sm.appendMessage(user("keep")), 200);
  const files = () => readdirSync(sm.getSessionDir());
  const before = files();
  sm.getSessionName = () => {
    assert.deepEqual(files().filter(f => f.endsWith(".jsonl")), before);
    assert.ok(files().some(f => f.endsWith(".tmp")));
    throw new Error("staging failed");
  };
  assert.throws(() => prepareFresh(sm), /staging failed/);
  assert.deepEqual(files(), before);
});

test("verification mismatch never publishes a jsonl and removes the staged file", async t => {
  const sm = fixture(t);
  sm.appendCompaction("summary", sm.appendMessage(user("keep")), 200);
  const before = readdirSync(sm.getSessionDir());
  let file, notice, visible;
  t.mock.method(SessionManager, "open", path => {
    file = path;
    visible = readdirSync(sm.getSessionDir()).filter(f => f.endsWith(".jsonl"));
    assert.ok(existsSync(file));
    return { buildSessionContext: () => ({ ...sm.buildSessionContext(), thinkingLevel: "corrupt" }) };
  });
  await command()({ sessionManager: sm, async waitForIdle() {}, switchSession: assert.fail,
    ui: { notify(text) { notice = text; } } });
  assert.match(notice, /context verification failed/);
  assert.deepEqual(visible, before);
  assert.match(file, /\.tmp$/);
  assert.deepEqual(readdirSync(sm.getSessionDir()), before);
});

test("no summary refuses; retain-none preserves the last assistant's model and name", t => {
  const sm = fixture(t);
  sm.appendSessionInfo("Saved");
  sm.appendMessage(user("old"));
  sm.appendMessage(assistant([]));
  assert.throws(() => prepareFresh(sm), /\/compact/);
  const id = sm.appendCompaction("summary only", null, 100);
  if (sm.getEntry(id).firstKeptEntryId !== id) return; // older pi lacks retain-none
  const next = reopen(sm);
  assert.deepEqual(next.buildSessionContext(), sm.buildSessionContext());
  assert.equal(next.getSessionName(), "Saved");
});

function command(emit = () => {}, on = () => {}) {
  let handler;
  fresh({ registerCommand(name, options) { assert.equal(name, "fresh"); handler = options.handler; }, events: { emit }, on });
  return ctx => handler("", ctx);
}

test('fake PR watch is not a fresh blocker', async () => {
  let warning;
  const run = command((event, req) => {
    if (event === 'bg:list') req.reply([{ id: 'watch', name: 'Pull request #212', meta: { kind: 'watch' } }]);
    if (event === 'fresh:check') req.block('other work');
  });
  await run({ sessionManager: { getSessionId: () => 'made-up' }, async waitForIdle() {}, ui: { notify(text) { warning = text; } } });
  assert.equal(warning, '/fresh blocked:\nother work');
});

test("idle check precedes refusal for jobs, subagents, timers and live extension state", async () => {
  let idle = false, warning;
  const run = command((event, req) => {
    assert.ok(idle);
    if (event === "bg:list") {
      assert.ok(req.includeQuiet);
      req.reply([{ id: 1, name: "worker" }, { id: 2, name: "subagent" }, { id: 3, name: "finished", endedAt: 2 }]);
    }
    if (event === "scheduler:list") req.reply([{ id: "xyz", name: "check" }]);
    if (event === "fresh:check") req.block("active goal");
  });
  const child = trackChild({ kind: "pi", agent: "test", title: "reviewer", task: "review", sessionId: "fixture" });
  try {
    await run({ sessionManager: { getSessionId: () => "fixture" },
      async waitForIdle() { idle = true; }, ui: { notify(text) { warning = text; } } });
  } finally {
    child.finish("done");
  }
  for (const term of ["worker", "subagent", "reviewer", "/loop cancel xyz", "active goal"]) assert.ok(warning.includes(term));
  assert.ok(!warning.includes("finished"));
});

test("a rebind failure after teardown keeps the replacement before withSession runs", async t => {
  const sm = fixture(t);
  sm.appendCompaction("summary", sm.appendMessage(user("keep")), 200);
  let file, shutdown;
  const run = command(undefined, (event, handler) => {
    if (event === "session_shutdown") shutdown = handler;
  });
  await assert.rejects(run({ sessionManager: sm, async waitForIdle() {},
    async switchSession(path) {
      file = path;
      await shutdown?.({ type: "session_shutdown", reason: "resume", targetSessionFile: path });
      throw new Error("rebind failed");
    } }), /rebind failed/);
  assert.ok(existsSync(file));
  assert.equal(SessionManager.open(file, sm.getSessionDir()).getHeader().parentSession, sm.getSessionFile());
});

test("switch errors only remove a session before handoff", async t => {
  const sm = fixture(t);
  sm.appendCompaction("summary", sm.appendMessage(user("keep")), 200);
  for (const switched of [false, true]) {
    let file;
    await assert.rejects(command()({ sessionManager: sm, async waitForIdle() {},
      async switchSession(path, options) {
        file = path;
        if (switched) await options.withSession({
          sessionManager: SessionManager.open(path, sm.getSessionDir()), ui: { notify() {} },
        });
        throw new Error("switch failed");
      } }), /switch failed/);
    assert.equal(existsSync(file), switched);
  }
});

test("cancellation cleans up; success uses only the replacement context and copies drafts", async t => {
  const sm = fixture(t);
  const id = sm.appendMessage(user("keep"));
  sm.appendCompaction("summary", id, 200);
  process.env.PI_CODING_AGENT_DIR = sm.getSessionDir();
  t.after(() => { delete process.env.PI_CODING_AGENT_DIR; });
  pushStash(sm.getSessionId(), "draft");
  const run = command();
  const ctx = { sessionManager: sm, async waitForIdle() {} };
  let file, notice;
  await run({ ...ctx, async switchSession(path) { file = path; return { cancelled: true }; } });
  assert.ok(!existsSync(file));
  await run({ ...ctx, async switchSession(path, options) {
    const next = SessionManager.open(path, sm.getSessionDir());
    await options.withSession({ sessionManager: next, ui: { notify(text) { notice = text; } } });
    assert.equal(stashStack(next.getSessionId())[0].text, "draft");
    assert.equal(stashStack(sm.getSessionId()).length, 0, "moved, so it can only be taken once");
    return { cancelled: false };
  } });
  assert.match(notice, /bytes, 2 entries -> .* bytes, 2 entries/);
});
