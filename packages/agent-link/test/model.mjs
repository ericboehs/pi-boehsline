import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const home = mkdtempSync("/tmp/al-model-");
process.env.HOME = home;
const { ModelControl, parseModel } = await import("../model.ts");
const { bindSocket, registerPeer, sendFrame } = await import("../claude-protocol.ts");
const servers = [];
let pid = 970000;
async function peer(name, parent, mode = "json", old = false) {
  const sock = `${home}/${++pid}.sock`;
  const state = { name, sock, identity: `${pid}:session`, parent: parent?.name, parentId: parent?.identity,
    running: true, model: "old", thinking: "off", frames: [],
    ctx: { mode, modelRegistry: {
      getAvailable: () => ["new", "later", "expired", "denied", "ended", "duplicate", "duplicate"].map((id) => ({ provider: "p", id })),
    } },
  };
  const control = new ModelControl({
    async setModel(m) {
      if (m.id === "expired") throw new Error("login failed");
      if (m.id === "denied") return false;
      state.model = m.id;
      return true;
    },
    setThinkingLevel: (level) => state.thinking = level, getThinkingLevel: () => state.thinking,
  }, () => state);
  servers.push(await bindSocket(sock, (frame) => {
    state.frames.push(frame);
    if (!old && !state.hold?.(frame)) void control.receive(frame);
  }));
  await registerPeer({ pid, sessionId: "session", sockPath: sock, name, cwd: home, subagent: !!parent,
    parent: parent?.name, parentId: old ? undefined : parent?.identity });
  return { ...state, state, control, turn: () => control.turn(state.ctx) };
}
async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10); }
  assert.fail("no frame");
}

test.after(() => { for (const s of servers) s.close(); rmSync(home, { recursive: true, force: true }); });

test("only exact provider/id and known levels", () => {
  for (const bad of [null, "id", "p/", "p/id:fast", "p/id:high:low", "p/id other", "p/" + "x".repeat(256)]) assert.equal(parseModel(bad), undefined);
  assert.deepEqual(parseModel("p/vendor/id:high"), { provider: "p", id: "vendor/id", thinking: "high" });
});

test("bulk selects only this session's children, even with duplicate parent names; no mid-call mutation", async () => {
  const parent = await peer("Boss"), other = await peer("Boss");
  const a = await peer("A", parent), b = await peer("B", parent), c = await peer("C", other);
  const result = parent.control.targets("*children", "p/new:high");
  await until(() => parent.frames.filter((f) => f.status === "queued").length === 2);
  assert.equal(a.state.model, "old");
  assert.equal(b.state.thinking, "off");
  assert.equal(c.frames.length, 0);
  assert.match((await parent.control.targets("A", "p/later")).text, /pending/);
  await Promise.all([a.turn(), b.turn(), c.turn()]);
  assert.equal((await result).isError, false);
  assert.deepEqual([a.state.model, b.state.thinking, c.state.model], ["new", "high", "old"]);
  assert.equal((await parent.control.targets("C", "p/new")).isError, true);
});

test("two quick switches to one child: one challenge, the other refused as pending", async () => {
  const parent = await peer("Quick"), child = await peer("G", parent);
  parent.state.hold = () => true;
  const frame = (id) => ({ type: "control", action: "model", req_id: id, model: "p/new", from: `uds:${parent.sock}` });
  await Promise.all([child.control.receive(frame("one")), child.control.receive(frame("two"))]);
  await until(() => parent.frames.length === 2);
  assert.deepEqual(parent.frames.map((f) => f.action).sort(), ["model_challenge", "model_result"]);
  assert.equal(parent.frames.find((f) => f.action === "model_result").reason, "a switch is pending");
});

test("a namesake, forged from, wrong nonce, and interactive target cannot switch models", async () => {
  const parent = await peer("Same"), other = await peer("Same");
  const child = await peer("D", parent), tui = await peer("Human", parent, "tui");
  const frame = { type: "control", action: "model", req_id: "fake", model: "p/new", from: `uds:${other.sock}` };
  await sendFrame(child.sock, frame);
  await until(() => other.frames.length);
  assert.equal(other.frames[0].status, "refused");
  frame.from = `uds:${parent.sock}`;
  await sendFrame(child.sock, frame);
  await until(() => parent.frames.length);
  assert.equal(parent.frames[0].action, "model_challenge");
  await sendFrame(child.sock, { ...frame, action: "model_confirm", nonce: "wrong" });
  await sendFrame(tui.sock, frame);
  await until(() => child.frames.length === 3 && tui.frames.length);
  await sleep(50);
  await child.turn();
  await tui.turn();
  assert.deepEqual([child.state.model, tui.state.model, parent.frames.length], ["old", "old", 1]);
});

test("unknown, missing login, rejected selection and ended run leave model and thinking unchanged", async () => {
  const parent = await peer("Boss2"), child = await peer("E", parent);
  for (const name of ["unknown", "unconfigured", "duplicate", "expired", "denied", "ended"]) {
    parent.frames.length = 0;
    const answer = parent.control.targets("E", `p/${name}:high`);
    if (!["unknown", "unconfigured", "duplicate"].includes(name)) {
      await until(() => parent.frames.some((f) => f.status === "queued"));
      if (name === "ended") await child.control.settled();
      await child.turn();
    }
    assert.equal((await answer).isError, true);
    assert.deepEqual([child.state.model, child.state.thinking], ["old", "off"]);
  }
});

for (const delay of ["confirmation", "acknowledgement"]) {
  test(`delayed ${delay} leaves a sent switch unconfirmed, never refused`, async (t) => {
    const parent = await peer(`Parent-${delay}`), child = await peer(`Child-${delay}`, parent);
    const receiver = delay === "confirmation" ? child : parent;
    receiver.state.hold = (f) => f.action === "model_confirm" || f.status === "queued";
    // Advance only the parent's timer, not the child's later challenge expiration (Date.now).
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const result = parent.control.targets(child.name, "p/new");
    await until(() => receiver.frames.some(receiver.state.hold));
    t.mock.timers.tick(3000);
    assert.deepEqual(await result, { isError: false, text: `${child.name}: sent, not confirmed: check the list` });
    await receiver.control.receive(receiver.frames.find(receiver.state.hold));
    await child.turn();
    assert.equal(child.state.model, "new");
  });
}

test("replacing the session at the same live parent socket discards a queued switch", async () => {
  const parent = await peer("Before"), child = await peer("After", parent);
  const result = parent.control.targets(child.name, "p/new:high");
  await until(() => parent.frames.some((f) => f.status === "queued"));
  await registerPeer({ pid: Number(parent.identity.split(":")[0]), sessionId: "replacement", sockPath: parent.sock, name: parent.name, cwd: home });
  await child.turn();
  assert.deepEqual([child.state.model, child.state.thinking], ["old", "off"]);
  assert.match((await result).text, /sent, not confirmed/);
});

test("a pre-model session answers nothing; bounded plain refusal", { timeout: 5000 }, async () => {
  const parent = await peer("Older");
  await peer("F", parent, "json", true);
  assert.deepEqual(await parent.control.targets("F", "p/new"), { isError: true, text: "F: refused: that session is too old for this" });
});
