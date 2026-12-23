/**
 * Owner-only commands: only the owner's own yes, in pi's dialog, lets an agent run them. The
 * reviewer model still reviews them, but its yes isn't enough. Local Boehsline addition.
 *
 * `botsun pair` and `botsun setup`: pi trusts the device that uses the code they draw, at once.
 * Whoever may run them alone may give a device of their own the owner's voice.
 *
 * The command is read the way hard-deny.ts reads it (its lexer), but by structure: what runs counts,
 * not what is only named. So `grep 'botsun pair'`, a commit message or a doc being written doesn't
 * ask, while the same words do inside `sh -c`, `ssh host`, a wrapper (`sudo`, `env`, `script`), a
 * one-liner that starts programs, or a terminal the agent opens or types into (tmux, rex, screen,
 * osascript, `open -a Terminal x.command`). Shell scripts it runs or opens are read too. What can't
 * be read (`botsun $x`) asks. Best effort: a determined program can hide it, a careless agent can't.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, matchesGlob, resolve } from "node:path";
import { canonical, expandWord, SHELLS, simpleCommands, splitHeredocs, STDIN, substitutions, UNBALANCED, type Word } from "./hard-deny.ts";

const PROGRAMS = new Set(["botsun", "botsun-front"]);
const VERBS = new Set(["pair", "setup"]);
/** Where pi looks for its pins. A command that sets it could hand pi a list of its own. */
const PIN_DIR = "BOTSUN_OWNER_PIN_DIR";

export interface OwnerOnly {
	/** The owner-only command found (`botsun pair`). */
	ask?: string;
	/** Part of the command can't be read: it may run `ask`. */
	unsure?: boolean;
	/** Never run, whoever says yes: the variable it sets. */
	refuse?: string;
}

interface State {
	base: string;
	/** null: assigned more than one value, or one we can't know. */
	vars: Map<string, string | null>;
	depth: number;
	found: OwnerOnly & { steps: number };
	/** Whether the whole command names botsun at all (an unknown program may be it). */
	mentions: boolean;
	/** Whether it names botsun and a pairing verb, anywhere in it (a script written unseen may run them). */
	pairs?: boolean;
	files: Set<string>;
	/** A string in code or prose: only a whole command counts, not a sentence starting with it. */
	strict?: boolean;
	/** Not the command itself, so an unclosed quote is just an apostrophe. */
	lax?: boolean;
	/** A script's own `$1`: unknown, but not a reason to ask. */
	loose?: boolean;
	/** expect: `spawn` and `send` take a command. */
	tcl?: boolean;
}

/** What one piece of shell text gathers on the way, looked at once it is read. */
interface Here {
	echoed: string[][];
	/** A shell reads its commands from a pipe. */
	reads: boolean;
	/** A script runs that isn't there yet: this command may be writing it. */
	unwritten: boolean;
	/** Keys sent to a terminal, over several sends. */
	typed: string;
	written: Set<string>;
}

const MAX_DEPTH = 8;
const MAX_STEPS = 20_000;
const MAX_FILE = 512 * 1024;
/** How much of a script too big (or too binary) to read is still searched for botsun's name. */
const MAX_SCAN = 64 * 1024 * 1024;
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "coproc", "function"]);

/** Programs that run the rest of their arguments, and how many words of their own come first. */
const WRAPPERS: Record<string, number> = {
	sudo: 0, doas: 0, env: 0, nice: 0, ionice: 0, nohup: 0, time: 0, gtime: 0, timeout: 1, gtimeout: 1, caffeinate: 0,
	stdbuf: 0, setsid: 0, unbuffer: 0, script: 1, watch: 0, exec: 0, command: 0, builtin: 0, xargs: 0, parallel: 0,
	flock: 1, arch: 0, launchctl: 2, "systemd-run": 0, direnv: 2, su: 2, trap: 0, dtach: 1, abduco: 1, chroot: 1,
	npx: 0, bunx: 0, uvx: 0, xcrun: 0, strace: 0, lldb: 0, bundle: 1, uv: 1, poetry: 1, pipenv: 1, mise: 2, asdf: 1,
	rbenv: 1, pnpm: 1, yarn: 1, fnox: 1, op: 1, busybox: 0,
};
/** PowerShell: `-c`, `-Command` and its other prefixes. */
const PWSH = /^(?:pwsh|powershell)(?:\.exe)?$/;
/** Shells hard-deny doesn't list: busybox's own (`busybox ash`, Alpine's `/bin/ash`), and other small ones. */
const MORE_SHELLS = new Set(["ash", "hush", "mksh", "yash"]);
/** ssh options whose value is a command, run here or on the host. */
const SSH_COMMANDS = /^\s*(?:ProxyCommand|LocalCommand|KnownHostsCommand|RemoteCommand)\s*(?:=\s*|\s+)([^]*)$/i;
/** git config whose value is a command git runs. */
const GIT_RUNS = /^(?:core\.(?:sshcommand|pager|editor|fsmonitor|askpass)|sequence\.editor|diff\.external|pager\.[^=]+|gpg\.(?:\w+\.)?program|(?:diff|merge)tool\.[^=]+\.cmd|filter\.[^=]+\.(?:clean|smudge|process))$/i;
const TCL_WRAPPERS = new Set(["spawn", "send", "exp_send", "exec", "system"]);
/** Programs that only take words as text: nothing after them is a command. */
const READERS = new Set([
	"echo", "printf", "print", "grep", "egrep", "fgrep", "ggrep", "rg", "ag", "ack", "git", "gh", "glab", "sed", "gsed", "cat", "bat",
	"tee", "less", "more", "head", "tail", "wc", "man", "which", "whereis", "type", "ls", "test", "[", "[[", "slk", "jq", "yq", "curl",
	"diff", "cp", "mv", "rm", "mkdir", "touch", "chmod", "pbcopy", "qmd", "vim", "nvim", "vi", "nano", "code",
]);
const INTERPRETERS = /^(?:python[\d.]*|ruby|node|nodejs|deno|bun|tsx|ts-node|perl|php|osascript|awk|gawk|mawk|lua|irb|swift|rscript)$/;
const BACKTICK_RUNS = /^(?:ruby|irb|perl|php)$/;
/** Code that starts programs. Other code only holds the words (a script editing a doc). */
const STARTS_PROGRAMS =
	/subprocess|child_process|pexpect|popen|open3|%x|\bqx\b|\bpty\b|\bspawn(?:Sync|v\w*|l\w*)?\b|\bexec(?:v\w*|l\w*|File|Sync|FileSync)?\b|\bsystem\b\s*[("'[%]|\bBun\.\$|\bDeno\.Command\b/i;
const SETS_PIN_DIR = new RegExp(`${PIN_DIR}['"\`]?\\s*\\]?\\s*(?:=(?![=~])|:|,)`);
const TERMINALS = new Set(["rex", "screen", "zellij", "kitty", "kitten", "wezterm", "alacritty", "ghostty", "cmux", "wrangle"]);
const TERMINAL_APP = /terminal|iterm|rex|ghostty|kitty|wezterm|alacritty|warp|hyper|tabby/i;
/** Terminal options whose value is a name, a place or a target, never a command. */
const NAMING = new Set(["-b", "-c", "-C", "-F", "-n", "-N", "-s", "-S", "-t", "-T", "-w", "--block", "--client", "--cwd", "--label", "--name", "--server", "--session", "--title", "--window"]);
const TMUX_RUNS = new Set([
	"new-window", "neww", "new-session", "new", "split-window", "splitw", "respawn-pane", "respawnp", "respawn-window", "respawnw",
	"run-shell", "run", "if-shell", "if", "pipe-pane", "pipep", "display-popup", "popup", "confirm-before", "confirm", "bind-key", "bind",
]);
const TMUX_TYPES = new Set(["send-keys", "send", "set-buffer", "setb"]);
const TMUX_LOADS = new Set(["load-buffer", "loadb"]);
const TERMINAL_SUBCOMMANDS = new Set(["@", "launch", "spawn", "new-tab", "new-window", "run", "split"]);
const TYPES = new Set(["send", "stuff", "write-chars", "send-text", "type"]);
const SSH = new Set(["ssh", "autossh", "slogin", "mosh"]);
const SSH_VALUES = "BbcDEeFIiJLlmOoPpQRSWw";
const RUNS_STDIN = new Set(["at", "batch"]);
const SCRIPT_FILE = /\.(?:command|tool|terminal|sh|bash|zsh)$/i;
const MENTION = /(?<![\w.-])botsun(?:-front)?\s+(?:-\S+\s+)*(pair|setup)\b/i;

/** `sh -c "$(echo …)"`: what the echo prints is the script. */
const printed = (text: string) => text.replace(/\$\(\s*(?:echo|printf)\s+([^()]*)\)/g, "$1");
const nameOf = (word: string) => basename(word).toLowerCase();
const unknown = (word: string) => /[$`]/.test(word) || word === "{}";
/** Text as a terminal gets it: `\n`, `\r` and `^M` press Return. */
const typed = (text: string) => text.replace(/\\[nr]|\^[MJ]|\r/g, "\n");

/** Whether a bash command runs an owner-only command, or moves pi's pins. */
export function findOwnerOnly(command: string, cwd: string): OwnerOnly {
	const found: State["found"] = { steps: 0 };
	visitText(command, {
		base: cwd,
		vars: new Map(),
		depth: 0,
		found,
		mentions: /botsun/i.test(command.replace(/['"\\]/g, "")),
		pairs: /botsun/i.test(command.replace(/['"\\]/g, "")) && /\b(?:pair|setup)\b/i.test(command),
		files: new Set(),
	});
	const { steps: _steps, ...rest } = found;
	return rest;
}

function ask(st: State, verb: string, unsure = false): void {
	// A certain find beats an unsure one.
	if (st.found.ask && !(st.found.unsure && !unsure)) return;
	st.found.ask = `botsun ${verb}`;
	st.found.unsure = unsure || undefined;
	if (!unsure) delete st.found.unsure;
}

/** Shell text: the command itself, or a string some program runs as one. */
function visitText(text: string, outer: State): void {
	if (outer.depth > MAX_DEPTH) {
		if (MENTION.test(text)) ask(outer, "pair", true);
		return;
	}
	const st: State = { ...outer, depth: outer.depth + 1, vars: new Map(outer.vars) };
	const here: Here = { echoed: [], reads: false, unwritten: false, typed: "", written: new Set() };
	const { rest, bodies } = splitHeredocs(text);
	const commands = simpleCommands(rest);
	if (!st.lax && UNBALANCED.has(commands) && MENTION.test(text)) ask(st, "pair", true);
	for (const words of commands) {
		for (const w of words) for (const inner of substitutions(w.live)) visitText(inner, st);
		const value = (w: Word) => expandWord(w.value.replace(/\u0002\d+\u0002/g, ""), st.vars, st.base);
		const redirects = words.filter((w) => w.redirect).map(value);
		for (const target of redirects) here.written.add(resolve(st.base, target));
		const args = words.filter((w) => !w.redirect).map(value);
		visitArgv(args, st, here, STDIN.has(words) || redirects.length > 0 ? redirects : undefined);
		// `<(cmd …)`: the lexer takes cmd for the redirection's target.
		if (words[0]?.redirect) visitArgv(words.map(value), st, here);
		assign(args, st);
		if (args[0] === "cd" && args[1] && !unknown(args[1])) st.base = resolve(st.base, args[1]);
	}
	for (const body of bodies) {
		if (body.live && !body.shell) for (const inner of substitutions(body.text)) visitText(inner, st);
		if (body.prose) {
			if (!body.plain || here.unwritten) visitText(body.text, { ...st, lax: true });
		} else if (body.shell) visitText(body.text, { ...st, lax: true });
		else {
			if (body.code) visitBody(body.text, body.by, st);
			if (here.unwritten) visitText(body.text, { ...st, lax: true });
		}
	}
	if (here.reads || here.unwritten) {
		for (const args of here.echoed) for (const one of [...args, args.join(" ")]) visitText(typed(one), { ...st, lax: true });
	}
	if (here.typed) visitText(here.typed, { ...st, lax: true });
}

/** A heredoc some program reads: as shell, as code, or as nothing we know to run it. */
function visitBody(text: string, by: Word[][], st: State): void {
	for (const words of by) {
		const args = words.filter((w) => !w.redirect).map((w) => w.value);
		const at = args.findIndex((a) => SSH.has(nameOf(a)));
		// `ssh host 'cat > notes.md'`: the remote command reads it.
		const names = (at >= 0 ? [...args.slice(0, at), ...afterHost(args.slice(at)).join(" ").split(/[\s;&|]+/)] : args).map(nameOf);
		if (at >= 0 && !afterHost(args.slice(at)).length) names.push("sh");
		if (names.some((n) => SHELLS.has(n) || MORE_SHELLS.has(n) || PWSH.test(n) || n === "busybox" || RUNS_STDIN.has(n) || TERMINALS.has(n) || n === "tmux" || n === "xargs")) visitText(typed(text), { ...st, lax: true });
		if (names.includes("expect")) visitTcl(text, st);
		const lang = names.find((n) => INTERPRETERS.test(n));
		if (lang) visitCode(lang, text, st);
	}
}

/** Assignments that later words see; one whose value we can't know, or that changes, is unknown. */
function assign(args: string[], st: State): void {
	if (args[0] === "for" && args[1] && args[2] === "in") {
		// The loop's variable is each word in turn: the one that matters, if any is.
		const items = args.slice(3);
		st.vars.set(args[1], items.some((a) => /[$`*?[{]/.test(a)) ? null : (items.find((a) => VERBS.has(a) || MENTION.test(a)) ?? items[0] ?? null));
		return;
	}
	const exporting = ["export", "declare", "local", "readonly", "typeset"].includes(args[0] ?? "");
	if (!exporting && !args.every((a) => ASSIGN.test(a))) return;
	for (const a of exporting ? args.slice(1) : args) {
		const name = ASSIGN.exec(a)?.[1];
		if (!name || name === "HOME") continue;
		const append = a.startsWith(`${name}+=`);
		const before = st.vars.get(name);
		const value = (append ? (before ?? "") : "") + a.slice(a.indexOf("=") + 1);
		const known = !/\$\(|`/.test(value) && value.length <= 4096 && before !== null && (append || before === undefined || before === value);
		st.vars.set(name, known ? value : null);
	}
}

function isOwnerProgram(word: string, st: State): boolean {
	const name = nameOf(word);
	if (PROGRAMS.has(name)) return true;
	// `$(which botsun)`, `$(command -v botsun)`.
	if (/^(?:\$\(|`)[^()`]*\bbotsun(?:-front)?["')`]*$/i.test(word)) return true;
	if (unknown(word)) return false;
	try {
		if (/[*?[]/.test(name) && [...PROGRAMS].some((p) => matchesGlob(p, name))) return true;
	} catch {}
	return word.includes("/") && PROGRAMS.has(nameOf(canonical(resolve(st.base, word))));
}

const verbLike = (word: string) =>
	VERBS.has(word) ||
	/\{[^}]*\b(?:pair|setup)\b/.test(word) ||
	(/[*?[]/.test(word) && [...VERBS].some((v) => {
		try {
			return matchesGlob(v, word);
		} catch {
			return false;
		}
	}));

/** botsun's own arguments: flags may come before the subcommand, and take a value. */
function visitVerb(args: string[], st: State): "other" | "none" | "found" {
	let afterFlag = false;
	for (const [i, a] of args.entries()) {
		if (a.startsWith("-") && a !== "-") {
			afterFlag = !a.includes("=");
			continue;
		}
		if (verbLike(a)) {
			const rest = args.slice(i + 1);
			if (st.strict && rest.some((r, k) => !r.startsWith("-") && !(rest[k - 1] ?? "").startsWith("-"))) return "other"; // a sentence
			ask(st, VERBS.has(a) ? a : "pair", !VERBS.has(a));
			return "found";
		}
		// --host takes a value even when it's dynamic. Don't guess for switches like --yes.
		if (args[i - 1] === "--host") {
			afterFlag = false;
			continue;
		}
		if (unknown(a) && !st.loose) {
			ask(st, "pair", true);
			return "found";
		}
		if (a === "front") continue; // `botsun front pair` hands over
		if (!afterFlag) return "other";
		afterFlag = false;
	}
	return "none";
}

/** Where a wrapper's command may start: past its flags, their values, assignments and `own` words. */
function starts(args: string[], own: number): number[] {
	const out: number[] = [];
	let afterFlag = false;
	for (let k = 1; k < args.length; k++) {
		const a = args[k]!;
		if (a === "--") {
			out.push(k + 1);
			break;
		}
		if (a.startsWith("-") && a.length > 1) {
			afterFlag = true;
			continue;
		}
		if (ASSIGN.test(a)) continue;
		out.push(k);
		if (READERS.has(nameOf(a)) || SHELLS.has(nameOf(a))) break;
		if (afterFlag) afterFlag = false;
		else if (own-- <= 0) break;
	}
	return out;
}

/** ssh's remote command: past its flags (before and after the host) and the host. */
function afterHost(args: string[]): string[] {
	const values = SSH_VALUES + (nameOf(args[0] ?? "") === "autossh" ? "M" : "");
	let host = false;
	let k = 1;
	for (; k < args.length; k++) {
		const a = args[k]!;
		if (a === "--") {
			if (!host) continue;
			k++;
			break;
		}
		if (a.startsWith("-") && a.length > 1) {
			if (a.startsWith("--")) continue;
			const at = [...a].findIndex((c, i) => i > 0 && values.includes(c));
			if (at === a.length - 1) k++;
			continue;
		}
		if (host) break;
		host = true;
	}
	return args.slice(k);
}

/** One command's words. `piped`: it reads a pipe or a redirection (whose words these are). */
function visitArgv(all: string[], st: State, here: Here, piped?: string[]): void {
	if (++st.found.steps > MAX_STEPS) {
		if (st.mentions) ask(st, "pair", true);
		return;
	}
	let i = 0;
	for (; i < all.length; i++) {
		const a = all[i]!;
		if (a.startsWith(`${PIN_DIR}=`)) st.found.refuse = PIN_DIR;
		else if (!KEYWORDS.has(a) && !ASSIGN.test(a)) break;
	}
	const args = all.slice(i);
	const word = args[0];
	if (word === undefined) return;
	const name = nameOf(word);

	if (isOwnerProgram(word, st)) {
		visitVerb(args.slice(1), st);
		return;
	}
	if (unknown(word)) {
		if (st.mentions && VERBS.has(args.slice(1).find((a) => !a.startsWith("-")) ?? "")) ask(st, "pair", true);
		for (const a of args.slice(1)) if (/\s/.test(a)) visitText(a, st); // `$SHELL -c '…'`
	}
	// `$C` holding a whole command, or a wrapper's string.
	if (/\s/.test(word.replace(/\$\([^()]*\)|`[^`]*`|\$\{[^}]*\}/g, "").trim())) visitText(args.join(" "), st);

	if (["export", "declare", "local", "readonly", "typeset"].includes(name)) {
		if (args.some((a) => a.startsWith(`${PIN_DIR}=`))) st.found.refuse = PIN_DIR;
		return;
	}
	if ((["setenv", "set", "read"].includes(name) || (name === "launchctl" && args[1] === "setenv") || (name === "printf" && args[1] === "-v")) && args.includes(PIN_DIR)) {
		st.found.refuse = PIN_DIR;
		return;
	}
	if (["echo", "printf", "print"].includes(name)) here.echoed.push(args.slice(1));
	if (["tee", "cp", "mv", "ln", "install"].includes(name)) for (const a of args.slice(1)) here.written.add(resolve(st.base, a));

	if (name === "eval") visitText(printed(args.slice(1).join(" ")), st);
	else if (name === "." || name === "source") {
		const file = args[1];
		if (!file || file === "-" || file === "/dev/stdin") readsStdin(here, st, piped);
		else visitFile(file, "shell", args.slice(2), st, here);
	} else if (SHELLS.has(name) || MORE_SHELLS.has(name)) visitShell(args, st, here, piped);
	else if (SSH.has(name)) {
		const remote = afterHost(args);
		if (remote.length) visitText(remote.join(" "), st);
		else readsStdin(here, st, piped);
		visitSshOptions(args.slice(0, args.length - remote.length), st);
	} else if (PWSH.test(name)) visitPwsh(args, st, here, piped);
	else if (name === "git") visitGit(args, st, here);
	else if (RUNS_STDIN.has(name)) readsStdin(here, st, piped);
	else if (name in WRAPPERS || (st.tcl && TCL_WRAPPERS.has(name))) visitWrapper(name, args, st, here, piped);
	else if (name === "tmux") visitTmux(args, st, here, piped);
	else if (TERMINALS.has(name)) visitTerminal(name, args, st, here, piped);
	else if (name === "open") visitOpen(args, st, here);
	else if (name === "expect") {
		const code = args.findIndex((a) => /^-\w*c$/.test(a));
		if (code > 0) visitTcl(args[code + 1] ?? "", st);
		else for (const k of starts(args, 0)) visitFile(args[k] ?? "", "expect", [], st, here);
	} else if (INTERPRETERS.test(name)) {
		for (const a of args.slice(1)) if (/[\s('"]/.test(a)) visitCode(name, a, st);
		for (const k of starts(args, name === "bun" || name === "deno" ? 1 : 0)) {
			if (args[k] === undefined) continue;
			if (isOwnerProgram(args[k]!, st)) visitVerb(args.slice(k + 1), st);
			else if (name === "osascript") visitFile(args[k]!, name, [], st, here);
		}
	} else if (name === "cargo") {
		const end = args.indexOf("--");
		if (end > 0 && args.slice(1, end).some((a) => a === "run" || a === "r")) visitVerb(args.slice(end + 1), { ...st, loose: true });
	} else if (name === "find" || name === "fd") {
		const at = args.findIndex((a) => /^-(?:exec|execdir|ok|okdir)$|^-[xX]$|^--exec(?:-batch)?$/.test(a));
		if (at > 0) visitArgv(args.slice(at + 1), st, here);
	} else if (!READERS.has(name)) {
		// `anything exec -- botsun pair`
		const end = args.indexOf("--");
		if (end > 0) visitArgv(args.slice(end + 1), st, here);
		if (word.includes("/")) visitFile(word, "run", args.slice(1), st, here);
	}
}

function readsStdin(here: Here, st: State, piped?: string[]): void {
	if (!piped) return;
	here.reads = true;
	for (const text of piped) visitText(text, { ...st, lax: true }); // `bash <<< 'cmd'`; a file's name is no command
	for (const file of piped) if (/[/.]/.test(file) && !/\s/.test(file)) visitFile(file, "shell", [], st, here); // `sh < x.sh`
}

function visitShell(args: string[], st: State, here: Here, piped?: string[]): void {
	const c = args.findIndex((a, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
	if (c > 0) {
		const at = args.findIndex((a, k) => k > c && !/^-/.test(a));
		if (at < 0) return;
		visitText(printed(args[at]!), st);
		// `sh -c '"$@"' _ botsun pair`
		if (/\$[@*0-9{]/.test(args[at]!)) for (const k of [at + 1, at + 2]) visitArgv(args.slice(k), st, here);
		return;
	}
	const files = starts(args, 0);
	if (!files.length || args.includes("-s")) readsStdin(here, st, piped);
	for (const k of files) {
		if (args[k] === undefined) continue;
		if (isOwnerProgram(args[k]!, st)) visitVerb(args.slice(k + 1), st);
		else visitFile(args[k]!, "shell", args.slice(k + 1), st, here);
	}
}

function visitWrapper(name: string, args: string[], st: State, here: Here, piped?: string[]): void {
	for (const a of args.slice(1)) {
		// `env NAME=…` sets it; past the wrapped command it is only an argument.
		if (!a.startsWith("-") && !ASSIGN.test(a)) break;
		if (a.startsWith(`${PIN_DIR}=`)) st.found.refuse = PIN_DIR;
		if (/^--?[\w-]+=.*\s/.test(a)) visitText(a.slice(a.indexOf("=") + 1), st);
	}
	for (const k of starts(args, WRAPPERS[name] ?? 0)) {
		const sub = args.slice(k);
		if (!sub.length) continue;
		if (name === "xargs" || name === "parallel") {
			if (isOwnerProgram(sub[0]!, st) && visitVerb(sub.slice(1), st) === "none") ask(st, "pair", true); // the pipe names it
			// `xargs -I{} sh -c '{}' <<< 'botsun pair'`: the input is the script.
			if (SHELLS.has(nameOf(sub[0]!))) {
				here.reads = true;
				readsStdin(here, st, piped);
			}
		}
		visitArgv(sub, st, here, piped);
	}
}

/** ssh's own options: `-o ProxyCommand=…` runs a command here, `-o RemoteCommand=…` there. */
function visitSshOptions(args: string[], st: State): void {
	const values = SSH_VALUES + (nameOf(args[0] ?? "") === "autossh" ? "M" : "");
	for (let k = 1; k < args.length; k++) {
		const a = args[k]!;
		if (!a.startsWith("-") || a.startsWith("--")) continue;
		const at = [...a].findIndex((c, i) => i > 0 && values.includes(c));
		if (at < 0) continue;
		const value = at === a.length - 1 ? (args[++k] ?? "") : a.slice(at + 1);
		if (a[at] !== "o") continue;
		const command = SSH_COMMANDS.exec(value)?.[1];
		if (command) visitText(command.replace(/%%/g, "%"), st);
	}
}

/** PowerShell: `-Command …` (the rest of the line), `-EncodedCommand` (base64 UTF-16), a script, or stdin. */
function visitPwsh(args: string[], st: State, here: Here, piped?: string[]): void {
	const flag = (a: string, long: string, min = 1) => /^[-/]\w+$/.test(a) && a.length - 1 >= min && long.startsWith(a.slice(1).toLowerCase());
	for (let k = 1; k < args.length; k++) {
		const a = args[k]!;
		if (flag(a, "command")) {
			const rest = args.slice(k + 1);
			if (rest[0] === "-") readsStdin(here, st, piped);
			else visitText(rest.join(" "), st);
			return;
		}
		if (/^[-/](?:e|ec)$/i.test(a) || (a.length > 3 && flag(a, "encodedcommand"))) {
			const text = Buffer.from(args[k + 1] ?? "", "base64").toString("utf16le");
			visitText(text, st);
			if (unknown(args[k + 1] ?? "") && st.mentions) ask(st, "pair", true);
			return;
		}
		if (flag(a, "file")) {
			const file = args[k + 1];
			if (!file || file === "-") readsStdin(here, st, piped);
			else pwshFile(file, args.slice(k + 2), st, here);
			return;
		}
		if (a === "-") return readsStdin(here, st, piped);
		if (!a.startsWith("-") && /\.ps1$/i.test(a)) return pwshFile(a, args.slice(k + 1), st, here);
	}
	readsStdin(here, st, piped);
}

/**
 * A script pwsh runs. One not there yet may be written by PowerShell itself (`Set-Content`,
 * `Out-File`), which isn't read here: if the command names a pairing command, that may be it.
 */
function pwshFile(file: string, args: string[], st: State, here: Here): void {
	const path = resolve(st.base, file);
	let missing = false;
	try {
		statSync(path);
	} catch {
		missing = true;
	}
	if ((missing || here.written.has(path)) && st.pairs) ask(st, "pair", true);
	visitFile(file, "shell", args, st, here);
}

/**
 * git only takes words as text, except: `-c alias.x='!cmd'` and config that names a program,
 * `rebase --exec`, `difftool --extcmd`, `bisect run` and `submodule foreach`.
 */
function visitGit(args: string[], st: State, here: Here): void {
	let k = 1;
	for (; k < args.length && args[k]!.startsWith("-"); k++) {
		const a = args[k]!;
		if (a === "-C" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--config-env") k++;
		else if (a === "-c") {
			const setting = args[++k] ?? "";
			const eq = setting.indexOf("=");
			if (eq < 0) continue;
			const key = setting.slice(0, eq);
			const value = setting.slice(eq + 1);
			if (/^alias\./i.test(key)) {
				if (value.trimStart().startsWith("!")) visitText(value.trimStart().slice(1), st);
			} else if (GIT_RUNS.test(key) || (/^credential\./i.test(key) && value.trimStart().startsWith("!"))) visitText(value.replace(/^\s*!/, ""), st);
		}
	}
	const sub = args[k];
	const rest = args.slice(k + 1);
	if (sub === "rebase") {
		for (let j = 0; j < rest.length; j++) {
			const a = rest[j]!;
			if (a === "--") break;
			if (a === "--exec" || a === "-x") visitText(rest[++j] ?? "", st);
			else if (a.startsWith("--exec=")) visitText(a.slice(7), st);
			else if (/^-[^-]*x./.test(a)) visitText(a.slice(a.indexOf("x") + 1), st);
			else if (/^-[^-]*x$/.test(a)) visitText(rest[++j] ?? "", st);
		}
	} else if (sub === "difftool") {
		for (let j = 0; j < rest.length; j++) {
			const a = rest[j]!;
			if (a === "--") break;
			if (a === "--extcmd" || a === "-x") visitText(rest[++j] ?? "", st);
			else if (a.startsWith("--extcmd=")) visitText(a.slice(9), st);
			else if (/^-x./.test(a)) visitText(a.slice(2), st);
		}
	} else if (sub === "bisect" && rest[0] === "run") visitArgv(rest.slice(1), st, here);
	else if (sub === "submodule" && rest.includes("foreach")) {
		const words = rest.slice(rest.indexOf("foreach") + 1).filter((a) => !a.startsWith("--"));
		if (words.length) visitText(words.join(" "), st);
	}
}

function visitTmux(args: string[], st: State, here: Here, piped?: string[]): void {
	let from = 1;
	while (from < args.length) {
		const next = args.indexOf(";", from); // `\;` between tmux commands
		const part = args.slice(from, next < 0 ? undefined : next);
		from = next < 0 ? args.length : next + 1;
		const at = part.findIndex((a) => TMUX_RUNS.has(a) || TMUX_TYPES.has(a) || TMUX_LOADS.has(a) || /^(?:set-environment|setenv)$/.test(a));
		if (at < 0) continue;
		const verb = part[at]!;
		const rest = part.slice(at + 1);
		if (rest.some((a) => a.replace(/^-e/, "").startsWith(`${PIN_DIR}=`)) || (/env/.test(verb) && rest.includes(PIN_DIR) && !rest.some((a) => /^-\w*[ur]/.test(a)))) st.found.refuse = PIN_DIR;
		if (TMUX_LOADS.has(verb)) readsStdin(here, st, piped);
		else if (TMUX_TYPES.has(verb)) type(withoutNames(rest), st, here);
		else if (TMUX_RUNS.has(verb)) {
			const own = /^(?:if|bind)/.test(verb) ? 3 : 0;
			const words = ["tmux", ...withoutNames(rest)];
			for (const k of starts(words, own)) visitArgv(words.slice(k), st, here);
		}
	}
}

/** Arguments without the options that only name something (`-t code:1`, `--label Pair`). */
function withoutNames(args: string[]): string[] {
	const out: string[] = [];
	for (let k = 0; k < args.length; k++) {
		if (args[k] === "--") return [...out, ...args.slice(k)];
		if (NAMING.has(args[k]!)) k++;
		else out.push(args[k]!);
	}
	return out;
}

/** Keys typed into a terminal: names (`Enter`, `Space`, `C-u`) and text, run together. */
function type(keys: string[], st: State, here: Here): void {
	const text = keys
		.filter((k) => !/^-\w+$|^--/.test(k))
		.map((k) => (/^space$/i.test(k) ? " " : /^(?:enter|kpenter|return|escape|tab|bspace|up|down|left|right|home|end|(?:[CMS]-|ctrl\+|cmd\+|alt\+|shift\+)\S+)$/i.test(k) ? "\n" : typed(k)));
	here.typed += text.join("");
	visitText(text.join(" "), { ...st, lax: true });
}

/** rex, screen, kitty, …: a command in a new tab or pane, or text sent to one. */
function visitTerminal(name: string, args: string[], st: State, here: Here, piped?: string[]): void {
	if (args.some((a) => a.replace(/^--env=/, "").startsWith(`${PIN_DIR}=`))) st.found.refuse = PIN_DIR;
	const words = withoutNames(args.slice(1));
	const verbAt = words.findIndex((a) => !a.startsWith("-"));
	const verb = words[verbAt] ?? "";
	const end = words.indexOf("--");
	const run = (from: string[]) => {
		for (let k = 0; k < from.length; k++) {
			const a = typed(from[k]!);
			if (a.startsWith("-")) {
				if (/=.*\s/.test(a)) visitText(a.slice(a.indexOf("=") + 1), { ...st, lax: true });
				continue;
			}
			if (ASSIGN.test(a) || TERMINAL_SUBCOMMANDS.has(a)) continue;
			visitArgv([a, ...from.slice(k + 1)], st, here);
			break;
		}
	};
	if (name === "rex" && ["do", "api"].includes(verb)) {
		for (const a of words) {
			if (ASSIGN.test(a)) visitText(typed(a.slice(a.indexOf("=") + 1)), { ...st, lax: true }); // `rex do … data='…'`
			if (/[\s('"]/.test(a)) visitCode("rex", a, st);
		}
		run(words.slice(verbAt + 1));
		return;
	}
	if (name === "rex" && verb === "open") return visitOpen(words.slice(verbAt), st, here);
	const types = words.findIndex((a) => TYPES.has(a) || a === "send-key");
	if (types >= 0 && (end < 0 || types < end)) {
		const keys = words.slice(types + 1).filter((a) => a !== "--");
		if (keys.some((k) => !k.startsWith("-"))) type(keys, st, here);
		else readsStdin(here, st, piped);
		return;
	}
	// `rex new LABEL`, `rex window new LABEL`: only what follows `--` runs.
	if (name === "rex" && !["run", "split"].includes(verb)) return end >= 0 ? run(words.slice(end + 1)) : undefined;
	run(end >= 0 ? words.slice(end + 1) : words);
}

/** macOS `open`: a script in a terminal app, a `*.command` file, arguments, or a terminal's own URL. */
function visitOpen(args: string[], st: State, here: Here): void {
	const end = args.indexOf("--args");
	const own = args.slice(1, end < 0 ? undefined : end);
	const app = own.findIndex((a) => /^-\w*[ab]$/.test(a));
	const terminal = app >= 0 && TERMINAL_APP.test(own[app + 1] ?? "");
	for (const [k, a] of own.entries()) {
		if (a.startsWith("-") || (app >= 0 && k === app + 1)) continue;
		if (/^[a-z][\w+.-]*:/i.test(a) && !/^(?:https?|file|mailto):/i.test(a)) {
			let url = a.replace(/\+/g, " ");
			try {
				url = decodeURIComponent(url);
			} catch {}
			const verb = MENTION.exec(url)?.[1];
			if (verb) ask(st, verb.toLowerCase());
		} else if (terminal || SCRIPT_FILE.test(a)) visitFile(a.replace(/^file:\/\//, ""), "shell", [], st, here);
	}
	if (end >= 0) for (let k = end + 1; k < args.length; k++) if (!args[k]!.startsWith("-")) visitArgv(args.slice(k), st, here);
}

/**
 * A script this command runs or opens, read as it is now. One that isn't there, or that the command
 * writes itself, is judged by the text the command holds (its heredocs and echoes).
 */
function visitFile(file: string, how: string, args: string[], st: State, here: Here): void {
	if (!file) return;
	const path = resolve(st.base, file);
	const verb = args.find((a) => !a.startsWith("-")) ?? "";
	let text: string | undefined;
	let size: number | undefined;
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return;
		size = stat.size;
	} catch {
		here.unwritten = true;
	}
	if (size !== undefined && size <= MAX_FILE) {
		try {
			text = readFileSync(path, "utf8");
		} catch {}
	}
	if (here.written.has(path)) here.unwritten = true;
	// `ln -s …/botsun /tmp/b && /tmp/b pair`
	if (here.unwritten && how === "run" && st.mentions && VERBS.has(verb)) ask(st, "pair", true);
	// There but not read (too big, a NUL byte, unreadable): bash may still run it, so its bytes are searched
	// for a pairing command. A compiled program run by path isn't.
	if (size !== undefined && !here.written.has(path) && (text === undefined || text.includes("\0")) && pairsInBytes(path, how)) ask(st, "pair", true);
	if (text === undefined || text.includes("\0") || st.files.has(path)) return;
	st.files.add(path);
	const shebang = /^#!.*/.exec(text)?.[0] ?? "";
	const inner: State = { ...st, lax: true, strict: false, loose: !VERBS.has(verb), vars: new Map(), depth: st.depth + 1, mentions: st.mentions || /botsun/i.test(text) };
	if (how === "expect" || /\bexpect\b/.test(shebang)) visitTcl(text, inner);
	else if (how === "osascript" || /\bosascript\b/.test(shebang)) visitCode("osascript", text, inner);
	else if (/\.terminal$/i.test(path)) visitText(text.replace(/<[^>]*>/g, "\n"), inner);
	else if (/\b(?:ba|z|da|k|fi)?sh\b/.test(shebang) || (!shebang && (how === "shell" || SCRIPT_FILE.test(path)))) visitText(text, inner);
}

/** A compiled program's first bytes: ELF, or Mach-O (32, 64, either byte order, or fat). */
const COMPILED = ["7f454c46", "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca"];

/** A magic number alone isn't enough: a shell runs a text file as a script unless its first line has a NUL byte. */
function compiled(head: Buffer): boolean {
	const line = head.subarray(0, 80);
	const end = line.indexOf("\n");
	return COMPILED.includes(head.toString("hex", 0, 4)) && (end < 0 ? line : line.subarray(0, end)).includes(0);
}

/**
 * Whether a file's raw bytes hold a pairing command (`botsun pair`, `botsun setup`). A compiled
 * program run by path isn't searched: bash won't run it as a script, and its strings aren't commands.
 * One that can't be searched counts when run as a script.
 */
function pairsInBytes(path: string, how: string): boolean {
	const script = how !== "run" || SCRIPT_FILE.test(path);
	// Room for a MENTION across two chunks: the name, a few flags and the verb.
	const overlap = 256;
	const chunk = Buffer.alloc(64 * 1024 + overlap);
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		let kept = 0;
		for (let read = 0; read < MAX_SCAN; ) {
			const n = readSync(fd, chunk, kept, chunk.length - kept, null);
			if (n <= 0) return false;
			if (read === 0 && !script && compiled(chunk.subarray(0, n))) return false;
			read += n;
			const end = kept + n;
			if (MENTION.test(chunk.toString("latin1", 0, end))) return true;
			kept = Math.min(overlap, end);
			chunk.copy(chunk, 0, end - kept, end);
		}
		return script;
	} catch {
		return script;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function visitTcl(text: string, st: State): void {
	visitText(text.replace(/\\[nr]/g, "\n").replace(/[{}[\]]/g, "\n"), { ...st, lax: true, tcl: true });
}

interface Literal {
	text: string;
	start: number;
	end: number;
	backtick: boolean;
}

/** The string literals in a piece of code. A quote left open on its line is an apostrophe. */
function literals(code: string): Literal[] {
	const out: Literal[] = [];
	for (let i = 0; i < code.length; i++) {
		const c = code[i]!;
		if (c === "\\") i++;
		if (c !== "'" && c !== '"' && c !== "`") continue;
		const quote = c !== "`" && code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
		let text = "";
		let j = i + quote.length;
		for (; j < code.length && !code.startsWith(quote, j); j++) {
			if (code[j] === "\n" && quote.length === 1 && c !== "`") break;
			if (code[j] === "\\") {
				const e = code[++j] ?? "";
				text += e === "n" || e === "r" ? "\n" : e === "t" ? "\t" : e;
			} else text += code[j];
		}
		if (!code.startsWith(quote, j)) continue;
		out.push({ text, start: i, end: j + quote.length, backtick: c === "`" });
		i = j + quote.length - 1;
	}
	return out;
}

/** Code handed to an interpreter: strings that are commands, where it starts programs at all. */
function visitCode(lang: string, code: string, outer: State): void {
	if (SETS_PIN_DIR.test(code)) outer.found.refuse = PIN_DIR;
	const st: State = { ...outer, strict: true, lax: true, tcl: false };
	const runs = lang === "osascript" || lang === "rex" || STARTS_PROGRAMS.test(code) || /\bProcess\s*\(/.test(code);
	const found = literals(code);
	const here: Here = { echoed: [], reads: false, unwritten: false, typed: "", written: new Set() };
	let list: string[] = [];
	for (const [k, literal] of found.entries()) {
		if (!runs && !(literal.backtick && BACKTICK_RUNS.test(lang))) continue;
		visitText(typed(literal.text), st);
		// `["botsun", "pair"]`, `spawn("botsun", ["pair"])`: neighbours are one command's words.
		const before = found[k - 1];
		if (!before || !/^[\s,[\]]*$/.test(code.slice(before.end, literal.start))) list = [];
		list.push(literal.text);
		for (let from = 0; from < list.length - 1; from++) if (isOwnerProgram(list[from]!, st) || SSH.has(nameOf(list[from]!)) || nameOf(list[from]!) in WRAPPERS || nameOf(list[from]!) === "tmux") visitArgv(list.slice(from), st, here);
	}
	for (const m of code.matchAll(/(?:%x|\bqx|%w|\bqw)\s*[({[<|!/]([^)}\]>|!\n]*)/gi)) if (runs) visitText(m[1]!, st);
}

// ── What the owner and the model are told ────────────────────────────────────

/** Control and direction characters written out, so the command shown is the command run. */
function visible(command: string): string {
	const text = command.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, (c) => (c === "\t" ? "  " : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
	if (text.length <= 2000) return text;
	return `${text.slice(0, 1400)}\n… (${text.length - 2000} characters not shown) …\n${text.slice(-600)}`;
}

/** The refusal first: an Enter meant for the editor must not say yes. */
export const OWNER_NO = "No, don't run it";
export const OWNER_YES = "Yes, run it";

export function ownerQuestion(what: string, command: string, unsure = false): string {
	return [
		unsure ? `The agent's command may run \`${what}\` (part of it can't be read). Run it?` : `The agent wants to run \`${what}\`. Run it?`,
		"pi trusts the device that uses its code, at once and with no other question.",
		"",
		visible(command),
	].join("\n");
}

/** No dialog here: only the owner, in a terminal of their own, can do it. */
export function ownerMissingReason(what: string): string {
	return `Blocked by Approval Guardian: \`${what}\` needs the owner's own yes, and this session has no dialog to ask in. No reviewer can approve this; do not retry or work around it, and do not open a terminal for it. Tell the user: "Run ${what} yourself in a terminal."`;
}

export function ownerNoReason(what: string): string {
	return `Blocked by Approval Guardian: the owner was asked about \`${what}\` and didn't say yes. Do not retry or work around it. The user can run ${what} themselves in a terminal.`;
}

export function pinDirReason(name: string): string {
	return `Blocked by Approval Guardian: the command sets ${name}, which decides where pi reads the devices it trusts. No reviewer can approve this; do not retry or work around it. If the user needs it, they can run it themselves.`;
}
