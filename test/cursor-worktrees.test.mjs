// Tests for the cursor-agent opt-in's worktree helpers (behind /cursor-worktrees),
// against real git repos in a temp dir.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { snapshotTree } from "../extensions/opt-in/cursor-agent/diff.ts";
import { applyToRepo, describe, listWorktrees, removeWorktree } from "../extensions/opt-in/cursor-agent/worktrees.ts";

const sh = (cwd, ...args) =>
	// gpgsign=false: a global commit.gpgsign must not require the user's signing key.
	execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "cursor-wt-"));
	const repo = join(dir, "app");
	const root = join(dir, "worktrees");
	mkdirSync(repo);
	sh(repo, "init", "-q");
	writeFileSync(join(repo, "fizz.rb"), "a\nb\nc\n");
	sh(repo, "add", ".");
	sh(repo, "commit", "-qm", "init");
	mkdirSync(join(root, "app"), { recursive: true });
	const add = (name) => {
		const path = join(root, "app", name);
		sh(repo, "worktree", "add", "-q", "-b", name, path);
		return path;
	};
	return { repo, root, add };
}

test("listWorktrees: finds pi-* worktrees with their changes and commits", async () => {
	const { repo, root, add } = setup();
	const a = add("pi-a");
	writeFileSync(join(a, "fizz.rb"), "a\nB\nc\n");
	writeFileSync(join(a, "new.rb"), "x\n");
	const b = add("pi-b");
	writeFileSync(join(b, "more.rb"), "y\n");
	sh(b, "add", ".");
	sh(b, "commit", "-qm", "more");
	add("other"); // not ours

	const list = await listWorktrees(root);
	assert.deepEqual(list.map((w) => w.name), ["pi-a", "pi-b"]);
	const [wa, wb] = list;
	assert.equal(wa.repo, execFileSync("realpath", [repo], { encoding: "utf8" }).trim());
	assert.equal(wa.branch, "pi-a");
	assert.deepEqual(wa.changed.sort(), [" M fizz.rb", "?? new.rb"]);
	assert.equal(wa.ahead, 0);
	assert.equal(wb.ahead, 1);
	assert.match(describe(wb), /^app\/pi-b · 0 changed, 1 commit$/);
	assert.deepEqual(await listWorktrees(join(root, "missing")), []);
});

test("applyToRepo: applies uncommitted, untracked and committed work to the repo, uncommitted", async () => {
	const { repo, root, add } = setup();
	const a = add("pi-a");
	writeFileSync(join(a, "fizz.rb"), "a\nB\nc\n");
	writeFileSync(join(a, "new.rb"), "x\n");
	sh(a, "commit", "-qam", "edit"); // committed part (new.rb stays untracked)
	writeFileSync(join(a, "fizz.rb"), "a\nB\nC\n"); // plus an uncommitted change on top
	const [wt] = await listWorktrees(root);

	assert.deepEqual(await applyToRepo(wt), { files: 2 });
	assert.equal(readFileSync(join(repo, "fizz.rb"), "utf8"), "a\nB\nC\n");
	assert.equal(readFileSync(join(repo, "new.rb"), "utf8"), "x\n");
	assert.equal(sh(repo, "log", "--oneline").trim().split("\n").length, 1, "nothing committed in the repo");
	assert.deepEqual(sh(a, "status", "--short").trimEnd().split("\n"), [" M fizz.rb", "?? new.rb"], "worktree's own index untouched");
});

test("a submodule deleted, or replaced by a file or a link, is in the snapshot and applied", async () => {
	const { repo, root, add } = setup();
	const head = sh(repo, "rev-parse", "HEAD").trim();
	for (const name of ["file", "gone", "link"]) sh(repo, "update-index", "--add", "--cacheinfo", `160000,${head},${name}`);
	sh(repo, "commit", "-qm", "submodules");
	for (const name of ["file", "gone", "link"]) mkdirSync(join(repo, name));
	const a = add("pi-a");
	for (const name of ["file", "gone", "link"]) rmSync(join(a, name), { recursive: true });
	writeFileSync(join(a, "file"), "text\n");
	symlinkSync("fizz.rb", join(a, "link"));
	writeFileSync(join(a, "new.rb"), "x\n");

	for (const opts of [{}, { trackedFrom: sh(a, "rev-parse", "HEAD^{tree}").trim() }]) {
		const snap = await snapshotTree(a, opts);
		const tree = sh(repo, "ls-tree", snap.tree);
		assert.match(tree, /^100644 blob \w+\tfile$/m);
		assert.match(tree, /^120000 blob \w+\tlink$/m);
		assert.doesNotMatch(tree, /\tgone$/m);
	}

	const [wt] = await listWorktrees(root);
	writeFileSync(join(repo, "file", "kept"), "kept\n");
	await assert.rejects(applyToRepo(wt), /doesn't apply cleanly.*file is a checked-out submodule/);
	assert.equal(existsSync(join(repo, "new.rb")), false, "nothing is applied");
	rmSync(join(repo, "file", "kept"));
	await applyToRepo(wt);
	assert.equal(readFileSync(join(repo, "file"), "utf8"), "text\n");
	assert.equal(readFileSync(join(repo, "link"), "utf8"), "a\nb\nc\n");
	assert.equal(readFileSync(join(repo, "new.rb"), "utf8"), "x\n");
});

test("applyToRepo: applies nothing when the patch conflicts", async () => {
	const { repo, root, add } = setup();
	const a = add("pi-a");
	writeFileSync(join(a, "fizz.rb"), "a\nB\nc\n");
	writeFileSync(join(a, "new.rb"), "x\n");
	writeFileSync(join(repo, "fizz.rb"), "a\nZ\nc\n"); // the repo changed the same line
	const [wt] = await listWorktrees(root);

	await assert.rejects(applyToRepo(wt), /doesn't apply cleanly/);
	assert.equal(readFileSync(join(repo, "fizz.rb"), "utf8"), "a\nZ\nc\n");
	assert.equal(existsSync(join(repo, "new.rb")), false);
});

test("removeWorktree: deletes the worktree, its branch and the empty repo folder", async () => {
	const { repo, root, add } = setup();
	const a = add("pi-a");
	writeFileSync(join(a, "new.rb"), "x\n");
	const [wt] = await listWorktrees(root);

	await removeWorktree(wt);
	assert.equal(existsSync(a), false);
	assert.equal(existsSync(join(root, "app")), false);
	assert.doesNotMatch(sh(repo, "branch"), /pi-a/);
	assert.deepEqual(await listWorktrees(root), []);
	await assert.rejects(removeWorktree({ ...wt, name: "main" }), /not a pi-\* worktree/);
});
