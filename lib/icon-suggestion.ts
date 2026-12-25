/**
 * The look and color auto-session-name picks for a new session, on its way to botsun-owner
 * (extensions/opt-in/botsun-owner), which is the one that can set a session's icon on Botsun.
 *
 * Two halves, both filled by botsun-owner and both empty unless it is loaded and talking to
 * Botsun: what Botsun offers (the icon catalog it sent down the connection, with what each look
 * draws when the host sends that too), and who takes a suggestion. auto-session-name asks for the
 * catalog and hands back one suggestion. With no live catalog it picks from Botsun's export on
 * this Mac instead (lib/botsun-icons.ts localCatalog) and the footer draws the pick
 * (extensions/session-icon); botsun-owner, when loaded, holds it until Botsun can take it.
 *
 * One registry per process, like lib/footer-snapshot.ts: the extensions share this module.
 */

export interface LookChoice {
	/** The look's saved name: a shape ("heart") or a set and a name ("hyrule.fairy"). */
	id: string;
	/** What it draws, in a few words, when the host sent that ("a tiny winged fairy"). */
	about?: string;
}

/** What a session could be dressed in: Botsun's looks and the colors they come in. */
export interface NamingCatalog {
	looks: LookChoice[];
	colors: string[];
}

/** A look (and, when the model gave one, a color) for a session: Botsun's to apply, if nothing is saved. */
export interface IconSuggestion {
	look: string;
	color?: string;
	/** The session it was picked for: botsun-owner holds it until Botsun can take it, and drops it on a switch. */
	sessionId?: string;
}

const KEY = "__boehslineIconSuggestion";

/**
 * A look the user chose (an offline /icon, or a /auto-name run by hand): unlike a suggestion it
 * replaces what Botsun has saved. A null look is automatic. botsun-owner holds it until Botsun
 * can take it.
 */
export interface IconPick {
	look: string | null;
	color?: string;
	sessionId?: string;
}

/** A choice /icon made: automatic, or a look with (or without) a color. */
export type IconChoice = { kind: "clear" } | { kind: "set"; look: string; color?: string };

/** What became of a choice: saved as this, kept for later (held), or refused. */
export interface IconAnswer {
	ok: boolean;
	/** Not sent yet: Botsun is away, or the session's file isn't written. */
	held?: "offline" | "file";
	look?: string | null;
	color?: string | null;
	error?: string;
}

/** What /icon needs to know of a session Botsun's core holds. */
export interface IconHostState {
	connected: boolean;
	/** A choice or suggestion is on its way to Botsun. */
	waiting: boolean;
	catalog: { shapes: string[]; sets: Record<string, string[]>; colors: string[] } | null;
	/** The custom looks of Botsun's icon_sets pages. */
	members: { slug: string; label: string }[];
	look: { look: string | null; color: string | null } | null;
}

/** Botsun's core, for session-icon's /icon (the botsun-adapter puts it here while core has the session). */
export interface IconHost {
	/** Null when core doesn't hold this session. */
	state(sessionId: string): IconHostState | null;
	choose(sessionId: string, choice: IconChoice): Promise<IconAnswer>;
}

interface Store {
	/** The adapter's: Botsun's core, while it holds the session. */
	host?: IconHost;
	/** botsun-owner's: the catalog as of now, or null when it has none to offer. */
	catalog?: () => NamingCatalog | null;
	/** botsun-owner's: take one suggestion (it sends it as an icon line); false when it can't now. */
	sink?: (suggestion: IconSuggestion) => boolean | void;
	/** botsun-owner's: take one pick (held, then sent as a plain icon line); false when it can't now. */
	pick?: (pick: IconPick) => boolean | void;
	/** Everyone who filled a slot and hasn't left, oldest first: the adapter's core sits over botsun-owner. */
	filled?: { [K in Slot]?: NonNullable<Store[K]>[] };
}
type Slot = "catalog" | "sink" | "pick";

function store(): Store {
	const g = globalThis as unknown as { [KEY]?: Store };
	g[KEY] ??= {};
	return g[KEY];
}

/** Fills a slot. The returned function leaves it, and gives it back to who had it before, if still there. */
function fill<K extends Slot>(slot: K, value: NonNullable<Store[K]>): () => void {
	const s = store();
	const filled: { [P in K]?: NonNullable<Store[P]>[] } = (s.filled ??= {});
	const all = (filled[slot] ??= []);
	all.push(value);
	s[slot] = value;
	return () => {
		const at = all.lastIndexOf(value);
		if (at >= 0) all.splice(at, 1);
		if (s[slot] !== value) return;
		const before = all.at(-1);
		if (before) s[slot] = before;
		else delete s[slot];
	};
}

/** botsun-owner says where the catalog comes from; the returned function takes this one back, and null
 * takes back everyone's. */
export function provideIconCatalog(read: (() => NamingCatalog | null) | null): () => void {
	if (read) return fill("catalog", read);
	store().filled?.catalog?.splice(0);
	delete store().catalog;
	return () => {};
}

/** The adapter offers Botsun's core to /icon; the returned function takes this one back. */
export function provideIconHost(host: IconHost): () => void {
	store().host = host;
	return () => {
		if (store().host === host) delete store().host;
	};
}

/** Botsun's core for this session, or undefined: botsun-owner has it, or nothing does. */
export function iconHost(sessionId: string | undefined): { host: IconHost; state: IconHostState } | undefined {
	const host = store().host;
	if (!host || !sessionId) return undefined;
	try {
		const state = host.state(sessionId);
		return state ? { host, state } : undefined;
	} catch {
		return undefined;
	}
}

/** The catalog now, or null when Botsun isn't connected or hasn't sent one. */
export function namingCatalog(): NamingCatalog | null {
	try {
		return store().catalog?.() ?? null;
	} catch {
		return null;
	}
}

/** botsun-owner takes suggestions; the returned function unregisters it. */
export function onIconSuggestion(take: (suggestion: IconSuggestion) => boolean | void): () => void {
	return fill("sink", take);
}

/**
 * Hand a suggestion over. False when nothing takes it: no botsun-owner, or one that can't take it
 * now (its own /icon is in flight, or it is another session's). The caller keeps its look then.
 */
export function suggestIcon(suggestion: IconSuggestion): boolean {
	const sink = store().sink;
	if (!sink) return false;
	try {
		return sink(suggestion) !== false;
	} catch {
		return false;
	}
}

/** botsun-owner takes picks; the returned function unregisters it. */
export function onIconPick(take: (pick: IconPick) => boolean | void): () => void {
	return fill("pick", take);
}

/**
 * Hand a pick over for Botsun. False when nothing takes it: no botsun-owner, or one that can't take
 * it now (its own /icon is in flight, or it is another session's). The caller keeps its look then.
 */
export function sendIconPick(pick: IconPick): boolean {
	const take = store().pick;
	if (!take) return false;
	try {
		return take(pick) !== false;
	} catch {
		return false;
	}
}

/**
 * A suggestion checked against the catalog, or null: a look it doesn't offer, or a color it
 * doesn't have, is dropped rather than sent (Botsun would refuse the whole line). With no color,
 * the session keeps whatever color it draws now.
 */
export function validSuggestion(raw: { look?: unknown; color?: unknown }, catalog: NamingCatalog | null): IconSuggestion | null {
	if (!catalog || typeof raw.look !== "string") return null;
	const look = raw.look.trim().toLowerCase();
	if (!catalog.looks.some((l) => l.id === look)) return null;
	if (raw.color === undefined || raw.color === null || raw.color === "") return { look };
	if (typeof raw.color !== "string") return null;
	const color = raw.color.trim().toLowerCase();
	return catalog.colors.includes(color) ? { look, color } : { look };
}
