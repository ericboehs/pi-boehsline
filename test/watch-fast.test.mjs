/**
 * watch: the fast unread check. unreadFingerprint (pure), and a real
 * /watch start against a fake slk that logs every call: a fast tick runs only
 * `slk unread`, an unchanged answer waits for the full poll's floor, a change
 * (or a drop) brings the full poll within a tick, and nothing overlaps.
 *
 *   node --test test/watch-fast.test.mjs
 *
 * All Slack data here is made up, in the shapes slk returns (threads and
 * activity since ericboehs/slk#25).
 */

import "./helpers/acme-settings.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseUnread, unreadFingerprint } from "../extensions/opt-in/watch/index.ts";

const fp = (o) => unreadFingerprint(parseUnread(JSON.stringify(o), "acme").acme);
const base = {
	channels: [
		{ id: "C1", name: "general", mentions: 0 },
		{ id: "C2", name: "ops", mentions: 1 },
	],
	dms: [{ id: "D1", user_name: "Sam Rivera", mentions: 1 }],
	group_dms: [{ id: "G1", mentions: 0 }],
};

test("unreadFingerprint: order doesn't matter, names don't count", () => {
	const shuffled = {
		group_dms: [{ id: "G1", mentions: 0 }],
		dms: [{ id: "D1", user_name: "Sam R.", mentions: 1 }],
		channels: [
			{ id: "C2", name: "ops-renamed", mentions: 1 },
			{ id: "C1", name: "general", mentions: 0 },
		],
	};
	assert.equal(fp(shuffled), fp(base));
	assert.equal(fp(base), "c=C1:0,C2:1,D1:1,G1:0", "older slk: just the conversations");
});

test("unreadFingerprint: a new conversation or a mention count changes it", () => {
	assert.notEqual(fp({ ...base, dms: [...base.dms, { id: "D2", mentions: 0 }] }), fp(base));
	assert.notEqual(fp({ ...base, channels: [{ id: "C1", mentions: 0 }, { id: "C2", mentions: 2 }] }), fp(base));
	assert.notEqual(fp({ ...base, group_dms: [{ id: "G1", mentions: 1 }] }), fp(base));
});

test("unreadFingerprint: a drop alone (something read) changes it too", () => {
	const fewer = { ...base, dms: [] };
	assert.notEqual(fp(fewer), fp(base));
	assert.notEqual(fp({ ...base, channels: [{ id: "C1", mentions: 0 }, { id: "C2", mentions: 0 }] }), fp(base), "a mention read");
	assert.notEqual(fp({ ...base, threads: { unread: false, mentions: 0 } }), fp({ ...base, threads: { unread: true, mentions: 0 } }), "threads read");
	assert.notEqual(fp({ ...base, activity: {} }), fp({ ...base, activity: { at_user: 1 } }), "activity read");
});

test("unreadFingerprint: threads and activity count when slk gives them, and only then", () => {
	const t = { ...base, threads: { unread: true, mentions: 2 }, activity: { thread_v2: 3, at_user: 1, reaction: 0 } };
	assert.equal(fp(t), "c=C1:0,C2:1,D1:1,G1:0|t=1:2|a=at_user:1,thread_v2:3", "kinds sorted, zero counts left out");
	assert.equal(fp({ ...base, activity: { at_user: 1, thread_v2: 3 }, threads: { mentions: 2, unread: true } }), fp(t), "key order doesn't matter");
	assert.notEqual(fp({ ...t, threads: { unread: true, mentions: 3 } }), fp(t), "a thread mention");
	assert.notEqual(fp({ ...t, threads: { unread: false, mentions: 2 } }), fp(t), "thread unread flag");
	assert.notEqual(fp({ ...t, activity: { thread_v2: 4, at_user: 1 } }), fp(t), "an activity count");
	assert.notEqual(fp({ ...t, activity: { thread_v2: 3, at_user: 1, at_channel: 1 } }), fp(t), "a new activity kind");
	// Present vs absent: an slk upgrade changes the fingerprint once; missing fields never throw.
	assert.notEqual(fp({ ...base, threads: { unread: false, mentions: 0 } }), fp(base));
	assert.equal(fp({ channels: [], dms: [] }), "c=");
	const u = parseUnread(JSON.stringify(t), "acme").acme;
	assert.deepEqual([u.threads, u.activity], [{ unread: true, mentions: 2 }, { thread_v2: 3, at_user: 1 }]);
	const old = parseUnread(JSON.stringify(base), "acme").acme;
	assert.ok(!("threads" in old) && !("activity" in old), "older slk: no new fields on the parsed set");
});

// ── the loop, with a fake slk ──

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15_000, what = "condition") {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (cond()) return;
	assert.fail(`timed out waiting for ${what}`);
}

/** A fake slk: logs {cmd, ws, start, end} per call; unread answers from state.json; unread and activity take 300 ms. */
function fakeBins(dir) {
	const bin = path.join(dir, "bin");
	fs.mkdirSync(bin);
	const write = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\nconst a = process.argv.slice(2);\n${body}\n`, { mode: 0o755 });
	write(
		"slk",
		`const fs = require("node:fs");
const start = Date.now();
const w = a.indexOf("-w");
const ws = w >= 0 ? a[w + 1] : "";
const done = (out) => {
  console.log(out);
  fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.jsonl"))}, JSON.stringify({ cmd: a[0], args: a, ws, start, end: Date.now() }) + "\\n");
};
const slow = (out) => setTimeout(() => done(out), 300);
if (a[0] === "unread") slow(fs.readFileSync(${JSON.stringify(path.join(dir, "state.json"))}, "utf8"));
else if (a[0] === "activity") slow("[]");
else if (a[0] === "sent") done(JSON.stringify({ results: [] }));
else done("[]");`,
	);
	write("team-bot-feed", `console.log("[]");`);
	return bin;
}

test("the fast check: only unread, no full poll before the floor unless it changes, a change brings one within a tick, no overlap", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-fast-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const state = (o) => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(o));
	state({ channels: [{ id: "C1", mentions: 0 }], dms: [], threads: { unread: false, mentions: 0 }, activity: {} });
	const env = {
		PATH: `${fakeBins(dir)}:${process.env.PATH}`,
		PI_WATCH_DIR: path.join(dir, "data"),
		PI_WATCH_DAILY_DIR: "",
		PI_WATCH_ABOUT: path.join(dir, "none.md"),
		PI_WATCH_ME: "Eric Boehs",
		PI_WATCH_WORKSPACES: "guild,acme",
		PI_WATCH_WORK_WORKSPACES: "acme",
		PI_WATCH_APPS: "off",
		PI_WATCH_PREP: "off",
		XDG_CACHE_HOME: path.join(dir, "cache"),
	};
	const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	Object.assign(process.env, env);
	t.after(() => {
		for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	});
	const mod = await import(`../extensions/opt-in/watch/index.ts?fast=${Date.now()}`);
	const { default: watch, FAST, POLL } = mod;
	// Scaled down 20x-50x, and active around the clock so the test runs any day.
	Object.assign(FAST, { tickMs: 200, gapMs: 400 });
	Object.assign(POLL, { activeMs: 3000, startHour: 0, endHour: 24, workDays: [0, 1, 2, 3, 4, 5, 6] });

	const handlers = {};
	const commands = {};
	const pi = {
		on: (ev, fn) => (handlers[ev] = fn),
		events: { on: () => {}, emit: () => {} },
		registerCommand: (name, def) => (commands[name] = def),
		registerMessageRenderer: () => {},
		registerShortcut: () => {},
		registerTool: () => {},
		sendMessage: () => {},
	};
	watch(pi);
	const notes = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: dir,
		model: { provider: "github-copilot", id: "claude-opus-5.5" },
		modelRegistry: { find: (provider, id) => ({ provider, id, name: id }), hasConfiguredAuth: () => true },
		isIdle: () => false,
		hasPendingMessages: () => false,
		ui: { notify: (m, level) => notes.push(`${level}: ${m}`), setWidget: () => {}, getEditorText: () => "" },
	};
	handlers.session_start({}, ctx);
	await commands.watch.handler("start", ctx);
	t.after(() => commands.watch.handler("stop", ctx));

	const calls = () =>
		fs.existsSync(path.join(dir, "calls.jsonl"))
			? fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
			: [];
	/** Full polls: one activity call per workspace each. */
	const polls = () => calls().filter((c) => c.cmd === "activity" && c.ws === "guild");

	// The first full poll.
	await until(() => polls().length === 1, 15_000, "the first full poll");
	const first = polls()[0];

	// Unchanged: fast ticks run, and each is a bare `slk unread --json -w WS`; no full poll before the floor.
	await sleep(2000);
	assert.equal(polls().length, 1, "an unchanged answer brings no full poll before 60 s (scaled: 3 s)");
	const between = calls().filter((c) => c.start > first.end);
	assert.ok(between.length >= 6, `fast ticks ran: ${between.length} calls`);
	for (const c of between) assert.deepEqual(c.args, ["unread", "--json", "-w", c.ws], "a fast tick runs only unread");
	for (const ws of ["guild", "acme"]) assert.ok(between.some((c) => c.ws === ws), `each workspace: ${ws}`);

	// The floor: a full poll about activeMs after the last, even with no change.
	await until(() => polls().length === 2, 5000, "the floor poll");
	const floor = polls()[1];
	const sinceFirst = floor.start - first.start;
	assert.ok(sinceFirst >= 3000 && sinceFirst < 3000 + 1200, `the floor poll came ${sinceFirst} ms after the first`);

	// A change: the full poll comes within a fast tick (plus the gap), long before the floor.
	await sleep(600);
	const changedAt = Date.now();
	state({ channels: [{ id: "C1", mentions: 0 }], dms: [{ id: "D7", mentions: 1 }], threads: { unread: false, mentions: 0 }, activity: {} });
	await until(() => polls().length === 3, 5000, "the poll a change brings");
	const woke = polls()[2].start - changedAt;
	assert.ok(woke < 1300, `a change brought the full poll ${woke} ms later (floor would be ~${3000 - 600} ms)`);
	assert.ok(polls()[2].start - polls()[1].end >= 400 - 50, "no sooner than the gap after the last full poll");

	// A drop alone (the DM got read) also brings it.
	await sleep(600);
	const droppedAt = Date.now();
	state({ channels: [{ id: "C1", mentions: 0 }], dms: [], threads: { unread: false, mentions: 0 }, activity: {} });
	await until(() => polls().length === 4, 5000, "the poll a drop brings");
	assert.ok(polls()[3].start - droppedAt < 1300, `a drop brought the full poll ${polls()[3].start - droppedAt} ms later`);

	// The status line shows the fast check.
	notes.length = 0;
	await commands.watch.handler("status", ctx);
	assert.ok(notes.some((n) => /Slack checked \d+s ago/.test(n)), notes.join("\n"));

	// No overlap: per workspace, no two unread reads at once (fast ticks or the full poll's own),
	// and no fast unread while a full poll's activity read is in flight.
	await commands.watch.handler("stop", ctx);
	const all = calls();
	const overlaps = (a, b) => a.start < b.end && b.start < a.end;
	const acts = all.filter((c) => c.cmd === "activity");
	for (const ws of ["guild", "acme"]) {
		const ur = all.filter((c) => c.cmd === "unread" && c.ws === ws).sort((a, b) => a.start - b.start);
		for (let i = 1; i < ur.length; i++) assert.ok(!overlaps(ur[i - 1], ur[i]), `${ws} unread reads overlap at ${i}`);
		const fast = ur.filter((u) => !acts.some((a) => a.ws === ws && Math.abs(a.start - u.start) < 150));
		assert.ok(fast.length >= 6, `${ws}: ${fast.length} fast reads`);
		for (const u of fast) for (const a of acts) assert.ok(!overlaps(u, a), `a fast unread (${ws}) ran during a full poll (${a.ws})`);
	}
	assert.ok(!notes.some((n) => /error:|fast-check error/.test(n)), notes.join("\n"));
});
