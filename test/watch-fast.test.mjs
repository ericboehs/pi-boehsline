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
import { spawnSync } from "node:child_process";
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

/** A fake slk: logs {cmd, ws, start, end} per call; unread answers from state.json, activity from activity.json ([] if none); both take 300 ms. */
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
const act = ${JSON.stringify(path.join(dir, "activity.json"))};
if (a[0] === "unread") slow(fs.readFileSync(${JSON.stringify(path.join(dir, "state.json"))}, "utf8"));
else if (a[0] === "activity") slow(fs.existsSync(act) ? fs.readFileSync(act, "utf8") : "[]");
else if (a[0] === "sent") done(JSON.stringify({ results: [] }));
else done("[]");`,
	);
	write("team-bot-feed", `console.log("[]");`);
	return bin;
}

/** Whether a command from that folder's bin (a fake slk) still runs. */
const fakesRunning = (dir) => spawnSync("ps", ["-A", "-o", "args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.includes(`${dir}/bin/`);

/** A real /watch start against the fake slk, scaled down (fast settings merged over the defaults). */
async function startWatch(t, fast, initial, poll = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-fast-"));
	let stop = () => {};
	let saved = {};
	// One hook, in this order (after hooks run as registered): the watch stops, its last reads end, and only then
	// the fake slk leaves the PATH (a read started later would run the real one) and the folder it writes to goes.
	t.after(async () => {
		await stop();
		for (let quiet = 0; quiet < 2; await sleep(50)) quiet = fakesRunning(dir) ? 0 : quiet + 1;
		for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const state = (o) => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(o));
	const activity = (o) => fs.writeFileSync(path.join(dir, "activity.json"), JSON.stringify(o));
	state(initial);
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
	saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	Object.assign(process.env, env);
	const mod = await import(`../extensions/opt-in/watch/index.ts?fast=${Date.now()}-${Math.random()}`);
	const { default: watch, FAST, POLL } = mod;
	// Scaled down 20x-50x, and active around the clock so the test runs any day.
	Object.assign(FAST, fast);
	Object.assign(POLL, { activeMs: 3000, startHour: 0, endHour: 24, workDays: [0, 1, 2, 3, 4, 5, 6], ...poll });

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
	stop = () => commands.watch.handler("stop", ctx);
	await commands.watch.handler("start", ctx);
	const calls = () =>
		fs.existsSync(path.join(dir, "calls.jsonl"))
			? fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
			: [];
	/** Full polls: one activity call per workspace each. */
	const polls = () => calls().filter((c) => c.cmd === "activity" && c.ws === "guild");
	return { dir, state, activity, commands, ctx, notes, calls, polls, POLL };
}

test("a test that ends mid-poll leaves nothing behind: the watch stops before its folder and PATH go", async () => {
	const hooks = [];
	const before = process.env.PATH;
	const { dir } = await startWatch({ after: (hook) => hooks.push(hook) }, { tickMs: 50, gapMs: 100 }, { channels: [], dms: [] });
	await until(() => fakesRunning(dir), 5000, "a read in flight");
	for (const hook of hooks) await hook();
	assert.equal(fakesRunning(dir), false);
	assert.equal(process.env.PATH, before);
	await sleep(600);
	assert.equal(fs.existsSync(dir), false, "and nothing writes it again");
});

test("the fast check: only unread, no full poll before the floor unless it changes, a change brings one within a tick, no overlap", async (t) => {
	const { state, commands, ctx, notes, calls, polls } = await startWatch(
		t,
		{ tickMs: 200, gapMs: 400, changeGapMs: 1200 },
		{ channels: [{ id: "C1", mentions: 0 }], dms: [], threads: { unread: false, mentions: 0 }, activity: {} },
	);

	// The first full poll.
	await until(() => polls().length === 1, 15_000, "the first full poll");
	const first = polls()[0];

	// Unchanged: fast ticks run, and each is a bare `slk unread --json -w WS`; no full poll before the floor.
	await sleep(2000);
	assert.equal(polls().length, 1, "an unchanged answer brings no full poll before 60 s (scaled: 3 s)");
	const between = calls().filter((c) => c.start > first.end);
	// At least one tick (both workspaces, checked below). Counting more would test throughput, and a
	// loaded machine (the full suite) spawns the fake slk slowly enough to fit as few as two in the window.
	assert.ok(between.length >= 2, `fast ticks ran: ${between.length} calls`);
	for (const c of between) assert.deepEqual(c.args, ["unread", "--json", "-w", c.ws], "a fast tick runs only unread");
	for (const ws of ["guild", "acme"]) assert.ok(between.some((c) => c.ws === ws), `each workspace: ${ws}`);

	// The floor: a full poll about activeMs after the last, even with no change.
	await until(() => polls().length === 2, 5000, "the floor poll");
	const floor = polls()[1];
	const sinceFirst = floor.start - first.start;
	// The lower bound is the point (no full poll before the floor); the upper one allows for a loaded machine.
	assert.ok(sinceFirst >= 3000 && sinceFirst < 3000 + 2000, `the floor poll came ${sinceFirst} ms after the first`);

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
	// Change after a change-driven poll: the longer gap, still well before the floor.
	const after = polls()[3].start - polls()[2].end;
	// (The flapping test below is the one that pins the gap; here the scout's triage of D7 delays the loop too.)
	assert.ok(after >= 1200 - 50 && after < 3000, `a drop brought the full poll ${after} ms after the last (change gap 1200, floor 3000)`);

	// The status line shows the fast check.
	notes.length = 0;
	await commands.watch.handler("status", ctx);
	assert.ok(notes.some((n) => /Slack checked \d+s ago/.test(n)), notes.join("\n"));

	// No overlap: per workspace, no two unread reads at once (fast ticks or the full poll's own),
	// and no fast unread while a full poll's activity read is in flight.
	// polls() counts guild's activity reads, so the last full poll's acme read may still be running,
	// and stop would cut it off unlogged (a call logs when it ends). Let every workspace finish it first.
	const actsIn = (ws) => calls().filter((c) => c.cmd === "activity" && c.ws === ws).length;
	await until(() => actsIn("acme") >= actsIn("guild"), 5000, "the last full poll's acme read");
	await commands.watch.handler("stop", ctx);
	const all = calls();
	const overlaps = (a, b) => a.start < b.end && b.start < a.end;
	const acts = all.filter((c) => c.cmd === "activity");
	for (const ws of ["guild", "acme"]) {
		const ur = all.filter((c) => c.cmd === "unread" && c.ws === ws).sort((a, b) => a.start - b.start);
		for (let i = 1; i < ur.length; i++) assert.ok(!overlaps(ur[i - 1], ur[i]), `${ws} unread reads overlap at ${i}: ${JSON.stringify(ur[i - 1])} and ${JSON.stringify(ur[i])}; activity reads ${JSON.stringify(acts.filter((x) => x.ws === ws).map((x) => [x.start, x.end]))}`);
		// A full poll's own unread starts with its activity read; under load the two spawn a few hundred ms apart.
		// A real fast read during a full poll would also overlap that poll's unread, which the check above catches.
		const fast = ur.filter((u) => !acts.some((a) => a.ws === ws && Math.abs(a.start - u.start) < 400));
		assert.ok(fast.length >= 4, `${ws}: ${fast.length} fast reads`);
		for (const u of fast) for (const a of acts) assert.ok(!overlaps(u, a), `a fast unread (${ws}) ran during a full poll (${a.ws}): unread ${JSON.stringify([u.start, u.end])}, activity ${JSON.stringify([a.start, a.end])}; ${ws} activity starts ${JSON.stringify(acts.filter((x) => x.ws === ws).map((x) => x.start))}`);
	}
	assert.ok(!notes.some((n) => /error:|fast-check error/.test(n)), notes.join("\n"));
});

test("the fast check: a count that changes every tick can't run change-driven full polls closer than the change gap", async (t) => {
	const gaps = { tickMs: 150, gapMs: 300, changeGapMs: 1200 };
	const { state, commands, ctx, polls } = await startWatch(t, gaps, { channels: [{ id: "C1", mentions: 0 }], dms: [] });
	await until(() => polls().length === 1, 15_000, "the first full poll");
	// Flap: a new mention count every 100 ms, faster than the fast check ticks.
	let n = 0;
	const flap = setInterval(() => state({ channels: [{ id: "C1", mentions: ++n }], dms: [] }), 100);
	t.after(() => clearInterval(flap));
	await sleep(6000);
	clearInterval(flap);
	await commands.watch.handler("stop", ctx);
	const p = polls();
	assert.ok(p.length >= 4, `change-driven polls ran: ${p.length}`);
	// After the first (not change-driven) poll, the plain gap; then change after change: the change gap.
	assert.ok(p[1].start - p[0].end >= gaps.gapMs - 50, `poll 1 came ${p[1].start - p[0].end} ms after poll 0`);
	for (let i = 2; i < p.length; i++) {
		const gap = p[i].start - p[i - 1].end;
		assert.ok(gap >= gaps.changeGapMs - 50, `poll ${i} came ${gap} ms after poll ${i - 1} (change gap ${gaps.changeGapMs})`);
	}
	// 6 s of flapping: at most ~1 + 6000 / (1200 + poll time) polls, not one per tick.
	assert.ok(p.length <= 7, `${p.length} full polls in 6 s`);
});

test("a full poll doesn't re-read a DM or thread unchanged since its last good read, and reads it again when it changes", async (t) => {
	const tsNow = () => (Date.now() / 1000).toFixed(6);
	const threadTs = tsNow();
	const thread = (latest) => [
		{
			key: "k1",
			is_unread: true,
			item: { type: "thread_v2", bundle_info: { payload: { thread_entry: { channel_id: "C9", channel_name: "eng", thread_ts: threadTs, latest_ts: latest, min_unread_ts: latest } } } },
		},
	];
	const unread = (c1, d1) => ({ channels: [{ id: "C1", mentions: c1 }], dms: [{ id: "D1", mentions: d1 }] });
	const { state, activity, polls, calls } = await startWatch(t, { tickMs: 150, gapMs: 300, changeGapMs: 600 }, unread(0, 1));
	const latest1 = tsNow();
	activity(thread(latest1));
	await until(() => polls().length === 1, 15_000, "the first full poll");
	const dmReads = () => calls().filter((c) => c.cmd === "messages" && c.args[1] === "D1" && c.ws === "guild").length;
	const threadReads = () => calls().filter((c) => c.cmd === "messages" && c.args[1].includes("C9") && c.args[1].includes("guild.slack.com")).length;
	const settle = async (n, what) => {
		await until(() => polls().length >= n, 5000, what);
		// The messages reads come after activity: wait until none has landed for longer than a call takes.
		const reads = () => calls().filter((c) => c.cmd === "messages").length;
		for (let m = -1, quietSince = Date.now(); Date.now() - quietSince < 400; await sleep(25)) {
			if (reads() !== m) [m, quietSince] = [reads(), Date.now()];
		}
	};
	await settle(1, "first");
	assert.deepEqual([dmReads(), threadReads()], [1, 1], "the first poll reads both");

	// Three change-driven polls from a channel nobody reads: the DM and the thread stay as they were.
	for (let k = 1; k <= 3; k++) {
		state(unread(k, 1));
		await settle(1 + k, `change-driven poll ${k}`);
	}
	assert.deepEqual([dmReads(), threadReads()], [1, 1], "unchanged: not read again");

	// Genuinely new: a DM count and a newer thread reply are each read once more.
	const before = polls().length;
	state(unread(3, 2));
	activity(thread(tsNow()));
	await settle(before + 1, "the poll the DM brings");
	await until(() => dmReads() === 2 && threadReads() === 2, 5000, "the re-reads");
	assert.deepEqual([dmReads(), threadReads()], [2, 2], "changed: read again, once");

	// Read, then a new message at the same count: a fast check that sees the DM gone forgets it,
	// so the next poll reads it again even though D1:2 looks like before.
	state({ channels: [{ id: "C1", mentions: 4 }], dms: [] });
	await sleep(500); // a few fast ticks see D1 gone
	const reads = dmReads();
	const at = polls().length;
	state(unread(5, 2));
	await settle(at + 1, "the poll after the DM came back");
	await until(() => dmReads() === reads + 1, 5000, "the read of the DM that came back at the same count");
});

test("turning active (after hours -> active) brings the next full poll in to the active floor", async (t) => {
	const { polls, POLL } = await startWatch(t, { tickMs: 150, gapMs: 300 }, { channels: [], dms: [] }, { startHour: 24 });
	await until(() => polls().length === 1, 15_000, "the first full poll (after hours)");
	await sleep(500);
	POLL.startHour = 0; // 7am: active now; the after-hours cadence had the next poll 15 min out
	await until(() => polls().length === 2, 3000 + 3000, "the floor poll after turning active");
	assert.ok(polls()[1].start - polls()[0].end < 3000 + 1500, "within the active floor");
});

test("a watch restarted while the old loop still polls gets its first poll at once, not at the next 30 s tick", async (t) => {
	const { polls, commands, ctx } = await startWatch(t, { tickMs: 150, gapMs: 300 }, { channels: [], dms: [] });
	await sleep(100); // the first poll's unread and activity reads are in flight (300 ms)
	await commands.watch.handler("stop", ctx);
	const restartAt = Date.now();
	await commands.watch.handler("start", ctx);
	await until(() => polls().some((p) => p.start >= restartAt), 5000, "the new watch's first poll");
});
