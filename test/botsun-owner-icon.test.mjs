/**
 * /icon: parse, complete, refuse when Botsun isn't connected, and send the icon line.
 * A temp Unix socket stands in for Botsun. HOME is a temp dir, so nothing here touches
 * the real owner socket or the real pi sessions.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { iconCompletions, iconLineFields, parseIconArgs, takeCatalog, takeLookNotes } from "../lib/icon-catalog.ts";
import { namingCatalog, suggestIcon } from "../lib/icon-suggestion.ts";
import { readLookNotes } from "../lib/botsun-icons.ts";
import { createInterface } from "node:readline";
import { stubCtx, stubPi } from "./helpers/stub-pi.mjs";

const home = mkdtempSync(join(tmpdir(), "botsun-icon-"));
process.env.HOME = home;
process.env.PI_OWNER_NAME = "Sam";
process.env.BOEHSLINE_CONFIG = join(home, "boehsline.json");
process.env.XDG_STATE_HOME = join(home, "state");
process.env.BOTSUN_OWNER_RETRY_MS = "50";
delete process.env.BOTSUN_OWNER_DEBUG;
delete process.env.TMUX;
delete process.env.TMUX_PANE;
// This suite may itself run under pi as a subagent's child; botsun-owner registers nothing there.
delete process.env.PI_SUBAGENT_CHILD;
// At exit, not in a root after(): with --test-name-pattern the root's after
// can run before tests registered past a top-level await, deleting HOME under them.
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CATALOG = {
	v: 1,
	type: "icons",
	shapes: ["heart", "ghost"],
	sets: { hyrule: ["fairy"] },
	colors: ["pink", "mint"],
	look: null,
};
// What each look draws (#21's auto-name picks by it): a page of the set, first and last.
const LOOKS = { v: 1, type: "looks", first: true, last: true, looks: { heart: "a heart", "hyrule.fairy": "a tiny winged fairy" } };

test("a looks page is taken whole, and only in Botsun's own shapes", () => {
	assert.deepEqual({ ...takeLookNotes(LOOKS) }, { heart: "a heart", "hyrule.fairy": "a tiny winged fairy" });
	assert.equal(takeLookNotes({ looks: {} }), null, "an empty page");
	assert.equal(takeLookNotes({ looks: { "Hyrule.Fairy": "a fairy" } }), null, "a look's name is as Botsun sends it: lowercase, at most one dot");
	assert.equal(takeLookNotes({ looks: { heart: "a\rheart" } }), null, "a word is one line of plain text");
	assert.equal(takeLookNotes({ looks: { heart: "a\u202eheart" } }), null, "and never a direction mark");
	assert.equal(takeLookNotes({ looks: { heart: "x".repeat(81) } }), null, "nor longer than a page has room for");
	assert.equal(takeLookNotes({ looks: ["heart"] }), null);
	assert.equal(takeLookNotes({}), null);
});

test("parseIconArgs: pick, set, keep color, clear, and a bad line", () => {
	assert.deepEqual(parseIconArgs(""), { kind: "pick" });
	assert.deepEqual(parseIconArgs("   "), { kind: "pick" });
	assert.deepEqual(parseIconArgs("auto"), { kind: "clear" });
	assert.deepEqual(parseIconArgs("off"), { kind: "clear" });
	assert.equal(parseIconArgs("auto pink").kind, "bad");
	assert.deepEqual(parseIconArgs("Heart"), { kind: "set", look: "heart" });
	assert.deepEqual(parseIconArgs("hyrule.fairy mint"), { kind: "set", look: "hyrule.fairy", color: "mint" });
	assert.equal(parseIconArgs("heart pink extra").error, "usage: /icon [look] [color]");
	assert.equal(parseIconArgs("../x").error, "unknown look");
	assert.deepEqual(iconLineFields({ kind: "clear" }), { clear: true });
	assert.deepEqual(iconLineFields({ kind: "set", look: "heart" }), { look: "heart" });
	assert.deepEqual(iconLineFields({ kind: "set", look: "heart", color: "pink" }), { look: "heart", color: "pink" });
});

test("completions come from the catalog, and auto and off need none", () => {
	const catalog = takeCatalog(CATALOG);
	assert.ok(catalog);
	assert.deepEqual(takeCatalog({ shapes: ["Heart"], sets: { hyrule: ["fairy"] }, colors: ["pink"] }), null, "a look Botsun didn't send in its own form");
	// A name keeps its hyphen or underscore: the whole catalog is still taken.
	const hyphen = takeCatalog({ shapes: ["heart-block"], sets: { set_1: ["a-b", "c_d"] }, colors: ["pink"] });
	assert.ok(hyphen, "a hyphen or an underscore in a name keeps the catalog");
	assert.deepEqual([...hyphen.shapes, ...Object.keys(hyphen.sets), ...hyphen.sets.set_1], ["heart-block", "set_1", "a-b", "c_d"]);
	assert.equal(takeCatalog({ shapes: ["heart"], sets: { "set.1": ["a"] }, colors: ["pink"] }), null, "a dot is a look's separator, not a set's");
	const none = iconCompletions("", null).map((c) => c.value);
	assert.deepEqual(none, ["auto", "off"]);
	const looks = iconCompletions("h", catalog).map((c) => c.value);
	assert.deepEqual(looks, ["heart", "hyrule.fairy"]);
	assert.deepEqual(iconCompletions("heart ", catalog).map((c) => c.value), ["heart pink", "heart mint"]);
	assert.deepEqual(iconCompletions("heart m", catalog).map((c) => c.label), ["mint"]);
	assert.deepEqual(iconCompletions("auto ", catalog), []);
	assert.deepEqual(iconCompletions("nope ", catalog), []);
});

test("/icon needs Botsun when nothing is connected, and sends the line when it is", async () => {
	const lines = [];
	// A /icon whose answer is held back, so a suggestion can be offered while one is in flight.
	let hold = false;
	const held = [];
	const answerTo = (msg) => ({ v: 1, type: "icon", id: msg.id, ok: msg.look !== "nope", look: msg.look ?? null, color: msg.color,
		error: msg.look === "nope" ? "unknown look" : undefined });
	let sock;
	const path = join(home, "owner.sock");
	const srv = createServer((c) => {
		sock = c;
		let buf = "";
		c.on("data", (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const msg = JSON.parse(buf.slice(0, i));
				lines.push(msg);
				buf = buf.slice(i + 1);
				if (msg.type === "hello") {
					c.write(`${JSON.stringify(CATALOG)}\n`);
					c.write(`${JSON.stringify(LOOKS)}\n`);
				}
				if (msg.type !== "icon") continue;
				if (hold) {
					held.push(msg);
					continue;
				}
				c.write(`${JSON.stringify(answerTo(msg))}\n`);
			}
		});
	});
	await new Promise((r) => srv.listen(path, r));
	process.env.BOTSUN_OWNER_SOCK = path;
	process.env.BOEHSLINE_ENABLE = "botsun-owner";
	const mod = await import(`../extensions/opt-in/botsun-owner/index.ts?t=${Math.random()}`);
	const s = stubPi();
	s.pi.getSessionName = () => undefined;
	await mod.default(s.pi);
	const notes = [];
	// Not written yet: pi writes a new session's file with its first message.
	const sessionFile = join(home, "sessions", "a.jsonl");
	const ctx = {
		cwd: "/tmp/work/proj",
		hasUI: true,
		mode: "tui",
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "sid-a" },
		ui: {
			notify: (text, level) => notes.push([level, text]),
			select: async (title, options) => {
				notes.push(["select", title, options]);
				return title === "Session icon" ? "heart" : "keep color";
			},
			setStatus: () => {},
			setWidget: () => {},
		},
	};
	// The footer avatar's feed: each look change, the pick's before Botsun has answered.
	const announced = [];
	s.pi.events.on("botsun:icon", (v) => announced.push({ ...v, answered: lines.filter((l) => l.type === "icon").length }));
	const icon = s.commands.get("icon");
	assert.ok(icon, "the command is registered");
	await icon.handler("", ctx);
	assert.deepEqual(notes, [["error", "/icon needs Botsun"]]);

	await s.fire("session_start", { reason: "startup" }, ctx);
	await until(() => lines.some((l) => l.type === "hello"));
	// This pi picks a look with a session's name: its hello says so, or the host sends no words.
	assert.ok(lines.find((l) => l.type === "hello").features.includes("look_notes"));
	// The catalog is written as the hello arrives. Wait until the command can see it.
	await until(() => icon.getArgumentCompletions("h").some((c) => c.value === "heart"));
	assert.equal(mod.sessionIcon()?.look ?? null, null, "nothing saved: the catalog's look is null");
	// #21: what the namer picks from, with the words the host sent and none for a look it didn't.
	await until(() => namingCatalog()?.looks?.some((l) => l.about === "a tiny winged fairy"));
	assert.deepEqual(namingCatalog(), {
		looks: [{ id: "heart", about: "a heart" }, { id: "ghost" }, { id: "hyrule.fairy", about: "a tiny winged fairy" }],
		colors: ["pink", "mint"],
	});

	// A new session's pick waits for its file (Botsun wants the file to name the session), drawn
	// meanwhile, and goes once the first message has put the file there.
	assert.deepEqual(announced, [{ look: null, color: null, answered: 0 }], "the catalog's word, once");
	announced.length = 0;
	notes.length = 0;
	await icon.handler("heart pink", ctx);
	assert.equal(lines.filter((l) => l.type === "icon").length, 0, "nothing goes before the file is written");
	assert.deepEqual(notes.at(-1), ["info", "icon: heart, pink (Botsun saves it after your first message)"]);
	assert.deepEqual(announced, [{ look: "heart", color: "pink", answered: 0 }]);
	assert.equal(suggestIcon({ look: "ghost" }), true);
	await s.fire("message_end", { message: { role: "user" } }, ctx);
	await sleep(60);
	assert.equal(lines.filter((l) => l.type === "icon").length, 0, "still no file: still held, and a suggestion doesn't cover the pick");
	mkdirSync(join(home, "sessions"), { recursive: true });
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sid-a" })}\n`);
	await s.fire("message_end", { message: { role: "user" } }, ctx);
	await until(() => lines.some((l) => l.type === "icon" && l.look === "heart"));
	const held1 = lines.find((l) => l.type === "icon" && l.look === "heart");
	assert.equal(held1.color, "pink");
	await until(() => mod.sessionIcon()?.color === "pink");

	notes.length = 0;
	announced.length = 0;
	const sentBefore = lines.filter((l) => l.type === "icon").length;
	await icon.handler("nope pink", ctx);
	assert.equal(notes.at(-1)[1], "unknown look");
	// Announced before the line went out, then put back when Botsun refused it.
	assert.deepEqual(announced, [
		{ look: "nope", color: "pink", answered: sentBefore },
		{ look: "heart", color: "pink", answered: sentBefore + 1 },
	]);
	const sent = lines.find((l) => l.type === "icon" && l.look === "nope");
	assert.equal(sent.color, "pink");
	assert.match(sent.id, /^[0-9a-f]{16}$/);
	assert.equal(sent.clear, undefined);

	notes.length = 0;
	await icon.handler("", ctx);
	assert.equal(notes.at(-1)[1], "icon: heart");
	const picked = lines.findLast((l) => l.type === "icon" && l.look === "heart");
	assert.equal(picked.color, undefined, "keep color omits it");
	assert.deepEqual(mod.sessionIcon(), { look: "heart", color: null });

	notes.length = 0;
	await icon.handler("ghost mint", ctx);
	const direct = lines.find((l) => l.type === "icon" && l.look === "ghost");
	assert.equal(direct.color, "mint");
	assert.equal(notes.at(-1)[1], "icon: ghost, mint");
	assert.deepEqual(mod.sessionIcon(), { look: "ghost", color: "mint" });
	assert.deepEqual(announced.at(-1), { look: "ghost", color: "mint", answered: lines.filter((l) => l.type === "icon").length - 1 },
		"the pick is drawn before its line is answered, and the answer, the same, says nothing new");

	notes.length = 0;
	await icon.handler("auto", ctx);
	const cleared = lines.find((l) => l.type === "icon" && l.clear === true);
	assert.ok(cleared);
	assert.equal(cleared.look, undefined);
	assert.equal(notes.at(-1)[1], "icon: automatic");
	assert.deepEqual(mod.sessionIcon(), { look: null, color: null });

	// #21: auto-session-name's look and color go out as a suggestion (if_unset), so Botsun stores
	// one only while nothing is saved there, and never over a pick.
	const icons = () => lines.filter((l) => l.type === "icon");
	const before = icons().length;
	assert.equal(suggestIcon({ look: "heart", color: "pink" }), true);
	await until(() => icons().length > before);
	const suggestion = icons().at(-1);
	assert.deepEqual([suggestion.look, suggestion.color, suggestion.if_unset], ["heart", "pink", true]);
	assert.match(suggestion.id, /^[0-9a-f]{16}$/);

	const unsent = icons().length;
	suggestIcon({ look: "nope", color: "plaid" });
	await sleep(60);
	assert.equal(icons().length, unsent, "a look or color Botsun doesn't offer is never sent");

	// A /icon of this session's own on its way: a suggestion waits for it rather than racing it.
	hold = true;
	const awaited = icon.handler("hyrule.fairy", ctx);
	await until(() => held.length === 1);
	const inFlight = icons().length;
	suggestIcon({ look: "heart", color: "pink" });
	await sleep(60);
	assert.equal(icons().length, inFlight, "a pick in flight is not raced");
	hold = false;
	sock.write(`${JSON.stringify(answerTo(held[0]))}\n`);
	await awaited;

	await icon.handler("ghost mint", ctx); // a pick of this session's own
	const afterPick = icons().length;
	suggestIcon({ look: "hyrule.fairy", color: "pink" });
	await sleep(60);
	assert.equal(icons().length, afterPick, "a saved look is a pick: a suggestion never covers one");

	await s.fire("session_shutdown", { reason: "quit" });
	assert.equal(suggestIcon({ look: "heart" }), false, "nothing takes a suggestion after shutdown");
	sock?.destroy();
	await new Promise((r) => srv.close(() => r()));
});

async function until(check, ms = 2000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return;
		await sleep(10);
	}
	assert.fail("timed out waiting");
}

/** A conn waiting on an icon line: the module's answer path only touches these fields. */
function waiting(id) {
	const out = [];
	const timer = setTimeout(() => {}, 60_000);
	timer.unref();
	return { conn: { iconWait: { id, timer, resolve: (reply) => out.push(reply) } }, out };
}

async function mount() {
	process.env.BOEHSLINE_ENABLE = "botsun-owner";
	return import(`../extensions/opt-in/botsun-owner/index.ts?t=${Math.random()}`);
}

test("/icon-new sends the configured owner's preview prompt and stays available on the phone", async () => {
	const mod = await mount();
	const s = stubPi();
	await mod.default(s.pi);
	const command = s.commands.get("icon-new");
	assert.ok(command);
	assert.equal(mod.PHONE_HIDDEN_COMMANDS.has("icon-new"), false);
	const { ctx, notes } = stubCtx();
	await command.handler("  ", ctx);
	assert.deepEqual(notes, [["warning", "Usage: /icon-new <description>"]]);
	assert.equal(s.sent.length, 0);
	await command.handler(" a sleepy cloud ", ctx);
	const [{ content, options }] = s.sent;
	assert.deepEqual(options, { deliverAs: "followUp", expandPromptTemplates: false });
	assert.match(content, /^Draw a session icon for Sam: a sleepy cloud\nCall draw_icon/);
	assert.doesNotMatch(content, /Eric/i);
	for (const limit of ["16384 bytes", "1-32 layers", "400 commands", "4000 points", "8 expressions", "240 chars"]) assert.ok(content.includes(limit));
});

async function draftSession(t) {
	const path = join(home, "draft.sock");
	process.env.BOTSUN_OWNER_SOCK = path;
	const lines = [];
	let sock;
	const server = createServer((peer) => {
		sock = peer;
		createInterface({ input: peer }).on("line", (line) => lines.push(JSON.parse(line)));
	});
	await new Promise((r) => server.listen(path, r));
	const mod = await mount();
	const s = stubPi();
	s.pi.getSessionName = () => undefined;
	await mod.default(s.pi);
	t.after(async () => {
		await s.fire("session_shutdown", { reason: "quit" });
		sock?.destroy();
		server.close();
	});
	const tool = s.tools.find((t) => t.name === "draw_icon");
	assert.ok(tool);
	const draw = (json) => tool.execute("call", { json });
	assert.deepEqual((await draw("{}")).details, { ok: false, error: "Botsun not connected" });
	const { ctx } = stubCtx({ mode: "tui", sessionManager: { getSessionFile: () => join(home, "draft.jsonl"), getSessionId: () => "draft" } });
	await s.fire("session_start", { reason: "startup" }, ctx);
	await until(() => lines.some((l) => l.type === "hello"));
	const conn = globalThis[Symbol.for("botsun-owner.v1")];
	const drafts = () => lines.filter((l) => l.type === "icon_draft");
	return { s, ctx, draw, drafts, mod, conn, sock, lines };
}

async function icons(t, enabled = true) {
	const { s, ctx, mod, conn, lines, sock } = await draftSession(t);
	const down = (type, fields) => {
		const line = JSON.stringify({ v: 1, type, ...fields });
		if (type === "features" || type === "icon_sets") return mod.serverLine(conn, line);
		return sock.write(line + "\n");
	};
	const page = (fields) => down("icon_sets", { first: true, last: true, sets: [], drafts: [], members: [], overrides: [], ...fields });
	const tool = (name) => s.tools.findLast((x) => x.name === name);
	const run = (name, args = {}) => tool(name).execute("call", args).then((r) => JSON.parse(r.content[0].text));
	const next = async (type) => {
		await until(() => lines.some((l) => l.type === type));
		return lines.splice(lines.findIndex((l) => l.type === type), 1)[0];
	};
	const notes = [], ui = { notify: (text) => notes.push(text) };
	const cmd = (name, args = "") => s.commands.get(name).handler(args, { ...ctx, ui });
	down("features", { features: enabled ? ["icon_sets"] : ["model_pages"] });
	if (enabled) assert.ok(tool("list_icon_sets"));
	return { down, page, tool, run, next, notes, ui, cmd, sent: s.sent, lines,
		end: () => s.fire("agent_end", { messages: [] }, ctx), receive: (line) => mod.serverLine(conn, line) };
}
const birds = { id: "a", name: "Sea Birds", created_at: "2026-02" };
const gull = { set_id: "a", slug: "gull", label: "Gull", motion: "bounce", palette: ["ink"] };

test("v2 icons publish only complete snapshots and list hidden looks", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds] });
	assert.deepEqual((await p.run("list_icon_sets")).sets, [birds]);
	p.page({ last: false, sets: [{ id: "lost", name: "Lost" }] });
	p.page({ last: false, sets: [birds], members: [gull] });
	assert.deepEqual((await p.run("list_icon_sets")).members, []);
	p.page({ first: false, drafts: [{ slug: "owl" }], overrides: [{ kind: "hide_look", key: "retro.slime" }] });
	const list = await p.run("list_icon_sets");
	assert.deepEqual(list.sets, [birds]);
	assert.deepEqual(list.members, [gull]);
	assert.equal(list.drafts[0].slug, "owl");
	assert.equal(list.overrides[0].key, "retro.slime");
	await p.cmd("icon-sets");
	assert.match(p.notes[0], /Sea Birds.*Gull/s);
});

test("v2 icons gate tools and retain old host batches", async (t) => {
	const p = await icons(t, false);
	assert.equal(p.tool("list_icon_sets"), undefined);
	assert.equal(p.tool("icon_set_op"), undefined);
	assert.deepEqual(Object.keys(p.tool("draw_icon").parameters.properties), ["json"]);
	await p.cmd("icon-set", "birds 17");
	assert.match(p.sent[0].content, /Draw 6 related.*16384 bytes/s);
	p.down("features", { features: ["icon_sets"] });
	assert.ok(p.tool("icon_set_op"));
	p.down("features", { features: [] });
	assert.equal(p.tool("draw_icon").parameters.properties.set, undefined);
	assert.equal((await p.run("list_icon_sets")).ok, false);
});

test("v2 icons match op replies and forbid other operations", async (t) => {
	const p = await icons(t);
	for (const op of ["restore", "empty_trash", "private", "redraw"]) assert.equal((await p.run("icon_set_op", { op })).ok, false);
	// Deleting is the phone's alone: pi never offers it, by id or by slug.
	assert.ok(!JSON.stringify(p.tool("icon_set_op").parameters.properties.op).includes("delete"));
	for (const ask of [{ op: "delete", id: "set-1" }, { op: "delete", slug: "kingboo" }]) assert.equal((await p.run("icon_set_op", ask)).ok, false);
	const pending = p.run("icon_set_op", { op: "create", name: "Clouds" });
	const line = await p.next("icon_op");
	assert.equal(line.name, "Clouds");
	assert.equal(line.op, "create");
	p.down("icon_op", { req: "other", ok: false, error: "wrong" });
	p.down("icon_op", { req: line.req, ok: true, id: "cloud" });
	assert.deepEqual(await pending, { ok: true, id: "cloud" });
});

test("v2 icons time out unanswered operations", async (t) => {
	const p = await icons(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const pending = p.run("icon_set_op", { op: "hide_builtin", key: "retro" });
	t.mock.timers.tick(15000);
	assert.match((await pending).error, /No .*response/);
});

test("v2 icons target sets, preserve bytes and carry style on replacement", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds], members: [gull] });
	const json = "é".repeat(32768);
	const result = p.run("draw_icon", { json, replaces: "gull" });
	const d = await p.next("icon_draft");
	assert.equal(d.json, json);
	assert.equal(d.target_set, "a");
	assert.equal(d.replaces, "gull");
	p.down("icon_draft", { req: d.req, ok: true, slug: "gull" });
	assert.deepEqual((await result).style.members, [gull]);
	assert.match((await p.run("draw_icon", { json: json + "x" })).error, /65536/);
});

test("v2 icons reuse a destination by case-insensitive name", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds], members: [gull] });
	const pending = p.run("draw_icon", { json: "{}", set: "sEA bIRDS" });
	const draft = await p.next("icon_draft");
	assert.equal(draft.target_set, birds.id);
	p.down("icon_draft", { req: draft.req, ok: true, slug: "owl" });
	assert.deepEqual((await pending).style.members, [gull]);
});

test("v2 icons create one destination by name and clamp batches", async (t) => {
	const p = await icons(t);
	await p.cmd("icon-set", "birds 0");
	assert.match(p.sent[0].content, /Draw 2 related/);
	await p.cmd("icon-set", "birds 20");
	assert.match(p.sent[1].content, /Draw 12 related.*65536.*2000 commands.*8000 points/s);
	const result = p.run("draw_icon", { json: "{}", set: "Birds", replaces: "retro.slime" });
	const other = p.run("draw_icon", { json: "{}", set: "birds" });
	const op = await p.next("icon_op");
	assert.equal(op.name, "Birds");
	p.down("icon_op", { req: op.req, ok: true, id: "new" });
	const d = await p.next("icon_draft");
	assert.equal(d.of, 12);
	assert.match(d.set, /^[0-9a-f]{32}$/);
	assert.equal(d.target_set, "new");
	assert.equal(d.replaces, "retro.slime");
	assert.equal(p.lines.filter((l) => l.type === "icon_op").length, 0);
	const second = await p.next("icon_draft");
	assert.equal(second.target_set, "new");
	p.down("icon_draft", { req: second.req, ok: true, slug: "owl" });
	assert.equal((await other).ok, true);
	p.down("icon_draft", { req: d.req, ok: true, slug: "gull" });
	assert.equal((await result).ok, true);
});

test("v2 icons clean operation errors and paths", async (t) => {
	const p = await icons(t);
	const pending = p.run("icon_set_op", { op: "create", name: "Clouds" });
	const { req } = await p.next("icon_op");
	p.down("icon_op", { req, ok: false, error: "\n\u202e" + "x".repeat(250), path: "\t\u2028" + "y".repeat(150) });
	assert.deepEqual(await pending, { ok: false, error: "x".repeat(200), path: "y".repeat(120) });
});

test("v2 icons discard snapshots exceeding 5000 combined rows", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds] });
	for (let i = 0; i < 50; i++) assert.ok(p.page({ first: !i, last: false, drafts: Array(100).fill({ slug: "owl" }) }));
	assert.equal(p.page({ first: false, sets: [birds] }), false);
	assert.equal(p.page({ first: false }), false);
	assert.deepEqual((await p.run("list_icon_sets")).drafts, []);
});

test("v2 icons accept draft replies at exactly 4096 bytes", async (t) => {
	const p = await icons(t);
	const pending = p.run("draw_icon", { json: "{}" });
	const { req } = await p.next("icon_draft");
	const line = JSON.stringify({ v: 1, type: "icon_draft", req, ok: true, slug: "owl" });
	assert.equal(p.receive(line.padEnd(4097)), false);
	assert.ok(p.receive(line.padEnd(4096)));
	assert.equal((await pending).ok, true);
});

test("v2 icons report a create after turn end without sending a stale draft", async (t) => {
	const p = await icons(t);
	const pending = p.run("draw_icon", { json: "{}", set: "Birds" });
	const { req } = await p.next("icon_op");
	await p.end();
	p.down("icon_op", { req, ok: true, id: "new" });
	const answer = await pending;
	assert.equal(answer.id, "new");
	assert.match(answer.note, /not sent/);
	assert.ok(!p.lines.some((l) => l.type === "icon_draft"));
});

test("v2 icons cache created sets across turns before a snapshot", async (t) => {
	const p = await icons(t);
	const pending = p.run("icon_set_op", { op: "create", name: "Birds" });
	const { req } = await p.next("icon_op");
	p.down("icon_op", { req, ok: true, id: "new" });
	await pending;
	await p.end();
	assert.equal((await p.run("list_icon_sets")).sets[0].id, "new");
	const draw = p.run("draw_icon", { json: "{}", set: "birds" });
	const d = await p.next("icon_draft");
	assert.equal(d.target_set, "new");
	p.down("icon_draft", { req: d.req, ok: true, slug: "owl" });
	assert.ok((await draw).ok);
});

test("v2 icons add ignores short prefixes", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds, { id: "b", name: "Dragons" }] });
	await p.cmd("icon-add", "dr racer");
	assert.match(p.sent[0].content, /Sea Birds: dr racer/);
});

test("v2 icons add normalizes set whitespace before consuming words", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds, { id: "b", name: "  Sea   Lions " }] });
	await p.cmd("icon-add", "sea lions 3 sleepy");
	assert.match(p.sent[0].content, /Draw 3 .*: sleepy.*set ID b/);
});

test("v2 icons add picks newest or asks about ambiguity", async (t) => {
	const p = await icons(t);
	p.page({ sets: [birds, { id: "b", name: "Sea Lions", created_at: "2026-01" }], members: [gull] });
	await p.cmd("icon-add", "20 penguins");
	assert.match(p.sent[0].content, /12.*Sea Birds.*penguins.*bounce/s);
	let choices;
	p.ui.select = async (_, options) => { choices = options; return options[1]; };
	await p.cmd("icon-add", "Sea 0 sleepy");
	assert.equal(choices.length, 2);
	assert.match(p.sent[1].content, /1.*Sea Lions.*sleepy/s);
	const result = p.run("draw_icon", { json: "{}" });
	const d = await p.next("icon_draft");
	assert.equal(d.target_set, "b");
	assert.equal(d.of, 1);
	p.down("icon_draft", { req: d.req, ok: true, slug: "lion" });
	assert.equal((await result).ok, true);
});

async function iconSet(t, args = "sea birds 2") {
	const { s, ctx, draw, drafts, mod, conn, sock, lines } = await draftSession(t);
	await s.commands.get("icon-set").handler(args, ctx);
	const submit = async (slug) => {
		const index = drafts().length;
		const result = draw("{}");
		await until(() => drafts().length > index);
		const line = drafts()[index];
		const answer = slug ? { ok: true, slug } : { ok: false, error: "invalid" };
		mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon_draft", req: line.req, ...answer }));
		assert.deepEqual((await result).details, answer);
		return line;
	};
	return { s, ctx, submit, sock, lines };
}

function ungrouped(line) {
	assert.equal("set" in line, false);
	assert.equal("of" in line, false);
}

for (const [suffix, n] of [["", 4], [" 3", 3], [" 1", 2], [" 9", 6]]) {
	test(`/icon-set parses ${suffix || "default"} and tags only the wire request`, async (t) => {
		const { s, submit } = await iconSet(t, `sea birds${suffix}`);
		const line = await submit("tern");
		assert.match(line.set, /^[a-f0-9]{32}$/);
		assert.equal(line.of, n);
		const [{ content, options }] = s.sent;
		assert.ok(content.startsWith(`Draw ${n} related icons for sea birds:`));
		assert.ok(!content.includes(line.set));
		assert.match(content, /too many draft requests.*Botsun alerts once when the set is done or after a long pause\.$/);
		assert.deepEqual(options, { deliverAs: "followUp", expandPromptTemplates: false });
	});
}

test("/icon-set keeps the same set id for retries and new names", async (t) => {
	const { submit } = await iconSet(t);
	const first = await submit("tern");
	assert.match(first.set, /^[a-f0-9]{32}$/);
	assert.equal((await submit("tern")).set, first.set);
	assert.equal((await submit("gull")).set, first.set);
});

test("/icon-set keeps tagging requests after refusals and n successful slugs", async (t) => {
	const { submit } = await iconSet(t);
	const first = await submit("tern");
	assert.equal(first.of, 2);
	assert.equal((await submit()).set, first.set);
	assert.equal((await submit("gull")).set, first.set);
	const extra = await submit();
	assert.equal(extra.set, first.set);
	assert.equal(extra.of, 2);
});

test("/icon-set tags a redraw after the set fills", async (t) => {
	const { submit } = await iconSet(t);
	const first = await submit("tern");
	await submit("gull");
	const redraw = await submit("tern");
	assert.equal(redraw.set, first.set);
	assert.equal(redraw.of, 2);
});

test("/icon-set clears on disconnect", async (t) => {
	const { submit, sock, lines } = await iconSet(t);
	assert.equal((await submit("tern")).of, 2);
	sock.destroy();
	await until(() => lines.filter((l) => l.type === "hello").length === 2);
	ungrouped(await submit("auk"));
});

test("/icon-set clears on agent_end", async (t) => {
	const { s, ctx, submit } = await iconSet(t);
	assert.equal((await submit("tern")).of, 2);
	await s.fire("agent_end", { messages: [] }, ctx);
	ungrouped(await submit("auk"));
});

test("/icon-new sends no set fields even after an unfinished set", async (t) => {
	const { s, ctx, submit } = await iconSet(t);
	assert.equal((await submit("tern")).of, 2);
	await s.commands.get("icon-new").handler("a moon", ctx);
	ungrouped(await submit("moon"));
});

test("draw_icon rejects oversized documents before sending", async (t) => {
	const { draw, drafts } = await draftSession(t);
	const result = draw("é".repeat(8193));
	assert.equal(drafts().length, 0);
	assert.match((await result).details.error, /16384 bytes/);
});

test("draw_icon bounds the document, routes answers by req and clears waits on timeout, disconnect and handoff", async (t) => {
	const { s, ctx, draw, drafts, mod, conn, sock, lines } = await draftSession(t);
	const first = draw("{}\n"), second = draw("bad");
	await until(() => drafts().length === 2);
	const [a, b] = drafts();
	assert.match(a.req, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.notEqual(a.req, b.req);
	assert.deepEqual(a, { v: 1, type: "icon_draft", pid: process.pid, at: new Date(a.at).toISOString(), name: mod.currentName(conn), req: a.req, json: "{}\n" });
	const reply = (req, fields) => mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon_draft", req, ...fields }));
	const success = { ok: true, slug: "dot" }, failure = { ok: false, error: "required", path: "format" };
	assert.equal(reply("unknown", success), false);
	for (const bad of [{ ok: 1 }, { ok: true }, { ok: true, slug: "../bad" }, { ok: false, error: 42 }, { ...failure, path: [] }, { ...failure, error: "é".repeat(2048) }]) {
		assert.equal(reply(a.req, bad), false);
	}
	assert.equal(reply(b.req, { ok: false, error: "\r\n\x1b" + "a".repeat(240), path: "\0\u202e" + "b".repeat(140) }), true);
	assert.equal(reply(b.req, success), false);
	assert.deepEqual(JSON.parse((await second).content[0].text), { ok: false, error: "a".repeat(200), path: "b".repeat(120) });
	assert.equal(conn.drafts.size, 1);
	sock.write(JSON.stringify({ v: 1, type: "icon_draft", req: a.req, ...success }) + "\n");
	assert.deepEqual((await first).details, success);

	const exact = "é".repeat(8192);
	assert.match((await draw(exact + "x")).details.error, /16384 bytes/);
	assert.equal(conn.drafts.size, 0);
	const full = draw(exact);
	await until(() => drafts().length === 3);
	assert.equal(drafts()[2].json, exact);
	const disabled = { ok: false, error: "custom icons disabled" };
	assert.equal(reply(drafts()[2].req, disabled), true);
	assert.deepEqual((await full).details, disabled);

	t.mock.timers.enable({ apis: ["setTimeout"] });
	const timeout = draw("{}");
	t.mock.timers.tick(14999);
	assert.equal(conn.drafts.size, 1);
	t.mock.timers.tick(1);
	assert.equal(conn.drafts.size, 0);
	t.mock.timers.reset();
	assert.equal((await timeout).details.error, "No draft response from Botsun");
	const lost = [draw("{}"), draw("{}")];
	await until(() => drafts().length === 6);
	sock.destroy();
	await until(() => conn.drafts.size === 0);
	for (const result of await Promise.all(lost)) assert.match(result.details.error, /disconnected/);
	await until(() => lines.filter((l) => l.type === "hello").length === 2);
	const detached = draw("{}");
	await s.fire("session_shutdown", { reason: "reload" });
	assert.equal(conn.drafts.size, 0);
	assert.match((await detached).details.error, /disconnected/);
	await s.fire("session_start", { reason: "reload" }, ctx);
});

// Another connection's answer, or a replay, says nothing about this command: only the id it sent
// is taken. What an answer says the look is is checked against the catalog, as the icons line is.
// The wire is any same-user process on the owner socket, so its text is never shown as it came.
test("an icon answer is taken only for its own id, and what it says is checked", async () => {
	const mod = await mount();
	const { conn, out } = waiting("ab".repeat(8));
	const answer = (over) => JSON.stringify({ v: 1, type: "icon", id: conn.iconWait.id, ok: true, look: "heart", ...over });
	assert.equal(mod.serverLine(conn, answer({ id: "cd".repeat(8) })), false, "another id is not this command's answer");
	assert.deepEqual(out, []);
	assert.ok(conn.iconWait, "a wrong id leaves the wait where it was");

	conn.icons = { shapes: ["ghost"], sets: {}, colors: ["pink"] };
	assert.equal(mod.serverLine(conn, answer({ look: "heart", color: "plaid" })), true);
	assert.deepEqual(out, [{ ok: true, look: null, color: null, unset: false, cleared: false }], "neither is in the catalog");
	assert.deepEqual(conn.icon, { look: null, color: null });

	const valid = waiting("ef".repeat(8));
	valid.conn.icons = { shapes: ["heart"], sets: { hyrule: ["fairy"] }, colors: ["pink"] };
	assert.equal(mod.serverLine(valid.conn, JSON.stringify({ v: 1, type: "icon", id: "ef".repeat(8), ok: true, look: "hyrule.fairy", color: "pink" })), true);
	assert.deepEqual(valid.out, [{ ok: true, look: "hyrule.fairy", color: "pink", unset: false, cleared: false }]);
});

test("an icon answer's error is stripped of control and bidi characters, and capped", async () => {
	const mod = await mount();
	const refused = (error) => {
		const { conn, out } = waiting("ab".repeat(8));
		assert.equal(mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon", id: "ab".repeat(8), ok: false, error })), true);
		return out[0];
	};
	const BAD = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

	const stripped = refused(`\u001b[2Jbad\u202e\r\n${"x".repeat(200)}`);
	assert.equal(stripped.ok, false);
	assert.equal(stripped.error.length, 80, "one TUI line long");
	assert.equal(BAD.test(stripped.error), false, "no control or direction character survives");
	assert.match(stripped.error, /^\[2Jbadx+$/, "the plain text is kept, in order");
	assert.equal(refused(`\u0000\u202e\u2066`).error, "Botsun refused the icon", "nothing left to say");
	assert.equal(refused(undefined).error, "Botsun refused the icon");
});

// A name picked while Botsun is away (or before the session's file is written) keeps its look:
// held on the connection and sent, if_unset, once Botsun can take it. A look saved there, or one
// Botsun doesn't offer, drops it; so does another session's.
test("a suggestion made while Botsun is away is held, and goes once it can take it", async () => {
	delete process.env.PI_CODING_AGENT_DIR;
	const mod = await mount();
	const sent = [];
	const file = join(home, "held.jsonl");
	const conn = {
		connected: false, closed: false, sessionId: "sid-h", boundId: null, sessionFile: file, cwd: "/tmp/work/proj",
		sessionName: () => undefined, sock: { write: (l) => sent.push(JSON.parse(l)) },
	};
	mod.suggestIconLine(conn, { look: "heart", color: "pink", sessionId: "sid-h" });
	mod.suggestIconLine(conn, { look: "ghost", sessionId: "sid-other" });
	assert.deepEqual(conn.iconSuggested, { look: "heart", color: "pink", sessionId: "sid-h" }, "held, and another session's is not this one's");

	conn.connected = true;
	conn.boundId = "sid-h";
	assert.equal(mod.serverLine(conn, JSON.stringify(CATALOG)), true);
	assert.equal(sent.length, 0, "the session's file isn't written yet: still held");
	writeFileSync(file, "{}\n");
	mod.serverLine(conn, JSON.stringify(CATALOG));
	assert.equal(sent.length, 1);
	assert.deepEqual([sent[0].type, sent[0].look, sent[0].color, sent[0].if_unset], ["icon", "heart", "pink", true]);
	assert.equal(conn.iconSuggested, undefined);
	mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon", id: sent[0].id, ok: true, look: "heart", color: "pink" }));
	assert.deepEqual(conn.icon, { look: "heart", color: "pink" }, "Botsun's answer is the session's look");

	// Botsun's words for its looks are kept on disk, for a name picked offline next time.
	mod.serverLine(conn, JSON.stringify(LOOKS));
	assert.deepEqual(readLookNotes(), { heart: "a heart", "hyrule.fairy": "a tiny winged fairy" });

	// A look saved there already: the held one is dropped, never sent.
	const saved = { ...conn, icon: undefined, iconWait: undefined, iconSuggested: undefined };
	sent.length = 0;
	const away = { ...saved, connected: false };
	mod.suggestIconLine(away, { look: "heart" });
	away.connected = true;
	mod.serverLine(away, JSON.stringify({ ...CATALOG, look: "ghost", color: "mint" }));
	assert.equal(away.iconSuggested, undefined);
	assert.equal(sent.length, 0, "a saved look is never covered");

	// A look this Botsun doesn't offer (the export here is newer, say): dropped.
	const other = { ...saved, connected: false };
	mod.suggestIconLine(other, { look: "nature.cactus" });
	other.connected = true;
	mod.serverLine(other, JSON.stringify(CATALOG));
	assert.equal(other.iconSuggested, undefined);
	assert.equal(sent.length, 0);
});

// After /new a `session` line names the conversation, not a hello: boundId stays null until the next one.
test("a pick or suggestion after /new goes with the first message, not the next hello", async () => {
	const mod = await mount();
	const sent = [];
	const file = join(home, "after-new.jsonl");
	const conn = {
		connected: true, closed: false, sessionId: "sid-n", boundId: null, launch: null, sessionFile: file, icons: takeCatalog(CATALOG),
		cwd: "/tmp/work/proj", sessionName: () => undefined, sock: { write: (l) => sent.push(JSON.parse(l)) },
	};
	mod.pickIconLine(conn, { look: "ghost", color: "mint", sessionId: "sid-n" });
	assert.equal(sent.length, 0, "the session's file isn't written yet");
	writeFileSync(file, "{}\n");
	mod.serverLine(conn, JSON.stringify(CATALOG));
	assert.deepEqual(sent.map(({ look, color, if_unset }) => ({ look, color, if_unset })), [{ look: "ghost", color: "mint", if_unset: undefined }]);
	mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon", id: sent[0].id, ok: true, look: "ghost", color: "mint" }));

	const fresh = { ...conn, icon: undefined, iconWait: undefined };
	mod.suggestIconLine(fresh, { look: "heart", sessionId: "sid-n" });
	assert.deepEqual([sent.length, sent[1].look, sent[1].if_unset], [2, "heart", true]);

	// A sandbox's pi in another conversation than its own: Botsun saves no icon for it, so it still waits.
	const sandbox = { ...fresh, iconWait: undefined, launch: { id: "sandbox-x", file: null } };
	mod.pickIconLine(sandbox, { look: "heart", sessionId: "sid-n" });
	assert.equal(sent.length, 2);
});

// What botsun-owner can't take now (its own /icon in flight, another session, a look its catalog
// doesn't offer) says so, so the footer falls back to Botsun's word instead of keeping a look
// nothing holds.
test("a pick or suggestion botsun-owner can't take now is refused, not silently held", async () => {
	const mod = await mount();
	const conn = { connected: true, closed: false, sessionId: "sid-r", boundId: "sid-r", sock: { write: () => {} }, sessionName: () => undefined };
	conn.iconPicking = true;
	assert.equal(mod.pickIconLine(conn, { look: "heart" }), false, "its own /icon in flight");
	assert.equal(mod.suggestIconLine(conn, { look: "heart" }), false);
	assert.equal(conn.iconPending, undefined);
	delete conn.iconPicking;
	assert.equal(mod.pickIconLine({ ...conn, closed: true }, { look: "heart" }), false, "closed");
	assert.equal(mod.pickIconLine(undefined, { look: "heart" }), false, "no connection");
	assert.equal(mod.pickIconLine(conn, { look: "heart", sessionId: "sid-other" }), false, "another session's");
	conn.icons = takeCatalog(CATALOG);
	assert.equal(mod.pickIconLine(conn, { look: "nature.cactus" }), false, "a look the catalog doesn't offer");
	assert.equal(mod.pickIconLine(conn, { look: "ghost", color: "mint" }), true, "held for Botsun");
	assert.deepEqual(conn.iconPending, { request: { kind: "set", look: "ghost", color: "mint" }, before: undefined });
});

// /icon with Botsun away picks from its export here, shows it in the session at once, and holds it
// for Botsun, which gets it as a plain pick (it replaces a saved look) once it's back.
test("/icon works offline and the pick goes to Botsun once it's back", async () => {
	const icons = join(home, "export");
	mkdirSync(icons, { recursive: true });
	writeFileSync(join(icons, "manifest.json"), JSON.stringify({ colors: ["pink", "mint"], looks: { heart: {}, ghost: {}, "hyrule.fairy": {} } }));
	process.env.BOTSUN_OWNER_SOCK = join(home, "nobody-home.sock");
	const mod = await mount();
	const s = stubPi();
	s.pi.getSessionName = () => undefined;
	await mod.default(s.pi);
	const notes = [];
	const ctx = {
		cwd: "/tmp/work/proj", hasUI: true, mode: "tui",
		sessionManager: { getSessionFile: () => join(home, "off.jsonl"), getSessionId: () => "sid-off" },
		ui: { notify: (text, level) => notes.push([level, text]), select: async () => undefined, setStatus: () => {}, setWidget: () => {} },
	};
	const set = [];
	s.pi.events.on("session-icon:set", (v) => set.push(v));
	await s.fire("session_start", { reason: "startup" }, ctx);
	const icon = s.commands.get("icon");
	try {
		delete process.env.BOTSUN_ICONS_DIR;
		process.env.BOTSUN_ICONS_DIR = join(home, "no-export");
		await icon.handler("heart pink", ctx);
		assert.deepEqual(notes.at(-1), ["error", "/icon needs Botsun or its icon export (~/.local/share/botsun/icons)"]);

		process.env.BOTSUN_ICONS_DIR = icons;
		assert.deepEqual(icon.getArgumentCompletions("hy").map((c) => c.value), ["hyrule.fairy"], "completes from the export");
		await icon.handler("hyrule.fairy pink", ctx);
		assert.deepEqual(set, [{ look: "hyrule.fairy", color: "pink", held: true, sessionId: "sid-off" }], "held here, and said so");
		assert.deepEqual(notes.at(-1), ["info", "icon: hyrule.fairy, pink (Botsun gets it when it's back)"]);
		await icon.handler("nope", ctx);
		assert.deepEqual(notes.at(-1), ["error", "unknown look"]);
		await icon.handler("heart plaid", ctx);
		assert.deepEqual(notes.at(-1), ["error", "unknown color"]);
		assert.equal(set.length, 1);
	} finally {
		await s.fire("session_shutdown", { reason: "quit" });
		delete process.env.BOTSUN_ICONS_DIR;
	}

	// The held pick, on the wire: sent once bound and written, not if_unset, over Botsun's saved look.
	const sent = [];
	const file = join(home, "pick.jsonl");
	writeFileSync(file, "{}\n");
	const conn = {
		connected: false, closed: false, sessionId: "sid-p", boundId: null, sessionFile: file, cwd: "/tmp/work/proj",
		sessionName: () => undefined, sock: { write: (l) => sent.push(JSON.parse(l)) },
	};
	mod.pickIconLine(conn, { look: "hyrule.fairy", color: "pink", sessionId: "sid-p" });
	assert.equal(sent.length, 0, "away: held");
	conn.connected = true;
	conn.boundId = "sid-p";
	const announced = [];
	s.pi.events.on("botsun:icon", (v) => announced.push(v));
	mod.serverLine(conn, JSON.stringify({ ...CATALOG, look: "ghost", color: "mint" }));
	assert.equal(sent.length, 1);
	assert.deepEqual([sent[0].look, sent[0].color, sent[0].if_unset], ["hyrule.fairy", "pink", undefined]);
	assert.deepEqual(conn.icon, { look: "ghost", color: "mint" }, "Botsun's saved look, kept for a refusal");
	mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon", id: sent[0].id, ok: true, look: "hyrule.fairy", color: "pink" }));
	assert.deepEqual(conn.icon, { look: "hyrule.fairy", color: "pink" });

	// Automatic goes as a clear; a look this Botsun doesn't offer is dropped.
	mod.pickIconLine(conn, { look: null });
	assert.equal(sent.at(-1).clear, true);
	mod.serverLine(conn, JSON.stringify({ v: 1, type: "icon", id: sent.at(-1).id, ok: true, look: null }));
	const before = sent.length;
	mod.pickIconLine(conn, { look: "nature.cactus" });
	assert.equal(sent.length, before);
	assert.equal(conn.iconPending, undefined);
});
