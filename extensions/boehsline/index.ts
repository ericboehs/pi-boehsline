/**
 * /boehsline: see and change what Boehsline loads.
 *
 *   /boehsline                 a menu: toggle opt-in extensions (one reload when
 *                              it closes), apply default keybindings, show config.
 *                              Without a UI, the same as text.
 *   /boehsline enable <name>   turn an opt-in extension on (writes boehsline.json, reloads)
 *   /boehsline disable <name>  turn it off, or remove a name that isn't installed
 *                              from boehsline.json. Any other unknown name is refused.
 *   /boehsline config          the merged config, and where each layer comes from
 *   /boehsline defaults [--force]   show Boehsline's keybindings as a diff against
 *                              yours, then merge them after you confirm (only keys
 *                              you haven't set; --force replaces yours too)
 *
 * Core extensions are turned off with pi's own tools (`pi config`, or a filter
 * on the package entry in settings.json), not here.
 */

import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionCommandContext, getAgentDir, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type Component,
	Key,
	matchesKey,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { loadConfig, optIns, readUserConfig, setEnabled, sources, userConfigPath } from "../../lib/config.ts";
import { changes, diffText, planDefaults, readFlat, unresolvedConflicts } from "../../lib/defaults.ts";
import { closestName, oneLine } from "../../lib/text.ts";

const DEFAULT_KEYBINDINGS = new URL("../../defaults/keybindings.json", import.meta.url);
const keybindingsPath = () => join(getAgentDir(), "keybindings.json");

/** Write through a symlink (dotfiles often link keybindings.json), atomically. */
function writeJson(path: string, value: unknown): void {
	let target = path;
	try {
		target = realpathSync(path);
	} catch {
		// new file
	}
	mkdirSync(dirname(target), { recursive: true });
	const tmp = `${target}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(tmp, target);
}

async function applyDefaults(ctx: ExtensionCommandContext, force: boolean, reloadAnyway = false): Promise<void> {
	const path = keybindingsPath();
	let user: ReturnType<typeof readFlat>;
	try {
		user = readFlat(path);
	} catch (err) {
		return ctx.ui.notify(`Not touching a broken file: ${(err as Error).message}`, "error");
	}
	const plan = planDefaults(user, readFlat(fileURLToPath(DEFAULT_KEYBINDINGS)), force);
	const diff = diffText(plan, force);
	if (!changes(plan, force)) {
		ctx.ui.notify(`Keybindings already match Boehsline's defaults.${diff ? `\n${diff}` : ""}`, "info");
		if (reloadAnyway) await ctx.reload();
		return;
	}
	const ok = await ctx.ui.confirm(`Merge Boehsline's keybindings into ${path}?`, diff);
	if (!ok) {
		ctx.ui.notify("Left your keybindings alone.", "info");
		if (reloadAnyway) await ctx.reload();
		return;
	}
	writeJson(path, plan.merged);
	ctx.ui.notify(`Updated ${path}. Reloading…`, "info");
	await ctx.reload();
}

/** Names in boehsline.json's enable list that no installed opt-in has. */
const staleNames = () => loadConfig(readUserConfig().config, {}).enable.filter((n) => !optIns().has(n));

function missingText(): string | undefined {
	const missing = loadConfig().enable.filter((n) => !optIns().has(n));
	if (missing.length) return `Enabled but not found: ${missing.join(", ")} (/boehsline disable <name> removes one)`;
}

/** The subcommand, and the rest of the line as one name: a stray word after a name makes it unknown, not ignored. */
function splitArgs(args: string): { sub: string; name: string } {
	const [, sub = "", name = ""] = /^\s*(\S*)\s*([\s\S]*)$/.exec(args) ?? [];
	return { sub, name: name.trim() };
}

/**
 * Suggestions for /boehsline. While pi shows a list, Enter only accepts the
 * suggestion, so text that is already complete gets none and runs on the first
 * Enter. That holds for a name that also starts a longer one (watch, watchers):
 * the list is back at the next letter. Exported for tests.
 */
export function completions(prefix: string): AutocompleteItem[] {
	const { sub, name } = splitArgs(prefix);
	if (/\s/.test(prefix)) {
		if (sub !== "enable" && sub !== "disable") return [];
		const stale = sub === "disable" ? staleNames() : [];
		// Every known name counts, listed or not: `enable watch` with watch already on must not become watchers.
		if (optIns().has(name) || stale.includes(name)) return [];
		return [
			...[...optIns().values()].filter((x) => (sub === "enable" ? !x.on : x.on)),
			...stale.map((n) => ({ name: n, description: "not installed: remove it from boehsline.json" })),
		]
			.filter((x) => x.name.startsWith(name))
			.map((x) => ({ value: `${sub} ${x.name}`, label: x.name, description: x.description }));
	}
	if (sub === "config" || sub === "defaults") return [];
	return ["enable", "disable", "config", "defaults"]
		.filter((s) => s.startsWith(sub))
		.map((s) => ({ value: `${s} `, label: s }));
}

/** /boehsline enable|disable <name>. An unknown name writes nothing and doesn't reload, so its message stays up. */
async function setOptIn(ctx: ExtensionCommandContext, name: string, on: boolean): Promise<void> {
	const { error } = readUserConfig();
	if (error) return ctx.ui.notify(`Not touching a broken config: ${error}`, "error");
	const known = optIns().has(name);
	const stale = staleNames();
	const shown = oneLine(name, 80);
	if (!known && (on || !stale.includes(name))) {
		const near = closestName(name, [...optIns().keys(), ...(on ? [] : stale)]);
		const lines = [`No opt-in extension named "${shown}", so nothing changed.`];
		lines.push(near ? `Did you mean ${near}? /boehsline ${on ? "enable" : "disable"} ${near}` : "/boehsline lists them.");
		if (stale.includes(name)) lines.push(`It is in ${userConfigPath()}; /boehsline disable ${shown} removes it.`);
		return ctx.ui.notify(lines.join("\n"), "warning");
	}
	try {
		setEnabled(name, on);
	} catch (err) {
		return ctx.ui.notify((err as Error).message, "error");
	}
	// Nothing was loaded under that name, so there is nothing to reload.
	if (!known) return ctx.ui.notify(`Removed "${shown}" from ${userConfigPath()}. It isn't an installed opt-in extension.`, "info");
	ctx.ui.notify(`${on ? "Enabled" : "Disabled"} ${name}. Reloading…`, "info");
	await ctx.reload();
}

function statusText(pi?: ExtensionAPI): string {
	const lines: string[] = [];
	const known = [...optIns().values()].sort((a, b) => a.name.localeCompare(b.name));
	lines.push("Opt-in extensions:");
	if (known.length === 0) lines.push("  (none installed yet)");
	for (const x of known) lines.push(`  ${x.on ? "●" : "○"} ${x.name.padEnd(18)} ${x.description}`);

	const missing = missingText();
	if (missing) lines.push(`  ${missing}`);

	if (pi) {
		lines.push("", "Bundled packages:");
		for (const p of bundledPackages(pi.getCommands()))
			lines.push(`  ${p.loaded ? "●" : "○"} ${p.dir.padEnd(18)} ${p.name}@${p.version}${p.loaded ? `  ${p.commands.join(" ")}` : ""}`);
	}

	const src = [...sources().keys()];
	lines.push("", `Config: ${userConfigPath()}`);
	lines.push(`Sources: ${src.length ? src.join(", ") : "none"}`);
	const { error } = readUserConfig();
	if (error) lines.push(`⚠ ${error}`);
	lines.push("", "/boehsline enable <name> · disable <name> · config · defaults");
	return lines.join("\n");
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PACKAGES_DIR = join(ROOT, "packages");
const VERSION: string = (() => {
	try {
		return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "?";
	} catch {
		return "?";
	}
})();

export interface BundledPackage {
	dir: string;
	name: string;
	version: string;
	loaded: boolean;
	commands: string[];
}

/** One line of pi.getCommands(): enough to tell which file registered it. */
type CommandSource = { name: string; sourceInfo?: { path?: string } };

/**
 * The git subtrees under packages/, with whether they loaded this session:
 * a package counts as loaded when one of its files registered a slash command
 * (all five register at least one). approval-guardian is the exception: it
 * loads through its opt-in wrapper, so its commands come from that file.
 */
export function bundledPackages(commands: CommandSource[], packagesDir = PACKAGES_DIR): BundledPackage[] {
	let dirs: string[] = [];
	try {
		dirs = readdirSync(packagesDir, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name)
			.sort();
	} catch {
		return [];
	}
	return dirs.map((dir) => {
		let manifest: { name?: string; version?: string } = {};
		try {
			manifest = JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8"));
		} catch {
			// no manifest: the folder name stands in
		}
		const markers = [`/packages/${dir}/`, `/extensions/opt-in/${dir}/`];
		const mine = commands
			.filter((c) => markers.some((m) => (c.sourceInfo?.path ?? "").replaceAll("\\", "/").includes(m)))
			.map((c) => `/${c.name}`);
		return { dir, name: manifest.name ?? dir, version: manifest.version ?? "?", loaded: mine.length > 0, commands: mine };
	});
}

/** The submenu behind the Bundled packages row: a read-only list, any key closes. */
function packagesView(pkgs: BundledPackage[], theme: Theme, done: () => void): Component {
	const width = Math.max(...pkgs.map((p) => p.dir.length), 8);
	return {
		render: (w: number) =>
			[
				theme.fg("accent", "Bundled packages (git subtrees under packages/)"),
				"",
				...pkgs.map((p) => {
					const dot = p.loaded ? theme.fg("success", "●") : theme.fg("dim", "○");
					const note = p.loaded ? theme.fg("muted", p.commands.join(" ")) : theme.fg("dim", "not loaded");
					return `  ${dot} ${p.dir.padEnd(width)}  ${theme.fg("muted", `${p.name}@${p.version}`.padEnd(28))} ${note}`;
				}),
				"",
				theme.fg("dim", "Upstreams and licenses: NOTICE · any key to go back"),
			].map((l) => truncateToWidth(l, w, "…")),
		invalidate: () => {},
		handleInput: () => done(),
	};
}

type MenuResult = { toggles: Map<string, boolean>; action?: "defaults" | "config" };

/** Rows for the menu: opt-ins first, then the two actions. Exported for tests. */
export function menuItems(pendingKeybindings: number, pkgs: BundledPackage[] = []): SettingItem[] {
	const known = [...optIns().values()].sort((a, b) => a.name.localeCompare(b.name));
	const width = Math.max("Default keybindings".length, ...known.map((x) => x.name.length));
	const loaded = pkgs.filter((p) => p.loaded).length;
	return [
		...known.map((x) => ({
			id: `opt:${x.name}`,
			label: x.name.padEnd(width),
			description: x.description,
			currentValue: x.on ? "on" : "off",
			values: ["on", "off"],
		})),
		{
			id: "defaults",
			label: "Default keybindings".padEnd(width),
			description: "Show Boehsline's keybindings as a diff against yours, then merge after you confirm",
			currentValue: pendingKeybindings ? `${pendingKeybindings} to add` : "applied",
		},
		{
			id: "packages",
			label: "Bundled packages".padEnd(width),
			description: pkgs.map((p) => `${p.dir} ${p.version}`).join(" · "),
			currentValue: `${loaded} of ${pkgs.length} loaded`,
		},
		{
			id: "config",
			label: "Merged config".padEnd(width),
			description: "Show the merged config and where each layer comes from",
			currentValue: "show",
		},
	];
}

function pendingKeybindings(): number {
	try {
		return planDefaults(readFlat(keybindingsPath()), readFlat(fileURLToPath(DEFAULT_KEYBINDINGS))).add.length;
	} catch {
		return 0;
	}
}

async function menu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const pkgs = bundledPackages(pi.getCommands());
	const result = await ctx.ui.custom<MenuResult>((tui, theme, _keybindings, done) => {
		const toggles = new Map<string, boolean>();
		const items = menuItems(pendingKeybindings(), pkgs);
		const packagesRow = items.find((i) => i.id === "packages");
		if (packagesRow) packagesRow.submenu = (_value, close) => packagesView(pkgs, theme, () => close());
		const listTheme: SettingsListTheme = {
			label: (text, selected) => (selected ? theme.fg("accent", text) : text),
			value: (text, selected) =>
				selected ? theme.fg("accent", text) : theme.fg(text === "off" ? "dim" : text === "on" ? "success" : "muted", text),
			description: (text) => theme.fg("dim", text),
			cursor: theme.fg("accent", "→ "),
			hint: (text) => theme.fg("dim", text),
		};
		const onChange = (id: string, value: string) => {
			const name = id.slice("opt:".length);
			const on = value === "on";
			// Toggling back to where it started is no change at all.
			if (optIns().get(name)?.on === on) toggles.delete(name);
			else toggles.set(name, on);
		};
		const list = new SettingsList(items, Math.min(items.length, 15), listTheme, onChange, () => done({ toggles }));
		// SettingsList keeps its cursor private (as footer.ts reads it too); search is off, so the index is ours.
		const selectedId = () => items[(list as unknown as { selectedIndex?: number }).selectedIndex ?? -1]?.id;
		const header = () => [
			theme.fg("accent", "Boehsline"),
			theme.fg("dim", "j/k select · Enter toggle or run · Esc close (saves toggles, then reloads)"),
			"",
		];
		const footer = (): string[] => {
			const src = [...sources().keys()];
			const lines = ["", theme.fg("dim", `Boehsline ${VERSION} · Config: ${userConfigPath()} · Sources: ${src.length ? src.join(", ") : "none"}`)];
			const { error } = readUserConfig();
			if (error) lines.push(theme.fg("warning", `⚠ ${error}`));
			const missing = missingText();
			if (missing) lines.push(theme.fg("warning", missing));
			if (toggles.size) lines.push(theme.fg("warning", `● ${toggles.size} change${toggles.size === 1 ? "" : "s"}: saved and reloaded when you close`));
			return lines;
		};
		return {
			// SettingsList's own hint says Esc cancels; here Esc saves, and the header says so.
			render: (width: number) =>
				[...header(), ...list.render(width).filter((l) => !l.includes("Esc to cancel")), ...footer()].map((l) =>
					truncateToWidth(l, width, "…"),
				),
			invalidate: () => list.invalidate(),
			handleInput: (data: string) => {
				const id = selectedId();
				const activate = matchesKey(data, Key.enter) || data === " ";
				if (activate && (id === "defaults" || id === "config")) return done({ toggles, action: id });
				if (data === "j") list.handleInput("\x1b[B");
				else if (data === "k") list.handleInput("\x1b[A");
				else list.handleInput(data);
				tui.requestRender();
			},
			handleMouse: (event) => list.handleMouse({ ...event, y: event.y - header().length }),
		};
	});
	if (!result) return;
	if (result.toggles.size) {
		try {
			for (const [name, on] of result.toggles) setEnabled(name, on);
		} catch (err) {
			return ctx.ui.notify((err as Error).message, "error");
		}
		const summary = [...result.toggles].map(([n, on]) => `${on ? "+" : "-"}${n}`).join(" ");
		// A pending action still runs; it reloads too, or the reload happens here.
		if (result.action === "defaults") {
			ctx.ui.notify(`Saved ${summary}.`, "info");
			return applyDefaults(ctx, false, true);
		}
		if (result.action === "config") ctx.ui.notify(configText(), "info");
		ctx.ui.notify(`Saved ${summary}. Reloading…`, "info");
		return ctx.reload();
	}
	if (result.action === "defaults") return applyDefaults(ctx, false);
	if (result.action === "config") return ctx.ui.notify(configText(), "info");
}

function configText(): string {
	const { config: user, error } = readUserConfig();
	const parts = [`Merged:\n${JSON.stringify(loadConfig(), null, 2)}`];
	for (const [name, config] of sources()) parts.push(`Source ${name}:\n${JSON.stringify(config, null, 2)}`);
	parts.push(`User file (${userConfigPath()}):\n${error ? `⚠ ${error}` : JSON.stringify(user, null, 2)}`);
	return parts.join("\n\n");
}

export default function boehsline(pi: ExtensionAPI): void {
	// A boehsline.json that doesn't parse turns every opt-in off, so say so
	// where it shows, not only in /boehsline.
	pi.on("session_start", (_e, ctx) => {
		if (!ctx.hasUI) return;
		const { error } = readUserConfig();
		if (error) ctx.ui.notify(`Boehsline config not read, so opt-ins are off: ${error}`, "warning");
	});

	// Once per session, while stash or prompt-history still fight pi for a key.
	pi.on("session_start", (_e, ctx) => {
		if (!ctx.hasUI) return;
		let user: ReturnType<typeof readFlat>;
		try {
			user = readFlat(keybindingsPath());
		} catch {
			return;
		}
		const open = unresolvedConflicts(user);
		if (!open.length) return;
		const keys = open.map((c) => `${c.key} (${c.by})`).join(" and ");
		ctx.ui.notify(`Boehsline uses ${keys}, which pi also binds. /boehsline defaults moves pi's to Alt.`, "info");
	});

	pi.registerCommand("boehsline", {
		description: "Boehsline: a menu to toggle opt-in extensions, apply default keybindings, show config",
		getArgumentCompletions: completions,
		handler: async (args, ctx) => {
			const { sub, name } = splitArgs(args ?? "");
			if (!sub) return ctx.hasUI ? menu(pi, ctx) : ctx.ui.notify(statusText(pi), "info");
			if (sub === "config") return ctx.ui.notify(configText(), "info");
			if (sub === "defaults") return applyDefaults(ctx, name === "--force");
			if (sub === "enable" || sub === "disable") {
				if (!name) return ctx.ui.notify(`Usage: /boehsline ${sub} <name>`, "warning");
				return setOptIn(ctx, name, sub === "enable");
			}
			ctx.ui.notify(`Unknown subcommand "${sub}".\n\n${statusText(pi)}`, "warning");
		},
	});
}
