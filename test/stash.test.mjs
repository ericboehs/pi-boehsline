/** The stash extension: Ctrl+S, /stash and the auto-restore, against a stub pi and a temp agent dir. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stubPi } from "./helpers/stub-pi.mjs";

const dir = mkdtempSync(join(tmpdir(), "pi-stash-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const { onStashChange, pushStash, stashStack, takeStash } = await import("../lib/stash-store.ts");
const { default: stash } = await import("../extensions/stash/index.ts");

const child = fileURLToPath(new URL("./helpers/stash-child.mjs", import.meta.url));
/** Another pi process makes these calls, now, and quits. */
const otherPi = (...calls) => JSON.parse(execFileSync(process.execPath, [child, "0", JSON.stringify(calls)], { encoding: "utf8" }));

let n = 0;
/** One session's terminal. `panel` answers each /stash panel, `edit` each edit of an entry. */
async function terminal({ panel, edit } = {}) {
	const id = `sid-${++n}`;
	const s = stubPi();
	let ctrlS, command;
	s.pi.registerShortcut = (key, def) => { if (key === "ctrl+s") ctrlS = def.handler; };
	s.pi.registerCommand = (name, def) => { if (name === "stash") command = def.handler; };
	stash(s.pi);
	const editor = { text: "" };
	const notes = [];
	const theme = { fg: (_c, t) => t };
	const ctx = {
		hasUI: true,
		mode: "tui",
		sessionManager: { getSessionId: () => id },
		ui: {
			getEditorText: () => editor.text,
			setEditorText: (t) => { editor.text = t; },
			setWidget() {},
			notify: (t) => notes.push(t),
			custom: (make) => new Promise((done) => { panel(make({ requestRender() {} }, theme, {}, done), done); }),
			editor: async (_title, text) => edit(text),
		},
	};
	await s.fire("session_start", { reason: "startup" }, ctx);
	return {
		id, editor, notes,
		returnToIt: () => s.fire("session_start", { reason: "resume" }, ctx),
		texts: () => stashStack(id).map((e) => e.text),
		ctrlS: () => ctrlS(ctx),
		manage: () => command("", ctx),
		/** A message reaching pi: Enter clears the editor before pi sees it. */
		async submit(source, streamingBehavior) {
			await s.fire("input", { text: "go", source, streamingBehavior }, ctx);
			if (!streamingBehavior) await s.fire("before_agent_start", { prompt: "go" }, ctx);
		},
	};
}

test("Ctrl+S stashes as the terminal's, and brings any newest one back on an empty editor", async () => {
	const t = await terminal();
	t.editor.text = "half a thought";
	await t.ctrlS();
	assert.equal(t.editor.text, "");
	assert.equal(stashStack(t.id)[0].from, "terminal");
	pushStash(t.id, "from the phone", "device:7");
	await t.ctrlS();
	assert.equal(t.editor.text, "from the phone", "by hand, from anywhere");
	assert.deepEqual(t.texts(), ["half a thought"]);
});

test("a message typed in the terminal brings back the terminal's stash, never the phone's", async () => {
	const t = await terminal();
	t.editor.text = "the terminal's";
	await t.ctrlS();
	pushStash(t.id, "the phone's", "device:7");
	await t.submit("interactive");
	assert.equal(t.editor.text, "the terminal's");
	t.editor.text = "";
	await t.submit("interactive");
	assert.equal(t.editor.text, "");
	assert.deepEqual(t.texts(), ["the phone's"]);
});

test("a message from the phone, an agent or a job brings nothing into the terminal", async () => {
	const t = await terminal();
	t.editor.text = "the terminal's";
	await t.ctrlS();
	await t.submit("extension");
	await t.submit("rpc");
	assert.equal(t.editor.text, "");
	assert.deepEqual(t.texts(), ["the terminal's"]);
});

test("a typed message that starts no run doesn't arm the phone's next one", async () => {
	const t = await terminal();
	t.editor.text = "the terminal's";
	await t.ctrlS();
	await t.submit("interactive", "steer");
	assert.equal(t.editor.text, "the terminal's", "a steer is a submit too");
	await t.ctrlS();
	await t.submit("extension");
	assert.equal(t.editor.text, "");
	assert.deepEqual(t.texts(), ["the terminal's"]);
});

test("auto-restore leaves words already in the editor alone", async () => {
	const t = await terminal();
	t.editor.text = "stashed";
	await t.ctrlS();
	t.editor.text = "typing";
	await t.submit("interactive");
	assert.equal(t.editor.text, "typing");
	assert.deepEqual(t.texts(), ["stashed"]);
});

test("/stash reorders and drops are told to the devices at once, before it closes", async () => {
	const t = await terminal({
		panel(panel, done) {
			panel.handleInput("J");
			assert.deepEqual(t.texts(), ["two", "one"]);
			assert.equal(heard, 1);
			panel.handleInput("d");
			assert.equal(heard, 2);
			done(undefined);
		},
	});
	pushStash(t.id, "one", "terminal");
	pushStash(t.id, "two", "terminal");
	let heard = 0;
	const stop = onStashChange((id) => { if (id === t.id) heard++; });
	await t.manage();
	stop();
	assert.equal(t.texts().length, 1);
});

test("an edit of a stash the phone took meanwhile is kept as a new one", async () => {
	let opened = 0;
	const t = await terminal({
		panel(_panel, done) { done(opened++ ? undefined : { action: "edit", id: entry.id }); },
		edit(text) {
			takeStash(t.id, entry.id, "device:7");
			return `${text}, edited`;
		},
	});
	const entry = pushStash(t.id, "draft", "device:7");
	await t.manage();
	assert.deepEqual(t.texts(), ["draft, edited"]);
});

test("coming back to a session keeps what another pi stashed there meanwhile", async () => {
	const t = await terminal();
	pushStash(t.id, "a", "terminal");
	otherPi(["pushStash", t.id, "b", "terminal"]);
	await t.returnToIt();
	assert.deepEqual(t.texts(), ["a", "b"]);
	assert.deepEqual(otherPi(["stashStack", t.id])[0].map((e) => e.text), ["a", "b"]);
});

test("coming back doesn't bring back what another pi took", async () => {
	const t = await terminal();
	const e = pushStash(t.id, "a", "terminal");
	otherPi(["takeStash", t.id, e.id]);
	await t.returnToIt();
	assert.deepEqual(t.texts(), []);
});

test("a stash an older version left in memory is saved once, then follows the file", async () => {
	const t = await terminal();
	globalThis.__piMessageStash = new Map([[t.id, [{ id: "old", text: "from before", ts: 1 }]]]);
	await t.returnToIt();
	assert.ok(readFileSync(join(dir, "stash", `${t.id}.json`), "utf8").includes("from before"));
	assert.equal(otherPi(["takeStash", t.id, "old"])[0].text, "from before");
	await t.returnToIt();
	assert.deepEqual(t.texts(), []);
});

test("/stash reorders and drops keep what another pi stashed while it is open", async () => {
	const t = await terminal({
		panel(panel, done) {
			otherPi(["pushStash", t.id, "theirs", "terminal"]);
			panel.handleInput("J");
			panel.handleInput("d");
			done(undefined);
		},
	});
	pushStash(t.id, "one", "terminal");
	pushStash(t.id, "two", "terminal");
	await t.manage();
	assert.deepEqual(t.texts(), ["one", "two"], "theirs was on top: moved down, then dropped");
});

test("an edit saves over what another pi changed meanwhile, by entry", async () => {
	let opened = 0;
	const t = await terminal({
		panel(_panel, done) { done(opened++ ? undefined : { action: "edit", id: entry.id }); },
		edit(text) {
			otherPi(["pushStash", t.id, "theirs", "terminal"]);
			return `${text}, edited`;
		},
	});
	const entry = pushStash(t.id, "draft", "device:7");
	await t.manage();
	assert.deepEqual(stashStack(t.id).map((e) => [e.text, e.from]), [["draft, edited", "device:7"], ["theirs", "terminal"]]);
});

test("a damaged stash file is said when the session starts, with where it is kept", async () => {
	const t = await terminal();
	assert.deepEqual(t.notes, [], "a whole one says nothing");
	pushStash(t.id, "one", "terminal");
	const file = join(dir, "stash", `${t.id}.json`);
	writeFileSync(file, '{"entries":[{"id":"x","text":"rescue me');
	await t.returnToIt();
	assert.equal(t.notes.length, 1);
	assert.match(t.notes[0], /damaged/);
	assert.ok(t.notes[0].endsWith(`${file}.bad`));
	assert.match(readFileSync(`${file}.bad`, "utf8"), /rescue me/);
	await t.returnToIt();
	assert.equal(t.notes.length, 2, "and again until it is dealt with");
});

test("Ctrl+S that can't save says so and leaves the words in the editor", async () => {
	const t = await terminal();
	pushStash(t.id, "makes the folder", "device:7");
	chmodSync(join(dir, "stash"), 0o500);
	try {
		t.editor.text = "precious";
		await t.ctrlS();
	} finally {
		chmodSync(join(dir, "stash"), 0o700);
	}
	assert.equal(t.editor.text, "precious");
	assert.match(t.notes.join(), /couldn't be saved/);
	t.editor.text = "x".repeat(300 * 1024);
	await t.ctrlS();
	assert.equal(t.editor.text.length, 300 * 1024);
	assert.match(t.notes.join(), /256 KB/);
});

test("an edit that is refused comes back to be edited, not lost", async () => {
	let opened = 0;
	const seen = [];
	const t = await terminal({
		panel(_panel, done) { done(opened++ ? undefined : { action: "edit", id: entry.id }); },
		edit(text) {
			seen.push(text);
			return seen.length === 1 ? "y".repeat(300 * 1024) : "short";
		},
	});
	const entry = pushStash(t.id, "draft", "terminal");
	await t.manage();
	assert.equal(seen[1]?.length, 300 * 1024);
	assert.deepEqual(t.texts(), ["short"]);
});

test("restoring one in /stash that can't be parked for leaves both where they were", async () => {
	const t = await terminal({ panel(_panel, done) { done({ action: "restore", id: entry.id }); } });
	const entry = pushStash(t.id, "the phone's", "device:7");
	t.editor.text = "x".repeat(300 * 1024);
	await t.manage();
	assert.equal(t.editor.text.length, 300 * 1024);
	assert.deepEqual(t.texts(), ["the phone's"]);
});

test("restoring one in /stash parks what is typed", async () => {
	const t = await terminal({ panel(_panel, done) { done({ action: "restore", id: entry.id }); } });
	const entry = pushStash(t.id, "the phone's", "device:7");
	t.editor.text = "typing";
	await t.manage();
	assert.equal(t.editor.text, "the phone's");
	assert.deepEqual(stashStack(t.id).map((e) => [e.text, e.from]), [["typing", "terminal"]]);
});
