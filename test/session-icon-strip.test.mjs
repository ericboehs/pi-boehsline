/**
 * session-icon's pictures: Botsun's strip over the export's, the busy loop while the agent works,
 * and the dot when there is neither. A Kitty terminal is faked and stdout is read, not drawn.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import sessionIcon from "../extensions/session-icon/index.ts";
import { hostFrames, hostStripsDir, takeStrip, terminalDrawsIcons } from "../lib/botsun-icons.ts";
import { stubPi } from "./helpers/stub-pi.mjs";

const tmp = mkdtempSync(join(tmpdir(), "session-icon-strip-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
process.env.HOME = tmp;
process.env.BOEHSLINE_CONFIG = join(tmp, "boehsline.json");
process.env.PI_CODING_AGENT_DIR = join(tmp, "agent");
process.env.TERM_PROGRAM = "ghostty";
for (const name of ["TMUX", "BOTSUN_ICON_IMAGES", "PI_SESSION_ICON", "PI_SUBAGENT_CHILD", "BOEHSLINE_ENABLE"]) delete process.env[name];

const PINK_DOT = "\x1b[38;2;255;92;173m●\x1b[39m";
const FRAMES = 27;
const STRIPS = join(tmp, ".local/share/botsun/icon-strips");
mkdirSync(STRIPS, { recursive: true });
/** Where the host would draw the strip a test calls `name`. */
const hosted = (name) => join(STRIPS, `1-${createHash("sha256").update(name).digest("hex")}-pink-83.png`);

function chunk(type, data) {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length);
	body.copy(out, 4);
	out.writeUInt32BE(crc32(body), body.length + 4);
	return out;
}

/** A strip whose frame n is filled with the color (n, tone, 0), with rows more than its header says. */
function strip(path, tone, { frames = FRAMES, extra = 0 } = {}) {
	const width = 128 * frames;
	const row = Buffer.alloc(width * 4 + 1);
	for (let x = 0; x < width; x++) row.set([Math.floor(x / 128), tone, 0, 255], 1 + x * 4);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(128, 4);
	ihdr.set([8, 6], 8);
	const data = deflateSync(Buffer.concat(Array.from({ length: 128 + extra }, () => row)));
	const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	writeFileSync(path, Buffer.concat([head, chunk("IHDR", ihdr), chunk("IDAT", data), chunk("IEND", Buffer.alloc(0))]));
	return path;
}

function exported(name, look, color, tone) {
	const dir = join(tmp, name);
	mkdirSync(join(dir, look), { recursive: true });
	strip(join(dir, look, `${color}.png`), tone);
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({
		colors: [color], looks: { [look]: { frame_ms: 50 } }, frame: { width: 128, height: 128 },
		idle_index: 0, blink_indexes: [1, 2], busy_index: 3, busy_frames: 24,
	}));
	return dir;
}

/** The images written: id -> its frames in order, each { frame, tone, ms }, less the deleted ones. */
function images(out) {
	const found = new Map();
	let open;
	for (const [, keys, payload = ""] of out.matchAll(/\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g)) {
		const k = Object.fromEntries(keys.split(",").map((pair) => pair.split("=")));
		if (k.a === "d") found.delete(Number(k.i));
		else if (k.a === "t" || k.a === "f") {
			open = { id: Number(k.i), ms: Number(k.z ?? 0), data: "" };
			if (k.a === "t") found.set(open.id, []);
		} else if (k.a === "a" && k.r === "1") found.get(Number(k.i))[0].ms = Number(k.z);
		if (!open || k.a === "a" || k.a === "p" || k.a === "d") continue;
		open.data += payload;
		if (k.m === "0") {
			const rgba = inflateSync(Buffer.from(open.data, "base64"));
			found.get(open.id).push({ frame: rgba[0], tone: rgba[1], ms: open.ms });
			open = undefined;
		}
	}
	return found;
}

const idOf = (badge) => {
	const m = /^\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(badge);
	return (Number(m[1]) << 16) | (Number(m[2]) << 8) | Number(m[3]);
};

async function mount(t, { icons = join(tmp, "none"), branch = [], before } = {}) {
	process.env.BOTSUN_ICONS_DIR = icons;
	const s = stubPi();
	const badges = [];
	let out = "";
	const real = process.stdout.write;
	process.stdout.write = function (chunk, ...rest) {
		if (typeof chunk === "string" && chunk.includes("\x1b_G")) {
			out += chunk;
			return true;
		}
		return real.call(process.stdout, chunk, ...rest);
	};
	t.after(() => (process.stdout.write = real));
	s.pi.events.on("footer:name-badge", (v) => badges.push(v.text));
	before?.(s.pi);
	sessionIcon(s.pi);
	await s.fire("session_start", { reason: "startup" }, { hasUI: true, sessionManager: { getBranch: () => branch, getSessionId: () => "sid-1" } });
	return {
		s,
		badges,
		say: (v) => s.pi.events.emit("botsun:icon", v),
		seen: () => images(out),
		shown: () => images(out).get(idOf(badges.at(-1))),
	};
}

const until = async (ok) => {
	for (let i = 0; i < 400; i++) {
		if (ok()) return;
		await new Promise((r) => setTimeout(r, 5));
	}
	assert.fail("never happened");
};
const isPicture = (badge) => badge?.includes("\u{10EEEE}");

test("a custom look is drawn from Botsun's strip, with no export", async (t) => {
	const { s, badges, say, shown } = await mount(t);
	const path = strip(hosted("earl"), 7);
	say({ look: "custom.earl", color: "pink", strip: { path, frameMs: 83 } });
	await until(() => isPicture(badges.at(-1)));
	assert.deepEqual(shown().map((f) => [f.frame, f.tone]), [[0, 7], [1, 7], [2, 7], [1, 7]], "at rest, then a blink");
	assert.deepEqual(s.entries.at(-1).data, { look: "custom.earl", color: "pink", source: "botsun" }, "the path isn't kept");
});

test("it moves while the agent works, and rests after", async (t) => {
	const { s, badges, say, shown } = await mount(t);
	say({ look: "custom.earl", color: "pink", strip: { path: strip(hosted("busy"), 7), frameMs: 83 } });
	await until(() => isPicture(badges.at(-1)));
	const idle = badges.at(-1);
	await s.fire("agent_start", {});
	assert.notEqual(badges.at(-1), idle);
	assert.deepEqual(shown(), Array.from({ length: 24 }, (_, i) => ({ frame: 3 + i, tone: 7, ms: 83 })));
	const busy = badges.at(-1);
	await s.fire("agent_end", {});
	assert.equal(badges.at(-1), idle);
	await s.fire("agent_start", {});
	assert.equal(badges.at(-1), busy, "sent once");
});

test("a redraw under the same name shows, moving if the agent works, and the old images go", async (t) => {
	const { s, badges, say, shown, seen } = await mount(t);
	say({ look: "custom.earl", color: "pink", strip: { path: strip(hosted("one"), 7), frameMs: 83 } });
	await until(() => isPicture(badges.at(-1)));
	await s.fire("agent_start", {});
	const before = badges.at(-1);
	say({ look: "custom.earl", color: "pink", strip: { path: strip(hosted("two"), 9), frameMs: 40 } });
	await until(() => badges.at(-1) !== before);
	assert.deepEqual(shown()[0], { frame: 3, tone: 9, ms: 40 });
	assert.equal(seen().size, 2, "the new idle and busy images");
	assert.equal(s.entries.length, 1, "the look itself didn't change");
	await s.fire("session_shutdown", {});
	assert.equal(seen().size, 0);
});

test("the dot shows until the picture is there", async (t) => {
	const { s, badges, say } = await mount(t);
	say({ look: "custom.earl", color: "pink" });
	await until(() => badges.at(-1) === PINK_DOT);
	await s.fire("agent_start", {});
	assert.equal(badges.at(-1), PINK_DOT);
	say({ look: "custom.earl", color: "pink", strip: { path: hosted("missing"), frameMs: 83 } });
	await until(() => badges.length > 2);
	assert.equal(badges.at(-1), PINK_DOT, "a file that isn't there");
	say({ look: "custom.earl", color: "pink", strip: { path: strip(hosted("late"), 7), frameMs: 83 } });
	await until(() => isPicture(badges.at(-1)));
});

test("a look with no strip is drawn from the export, at the export's pace", async (t) => {
	const { s, badges, say, shown } = await mount(t, { icons: exported("export", "ghost", "pink", 5) });
	say({ look: "ghost", color: "pink" });
	await until(() => isPicture(badges.at(-1)));
	await s.fire("agent_start", {});
	assert.equal(shown().length, 24);
	assert.deepEqual(shown()[0], { frame: 3, tone: 5, ms: 50 });
});

test("Botsun's strip is taken over the export's", async (t) => {
	const { badges, say, shown } = await mount(t, { icons: exported("both", "retro.slime", "pink", 5) });
	say({ look: "retro.slime", color: "pink", strip: { path: strip(hosted("slime"), 7), frameMs: 83 } });
	await until(() => isPicture(badges.at(-1)));
	assert.equal(shown()[0].tone, 7);
});

test("a reload asks botsun-owner for the picture it still holds", async (t) => {
	const branch = [{ type: "custom", customType: "session-icon", data: { look: "custom.earl", color: "pink", source: "botsun" } }];
	const held = { look: "custom.earl", color: "pink", strip: { path: strip(hosted("held"), 7), frameMs: 83 } };
	const asked = [];
	const { badges } = await mount(t, { branch, before: (pi) => pi.events.on("botsun:icon-query", ({ sessionId, reply }) => {
		asked.push(sessionId);
		reply(held);
	}) });
	await until(() => badges.length > 0);
	assert.deepEqual(asked, ["sid-1"]);
	assert.ok(isPicture(badges.at(-1)));
	const other = await mount(t, { branch, before: (pi) => pi.events.on("botsun:icon-query", ({ reply }) => reply({ ...held, look: "ghost" })) });
	await until(() => other.badges.length > 0);
	assert.equal(other.badges.at(-1), PINK_DOT, "another look's picture isn't this one's");
});

test("PI_SESSION_ICON=0 draws nothing, and BOTSUN_ICON_IMAGES=0 the dot", async (t) => {
	const look = { look: "custom.earl", color: "pink", strip: { path: strip(hosted("off"), 7), frameMs: 83 } };
	for (const [name, badge] of [["PI_SESSION_ICON", undefined], ["BOTSUN_ICON_IMAGES", PINK_DOT]]) {
		process.env[name] = "0";
		const { s, badges, say, seen } = await mount(t);
		say(look);
		await s.fire("agent_start", {});
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(badges.at(-1), badge, name);
		assert.equal(seen().size, 0, name);
		delete process.env[name];
	}
});

test("a strip is a path the host would draw, and its pace is kept in bounds", () => {
	assert.equal(hostStripsDir(), STRIPS);
	const path = hosted("any");
	const name = path.slice(STRIPS.length + 1);
	assert.deepEqual(takeStrip({ path, frame_ms: 83 }), { path, frameMs: 83 });
	assert.equal(takeStrip({ path, frame_ms: 1 }).frameMs, 40);
	assert.equal(takeStrip({ path, frame_ms: "x" }).frameMs, 120);
	for (const bad of [name, join(tmp, name), `${STRIPS}/../icon-strips/${name}`, `${STRIPS}/more/${name}`, join(STRIPS, "earl.png"), `${path}.txt`, path.replace("pink", "\x1b"), 7]) {
		assert.equal(takeStrip({ path: bad, frame_ms: 83 }), undefined, String(bad));
	}
	assert.equal(takeStrip(null), undefined);
});

test("only a plain file of a strip's exact size is read", async () => {
	const read = (path) => hostFrames({ path, frameMs: 83 }, 64);
	const good = strip(hosted("good"), 7);
	assert.equal((await read(good)).busy.length, 24);
	const folder = hosted("folder");
	mkdirSync(folder);
	assert.equal(await read(folder), null);
	const text = hosted("text");
	writeFileSync(text, "not a picture");
	assert.equal(await read(text), null);
	const elsewhere = join(tmp, "elsewhere.png");
	renameSync(good, elsewhere);
	symlinkSync(elsewhere, good);
	assert.equal(await read(good), null, "a symlink");
	assert.equal(await read(strip(hosted("wide"), 7, { frames: FRAMES + 1 })), null, "wider than a strip");
	assert.equal(await read(strip(hosted("bomb"), 7, { extra: 1 })), null, "more data than its size needs");
});

test("the picture is drawn in terminals that can show it, Rex too", () => {
	const saved = { TERM_PROGRAM: process.env.TERM_PROGRAM, TERM: process.env.TERM, KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID };
	delete process.env.KITTY_WINDOW_ID;
	process.env.TERM = "xterm-256color";
	try {
		for (const [name, can] of [["rex", true], ["ghostty", true], ["WezTerm", true], ["Apple_Terminal", false], ["trex", false]]) {
			process.env.TERM_PROGRAM = name;
			assert.equal(terminalDrawsIcons(), can, name);
		}
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});
