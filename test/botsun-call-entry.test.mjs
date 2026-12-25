import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptCall } from "../extensions/opt-in/botsun-owner/calls.ts";

const id = "a".repeat(32);
const line = { v: 1, type: "call", session_id: "s", id, at: 1796385601000, secs: 372, note: "none" };
function harness() {
	const entries = [];
	const sink = { session: () => "s", entries: () => entries, append: (customType, data) => entries.push({ type: "custom", customType, data }) };
	return { entries, receive: (overrides = {}) => acceptCall({ ...line, ...overrides }, sink) };
}

test("call appends metadata only and acknowledges an exact retry", () => {
	const { entries, receive } = harness();
	const ack = { v: 1, type: "call_ack", id, kind: "call", ok: true };
	assert.deepEqual(receive(), ack);
	assert.deepEqual(receive(), ack);
	assert.deepEqual(entries, [{ type: "custom", customType: "botsun-call", data: { id, at: line.at, secs: 372, note: "none" } }]);
});

test("redial writes the new duration", () => {
	const { entries, receive } = harness();
	receive();
	receive({ secs: 400 });
	assert.deepEqual(entries.map(e => e.data.secs), [372, 400]);
});

for (const [name, change] of Object.entries({ extra: { text: "x" }, switched: { session_id: "other" }, path: { id: "../" }, fraction: { secs: 0.1 }, negative: { secs: -1 }, excessive: { secs: 604801 }, timestamp: { at: 1e20 }, note: { note: "sent" }, version: { v: 2 }, kind: { type: "call_note" } })) {
	test(`reject call: ${name}`, () => {
		const { entries, receive } = harness();
		assert.equal(receive(change), undefined);
		assert.deepEqual(entries, []);
	});
}
