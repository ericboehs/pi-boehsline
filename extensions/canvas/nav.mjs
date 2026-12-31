// Picker and banner logic: which other sessions are waiting on you, how the
// Cmd-K list is ordered, and the fuzzy match. Shared by the page (as
// /assets/nav.mjs) and the tests, so nothing here touches the DOM.

/** States where a session is waiting on you. */
export const WAITING_STATES = new Set(["blocked", "done", "error"]);
const URGENCY = { blocked: 0, error: 1, done: 2 };

const at = (s) => Date.parse(s?.activityAt || "") || Number(s?.updated) || 0;

/**
 * Other live sessions that are waiting on you and changed state since you
 * last had their page in view. `seen` maps session id → epoch ms.
 * Most urgent first (blocked, error, done), then newest.
 */
export function waitingSessions(list, seen, currentId) {
  return (list || [])
    .filter((s) => s && s.live && s.id !== currentId && WAITING_STATES.has(s.activity) && at(s) > (Number(seen?.[s.id]) || 0))
    .sort((a, b) => URGENCY[a.activity] - URGENCY[b.activity] || at(b) - at(a));
}

/**
 * The seen map to store. On the first run (no map yet) every session counts
 * as seen, so only changes from now on raise a chip. Entries for sessions
 * that are gone are dropped.
 */
export function nextSeen(prev, list, now = Date.now()) {
  const ids = new Set((list || []).map((s) => s.id));
  if (!prev) return Object.fromEntries([...ids].map((id) => [id, now]));
  return Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id)));
}

/** Waiting first, then the rest of the live ones, then ended (newest first). */
export function orderSessions(list, waiting, currentId) {
  const first = new Set((waiting || []).map((s) => s.id));
  const rest = (list || []).filter((s) => s && s.id !== currentId && !first.has(s.id));
  const live = rest.filter((s) => s.live).sort((a, b) => at(b) - at(a));
  const ended = rest.filter((s) => !s.live).sort((a, b) => (Date.parse(b.ended || "") || b.updated || 0) - (Date.parse(a.ended || "") || a.updated || 0));
  return [...(waiting || []), ...live, ...ended];
}

/**
 * Fuzzy score of query against text: every query character must appear in
 * order. Higher is better; -1 is no match. Rewards matches at word starts
 * and runs of adjacent characters, and slightly prefers shorter texts.
 */
export function fuzzyScore(query, text) {
  const q = String(query || "").toLowerCase().replace(/\s+/g, "");
  const t = String(text || "").toLowerCase();
  if (!q) return 0;
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const i = t.indexOf(ch, ti);
    if (i < 0) return -1;
    const start = i === 0 || /[\s\-_/.·:]/.test(t[i - 1]);
    score += 1 + (start ? 3 : 0) + (i === prev + 1 ? 2 : 0);
    prev = i;
    ti = i + 1;
  }
  return score - t.length * 0.01;
}

/** Items that match, best first; ties keep their given order. */
export function rankItems(items, query, key = (x) => x.label) {
  if (!String(query || "").trim()) return items.slice();
  return items
    .map((item, i) => ({ item, i, s: fuzzyScore(query, key(item)) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item);
}

// ── vim keys ────────────────────────────────────────────────────────────────────────
// One table drives both the key handling and the ? overlay, so they can't
// drift. Ctrl-d / Ctrl-u are handled with the modifiers, not here.

export const VIM_KEYS = [
  { group: "Move", keys: "j", action: "next", help: "next section" },
  { group: "Move", keys: "k", action: "prev", help: "previous section" },
  { group: "Move", keys: "h", action: "toMain", help: "left, back to the main column (from a Contents entry: open that section)" },
  { group: "Move", keys: "l", action: "toSide", help: "right, over to the side panel, on this section's Contents entry (j / k step through it)" },
  { group: "Move", keys: "gg", action: "top", help: "top of the page" },
  { group: "Move", keys: "gr", action: "lastReply", help: "the agent's last response (in Status), opened" },
  { group: "Move", keys: "G", action: "bottom", help: "bottom of the page" },
  { group: "Move", keys: "d", action: "halfDown", help: "half a page down (or Ctrl-d)" },
  { group: "Move", keys: "u", action: "halfUp", help: "half a page up (or Ctrl-u)" },
  { group: "Move", keys: "n", action: "nextChanged", help: "next section changed while folded (the dot) or in the last turn" },
  { group: "Move", keys: "N", action: "prevChanged", help: "previous changed section" },
  { group: "Fold", keys: "o", action: "toggle", help: "open or fold this section (or Enter, za)" },
  { group: "Fold", keys: "Enter", action: "toggle", help: "" },
  { group: "Fold", keys: "za", action: "toggle", help: "" },
  { group: "Fold", keys: "zo", action: "open", help: "open this section" },
  { group: "Fold", keys: "zc", action: "close", help: "fold this section" },
  { group: "Fold", keys: "zR", action: "openAll", help: "open every section" },
  { group: "Fold", keys: "zM", action: "foldAll", help: "fold every section" },
  { group: "Yank", keys: "yy", action: "yankFile", help: "copy this section's file (Clippy), to paste as a file" },
  { group: "Yank", keys: "yc", action: "yankSource", help: "copy this section's source as markdown" },
  { group: "Yank", keys: "yp", action: "yankPlain", help: "copy this section's source as plain text (⇧-click on copy)" },
  { group: "Other", keys: "i", action: "compose", help: "write to pi: the message box in Status (Esc leaves it)" },
  { group: "Other", keys: "I", action: "info", help: "session info: model, context, usage, repo, UniiChat (or click the session name)" },
  { group: "Other", keys: "p", action: "pin", help: "pin this section to the top of the page, or unpin it" },
  { group: "Other", keys: "K", action: "moveUp", help: "move this side panel card up (or drag its header)" },
  { group: "Other", keys: "J", action: "moveDown", help: "move this side panel card down" },
  { group: "Other", keys: "?", action: "help", help: "this list" },
];

/**
 * Where a typed sequence stands: { action } when it names one, { pending }
 * when it is the start of one (wait for the next key), or {} when it is
 * neither (drop it).
 */
export function matchKeys(seq) {
  const hit = VIM_KEYS.find((k) => k.keys === seq);
  if (hit) return { action: hit.action };
  if (seq && VIM_KEYS.some((k) => k.keys.startsWith(seq))) return { pending: true };
  return {};
}

// ── kanban ─────────────────────────────────────────────────────────────────────

/**
 * `code`, **bold** and [text](http(s) url) in a one-line string, as tokens
 * for the page to build as DOM; everything else is plain text, so nothing
 * here can become markup.
 */
export function inlineTokens(text) {
  const s = String(text ?? "");
  const out = [];
  let last = 0;
  for (const m of s.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g)) {
    if (m.index > last) out.push({ t: "text", v: s.slice(last, m.index) });
    if (m[1] != null) out.push({ t: "code", v: m[1] });
    else if (m[2] != null) out.push({ t: "b", v: m[2] });
    else out.push({ t: "a", v: m[3], href: m[4] });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ t: "text", v: s.slice(last) });
  return out;
}

/**
 * A todo-tool owner ("pi-" + the last four of a session id) as a session:
 * { session, state, me }, or null for anything else (a person's name) or a
 * suffix two live sessions share. A live one wins; else the newest ended.
 */
export function ownerSession(owner, sessions, currentId) {
  const m = /^pi-([A-Za-z0-9]{4})$/.exec(owner || "");
  if (!m) return null;
  const hits = (sessions || []).filter((s) => String(s.id).endsWith(m[1]));
  const live = hits.filter((s) => s.live);
  const when = (s) => Date.parse(s.ended || "") || Number(s.updated) || 0;
  const s = live.length ? (live.length === 1 ? live[0] : null) : hits.sort((a, b) => when(b) - when(a))[0];
  if (!s) return null;
  return { session: s, state: s.live ? s.activity || "done" : "ended", me: s.id === currentId };
}

const cardKey = (k) => (k.id ? `id:${k.id}` : `t:${k.title}`);

/** Where each card sits: { cardKey: column label }, or null for a key on more than one card. */
export function boardSnapshot(columns) {
  const m = {};
  for (const c of columns || [])
    for (const k of c.cards || []) {
      const key = cardKey(k);
      m[key] = key in m ? null : c.label;
    }
  return m;
}

/**
 * Cards that are new or in another column since the snapshot `prev`:
 * { cardKey: "new" | the column it moved to }. Nothing on a first look, and
 * nothing for a key two cards share (which one moved is a guess).
 */
export function boardMoves(prev, columns) {
  if (!prev) return {};
  const now = boardSnapshot(columns);
  const out = {};
  for (const [key, label] of Object.entries(now)) {
    if (label === null || prev[key] === null) continue;
    if (!(key in prev)) out[key] = "new";
    else if (prev[key] !== label) out[key] = label;
  }
  return out;
}
export { cardKey };

/**
 * Moved marks for one board. `saved` is what this browser stored last time
 * ({ snap, moves, at }, at 0 while no one has seen the marks). Marks stay for
 * `keepMs` after they were first seen, so a redraw doesn't wipe them, and
 * marks no one has seen yet carry over into the next change. Returns the
 * marks to show and the entry to store (null: keep the old one).
 */
export function boardMarks(saved, columns, { now = Date.now(), keepMs = 15 * 60e3, visible = true } = {}) {
  const snap = boardSnapshot(columns);
  const keys = Object.keys(snap);
  const same = !!saved?.snap && keys.length === Object.keys(saved.snap).length && keys.every((k) => saved.snap[k] === snap[k]);
  if (same) {
    if (!saved.at) return { moves: saved.moves || {}, save: visible ? { ...saved, at: now } : null };
    return { moves: now - saved.at < keepMs ? saved.moves || {} : {}, save: null };
  }
  const carried = {};
  if (saved && !saved.at) for (const [k, v] of Object.entries(saved.moves || {})) if (k in snap) carried[k] = v;
  const moves = { ...carried, ...boardMoves(saved?.snap, columns) };
  return { moves, save: { snap, moves, at: visible ? now : 0 } };
}

// ── pins ─────────────────────────────────────────────────────────────────────────────

/**
 * A pipeline label in up to two lines of max px (measure gives a string's
 * width): whole words first, characters when one word is too long; the second
 * line ends in … when text is left over.
 */
export function wrapLabel(text, max, measure) {
  const s = String(text ?? "");
  if (!(max < Infinity) || measure(s) <= max) return [s];
  const fit = (t, ell) => {
    let lo = 0;
    let hi = t.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (measure(t.slice(0, mid).trimEnd() + (ell ? "…" : "")) <= max) lo = mid;
      else hi = mid - 1;
    }
    return t.slice(0, lo);
  };
  let first = "";
  for (const w of s.split(" ")) {
    const next = first ? `${first} ${w}` : w;
    if (measure(next) > max) break;
    first = next;
  }
  if (!first) first = fit(s, false) || s[0];
  const rest = s.slice(first.length).trim();
  if (!rest) return [first];
  return [first, measure(rest) <= max ? rest : `${fit(rest, true).trimEnd()}…`];
}

/**
 * Rows for a pipeline too wide for its card. sizes: per stage, {cols, col (px
 * per column), split (one lane, no loop: may break between its steps)}; inner:
 * the row width; gap: px between stages. Rows break between stages; a stage
 * wider than a row on its own starts a row and, when it may split, spreads over
 * rows in even chunks (the last chunk shares its row with what follows).
 * Returns rows of {k: stage, a, b: its columns a..b-1}.
 */
export function pipeRows(sizes, inner, gap) {
  const rows = [];
  let row = [];
  let used = 0;
  const width = (u) => (u.b - u.a) * sizes[u.k].col;
  const flush = () => {
    if (row.length) rows.push(row);
    row = [];
    used = 0;
  };
  const put = (u) => {
    used += (row.length ? gap : 0) + width(u);
    row.push(u);
  };
  sizes.forEach((s, k) => {
    const u = { k, a: 0, b: s.cols };
    if (used + (row.length ? gap : 0) + width(u) <= inner) return put(u);
    flush();
    if (width(u) <= inner || !s.split) return put(u);
    const per = Math.max(1, Math.floor(inner / s.col));
    const size = Math.ceil(s.cols / Math.ceil(s.cols / per));
    for (let a = 0; a < s.cols; a += size) {
      if (a) flush();
      put({ k, a, b: Math.min(s.cols, a + size) });
    }
  });
  flush();
  return rows;
}

/** Narrow cards (under 560 px) show the route; from 560 the map. One place decides. */
export const PIPE_ROUTE_BELOW = 560;
export const pipeMode = (width) => (width > 0 && width < PIPE_ROUTE_BELOW ? "route" : "map");

/** Text as a markdown blockquote (⌥-click on a copy button): "> " on every line, a bare ">" on blank ones. */
export function asQuote(text) {
  return String(text ?? "")
    .replace(/\n+$/, "")
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");
}

/**
 * Markdown as plain text (⇧-click on a copy button), for chat composers and
 * other places that don't render it: **b**, __b__, *i*, _i_ and ~~s~~ lose
 * their marks, a heading becomes its text, - / * / + items → • (task boxes →
 * ☐ / ☑), --- → a rule, a table → an aligned code block, <br> → a newline,
 * [t](u) → "t (u)", an image → its link. Code spans keep their backticks and
 * fenced code its fence (chat apps render both; the language is dropped);
 * quotes and numbered items stay as they are.
 */
export function plainText(md) {
  const lines = String(md ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const out = [];
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = l.match(/^(\s*)(`{3,}|~{3,})/);
    if (fence) {
      // Through the closing fence, untouched but the language.
      out.push(`${fence[1]}\`\`\``);
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[2]); i++) out.push(lines[i]);
      out.push(`${fence[1]}\`\`\``);
      continue;
    }
    if (isRow(l) && i + 1 < lines.length && isSep(lines[i + 1])) {
      const rows = [];
      for (; i < lines.length && isRow(lines[i]); i++) if (!isSep(lines[i])) rows.push(tableCells(lines[i]).map((c) => plainInline(c, false)));
      i--;
      out.push("```", ...alignRows(rows), "```");
      continue;
    }
    out.push(plainLine(l));
  }
  return out.join("\n");
}

function tableCells(row) {
  return row.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}
function alignRows(rows) {
  const n = Math.max(...rows.map((r) => r.length));
  const w = Array.from({ length: n }, (_, k) => Math.max(...rows.map((r) => [...(r[k] ?? "")].length)));
  const line = (r) => r.map((c, k) => (k === n - 1 ? c : c + " ".repeat(w[k] - [...c].length))).join("  ").trimEnd();
  const [head, ...body] = rows;
  return [line(head), w.map((x) => "-".repeat(x)).join("  "), ...body.map((r) => line(Array.from({ length: n }, (_, k) => r[k] ?? "")))];
}
function plainLine(l) {
  if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l)) return "———";
  const head = l.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
  if (head) return plainInline(head[1]);
  const item = l.match(/^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/);
  if (item) return `${item[1]}${item[2] == null ? "•" : item[2] === " " ? "☐" : "☑"} ${plainInline(item[3])}`;
  const quote = l.match(/^(\s*(?:>\s?)+)(.*)$/);
  if (quote) return quote[1] + plainLine(quote[2]);
  return plainInline(l);
}

/**
 * A line's inline markdown as plain text. Code spans and bare URLs are set
 * aside first so their * and _ survive; code keeps its backticks unless
 * `ticks` is false (a table cell, already in a code block). A link becomes
 * "text (url)". _ only counts around a whole word, so snake_case stays.
 */
function plainInline(s, ticks = true) {
  const kept = [];
  const keep = (x) => `\u0000${kept.push(x) - 1}\u0000`;
  const put = (x) => x.replace(/\u0000(\d+)\u0000/g, (_, k) => kept[Number(k)]);
  let t = s
    .replace(/`([^`]+)`/g, (m, c) => keep(ticks ? m : c))
    .replace(/<(https?:\/\/[^>\s]+)>/g, (_, u) => keep(u))
    .replace(/!?\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, a, u) => {
      const txt = put(stripMarks(a));
      return keep(txt && txt !== u ? `${txt} (${u})` : u);
    })
    .replace(/https?:\/\/[^\s\u0000]+/g, keep)
    .replace(/<br\s*\/?>/gi, "\n");
  return put(stripMarks(t));
}
function stripMarks(t) {
  return t
    .replace(/(\*\*|__)(?!\s)(.+?)(?<!\s)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?![\s_])(.+?)(?<![\s_])_(?!\w)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1");
}

/** A blockquote's markdown without its markers: `> ` (or `>`) off each line, up to 3 spaces of indent before it. */
export function unquote(raw) {
  return String(raw ?? "")
    .replace(/\n+$/, "")
    .split("\n")
    .map((l) => l.replace(/^ {0,3}> ?/, ""))
    .join("\n");
}

/** The raw markdown of each top-level blockquote in marked's tokens, in page order (quotes inside lists count; nested quotes go with their parent). */
export function topQuotes(tokens) {
  const out = [];
  const walk = (list) => {
    for (const t of list || []) {
      if (t.type === "blockquote") out.push(t.raw);
      else (walk(t.tokens), walk(t.items));
    }
  };
  walk(tokens);
  return out;
}

/** Pin an unpinned id (at the end, so pins keep the order they were made in), or unpin it. */
export function togglePin(pins, id) {
  return pins.includes(id) ? pins.filter((x) => x !== id) : [...pins, id];
}

/** Split sections into the pinned ones, in pin order, and the rest as given. */
export function splitPinned(list, pins) {
  const at = new Map(pins.map((id, i) => [id, i]));
  return {
    pinned: list.filter((s) => at.has(s.id)).sort((a, b) => at.get(a.id) - at.get(b.id)),
    rest: list.filter((s) => !at.has(s.id)),
  };
}

// ── side panel order ───────────────────────────────────────────────────────────────────────────

/**
 * The side panel's order: the saved one, with any card it doesn't know yet
 * (a widget added later) at its default place, right after the default card
 * before it.
 */
export function mergeOrder(defaults, saved) {
  const out = [...new Set((Array.isArray(saved) ? saved : []).filter((id) => defaults.includes(id)))];
  defaults.forEach((id, i) => {
    if (out.includes(id)) return;
    const prev = defaults.slice(0, i).reverse().find((p) => out.includes(p));
    out.splice(prev ? out.indexOf(prev) + 1 : 0, 0, id);
  });
  return out;
}

/**
 * Tracker cards sit just above Contents. An id already in the order stays
 * where a saved order put it; a new one is inserted before Contents.
 */
export function placeTrackers(order, ids) {
  const fresh = [...new Set(ids.filter((id) => id && !order.includes(id)))];
  if (!fresh.length) return order;
  const at = order.indexOf("_contents");
  const next = order.slice();
  next.splice(at < 0 ? 0 : at, 0, ...fresh);
  return next;
}

/**
 * A tracker state's color class. Common words get one (approved and draft their
 * own, so they don't read as merged or as an unknown word); anything else is dim.
 */
export function trackerTone(state) {
  const s = String(state || "").toLowerCase();
  if (/^(done|closed|merged|shipped)$/.test(s)) return "ok";
  if (s === "approved") return "approved";
  if (s === "draft") return "draft";
  if (/^(review|waiting)$/.test(s)) return "warn";
  if (/^(blocked|failed|error)$/.test(s)) return "bad";
  if (/^(doing|open|active|started|in[ _-]progress)$/.test(s)) return "go";
  return "dim";
}

/**
 * Move one card up (dir < 0) or down past the next card that is on the page
 * (`present`); cards not shown keep their places. Unchanged at either end.
 */
export function moveAmong(order, id, dir, present = order) {
  const shown = order.filter((x) => present.includes(x) || x === id);
  const i = shown.indexOf(id);
  const other = shown[i + (dir < 0 ? -1 : 1)];
  if (i < 0 || !other) return order;
  const out = order.filter((x) => x !== id);
  out.splice(out.indexOf(other) + (dir < 0 ? 0 : 1), 0, id);
  return out;
}

/** Put a card just before another (or at the end when `before` is null): a drop. */
export function placeBefore(order, id, before) {
  if (id === before) return order;
  const out = order.filter((x) => x !== id);
  const at = before == null ? -1 : out.indexOf(before);
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

/**
 * What to paste into pi about a kanban card. On the Tasks board (the todo
 * tool's list) it names the todo and the next move for its column; on any
 * other board it hands over the card with where it sits.
 */
export function cardPrompt(k, column, { todo = false, board = "" } = {}) {
  const n = String(k.id || "").replace(/^#/, "");
  if (todo) {
    const what = n ? `todo #${n} (${k.title})` : `the todo "${k.title}"`;
    const why = String(k.note || "").replace(/^Blocked:\s*/, "");
    if (column === "Open") return `Claim ${what} and start on it.`;
    if (column === "Claimed") return `Continue ${what}${k.owner ? `, claimed by @${k.owner}` : ""}.`;
    if (column === "Blocked") return `Help unblock ${what}${why ? `: it's blocked on ${why}` : ""}.`;
    if (column === "Done") return `Review the work on ${what}.`;
  }
  const where = board ? `the "${board}" board, in ${column}` : column;
  return [`Let's work on ${k.id ? `${k.id} ` : ""}${k.title} (from ${where}).`, k.note || "", k.href || ""].filter(Boolean).join("\n");
}

// ── pipeline strip: dismissed or stale ───────────────────────────────────────

export const PIPE_STALE_MS = 30 * 60_000;

/**
 * Why the side panel's pipeline strip hides this pipeline, or "": "dismissed"
 * when its × was pressed at this very version (hidden[key] === sec.at, so an
 * update brings it back), "stale" when nobody updated it for PIPE_STALE_MS.
 */
export function pipeStripHidden(key, at, hidden, now = Date.now()) {
  if (hidden && hidden[key] === at) return "dismissed";
  const t = Date.parse(at);
  return t && now - t > PIPE_STALE_MS ? "stale" : "";
}

/** Record a dismissal, keeping the newest `max` (an object is insertion-ordered). */
export function dismissPipe(hidden, key, at, max = 100) {
  const next = { ...(hidden || {}) };
  delete next[key];
  next[key] = at;
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) delete next[k];
  return next;
}

// ── code, tree, options ──

/**
 * A code section's rows: the line number, its text, whether a highlight range
 * covers it, the tone of the note range it sits in, and the notes that end
 * on it (their callout goes under that line).
 */
export function codeLayout(spec) {
  const start = spec?.start || 1;
  const hl = spec?.highlight || [];
  const notes = spec?.notes || [];
  return String(spec?.code ?? "")
    .split("\n")
    .map((text, i) => {
      const n = start + i;
      const mark = notes.find((x) => n >= x.from && n <= x.to);
      return { n, text, hl: hl.some(([a, b]) => n >= a && n <= b), ...(mark ? { tone: mark.tone || "accent" } : {}), notes: notes.filter((x) => x.to === n) };
    });
}

const LINE_RANGE = /^\s*(\d+)\s*(?:[-–—]\s*(\d+)\s*)?$/;

/** "42" or "40–45" as a [from, to] pair, or null for anything else. */
function lineRange(value) {
  const m = LINE_RANGE.exec(String(value ?? ""));
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return a > 0 && b >= a ? [a, b] : null;
}

/**
 * A code body written as text — { text, lines?, highlight?, notes?, path?, lang?,
 * caption? }, what a host with the file's own text can send — as the shape the
 * renderer reads: { start, total, code, highlight: [[from, to]], notes: [{ from,
 * to, text, tone? }] }. Lines outside the file are clamped, not refused: the
 * tool's normaliser is the one that validates. `langFor(path)` is the host's
 * own language map, if it has one.
 */
export function codeFromText(spec, langFor) {
  const all = String(spec?.text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "")
    .split("\n");
  const asked = spec?.lines != null ? lineRange(spec.lines) : null;
  const start = Math.min(asked?.[0] ?? 1, all.length);
  const end = Math.min(asked?.[1] ?? all.length, all.length);
  const lang = spec?.lang ? String(spec.lang).toLowerCase() : (langFor?.(spec?.path) ?? "");
  const notes = (spec?.notes ?? []).map((n) => {
    const r = lineRange(n?.lines);
    return r ? { from: r[0], to: r[1], text: String(n.text ?? ""), ...(n.tone ? { tone: n.tone } : {}) } : null;
  });
  return {
    path: spec?.path ?? "",
    ...(lang ? { lang } : {}),
    start,
    total: all.length,
    code: all.slice(start - 1, end).join("\n"),
    highlight: (spec?.highlight ?? []).map(lineRange).filter(Boolean),
    notes: notes.filter(Boolean),
    ...(spec?.caption ? { caption: spec.caption } : {}),
  };
}

/** "L42" or "L40–45". */
export const lineLabel = (a, b) => (a === b ? `L${a}` : `L${a}–${b}`);

/**
 * Flat tree entries ({ path, tag?, note? }; a path ending in / is a folder)
 * as nested nodes: folders first, then names in natural order. A folder
 * whose only child is a folder merges into it ("src/lib"), and each folder
 * counts the tags below it.
 */
export function buildTree(entries) {
  const root = { kids: new Map() };
  for (const e of entries || []) {
    const isDir = /\/$/.test(e.path);
    const parts = String(e.path).split("/").filter(Boolean);
    let node = root;
    parts.forEach((p, i) => {
      const last = i === parts.length - 1;
      let k = node.kids.get(p);
      if (!k) node.kids.set(p, (k = { name: p, path: parts.slice(0, i + 1).join("/"), dir: false, kids: new Map() }));
      if (!last || isDir) k.dir = true;
      if (last) {
        if (e.tag) k.tag = e.tag;
        if (e.note) k.note = e.note;
      }
      node = k;
    });
  }
  const finish = (n) => {
    const kids = [...n.kids.values()].map(finish).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    const dir = n.dir || kids.length > 0;
    let out = { name: n.name, path: n.path, dir, ...(n.tag ? { tag: n.tag } : {}), ...(n.note ? { note: n.note } : {}), kids };
    while (n !== root && out.dir && out.kids.length === 1 && out.kids[0].dir && !out.tag && !out.note) {
      const k = out.kids[0];
      out = { ...k, name: `${out.name}/${k.name}` };
    }
    if (out.dir) {
      const counts = {};
      for (const k of out.kids) {
        if (k.tag) counts[k.tag] = (counts[k.tag] || 0) + 1;
        for (const [t, c] of Object.entries(k.counts || {})) counts[t] = (counts[t] || 0) + c;
      }
      out.counts = counts;
      out.files = out.kids.reduce((s, k) => s + (k.dir ? k.files : 1), 0);
    }
    return out;
  };
  return finish(root).kids;
}

/** A tree as text, like the tree command: ├── and └──, folders with a /, tags in brackets, notes after a dash. */
export function treeText(spec) {
  const out = spec?.root ? [`${spec.root}/`] : [];
  const walk = (nodes, pre) =>
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1;
      out.push(`${pre}${last ? "└── " : "├── "}${n.name}${n.dir ? "/" : ""}${n.tag ? ` [${n.tag}]` : ""}${n.note ? ` — ${n.note}` : ""}`);
      if (n.dir) walk(n.kids, pre + (last ? "    " : "│   "));
    });
  walk(buildTree(spec?.entries), "");
  return out.join("\n");
}

export const optionLetter = (i) => String.fromCharCode(65 + i);

/** The prompt an option's Pick button copies. */
export function optionPrompt(spec, i) {
  const o = spec?.options?.[i];
  if (!o) return "";
  return o.pick || `Go with option ${optionLetter(i)}: ${o.label}${spec.question ? ` (for "${spec.question}")` : ""}`;
}

/** Options as markdown: the question, then each option with its summary, pros, cons and scores. */
export function optionsText(spec) {
  const out = spec?.question ? [`**${spec.question}**`, ""] : [];
  (spec?.options || []).forEach((o, i) => {
    out.push(`**${optionLetter(i)}. ${o.label}**${o.recommended ? " (recommended)" : ""}${o.cost ? ` — ${o.cost}` : ""}`);
    if (o.summary) out.push(o.summary);
    for (const p of o.pros || []) out.push(`- ✓ ${p}`);
    for (const c of o.cons || []) out.push(`- ✗ ${c}`);
    for (const [k, v] of Object.entries(o.scores || {})) out.push(`- ${k}: ${v}/5`);
    out.push("");
  });
  if (spec?.caption) out.push(spec.caption);
  return out.join("\n").trim();
}

// ── review mode ──
// Comments on lines of diff and code sections, sent to pi as one message.
// A comment: { file, start: { side, n }, end: { side, n }, quote: [lines],
// lang, text, title? } where side is "new", "old" or "" (a code section).

export const REVIEW_VERDICTS = { comment: "Comment", approve: "Approve", changes: "Request changes" };
const QUOTE_MAX = 30;

/** Where a comment sits: "app.rb:12", "app.rb:12-14", "app.rb:9 (old)", or "app.rb: old 9 to new 11" across sides. */
export function reviewLabel(c) {
  const file = c?.file || "code";
  const s = c?.start || {};
  const e = c?.end || s;
  if ((s.side || "") !== (e.side || "")) return `${file}: ${s.side || "line"} ${s.n} to ${e.side || "line"} ${e.n}`;
  const lines = e.n !== s.n ? `${s.n}-${e.n}` : `${s.n}`;
  return `${file}:${lines}${s.side === "old" ? " (old)" : ""}`;
}

/** A fence that the text can't close: one backtick longer than its longest run, at least three. */
export function fenceFor(text) {
  const runs = String(text).match(/`+/g) || [];
  return "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
}

/**
 * The review as one message for pi: the verdict and count, the summary, then
 * each comment under its place (and section title), with the lines it is
 * about quoted (at most QUOTE_MAX).
 */
export function reviewMessage({ verdict = "comment", summary = "", comments = [] } = {}) {
  const n = comments.length;
  const out = [`Review from the canvas: **${REVIEW_VERDICTS[verdict] || REVIEW_VERDICTS.comment}**${n ? ` (${n} comment${n === 1 ? "" : "s"})` : ""}`];
  if (String(summary).trim()) out.push("", String(summary).trim());
  for (const c of comments) {
    out.push("", `**\`${reviewLabel(c)}\`**${c.title ? ` in "${c.title}"` : ""}`);
    const q = (c.quote || []).slice(0, QUOTE_MAX);
    if (q.length) {
      if ((c.quote || []).length > QUOTE_MAX) q.push("…");
      const body = q.join("\n");
      const f = fenceFor(body);
      out.push(`${f}${c.lang || ""}`, body, f);
    }
    out.push(String(c.text || "").trim());
  }
  return out.join("\n");
}

// ── session info panel ──

/** 96000 → "96k", 1250000 → "1.25M". */
export function fmtCount(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "?";
  if (n >= 1e6) return `${+(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/** 94208 → "92 KB". */
export function fmtBytes(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "?";
  if (n >= 1 << 30) return `${+(n / (1 << 30)).toFixed(1)} GB`;
  if (n >= 1 << 20) return `${+(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${Math.round(n / (1 << 10))} KB`;
  return `${n} B`;
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The repo row's line: branch, ahead/behind, then what's dirty, or "clean". */
export function gitSummary(g) {
  if (!g) return "";
  const head = g.branch === "(detached)" ? `detached at ${String(g.oid).slice(0, 7)}` : g.branch || "?";
  const ab = [g.ahead ? `↑${g.ahead}` : "", g.behind ? `↓${g.behind}` : ""].filter(Boolean).join(" ");
  const dirt = [g.conflicts ? `${g.conflicts} conflicted` : "", g.staged ? `${g.staged} staged` : "", g.modified ? `${g.modified} modified` : "", g.untracked ? `${g.untracked} untracked` : ""].filter(Boolean);
  return `${head}${ab ? ` ${ab}` : ""}${g.upstream ? "" : " (no upstream)"} · ${dirt.length ? dirt.join(", ") : "clean"}`;
}

/** The UniiChat row's line, from canvas.ts's cut of its snapshot. */
export function uniichatSummary(u) {
  if (u === undefined) return "";
  if (u === null) return "loaded, no stats";
  if (!u.enabled) return "off (/uniichat on to start)";
  const parts = ["on"];
  if (u.viewLines != null) parts.push(`view ${plural(u.viewLines, "line")}, ${fmtBytes(u.viewBytes)}${u.viewLowBytes && u.viewHighBytes ? ` (target ${fmtBytes(u.viewLowBytes)}–${fmtBytes(u.viewHighBytes)})` : ""}`);
  if (u.messages != null) parts.push(`log ${plural(u.messages, "message")}${u.logBytes != null ? `, ${fmtBytes(u.logBytes)}` : ""}`);
  if (u.queued != null) parts.push(`queue ${u.queued}${u.inFlight ? ` (${u.inFlight} in flight)` : ""}`);
  if (u.requests != null) parts.push(`${plural(u.requests, "request")}${u.failures ? `, ${plural(u.failures, "failure")}` : ""}`);
  return parts.join(" · ");
}

/**
 * The info panel as rows of { key, label, value, note?, percent? }, from
 * GET /api/s/<id>/info. `ago` turns an ISO time into "3m ago". Rows with
 * nothing to say are left out.
 */
export function infoRows(d, ago = (t) => t) {
  const i = d?.info || {};
  const rows = [];
  if (i.model) {
    const m = i.model;
    rows.push({ key: "model", label: "Model", value: `${m.name || m.id || "?"}${i.thinking ? ` · thinking ${i.thinking}` : m.reasoning ? "" : " · no thinking"}`, note: [m.provider, m.name && m.id && m.name !== m.id ? m.id : ""].filter(Boolean).join(" · ") });
  }
  if (i.context) {
    const c = i.context;
    const pct = typeof c.percent === "number" ? Math.max(0, Math.min(100, c.percent)) : null;
    rows.push({ key: "context", label: "Context", value: `${pct == null ? "?" : `${Math.round(pct)}%`} · ${fmtCount(c.tokens)} / ${fmtCount(c.window)}`, ...(pct == null ? { note: "unknown until the next reply (just compacted)" } : { percent: pct }) });
  }
  if (d?.info) {
    const cost = typeof i.cost === "number" && i.cost > 0 ? ` · $${i.cost.toFixed(i.cost < 1 ? 3 : 2)}` : "";
    rows.push({ key: "session", label: "Session", value: `${plural(i.prompts || 0, "prompt")} · ${plural(i.replies || 0, "reply", "replies")}${cost}`, note: [d.started ? `started ${ago(d.started)}` : "", i.at ? `as of ${ago(i.at)}` : ""].filter(Boolean).join(" · ") });
  }
  if (d?.git) {
    const g = d.git;
    rows.push({ key: "repo", label: "Repo", value: gitSummary(g), note: [g.last ? `${g.last.sha} ${g.last.subject}` : "no commits yet", g.last?.date ? ago(g.last.date) : ""].filter(Boolean).join(" · ") });
  } else if (d) rows.push({ key: "repo", label: "Repo", value: "not a git repo" });
  if (i.uniichat !== undefined) rows.push({ key: "uniichat", label: "UniiChat", value: uniichatSummary(i.uniichat), note: i.uniichat?.compactor ? `compactor ${i.uniichat.compactor}` : "" });
  return rows;
}

// ── the embedding seam ──
// The page reads one config from <meta> tags in its shell (no inline script,
// so the CSP holds), and every URL it fetches goes through canvasUrls. The
// daemon's shell sets none of them: the defaults are its own routes. Another
// host (Botsun's web view) sets them to show the page from its own data.

/**
 * The page's config. `meta(name)` is a <meta name> tag's content ("" when
 * absent); `pathname` is location.pathname (the session id when no
 * canvas-session tag names one).
 */
export function canvasConfig(meta = () => "", pathname = "") {
  const get = (name) => String(meta(name) ?? "").trim();
  const path = String(pathname || "").match(/^\/s\/([^/]+)\/?$/);
  const poll = get("canvas-live").match(/^poll:(\d+)$/);
  const assets = get("canvas-assets") || "/assets/";
  return {
    session: get("canvas-session") || (path ? decodeURIComponent(path[1]) : ""),
    api: get("canvas-api").replace(/\/+$/, ""),
    assets: assets.endsWith("/") ? assets : `${assets}/`,
    readonly: get("canvas-readonly") === "1",
    // 0: the server's event stream (sse). A poll never runs faster than every 250 ms.
    poll: poll ? Math.max(250, Number(poll[1])) : 0,
    embed: get("canvas-host") === "embed",
  };
}

/**
 * A section file link as pi-canvas writes it: /s/<session id>/f/<file name>,
 * then any query or fragment. The same session-id rule as the daemon's, and a
 * file name with the shape of one of its own (a flat, slug-like name with an
 * extension): the extension list here is deliberately wider than the daemon's,
 * because a link at all is all this needs to know, and the daemon still refuses
 * a name it would not serve. Both rules keep a ".." from climbing out of the
 * API base the link gets prefixed with.
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FILE_NAME = /^[a-z0-9][a-z0-9-]{0,63}\.[a-z0-9]+$/;
const SECTION_FILE_LINK = /^\/s\/([^/?#]+)\/f\/([^/?#]+)([?#].*)?$/;

function isSectionFileLink(url, session) {
  const m = SECTION_FILE_LINK.exec(url);
  if (!m || !SESSION_ID.test(m[1])) return false;
  if (session && m[1] !== session) return false;
  return FILE_NAME.test(m[2]);
}

/**
 * The URL helpers for a config: apiUrl("/api/…"), assetUrl("vendor/x.js"),
 * bodyUrl(id, sec, bust), and pageUrl(url) for a link pi-canvas wrote into a
 * section (Screenshots, Files changed): a root-relative /s/<id>/f/<file> moves
 * under the API base, so an embedded page asks its host for it. Anything else,
 * and everything on the daemon's own page, is left as it is.
 */
export function canvasUrls(cfg) {
  const enc = encodeURIComponent;
  return {
    apiUrl: (path) => `${cfg.api}${path}`,
    pageUrl: (url) => {
      if (!cfg.api) return url;
      const text = String(url ?? "");
      return isSectionFileLink(text, cfg.session) ? `${cfg.api}${text}` : url;
    },
    assetUrl: (name) => `${cfg.assets}${String(name).replace(/^\/+/, "")}`,
    bodyUrl: (id, sec, bust = true) => `${cfg.api}/s/${enc(id)}/f/${enc(sec.file)}${bust ? `?v=${enc(sec.at || "")}` : ""}`,
  };
}

// ── widgets ───────────────────────────────────────────────────────────────────
// A direct action is the one thing a widget control may do without pi: the page
// POSTs it to the daemon's /s/<id>/action, which runs only an allowlisted op
// (actions.mjs); same header and Origin rule as /s/<id>/send. The section and
// item id ride along, strictly shaped on both sides, and say what was handled.

const SECTION_REF = /^[A-Za-z0-9_-]{1,64}$/;
const DONE_REF = /^[\x20-\x7E]{1,40}$/;
// A message body the daemon answers with (mail.body). Same cap as actions.mjs.
const BODY_TEXT_MAX = 64 * 1024;
export const BODY_HTML_MAX = 512 * 1024;

const doneId = (id) => {
  const s = typeof id === "string" || typeof id === "number" ? String(id) : "";
  return DONE_REF.test(s) ? s : "";
};

const actionMeta = (meta) => ({
  ...(doneId(meta?.itemId) ? { itemId: doneId(meta.itemId) } : {}),
  ...(meta?.label ? { label: String(meta.label).slice(0, 40) } : {}),
  ...(typeof meta?.section === "string" && SECTION_REF.test(meta.section) ? { section: meta.section } : {}),
});

export async function postDirectAction(cfg, direct, meta = {}, doFetch = globalThis.fetch) {
  const session = String(cfg?.session ?? "");
  if (!session || !direct || typeof direct !== "object" || typeof doFetch !== "function") return { ok: false, message: "Nothing to run" };
  const reply = meta?.composer === true && (direct.op === "slack.reply" || direct.op === "mail.reply");
  return postActionBody(cfg, { direct, ...actionMeta(meta), ...(reply ? { composer: true, sendId: meta.sendId } : {}) }, doFetch);
}

export async function postUndone(cfg, meta = {}, doFetch = globalThis.fetch) {
  const itemId = doneId(meta?.itemId);
  if (!String(cfg?.session ?? "") || !itemId || typeof doFetch !== "function") return { ok: false, message: "Nothing to run" };
  return postActionBody(cfg, { undone: true, itemId, ...actionMeta({ section: meta?.section }) }, doFetch);
}

async function postActionBody(cfg, body, doFetch) {
  const session = String(cfg?.session ?? "");
  try {
    const res = await doFetch(`${cfg.api}/s/${encodeURIComponent(session)}/action`, {
      method: "POST",
      headers: { "x-canvas": "1", "content-type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
    });
    if (res.ok) {
      const said = await res.json().catch(() => null);
      const body = typeof said?.body === "string" ? said.body.slice(0, BODY_TEXT_MAX) : "";
      const cut = typeof said?.body === "string" && said.body.length > BODY_TEXT_MAX;
      const bodyHtml = typeof said?.bodyHtml === "string" && said.bodyHtml.length <= BODY_HTML_MAX ? said.bodyHtml : "";
      const htmlCut = typeof said?.bodyHtml === "string" && said.bodyHtml.length > BODY_HTML_MAX;
      return {
        ok: true,
        ...(typeof said?.message === "string" ? { message: said.message.slice(0, 200) } : {}),
        ...(typeof said?.undo === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(said.undo) ? { undo: said.undo } : {}),
        ...(said?.body !== undefined ? { body } : {}),
        ...(said?.truncated === true || cut ? { truncated: true } : {}),
        ...(bodyHtml ? { bodyHtml } : {}),
        ...(htmlCut || said?.htmlTruncated === true ? { htmlTruncated: true } : {}),
      };
    }
    const text = await res.text().catch(() => "");
    let said = null;
    try {
      said = JSON.parse(text);
    } catch {}
    const kept = typeof said?.body === "string" ? said.body.slice(0, BODY_TEXT_MAX) : "";
    const limit = typeof said?.error === "string" ? said.error : String(text || `Failed (${res.status})`);
    return {
      ok: false,
      message: String(limit).slice(0, 200),
      ...(said?.kind === "seen" || said?.kind === "gone" || said?.kind === "blocked" ? { kind: said.kind } : {}),
      ...(kept ? { body: kept } : {}),
      ...(said?.truncated === true ? { truncated: true } : {}),
    };
  } catch (e) {
    return { ok: false, message: String(e?.message || "That didn't work").slice(0, 200) };
  }
}

// A `widget` section draws one source natively (a GitHub pull request or issue,
// a Slack or Teams thread, an email, an iMessage thread) and every control on it
// hands one short message back to pi. The builders here are pure, so the page,
// botsun's bubble and the tests agree on the wording, and each is capped at
// WIDGET_PROMPT_MAX: both iOS bridges accept 4,000 characters (CanvasPageRules
// .sendText), so 3,800 leaves room for the app's own envelope.

export const WIDGET_TYPES = ["github-pr", "github-issue", "slack-thread", "teams-thread", "email", "imessage", "triage-deck", "reminders", "calendar"];
export const WIDGET_PROMPT_MAX = 3800;
export const WIDGET_MAX_BYTES = 256 * 1024;
export const WIDGET_MAX_MESSAGES = 50;
export const WIDGET_MAX_COMMENTS = 50;
export const WIDGET_MAX_TEXT = 16 * 1024;
export const WIDGET_MAX_DIFF_LINES = 400;

/** One line of text, cut to `max` characters ("…" counted in). */
const oneText = (v, max) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  let head = s.slice(0, max - 1).trimEnd();
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}…`;
};

/** A reaction's text goes into a prompt sent as the owner, so only an emoji name or one emoji may. */
export const REACTION_NAME = /^:?[a-z0-9_+'-]{1,32}:?$/;
const REACTION_EMOJI = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\u{20E3}/u;
// Only emoji parts: tag characters (invisible ASCII) appear only as a whole subdivision flag.
const REACTION_PARTS = /^(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0F\u20E3#*0-9\u{1F1E6}-\u{1F1FF}])+$/u;
const TAG_FLAG = /^\u{1F3F4}(?:\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073}))\u{E007F}$/u;

export const reactionNameOk = (emoji) => {
  const text = String(emoji ?? "").trim();
  if (REACTION_NAME.test(text)) return true;
  if (!text || text.length > 32) return false;
  if (TAG_FLAG.test(text)) return true;
  if (!REACTION_EMOJI.test(text) || !REACTION_PARTS.test(text)) return false;
  return Intl.Segmenter ? [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)].length === 1 : [...text].length === 1;
};

const PROMPT_UNSAFE = /["`\\\p{Pi}\p{Pf}\p{Ps}\p{Pe}\uFF02\uFF07\uFF40\uFF1C\uFF1E\u2033\u2036\u05F4\u3003\u02BA\u02DD\u275D\u275E]/gu;

/** A name a sender controls, made safe to sit between quotes in a prompt. */
const promptSafe = (v, max = 80) =>
  oneText(String(v ?? "").replace(PROMPT_UNSAFE, "").replace(/[\s\p{Cc}\p{Cf}\u2028\u2029]+/gu, " "), max);

/** A widget prompt, cut to the cap both iOS bridges accept (never mid-surrogate). */
export function capPrompt(text, max = WIDGET_PROMPT_MAX) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  let head = s.slice(0, Math.max(0, max - 1));
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head.trimEnd()}…`;
}

/** A reply as a markdown blockquote ("Drafts go in a blockquote", the canvas tool's rule). */
const quoted = (text) =>
  String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");

/**
 * Inline text as tokens the way inlineTokens does, plus a mention token for an
 * @handle: `code`, **bold**, [text](https://url), @name, then plain text. A
 * mention is an @ at a word boundary or after punctuation, a letter or digit,
 * then up to 38 more of letters, digits, . _ - (trailing punctuation is not
 * part of it). An @ inside a word (an email address) stays text.
 */
export function mentionTokens(text) {
  const out = [];
  for (const t of inlineTokens(text)) {
    if (t.t !== "text") {
      out.push(t);
      continue;
    }
    const s = t.v;
    let last = 0;
    for (const m of s.matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]{0,38})(?: ([A-Z][a-z]{1,24}(?:[-'][A-Z][a-z]{1,24})?))?/g)) {
      const before = m.index === 0 ? "" : s[m.index - 1];
      if (before && /[A-Za-z0-9._-]/.test(before)) continue; // an email address, or a word
      const first = m[1].replace(/[._-]+$/, "");
      if (!first) continue;
      const keepSecond =
        Boolean(m[2]) &&
        /^[A-Z][a-z]+$/.test(first) &&
        first === m[1] &&
        !/^(Monthly|Weekly|Daily|Team|All|Here|Channel|Please|Thanks|Thank|Great|Good|Hey|Hi|Hello|FYI|FYSA|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)$/.test(m[2]);
      const name = keepSecond ? `${first} ${m[2]}` : first;
      if (m.index > last) out.push({ t: "text", v: s.slice(last, m.index) });
      out.push({ t: "mention", v: `@${name}` });
      last = m.index + 1 + name.length;
    }
    if (last < s.length) out.push({ t: "text", v: s.slice(last) });
  }
  return out;
}

const issueWhere = (spec) => {
  const repo = oneText(spec.repo, 120);
  const num = spec.number != null && spec.number !== "" ? `#${oneText(spec.number, 20)}` : "";
  return `issue${num ? ` ${num}` : ""}${repo ? ` (${repo})` : ""}`;
};

const prWhere = (spec) => {
  const repo = oneText(spec.repo, 120);
  const num = spec.number != null && spec.number !== "" ? `#${oneText(spec.number, 20)}` : "";
  return `PR${num ? ` ${num}` : ""}${repo ? ` (${repo})` : ""}`;
};

const who = (name, fallback = "someone") => `@${oneText(String(name ?? "").replace(/^@/, ""), 60) || fallback}`;

/**
 * The prompt an action on a GitHub PR sends: the review's verdict and summary
 * plus every inline comment (file:line and its body), or the merge.
 */
export function prPrompt(spec, a) {
  const tracked = spec.changedFiles != null;
  let where = prWhere(spec);
  if (tracked) {
    let url;
    try { url = new URL(spec.url); } catch { return ''; }
    if (!Number.isSafeInteger(spec.number) || spec.number < 1 || !/^[\w.-]+\/[\w.-]+$/.test(spec.repo) || spec.url !== `https://${url.host}/${spec.repo}/pull/${spec.number}`) return '';
    where = `#${spec.number} in ${url.host}/${spec.repo}`;
    if (where.length > WIDGET_PROMPT_MAX) return '';
  }
  if (a.kind === "conflicts") return `On ${where}, resolve the merge conflicts.`;
  if (a.kind === "auto" && spec.autoAllowed === true) return spec.autoMerge ? `Cancel GitHub auto-merge on ${where}.` : `Enable GitHub auto-merge on ${where} using squash merge.`;
  if (a.kind === "resolve" || a.kind === "ask") {
    const thread = spec.threads?.[a.index];
    if (!thread || thread.resolved || !Number.isSafeInteger(a.index) || a.index < 0) return "";
    const stable = Number.isSafeInteger(thread.commentId) && thread.commentId > 0;
    if (!stable && a.kind === 'resolve') return '';
    const ref = stable ? `containing review comment #${thread.commentId}` : `number ${a.index + 1} (newest first)`;
    return `On ${where}, ${a.kind === "resolve" ? "resolve" : "look into"} the review thread ${ref}.`;
  }
  if (a.kind === "fix") {
    const names = (Array.isArray(spec.checks) ? spec.checks : []).filter(c => c?.status === "bad")
      .map(c => oneText(String(c.name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " "), 80)).filter(Boolean).slice(0, 5).map(name => JSON.stringify(name));
    return names.length ? `On ${where}, fix the failed checks: ${names.join(", ")}.` : "";
  }
  const summary = String(a.summary ?? "").trim();
  const comments = (Array.isArray(a.comments) ? a.comments : [])
    .filter((c) => c && String(c.body ?? "").trim())
    .map((c) => {
      const index = c.index ?? spec.diff?.findIndex?.(item => item.file === c.file) ?? -1;
      const file = tracked ? (index < 0 ? "line no longer shown" : `file ${index + 1} in the PR diff`) : oneText(c.file, 120) || "code";
      const version = /^[a-f0-9]{3,64}$/i.test(c.revision || "") ? ` at ${c.revision.slice(0, 8)}${c.earlier ? " (written on an earlier version)" : ""}` : "";
      return `- \`${file}:${oneText(c.line, 10) || "?"}\`${c.deleted ? " (deleted side)" : ""}${version}: ${String(c.body).trim()}`;
    });
  const inline = comments.length ? `\n\nInline review comments:\n${comments.join("\n")}` : "";
  if (a.kind === "send") return inline ? `My comments on ${where}:${summary ? `\n\n${quoted(summary)}` : ""}${inline}` : "";
  if (a.kind === "approve") return `On ${where}, submit an APPROVE review${summary ? ` with this summary:\n\n${quoted(summary)}` : ""}${inline}`;
  if (a.kind === "changes") return `On ${where}, request changes${summary ? ` with this summary:\n\n${quoted(summary)}` : ""}${inline}`;
  if (a.kind === "comment") return `On ${where}, post a review comment${summary ? `:\n\n${quoted(summary)}` : ""}${inline}`;
  if (a.kind === 'merge' && tracked) {
    if (!/^[a-f0-9]{7,64}$/i.test(spec.revision || '')) return '';
    const head = spec.revision.slice(0, 8);
    return `Squash and merge ${where} at ${head}, then delete the branch. Merge only if ${head} is still the head.`;
  }
  if (a.kind === "merge") return `Squash-merge ${where} once its checks pass${spec.head ? `, then delete the branch \`${oneText(spec.head, 80)}\`` : ""}.`;
  if (a.kind === "reaction" && !reactionNameOk(oneText(a.emoji, 50))) return "";
  if (a.kind === "reaction") return `${a.on ? "Add" : "Remove"} the ${oneText(a.emoji, 50)} reaction on ${who(a.author)}'s comment on ${where}.`;
  return "";
}

/** The prompt an action on a GitHub issue sends: a comment, a state change, a label, a fix. */
function issuePrompt(spec, a) {
  const where = issueWhere(spec);
  const text = String(a.text ?? "").trim();
  if (a.kind === "comment") return text ? `Post this comment on ${where}:\n\n${quoted(text)}` : "";
  if (a.kind === "close" || a.kind === "reopen") {
    const verb = a.kind === "close" ? "Close" : "Reopen";
    return text ? `${verb} ${where} with this comment:\n\n${quoted(text)}` : `${verb} ${where}.`;
  }
  if (a.kind === "label") return `${a.on ? "Add" : "Remove"} the label \`${oneText(a.label, 60)}\` ${a.on ? "to" : "from"} ${where}.`;
  if (a.kind === "reaction" && !reactionNameOk(oneText(a.emoji, 50))) return "";
  if (a.kind === "reaction") return `${a.on ? "Add" : "Remove"} the ${oneText(a.emoji, 50)} reaction on ${who(a.author)}'s comment on ${where}.`;
  if (a.kind === "fix") {
    const title = String(spec.title ?? "").trim();
    return `Fix ${where}${title ? `, "${oneText(title, 140)}"` : ""}: work in a git worktree, make the fix, run the tests, then open a PR.`;
  }
  if (a.kind === "draft") {
    const title = String(spec.title ?? "").trim();
    return `Draft a concise comment on ${where}${title ? ` ("${oneText(title, 140)}")` : ""}, and show it to me before posting.`;
  }
  return "";
}

/** The prompt a Slack thread action sends: a reply (optionally broadcast), a reaction, snooze, read. */
function slackPrompt(spec, a) {
  const id = oneText(spec.channel, 80) || "channel";
  const named = oneText(spec.channelName, 80).replace(/^#/, "");
  const bare = id.replace(/^#/, "");
  const dm = /^D[A-Z0-9]{6,}$/.test(bare);
  const label = named || (dm ? "Direct message" : bare);
  const tail = label === bare ? "" : ` (${id})`;
  // A group DM is named after its members ("Ana, Ben") or mpdm-..., never a #channel
  const group = label === "Direct message" || /^mpdm-/.test(label) || label.includes(", ");
  const channel = dm || group ? `${label}${tail}` : `#${label}${tail}`;
  const direct = spec.reply?.direct;
  const lone = Array.isArray(spec.messages) && spec.messages.length === 1 && !(direct && typeof direct === "object") && !dm && !group;
  const thread = oneText(spec.threadTs, 40) || oneText(spec.reply?.direct?.thread, 40) || (lone ? oneText(spec.messages[0]?.ts, 40) : "");
  const inThread = thread ? ` (thread_ts ${thread})` : "";
  const where = (at) =>
    thread && at && at !== thread ? ` (thread_ts ${thread}, message ${at})`
    : thread ? inThread
    : at ? ` (message ${at})`
    : "";
  if (a.kind === "reply") {
    const text = String(a.text ?? "").trim();
    if (!text) return "";
    return `Send this Slack reply via slk in ${channel}${inThread}${a.broadcast ? ", and also broadcast it to the channel" : ""}:\n\n${quoted(text)}`;
  }
  if (a.kind === "reaction" && !reactionNameOk(oneText(a.emoji, 50))) return "";
  if (a.kind === "reaction") return `${a.on ? "Add" : "Remove"} the ${oneText(a.emoji, 50)} reaction via slk on ${who(a.author, "the message")}'s message in ${channel}${where(oneText(a.ts, 40))}.`;
  if (a.kind === "snooze") return `Snooze the watch item for ${channel}${inThread} for 2 hours.`;
  if (a.kind === "read") return `Mark ${channel}${inThread} done on my watch list.`;
  if (a.kind === "draft") return `Draft a concise reply in ${channel}${inThread} to the last message, and show it to me before sending.`;
  return "";
}

/** A Teams card's chat kind: "" for a channel post, else group, oneOnOne or meeting. */
export function teamsChatKind(spec) {
  const t = String(spec?.chatType ?? "");
  if (t === "group" || t === "oneOnOne" || t === "meeting") return t;
  if (t === "channel") return "";
  return oneText(spec?.team, 80) ? "" : null;
}

/** The prompt a Teams thread action sends: a reply, a reaction, a draft request, a reminder. */
function teamsPrompt(spec, a) {
  const kind = teamsChatKind(spec);
  if (kind === null) return "";
  const name = promptSafe(spec.channel, 80);
  const subject = promptSafe(spec.subject, 160);
  const chat = oneText(spec.chat, 200);
  const chatId = /^19:[A-Za-z0-9._:@-]{1,180}$/.test(chat) ? ` (chat ${chat})` : "";
  const chatWord = { group: `group chat "${name}"`, oneOnOne: `chat with "${name}"`, meeting: `meeting chat "${name}"` }[kind];
  const where = [promptSafe(spec.team, 80), name].filter(Boolean).join(" / ");
  const there = kind ? `the Teams ${chatWord}${chatId}` : `${where || "the channel"}${subject ? ` ("${subject}")` : ""}`;
  const thread = kind ? "" : "Teams thread in ";
  if (a.kind === "reply") {
    const text = String(a.text ?? "").trim();
    if (!text) return "";
    return kind ? `Post this message to ${there}:\n\n${quoted(text)}` : `Post this reply to the Teams thread in ${there}:\n\n${quoted(text)}`;
  }
  if (a.kind === "reaction" && !reactionNameOk(oneText(a.emoji, 50))) return "";
  if (a.kind === "reaction") return `${a.on ? "Add" : "Remove"} the ${oneText(a.emoji, 50)} reaction on "${who(promptSafe(a.author, 60))}"'s ${kind ? "message in" : "Teams message in"} ${there}.`;
  if (a.kind === "draft") {
    const target = promptSafe(a.author, 80);
    const to = target && !/^(you|me|self)$/i.test(target) ? ` to "${who(target)}"` : "";
    return `Draft a reply${to} in ${kind ? "" : "Teams in "}${there}, and show it to me before sending.`;
  }
  if (a.kind === "followup") {
    const target = promptSafe(a.author, 80);
    const owner = target && !/^(you|me|self)$/i.test(target) ? `"${who(target)}"'s ` : "the ";
    return kind
      ? `Remind me tomorrow at 8:30 AM to follow up on ${owner}message in ${there}.`
      : `Remind me tomorrow at 8:30 AM to follow up on ${owner}${thread}${there}.`;
  }
  return "";
}

/** The prompt an email action sends: send, save as draft, flag, archive, or ask pi to draft it. */
function emailPrompt(spec, a) {
  const client = String(a.client ?? spec.client ?? "");
  const via = client === "mail" ? "Mail.app" : client === "outlook" ? "Outlook" : "email";
  const subject = oneText(spec.subject, 300);
  const from = oneText(typeof spec.from === "string" ? spec.from : spec.from?.name || spec.from?.addr, 120);
  if (a.kind === "send" || a.kind === "draft") {
    const head = a.kind === "draft" ? `Create this email as a draft in ${via} (do NOT send)` : `Send this email via ${via}`;
    const cc = oneText(a.cc, 400);
    const body = String(a.body ?? "").trim();
    return `${head}:\nTo: ${oneText(a.to, 400) || "(none)"}${cc ? `\nCc: ${cc}` : ""}\nSubject: ${oneText(a.subject, 300)}${body ? `\n\n${quoted(body)}` : ""}`;
  }
  if (a.kind === "flag") return `Flag "${subject}"${from ? ` from ${from}` : ""} in ${via} for follow-up.`;
  if (a.kind === "archive") return `Archive "${subject}"${from ? ` from ${from}` : ""} in ${via}.`;
  if (a.kind === "trash") return `Move "${subject}"${from ? ` from ${from}` : ""} to Trash in ${via}.`;
  if (a.kind === "ai-draft") {
    const mode = a.mode === "forward" ? "forward" : a.mode === "reply" ? "reply" : "reply all";
    const to = oneText(a.to, 200);
    return `Draft a concise ${mode} in ${via}${to ? ` to ${to}` : ""} for "${subject}", and show it to me before sending.`;
  }
  return "";
}

/** The prompt an iMessage action sends: a message, a Tapback, or a draft request. */
function imessagePrompt(spec, a) {
  const proto = String(spec.protocol ?? "") === "sms" ? "SMS" : "iMessage";
  const contact = oneText(spec.contact, 80) || "the contact";
  if (a.kind === "send") {
    const text = String(a.text ?? "").trim();
    if (!text) return "";
    return `Send this ${proto} to ${contact}:\n\n${quoted(text)}`;
  }
  if (a.kind === "tapback") return `${a.on ? "Send" : "Remove"} the ${oneText(a.emoji, 8)} Tapback on ${contact}'s message${a.text ? ` "${oneText(a.text, 80)}"` : ""} (${proto}).`;
  if (a.kind === "draft") return `Draft an ${proto} reply to ${contact}, and show it to me before sending.`;
  return "";
}

const WIDGET_PROMPTS = { "github-pr": prPrompt, "github-issue": issuePrompt, "slack-thread": slackPrompt, "teams-thread": teamsPrompt, email: emailPrompt, imessage: imessagePrompt };

/**
 * The message a widget control hands to pi. `action` names the control's act
 * ({ kind: "approve", summary, comments } for a PR review, { kind: "reply",
 * text, broadcast } for a thread, and so on); { kind: "custom", prompt } sends
 * a spec's own action verbatim. Always a string, never over the cap.
 */
export function widgetPrompt(type, spec = {}, action = {}) {
  const a = action && typeof action === "object" ? action : {};
  if (a.kind === "custom") return capPrompt(a.prompt);
  const build = WIDGET_PROMPTS[type];
  if (!build) return "";
  return capPrompt(build(spec && typeof spec === "object" ? spec : {}, a));
}
