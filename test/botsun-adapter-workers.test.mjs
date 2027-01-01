// The adapter's workers over the real bg extension and the real children store. The jobs are
// made up: a shell sleep in its own process group, each stopped by the end of its test.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const root = mkdtempSync(join(tmpdir(), 'pi-adapter-workers-'));
Object.assign(process.env, { PI_CODING_AGENT_DIR: root, PI_BG_DIR: join(root, 'logs'), PI_BG_STATE_DIR: join(root, 'state'), PI_BG_WAKE: 'followUp', BOTSUN_CORE_FULL: '1' });
delete process.env.PI_SUBAGENT_CHILD;
after(() => rmSync(root, { recursive: true, force: true }));
const kids = await import('../lib/children.ts');
const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
const { default: background } = await import('../extensions/bg/index.ts');

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check) {
	for (let i = 0; i < 600; i++) {
		if (check()) return;
		await sleep(10);
	}
	assert.fail(String(check));
}

async function mount(t, session = 'session-a') {
	const events = new EventEmitter();
	const handlers = {};
	const sent = [];
	let workers;
	events.on('botsun:register', fn => fn({ version: 1, onActive: run => run(), provide(_name, groups) {
		workers = groups.workers;
		return () => {};
	} }));
	const ctx = { cwd: root, mode: 'print', hasUI: false, sessionManager: { getSessionId: () => session, getSessionFile: () => join(root, `${session}.jsonl`) } };
	background({ events, on: (name, fn) => { handlers[name] = fn; }, sendMessage: message => sent.push(message),
		registerTool() {}, registerCommand() {}, registerShortcut() {} });
	adapter({ events, on() {} });
	await handlers.session_start({ reason: 'startup' }, ctx);
	const pids = [];
	t.after(async () => {
		for (const pid of pids) try { process.kill(-pid, 'SIGKILL'); } catch {}
		await handlers.session_shutdown({ reason: 'quit' }, ctx);
		kids.resetChildren();
	});
	const start = async command => {
		const { promise, resolve } = Promise.withResolvers();
		events.emit('bg:start', { command: `echo pid=$$; ${command}`, cwd: root, ctx, accepted: false, reply: resolve });
		const job = await promise;
		const { readFileSync } = await import('node:fs');
		await until(() => /pid=\d+\n/.test(readFileSync(job.logPath, 'utf8')));
		const pid = Number(/pid=(\d+)/.exec(readFileSync(job.logPath, 'utf8'))[1]);
		pids.push(pid);
		return { ...job, pid };
	};
	return { events, workers, start, sent };
}

test('quiet missing adopted and already exited: a job stop reaches one real job', async t => {
	const { workers, start, sent } = await mount(t);
	const [a, b] = [await start('sleep 60'), await start('sleep 60')];
	assert.deepEqual(workers.jobs('session-a'), [a, b].map(j => ({ id: j.id, startedAt: j.startedAt, ended: false })));
	assert.deepEqual(workers.jobs('session-b'), []);
	assert.equal(workers.stopJob('session-b', a.id, a.startedAt), 'unstoppable');
	assert.equal(workers.stopJob('session-a', a.id, a.startedAt + 1), 'unstoppable');
	assert.equal(workers.stopJob('session-a', 'ffffff', a.startedAt), 'unstoppable');
	assert.ok(alive(a.pid) && alive(b.pid));
	assert.equal(workers.stopJob('session-a', a.id, a.startedAt), 'stopped');
	await until(() => !alive(a.pid) && workers.jobs('session-a')[0].ended);
	assert.ok(alive(b.pid), 'its neighbor runs on');
	assert.equal(sent.length, 1);
	assert.equal(workers.stopJob('session-a', a.id, a.startedAt), 'ended');
});

test('wrong session ended foreground and mapped bg', async t => {
	const { workers, start } = await mount(t);
	t.after(workers.watch(() => {}));
	const { id, logPath, startedAt, pid } = await start('sleep 60');
	let aborts = 0;
	const back = kids.trackChild({ kind: 'pi', agent: 'scout', task: 't', sessionId: 'session-a', bg: { id, logPath, startedAt } });
	const front = kids.trackChild({ kind: 'cursor', agent: 'cursor', task: 't', sessionId: 'session-a', stop: () => aborts++ });
	const theirs = kids.trackChild({ kind: 'pi', agent: 'scout', task: 't', sessionId: 'session-b', stop: () => assert.fail('another session') });
	const rows = workers.list('session-a');
	assert.deepEqual(rows.map(r => r.id), [back.id, front.id]);
	assert.deepEqual(Object.keys(rows[0]).sort(), ['activity', 'agent', 'context', 'endedAt', 'id', 'kind', 'lastText', 'model', 'startedAt', 'state', 'tail', 'task',
		'title', 'turns', 'usage', 'window', 'worktree']);
	assert.equal(JSON.stringify(rows).includes(logPath), false);
	const stop = (session, row) => workers.stop(session, row.id, row.startedAt);
	assert.equal(stop('session-b', rows[0]), 'not_found');
	assert.equal(stop('session-a', { id: theirs.id, startedAt: workers.list('session-b')[0].startedAt }), 'not_found');
	assert.ok(alive(pid));
	assert.equal(stop('session-a', rows[1]), 'stopped');
	assert.equal(aborts, 1);
	front.finish('failed');
	assert.equal(stop('session-a', rows[1]), 'ended');
	assert.equal(aborts, 1);
	assert.equal(stop('session-a', rows[0]), 'stopped');
	await until(() => !alive(pid) && workers.list('session-a')[0].state === 'stopped');
});

test('a child\'s thinking level goes only to a core that asks for it', async t => {
	const { workers } = await mount(t);
	const known = kids.trackChild({ kind: 'pi', agent: 'scout', task: 't', sessionId: 'session-a' });
	known.piEvent({ type: 'message_end', message: { role: 'assistant', thinkingLevel: 'high', content: [] } });
	const unknown = kids.trackChild({ kind: 'cursor', agent: 'cursor', task: 't', sessionId: 'session-a' });
	assert.ok(workers.list('session-a').every(row => !('thinking' in row)), 'an older core counts the fields');
	assert.deepEqual(workers.list('session-a', ['thinking']).map(row => [row.id, row.thinking]), [[known.id, 'high'], [unknown.id, null]]);
	assert.ok(workers.list('session-a', ['other']).every(row => !('thinking' in row)));
});

test('a stop bg took but did not carry out is never called ended', () => {
	const events = new EventEmitter();
	let workers, act;
	events.on('botsun:register', fn => fn({ version: 1, onActive: run => run(), provide(_name, groups) { workers = groups.workers; return () => {}; } }));
	adapter({ events, on() {} });
	events.on('bg:kill', q => { q.accepted = true; act(q); });
	const end = workers.watch(() => {});
	const child = kids.trackChild({ kind: 'pi', agent: 'a', task: 't', sessionId: 'session-a', bg: { id: 'a1b2c3', logPath: join(root, 'none.log'), startedAt: 5 } });
	const [{ startedAt }] = workers.list('session-a');
	for (const [how, want] of [[q => q.reply({ killed: false, ended: false }), 'unstoppable'], [() => {}, 'unknown'], [() => { throw Error('half way'); }, 'unknown'],
		[q => q.reply({ killed: false, ended: true }), 'ended'], [q => q.reply({ killed: true, ended: false }), 'stopped']]) {
		act = how;
		assert.equal(workers.stopJob('session-a', 'a1b2c3', 5), want);
		assert.equal(workers.stop('session-a', child.id, startedAt), want);
	}
	end();
	kids.resetChildren();
});

test('masked pi cursor args patches and split live', async t => {
	const { workers } = await mount(t);
	const pi = kids.trackChild({ kind: 'pi', agent: 'scout', task: 'Use password=hunter22 now', sessionId: 'session-a' });
	pi.piEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash',
		arguments: { command: 'API_TOKEN=hunter22 run', api_key: 'hunter22', nested: { secret: 'hunter22' } } }] } });
	pi.piEvent({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: `TOKEN=${'hunter22'.repeat(2500)} done` }] } });
	const cursor = kids.trackChild({ kind: 'cursor', agent: 'cursor', task: 't', sessionId: 'session-a' });
	cursor.cursorState({ tools: [{ summary: 'edit a.env', ok: true, edit: { diff: '@@ -1 +1 @@\n-PASSWORD=hunter22\n+PASSWORD=hunter22x\n' } }], live: '', thinking: false });
	const pages = [pi, cursor].map(k => workers.page('session-a', k.id, -1));
	assert.equal(pages[0].live, 'TOKEN=••• done');
	assert.doesNotMatch(JSON.stringify([workers.list('session-a'), pages]), /hunter22/);
	assert.equal(workers.page('session-b', pi.id, -1), null);
});

test('watch says when to look at once, and is silent after its end', async t => {
	const { workers } = await mount(t);
	const seen = [];
	const stop = workers.watch(now => seen.push(now));
	const child = kids.trackChild({ kind: 'pi', agent: 'a', task: 't', sessionId: 'session-a' });
	child.piEvent({ type: 'tool_execution_start', toolCallId: '1', toolName: 'read', args: { path: 'a' } });
	child.finish('done');
	assert.deepEqual(seen, [true, false, true]);
	stop();
	kids.trackChild({ kind: 'pi', agent: 'a', task: 't', sessionId: 'session-a' });
	assert.equal(seen.length, 3);
});
