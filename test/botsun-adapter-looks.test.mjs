// The adapter's looks between a made-up core and the real session-icon: no socket, a temp HOME.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stubPi } from './helpers/stub-pi.mjs';

const home = mkdtempSync(join(tmpdir(), 'pi-adapter-looks-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), BOEHSLINE_CONFIG: join(home, 'boehsline.json'), BOTSUN_ICONS_DIR: join(home, 'icons'),
	BOTSUN_ICON_IMAGES: '0', BOTSUN_CORE_FULL: '1' });
for (const name of ['BOEHSLINE_ENABLE', 'PI_SUBAGENT_CHILD', 'PI_SESSION_ICON', 'PI_AUTO_ICON']) delete process.env[name];
mkdirSync(join(home, 'icons'));
writeFileSync(join(home, 'icons', 'manifest.json'), JSON.stringify({ colors: ['pink', 'gray'], looks: { heart: {} } }));
const { default: adapter } = await import('../extensions/botsun-adapter/index.ts');
const { default: sessionIcon } = await import('../extensions/session-icon/index.ts');
const { catalogForNaming } = await import('../extensions/auto-session-name/index.ts');
const { iconHost, namingCatalog, onIconPick, onIconSuggestion, provideIconCatalog, sendIconPick, suggestIcon } = await import('../lib/icon-suggestion.ts');
const { lookNotesFile } = await import('../lib/botsun-icons.ts');

const CATALOG = { shapes: ['heart', 'ghost'], sets: { hyrule: ['fairy'], custom: ['earl'] }, colors: ['pink', 'mint'] };

async function mount(t, { icon = true, branch = [] } = {}) {
	const s = stubPi();
	const calls = [], notes = [];
	const state = { connected: true, waiting: false, catalog: CATALOG, members: [{ slug: 'earl', label: 'Earl' }], look: { look: 'ghost', color: 'mint' } };
	const core = { answer: { ok: true, look: 'heart', color: 'pink' }, held: null, open: true, state };
	const door = {
		look: session => session === 'sid' ? core.held : null, state: session => session === 'sid' && core.open ? state : null,
		naming: () => ({ looks: [{ id: 'heart' }], colors: ['pink'] }),
		offer: pick => { calls.push(['offer', pick]); return true; }, suggest: pick => { calls.push(['suggest', pick]); return true; },
		choose: async (session, choice) => { calls.push(['choose', session, choice]); return typeof core.answer === 'function' ? core.answer() : core.answer; },
	};
	const active = [];
	let looks, stop;
	const api = { version: 1, onActive: run => active.push(run), provide(_name, groups) {
		looks = groups.looks;
		stop = looks.bind(door);
		return () => stop();
	} };
	s.pi.events.on('botsun:register', register => register(api));
	adapter(s.pi);
	if (icon) sessionIcon(s.pi);
	const ctx = { hasUI: false, mode: 'tui', ui: { notify: (text, level) => notes.push([level, text]), select: async () => undefined },
		sessionManager: { getBranch: () => branch, getSessionId: () => 'sid' } };
	const up = () => { for (const run of active.splice(0)) run(); };
	t.after(async () => {
		await s.fire('session_shutdown', { reason: 'quit' }, ctx);
		s.pi.events.emit('botsun:detach', api);
	});
	const type = args => s.commands.get('icon').handler(args, ctx);
	const drawn = () => s.entries.at(-1)?.data;
	return { s, ctx, core, calls, notes, up, type, drawn, looks: () => looks, down: () => stop() };
}

test('the adapter puts core in reach only while it is bound, and takes back only its own', async t => {
	const p = await mount(t);
	await p.s.fire('session_start', { reason: 'startup' }, p.ctx);
	assert.equal(iconHost('sid'), undefined);
	assert.equal(suggestIcon({ look: 'heart' }), false);
	assert.equal(catalogForNaming().looks[0].id, 'heart');
	p.up();
	assert.deepEqual(Object.keys(p.looks()).sort(), ['announce', 'bind', 'saveNotes']);
	assert.equal(iconHost('sid').state.connected, true);
	assert.equal(iconHost('other'), undefined);
	assert.equal(iconHost(undefined), undefined);
	assert.deepEqual(catalogForNaming(), { looks: [{ id: 'heart' }], colors: ['pink'] });
	assert.equal(suggestIcon({ look: 'heart', color: 'pink', sessionId: 'sid' }), true);
	assert.equal(sendIconPick({ look: null }), true);
	assert.deepEqual(p.calls, [['suggest', { look: 'heart', color: 'pink', sessionId: 'sid' }], ['offer', { look: null, color: null, sessionId: null }]]);
	const theirs = [onIconSuggestion(() => true), onIconPick(() => true)];
	provideIconCatalog(() => ({ looks: [], colors: ['theirs'] }));
	p.down();
	assert.equal(iconHost('sid'), undefined);
	assert.deepEqual([namingCatalog().colors, suggestIcon({ look: 'a' }), sendIconPick({ look: 'a' })], [['theirs'], true, true]);
	for (const stop of theirs) stop();
	provideIconCatalog(null);
	assert.equal(p.calls.length, 2);
});

test('the adapter gives back what botsun-owner had offered, unless that one has left meanwhile', async t => {
	const taken = [];
	const owner = [provideIconCatalog(() => ({ looks: [], colors: ['owner'] })), onIconSuggestion(pick => { taken.push(['suggest', pick.look]); }), onIconPick(pick => { taken.push(['pick', pick.look]); })];
	const p = await mount(t);
	await p.s.fire('session_start', { reason: 'startup' }, p.ctx);
	p.up();
	assert.deepEqual(namingCatalog().colors, ['pink']);
	p.down();
	assert.deepEqual(namingCatalog()?.colors, ['owner']);
	assert.deepEqual([suggestIcon({ look: 'a' }), sendIconPick({ look: 'b' }), taken], [true, true, [['suggest', 'a'], ['pick', 'b']]]);
	const q = await mount(t);
	await q.s.fire('session_start', { reason: 'startup' }, q.ctx);
	q.up();
	for (const stop of owner) stop();
	assert.deepEqual(namingCatalog().colors, ['pink'], 'its leaving takes nothing from core');
	q.down();
	assert.deepEqual([namingCatalog(), suggestIcon({ look: 'a' }), sendIconPick({ look: 'b' })], [null, false, false]);
});

test('/icon follows whoever is there: the export, then core, then the export again', async t => {
	const p = await mount(t);
	await p.s.fire('session_start', { reason: 'startup' }, p.ctx);
	await p.type('heart pink');
	assert.deepEqual([p.calls, p.drawn(), p.notes.at(-1)], [[], { look: 'heart', color: 'pink', source: 'pick' }, ['info', 'icon: heart, pink']]);
	p.up();
	const complete = prefix => p.s.commands.get('icon').getArgumentCompletions(prefix).map(c => c.value);
	assert.deepEqual([complete('hy'), complete('ea')], [['hyrule.fairy'], ['custom.earl']]);
	await p.type('hyrule.fairy');
	assert.deepEqual(p.calls, [['choose', 'sid', { kind: 'set', look: 'hyrule.fairy' }]]);
	assert.deepEqual(p.notes.at(-1), ['info', 'icon: heart, pink'], 'what the computer says it saved');
	p.core.answer = { ok: true, look: 'heart', color: 'pink', held: 'file' };
	await p.type('heart mint');
	assert.match(p.notes.at(-1)[1], /^icon: heart, mint \(Botsun saves it after your first message\)$/);
	p.core.state.waiting = true;
	await p.type('heart');
	assert.equal(p.notes.at(-1)[1], 'an icon change is already on its way');
	p.core.state.waiting = false;
	assert.equal(p.calls.length, 2);
	p.down();
	assert.deepEqual(complete('hy'), []);
	await p.type('heart gray');
	assert.equal(p.calls.length, 2);
	assert.deepEqual(p.drawn(), { look: 'heart', color: 'gray', source: 'pick' });
});

test('/icon with Botsun away is drawn at once, held by core, and never offered back when refused', async t => {
	const p = await mount(t, { branch: [{ type: 'custom', customType: 'session-icon', data: { look: 'ghost', color: 'mint', source: 'auto' } }] });
	await p.s.fire('session_start', { reason: 'resume' }, p.ctx);
	p.up();
	Object.assign(p.core.state, { connected: false });
	p.core.answer = { ok: true, held: 'offline' };
	await p.type('nope');
	assert.deepEqual([p.calls, p.notes.at(-1)], [[], ['error', 'unknown look']]);
	await p.type('heart');
	assert.deepEqual([p.drawn(), p.notes.at(-1)[1]], [{ look: 'heart', color: 'mint', source: 'pick' }, "icon: heart, mint (Botsun gets it when it's back)"]);
	await p.type('hyrule.fairy pink');
	p.looks().announce({ look: null, color: null, outcome: 'refused' });
	assert.deepEqual(p.drawn(), { look: 'ghost', color: 'mint', source: 'auto' }, 'what was there before the first of them');
	assert.deepEqual(p.calls.map(c => c[0]), ['choose', 'choose']);
	Object.assign(p.core.state, { catalog: null });
	rmSync(join(home, 'icons', 'manifest.json'));
	t.after(() => writeFileSync(join(home, 'icons', 'manifest.json'), JSON.stringify({ colors: ['pink', 'gray'], looks: { heart: {} } })));
	await p.type('heart');
	assert.equal(p.notes.at(-1)[1], '/icon needs Botsun or its icon export (~/.local/share/botsun/icons)');
});

test('two picks refused one after the other put back the look from before the first', async t => {
	const p = await mount(t, { branch: [{ type: 'custom', customType: 'session-icon', data: { look: 'ghost', color: 'mint', source: 'auto' } }] });
	await p.s.fire('session_start', { reason: 'resume' }, p.ctx);
	p.up();
	let refuse;
	p.core.answer = () => new Promise(done => { refuse = done; });
	const first = p.type('heart pink');
	p.looks().announce({ look: 'heart', color: 'pink' });
	p.s.pi.events.emit('session-icon:set', { look: 'hyrule.fairy', color: 'pink', sessionId: 'sid' });
	refuse({ ok: false, error: 'no' });
	await first;
	p.looks().announce({ look: null, color: null, outcome: 'refused' });
	assert.deepEqual(p.drawn(), { look: 'ghost', color: 'mint', source: 'auto' });
	p.s.pi.events.emit('session-icon:set', { look: 'heart', color: 'pink', sessionId: 'sid' });
	p.looks().announce({ look: 'heart', color: 'pink', outcome: 'saved' });
	p.looks().announce({ look: null, color: null, outcome: 'refused' });
	assert.deepEqual(p.drawn(), { look: null, color: null, source: 'botsun' }, 'a look from before a saved one is over');
});

test('a choice core fails on is said, and a later refusal puts back the look of its own time', async t => {
	const p = await mount(t, { branch: [{ type: 'custom', customType: 'session-icon', data: { look: 'ghost', color: 'mint', source: 'auto' } }] });
	await p.s.fire('session_start', { reason: 'resume' }, p.ctx);
	p.up();
	p.core.answer = () => { throw new Error('broken'); };
	await p.type('heart pink');
	assert.deepEqual(p.notes.at(-1), ['error', "couldn't change the icon: try again"]);
	p.looks().announce({ look: 'heart', color: 'pink' });
	p.s.pi.events.emit('session-icon:set', { look: 'hyrule.fairy', color: 'pink', sessionId: 'sid' });
	p.looks().announce({ look: null, color: null, outcome: 'refused' });
	assert.deepEqual([p.drawn().look, p.drawn().color], ['heart', 'pink']);
});

test('a choice whose conversation or core is gone does nothing', async t => {
	const p = await mount(t);
	await p.s.fire('session_start', { reason: 'startup' }, p.ctx);
	p.up();
	let act;
	p.ctx.ui.select = async title => { if (title !== 'Session icon') return 'pink'; act(); return 'heart'; };
	act = () => p.down();
	await p.type('');
	assert.deepEqual([p.calls, p.notes.at(-1)], [[], ['info', 'Botsun let go of this session: run /icon again']]);
	const q = await mount(t);
	await q.s.fire('session_start', { reason: 'startup' }, q.ctx);
	q.up();
	q.ctx.ui.select = async title => { if (title !== 'Session icon') return 'pink'; await q.s.fire('session_shutdown', { reason: 'new' }, q.ctx); return 'heart'; };
	await q.type('');
	assert.deepEqual([q.calls, q.notes], [[], []]);
});

test('nothing saved: a look of its own goes over once, Botsun\'s own does not', async t => {
	for (const [source, want] of [['pick', 'offer'], ['auto', 'suggest'], ['botsun', undefined]]) {
		const p = await mount(t, { branch: [{ type: 'custom', customType: 'session-icon', data: { look: 'heart', color: 'pink', source } }] });
		await p.s.fire('session_start', { reason: 'resume' }, p.ctx);
		p.up();
		p.looks().announce(null);
		p.looks().announce(null);
		assert.deepEqual(p.calls, want ? [[want, { look: 'heart', color: 'pink', sessionId: 'sid' }]] : []);
		assert.equal(p.s.entries.length, 0);
		p.down();
	}
});

test('a picture asked for before core was there comes once it is', async t => {
	const p = await mount(t);
	const told = [];
	p.s.pi.events.on('botsun:icon', look => told.push(look));
	p.core.held = { look: 'heart', color: 'pink' };
	await p.s.fire('session_start', { reason: 'reload' }, p.ctx);
	p.up();
	assert.deepEqual(told, []);
	await null;
	assert.deepEqual(told, [{ look: 'heart', color: 'pink' }]);
	const asked = [];
	for (const sessionId of ['sid', 'other']) p.s.pi.events.emit('botsun:icon-query', { sessionId, reply: v => asked.push(v) });
	assert.deepEqual(asked, [p.core.held]);
	await p.s.fire('session_shutdown', { reason: 'reload' }, p.ctx);
	p.looks().announce({ look: 'ghost', color: 'mint' });
	p.s.pi.events.emit('botsun:icon-query', { sessionId: 'sid', reply: () => assert.fail('closed') });
	assert.equal(told.length, 1);
	assert.equal(iconHost('sid'), undefined);
});

test('the notes are written only when they changed', async t => {
	const p = await mount(t);
	p.up();
	assert.equal(existsSync(lookNotesFile()), false);
	p.looks().saveNotes({ heart: 'a heart' });
	const { ino } = statSync(lookNotesFile());
	p.looks().saveNotes({ heart: 'a heart' });
	assert.equal(statSync(lookNotesFile()).ino, ino);
	p.looks().saveNotes({ heart: 'a big heart' });
	assert.notEqual(statSync(lookNotesFile()).ino, ino);
});
