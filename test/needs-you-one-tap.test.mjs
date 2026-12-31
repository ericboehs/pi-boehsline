// One tap on the web canvas is one answer to that question. Made-up chats in
// temporary folders, the host socket faked in a temporary home.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const settledFiles = (root) => until(() => staged(root).length === 0, "the staged file to go");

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
  host.rule(null);
  await until(() => host.rows.length === 0, "the claim to be released");
  await settledFiles(root);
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
  await settledFiles(root);
  assert.deepEqual(queued(root), ["Yes, install the relay"]);
  assert.deepEqual(host.rows.map((r) => r.options[r.picked]), ["Yes, install the relay"]);
});

test("both replies lost, then the same reply at once: the stored client is used again", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rule(null);
  assert.equal((await tap(d)).status, 200);
  await sleep(1500);
  assert.deepEqual(queued(root), ["Not now"]);
  assert.equal(host.rows.length, 1, "the sent answer stays recorded");
  assert.equal(new Set(host.asked("claim").map((r) => r.client)).size, 1);
  assert.equal(host.asked("release").length, 0);
  assert.deepEqual(staged(root), []);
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
  assert.deepEqual(staged(box.root).map((n) => n.split(".").pop()), ["undo"]);
  assert.equal(box.host.rows.length, 1);
  box.host.rule(null);
  await box.restart();
  await until(() => box.host.rows.length === 0, "the release");
  await settledFiles(box.root);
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
  assert.deepEqual(staged(root), []);
});

test("an ended chat: refused before anything is claimed", async (t) => {
  const { root, host, d } = await setup(t, [NEEDS], { ended: true });
  const r = await tap(d);
  assert.equal(r.status, 409);
  assert.match(r.body, /not running/);
  assert.equal(host.asked("claim").length, 0);
  assert.deepEqual([queued(root), staged(root)], [[], []]);
});

test("a claim released too late stays with the server: the web shows the question open, and the same words go once", async (t) => {
  const { root, host, d } = await setup(t);
  host.rule(lost("claim"));
  assert.equal((await tap(d)).status, 503);
  host.rows[0].at -= 120_000;
  const id = host.rows[0].id;
  host.rule(null);
  await until(() => staged(root)[0]?.endsWith(".kept"), "the late release");
  assert.equal(host.rows.length, 1);
  const seen = await record(d);
  assert.equal(seen.questions[0]?.ask, ASK, "not answered: nothing was sent");
  assert.equal(seen.cards.some((c) => c.answered), false);
  const other = await tap(d, pickBody("Yes, install the relay"));
  assert.equal(other.status, 409);
  assert.deepEqual(JSON.parse(other.body), { error: "kept", text: "Not now" });
  assert.deepEqual(queued(root), []);
  assert.equal((await tap(d)).status, 200);
  assert.deepEqual(queued(root), ["Not now"]);
  assert.deepEqual(host.rows.map((r) => r.id), [id]);
  assert.deepEqual(staged(root), []);
  assert.equal((await record(d)).cards[0].answered.text, "Not now");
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
  assert.deepEqual(staged(root).map((n) => n.split(".").pop()), ["undo"]);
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

test("a tap left behind for over a minute with the server away is taken back, not sent late", async (t) => {
  const root = madeUpChat([NEEDS]);
  const state = tempDir("needs-made-up-state-");
  const dir = join(root, "s1", "inbox");
  mkdirSync(dir);
  writeFileSync(join(dir, ".1767112000000000000-abcdef12.pick"), JSON.stringify({ text: "Not now", mode: "steer", section: QUESTION, ask: ASK, client: "11111111-1111-4111-8111-111111111111", at: new Date(Date.now() - 120_000).toISOString() }));
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: state });
  t.after(() => d.stop("SIGKILL"));
  await until(() => staged(root)[0]?.endsWith(".undo"), "the tap to be taken back");
  const host = await fakeCards({ root, state });
  t.after(() => host.close());
  await settledFiles(root);
  assert.deepEqual(queued(root), []);
  assert.deepEqual(host.rows, []);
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
  assert.equal(p.toast(), "The question changed. Nothing was sent.");
  assert.equal(p.states(), before + 1);
  assert.ok(p.button(QUESTION, "Not now"), "the card works again");
});

test("page: no record at all: today's message without pick", async () => {
  const p = await runPage({ state: chat(NEEDS), files: filesOf(NEEDS) });
  p.button(QUESTION, "Not now").click();
  await tick(120);
  assert.deepEqual(p.posts("/send"), [{ text: "Not now", mode: "steer" }]);
});

test("page: an ordinary card the server never lists (older than its record) still sends today's message", async () => {
  const when = new Date(Date.now() - 50 * 60_000).toISOString();
  const p = await runPage({ state: chat(PLAIN, { at: when, record: () => ({ rev: "r", questions: [], cards: [] }) }), files: filesOf(PLAIN) });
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
  ["kept", { status: 409, body: { error: "kept", text: "Not now" } }, /earlier answer “Not now”, which was never sent/],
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
