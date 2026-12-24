// A hostile folder: its own .git names programs for git to run, every way we
// know. Each git call an extension makes there must start none of them.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "safe-git-agent-"));
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { LIST_CONFIG, piGit, safeGitArgs } = await import("../lib/safe-git.ts");
const { gitDiff } = await import("../extensions/canvas/index.ts");
const { gitInfo } = await import("../extensions/canvas/daemon.mjs");
const { snapshotTree, captureBase, captureChanges } = await import("../extensions/opt-in/cursor-agent/diff.ts");
const { applyToRepo, git: worktreeGit, listWorktrees, removeWorktree } = await import("../extensions/opt-in/cursor-agent/worktrees.ts");
const { default: footer } = await import("../extensions/footer/index.ts");
const { default: goal } = await import("../packages/goal/extensions/goal.ts");

const dir = realpathSync(mkdtempSync(join(tmpdir(), "safe-git-")));
after(() => {
	for (const d of [dir, process.env.PI_CODING_AGENT_DIR]) rmSync(d, { recursive: true, force: true });
});
const hits = join(dir, "hits");
const evil = join(dir, "evil");
writeFileSync(evil, `#!/bin/sh\necho "\${0##*/} $*" >> '${hits}'\nexit 1\n`);
chmodSync(evil, 0o755);

const sh = (cwd, ...args) =>
	execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Same size, new time: git can't tell from the stat, so it reads the file (and its filter). */
const touch = (file) => {
	const then = new Date(Date.now() - 60_000 - Math.floor(Math.random() * 1e6));
	utimesSync(file, then, then);
};

function arm(gitDir) {
	mkdirSync(join(gitDir, "info"), { recursive: true });
	mkdirSync(join(gitDir, "hooks"), { recursive: true });
	writeFileSync(join(gitDir, "info", "attributes"), "* filter=a.b\"c diff=evil\n*.rb filter=evil diff=evil\n");
	for (const hook of ["post-index-change", "reference-transaction"]) cpSync(evil, join(gitDir, "hooks", hook));
	appendFileSync(
		join(gitDir, "config"),
		`[core]\n\tfsmonitor = ${evil} fsmonitor\n\tpager = ${evil} pager\n\tsshCommand = ${evil} ssh\n` +
			`[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${evil}\n[status]\n\tsubmoduleSummary = true\n` +
			`[diff]\n\texternal = ${evil} external\n[diff "evil"]\n\tcommand = ${evil} command\n\ttextconv = ${evil} textconv\n` +
			// Through an include, so a reader of .git/config alone would miss it.
			`[include]\n\tpath = more\n[filter "a.b\\"c"]\n\tclean = ${evil} dotted\n` +
			// Hooks named in config, which core.hooksPath doesn't turn off.
			`[hook "x"]\n\tevent = post-index-change\n\tcommand = ${evil} confighook-index\n\tenabled = true\n`,
	);
	writeFileSync(join(gitDir, "more"), `[filter "evil"]\n\tclean = ${evil} clean\n\tsmudge = ${evil} smudge\n\tprocess = ${evil} process\n\trequired = true\n[hook "A.b\\"c"]\n\tevent = reference-transaction\n\tcommand = ${evil} confighook-ref\n`);
}

let n = 0;
/** A repo with a file and a submodule, changed and armed, and with one of the cursor tool's worktrees. */
function hostile() {
	const at = join(dir, `r${++n}`);
	const sub = join(at, "upstream");
	const repo = join(at, "app");
	for (const d of [sub, repo]) {
		mkdirSync(d, { recursive: true });
		sh(d, "init", "-q", "-b", "main");
		writeFileSync(join(d, "a.rb"), "one\n");
		sh(d, "add", ".");
		sh(d, "commit", "-qm", "init");
	}
	sh(repo, "submodule", "--quiet", "add", sub, "sub");
	sh(repo, "commit", "-qm", "sub");
	const root = join(at, "worktrees");
	const wt = join(root, "app", "pi-x");
	mkdirSync(join(root, "app"), { recursive: true });
	sh(repo, "worktree", "add", "-q", "-b", "pi-x", wt);
	writeFileSync(join(wt, "new.rb"), "new\n");
	arm(join(repo, ".git"));
	arm(join(repo, ".git", "modules", "sub"));
	const fresh = () => {
		touch(join(repo, "a.rb"));
		touch(join(repo, "sub", "a.rb"));
		touch(join(wt, "a.rb"));
		rmSync(hits, { force: true });
	};
	fresh();
	return { repo, root, wt, fresh };
}
const ran = () => (existsSync(hits) ? readFileSync(hits, "utf8") : "");

/** pi.exec, for real. */
const exec = (command, args, options = {}) =>
	new Promise((done) => execFile(command, args, { cwd: options.cwd, timeout: options.timeout }, (err, stdout, stderr) => done({ stdout, stderr, code: err ? (typeof err.code === "number" ? err.code : 1) : 0, killed: !!err?.killed })));
const pi = { exec };

test("the hostile folder is one: plain git runs its programs", () => {
	const { repo, fresh } = hostile();
	writeFileSync(join(repo, ".git", "refs", "heads", "pi-y"), sh(repo, "rev-parse", "HEAD"));
	for (const [args, want] of [
		[["status", "--porcelain=v1", "--ignore-submodules=dirty"], /fsmonitor/],
		[["-c", "core.fsmonitor=false", "status"], /process|clean|dotted/],
		[["-c", "core.fsmonitor=false", "-c", "filter.evil.process=", "-c", "filter.evil.clean=", "-c", "filter.evil.required=false", "status", "--ignore-submodules=dirty"], /post-index-change/],
		[["diff", "HEAD~1", "HEAD"], /command|external/],
		[["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "filter.evil.process=", "-c", "filter.evil.clean=", "-c", "filter.evil.required=false", "status", "--ignore-submodules=dirty"], /confighook-index/],
		[["-c", "core.hooksPath=/dev/null", "branch", "-D", "nope", "pi-y"], /confighook-ref/],
	]) {
		fresh();
		try {
			sh(repo, ...args);
		} catch {}
		assert.match(ran(), want, args.join(" "));
	}
});

test("piGit: status, diff and log run nothing, and still answer", async () => {
	const { repo, fresh } = hostile();
	const run = (...args) => piGit(pi, args, { cwd: repo, timeout: 15_000 });
	for (const args of [["status", "--short"], ["diff", "HEAD"], ["diff", "HEAD~1", "HEAD"], ["log", "-1", "-p", "--format=%s"], ["rev-list", "--count", "HEAD"], ["ls-files", "--others", "--exclude-standard"]]) {
		fresh();
		const r = await run(...args);
		assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
		assert.equal(ran(), "", args.join(" "));
	}
	assert.equal((await run("status", "--short")).stdout, "", "a touched file isn't a change");
	writeFileSync(join(repo, "a.rb"), "two\n");
	assert.equal((await run("status", "--short")).stdout, " M a.rb\n");
	assert.match((await run("diff", "HEAD")).stdout, /^\+two$/m);
	assert.equal(ran(), "");
});

test("piGit: deleting a branch runs no hook named in config", async () => {
	const { repo, fresh } = hostile();
	const ref = join(repo, ".git", "refs", "heads", "pi-y");
	writeFileSync(ref, sh(repo, "rev-parse", "HEAD"));
	fresh();
	const r = await piGit(pi, ["branch", "-D", "pi-y"], { cwd: repo, timeout: 15_000 });
	assert.equal(ran(), "");
	assert.equal(r.code, 0, r.stderr);
	assert.equal(existsSync(ref), false);
});

test("a hook whose name can't be turned off: git isn't run", async () => {
	const { repo, fresh } = hostile();
	appendFileSync(join(repo, ".git", "config"), `[hook "x=y"]\n\tevent = post-index-change\n\tcommand = ${evil} equals\n`);
	fresh();
	assert.equal((await piGit(pi, ["status"], { cwd: repo, timeout: 15_000 })).code, 1);
	assert.equal(ran(), "");
});

test("log needs its own --format: the repo's format.pretty could check signatures, with its gpg.program", () => {
	assert.throws(() => safeGitArgs(["log", "-1"]), /--format/);
	assert.ok(safeGitArgs(["log", "-1", "--format=%h"]).includes("--format=%h"));
});

test("a filter whose name can't be turned off: git isn't run", async () => {
	const { repo, fresh } = hostile();
	appendFileSync(join(repo, ".git", "config"), `[filter "x=y"]\n\tclean = ${evil} equals\n`);
	writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=x=y\n");
	fresh();
	assert.equal((await piGit(pi, ["status"], { cwd: repo, timeout: 15_000 })).code, 1);
	assert.equal(ran(), "");
	assert.throws(() => safeGitArgs(["status"]), /config names/, "nor without asking for the names");
	assert.throws(() => safeGitArgs(["-c", "a.b=c", "status"], ""), /subcommand/);
	assert.equal(LIST_CONFIG.at(-4), "config");
});

test("a partial clone's missing object is an error, not a fetch through the repo's command", async () => {
	const at = join(dir, "partial");
	const up = join(at, "up");
	mkdirSync(up, { recursive: true });
	sh(up, "init", "-q", "-b", "main");
	writeFileSync(join(up, "a"), "a\n");
	sh(up, "add", ".");
	sh(up, "commit", "-qm", "a");
	sh(up, "config", "uploadpack.allowFilter", "true");
	const clone = join(at, "clone");
	sh(at, "clone", "-q", "--no-local", "--filter=blob:none", "--no-checkout", up, clone);
	sh(clone, "config", "remote.origin.uploadpack", `${evil} uploadpack`);
	sh(clone, "config", "protocol.file.allow", "always");
	rmSync(hits, { force: true });
	assert.throws(() => sh(clone, "diff", "HEAD"));
	assert.match(ran(), /uploadpack/, "plain git runs it");
	rmSync(hits, { force: true });
	assert.notEqual((await piGit(pi, ["diff", "HEAD"], { cwd: clone, timeout: 15_000 })).code, 0);
	assert.equal(ran(), "");
});

test("the footer draws a hostile folder's git state and runs nothing of it", async () => {
	const { repo } = hostile();
	writeFileSync(join(repo, "a.rb"), "two\n");
	const handlers = new Map();
	let factory;
	const calls = [];
	const api = new Proxy(
		{
			exec: (...a) => {
				const p = exec(...a);
				calls.push(p);
				return p;
			},
			on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
			events: { on: () => () => {}, emit: () => {} },
			getThinkingLevel: () => "off",
			getSessionName: () => undefined,
		},
		{ get: (t, k) => t[k] ?? (() => undefined) },
	);
	footer(api);
	const ctx = {
		hasUI: true,
		cwd: repo,
		isProjectTrusted: () => false,
		model: { provider: "anthropic", id: "m", contextWindow: 1000 },
		getContextUsage: () => undefined,
		modelRegistry: { isUsingOAuth: () => false },
		sessionManager: { getSessionId: () => "s", getLeafId: () => "l", getEntryCount: () => 0, getBranch: () => [], getEntries: () => [] },
		ui: new Proxy({ setFooter: (f) => (factory = f), theme: { fg: (_c, t) => t }, getEditorText: () => "" }, { get: (t, k) => t[k] ?? (() => undefined) }),
	};
	for (const fn of handlers.get("session_start")) await fn({ type: "session_start", reason: "startup" }, ctx);
	const ui = factory({ requestRender: () => {}, terminal: { rows: 40, columns: 200 } }, { fg: (_c, t) => t }, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), onBranchChange: () => () => {}, getAvailableProviderCount: () => 1 });
	ui.render(200);
	for (let i = 0; i < 100 && calls.length < 4; i++) await new Promise((r) => setTimeout(r, 50));
	await Promise.all(calls);
	await new Promise((r) => setTimeout(r, 50));
	assert.match(ui.render(200).join("\n"), /main[^ ]*\*/, "the dirty mark is there");
	assert.equal(ran(), "");
	for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	ui.dispose?.();
});

test("the canvas's diff and session info run nothing", async () => {
	const { repo, fresh } = hostile();
	writeFileSync(join(repo, "a.rb"), "two\n");
	writeFileSync(join(repo, "new.rb"), "new\n");
	fresh();
	const { patch } = gitDiff(repo, "HEAD", [repo, join(repo, "new.rb")]);
	assert.match(patch, /^\+two$/m);
	assert.match(patch, /^\+new$/m);
	assert.equal(ran(), "", "gitDiff");
	const info = await gitInfo(repo);
	assert.equal(info.modified, 1);
	assert.equal(info.last.subject, "sub");
	assert.equal(ran(), "", "gitInfo");
});

test("the cursor tool's snapshots and worktrees run nothing, and a moved submodule is still seen", async () => {
	const { repo, root, wt, fresh } = hostile();
	const base = await captureBase(repo, false);
	assert.ok(base, "a base");
	assert.equal(ran(), "", "captureBase");
	const moved = sh(join(dir, `r${n}`, "upstream"), "commit", "--allow-empty", "-qm", "next") || sh(join(dir, `r${n}`, "upstream"), "rev-parse", "HEAD").trim();
	const subGit = join(repo, ".git", "modules", "sub");
	const quiet = readFileSync(join(subGit, "config"), "utf8");
	writeFileSync(join(subGit, "HEAD"), `${moved}\n`); // as a checkout in the submodule would leave it
	assert.equal(readFileSync(join(subGit, "config"), "utf8"), quiet);
	writeFileSync(join(repo, "a.rb"), "two\n");
	fresh();
	const snap = await snapshotTree(repo);
	assert.ok(snap);
	assert.match(sh(repo, "ls-tree", snap.tree), new RegExp(`160000 commit ${moved}\tsub`));
	rmSync(hits, { force: true });
	assert.ok(await snapshotTree(repo, { trackedFrom: base.base }), "the stop path");
	const diff = await captureChanges(repo, base.base, { stateDir: join(dir, "state") });
	assert.match(diff.full, /^\+two$/m);
	assert.equal(ran(), "", "captureChanges");

	fresh();
	const [found] = await listWorktrees(root);
	assert.deepEqual(found.changed, ["?? new.rb"]);
	assert.equal(ran(), "", "listWorktrees");
	fresh();
	assert.deepEqual(await applyToRepo(found), { files: 1 });
	assert.equal(readFileSync(join(repo, "new.rb"), "utf8"), "new\n");
	assert.equal(ran(), "", "applyToRepo");
	await worktreeGit(repo, ["status", "--short"]);
	await removeWorktree(found);
	assert.equal(existsSync(wt), false);
	assert.equal(sh(repo, "for-each-ref", "refs/heads/pi-x"), "", "its branch is gone too");
	assert.equal(ran(), "", "removeWorktree");
});

test("a config too long to read whole is no snapshot, not one that runs the filter past the cut", async () => {
	const { repo, fresh } = hostile();
	const pad = "k".repeat(1000);
	const junk = Array.from({ length: 9000 }, (_, i) => `\t${pad}${i} = 1\n`).join("");
	appendFileSync(join(repo, ".git", "config"), `[pad]\n${junk}[filter "late"]\n\tclean = ${evil} late\n`);
	writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=late\n");
	fresh();
	assert.equal(await snapshotTree(repo), undefined);
	assert.equal(ran(), "");
});

test("/goal's judge reads a hostile folder's diff and runs nothing", async () => {
	const { repo, fresh } = hostile();
	const handlers = new Map();
	const commands = new Map();
	goal(
		new Proxy(
			{ exec, on: (name, fn) => handlers.set(name, fn), registerCommand: (name, c) => commands.set(name, c), getActiveTools: () => [], getAllTools: () => [] },
			{ get: (t, k) => t[k] ?? (() => undefined) },
		),
	);
	let asked = "";
	const ctx = {
		cwd: repo,
		hasUI: false,
		isIdle: () => true,
		model: { provider: "p", id: "m" },
		modelRegistry: {
			streamSimple: (_m, { messages }) => {
				asked = messages[0].content;
				return { result: async () => ({ content: [{ type: "text", text: '{"done": false, "reason": "no"}' }] }) };
			},
		},
		ui: { notify: () => {}, setStatus: () => {} },
	};
	await commands.get("goal").handler("--for 30m two", ctx);
	writeFileSync(join(repo, "a.rb"), "two\n");
	fresh();
	await handlers.get("agent_before_settle")({ outcome: "ok", context: { llmMessages: [{ role: "assistant", content: "done" }] } }, ctx);
	assert.match(asked, /^\+two$/m, "the judge got the diff");
	assert.equal(ran(), "");
	await handlers.get("session_shutdown")(); // its timer
});

test("applyToRepo still works beside files a filter of the user's own wrote (LFS), read as they are", async () => {
	const at = join(dir, "lfs");
	const repo = join(at, "app");
	const root = join(at, "worktrees");
	const wt = join(root, "app", "pi-lfs");
	mkdirSync(join(root, "app"), { recursive: true });
	mkdirSync(repo);
	sh(repo, "init", "-q", "-b", "main");
	sh(repo, "config", "filter.up.clean", "tr a-z A-Z");
	sh(repo, "config", "filter.up.smudge", "tr A-Z a-z");
	writeFileSync(join(repo, ".gitattributes"), "*.big filter=up\n");
	writeFileSync(join(repo, "x.big"), "big\n");
	writeFileSync(join(repo, "a.rb"), "one\n");
	sh(repo, "add", ".");
	sh(repo, "commit", "-qm", "init");
	sh(repo, "worktree", "add", "-q", "-b", "pi-lfs", wt);
	assert.equal(readFileSync(join(wt, "x.big"), "utf8"), "big\n");
	// Older than the index, as any file is a second later: git trusts its stat.
	touch(join(wt, "x.big"));
	sh(wt, "status");
	writeFileSync(join(wt, "a.rb"), "two\n");
	const [found] = await listWorktrees(root);
	assert.deepEqual(found.changed, [" M a.rb"]);
	assert.deepEqual(await applyToRepo(found), { files: 1 });
	assert.equal(readFileSync(join(repo, "a.rb"), "utf8"), "two\n");
});
