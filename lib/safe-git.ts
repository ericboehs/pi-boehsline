/**
 * git in a folder we may not trust.
 *
 * A folder's own .git can name programs for git to run, and `git status` is
 * enough to start some of them: core.fsmonitor, hooks (status runs
 * post-index-change) as files or named in config (hook.<name>.command), a
 * filter driver's clean/smudge/process, a diff driver's command or textconv,
 * gpg (log.showSignature), and, in a partial clone, the transport that fetches
 * a missing object (core.sshCommand, uploadpack, ext::).
 * `git clone` doesn't copy a .git/config, but an unzipped or copied folder
 * brings its own, and pi asks no trust question about it.
 *
 * So every git call the extensions make in a session's folder goes through
 * here. Fixed settings are turned off with -c, which beats the repo's config.
 * Filter drivers and config hooks have names of the repo's choosing, so git is
 * first asked for the names (`git config --list` runs nothing) and each is
 * turned off by name. That includes the user's own hooks and filters: `git lfs
 * clean` runs programs the repo's config names (lfs.extension.*). A file git
 * must re-read through a filter then compares as its raw bytes, so it can show
 * as changed.
 *
 * Submodules have configs of their own: status and diff don't look inside them
 * (a moved submodule still shows), and `git add` must not be given one (see
 * cursor-agent/submodules.ts).
 *
 * Pure node, no pi imports: the canvas daemon loads it too.
 */

/** Beats the repo's config for this git and the gits it starts. */
const OFF = [
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.pager=cat",
	"-c", "log.showSignature=false",
	"-c", "status.submoduleSummary=false",
];

/** No transport at all (over any protocol.*.allow in the repo), so a missing object is an error, not a fetch. */
export const SAFE_GIT_ENV: Readonly<Record<string, string>> = {
	GIT_ALLOW_PROTOCOL: "none",
	GIT_NO_LAZY_FETCH: "1",
	GIT_TERMINAL_PROMPT: "0",
};

export function safeGitEnv(extra: Record<string, string> = {}, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return { ...env, ...extra, ...SAFE_GIT_ENV };
}

/**
 * Subcommands that run no hook and never read a work tree file through a
 * filter, as used here (no `ls-files -m`, no `cat-file --filters`, no
 * `symbolic-ref` that writes). Not branch: moving a ref runs
 * reference-transaction. Not read-tree, write-tree or update-index: writing the
 * index runs post-index-change and reads files changed in its own second again.
 */
const READ_ONLY = new Set(["cat-file", "log", "ls-files", "merge-base", "remote", "rev-list", "rev-parse", "symbolic-ref"]);

/** Flags that go right after the subcommand, so the caller's own come later. */
const FLAGS: Record<string, string[]> = {
	status: ["--ignore-submodules=dirty"],
	diff: ["--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"],
	log: ["--no-ext-diff", "--no-textconv"],
};

/** Lists the names of every setting git sees in the folder, includes too. */
export const LIST_CONFIG = [...OFF, "config", "--list", "--name-only", "-z"];

/** Must `args` (subcommand first) be given LIST_CONFIG's output? */
export const needsConfig = (args: string[]): boolean => !READ_ONLY.has(args[0] ?? "");

/**
 * `args` (subcommand first) with everything the repo could run turned off.
 * `config` is LIST_CONFIG's output. Throws when a filter or hook can't be turned
 * off: `-c` splits at the first "=", so a name holding one can't be named.
 * Throws for a `log` without --format too: the repo's format.pretty could ask
 * for a signature check, which runs its gpg.program.
 */
export function safeGitArgs(args: string[], config?: string): string[] {
	const [sub = "", ...rest] = args;
	if (!/^[a-z]/.test(sub)) throw new Error("the subcommand comes first");
	if (sub === "log" && !rest.some((arg) => arg.startsWith("--format="))) throw new Error("git log needs a --format here");
	const named: string[] = [];
	if (needsConfig(args)) {
		if (config === undefined) throw new Error(`git ${sub} needs the folder's config names first`);
		const found = new Set<string>(); // "filter.<name>" and "hook.<name>"
		for (const key of config.split("\0")) {
			const section = /^((?:filter|hook)\.[\s\S]*)\.[^.]*$/.exec(key)?.[1];
			if (section !== undefined) found.add(section);
		}
		for (const section of found) {
			if (section.includes("=")) throw new Error("a git filter or hook in this folder can't be turned off");
			const off = section.startsWith("hook.") ? ["enabled=false"] : ["clean=", "smudge=", "process=", "required=false"];
			for (const setting of off) named.push("-c", `${section}.${setting}`);
		}
	}
	return [...OFF, ...named, sub, ...(FLAGS[sub] ?? []), ...rest];
}

/** safeGitArgs, asking `run` for the folder's config first when it's needed. `run` rejects when git fails. */
export async function prepareGit(args: string[], run: (args: string[]) => Promise<string>): Promise<string[]> {
	return safeGitArgs(args, needsConfig(args) ? await run(LIST_CONFIG) : undefined);
}

interface ExecResult {
	stdout: string;
	stderr: string;
	code: number | null;
	killed: boolean;
}

/**
 * git through pi.exec, which takes no environment: `env` sets it. A folder
 * whose config can't be read or turned off is a failed git, never an unsafe one.
 */
export async function piGit<R extends Pick<ExecResult, "code" | "stdout">>(
	pi: { exec(command: string, args: string[], options?: { cwd?: string; timeout?: number }): Promise<R> },
	args: string[],
	options: { cwd: string; timeout: number },
): Promise<R> {
	const exec = (argv: string[]) => pi.exec("env", [...Object.entries(SAFE_GIT_ENV).map(([k, v]) => `${k}=${v}`), "git", ...argv], options);
	if (!needsConfig(args)) return exec(safeGitArgs(args));
	const config = await exec(LIST_CONFIG);
	if (config.code !== 0 || (config as { killed?: boolean }).killed) return config;
	let safe: string[];
	try {
		safe = safeGitArgs(args, config.stdout);
	} catch {
		return { ...config, code: 1, stdout: "" };
	}
	return exec(safe);
}
