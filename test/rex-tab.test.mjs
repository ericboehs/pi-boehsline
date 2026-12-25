import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import rexTab, { tabLabel } from "../extensions/rex-tab/index.ts";

const dirs = [];
process.on("exit", () => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fake Rex server with one window holding block B. */
function fakeRex(label = "pi-ericboehs") {
	const state = { label, renames: [] };
	const handle = (args) => {
		const [noun, verb] = args;
		if (noun === "block" && verb === "inspect") {
			return JSON.stringify({ session_id: "session:S", block: { block_id: args[2], window_id: "window:W" } });
		}
		if (noun === "window" && verb === "inspect") return JSON.stringify({ window_id: args[2], label: state.label });
		if (noun === "window" && verb === "rename") {
			state.label = args[3] === "" ? "Window 1a2b3c4d" : args[3];
			state.renames.push(args[3]);
			return "";
		}
		throw new Error(`unexpected rex ${args.join(" ")}`);
	};
	return { state, rex: { run: async (args) => handle(args), runSync: handle } };
}

function mount({ env = { REX_BLOCK: "block:B" }, label, mode = "tui" } = {}) {
	const handlers = new Map();
	const pi = { on: (name, fn) => handlers.set(name, fn) };
	const { state, rex } = fakeRex(label);
	const stateDir = mkdtempSync(path.join(tmpdir(), "pi-rex-tab-test-"));
	dirs.push(stateDir);
	rexTab(pi, { env, rex, stateDir });
	let name;
	const ctx = { mode, sessionManager: { getSessionName: () => name } };
	const settle = () => new Promise((r) => setTimeout(r, 10));
	return {
		handlers,
		state,
		stateDir,
		async start(n, reason = "startup") {
			name = n;
			handlers.get("session_start")({ type: "session_start", reason }, ctx);
			await settle();
		},
		async rename(n) {
			name = n;
			handlers.get("session_info_changed")({ type: "session_info_changed", name: n }, ctx);
			await settle();
		},
		async shutdown(reason = "quit") {
			await handlers.get("session_shutdown")({ type: "session_shutdown", reason }, ctx);
		},
	};
}

test("does nothing outside Rex", () => {
	const m = mount({ env: {} });
	assert.equal(m.handlers.size, 0);
});

test("does nothing outside the TUI (subagents inherit REX_BLOCK)", async () => {
	const m = mount({ mode: "print" });
	await m.start("Earl");
	await m.rename("Other");
	await m.shutdown();
	assert.deepEqual(m.state.renames, []);
});

test("names the tab at startup and restores the original on quit", async () => {
	const m = mount();
	await m.start("Earl");
	assert.equal(m.state.label, "Earl");
	await m.shutdown();
	assert.equal(m.state.label, "pi-ericboehs");
	assert.deepEqual(readdirSync(m.stateDir), []);
});

test("follows renames and keeps the first original", async () => {
	const m = mount();
	await m.start(undefined);
	assert.deepEqual(m.state.renames, []);
	await m.rename("First");
	await m.rename("Second");
	assert.equal(m.state.label, "Second");
	await m.shutdown();
	assert.equal(m.state.label, "pi-ericboehs");
});

test("an unnamed session (/new) puts the original back", async () => {
	const m = mount();
	await m.start("Earl");
	await m.shutdown("new");
	assert.equal(m.state.label, "Earl", "non-quit shutdown leaves it for session_start");
	await m.start(undefined, "new");
	assert.equal(m.state.label, "pi-ericboehs");
});

test("a reload keeps the original across extension instances", async () => {
	const m = mount();
	await m.start("Earl");
	await m.shutdown("reload");
	// A second instance (after /reload or a restart) sees "Earl" on the tab but
	// knows from the saved file that the original was pi-ericboehs.
	const handlers = new Map();
	rexTab({ on: (n, fn) => handlers.set(n, fn) }, { env: { REX_BLOCK: "block:B" }, rex: fakeRexShared(m.state), stateDir: m.stateDir });
	const ctx = { mode: "tui", sessionManager: { getSessionName: () => "Earl" } };
	handlers.get("session_start")({ type: "session_start", reason: "reload" }, ctx);
	await new Promise((r) => setTimeout(r, 10));
	await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
	assert.equal(m.state.label, "pi-ericboehs");
});

test("leaves a tab the user renamed alone on quit", async () => {
	const m = mount();
	await m.start("Earl");
	m.state.label = "my own name";
	await m.shutdown();
	assert.equal(m.state.label, "my own name");
});

test("Rex's default label is restored as the default", async () => {
	const m = mount({ label: "Window aa5763f9" });
	await m.start("Earl");
	await m.shutdown();
	assert.equal(m.state.renames.at(-1), "");
});

test("rex failures are silent", async () => {
	const handlers = new Map();
	const failing = { run: async () => { throw new Error("no rex"); }, runSync: () => { throw new Error("no rex"); } };
	const stateDir = mkdtempSync(path.join(tmpdir(), "pi-rex-tab-test-"));
	dirs.push(stateDir);
	rexTab({ on: (n, fn) => handlers.set(n, fn) }, { env: { REX_BLOCK: "block:B" }, rex: failing, stateDir });
	const ctx = { mode: "tui", sessionManager: { getSessionName: () => "Earl" } };
	handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await new Promise((r) => setTimeout(r, 10));
	await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
});

test("tabLabel trims, collapses whitespace and caps at 128", () => {
	assert.equal(tabLabel(undefined), undefined);
	assert.equal(tabLabel("   "), undefined);
	assert.equal(tabLabel("  Rex  Tab\nWrangler "), "Rex Tab Wrangler");
	assert.equal(tabLabel("x".repeat(200)).length, 128);
});

test("a label starting with a dash is rejected instead of passed to rex as a flag", async () => {
	assert.equal(tabLabel("-dash"), undefined);
	assert.equal(tabLabel("  --help"), undefined);
	const m = mount();
	await m.start("-dash");
	assert.deepEqual(m.state.renames, []);
	assert.equal(m.state.label, "pi-ericboehs");
});

test("a pre-existing 0755 temp state dir becomes private", async () => {
	const m = mount();
	chmodSync(m.stateDir, 0o755);
	await m.start("Earl");
	assert.equal(statSync(m.stateDir).mode & 0o777, 0o700);
	assert.equal(m.state.label, "Earl");
});

test("a symlinked temp state dir leaves the target and tab alone", async () => {
	const m = mount();
	const target = mkdtempSync(path.join(tmpdir(), "pi-rex-target-"));
	dirs.push(target);
	chmodSync(target, 0o755);
	rmSync(m.stateDir, { recursive: true });
	symlinkSync(target, m.stateDir);
	await m.start("Earl");
	assert.equal(statSync(target).mode & 0o777, 0o755);
	assert.deepEqual(readdirSync(target), []);
	assert.deepEqual(m.state.renames, []);
});

test("creates the state dir 0700 and leaves no files behind", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "pi-rex-tab-mode-"));
	dirs.push(root);
	const stateDir = path.join(root, "state");
	const handlers = new Map();
	const { state, rex } = fakeRex();
	rexTab({ on: (n, fn) => handlers.set(n, fn) }, { env: { REX_BLOCK: "block:B" }, rex, stateDir });
	const ctx = { mode: "tui", sessionManager: { getSessionName: () => "Earl" } };
	handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(statSync(stateDir).mode & 0o777, 0o700);
	assert.equal(state.label, "Earl");
	await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
});

/** A runner over an existing fake's state, for a second extension instance. */
function fakeRexShared(state) {
	const handle = (args) => {
		const [noun, verb] = args;
		if (noun === "block") return JSON.stringify({ session_id: "session:S", block: { window_id: "window:W" } });
		if (noun === "window" && verb === "inspect") return JSON.stringify({ label: state.label });
		state.label = args[3] === "" ? "Window 1a2b3c4d" : args[3];
		state.renames.push(args[3]);
		return "";
	};
	return { run: async (a) => handle(a), runSync: handle };
}
