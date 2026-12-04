/**
 * botsun-owner/events.ts: it is copied into Botsun (pi-extension/botsun-core/events.ts), so it
 * imports only node: builtins and keeps its own copy of lib/text.ts's two classes; its body,
 * title and note caps count code points, as Botsun's Rust take_chars does.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const eventsPath = path.join(here, "../extensions/opt-in/botsun-owner/events.ts");
const events = await import(pathToFileURL(eventsPath).href);
const text = await import("../lib/text.ts");

const EMOJI = "\u{1F600}";
const event = (over = {}) => ({ id: 1, source: "github", title: "t", body: "b", action: "line", ...over });

test("events.ts imports only node: builtins and nothing outside its own directory", () => {
	const source = readFileSync(eventsPath, "utf8");
	const specs = [...source.matchAll(/^\s*(?:import|export)\b[^;\n]*?\bfrom\s+"([^"]+)"|^\s*import\s+"([^"]+)"/gm)]
		.map((m) => m[1] ?? m[2]);
	assert.ok(specs.length > 0, "it imports its one node: builtin");
	assert.equal(specs.includes("../../../lib/text.ts"), false, "lib/text.ts's classes are inlined, not imported");
	for (const spec of specs) {
		if (spec.startsWith(".")) {
			const resolved = path.resolve(path.dirname(eventsPath), spec);
			assert.equal(path.relative(path.dirname(eventsPath), resolved).startsWith(".."), false,
				`events.ts imports ${spec}, outside its own directory: Botsun's copy would break`);
		} else {
			assert.ok(spec.startsWith("node:"), `events.ts imports ${spec}, not a node: builtin: Botsun's copy would break`);
		}
	}
});

test("events.ts's two class strings are lib/text.ts's", () => {
	assert.equal(events.INVISIBLE, text.INVISIBLE, "INVISIBLE is the same class, so a mark is deleted in both");
	assert.equal(events.CONTROLS, text.CONTROLS, "CONTROLS is the same class, so a control is a space in both");
});

test("a CRLF in an event body is one line break, not a space then a line break", () => {
	const e = events.takeEvent(event({ body: "one\r\ntwo" }));
	assert.ok(e.content.includes("\none\ntwo\n"), "the CRLF stayed one line break");
	assert.equal(e.content.includes("one \ntwo"), false, "and no space was left behind");
});

test("body, title and note caps count code points, as Botsun's take_chars does", () => {
	// 8000 emoji are 16000 UTF-16 units but 8000 code points: the cap is on code points.
	assert.ok(events.takeEvent(event({ body: EMOJI.repeat(8000) })), "a body of 8000 code points fits");
	assert.equal(events.takeEvent(event({ body: EMOJI.repeat(8001) })), null, "8001 does not");
	assert.ok(events.takeEvent(event({ title: EMOJI.repeat(300) })), "a title of 300 code points fits");
	assert.equal(events.takeEvent(event({ title: EMOJI.repeat(301) })), null);
	assert.ok(events.takeEvent(event({ note: EMOJI.repeat(200) })), "a note of 200 code points fits");
	assert.equal(events.takeEvent(event({ note: EMOJI.repeat(201) })), null);
});

test("a note with an invisible mark is cleaned, not refused as if it were two lines", () => {
	const base = { match: { repo: "a/b" }, action: "line", lifetime: "session" };
	const sub = (note) => events.validateSubscribe({ ...base, note });
	assert.equal(sub(EMOJI.repeat(200)).note, EMOJI.repeat(200), "200 code points fit");
	assert.deepEqual(sub(EMOJI.repeat(201)), { error: "note must be one line of 1 to 200 characters" });
	assert.equal(sub("\uFEFFreview \u200D this").note, "review  this", "a BOM and a zero-width joiner are deleted, not refused");
	assert.deepEqual(sub("one\ntwo"), { error: "note must be one line of 1 to 200 characters" }, "a newline is still refused");
});
