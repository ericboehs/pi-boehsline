import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { stubCtx, stubPi } from "./helpers/stub-pi.mjs";

// A temp HOME and agent dir (update-check.json), so nothing real is read or written.
const home = mkdtempSync(join(tmpdir(), "update-home-"));
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = home;
// The startup check's wait before it fetches is a test knob: here it is 5 ms.
process.env.PI_UPDATE_CHECK_DELAY_MS = "5";
const config = join(home, "boehsline.json");
process.env.BOEHSLINE_CONFIG = config;
process.env.BOEHSLINE_ENABLE = "update";
delete process.env.PI_SKIP_VERSION_CHECK;
delete process.env.PI_OFFLINE;

const { default: update, forkRoot, findCheckout, checkoutKind, upstreamRemote, upstreamStatus, isNewer, stampState } = await import("../extensions/opt-in/update/index.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 2000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (check()) return;
	assert.fail("timed out waiting");
};

test("update registers /update, the banner renderer and a startup check; it silences pi's own check", () => {
	const s = stubPi();
	update(s.pi);
	assert.deepEqual(s.names(), [
		"command:update",
		"entry-renderer:pi-update-available",
		"on:session_start",
		"renderer:pi-update-available",
	]);
	assert.equal(process.env.PI_SKIP_VERSION_CHECK, "1");
	const complete = s.commands.get("update").getArgumentCompletions;
	assert.deepEqual(complete("ch").map((i) => i.value), ["check"]);
	assert.deepEqual(complete("x"), []);
});

test("isNewer compares major.minor.patch", () => {
	assert.equal(isNewer("1.5.0", "1.4.0"), true);
	assert.equal(isNewer("1.5.0", "1.5.0"), false);
	assert.equal(isNewer("1.4.9", "1.5.0"), false);
	assert.equal(isNewer("1.10.0", "1.9.3"), true);
	assert.equal(isNewer("v2.0.0", "1.99.99"), true);
});

test("a banner renders only while its version is newer than the running pi", () => {
	const s = stubPi();
	update(s.pi);
	const theme = { fg: (_c, t) => t, bold: (t) => t };
	const entry = s.entryRenderers.get("pi-update-available");
	assert.equal(entry({ data: {} }, {}, theme), undefined);
	assert.equal(entry({ data: { version: "0.0.1" } }, {}, theme), undefined, "stale entry hidden");
	assert.ok(entry({ data: { version: "999.0.0" } }, {}, theme), "a component for a newer version");

	// Older sessions stored the banner as a custom message.
	const message = s.renderers.get("pi-update-available");
	assert.equal(message({ details: {} }, {}, theme), undefined);
	assert.equal(message({ details: { version: "0.0.1" } }, {}, theme).children.length, 0, "stale message hidden");
	assert.ok(message({ details: { version: "999.0.0" } }, {}, theme).children.length > 0);
});

const sh = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** An "upstream" repo and a fork clone of it, with the sync script and coding-agent's package.json. */
function forkFixture(version = "1.5.0") {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "update-fork-")));
	const up = join(base, "upstream");
	mkdirSync(join(up, "scripts"), { recursive: true });
	mkdirSync(join(up, "packages", "coding-agent", "dist", "bundle"), { recursive: true });
	writeFileSync(join(up, "scripts", "sync-upstream.sh"), "#!/bin/sh\n");
	writeFileSync(join(up, "packages", "coding-agent", "dist", "bundle", "cli.js"), "");
	const pkg = (v) => writeFileSync(join(up, "packages", "coding-agent", "package.json"), JSON.stringify({ version: v }));
	pkg(version);
	sh(base, "init", "-q", "-b", "main", up);
	sh(up, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
	sh(up, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	const fork = join(base, "fork");
	sh(base, "clone", "-q", up, fork);
	sh(fork, "remote", "add", "upstream", up);
	const release = (v) => {
		pkg(v);
		sh(up, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", `release ${v}`);
	};
	return { fork, release };
}

test("/update without a fork checkout says how to set update.dir", async () => {
	const s = stubPi();
	update(s.pi);
	const saved = process.argv[1];
	process.argv[1] = join(home, "nowhere", "cli.js");
	try {
		const { ctx, notes } = stubCtx();
		await s.commands.get("update").handler("check", ctx);
		assert.equal(notes.at(-1)[0], "error");
		assert.match(notes.at(-1)[1], /"update": \{ "dir"/);
	} finally {
		process.argv[1] = saved;
	}
});

test("forkRoot: the checkout the running pi was started from, or update.dir", () => {
	const { fork } = forkFixture();
	const cli = join(fork, "packages", "coding-agent", "dist", "bundle", "cli.js");
	assert.equal(findCheckout(join(fork, "packages", "coding-agent")), fork);
	assert.equal(forkRoot(cli), fork, "walks up from the entry script");
	assert.equal(forkRoot(join(home, "missing.js")), null);
	writeFileSync(config, JSON.stringify({ update: { dir: fork } }));
	try {
		assert.equal(forkRoot(undefined), fork, "update.dir wins");
	} finally {
		writeFileSync(config, "{}");
	}
});

test("upstreamStatus: how far behind main is, and upstream's version", async () => {
	const { fork, release } = forkFixture("1.5.0");
	assert.deepEqual({ ...(await upstreamStatus(fork)), sha: "" }, { remote: "upstream", behind: 0, version: "1.5.0", sha: "" });
	release("1.6.0");
	const st = await upstreamStatus(fork);
	assert.equal(st.behind, 1);
	assert.equal(st.version, "1.6.0");
	assert.match(st.sha, /^[0-9a-f]{7,}$/);
	assert.equal(sh(fork, "rev-list", "--count", "HEAD"), "1", "main itself is untouched");
});

test("no UI: the startup check does nothing", async () => {
	const s = stubPi();
	update(s.pi);
	await s.fire("session_start", {}, stubCtx({ hasUI: false }).ctx);
	assert.equal(s.sent.length, 0);
});

/**
 * A clean clone of upstream, the way ~/.pi/agent/bin/pi runs it now: no sync
 * script, no `upstream` remote, only `origin`. `release` bumps the version on
 * the remote; `lock: true` also changes package-lock.json.
 */
function cloneFixture(version = "1.5.0") {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "update-clone-")));
	const up = join(base, "origin");
	mkdirSync(join(up, "packages", "coding-agent", "dist", "bundle"), { recursive: true });
	writeFileSync(join(up, "packages", "coding-agent", "dist", "bundle", "cli.js"), "");
	writeFileSync(join(up, "package-lock.json"), "{}\n");
	const pkg = (v) => writeFileSync(join(up, "packages", "coding-agent", "package.json"), JSON.stringify({ version: v }));
	pkg(version);
	sh(base, "init", "-q", "-b", "main", up);
	sh(up, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
	sh(up, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	const clone = join(base, "clone");
	sh(base, "clone", "-q", up, clone);
	const release = (v, { lock = false } = {}) => {
		pkg(v);
		if (lock) writeFileSync(join(up, "package-lock.json"), JSON.stringify({ v }) + "\n");
		sh(up, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", `release ${v}`);
	};
	return { base, clone, release };
}

/** A fake `npm` first on PATH that logs its args, so /update never runs a real install or build. */
function fakeNpm(base) {
	const bin = join(base, "bin");
	const log = join(base, "npm.log");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$*" >> "${log}"\necho "npm $*"\n`);
	chmodSync(join(bin, "npm"), 0o755);
	const saved = process.env.PATH;
	process.env.PATH = `${bin}:${saved}`;
	return { calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []), restore: () => (process.env.PATH = saved) };
}

test("a clean clone (no sync script) is a checkout, and its remote is origin", async () => {
	const { clone } = cloneFixture();
	const cli = join(clone, "packages", "coding-agent", "dist", "bundle", "cli.js");
	assert.equal(forkRoot(cli), clone);
	assert.equal(checkoutKind(clone), "clone");
	assert.equal(await upstreamRemote(clone), "origin");
	const { fork } = forkFixture();
	assert.equal(checkoutKind(fork), "fork");
	assert.equal(await upstreamRemote(fork), "upstream", "a fork's upstream remote wins over origin");
});

test("upstreamStatus on a clean clone compares against origin/main", async () => {
	const { clone, release } = cloneFixture("1.5.0");
	assert.deepEqual({ ...(await upstreamStatus(clone)), sha: "" }, { remote: "origin", behind: 0, version: "1.5.0", sha: "" });
	release("1.9.1");
	const st = await upstreamStatus(clone);
	assert.equal(st.remote, "origin");
	assert.equal(st.behind, 1);
	assert.equal(st.version, "1.9.1");
	assert.equal(sh(clone, "rev-list", "--count", "HEAD"), "1", "HEAD itself is untouched");
});

test("/update on a clean clone fast-forwards, reinstalls only when the lockfile moved, and builds", async () => {
	const { base, clone, release } = cloneFixture("1.5.0");
	mkdirSync(join(clone, "node_modules"));
	const npm = fakeNpm(base);
	writeFileSync(config, JSON.stringify({ update: { dir: clone } }));
	try {
		const s = stubPi();
		update(s.pi);
		const run = async () => {
			const { ctx, notes } = stubCtx();
			await s.commands.get("update").handler("", ctx);
			return notes.at(-1);
		};

		release("1.6.0");
		let note = await run();
		assert.equal(note[0], "warning");
		assert.match(note[1], /Checkout updated and rebuilt/);
		assert.equal(sh(clone, "rev-parse", "HEAD"), sh(clone, "rev-parse", "origin/main"));
		assert.deepEqual(npm.calls(), ["run build"], "same lockfile: no npm ci");

		release("1.7.0", { lock: true });
		note = await run();
		assert.equal(note[0], "warning");
		assert.deepEqual(npm.calls(), ["run build", "ci --ignore-scripts", "run build"]);

		note = await run();
		assert.equal(note[0], "info", "nothing to pull");
		assert.match(note[1], /already current/);
		assert.equal(npm.calls().length, 3, "nothing pulled, nothing built");
		assert.match(JSON.stringify(s.sent.at(-1)), /git merge --ff-only origin\/main/);
	} finally {
		npm.restore();
		writeFileSync(config, "{}");
	}
});

test("/update on a clean clone with local commits stops before any install or build", async () => {
	const { base, clone, release } = cloneFixture("1.5.0");
	const npm = fakeNpm(base);
	writeFileSync(config, JSON.stringify({ update: { dir: clone } }));
	try {
		writeFileSync(join(clone, "local.txt"), "mine\n");
		sh(clone, "add", "local.txt");
		sh(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "local");
		const head = sh(clone, "rev-parse", "HEAD");
		release("1.6.0");
		const s = stubPi();
		update(s.pi);
		const { ctx, notes } = stubCtx();
		await s.commands.get("update").handler("", ctx);
		assert.equal(notes.at(-1)[0], "error");
		assert.match(notes.at(-1)[1], /pull and build failed/);
		assert.equal(sh(clone, "rev-parse", "HEAD"), head, "the tree is left as it was");
		assert.deepEqual(npm.calls(), []);
	} finally {
		npm.restore();
		writeFileSync(config, "{}");
	}
});

test("/update on a clean clone refuses to move a branch other than main", async () => {
	const { base, clone, release } = cloneFixture("1.5.0");
	const npm = fakeNpm(base);
	writeFileSync(config, JSON.stringify({ update: { dir: clone } }));
	try {
		sh(clone, "checkout", "-q", "-b", "feature");
		const head = sh(clone, "rev-parse", "HEAD");
		release("1.6.0");
		const s = stubPi();
		update(s.pi);
		const { ctx, notes } = stubCtx();
		await s.commands.get("update").handler("", ctx);
		assert.equal(notes.at(-1)[0], "error");
		assert.match(notes.at(-1)[1], /pull and build failed/);
		assert.equal(sh(clone, "rev-parse", "HEAD"), head, "the feature branch is where it was");
		assert.equal(sh(clone, "symbolic-ref", "--short", "HEAD"), "feature", "and still checked out");
		assert.deepEqual(npm.calls(), [], "nothing was built or installed");
		assert.match(JSON.stringify(s.sent.at(-1)), /not on main \(on feature\)/, "it says why");

		sh(clone, "checkout", "-q", "--detach");
		await s.commands.get("update").handler("", ctx);
		assert.equal(notes.at(-1)[0], "error");
		assert.equal(sh(clone, "rev-parse", "HEAD"), head, "a detached HEAD is left where it was");
		assert.match(JSON.stringify(s.sent.at(-1)), /not on main \(on a detached HEAD\)/);
	} finally {
		npm.restore();
		writeFileSync(config, "{}");
	}
});

test("/update check on a clean clone reports origin/main", async () => {
	const { clone, release } = cloneFixture("0.0.1");
	writeFileSync(config, JSON.stringify({ update: { dir: clone } }));
	try {
		release("999.0.0");
		const s = stubPi();
		update(s.pi);
		const { ctx, notes } = stubCtx();
		await s.commands.get("update").handler("check", ctx);
		assert.equal(notes.at(-1)[0], "warning");
		assert.match(notes.at(-1)[1], /1 upstream commit to pull in \(origin\/main at 999\.0\.0/);
		assert.deepEqual(s.entries.at(-1), { type: "custom", customType: "pi-update-available", data: { version: "999.0.0" } }, "the banner is shown");
	} finally {
		writeFileSync(config, "{}");
	}
});

test("stampState: only a finished check is a result; a claim holds for two minutes; old stamps are stale", () => {
	const now = 1_800_000_000_000;
	const min = 60 * 1000;
	assert.equal(stampState(null, "1.5.2", now), "stale");
	assert.equal(stampState({ at: now - min, from: "1.5.2", checked: true, to: "1.9.1" }, "1.5.2", now), "result");
	assert.equal(stampState({ at: now - min, from: "1.5.2", checked: true }, "1.5.2", now), "result", "checked, nothing newer");
	assert.equal(stampState({ at: now - 7 * 60 * min, from: "1.5.2", checked: true }, "1.5.2", now), "stale", "past the 6h window");
	assert.equal(stampState({ at: now - min, from: "1.5.0", checked: true }, "1.5.2", now), "stale", "another pi version");
	assert.equal(stampState({ at: now - min, from: "1.5.2", checked: false }, "1.5.2", now), "claimed");
	assert.equal(stampState({ at: now - 3 * min, from: "1.5.2", checked: false }, "1.5.2", now), "stale", "a claim that never finished");
	// The stamp a failed check left before this fix: no checked field. It must not read as up to date.
	assert.equal(stampState({ at: now - min, from: "1.5.2" }, "1.5.2", now), "claimed");
	assert.equal(stampState({ at: now - 60 * min, from: "1.5.2" }, "1.5.2", now), "stale");
});

test("stampState: only a finished check is a result; a claim holds for two minutes; old stamps are stale", () => {
	const now = 1_800_000_000_000;
	const min = 60 * 1000;
	assert.equal(stampState(null, "1.5.2", now), "stale");
	assert.equal(stampState({ at: now - min, from: "1.5.2", checked: true, to: "1.9.1" }, "1.5.2", now), "result");
	assert.equal(stampState({ at: now - min, from: "1.5.2", checked: true }, "1.5.2", now), "result", "checked, nothing newer");
	assert.equal(stampState({ at: now - 7 * 60 * min, from: "1.5.2", checked: true }, "1.5.2", now), "stale", "past the 6h window");
	assert.equal(stampState({ at: now - min, from: "1.5.0", checked: true }, "1.5.2", now), "stale", "another pi version");
	assert.equal(stampState({ at: now - min, from: "1.5.2", checked: false }, "1.5.2", now), "claimed");
	assert.equal(stampState({ at: now - 3 * min, from: "1.5.2", checked: false }, "1.5.2", now), "stale", "a claim that never finished");
	// A failed check settles it for an hour: its warning was said once, not in every new pane.
	assert.equal(stampState({ at: now - 3 * min, from: "1.5.2", checked: true, failed: true }, "1.5.2", now), "result");
	assert.equal(stampState({ at: now - 2 * 60 * min, from: "1.5.2", checked: true, failed: true }, "1.5.2", now), "stale");
	assert.equal(stampState({ at: now - 2 * 60 * min, from: "1.5.2", checked: true }, "1.5.2", now), "result", "a real result still holds for six hours");
	// The stamp a failed check left before this fix: no checked field. It must not read as up to date.
	assert.equal(stampState({ at: now - min, from: "1.5.2" }, "1.5.2", now), "claimed");
	assert.equal(stampState({ at: now - 60 * min, from: "1.5.2" }, "1.5.2", now), "stale");
});

test("startup: a failed check says so once, then stays quiet for an hour", async () => {
	const stamp = join(home, "update-check.json");
	const saved = process.argv[1];
	process.argv[1] = join(home, "nowhere", "cli.js"); // no checkout: the check fails
	try {
		writeFileSync(stamp, "{}");
		const s = stubPi();
		update(s.pi);
		const first = stubCtx();
		await s.fire("session_start", {}, first.ctx);
		await until(() => first.notes.length > 0);
		assert.equal(first.notes.at(-1)[0], "warning");
		assert.match(first.notes.at(-1)[1], /can't find the pi checkout/);
		const written = JSON.parse(readFileSync(stamp, "utf8"));
		assert.deepEqual({ ...written, at: 0 }, { at: 0, from: VERSION, checked: true, failed: true });

		// The next pane, inside the hour: nothing fetches, and nothing warns again.
		const second = stubPi();
		update(second.pi);
		const next = stubCtx();
		await second.fire("session_start", {}, next.ctx);
		await sleep(50);
		assert.deepEqual(next.notes, []);
	} finally {
		process.argv[1] = saved;
		writeFileSync(stamp, "{}");
	}
});

test("startup: a finished check's stamp shows its banner at once, without fetching", async () => {
	writeFileSync(join(home, "update-check.json"), JSON.stringify({ at: Date.now(), from: VERSION, to: "999.0.0", checked: true }));
	try {
		const s = stubPi();
		update(s.pi);
		await s.fire("session_start", {}, stubCtx().ctx);
		for (let i = 0; i < 20 && s.entries.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
		assert.deepEqual(s.entries.at(-1), { type: "custom", customType: "pi-update-available", data: { version: "999.0.0" } });
	} finally {
		writeFileSync(join(home, "update-check.json"), "{}");
	}
});
