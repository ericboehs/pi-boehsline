/**
 * Remote prompts: questions a tool is asking in the TUI that another extension may answer from
 * elsewhere (botsun-owner, from Eric's phone). The asking tool offers its questions and races the
 * TUI against `answered`; whichever comes first wins, and the tool closes the other.
 *
 * The registry lives on globalThis, so it survives /reload swapping in new extension instances
 * (an open question from before a reload is gone with its tool call anyway).
 */
import { createHash, randomBytes } from "node:crypto";
import { validScope } from "./signing-v2.ts";
import { UNSAFE_CHARS } from "./text.ts";

export interface RemoteQuestion {
	question: string;
	options: { label: string; description?: string }[];
	multiSelect?: boolean;
}

export type PromptKind = "approval" | "confirm" | "select" | "input";

/** One answer per question: 0-based option picks and/or free text ("Type something"). */
export interface RemoteAnswer {
	picks: number[];
	text?: string;
}

export interface RemotePrompt {
	id: string;
	kind?: PromptKind;
	body?: string;
	destructive?: number;
	questions: RemoteQuestion[];
	/**
	 * Guards a secret (op-broker's 1Password approval): only a device-signed screen tap or the
	 * keyboard may answer it, never a spoken yes on a call. botsun-owner takes only a v2- (or v3-) signed
	 * answer for it (canonicalAnswerV2 binds the card's text; v1 doesn't), even from a device
	 * that hasn't ratcheted to v2.
	 */
	sensitive: boolean;
	/** Delivers an answer; returns an error, or null once taken. */
	answer(answers: RemoteAnswer[]): string | null;
	/**
	 * Cancels the question as Esc at the keyboard would (Eric's Cancel on the phone); returns an
	 * error, or null once taken. Only on a prompt offered `cancellable`: a tool that doesn't race
	 * `cancelled` would be left waiting on its TUI dialog.
	 */
	cancel?(): string | null;
}

interface Broker {
	prompts: Map<string, RemotePrompt>;
	listeners: Set<() => void>;
}

const KEY = Symbol.for("boehsline.remote-prompts.v1");
const TEXT_MAX = 2000;

function broker(): Broker {
	const g = globalThis as unknown as { [KEY]?: Broker };
	g[KEY] ??= { prompts: new Map(), listeners: new Set() };
	return g[KEY];
}

function changed(): void {
	for (const fn of broker().listeners) {
		try {
			fn();
		} catch {}
	}
}

/** The questions open right now, oldest first. */
export function openPrompts(): RemotePrompt[] {
	return [...broker().prompts.values()];
}

/** Called whenever a prompt opens or closes. Returns the unsubscribe. */
export function onPromptsChange(fn: () => void): () => void {
	broker().listeners.add(fn);
	return () => broker().listeners.delete(fn);
}

/** Why these answers don't fit these questions, or null. */
export function invalidAnswer(questions: RemoteQuestion[], answers: unknown): string | null {
	if (!Array.isArray(answers) || answers.length !== questions.length) return "one answer per question";
	for (let i = 0; i < questions.length; i++) {
		const a = answers[i] as RemoteAnswer;
		const q = questions[i]!;
		if (!a || !Array.isArray(a.picks)) return "bad answer";
		if (a.text !== undefined && (typeof a.text !== "string" || a.text.length > TEXT_MAX)) return "bad text";
		const picks = a.picks;
		if (!picks.every((p) => Number.isInteger(p) && p >= 0 && p < q.options.length)) return "a pick isn't one of the options";
		if (new Set(picks).size !== picks.length) return "a pick is repeated";
		if (!q.multiSelect && picks.length + (a.text?.trim() ? 1 : 0) > 1) return "one answer for a single-choice question";
		if (picks.length === 0 && !a.text?.trim()) return "every question needs an answer";
	}
	return null;
}

const sha256hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * What a signature covers: the prompt id, then per question "q<i> <picks,comma> <sha256(text)>".
 * Botsun and the phone build the same text.
 */
export function canonicalAnswer(id: string, answers: RemoteAnswer[]): string {
	return [id, ...answers.map((a, i) => `q${i} ${a.picks.join(",")} ${sha256hex(a.text ?? "")}`)].join("\n");
}

export const ANSWER_V2_MAGIC = "botsun-answer-v2";
export const BODY_MAX = 1000;
const EDGES = /^[\u0000\t\n\u000B\u000C\r ]+|[\u0000\t\n\u000B\u000C\r ]+$/g;
const SPACES = /[\t\n\u000B\u000C\r ]+/g;
export function cleanBody(text: string, oneLine = false): string {
	const stripped = oneLine ? text.replace(UNSAFE_CHARS, " ").replace(SPACES, " ") : text.replace(UNSAFE_CHARS, "");
	const kept = stripped.replace(EDGES, "");
	const chars = [...kept];
	if (chars.length <= BODY_MAX) return kept;
	return `${chars.slice(0, BODY_MAX - 1).join("").replace(EDGES, "")}…`;
}

/**
 * What a v2 signature covers (botsun-sign-v2's payload for an answer): the prompt id, then per
 * question i, in order, the question as this prompt asked it, its options, and the answer:
 *
 *   botsun-answer-v2
 *   <ask_id>
 *   q<i> <sha(question)> <0|1 multiSelect>
 *   o<i>.<j> <sha(label)> <sha(description or "")>
 *   a<i> <picks comma-joined> <sha(text or "")>
 *
 * Built from the prompt's OWN questions and body: a yes can't carry over to a reworded question.
 * Throws on an id that isn't a valid scope, a count mismatch, or a non-integer pick.
 */
export function canonicalAnswerV2(
	id: string,
	questions: RemoteQuestion[],
	answers: RemoteAnswer[],
	dialog?: { kind?: string; body?: string },
): string {
	if (!validScope(id)) throw new Error(`bad ask id: ${JSON.stringify(id)}`);
	if (!Array.isArray(answers) || answers.length !== questions.length) throw new Error("one answer per question");
	const lines = [ANSWER_V2_MAGIC, id];
	if (dialog?.body) lines.push(`d ${dialog.kind ?? ""} ${sha256hex(dialog.body)}`);
	questions.forEach((q, i) => {
		lines.push(`q${i} ${sha256hex(String(q.question ?? ""))} ${q.multiSelect ? 1 : 0}`);
		(q.options ?? []).forEach((o, j) => {
			lines.push(`o${i}.${j} ${sha256hex(String(o.label ?? ""))} ${sha256hex(String(o.description ?? ""))}`);
		});
		const a = answers[i];
		const picks = a?.picks ?? [];
		if (!Array.isArray(picks) || !picks.every((p) => Number.isInteger(p))) throw new Error("bad picks");
		if (a?.text !== undefined && a.text !== null && typeof a.text !== "string") throw new Error("bad text");
		lines.push(`a${i} ${picks.join(",")} ${sha256hex(a?.text ?? "")}`);
	});
	return lines.join("\n");
}

export interface OfferOptions {
	/** See RemotePrompt.sensitive. op-broker passes true for its approval card. */
	sensitive?: boolean;
	kind?: PromptKind;
	body?: string;
	destructive?: number;
	/**
	 * The phone may cancel it (RemotePrompt.cancel): `cancelled` then resolves, and the tool
	 * closes its dialog and returns what Esc returns. The ask tool passes true.
	 */
	cancellable?: boolean;
}

/**
 * Offers questions for a remote answer. `answered` resolves once one is taken, `cancelled` once
 * the phone cancels it (only when offered `cancellable`; otherwise it never resolves); dispose
 * when done.
 */
export function offerPrompt(
	questions: RemoteQuestion[],
	opts: OfferOptions = {},
): { id: string; answered: Promise<RemoteAnswer[]>; cancelled: Promise<void>; dispose(): void } {
	const id = randomBytes(9).toString("base64url");
	const asked = questions.map((q) => ({
		...q,
		question: cleanBody(String(q.question ?? ""), true),
		options: (q.options ?? []).map((o) => ({
			label: cleanBody(String(o.label ?? ""), true),
			...(o.description === undefined ? {} : { description: cleanBody(String(o.description), true) }),
		})),
	}));
	let resolve!: (a: RemoteAnswer[]) => void;
	const answered = new Promise<RemoteAnswer[]>((r) => {
		resolve = r;
	});
	let resolveCancel!: () => void;
	const cancelled = new Promise<void>((r) => {
		resolveCancel = r;
	});
	const b = broker();
	const destructive = opts.destructive;
	b.prompts.set(id, {
		id,
		questions: asked,
		...(opts.kind ? { kind: opts.kind } : {}),
		...(cleanBody(opts.body ?? "") ? { body: cleanBody(opts.body ?? "") } : {}),
		...(destructive !== undefined && Number.isInteger(destructive) && destructive >= 0 && destructive < (asked[0]?.options.length ?? 0)
			? { destructive }
			: {}),
		sensitive: opts.sensitive === true,
		...(opts.cancellable === true
			? {
					cancel() {
						if (!b.prompts.has(id)) return "that question was already answered";
						b.prompts.delete(id);
						changed();
						resolveCancel();
						return null;
					},
				}
			: {}),
		answer(answers) {
			if (!b.prompts.has(id)) return "that question was already answered";
			const bad = invalidAnswer(asked, answers);
			if (bad) return bad;
			b.prompts.delete(id);
			changed();
			resolve(answers.map((a) => ({ picks: [...a.picks], ...(a.text?.trim() ? { text: a.text } : {}) })));
			return null;
		},
	});
	changed();
	return {
		id,
		answered,
		cancelled,
		dispose() {
			if (b.prompts.delete(id)) changed();
		},
	};
}
