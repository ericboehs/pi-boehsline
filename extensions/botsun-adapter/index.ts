import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { latestStatuses, onStatusesChange, publishStatuses } from '../../lib/footer-snapshot.ts';
import { onStashChange, pushStash, StashError, stashStack, takeStash } from '../../lib/stash-store.ts';
import { latestTodo, onTodoChange } from '../../lib/todo-snapshot.ts';

type Core = {
	version: 1;
	onActive(fn: () => void): void;
	provide(name: 'boehsline', groups: ReturnType<typeof provider>): false | (() => void);
};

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

const provider = (open: () => boolean) => ({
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
	if (process.env.BOTSUN_CORE_FULL !== '1' || process.env.PI_SUBAGENT_CHILD === '1') return;
	const seen = new WeakSet<Core>();
	const leases = new Map<Core, (() => void) | undefined>();
	let supplied = false;
	let open = true;
	const handlers = provider(() => open);
	function register(value: unknown) {
		const api = value as Core;
		if (api?.version !== 1 || typeof api.onActive !== 'function' || typeof api.provide !== 'function' || seen.has(api)) return;
		seen.add(api);
		leases.set(api, undefined);
		api.onActive(() => {
			if (!leases.has(api) || leases.get(api)) return;
			const release = api.provide('boehsline', handlers);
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
