/**
 * The canvas page's embedding seam (extensions/canvas/README.md, "Embedding the
 * page"): canvasConfig / canvasUrls in nav.mjs, and page.mjs itself run in
 * jsdom with canned routes, under the daemon's defaults and under an embedding
 * host's <meta> tags (read-only, polled, its own API and asset bases).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM, VirtualConsole } from "jsdom";
import * as nav from "../extensions/canvas/nav.mjs";
import * as render from "../extensions/canvas/render.mjs";
import * as theme from "../extensions/canvas/theme.mjs";

const { canvasConfig, canvasUrls } = nav;
const metaOf = (tags) => (name) => tags[name] ?? "";
const SEC = { id: "notes", title: "Notes", kind: "markdown", file: "notes.md", at: "2026-10-28T14:00:00.000Z" };

// ── config and URL helpers ──

test("canvasConfig: no tags (the daemon's shell) is the daemon's routes", () => {
  const cfg = canvasConfig(metaOf({}), "/s/abc%20d");
  assert.deepEqual(cfg, { session: "abc d", api: "", assets: "/assets/", readonly: false, poll: 0, embed: false });
  assert.equal(canvasConfig(metaOf({}), "/").session, "", "the index");
  const u = canvasUrls(cfg);
  assert.equal(u.apiUrl("/api/s/s1"), "/api/s/s1");
  assert.equal(u.apiUrl("/api/events"), "/api/events");
  assert.equal(u.assetUrl("vendor/highlight.js"), "/assets/vendor/highlight.js");
  assert.equal(u.assetUrl("themes.json"), "/assets/themes.json");
  assert.equal(u.bodyUrl("s1", SEC), "/s/s1/f/notes.md?v=2026-10-28T14%3A00%3A00.000Z");
  assert.equal(u.bodyUrl("s1", SEC, false), "/s/s1/f/notes.md");
});

test("canvasUrls.pageUrl: a section's /s/<id>/f/<file> link moves under an embedding host's API base, nothing else does", () => {
  const daemon = canvasUrls(canvasConfig(metaOf({}), "/s/s1"));
  for (const u of ["/s/s1/f/shot-0123456789ab.png", "/s/s1/f/cur-0123456789ab.txt#diff", "/s/s2", "https://x.test/a", "#top", ""]) assert.equal(daemon.pageUrl(u), u, `the daemon's page: ${u} unchanged`);
  const host = canvasUrls(canvasConfig(metaOf({ "canvas-api": "/device/sessions/s1/canvas-live" })));
  assert.equal(host.pageUrl("/s/s1/f/shot-0123456789ab.png"), "/device/sessions/s1/canvas-live/s/s1/f/shot-0123456789ab.png");
  assert.equal(host.pageUrl("/s/s1/f/cur-0123456789ab.txt#diff"), "/device/sessions/s1/canvas-live/s/s1/f/cur-0123456789ab.txt#diff", "the fragment rides along");
  for (const u of ["/s/s2", "/s/s1/", "/s/s1/f/", "//evil.test/s/s1/f/x.png", "/sx/s1/f/a.png", "https://x.test/s/s1/f/a.png", "s/s1/f/a.png", "data:image/png;base64,AA", "#top"]) {
    assert.equal(host.pageUrl(u), u, `${u}: not a section file link, left alone`);
  }
  // A ".." segment would climb above the API base once the browser resolves it.
  for (const u of ["/s/../f/x.png", "/s/s1/f/../../x.png", "/s/./f/a.png", "/s/s1/f/..", "/s/s1/f/.../x.png", "/s/s1/f/a.png/../../b"]) {
    assert.equal(host.pageUrl(u), u, `${u}: never climbed out of the API base`);
  }
  assert.equal(host.pageUrl("/s/s1/f/x.png?v=1#top"), "/device/sessions/s1/canvas-live/s/s1/f/x.png?v=1#top", "a query and a fragment still ride along");
  assert.equal(host.pageUrl(null), null);
  // A configured session narrows the same rule: another session's file, a nested
  // path, and an encoded slash are not section links at all.
  const scoped = canvasUrls(canvasConfig(metaOf({ "canvas-api": "/device/sessions/s1/canvas-live", "canvas-session": "s1" })));
  assert.equal(scoped.pageUrl("/s/s1/f/shot-0123456789ab.png"), "/device/sessions/s1/canvas-live/s/s1/f/shot-0123456789ab.png");
  for (const u of ["/s/s2/f/shot-0123456789ab.png", "/s/s1/f/sub/x.png", "/s/s1/f/%2f..%2fx.png", "/s/s1/f/x%2F..%2Fy.png", "/s/s1/f/Upper.PNG", "/s/s1/f/x.png%2f..%2f"])
    assert.equal(scoped.pageUrl(u), u, `${u}: not this session's flat section file`);
});

test("canvasConfig: an embedding host's tags rewrite the bases, session, liveness and mode", () => {
  const cfg = canvasConfig(metaOf({ "canvas-session": "s9", "canvas-api": "botsun://canvas/", "canvas-assets": "/bundle/canvas", "canvas-readonly": "1", "canvas-live": "poll:2000", "canvas-host": "embed" }), "/index.html");
  assert.deepEqual(cfg, { session: "s9", api: "botsun://canvas", assets: "/bundle/canvas/", readonly: true, poll: 2000, embed: true });
  const u = canvasUrls(cfg);
  assert.equal(u.apiUrl("/api/s/s9"), "botsun://canvas/api/s/s9");
  assert.equal(u.assetUrl("vendor/mermaid.js"), "/bundle/canvas/vendor/mermaid.js");
  assert.equal(u.bodyUrl("s9", SEC), "botsun://canvas/s/s9/f/notes.md?v=2026-10-28T14%3A00%3A00.000Z");
  assert.equal(canvasConfig(metaOf({ "canvas-live": "poll:5" })).poll, 250, "a poll floor");
  assert.equal(canvasConfig(metaOf({ "canvas-live": "nonsense" })).poll, 0, "anything else is the event stream");
  assert.equal(canvasConfig(metaOf({ "canvas-readonly": "true" })).readonly, false, "only 1 turns read-only on");
});

// ── page.mjs in jsdom ──

const pageSrc = readFileSync(fileURLToPath(new URL("../extensions/canvas/page.mjs", import.meta.url)), "utf8");
const windows = [];
after(() => windows.forEach((w) => w.close()));
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// jsdom's own "not implemented: navigation" (a click on a link the page leaves to
// the browser) is expected in these tests: forward the console, not that.
const pageConsole = new VirtualConsole();
for (const m of ["log", "info", "warn", "error", "debug"]) pageConsole.on(m, (...args) => console[m](...args));

/** The module's imports, as destructuring from the real modules (jsdom runs no ES modules). */
function asScript(src) {
  let n = 0;
  const out = src.replace(/^import \{([^}]*)\} from "\.\/(theme|nav|render)\.mjs";$/gm, (_, names, mod) => (n++, `const {${names.replace(/ as /g, ": ")}} = __mods.${mod};`));
  assert.equal(n, 3, "page.mjs imports theme, nav and render relative to itself");
  return `(() => { const __mods = window.__mods; ${out}\n})();`;
}

// A fresh section: an old one starts folded, and a folded one doesn't load its body.
const FRESH = { ...SEC, at: new Date().toISOString() };
const freshBody = (base) => `${base}/s/s1/f/notes.md?v=${encodeURIComponent(FRESH.at)}`;
const STATE = {
  meta: { id: "s1", name: "Demo", cwd: "/tmp/demo" },
  live: true,
  tmux: true,
  activity: "done",
  status: { goal: "Ship it", now: "Waiting", at: "2026-10-28T14:00:00.000Z" },
  reply: { text: "Done.", at: "2026-10-28T14:00:00.000Z", next: ["Run the tests"] },
  acks: [],
  sections: [FRESH],
  watch: null,
  meeting: { kind: "list", id: "", recent: [], at: "2026-10-28T14:00:00.000Z" },
};

async function runPage({ url, metas = {}, bridge = false, state = STATE, md = null, files = {} }) {
  const head = Object.entries(metas)
    .map(([k, v]) => `<meta name="${k}" content="${v}">`)
    .join("");
  const dom = new JSDOM(`<!doctype html><head>${head}</head><body><div id="app"></div></body>`, { url, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: pageConsole });
  const w = dom.window;
  windows.push(w);
  // render.mjs runs in this realm and reaches for document/window/Node.
  Object.assign(globalThis, { document: w.document, window: w, Node: w.Node });
  const fetches = [];
  w.fetch = async (u, opts = {}) => {
    fetches.push({ url: String(u), method: opts.method || "GET" });
    const path = String(u);
    const file = Object.keys(files).find((k) => path.split("?")[0].endsWith(k));
    if (file) return { ok: true, status: 200, json: async () => ({}), text: async () => files[file] };
    const body = /\/api\/s\/[^/]+$/.test(path) ? state : /\/api\/sessions$/.test(path) ? [] : /themes\.json$/.test(path) ? { themes: {} } : {};
    return { ok: true, status: 200, json: async () => body, text: async () => (typeof body === "object" ? "# Notes\n\nhello" : "") };
  };
  const streams = [];
  w.EventSource = class {
    constructor(u) {
      streams.push(String(u));
    }
    addEventListener() {}
  };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.ResizeObserver = class {
    observe() {}
  };
  w.Element.prototype.scrollIntoView = () => {};
  const intervals = [];
  const realInterval = w.setInterval.bind(w);
  w.setInterval = (fn, ms) => (intervals.push({ fn, ms }), realInterval(() => {}, 1e9));
  const sent = [];
  if (bridge) w.webkit = { messageHandlers: { canvasSend: { postMessage: (m) => sent.push(m) } } };
  // marked and DOMPurify are the shell's globals: md is what any markdown parses to.
  if (md != null) {
    w.marked = { parse: () => md, lexer: () => ({ links: [] }) };
    w.DOMPurify = { sanitize: (s) => s };
  }
  w.__mods = { theme, nav, render };
  w.eval(asScript(pageSrc));
  await tick();
  return { w, doc: w.document, fetches, streams, intervals, sent };
}

test("page, default config: the daemon's routes, an event stream, the send box", async () => {
  const { doc, fetches, streams, intervals } = await runPage({ url: "http://127.0.0.1:8790/s/s1" });
  await tick(450); // the banner's session list is debounced 400 ms
  const urls = fetches.map((f) => f.url);
  assert.ok(urls.includes("/api/s/s1"), "the state route");
  assert.ok(urls.includes(freshBody("")), "the section body");
  assert.ok(urls.includes("/assets/themes.json") || !urls.some((u) => u.includes("themes.json")), "themes.json, if asked, from /assets/");
  assert.ok(urls.includes("/api/sessions"), "the session list for the banner");
  assert.deepEqual(streams, ["/api/events"]);
  assert.ok(intervals.some((i) => i.ms === 30_000), "the 30 s safety refresh beside the stream");
  assert.ok(doc.querySelector(".talk-in"), "the send box");
  assert.ok(doc.querySelector("button.next-btn"), "Next steps are buttons");
  assert.ok(doc.querySelector(".btn.clip"), "the clippy button");
  assert.ok(doc.querySelector("a.back"), "All sessions");
  assert.ok(doc.querySelector("h1 .name-btn"), "the info panel's button");
  assert.ok(doc.querySelector(".card[data-kind=meeting]"), "the meeting widget");
});

const EMBED = { "canvas-session": "s1", "canvas-api": "https://host.test/c", "canvas-assets": "https://host.test/a/", "canvas-readonly": "1", "canvas-live": "poll:1500", "canvas-host": "embed" };

test("page, embedded read-only and polled: host URLs, no POST, no send box, setInterval not EventSource", async () => {
  const { w, doc, fetches, streams, intervals } = await runPage({ url: "https://host.test/index.html", metas: EMBED });
  await tick(450); // past the banner's debounce: it must not ask for the session list
  const urls = fetches.map((f) => f.url);
  assert.ok(urls.includes("https://host.test/c/api/s/s1"), "the state route under the API base");
  assert.ok(urls.includes(freshBody("https://host.test/c")), "the body under the API base");
  for (const u of urls) assert.match(u, /^https:\/\/host\.test\/(c|a)\//, `${u}: every request goes to the host's bases`);
  assert.ok(!urls.some((u) => /\/api\/(sessions|peers|meeting|system-theme)|\/info$/.test(u)), "no daemon-only routes");
  assert.deepEqual(streams, [], "no EventSource");
  assert.ok(!intervals.some((i) => i.ms === 30_000), "the poll replaces the stream's 30 s safety refresh");
  const poll = intervals.find((i) => i.ms === 1500);
  assert.ok(poll, "the state route on a 1500 ms timer");
  const before = fetches.length;
  poll.fn();
  await tick();
  assert.ok(fetches.slice(before).some((f) => f.url === "https://host.test/c/api/s/s1"), "each tick re-reads the state");

  assert.equal(doc.querySelector(".talk-in"), null, "no send box");
  assert.equal(doc.querySelector("button.next-btn"), null, "Next steps are text");
  assert.ok(doc.querySelector(".next-btn"), "but still shown");
  assert.equal(doc.querySelector(".btn.clip"), null, "no clippy");
  assert.equal(doc.querySelector(".btn.follow"), null, "no follow tmux");
  assert.equal(doc.querySelector("a.back"), null, "no session list link");
  assert.equal(doc.querySelector(".name-btn"), null, "no info panel");
  assert.equal(doc.querySelector(".card[data-kind=meeting]"), null, "no meeting widget");
  assert.ok(w.document.documentElement.classList.contains("canvas-ro"), "the review gutter is off");
  assert.ok(doc.querySelector("#sec-notes"), "the section itself shows");
  assert.ok(fetches.every((f) => f.method === "GET"), "never a POST");
});

test("page: no Background jobs card or Contents entry (Botsun's feed), unless the state says showJobs", async () => {
  const JOBS = { id: "auto-jobs", title: "Background jobs", kind: "jobs", file: "auto-jobs.jobs", at: new Date(Date.now() + 1000).toISOString(), by: "auto" };
  for (const metas of [{}, EMBED]) {
    const { doc, fetches } = await runPage({ url: metas === EMBED ? "https://host.test/index.html" : "http://127.0.0.1:8790/s/s1", metas, state: { ...STATE, sections: [JOBS, FRESH] } });
    assert.equal(doc.querySelector("#sec-auto-jobs"), null, "no card");
    assert.equal(doc.querySelector(".card[data-kind=jobs]"), null);
    assert.ok(![...doc.querySelectorAll(".toc a")].some((a) => /Background jobs/.test(a.textContent)), "no Contents entry");
    assert.ok(!fetches.some((f) => f.url.includes("auto-jobs")), "its body is never fetched");
    assert.ok(doc.querySelector("#sec-notes"), "the other section shows");
  }
  const { doc } = await runPage({ url: "http://127.0.0.1:8790/s/s1", state: { ...STATE, showJobs: true, sections: [JOBS, FRESH] } });
  assert.ok(doc.querySelector("#sec-auto-jobs"), "PI_CANVAS_SHOW_JOBS=1: the card again");
});

test("page, read-only with a host bridge: Next steps post {text} to it, still no POST", async () => {
  const { doc, fetches, sent } = await runPage({ url: "https://host.test/index.html", metas: EMBED, bridge: true });
  const b = doc.querySelector("button.next-btn");
  assert.ok(b, "a Send button again");
  assert.equal(doc.querySelector(".talk-in"), null, "but still no send box");
  b.click();
  await new Promise((r) => setTimeout(r, 3200)); // the undo window
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ text: "Run the tests" }]);
  assert.ok(fetches.every((f) => f.method === "GET"), "never a POST");
});

for (const notice of [true, false]) {
  test(`fake globe ${notice ? 'notice points to chat' : 'choice carries its version'}`, async () => {
    const at = new Date().toISOString();
    const version = Date.parse(at) + 7;
    const state = { ...STATE, sections: [{ id: 'ask', kind: 'options', needs: 'decision', at, file: 'ask.options' }], record: { questions: [{ section: 'ask', version, ask: 'abc' }] } };
    const files = { 'ask.options': JSON.stringify({ question: 'Ready?', options: notice ? [] : [{ label: 'Yes', pick: 'Go' }, { label: 'No' }] }) };
    const { doc, sent } = await runPage({ url: 'https://host.test/index.html', metas: EMBED, bridge: true, state, files });
    const card = doc.querySelector('#sec-ask');
    if (notice) {
      assert.doesNotMatch(card.textContent, /Got it|Answer in my own words/);
      assert.match(card.textContent, /in chat/);
    } else {
      card.querySelector('.nc-btn').click();
      await tick(3200);
      assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ text: 'Go', section: 'ask', version }]);
    }
  });
}

test("page: a section's new done list redraws its card, and the handled item leaves the deck", async () => {
  const spec = {
    type: "triage-deck",
    layout: "list",
    title: "Triage",
    items: [
      { id: "ev-1", source: "email", from: "Dana Park", title: "Sign-off", actions: [{ role: "archive", label: "Archive", direct: { op: "mail.archive", account: "acme", id: "7" } }] },
      { id: "ev-2", source: "email", from: "Sam Rivera", title: "Standup notes", actions: [{ role: "archive", label: "Archive", direct: { op: "mail.archive", account: "acme", id: "8" } }] },
    ],
  };
  const at = new Date(Date.now() - 60_000).toISOString();
  const state = { ...STATE, sections: [{ id: "inbox", title: "Inbox", kind: "widget", file: "inbox.widget", at }] };
  const { doc, intervals } = await runPage({ url: "https://host.test/index.html", metas: EMBED, state, files: { "inbox.widget": JSON.stringify(spec) } });
  await tick();
  const card = () => doc.querySelector("#sec-inbox");
  assert.equal(card().querySelectorAll(".cw-deck-item").length, 2, "both items, from the stored spec");

  state.sections[0].done = [{ id: "ev-1", op: "mail.archive" }];
  intervals.find((i) => i.ms === 1500).fn();
  await tick(150);
  assert.equal(card().querySelectorAll(".cw-deck-item").length, 1, "the same card redraws without the handled item");
  assert.doesNotMatch(card().textContent, /Sign-off/);
  assert.match(card().querySelector(".cw-deck-count").textContent, /1 left/);

  state.sections[0].done = [{ id: "ev-1", op: "mail.archive" }, { id: "ev-2", op: "mail.archive" }];
  intervals.find((i) => i.ms === 1500).fn();
  await tick(150);
  assert.equal(card().querySelector(".cw-deck-done")?.textContent, "All caught up");
});

test("page: a done-list change reaches a live deck in place, so a queued action keeps its Undo", async () => {
  const spec = {
    type: "triage-deck",
    layout: "list",
    title: "Triage",
    items: [
      { id: "ev-1", source: "email", from: "Dana Park", title: "Sign-off", actions: [{ role: "archive", label: "Archive", direct: { op: "mail.archive", account: "acme", id: "7" } }] },
      { id: "ev-2", source: "email", from: "Sam Rivera", title: "Standup notes", actions: [{ role: "archive", label: "Archive", direct: { op: "mail.archive", account: "acme", id: "8" } }] },
    ],
  };
  const at = new Date(Date.now() - 60_000).toISOString();
  const state = { ...STATE, sections: [{ id: "inbox", title: "Inbox", kind: "widget", file: "inbox.widget", at }] };
  const { w, doc, intervals, fetches } = await runPage({ url: "http://127.0.0.1:8790/s/s1", state, files: { "inbox.widget": JSON.stringify(spec) } });
  await tick();
  const realFetch = globalThis.fetch;
  globalThis.fetch = w.fetch;
  try {
    const card = () => doc.querySelector("#sec-inbox");
    const el = card();
    const archive = () => [...card().querySelectorAll(".cw-deck-ia-archive")];
    const toast = () => card().querySelector(".cw-deck-toast");
    const undo = () => card().querySelector(".cw-deck-undo");
    const posts = () => fetches.filter((f) => f.method === "POST");

    const btns = archive();
    btns[0].click();
    await tick();
    btns[1].click();
    await tick();
    assert.equal(posts().length, 1, "the second click commits the first action at once");
    assert.match(toast().textContent, /Handled Standup notes/, "the second action waits in its own window");
    assert.equal(undo().hidden, false);

    state.sections[0].done = [{ id: "ev-1", op: "mail.archive" }];
    intervals.find((i) => i.ms === 30_000).fn();
    await tick(150);
    assert.equal(card(), el, "the same card element, not a rebuilt one");
    assert.doesNotMatch(card().textContent, /Sign-off/, "the recorded item leaves the deck");
    assert.equal(posts().length, 1, "the broadcast did not flush the queued action");
    assert.equal(toast().hidden, false, "its toast is still up");
    assert.match(toast().textContent, /Handled Standup notes/);
    assert.equal(undo().hidden, false, "and its Undo is still there");

    await tick(3200);
    assert.equal(posts().length, 2, "its own window closes and the action runs");
    state.record = { cards: [{ id: 'inbox', version: Date.parse(at), archived: true }] };
    intervals.find((i) => i.ms === 30_000).fn();
    await tick(150);
    assert.match(card().textContent, /Move back/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("page, image popup: every screenshot on the page, ‹ › and h/l step, a counter, ? lists the keys, q closes", async () => {
  const { w, doc } = await runPage({ url: "http://127.0.0.1:8790/s/s1" });
  // jsdom has no showModal: open/close with the attribute and fire "close" like a browser.
  w.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new w.Event("close"));
  };
  for (const n of [1, 2, 3]) doc.body.append(Object.assign(doc.createElement("img"), { className: "shot", src: `/s/s1/f/shot-${n}.png`, alt: `Shot ${n}` }));
  const key = (k) => doc.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true }));
  doc.querySelectorAll("img.shot")[1].dispatchEvent(new w.MouseEvent("click", { bubbles: true, button: 0 }));
  const d = doc.querySelector("dialog.modal");
  const pos = () => d.querySelector(".pos").textContent;
  const title = () => d.querySelector("header .title").textContent;
  assert.equal(d.hasAttribute("open"), true);
  assert.deepEqual([title(), pos()], ["Shot 2", "2 / 3"]);
  assert.equal(d.querySelectorAll(".mstep").length, 2, "‹ › at the image's edges");
  d.querySelector(".mstep.next").click();
  assert.deepEqual([title(), pos()], ["Shot 3", "3 / 3"]);
  key("l");
  assert.equal(pos(), "1 / 3", "wraps around");
  key("h");
  key("ArrowLeft");
  assert.equal(pos(), "2 / 3");
  // j k, Ctrl-d Ctrl-u, gg G scroll the popup's body (jsdom has no layout, so the body is the scroller).
  const scrolled = [];
  w.Element.prototype.scrollBy = function (_x, y) {
    scrolled.push([this.className, y]);
  };
  key("j");
  key("k");
  doc.dispatchEvent(new w.KeyboardEvent("keydown", { key: "d", ctrlKey: true, bubbles: true }));
  key("d"); // without Ctrl: nothing
  assert.deepEqual(scrolled.map(([c, y]) => [c, Math.sign(y)]), [["mbody", 1], ["mbody", -1], ["mbody", 0]]);
  const body = d.querySelector(".mbody");
  body.scrollTop = 40;
  key("g");
  key("g");
  assert.equal(body.scrollTop, 0, "gg: the top");
  key("?");
  assert.match(d.querySelector(".mhelp")?.textContent ?? "", /previous \/ next/);
  assert.match(d.querySelector(".mhelp").textContent, /top \/ bottom/);
  key("q");
  assert.equal(d.querySelector(".mhelp"), null, "q closes the key list first");
  assert.equal(d.hasAttribute("open"), true);
  key("q");
  assert.equal(d.hasAttribute("open"), false, "then the popup");
});

// pi-canvas's auto sections link their files root-relative (/s/<id>/f/...): right on the daemon's
// page, a refused load in a host's. A data: URL for the image: render.mjs checks imgSrc with a
// realm-bound instanceof, so a page.mjs regex never passes in this harness (canvas-render covers
// the img rewrite itself).
const FILES_MD =
  '<table><tbody><tr><td><a href="/s/s1/f/cur-0123456789ab.txt#diff"><code>a.rb</code></a></td><td>1 edit</td></tr>' +
  '<tr><td><a href="/s/s1/f/diff-ba9876543210.patch"><code>b.rb</code></a></td><td>written</td></tr></tbody></table>' +
  '<div class="gallery"><figure><a href="/s/s1/f/shot-0123456789ab.png"><img src="data:image/png;base64,iVBORw0KGgo=" alt="shot"></a><figcaption>shot</figcaption></figure></div>' +
  '<p><a href="/s/s2">another canvas</a> <a href="https://example.test/x">out</a></p>';
const PATCH = "--- a/a.rb\n+++ b/a.rb\n@@ -1 +1,2 @@\n a\n+b\n";
const LINK_FILES = { "cur-0123456789ab.txt": "a\nb\n", "diff-0123456789ab.patch": PATCH, "diff-ba9876543210.patch": PATCH };

function modalStubs(w) {
  w.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new w.Event("close"));
  };
}

const LIVE_BASE = "https://host.test/device/sessions/s1/canvas-live";

test("page, embedded: Files changed and Screenshots links go under the API base, and a row's Diff and File load from there", async () => {
  const metas = { ...EMBED, "canvas-api": LIVE_BASE };
  const { w, doc, fetches } = await runPage({ url: LIVE_BASE, metas, md: FILES_MD, files: LINK_FILES });
  modalStubs(w);
  const hrefs = [...doc.querySelectorAll("#sec-notes .md a")].map((a) => a.getAttribute("href"));
  assert.deepEqual(hrefs, [`${LIVE_BASE}/s/s1/f/cur-0123456789ab.txt#diff`, `${LIVE_BASE}/s/s1/f/diff-ba9876543210.patch`, `${LIVE_BASE}/s/s1/f/shot-0123456789ab.png`, "/s/s2", "https://example.test/x"]);
  const before = fetches.length;
  doc.querySelector("#sec-notes .md a").dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await tick();
  const d = doc.querySelector("dialog.modal");
  assert.ok(d?.hasAttribute("open"), "the Files changed modal");
  assert.deepEqual(fetches.slice(before).map((f) => f.url), [`${LIVE_BASE}/s/s1/f/diff-0123456789ab.patch`], "the diff, from the host");
  assert.equal(d.querySelector("a.open").getAttribute("href"), `${LIVE_BASE}/s/s1/f/diff-0123456789ab.patch`);
  assert.equal(d.querySelector(".mbody .err"), null, "no load error");
  assert.equal(d.querySelector(".pos")?.textContent, "1 / 2", "both rows step in the modal");
  const tabs = [...d.querySelectorAll(".segs .seg")];
  assert.deepEqual(tabs.map((b) => b.textContent), ["Diff", "File"]);
  tabs[1].click();
  await tick();
  assert.equal(fetches.at(-1).url, `${LIVE_BASE}/s/s1/f/cur-0123456789ab.txt`, "the copy, from the host, without #diff");
  assert.equal(d.querySelector("a.open").getAttribute("href"), `${LIVE_BASE}/s/s1/f/cur-0123456789ab.txt`);
  assert.equal(d.querySelector(".mbody .err"), null);
  for (const f of fetches) assert.ok(f.url.startsWith(`${LIVE_BASE}/`) || f.url.startsWith("https://host.test/a/"), `${f.url}: only the host's bases`);
});

test("page, the daemon's own: the same links are unchanged and load root-relative", async () => {
  const { w, doc, fetches } = await runPage({ url: "http://127.0.0.1:8790/s/s1", md: FILES_MD, files: LINK_FILES });
  modalStubs(w);
  const hrefs = [...doc.querySelectorAll("#sec-notes .md a")].slice(0, 3).map((a) => a.getAttribute("href"));
  assert.deepEqual(hrefs, ["/s/s1/f/cur-0123456789ab.txt#diff", "/s/s1/f/diff-ba9876543210.patch", "/s/s1/f/shot-0123456789ab.png"]);
  const before = fetches.length;
  doc.querySelector("#sec-notes .md a").dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await tick();
  assert.deepEqual(fetches.slice(before).map((f) => f.url), ["http://127.0.0.1:8790/s/s1/f/diff-0123456789ab.patch"]);
  assert.equal(doc.querySelector("dialog.modal .mbody .err"), null);
});

test("page, embedded with its API on another origin: Files changed rows still open from there", async () => {
  // The page is one origin, its host's API base another: both are the page's own to load.
  const metas = { ...EMBED, "canvas-api": "https://api.test/c" };
  const { w, doc, fetches } = await runPage({ url: "https://host.test/index.html", metas, md: FILES_MD, files: LINK_FILES });
  modalStubs(w);
  const hrefs = [...doc.querySelectorAll("#sec-notes .md a")].map((a) => a.getAttribute("href"));
  assert.equal(hrefs[0], "https://api.test/c/s/s1/f/cur-0123456789ab.txt#diff");
  const before = fetches.length;
  doc.querySelector("#sec-notes .md a").dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  await tick();
  assert.deepEqual(fetches.slice(before).map((f) => f.url), ["https://api.test/c/s/s1/f/diff-0123456789ab.patch"], "the diff loads from the API origin");
  assert.equal(doc.querySelector("dialog.modal .mbody .err"), null, "no load error");
});

// A section file link on another origin: a link like any other, never something the page fetches.
const OTHER_MD =
  '<table><tbody><tr><td><a href="https://evil.test/s/s1/f/cur-0123456789ab.txt#diff"><code>a.rb</code></a></td></tr>' +
  '<tr><td><a href="//evil.test/s/s1/f/diff-ba9876543210.patch"><code>b.rb</code></a></td></tr></tbody></table>';

// A link on the API's own origin but outside its base, and one on the page's
// origin outside /s/: a host answers both, and neither is this page's file.
const OUTSIDE_MD =
  '<table><tbody><tr><td><a href="https://api.test/other/f/cur-0123456789ab.txt#diff"><code>a.rb</code></a></td></tr>' +
  '<tr><td><a href="/other/s/s1/f/diff-ba9876543210.patch"><code>b.rb</code></a></td></tr></tbody></table>';

test("page: a Files changed link on the API's origin but outside its base is left to the browser", async () => {
  const metas = { ...EMBED, "canvas-api": "https://api.test/c" };
  const { w, doc, fetches } = await runPage({ url: "https://host.test/index.html", metas, md: OUTSIDE_MD, files: LINK_FILES });
  modalStubs(w);
  const links = [...doc.querySelectorAll("#sec-notes .md a")];
  assert.deepEqual(links.map((a) => a.getAttribute("href")), ["https://api.test/other/f/cur-0123456789ab.txt#diff", "/other/s/s1/f/diff-ba9876543210.patch"]);
  const before = fetches.length;
  for (const a of links) {
    const ev = new w.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    a.dispatchEvent(ev);
    await tick();
    assert.equal(ev.defaultPrevented, false, `${a.href}: the page does not open it`);
    assert.equal(doc.querySelector("dialog.modal"), null, `${a.href}: no Files changed modal`);
  }
  assert.deepEqual(fetches.slice(before).map((f) => f.url), [], "nothing was fetched");
});

test("page: a Files changed link on another origin is left to the browser, never fetched", async () => {
  const { w, doc, fetches } = await runPage({ url: "http://127.0.0.1:8790/s/s1", md: OTHER_MD, files: LINK_FILES });
  modalStubs(w);
  const links = [...doc.querySelectorAll("#sec-notes .md a")];
  assert.deepEqual(links.map((a) => a.getAttribute("href")), ["https://evil.test/s/s1/f/cur-0123456789ab.txt#diff", "//evil.test/s/s1/f/diff-ba9876543210.patch"]);
  const before = fetches.length;
  for (const a of links) {
    const ev = new w.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    a.dispatchEvent(ev);
    await tick();
    assert.equal(ev.defaultPrevented, false, `${a.href}: the page does not open it`);
    assert.equal(doc.querySelector("dialog.modal"), null, `${a.href}: no Files changed modal`);
  }
  assert.deepEqual(fetches.slice(before).map((f) => f.url), [], "nothing was fetched, from that origin or any other");
});
