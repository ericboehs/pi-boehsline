// One tap on the web canvas is one answer to that question. Made-up chats in
// temporary folders, the host socket faked in a temporary home.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";

import { claimInbox } from "../extensions/canvas/index.ts";
import { ASK, daemonOn, fakeCards, http, madeUpChat, pickBody, POST, QUESTION, queued, removeTempDirs, sleep, staged, tap, tempDir, until } from "./helpers/fake-cards.mjs";
import { EMBED, render, runPage, tick } from "./helpers/canvas-page.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/needs-you.json", import.meta.url), "utf8"));
const NEEDS = { section: fixture.notify[0].section, body: fixture.notify[0].body };
const PLAIN_ASK_BODY = { question: "Which port?", options: [{ label: "8080" }, { label: "9090" }] };
const PLAIN = { section: { id: "port", title: "Port", kind: "options", file: "port.options" }, body: PLAIN_ASK_BODY };
after(removeTempDirs);

async function setup(t, cards = [NEEDS], opts = {}) {
  const root = madeUpChat(cards, opts);
  const host = await fakeCards({ root });
  const env = { BOTSUN_STATE_DIR: host.state };
  const box = { root, host, d: await daemonOn(root, env) };
  box.restart = async (signal) => {
    await box.d.stop(signal);
    box.d = await daemonOn(root, env);
  };
  t.after(async () => {
    await box.d.stop("SIGKILL");
    await host.close();
  });
  return box;
}
const record = async (d) => JSON.parse((await http(d.port, "GET", "/api/s/s1")).body).record;
/** Store the claim (or don't) and never answer it. */
const lost = (what, store = true) => (msg, answer) => {
  if (msg.do !== what) return;
  if (store) answer(msg);
  return "hang";
};
const states = (root) => staged(root).map((n) => n.split(".").pop());
/** The chat's own event stream, counting its "changed" events. */
async function changes(t, d) {
  const got = { n: 0 };
  const req = request({ host: "127.0.0.1", port: d.port, path: "/api/s/s1/events", headers: { host: `127.0.0.1:${d.port}` } });
  await new Promise((ok, fail) => {
    req.on("error", fail);
    req.on("response", (res) => {
      res.setEncoding("utf8");
      res.on("error", () => {});
      res.on("data", (c) => {
        got.n += c.split("event: changed").length - 1;
        ok();
      });
    });
    req.end();
  });
  t.after(() => req.destroy());
  return got;
}
/** A tap an ended service left behind `age` ms ago. */
function leftBehind(root, age) {
  const dir = join(root, "s1", "inbox");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".1767112000000000000-abcdef12.pick"), JSON.stringify({ text: "Not now", mode: "steer", section: QUESTION, ask: ASK, client: "11111111-1111-4111-8111-111111111111", at: new Date(Date.now() - age).toISOString() }));
}

// ── the daemon: staged, claimed, renamed ──

test("the fake computes the question's ask like the server", async (t) => {
  const { host, d } = await setup(t);
  const { questions, cards } = await record(d);
  assert.equal(questions[0].ask, ASK);
  assert.equal(questions[0].section, QUESTION);
  assert.deepEqual(cards, [], "an open card is only in questions[]");
  assert.equal(host.requests[0].do, "state");
});

test("both replies lost: not sent, the claim goes again, and the next tap sends exactly one message", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  const first = await tap(d);
  assert.equal(first.status, 503);
  assert.match(first.body, /didn't answer/);
  assert.deepEqual(queued(root), []);
  assert.equal(host.rows.length, 1, "the server did store it");
  const [a, b] = host.asked("claim");
  assert.equal(a.client, b.client);
  const now = await record(d);
  assert.deepEqual(now.questions.map((q) => q.ask), [ASK], "open at once, before the claim is taken back");
  assert.equal(now.cards.some((c) => c.answered), false);
  host.rule(null);
  await until(() => host.rows.length === 0, "the claim to be released");
  assert.deepEqual(host.asked("release")[0], { op: "cards", do: "release", session: "s1", section: QUESTION, ask: ASK, client: a.client });
  assert.deepEqual(queued(root), [], "never sent after Not sent");
  assert.equal((await record(d)).questions.length, 1, "the question is open again");
  const second = await tap(d);
  assert.equal(second.status, 200);
  assert.deepEqual(queued(root), ["Not now"]);
  assert.equal(host.rows.length, 1);
});

test("both replies lost, then another reply at once: only the second goes, and it is what the record says", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rule(null);
  assert.equal((await tap(d, pickBody("Yes, install the relay"))).status, 200);
  await sleep(1500);
  assert.deepEqual(queued(root), ["Yes, install the relay"]);
  assert.deepEqual(host.rows.map((r) => r.options[r.picked]), ["Yes, install the relay"]);
});

test("both replies lost, then the same reply at once: a claim of its own, one message", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rule(null);
  assert.equal((await tap(d)).status, 200);
  await sleep(1500);
  assert.deepEqual(queued(root), ["Not now"]);
  const clients = host.asked("claim").map((r) => r.client);
  assert.equal(new Set(clients).size, 2);
  assert.deepEqual(host.rows.map((r) => r.client), [clients.at(-1)], "a late release can't take the sent answer back");
  assert.ok(host.asked("release").length > 1 && host.asked("release").every((r) => r.client === clients[0]));
});

test("a new tap while the old claim can't be taken back: not sent, and no second claim", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rule((msg) => (msg.do === "release" ? { error: "cards failed" } : undefined));
  const again = await tap(d, pickBody("Yes, install the relay"));
  assert.equal(again.status, 503);
  assert.match(again.body, /didn't answer; tap again/);
  assert.deepEqual(queued(root), []);
  assert.equal(new Set(host.asked("claim").map((r) => r.client)).size, 1);
  assert.equal((await record(d)).questions.length, 1);
});

test("a claim that lands after its release is taken back 10 s later, then the file goes, with one changed event", async (t) => {
  const { root, host, d } = await setup(t);
  const seen = await changes(t, d);
  host.rule(lost("claim", false));
  assert.equal((await tap(d)).status, 503);
  let no = 0;
  host.rule((msg) => (msg.do === "release" && !no++ ? { error: "invalid cards request" } : undefined));
  await until(() => host.asked("release").length === 1, "the first release");
  assert.deepEqual(states(root), ["undo"], "a refused release keeps the file");
  await until(() => host.asked("release").length === 2, "the release after the refused one");
  host.answer(host.asked("claim")[0]);
  assert.equal(host.rows.length, 1, "the late claim is stored");
  assert.equal(seen.n, 0);
  const from = Date.now();
  await until(() => staged(root).length === 0, "the file to go", 20_000);
  assert.ok(Date.now() - from > 8000, "about 10 s later");
  assert.equal(host.rows.length, 0);
  assert.equal(host.asked("release").length, 3);
  await sleep(400);
  assert.equal(seen.n, 1);
  assert.deepEqual(queued(root), []);
});

test("once the claim is taken back, an answer from the phone is shown", async (t) => {
  const { host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rule(null);
  await until(() => host.rows.length === 0, "the release");
  await sleep(100);
  host.phoneAnswer(QUESTION, "Yes, install the relay");
  assert.equal((await record(d)).cards[0].answered.text, "Yes, install the relay");
});

for (const stored of [true, false]) {
  test(`the service ends while the claim ${stored ? "is stored" : "hasn't arrived"}: the next start sends exactly one message`, async (t) => {
    const box = await setup(t);
    box.host.rule(lost("claim", stored));
    const cut = tap(box.d).then((r) => r.status, () => "cut");
    await until(() => box.host.asked("claim").length === 1, "the claim");
    assert.deepEqual(staged(box.root).map((n) => n.split(".").pop()), ["pick"], "staged before the claim");
    await box.d.stop("SIGKILL");
    assert.equal(await cut, "cut");
    assert.deepEqual(queued(box.root), []);
    box.host.rule(null);
    await box.restart();
    await until(() => queued(box.root).length, "the message");
    await sleep(200);
    assert.deepEqual(queued(box.root), ["Not now"]);
    assert.equal(box.host.rows.length, 1);
    assert.equal(new Set(box.host.asked("claim").map((r) => r.client)).size, 1);
    assert.deepEqual(staged(box.root), []);
  });
}

test("the service ends after Not sent: the next start takes the claim back and sends nothing", async (t) => {
  const box = await setup(t);
  box.host.rule(lost("claim"));
  assert.equal((await tap(box.d)).status, 503);
  await box.d.stop("SIGKILL");
  assert.deepEqual(states(box.root), ["undo"]);
  assert.equal(box.host.rows.length, 1);
  box.host.rule(null);
  await box.restart();
  await until(() => box.host.rows.length === 0, "the release");
  const before = box.host.asked("release").length;
  await box.restart("SIGKILL");
  await until(() => box.host.asked("release").length > before, "the release of the start after that");
  assert.deepEqual(queued(box.root), []);
});

test("a message that can't be queued after the claim is taken back", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule((msg) => {
    if (msg.do !== "claim") return;
    const name = staged(root)[0].slice(1).replace(/\.pick$/, ".json");
    mkdirSync(join(root, "s1", "inbox", name));
  });
  const r = await tap(d);
  assert.equal(r.status, 503);
  assert.match(r.body, /couldn't be queued/);
  assert.equal(host.asked("release").length, 1);
  assert.deepEqual(host.rows, []);
  assert.deepEqual(states(root), ["undo"]);
});

test("an ended chat: refused before anything is claimed", async (t) => {
  const { root, host, d } = await setup(t, [NEEDS], { ended: true });
  const r = await tap(d);
  assert.equal(r.status, 409);
  assert.match(r.body, /not running/);
  assert.equal(host.asked("claim").length, 0);
  assert.deepEqual([queued(root), staged(root)], [[], []]);
});

test("a claim is taken back at any age: no answer is left, and other words go once", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rows[0].at -= 2 * 3_600_000;
  host.rule(null);
  await until(() => host.rows.length === 0, "the late release");
  const seen = await record(d);
  assert.equal(seen.questions[0]?.ask, ASK);
  assert.equal(seen.cards.some((c) => c.answered), false);
  assert.equal((await tap(d, pickBody("Yes, install the relay"))).status, 200);
  assert.deepEqual(queued(root), ["Yes, install the relay"]);
  assert.deepEqual(host.rows.map((r) => r.options[r.picked]), ["Yes, install the relay"]);
});

test("a chat the server doesn't list: refused in plain words, nothing stays behind", async (t) => {
  const { root, host, d } = await setup(t);
  host.unlist();
  const r = await tap(d);
  assert.equal(r.status, 503);
  assert.equal(r.body, "the inbox doesn't know this chat; write to pi instead");
  assert.deepEqual([queued(root), staged(root), host.rows], [[], [], []]);
});

test("a refusal after a lost reply is a refusal: nothing is sent and nothing stays behind", async (t) => {
  const { root, host, d } = await setup(t);
  let n = 0;
  host.rule((msg) => {
    if (msg.do !== "claim" || n++) return;
    host.phoneAnswer(QUESTION, "Yes, install the relay");
    return "close";
  });
  const r = await tap(d);
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(r.body).decided.label, "Yes, install the relay");
  assert.deepEqual([queued(root), staged(root)], [[], []]);
  assert.equal(host.asked("release").length, 0);
});

test("a tap that can't be settled blocks no other message and no other question", async (t) => {
  const second = { section: { ...NEEDS.section, id: "needs-other", file: "needs-other.options" }, body: { question: "And the lamp?", options: [{ label: "On" }, { label: "Off" }] } };
  const { root, host, d } = await setup(t, [NEEDS, second]);
  const ask = (await record(d)).questions.find((q) => q.section === "needs-other").ask;
  host.rule((msg) => (msg.section === QUESTION ? "hang" : undefined));
  assert.equal((await tap(d)).status, 503);
  assert.equal((await tap(d, { text: "hello", mode: "steer" })).status, 200);
  assert.equal((await tap(d, pickBody('Go with option A: On (for "And the lamp?")', ask, "needs-other"))).status, 200);
  assert.deepEqual(queued(root), ["hello", 'Go with option A: On (for "And the lamp?")']);
  assert.deepEqual(states(root), ["undo"]);
  assert.equal(claimInbox(join(root, "s1")).length, 2, "pi takes the two queued ones");
  assert.equal(staged(root).length, 1, "and never the staged one");
});

test("two taps at the same moment: one message, one answer", async (t) => {
  const { root, host, d } = await setup(t);
  const got = await Promise.all([tap(d), tap(d, pickBody("Yes, install the relay"))]);
  assert.deepEqual(got.map((r) => r.status).sort(), [200, 409]);
  assert.equal(queued(root).length, 1);
  assert.equal(host.rows.length, 1);
  assert.equal(queued(root)[0], host.rows[0].options[host.rows[0].picked]);
});

test("a tap left behind for over a minute is never claimed or sent, only taken back", async (t) => {
  const root = madeUpChat([NEEDS]);
  const state = tempDir("needs-made-up-state-");
  leftBehind(root, 120_000);
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: state });
  t.after(() => d.stop("SIGKILL"));
  await until(() => states(root)[0] === "undo", "the tap to be taken back");
  const host = await fakeCards({ root, state });
  t.after(() => host.close());
  await until(() => host.asked("release").length, "the release");
  assert.equal(host.asked("claim").length, 0);
  assert.deepEqual(queued(root), []);
  assert.deepEqual(host.rows, []);
});

test("a five-hour-old tap with the server well at the start isn't sent either", async (t) => {
  const root = madeUpChat([NEEDS]);
  const host = await fakeCards({ root });
  t.after(() => host.close());
  leftBehind(root, 5 * 3_600_000);
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: host.state });
  t.after(() => d.stop("SIGKILL"));
  await until(() => host.asked("release").length || queued(root).length, "the release");
  assert.equal(host.asked("claim").length, 0);
  assert.deepEqual(queued(root), []);
});

test("fake host misses state: distinguish unavailable from unsupported", async t => {
  const { host, d } = await setup(t);
  host.rule(lost('state'));
  const state = JSON.parse((await http(d.port, 'GET', '/api/s/s1')).body);
  assert.equal(state.recordUnavailable, true);
});

test("the state asks the socket first and reads the chat's files after it", async (t) => {
  const { root, host, d } = await setup(t, [PLAIN]);
  host.rule(async (msg) => {
    if (msg.do !== "state") return;
    writeFileSync(join(root, "s1", "sections.json"), JSON.stringify([{ ...PLAIN.section, title: "New title" }]));
  });
  const said = JSON.parse((await http(d.port, "GET", "/api/s/s1")).body);
  assert.equal(said.sections[0].title, "New title");
});

// ── the page ──

const at = () => new Date(Date.now() - 1000).toISOString();
const ver = (s) => Date.parse(s.at) + 5;
function chat(card, { record, over, at: when = at() } = {}) {
  const section = { ...card.section, at: when, ...(over ? { over: true } : {}) };
  return { meta: { id: "s1", name: "Demo", cwd: "/tmp" }, live: true, activity: "done", acks: [], sections: [section], ...(record ? { record: record(section) } : {}) };
}
const open = (s) => ({ rev: "r", questions: [{ section: s.id, ask: ASK, version: ver(s), question: "?" }], cards: [] });
const answeredBy = (answered) => (s) => ({ rev: "r", questions: [], cards: [{ session: "s1", id: s.id, version: ver(s), answered }] });
const filesOf = (card) => ({ [card.section.file]: JSON.stringify(card.body) });
const OK_CARD = { section: { ...NEEDS.section }, body: { question: "The build is ready", options: [] } };

test("page: Got it on an open card archives it with the question's version", async () => {
  const state = chat(OK_CARD, { record: open });
  const p = await runPage({ state, files: filesOf(OK_CARD) });
  p.button(QUESTION, "Got it").click();
  await tick();
  assert.deepEqual(p.posts("/card"), [{ marks: [{ section: QUESTION, version: ver(state.sections[0]), archived: true }] }]);
});

for (const [name, record, post] of [
  ["the mark fails", open, () => ({ status: 503, body: "cards unavailable" })],
  ["there is no record", undefined, undefined],
]) {
  test(`page: Got it says so when ${name}, and the button stays`, async () => {
    const p = await runPage({ state: chat(OK_CARD, { record }), files: filesOf(OK_CARD), post });
    p.button(QUESTION, "Got it").click();
    await tick();
    assert.match(p.toast(), /Not saved: the inbox isn't available/);
    assert.ok(p.button(QUESTION, "Got it"));
  });
}

test("page: Move back says so when it fails", async () => {
  const archived = (s) => ({ rev: "r", questions: [], cards: [{ id: s.id, version: ver(s), archived: true }] });
  const p = await runPage({ state: chat(NEEDS, { record: archived }), files: filesOf(NEEDS), post: () => ({ status: 503, body: "x" }) });
  p.button(QUESTION, "Move back").click();
  await tick();
  assert.match(p.toast(), /Not saved: the inbox isn't available/);
  assert.ok(p.button(QUESTION, "Move back"));
});

test("page: Pick on an ordinary card sends pick too", async () => {
  const p = await runPage({ state: chat(PLAIN, { record: open }), files: filesOf(PLAIN) });
  p.button("port", "Pick").click();
  await tick(120);
  assert.deepEqual(p.posts("/send"), [{ text: 'Go with option A: 8080 (for "Which port?")', mode: "steer", pick: { section: "port", ask: ASK } }]);
});

test("page: an ordinary card that is over or answered has no Pick, and shows the words", async () => {
  const over = await runPage({ state: chat(PLAIN, { over: true }), files: filesOf(PLAIN) });
  assert.equal(over.button("port", "Pick"), undefined);
  assert.equal(over.card("port").textContent.includes("You answered"), false);
  const said = await runPage({ state: chat(PLAIN, { record: answeredBy({ text: "neither, use 7000" }) }), files: filesOf(PLAIN) });
  assert.equal(said.button("port", "Pick"), undefined);
  assert.match(said.card("port").textContent, /You answered: neither, use 7000/);
  const picked = await runPage({ state: chat(PLAIN, { record: answeredBy({ picked: 1, text: "9090" }) }), files: filesOf(PLAIN) });
  assert.match(picked.card("port").querySelector(".opt.chosen").textContent, /9090/);
});

test("page: a state without the record keeps the last one, so an answered card stays a line", async () => {
  const when = at();
  let record = answeredBy({ picked: 1, text: "Not now" });
  const p = await runPage({ state: () => chat(NEEDS, { record, at: when }), files: filesOf(NEEDS) });
  assert.match(p.card(QUESTION).textContent, /You answered: Not now/);
  record = undefined;
  await p.changed();
  assert.match(p.card(QUESTION).textContent, /You answered: Not now/);
  assert.equal(p.button(QUESTION, "Not now"), undefined);
});

test("page: a record that comes later than the card is used at the tap", async () => {
  const when = at();
  let record;
  const p = await runPage({ state: () => chat(NEEDS, { record, at: when }), files: filesOf(NEEDS) });
  record = open;
  await p.changed();
  p.button(QUESTION, "Not now").click();
  await tick(120);
  assert.deepEqual(p.posts("/send")[0].pick, { section: QUESTION, ask: ASK });
});

test("page: a card closed without a record loses its buttons at the next state", async () => {
  const when = at();
  let over = false;
  const p = await runPage({ state: () => chat(NEEDS, { over, at: when }), files: filesOf(NEEDS) });
  assert.ok(p.button(QUESTION, "Not now"));
  over = true;
  await p.changed();
  assert.equal(p.button(QUESTION, "Not now"), undefined);
});

test("page: no such question in the record at the tap: nothing is sent, the words, and a refresh", async () => {
  const p = await runPage({ state: chat(NEEDS, { record: () => ({ rev: "r", questions: [], cards: [] }) }), files: filesOf(NEEDS) });
  const before = p.states();
  p.button(QUESTION, "Not now").click();
  await tick(120);
  assert.deepEqual(p.posts("/send"), []);
  assert.equal(p.toast(), "The inbox is unavailable. Nothing was sent.");
  assert.equal(p.states(), before + 1);
  assert.ok(p.button(QUESTION, "Not now"), "the card works again");
});

for (const back of [false, true]) {
  test(`fake first lookup unavailable, retry ${back ? 'recovers' : 'fails'}`, async () => {
    const when = at();
    let now = { ...chat(NEEDS, { at: when }), recordUnavailable: true };
    const p = await runPage({ state: () => now, files: filesOf(NEEDS) });
    if (back) now = chat(NEEDS, { at: when, record: open });
    p.button(QUESTION, 'Not now').click();
    await tick(150);
    assert.deepEqual(p.posts('/send').map(m => m.pick), back ? [{ section: QUESTION, ask: ASK }] : []);
    if (!back) assert.match(p.toast(), /unavailable/);
  });
}

test('fake page opened while the host was away asks for the record at the tap', async () => {
  const when = at();
  let now = chat(NEEDS, { at: when });
  const p = await runPage({ state: () => now, files: filesOf(NEEDS) });
  now = chat(NEEDS, { at: when, record: () => ({ questions: [], cards: [{ id: QUESTION, over: true, answered: { text: 'Other' } }] }) });
  p.button(QUESTION, 'Not now').click();
  await tick(150);
  assert.deepEqual(p.posts('/send'), []);
  assert.match(p.toast(), /question changed/);
});

for (const row of [{ fold: 'open' }, { answered: { text: 'Other' } }]) {
  test(`fake ordinary card from before the record with only ${Object.keys(row)}`, async () => {
    const when = new Date(Date.now() - 50 * 60_000).toISOString();
    let now = chat(PLAIN, { at: when, record: () => ({ since: Date.parse(when), questions: [], cards: [] }) });
    const p = await runPage({ state: () => now, files: filesOf(PLAIN) });
    const button = p.button('port', 'Pick');
    now = chat(PLAIN, { at: when, record: () => ({ since: Date.parse(when), questions: [], cards: [{ id: 'port', ...row }] }) });
    await p.changed();
    (p.button('port', 'Pick') ?? button).click();
    await tick(150);
    assert.equal(p.posts('/send').length, row.fold ? 1 : 0);
  });
}

test('fake pruned ordinary question is not older than the record', async () => {
  const when = new Date(Date.now() - 60000).toISOString();
  const state = chat(PLAIN, { at: when, record: () => ({ since: Date.parse(when) - 1, questions: [], cards: [] }) });
  const p = await runPage({ state, files: filesOf(PLAIN) });
  p.button('port', 'Pick').click();
  await tick(150);
  assert.deepEqual(p.posts('/send'), []);
});

test("page: no record at all: today's message without pick", async () => {
  const p = await runPage({ state: chat(NEEDS), files: filesOf(NEEDS) });
  p.button(QUESTION, "Not now").click();
  await tick(120);
  assert.deepEqual(p.posts("/send"), [{ text: "Not now", mode: "steer" }]);
});

for (const [card, reply, text] of [
  [NEEDS, "Not now", "Not now"],
  [PLAIN, "Pick", 'Go with option A: 8080 (for "Which port?")'],
]) {
  for (const back of [false, true]) {
    test(`page: a ${card.section.needs ? "needs" : "ordinary"} card newer than the last record, ${back ? "the record is back at the tap" : "still no record"}: ${back ? "one pick" : "no send"}`, async () => {
      const id = card.section.id;
      const when = at();
      let now = { ...chat(card, { at: when, record: () => ({ rev: "r", questions: [], cards: [] }) }), sections: [] };
      const p = await runPage({ state: () => now, files: filesOf(card) });
      now = chat(card, { at: when });
      await p.changed();
      if (back) now = chat(card, { at: when, record: open });
      const before = p.states();
      const button = p.button(id, reply);
      button.click();
      button.click();
      await tick(150);
      assert.deepEqual(p.posts("/send"), back ? [{ text, mode: "steer", pick: { section: id, ask: ASK } }] : []);
      assert.doesNotMatch(p.toast(), /question changed/);
      assert.ok(p.states() > before);
    });
  }
}

test("page: a question replaced during the refresh at the tap is not the one he answered", async () => {
  const when = at();
  let now = { ...chat(NEEDS, { at: when, record: () => ({ rev: "r", questions: [], cards: [] }) }), sections: [] };
  const p = await runPage({ state: () => now, files: filesOf(NEEDS) });
  now = chat(NEEDS, { at: when });
  await p.changed();
  now = chat(NEEDS, { at: new Date(Date.parse(when) + 500).toISOString(), record: open });
  p.button(QUESTION, "Not now").click();
  await tick(150);
  assert.deepEqual(p.posts("/send"), []);
  assert.equal(p.toast(), "The question changed. Nothing was sent.");
});

test("page: an ordinary card the server never lists (older than its record) still sends today's message", async () => {
  const when = new Date(Date.now() - 50 * 60_000).toISOString();
  const p = await runPage({ state: chat(PLAIN, { at: when, record: () => ({ rev: "r", since: Date.parse(when), questions: [], cards: [] }) }), files: filesOf(PLAIN) });
  p.button("port", "Pick").click();
  await tick(120);
  assert.equal(p.posts("/send").length, 1);
  assert.equal(p.posts("/send")[0].pick, undefined);
});

test("page: an older state that arrives last isn't drawn", async () => {
  const when = at();
  let n = 0;
  const p = await runPage({
    state: async () => {
      const mine = ++n;
      if (mine === 2) await tick(150);
      return { ...chat(PLAIN, { at: when }), meta: { id: "s1", name: mine === 2 ? "Old" : "New", cwd: "/tmp" } };
    },
    files: filesOf(PLAIN),
  });
  void p.changed();
  await p.changed();
  await tick(250);
  assert.equal(n, 3);
  assert.equal(p.doc.title, "New · canvas");
});

test("page: a fold without a row is saved and comes back after a reload", async () => {
  const root = madeUpChat([PLAIN]);
  const host = await fakeCards({ root });
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: host.state });
  try {
    const when = at();
    const state = async () => ({ ...chat(PLAIN, { at: when }), record: JSON.parse((await http(d.port, "GET", "/api/s/s1")).body).record });
    const post = async (path, body) => {
      const r = await http(d.port, "POST", "/s/s1/card", body, POST);
      return { status: r.status, body: r.body };
    };
    const first = await runPage({ state, files: filesOf(PLAIN), post });
    first.card("port").querySelector(".chev").click();
    await until(() => host.asked("mark").length === 1, "the fold's mark");
    await tick();
    assert.deepEqual(host.asked("mark")[0].marks, [{ session: "s1", section: "port", fold: "shut" }]);
    const again = await runPage({ state, files: filesOf(PLAIN), post });
    await until(() => again.card("port"), "the card");
    assert.ok(again.card("port").classList.contains("collapsed"));
  } finally {
    await d.stop();
    await host.close();
  }
});

test("page: automatic cards and a page without a record send no fold", async () => {
  const auto = { section: { id: "auto-note", title: "Note", kind: "options", file: "auto-note.options", by: "auto" }, body: PLAIN_ASK_BODY };
  for (const [card, record] of [[auto, open], [PLAIN, undefined]]) {
    const p = await runPage({ state: chat(card, { record }), files: filesOf(card) });
    p.card(card.section.id).querySelector(".chev").click();
    await tick();
    assert.deepEqual(p.posts("/card"), []);
  }
});

test("page: a fold in the record moves the same card, without a flash or a rebuild", async () => {
  const when = at();
  let fold;
  const record = (s) => ({ ...open(s), cards: fold ? [{ id: s.id, version: ver(s), fold }] : [] });
  const p = await runPage({ state: () => chat(PLAIN, { record, at: when }), files: filesOf(PLAIN) });
  const el = p.card("port");
  el.querySelector(".chev").click();
  await tick();
  fold = "shut";
  await p.changed();
  assert.equal(p.card("port"), el, "his own fold keeps the element");
  assert.equal(el.classList.contains("unseen"), false);
  assert.ok(el.classList.contains("collapsed"));
  fold = "open";
  await p.changed();
  assert.equal(p.card("port"), el);
  assert.equal(el.classList.contains("collapsed"), false, "the phone opened it");
});

test("page: in Undo and on its way the card is the line; two taps are one POST; Undo brings the buttons back", async () => {
  const when = at();
  let record = open;
  const p = await runPage({
    state: () => chat(NEEDS, { record, at: when }),
    files: filesOf(NEEDS),
    undoMs: 200,
    post: () => {
      record = answeredBy({ picked: 1, text: "Not now" });
      return {};
    },
  });
  const reply = p.button(QUESTION, "Not now");
  reply.click();
  reply.click();
  assert.equal(p.button(QUESTION, "Not now"), undefined);
  assert.match(p.card(QUESTION).textContent, /You answered: Not now/);
  p.undo().click();
  await tick();
  assert.ok(p.button(QUESTION, "Not now"), "Undo brings the buttons back");
  assert.deepEqual(p.posts("/send"), []);
  const again = p.button(QUESTION, "Not now");
  again.click();
  again.click();
  await tick(350);
  assert.equal(p.posts("/send").length, 1);
  assert.doesNotMatch(p.toast(), /Already answered/);
  assert.match(p.card(QUESTION).textContent, /You answered: Not now/);
  assert.equal(p.button(QUESTION, "Not now"), undefined);
});

for (const [name, said, words] of [
  ["503", { status: 503, body: "the inbox didn't answer; tap again" }, /Not sent: the inbox didn't answer; tap again/],
  ["changed", { status: 409, body: { error: "the question changed" } }, /^The question changed\. Nothing was sent\.$/],
  ["answered in own words elsewhere", { status: 409, body: { error: "already answered", decided: { picked: 0, label: "Yes, install the relay", note: "after the backup", device: "iPad" } } }, /Already answered on iPad: Yes, install the relay \(after the backup\)/],
  ["unconfirmed", { status: 503, body: { error: "unconfirmed" } }, /^Not confirmed/],
]) {
  test(`page: a refusal (${name}) says so, asks for the state once and brings the buttons back`, async () => {
    const p = await runPage({ state: chat(NEEDS, { record: open }), files: filesOf(NEEDS), post: () => said });
    const before = p.states();
    p.button(QUESTION, "Not now").click();
    await tick(150);
    assert.match(p.toast(), words);
    assert.equal(p.states(), before + 1);
    assert.ok(p.button(QUESTION, "Not now"));
  });
}

test("page: a cut connection never says Not sent about an answer", async () => {
  const p = await runPage({
    state: chat(NEEDS, { record: open }),
    files: filesOf(NEEDS),
    post: () => {
      throw new Error("Failed to fetch");
    },
  });
  p.button(QUESTION, "Not now").click();
  await tick(150);
  assert.match(p.toast(), /^Not confirmed/);
  assert.ok(p.button(QUESTION, "Not now"));
});

test("page: the embedded read-only page keeps its buttons after a tap and posts nothing", async () => {
  const p = await runPage({ state: chat(PLAIN), files: filesOf(PLAIN), metas: EMBED });
  p.button("port", "Pick").click();
  await tick(120);
  assert.ok(p.button("port", "Pick"));
  assert.deepEqual(p.fetches.filter((f) => f.method === "POST"), []);
});

test("the closed line keeps the question and the answer apart", () => {
  const el = render.renderOptions(NEEDS.body, { needs: "blocked", answered: { picked: 0, text: "Go ahead" } });
  assert.equal(el.querySelector(".nc-said").textContent, "You answered: Go ahead");
  assert.equal(el.querySelector(".nc-cq").textContent, NEEDS.body.question);
  const closed = render.renderOptions(NEEDS.body, { needs: "blocked", over: true });
  assert.equal(closed.querySelector(".nc-said"), null);
});
