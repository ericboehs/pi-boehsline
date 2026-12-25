/**
 * session-icon: this session's look (Botsun's icon: a shape or character, in a color), drawn just
 * left of the session name in the footer, with or without Botsun.
 *
 * Where the look comes from, newest word wins:
 *   - auto-session-name's pick (pi event "session-icon:suggest"), taken only while the session
 *     has no look: a suggestion never covers one. With Botsun away it picks from Botsun's export
 *     on this Mac (lib/botsun-icons.ts localCatalog).
 *   - a look the user set ("session-icon:set"): an /icon made with Botsun away, or /auto-name run
 *     by hand. It replaces whatever the session had. botsun-owner holds such a pick itself and says
 *     so (held: true), which counts as offered, so a refusal's own look isn't sent back as it.
 *   - botsun-owner's "botsun:icon" ({look, color, strip?}): what Botsun says is saved, a /icon pick,
 *     or a suggestion Botsun took. Botsun's word wins, with one exception: a look picked here that
 *     Botsun has never had (picked offline, then pi restarted) is offered to it again when it says
 *     "automatic", rather than lost; a look the user set that Botsun hasn't taken yet is offered
 *     to it whenever it says otherwise. Each is offered once a run: a refusal stands.
 *
 * With Botsun's core instead of botsun-owner (extensions/botsun-adapter), the same events come from
 * core, plus "botsun:icon-unsaved": Botsun has nothing saved for this session, so a look of its own
 * goes over then, once a run.
 *
 * "session-icon:query" ({reply}) answers the look drawn now, for /icon's picker.
 *
 * /icon: botsun-owner's when it's enabled (it sets the look on Botsun too). Without it, this one:
 * the same picker and arguments. While Botsun's core holds the session the choice goes there and
 * reads as botsun-owner's does; that is looked up each time, as core can come up late. With neither,
 * it is from Botsun's icon export on this Mac, kept in the session.
 *
 * The look is kept in the session (a custom entry, never sent to the model), so a resumed session
 * shows it again without Botsun. It's drawn with Kitty graphics placeholders (Ghostty, Kitty,
 * WezTerm; tmux too), 2 cells wide, from the strip Botsun's host drew of it (custom looks have only
 * that one), else from Botsun's export: moving while the agent works, else blinking like the phone's
 * avatar. Elsewhere, or with no strip yet, it's a dot in the look's color. PI_SESSION_ICON=0 turns
 * the drawing off (the look is still kept).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { frameFor, hostFrames, iconsDir, kittyBlinking, kittyDelete, kittyLoop, localCatalog, placeholderRow, takeStrip, terminalDrawsIcons, type Frames, type HostStrip } from "../../lib/botsun-icons.ts";
import { enabled } from "../../lib/config.ts";
// /icon's parsing and picker, shared with botsun-owner's /icon so the two read the same.
import { catalogOfLooks, ICON_NO_CATALOG, iconCompletions, iconSaid, looksOf, parseIconArgs, withCustom, type IconCatalog } from "../../lib/icon-catalog.ts";
import { pickIcon } from "../../lib/icon-picker.ts";
import { iconHost, sendIconPick, suggestIcon, type IconAnswer, type IconChoice, type IconHostState } from "../../lib/icon-suggestion.ts";

export const ENTRY_TYPE = "session-icon";
export const SUGGEST_EVENT = "session-icon:suggest";
export const SET_EVENT = "session-icon:set";
export const QUERY_EVENT = "session-icon:query";
const BOTSUN_ICON_EVENT = "botsun:icon";
const BOTSUN_QUERY_EVENT = "botsun:icon-query";
const BOTSUN_UNSAVED_EVENT = "botsun:icon-unsaved";
const BADGE_EVENT = "footer:name-badge";

const LOOK_ID = /^[a-z0-9_-]{1,40}(\.[a-z0-9_-]{1,40})?$/;
const COLOR_ID = /^[a-z]{1,20}$/;

/** Botsun's palette as the phone fills it (botsun-owner/color.ts BOTSUN_COLORS), for the dot. */
const COLOR_HEX: Readonly<Record<string, string>> = {
	blue: "#3b82ff", indigo: "#6366ff", purple: "#a35bff", pink: "#ff5cad", red: "#ff4d4f", orange: "#ff8c1a",
	yellow: "#ffd400", green: "#34d058", mint: "#3de8b5", teal: "#12b5b0", cyan: "#2ec5ff", brown: "#b5794a", gray: "#8e8e9a",
};

export interface Look {
	look: string | null;
	color: string | null;
	/** Who said it: auto-session-name's suggestion or the user's pick (neither on Botsun yet), or Botsun. */
	source?: "auto" | "pick" | "botsun";
}

/** A look as an event or an entry carries it, checked; null for anything else. */
export function takeLook(raw: unknown): Look | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as { look?: unknown; color?: unknown };
	const look = r.look === null || r.look === undefined ? null : typeof r.look === "string" && LOOK_ID.test(r.look) ? r.look : undefined;
	if (look === undefined) return null;
	const color = typeof r.color === "string" && COLOR_ID.test(r.color) ? r.color : null;
	const source = (raw as { source?: unknown }).source;
	const out: Look = { look, color: look ? color : null };
	if (source === "auto" || source === "pick" || source === "botsun") out.source = source;
	return out;
}

/** The picture a look event names, checked. */
function stripOf(data: unknown): HostStrip | undefined {
	const raw = (data as { strip?: { path?: unknown; frameMs?: unknown } } | null)?.strip;
	return raw ? takeStrip({ path: raw.path, frame_ms: raw.frameMs }) : undefined;
}

/** The look this branch last kept, or null when it never had one. */
export function lookFromBranch(branch: unknown[]): Look | null {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i] as { type?: string; customType?: string; data?: unknown } | undefined;
		if (e?.type === "custom" && e.customType === ENTRY_TYPE) return takeLook(e.data);
	}
	return null;
}

/** The dot drawn where a picture can't be: the look's color in truecolor, or plain. */
export function dotBadge(color: string | null): string {
	const hex = color ? COLOR_HEX[color] : undefined;
	if (!hex) return "●";
	const n = Number.parseInt(hex.slice(1), 16);
	return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m●\x1b[39m`;
}

/** Said when there's nothing to pick from: no Botsun export on this Mac. */
export const NO_EXPORT = "/icon needs Botsun's icon export (~/.local/share/botsun/icons)";

/** Botsun's icon export as a catalog /icon reads, or null with none. */
export function exportCatalog(): IconCatalog | null {
	const local = localCatalog();
	return local ? catalogOfLooks(local.looks.map((l) => l.id), local.colors) : null;
}

/** Whether botsun-owner registers /icon in this pi (enabled, and not a subagent's child). */
export function botsunOwnsIcon(): boolean {
	if (process.env.PI_SUBAGENT_CHILD === "1") return false;
	try { return enabled("botsun-owner"); } catch { return false; }
}

/** The catalog core has, with its custom looks and their labels. */
const catalogOf = (state: IconHostState): IconCatalog | null => state.catalog && withCustom(state.catalog, state.members);

const BADGE_COLS = 2;
const BADGE_PX = 64;

export default function (pi: ExtensionAPI) {
	let current: Look | null = null;
	let sessionId: string | undefined;
	let hasUI = false;
	let drawable: boolean | undefined; // terminalDrawsIcons(), asked once (it may ask tmux)
	let strip: HostStrip | undefined; // the picture Botsun drew of the current look
	let shown: { frames: Frames; idle: number; busy?: number } | undefined; // the images sent
	let working = false;
	let stopped = false;
	let drawSeq = 0;
	// Looks offered to Botsun this run ("look/color/source"): each once, so a refusal stands.
	const offered = new Set<string>();
	// What a choice core took replaced, for a refusal when Botsun has nothing saved to put back.
	let own: Look | null = null;
	let held = false;

	const write = (s: string) => {
		try { process.stdout.write(s); } catch {}
	};
	const badge = (text: string) => {
		try { pi.events?.emit?.(BADGE_EVENT, { text }); } catch {}
	};
	const dropImages = (old: typeof shown) => {
		if (old) write(kittyDelete(old.idle));
		if (old?.busy !== undefined) write(kittyDelete(old.busy));
		if (old === shown) shown = undefined;
	};
	const newId = () => 0x100000 + Math.floor(Math.random() * 0xeffff);

	/** The badge for what the agent is doing; its busy loop is sent the first time it works. */
	const place = () => {
		if (!shown) return;
		const { frames } = shown;
		if (working && frames.busy.length && shown.busy === undefined) {
			shown.busy = newId();
			write(kittyLoop(shown.busy, frames.w, frames.h, frames.busy.map((f) => [f, frames.busyMs]), BADGE_COLS, 1));
		}
		badge(placeholderRow(working && shown.busy !== undefined ? shown.busy : shown.idle, 0, BADGE_COLS));
	};

	async function draw(): Promise<void> {
		const seq = ++drawSeq;
		if (!hasUI || process.env.PI_SESSION_ICON === "0") return;
		const look = current?.look;
		if (!look) {
			dropImages(shown);
			badge("");
			return;
		}
		const color = current?.color ?? null;
		drawable ??= terminalDrawsIcons();
		let frames = drawable && strip ? await hostFrames(strip, BADGE_PX) : null;
		if (drawable && !frames && color) frames = await frameFor(iconsDir(), look, color, BADGE_PX, true);
		if (seq !== drawSeq) return; // a newer look got here first
		const old = shown;
		if (!frames) {
			dropImages(old);
			badge(dotBadge(color));
			return;
		}
		shown = { frames, idle: newId() };
		write(kittyBlinking(shown.idle, frames.w, frames.h, frames.z, frames.blinks, BADGE_COLS, 1, 3000 + Math.random() * 3000));
		place();
		dropImages(old);
	}

	/** Take a look (and Botsun's picture of it) as the session's: kept in the session when it changed, then drawn. */
	function set(next: Look, picture?: HostStrip): void {
		const redrawn = strip?.path !== picture?.path;
		strip = picture;
		if (current?.look === next.look && current?.color === next.color && current?.source === next.source) {
			if (redrawn) void draw();
			return;
		}
		const had = current;
		current = next;
		// A first word of "automatic" for a session that never had a look is nothing to keep.
		if (had || next.look) {
			try { pi.appendEntry(ENTRY_TYPE, next); } catch {}
		}
		void draw();
	}

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		hasUI = !!ctx.hasUI;
		try { sessionId = ctx.sessionManager.getSessionId?.() || undefined; } catch { sessionId = undefined; }
		try { current = lookFromBranch(ctx.sessionManager.getBranch?.() ?? []); } catch { current = null; }
		offered.clear();
		stopped = held = false;
		own = null;
		strip = undefined;
		working = false;
		// After a /reload Botsun has nothing new to say: botsun-owner still holds the picture it named.
		try { pi.events?.emit?.(BOTSUN_QUERY_EVENT, { sessionId, reply: (v: unknown) => {
			const held = takeLook(v);
			if (held?.look && held.look === current?.look && held.color === current.color) strip = stripOf(v);
		} }); } catch {}
		void draw();
	});

	pi.on("agent_start", () => {
		working = true;
		place();
	});
	pi.on("agent_end", () => {
		working = false;
		place();
	});

	pi.events.on(SUGGEST_EVENT, (data: unknown) => {
		const look = takeLook(data);
		if (!look?.look) return;
		const sid = (data as { sessionId?: unknown }).sessionId;
		if (typeof sid === "string" && sessionId && sid !== sessionId) return;
		if (current?.look) return; // a suggestion never covers a look
		set({ ...look, source: "auto" });
	});

	pi.events.on(BOTSUN_ICON_EVENT, (data: unknown) => {
		const look = takeLook(data);
		if (!look) return;
		const outcome = (data as { outcome?: unknown }).outcome;
		if (outcome === "saved" || outcome === "refused") held = false;
		if (outcome === "refused" && !look.look && own?.look) {
			set(own);
			return;
		}
		if (outcome === "saved") own = null;
		const same = current?.look === look.look && (!look.look || current?.color === look.color);
		const key = current ? `${current.look}/${current.color}/${current.source}` : "";
		// A look of its own that Botsun doesn't have yet goes over once (a refusal stands), and only if
		// botsun-owner takes it: one that can't now (its own /icon in flight, another session) leaves
		// Botsun's word to be drawn below.
		if (!same && current && current.source !== "botsun" && !offered.has(key)) {
			const offer = { look: current.look, ...(current.color ? { color: current.color } : {}), ...(sessionId ? { sessionId } : {}) };
			if (current.source === "pick") {
				// The user's own, not on Botsun yet: it replaces what Botsun has.
				offered.add(key);
				if (sendIconPick(offer)) return;
			} else if (current.look && !look.look) {
				// Botsun has nothing saved, and never had this suggestion: offer it (botsun-owner sends
				// it only while nothing is saved). It stays drawn here meanwhile.
				offered.add(key);
				if (suggestIcon({ ...offer, look: current.look })) return;
			}
		}
		set({ ...look, source: "botsun" }, look.look ? stripOf(data) : undefined);
	});

	pi.events.on(BOTSUN_UNSAVED_EVENT, () => {
		if (!current?.look || current.source === "botsun" || !sessionId) return;
		const key = `${current.look}/${current.color}/${current.source}`;
		if (offered.has(key)) return;
		offered.add(key);
		if (!held) own = current;
		const offer = { look: current.look, ...(current.color ? { color: current.color } : {}), sessionId };
		if (current.source === "pick") sendIconPick(offer);
		else suggestIcon(offer);
	});

	pi.events.on(SET_EVENT, (data: unknown) => {
		const look = takeLook(data);
		if (!look) return;
		const sid = (data as { sessionId?: unknown }).sessionId;
		if (typeof sid === "string" && sessionId && sid !== sessionId) return;
		const key = `${look.look}/${look.color}/pick`;
		// botsun-owner holds an offline /icon's pick itself (it sent this), so it is offered already:
		// a refusal puts back its own look, and that must not send this same pick again. A pick it
		// doesn't hold is offered once Botsun says otherwise.
		if ((data as { held?: unknown }).held === true) offered.add(key);
		else offered.delete(key);
		if (!held) own = current;
		set({ ...look, source: "pick" });
	});

	pi.events.on(QUERY_EVENT, (data: unknown) => {
		const reply = (data as { reply?: unknown } | undefined)?.reply;
		if (typeof reply !== "function") return;
		try { reply(current ? { look: current.look, color: current.color } : null); } catch {}
	});

	/** /icon through Botsun's core. False when core let go of the session before it was asked. */
	async function choose(ctx: ExtensionContext, choice: IconChoice): Promise<boolean> {
		const asked = sessionId;
		const core = iconHost(asked);
		if (!core || !asked) return false;
		const color = choice.kind === "set" ? choice.color ?? null : null;
		const look = choice.kind === "set" ? choice.look : null;
		const had = current;
		if (!held) own = had;
		const waited = held;
		held = true;
		let answer: IconAnswer;
		try { answer = await core.host.choose(asked, choice); } catch { answer = { ok: false, error: "couldn't change the icon: try again" }; }
		if (stopped || sessionId !== asked) return true;
		held = !!answer.held || (held && waited);
		if (!answer.ok) ctx.ui.notify(answer.error ?? "Botsun refused the icon", "error");
		else if (answer.held === "offline") {
			const kept = look ? color ?? had?.color ?? null : null;
			offered.add(`${look}/${kept}/pick`); // core holds it: a refusal's own look must not send it again
			set({ look, color: kept, source: "pick" });
			ctx.ui.notify(`${iconSaid(look, kept)} (Botsun gets it when it's back)`, "info");
		} else if (answer.held) ctx.ui.notify(`${iconSaid(look, color)} (Botsun saves it after your first message)`, "info");
		else ctx.ui.notify(iconSaid(answer.look, answer.color), "info");
		return true;
	}

	if (!botsunOwnsIcon()) {
		pi.registerCommand("icon", {
			description: "Set this session's icon (from Botsun's icon export)",
			getArgumentCompletions: (prefix) => {
				const state = iconHost(sessionId)?.state;
				const known = state && catalogOf(state);
				return iconCompletions(prefix, known || state?.connected ? known ?? null : exportCatalog());
			},
			handler: async (args, ctx) => {
				const asked = sessionId;
				const core = iconHost(asked)?.state;
				if (core?.waiting) {
					ctx.ui.notify("an icon change is already on its way", "info");
					return;
				}
				const parsed = parseIconArgs(args);
				if (parsed.kind === "bad") {
					ctx.ui.notify(parsed.error, "error");
					return;
				}
				if (core?.connected) {
					const request = parsed.kind === "pick" ? await pickIcon(ctx, catalogOf(core), core.look ?? undefined) : parsed;
					if (!request || stopped || sessionId !== asked) return;
					if (!(await choose(ctx, request))) ctx.ui.notify("Botsun let go of this session: run /icon again", "info");
					return;
				}
				const catalog = (core && catalogOf(core)) ?? exportCatalog();
				if (!catalog) {
					ctx.ui.notify(core ? ICON_NO_CATALOG : NO_EXPORT, "error");
					return;
				}
				const now = current ? { look: current.look, color: current.color } : undefined;
				const request = parsed.kind === "pick" ? await pickIcon(ctx, catalog, now) : parsed;
				if (!request || stopped || sessionId !== asked) return;
				if (request.kind === "set" && !looksOf(catalog).includes(request.look)) {
					ctx.ui.notify("unknown look", "error");
					return;
				}
				if (request.kind === "set" && request.color && !catalog.colors.includes(request.color)) {
					ctx.ui.notify("unknown color", "error");
					return;
				}
				// Core may have come up while the picker was open: it takes the choice then.
				if (await choose(ctx, request)) return;
				if (request.kind === "clear") {
					set({ look: null, color: null, source: "pick" });
					ctx.ui.notify("icon: none", "info");
					return;
				}
				// Keep color: the session's, else the picker's own default (gray, else the first).
				const color = request.color ?? now?.color ?? (catalog.colors.includes("gray") ? "gray" : catalog.colors[0]!);
				set({ look: request.look, color, source: "pick" });
				ctx.ui.notify(`icon: ${request.look}, ${color}`, "info");
			},
		});
	}

	pi.on("session_shutdown", () => {
		stopped = true;
		drawSeq++;
		dropImages(shown);
		badge("");
	});
}
