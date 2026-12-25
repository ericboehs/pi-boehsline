import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { latestStatuses, publishStatuses } from '../lib/footer-snapshot.ts';
import { publishTodo } from '../lib/todo-snapshot.ts';

test('stock and child factories never register', async () => {
	const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
	const pi = { events: { on: assert.fail, emit: assert.fail }, on: assert.fail };
	delete process.env.PI_SUBAGENT_CHILD;
	process.env.BOTSUN_CORE_FULL = '0';
	adapter(pi);
	process.env.BOTSUN_CORE_FULL = '1';
	process.env.PI_SUBAGENT_CHILD = '1';
	try { adapter(pi); } finally { delete process.env.PI_SUBAGENT_CHILD; }
});

for (const reason of ['reload', 'new', 'quit']) test(`${reason} goes quiet and leaves the lease to core`, async t => {
	const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
	delete process.env.PI_SUBAGENT_CHILD;
	process.env.BOTSUN_CORE_FULL = '1';
	const events = new EventEmitter();
	let stop, releases = 0, changes = 0;
	const api = { version: 1, onActive: fn => fn(), provide(_name, { display }) {
		stop = display.watch(() => changes++);
		return () => { releases++; stop(); };
	} };
	events.on('botsun:register', fn => fn(api));
	t.after(() => { stop(); publishStatuses([]); publishTodo([]); });
	adapter({ events, on: events.on.bind(events) });
	publishStatuses([['a', 'old']]);
	assert.equal(changes, 1);
	events.emit('session_shutdown', { reason });
	publishTodo([{ text: 'late', status: 'open' }]);
	assert.deepEqual([releases, changes], [0, 1]);
	assert.equal(latestStatuses().length, reason === 'new' ? 0 : 1);
	events.emit('botsun:detach', api);
	assert.equal(releases, 1);
});

for (const first of [true, false]) for (const owner of [true, false]) {
	test(`four load orders and rollback: adapter first ${first}, owner ${owner}`, async t => {
		const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
		delete process.env.PI_SUBAGENT_CHILD;
		process.env.BOTSUN_CORE_FULL = '1';
		const events = new EventEmitter();
		const pi = { events, on: events.on.bind(events) };
		let start, display, registrations = 0, releases = 0, changes = 0;
		const api = { version: 1, onActive(fn) { start = fn; }, provide(name, handlers) {
			assert.equal(name, 'boehsline');
			registrations++;
			display = handlers.display;
			return () => { releases++; };
		} };
		const core = () => {
			events.on('botsun:register', fn => fn(api));
			events.emit('botsun:ready', api);
		};
		if (first) adapter(pi);
		core();
		if (!first) adapter(pi);
		events.emit('botsun:ready', api);
		events.emit('botsun:ready', { ...api, version: 2, onActive: assert.fail });
		assert.equal(registrations, 0);
		if (owner) {
			events.emit('botsun:detach', api);
			start();
			assert.equal(registrations, 0);
			return;
		}
		start();
		assert.equal(registrations, 1);
		const stop = display.watch(() => changes++);
		t.after(() => { stop(); publishStatuses([]); publishTodo([]); });
		publishStatuses([['alarm', '\u26a0 test']]);
		publishTodo([{ text: 'gone', status: 'dropped' }, { text: 'kept', status: 'done' }]);
		assert.equal(changes, 2);
		assert.equal(display.statuses()[0].alarm, true);
		assert.deepEqual(display.todo(), { items: [{ text: 'kept', done: true }], done: 1, total: 1 });
		stop();
		publishTodo([]);
		assert.equal(changes, 2);
		events.emit('botsun:detach', {});
		assert.equal(releases, 0);
		events.emit('botsun:detach', api);
		assert.equal(releases, 1);
	});
}
