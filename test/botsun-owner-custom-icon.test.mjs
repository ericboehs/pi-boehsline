/**
 * Custom looks in /icon and in what botsun-owner announces: a temp Unix socket stands in for
 * Botsun, HOME is a temp dir.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { iconCompletions, labelOf, looksOf, takeCatalog, withCustom, withoutCustom } from "../lib/icon-catalog.ts";
import { pickIcon } from "../lib/icon-picker.ts";
import { namingCatalog } from "../lib/icon-suggestion.ts";
import { stubPi } from "./helpers/stub-pi.mjs";

const home = mkdtempSync(join(tmpdir(), "botsun-custom-icon-"));
process.env.HOME = home;
process.env.BOEHSLINE_CONFIG = join(home, "boehsline.json");
process.env.XDG_STATE_HOME = join(home, "state");
process.env.BOTSUN_OWNER_RETRY_MS = "50";
process.env.BOTSUN_ICON_IMAGES = "0";
process.env.BOEHSLINE_ENABLE = "botsun-owner";
for (const name of ["TMUX", "TMUX_PANE", "PI_SUBAGENT_CHILD", "BOTSUN_OWNER_DEBUG"]) delete process.env[name];
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const until = async (ok) => {
	for (let i = 0; i < 400; i++) {
		if (ok()) return;
		await new Promise((r) => setTimeout(r, 5));
	}
	assert.fail("never happened");
};

const LINE = { v: 1, type: "icons", shapes: ["ghost"], sets: { retro: ["slime"], custom: ["earl"] }, colors: ["pink", "mint"] };
const drawn = (name) => join(home, ".local/share/botsun/icon-strips", `1-${createHash("sha256").update(name).digest("hex")}-pink-83.png`);
const strip = (name) => ({ path: drawn(name), frame_ms: 83 });
const picture = (name) => ({ path: drawn(name), frameMs: 83 });
const member = (slug, label) => ({ slug, label, set_id: "mine", palette: [], motion: "still" });
const PAGE = { v: 1, type: "icon_sets", first: true, last: true, sets: [{ id: "mine", name: "My Icons" }], members: [member("earl", "Earl"), member("dot", "Sleepy Dot")], drafts: [], overrides: [] };

test("the catalog takes custom looks and labels from the pages, past what the line had room for", () => {
	const line = takeCatalog(LINE);
	const catalog = withCustom(line, [...PAGE.members, member("two", "Earl"), member("ghosty", "ghost"), member("Bad.Slug", "x"), member("esc", "\u001b\u202e"), member("auto", "automatic")]);
	assert.deepEqual(looksOf(catalog), ["ghost", "retro.slime", "custom.earl", "custom.dot", "custom.two", "custom.ghosty", "custom.esc", "custom.auto"]);
	assert.equal(labelOf(catalog, "custom.auto"), "automatic (custom.auto)", "nor for the picker's own choice");
	assert.deepEqual(line.sets.custom, ["earl"], "the line's own catalog is left as it was");
	assert.equal(labelOf(catalog, "custom.dot"), "Sleepy Dot");
	assert.equal(labelOf(catalog, "custom.earl"), "Earl (custom.earl)", "two of a name say which");
	assert.equal(labelOf(catalog, "custom.ghosty"), "ghost (custom.ghosty)", "a label can't pass for another look");
	assert.equal(labelOf(catalog, "custom.esc"), "custom.esc", "nothing left to show");
	assert.equal(labelOf(catalog, "retro.slime"), "retro.slime");
	assert.deepEqual(looksOf(withoutCustom(catalog)), ["ghost", "retro.slime"]);
	assert.equal(withCustom(takeCatalog({ ...LINE, sets: { retro: ["slime"] } }), []).sets.custom, undefined);
});

test("labels that collide, or read as another with its id, stay separate choices", async () => {
	const catalog = withCustom(takeCatalog({ ...LINE, sets: { custom: ["a"] } }), [member("a", "Earl"), member("b", "Earl"), member("c", "Earl (custom.a)"), member("d", "Earl (custom.a) (custom.c)")]);
	const looks = looksOf(catalog);
	const called = looks.map((look) => labelOf(catalog, look));
	assert.deepEqual(called, ["ghost", "Earl (custom.a)", "Earl (custom.b)", "Earl (custom.a) (custom.c)", "Earl (custom.a) (custom.c) (custom.d)"]);
	for (const [i, label] of called.entries()) {
		const ctx = { ui: { notify: () => {}, select: async (title, options) => (title === "Session icon" ? (assert.deepEqual(options, [...called, "automatic"]), label) : "pink") } };
		assert.deepEqual(await pickIcon(ctx, catalog), { kind: "set", look: looks[i], color: "pink" });
	}
});

test("completions find a custom look by its label, slug or id, and give its id", () => {
	const catalog = withCustom(takeCatalog(LINE), PAGE.members);
	for (const typed of ["sleepy", "do", "custom.d"]) {
		assert.deepEqual(iconCompletions(typed, catalog), [{ value: "custom.dot", label: "Sleepy Dot", description: "custom.dot" }], typed);
	}
	assert.deepEqual(iconCompletions("custom.dot p", catalog).map((c) => c.value), ["custom.dot pink"]);
});

test("/icon offers custom looks by label, sets custom.<slug>, and the picture follows", async (t) => {
	const lines = [];
	let sock;
	const say = (msg) => sock.write(`${JSON.stringify(msg)}\n`);
	const path = join(home, "owner.sock");
	const srv = createServer((c) => {
		sock = c;
		createInterface({ input: c }).on("line", (raw) => {
			const msg = JSON.parse(raw);
			lines.push(msg);
			if (msg.type === "hello") {
				say({ v: 1, type: "features", features: ["icon_sets"] });
				say(PAGE);
				say({ ...LINE, look: "custom.earl", color: "pink", strip: strip("one") });
			}
			if (msg.type === "icon") say({ v: 1, type: "icon", id: msg.id, ok: true, look: msg.look, color: msg.color ?? "pink" });
		});
	});
	await new Promise((r) => srv.listen(path, r));
	t.after(() => {
		sock?.destroy();
		srv.close();
	});
	process.env.BOTSUN_OWNER_SOCK = path;
	const mod = await import(`../extensions/opt-in/botsun-owner/index.ts?t=${Math.random()}`);
	const s = stubPi();
	s.pi.getSessionName = () => undefined;
	await mod.default(s.pi);
	const sessionFile = join(home, "sessions", "a.jsonl");
	mkdirSync(join(home, "sessions"), { recursive: true });
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sid-a" })}\n`);
	const picks = [];
	const notes = [];
	const answers = ["Sleepy Dot", "mint"];
	const ctx = {
		cwd: home, hasUI: true, mode: "tui",
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "sid-a" },
		ui: { notify: (text) => notes.push(text), select: async (_title, options) => (picks.push(options), answers.shift()), setStatus: () => {}, setWidget: () => {} },
	};
	const announced = [];
	s.pi.events.on("botsun:icon", (v) => announced.push(v));
	await s.fire("session_start", { reason: "startup" }, ctx);
	t.after(() => s.fire("session_shutdown", { reason: "quit" }, ctx));
	await until(() => announced.length > 0);
	assert.deepEqual(announced, [{ look: "custom.earl", color: "pink", strip: picture("one") }]);
	assert.deepEqual(namingCatalog().looks.map((l) => l.id), ["ghost", "retro.slime"], "a session isn't named into a custom look");

	say({ ...LINE, look: "custom.earl", color: "pink", strip: strip("two") });
	await until(() => announced.length > 1);
	assert.deepEqual(announced.at(-1).strip, picture("two"), "a redraw under the same name");
	const asked = [];
	for (const sessionId of ["sid-a", "sid-b"]) s.pi.events.emit("botsun:icon-query", { sessionId, reply: (v) => asked.push(v) });
	assert.deepEqual(asked, [{ look: "custom.earl", color: "pink", strip: picture("two") }], "and only for its own session");

	const icon = s.commands.get("icon");
	await icon.handler("custom.earl pink", ctx);
	assert.equal(announced.length, 2, "the same look again keeps its picture: Botsun won't repeat the line");

	await icon.handler("", ctx);
	assert.deepEqual(picks[0], ["ghost", "retro.slime", "Earl", "Sleepy Dot", "automatic"]);
	const sent = lines.filter((l) => l.type === "icon").at(-1);
	assert.deepEqual([sent.look, sent.color], ["custom.dot", "mint"]);
	assert.deepEqual(announced.at(-1), { look: "custom.dot", color: "mint" }, "no picture until Botsun names one");

	say({ ...LINE, look: null, color: "mint", strip: strip("two") });
	await until(() => announced.at(-1).look === null);
	assert.deepEqual(announced.at(-1), { look: null, color: "mint" }, "a deleted icon");

	const asks = () => lines.filter((l) => l.type === "session");
	say({ ...LINE, look: "custom.earl", color: "pink" });
	await until(() => announced.at(-1).look);
	assert.equal(asks().length, 0);
	await s.fire("session_start", { reason: "reload" }, ctx);
	await icon.handler("custom.earl pink", ctx);
	assert.equal(asks().length, 0, "a reload doesn't ask for a picture: Botsun names it once it's drawn");
});

/** Botsun on a socket: every line it got, the sockets still open, and a `say` to the newest one. */
async function botsun(t, name, { answer = true, refuse = false } = {}) {
	const path = join(home, `${name}.sock`);
	const lines = [];
	const socks = [];
	const srv = createServer((c) => {
		socks.push(c);
		c.on("close", () => socks.splice(socks.indexOf(c), 1));
		createInterface({ input: c }).on("line", (raw) => {
			const msg = JSON.parse(raw);
			lines.push(msg);
			if (msg.type === "hello") c.write(`${JSON.stringify({ ...LINE, session_id: msg.session_id, look: "custom.earl", color: "pink", strip: strip("one") })}\n`);
			if (msg.type === "icon" && answer) c.write(`${JSON.stringify({ v: 1, type: "icon", id: msg.id, ...(refuse ? { ok: false, error: "unknown look" } : { ok: true, look: msg.look, color: msg.color }) })}\n`);
		});
	});
	await new Promise((r) => srv.listen(path, r));
	t.after(() => {
		for (const c of socks) c.destroy();
		srv.close();
	});
	process.env.BOTSUN_OWNER_SOCK = path;
	const of = (type) => lines.filter((l) => l.type === type);
	return { path, of, socks, say: (msg) => socks.at(-1).write(`${JSON.stringify(msg)}\n`) };
}

/** A freshly loaded copy of the extension, as a /reload makes, with what it announced. */
async function load(name, select = async () => undefined) {
	const mod = await import(`../extensions/opt-in/botsun-owner/index.ts?t=${Math.random()}`);
	const s = stubPi();
	s.pi.getSessionName = () => undefined;
	await mod.default(s.pi);
	const heard = [];
	s.pi.events.on("botsun:icon", (v) => heard.push(v));
	mkdirSync(join(home, "sessions"), { recursive: true });
	const notes = [];
	const ctx = (sid) => {
		const file = join(home, "sessions", `${name}-${sid}.jsonl`);
		writeFileSync(file, `${JSON.stringify({ type: "session", id: sid })}\n`);
		return {
			cwd: home, hasUI: true, mode: "tui",
			sessionManager: { getSessionFile: () => file, getSessionId: () => sid },
			ui: { notify: (text) => notes.push(text), select, setStatus: () => {}, setWidget: () => {} },
		};
	};
	const start = (reason, sid) => s.fire("session_start", { reason }, ctx(sid));
	const stop = (reason, sid) => s.fire("session_shutdown", { reason }, ctx(sid));
	return { s, heard, notes, ctx, start, stop };
}

const held = () => globalThis[Symbol.for("botsun-owner.v1")];

test("a reload's new copy reads the socket the old one opened", async (t) => {
	const host = await botsun(t, "copies");
	const old = await load("copies");
	await old.start("startup", "sid-a");
	await until(() => old.heard.length === 1);
	await old.stop("reload", "sid-a");
	const next = await load("copies");
	await next.start("reload", "sid-a");
	t.after(() => next.stop("quit", "sid-a"));
	host.say({ ...LINE, session_id: "sid-a", look: "custom.earl", color: "pink", strip: strip("two") });
	await until(() => next.heard.length + old.heard.length > 1);
	assert.deepEqual(next.heard, [{ look: "custom.earl", color: "pink", strip: picture("two") }]);
	assert.equal(old.heard.length, 1);
	assert.equal(host.of("hello").length, 1, "on the same connection");
	assert.ok(host.of("hello")[0].features.includes("custom_looks"));
	assert.ok(host.of("hello")[0].features.length <= 32, "Botsun keeps 32");
});

test("a connection a version without the callback opened is made again, once", async (t) => {
	const host = await botsun(t, "upgrade");
	const old = await load("upgrade");
	await old.start("startup", "sid-a");
	await until(() => old.heard.length === 1);
	await old.stop("reload", "sid-a");
	delete held().line;
	held().icon = { look: "custom.earl", color: "pink" };
	const next = await load("upgrade");
	await next.start("reload", "sid-a");
	await until(() => next.heard.length === 1);
	assert.deepEqual(next.heard, [{ look: "custom.earl", color: "pink", strip: picture("one") }]);
	await until(() => host.socks.length === 1);
	assert.equal(host.of("bye").length, 0, "the session didn't end");
	await next.stop("reload", "sid-a");
	const last = await load("upgrade");
	await last.start("reload", "sid-a");
	t.after(() => last.stop("quit", "sid-a"));
	host.say({ ...LINE, session_id: "sid-a", look: "custom.earl", color: "pink", strip: strip("two") });
	await until(() => last.heard.length === 1);
	assert.equal(host.of("hello").length, 2);
});

test("a line about a session pi has left changes nothing, and one that doesn't say is taken", async (t) => {
	const host = await botsun(t, "left");
	const pi = await load("left");
	await pi.start("startup", "sid-a");
	await until(() => pi.heard.length === 1);
	await pi.start("new", "sid-b");
	t.after(() => pi.stop("quit", "sid-b"));
	host.say({ ...LINE, session_id: "sid-a", look: "custom.earl", color: "pink", strip: strip("two") });
	host.say({ ...LINE, session_id: "sid-b", look: "ghost", color: "mint" });
	await until(() => pi.heard.at(-1).look === "ghost");
	assert.deepEqual(pi.heard.slice(1), [{ look: "ghost", color: "mint" }]);
	host.say({ ...LINE, look: "retro.slime", color: "mint" });
	await until(() => pi.heard.at(-1).look === "retro.slime");
});

test("an answer to a pick stays with the session that asked", async (t) => {
	const host = await botsun(t, "answer", { answer: false });
	const pi = await load("answer");
	await pi.start("startup", "sid-a");
	await until(() => pi.heard.length === 1);
	const pick = pi.s.commands.get("icon").handler("ghost mint", pi.ctx("sid-a"));
	await until(() => host.of("icon").length === 1);
	assert.equal(pi.heard.length, 2, "drawn at once");
	await pi.start("new", "sid-b");
	t.after(() => pi.stop("quit", "sid-b"));
	host.say({ v: 1, type: "icon", id: host.of("icon")[0].id, ok: true, look: "ghost", color: "mint" });
	await pick;
	host.say({ ...LINE, session_id: "sid-b" });
	host.say({ ...LINE, session_id: "sid-b", look: "retro.slime", color: "pink" });
	await until(() => pi.heard.at(-1).look === "retro.slime");
	assert.equal(pi.heard.length, 3, "nothing of sid-a's in between");
	assert.deepEqual(pi.notes, []);
});

test("a pick held for the session's file puts nothing back in the next session", async (t) => {
	const host = await botsun(t, "pending", { answer: false });
	const pi = await load("pending");
	await pi.start("startup", "sid-a");
	await until(() => pi.heard.length === 1);
	const ctx = pi.ctx("sid-a");
	rmSync(ctx.sessionManager.getSessionFile());
	await pi.s.commands.get("icon").handler("ghost mint", ctx);
	assert.equal(host.of("icon").length, 0);
	await pi.s.fire("message_end", { message: { role: "user" } }, pi.ctx("sid-a"));
	await until(() => host.of("icon").length === 1);
	await pi.start("new", "sid-b");
	t.after(() => pi.stop("quit", "sid-b"));
	host.say({ ...LINE, session_id: "sid-b", look: "retro.slime", color: "pink" });
	await until(() => pi.heard.at(-1).look === "retro.slime");
	assert.deepEqual(pi.heard.map((v) => v.look), ["custom.earl", "ghost", "retro.slime"]);
});

for (const [when, args] of [["Botsun answers", "ghost mint"], ["its picker is answered", ""]]) {
	test(`a pick whose copy of the extension shut down before ${when} changes nothing`, async (t) => {
		const name = args ? "handoff" : "handoff-picker";
		const host = await botsun(t, name, { answer: false });
		let choose;
		const old = await load(name, (title) => (title === "Session icon" ? new Promise((r) => (choose = r)) : Promise.resolve("mint")));
		await old.start("startup", "sid-a");
		await until(() => old.heard.length === 1);
		const pick = old.s.commands.get("icon").handler(args, old.ctx("sid-a"));
		await until(() => choose || host.of("icon").length === 1);
		await old.stop("new", "sid-a");
		const next = await load(name);
		await next.start("new", "sid-b");
		t.after(() => next.stop("quit", "sid-b"));
		choose?.("ghost");
		await pick;
		host.say({ ...LINE, session_id: "sid-b", look: "retro.slime", color: "pink" });
		await until(() => next.heard.length > 0);
		assert.deepEqual(next.heard, [{ look: "retro.slime", color: "pink" }]);
		assert.equal(host.of("icon").length, args ? 1 : 0);
		assert.deepEqual([...old.notes, ...next.notes], []);
	});
}

for (const [outcome, look, refuse] of [["the same look again", "custom.earl", false], ["a refused one", "ghost", true]]) {
	test(`a pick made with Botsun away, ${outcome}: Botsun's look and its picture are said once it's back`, async (t) => {
		const name = refuse ? "back-refused" : "back";
		const host = await botsun(t, name, { refuse });
		const pi = await load(name);
		await pi.start("startup", "sid-a");
		t.after(() => pi.stop("quit", "sid-a"));
		await until(() => pi.heard.length === 1);
		process.env.BOTSUN_OWNER_SOCK = join(home, "nobody.sock");
		host.socks[0].destroy();
		await until(() => !held().connected);
		const drawn = [];
		pi.s.pi.events.on("session-icon:set", (v) => drawn.push(v.look));
		await pi.s.commands.get("icon").handler(`${look} pink`, pi.ctx("sid-a"));
		assert.deepEqual(drawn, [look]);
		assert.equal(pi.heard.length, 1);
		process.env.BOTSUN_OWNER_SOCK = host.path;
		await until(() => pi.heard.length > 1);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(host.of("icon").length, 1);
		assert.deepEqual(pi.heard.slice(1), [{ look: "custom.earl", color: "pink", strip: picture("one") }]);
	});
}

test("a picker opened with Botsun away and answered after pi moved on holds nothing", async (t) => {
	const host = await botsun(t, "away");
	let choose;
	const pi = await load("away", (title) => (title === "Session icon" ? new Promise((r) => (choose = r)) : Promise.resolve("mint")));
	await pi.start("startup", "sid-a");
	t.after(() => pi.stop("quit", "sid-b"));
	await until(() => pi.heard.length === 1);
	process.env.BOTSUN_OWNER_SOCK = join(home, "nobody.sock");
	host.socks[0].destroy();
	await until(() => !held().connected);
	const set = [];
	pi.s.pi.events.on("session-icon:set", (v) => set.push(v));
	const pick = pi.s.commands.get("icon").handler("", pi.ctx("sid-a"));
	await until(() => choose);
	await pi.start("new", "sid-b");
	choose("ghost");
	await pick;
	assert.deepEqual(set, []);
	assert.equal(held().iconPending, undefined);
});

test("a picker answered after pi moved on picks nothing", async (t) => {
	const host = await botsun(t, "picker");
	let choose;
	const pi = await load("picker", (title) => (title === "Session icon" ? new Promise((r) => (choose = r)) : Promise.resolve("mint")));
	await pi.start("startup", "sid-a");
	await until(() => pi.heard.length === 1);
	const pick = pi.s.commands.get("icon").handler("", pi.ctx("sid-a"));
	await until(() => choose);
	await pi.start("new", "sid-b");
	t.after(() => pi.stop("quit", "sid-b"));
	choose("ghost");
	await pick;
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(host.of("icon").length, 0);
	assert.equal(pi.heard.length, 1);
});
