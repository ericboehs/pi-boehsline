import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ownerName } from "../../../lib/owner-name.ts";

// Botsun contract/icons/limits.json. The host validates the original document, not a re-encoding.
const legacy = { bytes: 16384, layers: 32, commands: 400, points: 4000, variables: 8, expression: 240 };
const modern = { ...legacy, bytes: 65536, commands: 2000, points: 8000 };

function prompt(task: string, enabled: boolean): string {
	const LIMITS = enabled ? modern : legacy;
	return `${task}
Call draw_icon with json (a UTF-8 JSON string, max ${LIMITS.bytes} bytes).${enabled ? " Use 4-decimal coordinates and add detail only when the theme calls for it." : ""} Fix validation errors at the returned path and retry. Success means preview only, not publication.
Example: {"format":1,"name":"dot","label":"Dot","layers":[{"id":"orb","shape":{"circle":[0.5,0.5,0.3]},"fill":"body","move":{"dy":"0.04*energy*sin(2)"}}]}
Format 1 or 1.1; name [a-z][a-z0-9]{0,31}, label 1-40 printable characters. Optional loop 1-12 seconds, anchor [x,y], root move. No unknown or duplicate keys.
1-${LIMITS.layers} layers back to front: unique id [A-Za-z][A-Za-z0-9_]{0,31}, shape, fill; optional opacity 0-1, anchor, follows (another id), detail boolean, move.
Shape: one key circle:[x,y,r], ellipse:[x,y,w,h,radians], eyes:[x,y,scale] or d:absolute path string starting M, explicit M L Q C Z only. Unit square y down, bounds -0.25 to 1.25, max ${LIMITS.commands} commands/layer, ${LIMITS.points} points total. Fill: body, eyes, ink, glint, {"shade":-0.2} (-1 to 1) or {"accent":"#RRGGBB"}.
Move keys dx dy angle sx sy hue light opacity take expression strings (${LIMITS.expression} chars, depth 16), optional vars object (${LIMITS.variables} expressions in declaration order). Use arithmetic, energy, phase, pi, sin/cos/saw/swing(n[,shift]), bump(n,at,width), integer n 0-64, flicker([shift]), mix(idle,busy), min/max, abs, exp, spin, clamp(x,lo,hi). 1.1 adds top-level vars and about (400 chars), tanh, pow, round, floor, sinr, cosr, step and if(c,a,b).`;
}

type DraftAnswer = { ok: true; slug: string } | { ok: false; error: string; path?: string };
export type Drafts = Map<string, (answer: DraftAnswer) => void>;

export function draw(drafts: Drafts, send: (req: string) => boolean): Promise<DraftAnswer> {
	return new Promise((resolve) => {
		const req = randomUUID();
		const finish = (answer: DraftAnswer) => {
			clearTimeout(timer);
			drafts.delete(req);
			resolve(answer);
		};
		const timer = setTimeout(() => finish({ ok: false, error: "No draft response from Botsun" }), 15_000);
		drafts.set(req, finish);
		if (!send(req)) finish({ ok: false, error: "Botsun disconnected or draft line too large" });
	});
}

export function failDrafts(drafts?: Drafts): void {
	if (drafts) for (const finish of drafts.values()) finish({ ok: false, error: "Botsun disconnected" });
}

const clean = (text: string, limit: number) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, limit);

export function draftAnswer(drafts: Drafts | undefined, { req, ok, slug, error, path }: Record<string, unknown>): boolean {
	const finish = typeof req === "string" && drafts?.get(req);
	if (!finish) return false;
	if (ok === true && typeof slug === "string" && /^[a-z][a-z0-9]{0,31}$/.test(slug)) finish({ ok, slug });
	else if (ok === false && typeof error === "string" && error && (path === undefined || typeof path === "string")) {
		finish({ ok, error: clean(error, 200) || "Botsun refused the icon", ...(path === undefined ? {} : { path: clean(path, 120) }) });
	} else return false;
	return true;
}

type Row = Record<string, unknown>;
type IconGroup = { id: string; name: string; created_at: string };
type Catalog = {
	sets: IconGroup[];
	members: { slug: string; label: string; set_id: string; palette: string[]; motion: string }[];
	drafts: { slug: string }[];
	overrides: { kind: string; key: string }[];
};
type OpAnswer = { ok: true; id?: string } | { ok: false; error: string; path?: string };
const ops = ["create", "rename", "move", "delete", "hide_builtin"];

function validOp(fields: Row): boolean {
	const { op, slug, id } = fields;
	const required = op === "create" ? ["name"] : op === "rename" ? ["id", "name"]
		: op === "move" ? ["slug", "target_set"] : op === "hide_builtin" ? ["key"]
		: op === "delete" && !(slug && id) ? [id ? "id" : "slug"] : [];
	const allowed = ["op", ...required];
	if (op === "move" && Number.isSafeInteger(fields.position)) allowed.push("position");
	if (op === "create" && typeof fields.theme === "string") allowed.push("theme");
	return required.length > 0 && required.every((k) => typeof fields[k] === "string" && fields[k].trim())
		&& Object.keys(fields).every((k) => allowed.includes(k));
}

export class IconSets {
	enabled = false;
	catalog?: Catalog;
	private held?: Catalog;
	private pending = new Map<string, (answer: OpAnswer) => void>();
	changed?: (enabled: boolean) => void;

	enable(value: boolean) {
		if (this.enabled === value) return;
		this.enabled = value;
		if (!value) {
			this.catalog = this.held = undefined;
			this.cancel();
		}
		this.changed?.(value);
	}

	cancel() {
		for (const finish of this.pending.values()) finish({ ok: false, error: "Botsun disconnected" });
	}

	page(m: Row): boolean {
		if (!this.enabled) return false;
		if (m.first === true) this.held = { sets: [], members: [], drafts: [], overrides: [] };
		if (!this.held) return false;
		const keys = ["sets", "members", "drafts", "overrides"] as const;
		if (typeof m.first !== "boolean" || typeof m.last !== "boolean" || keys.some((k) => {
			const rows = m[k];
			return !Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r) || r.origin === "private"
				|| (k === "sets" && (typeof r.id !== "string" || typeof r.name !== "string" || (r.created_at != null && typeof r.created_at !== "string")))
				|| (k === "overrides" && (typeof r.kind !== "string" || typeof r.key !== "string"))
				|| (k === "drafts" && typeof r.slug !== "string")
				|| (k === "members" && (typeof r.slug !== "string" || typeof r.label !== "string" || typeof r.set_id !== "string"
					|| !Array.isArray(r.palette) || r.palette.some((v: unknown) => typeof v !== "string") || typeof r.motion !== "string")));
		})) {
			this.held = undefined;
			return false;
		}
		const held = this.held;
		if (keys.reduce((n, key) => n + held[key].length + (m[key] as Row[]).length, 0) > 5000) {
			this.held = undefined;
			return false;
		}
		for (const key of keys) (this.held[key] as Row[]).push(...m[key] as Row[]);
		if (m.last) {
			this.catalog = this.held;
			this.held = undefined;
		}
		return true;
	}

	request(fields: Row, send: (data: Row) => boolean): Promise<OpAnswer> {
		if (!this.enabled || !validOp(fields)) return Promise.resolve({ ok: false, error: "Unavailable or invalid icon operation" });
		return new Promise((resolve) => {
			const req = randomUUID();
			const finish = (answer: OpAnswer) => {
				clearTimeout(timer);
				this.pending.delete(req);
				if (answer.ok && answer.id && fields.op === "create" && typeof fields.name === "string") {
					const catalog = this.catalog ??= { sets: [], members: [], drafts: [], overrides: [] };
					if (!catalog.sets.some((s) => s.id === answer.id)) {
						catalog.sets.push({ id: answer.id, name: fields.name, created_at: new Date().toISOString() });
					}
				}
				resolve(answer);
			};
			const timer = setTimeout(() => finish({ ok: false, error: "No icon operation response from Botsun" }), 15_000);
			this.pending.set(req, finish);
			if (!send({ req, ...fields })) finish({ ok: false, error: "Botsun disconnected or icon operation too large" });
		});
	}

	answer({ req, ok, id, error, path }: Row): boolean {
		const finish = typeof req === "string" && this.pending.get(req);
		if (!finish) return false;
		if (ok === true && (id === undefined || typeof id === "string")) finish(id ? { ok, id } : { ok });
		else if (ok === false && typeof error === "string") finish({
			ok, error: clean(error, 200) || "Botsun refused the operation",
			...(typeof path === "string" ? { path: clean(path, 120) } : {}),
		});
		else return false;
		return true;
	}
}

type Tag = { set?: string; of?: number; target_set?: string; replaces?: string };
type Args = { json: string; set?: string; replaces?: string };
const unavailable = { ok: false as const, error: "Icon sets unavailable on this host" };
const result = (details: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(details) }], details });

function style(catalog: Catalog | undefined, id: string) {
	const rows = catalog?.members.filter((m) => m.set_id === id) ?? [];
	return { palette: [...new Set(rows.flatMap((m) => m.palette))], motion: [...new Set(rows.map((m) => m.motion))], members: rows.slice(0, 2) };
}

function describe(c: Catalog) {
	return [
		...c.sets.map((s) => `${s.name} (${s.id}): ${c.members.filter((m) => m.set_id === s.id).map((m) => `${m.label} (${m.slug})`).join(", ") || "empty"}`),
		`Drafts: ${c.drafts.map((d) => d.slug).join(", ") || "none"}`,
		`Hidden: ${c.overrides.filter((o) => o.kind.startsWith("hide_")).map((o) => o.key).join(", ") || "none"}`,
	].join("\n").replace(/[\p{Cc}\p{Cf}]/gu, (x) => x === "\n" ? x : "");
}

function parseAdd(c: Catalog, input: string) {
	const words = input.trim().split(/\s+/);
	let choices = c.sets.slice().sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "")).slice(0, 1);
	const first = words[0] ?? "";
	const id = c.sets.find((s) => s.id === first);
	if (id) { choices = [id]; words.shift(); }
	else if (first && !/^[+-]?\d+$/.test(first)) {
		const lower = words.join(" ").toLowerCase();
		const names = c.sets.map((s) => ({ ...s, name: s.name.trim().replace(/\s+/g, " ") }));
		const exact = names.filter((s) => (lower + " ").startsWith(s.name.toLowerCase() + " "));
		const length = exact.reduce((max, s) => Math.max(max, s.name.length), 0);
		const matches = length ? exact.filter((s) => s.name.length === length)
			: [...first].length < 3 ? [] : names.filter((s) => s.name.toLowerCase().startsWith(first.toLowerCase()));
		if (matches[0]) {
			choices = matches;
			words.splice(0, length ? matches[0].name.split(/\s+/).length : 1);
		}
	}
	const n = /^[+-]?\d+$/.test(words[0] ?? "") ? Math.max(1, Math.min(12, Number(words.shift()))) : 1;
	return { choices, n, idea: words.join(" ") };
}

export function registerIconDraw(pi: ExtensionAPI, icons: IconSets, write: (fields: Row) => boolean, request: (json: string, tag: Tag) => Promise<DraftAnswer> | undefined): () => void {
	let activeSet: Tag | undefined;
	const creating = new Map<string, Promise<OpAnswer>>();
	const clearSet = () => { activeSet = undefined; creating.clear(); };
	const operation = (fields: Row) => icons.request(fields, write);
	const send = (task: string) => pi.sendUserMessage(prompt(task, icons.enabled), { deliverAs: "followUp", expandPromptTemplates: false });
	pi.on("agent_end", clearSet);
	pi.on("session_shutdown", clearSet);
	pi.registerCommand("icon-set", {
		description: "Draft related session icons: /icon-set <theme> [n] (default 4, 2-12 with icon sets, otherwise 2-6)",
		async handler(args, ctx) {
			const input = args.trim();
			if (!input) return ctx.ui.notify("Usage: /icon-set <theme> [n]", "warning");
			const count = /\s+([+-]?\d+)$/.exec(input);
			const theme = count ? input.slice(0, count.index) : input;
			const n = count ? Math.max(2, Math.min(icons.enabled ? 12 : 6, Number(count[1]))) : 4;
			clearSet();
			activeSet = { set: randomUUID().replaceAll("-", ""), of: n };
			const task = `Draw ${n} related icons for ${theme}: shared palette and accents, the same stroke and motion style, distinct name and label for each. Call draw_icon once per icon; redrawing a name replaces it.`;
			pi.sendUserMessage(`${prompt(task + (icons.enabled ? " Choose a new set name from the theme and pass it as set on every draw_icon." : ""), icons.enabled)}\nStop if draw_icon says "too many draft requests". Botsun alerts once when the set is done or after a long pause.`, { deliverAs: "followUp", expandPromptTemplates: false });
		},
	});
	pi.registerCommand("icon-new", {
		description: "Draft a session icon: /icon-new <description>",
		async handler(args, ctx) {
			const description = args.trim();
			if (!description) return ctx.ui.notify("Usage: /icon-new <description>", "warning");
			clearSet();
			send(`Draw a session icon for ${ownerName()}: ${description}`);
		},
	});
	function registerDraw() {
		pi.registerTool({
			name: "draw_icon", label: "Draw icon",
			description: "Send a session icon JSON document to Botsun for preview, not publication." + (icons.enabled ? " Set is an existing ID or a name (case-insensitive; created if missing). For redraws, replaces is a custom slug (keep its name) or built-in key like retro.slime. Check list_icon_sets for style first." : ""),
			parameters: icons.enabled
				? Type.Object({ json: Type.String(), set: Type.Optional(Type.String()), replaces: Type.Optional(Type.String()) }, { additionalProperties: false })
				: Type.Object({ json: Type.String() }, { additionalProperties: false }),
			async execute(_id, { json, set, replaces }: Args) {
				if (!icons.enabled && (set || replaces)) return result(unavailable);
				const limit = icons.enabled ? modern.bytes : legacy.bytes;
				if (Buffer.byteLength(json) > limit) return result({ ok: false, error: `Icon JSON must be at most ${limit} bytes` });
				const tag = { ...activeSet };
				const c = icons.catalog;
				if (replaces) {
					tag.replaces = replaces;
					const member = c?.members.find((m) => m.slug === replaces);
					if (member) tag.target_set = member.set_id;
				}
				if (set) {
					const key = set.trim().toLowerCase();
					const existing = c?.sets.find((s) => s.id === set) ?? c?.sets.find((s) => s.name.trim().toLowerCase() === key);
					if (existing) tag.target_set = existing.id;
					else {
						const pending = creating.get(key) ?? operation({ op: "create", name: set });
						creating.set(key, pending);
						const answer = await pending;
						if (!answer.ok || !answer.id) {
							if (creating.get(key) === pending) creating.delete(key);
							return result(answer.ok ? { ok: false, error: "Missing new set ID" } : answer);
						}
						if (!icons.enabled || creating.get(key) !== pending) {
							return result({ ok: false, id: answer.id, note: "Set created, but the drawing context changed. Draft not sent." });
						}
						tag.target_set = answer.id;
					}
				}
				const answer = await request(json, tag) ?? { ok: false, error: "Botsun not connected" };
				return result(tag.target_set ? { ...answer, style: style(c, tag.target_set) } : answer);
			},
		});
	}
	registerDraw();
	icons.changed = (enabled) => {
		clearSet();
		registerDraw();
		const exposure = enabled ? "direct" : "hidden";
		pi.registerTool({
			name: "list_icon_sets", label: "Icon sets", exposure,
			description: "List icon sets, members with palette and motion, pending drafts and built-in overrides.",
			parameters: Type.Object({}, { additionalProperties: false }), async execute() { return result(icons.catalog ?? unavailable); },
		});
		const text = Type.Optional(Type.String());
		pi.registerTool({
			name: "icon_set_op", label: "Organize icon sets", exposure,
			description: "create(name, theme?), rename(id, name), move(slug, target_set, position?), delete(id or slug; trash only), hide_builtin(key).",
			parameters: Type.Object({ op: Type.Union(ops.map((op) => Type.Literal(op))), id: text, name: text, theme: text, slug: text, target_set: text, position: Type.Optional(Type.Integer()), key: text }, { additionalProperties: false }),
			async execute(_id, fields) { return result(await operation(fields)); },
		});
		if (!enabled) return;
		pi.registerCommand("icon-sets", {
			description: "List icon sets, drafts and hidden built-ins",
			async handler(_, ctx) {
				const c = icons.catalog;
				ctx.ui.notify(c ? describe(c) : unavailable.error, c ? "info" : "warning");
			},
		});
		pi.registerCommand("icon-add", {
			description: "Add icons: /icon-add [set] [n] [idea] (newest set, 1-12)",
			async handler(args, ctx) {
				const c = icons.catalog;
				if (!c?.sets.length) return ctx.ui.notify("No available icon sets. Try /icon-set first.", "warning");
				const { choices, n, idea } = parseAdd(c, args);
				const labels = choices.map((s) => `${s.name} (${s.id})`.replace(/[\p{Cc}\p{Cf}]/gu, ""));
				const pick = choices.length === 1 ? labels[0] : await ctx.ui.select("Choose an icon set", labels);
				if (!pick || !icons.enabled) return;
				const target = choices[labels.indexOf(pick)];
				if (!target) return;
				clearSet();
				activeSet = { set: randomUUID().replaceAll("-", ""), of: n, target_set: target.id };
				send(`Draw ${n} new icons for ${target.name}: ${idea}. Call draw_icon once per distinct name, set ID ${target.id}. Match this style: ${JSON.stringify(style(c, target.id))}`);
			},
		});
	};
	return clearSet;
}
