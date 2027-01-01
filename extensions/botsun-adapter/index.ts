import { fileURLToPath } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readLookNotes, saveLookNotes } from '../../lib/botsun-icons.ts';
import { bindChildren, type ChildInfo, childTranscript, listChildren, onChildrenChange, stopChild, stopExactJob } from '../../lib/children.ts';
import { latestStatuses, onStatusesChange, publishStatuses } from '../../lib/footer-snapshot.ts';
import { ICON_EVENT } from '../../lib/icon-catalog.ts';
import { type IconHost, type NamingCatalog, onIconPick, onIconSuggestion, provideIconCatalog, provideIconHost } from '../../lib/icon-suggestion.ts';
import { onStashChange, pushStash, StashError, stashStack, takeStash } from '../../lib/stash-store.ts';
import { latestTodo, onTodoChange } from '../../lib/todo-snapshot.ts';

type Core = {
	version: 1;
	onActive(fn: () => void): void;
	provide(name: 'boehsline', groups: Omit<ReturnType<typeof provider>, 'restart'>): false | (() => void);
};

type Offer = { look: string | null; color: string | null; sessionId: string | null };
type Door = IconHost & {
	look(session: string): Record<string, unknown> | null;
	naming(): NamingCatalog | null;
	offer(pick: Offer): boolean;
	suggest(pick: Offer): boolean;
};

const RESTART_ALL = fileURLToPath(new URL('../../bin/pi-restart-all', import.meta.url));
const gone = { error: 'that stash is gone' };

function attempt<T>(change: () => T): T | { error: string } {
	try { return change(); } catch (error) {
		if (error instanceof StashError) return { error: error.message };
		throw error;
	}
}

function preview(text: string) {
	const split = /[\ud800-\udbff]/.test(text[3999] ?? '') && /[\udc00-\udfff]/.test(text[4000] ?? '');
	return text.slice(0, split ? 3999 : 4000).toWellFormed();
}

const child = (k: ChildInfo, thinking: boolean) => ({
	id: k.id, kind: k.kind, agent: k.agent, task: k.task, title: k.title, model: k.model ?? null, state: k.state,
	startedAt: k.startedAt, endedAt: k.endedAt ?? null, turns: k.turns, activity: k.activity, lastText: k.lastText, tail: k.tail,
	usage: k.usage ? { input: k.usage.input, output: k.usage.output, cacheRead: k.usage.cacheRead, cacheWrite: k.usage.cacheWrite, cost: k.usage.cost } : null,
	context: k.usage?.context ?? null, window: k.window ?? null, worktree: k.worktree ?? null,
	...(thinking ? { thinking: k.thinking ?? null } : {}),
});

function jobsOf(events: ExtensionAPI['events'], session: string) {
	const rows: Record<string, unknown>[] = [];
	events.emit('bg:list', { session, reply: (jobs: unknown) => { if (Array.isArray(jobs)) rows.push(...jobs); } });
	return rows.filter(job => job?.sessionId === session)
		.map(({ id, startedAt, endedAt }) => ({ id, startedAt, ended: endedAt !== undefined }));
}

function looksOf(open: () => boolean, events: ExtensionAPI['events']) {
	let door: Door | undefined;
	let missed: string | undefined;
	events.on('botsun:icon-query', (data: unknown) => {
		const { sessionId, reply } = (data ?? {}) as { sessionId?: unknown; reply?: unknown };
		if (typeof sessionId !== 'string' || typeof reply !== 'function') return;
		const held = open() ? door?.look(sessionId) : undefined;
		if (held) reply(held);
		else if (!door) missed = sessionId;
	});
	const announce = (look: Record<string, unknown> | null) => {
		if (open()) events.emit(look ? ICON_EVENT : 'botsun:icon-unsaved', { ...look });
	};
	const offer = ({ look, color, sessionId }: { look: string | null; color?: string; sessionId?: string }) =>
		({ look, color: color ?? null, sessionId: sessionId ?? null });
	return {
		bind(core: Door) {
			door = core;
			const asked = missed;
			missed = undefined;
			const stops = [
				provideIconHost({ state: session => open() ? core.state(session) : null, choose: (session, choice) => core.choose(session, choice) }),
				provideIconCatalog(() => open() ? core.naming() : null),
				onIconSuggestion(pick => open() && core.suggest(offer(pick))),
				onIconPick(pick => open() && core.offer(offer(pick))),
			];
			if (asked) queueMicrotask(() => {
				const held = door === core && open() ? core.look(asked) : null;
				if (held) announce(held);
			});
			return () => {
				if (door === core) door = undefined;
				for (const stop of stops) stop();
			};
		},
		announce,
		saveNotes(notes: Record<string, string>) {
			if (JSON.stringify(notes) !== JSON.stringify(readLookNotes())) saveLookNotes(notes);
		},
	};
}

const provider = (open: () => boolean, events: ExtensionAPI['events']) => ({
	restart: {
		path: () => RESTART_ALL,
		busy() {
			let held = false;
			events.emit('fresh:check', { block: () => { held = true; } });
			return held;
		},
	},
	looks: looksOf(open, events),
	workers: {
		list: (session: string, more?: unknown) => {
			const thinking = Array.isArray(more) && more.includes('thinking');
			return listChildren(session).filter(k => /^[A-Za-z0-9][\w.-]{0,39}$/.test(k.id)).map(k => child(k, thinking));
		},
		jobs: (session: string) => jobsOf(events, session),
		page: childTranscript,
		stop: (session: string, id: string, startedAt: number) => stopChild(session, id, startedAt),
		stopJob: (session: string, id: string, startedAt: number) => stopExactJob(events, id, session, startedAt),
		watch(invalidate: (now: boolean) => void) {
			bindChildren(events);
			const stop = onChildrenChange(now => { if (open()) invalidate(now); });
			return () => { stop(); };
		},
	},
	stash: {
		list: (session: string) => stashStack(session).filter(row => /^[\w-]{1,40}$/.test(row.id)).slice(-50)
			.map(({ id, text, ts }) => ({ id, text: preview(text), ts })),
		push: (session: string, text: string, by: string) => attempt(() => ({ ok: true, id: pushStash(session, text, by).id })),
		take: (session: string, id: string, by: string, room: number) => attempt(() => {
			const entry = takeStash(session, id, by, Date.now(), room);
			return entry ? { ok: true, text: entry.text } : gone;
		}),
		drop: (session: string, id: string) => attempt(() => takeStash(session, id) ? { ok: true } : gone),
		watch: (invalidate: () => void) => {
			const stop = onStashChange(() => { if (open()) invalidate(); });
			return () => { stop(); };
		},
	},
	display: {
		statuses: () => latestStatuses().filter(row => /^[a-z0-9_-]{1,40}$/.test(row.key)),
		todo: latestTodo,
		watch(invalidate: () => void) {
			const changed = () => { if (open()) invalidate(); };
			const statuses = onStatusesChange(changed);
			const todo = onTodoChange(changed);
			return () => { statuses(); todo(); };
		},
	},
});

export default function adapter(pi: ExtensionAPI) {
	if (!['1', undefined].includes(process.env.BOTSUN_CORE_FULL) || process.env.PI_SUBAGENT_CHILD === '1') return;
	const seen = new WeakSet<Core>();
	const leases = new Map<Core, (() => void) | undefined>();
	let supplied = false;
	let open = true;
	let handlers: ReturnType<typeof provider> | undefined;
	function register(value: unknown) {
		const api = value as Core;
		if (api?.version !== 1 || typeof api.onActive !== 'function' || typeof api.provide !== 'function' || seen.has(api)) return;
		seen.add(api);
		const groups = handlers ??= provider(() => open, pi.events);
		const { restart: _restart, ...older } = groups;
		leases.set(api, undefined);
		api.onActive(() => {
			if (!leases.has(api) || leases.get(api)) return;
			const release = api.provide('boehsline', groups) || api.provide('boehsline', older);
			if (typeof release !== 'function') return;
			if (!leases.has(api)) return release();
			supplied = true;
			leases.set(api, release);
		});
	}
	function detach(value: unknown) {
		const api = value as Core;
		const release = leases.get(api);
		leases.delete(api);
		release?.();
	}
	pi.events.on('botsun:ready', register);
	pi.events.on('botsun:detach', detach);
	pi.events.emit('botsun:register', register);
	pi.on('session_shutdown', event => {
		open = false;
		if (supplied && ['new', 'fork', 'resume'].includes(event.reason)) publishStatuses([]);
		supplied = false;
	});
}
