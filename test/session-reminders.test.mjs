import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';

const scratch = mkdtempSync(join(tmpdir(), 'session-reminders-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
const schedulerDir = join(scratch, 'scheduler');
Object.assign(process.env, {
  PI_SCHEDULER_DIR: schedulerDir, PI_AGENT_DIR: scratch, PI_CODING_AGENT_DIR: scratch,
  PI_BG_DIR: join(scratch, 'bg-logs'), PI_BG_STATE_DIR: join(scratch, 'bg-state'),
  PI_BG_WAKE: 'followUp', BOEHSLINE_CONFIG: join(scratch, 'boehsline.json'),
});
const { default: scheduler, wakeableTimers } = await import('../packages/scheduler/extensions/session-scheduler.ts');
const { readSessionIndex } = await import('../packages/scheduler/extensions/lib/session-index.ts');
const { lifecyclePath } = await import('../packages/scheduler/extensions/lib/lifecycle.ts');
const { default: bg } = await import('../extensions/bg/index.ts');
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 24, 15);
const once = (id, fields = {}) => ({ id, kind: 'once', prompt: `say ${id}`, createdAt: NOW - HOUR, nextRunAt: NOW - MIN, ...fields });
const loop = (id, fields = {}) => once(id, { kind: 'interval', intervalMs: HOUR, ...fields });
const off = () => writeFileSync(join(schedulerDir, 'timer-wake.json'), JSON.stringify({ v: 1, enabled: false, since: NOW - 2 * HOUR }));

beforeEach(() => {
  rmSync(schedulerDir, { recursive: true, force: true });
  mkdirSync(join(schedulerDir, 'sessions'), { recursive: true });
  globalThis[Symbol.for('pi-boehsline.scheduler.lifecycle')] = { exitInstalled: true };
});

function temporaryChat(t, tasks, extensions = [scheduler]) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const id = 'temporary';
  const file = join(scratch, `${id}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id, cwd: scratch })}\n`);
  const entries = [{ type: 'message', message: { role: 'assistant', content: [] } },
    { type: 'custom', customType: 'session-scheduler:snapshot', data: { version: 1, sessionId: id, tasks } }];
  const handlers = new Map(), commands = new Map(), emitted = [], delivered = [];
  let shutdowns = 0;
  const ctx = {
    mode: 'tui', hasUI: true, cwd: scratch, isIdle: () => true, isProjectTrusted: () => true,
    shutdown: () => { shutdowns++; },
    sessionManager: { getSessionId: () => id, getSessionFile: () => file, getBranch: () => entries, getEntries: () => entries },
    ui: { notify() {}, confirm: async () => true, setStatus() {}, setWidget() {}, theme: { fg: (_c, text) => text } },
  };
  const api = {
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name, options) => commands.set(name, options), registerTool() {}, registerShortcut() {}, registerMessageRenderer() {},
    getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: text => {
      delivered.push(text);
      entries.push({ type: 'message', message: { role: 'user', content: text } });
    },
    sendMessage: (message, options) => { if (options.triggerTurn) delivered.push(message.content); },
    events: { on() {}, emit: name => emitted.push(name) },
  };
  for (const extension of extensions) extension(api);
  const fire = async (name, reason) => { for (const handler of handlers.get(name) ?? []) await handler({ reason }, ctx); };
  return { id, file, delivered, emitted, shutdowns: () => shutdowns, entry: () => readSessionIndex().index.sessions[id],
    saved: () => entries.filter(e => e.customType === 'session-scheduler:snapshot').at(-1).data.tasks,
    run: args => commands.get('once').handler(args, ctx), start: (reason = 'startup') => fire('session_start', reason),
    shutdown: () => fire('session_shutdown', 'quit') };
}

test("only the owner's own one-shot without --no-wake is wakeable", () => {
  for (const source of [undefined, 'agent']) {
    for (const make of [once, loop]) {
      for (const mark of [{}, { wake: 'crash' }, { wake: 'always' }, { timerWake: 'never' }]) {
        const found = wakeableTimers([make('x', { ...(source ? { source } : {}), ...mark })]).length;
        assert.equal(found, source === undefined && make === once && !mark.timerWake ? 1 : 0, JSON.stringify([source, make.name, mark]));
      }
    }
  }
  const until = (misfire) => wakeableTimers([once('x', { misfire })])[0]?.until;
  assert.equal(until(undefined), NOW - MIN + 24 * HOUR);
  assert.equal(until(HOUR), NOW - MIN + HOUR);
  assert.equal(until('always'), NOW - MIN + 24 * HOUR, 'never more than a day');
  assert.equal(until('skip'), undefined);
  assert.deepEqual(wakeableTimers([once('x', { paused: true })]), []);
});

for (const mode of ['absent', 'off']) {
  test(`with the switch ${mode}, the index follows edits and cancellations`, async t => {
    if (mode === 'off') off();
    const pi = temporaryChat(t, [once('mine', { nextRunAt: NOW + HOUR }), once('other', { nextRunAt: NOW + 3 * HOUR })]);
    await pi.start();
    const row = (id, dueAt) => ({ id, dueAt, until: dueAt + 24 * HOUR });
    const other = row('other', NOW + 3 * HOUR);
    const check = (...rows) => {
      assert.deepEqual(pi.entry().wakeable, rows);
      assert.equal('since' in pi.entry(), false);
    };
    check(row('mine', NOW + HOUR), other);
    await pi.run('edit mine 2h moved');
    check(row('mine', NOW + 2 * HOUR), other);
    await pi.run('cancel mine');
    check(other);
    await pi.shutdown();
    check(other);
  });
}

for (const [name, excluded] of [
  ['loop', loop('again')], ['agent timer', once('agent', { source: 'agent' })], ['paused timer', once('paused', { paused: true })],
  ['--misfire=skip', once('skip', { misfire: 'skip' })], ['--no-wake', once('never', { timerWake: 'never' })],
]) {
  test(`with waking off, the reminder index excludes ${name}`, async t => {
    off();
    const dueAt = NOW + HOUR;
    const pi = temporaryChat(t, [once('mine', { nextRunAt: dueAt }), { ...excluded, nextRunAt: dueAt }]);
    await pi.start();
    await pi.shutdown();
    assert.deepEqual(pi.entry().wakeable, [{ id: 'mine', dueAt, until: dueAt + 24 * HOUR }]);
    assert.equal('since' in pi.entry(), false);
  });
}

test('a live timer fires normally and --no-wake removes the reminder row', async t => {
  const pi = temporaryChat(t, [once('mine', { nextRunAt: NOW + HOUR })]);
  await pi.start();
  assert.deepEqual(readdirSync(schedulerDir).sort(), ['session-timers.json', 'sessions']);
  assert.deepEqual(pi.entry().wakeable, [{ id: 'mine', dueAt: NOW + HOUR, until: NOW + 25 * HOUR }]);
  assert.equal('since' in pi.entry(), false);
  assert.equal(pi.emitted.includes('approval-guardian:status'), false);
  t.mock.timers.tick(HOUR);
  assert.deepEqual(pi.delivered, ['[Scheduled task mine]\nsay mine']);
  assert.deepEqual(pi.saved(), []);
  assert.equal(pi.entry(), undefined);
  await pi.run('2h mine');
  const [timer] = pi.saved();
  assert.deepEqual(pi.entry().wakeable, [{ id: timer.id, dueAt: timer.nextRunAt, until: timer.nextRunAt + 24 * HOUR }]);
  await pi.run(`edit ${timer.id} 2h --no-wake mine`);
  assert.equal(pi.saved()[0].timerWake, 'never');
  assert.equal('wakeable' in pi.entry(), false);
  await pi.shutdown();
});

for (const [name, make] of [
  ['loop', () => loop('again', { wake: 'always', nextRunAt: NOW + HOUR })],
  ['agent reminder', () => once('agent', { source: 'agent', wake: 'always', nextRunAt: NOW + HOUR })],
]) {
  test(`temporary session with only this timer never publishes a reminder row: ${name}`, async t => {
    const pi = temporaryChat(t, [make()]);
    await pi.start();
    await pi.shutdown();
    assert.equal(pi.entry().count, 1);
    assert.equal(pi.entry().wakeable, undefined);
    assert.deepEqual(pi.delivered, []);
  });
}

test("an agent's one-shot becomes the owner's, and wakeable, with /once edit", async t => {
  const pi = temporaryChat(t, [once('a1', { source: 'agent', nextRunAt: NOW + HOUR })]);
  await pi.start();
  assert.equal(pi.entry().wakeable, undefined);
  await pi.run('edit a1 2h mine now');
  assert.deepEqual(pi.entry().wakeable.map(timer => timer.id), ['a1']);
  await pi.shutdown();
});

test('temporary unavailable session lock: a chat opened by hand stays open', async t => {
  const pi = temporaryChat(t, []);
  writeFileSync(lifecyclePath(pi.id), JSON.stringify({ v: 1, sessionFile: pi.file, cwd: scratch, host: hostname(), pid: process.ppid, liveSince: 1, lastSeen: 1, state: 'live', opener: 'manual' }));
  mkdirSync(`${lifecyclePath(pi.id)}.lock`);
  await pi.start();
  assert.equal(pi.shutdowns(), 0);
  await pi.shutdown();
});

test('without a wake, a job that ended while closed reports as today', async t => {
  const pi = temporaryChat(t, [], [bg, scheduler]);
  const id = 'abc123';
  const logPath = join(process.env.PI_BG_DIR, `${id}.log`);
  for (const dir of [process.env.PI_BG_DIR, process.env.PI_BG_STATE_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(logPath, 'built\n');
  writeFileSync(`${logPath}.exit`, '0\n', { mode: 0o600 });
  const pid = spawnSync(process.execPath, ['-e', '0']).pid;
  writeFileSync(join(process.env.PI_BG_STATE_DIR, `${pi.id}.json`), JSON.stringify({ v: 1, sessionId: pi.id, savedAt: NOW, jobs: [
    { id, name: 'build', command: 'make', cwd: scratch, logPath, pid, pidStart: 'Thu Dec 24 10:00:00 2026', startedAt: NOW - HOUR, killedByUser: false, seenAt: NOW },
  ] }), { mode: 0o600 });
  await pi.start('resume');
  t.mock.timers.tick(1);
  for (const end = performance.now() + 8000; !pi.delivered.length && performance.now() < end;) await new Promise(resolve => setImmediate(resolve));
  assert.equal(pi.delivered.length, 1);
  assert.match(pi.delivered[0], /^\[bg abc123\]/);
  await pi.shutdown();
});
