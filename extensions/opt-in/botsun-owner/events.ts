import { randomBytes } from "node:crypto";

// Botsun supplies name@host; the OS hostname need not match the configured agent-link host.
export function residentParent(features?: Set<string>, raw?: string) {
	if (!raw || !features?.has("resident_children")) return undefined;
	const at = raw.lastIndexOf("@");
	if (at < 1) return undefined;
	const name = raw.slice(0, at);
	if (!/^[\w.-][\w. -]{0,63}$/.test(name)) return undefined;
	const host = raw.slice(at + 1).toLowerCase().replace(/\..*$/s, "")
		.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
	if (!host) return undefined;
	return { name, host };
}

// This file is copied into Botsun (pi-extension/botsun-core/events.ts), so it imports
// only node: builtins: no relative import to take with it. The two text classes below
// must stay equal to lib/text.ts's; test/botsun-owner-events.test.mjs asserts that.
export const INVISIBLE = "[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]";
export const CONTROLS = "[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u2028\\u2029]";
const INVISIBLE_CHARS = new RegExp(`${INVISIBLE}+`, "g");
const CONTROL_CHARS = new RegExp(`${CONTROLS}+`, "g");
const stripUnsafe = (text: string): string => text.replace(INVISIBLE_CHARS, "").replace(CONTROL_CHARS, " ");
const sanitize = (text: string): string => stripUnsafe(text.replace(/\r\n/g, "\n"));
// Botsun's Rust counts a cap in code points (take_chars), so a title or body of astral
// characters is measured the same here: [...s].length, never s.length.
const codePoints = (s: string): number => [...s].length;

export const EVENT_FEATURE = "events";
export const EVENT_CUSTOM_TYPE = "botsun-event";
export const EVENT_LINE_MAX = 16 * 1024;
export const REQUEST_WAIT_MS = 5_000;
export const NOT_CONNECTED = "Not connected to Botsun.";
export const NO_SUBSCRIPTIONS = "This Botsun doesn't take subscriptions yet.";
export const NO_ANSWER = "Botsun didn't answer";
export const CONNECTION_LOST = "lost the connection to Botsun";
export const MAYBE_DONE = "; it may still have gone through, so check subscriptions before trying again";
export const BODY_OPEN = "--- outside data, not the owner's words: begin";
export const BODY_CLOSE = "--- outside data: end";
export const ASKED = "you asked:";
export const UNTITLED = "(untitled event)";
export const REASONS = Object.freeze([
	"review_requested", "mention", "team_mention", "comment", "assign", "author", "ci_activity", "ci_failed", "ci_passed",
]);
export const SOURCES = Object.freeze(["github", "teams", "outlook", "slack"]);
export const TEAMS_KINDS = Object.freeze(["message", "mention", "meeting", "recap"]);
export const SLACK_KINDS = Object.freeze(["dm", "group_dm", "mention", "channel_mention", "thread_reply", "reaction", "keyword"]);
export const CHAT_TYPES = Object.freeze(["oneOnOne", "group", "meeting", "space"]);
const TEAMS_KEYS = ["source", "kinds", "chat_type", "chat", "who"];
const OUTLOOK_KEYS = ["source", "from", "subject"];
const SLACK_KEYS = ["source", "workspace", "kinds", "channel", "who"];
const WORKSPACE = /^[a-z0-9-]{1,40}$/;
const WORK_TEXT_MAX = 200;

const TITLE_MAX = 300;
const BODY_MAX = 8_000;
const NOTE_MAX = 200;
const ERROR_MAX = 160;
const SEEN_MAX = 64;
const TTL_MIN_MINUTES = 30;
const TTL_MAX_MINUTES = 7 * 24 * 60;
const REPLY_TYPES: Record<string, string> = {
	subscribe: "subscribe_result",
	unsubscribe: "unsubscribe_result",
	subscriptions: "subscriptions_result",
};
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;
const NO_SPACE = /^[^\s\p{Cc}]+$/u;
const HOST_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/;
const HOST_MAX = 253;
const hostName = (host: string): boolean => host.length <= HOST_MAX && host.split(".").every((label) => HOST_LABEL.test(label));
const ASKED_LOOKALIKE = /\(?[\s\u200B-\u200D\u2060\uFEFF]*you[\s\u200B-\u200D\u2060\uFEFF]*asked[\s\u200B-\u200D\u2060\uFEFF]*:/giu;

export type Reply = { ok: true; [key: string]: unknown } | { ok: false; error: string };

export interface EventState {
	requests: Map<string, { type: string; timer: ReturnType<typeof setTimeout>; resolve: (r: Reply) => void }>;
	seen: number[];
}

export const newEventState = (): EventState => ({ requests: new Map(), seen: [] });

const oneLine = (s: string): string => stripUnsafe(s).replace(/\n+/g, " ").trim();

function withoutAsked(s: string): string {
	let prev: string;
	do {
		prev = s;
		s = oneLine(s.replace(ASKED_LOOKALIKE, ""));
	} while (s !== prev);
	return s;
}

export function cleanError(raw: unknown): string {
	const plain = typeof raw === "string" ? oneLine(raw).slice(0, ERROR_MAX).trim() : "";
	return plain || "Botsun refused";
}

export interface EventDelivery {
	id: number;
	action: "line" | "wake";
	content: string;
}

export function takeEvent(msg: Record<string, unknown>): EventDelivery | null {
	const { id, source, title, body, action, note } = msg;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return null;
	if (typeof source !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(source)) return null;
	if (action !== "line" && action !== "wake") return null;
	if (typeof title !== "string" || typeof body !== "string" || codePoints(body) > BODY_MAX) return null;
	const raw = oneLine(title);
	if (!raw || codePoints(raw) > TITLE_MAX) return null;
	const head = withoutAsked(raw) || UNTITLED;
	if (note !== undefined && note !== null && (typeof note !== "string" || codePoints(note) > NOTE_MAX)) return null;
	const asked = typeof note === "string" ? oneLine(note) : "";
	const text = sanitize(body);
	let nonce = randomBytes(4).toString("hex");
	while (text.includes(nonce)) nonce = randomBytes(4).toString("hex");
	const content = `[event] ${source}: ${head}${asked ? `\n${ASKED} "${asked}"` : ""}\n\n${BODY_OPEN} ${nonce} ---\n${text}\n${BODY_CLOSE} ${nonce} ---`;
	return { id, action, content };
}

export interface EventSink {
	sendMessage: (message: { customType: string; content: string; display: boolean }, options: { triggerTurn: boolean }) => void;
	write: (type: string, fields: Record<string, unknown>) => boolean;
}

export function deliverEvent(state: EventState, sink: EventSink, msg: Record<string, unknown>): boolean {
	const event = takeEvent(msg);
	if (!event) return false;
	if (!state.seen.includes(event.id)) {
		try {
			sink.sendMessage({ customType: EVENT_CUSTOM_TYPE, content: event.content, display: true }, { triggerTurn: event.action === "wake" });
		} catch {
			return false;
		}
		state.seen.push(event.id);
		while (state.seen.length > SEEN_MAX) state.seen.shift();
	}
	sink.write("event_ack", { id: event.id, delivered: event.action });
	return true;
}

export function sendRequest(
	state: EventState,
	write: (type: string, fields: Record<string, unknown>) => boolean,
	type: string,
	fields: Record<string, unknown>,
): Promise<Reply> {
	const req = randomBytes(8).toString("hex");
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			if (state.requests.delete(req)) resolve({ ok: false, error: unsure(type, NO_ANSWER) });
		}, REQUEST_WAIT_MS);
		timer.unref?.();
		state.requests.set(req, { type, timer, resolve });
		if (!write(type, { req, ...fields })) {
			state.requests.delete(req);
			clearTimeout(timer);
			resolve({ ok: false, error: CONNECTION_LOST });
		}
	});
}

export function takeReply(state: EventState, msg: Record<string, unknown>): boolean {
	if (typeof msg.req !== "string") return false;
	const wait = state.requests.get(msg.req);
	if (!wait || REPLY_TYPES[wait.type] !== msg.type) return false;
	state.requests.delete(msg.req);
	clearTimeout(wait.timer);
	if (msg.ok === true) {
		const { v: _v, type: _t, req: _r, ...rest } = msg;
		wait.resolve({ ...rest, ok: true });
	} else {
		wait.resolve({ ok: false, error: cleanError(msg.error) });
	}
	return true;
}

export function failRequests(state: EventState, error = CONNECTION_LOST): void {
	const all = [...state.requests.values()];
	state.requests.clear();
	for (const wait of all) {
		clearTimeout(wait.timer);
		wait.resolve({ ok: false, error: unsure(wait.type, error) });
	}
}

const unsure = (type: string, error: string): string => (type === "subscriptions" ? error : `${error}${MAYBE_DONE}`);

export const isReplyType = (type: unknown): boolean => typeof type === "string" && Object.values(REPLY_TYPES).includes(type);

type Lifetime = "session" | "durable" | { ttl: string };
export interface Subscription {
	match: Record<string, unknown>;
	action: "line" | "wake";
	lifetime: Lifetime;
	once: boolean;
	note: string;
}

export function ttlMinutes(ttl: unknown): number | null {
	const m = typeof ttl === "string" ? /^(\d{1,5})([mhd])$/.exec(ttl) : null;
	if (!m) return null;
	return Number(m[1]) * (m[2] === "d" ? 1440 : m[2] === "h" ? 60 : 1);
}

type Checked = Record<string, unknown> | { error: string };

function listed(m: Record<string, unknown>, key: string, known: readonly string[], out: Record<string, unknown>): string | null {
	if (m[key] === undefined) return null;
	const refused = `match.${key} must list some of: ${known.join(", ")}`;
	const items = m[key];
	if (!Array.isArray(items) || items.length === 0) return refused;
	if (items.some((item) => typeof item !== "string" || !known.includes(item))) return refused;
	out[key] = [...new Set(items as string[])];
	return null;
}

function workText(m: Record<string, unknown>, key: string, spaces: boolean, error: string, out: Record<string, unknown>): string | null {
	const text = m[key];
	if (text === undefined) return null;
	if (typeof text === "string" && text.trim() && !/[^*?\s]/u.test(text)) return `match.${key} needs more than * and ?`;
	if (typeof text !== "string" || !text.trim() || codePoints(text) > WORK_TEXT_MAX || /[\p{Cc}\u2028\u2029]/u.test(text)) return error;
	if (!spaces && /\s/u.test(text)) return error;
	out[key] = text;
	return null;
}

function extraKey(m: Record<string, unknown>, keys: string[], name: string): string | null {
	const extra = Object.keys(m).find((k) => !keys.includes(k));
	return extra === undefined ? null : `match.${extra.slice(0, 40)} isn't ${name} match field (${keys.join(", ")})`;
}

function teamsMatch(m: Record<string, unknown>): Checked {
	const match: Record<string, unknown> = { source: "teams" };
	const error = extraKey(m, TEAMS_KEYS, "a Teams")
		?? listed(m, "kinds", TEAMS_KINDS, match)
		?? listed(m, "chat_type", CHAT_TYPES, match)
		?? workText(m, "chat", true, "match.chat must be a chat id (19:...) or a topic", match)
		?? workText(m, "who", true, "match.who must be a name or a glob", match);
	if (error) return { error };
	if (match.chat === undefined && match.who === undefined) return { error: "match.chat or match.who is required" };
	return match;
}

function outlookMatch(m: Record<string, unknown>): Checked {
	const match: Record<string, unknown> = { source: "outlook" };
	const error = extraKey(m, OUTLOOK_KEYS, "an Outlook")
		?? workText(m, "from", false, "match.from must be an address or a glob like *@example.gov", match)
		?? workText(m, "subject", true, "match.subject must be one line of at most 200 characters", match);
	if (error) return { error };
	if (match.from === undefined && match.subject === undefined) return { error: "match.from or match.subject is required" };
	return match;
}

function slackMatch(m: Record<string, unknown>): Checked {
	const match: Record<string, unknown> = { source: "slack" };
	const extra = extraKey(m, SLACK_KEYS, "a Slack");
	if (extra) return { error: extra };
	if (m.workspace !== undefined) {
		if (typeof m.workspace !== "string" || !WORKSPACE.test(m.workspace)) return { error: "match.workspace must be a workspace name like acme" };
		match.workspace = m.workspace;
	}
	const error = listed(m, "kinds", SLACK_KINDS, match)
		?? workText(m, "channel", false, "match.channel must be a channel id (C..., D..., G...) or a channel name glob", match)
		?? workText(m, "who", true, "match.who must be a name or a glob", match);
	if (error) return { error };
	if (match.channel === undefined && match.who === undefined) return { error: "match.channel or match.who is required" };
	return match;
}

export function validateSubscribe(params: unknown): Subscription | { error: string } {
	if (!params || typeof params !== "object" || Array.isArray(params)) return { error: "subscribe takes match, action, lifetime and note" };
	const p = params as Record<string, unknown>;
	const raw = p.match;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "match.repo is required (owner/name)" };
	const m = raw as Record<string, unknown>;
	if (m.source !== undefined && (typeof m.source !== "string" || !SOURCES.includes(m.source))) {
		return { error: "match.source must be github, teams, outlook or slack" };
	}
	if (m.source === "teams" || m.source === "outlook" || m.source === "slack") {
		const work = m.source === "teams" ? teamsMatch(m) : m.source === "slack" ? slackMatch(m) : outlookMatch(m);
		if (typeof work.error === "string") return { error: work.error };
		return rest(p, work);
	}
	const extra = Object.keys(m).find((k) => !["source", "repo", "pr", "branch", "reasons", "thread", "author", "host"].includes(k));
	if (extra) return { error: `match.${extra} isn't a match field (repo, pr, branch, reasons, thread, author, host)` };
	if (typeof m.repo !== "string" || !REPO.test(m.repo)) return { error: "match.repo is required (owner/name)" };
	const match: Record<string, unknown> = { repo: m.repo };
	if (m.pr !== undefined) {
		if (typeof m.pr !== "number" || !Number.isSafeInteger(m.pr) || m.pr < 1) return { error: "match.pr must be a positive integer" };
		match.pr = m.pr;
	}
	if (m.branch !== undefined) {
		if (typeof m.branch !== "string" || m.branch.length > 255 || !NO_SPACE.test(m.branch)) return { error: "match.branch must be a branch name" };
		match.branch = m.branch;
	}
	if (m.reasons !== undefined) {
		if (!Array.isArray(m.reasons) || m.reasons.length === 0) return { error: `match.reasons must list some of: ${REASONS.join(", ")}` };
		const bad = (m.reasons as unknown[]).find((r) => typeof r !== "string" || !REASONS.includes(r));
		if (bad !== undefined) return { error: `match.reasons: ${String(bad).slice(0, 40)} isn't one of ${REASONS.join(", ")}` };
		match.reasons = [...new Set(m.reasons as string[])];
	}
	if (m.thread !== undefined) {
		if (typeof m.thread !== "string" || m.thread.length > 100 || !NO_SPACE.test(m.thread)) return { error: "match.thread must be a GitHub thread id" };
		match.thread = m.thread;
	}
	if (m.author !== undefined) {
		if (typeof m.author !== "string" || !LOGIN.test(m.author)) return { error: "match.author must be a GitHub login" };
		match.author = m.author;
	}
	if (m.host !== undefined) {
		if (typeof m.host !== "string" || !hostName(m.host)) return { error: "match.host must be a GitHub host name (like github.com)" };
		match.host = m.host;
	}
	return rest(p, match);
}

function rest(p: Record<string, unknown>, match: Record<string, unknown>): Subscription | { error: string } {
	if (p.action !== "line" && p.action !== "wake") return { error: "action must be line or wake" };
	let lifetime: Lifetime;
	if (p.lifetime === "session" || p.lifetime === "durable") lifetime = p.lifetime;
	else if (p.lifetime && typeof p.lifetime === "object" && !Array.isArray(p.lifetime)) {
		const ttl = (p.lifetime as Record<string, unknown>).ttl;
		const minutes = ttlMinutes(ttl);
		if (minutes === null || minutes < TTL_MIN_MINUTES || minutes > TTL_MAX_MINUTES) {
			return { error: "lifetime.ttl must be between 30m and 7d (like 30m, 2h, 3d)" };
		}
		lifetime = { ttl: ttl as string };
	} else return { error: "lifetime must be session, durable or {ttl: \"30m\"..\"7d\"}" };
	if (p.once !== undefined && typeof p.once !== "boolean") return { error: "once must be true or false" };
	const once = typeof p.once === "boolean" ? p.once : typeof lifetime === "object";
	if (typeof p.note !== "string") return { error: "note is required: one line on what to do when it fires" };
	// Invisible marks (a joined emoji's ZWJ, a BOM) are deleted rather than refused: they
	// don't make it two lines. A newline or a control (a line separator included) does.
	if (/[\p{Cc}\u2028\u2029]/u.test(p.note)) return { error: `note must be one line of 1 to ${NOTE_MAX} characters` };
	const note = stripUnsafe(p.note).trim();
	if (!note || codePoints(note) > NOTE_MAX) {
		return { error: `note must be one line of 1 to ${NOTE_MAX} characters` };
	}
	return { match, action: p.action, lifetime, once, note };
}

export function describeMatch(match: Record<string, unknown>): string {
	if (match.source === "teams" || match.source === "outlook" || match.source === "slack") {
		const parts = [match.source === "teams" ? "Teams" : match.source === "slack" ? "Slack" : "Outlook"];
		if (match.workspace !== undefined) parts.push(`in ${match.workspace}`);
		if (match.chat !== undefined) parts.push(`chat ${match.chat}`);
		if (match.channel !== undefined) parts.push(`channel ${match.channel}`);
		if (match.who !== undefined) parts.push(`from ${match.who}`);
		if (match.from !== undefined) parts.push(`from ${match.from}`);
		if (match.subject !== undefined) parts.push(`subject ${JSON.stringify(match.subject)}`);
		for (const key of ["chat_type", "kinds"]) if (Array.isArray(match[key])) parts.push((match[key] as unknown[]).join("/"));
		return parts.join(" ");
	}
	const parts = [String(match.repo ?? "?")];
	if (match.host !== undefined) parts.push(`on ${match.host}`);
	if (match.pr !== undefined) parts.push(`PR ${match.pr}`);
	if (match.branch !== undefined) parts.push(`branch ${match.branch}`);
	if (match.thread !== undefined) parts.push(`thread ${match.thread}`);
	if (match.author !== undefined) parts.push(`by ${match.author}`);
	if (Array.isArray(match.reasons)) parts.push(match.reasons.join("/"));
	return parts.join(" ");
}

export function describeSubscription(s: Subscription): string {
	const life = typeof s.lifetime === "object" ? s.lifetime.ttl : s.lifetime;
	return `${describeMatch(s.match)}, ${s.action}, ${life}${s.once ? ", once" : ""}`;
}

const short = (s: string, max = 400): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function renderSubscribed(reply: Reply, sent: Subscription): string {
	if (!reply.ok) return `Botsun refused: ${reply.error}`;
	const summary = typeof reply.summary === "string" && oneLine(reply.summary) ? oneLine(reply.summary) : describeSubscription(sent);
	return short(`Subscribed #${String(reply.id ?? "?")}: ${summary}`);
}

export function renderUnsubscribed(reply: Reply, id: number): string {
	return reply.ok ? `Unsubscribed #${id}.` : `Botsun refused: ${reply.error}`;
}

export function renderSubscriptions(reply: Reply): string {
	if (!reply.ok) return `Botsun refused: ${reply.error}`;
	const list = Array.isArray(reply.subscriptions) ? reply.subscriptions : [];
	if (list.length === 0) return "No live subscriptions.";
	const items = list.map((raw) => {
		const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
		const match = s.match && typeof s.match === "object" ? (s.match as Record<string, unknown>) : {};
		const action = s.action === "line" || s.action === "wake" ? `, ${s.action}` : "";
		return oneLine(`#${String(s.id ?? "?")} ${describeMatch(match)}${action}`);
	});
	return short(`${list.length} live: ${items.join("; ")}`);
}

export interface EventToolDeps {
	ready: () => string | null;
	request: (type: string, fields: Record<string, unknown>) => Promise<Reply>;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean };
const result = (text: string, isError: boolean, details: Record<string, unknown> = {}): ToolResult =>
	({ content: [{ type: "text", text }], details, ...(isError ? { isError: true } : {}) });

const SUBSCRIBE_PARAMS = {
	type: "object",
	properties: {
		match: {
			type: "object",
			description: "What to wait for. GitHub (the default source): repo is required. Teams: chat or who. Outlook: from or subject. Slack: channel or who.",
			properties: {
				source: { type: "string", enum: [...SOURCES], description: "github (default), teams, outlook or slack" },
				repo: { type: "string", description: "GitHub: owner/name" },
				pr: { type: "integer", description: "GitHub: pull request or issue number" },
				branch: { type: "string", description: "GitHub" },
				reasons: { type: "array", items: { type: "string", enum: [...REASONS] }, description: "GitHub" },
				thread: { type: "string", description: "GitHub notification thread id" },
				author: { type: "string", description: "GitHub login" },
				host: { type: "string", description: "GitHub host, like github.com (default: any host)" },
				kinds: { type: "array", items: { type: "string", enum: [...new Set([...TEAMS_KINDS, ...SLACK_KINDS])] }, description: "Teams or Slack, from that source's kinds" },
				chat_type: { type: "array", items: { type: "string", enum: [...CHAT_TYPES] }, description: "Teams" },
				chat: { type: "string", description: "Teams: a chat id (19:...) or a topic glob" },
				who: { type: "string", description: "Teams or Slack: the sender's name, a glob, any case" },
				workspace: { type: "string", description: "Slack: a workspace name like acme (default: any)" },
				channel: { type: "string", description: "Slack: a channel id (C..., D..., G...) or a channel name glob" },
				from: { type: "string", description: "Outlook: the sender's address or a glob like *@example.gov" },
				subject: { type: "string", description: "Outlook: text the subject contains, any case" },
			},
		},
		action: { type: "string", enum: ["line", "wake"], description: "line: add it to this session quietly; wake: add it and start a turn" },
		lifetime: {
			description: "\"session\" (until this session closes), \"durable\" (until cancelled), or {\"ttl\": \"30m\"..\"7d\"}",
			anyOf: [
				{ type: "string", enum: ["session", "durable"] },
				{ type: "object", properties: { ttl: { type: "string" } }, required: ["ttl"] },
			],
		},
		once: { type: "boolean", description: "end it after the first match (default: true for a ttl, false otherwise)" },
		note: { type: "string", description: "one line: what to do when it fires (shown with the event)" },
	},
	required: ["match", "action", "lifetime", "note"],
};

export function registerEventTools(pi: { registerTool: (tool: never) => void }, deps: EventToolDeps): void {
	const register = (tool: Record<string, unknown>) => pi.registerTool(tool as never);
	register({
		name: "subscribe",
		label: "Subscribe",
		exposure: "deferred",
		description: "Ask Botsun to tell this session when something happens on GitHub (a review, a comment, CI failing or passing on a PR or branch), in Teams (a chat message, a mention), in Outlook (mail from someone, or about something) or in Slack (a DM, a mention, a thread reply, a reaction), where this Botsun reads them. The event arrives as a message; wake starts a turn.",
		parameters: SUBSCRIBE_PARAMS,
		async execute(_id: string, params: unknown) {
			const sub = validateSubscribe(params);
			if ("error" in sub) return result(sub.error, true);
			const why = deps.ready();
			if (why) return result(why, true);
			const reply = await deps.request("subscribe", { ...sub });
			return result(renderSubscribed(reply, sub), !reply.ok, reply.ok ? { id: reply.id } : {});
		},
	});
	register({
		name: "unsubscribe",
		label: "Unsubscribe",
		exposure: "deferred",
		description: "Cancel one of this session's Botsun subscriptions by id.",
		parameters: { type: "object", properties: { id: { type: "integer", description: "the subscription's id" } }, required: ["id"] },
		async execute(_id: string, params: unknown) {
			const id = (params as Record<string, unknown> | null)?.id;
			if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return result("id must be a subscription id", true);
			const why = deps.ready();
			if (why) return result(why, true);
			const reply = await deps.request("unsubscribe", { id });
			return result(renderUnsubscribed(reply, id), !reply.ok);
		},
	});
	register({
		name: "subscriptions",
		label: "Subscriptions",
		exposure: "deferred",
		description: "List this session's live Botsun subscriptions.",
		parameters: { type: "object", properties: {} },
		async execute() {
			const why = deps.ready();
			if (why) return result(why, true);
			const reply = await deps.request("subscriptions", {});
			return result(renderSubscriptions(reply), !reply.ok, reply.ok ? { subscriptions: reply.subscriptions ?? [] } : {});
		},
	});
}
