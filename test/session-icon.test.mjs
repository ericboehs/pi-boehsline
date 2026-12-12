/**
 * session-icon: the session's look, kept in the session and drawn by the session name, with or
 * without Botsun. The pictures need a Kitty-graphics terminal; here BOTSUN_ICON_IMAGES=0, so the
 * badge is the dot drawn everywhere else.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sessionIcon, { botsunOwnsIcon, dotBadge, ENTRY_TYPE, lookFromBranch, NO_EXPORT, SUGGEST_EVENT, takeLook } from "../extensions/session-icon/index.ts";
import { SUGGEST_EVENT as NAMER_EVENT } from "../extensions/auto-session-name/index.ts";
import { onIconPick, onIconSuggestion } from "../lib/icon-suggestion.ts";
import { stubPi } from "./helpers/stub-pi.mjs";

process.env.BOTSUN_ICON_IMAGES = "0";
// A temp boehsline config (botsun-owner not enabled) and icon export: nothing real is read.
const tmp = mkdtempSync(join(tmpdir(), "session-icon-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
process.env.BOEHSLINE_CONFIG = join(tmp, "boehsline.json");
process.env.PI_CODING_AGENT_DIR = join(tmp, "agent");
process.env.BOTSUN_ICONS_DIR = join(tmp, "icons");
delete process.env.BOEHSLINE_ENABLE;
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_SESSION_ICON;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PINK_DOT = "\x1b[38;2;255;92;173m●\x1b[39m";

test("looks are checked, and the branch's last one is the session's", () => {
	assert.equal(SUGGEST_EVENT, NAMER_EVENT, "auto-session-name announces on the event this listens to");
	assert.deepEqual(takeLook({ look: "hyrule.fairy", color: "pink", source: "auto" }), { look: "hyrule.fairy", color: "pink", source: "auto" });
	assert.deepEqual(takeLook({ look: null, color: "pink" }), { look: null, color: null }, "automatic has no color");
	assert.equal(takeLook({ look: "../x" }), null);
	assert.equal(takeLook({ look: "Heart" }), null);
	assert.deepEqual(takeLook({ look: "heart", color: "\x1b[31m" }), { look: "heart", color: null });
	const branch = [
		{ type: "custom", customType: ENTRY_TYPE, data: { look: "heart", color: "pink" } },
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "custom", customType: "other", data: { look: "ghost" } },
		{ type: "custom", customType: ENTRY_TYPE, data: { look: "ghost", color: "mint", source: "botsun" } },
	];
	assert.deepEqual(lookFromBranch(branch), { look: "ghost", color: "mint", source: "botsun" });
	assert.equal(lookFromBranch([]), null);
	assert.equal(dotBadge("pink"), PINK_DOT);
	assert.equal(dotBadge(null), "●");
});

function mountWith(branch = [], sessionId = "sid-1") {
	const s = stubPi();
	const badges = [];
	s.pi.events.on("footer:name-badge", (v) => badges.push(v.text));
	sessionIcon(s.pi);
	const ctx = { hasUI: true, sessionManager: { getBranch: () => branch, getSessionId: () => sessionId } };
	return { s, badges, ctx };
}

test("an auto-name pick is drawn and kept, and never covers a look", async () => {
	const { s, badges, ctx } = mountWith();
	await s.fire("session_start", { reason: "startup" }, ctx);
	await sleep(5);
	assert.deepEqual(badges, [""], "no look yet: no badge");

	s.pi.events.emit(SUGGEST_EVENT, { look: "heart", color: "pink", sessionId: "sid-other" });
	assert.equal(s.entries.length, 0, "another session's pick is not this one's");

	s.pi.events.emit(SUGGEST_EVENT, { look: "heart", color: "pink", sessionId: "sid-1" });
	await sleep(5);
	assert.deepEqual(s.entries, [{ type: "custom", customType: ENTRY_TYPE, data: { look: "heart", color: "pink", source: "auto" } }]);
	assert.equal(badges.at(-1), PINK_DOT);

	s.pi.events.emit(SUGGEST_EVENT, { look: "ghost", color: "mint" });
	assert.equal(s.entries.length, 1, "a suggestion never covers a look");

	await s.fire("session_shutdown", { reason: "quit" });
	assert.equal(badges.at(-1), "", "gone with the session");
});

test("Botsun's word wins, but a pick it never had is offered to it, not lost", async () => {
	const offered = [];
	const stop = onIconSuggestion((v) => offered.push(v));
	try {
		// Picked offline in an earlier run: the session file has it, Botsun doesn't.
		const { s, badges, ctx } = mountWith([{ type: "custom", customType: ENTRY_TYPE, data: { look: "heart", color: "pink", source: "auto" } }]);
		await s.fire("session_start", { reason: "resume" }, ctx);
		await sleep(5);
		assert.equal(badges.at(-1), PINK_DOT, "drawn from the session, no Botsun needed");

		s.pi.events.emit("botsun:icon", { look: null, color: null });
		assert.deepEqual(offered, [{ look: "heart", color: "pink", sessionId: "sid-1" }], "Botsun has nothing: offered");
		assert.equal(s.entries.length, 0, "and kept as it was");

		s.pi.events.emit("botsun:icon", { look: "heart", color: "pink" });
		assert.deepEqual(s.entries.at(-1).data, { look: "heart", color: "pink", source: "botsun" }, "Botsun took it");

		s.pi.events.emit("botsun:icon", { look: "ghost", color: "mint" });
		await sleep(5);
		assert.deepEqual(s.entries.at(-1).data, { look: "ghost", color: "mint", source: "botsun" }, "a pick on the phone or /icon");

		s.pi.events.emit("botsun:icon", { look: null, color: null });
		await sleep(5);
		assert.deepEqual(s.entries.at(-1).data, { look: null, color: null, source: "botsun" }, "automatic, on Botsun's word");
		assert.equal(badges.at(-1), "");
		assert.equal(offered.length, 1, "nothing offered back over the user's own choice");
	} finally {
		stop();
	}
});

test("no UI, or PI_SESSION_ICON=0: kept, not drawn", async () => {
	const { s, badges, ctx } = mountWith();
	await s.fire("session_start", { reason: "startup" }, { ...ctx, hasUI: false });
	s.pi.events.emit(SUGGEST_EVENT, { look: "heart", color: "pink" });
	await sleep(5);
	assert.equal(s.entries.length, 1);
	assert.deepEqual(badges, []);
});

test("a look the user set replaces the session's, and goes to Botsun until it takes it", async () => {
	const picks = [];
	const stop = onIconPick((v) => picks.push(v));
	try {
		const { s, badges, ctx } = mountWith([{ type: "custom", customType: ENTRY_TYPE, data: { look: "ghost", color: "mint", source: "botsun" } }]);
		await s.fire("session_start", { reason: "resume" }, ctx);
		const asked = () => {
			let said;
			s.pi.events.emit("session-icon:query", { reply: (v) => (said = v) });
			return said;
		};
		assert.deepEqual(asked(), { look: "ghost", color: "mint" }, "the picker's starting point");

		s.pi.events.emit("session-icon:set", { look: "heart", color: "pink", sessionId: "sid-1" });
		await sleep(5);
		assert.deepEqual(s.entries.at(-1).data, { look: "heart", color: "pink", source: "pick" });
		assert.equal(badges.at(-1), PINK_DOT);
		assert.deepEqual(asked(), { look: "heart", color: "pink" });

		// Botsun comes back still saying ghost: the user's pick is offered (once), not lost.
		s.pi.events.emit("botsun:icon", { look: "ghost", color: "mint" });
		assert.deepEqual(picks, [{ look: "heart", color: "pink", sessionId: "sid-1" }]);
		assert.equal(s.entries.at(-1).data.source, "pick", "still the session's look meanwhile");
		s.pi.events.emit("botsun:icon", { look: "heart", color: "pink" });
		assert.deepEqual(s.entries.at(-1).data, { look: "heart", color: "pink", source: "botsun" }, "Botsun took it");

		// A refused pick (Botsun puts its own back): offered once, so Botsun's word stands.
		s.pi.events.emit("session-icon:set", { look: "nope", color: "pink" });
		s.pi.events.emit("botsun:icon", { look: "heart", color: "pink" });
		s.pi.events.emit("botsun:icon", { look: "heart", color: "pink" });
		assert.equal(picks.length, 2);
		assert.deepEqual(s.entries.at(-1).data, { look: "heart", color: "pink", source: "botsun" });

		// Automatic, set with Botsun away, goes as a clear.
		s.pi.events.emit("session-icon:set", { look: null, color: null });
		s.pi.events.emit("botsun:icon", { look: "heart", color: "pink" });
		assert.deepEqual(picks.at(-1), { look: null, sessionId: "sid-1" });
	} finally {
		stop();
	}
});

test("a live /icon pick follows, even when the footer has a look of its own to offer", async () => {
	const picks = [];
	// botsun-owner announcing its own /icon's pick takes no pick back (its pickIconLine says false).
	const stop = onIconPick((v) => {
		picks.push(v);
		return false;
	});
	try {
		const { s, badges, ctx } = mountWith([{ type: "custom", customType: ENTRY_TYPE, data: { look: "ghost", color: "mint", source: "pick" } }]);
		await s.fire("session_start", { reason: "resume" }, ctx);

		s.pi.events.emit("botsun:icon", { look: "heart", color: "pink" });
		assert.deepEqual(picks, [{ look: "ghost", color: "mint", sessionId: "sid-1" }], "the old look is offered first");
		assert.deepEqual(s.entries.at(-1).data, { look: "heart", color: "pink", source: "botsun" }, "and the footer follows the pick");
		await sleep(5);
		assert.equal(badges.at(-1), PINK_DOT);
	} finally {
		stop();
	}
});

test("a refused offline pick is not sent to Botsun a second time", async () => {
	const picks = [];
	const stop = onIconPick((v) => {
		picks.push(v);
		return true;
	});
	try {
		const { s, ctx } = mountWith();
		await s.fire("session_start", { reason: "startup" }, ctx);
		// botsun-owner's offline /icon holds the pick itself and says so.
		s.pi.events.emit("session-icon:set", { look: "heart", color: "pink", sessionId: "sid-1", held: true });
		assert.deepEqual(s.entries.at(-1).data, { look: "heart", color: "pink", source: "pick" });
		// Botsun refused it, and its own look comes back: the same pick is not offered again.
		s.pi.events.emit("botsun:icon", { look: "ghost", color: "mint" });
		assert.deepEqual(picks, [], "held already: nothing to offer");
		assert.deepEqual(s.entries.at(-1).data, { look: "ghost", color: "mint", source: "botsun" }, "Botsun's word stands");
	} finally {
		stop();
	}
});

test("without botsun-owner, /icon is this one's: picked from the export, kept in the session", async () => {
	process.env.BOEHSLINE_ENABLE = "botsun-owner";
	assert.equal(botsunOwnsIcon(), true);
	assert.equal(mountWith().s.commands.has("icon"), false, "botsun-owner's /icon when it's enabled");
	delete process.env.BOEHSLINE_ENABLE;

	const { s, badges, ctx } = mountWith();
	const icon = s.commands.get("icon");
	assert.ok(icon, "registered when botsun-owner isn't");
	const notes = [];
	const picks = [];
	const cctx = { ...ctx, mode: "tui", ui: { notify: (t, l) => notes.push([l, t]), select: async (title, options) => {
		picks.push([title, options]);
		return title === "Session icon" ? "ghost" : "keep color";
	} } };
	await s.fire("session_start", { reason: "startup" }, cctx);
	await icon.handler("heart pink", cctx);
	assert.deepEqual(notes.at(-1), ["error", NO_EXPORT]);

	mkdirSync(join(tmp, "icons"), { recursive: true });
	writeFileSync(join(tmp, "icons", "manifest.json"), JSON.stringify({ colors: ["pink", "gray"], looks: { heart: {}, ghost: {}, "hyrule.fairy": {} } }));
	assert.deepEqual(icon.getArgumentCompletions("hy").map((c) => c.value), ["hyrule.fairy"]);
	await icon.handler("hyrule.fairy pink", cctx);
	await sleep(5);
	assert.deepEqual(s.entries.at(-1).data, { look: "hyrule.fairy", color: "pink", source: "pick" });
	assert.deepEqual(notes.at(-1), ["info", "icon: hyrule.fairy, pink"]);
	assert.equal(badges.at(-1), PINK_DOT);

	await icon.handler("", cctx);
	assert.deepEqual(picks.map((p) => p[0]), ["Session icon", "Icon color"]);
	assert.deepEqual(s.entries.at(-1).data, { look: "ghost", color: "pink", source: "pick" }, "keep color keeps the session's");

	await icon.handler("nope", cctx);
	assert.deepEqual(notes.at(-1), ["error", "unknown look"]);
	await icon.handler("heart plaid", cctx);
	assert.deepEqual(notes.at(-1), ["error", "unknown color"]);
	await icon.handler("off", cctx);
	assert.deepEqual(s.entries.at(-1).data, { look: null, color: null, source: "pick" });
	assert.deepEqual(notes.at(-1), ["info", "icon: none"]);
	await sleep(5);
	assert.equal(badges.at(-1), "");
});
