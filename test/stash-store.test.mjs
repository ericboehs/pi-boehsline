import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pi-stash-store-"));
const dir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(root, { recursive: true, force: true }));

const { moveStash, pushStash, stashChanged, stashStack, takeOwn, takeStash } = await import("../lib/stash-store.ts");

const stacks = () => globalThis.__piMessageStash;
/** What a crash leaves: nothing in memory, only the disk. */
const crash = () => {
	delete globalThis.__piMessageStash;
	delete globalThis.__piMessageStashTaken;
};
const texts = (id) => stashStack(id).map((e) => e.text);

test("an emptied stack's session entry is deleted, not kept forever", () => {
	const a = pushStash("store-a", "one");
	assert.ok(stacks().has("store-a"));
	assert.equal(takeStash("store-a", a.id)?.text, "one");
	assert.equal(stacks().has("store-a"), false, "take of the last entry drops the session");

	// The stash extension mutates the live stack, then calls stashChanged.
	stashStack("store-b").push({ id: "x", text: "draft", ts: 0 });
	stashChanged("store-b");
	assert.ok(stacks().has("store-b"));
	stashStack("store-b").length = 0;
	stashChanged("store-b");
	assert.equal(stacks().has("store-b"), false);
	assert.deepEqual(texts("store-b"), [], "nor does the disk bring it back");
});

test("taking from an unknown session creates nothing", () => {
	assert.equal(takeStash("store-never", "nope"), null);
	assert.equal((stacks()?.get("store-never") ?? []).length, 0);
	assert.ok(!existsSync(join(dir, "stash", "store-never.json")));
});

test("read-only lookups across many sessions don't pile up empty entries", () => {
	for (let i = 0; i < 50; i++) stashStack(`store-read-${i}`);
	const empty = [...stacks()].filter(([id, s]) => id.startsWith("store-read-") && s.length === 0);
	assert.equal(empty.length, 1, "only the session looked up last");
	// A session with drafts is never swept.
	pushStash("store-keep", "keep me");
	stashStack("store-other");
	assert.deepEqual(stacks().get("store-keep").map((e) => e.text), ["keep me"]);
});

test("a crash keeps the stash, in a file only its owner reads", () => {
	pushStash("store-crash", "typed in the terminal", "terminal");
	pushStash("store-crash", "typed on the phone", "device:7");
	crash();
	assert.deepEqual(stashStack("store-crash").map((e) => [e.text, e.from]), [
		["typed in the terminal", "terminal"], ["typed on the phone", "device:7"],
	]);
	const file = join(dir, "stash", "store-crash.json");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(join(dir, "stash")).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(join(dir, "stash")).filter((f) => f.endsWith(".tmp")), []);
});

test("a damaged file is set aside, not overwritten", () => {
	pushStash("store-bad", "one");
	const file = join(dir, "stash", "store-bad.json");
	writeFileSync(file, '{"entries":[{"id"');
	crash();
	assert.deepEqual(texts("store-bad"), []);
	pushStash("store-bad", "two");
	assert.equal(readFileSync(`${file}.bad`, "utf8"), '{"entries":[{"id"');
	assert.deepEqual(texts("store-bad"), ["two"]);
});

test("a session id never leaves the stash folder", () => {
	pushStash("../../escape", "text");
	assert.ok(!existsSync(join(dir, "..", "escape.json")));
	crash();
	assert.deepEqual(texts("../../escape"), ["text"]);
});

test("the terminal takes back only what the terminal stashed", () => {
	const mine = pushStash("store-own", "terminal's", "terminal");
	pushStash("store-own", "phone's", "device:7");
	stashStack("store-own").push({ id: "old", text: "from before origins", ts: 0 });
	assert.equal(takeOwn("store-own", "terminal")?.id, mine.id);
	assert.equal(takeOwn("store-own", "terminal"), null);
	assert.deepEqual(texts("store-own"), ["phone's", "from before origins"]);
});

test("two devices take at once: one wins, and it can ask again", () => {
	const e = pushStash("store-race", "only once", "terminal");
	assert.equal(takeStash("store-race", e.id, "device:7")?.text, "only once");
	assert.equal(takeStash("store-race", e.id, "device:8"), null, "the other device");
	assert.equal(takeStash("store-race", e.id), null, "the terminal");
	assert.equal(takeStash("store-race", e.id, "device:7")?.text, "only once", "its answer was lost on the way");
	crash();
	assert.equal(takeStash("store-race", e.id, "device:7")?.text, "only once", "a crash later too");
	assert.deepEqual(texts("store-race"), [], "a receipt isn't a stash");
});

test("a receipt is forgotten after a week", () => {
	const e = pushStash("store-old", "long ago", "device:7");
	const day = 86_400_000;
	const now = Date.now();
	assert.ok(takeStash("store-old", e.id, "device:7", now));
	assert.ok(takeStash("store-old", e.id, "device:7", now + 6 * day));
	assert.equal(takeStash("store-old", e.id, "device:7", now + 8 * day), null);
});

test("a device's repeated push is one stash", () => {
	const a = pushStash("store-twice", "same", "device:7");
	assert.equal(pushStash("store-twice", "same", "device:7").id, a.id);
	assert.notEqual(pushStash("store-twice", "same", "device:8").id, a.id);
	assert.equal(stashStack("store-twice").length, 2);
});

test("moving a stash to another session keeps ids and origins, and leaves no copy", () => {
	const e = pushStash("store-from", "carried", "device:7");
	moveStash("store-from", "store-to");
	assert.deepEqual(texts("store-from"), []);
	crash();
	assert.deepEqual(texts("store-from"), []);
	assert.deepEqual(stashStack("store-to").map((x) => [x.id, x.from]), [[e.id, "device:7"]]);
});
