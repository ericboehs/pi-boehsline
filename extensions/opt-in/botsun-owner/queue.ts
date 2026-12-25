import { createHash, randomUUID } from "node:crypto";

export type Upload = Readonly<{ uid: string; class: "image" | "file" | "video"; name: string; mime: string; bytes: number; sha256: string }>;
export type Mutation = {
	op: "enqueue" | "edit" | "remove" | "send_now" | "resume";
	epoch: string; op_id: string; attempt_id: string; expected: number; item_id?: string; text?: string; uploads?: readonly Upload[];
};
export type Item = {
	id: string; text: string; by: number; vouched?: number; failure?: string; pin?: string; uploads?: readonly Upload[]; version: number; state: "waiting" | "claimed" | "blocked";
};
type Receipt = { session: string; epoch: string; device: number; op_id: string; item_id?: string; digest: string; revision: number };
export type Queue = { session: string; epoch: string; revision: number; paused: boolean; items: Item[]; uncertain?: string };
export type Store = { schema: 1; incompatibleEscrowed?: boolean; incarnation: string; dispositions?: Map<string, { action: string; item: string; pin: string; device: number }>;  active: string; sessions: Map<string, Queue>; receipts: Map<string, Receipt>; transition?: Transition; unsettled?: Set<string> };
export type Claim = { queue: Queue; item: Item; now: boolean };
export type Result = { status: 200; receipt: Receipt; claim?: Claim; removed?: Item } | { status: 409 | 413 };
const fresh = (session: string): Queue => ({ session, epoch: randomUUID(), revision: 0, paused: false, items: [] });
export const queueStore = (session: string): Store => ({ schema: 1, incarnation: randomUUID(), active: session, sessions: new Map([[session, fresh(session)]]), receipts: new Map() });
export const active = (store: Store): Queue => store.sessions.get(store.active)!;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const descriptors = (list?: readonly Upload[]) => list?.map((a) => `${a.uid} ${a.class} ${hash(a.name)} ${hash(a.mime)} ${a.bytes} ${a.sha256}`).join("\n");
export function payload(m: Mutation, logical = false): string {
	const fields = { epoch: m.epoch, op_id: m.op_id, attempt_id: logical ? undefined : m.attempt_id, item_id: m.item_id, expected: m.expected, text: m.text, uploads: descriptors(m.uploads) };
	return Object.entries(fields).map(([name, value]) => `${name} ${value === undefined ? "-" : hash(String(value))}`).join("\n");
}
export function barrier(item: Item): boolean {
	return !item.uploads?.length && /^\/(new|fork|resume|reload)(?:\s|$)/.test(item.text.trimStart());
}
function room(store: Store, ending?: string): string | undefined {
	if (store.receipts.size < 4096) return;
	const pinned = new Set(active(store).items.map((i) => i.id));
	if (ending) pinned.delete(ending);
	for (const [id, r] of store.receipts) if (!r.item_id || !pinned.has(r.item_id)) return id;
}
export function mutate(store: Store, device: number, m: Mutation, safeNow: boolean, receiptOnly = false): Result {
	const q = active(store);
	if (store.schema !== 1 || store.transition || q.epoch !== m.epoch) return { status: 409 };
	const key = `${device}:${q.epoch}:${m.op_id}`;
	const digest = hash(`${m.op}\n${payload(m, true)}`);
	const prior = store.receipts.get(key);
	if (prior) {
		if (prior.digest !== digest) return { status: 409 };
		store.receipts.delete(key);
		store.receipts.set(key, prior);
		return { status: 200, receipt: prior };
	}
	if (receiptOnly) return { status: 409 };
	const index = q.items.findIndex((item) => item.id === m.item_id);
	const item = q.items[index];
	if (m.op === "enqueue" || m.op === "resume") {
		if (m.expected !== q.revision || item) return { status: 409 };
	} else if (!item || item.state === "claimed" || item.version !== m.expected) return { status: 409 };
	// Past that guard, edit, remove and send_now always have an item (the `item!`s below).
	if ((m.op === "edit" || m.op === "send_now") && descriptors(item!.uploads) !== descriptors(m.uploads)) return { status: 409 };
	if (m.op === "enqueue" || m.op === "edit") {
		if (typeof m.text !== "string" || (!m.text.trim() && !m.uploads?.length) || !m.item_id) return { status: 409 };
		if (m.text.length > 20000 || (!item && q.items.length >= 32) || q.items.reduce((sum, i) => sum + (i === item ? 0 : Buffer.byteLength(i.text)), Buffer.byteLength(m.text)) > 128 * 1024) return { status: 413 };
		if (!item && Array.from(store.receipts.values()).some((r) => r.item_id === m.item_id)) return { status: 409 };
	}
	const eviction = room(store, m.op === "remove" ? m.item_id : undefined);
	if (!eviction && store.receipts.size >= 4096 && m.op !== "resume") return { status: 413 };
	let claim: Claim | undefined;
	switch (m.op) {
		case "enqueue":
			q.items.push({ id: m.item_id!, text: m.text!, by: device, pin: m.uploads ? m.op_id : undefined, uploads: m.uploads, version: 1, state: "waiting" });
			break;
		case "edit":
			delete item!.failure;
			item!.text = m.text!;
			item!.vouched = device;
			item!.version++;
			break;
		case "remove":
			dispose(store, item!, "discard");
			q.items.splice(index, 1);
			break;
		case "resume":
			if (!q.paused || q.items.some((i) => i.state === "blocked")) return { status: 409 };
			delete q.uncertain;
			q.paused = false;
			for (const waiting of q.items) {
				waiting.vouched = device;
				delete waiting.failure;
			}
			break;
		case "send_now":
			if (!safeNow || store.unsettled?.size || q.items.some((i) => i.state !== "waiting") || q.items.slice(0, index + 1).some(barrier)) return { status: 409 };
			item!.vouched = device;
			item!.state = "claimed";
			claim = { queue: q, item: item!, now: true };
			break;
		default: return { status: 409 };
	}
	if (!q.items.length && !q.uncertain) q.paused = false;
	const receipt = { session: q.session, epoch: q.epoch, device, op_id: m.op_id, item_id: m.item_id, digest, revision: ++q.revision };
	if (eviction) store.receipts.delete(eviction);
	if (store.receipts.size < 4096) store.receipts.set(key, receipt);
	return { status: 200, receipt, claim, removed: m.op === "remove" ? item : undefined };
}
function dispose(store: Store, item: Item, action: "carry" | "delivered" | "discard"): void {
	if (!item.pin) return;
	const pending = store.dispositions ??= new Map();
	for (const [id, d] of pending) if (d.item === item.id) pending.delete(id);
	pending.set(randomUUID(), { action, item: item.id, pin: item.pin, device: item.by });
}
export function pause(q: Queue): void {
	if (!q.paused && q.items.length) { q.paused = true; q.revision++; }
}
/** Pauses when the head comes from a phone that is no longer paired: only a phone that is may send it. */
export function hold(store: Store, paired: (device: number) => boolean): boolean {
	const q = active(store);
	const gone = (item: Item) => !paired(item.vouched ?? item.by);
	if (q.paused || !q.items[0] || !gone(q.items[0])) return false;
	for (const item of q.items) if (gone(item)) item.failure = "The phone that queued this isn't paired any more";
	pause(q);
	return true;
}
export function gate(store: Store, idle: boolean): Claim | undefined {
	if (!idle || store.schema !== 1 || store.transition || store.unsettled?.size) return;
	const q = active(store);
	const item = q.items[0];
	if (q.paused || !item || q.items.some((i) => i.state !== "waiting")) return;
	delete item.failure;
	item.state = "claimed";
	q.revision++;
	return { queue: q, item, now: false };
}
export function finish(store: Store, claim: Claim, result: "sent" | "yield" | "failed" | "blocked" | "uncertain"): boolean {
	const { queue: q, item } = claim;
	if (q !== active(store) || item.state !== "claimed" || !q.items.includes(item)) return false;
	if (result === "failed") item.failure ??= barrier(item) ? "Session command refused" : "Delivery failed";
	if (result === "sent") dispose(store, item, "delivered");
	if (result === "sent" || result === "uncertain") q.items.splice(q.items.indexOf(item), 1);
	else item.state = result === "blocked" ? "blocked" : "waiting";
	if (result === "uncertain") q.uncertain = item.id;
	if (result !== "sent" && result !== "yield") q.paused = true;
	if (!q.items.length && !q.uncertain) q.paused = false;
	q.revision++;
	return true;
}
export function changeSession(store: Store, target: string): Item[] {
	const source = active(store);
	if (source.session === target) return [];
	delete store.transition;
	for (const item of source.items) dispose(store, item, "discard");
	const copies = source.items.filter((i) => i.state !== "claimed");
	source.items = [];
	source.paused = false;
	source.revision++;
	store.sessions.set(target, fresh(target));
	store.active = target;
	return copies;
}

type Outcome = "ok" | "cancelled" | "refused" | "threw";
type Transition = {
	id: string; claim: Claim; kind: "new" | "fork" | "resume" | "reload"; target?: string; deadline: number;
	outcome: Promise<Outcome>; record: (value: Outcome) => void; proof?: string; started?: string; shutdown: boolean;
	owner?: symbol; timer?: ReturnType<typeof setTimeout>;
};
export function begin(store: Store, claim: Claim, kind: Transition["kind"], deadline: number, target?: string): Transition {
	if (store.transition || claim.now || claim.queue !== active(store) || claim.item !== claim.queue.items[0] || claim.item.state !== "claimed") throw new Error("stale queue claim");
	let resolve!: (value: Outcome) => void;
	const outcome = new Promise<Outcome>((done) => { resolve = done; });
	const id = randomUUID();
	const transition: Transition = { id, claim, kind, deadline, target, outcome, record: resolve, shutdown: false };
	store.transition = transition;
	return transition;
}
export async function pick(select: (signal: AbortSignal) => Promise<string | undefined>): Promise<string> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<undefined>(resolve => {
		timer = setTimeout(() => { resolve(undefined); controller.abort(); }, 60_000);
	});
	try { return await Promise.race([limit, select(controller.signal)]) ?? ""; }
	finally { clearTimeout(timer); }
}

export function detach(t: Transition): void {
	clearTimeout(t.timer);
	delete t.owner;
	t.shutdown = true;
}
export function drive(store: Store, t: Transition, notify: (returned: Item[]) => void): void {
	if (store.transition !== t) return;
	clearTimeout(t.timer);
	const owner = t.owner = Symbol();
	const done = (result: Outcome | "timeout") => {
		if (store.transition !== t || t.owner !== owner) return;
		clearTimeout(t.timer);
		delete store.transition;
		const { queue: source } = t.claim;
		const target = t.started;
		const proved = result === "ok" && t.shutdown && target && (t.kind === "reload" ? target === source.session : target !== source.session && t.proof === target && (!t.target || t.target === target));
		if (proved) {
			finish(store, t.claim, "sent");
			if (target !== source.session) {
				const next = fresh(target);
				next.items = source.items.splice(0);
				for (const item of next.items) dispose(store, item, "carry");
				next.paused = source.paused;
				source.paused = false;
				store.sessions.set(target, next);
				store.active = target;
			}
		} else {
			if (result === "timeout") {
				(store.unsettled ??= new Set()).add(t.id);
				void t.outcome.then(() => store.unsettled?.delete(t.id));
			}
			finish(store, t.claim, !t.shutdown && result !== "timeout" && result !== "ok" ? "failed" : "uncertain");
			if (target && target !== source.session) return notify(changeSession(store, target));
		}
		notify([]);
	};
	const remaining = t.deadline - Date.now();
	if (remaining <= 0) return done("timeout");
	t.timer = setTimeout(() => done("timeout"), remaining);
	void t.outcome.then(done);
}
