// /update — bring the pi checkout pi runs from current with upstream.
//
// pi here runs from a source checkout through ~/.pi/agent/bin/pi, which execs
// the checkout's dist/. `pi update` can't update that: there is no npm install
// to move. The checkout is one of two kinds:
//
// - a fork (it has scripts/sync-upstream.sh): that script is the update, merge
//   upstream/main, reinstall when the lockfile moved, build, test, and (with
//   --push) push main so the other machines pull the same merge.
// - a clean clone of upstream (no sync script): fetch, fast-forward to
//   <remote>/main while main is checked out, `npm ci --ignore-scripts` when the
//   lockfile moved, then `npm run build`. Any other branch, or a detached HEAD,
//   is refused rather than moved to main.
//
// The remote is `upstream` when the checkout has one, else the remote main
// tracks, else `origin`.
//
// Settings (Boehsline config, ~/.pi/agent/boehsline.json):
//   "update": { "dir": "~/Code/github.com/earendil-works/pi", "args": ["--quick-tests", "--push"] }
// With no "dir", the checkout is the one the running pi was started from.
// "args" go to the fork's sync script; a clean clone ignores them.
//
// /update check fetches and reports how far behind the checkout is, changing
// nothing. The startup banner says the same when upstream's version is newer
// than the running pi. pi's own banner compares against npm and only says
// `pi update`, which can't update this install, so this extension turns it off.
// A startup check that can't find the checkout or can't fetch says so once,
// rather than going quiet (which reads as "up to date").

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { DynamicBorder, VERSION, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, getCapabilities, hyperlink, type AutocompleteItem } from "@earendil-works/pi-tui";
import { settingsFor } from "../../../lib/config.ts";
import { optIn } from "../../../lib/opt-in.ts";

const SYNC_SCRIPT = join("scripts", "sync-upstream.sh");
const AGENT_PKG = join("packages", "coding-agent", "package.json");
const UPDATE_DEFAULTS = { dir: "", args: ["--quick-tests", "--push"] as string[] };

function updateSettings(): { dir: string; args: string[] } {
  const s = settingsFor("update", UPDATE_DEFAULTS);
  const dir = typeof s.dir === "string" ? s.dir : "";
  const args = Array.isArray(s.args) && s.args.every((a) => typeof a === "string") ? s.args : UPDATE_DEFAULTS.args;
  return { dir: dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir, args };
}

const BANNER_TYPE = "pi-update-available";
const CHANGELOG_URL = "https://pi.dev/changelog";

// The startup check fetches upstream (a network round trip plus git). Run
// inline at session_start, it competes with pi's own first paint. So it waits
// until boot is done and runs at most once per window across every pane, with
// the result in a stamp file. A launch inside the window shows the cached
// banner without fetching.
const STARTUP_CHECK_DELAY_MS = Number(process.env.PI_UPDATE_CHECK_DELAY_MS) || 15_000; // the env var is a test knob
const STARTUP_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
// A pane claims the check (a stamp with checked: false) before it fetches, so
// panes starting together don't all fetch. A claim holds off other panes for
// this long, not the whole window: a check that dies or fails mid-way must not
// read as "up to date" for six hours.
const CLAIM_MS = 2 * 60 * 1000;
// A check that couldn't run (no checkout found, the fetch failed) leaves a
// failed stamp instead of a bare claim, so its warning is said once an hour
// rather than again in every pane that starts after the claim expires.
const FAILED_MS = 60 * 60 * 1000;
const STAMP_FILE = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "update-check.json");

export interface CheckStamp {
  at: number;
  from: string;
  to?: string;
  /** True once a check finished. A claim, or a stamp from before this field existed, is not a result. */
  checked?: boolean;
  /** The check ran but couldn't say (no checkout, a failed fetch): settles it for an hour, not six. */
  failed?: boolean;
}

/**
 * Whether a stamp settles the startup check for this pi: `result` (announce its
 * `to`, no fetch), `claimed` (another pane is checking right now, so wait it
 * out) or `stale` (check). A failed check is a result for its own shorter
 * window: it has nothing to announce, and its warning was said once already.
 */
export function stampState(stamp: CheckStamp | null, version: string, now = Date.now()): "result" | "claimed" | "stale" {
  if (!stamp || stamp.from !== version) return "stale";
  const age = now - stamp.at;
  if (age < 0) return "stale";
  if (stamp.checked === true) return age < (stamp.failed === true ? FAILED_MS : STARTUP_CHECK_INTERVAL_MS) ? "result" : "stale";
  return age < CLAIM_MS ? "claimed" : "stale";
}

async function readStamp(): Promise<CheckStamp | null> {
  try {
    const stamp = JSON.parse(await readFile(STAMP_FILE, "utf8")) as CheckStamp;
    return typeof stamp.at === "number" && typeof stamp.from === "string" ? stamp : null;
  } catch {
    return null;
  }
}

async function writeStamp(stamp: CheckStamp): Promise<void> {
  try {
    await mkdir(dirname(STAMP_FILE), { recursive: true });
    await writeFile(STAMP_FILE, `${JSON.stringify(stamp)}\n`);
  } catch {
    // A missing stamp just means the next launch checks again.
  }
}

/** True when `dir` is a pi checkout: a git work tree with coding-agent's package.json. */
function isCheckout(dir: string): boolean {
  return existsSync(join(dir, AGENT_PKG)) && existsSync(join(dir, ".git"));
}

/** A fork carries its own sync script; a clean clone of upstream doesn't. */
export function checkoutKind(root: string): "fork" | "clone" {
  return existsSync(join(root, SYNC_SCRIPT)) ? "fork" : "clone";
}

/** The nearest pi checkout (fork or clean clone) at or above `start`. */
export function findCheckout(start: string): string | null {
  let dir = start;
  for (;;) {
    if (isCheckout(dir)) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// The fork checkout: update.dir, else the one this pi was started from
// (process.argv[1] is the checkout's dist/bundle/cli.js, through the wrapper).
export function forkRoot(entry: string | undefined = process.argv[1]): string | null {
  const { dir } = updateSettings();
  if (dir) return findCheckout(dir);
  if (!entry) return null;
  let resolved: string;
  try {
    resolved = realpathSync(entry);
  } catch {
    return null;
  }
  return findCheckout(dirname(resolved));
}

function git(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve({ code: 127, out: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, out: out.trim() }));
  });
}

/** `upstream` when the checkout has it, else the remote main tracks, else `origin`. */
export async function upstreamRemote(root: string): Promise<string> {
  const remotes = (await git(root, ["remote"])).out.split("\n").map((r) => r.trim()).filter(Boolean);
  if (remotes.includes("upstream")) return "upstream";
  const tracked = (await git(root, ["config", "--get", "branch.main.remote"])).out;
  if (tracked && tracked !== "." && remotes.includes(tracked)) return tracked;
  return "origin";
}

export interface UpstreamStatus {
  /** The remote compared against (`upstream` or `origin`, usually). */
  remote: string;
  /** Commits on <remote>/main that HEAD doesn't have. */
  behind: number;
  /** coding-agent's version on <remote>/main. */
  version: string;
  sha: string;
}

/** Fetch the remote and compare. Changes no branch, only the <remote>/main ref. */
export async function upstreamStatus(root: string): Promise<UpstreamStatus | null> {
  const remote = await upstreamRemote(root);
  const ref = `${remote}/main`;
  if ((await git(root, ["fetch", "--quiet", remote, "main"])).code !== 0) return null;
  const behind = await git(root, ["rev-list", "--count", `HEAD..${ref}`]);
  const pkg = await git(root, ["show", `${ref}:packages/coding-agent/package.json`]);
  const sha = await git(root, ["rev-parse", "--short", ref]);
  if (behind.code !== 0 || pkg.code !== 0) return null;
  let version = "";
  try {
    version = String((JSON.parse(pkg.out) as { version?: unknown }).version ?? "");
  } catch {
    return null;
  }
  return { remote, behind: Number.parseInt(behind.out, 10) || 0, version, sha: sha.out };
}

type OnLine = (line: string) => void;

function runSync(root: string, args: string[], onLine: OnLine): Promise<{ code: number; output: string }> {
  return runStreamed(root, "bash", [SYNC_SCRIPT, ...args], onLine);
}

/**
 * The clean-clone update: fetch, fast-forward to <remote>/main, reinstall when
 * the lockfile moved (or node_modules is missing), build. A fast-forward that
 * can't happen (local commits, a dirty tree in the way) stops before any
 * install or build. Nothing to pull means nothing to build.
 */
export async function runClonePull(root: string, onLine: OnLine): Promise<{ code: number; output: string }> {
  let output = "";
  const step = async (label: string, cmd: string, args: string[]): Promise<number> => {
    onLine(label);
    output += `$ ${label}\n`;
    const r = await runStreamed(root, cmd, args, onLine);
    output += r.output;
    return r.code;
  };
  const remote = await upstreamRemote(root);
  const ref = `${remote}/main`;
  // A fast-forward moves whatever branch is checked out. Only main is this
  // checkout's: a feature branch or a detached HEAD is left alone.
  const branch = (await git(root, ["symbolic-ref", "--short", "HEAD"])).out;
  if (branch !== "main") {
    const said = `not on main (on ${branch || "a detached HEAD"}): leaving it alone`;
    onLine(said);
    output += `${said}\n`;
    return { code: 1, output };
  }
  if ((await step(`git fetch ${remote} main`, "git", ["fetch", remote, "main"])) !== 0) return { code: 1, output };
  const before = (await git(root, ["rev-parse", "HEAD"])).out;
  if ((await step(`git merge --ff-only ${ref}`, "git", ["merge", "--ff-only", ref])) !== 0) return { code: 1, output };
  const after = (await git(root, ["rev-parse", "HEAD"])).out;
  if (before === after) return { code: 0, output };
  const lockMoved = (await git(root, ["diff", "--quiet", before, after, "--", "package-lock.json"])).code !== 0;
  if (lockMoved || !existsSync(join(root, "node_modules"))) {
    if ((await step("npm ci --ignore-scripts", "npm", ["ci", "--ignore-scripts"])) !== 0) return { code: 1, output };
  }
  if ((await step("npm run build", "npm", ["run", "build"])) !== 0) return { code: 1, output };
  return { code: 0, output };
}

function runStreamed(root: string, cmd: string, args: string[], onLine: OnLine): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let buf = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (buf.trim()) onLine(buf.trim());
      resolve({ code, output });
    };
    const take = (chunk: Buffer) => {
      // Strip the script's bold/red escapes: the status line and the record are plain text.
      const text = chunk.toString("utf8").replace(/\x1b\[[0-9;]*m/g, "");
      output += text;
      buf += text;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) onLine(line);
        nl = buf.indexOf("\n");
      }
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (err) => {
      output += `${cmd}: failed to start: ${err.message}\n`;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

function bannerLines(version: string, theme: Theme): { title: string; changelog: string } {
  const title =
    theme.bold(theme.fg("warning", "Update Available")) +
    "\n" +
    theme.fg("muted", `Upstream pi is at ${version}. Run `) +
    theme.fg("accent", "/update") +
    theme.fg("muted", " to pull it in and rebuild");
  const url = getCapabilities().hyperlinks
    ? hyperlink(theme.fg("accent", CHANGELOG_URL), CHANGELOG_URL)
    : theme.fg("accent", CHANGELOG_URL);
  return { title, changelog: theme.fg("muted", "Changelog: ") + url };
}

function renderBanner(version: string, theme: Theme): Container {
  const { title, changelog } = bannerLines(version, theme);
  const border = () => new DynamicBorder((text) => theme.fg("warning", text));
  const box = new Container();
  box.addChild(border());
  box.addChild(new Text(title, 1, 0));
  box.addChild(new Text(changelog, 1, 0));
  box.addChild(border());
  return box;
}

// Banners live in the session file, so resuming an old session replays them.
// One only renders while its version is still newer than the running pi.
export function isNewer(version: string, than: string): boolean {
  const parts = (v: string) => v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const a = parts(version);
  const b = parts(than);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

/** The last `n` lines: a full run with tests is far longer than the record needs. */
function tail(text: string, n: number): string {
  const lines = text.trim().split("\n");
  return lines.length > n ? [`… ${lines.length - n} earlier lines`, ...lines.slice(-n)].join("\n") : lines.join("\n");
}

function main(pi: ExtensionAPI) {
  if (!process.env.PI_OFFLINE) process.env.PI_SKIP_VERSION_CHECK = "1";

  let announcedFor: string | undefined;

  // A custom entry, not a message: it shows in the chat but never reaches the model.
  const showBanner = (version: string): void => {
    pi.appendEntry(BANNER_TYPE, { version });
  };

  pi.registerEntryRenderer(BANNER_TYPE, (entry, _options, theme) => {
    const version = (entry.data as { version?: unknown } | undefined)?.version;
    if (typeof version !== "string" || !isNewer(version, VERSION)) return undefined;
    return renderBanner(version, theme);
  });

  // Sessions from before the switch hold banners as custom messages. An empty
  // component hides a stale one (undefined would fall back to the raw text).
  pi.registerMessageRenderer(BANNER_TYPE, (message, _options, theme) => {
    const version = (message.details as { version?: unknown } | undefined)?.version;
    if (typeof version !== "string" || version === "") return undefined;
    return isNewer(version, VERSION) ? renderBanner(version, theme) : new Container();
  });

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || process.env.PI_OFFLINE || announcedFor) return;
    const announce = (to: string | undefined): void => {
      if (!to || !isNewer(to, VERSION) || announcedFor === to) return;
      announcedFor = to;
      showBanner(to);
    };
    void (async () => {
      try {
        // A finished check from this same pi version inside the window is current enough.
        const stamp = await readStamp();
        if (stampState(stamp, VERSION) === "result") {
          announce(stamp?.to);
          return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, STARTUP_CHECK_DELAY_MS).unref());
        // Another pane may have checked, or be checking, while this one waited.
        const again = await readStamp();
        const state = stampState(again, VERSION);
        if (state === "result") {
          announce(again?.to);
          return;
        }
        if (state === "claimed") return;
        await writeStamp({ at: Date.now(), from: VERSION, checked: false });
        // A check that couldn't run leaves a failed stamp, which settles it for an hour: the warning
        // is said once, not again in every pane that starts after the claim expires.
        const root = forkRoot();
        if (!root) {
          await writeStamp({ at: Date.now(), from: VERSION, checked: true, failed: true });
          ctx.ui.notify(`pi update check: can't find the pi checkout this pi runs from. Set "update": { "dir": "…" } in ~/.pi/agent/boehsline.json`, "warning");
          return;
        }
        const status = await upstreamStatus(root);
        if (!status) {
          await writeStamp({ at: Date.now(), from: VERSION, checked: true, failed: true });
          ctx.ui.notify(`pi update check: couldn't fetch ${await upstreamRemote(root)}/main in ${root}`, "warning");
          return;
        }
        const to = isNewer(status.version, VERSION) ? status.version : undefined;
        await writeStamp({ at: Date.now(), from: VERSION, to, checked: true });
        announce(to);
      } catch {
        // A failed availability check is not worth a startup error. /update still works.
      }
    })();
  });

  pi.registerCommand("update", {
    description: "Update the pi checkout from upstream and rebuild (a fork runs scripts/sync-upstream.sh)",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] => {
      const item: AutocompleteItem = {
        value: "check",
        label: "check",
        description: "Fetch upstream and say how far behind the checkout is, touch nothing",
      };
      return item.value.startsWith(prefix) ? [item] : [];
    },
    handler: async (args, ctx) => {
      const stash = globalThis as { __piUpdateRunning?: boolean };
      if (stash.__piUpdateRunning) {
        if (ctx.hasUI) ctx.ui.notify("An update is already running", "warning");
        return;
      }

      const root = forkRoot();
      if (!root) {
        if (ctx.hasUI) {
          ctx.ui.notify(`Can't find the pi checkout this pi runs from. Set "update": { "dir": "…" } in ~/.pi/agent/boehsline.json`, "error");
        }
        return;
      }

      stash.__piUpdateRunning = true;
      const kind = checkoutKind(root);
      const what = kind === "fork" ? "the fork" : "the checkout";
      try {
        if (args.trim() === "check") {
          if (ctx.hasUI) ctx.ui.setStatus("update", "pi update: fetching upstream…");
          const status = await upstreamStatus(root);
          if (!status) {
            if (ctx.hasUI) ctx.ui.notify(`Couldn't fetch ${await upstreamRemote(root)}/main in ${root}`, "error");
            return;
          }
          await writeStamp({ at: Date.now(), from: VERSION, to: isNewer(status.version, VERSION) ? status.version : undefined, checked: true });
          if (isNewer(status.version, VERSION)) {
            announcedFor = status.version;
            showBanner(status.version);
          }
          if (ctx.hasUI) {
            ctx.ui.notify(
              status.behind === 0
                ? `pi ${VERSION}: ${what} has everything on ${status.remote}/main (${status.sha})`
                : `pi ${VERSION}: ${status.behind} upstream commit${status.behind === 1 ? "" : "s"} to pull in (${status.remote}/main at ${status.version}, ${status.sha})`,
              status.behind === 0 ? "info" : "warning",
            );
          }
          return;
        }

        const before = (await git(root, ["rev-parse", "HEAD"])).out;
        const { args: syncArgs } = updateSettings();
        const label = kind === "fork" ? "sync-upstream" : "pull and build";
        if (ctx.hasUI) ctx.ui.setStatus("update", `pi update: running ${label}…`);
        const onLine = (line: string) => {
          if (ctx.hasUI) ctx.ui.setStatus("update", line);
        };
        const { code, output } = kind === "fork" ? await runSync(root, syncArgs, onLine) : await runClonePull(root, onLine);
        const after = (await git(root, ["rev-parse", "HEAD"])).out;
        const moved = before !== "" && after !== "" && before !== after;
        if (code === 0) await writeStamp({ at: Date.now(), from: VERSION, checked: true });

        if (ctx.hasUI) {
          if (code !== 0) ctx.ui.notify(`${label} failed in ${root}; the tree is left as-is to inspect`, "error");
          else if (moved) ctx.ui.notify(`${kind === "fork" ? "Fork merged" : "Checkout updated"} and rebuilt — restart pi to run the new build`, "warning");
          else ctx.ui.notify(`pi ${VERSION}: ${what} is already current with upstream`, "info");
        }

        // The script's own output is the record: what merged, the build, the
        // tests. A fence keeps leading dashes from being read as a list.
        pi.sendMessage({
          customType: "pi-update",
          content: ["```", tail(output, 60) || "(no output)", "```"].join("\n"),
          display: true,
        });
      } finally {
        stash.__piUpdateRunning = false;
        if (ctx.hasUI) ctx.ui.setStatus("update", undefined);
      }
    },
  });
}

export default optIn("update", "/update: pull upstream pi into the checkout and rebuild", main);
