/** The stash extension: Ctrl+S, /stash and the auto-restore, against a stub pi and a temp agent dir. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { stubPi } from "./helpers/stub-pi.mjs";

const dir = mkdtempSync(join(tmpdir(), "pi-stash-"));
process.env.PI_CODING_AGENT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const { onStashChange, pushStash, stashStack, takeStash } = await import("../lib/stash-store.ts");
const { default: stash } = await import("../extensions/stash/index.ts");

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

test("restoring one in /stash parks what is typed", async () => {
	const t = await terminal({ panel(_panel, done) { done({ action: "restore", id: entry.id }); } });
	const entry = pushStash(t.id, "the phone's", "device:7");
	t.editor.text = "typing";
	await t.manage();
	assert.equal(t.editor.text, "the phone's");
	assert.deepEqual(stashStack(t.id).map((e) => [e.text, e.from]), [["typing", "terminal"]]);
});
