import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = mkdtempSync(join(tmpdir(), "pi-stash-store-"));
const dir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(root, { recursive: true, force: true }));

const store = await import("../lib/stash-store.ts");
const { moveStash, pushStash, stashStack, takeOwn, takeStash } = store;

const child = fileURLToPath(new URL("./helpers/stash-child.mjs", import.meta.url));
const DAY = 86_400_000;
const fileOf = (id) => join(dir, "stash", `${id}.json`);
/** Another pi process makes these calls, now, and quits. */
const otherPi = (...calls) => JSON.parse(execFileSync(process.execPath, [child, "0", JSON.stringify(calls)], { encoding: "utf8" }));
/** The same, for several processes starting together. */
const together = (lists) => {
	const start = String(Date.now() + 700);
	return Promise.all(lists.map(async (calls) =>
		JSON.parse((await promisify(execFile)(process.execPath, [child, start, JSON.stringify(calls)])).stdout)));
};

const stacks = () => globalThis.__piMessageStash;
/** What a crash leaves: nothing in memory, only the disk. */
const crash = () => {
	delete globalThis.__piMessageStash;
	delete globalThis.__piMessageStashTaken;
};
const texts = (id) => stashStack(id).map((e) => e.text);

test("an emptied stack's session entry is deleted, not kept forever", () => {
	const a = pushStash("store-a", "one");
	assert.ok(existsSync(fileOf("store-a")));
	assert.equal(takeStash("store-a", a.id)?.text, "one");
	assert.equal(existsSync(fileOf("store-a")), false, "take of the last entry drops the session");
	assert.equal(stacks()?.has("store-a") ?? false, false);
	assert.deepEqual(texts("store-a"), [], "nor does the disk bring it back");
});

test("taking from an unknown session creates nothing", () => {
	assert.equal(takeStash("store-never", "nope"), null);
	assert.equal((stacks()?.get("store-never") ?? []).length, 0);
	assert.ok(!existsSync(join(dir, "stash", "store-never.json")));
});

test("read-only lookups across many sessions don't pile up empty entries", () => {
	for (let i = 0; i < 50; i++) stashStack(`store-read-${i}`);
	const empty = [...(stacks() ?? [])].filter(([id]) => id.startsWith("store-read-"));
	assert.equal(empty.length, 0);
	assert.deepEqual(readdirSync(dir, { recursive: true }).filter((f) => f.includes("store-read-")), []);
	pushStash("store-keep", "keep me");
	stashStack("store-other");
	assert.deepEqual(texts("store-keep"), ["keep me"]);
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
	pushStash("store-own", "from before origins");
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

const ROOM = 65_516;

test("large escaped take survives refusal", () => {
	const text = `  ${"\u0001".repeat(ROOM / 6)}  `;
	assert.ok(Buffer.byteLength(text) < ROOM);
	const e = pushStash("large", text, "terminal");
	const before = readFileSync(fileOf("large"), "utf8");
	assert.throws(() => takeStash("large", e.id, "device:7", Date.now(), ROOM),
		{ message: "Too long to bring to the phone. It's still in the stash on the computer." });
	assert.equal(readFileSync(fileOf("large"), "utf8"), before);
	assert.equal(takeStash("large", e.id)?.text, text);
});

test("a take of just the room works, one byte more doesn't", () => {
	const most = "x".repeat(ROOM - 2);
	const fits = pushStash("edge", most, "terminal");
	const over = pushStash("edge", `${most}x`, "terminal");
	assert.throws(() => takeStash("edge", over.id, "device:7", Date.now(), ROOM), /Too long to bring/);
	assert.equal(takeStash("edge", fits.id, "device:7", Date.now(), ROOM)?.text, most);
	assert.equal(takeStash("edge", fits.id, "device:7", Date.now(), ROOM)?.text, most);
	assert.deepEqual(texts("edge"), [`${most}x`]);
});

test("text a phone can't read stays in the stash", () => {
	const e = pushStash("broken", "half \ud83d", "terminal");
	assert.throws(() => takeStash("broken", e.id, "device:7", Date.now(), ROOM), /characters the phone can't read/);
	assert.deepEqual(texts("broken"), ["half \ud83d"]);
});

test("a receipt too long for the phone goes back in the stash", () => {
	const text = "x".repeat(ROOM);
	const e = pushStash("back", text, "terminal");
	assert.ok(takeStash("back", e.id, "device:7"));
	assert.equal(takeStash("back", e.id, "device:8", Date.now(), ROOM), null);
	assert.deepEqual(texts("back"), []);
	assert.throws(() => takeStash("back", e.id, "device:7", Date.now(), ROOM), /still in the stash/);
	assert.deepEqual(stashStack("back"), [e]);
});

test("a take that loses its lock removes nothing", () => {
	const e = pushStash("take-lock", "kept", "terminal");
	assert.match(otherPi(["slow-taking", "take-lock", e.id, "device:7"])[0], /busy/);
	rmSync(`${fileOf("take-lock")}.lock`, { force: true });
	assert.deepEqual(texts("take-lock"), ["kept"]);
});

test("a take on a full disk removes nothing", () => {
	const e = pushStash("take-full", "kept", "terminal");
	assert.equal(otherPi(["disk-full", "take-full", e.id, "device:7"])[0], "the stash couldn't be saved (ENOSPC)");
	assert.deepEqual(texts("take-full"), ["kept"]);
});

test("a pi that dies right after a take still has the text for that phone", () => {
	const e = pushStash("take-dies", "  kept  ", "terminal");
	const died = spawnSync(process.execPath, [child, "0", JSON.stringify([["crash-taken", "take-dies", e.id, "device:7"]])]);
	assert.equal(died.signal, "SIGKILL");
	assert.deepEqual(texts("take-dies"), []);
	assert.equal(takeStash("take-dies", e.id, "device:8", Date.now(), ROOM), null);
	assert.equal(takeStash("take-dies", e.id, "device:7", Date.now(), ROOM)?.text, "  kept  ");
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

test("two pis on one session: a change in one keeps what the other stashed", () => {
	const a = pushStash("two-pis", "a", "terminal");
	otherPi(["pushStash", "two-pis", "b", "terminal"]);
	assert.deepEqual(texts("two-pis"), ["a", "b"], "seen here");
	pushStash("two-pis", "c", "device:7");
	assert.equal(takeStash("two-pis", a.id)?.text, "a");
	assert.deepEqual(otherPi(["stashStack", "two-pis"])[0].map((e) => e.text), ["b", "c"], "and there");
});

test("two pis on one session: what the other took is gone here", () => {
	const e = pushStash("two-takes", "only once", "terminal");
	assert.equal(otherPi(["takeStash", "two-takes", e.id, "device:7"])[0].text, "only once");
	assert.equal(takeStash("two-takes", e.id, "device:8"), null);
	assert.equal(takeStash("two-takes", e.id), null);
	assert.equal(takeStash("two-takes", e.id, "device:7")?.text, "only once", "its own receipt, from either pi");
});

test("processes changing one stash at the same moment lose nothing, and one take wins", async () => {
	const prize = pushStash("race", "prize", "terminal");
	const names = ["p", "q", "r", "s"];
	const results = await together(names.map((p) => [
		["takeStash", "race", prize.id],
		...Array.from({ length: 15 }, (_, i) => ["pushStash", "race", `${p}${i}`, "terminal"]),
	]));
	assert.equal(results.filter(([take]) => take).length, 1, "one winner");
	assert.deepEqual(texts("race").sort(), names.flatMap((p) => Array.from({ length: 15 }, (_, i) => `${p}${i}`)).sort());
	assert.deepEqual(readdirSync(join(dir, "stash")).filter((f) => /\.(tmp|lock|break)$/.test(f)), []);
});

test("a pi that dies while saving blocks nobody and loses nothing already stashed", () => {
	pushStash("dies", "before", "terminal");
	const died = spawnSync(process.execPath, [child, "0", JSON.stringify([["crash-saving", "dies", "never answered", "terminal"]])]);
	assert.equal(died.signal, "SIGKILL");
	assert.ok(existsSync(`${fileOf("dies")}.lock`), "it held the lock");
	const started = Date.now();
	pushStash("dies", "after", "terminal");
	assert.ok(Date.now() - started < 1000);
	assert.deepEqual(texts("dies"), ["before", "after"]);
	assert.ok(!existsSync(`${fileOf("dies")}.lock`));
});

test("a lock held by a live process refuses clearly, and not for ever", () => {
	const e = pushStash("held", "kept", "terminal");
	const lock = `${fileOf("held")}.lock`;
	writeFileSync(lock, "someone alive");
	assert.throws(() => pushStash("held", "new", "terminal"), /busy/);
	assert.throws(() => takeStash("held", e.id), /busy/);
	assert.deepEqual(texts("held"), ["kept"]);
	assert.equal(readFileSync(lock, "utf8"), "someone alive", "a fresh lock isn't broken");
	const old = new Date(Date.now() - 60_000);
	utimesSync(lock, old, old);
	assert.equal(takeStash("held", e.id)?.text, "kept");
});

test("a slow pi that lost its lock is refused, and doesn't write over the other's stash", () => {
	pushStash("slow", "before", "terminal");
	assert.match(otherPi(["slow-saving", "slow", "mine", "terminal"])[0], /busy/);
	assert.deepEqual(texts("slow"), ["before", "theirs"]);
	assert.deepEqual(readdirSync(join(dir, "stash")).filter((f) => f.startsWith("slow.") && f !== "slow.json"), []);
});

test("a file damaged twice keeps both, and each is named", () => {
	pushStash("bad-twice", "makes the folder");
	for (const body of ['{"entries":[{"id":"first', '{"entries":[{"id":"second']) {
		writeFileSync(fileOf("bad-twice"), body);
		pushStash("bad-twice", "next");
	}
	assert.deepEqual(store.damagedStash("bad-twice").map((f) => readFileSync(f, "utf8")).sort(), [
		'{"entries":[{"id":"first', '{"entries":[{"id":"second',
	]);
	assert.deepEqual(store.damagedStash("bad"), [], "not another session's");
});

test("a stash that can't be saved is refused, not reported as stashed", () => {
	const e = pushStash("readonly", "kept", "terminal");
	chmodSync(join(dir, "stash"), 0o500);
	try {
		assert.throws(() => pushStash("readonly", "new", "device:7"), /couldn't be saved/);
		assert.throws(() => takeStash("readonly", e.id), /couldn't be saved/);
	} finally {
		chmodSync(join(dir, "stash"), 0o700);
	}
	assert.deepEqual(texts("readonly"), ["kept"]);
});

test("a file that can't be read isn't taken for an empty one", () => {
	pushStash("unreadable", "kept", "terminal");
	chmodSync(fileOf("unreadable"), 0);
	try {
		assert.throws(() => pushStash("unreadable", "new", "terminal"), /couldn't be saved/);
		assert.deepEqual(texts("unreadable"), []);
	} finally {
		chmodSync(fileOf("unreadable"), 0o600);
	}
	assert.deepEqual(texts("unreadable"), ["kept"]);
});

test("a stash over 256 KB is refused whole, never cut", () => {
	const most = "é".repeat(128 * 1024);
	pushStash("size", most, "device:7");
	assert.throws(() => pushStash("size", `${most}.`, "device:7"), /256 KB/);
	assert.deepEqual(texts("size").map((t) => t === most), [true]);
});

test("taken text leaves the disk after a week, whatever the session does; a stash never does", () => {
	const now = Date.now();
	const long = now - 400 * DAY;
	const write = (id, entries, taken) => writeFileSync(fileOf(id), JSON.stringify({ entries, taken }));
	const entry = (id, ts = long) => ({ id, text: `text-${id}`, ts });
	pushStash("sweep-new", "makes the folder");
	write("sweep-gone", [], [{ ...entry("x"), by: "device:7", at: now - 8 * DAY }]);
	write("sweep-mixed", [entry("kept")], [
		{ ...entry("y"), by: "device:7", at: now - 8 * DAY }, { ...entry("z"), by: "device:7", at: now - 6 * DAY },
	]);
	write("sweep-old", [entry("ancient")], []);
	const aged = (name, days, body = "leftover") => {
		writeFileSync(join(dir, "stash", name), body);
		const at = new Date(now - days * DAY);
		utimesSync(join(dir, "stash", name), at, at);
	};
	aged("sweep-a.json.1.ab.tmp", 1);
	const onlyTaken = '{"entries":[],"taken":[{"id"';
	aged("sweep-b.json.bad", 8, onlyTaken);
	aged("sweep-c.json.bad", 6, onlyTaken);
	aged("sweep-d.json.bad", 400, '{"entries":[{"id":"x","text":"untaken');
	aged("sweep-e.json.bad", 400);
	aged("sweep-f.json.bad", 8, "");
	const old = new Date(long);
	utimesSync(fileOf("sweep-old"), old, old);

	store.sweepStash(now);
	assert.ok(!existsSync(fileOf("sweep-gone")));
	const mixed = readFileSync(fileOf("sweep-mixed"), "utf8");
	assert.ok(!mixed.includes("text-y"));
	assert.ok(mixed.includes("text-z") && mixed.includes("text-kept"));
	assert.deepEqual(texts("sweep-old"), ["text-ancient"]);
	const left = readdirSync(join(dir, "stash")).filter((f) => /^sweep-[a-f]\./.test(f)).sort();
	assert.deepEqual(left, ["sweep-c.json.bad", "sweep-d.json.bad", "sweep-e.json.bad"], "a damaged file that may hold a stash stays");
});

test("any change to a session drops its expired text too", () => {
	const now = Date.now();
	writeFileSync(fileOf("expire"), JSON.stringify({ entries: [], taken: [{ id: "x", text: "long gone", ts: 0, by: "device:7", at: now - 8 * DAY }] }));
	pushStash("expire", "second");
	assert.ok(!readFileSync(fileOf("expire"), "utf8").includes("long gone"));
});
