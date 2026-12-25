// Names the Rex tab (window) that holds this pi after the session's name.
//
// Rex labels a tab "<program>-<cwd>" (pi-ericboehs) and never uses the title pi
// sets with OSC 0/2, and its agent integration has no hook for pi. So when the
// session is named, renamed or switched, this renames the window that holds
// $REX_BLOCK, and when pi quits it puts back the label the tab had before.
//
// The original label is kept in a small file per window (in the temp dir), not
// only in memory, so a /reload, a /restart or a crash still knows what to put
// back. The label is only restored when it is still the one this extension set:
// a tab you renamed yourself in the meantime is left alone.
//
// Outside Rex ($REX_BLOCK unset) and outside the TUI (subagents and other
// headless pi runs inherit $REX_BLOCK) it does nothing.

import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, lstatSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TIMEOUT_MS = 3000;
/** Rex's own default for a window without a label, such as "Window aa5763f9". */
const DEFAULT_LABEL = /^Window [0-9a-f]{8}$/;
/** Rex caps labels at 128 characters. */
const MAX_LABEL = 128;

export type RexRunner = {
	/** Run rex with args; resolves stdout, rejects on failure. */
	run(args: string[]): Promise<string>;
	/** The same, synchronously, for the quit path (pi may exit before a promise settles). */
	runSync(args: string[]): string;
};

type Saved = { original: string; applied: string };

export type Deps = {
	env?: NodeJS.ProcessEnv;
	rex?: RexRunner;
	stateDir?: string;
};

const defaultRex: RexRunner = {
	run: (args) =>
		new Promise((resolve, reject) => {
			execFile("rex", args, { timeout: TIMEOUT_MS, encoding: "utf8" }, (err, stdout) =>
				err ? reject(err) : resolve(stdout),
			);
		}),
	runSync: (args) =>
		execFileSync("rex", args, { timeout: TIMEOUT_MS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
};

export function tabLabel(name: string | undefined): string | undefined {
	const trimmed = name?.replace(/\s+/g, " ").trim();
	if (!trimmed) return undefined;
	// Rex parses a positional label that starts with "-" as a flag, and its CLI
	// does not document "--", so leave such names off the tab.
	if (trimmed.startsWith("-")) return undefined;
	return trimmed.length > MAX_LABEL ? trimmed.slice(0, MAX_LABEL) : trimmed;
}

export default function rexTab(pi: ExtensionAPI, deps: Deps = {}) {
	const env = deps.env ?? process.env;
	const block = env.REX_BLOCK;
	if (!block) return;
	const rex = deps.rex ?? defaultRex;
	const stateDir = deps.stateDir ?? path.join(tmpdir(), "pi-rex-tab");

	let active = false;
	let queue: Promise<unknown> = Promise.resolve();

	const stateFile = (windowId: string) => path.join(stateDir, `${windowId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
	const ensureStateDir = () => {
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const info = lstatSync(stateDir);
		if (!info.isDirectory()) throw new Error("rex-tab state path is not a directory");
		if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
			throw new Error("rex-tab state dir is not owned by this user");
		}
		chmodSync(stateDir, 0o700);
	};
	const load = (windowId: string): Saved | undefined => {
		ensureStateDir();
		try {
			const saved = JSON.parse(readFileSync(stateFile(windowId), "utf8"));
			if (typeof saved?.original === "string" && typeof saved?.applied === "string") return saved;
		} catch {}
		return undefined;
	};
	const save = (windowId: string, saved: Saved) => {
		ensureStateDir();
		writeFileSync(stateFile(windowId), JSON.stringify(saved));
	};
	const forget = (windowId: string) => rmSync(stateFile(windowId), { force: true });

	/** The window holding this pi's block, and its current label. Re-read each time: a block can move. */
	const parseWindow = (blockJson: string, windowJson: (sid: string, wid: string) => string) => {
		const info = JSON.parse(blockJson);
		const windowId: string | undefined = info?.block?.window_id;
		const sessionId: string | undefined = info?.session_id;
		if (!windowId || !sessionId) return undefined;
		const label: string = JSON.parse(windowJson(sessionId, windowId))?.label ?? "";
		return { windowId, sessionId, label };
	};
	const blockArgs = ["block", "inspect", block, "--json"];
	const windowArgs = (sid: string, wid: string) => ["window", "inspect", wid, "-s", sid, "--json"];
	const renameArgs = (sid: string, wid: string, label: string) => ["window", "rename", wid, label, "-s", sid];

	async function locate() {
		const blockJson = await rex.run(blockArgs);
		const info = JSON.parse(blockJson);
		const wid = info?.block?.window_id;
		const sid = info?.session_id;
		if (!wid || !sid) return undefined;
		const windowJson = await rex.run(windowArgs(sid, wid));
		return parseWindow(blockJson, () => windowJson);
	}

	/** Label the tab after `name`, or put the original back when there is no name. */
	async function apply(name: string | undefined) {
		const win = await locate();
		if (!win) return;
		const { windowId, sessionId, label } = win;
		const saved = load(windowId);
		const want = tabLabel(name);
		if (!want) {
			// Unnamed (a /new session): restore only what we changed.
			if (saved && saved.applied === label) await restoreTo(sessionId, windowId, saved.original, rex.run);
			if (saved) forget(windowId);
			return;
		}
		// Keep the first original we saw while our label is still on the tab; a label
		// someone set since then becomes the new original.
		const original = saved && saved.applied === label ? saved.original : label;
		if (label !== want) await rex.run(renameArgs(sessionId, windowId, want));
		save(windowId, { original, applied: want });
	}

	async function restoreTo(sid: string, wid: string, original: string, run: (args: string[]) => unknown) {
		// "" asks Rex for its default label, which is what "Window xxxxxxxx" was.
		await run(renameArgs(sid, wid, DEFAULT_LABEL.test(original) ? "" : original));
	}

	function restoreSync() {
		try {
			const blockJson = rex.runSync(blockArgs);
			const win = parseWindow(blockJson, (sid, wid) => rex.runSync(windowArgs(sid, wid)));
			if (!win) return;
			const saved = load(win.windowId);
			if (!saved) return;
			if (saved.applied === win.label) {
				rex.runSync(renameArgs(win.sessionId, win.windowId, DEFAULT_LABEL.test(saved.original) ? "" : saved.original));
			}
			forget(win.windowId);
		} catch {}
	}

	const enqueue = (name: string | undefined) => {
		queue = queue.then(() => apply(name)).catch(() => {});
		return queue;
	};

	pi.on("session_start", (_event, ctx) => {
		active = ctx.mode === "tui";
		if (!active) return;
		void enqueue(ctx.sessionManager.getSessionName());
	});

	pi.on("session_info_changed", (event) => {
		if (!active) return;
		void enqueue(event.name);
	});

	pi.on("session_shutdown", async (event) => {
		if (!active) return;
		// reload/new/resume/fork: the next session_start relabels the tab.
		if (event.reason !== "quit") return;
		active = false;
		// Let a rename in flight finish first, briefly, then restore synchronously so it
		// lands even if pi exits right after this handler.
		await Promise.race([queue, new Promise((r) => setTimeout(r, 500))]);
		restoreSync();
	});
}
