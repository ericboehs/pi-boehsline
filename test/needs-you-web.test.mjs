import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";

import { ASK, daemonOn, fakeCards, http, madeUpChat, pickBody, POST, QUESTION, queued, removeTempDirs, staged, tap, tempDir } from "./helpers/fake-cards.mjs";
import { EMBED, render, runPage, tick } from "./helpers/canvas-page.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/needs-you.json", import.meta.url), "utf8"));
const CARD = fixture.notify[0];
after(removeTempDirs);

/** The made-up chat with the fixture's first card, its host socket and a canvas daemon. */
async function setup(t, { ended = false, old = false } = {}) {
  const root = madeUpChat([CARD], { ended });
  const cards = await fakeCards({ root, old });
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  t.after(async () => {
    await d.stop();
    await cards.close();
  });
  return { root, cards, d };
}

test("web and phone at the same moment: the phone answers first, the web claim queues nothing", async (t) => {
  const { root, cards, d } = await setup(t);
  cards.rule((msg) => {
    if (msg.do === "claim") cards.phoneAnswer(QUESTION, "Yes, install the relay");
  });
  const r = await tap(d);
  assert.equal(r.status, 409);
  const said = JSON.parse(r.body);
  assert.equal(said.error, "already answered");
  assert.equal(said.decided.label, "Yes, install the relay");
  assert.deepEqual(queued(root), [], "nothing queued");
  assert.equal(cards.asked("claim").length, 1);
  assert.equal(cards.asked("release").length, 0);
  assert.equal(cards.rows.length, 1);
});

test("web and phone at the same moment: the web claim wins, a second answer queues nothing", async (t) => {
  const { root, cards, d } = await setup(t);
  const first = await tap(d);
  assert.equal(first.status, 200);
  assert.equal(queued(root).length, 1, "one message queued");
  const second = await tap(d, pickBody("Yes, install the relay"));
  assert.equal(second.status, 409);
  assert.equal(JSON.parse(second.body).error, "already answered");
  assert.equal(JSON.parse(second.body).decided.label, "Not now");
  assert.equal(queued(root).length, 1, "still one message queued");
  assert.equal(cards.rows.filter((r) => r.via === "web").length, 1);
});

test("a chat that takes no messages: nothing is claimed, nothing is queued", async (t) => {
  const { root, cards, d } = await setup(t, { ended: true });
  const r = await tap(d);
  assert.equal(r.status, 409);
  assert.match(r.body, /not running/);
  assert.deepEqual(queued(root), []);
  assert.equal(cards.asked("claim").length, 0, "it is staged first, so there is no claim to release");
  assert.equal(cards.asked("release").length, 0);
  assert.equal(cards.rows.length, 0);
});

test("a lost claim reply retries the same claim with the same client and queues once", async (t) => {
  const { root, cards, d } = await setup(t);
  let n = 0;
  cards.rule((msg, answer) => {
    if (msg.do !== "claim" || n++) return;
    answer(msg);
    return "close";
  });
  const r = await tap(d);
  assert.equal(r.status, 200);
  const claims = cards.asked("claim");
  assert.equal(claims.length, 2, "the claim was retried once");
  assert.equal(claims[0].client, claims[1].client, "same client");
  assert.match(claims[0].client, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(cards.rows.length, 1);
  assert.equal(queued(root).length, 1);
});

test("the question changed comes back as such and queues nothing", async (t) => {
  const { root, cards, d } = await setup(t);
  const r = await tap(d, pickBody("Not now", "deadbeefdeadbeef"));
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(r.body).error, "the question changed");
  assert.deepEqual([queued(root), staged(root)], [[], []]);
  assert.equal(cards.asked("release").length, 0);
});

test("no socket: a known pick cannot become plain text, state has no record, s/card is 503", async (t) => {
  const root = madeUpChat([CARD]);
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: tempDir("needs-made-up-nosock-") });
  t.after(() => d.stop());
  const sent = await tap(d);
  assert.equal(sent.status, 503);
  assert.deepEqual(queued(root), []);
  assert.deepEqual(staged(root), []);
  const plain = await http(d.port, "POST", "/s/s1/send", { text: "Not now", mode: "steer" }, POST);
  assert.equal(plain.status, 200);
  assert.equal(queued(root).length, 1);
  const stateRes = await http(d.port, "GET", "/api/s/s1");
  assert.equal(stateRes.status, 200);
  assert.equal("record" in JSON.parse(stateRes.body), false);
  const mark = await http(d.port, "POST", "/s/s1/card", { marks: [{ section: QUESTION, version: 1767112000000, archived: true }] }, POST);
  assert.equal(mark.status, 503);
});

test("old server answering unknown relay op: state has no record and s/send takes today's path without pick", async (t) => {
  const { root, d } = await setup(t, { old: true });
  const stateRes = await http(d.port, "GET", "/api/s/s1");
  assert.equal(stateRes.status, 200);
  assert.equal("record" in JSON.parse(stateRes.body), false);
  const sent = await tap(d);
  assert.equal(sent.status, 200);
  assert.deepEqual(queued(root), ["Not now"]);
  const mark = await http(d.port, "POST", "/s/s1/card", { marks: [{ section: QUESTION, fold: "shut" }] }, POST);
  assert.equal(mark.status, 503);
});

test("GET /api/s/<id> carries the host state as record", async (t) => {
  const { cards, d } = await setup(t);
  let said;
  cards.marks.set(QUESTION, { fold: "shut" });
  cards.rule((msg, answer) => (said = answer(msg)));
  const r = await http(d.port, "GET", "/api/s/s1");
  assert.equal(r.status, 200);
  assert.equal(said.questions.length, 1);
  assert.equal(said.cards[0].fold, "shut");
  assert.deepEqual(JSON.parse(r.body).record, said);
});

test("s/card passes marks on and refuses a cross-site request like the other POSTs", async (t) => {
  const { cards, d } = await setup(t);
  const mark = { section: QUESTION, version: 1767112000000, archived: true };
  for (const headers of [{ "content-type": "application/json" }, { "x-canvas": "1", origin: "http://evil.test", "content-type": "application/json" }]) {
    const refused = await http(d.port, "POST", "/s/s1/card", { marks: [mark] }, headers);
    assert.equal(refused.status, 403);
  }
  assert.equal(cards.requests.length, 0, "no socket request for a refused mark");
  const ok = await http(d.port, "POST", "/s/s1/card", { marks: [mark] }, POST);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).rev, "r2");
  assert.deepEqual(cards.asked("mark")[0].marks, [{ session: "s1", ...mark }]);
  const cross = await http(d.port, "POST", "/s/s1/card", { marks: [{ ...mark, session: "s2" }] }, POST);
  assert.equal(cross.status, 400);
  const bad = await http(d.port, "POST", "/s/s1/card", { marks: [{ section: QUESTION, archived: true }] }, POST);
  assert.equal(bad.status, 400, "archived needs a version");
});

function optionsSpec(card = CARD) {
  return { question: card.body.question, caption: card.body.caption, options: card.body.options };
}

test("states: open, answered, archived and over draw as cases.json says", () => {
  const spec = optionsSpec();
  for (const c of fixture.states) {
    if (!c.row || c.expect.draw !== "line") continue;
    const el = render.renderOptions(spec, { needs: CARD.section.needs, answered: c.row.answered, over: c.row.over === true, archived: c.row.archived === true });
    assert.equal(el.querySelectorAll("button").length, 0, `${c.name}: closed has no buttons`);
    assert.match(el.textContent, new RegExp(c.expect.question.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    if (c.expect.words) assert.ok(el.textContent.includes(c.expect.words), `${c.name}: ${el.textContent}`);
    else assert.equal(el.textContent.includes("You answered:"), false, `${c.name}: no answer words`);
  }
  const open = render.renderOptions(spec, { needs: CARD.section.needs, onSend: () => {} });
  assert.equal(open.querySelectorAll(".nc-btn").length, 2);
  assert.equal(open.textContent.includes("Your decision"), true);
  assert.equal(open.textContent.includes("Answer in my own words"), true);
  assert.equal(open.textContent.includes("Pick"), false);
  assert.equal(open.querySelector(".letter"), null, "no letter beside a reply");
});

test("taps: a reply sends its exact words, Got it archives, own words opens the box", () => {
  for (const c of fixture.taps) {
    const source = fixture.notify.find((n) => n.name === c.card);
    const sent = [];
    const got = [];
    const own = [];
    const el = render.renderOptions(optionsSpec(source), {
      needs: source.section.needs,
      onSend: (text) => sent.push(text),
      onGotIt: () => got.push(true),
      onOwn: () => own.push(true),
    });
    const btn = [...el.querySelectorAll("button")].find((b) => b.textContent === c.button);
    assert.ok(btn, `${c.name}: ${c.button} button`);
    btn.dispatchEvent(new window.Event("click"));
    if (c.message) assert.deepEqual(sent, [c.message]);
    else assert.deepEqual(sent, []);
    if (c.button === "Got it") assert.deepEqual(got, [true]);
    if (c.button === "Answer in my own words") assert.deepEqual(own, [true]);
  }
});

test("markup in question, detail and replies stays text", () => {
  const spec = { question: "<b>Q</b> & <img src=x onerror=alert(1)>", caption: "<script>bad()</script>", options: [{ label: "<i>Yes</i>", pick: "<i>Yes</i>" }, { label: "No" }] };
  const el = render.renderOptions(spec, { needs: "decision", onSend: () => {} });
  assert.equal(el.querySelector("b, img, script, i"), null);
  assert.ok(el.textContent.includes("<b>Q</b>"));
  assert.ok(el.textContent.includes("<script>bad()</script>"));
  assert.ok(el.textContent.includes("<i>Yes</i>"));
  const closed = render.renderOptions(spec, { needs: "decision", answered: { picked: 0, text: "<u>ok</u>" } });
  assert.equal(closed.querySelector("u"), null);
  assert.ok(closed.textContent.includes("<u>ok</u>"));
  const plain = render.renderOptions(spec, { answered: { text: "<u>ok</u>" } });
  assert.equal(plain.querySelector("u"), null);
  assert.ok(plain.textContent.includes("You answered: <u>ok</u>"));
});

test("renderOptions without the new options keeps the old Pick markup byte for byte", () => {
  const spec = { question: "Which?", options: [{ label: "A", recommended: true, pros: ["p"], cons: ["c"], scores: { speed: 4 } }, { label: "B", cost: "$" }] };
  const el = render.renderOptions(spec, { onSend: () => {} });
  assert.equal(el.querySelectorAll(".opt").length, 2);
  assert.equal(el.querySelectorAll(".opt .btn").length, 2);
  assert.equal(el.querySelectorAll(".opt.chosen").length, 0);
  assert.equal(el.textContent.includes("Chosen"), false);
  assert.equal(el.textContent.includes("You answered"), false);
});

const FILES = { [CARD.section.file]: JSON.stringify(CARD.body) };
function needsState({ at = new Date().toISOString(), record } = {}) {
  return { meta: { id: "s1", name: "Demo", cwd: "/tmp" }, live: true, activity: "done", acks: [], sections: [{ ...CARD.section, at }], ...(record ? { record } : {}) };
}

test("page: folds come from the record, the visit keeps them without one, and no localStorage fold keys are written", async () => {
  const at = new Date().toISOString();
  const version = Date.parse(at) + 1000;
  const state = needsState({ at, record: { rev: "r", questions: [{ section: QUESTION, version, ask: ASK, question: CARD.body.question }], cards: [{ id: QUESTION, version, fold: "shut" }] } });
  const { w, card, fetches } = await runPage({ state, files: FILES });
  assert.ok(card(QUESTION).classList.contains("collapsed"), "the record's shut fold is used");
  card(QUESTION).querySelector(".chev").click();
  await tick();
  const posts = fetches.filter((f) => f.method === "POST");
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /\/s\/s1\/card$/);
  assert.deepEqual(posts[0].body, { marks: [{ section: QUESTION, fold: "open" }] });
  assert.equal(w.localStorage.getItem(`canvas:fold:s1`), null);
  assert.equal(w.localStorage.getItem(`canvas:collapsed:s1`), null);

  const second = await runPage({ state: needsState({ at }), files: FILES });
  const c2 = second.card(QUESTION);
  c2.querySelector(".chev").click();
  await tick();
  assert.equal(second.fetches.filter((f) => f.method === "POST").length, 0, "no record: the fold lasts for the visit only");
  assert.equal(c2.classList.contains("collapsed"), true, "the fold works for the visit");
  c2.querySelector(".chev").click();
  assert.equal(c2.classList.contains("collapsed"), false);
  assert.equal(second.w.localStorage.getItem(`canvas:fold:s1`), null);
});

test("page: an archived card is one line with Move back, which sends the opposite mark", async () => {
  const at = new Date().toISOString();
  const version = Date.parse(at) + 1000;
  const state = needsState({ at, record: { rev: "r", questions: [], cards: [{ id: QUESTION, version, archived: true }] } });
  const { card, button, posts } = await runPage({ state, files: FILES });
  assert.ok(card(QUESTION).classList.contains("archived-line"));
  const btn = button(QUESTION, "Move back");
  assert.ok(btn);
  btn.click();
  await tick();
  assert.deepEqual(posts("/card")[0], { marks: [{ section: QUESTION, version, archived: false }] });
});

test("page: the embedded read-only page writes no marks", async () => {
  const at = new Date().toISOString();
  const version = Date.parse(at) + 1000;
  const body = { question: "Ready?", caption: "detail", options: [] };
  const state = needsState({ at, record: { rev: "r", questions: [], cards: [{ id: QUESTION, version, fold: "shut" }] } });
  const { card, button, fetches } = await runPage({ state, metas: EMBED, files: { [CARD.section.file]: JSON.stringify(body) } });
  card(QUESTION).querySelector(".chev").click();
  await tick();
  assert.match(card(QUESTION).textContent, /Ready\?.*Open this card in chat\./s);
  assert.equal(button(QUESTION, "Got it"), undefined);
  assert.equal(button(QUESTION, "Answer in my own words"), undefined);
  assert.equal(fetches.filter((f) => f.method === "POST").length, 0);
});
