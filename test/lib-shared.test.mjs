/**
 * lib/agent-dir.ts, lib/fs-util.ts, lib/text.ts: the helpers extensions used to keep
 * their own copies of.
 */

import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const { agentDir } = await import("../lib/agent-dir.ts");
const { pidAlive, writeAtomic } = await import("../lib/fs-util.ts");
const { oneLine, sanitize, textOf } = await import("../lib/text.ts");

const scratch = mkdtempSync(path.join(tmpdir(), "lib-shared-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("agentDir: the env var, ~ expanded, an empty one unset", () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = "/x/agent";
		assert.equal(agentDir(), "/x/agent");
		process.env.PI_CODING_AGENT_DIR = "~/alt";
		assert.equal(agentDir(), path.join(homedir(), "alt"));
		process.env.PI_CODING_AGENT_DIR = "";
		assert.equal(agentDir(), path.join(homedir(), ".pi", "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
		assert.equal(agentDir(), path.join(homedir(), ".pi", "agent"));
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
});

test("writeAtomic: makes the folder, mode 600, replaces whole, leaves no temp file", () => {
	const file = path.join(scratch, "a", "b", "f.json");
	writeAtomic(file, "one");
	writeAtomic(file, Buffer.from("two"));
	assert.equal(readFileSync(file, "utf8"), "two");
	assert.equal(lstatSync(file).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(path.dirname(file)), ["f.json"]);
	writeAtomic(path.join(scratch, "a", "g"), "x", { mode: 0o644 });
	assert.equal(lstatSync(path.join(scratch, "a", "g")).mode & 0o777, 0o644 & ~process.umask());
});

test("writeAtomic: a failure throws and cleans up its temp file", () => {
	const dir = path.join(scratch, "fail");
	writeAtomic(path.join(dir, "keep"), "k");
	// The target is a directory, so the rename fails after the temp file was written.
	const target = path.join(dir, "sub");
	writeAtomic(path.join(target, "inner"), "i");
	assert.throws(() => writeAtomic(target, "x"));
	assert.deepEqual(readdirSync(dir).sort(), ["keep", "sub"]);
	// A symlink at the target is replaced, never written through.
	const outside = path.join(scratch, "outside");
	writeFileSync(outside, "safe");
	const link = path.join(dir, "link");
	symlinkSync(outside, link);
	writeAtomic(link, "new");
	assert.equal(readFileSync(outside, "utf8"), "safe");
	assert.equal(readFileSync(link, "utf8"), "new");
});

test("pidAlive: this process yes; bad pids no", () => {
	assert.equal(pidAlive(process.pid), true);
	for (const pid of [0, -1, 1.5, Number.NaN]) assert.equal(pidAlive(pid), false, String(pid));
	assert.equal(pidAlive(2 ** 22 + 12345), false);
});

test("textOf: strings as is, text parts joined, the rest skipped", () => {
	assert.equal(textOf(" s "), " s ");
	assert.equal(textOf(undefined), "");
	const parts = [{ type: "text", text: "a" }, { type: "thinking", thinking: "no" }, { type: "image" }, { type: "text", text: "b" }, null];
	assert.equal(textOf(parts), "a\nb");
	assert.equal(textOf(parts, ""), "ab");
});

test("sanitize: invisible marks are dropped, controls are spacing", () => {
	assert.equal(sanitize("👨\u200D💻"), "👨💻", "no space put inside the joined emoji");
	assert.equal(sanitize("a\u202Eb"), "ab", "a bidi override is deleted");
	assert.equal(sanitize("a\u0007b"), "a b", "a control becomes a space");
	assert.equal(sanitize("a\tb"), "a b");
	assert.equal(sanitize("one\r\ntwo"), "one\ntwo", "a CRLF stays one line break");
});

test("oneLine: whitespace collapsed, cut with the ellipsis counted", () => {
	assert.equal(oneLine("  a\n\tb  ", 10), "a b");
	assert.equal(oneLine("abcdef", 4), "abc…");
	assert.equal(oneLine(null, 5), "");
	assert.equal(oneLine(42, 5), "42");
});
