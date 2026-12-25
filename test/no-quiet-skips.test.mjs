/** Tests that skip themselves must not do so where it would hide a failure: run here as CI, or a changed Botsun, would. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function run(file, pattern, more) {
	const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
	const args = ["--test", "--test-reporter=tap", `--test-name-pattern=${pattern}`, fileURLToPath(new URL(file, import.meta.url))];
	const { status, stdout } = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000, env: { ...env, ...more } });
	return { status, stdout };
}

test("a shared fixture Botsun no longer has fails; without a Botsun checkout it is skipped", (t) => {
	const root = mkdtempSync(join(tmpdir(), "no-quiet-skips-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pattern = "^signing-v2.json is byte-identical";
	const none = run("./shared-vectors.test.mjs", pattern, { BOTSUN_DIR: root });
	assert.equal(none.status, 0, none.stdout);
	assert.match(none.stdout, /# SKIP no Botsun checkout/);
	mkdirSync(join(root, "test", "fixtures"), { recursive: true });
	const dropped = run("./shared-vectors.test.mjs", pattern, { BOTSUN_DIR: root });
	assert.notEqual(dropped.status, 0);
	assert.match(dropped.stdout, /Botsun has no test\/fixtures\/signing-v2\.json any more/);
});

test("CI without tmux fails rather than skip pi-restart-all's real-pane tests", () => {
	const pattern = "^(CI has tmux|a pane left scrolled back still)";
	const without = { PATH: "/nonexistent" };
	assert.notEqual(run("./restart-owner-pid.test.mjs", pattern, { ...without, CI: "true" }).status, 0);
	const local = run("./restart-owner-pid.test.mjs", pattern, { ...without, CI: "" });
	assert.equal(local.status, 0, local.stdout);
	assert.match(local.stdout, /# SKIP needs tmux and jq/);
});
