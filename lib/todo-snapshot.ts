/**
 * The todo list as last painted, for other extensions (botsun-owner shows its progress on Eric's
 * phone). The todo extension publishes on change; dropped tasks are left out, and a list longer
 * than a phone should carry is cut. One list per process.
 */

import { sanitize, squash } from "./text.ts";

export interface TodoItem {
	text: string;
	done: boolean;
}

export interface TodoSnapshot {
	items: TodoItem[];
	done: number;
	total: number;
}

export const TODO_ITEMS_MAX = 100;
export const TODO_TEXT_MAX = 200;

const KEY = "__boehslineTodoSnapshot";

interface Snapshot {
	todo: TodoSnapshot | null;
	signature: string;
	listeners: Set<() => void>;
}

function snapshot(): Snapshot {
	const g = globalThis as unknown as { [KEY]?: Snapshot };
	g[KEY] ??= { todo: null, signature: "", listeners: new Set() };
	return g[KEY];
}

const oneLine = (text: string): string => squash(sanitize(text)).slice(0, TODO_TEXT_MAX);

/** A todo store's items as the phone draws them: what isn't dropped, done counted, capped. */
export function todoSnapshot(items: readonly { text: string; status: string }[]): TodoSnapshot | null {
	const kept = items.filter((i) => i.status !== "dropped").slice(0, TODO_ITEMS_MAX);
	if (!kept.length) return null;
	const out = kept.map((i) => ({ text: oneLine(i.text), done: i.status === "done" }));
	return { items: out, done: out.filter((i) => i.done).length, total: out.length };
}

/** Publish on change; cheap when nothing changed. */
export function publishTodo(items: readonly { text: string; status: string }[]): void {
	const s = snapshot();
	const todo = todoSnapshot(items);
	const signature = todo ? todo.items.map((i) => `${i.done ? "x" : " "}\u0000${i.text}`).join("\u0001") : "";
	if (signature === s.signature) return;
	s.signature = signature;
	s.todo = todo;
	for (const fn of s.listeners) {
		try {
			fn();
		} catch {}
	}
}

export function latestTodo(): TodoSnapshot | null {
	return snapshot().todo;
}

/** Called after every change. Returns the unsubscribe. */
export function onTodoChange(fn: () => void): () => void {
	snapshot().listeners.add(fn);
	return () => snapshot().listeners.delete(fn);
}
