/**
 * botsun-owner across /reload: which copy of the extension answers <pid>.sock, reads Botsun's socket
 * and reconnects. Each copy is the extension's folder with a mark in it, loaded as its own module, as
 * /reload loads one. `today` is the last version that knew nothing of a takeover, from git.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stubPi } from "./helpers/stub-pi.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "owner-reload-"));
const ownerDir = join(home, "owner");
const keysFile = join(home, "owner-keys.json");
const pinDir = join(home, "pins");
const pidSock = join(ownerDir, `${process.pid}.sock`);
Object.assign(process.env, {
	HOME: home,
	PI_OWNER_NAME: "Ada",
	BOEHSLINE_CONFIG: join(home, "boehsline.json"),
	BOEHSLINE_ENABLE: "botsun-owner",
	BOTSUN_OWNER_RETRY_MS: "50",
	BOTSUN_OWNER_DIR: ownerDir,
	BOTSUN_OWNER_KEYS: keysFile,
	BOTSUN_OWNER_PIN_DIR: pinDir,
	XDG_STATE_HOME: join(home, "state"),
});
for (const name of ["BOTSUN_OWNER_DEBUG", "TMUX", "TMUX_PANE", "PI_SUBAGENT_CHILD"]) delete process.env[name];
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

const STORE = Symbol.for("botsun-owner.v1");
const held = () => globalThis[STORE];
const FOLDER = "extensions/opt-in/botsun-owner";
const BEFORE = "dfb427c";
const archive = spawnSync("git", ["archive", BEFORE, "extensions", "lib", "packages"], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
const noToday = archive.status === 0 ? false : `${BEFORE} isn't in this clone`;

const cleanups = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()();
	if (held()) {
		const m = await mount("Z");
		await m.start("reload");
		await m.stop("quit");
		cleanups.length = 0;
	}
});
beforeEach(() => {
	rmSync(pinDir, { recursive: true, force: true });
	delete globalThis[Symbol.for("botsun-owner.launch")];
	delete globalThis[Symbol.for("botsun-owner.returns.v1")];
});

async function until(check, what = "it", ms = 3000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 5));
	}
	assert.fail(`timed out waiting for ${what}`);
}

let copies = 0;
function copyOf(mark, version) {
	const root = join(home, `copy-${++copies}`);
	mkdirSync(root);
	if (version === "today") {
		assert.equal(spawnSync("tar", ["-x", "-C", root], { input: archive.stdout }).status, 0);
	} else {
		cpSync(join(repo, FOLDER), join(root, FOLDER), { recursive: true });
		symlinkSync(join(repo, "lib"), join(root, "lib"));
		symlinkSync(join(repo, "bin"), join(root, "bin"));
	}
	symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
	writeFileSync(join(root, "package.json"), '{"type":"module"}');
	const index = join(root, FOLDER, "index.ts");
	let source = readFileSync(index, "utf8");
	for (const [from, to] of [
		['return ["say", "say_id"', `return ["copy_${mark}", "say", "say_id"`],
		['if (v === 1 && type === "color") return', `if (type === "who") return write(c, "who", { by: "${mark}" });\n\tif (v === 1 && type === "color") return`],
	]) {
		assert.equal(source.split(from).length, 2, `one place to mark: ${from}`);
		source = source.replace(from, to);
	}
	writeFileSync(index, source);
	return pathToFileURL(index).href;
}

async function mount(mark, { version, sid = "sid-a", ui } = {}) {
	const mod = await import(copyOf(mark, version));
	const s = stubPi();
	s.pi.getSessionName = () => undefined;
	await mod.default(s.pi);
	const ctx = {
		cwd: "/tmp/work/proj", hasUI: true, mode: "tui", isIdle: () => true, ...(ui ? { ui } : {}),
		sessionManager: { getSessionFile: () => `/tmp/sessions/${sid}.jsonl`, getSessionId: () => sid },
	};
	const m = { ...s, mod, ctx, mark, fire: (event, payload = {}) => s.fire(event, payload, ctx) };
	m.stop = (reason) => m.fire("session_shutdown", { reason });
	m.start = (reason) => m.fire("session_start", { reason });
	cleanups.push(() => m.stop("quit"));
	return m;
}

async function swap(from, mark, { reason = "reload", ...opts } = {}) {
	await from.stop(reason);
	const next = await mount(mark, opts);
	await next.start(reason);
	return next;
}

let socks = 0;
async function botsun(path = join(home, `b${++socks}.sock`)) {
	const lines = [];
	const conns = new Set();
	let accepted = 0;
	const srv = createServer((c) => {
		accepted++;
		conns.add(c);
		let buf = "";
		c.setEncoding("utf8");
		c.on("data", (d) => {
			buf += d;
			for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) lines.push(JSON.parse(buf.slice(0, i)));
		});
		c.on("error", () => {});
		c.on("close", () => conns.delete(c));
	});
	await new Promise((r) => srv.listen(path, r));
	const stop = () => new Promise((r) => { for (const c of conns) c.destroy(); srv.close(() => r()); });
	cleanups.push(() => srv.listening && stop());
	process.env.BOTSUN_OWNER_SOCK = path;
	return {
		path, lines, conns, stop,
		accepted: () => accepted,
		types: () => lines.map((l) => l.type),
		raw: (text) => { for (const c of conns) c.write(text); },
	};
}

async function first(srv, mark, opts) {
	const m = await mount(mark, opts);
	await m.start("startup");
	await until(() => srv.types().includes("hello") && existsSync(pidSock), "the first hello");
	return m;
}

function dial() {
	const c = createConnection(pidSock);
	c.setEncoding("utf8");
	let buf = "";
	c.on("data", (d) => { buf += d; });
	const reply = new Promise((resolve, reject) => {
		c.on("close", () => (buf ? resolve(JSON.parse(buf)) : reject(new Error("hung up"))));
		c.on("error", reject);
	});
	reply.catch(() => {});
	return { opened: new Promise((r) => c.once("connect", r)), send: (req) => { c.write(`${JSON.stringify(req)}\n`); return reply; } };
}
const ask = (req) => dial().send(req);

function phone() {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-65);
	writeFileSync(keysFile, JSON.stringify({ devices: { 7: raw.toString("base64") } }));
	chmodSync(keysFile, 0o600);
	const sha = (s) => createHash("sha256").update(s).digest("hex");
	const signed = (nonce, decision, payload, sid = "sid-a") => {
		const message = ["botsun-sign-v2", "7", nonce, "session", sid, decision, sha(payload)].join("\n");
		return {
			nonce, device_id: 7, sig_v: 2,
			signature: cryptoSign("sha256", Buffer.from(message), { key: privateKey, dsaEncoding: "der" }).toString("base64"),
		};
	};
	const say = (nonce, text, id, sid) =>
		({ type: "say", text, client_id: id, ...signed(nonce, "say", `botsun-propose-text-v2\n${id}\n${text}`, sid) });
	say.video = (nonce, text, id, bytes) => {
		const up = { path: join(process.env.BOTSUN_UPLOADS_DIR, `${randomBytes(16).toString("hex")}.part`), name: "clip.mp4", mime: "video/mp4", bytes: bytes.length, sha256: sha(bytes) };
		writeFileSync(up.path, bytes, { mode: 0o600 });
		const payload = `botsun-say-attach-v2\n${id}\n${sha(text)}\nupload ${sha(up.name)} ${up.sha256} ${up.bytes}`;
		return { type: "say", text, uploads: [up], client_id: id, ...signed(nonce, "say_attach", payload) };
	};
	say.act = (nonce, type) => ({ type, ...signed(nonce, type, type) });
	return say;
}
const nonce = async () => (await ask({ type: "nonce" })).nonce;
const ID = "0b9e6a4e-1f2c-4c55-9a3e-6d1f2b3c4d5e";
const copyIn = (features) => (features ?? []).filter((f) => f.startsWith("copy_")).map((f) => f.slice(5));

async function answersAlone(srv, mark) {
	assert.deepEqual(copyIn((await ask({ type: "nonce" })).features), [mark], "who answers <pid>.sock");
	const at = srv.lines.length;
	srv.raw('{"v":1,"type":"who"}\n');
	await until(() => srv.lines.slice(at).some((l) => l.type === "who"), "an answer on Botsun's socket");
	assert.deepEqual(srv.lines.slice(at).filter((l) => l.type === "who").map((l) => l.by), [mark], "who reads Botsun's line");
}

async function reconnects(srv, mark) {
	await srv.stop();
	const again = await botsun(srv.path);
	await until(() => again.types().includes("hello"), "a hello after the reconnect");
	assert.deepEqual(copyIn(again.lines.find((l) => l.type === "hello").features), [mark], "who reconnects");
	return again;
}

function oneOfEach() {
	const c = held();
	assert.equal(c.server.listenerCount("connection"), 1);
	assert.equal(c.server.listenerCount("error"), 1);
	for (const event of ["connect", "data", "error", "close"]) assert.equal(c.sock.listenerCount(event), 1, event);
}

test("after a reload the new copy answers the phone, reads Botsun's line and reconnects", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	await answersAlone(srv, "A");
	await swap(a, "B");
	await answersAlone(srv, "B");
	await reconnects(srv, "B");
});

test("one reload takes over from today's code, which knows nothing of it", { skip: noToday }, async () => {
	const srv = await botsun();
	const a = await first(srv, "A", { version: "today" });
	await answersAlone(srv, "A");
	await swap(a, "B");
	await answersAlone(srv, "B");
	assert.equal(srv.accepted(), 1, "on the same connection");
	assert.equal(srv.types().filter((t) => t === "hello").length, 1);
	assert.ok(!srv.types().includes("bye"));
	oneOfEach();
	await reconnects(srv, "B");
});

test("a retry that was waiting while Botsun was away is the new copy's", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	await srv.stop();
	await until(() => held().retryTimer, "a retry");
	const old = held().retryTimer;
	await swap(a, "B");
	assert.ok(held().retryTimer !== old, "a timer of its own");
	const again = await botsun(srv.path);
	await until(() => again.types().includes("hello"), "a hello");
	assert.deepEqual(copyIn(again.lines[0].features), ["B"]);
	assert.equal(again.accepted(), 1);
});

test("a reload keeps the connection: no bye, no second hello, the same socket file", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	const before = statSync(pidSock);
	await a.stop("reload");
	assert.equal(statSync(pidSock).ino, before.ino, "there in between");
	const b = await mount("B");
	await b.start("reload");
	assert.equal(statSync(pidSock).ino, before.ino, "never bound again");
	assert.equal(statSync(pidSock).mode & 0o777, 0o600);
	assert.equal(statSync(ownerDir).mode & 0o777, 0o700);
	await answersAlone(srv, "B");
	assert.equal(srv.accepted(), 1);
	assert.deepEqual(srv.types().filter((t) => t === "hello" || t === "bye"), ["hello"]);
});

const saysBack = (srv) => srv.lines.filter((l) => "reloaded" in l).map((l) => [l.type, l.reloaded]);

test("a reload says it is back once, on its features line, with no hello; the next features line doesn't", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	const b = await swap(a, "B");
	await answersAlone(srv, "B");
	assert.deepEqual(saysBack(srv), [["features", true]]);
	assert.equal(srv.types().filter((t) => t === "hello").length, 1);
	const lines = () => srv.lines.filter((l) => l.type === "features");
	const before = lines().length;
	held().reload = undefined;
	await b.fire("session_start", { reason: "startup" });
	await until(() => lines().length > before, "a second features line");
	await answersAlone(srv, "B");
	assert.deepEqual(saysBack(srv), [["features", true]]);
});

for (const [reason, sid] of [["new", "sid-b"], ["resume", "sid-b"], ["fork", "sid-b"], ["reload", "sid-b"]]) {
	test(`a ${reason} into another conversation doesn't say it is back from a reload`, async () => {
		const srv = await botsun();
		const a = await first(srv, "A");
		await swap(a, "B", { reason, sid });
		await answersAlone(srv, "B");
		assert.ok(srv.types().includes("features"));
		assert.deepEqual(saysBack(srv), []);
	});
}

test("a reload while Botsun is away says only hello once it is back", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	await srv.stop();
	await until(() => held().retryTimer, "a retry");
	await swap(a, "B");
	const again = await botsun(srv.path);
	await until(() => again.types().includes("hello"), "a hello");
	await answersAlone(again, "B");
	assert.deepEqual(saysBack(again), []);
});

test("the socket is 0600 as soon as it is there, in a 0700 folder", async () => {
	await botsun();
	mkdirSync(ownerDir, { recursive: true });
	chmodSync(ownerDir, 0o755);
	const a = await mount("A");
	const started = a.start("startup");
	assert.equal(statSync(pidSock).mode & 0o777, 0o600);
	assert.equal(statSync(ownerDir).mode & 0o777, 0o700);
	await started;
});

test("a connection opened before the reload is answered by the new copy", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	const early = dial();
	await early.opened;
	await answersAlone(srv, "A");
	await swap(a, "B");
	const reply = await early.send({ type: "nonce" });
	assert.deepEqual(copyIn(reply.features), ["B"]);
	const say = phone();
	assert.equal((await ask(say(reply.nonce, "hi", ID))).ok, true, "and its nonce is good");
});

for (const type of ["close", "reload", "restart"]) test(`a signed ${type} on a connection opened before the reload is done, once`, async () => {
	const { TMUX, TMUX_PANE } = process.env;
	const { title } = process;
	const socket = join(home, `tmux-${++socks}.sock`);
	const tmux = createServer();
	await new Promise((r) => tmux.listen(socket, r));
	cleanups.push(() => {
		tmux.close();
		process.title = title;
		for (const [name, was] of Object.entries({ TMUX, TMUX_PANE })) if (was === undefined) delete process.env[name]; else process.env[name] = was;
	});
	Object.assign(process.env, { TMUX: `${socket},1,0`, TMUX_PANE: "%12" });
	process.title = "pi";
	const live = join(home, "state", "pi-restart", "live");
	mkdirSync(live, { recursive: true });
	const sessionFile = join(home, "temporary-session.jsonl");
	writeFileSync(sessionFile, "{}\n");
	writeFileSync(join(live, `${process.pid}.json`), JSON.stringify({ pid: process.pid, pane: "%12", socket, sessionFile }));
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A");
	const early = dial();
	await early.opened;
	await answersAlone(srv, "A");
	const b = await swap(a, "B");
	const done = [];
	a.ctx.shutdown = () => done.push("the old copy's");
	b.ctx.shutdown = () => done.push("close");
	b.pi.sendUserMessage = (text) => done.push(text.split(" ")[0]);
	held().spawnRestart = (pane) => done.push(pane);
	assert.equal((await early.send(say.act(await nonce(), type))).ok, true);
	await until(() => done.length, `the ${type}`);
	await new Promise((r) => setTimeout(r, 30));
	assert.deepEqual(done, [{ close: "close", reload: "/botsun-reload", restart: "%12" }[type]]);
	assert.equal(a.sent.length, 0);
});

test("a connection opened on today's code gives out no nonce after the reload, and takes none", { skip: noToday }, async () => {
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A", { version: "today" });
	const [asks, says] = [dial(), dial()];
	await Promise.all([asks.opened, says.opened]);
	await answersAlone(srv, "A");
	const b = await swap(a, "B");
	assert.deepEqual(await asks.send({ type: "nonce" }), { error: "bad request" });
	const good = await nonce();
	assert.deepEqual(await says.send(say(good, "hi", ID)), { error: "nonce is expired or used" });
	assert.equal(b.sent.length, 0);
	assert.equal((await ask(say(good, "hi", ID))).ok, true, "the new copy still takes that nonce");
	assert.equal(b.sent.length, 1);
});

test("a connection opened on today's code can't put a call's held words in after the reload; the new copy can", { skip: noToday }, async () => {
	const srv = await botsun();
	const a = await first(srv, "A", { version: "today" });
	const proposal = createHash("sha256").update("botsun-propose-text-v1\nreworded").digest("hex");
	held().held = new Map([
		["w1", { text: "call words", at: Date.now() }],
		["w2", { text: "yes", at: Date.now(), proposal, sigV: 2, deviceId: "7" }],
	]);
	const [releases, confirms] = [dial(), dial()];
	await Promise.all([releases.opened, confirms.opened]);
	await answersAlone(srv, "A");
	const b = await swap(a, "B");
	const confirm = { type: "confirm", id: "w2", text: "reworded", mode: "queue" };
	assert.deepEqual(await releases.send({ type: "release", ids: ["w1"], mode: "queue" }), { error: "not waiting: w1" });
	assert.deepEqual(await confirms.send(confirm), { error: "not waiting: w2" });
	assert.equal(a.sent.length + b.sent.length, 0);
	assert.equal((await ask({ type: "release", ids: ["w1"], mode: "queue" })).ok, true);
	assert.equal((await ask(confirm)).ok, true);
	assert.deepEqual(b.sent.map((s) => s.content), ["call words", "reworded"]);
});

for (const version of [undefined, "today"]) test(`no nonce outlives a reload, and none works twice (from ${version ?? "this"} code)`, { skip: version && noToday }, async () => {
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A", { version });
	const old = await nonce();
	const b = await swap(a, "B");
	assert.equal((await ask(say(old, "hi", ID))).error, "nonce is expired or used");
	const fresh = await nonce();
	assert.equal((await ask(say(fresh, "hi", ID))).ok, true);
	assert.equal((await ask(say(fresh, "hi", ID))).error, "nonce is expired or used");
	assert.equal(b.sent.length, 1);
});

test("between shutdown and start nothing signed is taken, and no nonce is given out", async () => {
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A");
	const old = await nonce();
	held().callWords = new Map([["w1", { text: "call words", at: Date.now(), sessionId: "sid-a" }]]);
	await a.stop("reload");
	assert.equal((await ask(say(old, "hi", ID))).error, "nonce is expired or used");
	assert.equal((await ask({ type: "nonce" })).error, "this session has no id yet");
	assert.match((await ask({ type: "release", ids: ["w1"], mode: "queue" })).error, /can't take released words yet/);
	assert.equal(held().callWords.size, 1, "the call's words still wait");
	assert.equal(a.sent.length, 0);
	const b = await mount("B");
	await b.start("reload");
	assert.equal((await ask(say(await nonce(), "hi", ID))).ok, true);
	assert.equal((await ask({ type: "release", ids: ["w1"], mode: "queue" })).ok, true);
	assert.deepEqual(b.sent.map((s) => s.content), ["hi", "call words"]);
});

for (const version of [undefined, "today"]) test(`a retry after the reload is a duplicate (from ${version ?? "this"} code)`, { skip: version && noToday }, async () => {
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A", { version });
	assert.equal((await ask(say(await nonce(), "once", ID))).delivered, "prompt");
	const b = await swap(a, "B");
	assert.deepEqual(await ask(say(await nonce(), "once", ID)), { ok: true, delivered: "duplicate" });
	assert.equal(a.sent.length + b.sent.length, 1);
});

let retryOf;
async function openSay(version) {
	const srv = await botsun();
	const say = phone();
	retryOf = (n) => say(n, "behind a video", ID);
	const a = await first(srv, "A", { version });
	let open;
	const gate = new Promise((r) => { open = r; });
	held().framing = gate;
	assert.equal((await ask(say(await nonce(), "behind a video", ID))).ok, true);
	const waiting = dial().send(say(await nonce(), "behind a video", ID));
	let answered = false;
	void waiting.then(() => { answered = true; }, () => { answered = true; });
	await ask({ type: "queue_item" });
	assert.equal(answered, false, "the retry waits for the first");
	return { srv, a, open, waiting, idle: () => assert.equal(answered, false) };
}
const settled = () => until(() => !held().saidPending.size, "the delivery");

for (const version of [undefined, "today"]) test(`a request open across the reload finishes once, through the new copy (from ${version ?? "this"} code)`, { skip: version && noToday }, async () => {
	const { a, open, waiting, idle } = await openSay(version);
	const b = await swap(a, "B");
	idle();
	open();
	assert.deepEqual(await waiting, { ok: true, delivered: "duplicate" });
	assert.deepEqual(b.sent.map((s) => s.content), ["behind a video"]);
	assert.equal(a.sent.length, 0);
});

test("words ready between shutdown and start go in once, when the new copy starts", async () => {
	const { a, open, waiting } = await openSay();
	await a.stop("reload");
	open();
	await settled();
	assert.deepEqual(await waiting, { ok: true, delivered: "duplicate" });
	assert.equal(a.sent.length, 0, "not into the instance that is gone");
	const b = await mount("B");
	await b.start("reload");
	assert.deepEqual(b.sent.map((s) => s.content), ["behind a video"]);
	const c = await swap(b, "C");
	assert.equal(c.sent.length, 0, "and not again");
});

test("words ready while pi moves to another conversation go back to the phone", async () => {
	const { srv, a, open } = await openSay();
	await a.stop("new");
	open();
	await settled();
	const b = await mount("B", { sid: "sid-b" });
	await b.start("new");
	await until(() => srv.types().includes("returned"), "the words");
	const { session_id: sid, steers } = srv.lines.find((l) => l.type === "returned");
	assert.deepEqual([sid, steers[0].id, steers[0].text, steers[0].why], ["sid-b", ID, "behind a video", "stopped"]);
	assert.equal(b.sent.length, 0);
});

const returned = (srv) => srv.lines.filter((l) => l.type === "returned").flatMap((l) => l.steers.map((s) => [l.session_id, s.id, s.text, s.why]));
const BACK = [["sid-b", ID, "behind a video", "stopped"]];

function callPhone() {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	writeFileSync(keysFile, JSON.stringify({ devices: {}, call_devices: { 7: publicKey.export({ format: "der", type: "spki" }).subarray(-65).toString("base64") } }));
	chmodSync(keysFile, 0o600);
	const sha = (s) => createHash("sha256").update(s).digest("hex");
	return async (text, { sid = "sid-a", proposal } = {}) => {
		const n = await nonce();
		const wav = sha(`audio of ${text}`);
		const message = ["botsun-sign-v2", "7", n, "session", sid, "say_audio", sha([wav, ...(proposal ? [proposal] : [])].join("\n"))].join("\n");
		const signature = cryptoSign("sha256", Buffer.from(message), { key: privateKey, dsaEncoding: "der" }).toString("base64");
		const reply = await ask({ type: "say_audio", text, nonce: n, device_id: 7, sig_v: 2, wav_sha256: wav, signature, hold: true, ...(proposal ? { proposal_sha256: proposal } : {}) });
		assert.equal(reply.ok, true, reply.error);
		return reply.held;
	};
}
const REWORDED = createHash("sha256").update("botsun-propose-text-v1\nreworded").digest("hex");
const wordsBack = (srv) => returned(srv).map(([sid, , text, why]) => [sid, text, why]);
const waitingIds = (srv) => srv.lines.filter((l) => l.type === "held").at(-1).held.map((h) => h.id);

for (const reason of ["new", "resume", "fork"]) test(`a call's held words go back to the phone at a /${reason}, and never into the other conversation`, async () => {
	const srv = await botsun();
	const hold = callPhone();
	const a = await first(srv, "A");
	const words = await hold("call words");
	const yes = await hold("yes", { proposal: REWORDED });
	const b = await swap(a, "B", { reason, sid: "sid-b" });
	assert.deepEqual(await ask({ type: "release", ids: [words], mode: "queue" }), { error: `not waiting: ${words}` });
	assert.deepEqual(await ask({ type: "confirm", id: yes, text: "reworded", mode: "queue" }), { error: `not waiting: ${yes}` });
	await until(() => returned(srv).length === 2, "the words");
	assert.deepEqual(wordsBack(srv), [["sid-b", "call words", "stopped"], ["sid-b", "yes", "stopped"]]);
	assert.deepEqual(waitingIds(srv), []);
	assert.ok(srv.types().indexOf("session") < srv.types().indexOf("returned"), "to the conversation the phone follows now");
	assert.equal(a.sent.length + b.sent.length, 0);
	const own = await hold("said here", { sid: "sid-b" });
	assert.equal((await ask({ type: "release", ids: [own], mode: "queue" })).ok, true);
	assert.deepEqual(b.sent.map((s) => s.content), ["said here"]);
});

test("a call's held words wait through a reload of the same conversation, and nothing goes back", async () => {
	const srv = await botsun();
	const hold = callPhone();
	const a = await first(srv, "A");
	const words = await hold("call words");
	const b = await swap(a, "B");
	assert.equal((await ask({ type: "release", ids: [words], mode: "queue" })).ok, true);
	assert.deepEqual(b.sent.map((s) => s.content), ["call words"]);
	assert.deepEqual(returned(srv), []);
});

test("words held by a version that didn't say for which conversation go back at a /new too", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	held().callWords = new Map([["w1", { text: "call words", at: Date.now() }]]);
	const b = await swap(a, "B", { reason: "new", sid: "sid-b" });
	assert.deepEqual(await ask({ type: "release", ids: ["w1"], mode: "queue" }), { error: "not waiting: w1" });
	await until(() => returned(srv).length === 1, "the words");
	assert.deepEqual(wordsBack(srv), [["sid-b", "call words", "stopped"]]);
	assert.equal(b.sent.length, 0);
});

test("words held for another conversation are refused even if they are still here", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	held().callWords = new Map([["w1", { text: "yes", at: Date.now(), sessionId: "sid-b", proposal: REWORDED, sigV: 2, deviceId: "7" }]]);
	assert.deepEqual(await ask({ type: "release", ids: ["w1"], mode: "steer" }), { error: "not waiting: w1" });
	assert.deepEqual(await ask({ type: "confirm", id: "w1", text: "reworded", mode: "queue" }), { error: "not waiting: w1" });
	assert.equal(a.sent.length, 0);
});

test("a call's held words go back to the phone when pi quits", async () => {
	const srv = await botsun();
	const hold = callPhone();
	const a = await first(srv, "A");
	await hold("call words");
	await a.stop("quit");
	await until(() => srv.types().includes("bye"), "bye");
	assert.deepEqual(wordsBack(srv), [["sid-a", "call words", "stopped"]]);
});

for (const reason of ["new", "resume", "fork"]) test(`words behind a video go back to the phone after a /${reason}, not into the other conversation`, async () => {
	const { srv, a, open, waiting } = await openSay();
	const b = await swap(a, "B", { reason, sid: "sid-b" });
	open();
	await settled();
	assert.deepEqual(await waiting, { ok: true, delivered: "duplicate" }, "they are not taken twice");
	await answersAlone(srv, "B");
	assert.equal(a.sent.length + b.sent.length, 0);
	assert.deepEqual(returned(srv), BACK);
});

test("words behind a video go in once when pi is back in their conversation by then", async () => {
	const { srv, a, open } = await openSay();
	const b = await swap(a, "B", { reason: "new", sid: "sid-b" });
	const c = await swap(b, "C", { reason: "resume", sid: "sid-a" });
	open();
	await settled();
	await answersAlone(srv, "C");
	assert.deepEqual([a, b, c].map((m) => m.sent.map((s) => s.content)), [[], [], ["behind a video"]]);
	assert.deepEqual(returned(srv), []);
});

async function openVideo(t) {
	process.env.BOTSUN_UPLOADS_DIR = mkdtempSync(join(home, "uploads-"));
	process.env.BOTSUN_OWNER_INBOX = mkdtempSync(join(home, "inbox-"));
	cleanups.push(() => { delete process.env.BOTSUN_UPLOADS_DIR; delete process.env.BOTSUN_OWNER_INBOX; });
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A");
	const probe = await openFile(keysFile);
	const files = Object.getPrototypeOf(probe);
	await probe.close();
	let open, reading;
	const gate = new Promise((r) => { open = r; });
	const started = new Promise((r) => { reading = r; });
	const read = files.read;
	t.mock.method(files, "read", async function (...args) { reading(); await gate; return read.apply(this, args); });
	const reply = ask(say.video(await nonce(), "behind a video", ID, Buffer.from("not really a film")));
	await started;
	return { srv, a, open, reply, inbox: () => readdirSync(join(process.env.BOTSUN_OWNER_INBOX, String(process.pid))) };
}

test("a long video still being hashed at a /new goes back to the phone, and its copy is removed", async (t) => {
	const { srv, a, open, reply, inbox } = await openVideo(t);
	const b = await swap(a, "B", { reason: "new", sid: "sid-b" });
	open();
	assert.deepEqual(await reply, { ok: true, delivered: "held" });
	await settled();
	await answersAlone(srv, "B");
	assert.equal(a.sent.length + b.sent.length, 0);
	assert.deepEqual(returned(srv), BACK);
	assert.deepEqual(inbox(), []);
});

test("a long video still being hashed at a reload goes in once", async (t) => {
	const { srv, a, open, reply, inbox } = await openVideo(t);
	const b = await swap(a, "B");
	open();
	assert.deepEqual(await reply, { ok: true, delivered: "prompt" });
	await settled();
	await answersAlone(srv, "B");
	assert.equal(a.sent.length, 0);
	assert.equal(b.sent.length, 1);
	assert.match(b.sent[0].content, /^behind a video\n/);
	assert.equal(inbox().length, 1);
	assert.deepEqual(returned(srv), []);
});

test("words ready when no new copy ever starts go back to the phone before the bye", async (t) => {
	const { srv, a, open } = await openSay();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stopped = a.stop("reload");
	t.mock.timers.tick(0);
	await stopped;
	open();
	while (held().saidPending.size) await new Promise((r) => setImmediate(r));
	t.mock.timers.tick(10_000);
	t.mock.timers.reset();
	await until(() => srv.types().includes("bye"), "a bye");
	assert.deepEqual(srv.types().slice(-2), ["returned", "bye"]);
	assert.equal(srv.lines.at(-2).steers[0].text, "behind a video");
	assert.ok(!held(), "the connection is gone");
	assert.equal(existsSync(pidSock), false);
});

async function closedEarly(t) {
	const { srv, a, open, waiting } = await openSay();
	const old = held();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stopped = a.stop("reload");
	t.mock.timers.tick(0);
	await stopped;
	t.mock.timers.tick(10_000);
	t.mock.timers.reset();
	assert.equal(old.closed, true);
	await until(() => srv.types().includes('bye'), 'the final bye');
	assert.deepEqual(srv.types().slice(-2), ['returned', 'bye']);
	assert.deepEqual(returned(srv), CLOSED_BACK);
	const ready = async () => {
		open();
		await until(() => !old.saidPending.size, "the delivery");
		return waiting;
	};
	return { srv, a, old, ready };
}
async function startAgain(srv, sid) {
	const b = await mount("B", { sid });
	await b.start("reload");
	await until(() => srv.types().filter((l) => l === "hello").length === 2, "a new connection");
	return b;
}

const CLOSED_BACK = [['sid-a', ID, 'behind a video', 'stopped']];

test("words returned at timeout never enter the replacement until a manual retry", async (t) => {
	const { srv, a, old, ready } = await closedEarly(t);
	const b = await startAgain(srv);
	assert.ok(held() !== old, "a new connection");
	assert.deepEqual(await ready(), { ok: true, delivered: "duplicate" });
	assert.equal(a.sent.length, 0);
	assert.equal(b.sent.length, 0);
	assert.equal(old.waiting.length, 0);
	assert.deepEqual(await ask(retryOf(await nonce())), { ok: true, delivered: "prompt" }, "a retry on the new connection");
	assert.deepEqual(b.sent.map((s) => s.content), ["behind a video"]);
	assert.equal(b.sent.length, 1);
	assert.deepEqual(returned(srv), [...CLOSED_BACK, ...CLOSED_BACK]);
});

test("words the phone sent again on the new connection don't go in a second time from the old one", async (t) => {
	const { srv, ready } = await closedEarly(t);
	const b = await startAgain(srv);
	assert.deepEqual(await ask(retryOf(await nonce())), { ok: true, delivered: "prompt" });
	await ready();
	await answersAlone(srv, "B");
	assert.deepEqual(b.sent.map((s) => s.content), ["behind a video"]);
	assert.deepEqual(returned(srv), [...CLOSED_BACK, ...CLOSED_BACK]);
});

test("words returned at timeout stay with their original conversation", async (t) => {
	const { srv, ready } = await closedEarly(t);
	const b = await startAgain(srv, "sid-b");
	await ready();
	await answersAlone(srv, "B");
	assert.equal(b.sent.length, 0);
	assert.deepEqual(returned(srv), CLOSED_BACK);
});

test("words returned at timeout, with nobody there, go nowhere later", async (t) => {
	process.env.BOTSUN_OWNER_DEBUG = "1";
	cleanups.push(() => { delete process.env.BOTSUN_OWNER_DEBUG; });
	const logs = join(home, ".local", "state", "botsun");
	mkdirSync(logs, { recursive: true });
	const log = () => (existsSync(join(logs, "owner-client.log")) ? readFileSync(join(logs, "owner-client.log"), "utf8") : "");
	const { srv, a, old, ready } = await closedEarly(t);
	assert.deepEqual(await ready(), { ok: true, delivered: 'duplicate' }, 'the retry cannot take the returned words');
	assert.ok(!/owner say with a video: .*closed/.test(log()));
	assert.ok(!log().includes("behind a video"), "never the words");
	const b = await startAgain(srv);
	assert.equal(a.sent.length + b.sent.length + old.waiting.length, 0);
	assert.deepEqual(returned(srv), [...CLOSED_BACK, ...CLOSED_BACK]);
});

test("a start that throws between the two takeovers still ends in a bye, with the waiting words back at the phone", async (t) => {
	const { srv, a, open } = await openSay();
	const c = held();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stopped = a.stop("reload");
	t.mock.timers.tick(0);
	await stopped;
	open();
	while (c.saidPending.size) await new Promise((r) => setImmediate(r));
	const b = await mount("B");
	Object.defineProperty(c, "line", { configurable: true, get: () => () => {}, set: () => { throw new Error("boom"); } });
	await assert.rejects(b.start("reload"), /boom/);
	assert.equal((await ask({ type: "nonce" })).error, "this session has no id yet");
	t.mock.timers.tick(10_000);
	t.mock.timers.reset();
	await until(() => srv.types().includes("bye"), "a bye");
	assert.equal(c.closed, true);
	assert.ok(!held(), "the next start opens its own");
	assert.equal(existsSync(pidSock), false);
	assert.deepEqual(returned(srv), [["sid-a", ID, "behind a video", "stopped"]]);
	assert.equal(a.sent.length + b.sent.length, 0);
});

test("five reloads, a /new, a /resume and a /fork: one server, one listener each, the last copy answers", async () => {
	const srv = await botsun();
	let m = await first(srv, "A");
	const { server, sock } = held();
	let n = 0;
	for (const [reason, sid] of [["reload"], ["reload"], ["new", "sid-b"], ["reload", "sid-b"], ["resume", "sid-a"], ["fork", "sid-c"], ["reload", "sid-c"], ["reload", "sid-c"]]) {
		m = await swap(m, `N${++n}`, { reason, sid });
		oneOfEach();
		await answersAlone(srv, `N${n}`);
	}
	assert.ok(held().server === server, "the same server");
	assert.ok(held().sock === sock, "the same socket to Botsun");
	assert.equal(srv.accepted(), 1);
	assert.ok(!srv.types().includes("bye"));
});

test("a line half read at the reload is finished by the new copy", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	srv.raw('{"v":1,"type":"who"}\n{"v":1,"ty');
	await until(() => srv.types().includes("who"), "the first half");
	await swap(a, "B");
	srv.raw('pe":"who"}\n');
	await until(() => srv.lines.filter((l) => l.type === "who").length === 2, "the line");
	assert.deepEqual(srv.lines.filter((l) => l.type === "who").map((l) => l.by), ["A", "B"]);
	assert.equal(srv.accepted(), 1);
});

test("a line today's code had half read is asked for again: a new connection, a hello, no bye", { skip: noToday }, async () => {
	const srv = await botsun();
	const a = await first(srv, "A", { version: "today" });
	srv.raw('{"v":1,"type":"who"}\n{"v":1,"ty');
	await until(() => srv.types().includes("who"), "the first half");
	await swap(a, "B");
	srv.raw('pe":"who"}\n');
	await until(() => srv.accepted() === 2 && srv.types().filter((t) => t === "hello").length === 2, "a second hello");
	assert.deepEqual(copyIn(srv.lines.findLast((l) => l.type === "hello").features), ["B"]);
	assert.ok(!srv.types().includes("bye"));
	await until(() => srv.conns.size === 1, "the old one to close");
	await answersAlone(srv, "B");
});

test("botsun-core keeps seeing the same live connection, in between too", async () => {
	const srv = await botsun();
	const a = await first(srv, "A");
	const c = held();
	await a.stop("reload");
	assert.ok(held() === c, "after the shutdown");
	const b = await mount("B");
	assert.ok(held() === c, "while the new copy loads");
	assert.ok(b.commands.has("botsun-reload"));
	await b.start("reload");
	assert.ok(held() === c, "after the start");
	assert.equal(c.closed, false);
});

test("a reload back to today's code still answers", { skip: noToday }, async () => {
	const srv = await botsun();
	const say = phone();
	const a = await first(srv, "A");
	const b = await swap(a, "B", { version: "today" });
	assert.equal((await ask(say(await nonce(), "hi", ID))).ok, true);
	assert.equal(b.sent.length, 1);
	const c = await swap(b, "C");
	await answersAlone(srv, "C");
	oneOfEach();
	assert.equal((await ask(say(await nonce(), "more", ID))).ok, true);
	assert.equal(c.sent.length, 1);
});

test("a pin dialog the reload took away doesn't keep the next one from opening", async () => {
	const srv = await botsun();
	const asked = [];
	const ui = { select: async () => {}, input: async () => {}, notify: () => {}, confirm: (title) => { asked.push(title); return new Promise(() => {}); } };
	const a = await first(srv, "A", { ui });
	assert.equal((await ask(phone()(await nonce(), "hi", ID))).ok, true, "the first key is pinned");
	const changed = phone();
	const denied = async () => assert.match((await ask(changed(await nonce(), "hi", ID))).error, /key changed/);
	await denied();
	await until(() => asked.length === 1, "a dialog");
	await denied();
	assert.equal(asked.length, 1, "one at a time");
	await swap(a, "B", { ui });
	await denied();
	await until(() => asked.length === 2, "a dialog after the reload");
});

test("a warning after the reload is sent once, by the new copy", async () => {
	const srv = await botsun();
	const shown = [];
	const ui = { notify: (text) => shown.push(text) };
	const a = await first(srv, "A", { ui });
	ui.notify("same words", "warning");
	await until(() => srv.types().includes("notice"), "a notice");
	await swap(a, "B", { ui });
	ui.notify("same words", "warning");
	const notices = () => srv.lines.filter((l) => l.type === "notice");
	await until(() => notices().length === 2, "the new copy's notice, its repeat guard its own");
	assert.deepEqual(shown, ["same words", "same words"]);
});

for (const [who, core] of [["Botsun's core", true], ["botsun-owner", false]]) {
	test(`taking over from ${who}, ${core ? "what ended in between is cleared on the phone" : "nothing extra is sent"}`, async () => {
		const { publishStatuses } = await import("../lib/footer-snapshot.ts");
		const { publishTodo } = await import("../lib/todo-snapshot.ts");
		const { offerPrompt } = await import("../lib/remote-prompts.ts");
		const srv = await botsun();
		publishStatuses([["one", "old status"]]);
		publishTodo([{ text: "old task", status: "open" }]);
		const old = offerPrompt([{ question: "Old?", options: [{ label: "Yes" }] }], {});
		cleanups.push(() => { old.dispose(); publishStatuses([]); publishTodo([]); });
		const a = await first(srv, "A");
		const hello = srv.lines.find((l) => l.type === "hello");
		assert.deepEqual([hello.statuses.length, hello.todo.total, hello.ask.id], [1, 1, old.id]);
		const at = srv.lines.length;
		await a.stop("reload");
		if (core) held().coreP2 = { version: 1, phase: "yielding", generation: {} };
		publishStatuses([]);
		publishTodo([]);
		old.dispose();
		const b = await mount("B");
		await b.start("reload");
		await until(() => srv.lines.slice(at).some((l) => l.type === "stash"), "the takeover's lines");
		await new Promise((r) => setTimeout(r, 50));
		const shown = srv.lines.slice(at).filter((l) => ["statuses", "todo", "ask", "ask_end"].includes(l.type));
		assert.deepEqual(shown.map((l) => [l.type, l.statuses ?? l.todo]), core ? [["statuses", []], ["todo", null], ["ask_end", undefined]] : []);
		if (!core) return;
		const next = offerPrompt([{ question: "Next?", options: [{ label: "Yes" }] }], {});
		await until(() => srv.lines.at(-1).ask?.id === next.id, "a new question");
		next.dispose();
		await until(() => srv.lines.at(-1).type === "ask_end", "its end");
	});
}

test("taking over from Botsun's core, a connection that came back in between hears a hello", async () => {
	const { offerPrompt } = await import("../lib/remote-prompts.ts");
	const srv = await botsun();
	const a = await first(srv, "A");
	const card = offerPrompt([{ question: "Open?", options: [{ label: "Yes" }] }], {});
	cleanups.push(() => card.dispose());
	const hellos = () => srv.lines.filter((l) => l.type === "hello");
	await a.stop("reload");
	held().coreP2 = { version: 1, phase: "yielding", generation: {}, needsHello: true };
	const b = await mount("B");
	await b.start("reload");
	await until(() => hellos().length === 2, "a hello");
	assert.deepEqual(copyIn(hellos()[1].features), ["B"]);
	assert.equal(hellos()[1].ask.id, card.id);
	card.dispose();
	await until(() => srv.types().includes("ask_end"), "the question's end");
	await swap(b, "C");
	await until(() => srv.types().includes("features"), "the next reload");
	assert.equal(hellos().length, 2, "once");
});
