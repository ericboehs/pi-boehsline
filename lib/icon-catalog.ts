// /icon: set this session's icon on Botsun's Home. The looks and colors are whatever Botsun
// sent (the phone's shapes, character sets and palette). Nothing here hard-codes them: a
// Botsun that adds a set is the one /icon offers.
//
// Pure (no sockets, no pi): botsun-owner's /icon and session-icon's (the one without Botsun) both
// read it, with the picker in lib/icon-picker.ts.

/** Said when this pi has no live connection to Botsun. Exact: the command and its test share it. */
export const ICON_DISCONNECTED = "/icon needs Botsun";

/**
 * pi event a footer avatar listens on: `{ look, color }` (null look: automatic, so ask Botsun's
 * saved look again), sent the moment /icon is picked (before Botsun answers), and again when
 * Botsun's answer or icons line says otherwise.
 */
export const ICON_EVENT = "botsun:icon";

export interface IconCatalog {
	shapes: string[];
	sets: Record<string, string[]>;
	colors: string[];
	/** What a custom look is called, by its id ("custom.earl": "Earl"). */
	labels?: Record<string, string>;
}

export type IconArgs =
	| { kind: "pick" }
	| { kind: "clear" }
	| { kind: "set"; look: string; color?: string }
	| { kind: "bad"; error: string };

export interface IconReply {
	ok: boolean;
	look?: string | null;
	color?: string | null;
	error?: string;
	unset?: boolean;
	cleared?: boolean;
}

const LOOK = /^[a-z0-9]+(?:\.[a-z0-9]+)?$/;
const COLOR = /^[a-z]+$/;
/** A shape or set name as Botsun sends one. A hyphen or an underscore keeps the whole catalog. */
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** /icon's arguments. auto and off clear. A look with no color keeps the saved color. */
export function parseIconArgs(args: string): IconArgs {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return { kind: "pick" };
	const look = parts[0]!.toLowerCase();
	if (look === "auto" || look === "off") {
		if (parts.length > 1) return { kind: "bad", error: "/icon auto takes no color" };
		return { kind: "clear" };
	}
	if (parts.length > 2) return { kind: "bad", error: "usage: /icon [look] [color]" };
	if (!LOOK.test(look)) return { kind: "bad", error: "unknown look" };
	const color = parts[1]?.toLowerCase();
	if (color !== undefined && !COLOR.test(color)) return { kind: "bad", error: "unknown color" };
	return color === undefined ? { kind: "set", look } : { kind: "set", look, color };
}

/** The line's fields, apart from its id. A clear sends no look. A missing color keeps it. */
export function iconLineFields(req: { kind: "clear" } | { kind: "set"; look: string; color?: string }): Record<string, unknown> {
	if (req.kind === "clear") return { clear: true };
	return req.color === undefined ? { look: req.look } : { look: req.look, color: req.color };
}

/** Said when /icon has neither Botsun nor its icon export to pick from. */
export const ICON_NO_CATALOG = "/icon needs Botsun or its icon export (~/.local/share/botsun/icons)";

/** What /icon says it set. */
export function iconSaid(look: string | null | undefined, color: string | null | undefined): string {
	return look ? (color ? `icon: ${look}, ${color}` : `icon: ${look}`) : "icon: automatic";
}

/** Looks as ids ("heart", "hyrule.fairy") back into a catalog's shapes and sets; null with none. */
export function catalogOfLooks(ids: string[], colors: string[]): IconCatalog | null {
	const shapes: string[] = [];
	const sets: Record<string, string[]> = {};
	for (const id of ids) {
		const dot = id.indexOf(".");
		if (dot < 0) shapes.push(id);
		else (sets[id.slice(0, dot)] ??= []).push(id.slice(dot + 1));
	}
	return shapes.length || Object.keys(sets).length ? { shapes, sets, colors: [...colors] } : null;
}

/** Shapes, then each set's "<set>.<name>", in the order Botsun sent. */
export function looksOf(catalog: IconCatalog): string[] {
	const out = [...catalog.shapes];
	for (const [set, names] of Object.entries(catalog.sets)) {
		for (const name of names) out.push(`${set}.${name}`);
	}
	return out;
}

const CUSTOM = "custom";
const SLUG = /^[a-z][a-z0-9]{0,31}$/;
const LABEL_BAD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** The catalog with the custom looks and labels its icon_sets pages hold: a line has room for only some. */
export function withCustom(catalog: IconCatalog, members: { slug: string; label: string }[] | undefined): IconCatalog {
	const slugs = new Set(catalog.sets[CUSTOM] ?? []);
	const labels: Record<string, string> = Object.create(null);
	for (const { slug, label } of members ?? []) {
		if (!SLUG.test(slug)) continue;
		slugs.add(slug);
		const clean = label.replace(LABEL_BAD, "").trim();
		if (clean) labels[`${CUSTOM}.${slug}`] = clean;
	}
	return slugs.size ? { ...catalog, sets: { ...catalog.sets, [CUSTOM]: [...slugs] }, labels } : catalog;
}

/** Everything but the custom looks: what a session may be dressed in without being asked. */
export function withoutCustom(catalog: IconCatalog): IconCatalog {
	const { [CUSTOM]: _custom, ...sets } = catalog.sets;
	return { ...catalog, sets };
}

/** What the picker calls a look: a custom one's label, else its id. The label has the id after it when it's
 * another's too, or reads as another look with its id does, so no two looks are ever called the same. */
export function labelOf(catalog: IconCatalog, look: string): string {
	const label = catalog.labels?.[look];
	if (!label) return look;
	const taken = label === "automatic" || Object.entries(catalog.labels!).some(([id, other]) => id !== look && (other === label || label === `${other} (${id})`)) || looksOf(catalog).includes(label);
	return taken ? `${label} (${look})` : label;
}

export function iconCompletions(prefix: string, catalog: IconCatalog | null): { value: string; label: string; description?: string }[] {
	const typed = prefix.trimStart();
	const looks = catalog ? looksOf(catalog) : [];
	const shapes = new Set(catalog?.shapes ?? []);
	const custom = (v: string) => v.startsWith(`${CUSTOM}.`);
	const called = (v: string) => (catalog ? labelOf(catalog, v) : v);
	// Still on the first token (no space yet): looks, plus auto and off, which need no catalog.
	if (!typed.includes(" ")) {
		const token = typed.toLowerCase();
		const starts = (v: string) => v.startsWith(token) || (custom(v) && (v.slice(CUSTOM.length + 1).startsWith(token) || called(v).toLowerCase().startsWith(token)));
		const items = [...looks, "auto", "off"].filter(starts);
		return items.map((value) => ({
			value,
			label: called(value),
			description: value === "auto" || value === "off" ? "clear the icon" : shapes.has(value) ? "shape" : custom(value) ? value : "character",
		}));
	}
	const parts = typed.split(/\s+/);
	const look = (parts[0] ?? "").toLowerCase();
	if (look === "auto" || look === "off" || !catalog || !looks.includes(look)) return [];
	const colorPrefix = typed.endsWith(" ") ? "" : (parts[1] ?? "").toLowerCase();
	return catalog.colors.filter((c) => c.startsWith(colorPrefix)).map((color) => ({
		value: `${look} ${color}`,
		label: color,
		description: color,
	}));
}

function names(value: unknown, max: number): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > max) return null;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !NAME.test(item) || item.length > 40) return null;
		out.push(item);
	}
	return out;
}

/** Botsun's icons line, or null when it isn't one this command can offer. */
export function takeCatalog(msg: Record<string, unknown>): IconCatalog | null {
	const shapes = names(msg.shapes, 40);
	const colors = names(msg.colors, 40);
	const raw = msg.sets;
	if (!shapes || !colors || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const sets: Record<string, string[]> = Object.create(null);
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length === 0 || entries.length > 40) return null;
	for (const [set, list] of entries) {
		if (!NAME.test(set)) return null;
		const parsed = names(list, 80);
		if (!parsed) return null;
		sets[set] = parsed;
	}
	return { shapes, sets, colors };
}

/** A look the catalog offers, or, before Botsun has sent one, one shaped as Botsun's looks are. */
function goodLook(value: string, catalog: IconCatalog | null | undefined): string | null {
	if (catalog) return looksOf(catalog).includes(value) ? value : null;
	return LOOK.test(value) ? value : null;
}

/** A palette color the catalog offered (a Botsun name, before one arrived), or null. */
function goodColor(value: unknown, catalog: IconCatalog | null | undefined): string | null {
	if (typeof value !== "string") return null;
	if (catalog) return catalog.colors.includes(value) ? value : null;
	return COLOR.test(value) ? value : null;
}

/**
 * What an icon or icons line says the session looks like now, checked against the catalog Botsun
 * sent: a look it doesn't offer, or a color it doesn't have, is stored as null (#22 only ever
 * draws what Botsun offers). Null when the line says nothing about the look.
 */
export function lookOf(msg: Record<string, unknown>, catalog?: IconCatalog | null): { look: string | null; color: string | null } | null {
	if (!("look" in msg)) return null;
	const look = typeof msg.look === "string" ? goodLook(msg.look, catalog) : null;
	return { look, color: goodColor(msg.color, catalog) };
}

/** As many looks' words as Botsun's own pages hold together. */
const NOTES_MAX = 400;
/** One look's words, and no more: the line is a page, and a suggestion's prompt stays small. */
const ABOUT_MAX = 80;
/** What a look's words may not carry: control characters, the line and paragraph separators, and
 * the direction marks (a note is one line of a prompt, down the same socket a color comes down). */
const NOTE_BAD = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/**
 * A looks line's page: {look id: what it draws}, for #21's auto-name to give a small model the
 * words to pick one by. Checked whole: a page with one bad name or word is dropped, not half taken.
 */
export function takeLookNotes(msg: Record<string, unknown>): Record<string, string> | null {
	const raw = msg.looks;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length === 0 || entries.length > NOTES_MAX) return null;
	const out: Record<string, string> = Object.create(null);
	for (const [id, about] of entries) {
		if (!LOOK.test(id)) return null;
		if (typeof about !== "string" || about.length === 0 || about.length > ABOUT_MAX) return null;
		if (NOTE_BAD.test(about)) return null;
		out[id] = about;
	}
	return out;
}
