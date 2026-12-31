/**
 * Deferred tools (exposure: "deferred") are reachable only through tool_search,
 * so tool_search has to be active. subagent used to be the only extension that
 * turned it on; with subagent off, every other deferred tool went dark.
 *
 * This loads every extension in the manifest except subagent, finds the tools
 * registered as deferred, runs the session_start handlers against a stub pi,
 * and checks tool_search ends up active. New extensions are covered as they're
 * added to the manifest.
 */
import assert from "node:assert/strict";
import { existsSync, globSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// agent-link registers a peer and binds a socket under HOME on session_start;
// keep that (and any config) out of the real home.
const home = mkdtempSync(join(tmpdir(), "deferred-tools-"));
process.env.HOME = home;
process.env.XDG_CACHE_HOME = join(home, ".cache");
process.env.BOEHSLINE_CONFIG = join(home, "boehsline.json");
// Opt-in deferred tools are only registered when enabled; turn them on so
// they are checked too.
process.env.BOEHSLINE_ENABLE = "scheduler-tool,meeting,memory,watch";
delete process.env.PI_SUBAGENT_CHILD;
// canvas starts its daemon on session_start, detached. On the default port it
// would replace the user's own canvas daemon (a different version) and outlive
// the test, serving this temp home. Give it a free port and stop it afterwards.
const freePort = await new Promise((resolve) => {
	const srv = createServer().listen(0, "127.0.0.1", () => {
		const { port } = srv.address();
		srv.close(() => resolve(port));
	});
});
process.env.PI_CANVAS_PORT = String(freePort);
// The root too: scripts/test.mjs sets its own PI_CANVAS_ROOT, and the cleanup below must find the daemon's record.
const canvasRoot = join(home, ".pi", "canvas");
process.env.PI_CANVAS_ROOT = canvasRoot;
after(async () => {
	// The daemon writes its pid once listening; give a just-spawned one a moment.
	const pidFile = join(canvasRoot, ".daemon.json");
	for (let i = 0; i < 20 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
	try {
		const { pid, port } = JSON.parse(readFileSync(pidFile, "utf8"));
		if (port === freePort && Number.isInteger(pid)) process.kill(pid);
	} catch {}
});

const root = new URL("..", import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).pi.extensions;
const entries = manifest.flatMap((pattern) => globSync(pattern, { cwd: root })).sort();

/** A pi stub: records tools and handlers, and keeps an active-tool list. */
function stubPi({ mode = "tui", active: initial = ["read", "bash", "edit", "write"] } = {}) {
	const tools = [];
	const handlers = new Map();
	let active = [...initial];
	const pi = new Proxy(
		{},
		{
			get(_, key) {
				switch (key) {
					case "registerTool":
						return (tool) => tools.push(tool);
					case "on":
						return (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]);
					case "getActiveTools":
						return () => [...active];
					case "setActiveTools":
						return (names) => {
							active = [...names];
						};
					case "getAllTools":
						return () => [{ name: "tool_search" }, ...tools.map((t) => ({ name: t.name }))];
					case "getCommands":
						return () => [];
					case "getSessionName":
						return () => undefined;
					case "events":
						return { on: () => () => {}, emit: () => {} };
					case "exec":
						return async () => ({ stdout: "", stderr: "", code: 1 });
					default:
						return () => {};
				}
			},
		},
	);
	const ctx = {
		cwd: home,
		hasUI: false,
		mode,
		isIdle: () => true,
		sessionManager: { getSessionId: () => "deferred-tools-test", getSessionName: () => undefined, getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
		ui: new Proxy({}, { get: () => () => {} }),
		modelRegistry: { getAvailable: () => [], getProviderAuth: async () => undefined },
	};
	const fire = async (event) => {
		for (const fn of handlers.get(event) ?? []) await fn({ type: event }, ctx);
	};
	return { pi, tools, fire, ctx, active: () => active };
}

async function load(entry, s) {
	const mod = await import(`${join(root, entry)}?t=${Math.random()}`);
	await mod.default(s.pi);
}

const withoutSubagent = entries.filter((e) => !e.includes("/subagent/"));

test("the manifest still has deferred tools outside subagent (or this test is moot)", async () => {
	const s = stubPi();
	for (const entry of withoutSubagent) await load(entry, s);
	const deferred = s.tools.filter((t) => t.exposure === "deferred").map((t) => t.name);
	assert.ok(deferred.length >= 3, `deferred tools: ${deferred.join(", ")}`);
	await s.fire("session_shutdown");
});

test("with subagent off, tool_search is active, so every deferred tool is reachable", async () => {
	const s = stubPi();
	for (const entry of withoutSubagent) await load(entry, s);
	await s.fire("session_start");
	assert.ok(s.active().includes("tool_search"), `active: ${s.active().join(", ")}`);
	await s.fire("session_shutdown");
});

test("each extension with a deferred tool turns tool_search on by itself", async () => {
	for (const entry of entries) {
		const s = stubPi();
		await load(entry, s);
		const deferred = s.tools.filter((t) => t.exposure === "deferred");
		if (deferred.length === 0) continue;
		await s.fire("session_start");
		assert.ok(s.active().includes("tool_search"), `${entry} defers ${deferred.map((t) => t.name).join(", ")} but leaves tool_search off`);
		await s.fire("session_shutdown");
	}
});

test("child subagents stay lean: no tool_search", async () => {
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		const s = stubPi();
		for (const entry of entries.filter((e) => /provider-usage|goal/.test(e))) await load(entry, s);
		await s.fire("session_start");
		assert.ok(!s.active().includes("tool_search"));
	} finally {
		delete process.env.PI_SUBAGENT_CHILD;
	}
});

const TARGET = [
	"meeting", "watch_items", "watch_lookup", "memory_update", "memory_verify", "forget", "context_usage", "todo",
	"ask", "notify_user", "remember", "memory_search", "codemode_bg", "web_search", "web_fetch", "compact_context",
];
const STAYING_LOADED = ["ask", "notify_user", "remember", "memory_search", "codemode_bg", "web_search", "web_fetch", "compact_context"];
const NEWLY_DEFERRED = ["meeting", "watch_items", "watch_lookup", "memory_update", "memory_verify", "forget", "context_usage", "todo"];

test("the rarely used tools are deferred; the common ones stay loaded", async () => {
	const s = stubPi();
	for (const entry of withoutSubagent) await load(entry, s);
	const byName = new Map(s.tools.map((t) => [t.name, t]));
	for (const name of NEWLY_DEFERRED) {
		assert.equal(byName.get(name)?.exposure, "deferred", `${name} is deferred`);
	}
	for (const name of STAYING_LOADED) {
		assert.ok(byName.has(name), `${name} is registered`);
		assert.notEqual(byName.get(name)?.exposure, "deferred", `${name} stays loaded`);
	}
	await s.fire("session_shutdown");
});

test("a loaded target tool costs at most 1800 characters (about 640 tokens), schema and rules together", async () => {
	const s = stubPi();
	for (const entry of withoutSubagent) await load(entry, s);
	for (const name of TARGET) {
		const tool = s.tools.find((t) => t.name === name);
		assert.ok(tool, `${name} is registered`);
		const chars = tool.description.length + JSON.stringify(tool.parameters).length +
			JSON.stringify(tool.promptGuidelines ?? []).length + (tool.promptSnippet?.length ?? 0);
		assert.ok(chars <= 1800, `${name} is ${chars} chars (${Math.round(chars / 2.8)} tokens)`);
		assert.equal(tool.promptGuidelines, undefined, `${name} carries no always-on how-to rules`);
	}
	await s.fire("session_shutdown");
});

test("the staying-loaded tools fit the new-chat budget", async () => {
	const s = stubPi();
	for (const entry of withoutSubagent) await load(entry, s);
	let chars = 0;
	for (const name of STAYING_LOADED) chars += JSON.stringify(s.tools.find((t) => t.name === name)).length;
	assert.ok(chars / 2.8 <= 1900, `staying-loaded tools are ${Math.round(chars / 2.8)} tokens`);
	await s.fire("session_shutdown");
});

test("tools named in --tools (agents/*.md, scripts) stay direct instead of deferred", async () => {
	const saved = process.argv;
	process.argv = [...saved, "--tools", "meeting,watch_items,memory_update,context_usage,todo"];
	try {
		const s = stubPi();
		for (const entry of [
			"extensions/opt-in/meeting/index.ts",
			"extensions/opt-in/watch/index.ts",
			"extensions/opt-in/memory/index.ts",
			"packages/context/index.ts",
			"extensions/todo/index.ts",
		]) await load(entry, s);
		for (const name of ["meeting", "watch_items", "memory_update", "context_usage", "todo"]) {
			assert.equal(s.tools.find((t) => t.name === name)?.exposure, "direct", `${name} is direct`);
		}
	} finally {
		process.argv = saved;
	}
});

test("a watch turn has watch_lookup active before it starts", async () => {
	const { activateWatchTurnTools } = await import(`../extensions/opt-in/watch/act.ts?t=${Math.random()}`);
	const s = stubPi({ active: ["read", "bash", "tool_search"] });
	activateWatchTurnTools(s.pi);
	assert.ok(s.active().includes("watch_lookup"));
});

test("the nightly memory review (print mode) has memory_verify and memory_update active from the start", async () => {
	const review = stubPi({ mode: "print" });
	await load("extensions/opt-in/memory/index.ts", review);
	await review.fire("session_start");
	for (const name of ["memory_verify", "memory_update", "forget"]) assert.ok(review.active().includes(name), name);
	await review.fire("session_shutdown");

	const chat = stubPi({ mode: "tui" });
	await load("extensions/opt-in/memory/index.ts", chat);
	await chat.fire("session_start");
	for (const name of ["memory_verify", "memory_update", "forget"]) assert.ok(!chat.active().includes(name), `${name} waits for tool_search in chat`);
	await chat.fire("session_shutdown");
});

test("how-to rules ride the first successful answer, again after compact/tree, never a failure", async () => {
	const { leanTools, TOOL_SEARCH_LINE } = await import(`../lib/lean.ts?t=${Math.random()}`);
	const handlers = new Map();
	let active = ["read", "tool_search"];
	const pi = {
		on: (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
		getActiveTools: () => [...active],
		setActiveTools: (names) => { active = [...names]; },
		getAllTools: () => [{ name: "tool_search" }],
	};
	const lean = leanTools(pi);
	const tool = lean.register({ name: "demo", execute: async (_id, params) => ({ content: [{ type: "text", text: params.fail ? "bad" : "ok" }], ...(params.fail ? { isError: true } : {}) }) }, ["Rule A."]);
	const call = (fail = false) => tool.execute("id", { fail }, undefined, undefined, {});
	const fire = async (event, payload = {}) => { for (const fn of handlers.get(event) ?? []) await fn({ type: event, ...payload }, {}); };

	assert.doesNotMatch((await call(true)).content[0].text, /Rule A/, "no rules on a failure");
	assert.match((await call()).content[0].text, /Rule A/);
	assert.doesNotMatch((await call()).content[0].text, /Rule A/);
	for (const event of ["session_compact", "session_tree"]) {
		await fire(event);
		assert.match((await call()).content[0].text, /Rule A/, event);
		assert.doesNotMatch((await call()).content[0].text, /Rule A/);
	}
	const options = { promptGuidelines: [] };
	await fire("before_agent_start", { systemPromptOptions: options });
	assert.equal(options.promptGuidelines.filter((r) => r === TOOL_SEARCH_LINE).length, 1);
	assert.equal(lean.exposure("demo"), "deferred");
});
