import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ownerName } from "../../../lib/owner-name.ts";

// Botsun contract/icons/limits.json. The host validates the original document, not a re-encoding.
const LIMITS = { bytes: 16384, layers: 32, commands: 400, points: 4000, variables: 8, expression: 240 };

function prompt(description: string): string {
	return `Draw a session icon for ${ownerName()}: ${description}
Call draw_icon with json (a UTF-8 JSON string, max ${LIMITS.bytes} bytes). Fix validation errors at the returned path and retry. Success means preview only, not publication.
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

export function draftAnswer(drafts: Drafts | undefined, { req, ok, slug, error, path }: Record<string, unknown>): boolean {
	const finish = typeof req === "string" && drafts?.get(req);
	if (!finish) return false;
	if (ok === true && typeof slug === "string" && /^[a-z][a-z0-9]{0,31}$/.test(slug)) finish({ ok, slug });
	else if (ok === false && typeof error === "string" && error && (path === undefined || typeof path === "string")) {
		finish(path === undefined ? { ok, error } : { ok, error, path });
	} else return false;
	return true;
}

export function registerIconDraw(pi: ExtensionAPI, request: (json: string) => Promise<DraftAnswer> | undefined): void {
	pi.registerCommand("icon-new", {
		description: "Draft a session icon: /icon-new <description>",
		async handler(args, ctx) {
			const description = args.trim();
			if (!description) return ctx.ui.notify("Usage: /icon-new <description>", "warning");
			pi.sendUserMessage(prompt(description), { deliverAs: "followUp", expandPromptTemplates: false });
		},
	});
	pi.registerTool({
		name: "draw_icon",
		label: "Draw icon",
		description: "Send a session icon JSON document to Botsun for preview, not publication.",
		parameters: Type.Object({ json: Type.String() }, { additionalProperties: false }),
		async execute(_id, { json }) {
			const answer = await request(json) ?? { ok: false, error: "Botsun not connected" };
			return { content: [{ type: "text", text: JSON.stringify(answer) }], details: answer };
		},
	});
}
