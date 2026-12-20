import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { active, begin, changeSession, detach, drive, finish, gate, mutate, pause, pick, queueStore } from "../extensions/opt-in/botsun-owner/queue.ts";

function setup() {
	const store = queueStore("source");
	const q = active(store);
	const request = (fields) => ({ epoch: q.epoch, expected: q.revision, op_id: randomUUID(), attempt_id: randomUUID(), ...fields });
	const enqueue = (text) => request({ op: "enqueue", item_id: randomUUID(), text });
	const send = (m) => mutate(store, 7, m, true);
	const add = (text) => assert.equal(send(enqueue(text)).status, 200);
	return { store, q, request, enqueue, send, add };
}

test("a retry with a new attempt returns its receipt before CAS; changed intent refuses", () => {
	const { send, enqueue, q } = setup();
	const m = enqueue("once");
	const first = send(m);
	assert.equal(first.status, 200);
	assert.equal(send({ ...m, attempt_id: randomUUID() }).receipt, first.receipt);
	assert.equal(send({ ...m, text: "twice" }).status, 409);
	assert.equal(q.items.length, 1);
});

test("queue at 32 includes the busy head and refuses the next item", () => {
	const { store, q, add, send, enqueue } = setup();
	add("claimed");
	const first = gate(store, true);
	for (let n = 1; n < 32; n++) add(`waiting ${n}`);
	assert.equal(send(enqueue("overflow")).status, 413);
	assert.equal(q.items.length, 32);
	assert.equal(q.items[0], first.item);
	assert.equal(q.items[0].state, "claimed");
});

test("a queue edit cannot grow past 128 KiB of UTF-8", () => {
	const { q, add, send, request } = setup();
	for (let n = 0; n < 4; n++) add("é".repeat(16384));
	const first = q.items[0];
	assert.equal(send(request({op:"edit",item_id:first.id,text:first.text + "x",expected:1})).status, 413);
	assert.equal(first.version, 1);
	assert.equal(first.text.length, 16384);
});

test("queued switch preserves the pin until the target removes it", async () => {
	const { store, q, add, send, enqueue } = setup();
	add("/new");
	const m = { ...enqueue("photo"), uploads: [{uid:"a".repeat(32), class:"image", name:"image.jpg", mime:"image/jpeg", bytes:3, sha256:"b".repeat(64)}] };
	assert.equal(send(m).status, 200);
	const t = begin(store, gate(store,true), "new", Date.now()+10000);
	detach(t); t.started = t.proof = "next";
	drive(store,t,()=>{}); t.record("ok"); await Promise.resolve();
	assert.equal(q.items.length, 0);
	assert.equal(active(store).items[0].pin,m.op_id);
	assert.equal([...store.dispositions.values()][0].action,"carry");
	const result=mutate(store, 8, {op:"remove",epoch:active(store).epoch,expected:1,item_id:m.item_id,op_id:randomUUID(),attempt_id:randomUUID()},true);
	assert.equal(result.status,200);
	assert.deepEqual([...store.dispositions.values()],[{action:"discard",item:m.item_id,pin:m.op_id,device:7}]);
});

test("the gate claims one FIFO head, refuses a concurrent edit and never replays a completion", () => {
	const { store, add, q, request, send } = setup();
	add("one"); add("two");
	assert.equal(gate(store, false), undefined);
	const first = gate(store, true);
	assert.equal(first.item.text, "one");
	assert.equal(gate(store, true), undefined);
	assert.equal(send(request({ op: "edit", item_id: first.item.id, text: "oops", expected: 1 })).status, 409);
	assert.equal(finish(store, first, "sent"), true);
	assert.equal(finish(store, first, "sent"), false);
	assert.equal(q.items[0].text, "two");
});

test("a blocked attachment stays blocked across edits until removed", () => {
	const { store, add, request, send } = setup();
	add("one"); add("two");
	const claim = gate(store, true);
	finish(store, claim, "blocked");
	const item_id = claim.item.id;
	assert.equal(send(request({ op: "edit", text: "edited", item_id, expected: 1 })).status, 200);
	assert.equal(send(request({ op: "resume" })).status, 409);
	assert.equal(send(request({ op: "remove", item_id, expected: 2 })).status, 200);
	assert.equal(send(request({ op: "resume" })).status, 200);
	assert.equal(gate(store, true).item.text, "two");
});

test("send now cannot jump a session command or deliver the command itself", () => {
	const { add, q, request, send } = setup();
	add("one"); add("/new"); add("two"); pause(q);
	const now = (i) => send(request({ op: "send_now", item_id: q.items[i].id, expected: 1 }));
	assert.equal(now(1).status, 409);
	assert.equal(now(2).status, 409);
	assert.equal(now(0).claim.item.text, "one");
	assert.equal(q.paused, true);
});

test("external switch recovers only waiting items once and fences an old claim", () => {
	const { store, add } = setup();
	add("claimed"); add("recover");
	const claim = gate(store, true);
	assert.deepEqual(changeSession(store, "target").map((i) => i.text), ["recover"]);
	assert.equal(finish(store, claim, "failed"), false);
	assert.deepEqual(changeSession(store, "source"), []);
	assert.deepEqual(active(store).items, []);
});

function switching(deadline = Date.now() + 10000) {
	const h = setup();
	h.add("/new"); h.add("tail");
	const t = begin(h.store, gate(h.store, true), "new", deadline);
	const notifications = [];
	const bind = () => drive(h.store, t, (items) => notifications.push(items.map((i) => i.text)));
	bind();
	return { ...h, t, notifications, bind };
}

for (const before of [true, false]) test(`proved move with outcome ${before ? "before" : "after"} session_start carries the exact tail once`, async () => {
	const { store, q, t, bind, notifications } = switching();
	const tail = q.items[1];
	detach(t);
	t.proof = "target";
	if (before) t.record("ok");
	await Promise.resolve();
	assert.deepEqual(notifications, []);
	t.started = "target";
	bind();
	if (!before) t.record("ok");
	await Promise.resolve();
	assert.deepEqual(notifications, [[]]);
	assert.equal(active(store).session, "target");
	assert.equal(active(store).items[0], tail);
	assert.notEqual(active(store).epoch, q.epoch);
	assert.equal(q.items.length, 0);
	assert.equal(store.receipts.size, 2);
});

test("a stale instance timer cannot expire a rebound transition", async context => {
	const callbacks = [];
	context.mock.method(globalThis, "setTimeout", fn => { callbacks.push(fn); return undefined; });
	const { t, bind, store, notifications } = switching();
	detach(t); t.started = t.proof = "target"; bind();
	callbacks[0]();
	assert.equal(store.transition, t);
	assert.deepEqual(notifications, []);
	t.record("ok"); await Promise.resolve();
	assert.equal(active(store).session, "target");
});

test("picker expires at sixty seconds and a late target cannot win", async context => {
	let fire, answer, signal, delay;
	context.mock.method(globalThis, "setTimeout", (fn, ms) => { fire = fn; delay = ms; });
	const pending = pick(s => { signal = s; return new Promise(resolve => { answer = resolve; }); });
	assert.equal(delay, 60000);
	fire(); answer("late");
	assert.equal(await pending, "");
	assert.equal(signal.aborted, true);
});

for (const op of ["enqueue", "edit", "remove", "send_now", "resume"]) test(`frozen transition refuses ${op} without changing receipts`, async () => {
	const { t, q, request, store, send, enqueue } = switching();
	pause(q);
	const revision = q.revision;
	if (op === "send_now") {
		const accepted = [...store.receipts.values()][1];
		assert.equal(send({epoch:q.epoch,op:"enqueue",op_id:accepted.op_id,item_id:accepted.item_id,attempt_id:randomUUID(),text:"tail",expected:1}).status,409);
	}
	const m = op === "enqueue" ? enqueue("late") : op === "resume" ? request({op}) : request({op, item_id:q.items[1].id, expected:1, text:op === "edit" ? "late" : undefined});
	assert.equal(send(m).status, 409);
	assert.equal(q.revision, revision);
	assert.equal(store.receipts.size, 2);
	assert.equal(gate(store, true), undefined);
	t.record("cancelled"); await Promise.resolve();
});

test("resume unpauses during a claim but does not start another", () => {
	const { q, add, request, send, store } = setup();
	add("one"); add("two");
	const first = gate(store, true);
	pause(q);
	assert.equal(send(request({op:"resume"})).status, 200);
	assert.equal(q.paused, false);
	assert.equal(gate(store, true), undefined);
	finish(store, first, "sent");
	assert.equal(gate(store, true).item.text, "two");
});

test("an unknown schema never adopts, mutates or drains waiting items", () => {
	const { q, add, enqueue, send, store } = setup();
	add("one"); store.schema = 2;
	assert.equal(gate(store, true), undefined);
	assert.equal(send(enqueue("two")).status, 409);
	assert.equal(q.items.length, 1);
	assert.equal(q.items[0].state, "waiting");
});

test("no shutdown and cancelled restores the paused command", async () => {
	const { t, q, store } = switching();
	t.record("cancelled");
	await Promise.resolve();
	assert.equal(store.transition, undefined);
	assert.equal(q.paused, true);
	assert.equal(q.items[0].state, "waiting");
	assert.equal(q.items[0].text, "/new");
});

test("a competing switch is not proof even on successful settlement", async () => {
	const { t, bind, store, notifications } = switching();
	detach(t);
	t.started = "other";
	t.proof = "target";
	bind();
	t.record("ok");
	await Promise.resolve();
	assert.deepEqual(notifications, [["tail"]]);
	assert.equal(active(store).session, "other");
	assert.deepEqual(active(store).items, []);
});

test("an expired transition is terminal, and send now waits for actual settlement", async () => {
	const { t, q, request, send, notifications } = switching(Date.now() - 1);
	assert.equal(q.uncertain, t.claim.item.id);
	assert.equal(q.items[0].text, "tail");
	assert.equal(q.paused, true);
	const now = request({ op: "send_now", item_id: q.items[0].id, expected: 1 });
	assert.equal(send(now).status, 409);
	t.record("ok");
	await Promise.resolve();
	assert.equal(send(now).status, 200);
	assert.deepEqual(notifications, [[]]);
});
