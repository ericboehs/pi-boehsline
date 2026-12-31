// The real page.mjs in jsdom on made-up state: `state` is a function asked once
// per /api/s/<id> request (it may return a promise), `post` answers the POSTs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const first = new JSDOM("<!doctype html><body></body>").window;
Object.assign(globalThis, { window: first, document: first.document, Node: first.Node, MutationObserver: first.MutationObserver });

export const render = await import("../../extensions/canvas/render.mjs");
const nav = await import("../../extensions/canvas/nav.mjs");
const theme = await import("../../extensions/canvas/theme.mjs");
const pageSrc = readFileSync(fileURLToPath(new URL("../../extensions/canvas/page.mjs", import.meta.url)), "utf8");

export const EMBED = { "canvas-session": "s1", "canvas-api": "https://host.test/c", "canvas-assets": "https://host.test/a/", "canvas-readonly": "1", "canvas-live": "poll:1500", "canvas-host": "embed" };
export const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

function asScript(src) {
  let n = 0;
  const out = src.replace(/^import \{([^}]*)\} from "\.\/(theme|nav|render)\.mjs";$/gm, (_, names, mod) => (n++, `const {${names.replace(/ as /g, ": ")}} = __mods.${mod};`));
  assert.equal(n, 3, "page.mjs imports theme, nav and render relative to itself");
  return `(() => { const __mods = window.__mods; ${out}\n})();`;
}

/** `undoMs` stands in for the 3 s an answer waits in Undo. */
export async function runPage({ state, files = {}, metas = {}, post = () => ({}), undoMs = 40 }) {
  const head = Object.entries(metas).map(([k, v]) => `<meta name="${k}" content="${v}">`).join("");
  const dom = new JSDOM(`<!doctype html><head>${head}</head><body><div id="app"></div></body>`, { url: metas["canvas-host"] === "embed" ? "https://host.test/index.html" : "http://127.0.0.1:8790/s/s1", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  Object.assign(globalThis, { document: w.document, window: w, Node: w.Node, MutationObserver: w.MutationObserver });
  const fetches = [];
  const reply = (status, body) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: status < 400, status, statusText: "", json: async () => JSON.parse(text), text: async () => text };
  };
  w.fetch = async (u, opts = {}) => {
    const path = String(u);
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    fetches.push({ url: path, method, body });
    const file = Object.keys(files).find((k) => path.split("?")[0].endsWith(k));
    if (file) return reply(200, files[file]);
    if (method === "POST") {
      const said = await post(path, body);
      return reply(said.status ?? 200, said.body ?? { rev: "r", id: "1-a" });
    }
    if (/\/api\/s\/[^/]+$/.test(path)) return reply(200, typeof state === "function" ? await state() : state);
    if (/\/api\/sessions$/.test(path)) return reply(200, []);
    return reply(200, /themes\.json$/.test(path) ? { themes: {} } : {});
  };
  const listeners = {};
  w.EventSource = class {
    addEventListener(name, fn) {
      listeners[name] = fn;
    }
  };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.ResizeObserver = class {
    observe() {}
  };
  w.Element.prototype.scrollIntoView = () => {};
  w.setInterval = () => 0;
  const wait = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...rest) => wait(fn, ms === 3000 ? undoMs : ms, ...rest);
  w.marked = { parse: () => "", lexer: () => ({ links: [] }) };
  w.DOMPurify = { sanitize: (s) => s };
  w.__mods = { theme, nav, render };
  w.eval(asScript(pageSrc));
  await tick();
  const card = (id) => w.document.querySelector(`#sec-${id}`);
  return {
    w,
    doc: w.document,
    fetches,
    card,
    posts: (route) => fetches.filter((f) => f.method === "POST" && f.url.endsWith(route)).map((f) => f.body),
    states: () => fetches.filter((f) => /\/api\/s\/[^/]+$/.test(f.url)).length,
    button: (id, text) => [...(card(id)?.querySelectorAll("button") ?? [])].find((b) => b.textContent === text),
    toast: () => [...w.document.querySelectorAll(".toast:not(.undo-toast)")].map((t) => t.textContent).join("|"),
    undo: () => w.document.querySelector(".undo-toast button"),
    changed: async (ms) => {
      listeners.changed({ data: JSON.stringify({ id: "s1" }) });
      await tick(ms);
    },
    close: () => w.close(),
  };
}
