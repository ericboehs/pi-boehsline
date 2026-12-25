import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { latestStatuses, publishStatuses } from '../lib/footer-snapshot.ts';
import { publishTodo } from '../lib/todo-snapshot.ts';

const agent = mkdtempSync(join(tmpdir(), 'pi-botsun-adapter-'));
process.env.PI_CODING_AGENT_DIR = agent;
after(() => rmSync(agent, { recursive: true, force: true }));

async function groups() {
	const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
	delete process.env.PI_SUBAGENT_CHILD;
	process.env.BOTSUN_CORE_FULL = '1';
	const events = new EventEmitter();
	let given;
	events.on('botsun:register', fn => fn({ version: 1, onActive: run => run(), provide(_name, handlers) {
		given = handlers;
		return () => {};
	} }));
	adapter({ events, on: events.on.bind(events) });
	return { ...given, events };
}

test('stash: two devices take, retry and drop', async t => {
	const { stash, events } = await groups();
	assert.deepEqual(Object.keys(stash).sort(), ['drop', 'list', 'push', 'take', 'watch']);
	let changes = 0;
	t.after(stash.watch(() => changes++));
	const { ok, id } = stash.push('s1', '  two spaces  ', 'device:7');
	assert.equal(ok, true);
	assert.deepEqual(stash.push('s1', '  two spaces  ', 'device:7'), { ok, id });
	assert.deepEqual(stash.list('s1').map(row => [row.id, row.text, typeof row.ts, Object.keys(row).length]), [[id, '  two spaces  ', 'number', 3]]);
	assert.deepEqual(stash.take('s1', id, 'device:7', 100), { ok: true, text: '  two spaces  ' });
	assert.deepEqual(stash.take('s1', id, 'device:7', 100), { ok: true, text: '  two spaces  ' });
	assert.deepEqual(stash.take('s1', id, 'device:8', 100), { error: 'that stash is gone' });
	const next = stash.push('s1', 'next', 'device:7').id;
	assert.match(stash.take('s1', next, 'device:7', 5).error, /^Too long to bring/);
	assert.deepEqual(stash.drop('s1', next), { ok: true });
	assert.deepEqual(stash.drop('s1', next), { error: 'that stash is gone' });
	assert.deepEqual(stash.take('s1', next, 'device:7', 100), { error: 'that stash is gone' });
	assert.equal(changes, 4);
	events.emit('session_shutdown', { reason: 'quit' });
	stash.push('s1', 'late', 'device:7');
	assert.equal(changes, 4);
});

test('stash: previews are cut whole, the last fifty', async () => {
	const { stash } = await groups();
	for (let i = 0; i < 52; i++) stash.push('s2', `${i}${'x'.repeat(3999 - String(i).length)}\u{1f600}`, 'device:7');
	const rows = stash.list('s2');
	assert.equal(rows.length, 50);
	assert.ok(rows[0].text.startsWith('2x') && rows.at(-1).text.startsWith('51x'));
	assert.ok(rows.every(row => row.text.length === 3999 && row.text.isWellFormed()));
});

test('restart: busy while a codemode_bg script, a goal, a watch or a meeting would end with this pi', async () => {
	const { restart, events } = await groups();
	assert.equal(restart.busy(), false);
	let held = true;
	events.on('fresh:check', check => { if (held) check.block('codemode_bg ab12cd: long (stop: ab12cd)'); });
	assert.equal(restart.busy(), true);
	held = false;
	assert.equal(restart.busy(), false);
});

test('restart: a real codemode_bg run counts until it ends', async () => {
	const { restart, events } = await groups();
	const { registerBgCodemode } = await import('../extensions/bg/codemode.ts');
	let tool, end;
	registerBgCodemode({ events, registerTool: given => { tool = given; }, on: () => {}, sendMessage: () => {} }, { runner: () => new Promise(done => { end = done; }) });
	await tool.execute('call', { code: 'return 1' }, undefined, undefined, { executeTool: assert.fail });
	await new Promise(setImmediate);
	assert.equal(restart.busy(), true);
	end({ content: [] });
	await new Promise(setImmediate);
	assert.equal(restart.busy(), false);
});

test('restart: only the path of this package\'s own script', async () => {
	const { restart } = await groups();
	assert.deepEqual(Object.keys(restart).sort(), ['busy', 'path']);
	assert.equal(restart.path(), join(import.meta.dirname, '../bin/pi-restart-all'));
	assert.match(readFileSync(restart.path(), 'utf8'), /--owner-pid\)/);
});

test('an older core that knows no restart still gets every other group, once', async () => {
	const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
	delete process.env.PI_SUBAGENT_CHILD;
	process.env.BOTSUN_CORE_FULL = '1';
	const events = new EventEmitter();
	const offers = [];
	let releases = 0;
	const api = { version: 1, onActive: fn => fn(), provide(_name, given) {
		offers.push(Object.keys(given).sort());
		return 'restart' in given ? false : () => { releases++; };
	} };
	events.on('botsun:register', fn => fn(api));
	adapter({ events, on: events.on.bind(events) });
	assert.deepEqual(offers, [['display', 'looks', 'restart', 'stash', 'workers'], ['display', 'looks', 'stash', 'workers']]);
	events.emit('botsun:detach', api);
	assert.equal(releases, 1);
});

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

for (const full of [true, false]) test(`without the variable core decides: ${full ? 'full' : 'stock'}`, async t => {
	const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.BOTSUN_CORE_FULL;
	t.after(() => publishStatuses([]));
	const events = new EventEmitter();
	const given = [];
	const api = { onActive: fn => fn(), ...(full ? { version: 1, provide(_name, groups) { given.push(Object.keys(groups).sort()); return () => {}; } } : {}) };
	events.on('botsun:register', fn => fn(api));
	adapter({ events, on: events.on.bind(events) });
	events.emit('botsun:ready', api);
	assert.deepEqual(given, full ? [['display', 'looks', 'restart', 'stash', 'workers']] : []);
	assert.equal(events.listenerCount('botsun:icon-query'), full ? 1 : 0);
	publishStatuses([['a', 'kept']]);
	events.emit('session_shutdown', { reason: 'new' });
	assert.equal(latestStatuses().length, full ? 0 : 1);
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
