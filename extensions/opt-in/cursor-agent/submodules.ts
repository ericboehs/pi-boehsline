/**
 * `git add` for a whole work tree without git looking inside its submodules.
 *
 * `add` runs `git status` in each submodule, which has a config of its own (and
 * filter drivers lib/safe-git.ts can't turn off from outside), and there is no
 * flag against it. So submodules are left out of the add, and each one's commit
 * is staged by hand, which is all `add` records for one anyway. One that is no
 * longer a folder (deleted, or a file or link in its place) has no git to look
 * inside, so `add` records it like any other path.
 */

import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

/** `path` from the repo top, matched literally (no globs), excluded. */
export const excludeSpec = (path: string) => `:(top,literal,exclude)${path}`;

const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** `git add <flag>` at `top`, except `exclude`. `run` is git in a folder, on the caller's index. */
export async function addAll(run: (cwd: string, args: string[]) => Promise<string>, top: string, flag: "-A" | "-u", exclude: string[] = []): Promise<void> {
	const links = new Map<string, string>();
	for (const entry of (await run(top, ["ls-files", "-s", "-z", "--", ":/"])).split("\0")) {
		const link = /^160000 ([0-9a-f]+) \d\t([\s\S]+)$/.exec(entry);
		if (link && isFolder(join(top, link[2]!))) links.set(link[2]!, link[1]!);
	}
	await run(top, ["add", flag, "--", ":/", ...[...exclude, ...links.keys()].map(excludeSpec)]);
	for (const [path, was] of links) {
		const dir = join(top, path);
		// No .git: a submodule never checked out, which is no change (and git in it would answer for the repo around it).
		if (!existsSync(join(dir, ".git"))) continue;
		const now = (await run(dir, ["rev-parse", "--verify", "HEAD"])).trim();
		if (now !== was) await run(top, ["update-index", "--cacheinfo", `160000,${now},${path}`]);
	}
}
