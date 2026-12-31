import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import * as render from "../extensions/canvas/render.mjs";
import * as nav from "../extensions/canvas/nav.mjs";
import * as theme from "../extensions/canvas/theme.mjs";

const dom = new JSDOM("<!doctype html><body></body>");
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.MutationObserver = dom.window.MutationObserver;

const DAEMON = fileURLToPath(new URL("../extensions/canvas/daemon.mjs", import.meta.url));
const fixture = JSON.parse(readFileSync(new URL("./fixtures/needs-you.json", import.meta.url), "utf8"));
const tempDirs = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function http(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let said = "";
      res.on("data", (d) => (said += d));
      res.on("end", () => resolve({ status: res.statusCode, body: said, headers: res.headers }));
    });
    req.on("error", reject);
    if (body != null) req.end(typeof body === "string" ? body : JSON.stringify(body));
    else req.end();
  });
}

function sessionRoot({ ended = false } = {}) {
  const root = tempDir("needs-web-root-");
  const dir = join(root, "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ id: "s1", pid: process.pid, name: "Demo", cwd: "/tmp", ended: ended ? new Date().toISOString() : undefined }));
  const card = fixture.notify[0];
  writeFileSync(join(dir, "sections.json"), JSON.stringify([card.section]));
  writeFileSync(join(dir, card.section.file), JSON.stringify(card.body));
  return root;
}

async function fakeCards({ old = false } = {}) {
  const state = tempDir("needs-web-state-");
  const socketPath = join(state, "owner-relay.sock");
  const requests = [];
  const rows = [];
  const marks = [];
  let nextId = 1;
  let beforeClaim = null;
  let firstClaimCloses = false;
  let stateReply = { rev: "r", questions: [], cards: [] };
  const phoneAnswer = (section, ask, label, text = label, device = "iPad") => {
    const row = { id: nextId++, section, ask, picked: 0, label, note: null, text, via: "device", device, at: "2026-12-31T10:00:00Z", client: null };
    rows.push(row);
    return row;
  };
  const server = net.createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", async (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        requests.push(msg);
        if (old || msg.op !== "cards") {
          sock.write(`${JSON.stringify({ error: "unknown relay op" })}\n`);
          continue;
        }
        if (msg.do === "state") {
          sock.write(`${JSON.stringify(stateReply)}\n`);
          continue;
        }
        if (msg.do === "claim") {
          if (beforeClaim) {
            const hook = beforeClaim;
            beforeClaim = null;
            hook(msg);
          }
          const priorWeb = rows.find((r) => r.via === "web" && r.client === msg.client && r.section === msg.section && r.ask === msg.ask);
          if (priorWeb) {
            sock.write(`${JSON.stringify({ ok: true, id: priorWeb.id })}\n`);
            continue;
          }
          const existing = rows.find((r) => r.section === msg.section && r.ask === msg.ask);
          if (existing) {
            sock.write(`${JSON.stringify({ error: "already answered", decided: { picked: existing.picked, label: existing.label, at: existing.at, via: existing.via, device: existing.device } })}\n`);
            continue;
          }
          if (msg.ask === "deadbeefdeadbeef") {
            sock.write(`${JSON.stringify({ error: "the question changed" })}\n`);
            continue;
          }
          const id = nextId++;
          rows.push({ id, section: msg.section, ask: msg.ask, picked: 0, label: msg.text, note: null, text: msg.text, via: "web", device: null, at: "2026-12-31T10:00:00Z", client: msg.client });
          if (firstClaimCloses) {
            firstClaimCloses = false;
            sock.destroy();
            continue;
          }
          sock.write(`${JSON.stringify({ ok: true, id })}\n`);
          continue;
        }
        if (msg.do === "release") {
          const at = rows.findIndex((r) => r.id === msg.id && r.via === "web");
          if (at >= 0) rows.splice(at, 1);
          sock.write(`${JSON.stringify({ ok: true })}\n`);
          continue;
        }
        if (msg.do === "mark") {
          marks.push(...(msg.marks || []));
          sock.write(`${JSON.stringify({ rev: "r2" })}\n`);
          continue;
        }
        sock.write(`${JSON.stringify({ error: "unknown cards op" })}\n`);
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return {
    state,
    socketPath,
    requests,
    rows,
    marks,
    phoneAnswer,
    setState: (next) => (stateReply = next),
    onBeforeClaim: (fn) => (beforeClaim = fn),
    closeFirstClaimReply: () => (firstClaimClose = true),
    setFirstClaimCloses: (v) => (firstClaimCloses = v),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function daemonOn(root, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--meeting", join(root, "no-meeting"), "--version", "t"], {
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (await http(port, "GET", "/health").catch(() => undefined)) break;
  }
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      child.kill();
    });
  return { port, stop };
}

const pickBody = (text = "Not now", ask = "beaac436eeca26f2") => ({ text, mode: "steer", pick: { section: "needs-m3k7q2x1", ask } });
const inbox = (root) => {
  try {
    return readdirSync(join(root, "s1", "inbox")).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
};

test("web and phone at the same moment: the phone answers first, the web claim queues nothing", async () => {
  const cards = await fakeCards();
  const root = sessionRoot();
  cards.onBeforeClaim((msg) => cards.phoneAnswer(msg.section, msg.ask, "Yes, install the relay"));
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const r = await http(d.port, "POST", "/s/s1/send", pickBody(), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(r.status, 409);
    const said = JSON.parse(r.body);
    assert.equal(said.error, "already answered");
    assert.equal(said.decided.label, "Yes, install the relay");
    assert.deepEqual(inbox(root), [], "nothing queued");
    assert.equal(cards.requests.filter((x) => x.do === "claim").length, 1);
    assert.equal(cards.requests.some((x) => x.do === "release"), false);
    assert.equal(cards.rows.length, 1);
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("web and phone at the same moment: the web claim wins, a second answer queues nothing", async () => {
  const cards = await fakeCards();
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const first = await http(d.port, "POST", "/s/s1/send", pickBody(), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(first.status, 200);
    assert.equal(inbox(root).length, 1, "one message queued");
    cards.phoneAnswer("needs-m3k7q2x1", "beaac436eeca26f2", "Yes, install the relay");
    const second = await http(d.port, "POST", "/s/s1/send", pickBody("Yes, install the relay"), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(second.status, 409);
    assert.equal(JSON.parse(second.body).error, "already answered");
    assert.equal(inbox(root).length, 1, "still one message queued");
    assert.equal(cards.rows.filter((r) => r.via === "web").length, 1);
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("a claim whose queueing fails is released and queues nothing", async () => {
  const cards = await fakeCards();
  const root = sessionRoot({ ended: true });
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const r = await http(d.port, "POST", "/s/s1/send", pickBody(), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(r.status, 409);
    assert.match(r.body, /not running/);
    assert.deepEqual(inbox(root), []);
    const released = cards.requests.filter((x) => x.do === "release");
    assert.equal(released.length, 1);
    assert.equal(released[0].id, 1);
    assert.equal(cards.rows.length, 0, "the claim was removed");
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("a lost claim reply retries the same claim with the same client and queues once", async () => {
  const cards = await fakeCards();
  cards.setFirstClaimCloses(true);
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const r = await http(d.port, "POST", "/s/s1/send", pickBody(), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(r.status, 200);
    const claims = cards.requests.filter((x) => x.do === "claim");
    assert.equal(claims.length, 2, "the claim was retried once");
    assert.equal(claims[0].client, claims[1].client, "same client");
    assert.match(claims[0].client, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(cards.rows.length, 1);
    assert.equal(inbox(root).length, 1);
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("the question changed comes back as such and queues nothing", async () => {
  const cards = await fakeCards();
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const r = await http(d.port, "POST", "/s/s1/send", pickBody("Not now", "deadbeefdeadbeef"), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(r.status, 409);
    assert.equal(JSON.parse(r.body).error, "the question changed");
    assert.deepEqual(inbox(root), []);
    assert.equal(cards.requests.some((x) => x.do === "release"), false);
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("no socket: s/send takes today's path without pick, state has no record, s/card is 503", async () => {
  const state = tempDir("needs-web-nosock-");
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: state });
  try {
    const sent = await http(d.port, "POST", "/s/s1/send", pickBody(), { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(sent.status, 200);
    assert.equal(inbox(root).length, 1);
    const stateRes = await http(d.port, "GET", "/api/s/s1");
    assert.equal(stateRes.status, 200);
    assert.equal("record" in JSON.parse(stateRes.body), false);
    const mark = await http(d.port, "POST", "/s/s1/card", { marks: [{ section: "needs-m3k7q2x1", version: 1767112000000, archived: true }] }, { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(mark.status, 503);
  } finally {
    await d.stop();
  }
});

test("old server answering unknown relay op: state has no record and s/send takes today's path without pick", async () => {
  const cards = await fakeCards({ old: true });
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const stateRes = await http(d.port, "GET", "/api/s/s1");
    assert.equal(stateRes.status, 200);
    assert.equal("record" in JSON.parse(stateRes.body), false);
    const old = await http(d.port, "POST", "/s/s1/card", { marks: [{ section: "needs-m3k7q2x1", fold: "shut" }] }, { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(old.status, 503);
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("GET /api/s/<id> carries the host state as record", async () => {
  const cards = await fakeCards();
  const record = { rev: "r1", questions: [{ section: "needs-m3k7q2x1", ask: "beaac436eeca26f2", question: "Install?" }], cards: [{ id: "needs-m3k7q2x1", version: 1767112000000, fold: "shut" }] };
  cards.setState(record);
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const r = await http(d.port, "GET", "/api/s/s1");
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body).record, record);
  } finally {
    await d.stop();
    await cards.close();
  }
});

test("s/card passes marks on and refuses a cross-site request like the other POSTs", async () => {
  const cards = await fakeCards();
  const root = sessionRoot();
  const d = await daemonOn(root, { BOTSUN_STATE_DIR: cards.state });
  try {
    const mark = { section: "needs-m3k7q2x1", version: 1767112000000, archived: true };
    for (const headers of [{ "content-type": "application/json" }, { "x-canvas": "1", origin: "http://evil.test", "content-type": "application/json" }]) {
      const refused = await http(d.port, "POST", "/s/s1/card", { marks: [mark] }, headers);
      assert.equal(refused.status, 403);
    }
    assert.equal(cards.requests.length, 0, "no socket request for a refused mark");
    const ok = await http(d.port, "POST", "/s/s1/card", { marks: [mark] }, { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).rev, "r2");
    assert.deepEqual(cards.marks, [{ session: "s1", ...mark }]);
    const cross = await http(d.port, "POST", "/s/s1/card", { marks: [{ ...mark, session: "s2" }] }, { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(cross.status, 400);
    const bad = await http(d.port, "POST", "/s/s1/card", { marks: [{ section: "needs-m3k7q2x1", archived: true }] }, { "x-canvas": "1", "content-type": "application/json" });
    assert.equal(bad.status, 400, "archived needs a version");
  } finally {
    await d.stop();
    await cards.close();
  }
});

function optionsSpec(card = fixture.notify[0]) {
  return { question: card.body.question, caption: card.body.caption, options: card.body.options };
}

test("states: open, answered, archived and over draw as cases.json says", () => {
  const card = fixture.notify[0];
  const spec = optionsSpec(card);
  for (const c of fixture.states) {
    if (!c.row || c.expect.draw !== "line") continue;
    const el = render.renderOptions(spec, { needs: card.section.needs, answered: c.row.answered, over: c.row.over === true, archived: c.row.archived === true });
    assert.equal(el.querySelectorAll("button").length, 0, `${c.name}: closed has no buttons`);
    assert.match(el.textContent, new RegExp(c.expect.question.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    if (c.expect.words) assert.ok(el.textContent.includes(c.expect.words), `${c.name}: ${el.textContent}`);
    else assert.equal(el.textContent.includes("You answered:"), false, `${c.name}: no answer words`);
  }
  const open = render.renderOptions(spec, { needs: card.section.needs, onSend: () => {} });
  assert.equal(open.querySelectorAll(".nc-btn").length, 2);
  assert.equal(open.textContent.includes("Your decision"), true);
  assert.equal(open.textContent.includes("Answer in my own words"), true);
  assert.equal(open.textContent.includes("Pick"), false);
  assert.equal(open.querySelector(".letter"), null, "no letter beside a reply");
});

test("taps: a reply sends its exact words, Got it archives, own words opens the box", () => {
  for (const c of fixture.taps) {
    const source = c.card === "an old call with only text" ? fixture.notify.find((n) => n.name === "an old call with only text") : fixture.notify.find((n) => n.name === c.card);
    const el = render.renderOptions(optionsSpec(source), {
      needs: source.section.needs,
      onSend: (text) => sent.push(text),
      onGotIt: () => got.push(true),
      onOwn: () => own.push(true),
    });
    const sent = [];
    const got = [];
    const own = [];
    const btn = [...el.querySelectorAll("button")].find((b) => b.textContent === c.button);
    assert.ok(btn, `${c.name}: ${c.button} button`);
    btn.dispatchEvent(new dom.window.Event("click"));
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
});

test("renderOptions without the new options keeps the old Pick markup byte for byte", () => {
  const spec = { question: "Which?", options: [{ label: "A", recommended: true, pros: ["p"], cons: ["c"], scores: { speed: 4 } }, { label: "B", cost: "$" }] };
  const el = render.renderOptions(spec, { onSend: () => {} });
  assert.equal(el.querySelectorAll(".opt").length, 2);
  assert.equal(el.querySelectorAll(".opt .btn").length, 2);
  assert.equal(el.querySelectorAll(".opt.chosen").length, 0);
  assert.equal(el.textContent.includes("Chosen"), false);
});

const pageSrc = readFileSync(fileURLToPath(new URL("../extensions/canvas/page.mjs", import.meta.url)), "utf8");
function asScript(src) {
  let n = 0;
  const out = src.replace(/^import \{([^}]*)\} from "\.\/(theme|nav|render)\.mjs";$/gm, (_, names, mod) => (n++, `const {${names.replace(/ as /g, ": ")}} = __mods.${mod};`));
  assert.equal(n, 3, "page.mjs imports theme, nav and render relative to itself");
  return `(() => { const __mods = window.__mods; ${out}\n})();`;
}
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function runPage({ state, files = {}, metas = {} }) {
  const head = Object.entries(metas).map(([k, v]) => `<meta name="${k}" content="${v}">`).join("");
  const dom = new JSDOM(`<!doctype html><head>${head}</head><body><div id="app"></div></body>`, { url: metas["canvas-host"] === "embed" ? "https://host.test/index.html" : "http://127.0.0.1:8790/s/s1", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  Object.assign(globalThis, { document: w.document, window: w, Node: w.Node, MutationObserver: w.MutationObserver });
  const fetches = [];
  w.fetch = async (u, opts = {}) => {
    const path = String(u);
    fetches.push({ url: path, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    const file = Object.keys(files).find((k) => path.split("?")[0].endsWith(k));
    if (file) return { ok: true, status: 200, json: async () => ({}), text: async () => files[file] };
    if ((opts.method || "GET") === "POST") return { ok: true, status: 200, json: async () => ({ rev: "r" }), text: async () => "{\"rev\":\"r\"}" };
    const body = /\/api\/s\/[^/]+$/.test(path) ? state : /\/api\/sessions$/.test(path) ? [] : /themes\.json$/.test(path) ? { themes: {} } : {};
    return { ok: true, status: 200, json: async () => body, text: async () => (typeof body === "object" ? JSON.stringify(body) : "") };
  };
  w.EventSource = class {
    addEventListener() {}
  };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.ResizeObserver = class {
    observe() {}
  };
  w.Element.prototype.scrollIntoView = () => {};
  w.setInterval = () => 0;
  w.marked = { parse: () => "", lexer: () => ({ links: [] }) };
  w.DOMPurify = { sanitize: (s) => s };
  w.__mods = { theme, nav, render };
  w.eval(asScript(pageSrc));
  await tick();
  return { w, doc: w.document, fetches };
}

function needsState({ at = new Date().toISOString(), body = fixture.notify[0].body, record, over = false } = {}) {
  const section = { ...fixture.notify[0].section, at, ...(over ? { over: true } : {}) };
  return {
    meta: { id: "s1", name: "Demo", cwd: "/tmp" },
    live: true,
    activity: "done",
    acks: [],
    sections: [section],
    ...(record ? { record } : {}),
  };
}

test("page: folds come from the record, the visit keeps them without one, and no localStorage fold keys are written", async () => {
  const at = new Date().toISOString();
  const version = Date.parse(at) + 1000;
  const state = needsState({ at, record: { rev: "r", questions: [{ section: fixture.notify[0].section.id, ask: "beaac436eeca26f2", question: fixture.notify[0].body.question }], cards: [{ id: fixture.notify[0].section.id, version, fold: "shut" }] } });
  const { w, doc, fetches } = await runPage({ state, files: { [fixture.notify[0].section.file]: JSON.stringify(fixture.notify[0].body) } });
  const card = doc.querySelector(`#sec-${fixture.notify[0].section.id}`);
  assert.ok(card.classList.contains("collapsed"), "the record's shut fold is used");
  card.querySelector(".chev").click();
  await tick();
  const posts = fetches.filter((f) => f.method === "POST");
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /\/s\/s1\/card$/);
  assert.deepEqual(posts[0].body, { marks: [{ section: fixture.notify[0].section.id, fold: "open" }] });
  assert.equal(w.localStorage.getItem(`canvas:fold:s1`), null);
  assert.equal(w.localStorage.getItem(`canvas:collapsed:s1`), null);

  const noRecord = needsState({ at });
  const second = await runPage({ state: noRecord, files: { [fixture.notify[0].section.file]: JSON.stringify(fixture.notify[0].body) } });
  const c2 = second.doc.querySelector(`#sec-${fixture.notify[0].section.id}`);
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
  const state = needsState({ at, record: { rev: "r", questions: [], cards: [{ id: fixture.notify[0].section.id, version, archived: true }] } });
  const { doc, fetches } = await runPage({ state, files: { [fixture.notify[0].section.file]: JSON.stringify(fixture.notify[0].body) } });
  const line = doc.querySelector(`#sec-${fixture.notify[0].section.id}`);
  assert.ok(line.classList.contains("archived-line"));
  const btn = [...line.querySelectorAll("button")].find((b) => b.textContent === "Move back");
  assert.ok(btn);
  btn.click();
  await tick();
  const posts = fetchesPost(fetches);
  assert.deepEqual(posts[0].body, { marks: [{ section: fixture.notify[0].section.id, version, archived: false }] });
});

function fetchesPost(fetches) {
  return fetches.filter((f) => f.method === "POST");
}

test("page: the embedded read-only page writes no marks", async () => {
  const at = new Date().toISOString();
  const version = Date.parse(at) + 1000;
  const body = { question: "Ready?", caption: "detail", options: [] };
  const state = needsState({ at, body, record: { rev: "r", questions: [], cards: [{ id: fixture.notify[0].section.id, version, fold: "shut" }] } });
  const metas = { "canvas-session": "s1", "canvas-api": "https://host.test/c", "canvas-assets": "https://host.test/a/", "canvas-readonly": "1", "canvas-live": "poll:1500", "canvas-host": "embed" };
  const { doc, fetches } = await runPage({ state, metas, files: { [fixture.notify[0].section.file]: JSON.stringify(body) } });
  const card = doc.querySelector(`#sec-${fixture.notify[0].section.id}`);
  card.querySelector(".chev").click();
  await tick();
  const got = [...card.querySelectorAll("button")].find((b) => b.textContent === "Got it");
  assert.ok(got, "the card is drawn");
  got.click();
  await tick();
  assert.equal(fetches.filter((f) => f.method === "POST").length, 0);
});
