// Rendering shared by the canvas page (served as /assets/render.mjs, with its
// styles in render.css) and botsun's chat bubbles (render/bubble.html): markdown,
// tables, charts, stats, steps, timeline, JSON, code, tree, options, kanban,
// tracker, terminal, pipeline, background jobs, diff and mermaid.
// Plain DOM nodes with CSS-variable colours, so a host stylesheet themes them;
// nothing here reads the page's state, storage or session globals. Where a
// renderer needs page behaviour (clipboard buttons, highlight.js loading, the
// kanban modal, owner links, remembered folds, talk-back) the page passes it in
// through that renderer's opts instead.
//
// A host that supplies window.mermaid itself must initialize it first
// ({ securityLevel: "strict", startOnLoad: false }); see the mermaid section.
//
// A host must NOT call DOMPurify.setConfig(): in DOMPurify 3.x a global config
// wins over every later per-call config, which would quietly drop MD_CLEAN's
// FORBID_ATTR: ["style"] (a bot could then overlay the bubble) and the image
// rules below. Want a global tweak? Use DOMPurify.addHook(). This module passes
// its own allow-lists on every call, and the sanitised markdown is parsed into
// an inert <template> and filtered there before any of it is appended.
//
// The canvas page and bubbles share renderMarkdown and its one sanitize policy
// (MD_CLEAN). The page passes its look in through opts (wrapCode: its
// .codeblock DOM; highlight: its lazily loaded highlight.js; mermaid; imgSrc:
// its own files as well as data: images).
//
// The DOM a host page styles (bubble.css):
//   .md                 markdown root
//   .md .code-wrap      a fenced block: scrolls sideways, never wraps
//     .md .code-head    its bar: .lang (the fence's language, if any) + button.copy
//     .md pre           the code; a highlighted one is pre > code.hljs
//   .md table           GFM/pipe tables
//   .chart, .tbl        renderChart / renderTable (see below)
//   .stats, .steps, .tlw, .jsonv, .code, .tree, .opts, .kanban, .tracker,
//   .term, .pipe, .jobs, .diffview, .mmd   the rest; their rules are in render.css

import { buildTree, cardKey, cardPrompt, codeFromText, codeLayout, inlineTokens, lineLabel, mentionTokens, optionLetter, optionPrompt, pipeMode, pipeRows, reactionNameOk, teamsChatKind, trackerTone, widgetPrompt, prPrompt, WIDGET_PROMPT_MAX, wrapLabel } from "./nav.mjs";

export const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
};

// ── markdown ───────────────────────────────────────────────────────────────────
// GFM via marked, sanitised by DOMPurify, fenced code coloured by highlight.js
// when the host loads it. Code scrolls sideways rather than wrapping, and every
// fence gets a copy button; opts.onCopy hands the text to the host app (botsun's
// chat WebView) instead of the clipboard.

/** What a highlighter's output may keep: <span class> and nothing else. */
export const HL_CLEAN = { ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false };
const PLAIN = new Set(["text", "txt", "plain", "plaintext", "output", "console", "log"]);

/** A fence's language, if it is one: lowercase, short, and not a plain-text alias. */
function langName(lang) {
  const name = String(lang || "").trim().split(/\s/, 1)[0].toLowerCase();
  return name && !PLAIN.has(name) && /^[a-z0-9_+#.-]{1,40}$/.test(name) ? name : null;
}

/**
 * Colour a fence in place. Only a named language (no guessing), only blocks up
 * to 16 KB, and the result is cut down to <span class> before use. `hljs`: a
 * host that loads highlight.js lazily passes it once loaded.
 */
export function highlightInto(code, lang, hljs = window.hljs) {
  const name = langName(lang);
  const text = code.textContent;
  // A huge fence would block a bubble's main thread; leave the big ones plain.
  if (!name || text.length > 16000 || !window.DOMPurify || !hljs?.getLanguage?.(name)) return;
  try {
    const html = hljs.highlight(text, { language: name, ignoreIllegals: true }).value;
    if (code.textContent !== text) return; // the host changed it meanwhile
    code.innerHTML = window.DOMPurify.sanitize(html, HL_CLEAN);
    code.classList.add("hljs");
  } catch {
    // an older highlight.js, or a language this build dropped: leave it plain
  }
}

/** A fence with no language: guess, but only for blocks small enough to be quick. */
function highlightGuess(code) {
  const hljs = window.hljs;
  const text = code.textContent;
  if (!hljs?.highlightAuto || !window.DOMPurify || text.length > 20_000) return;
  try {
    const html = hljs.highlightAuto(text).value;
    if (code.textContent !== text) return;
    code.innerHTML = window.DOMPurify.sanitize(html, HL_CLEAN);
    code.classList.add("hljs");
  } catch {}
}

// What a bubble's markdown may keep: no <style>/<form> and no style= (a section
// could restyle or overlay the bubble), no media that fetches on its own, and
// images only as data: (no tracking pixels from a bot's markdown). DOMPurify's
// defaults keep video/audio/source/picture/track and srcset/background/poster,
// and some engines fetch those, so they are named here and filtered again in
// renderMarkdown.
const MD_CLEAN = {
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "video", "audio", "source", "picture", "track"],
  FORBID_ATTR: ["style", "srcset", "background", "poster"],
  // DOMPurify's own default URI list plus botsun: (Botsun's session links), so a botsun:// href in
  // a page-drawn message survives instead of going to plain text. Botsun syncs this file
  // (`botsun render sync`); its host still decides which schemes open.
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|botsun):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};
const DATA_IMG = /^data:/i;
// An email body is untrusted and has no session links: raster data: images, the
// daemon's signed /s/<session>/img/<sig>/<b64> images, and http(s)/mailto/tel
// hrefs, never botsun: or an SVG data: URI.
const EMAIL_IMG_SRC = "\\/s\\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\\/img\\/[0-9a-f]{32}\\/[A-Za-z0-9_-]+";
const EMAIL_CLEAN = {
  ...MD_CLEAN,
  USE_PROFILES: { html: true },
  FORBID_TAGS: [...MD_CLEAN.FORBID_TAGS, "svg", "math"],
  FORBID_ATTR: MD_CLEAN.FORBID_ATTR.filter((a) => a !== "style"),
  ADD_ATTR: ["border", "cellpadding", "cellspacing", "align", "valign", "bgcolor", "width", "height"],
  ALLOWED_URI_REGEXP: new RegExp(`^(?:https?:|mailto:|tel:|${EMAIL_IMG_SRC}$|data:image\\/(?:png|jpe?g|webp|gif);base64,)`, "i"),
};
const EMAIL_IMG = new RegExp(`^(?:data:image\\/(?:png|jpe?g|webp|gif);base64,|${EMAIL_IMG_SRC}$)`, "i");
const EMAIL_HREF = /^(?:https?:|mailto:|tel:)/i;

export const PP_START = "ZjQcmQRYFpfptBannerStart";
export const PP_END = "ZjQcmQRYFpfptBannerEnd";
const PP_BANNER = /^pfptbanner/i;
const bannerNames = (el) => [el.getAttribute("id"), ...String(el.getAttribute("class") ?? "").split(/\s+/)].filter(Boolean);

export function hasProofpointBanner(value) {
  const text = String(value ?? "").toLowerCase();
  return text.includes(PP_START.toLowerCase()) || text.includes(PP_END.toLowerCase());
}

const PP_START_LC = PP_START.toLowerCase();
const PP_END_LC = PP_END.toLowerCase();

const removeMarkers = (text) => {
  let out = String(text ?? "");
  for (let guard = 0; guard < 20; guard++) {
    const low = out.toLowerCase();
    const at = low.indexOf(PP_START_LC);
    if (at < 0) break;
    const end = low.indexOf(PP_END_LC, at + PP_START_LC.length);
    out = end < 0 ? out.slice(0, at) + out.slice(at + PP_START_LC.length) : out.slice(0, at) + out.slice(end + PP_END_LC.length);
  }
  for (let guard = 0; guard < 20; guard++) {
    const at = out.toLowerCase().indexOf(PP_END_LC);
    if (at < 0) break;
    out = out.slice(0, at) + out.slice(at + PP_END_LC.length);
  }
  return out;
};

export function cleanPlainBody(text) {
  return removeMarkers(text)
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const PP_HIDE = /^(?:0+(?:\.0+)?|\.0+)(?:px|em|rem|pt|%)?$/;

export function styleDecls(raw) {
  const map = new Map();
  for (const part of String(raw ?? "").replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const at = part.indexOf(":");
    if (at < 1) continue;
    const prop = part.slice(0, at).trim().toLowerCase();
    const value = part.slice(at + 1).replace(/!\s*important/gi, "").trim().toLowerCase();
    if (prop) map.set(prop, value);
  }
  return map;
}

const SIDES = /^(?:padding|margin)(?:-(?:top|right|bottom|left))?$/;
const BORDER_EDGE = /^border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?$/;
const RADIUS = /^(?:border-radius|border-(?:top|bottom)-(?:left|right)-radius)$/;
const PX = /^(?:\d+|\d*\.\d+)(?:px|%|em|rem|pt)$/;
const NUM = /^(?:\d+|\d*\.\d+)$/;
const BAD_VALUE = /url\(|expression|var\(|attr\(|@|\\|\/\*|[<>]|javascript:|image-set|image\(|cross-fade/i;
const BAD_PROP = /^(?:position|z-index|transform|transition|animation|filter|clip-path|mask|inset|top|right|bottom|left|content|behavior|-moz-binding)$/;
const EDGE_STYLE = /^(?:none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)$/;
const COLOR = /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([\d\s.,%\/]+\)|[a-z]+)$/;
const COLOUR_WORDS = new Set(
  "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke yellow yellowgreen".split(
    " ",
  ),
);
const isColor = (value) => COLOR.test(value) && (!/^[a-z]+$/.test(value) || COLOUR_WORDS.has(value));

export function stylePropOk(prop) {
  if (BAD_PROP.test(prop)) return false;
  if (SIDES.test(prop) || BORDER_EDGE.test(prop) || RADIUS.test(prop)) return true;
  return STYLE_PROPS.has(prop);
}

const STYLE_PROPS = new Set([
  "color",
  "background",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration",
  "text-transform",
  "vertical-align",
  "white-space",
  "width",
  "max-width",
  "min-width",
  "height",
  "max-height",
  "display",
  "float",
  "overflow",
  "overflow-x",
  "overflow-y",
  "list-style-type",
  "border-collapse",
  "border-spacing",
]);

const tokens = (value) => {
  const out = [];
  let cur = "";
  let depth = 0;
  for (const ch of String(value ?? "")) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
};

const pxOf = (token) => {
  const n = Number.parseFloat(token);
  if (!Number.isFinite(n)) return NaN;
  if (token.endsWith("%")) return n;
  if (token.endsWith("em") || token.endsWith("rem")) return n * 96;
  if (token.endsWith("pt")) return (n * 4) / 3;
  return n;
};

const bounded = (token, max, pctMax = 100) => {
  if (!PX.test(token)) return false;
  return token.endsWith("%") ? Number.parseFloat(token) <= pctMax : pxOf(token) <= max;
};

const lengths = (value, most, max, pctMax) => {
  const parts = tokens(value);
  return parts.length >= 1 && parts.length <= most && parts.every((p) => PP_HIDE.test(p) || bounded(p, max, pctMax));
};

const sides = (value, allowAuto) => {
  const parts = tokens(value);
  if (!parts.length || parts.length > 4) return false;
  return parts.every((p) => (allowAuto && p === "auto") || PP_HIDE.test(p) || bounded(p, 200, 100));
};

const edge = (value) => {
  const parts = tokens(value);
  if (!parts.length || parts.length > 3) return false;
  return parts.every((p) => PP_HIDE.test(p) || bounded(p, 200, 100) || EDGE_STYLE.test(p) || isColor(p));
};

const balancedQuotes = (value) => {
  let open = "";
  for (const ch of value) {
    if (open) {
      if (ch === open) open = "";
    } else if (ch === '"' || ch === "'") open = ch;
  }
  return !open;
};

export function styleValueOk(prop, value) {
  const v = String(value ?? "").trim();
  if (!v || BAD_VALUE.test(v)) return false;
  if (SIDES.test(prop)) return sides(v, prop.startsWith("margin"));
  if (BORDER_EDGE.test(prop)) return prop.endsWith("color") ? isColor(v) : prop.endsWith("style") ? EDGE_STYLE.test(v) : edge(v);
  if (RADIUS.test(prop)) return lengths(v, 4, 200, 100);
  switch (prop) {
    case "color":
    case "background-color":
      return isColor(v);
    case "background":
      return v === "none" || isColor(v);
    case "font-family":
      return /^[a-z0-9\s,"'-]{1,120}$/i.test(v) && balancedQuotes(v);
    case "font-size":
      return Number.isFinite(sizeFrom(v, ROOT_FONT.size));
    case "letter-spacing":
      return v === "normal" || (PX.test(v) && pxOf(v) <= 200);
    case "font-weight":
      return /^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(v);
    case "font-style":
      return /^(?:normal|italic|oblique)$/.test(v);
    case "line-height":
      return v === "normal" || (NUM.test(v) && Number.parseFloat(v) <= 4) || (PX.test(v) && pxOf(v) <= 200);
    case "text-align":
      return /^(?:left|right|center|justify|start|end)$/.test(v);
    case "text-decoration":
      return /^(?:none|underline|line-through|overline)(?:\s+(?:underline|line-through|overline))?$/.test(v);
    case "text-transform":
      return /^(?:none|uppercase|lowercase|capitalize)$/.test(v);
    case "vertical-align":
      return /^(?:top|middle|bottom|baseline|sub|super)$/.test(v) || (PX.test(v) && pxOf(v) <= 200);
    case "white-space":
      return /^(?:normal|nowrap|pre|pre-wrap|pre-line)$/.test(v);
    case "width":
    case "max-width":
    case "min-width":
      return v === "auto" || v === "none" || lengths(v, 1, 2000, 100);
    case "height":
    case "max-height":
      return v === "auto" || v === "none" || lengths(v, 1, 2000, 100);
    case "display":
      return /^(?:block|inline|inline-block|table|table-row|table-cell)$/.test(v);
    case "float":
      return /^(?:left|right|none)$/.test(v);
    case "overflow":
    case "overflow-x":
    case "overflow-y":
      return /^(?:hidden|visible)$/.test(v);
    case "list-style-type":
      return /^(?:none|disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman)$/.test(v);
    case "border-collapse":
      return /^(?:collapse|separate)$/.test(v);
    case "border-spacing":
      return lengths(v, 2, 200, 100);
    default:
      return false;
  }
}

export function safeInlineStyle(raw, size = NaN) {
  const kept = [];
  for (const [prop, value] of styleDecls(raw)) {
    if (!stylePropOk(prop)) continue;
    if (prop === "font-size") {
      const own = sizeFrom(value, ROOT_FONT.size);
      if (Number.isFinite(own)) kept.push(`font-size:${fontPx(Number.isFinite(size) ? size : own)}`);
      continue;
    }
    if (styleValueOk(prop, value)) kept.push(`${prop}:${value}`);
  }
  return kept.join(";");
}

const sizePx = (value) => {
  const m = /^(\d+(?:\.\d+)?|\.\d+)(?:px)?$/.exec(String(value ?? "").trim());
  return m ? Number.parseFloat(m[1]) : NaN;
};

const clips = (value) => /^(?:hidden|scroll|auto|clip)$/.test(String(value ?? ""));

const SIZE_WORDS = new Map([
  ["xx-small", 9],
  ["x-small", 10],
  ["small", 13],
  ["medium", 16],
  ["large", 18],
  ["x-large", 24],
  ["xx-large", 32],
  ["xxx-large", 48],
]);
const FONT_SIZE_ATTR = new Map([
  ["1", 10],
  ["2", 13],
  ["3", 16],
  ["4", 18],
  ["5", 24],
  ["6", 32],
  ["7", 48],
]);
const ROOT_FONT = { size: 16, color: "black" };
const NO_KIDS = { read: false, paint: false };

const sizeFrom = (value, base) => {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "smaller") return base * 0.8333;
  if (v === "larger") return base * 1.2;
  if (SIZE_WORDS.has(v)) return SIZE_WORDS.get(v);
  const m = /^(\d+(?:\.\d+)?|\.\d+)(px|pt|em|rem|%)$/.exec(v);
  if (!m) return /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v) ? Number.parseFloat(v) : NaN;
  const n = Number.parseFloat(m[1]);
  if (m[2] === "pt") return (n * 4) / 3;
  if (m[2] === "em") return base * n;
  if (m[2] === "rem") return 16 * n;
  if (m[2] === "%") return (base * n) / 100;
  return n;
};

const fontPx = (n) => {
  if (!Number.isFinite(n) || n < 4) return "0";
  return `${Math.round(Math.min(96, n) * 100) / 100}px`;
};

const fontOf = (el, d, base) => {
  const size = sizeFrom(d.get("font-size"), base.size);
  const attr = FONT_SIZE_ATTR.get(String(el.getAttribute("size") ?? ""));
  const color = d.get("color");
  return {
    size: Number.isFinite(size) ? size : el.tagName === "FONT" && attr ? attr : base.size,
    color: color && color !== "inherit" ? color : base.color,
  };
};

const paintsSelf = (el, imgOk) =>
  el.tagName === "IMG" ? imgOk.test(el.getAttribute("src") || "") : el.tagName === "TABLE" ? !!el.firstElementChild || el.textContent.trim() !== "" : false;

const elementFacts = (root, imgOk) => {
  const facts = new Map();
  if (!root) return facts;
  const els = root.querySelectorAll("*");
  const base = root.nodeType === 1 ? fontOf(root, styleDecls(root.getAttribute("style")), ROOT_FONT) : ROOT_FONT;
  for (const el of els) {
    const d = styleDecls(el.getAttribute("style"));
    const next = (el.parentElement && facts.get(el.parentElement)?.eff) || base;
    const eff = fontOf(el, d, next);
    const painted = paintsSelf(el, imgOk);
    facts.set(el, { d, eff, painted, self: painted || eff.size >= 4, wash: painted || eff.color !== "transparent", kids: { read: false, paint: false }, desc: { read: false, paint: false }, text: false, hidden: false });
  }
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    const f = facts.get(el);
    let text = false;
    for (const c of el.childNodes) {
      if (c.nodeType === 3) {
        if (String(c.nodeValue).trim()) text = true;
        continue;
      }
      const cf = c.nodeType === 1 ? facts.get(c) : null;
      if (!cf || cf.hidden) continue;
      if (cf.desc.read) f.kids.read = true;
      if (cf.desc.paint) f.kids.paint = true;
      if (cf.text) text = true;
    }
    f.text = text;
    f.desc = { read: f.self || f.kids.read, paint: f.wash || f.kids.paint };
    f.hidden = el.hasAttribute("hidden") || hidesWith(f.d, text, f.kids, f.eff.size, f.painted);
  }
  return facts;
};

const kidsFlags = (facts, el) => {
  const kids = { read: false, paint: false };
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    const cf = facts.get(c);
    if (!cf || cf.hidden) continue;
    if (cf.desc.read) kids.read = true;
    if (cf.desc.paint) kids.paint = true;
  }
  return kids;
};

const hidesWith = (d, shown, kids, size = NaN, painted = false) => {
  const get = (p) => String(d.get(p) ?? "");
  const overflow = clips(get("overflow")) || clips(get("overflow-x")) || clips(get("overflow-y"));
  const flat = PP_HIDE.test(get("height")) || PP_HIDE.test(get("max-height"));
  const tiny = Number.isFinite(size) ? size : sizeFrom(get("font-size"), ROOT_FONT.size);
  if (get("display") === "none") return true;
  if (/^(?:hidden|collapse)$/.test(get("visibility"))) return true;
  if (PP_HIDE.test(get("opacity"))) return true;
  if (get("mso-hide") === "all") return true;
  if (get("color") === "transparent" && !kids.paint) return true;
  if (Number.isFinite(tiny) && tiny < 4 && !kids.read && !painted) return true;
  if (flat && (overflow || !shown)) return true;
  if (overflow && (sizePx(get("height")) <= 2 || sizePx(get("max-height")) <= 2)) return true;
  if (/^(?:0(?:px|em|rem|pt)?|1px)$/.test(get("font-size")) && !kids.read && !painted) {
    for (const p of ["line-height", "max-height", "height", "overflow", "display", "visibility", "mso-hide", "color", "width"]) if (d.has(p)) return true;
  }
  return false;
};

export function styleHides(raw, content = "", el = null) {
  const d = styleDecls(raw);
  const facts = el ? elementFacts(el, EMAIL_IMG) : null;
  return hidesWith(d, String(content ?? "").trim() !== "", facts ? kidsFlags(facts, el) : NO_KIDS, sizeFrom(d.get("font-size"), ROOT_FONT.size));
}

export function stripHiddenContent(root, opts = {}) {
  const imgOk = opts.imgSrc instanceof RegExp ? opts.imgSrc : EMAIL_IMG;
  const facts = opts.facts instanceof Map ? opts.facts : elementFacts(root, imgOk);
  const gone = new Set();
  for (const el of root.querySelectorAll("*")) {
    if (!el.hasAttribute("hidden") && !facts.get(el)?.hidden) continue;
    gone.add(el);
    if (!gone.has(el.parentElement)) el.remove();
  }
  return root;
}

export function stripExternalBanner(root) {
  for (const el of root.querySelectorAll("[id], [class]")) {
    if (bannerNames(el).some((name) => PP_BANNER.test(name))) el.remove();
  }
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  const splice = (from, to) => {
    let off = 0;
    for (const n of nodes) {
      const text = n.nodeValue || "";
      const start = off;
      off += text.length;
      if (off <= from || start >= to) continue;
      const a = Math.max(0, from - start);
      const b = Math.min(text.length, to - start);
      n.nodeValue = text.slice(0, a) + text.slice(b);
    }
  };
  const find = () => nodes.map((n) => n.nodeValue || "").join("");
  for (let guard = 0; guard < 20; guard++) {
    const joined = find();
    const low = joined.toLowerCase();
    const at = low.indexOf(PP_START_LC);
    if (at < 0) break;
    const end = low.indexOf(PP_END_LC, at + PP_START_LC.length);
    splice(at, end < 0 ? at + PP_START_LC.length : end + PP_END_LC.length);
  }
  for (let guard = 0; guard < 20; guard++) {
    const at = find().toLowerCase().indexOf(PP_END_LC);
    if (at < 0) break;
    splice(at, at + PP_END_LC.length);
  }
  return root;
}

export function safeStyleAttributes(root, opts = {}) {
  const facts = opts.facts instanceof Map ? opts.facts : elementFacts(root, EMAIL_IMG);
  for (const el of root.querySelectorAll("[style]")) {
    const style = safeInlineStyle(el.getAttribute("style"), facts.get(el)?.eff.size);
    if (style) el.setAttribute("style", style);
    else el.removeAttribute("style");
  }
  return root;
}

const HTML_ATTR_MAX = { width: 2000, height: 2000, cellpadding: 200, cellspacing: 200, border: 20 };

export function capHtmlAttributes(root) {
  for (const el of root.querySelectorAll("[width], [height], [cellpadding], [cellspacing], [border]")) {
    for (const [name, max] of Object.entries(HTML_ATTR_MAX)) {
      const raw = el.getAttribute(name);
      if (raw == null) continue;
      const digits = /^(\d+)/.exec(String(raw).trim());
      if (!digits) el.removeAttribute(name);
      else if (Number(digits[1]) > max) el.setAttribute(name, String(max));
    }
  }
  for (const el of root.querySelectorAll("[bgcolor]")) {
    const color = String(el.getAttribute("bgcolor") ?? "").trim().toLowerCase();
    if (!isColor(color)) el.removeAttribute("bgcolor");
  }
  return root;
}

// GFM task items: marked writes a disabled checkbox, which MD_CLEAN's no-<input>
// rule would drop with its meaning. A span with a box character keeps it, inert.
const TASK_BOX = /<input (checked="" )?disabled="" type="checkbox"\s*\/?>/g;
const taskBoxes = (html) => html.replace(TASK_BOX, (_m, on) => `<span class="task-box${on ? " done" : ""}">${on ? "\u2611" : "\u2610"}</span>`);

/**
 * Put text on the clipboard: opts.onCopy first (the host app's own pasteboard),
 * else the async Clipboard API. Throws when neither works, so the button can
 * say so.
 */
async function copyText(text, opts) {
  if (typeof opts?.onCopy === "function") return opts.onCopy(text);
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  throw new Error("no clipboard");
}

/** A copy button that confirms, then goes back to "Copy". */
function copyButton(getText, opts) {
  const b = h("button", { class: "copy", type: "button", title: "Copy", "aria-label": "Copy code" }, "Copy");
  let timer;
  b.addEventListener("click", async (e) => {
    e.preventDefault();
    clearTimeout(timer);
    try {
      await copyText(getText(), opts);
      b.textContent = "Copied";
      b.classList.add("ok");
    } catch {
      b.textContent = "Failed";
      b.classList.add("bad");
    }
    timer = setTimeout(() => ((b.textContent = "Copy"), b.classList.remove("ok", "bad")), 1400);
  });
  return b;
}

/**
 * Sanitize untrusted HTML (e.g. an email body) through the same inert <template>
 * + DOMPurify MD_CLEAN pipeline as renderMarkdown: strips scripts, forms, media
 * fetches and remote <img> tracking pixels (only raster data:image/* and
 * the daemon's own signed /s/<session>/img/... images survive), removes what
 * the sender hid (a preview header, an external-sender banner), keeps inline
 * style through a strict allowlist, and keeps only http(s)/mailto/tel links.
 * Returns null if DOMPurify isn't loaded so callers can fall back to plain text.
 */
export function renderSanitizedHtml(rawHtml, opts = {}) {
  if (!window.DOMPurify) return null;
  const el = h("div", { class: "md cw-mail-html" });
  const tpl = document.createElement("template");
  tpl.innerHTML = window.DOMPurify.sanitize(String(rawHtml ?? ""), EMAIL_CLEAN);
  const imgOk = opts.imgSrc instanceof RegExp ? opts.imgSrc : EMAIL_IMG;
  const facts = elementFacts(tpl.content, imgOk);
  stripHiddenContent(tpl.content, { imgSrc: imgOk, facts });
  stripExternalBanner(tpl.content);
  capHtmlAttributes(tpl.content);
  safeStyleAttributes(tpl.content, { facts });
  for (const bad of tpl.content.querySelectorAll("svg, math, picture, source, video, audio, track, iframe, frame, object, embed")) bad.remove();
  for (const n of tpl.content.querySelectorAll("[srcset], [background], [poster]")) for (const attr of ["srcset", "background", "poster"]) n.removeAttribute(attr);
  for (const img of tpl.content.querySelectorAll("img")) if (!imgOk.test(img.getAttribute("src") || "")) img.remove();
  for (const a of tpl.content.querySelectorAll("a")) {
    const href = a.getAttribute("href") || "";
    if (!EMAIL_HREF.test(href)) a.replaceWith(...a.childNodes);
  }
  if (typeof opts.url === "function") {
    for (const n of tpl.content.querySelectorAll("img[src], a[href]")) {
      const attr = n.tagName === "IMG" ? "src" : "href";
      n.setAttribute(attr, opts.url(n.getAttribute(attr)));
    }
  }
  el.append(tpl.content);
  for (const a of el.querySelectorAll("a[href]")) {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  }
  return el;
}

/**
 * Markdown as a detached div.md. GFM (tables, strikethrough, autolinks) comes
 * from marked; DOMPurify decides what survives, so a bot's HTML can't script
 * the host page.
 *
 * opts (all optional): onCopy (see copyButton); imgSrc, a RegExp an <img src>
 * must match (default data: only); mermaid(box, source), drawing ```mermaid
 * fences into an empty div instead of showing their source; highlight(code,
 * lang), instead of highlightInto/highlightGuess; wrapCode(pre, code, lang),
 * putting each fence in the host's own wrapper instead of .code-wrap; url(u),
 * rewriting each surviving <img src> and <a href> before anything is fetched.
 */
export function renderMarkdown(text, opts = {}) {
  const el = h("div", { class: "md" });
  if (!window.marked || !window.DOMPurify) {
    el.append(h("pre", {}, text));
    return el;
  }
  // Parse into a <template>: its contents are inert, so nothing the bot wrote
  // is fetched or run while it is being filtered (an el.innerHTML on a div the
  // live document owns would already start an <img> fetch). What survives is
  // appended to the detached div this returns.
  const tpl = document.createElement("template");
  const html = taskBoxes(window.marked.parse(text, opts.prOrigin === undefined ? { gfm: true } : { gfm: true, breaks: true }));
  if (opts.prOrigin === undefined) tpl.innerHTML = window.DOMPurify.sanitize(html, MD_CLEAN);
  else {
    tpl.innerHTML = html;
    const paths = preparePrHtml(tpl.content, opts.prOrigin, opts.images);
    tpl.innerHTML = window.DOMPurify.sanitize(tpl.innerHTML, PR_CLEAN);
    cleanPrAttributes(tpl.content, opts.prOrigin, paths);
    if (text.trim() && !tpl.content.textContent.trim() && !tpl.content.querySelector("img,hr,br")) {
      tpl.innerHTML = html;
      if (text.lastIndexOf("<") > text.lastIndexOf(">") || !prDroppedOnly(tpl.content)) el.append(h("pre", {}, text));
      return el;
    }
  }
  for (const bad of tpl.content.querySelectorAll("picture, source, video, audio, track")) bad.remove();
  // Dropping the attribute is what stops the fetch; the element (and its text)
  // stays, so <td background> keeps its cell.
  for (const el of tpl.content.querySelectorAll("[srcset], [background], [poster]")) for (const attr of ["srcset", "background", "poster"]) el.removeAttribute(attr);
  const imgOk = opts.imgSrc instanceof RegExp ? opts.imgSrc : DATA_IMG;
  for (const img of tpl.content.querySelectorAll("img")) {
    if (opts.prOrigin !== undefined) loadPrImage(img, opts.imgSrc);
    else if (!imgOk.test(img.getAttribute("src") || "")) img.remove();
  }
  if (typeof opts.url === "function") {
    for (const n of tpl.content.querySelectorAll("img[src], a[href]")) {
      const attr = n.tagName === "IMG" ? "src" : "href";
      n.setAttribute(attr, opts.url(n.getAttribute(attr)));
    }
  }
  el.append(tpl.content);
  // A bubble is its own page: links leave for the real browser.
  for (const a of el.querySelectorAll("a[href]")) {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  }
  if (typeof opts.mermaid === "function") {
    for (const code of el.querySelectorAll("pre > code.language-mermaid")) {
      const box = h("div");
      code.parentElement.replaceWith(box);
      opts.mermaid(box, code.textContent);
    }
  }
  for (const pre of el.querySelectorAll("pre")) {
    const code = pre.querySelector("code") || pre;
    const lang = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9);
    if (opts.prOrigin !== undefined && code.firstElementChild) {
      // colouring works on the text alone and would drop a stranger's links and pictures in here
    } else if (typeof opts.highlight === "function") opts.highlight(code, lang);
    else if (lang) highlightInto(code, lang);
    else highlightGuess(code);
    if (typeof opts.wrapCode === "function") {
      opts.wrapCode(pre, code, lang);
      continue;
    }
    // The empty span keeps the bar's layout when the fence has no language.
    const head = h("div", { class: "code-head" }, lang ? h("span", { class: "lang" }, lang) : h("span"), copyButton(() => code.textContent.replace(/\n$/, ""), opts));
    const wrap = h("div", { class: "code-wrap" });
    pre.replaceWith(wrap);
    wrap.append(head, pre);
  }
  return el;
}

// ── charts ─────────────────────────────────────────────────────────────────────
// A chart section is a small JSON spec drawn here as SVG. Colours are CSS
// variables (--c1…--c8 and the status colours), so light and dark need no
// redraw. It redraws on width changes so text stays its real size.
// { type: bar|line|area|scatter|pie|donut, labels, series: [{ name, data, color }],
//   stacked, horizontal, x: { label }, y: { label, unit, prefix, min, max }, height, caption }

const SVG_NS = "http://www.w3.org/2000/svg";
export function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, String(v));
  for (const k of kids.flat()) if (k != null && k !== false) el.append(typeof k === "string" || typeof k === "number" ? String(k) : k);
  return el;
}
export const tip = (text) => svg("title", {}, text);
export const NAMED = new Set(["accent", "ok", "warn", "bad", "ink", "dim"]);
export const seriesColor = (s, i) => (/^c[1-8]$/.test(s?.color) || NAMED.has(s?.color) ? `var(--${s.color})` : `var(--c${(i % 8) + 1})`);
export const textW = (s) => String(s).length * 6.4;
export const clip = (s, n = 18) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

export function niceScale(lo, hi, count) {
  if (!(hi > lo)) [lo, hi] = lo === 0 ? [0, 1] : [Math.min(lo, 0), Math.max(hi, 0) || Math.abs(lo)];
  const raw = (hi - lo) / Math.max(count, 1);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const a = Math.floor(lo / step + 1e-9) * step;
  const b = Math.ceil(hi / step - 1e-9) * step;
  const ticks = [];
  for (let v = a; v <= b + step / 2; v += step) ticks.push(Number(v.toFixed(10)));
  return { lo: a, hi: b, ticks };
}

export function fmtValue(v, axis = {}, tick = false) {
  const abs = Math.abs(v);
  const opts = abs >= 1e5 ? { notation: "compact", maximumFractionDigits: 1 } : { maximumFractionDigits: abs > 0 && abs < 1 ? 3 : 2 };
  const unit = axis.unit ? (axis.unit === "%" ? "%" : tick && axis.unit.length > 3 ? "" : `\u2009${axis.unit}`) : "";
  return `${axis.prefix ?? ""}${new Intl.NumberFormat(undefined, opts).format(v)}${unit}`;
}

export function renderChart(spec) {
  const pie = spec.type === "pie" || spec.type === "donut";
  const series = spec.series || [];
  const legend = pie
    ? (() => {
        const data = series[0]?.data || [];
        const total = data.reduce((a, b) => a + (b || 0), 0) || 1;
        return (spec.labels || []).map((l, i) => [l, `var(--c${(i % 8) + 1})`, ` ${fmtValue(data[i] ?? 0, spec.y)} · ${Math.round(((data[i] || 0) / total) * 100)}%`]);
      })()
    : series.length > 1
      ? series.map((s, i) => [s.name || `Series ${i + 1}`, seriesColor(s, i), ""])
      : [];
  const plot = h("div", { class: "chart-plot" });
  const wrap = h(
    "figure",
    { class: "chart" },
    legend.length ? h("div", { class: "chart-legend" }, legend.map(([name, color, extra]) => h("span", {}, h("i", { style: `background:${color}` }), name, extra ? h("em", {}, extra) : null))) : null,
    plot,
    spec.caption ? h("figcaption", { class: "chart-cap" }, spec.caption) : null,
  );
  let lastW = 0;
  let raf = 0;
  const draw = () => {
    raf = 0;
    const w = Math.floor(plot.clientWidth);
    if (!w || Math.abs(w - lastW) < 2) return;
    lastW = w;
    try {
      plot.replaceChildren(pie ? drawPie(spec, w) : drawXY(spec, w));
    } catch (e) {
      plot.replaceChildren(h("div", { class: "err" }, `chart: ${e.message}`));
    }
  };
  // Only a width change needs a redraw, and it happens one frame later: the new
  // plot changes the element's height, and resizing inside the observer's own
  // callback is what makes browsers report "ResizeObserver loop completed with
  // undelivered notifications".
  new ResizeObserver((entries) => {
    if (raf || entries.every((e) => Math.floor(e.contentRect.width) === lastW)) return;
    raf = window.requestAnimationFrame(draw);
  }).observe(plot);
  return wrap;
}

export function drawXY(spec, W) {
  const type = spec.type;
  const series = spec.series;
  const scatter = type === "scatter";
  const horiz = type === "bar" && !!spec.horizontal;
  const stacked = !!spec.stacked && (type === "bar" || type === "area");
  const labels = scatter ? [] : (spec.labels || []).map(String);
  const n = labels.length;
  const ya = spec.y || {};
  const xa = spec.x || {};
  const pts = (s) => s.data.map((p) => (Array.isArray(p) ? { x: p[0], y: p[1], label: p[2] } : p)).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));

  // Value domain, with stacks summed and bars and areas reaching zero.
  let vals = [];
  if (scatter) vals = series.flatMap((s) => pts(s).map((p) => p.y));
  else if (stacked)
    for (let i = 0; i < n; i++) {
      let pos = 0;
      let neg = 0;
      for (const s of series) (s.data[i] ?? 0) >= 0 ? (pos += s.data[i] ?? 0) : (neg += s.data[i]);
      vals.push(pos, neg);
    }
  else vals = series.flatMap((s) => s.data.filter((v) => Number.isFinite(v)));
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (type === "bar" || type === "area") (lo = Math.min(0, lo)), (hi = Math.max(0, hi));
  const H = Math.min(Math.max(spec.height || (horiz ? n * (series.length > 1 && !stacked ? series.length * 13 + 12 : 28) + 44 : 280), 120), 900);
  const vs = niceScale(ya.min ?? lo, ya.max ?? hi, horiz ? Math.max(2, Math.floor(W / 120)) : Math.max(2, Math.floor(H / 56)));
  if (ya.min != null) (vs.lo = ya.min), (vs.ticks = vs.ticks.filter((t) => t >= ya.min));
  if (ya.max != null) (vs.hi = ya.max), (vs.ticks = vs.ticks.filter((t) => t <= ya.max));

  const tickLabels = vs.ticks.map((t) => fmtValue(t, ya, true));
  const top = 8;
  const right = 14;
  let left;
  let bottom = 22 + (horiz ? (ya.label ? 16 : 0) : xa.label ? 16 : 0);
  if (horiz) left = Math.min(Math.max(...labels.map((l) => textW(clip(l, 24)))) + 12, W * 0.4);
  else left = Math.max(...tickLabels.map(textW)) + 10 + (ya.label ? 16 : 0);
  const pw = Math.max(W - left - right, 40);
  const ph = Math.max(H - top - bottom, 40);
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img" });
  const grid = svg("g", { class: "grid" });
  const axis = svg("g", { class: "axis" });
  const marks = svg("g", { class: "marks" });
  root.append(grid, marks, axis);
  const span = vs.hi - vs.lo || 1;
  const vpos = horiz ? (v) => left + ((v - vs.lo) / span) * pw : (v) => top + (1 - (v - vs.lo) / span) * ph;
  const zero = vpos(Math.min(Math.max(0, vs.lo), vs.hi));

  // Value gridlines and their labels.
  vs.ticks.forEach((t, i) => {
    const p = vpos(t);
    const cls = t === 0 ? "zero" : null;
    if (horiz) {
      grid.append(svg("line", { x1: p, x2: p, y1: top, y2: top + ph, class: cls }));
      axis.append(svg("text", { x: p, y: top + ph + 15, "text-anchor": "middle" }, tickLabels[i]));
    } else {
      grid.append(svg("line", { x1: left, x2: left + pw, y1: p, y2: p, class: cls }));
      axis.append(svg("text", { x: left - 6, y: p + 3.5, "text-anchor": "end" }, tickLabels[i]));
    }
  });
  const valueLabel = ya.label;
  if (valueLabel && horiz) axis.append(svg("text", { class: "al", x: left + pw / 2, y: H - 4, "text-anchor": "middle" }, valueLabel));
  if (valueLabel && !horiz) axis.append(svg("text", { class: "al", transform: `translate(11 ${top + ph / 2}) rotate(-90)`, "text-anchor": "middle" }, valueLabel));
  if (xa.label && !horiz) axis.append(svg("text", { class: "al", x: left + pw / 2, y: H - 4, "text-anchor": "middle" }, xa.label));

  if (scatter) {
    const xs = series.flatMap((s) => pts(s).map((p) => p.x));
    const xsc = niceScale(xa.min ?? Math.min(...xs), xa.max ?? Math.max(...xs), Math.max(2, Math.floor(pw / 90)));
    const xspan = xsc.hi - xsc.lo || 1;
    const xpos = (v) => left + ((v - xsc.lo) / xspan) * pw;
    for (const t of xsc.ticks) {
      grid.append(svg("line", { x1: xpos(t), x2: xpos(t), y1: top, y2: top + ph, class: "minor" }));
      axis.append(svg("text", { x: xpos(t), y: top + ph + 15, "text-anchor": "middle" }, fmtValue(t, xa, true)));
    }
    series.forEach((s, si) => {
      const color = seriesColor(s, si);
      for (const p of pts(s)) marks.append(svg("circle", { class: "pt", cx: xpos(p.x), cy: vpos(p.y), r: 4, style: `fill:${color}` }, tip(`${p.label ? `${p.label}: ` : ""}${s.name ? `${s.name} · ` : ""}${fmtValue(p.x, xa)}, ${fmtValue(p.y, ya)}`)));
    });
    return root;
  }

  // Categories: one band each, labels thinned to fit.
  const band = (horiz ? ph : pw) / Math.max(n, 1);
  const cpos = (i) => (horiz ? top : left) + (i + 0.5) * band;
  if (horiz) {
    labels.forEach((l, i) => axis.append(svg("text", { x: left - 6, y: cpos(i) + 3.5, "text-anchor": "end" }, clip(l, 24), l.length > 24 ? tip(l) : null)));
  } else {
    const every = Math.max(1, Math.ceil((Math.max(...labels.map((l) => textW(clip(l)))) + 10) / band));
    labels.forEach((l, i) => i % every === 0 && axis.append(svg("text", { x: cpos(i), y: top + ph + 15, "text-anchor": "middle" }, clip(l), l.length > 18 ? tip(l) : null)));
  }

  if (type === "bar") {
    const group = band * (n > 1 ? 0.74 : 0.5);
    const bw = stacked ? group : group / series.length;
    const pos = new Array(n).fill(0);
    const neg = new Array(n).fill(0);
    series.forEach((s, si) => {
      const color = seriesColor(s, si);
      s.data.forEach((v, i) => {
        if (!Number.isFinite(v)) return;
        let a = 0;
        if (stacked) v >= 0 ? ((a = pos[i]), (pos[i] += v)) : ((a = neg[i]), (neg[i] += v));
        const p0 = vpos(a);
        const p1 = vpos(a + v);
        const off = cpos(i) - group / 2 + (stacked ? 0 : si * bw);
        const thick = Math.max(bw - (stacked || series.length === 1 ? 0 : 1.5), 1);
        const rect = horiz
          ? { x: Math.min(p0, p1), y: off, width: Math.max(Math.abs(p1 - p0), 0.5), height: thick }
          : { x: off, y: Math.min(p0, p1), width: thick, height: Math.max(Math.abs(p1 - p0), 0.5) };
        marks.append(svg("rect", { class: "bar", ...rect, rx: Math.min(2.5, thick / 4), style: `fill:${color}` }, tip(`${labels[i]}${s.name ? ` · ${s.name}` : ""}: ${fmtValue(v, ya)}`)));
      });
    });
    return root;
  }

  // Lines and areas: points at band centres, a gap for each null.
  const base = new Array(n).fill(0);
  series.forEach((s, si) => {
    const color = seriesColor(s, si);
    const tops = s.data.map((v, i) => (Number.isFinite(v) ? (stacked ? base[i] + v : v) : null));
    const runs = [];
    let run = [];
    tops.forEach((v, i) => (v == null ? (run.length && runs.push(run), (run = [])) : run.push(i)));
    if (run.length) runs.push(run);
    for (const r of runs) {
      const line = r.map((i, k) => `${k ? "L" : "M"}${cpos(i).toFixed(1)},${vpos(tops[i]).toFixed(1)}`).join("");
      if (type === "area") {
        const back = r
          .slice()
          .reverse()
          .map((i) => `L${cpos(i).toFixed(1)},${(stacked ? vpos(base[i]) : zero).toFixed(1)}`)
          .join("");
        marks.append(svg("path", { class: "area", d: `${line}${back}Z`, style: `fill:${color}` }));
      }
      marks.append(svg("path", { class: "line", d: line, style: `stroke:${color}` }));
    }
    if (n <= 80)
      s.data.forEach((v, i) => {
        if (!Number.isFinite(v)) return;
        marks.append(svg("circle", { class: "pt", cx: cpos(i), cy: vpos(tops[i]), r: n <= 24 ? 3.2 : 2.2, style: `fill:${color}` }, tip(`${labels[i]}${s.name ? ` · ${s.name}` : ""}: ${fmtValue(v, ya)}`)));
      });
    if (stacked) tops.forEach((v, i) => v != null && (base[i] = v));
  });
  return root;
}

export function drawPie(spec, W) {
  const data = (spec.series[0]?.data || []).map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const labels = (spec.labels || []).map(String);
  const total = data.reduce((a, b) => a + b, 0);
  const H = Math.min(Math.max(spec.height || 240, 120), 900);
  const r = Math.min(H / 2 - 6, W / 2 - 6);
  const inner = spec.type === "donut" ? r * 0.6 : 0;
  const cx = W / 2;
  const cy = H / 2;
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img" });
  if (!total) return root;
  const at = (a, rad) => [cx + rad * Math.sin(a), cy - rad * Math.cos(a)];
  let a0 = 0;
  data.forEach((v, i) => {
    if (!v) return;
    const a1 = a0 + (v / total) * Math.PI * 2;
    const color = `var(--c${(i % 8) + 1})`;
    const label = `${labels[i] ?? ""}: ${fmtValue(v, spec.y)} (${Math.round((v / total) * 100)}%)`;
    if (v === total) {
      marks(svg("circle", { class: "slice", cx, cy, r, style: `fill:${color}` }, tip(label)));
    } else {
      const big = a1 - a0 > Math.PI ? 1 : 0;
      const [x0, y0] = at(a0, r);
      const [x1, y1] = at(a1, r);
      let d = `M${cx},${cy}L${x0},${y0}A${r},${r} 0 ${big} 1 ${x1},${y1}Z`;
      if (inner) {
        const [ix0, iy0] = at(a0, inner);
        const [ix1, iy1] = at(a1, inner);
        d = `M${ix0},${iy0}L${x0},${y0}A${r},${r} 0 ${big} 1 ${x1},${y1}L${ix1},${iy1}A${inner},${inner} 0 ${big} 0 ${ix0},${iy0}Z`;
      }
      marks(svg("path", { class: "slice", d, style: `fill:${color}` }, tip(label)));
    }
    a0 = a1;
  });
  if (inner) {
    if (data.filter(Boolean).length === 1) root.append(svg("circle", { cx, cy, r: inner, class: "hole" }));
    root.append(svg("text", { class: "total", x: cx, y: cy + 2, "text-anchor": "middle" }, fmtValue(total, spec.y)), svg("text", { x: cx, y: cy + 18, "text-anchor": "middle" }, "total"));
  }
  return root;
  function marks(el) {
    root.append(el);
  }
}

/** A small line of numbers with a dot on the last one; null leaves a gap. */
export function sparkSvg(data, w = 90, hgt = 26, color = "var(--accent)") {
  const vals = (data || []).filter(Number.isFinite);
  if (vals.length < 2) return null;
  const lo = Math.min(...vals);
  const span = Math.max(...vals) - lo || 1;
  const x = (i) => 2 + (i / (data.length - 1)) * (w - 4);
  const y = (v) => 3 + (1 - (v - lo) / span) * (hgt - 6);
  let d = "";
  let pen = false;
  data.forEach((v, i) => {
    if (!Number.isFinite(v)) return void (pen = false);
    d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  let li = data.length - 1;
  while (li > 0 && !Number.isFinite(data[li])) li--;
  return svg("svg", { class: "spark", viewBox: `0 0 ${w} ${hgt}`, width: w, height: hgt, "aria-hidden": "true" }, svg("path", { d, style: `stroke:${color}` }), svg("circle", { cx: x(li), cy: y(data[li]), r: 2.2, style: `fill:${color}` }));
}

// ── table ──────────────────────────────────────────────────────────────────────────
// Rows from JSON or CSV: click a header to sort (asc, desc, off), type to
// filter, typed cells (number, bar, spark, tag, link, code), 500 rows at a time.

export const TAG_TONE = [
  [/^(ok|pass(ed|ing)?|success(ful)?|succeeded|done|yes|up|green|healthy|merged|open|active)$/i, "ok"],
  [/^(fail(ed|ing|ure)?|error|errored|broken|no|down|red|critical|high|blocked)$/i, "bad"],
  [/^(warn(ing)?|pending|queued|running|medium|yellow|slow|draft|skipped|flaky)$/i, "warn"],
];

export function renderTable(spec) {
  const rows = spec.rows || [];
  let cols = spec.columns;
  if (!cols) cols = Array.isArray(rows[0]) ? rows[0].map((_, i) => `Column ${i + 1}`) : [...new Set(rows.slice(0, 50).flatMap((r) => Object.keys(r)))];
  cols = cols.map((c, i) => (typeof c === "string" ? { label: c, key: c } : { ...c, label: c.label ?? c.key, key: c.key ?? c.label ?? String(i) }));
  const data = rows.map((r) => cols.map((c, i) => (Array.isArray(r) ? r[i] : r?.[c.key])));
  for (const [i, c] of cols.entries()) {
    if (c.type) continue;
    const vals = data.map((r) => r[i]).filter((v) => v != null && v !== "");
    c.type = !vals.length ? "text" : vals.every((v) => typeof v === "number") ? "number" : vals.every((v) => Array.isArray(v) && v.every((x) => x === null || typeof x === "number")) ? "spark" : "text";
  }
  const max = cols.map((c, i) => (c.type === "bar" ? Math.max(0, ...data.map((r) => (Number.isFinite(r[i]) ? Math.abs(r[i]) : 0))) : 0));
  const text = (v) => (v == null ? "" : Array.isArray(v) ? "" : typeof v === "object" ? String(v.text ?? v.href ?? "") : String(v));
  const haystack = data.map((r) => r.map(text).join(" \u0001 ").toLowerCase());
  const sortKey = (v, c) => (c.type === "spark" ? (Array.isArray(v) ? v.filter(Number.isFinite).at(-1) : null) : c.type === "number" || c.type === "bar" ? (Number.isFinite(v) ? v : null) : text(v) || null);

  const cell = (v, c, i) => {
    if (v == null || v === "") return h("td", { class: "nil" }, "–");
    switch (c.type) {
      case "number":
        return h("td", { class: "num" }, typeof v === "number" ? fmtValue(v, c) : String(v));
      case "bar": {
        const pct = max[i] && Number.isFinite(v) ? (Math.abs(v) / max[i]) * 100 : 0;
        return h("td", { class: "barc" }, h("div", {}, h("span", { class: "cbar" }, h("i", { style: `width:${pct.toFixed(1)}%` })), h("span", { class: "num" }, Number.isFinite(v) ? fmtValue(v, c) : String(v))));
      }
      case "spark":
        return h("td", { class: "sparkc" }, Array.isArray(v) ? sparkSvg(v, 84, 20) || "–" : String(v));
      case "tag": {
        const tone = TAG_TONE.find(([re]) => re.test(String(v).trim()))?.[1];
        return h("td", {}, h("span", { class: `ctag${tone ? ` ${tone}` : ""}` }, String(v)));
      }
      case "link": {
        const href = typeof v === "object" ? v.href : v;
        const label = typeof v === "object" ? v.text ?? v.href : v;
        return h("td", {}, /^https?:\/\//i.test(String(href)) ? h("a", { href, target: "_blank", rel: "noopener noreferrer" }, String(label)) : String(label));
      }
      case "code":
        return h("td", {}, h("code", {}, String(v)));
      default:
        return h("td", {}, text(v));
    }
  };

  const startCol = spec.sort ? cols.findIndex((c, i) => c.key === spec.sort.column || c.label === spec.sort.column || i === spec.sort.column) : -1;
  const sort = { col: startCol, desc: !!spec.sort?.desc };
  let limit = 500;
  const filter = rows.length > 8 ? h("input", { class: "tbl-filter", type: "search", placeholder: `Filter ${rows.length.toLocaleString()} rows`, "aria-label": "Filter rows" }) : null;
  const count = h("span", { class: "tbl-count" });
  const thead = h("thead");
  const tbody = h("tbody");
  const more = h("div", { class: "tbl-more" });
  const draw = () => {
    const q = filter?.value.trim().toLowerCase() || "";
    let order = data.map((_, i) => i);
    if (q) order = order.filter((i) => haystack[i].includes(q));
    if (sort.col >= 0) {
      const c = cols[sort.col];
      const keys = data.map((r) => sortKey(r[sort.col], c));
      order.sort((a, b) => {
        const x = keys[a];
        const y = keys[b];
        if (x == null || y == null) return x == null ? (y == null ? a - b : 1) : -1; // empties last
        const d = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: "base" });
        return (sort.desc ? -d : d) || a - b;
      });
    }
    thead.replaceChildren(
      h(
        "tr",
        {},
        cols.map((c, i) => {
          const on = sort.col === i;
          const right = c.type === "number" || c.align === "right";
          return h(
            "th",
            { class: right ? "num" : null, "aria-sort": on ? (sort.desc ? "descending" : "ascending") : "none" },
            h(
              "button",
              {
                type: "button",
                class: `tbl-sort${on ? " on" : ""}`,
                title: "Sort",
                onclick: () => {
                  // Numbers start high-first, text A-Z; a third click turns sorting off.
                  const firstDesc = c.type === "number" || c.type === "bar" || c.type === "spark";
                  if (!on) Object.assign(sort, { col: i, desc: firstDesc });
                  else if (sort.desc === firstDesc) sort.desc = !sort.desc;
                  else sort.col = -1;
                  draw();
                },
              },
              c.label,
              h("span", { class: "arrow" }, on ? (sort.desc ? "▼" : "▲") : "↕"),
            ),
          );
        }),
      ),
    );
    tbody.replaceChildren(...order.slice(0, limit).map((ri) => h("tr", {}, cols.map((c, i) => cell(data[ri][i], c, i)))));
    if (!order.length) tbody.append(h("tr", {}, h("td", { class: "nil", colspan: cols.length }, "No rows match")));
    count.textContent = q ? `${order.length.toLocaleString()} of ${rows.length.toLocaleString()} rows` : `${rows.length.toLocaleString()} rows`;
    more.replaceChildren(
      order.length > limit ? h("button", { class: "term-fold", type: "button", onclick: () => ((limit += 1000), draw()) }, `Show ${Math.min(1000, order.length - limit).toLocaleString()} more of ${(order.length - limit).toLocaleString()}`) : "",
    );
  };
  filter?.addEventListener("input", () => ((limit = 500), draw()));
  draw();
  return h(
    "div",
    { class: "tbl" },
    h("div", { class: "tbl-tools" }, filter, count),
    h("div", { class: "tbl-scroll" }, h("table", { class: "ktable" }, thead, tbody)),
    more,
    spec.caption ? h("div", { class: "chart-cap" }, spec.caption) : null,
  );
}

// ── hosts ──────────────────────────────────────────────────────────────────────
// The page passes its own copy button (⌥-click quotes, ⇧-click plain text) and
// its own clipboard (with an execCommand fallback); a bubble host gets ours.

/** The copy button a host wants, or this module's own. */
const copyButtonFor = (opts) => opts?.copyButton ?? ((getText, _label, _ico, o) => copyButton(getText, { ...opts, ...o }));
const copyTextFor = (opts) => opts?.copyText ?? ((text) => copyText(text, opts));

/** ~/Code/x for /Users/me/Code/x, as the page writes paths. */
export const tilde = (p) => String(p || "").replace(/^\/(?:Users|home)\/[^/]+/, "~");

/** "3:42 PM" in the reader's locale. */
export const clock = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Today, Yesterday, or the date, for a timeline's day headings. */
export function dayLabel(d) {
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(d)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

/** A colour name a spec may use for a tone; anything else gets no inline style. */
export const toneVar = (t) => (/^(ok|warn|bad|accent|dim|c[1-8])$/.test(t || "") ? `var(--${t})` : "");

/** Inline `code`, **bold** and links as DOM; links become text inside a card that is itself a link. */
export const inline = (text, links = true) =>
  inlineTokens(text).map((t) => (t.t === "code" ? h("code", {}, t.v) : t.t === "b" ? h("b", {}, t.v) : t.t === "a" && links ? h("a", { href: t.href, target: "_blank", rel: "noopener noreferrer" }, t.v) : t.v));

/** An href safe to put in a link: http(s) only, else null. */
const httpHref = (u) => (/^https?:\/\//i.test(String(u ?? "")) ? String(u) : null);

/** Note text: paragraphs split on blank lines, with inline `code`, **bold** and links. */
export const noteParas = (text, lead = null) => String(text).split(/\n\s*\n/).map((p, i) => h("p", {}, i ? null : lead, inline(p)));

// ── tracker ────────────────────────────────────────────────────────────────────
// One line of card state above the board or the title: id, state, title, note.

export function renderTracker(spec) {
  const href = httpHref(spec.href);
  const title = href ? h("a", { href, target: "_blank", rel: "noopener" }, spec.title) : spec.title;
  return h(
    "div",
    { class: "tracker" },
    spec.id || spec.state ? h("div", { class: "tk-line" }, spec.id ? h("span", { class: "tk-id" }, `#${spec.id}`) : null, spec.state ? h("span", { class: `tk-state ${trackerTone(spec.state)}` }, spec.state) : null) : null,
    h("div", { class: "tk-title" }, title),
    spec.note ? h("div", { class: "tk-note" }, spec.note) : null,
  );
}

// ── stats ──────────────────────────────────────────────────────────────────────
// A row of big numbers, each with an optional delta, sparkline and note.

export function renderStats(spec) {
  const items = spec.items || [];
  return h(
    "div",
    { class: "stats" },
    items.map((it) => {
      const color = /^c[1-8]$/.test(it.color) || NAMED.has(it.color) ? `var(--${it.color})` : "var(--accent)";
      const value = typeof it.value === "number" ? fmtValue(it.value, it) : `${it.prefix ?? ""}${it.value}${it.unit ? `\u2009${it.unit}` : ""}`;
      let delta = null;
      if (it.delta != null && it.delta !== "") {
        const dir = typeof it.delta === "number" ? Math.sign(it.delta) : /^\s*-/.test(it.delta) ? -1 : /^\s*\+/.test(it.delta) ? 1 : 0;
        const text = typeof it.delta === "number" ? fmtValue(Math.abs(it.delta), { unit: it.unit === "%" ? "%" : "" }) : String(it.delta).replace(/^\s*[+-]\s*/, "");
        const good = it.good || "up";
        const cls = !dir || good === "none" ? "flat" : (dir > 0) === (good === "up") ? "ok" : "bad";
        delta = h("span", { class: `stat-delta ${cls}` }, `${dir > 0 ? "↑" : dir < 0 ? "↓" : "→"} ${text}`);
      }
      return h(
        "div",
        { class: "stat" },
        h("div", { class: "stat-label" }, it.label),
        h("div", { class: "stat-row" }, h("b", { class: "stat-value", style: it.color ? `color:${color}` : null }, value), delta),
        it.spark ? sparkSvg(it.spark, 120, 28, color) : null,
        it.note ? h("div", { class: "stat-note" }, it.note) : null,
      );
    }),
  );
}

// ── steps ──────────────────────────────────────────────────────────────────────
// A checklist with a progress bar; the agent replaces the section as steps move.

const STEP_ICON = { done: "✓", active: "", failed: "✕", skipped: "–", blocked: "!", todo: "" };

export function renderSteps(spec) {
  const steps = spec.steps || [];
  const n = (s) => steps.filter((x) => x.status === s).length;
  const counted = steps.length - n("skipped");
  const pct = counted ? (n("done") / counted) * 100 : 100;
  const extra = [n("failed") && h("span", { class: "bad" }, `${n("failed")} failed`), n("blocked") && h("span", { class: "warn" }, `${n("blocked")} blocked`), n("skipped") && h("span", {}, `${n("skipped")} skipped`)].filter(Boolean);
  return h(
    "div",
    { class: "steps" },
    h(
      "div",
      { class: "steps-head" },
      spec.title ? h("b", {}, spec.title) : null,
      h("span", { class: "steps-count" }, `${n("done")} of ${counted} done`, extra.flatMap((e) => [" · ", e])),
      h("span", { class: `steps-bar${n("failed") ? " bad" : ""}`, role: "progressbar", "aria-valuenow": Math.round(pct), "aria-valuemin": 0, "aria-valuemax": 100 }, h("i", { style: `width:${pct.toFixed(1)}%` })),
    ),
    h(
      "ol",
      { class: "steps-list" },
      steps.map((s) =>
        h(
          "li",
          { class: `step s-${s.status}` },
          h("span", { class: "smark", title: s.status }, STEP_ICON[s.status] ?? ""),
          h("div", { class: "sbody" }, h("div", { class: "slabel" }, s.label), s.note ? h("div", { class: "snote" }, s.note) : null, s.detail ? h("pre", { class: "sdetail" }, s.detail) : null),
        ),
      ),
    ),
  );
}

// ── pipeline ──────────────────────────────────────────────────────────────────────────
// A live metro map of a multi-stage workflow: stages left to right, each a
// single node, a row of steps, or parallel lanes, with an optional loop arc
// ("revise"). Lines are blue where work has reached, nodes coloured by status.
// Text is drawn at its real size, so a wide pipeline scrolls sideways. Under
// 560 px the card shows the route instead, decided here by its own width; from
// there a card too narrow for one row wraps the map into snaking rows.
// The page adds its own wide-screen strip (pipelineNow/pipelineChips).

export const PIPE_LABEL = { todo: "to do", active: "in progress", done: "approved", back: "sent back", ask: "waits for you", failed: "failed", skipped: "skipped" };
const PIPE_DONE = new Set(["done", "skipped"]);
const PIPE_KNOWN = new Set(["todo", "active", "done", "back", "ask", "failed", "skipped"]);
const pipeStatus = (st) => (PIPE_KNOWN.has(st) ? st : "todo");
/** Stages as the drawing code reads them: always lanes, and a status it doesn't know counts as to do. */
const pipeStages = (spec) =>
  (spec.stages || []).map((g) => ({
    ...g,
    ...(g.status ? { status: pipeStatus(g.status) } : {}),
    lanes: (g.lanes ?? (g.steps ? [{ steps: g.steps }] : [])).map((l) => ({ ...l, steps: (l.steps || []).map((s) => ({ ...s, status: pipeStatus(s.status) })) })),
  }));
const pipeLanes = (g) => g.lanes ?? (g.steps ? [{ steps: g.steps }] : []);

/** A stage's status: its own, else what its steps add up to. */
export function stageStatus(g) {
  if (g.status) return pipeStatus(g.status);
  const all = pipeLanes(g).flatMap((l) => (l.steps || []).map((s) => pipeStatus(s.status)));
  if (!all.length) return "todo";
  for (const s of ["failed", "ask", "back", "active"]) if (all.includes(s)) return s;
  if (all.every((s) => PIPE_DONE.has(s))) return all.every((s) => s === "skipped") ? "skipped" : "done";
  return all.some((s) => s === "done") ? "active" : "todo";
}
export const pipelineRunning = (spec) => !(spec.stages || []).every((g) => PIPE_DONE.has(stageStatus(g)));

/** Text width in px for a CSS font, from an offscreen canvas (a rough guess without one). */
let measureCtx;
function textWidth(text, font) {
  if (measureCtx === undefined) measureCtx = document.createElement("canvas").getContext("2d") ?? null; // null: asked once, no canvas
  if (!measureCtx) return String(text).length * 7;
  measureCtx.font = font;
  return measureCtx.measureText(String(text)).width;
}
/** Text cut with … to fit max px. */
function fitText(text, max, font) {
  text = String(text ?? "");
  if (!(max < Infinity) || textWidth(text, font) <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (textWidth(text.slice(0, mid).trimEnd() + "…", font) <= max) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo).trimEnd() + "…";
}
/** Where the work is: the stage index and a line like "Build › Package 2 › critic: sent back". */
export function pipelineNow(spec) {
  const stages = spec.stages || [];
  for (const want of ["failed", "ask", "back", "active"]) {
    for (let i = 0; i < stages.length; i++) {
      const g = stages[i];
      for (const ln of pipeLanes(g)) {
        const st = (ln.steps || []).find((s) => pipeStatus(s.status) === want);
        if (st) return { stage: i, status: want, text: [g.label, ln.label, st.label].filter(Boolean).join(" › ") + (want === "active" ? "" : `: ${PIPE_LABEL[want]}`) };
      }
      if (!pipeLanes(g).length && stageStatus(g) === want) return { stage: i, status: want, text: g.label + (want === "active" ? "" : `: ${PIPE_LABEL[want]}`) };
    }
  }
  const next = stages.findIndex((g) => !PIPE_DONE.has(stageStatus(g)));
  if (next < 0) return { stage: stages.length - 1, status: "done", text: "All stages done" };
  return { stage: next, status: "todo", text: `Next: ${stages[next].label}` };
}

/** The stage chips: a numbered pill per stage, coloured by status. */
export function pipelineChips(spec, onPick, current = -1) {
  return h(
    "div",
    { class: "pipe-chips" },
    (spec.stages || []).map((g, i) => {
      const st = stageStatus(g);
      const chip = h("button", { class: `pipe-chip p-${st}${i === current ? " now" : ""}`, type: "button", title: `${g.label}: ${PIPE_LABEL[st]}` }, h("span", { class: "num" }, PIPE_DONE.has(st) && st === "done" ? "✓" : String(i + 1)), g.label);
      chip.addEventListener("click", () => onPick(i));
      return chip;
    }),
  );
}

/** Pipelines switch between route and map when their card changes width; one observer serves them all. */
const pipeWraps = new Set();
const pipeOpen = new Map();
const pipeRO = typeof ResizeObserver === "function" ? new ResizeObserver((es) => es.forEach((e) => e.target.relayout?.())) : null;
function pipeObserve(wrap) {
  for (const w of pipeWraps) if (w.seen && !w.isConnected) (pipeRO?.unobserve(w), pipeWraps.delete(w));
  pipeWraps.add(wrap);
  pipeRO?.observe(wrap);
}

/** opts.id: the section, so its open cards stay open when it is drawn again. */
export function renderPipeline(spec, opts = {}) {
  const stages = pipeStages(spec);
  const GAP = 64;
  const labelledLanes = stages.some((g) => (g.lanes || []).some((l) => l.label));
  const PAD = 40;
  // Wrapped rows: the line U-turns TURN px in from the card's edge.
  const WPAD = 52;
  const TURN = WPAD - GAP / 2;
  const LH = 15; // a label's second line
  // Each stage's columns are as wide as its widest text (within limits); longer text is cut with … and shown whole on hover.
  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const F = { pl: `600 12.5px ${FONT}`, pn: `11px ${FONT}`, pb: "600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace" };
  const COL_MIN = 128;
  const COL_MAX = 210;
  const colOf = (g) => {
    const items = g.lanes?.length ? g.lanes.flatMap((l) => l.steps.flatMap((s) => [[s.label, F.pl], [s.note, F.pn]])) : [[g.label, F.pl], [g.note, F.pn]];
    return Math.min(COL_MAX, Math.max(COL_MIN, ...items.filter(([t]) => t).map(([t, f]) => textWidth(t, f) + 18)));
  };
  // split: one lane and no loop, so a row may break between its steps.
  const sizes = stages.map((g) => ({ cols: Math.max(1, ...(g.lanes || []).map((l) => l.steps.length)), lanes: Math.max(1, (g.lanes || []).length), col: colOf(g), split: (g.lanes || []).length === 1 && !g.loop }));
  // Step and stage labels take up to two lines; a row with any makes room for it.
  const plWidth = (t) => textWidth(t, F.pl);
  const twoOf = stages.map((g, k) => (g.lanes?.length ? g.lanes.flatMap((l) => l.steps.map((s) => s.label)) : [g.label]).some((t) => wrapLabel(t, sizes[k].col - 12, plWidth).length > 1));
  const n = stages.length;
  // Lane spacing: labelled lanes each get a box, which grows with two-line step labels; keep a gap between boxes.
  const LANE = labelledLanes ? 100 + (twoOf.some(Boolean) ? LH : 0) : 86;
  /** A row's height and line: room above the top lane and below the bottom one for what is drawn there. */
  const geomOf = (units) => {
    const two = units.some((u) => twoOf[u.k]) ? LH : 0;
    const maxLanes = Math.max(...units.map((u) => sizes[u.k].lanes));
    const steps = units.flatMap(({ k, a, b }) => (stages[k].lanes || []).flatMap((l, i) => l.steps.slice(a, b).map((s) => ({ s, looped: stages[k].loop && i === 0 }))));
    const single = units.filter((u) => !stages[u.k].lanes?.length);
    const ends = single.filter((u) => u.k === 0 || u.k === n - 1).map((u) => stages[u.k]);
    const mids = single.filter((u) => u.k > 0 && u.k < n - 1).map((u) => stages[u.k]);
    const above = two + Math.max(36, steps.length || mids.length ? 40 : 0, steps.some(({ s, looped }) => s.badge && !looped) ? 52 : 0);
    const below = two + Math.max(
      44,
      ends.length ? 46 : 0,
      ends.some((g) => g.note) ? 60 : 0,
      steps.some(({ s, looped }) => s.note && !looped) || mids.some((g) => g.note) ? 42 : 0,
      steps.some(({ looped }) => looped) ? 38 : 0,
      steps.some(({ s, looped }) => s.note && looped) ? 52 : 0,
    );
    const labelled = units.some((u) => (stages[u.k].lanes || []).some((l) => l.label));
    const top = Math.max(above + (units.some((u) => stages[u.k].loop) ? 58 : 0), labelled ? 64 + two : 0);
    const mainY = top + ((maxLanes - 1) * LANE) / 2;
    return { two, mainY, H: mainY + ((maxLanes - 1) * LANE) / 2 + below };
  };
  const color = (st) => ({ done: "var(--ok)", active: "var(--c1)", back: "var(--warn)", ask: "var(--warn)", failed: "var(--bad)" })[st] || "var(--dim)";
  const reached = (st) => st !== "todo" && st !== "skipped";
  const unitW = (u) => (u.b - u.a) * sizes[u.k].col;
  const rowW = (row) => row.reduce((s, u, i) => s + unitW(u) + (i ? GAP : 0), 0);
  const whole = sizes.map((s, k) => ({ k, a: 0, b: s.cols }));
  const naturalW = rowW(whole) + 2 * PAD;
  const firstStatus = ({ k, a }) => ((stages[k].lanes || []).length === 1 ? (stages[k].lanes[0].steps[a]?.status ?? stageStatus(stages[k])) : stageStatus(stages[k]));

  /**
   * The map for a card A px wide (0: not known yet). It stays one row while it
   * fits at 85% scale; past that it wraps into rows that snake: odd rows run
   * right to left (every x mirrored), joined by a U-turn at the edge.
   */
  function build(A) {
    const wrapped = A > 0 && naturalW * 0.85 > A;
    const pad = wrapped ? WPAD : PAD;
    const rows = wrapped ? pipeRows(sizes, A - 2 * pad, GAP) : [whole];
    const W = wrapped ? Math.max(A, ...rows.map((r) => rowW(r) + 2 * pad)) : naturalW;
    const geoms = rows.map(geomOf);
    const offs = geoms.map((_, r) => geoms.slice(0, r).reduce((s, g) => s + g.H, 0));
    const bands = svg("g", { class: "pipe-bands" });
    const edges = svg("g", { class: "pipe-edges" });
    const loops = svg("g", { class: "pipe-loops" });
    const nodes = svg("g", { class: "pipe-nodes" });
    const edge = (d, on) => edges.append(svg("path", { d, class: on ? "on" : "" }));

    rows.forEach((row, r) => {
      const dir = r % 2 ? -1 : 1;
      const { two, mainY, H } = geoms[r];
      const laneY = (i, m) => mainY + (i - (m - 1) / 2) * LANE;
      const X = (x) => (dir > 0 ? x : W - x);
      const Y = (y) => offs[r] + y;
      const P = (x, y) => `${X(x)},${Y(y)}`;
      const rect = (x, y, w, hh, attrs) => svg("rect", { x: dir > 0 ? x : W - x - w, y: Y(y), width: w, height: hh, ...attrs });
      const anc = (a) => (dir > 0 || a === "middle" ? a : a === "end" ? "start" : "end");
      // stack: 0 one line; -1 two lines growing up (above a node); 1 growing down. .extra is the px it grew.
      const label = (cx, y, text, cls, anchor = "middle", max = Infinity, stack = 0) => {
        const ls = stack ? wrapLabel(text, max, (t) => textWidth(t, F[cls])) : [fitText(text, max, F[cls])];
        const t = svg("text", { x: X(cx), y: Y(stack < 0 ? y - LH * (ls.length - 1) : y), class: cls, "text-anchor": anc(anchor) }, ls[0]);
        if (ls[1]) t.append(svg("tspan", { x: X(cx), dy: LH }, ls[1]));
        if (ls.length > 1 || ls[0] !== text) t.append(tip(text));
        t.extra = (ls.length - 1) * LH;
        return t;
      };
      const node = (cx, cy, st, title) => {
        const g = svg("g", { class: `pnode p-${st}` }, tip(`${title}: ${PIPE_LABEL[st]}`));
        if (st === "active" || st === "ask") g.append(svg("circle", { cx: X(cx), cy: Y(cy), r: 9, class: "pulse-ring", style: `stroke:${color(st)}` }));
        g.append(svg("circle", { cx: X(cx), cy: Y(cy), r: 8.5, class: "ring", style: `stroke:${color(st)}` }));
        if (reached(st)) g.append(svg("circle", { cx: X(cx), cy: Y(cy), r: 3.8, style: `fill:${color(st)}` }));
        return g;
      };

      // One stage, or the steps a..b-1 of one split across rows; gIn/gOut: the gaps either side.
      const drawUnit = ({ k, a, b }, x0, gIn, gOut) => {
        const g = stages[k];
        const st = stageStatus(g);
        const COL = sizes[k].col;
        const fit = COL - 12;
        const w = (b - a) * COL;
        const jIn = x0 - gIn / 2;
        const jOut = x0 + w + gOut / 2;
        const lanes = g.lanes || [];
        const more = lanes.length === 1 && b < lanes[0].steps.length; // the stage goes on in the next row
        const hasIn = k > 0 || a > 0;
        const hasOut = k + 1 < n || more;
        // A stretch of line is blue when the node it leads to has been reached (the next stage's first step, not its status).
        const nextOn = more ? reached(lanes[0].steps[b].status) : k + 1 < n && reached(firstStatus({ k: k + 1, a: 0 }));
        bands.append(rect(x0 - GAP / 4, 4, w + GAP / 2, H - 8, { rx: 10, class: "band", "data-stage": k }));
        if (!lanes.length) {
          // A single node: a bar at either end of the line, a pill in between.
          const cx = x0 + w / 2;
          const end = k === 0 || k === n - 1;
          const box = svg("g", { class: `pnode p-${st}` }, tip(`${g.label}: ${PIPE_LABEL[st]}`));
          if (end) box.append(rect(cx - 3.5, mainY - 18, 7, 36, { rx: 2, style: `fill:${reached(st) ? color(st) : "var(--dim)"}` }));
          else {
            if (st === "active" || st === "ask") box.append(rect(cx - 30, mainY - 14, 60, 28, { rx: 14, class: "pulse-ring", style: `stroke:${color(st)}` }));
            box.append(rect(cx - 30, mainY - 14, 60, 28, { rx: 14, class: "ring", style: `stroke:${color(st)}` }));
            if (reached(st)) [-10, 0, 10].forEach((d) => box.append(svg("circle", { cx: X(cx + d), cy: Y(mainY), r: 2.6, style: `fill:${color(st)}` })));
          }
          nodes.append(box);
          const l = label(cx, end ? mainY + 34 : mainY - 24, g.label, "pl", "middle", fit, end ? 1 : -1);
          nodes.append(l);
          if (g.note) nodes.append(label(cx, end ? mainY + 49 + l.extra : mainY + 30, g.note, "pn", "middle", fit));
          const half = end ? 4 : 30;
          if (hasIn) edge(`M${P(jIn, mainY)}L${P(cx - half, mainY)}`, reached(st));
          if (hasOut) edge(`M${P(cx + half, mainY)}L${P(jOut, mainY)}`, nextOn);
          return;
        }
        lanes.forEach((ln, i) => {
          const y = laneY(i, lanes.length);
          const part = ln.steps.slice(a, b);
          if (!part.length) return;
          const cxs = part.map((_, j) => x0 + j * COL + COL / 2);
          // Lanes in a row with the same label share one box (a package of work).
          if (ln.label && lanes[i - 1]?.label !== ln.label) {
            let last = i;
            while (lanes[last + 1]?.label === ln.label) last++;
            const yEnd = laneY(last, lanes.length);
            bands.append(rect(x0 + 6, y - 58 - two, w - 12, yEnd - y + 92 + two, { rx: 8, class: "lane-box" }));
            bands.append(label(x0 + w - 14, y - 44 - two, ln.label.toUpperCase(), "lane-l", "end"));
          }
          // In from the junction, step to step, out to the next junction. Boxed (labelled) lanes run straight to
          // their box's edge and bend only in the gap outside it, clear of the lane labels.
          const boxed = lanes.some((l) => l.label);
          if (hasIn) {
            const a0 = boxed ? x0 + 6 : cxs[0];
            const mx = (jIn + a0) / 2;
            edge(y === mainY ? `M${P(jIn, mainY)}L${P(cxs[0], y)}` : `M${P(jIn, mainY)}C${P(mx, mainY)} ${P(mx, y)} ${P(a0, y)}L${P(cxs[0], y)}`, reached(part[0].status));
          }
          for (let j = 1; j < cxs.length; j++) edge(`M${P(cxs[j - 1], y)}L${P(cxs[j], y)}`, reached(part[j].status));
          if (hasOut) {
            const last = boxed ? x0 + w - 6 : x0 + w - COL / 2;
            const lx = cxs[cxs.length - 1];
            const mx = (last + jOut) / 2;
            edge(`M${P(lx, y)}L${P(last, y)}` + (y === mainY ? `L${P(jOut, mainY)}` : `C${P(mx, y)} ${P(mx, mainY)} ${P(jOut, mainY)}`), nextOn);
          }
          // Under a loop arc, labels go below the node and badges out to the side, clear of the arc.
          const looped = g.loop && i === 0;
          part.forEach((s, j) => {
            nodes.append(node(cxs[j], y, s.status, s.label));
            const l = label(cxs[j], looped ? y + 26 : y - 17, s.label, "pl", "middle", fit, looped ? 1 : -1);
            nodes.append(l);
            if (s.badge) {
              const bl = looped ? label(cxs[j] + (j === 0 ? -14 : 14), y - 12, s.badge, "pb", j === 0 ? "end" : "start") : label(cxs[j], y - 33 - l.extra, s.badge, "pb");
              bl.style.fill = s.status === "todo" ? "var(--dim)" : color(s.status);
              nodes.append(bl);
            }
            if (s.note) nodes.append(label(cxs[j], looped ? y + 41 + l.extra : y + 25, s.note, "pn", "middle", fit));
          });
        });
        if (g.loop) {
          // From the last step of the top lane back to its first (a looping stage never splits).
          const ln = lanes[0];
          const y = laneY(0, lanes.length);
          const x1 = x0 + COL / 2;
          const x2 = x0 + (ln.steps.length - 1) * COL + COL / 2;
          const lift = 62;
          loops.append(svg("path", { d: `M${P(x2, y - 9)}C${P(x2, y - lift)} ${P(x1, y - lift)} ${P(x1, y - 9)}`, class: "loop" }));
          const mx = (x1 + x2) / 2;
          loops.append(label(mx, y - lift + 2, g.loop.label, "loop-l"));
          if (g.loop.note) {
            const t = label(mx, y - lift - 15, g.loop.note, "loop-n");
            const wNote = g.loop.note.length * 6.2 + 16;
            loops.append(rect(mx - wNote / 2, y - lift - 27, wNote, 18, { rx: 9, class: "loop-pill" }), t);
          }
        }
      };

      // Every row but the last spreads its stages over the full width.
      const spare = W - 2 * pad - rowW(row);
      const gap = r < rows.length - 1 && row.length > 1 ? GAP + Math.min(spare / (row.length - 1), GAP * 2) : GAP;
      let x = pad;
      // Into and out of a turn, the line meets the curve (TURN + 18 from the edge) rather than running under it.
      const EDGE = 2 * (pad - TURN - 18);
      row.forEach((u, i) => {
        drawUnit(u, x, i ? gap : wrapped ? EDGE : GAP, i < row.length - 1 ? gap : wrapped ? EDGE : GAP);
        x += unitW(u) + gap;
      });
      if (r < rows.length - 1) {
        // Out to the edge, down, and into the next row going the other way.
        const xt = X(W - TURN);
        const y1 = Y(mainY);
        const y2 = offs[r + 1] + geoms[r + 1].mainY;
        const c = 18 * dir;
        edge(`M${X(x - gap + EDGE / 2)},${y1}L${xt - c},${y1}Q${xt},${y1} ${xt},${y1 + 18}L${xt},${y2 - 18}Q${xt},${y2} ${xt - c},${y2}`, reached(firstStatus(rows[r + 1][0])));
      }
    });

    // One row may draw up to 15% narrower before it scrolls; wrapped rows are drawn at the card's width.
    const style = wrapped ? `width:${W}px;max-width:none;height:auto` : `width:100%;max-width:${W}px;min-width:${Math.round(W * 0.85)}px;height:auto`;
    const map = svg("svg", { class: "pipe-svg", viewBox: `0 0 ${W} ${offs[rows.length - 1] + geoms[rows.length - 1].H}`, style, role: "img", "aria-label": spec.title || "Pipeline" }, bands, edges, loops, nodes);
    return { map, W, key: wrapped ? `w${W}` : "one" };
  }

  let built = build(0);
  const wrap = h("div", { class: "pipe-wrap" }, built.map);
  const drawMap = () => {
    const next = build(Math.floor(wrap.clientWidth));
    if (next.key === built.key) return;
    built.map.replaceWith(next.map);
    built = next;
  };
  const title = spec.title || "";
  const NOW_WORD = { failed: "Failed", ask: "Waits for you", back: "Sent back", active: "In progress" };
  const stepMark = (st, cls = "pr-mark") => {
    const m = h("span", { class: `${cls} p-${st}`, "aria-hidden": "true" });
    if (st === "done") m.append(svg("svg", { width: 11, height: 11, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 4, "stroke-linecap": "round", "stroke-linejoin": "round" }, svg("path", { d: "m5 12.5 5 5 9-11" })));
    else if (st === "back") m.append(svg("svg", { width: 11, height: 11, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 3.2, "stroke-linecap": "round", "stroke-linejoin": "round" }, svg("path", { d: "M9 7 4 12l5 5M5 12h9a5 5 0 0 1 5 5" })));
    else if (st === "failed") m.append(svg("svg", { width: 11, height: 11, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 4, "stroke-linecap": "round" }, svg("path", { d: "M6 6l12 12M18 6 6 18" })));
    else if (st === "active" || st === "ask") m.append(h("span", { class: "pr-dot" }));
    else if (st === "skipped") m.append(h("span", { class: "pr-dash" }));
    return m;
  };
  const chev = () => svg("svg", { class: "pr-chev", width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2.4, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, svg("path", { d: "m9 5 7 7-7 7" }));
  const currentStep = (steps) => {
    for (const st of ["failed", "ask", "back", "active"]) {
      const s = steps.find((x) => pipeStatus(x.status) === st);
      if (s) return s;
    }
    if (steps.length && steps.every((s) => PIPE_DONE.has(pipeStatus(s.status)))) return steps[steps.length - 1];
    return steps.find((s) => !PIPE_DONE.has(pipeStatus(s.status))) || steps[0];
  };
  const laneNow = (steps) => {
    for (const st of ["failed", "ask", "back", "active"]) {
      const s = steps.find((x) => pipeStatus(x.status) === st);
      if (s) return { state: st, text: `${NOW_WORD[st]}: ${s.label}` };
    }
    if (steps.length && steps.every((s) => PIPE_DONE.has(pipeStatus(s.status)))) return { state: "done", text: "Done" };
    if (!steps.some((s) => pipeStatus(s.status) !== "todo")) return { state: "todo", text: "To do" };
    const next = steps.find((s) => !PIPE_DONE.has(pipeStatus(s.status)));
    return { state: "active", text: `In progress: ${next ? next.label : steps[steps.length - 1].label}` };
  };
  const stepsEl = (steps) =>
    h(
      "div",
      { class: "pr-steps" },
      steps.map((s) => {
        const st = pipeStatus(s.status);
        return h(
          "div",
          { class: "pr-s" },
          stepMark(st),
          h("span", { class: "pr-sbody" }, h("span", { class: "pr-slabel" }, s.label), h("span", { class: "pr-said" }, `, ${PIPE_LABEL[st]}`), s.badge ? h("span", { class: "pr-badge" }, s.badge) : null, s.note ? h("small", {}, s.note) : null),
        );
      }),
    );
  const bar = (steps) =>
    h(
      "div",
      { class: "pr-bar", role: "img", "aria-label": steps.map((s) => `${s.label} ${PIPE_LABEL[pipeStatus(s.status)]}`).join(", ") },
      steps.map((s) => h("i", { class: `p-${pipeStatus(s.status)}` })),
    );
  const laneCard = (lane, stageLabel, at) => {
    const steps = lane.steps || [];
    const name = lane.label || (currentStep(steps)?.label ?? "");
    const key = [opts.id ?? title, stageLabel, at, lane.label ?? ""].join("\u0000");
    const openable = steps.length > 1 || Boolean(steps[0]?.note);
    const now = laneNow(steps);
    const card = h(openable ? "button" : "div", openable ? { class: "pr-lane", type: "button" } : { class: "pr-lane" });
    const paint = () => {
      const open = openable && pipeOpen.has(key);
      if (openable) card.setAttribute("aria-expanded", String(open));
      card.replaceChildren(h("div", { class: "pr-top" }, h("span", { class: "pr-name" }, name), openable ? chev() : null), h("div", { class: `pr-now p-${now.state}` }, now.text), open ? stepsEl(steps) : bar(steps));
    };
    if (openable)
      card.addEventListener("click", () => {
        if (pipeOpen.has(key)) pipeOpen.delete(key);
        else pipeOpen.set(key, true);
        paint();
      });
    paint();
    return card;
  };
  const routeNow = pipelineNow(spec);
  const route = h(
    "div",
    { class: "pipe-route" },
    h("div", { class: "pr-head" }, spec.title ? h("b", {}, spec.title) : null, h("span", { class: "pr-step" }, routeNow.status === "done" ? "Done" : `Step ${routeNow.stage + 1} of ${stages.length}`)),
    h(
      "div",
      { class: "pr-stages" },
      stages.map((g, i) => {
        const st = stageStatus(g);
        const lanes = pipeLanes(g);
        const note = g.note || (lanes.length > 1 && !PIPE_DONE.has(st) && st !== "todo" ? `${lanes.length} at the same time` : "");
        const loop = g.loop ? `Repeats: ${g.loop.label}${g.loop.note ? `, ${g.loop.note}` : ""}` : null;
        return h(
          "div",
          { class: `pr-stage p-${st}`, "data-stage": i },
          stepMark(st),
          h(
            "div",
            { class: "pr-body" },
            h("div", { class: "pr-label" }, g.label, h("span", { class: "pr-said" }, `, ${PIPE_LABEL[st]}`)),
            note ? h("div", { class: "pr-note" }, note) : null,
            lanes.length ? h("div", { class: "pr-lanes" }, lanes.map((ln, at) => laneCard(ln, g.label, at))) : null,
            loop ? h("div", { class: "pr-loop" }, loop) : null,
          ),
        );
      }),
    ),
  );
  const used = new Set(stages.flatMap((g) => [stageStatus(g), ...pipeLanes(g).flatMap((l) => (l.steps || []).map((s) => pipeStatus(s.status)))]));
  const legend = h(
    "span",
    { class: "pipe-legend" },
    ["active", "ask", "back", "done", "failed"].filter((s) => (s === "ask" || s === "failed" ? used.has(s) : true)).map((s) => h("span", { class: `p-${s}` }, h("i"), PIPE_LABEL[s])),
  );
  const now = pipelineNow(spec);
  let el;
  const flash = (i) => {
    if (el.classList.contains("mode-route")) {
      const stage = route.querySelector(`.pr-stage[data-stage="${i}"]`);
      if (!stage) return;
      stage.classList.add("on");
      setTimeout(() => stage.classList.remove("on"), 1600);
      return;
    }
    const all = [...built.map.querySelectorAll(`.band[data-stage="${i}"]`)]; // a split stage has one per row
    if (!all.length) return;
    const bx = Number(all[0].getAttribute("x"));
    wrap.scrollTo?.({ left: Math.max(0, bx * (built.map.getBoundingClientRect().width / built.W) - 24), behavior: "smooth" });
    for (const band of all) {
      band.classList.remove("on");
      void band.getBoundingClientRect();
      band.classList.add("on");
      setTimeout(() => band.classList.remove("on"), 1600);
    }
  };
  el = h("div", { class: "pipe" }, route, h("div", { class: "pipe-head" }, spec.title ? h("b", {}, spec.title) : null, h("span", { class: `pipe-now p-${now.status}` }, now.text), legend), wrap, pipelineChips(spec, flash, now.status === "done" ? -1 : now.stage));
  el.relayout = () => {
    if (el.isConnected) el.seen = true;
    const mode = pipeMode(Math.floor(el.clientWidth || 0));
    el.classList.toggle("mode-route", mode === "route");
    el.classList.toggle("mode-map", mode === "map");
    if (mode === "map") drawMap();
  };
  pipeObserve(el);
  el.relayout();
  el.flashStage = flash;
  return el;
}

// ── background jobs ────────────────────────────────────────────────────────────
// The auto-jobs card (kind "jobs"): bg.ts's background jobs, one compact row
// each. The spec is what index.ts's jobsSpec() writes:
//   { jobs: [{ id, name, command,         // command: whitespace folded, ≤300 chars
//              log,                       // the log file's path (the page copies it)
//              started, ended,            // ISO strings; ended null while running
//              exit, signal,              // exit code / signal name, or null
//              stopped,                   // true when the user killed it
//              tail,                      // the log's last lines, or null
//              hidden }] }                // true: the command may print secrets, no tail
// Running jobs come first (oldest first), then ended ones (newest first).
//   scheduled: [{ id, name,                // name: a short label (≤40 chars), never the prompt
//                 kind, every,             // once|interval|daily|cron; "every 5m", "daily 15:30", …
//                 next, last,              // ISO strings or null
//                 status,                  // armed|paused|running|ok|error|timeout|skipped
//                 source }]                // session|agent|durable
// Scheduled tasks follow the jobs in their own group (or stand alone), soonest first, with
// "next in 4:12" counting down while the card is attached. They are not buttons either way.
// opts.onOpen(index, jobs): the page's full-screen log; with it each row is a
// button. Without it (a bubble: no modal, no daemon routes) each row shows its
// log tail inline in a <details>. Running times tick while the card is attached.

/** "42s", "3m05s", "1h02m". */
export function elapsedText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}
/** A local date and time, or "" for a bad date. */
export const fullDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};

/** live | stopped | ok | bad. */
export function jobState(j) {
  const live = !j.ended;
  const ok = !live && j.exit === 0 && !j.signal;
  return live ? "live" : j.stopped ? "stopped" : ok ? "ok" : "bad";
}
/** Elapsed time while running (data-since: it ticks), else ✓ / ✗ with the exit and how long it took. */
export function jobTime(j) {
  const state = jobState(j);
  if (state === "live") return h("span", { class: "job-el", "data-since": j.started, title: `Started ${fullDate(j.started)}` }, elapsedText(Date.now() - Date.parse(j.started)));
  const took = elapsedText(Date.parse(j.ended) - Date.parse(j.started));
  return h("span", { class: `job-el ${state}`, title: `Ended ${fullDate(j.ended)}` }, state === "stopped" ? `stopped · ${took}` : state === "ok" ? `✓ ${took}` : `✗ ${j.signal || `exit ${j.exit}`} · ${took}`);
}
export const jobDot = (j) => h("span", { class: `pulse ${{ live: "working", ok: "ok", bad: "error" }[jobState(j)] || "idle"}` });
/** The log tail as text, or why there is none. */
export const jobLog = (j) =>
  j.hidden ? h("p", { class: "job-m-none" }, "Output not shown: the command may print secrets.") : j.tail ? h("pre", { class: "job-m-log" }, j.tail) : h("p", { class: "job-m-none" }, j.ended ? "No output." : "No output yet.");

/**
 * Redraw root with swap() and keep what the reader opened: a <details data-key> that was open is
 * open again after the redraw (a job's log folded open stays open as its tail updates), and its
 * log keeps its scroll, or stays at the bottom if it was there.
 */
export function keepOpen(root, swap) {
  const was = new Map();
  for (const d of root.querySelectorAll("details[data-key][open]")) {
    const pre = d.querySelector("pre");
    was.set(d.dataset.key, pre ? { top: pre.scrollTop, end: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 2 } : null);
  }
  const active = document.activeElement;
  const review = root.contains(active) && active.matches(".cw-pr textarea") ? active.closest(".cw-pr").review : null;
  const cursor = review ? [active.selectionStart, active.selectionEnd] : null;
  swap();
  if (review && root.querySelector(".cw-pr")?.review === review) {
    const next = root.querySelector(active.matches(".cw-summary") ? ".cw-pr .cw-summary" : active.matches(".pr-comment") ? ".cw-pr .pr-comment" : ".cw-pr .cw-inline-compose textarea");
    next?.focus({ preventScroll: true });
    next?.setSelectionRange(...cursor);
  }
  if (!was.size) return;
  for (const d of root.querySelectorAll("details[data-key]")) {
    if (!was.has(d.dataset.key)) continue;
    d.open = true;
    const pre = d.querySelector("pre");
    const at = was.get(d.dataset.key);
    if (pre && at) pre.scrollTop = at.end ? pre.scrollHeight : at.top;
  }
}

/** "4:12", "1:02:03", "2d 3h": how long until a scheduled run; "now" once it is due. */
export function countdownText(ms) {
  const s = Math.ceil(ms / 1000);
  if (s <= 0) return "now";
  const d = Math.floor(s / 86400);
  if (d > 0) return `${d}d ${Math.floor((s % 86400) / 3600)}h`;
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return hh > 0 ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}
const untilText = (iso) => {
  const c = countdownText(Date.parse(iso) - Date.now());
  return c === "now" ? "due now" : `next in ${c}`;
};
const agoText = (iso) => `${elapsedText(Date.now() - Date.parse(iso))} ago`;
const updateTimes = (root) => {
  for (const t of root.querySelectorAll("[data-since]")) t.textContent = elapsedText(Date.now() - Date.parse(t.dataset.since));
  for (const t of root.querySelectorAll("[data-until]")) t.textContent = untilText(t.dataset.until);
  for (const t of root.querySelectorAll("[data-ago]")) t.textContent = agoText(t.dataset.ago);
};

const SCHED_DOT = { armed: "armed", paused: "idle", running: "working", ok: "ok", error: "error", timeout: "error", skipped: "idle" };
const SCHED_LAST = { ok: "✓", error: "✗ error", timeout: "✗ timeout", skipped: "skipped" };
const validIso = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v));
/** One scheduled task: dot, name, when it runs next (counting down), then its schedule and last run. */
export function schedRow(t) {
  const status = SCHED_DOT[t.status] ? t.status : "armed";
  const when =
    status === "paused"
      ? h("span", { class: "job-el" }, "paused")
      : status === "running"
        ? h("span", { class: "job-el ok" }, "running")
        : validIso(t.next)
          ? h("span", { class: "job-el", "data-until": t.next, title: `Next ${fullDate(t.next)}` }, untilText(t.next))
          : h("span", { class: "job-el" }, "no next run");
  const meta = [h("span", { class: "sched-every" }, String(t.every || t.kind || ""))];
  if (validIso(t.last)) {
    const mark = SCHED_LAST[t.status];
    meta.push(h("span", { class: `sched-last${t.status === "ok" ? " ok" : t.status === "error" || t.status === "timeout" ? " bad" : ""}`, title: `Last run ${fullDate(t.last)}` }, "last ", h("span", { "data-ago": t.last }, agoText(t.last)), mark ? ` · ${mark}` : ""));
  }
  if (t.source === "durable") meta.push(h("span", { class: "sched-src", title: "A /schedule task: runs without an open session" }, "durable"));
  else if (t.source === "agent") meta.push(h("span", { class: "sched-src", title: "Set by the agent with the schedule tool" }, "agent"));
  return h(
    "div",
    { class: `job sched ${status}`, "data-sched": String(t.id || "") },
    h("span", { class: `pulse ${SCHED_DOT[status]}` }),
    h("b", {}, String(t.name || t.id || "")),
    when,
    h("div", { class: "sched-meta" }, ...meta),
  );
}

/** Keep every [data-since] / [data-until] / [data-ago] under root ticking while it is attached; stops once it is gone. */
function tickSince(root) {
  if (!root.querySelector("[data-since], [data-until], [data-ago]")) return;
  let was = false;
  let idle = 0;
  let stopped = false; // a run after clearInterval (Node 22.18's mock timers) must not tick
  const iv = setInterval(() => {
    if (stopped) return;
    if (root.isConnected) {
      was = true;
      idle = 0;
      if (root.checkVisibility?.() === false) return; // a display:none bubble: nothing to show
      updateTimes(root);
    } else if (was || ++idle > 10) (stopped = true), clearInterval(iv);
  }, 1000);
}

export function renderJobs(spec, opts = {}) {
  const jobs = spec.jobs || [];
  const scheduled = Array.isArray(spec.scheduled) ? spec.scheduled : [];
  if (!jobs.length && !scheduled.length) return h("p", { class: "k-muted jobs-none" }, "No background jobs.");
  const open = typeof opts.onOpen === "function" ? opts.onOpen : null;
  const list = h(
    "div",
    { class: "jobs" },
    jobs.map((j, i) => {
      const parts = [jobDot(j), h("b", {}, j.name), jobTime(j), h("code", { class: "job-cmd" }, j.command)];
      if (!open) return h("div", { class: `job ${jobState(j)}`, "data-job": j.id }, ...parts, h("details", { class: "job-tail", "data-key": `job:${j.id}` }, h("summary", {}, "Log"), jobLog(j)));
      const row = h("div", { class: `job ${jobState(j)}`, "data-job": j.id, tabindex: "0", role: "button", title: "Open the log" }, ...parts);
      row.addEventListener("click", () => open(i, jobs));
      row.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        open(i, jobs);
      });
      return row;
    }),
  );
  if (scheduled.length) list.append(h("div", { class: "sched-hd" }, "Scheduled"), ...scheduled.map(schedRow));
  tickSince(list);
  return list;
}

// ── terminal ───────────────────────────────────────────────────────────────────
// Command output with its ANSI colours (mapped to --t0…--t15 so they follow
// the theme), a line count, a filter for long logs, and a tail while it runs.

function applySgr(style, params) {
  const p = params === "" ? [0] : params.split(";").map(Number);
  const c256 = (n) => {
    if (n < 16) return n;
    if (n >= 232) return `rgb(${[0, 0, 0].map(() => 8 + (n - 232) * 10).join(",")})`;
    const v = (x) => (x ? x * 40 + 55 : 0);
    n -= 16;
    return `rgb(${v(Math.floor(n / 36))},${v(Math.floor(n / 6) % 6)},${v(n % 6)})`;
  };
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) for (const k of Object.keys(style)) delete style[k];
    else if (n === 1) style.b = 1;
    else if (n === 2) style.dim = 1;
    else if (n === 3) style.i = 1;
    else if (n === 4) style.u = 1;
    else if (n === 7) style.inv = 1;
    else if (n === 22) delete style.b, delete style.dim;
    else if (n === 23) delete style.i;
    else if (n === 24) delete style.u;
    else if (n === 27) delete style.inv;
    else if (n >= 30 && n <= 37) style.fg = n - 30;
    else if (n >= 90 && n <= 97) style.fg = n - 90 + 8;
    else if (n === 39) delete style.fg;
    else if (n >= 40 && n <= 47) style.bg = n - 40;
    else if (n >= 100 && n <= 107) style.bg = n - 100 + 8;
    else if (n === 49) delete style.bg;
    else if (n === 38 || n === 48) {
      const key = n === 38 ? "fg" : "bg";
      if (p[i + 1] === 5) (style[key] = c256(p[i + 2] || 0)), (i += 2);
      else if (p[i + 1] === 2) (style[key] = `rgb(${p[i + 2] || 0},${p[i + 3] || 0},${p[i + 4] || 0})`), (i += 4);
    }
  }
}

/** Output split into lines of [text, style] runs, with \r redraws applied and other escapes dropped. */
function parseAnsi(text) {
  const lines = [];
  const style = {};
  let segs = [];
  let plain = "";
  const push = (t) => {
    t = t.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    if (t) segs.push([t, { ...style }]), (plain += t);
  };
  const end = () => {
    lines.push({ segs, plain });
    segs = [];
    plain = "";
  };
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const re = /\x1b\[([0-9;?]*)([A-Za-z])|\r\n|\n|\r/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index));
    last = re.lastIndex;
    if (m[0] === "\n" || m[0] === "\r\n") end();
    else if (m[0] === "\r") (segs = []), (plain = "");
    else if (m[2] === "m") applySgr(style, m[1]);
  }
  push(text.slice(last));
  if (segs.length || plain) end();
  return lines;
}

function ansiCss(st) {
  const color = (c) => (typeof c === "number" ? `var(--t${c})` : c);
  let fg = st.fg != null ? color(st.fg) : null;
  let bg = st.bg != null ? color(st.bg) : null;
  if (st.inv) [fg, bg] = [bg || "var(--code)", fg || "var(--ink)"];
  return [fg && `color:${fg}`, bg && `background:${bg}`, st.b && "font-weight:700", st.dim && "opacity:.65", st.i && "font-style:italic", st.u && "text-decoration:underline"].filter(Boolean).join(";");
}

const lineTint = (s) =>
  /(?<!\b0 )\b(error|errors|failed|failure|fatal|panic|exception)\b|\u2716|✗|^\s*not ok\b|^\s*FAIL\b/i.test(s)
    ? " bad"
    : /\b(warn|warning|deprecated)\b/i.test(s)
      ? " warn"
      : /\u2714|✓|^\s*ok\b|^\s*PASS\b|(?<!\b0 )\bpassed\b/.test(s)
        ? " ok"
        : "";

function fmtSeconds(s) {
  if (s < 1) return `${Math.round(s * 1000)} ms`;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export function renderTerminal(spec, opts = {}) {
  const output = spec.output || "";
  const lines = parseAnsi(output);
  const colored = /\x1b\[[0-9;]*m/.test(output);
  const running = spec.running && spec.started;
  const count = h("span", { class: "term-count" });
  const filter = lines.length > 15 ? h("input", { class: "term-filter", type: "search", placeholder: "Filter lines", "aria-label": "Filter lines" }) : null;
  // A command still going: a pulse and an elapsed time that ticks between writes.
  let clock = null;
  let stop = null;
  if (running) {
    const t0 = Date.parse(spec.started);
    const label = h("span");
    const tick = () => {
      const s = Math.max(0, Math.floor((Date.now() - t0) / 1000));
      label.textContent = `running ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`}`;
    };
    tick();
    let was = false;
    let idle = 0;
    let stopped = false;
    const iv = setInterval(() => {
      if (stopped) return;
      if (label.isConnected) (was = true), (idle = 0), tick();
      // Re-rendered or closed, or rendered but never attached (a 3 s refresh
      // can replace a body before inserting it): stop ticking either way.
      else if (was || ++idle > 10) (stopped = true), clearInterval(iv);
    }, 1000);
    stop = () => ((stopped = true), clearInterval(iv));
    clock = h("span", { class: "term-running" }, h("span", { class: "pulse working" }), label);
  }
  const head = h(
    "div",
    { class: "term-head" },
    h("code", { class: "term-cmd" }, spec.command ? [h("span", { class: "term-ps" }, "$ "), spec.command] : h("span", { class: "term-ps" }, "output")),
    h(
      "span",
      { class: "term-meta" },
      spec.cwd ? h("span", { title: spec.cwd }, tilde(spec.cwd)) : null,
      clock,
      !running && spec.duration != null ? h("span", {}, typeof spec.duration === "number" ? fmtSeconds(spec.duration) : spec.duration) : null,
      spec.exit != null ? h("span", { class: `term-exit ${spec.exit === 0 ? "ok" : "bad"}` }, `exit ${spec.exit}`) : null,
      h("span", {}, `${lines.length.toLocaleString()} line${lines.length === 1 ? "" : "s"}`),
    ),
  );
  const copy = copyButtonFor(opts)(() => lines.map((l) => l.plain).join("\n"), "Copy output", null, { plain: "code" });
  const tools = filter ? h("div", { class: "term-tools" }, filter, count, copy) : null;
  if (!filter) head.lastChild.append(copy);
  const body = h("div", { class: "term-body" });
  const lineEl = (l, i, q) => {
    const text = h("span", { class: "tx" });
    if (q) {
      // Filtered lines show plain text with the matches marked.
      const low = l.plain.toLowerCase();
      let at = 0;
      for (let k = low.indexOf(q); k >= 0; k = low.indexOf(q, at)) {
        text.append(l.plain.slice(at, k), h("mark", {}, l.plain.slice(k, k + q.length)));
        at = k + q.length;
      }
      text.append(l.plain.slice(at));
    } else for (const [t, st] of l.segs) text.append(Object.keys(st).length ? h("span", { style: ansiCss(st) }, t) : t);
    return h("div", { class: `tl${colored ? "" : lineTint(l.plain)}` }, h("span", { class: "ln" }, i + 1), text);
  };
  const HEAD = 30;
  const TAIL = 40;
  let expanded = false;
  const draw = () => {
    const q = filter?.value.trim().toLowerCase() || "";
    body.replaceChildren();
    if (q) {
      const hits = [];
      lines.forEach((l, i) => l.plain.toLowerCase().includes(q) && hits.push(i));
      for (const i of hits.slice(0, 2000)) body.append(lineEl(lines[i], i, q));
      if (!hits.length) body.append(h("div", { class: "term-none" }, "No lines match"));
      count.textContent = `${hits.length.toLocaleString()} of ${lines.length.toLocaleString()}`;
      return;
    }
    count.textContent = "";
    if (expanded || lines.length <= HEAD + TAIL + 10) lines.forEach((l, i) => body.append(lineEl(l, i)));
    else if (running) {
      // Still going: the newest lines matter, so only the tail shows.
      const hidden = lines.length - TAIL;
      body.append(h("button", { class: "term-fold", type: "button", onclick: () => ((expanded = true), draw()) }, `Show ${hidden.toLocaleString()} earlier lines`));
      lines.slice(-TAIL).forEach((l, k) => body.append(lineEl(l, hidden + k)));
    } else {
      lines.slice(0, HEAD).forEach((l, i) => body.append(lineEl(l, i)));
      const hidden = lines.length - HEAD - TAIL;
      body.append(h("button", { class: "term-fold", type: "button", onclick: () => ((expanded = true), draw()) }, `Show ${hidden.toLocaleString()} more lines`));
      lines.slice(-TAIL).forEach((l, k) => body.append(lineEl(l, lines.length - TAIL + k)));
    }
    if (!lines.length) body.append(h("div", { class: "term-none" }, running ? "No output yet" : "No output"));
  };
  filter?.addEventListener("input", draw);
  draw();
  // Follow the newest line while it runs (once in the page).
  if (running) requestAnimationFrame(() => (body.scrollTop = body.scrollHeight));
  const el = h("div", { class: `term${running ? " running" : ""}` }, head, tools, body);
  // A host that drops a running body before inserting it stops the clock here.
  if (stop) el.dispose = stop;
  return el;
}

// ── timeline ───────────────────────────────────────────────────────────────────
// Events down a line. When every event has a real time they are sorted
// (unless order is "given"), grouped under day headings, and the gap since
// the previous event is shown; text times are shown as written.

function fmtGap(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return "";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
  const d = Math.floor(m / 1440);
  const hr = Math.round((m % 1440) / 60);
  return `${d}d${hr ? ` ${hr}h` : ""}`;
}

export function renderTimeline(spec) {
  const toDate = (at) => (typeof at === "number" ? new Date(at) : typeof at === "string" && /\d{4}-\d{2}-\d{2}|^\d{1,2}:\d{2}/.test(at) ? new Date(/^\d{1,2}:\d{2}/.test(at) ? `1970-01-01T${at.padStart(5, "0")}` : at) : null);
  let events = (spec.events || []).map((e, i) => ({ ...e, i, d: toDate(e.at) }));
  const dated = events.every((e) => e.d && !Number.isNaN(e.d.getTime()));
  const timeOnly = dated && events.every((e) => typeof e.at === "string" && /^\d{1,2}:\d{2}/.test(e.at));
  if (dated && spec.order !== "given") events = [...events].sort((a, b) => a.d - b.d || a.i - b.i);
  const list = h("ol", { class: "tline" });
  let lastDay = "";
  let prev = null;
  for (const e of events) {
    if (dated && !timeOnly) {
      const day = e.d.toDateString();
      if (day !== lastDay) list.append(h("li", { class: "tday" }, dayLabel(e.d)));
      lastDay = day;
    }
    const gap = dated && prev ? fmtGap(e.d - prev.d) : "";
    const tone = /^(ok|warn|bad|accent|dim|c[1-8])$/.test(e.tone) ? `var(--${e.tone})` : "var(--line)";
    list.append(
      h(
        "li",
        { class: `tev${e.tone ? " toned" : ""}`, style: `--tone:${tone}` },
        h("div", { class: "twhen" }, h("span", { title: dated && !timeOnly ? e.d.toLocaleString() : null }, dated ? (timeOnly ? e.at : clock(e.d)) : e.at ?? ""), gap ? h("span", { class: "tgap" }, `+${gap}`) : null),
        h("span", { class: "tdot" }),
        h(
          "div",
          { class: "tbody" },
          h("div", { class: "ttitle" }, e.title, e.tag ? h("span", { class: `ctag${/^(ok|warn|bad)$/.test(e.tone) ? ` ${e.tone}` : ""}` }, e.tag) : null),
          e.note ? h("div", { class: "tnote" }, e.note) : null,
        ),
      ),
    );
    prev = e;
  }
  const span = dated && events.length > 1 ? fmtGap(events.at(-1).d - events[0].d) : "";
  return h("div", { class: "tlw" }, list, spec.caption || span ? h("div", { class: "chart-cap" }, [spec.caption, span && `${events.length} events over ${span}`].filter(Boolean).join(" · ")) : null);
}

// ── json ───────────────────────────────────────────────────────────────────────
// A collapsible tree, built lazily as nodes open. Two levels open to start;
// the filter keeps the paths to matching keys and values and opens them.
// Clicking a key copies its jq-style path.

export function renderJson(text, opts = {}) {
  let root;
  try {
    root = JSON.parse(text);
  } catch (e) {
    return h("pre", { class: "err" }, `Not JSON: ${e.message}`);
  }
  const copy = copyButtonFor(opts);
  const copyTextNow = copyTextFor(opts);
  const isObj = (v) => v && typeof v === "object";
  // jq-style paths: the root is ".", its children ".key" and ".[0]".
  const childPath = (p, k) => {
    const b = p === "." ? "" : p;
    if (typeof k === "number") return `${b || "."}[${k}]`;
    return /^[A-Za-z_$][\w$]*$/.test(k) ? `${b}.${k}` : `${b || "."}[${JSON.stringify(k)}]`;
  };
  const entriesOf = (v) => (Array.isArray(v) ? v.map((x, i) => [i, x]) : Object.entries(v));
  const filter = h("input", { class: "tbl-filter", type: "search", placeholder: "Filter keys and values", "aria-label": "Filter keys and values" });
  const count = h("span", { class: "tbl-count" });
  const tree = h("div", { class: "jt" });
  let state = { open: "auto", keep: null, q: "", budget: 0 };

  const marked = (s, q) => {
    if (!q) return s;
    const k = s.toLowerCase().indexOf(q);
    return k < 0 ? s : [s.slice(0, k), h("mark", {}, s.slice(k, k + q.length)), s.slice(k + q.length)];
  };
  const prim = (v) => {
    const t = v === null ? "null" : typeof v;
    return h("span", { class: `jv j-${t}` }, marked(t === "string" ? JSON.stringify(v) : String(v), state.q));
  };
  const keyEl = (k, path) =>
    k == null
      ? null
      : h(
          "button",
          {
            type: "button",
            class: `jk${typeof k === "number" ? " idx" : ""}`,
            title: `Copy path ${path}`,
            onclick: async (e) => {
              e.stopPropagation();
              await copyTextNow(path).catch(() => {});
              e.target.classList.add("copied");
              setTimeout(() => e.target.classList.remove("copied"), 900);
            },
          },
          typeof k === "number" ? String(k) : marked(k, state.q),
        );
  const node = (k, v, path, depth, free) => {
    if (!isObj(v)) return h("div", { class: "jn leaf" }, h("span", { class: "jtog" }), keyEl(k, path), k != null ? h("span", { class: "jp" }, ": ") : null, prim(v));
    const entries = entriesOf(v);
    const arr = Array.isArray(v);
    const kids = h("div", { class: "jc" });
    const tog = h("span", { class: "jtog" }, entries.length ? "▸" : "");
    const preview = h("span", { class: "jprev" }, arr ? `[ ${entries.length} item${entries.length === 1 ? "" : "s"} ]` : `{ ${entries.length} key${entries.length === 1 ? "" : "s"} }`);
    const row = h("div", { class: "jrow" }, tog, keyEl(k, path), k != null ? h("span", { class: "jp" }, ": ") : null, preview);
    const wrap = h("div", { class: "jn" }, row, kids);
    let built = false;
    const build = () => {
      built = true;
      const keep = free ? null : state.keep;
      let shown = entries.filter(([ck]) => !keep || keep.has(childPath(path, ck)));
      const LIMIT = 200;
      const add = (from) => {
        for (const [ck, cv] of shown.slice(from, from + LIMIT)) {
          const cp = childPath(path, ck);
          // Below a match, everything shows; elsewhere the filter keeps only paths that lead to one.
          kids.append(node(ck, cv, cp, depth + 1, free || (keep && state.hits.has(cp))));
        }
        if (shown.length > from + LIMIT) {
          const more = h("button", { type: "button", class: "term-fold jmore", onclick: () => (more.remove(), add(from + LIMIT)) }, `Show ${Math.min(LIMIT, shown.length - from - LIMIT)} more of ${shown.length - from - LIMIT}`);
          kids.append(more);
        }
      };
      add(0);
    };
    const set = (open) => {
      if (open && !built) build();
      wrap.classList.toggle("open", open);
      tog.textContent = entries.length ? (open ? "▾" : "▸") : "";
    };
    row.addEventListener("click", () => entries.length && set(!wrap.classList.contains("open")));
    let open;
    if (state.keep && !free) open = true;
    else if (state.open === "all") open = state.budget-- > 0;
    else if (state.open === "none") open = depth === 0;
    else open = depth < 2 && entries.length <= 60;
    if (open && entries.length) set(true);
    return wrap;
  };

  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    state.q = q;
    state.keep = null;
    state.hits = new Set();
    if (q) {
      const keep = new Set(["."]);
      let seen = 0;
      const walk = (v, path, k, trail) => {
        if (++seen > 50000 || state.hits.size >= 500) return;
        const hit = (k != null && typeof k === "string" && k.toLowerCase().includes(q)) || (!isObj(v) && String(v).toLowerCase().includes(q));
        if (hit) {
          state.hits.add(path);
          for (const t of trail) keep.add(t);
          keep.add(path);
        }
        if (isObj(v)) for (const [ck, cv] of entriesOf(v)) walk(cv, childPath(path, ck), ck, [...trail, path]);
      };
      walk(root, ".", null, []);
      state.keep = keep;
      count.textContent = `${state.hits.size >= 500 ? "500+" : state.hits.size} match${state.hits.size === 1 ? "" : "es"}`;
    } else count.textContent = "";
    tree.replaceChildren(node(null, root, ".", 0, false));
    if (q && !state.hits.size) tree.replaceChildren(h("div", { class: "term-none" }, "Nothing matches"));
  };
  filter.addEventListener("input", () => ((state.open = "auto"), draw()));
  const btn = (label, mode) => h("button", { type: "button", class: "btn", onclick: () => ((state.open = mode), (state.budget = 3000), (filter.value = ""), draw()) }, label);
  draw();
  return h("div", { class: "jsonv" }, h("div", { class: "tbl-tools" }, filter, count, h("span", { class: "jtools" }, btn("Expand all", "all"), btn("Collapse", "none"), copy(() => JSON.stringify(root, null, 2), "Copy JSON"))), tree);
}

// ── code ───────────────────────────────────────────────────────────────────────
// A file's lines with numbers, highlighted bands, notes under their lines, and
// the language coloured. A bubble has no daemon to read a file, so its spec
// carries `text` (the VM tool sends the file's own text).

export function renderCode(spec, opts = {}) {
  // A host with the file's own text (a bubble, which has no daemon to read it)
  // sends { text, lines, highlight, notes }: normalise that to the shape below.
  if (spec?.text != null && spec.code == null) spec = codeFromText(spec, opts.langFor ?? langFor);
  const load = opts.loadHighlight ?? (() => Promise.resolve(window.hljs ?? null));
  const rows = codeLayout(spec);
  const last = rows.at(-1)?.n || 1;
  const body = h("div", { class: "code-body", style: `--gut:${String(last).length + 0.5}ch`, "data-rv-file": spec.path || "code", "data-rv-lang": spec.lang || "" });
  const cells = [];
  for (const r of rows) {
    const lc = h("span", { class: "lc" }, r.text || "\u200b");
    cells.push(lc);
    body.append(h("div", { class: `cl${r.hl ? " hl" : ""}${r.tone ? " toned" : ""}`, style: r.tone ? `--tone:${toneVar(r.tone)}` : null, "data-line": r.n }, h("span", { class: "ln", "data-rv": `:${r.n}` }, String(r.n)), lc));
    for (const n of r.notes) body.append(h("div", { class: "code-note", style: n.tone ? `--tone:${toneVar(n.tone)}` : null }, ...noteParas(n.text, h("span", { class: "at" }, lineLabel(n.from, n.to)))));
  }
  const shown = rows.length ? `lines ${rows[0].n}–${last} of ${spec.total}` : "";
  const head = h("div", { class: "code-head" }, h("span", { class: "path" }, spec.path || ""), h("span", {}, rows.length === spec.total ? `${spec.total} lines` : shown), spec.lang ? h("span", { class: "ctag" }, spec.lang) : null);
  // Highlight the whole range at once (a string or comment can span lines), then split the result back into rows.
  if (spec.lang && !PLAIN.has(spec.lang) && String(spec.code).length <= 200000)
    load().then((hl) => {
      if (!hl?.getLanguage(spec.lang) || !window.DOMPurify) return;
      try {
        const tmp = document.createElement("code");
        tmp.innerHTML = window.DOMPurify.sanitize(hl.highlight(String(spec.code), { language: spec.lang, ignoreIllegals: true }).value, HL_CLEAN);
        const lines = lineNodes(tmp);
        if (lines.length === cells.length) cells.forEach((c, i) => lines[i].length && c.replaceChildren(...lines[i]));
      } catch {}
    });
  return h("div", { class: "code" }, head, body, spec.caption ? h("div", { class: "code-cap" }, inline(spec.caption)) : null);
}

/** A highlighted element's content as one list of nodes per line; a span that crosses a line break is split, so every line stands alone. */
function lineNodes(root) {
  const lines = [[]];
  const walk = (node, chain) => {
    for (const ch of node.childNodes) {
      if (ch.nodeType === Node.TEXT_NODE) {
        ch.textContent.split("\n").forEach((part, i) => {
          if (i) lines.push([]);
          if (!part) return;
          let el = document.createTextNode(part);
          for (let j = chain.length - 1; j >= 0; j--) {
            const c = chain[j].cloneNode(false);
            c.append(el);
            el = c;
          }
          lines.at(-1).push(el);
        });
      } else if (ch.nodeType === Node.ELEMENT_NODE) walk(ch, [...chain, ch]);
    }
  };
  walk(root, []);
  return lines;
}

// ── tree ───────────────────────────────────────────────────────────────────────
// Folders fold; a tag colours the name; a folder's row sums the tags below it.
// Where a fold is remembered is the host's business: opts.folds reads and writes
// one map, opts.foldKey names this tree's entry in it. A bubble passes none and
// starts with the default (open when the tree is small).

const TREE_TONE = { added: "ok", changed: "warn", deleted: "bad", renamed: "c5", moved: "c5" };
const FOLDER_ICON = ["M1.8 4.2c0-.6.4-1 1-1h3.4l1.4 1.5h5.6c.6 0 1 .4 1 1v6.6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z"];
const FILE_ICON = ["M4 1.8h5l3.2 3.2v9.2H4z", "M9 1.8V5h3.2"];

export function renderTree(spec, opts = {}) {
  const nodes = buildTree(spec.entries);
  const total = spec.entries?.length || 0;
  const folds = opts.folds ?? { read: () => ({}), write: () => {} };
  const foldKey = opts.foldKey ?? ((path) => path);
  const saved = folds.read();
  const glyph = (paths) => svg("svg", { class: "ico", viewBox: "0 0 16 16", width: 13, height: 13, "aria-hidden": "true" }, ...paths.map((d) => svg("path", { d, fill: "none", stroke: "currentColor", "stroke-width": "1.3", "stroke-linejoin": "round" })));
  const list = (kids, depth) =>
    h(
      "ul",
      {},
      kids.map((n) => {
        const tone = TREE_TONE[n.tag];
        const sum = n.dir ? Object.entries(n.counts || {}).map(([t, c]) => `${c} ${t}`).join(" · ") || `${n.files} file${n.files === 1 ? "" : "s"}` : "";
        const row = h(
          "div",
          { class: `tr${n.dir ? " dir" : ""}${n.tag ? ` t-${n.tag}` : ""}`, title: n.path, ...(n.dir ? { role: "button", tabindex: "0" } : {}) },
          n.dir ? h("span", { class: "caret", "aria-hidden": "true" }, "▸") : h("span", { class: "caret" }),
          glyph(n.dir ? FOLDER_ICON : FILE_ICON),
          h("span", { class: "nm" }, n.dir ? `${n.name}/` : n.name),
          n.tag ? h("span", { class: "ttag", style: `--tone:${toneVar(tone)}` }, n.tag) : null,
          n.note ? h("span", { class: "note" }, inline(n.note)) : null,
          n.dir ? h("span", { class: "sum" }, sum) : null,
        );
        const li = h("li", {}, row);
        if (n.dir) {
          const sub = list(n.kids, depth + 1);
          const key = foldKey(n.path);
          const set = (open) => ((sub.hidden = !open), row.classList.toggle("open", open), row.setAttribute("aria-expanded", String(open)));
          set(saved[key] ?? (total <= 150 || depth < 1));
          const flip = () => {
            const open = sub.hidden;
            set(open);
            folds.write({ ...folds.read(), [key]: open });
          };
          row.addEventListener("click", flip);
          row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), flip()));
          li.append(sub);
        }
        return li;
      }),
    );
  return h("div", { class: "tree" }, spec.root ? h("div", { class: "tree-root" }, `${spec.root}/`) : null, list(nodes, 0), spec.caption ? h("div", { class: "tree-cap" }, inline(spec.caption)) : null);
}

// ── options ────────────────────────────────────────────────────────────────────
// Choices side by side: a letter, the label, pros and cons, scores, and a Pick
// button whose prompt (`optionPrompt`) goes to the host: the page sends it to pi
// (⌥-click copies), a bubble posts it back to the app.

const NEEDS_STYLE = {
  decision: { word: "Your decision", color: "orange" },
  blocked: { word: "Waiting for you", color: "orange" },
  deadline: { word: "Deadline", color: "orange" },
  ready: { word: "Ready for you", color: "green" },
  asked: { word: "You asked for this", color: "green" },
  failed: { word: "Something failed", color: "red" },
};

const answerWords = (answered) => (typeof answered?.text === "string" ? answered.text : typeof answered?.label === "string" ? answered.label : "");

function renderNeedsOptions(spec, opts, kind, answered) {
  const info = NEEDS_STYLE[kind];
  const words = answerWords(answered);
  const question = String(spec.question ?? "");
  if (opts.over === true || answered || opts.archived === true) {
    return h("div", { class: `nc-closed nc-${info.color}` }, h("span", { class: "nc-tick", "aria-hidden": "true" }, "✓"), h("div", { class: "nc-ct" }, h("div", { class: "nc-cq" }, question), words ? h("div", { class: "nc-said" }, `You answered: ${words}`) : null));
  }
  const replies = Array.isArray(spec.options) ? spec.options : [];
  const ico = kind === "ready" || kind === "asked" ? "✓" : kind === "failed" ? "!" : "?";
  const actions = replies.length
    ? h(
        "div",
        { class: "nc-actions" },
        replies.map((o, i) =>
          h(
            "button",
            {
              class: `nc-btn${i === 0 ? " go" : ""}`,
              type: "button",
              onclick: (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (opts.onSend) opts.onSend(o.pick || o.label, e);
              },
            },
            String(o.label ?? ""),
          ),
        ),
      )
    : opts.readonly ? null : h("div", { class: "nc-actions single" }, h("button", { class: "nc-btn go", type: "button", onclick: (e) => (e.preventDefault(), e.stopPropagation(), opts.onGotIt?.(e)) }, "Got it"));
  return h(
    "div",
    { class: `nc nc-${info.color} nc-${kind}` },
    h("div", { class: "nc-tag" }, h("span", { class: "nc-ico", "aria-hidden": "true" }, ico), info.word),
    h("div", { class: "nc-q" }, question),
    spec.caption ? h("div", { class: "nc-d" }, String(spec.caption)) : null,
    actions,
    opts.readonly ? h("div", { class: "nc-d" }, replies.length ? "Write your own answer in chat." : "Open this card in chat.") : h("button", { class: "nc-own", type: "button", onclick: (e) => (e.preventDefault(), e.stopPropagation(), opts.onOwn?.(e)) }, "Answer in my own words"),
  );
}

export function renderOptions(spec, opts = {}) {
  const needsKind = typeof opts.needs === "string" && Object.hasOwn(NEEDS_STYLE, opts.needs) ? opts.needs : null;
  const answered = opts.answered && typeof opts.answered === "object" ? opts.answered : null;
  if (needsKind) return renderNeedsOptions(spec, opts, needsKind, answered);
  const pick = (prompt) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (opts.onSend) return opts.onSend(prompt, e);
    return copyText(prompt, opts).catch(() => {});
  };
  const title = opts.onSend ? "Send this choice to pi (⌥-click: copy the prompt)" : "Copy this choice";
  const closed = Boolean(answered) || opts.over === true;
  const said = answered && !Number.isInteger(answered.picked) ? answerWords(answered) : "";
  const cards = (spec.options || []).map((o, i) => {
    const chosen = Boolean(answered && Number.isInteger(answered.picked) && answered.picked === i);
    return h(
      "div",
      { class: `opt${o.recommended ? " rec" : ""}${chosen ? " chosen" : ""}`, ...(chosen ? { "aria-pressed": "true" } : {}) },
      h("div", { class: "opt-hd" }, h("span", { class: "letter" }, optionLetter(i)), h("b", {}, inline(o.label)), chosen ? h("span", { class: "opt-badge" }, "Chosen") : o.recommended ? h("span", { class: "opt-badge" }, "Recommended") : null),
      o.cost ? h("div", { class: "opt-cost" }, o.cost) : null,
      o.summary ? h("div", {}, inline(o.summary)) : null,
      o.pros ? h("ul", { class: "pros" }, o.pros.map((p) => h("li", {}, h("span", {}, inline(p))))) : null,
      o.cons ? h("ul", { class: "cons" }, o.cons.map((p) => h("li", {}, h("span", {}, inline(p))))) : null,
      o.scores
        ? h(
            "div",
            { class: "opt-scores" },
            Object.entries(o.scores).flatMap(([k, v]) => [h("span", {}, k), h("span", { class: "cbar", title: `${k}: ${v}/5` }, h("i", { style: `width:${(v / 5) * 100}%` })), h("span", {}, String(v))]),
          )
        : null,
      closed ? null : h("div", { class: "opt-ft" }, h("button", { class: "btn", type: "button", title, onclick: pick(optionPrompt(spec, i)) }, "Pick")),
    );
  });
  return h("div", {}, spec.question ? h("div", { class: "opts-q" }, inline(spec.question)) : null, h("div", { class: "opts" }, cards), spec.caption ? h("div", { class: "opt-cap" }, inline(spec.caption)) : null, said ? h("div", { class: "opt-said" }, `You answered: ${said}`) : null);
}

// ── kanban ─────────────────────────────────────────────────────────────────────
// Columns side by side, or stacked when the card is narrow (the side panel, a
// phone): a container query, so the same board fits both places.
// opts.onCard(card, column) opens the host's detail modal; opts.moves carries the
// "new" / → column marks the host stores; opts.ownerChip(owner) links an owner
// to its session. With no modal (a bubble), each card carries a Send instead.

export function renderKanban(spec, opts = {}) {
  const cols = spec.columns || [];
  const boardName = spec.title || opts.title || "Board";
  const todo = opts.section === "auto-tasks";
  const count = (c) => (c.cards || []).length + (Number(c.more) || 0);
  const busy = cols.some((c) => !c.compact && count(c));
  const marks = opts.moves || {};
  const folds = opts.folds ?? { read: () => ({}), write: () => {} };
  const foldKey = opts.foldKey ?? ((label) => label);
  const saved = folds.read();
  const owner = opts.ownerChip ?? ((name) => h("span", { class: "kb-owner", "data-owner": name }, `@${name}`));

  const card = (k, c) => {
    const mv = marks[cardKey(k)];
    const href = httpHref(k.href);
    const prompt = () => cardPrompt(k, c.label, { todo, board: boardName });
    // A bubble has no card modal, so the card's own Send hands it to the app.
    const send = !opts.onCard && opts.onSend ? h("button", { class: "btn", type: "button", title: "Send this card to pi", onclick: (e) => (e.preventDefault(), e.stopPropagation(), opts.onSend(prompt(), e)) }, "Send to pi") : null;
    const li = h(
      "li",
      { class: `kb-card${toneVar(k.tone) ? " toned" : ""}${mv ? " moved" : ""}`, style: toneVar(k.tone) ? `--card-tone:${toneVar(k.tone)}` : null, ...(opts.onCard ? { tabindex: "0", "aria-haspopup": "dialog" } : {}) },
      h(
        "div",
        { class: "kb-title", title: c.compact ? k.title : null },
        k.id ? h("span", { class: "kb-id" }, k.id) : null,
        href ? h("a", { href, target: "_blank", rel: "noopener noreferrer" }, inline(k.title, false)) : inline(k.title),
        mv ? h("span", { class: "kb-moved", title: mv === "new" ? "New since you last looked" : `Moved to ${mv} since you last looked` }, mv === "new" ? "new" : `→ ${mv}`) : null,
      ),
      k.note && !c.compact ? h("div", { class: "kb-note" }, inline(k.note)) : null,
      (k.tag || k.owner || send) && !c.compact ? h("div", { class: "kb-meta" }, k.tag ? h("span", { class: `ctag${/^(ok|warn|bad)$/.test(k.tone) ? ` ${k.tone}` : ""}` }, k.tag) : null, k.owner ? owner(k.owner) : null, send) : null,
    );
    // A click (not on a link, not a text selection) or Enter opens the card's details.
    if (opts.onCard) {
      li.addEventListener("click", (e) => !e.target.closest("a, button") && !String(getSelection?.() || "") && opts.onCard(k, c));
      li.addEventListener("keydown", (e) => {
        if (e.target !== li || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        e.stopPropagation();
        opts.onCard(k, c);
      });
    }
    return li;
  };

  const column = (c) => {
    const n = count(c);
    const over = c.limit && n > c.limit;
    const key = foldKey(c.label);
    const foldable = c.compact && n > 0;
    const label = [foldable ? h("span", { class: "kb-chev", "aria-hidden": "true" }, "›") : null, h("span", { class: "kb-label" }, c.label), h("span", { class: "kb-n", title: c.limit ? `${n} cards, WIP limit ${c.limit}${over ? " (over)" : ""}` : `${n} cards` }, c.limit ? `${n}/${c.limit}` : String(n))];
    // A compact column (Done) folds when nothing else is on the board, unless opened by hand.
    const shut = foldable && (saved[key] ?? !busy);
    const head = foldable ? h("button", { class: "kb-fold", type: "button", "aria-expanded": String(!shut) }, label) : h("header", {}, label);
    const col = h(
      "section",
      { class: `kb-col${over ? " over" : ""}${n ? "" : " empty"}${c.compact ? " compact" : ""}${shut ? " folded" : ""}`, style: toneVar(c.tone) ? `--tone:${toneVar(c.tone)}` : null },
      head,
      n ? h("ul", { class: "kb-cards" }, (c.cards || []).map((k) => card(k, c))) : h("div", { class: "kb-empty" }, "Nothing here"),
      c.more ? h("div", { class: "kb-more" }, `+${c.more} more`) : null,
    );
    if (foldable)
      head.addEventListener("click", () => {
        const now = !col.classList.contains("folded");
        col.classList.toggle("folded", now);
        head.setAttribute("aria-expanded", String(!now));
        folds.write({ ...folds.read(), [key]: now });
      });
    return col;
  };

  const parts = cols.map((c) => ({ c, n: count(c) })).filter((p) => p.n);
  const progress = spec.progress
    ? h(
        "div",
        { class: "kb-progress" },
        h("div", { class: "kb-bar", "aria-hidden": "true" }, parts.map((p) => h("i", { style: `flex:${p.n};background:${toneVar(p.c.tone) || "var(--line)"}`, title: `${p.c.label}: ${p.n}` }))),
        h("div", { class: "kb-sum" }, parts.map((p) => `${p.n} ${p.c.label.toLowerCase()}`).join(" · ") || "Nothing on the board"),
      )
    : null;
  // Empty columns shrink to a thin labelled strip when the columns sit side by side.
  const tpl = cols.map((c) => (count(c) ? "minmax(170px, 1fr)" : "36px")).join(" ");
  const board = h("div", { class: "kb-cols", style: `--kb-tpl:${tpl}` }, cols.map(column));
  return h("div", { class: "kanban" }, spec.title ? h("div", { class: "kb-head" }, h("b", {}, spec.title)) : null, progress, board, spec.caption ? h("div", { class: "chart-cap" }, spec.caption) : null);
}

// ── diffs ──────────────────────────────────────────────────────────────────────
// A patch splits into files, each a block with old and new line numbers, its
// lines coloured by the file's extension, and the words that changed marked in
// paired -/+ lines. The page adds a summary bar, the Unified / Split switch,
// review comments and the modal on top; a bubble shows the blocks alone.

export const DIFF_LANGS = { rb: "ruby", rake: "ruby", gemspec: "ruby", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript", json: "json", py: "python", rs: "rust", go: "go", sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", md: "markdown", html: "xml", erb: "xml", xml: "xml", svg: "xml", css: "css", scss: "scss", less: "less", sql: "sql", java: "java", kt: "kotlin", swift: "swift", c: "c", h: "c", cpp: "cpp", cs: "csharp", ini: "ini", toml: "ini", php: "php", lua: "lua", pl: "perl", graphql: "graphql", mk: "makefile", diff: "diff", patch: "diff" };

export function langFor(path) {
  const name = String(path || "").split("/").pop().toLowerCase();
  if (["gemfile", "rakefile", "guardfile", "brewfile"].includes(name)) return "ruby";
  if (name === "makefile") return "makefile";
  return DIFF_LANGS[name.includes(".") ? name.split(".").pop() : ""] || "";
}

/** A patch as files: { from, to, path, status, binary, hunks: [{ head, rows: [{ t, a, b, text }] }], adds, dels }. */
export function parsePatch(text) {
  const files = [];
  let f = null;
  let hunk = null;
  let remA = 0;
  let remB = 0;
  const start = () => {
    f = { from: "", to: "", path: "", status: "modified", binary: false, hunks: [], adds: 0, dels: 0, minus: false };
    files.push(f);
    hunk = null;
  };
  const strip = (p) => (p === "/dev/null" ? "" : p.replace(/\t.*$/, "").replace(/^[ab]\//, ""));
  for (const line of text.split("\n")) {
    // Inside a hunk the header's counts say which lines belong to it, so a
    // removed line that reads "-- x" is never taken for a file header.
    if (hunk && (remA > 0 || remB > 0)) {
      const c = line[0];
      if (c === "+") (hunk.rows.push({ t: "add", b: hunk.b++, text: line.slice(1) }), f.adds++, remB--);
      else if (c === "-") (hunk.rows.push({ t: "del", a: hunk.a++, text: line.slice(1) }), f.dels++, remA--);
      else if (c === " " || line === "") (hunk.rows.push({ t: "ctx", a: hunk.a++, b: hunk.b++, text: line.slice(1) }), remA--, remB--);
      else if (c === "\\") hunk.rows.push({ t: "note", text: line.slice(2) });
      else hunk = null;
      if (hunk) continue;
    }
    if (hunk && line.startsWith("\\")) {
      hunk.rows.push({ t: "note", text: line.slice(2) });
      continue;
    }
    let m;
    if ((m = line.match(/^diff --git a\/(.+?) b\/(.+)$/))) {
      start();
      f.from = m[1];
      f.to = m[2];
    } else if (line.startsWith("--- ")) {
      if (!f || f.hunks.length || f.minus) start();
      f.minus = true;
      f.from = strip(line.slice(4));
      if (!f.from) f.status = "added";
    } else if (line.startsWith("+++ ") && f) {
      f.to = strip(line.slice(4));
      if (!f.to) f.status = "deleted";
    } else if (f && line.startsWith("new file mode")) f.status = "added";
    else if (f && line.startsWith("deleted file mode")) f.status = "deleted";
    else if (f && line.startsWith("rename from ")) (f.status = "renamed"), (f.from = line.slice(12));
    else if (f && line.startsWith("rename to ")) (f.status = "renamed"), (f.to = line.slice(10));
    else if (line.startsWith("Binary files ")) {
      if (!f) start();
      f.binary = true;
    } else if ((m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/))) {
      if (!f) start();
      hunk = { head: line, a: Number(m[1]), b: Number(m[3]), rows: [] };
      f.hunks.push(hunk);
      remA = m[2] === undefined ? 1 : Number(m[2]);
      remB = m[4] === undefined ? 1 : Number(m[4]);
    }
  }
  for (const x of files) x.path = x.to || x.from;
  return files.filter((x) => x.hunks.length || x.binary || x.status !== "modified");
}

const wordTokens = (s) => s.match(/\w+|\s+|[^\w\s]/g) || [];

/** The changed character ranges of a and b (LCS over words), or null when too long or too different to help. */
export function wordRanges(a, b) {
  const x = wordTokens(a);
  const y = wordTokens(b);
  if (!x.length || !y.length || x.length * y.length > 40000) return null;
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ra = [];
  const rb = [];
  let i = 0;
  let j = 0;
  let pa = 0;
  let pb = 0;
  let same = 0;
  const add = (r, s, e) => (r.length && r[r.length - 1][1] === s ? (r[r.length - 1][1] = e) : r.push([s, e]));
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      same += x[i].length;
      pa += x[i++].length;
      pb += y[j++].length;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
      add(rb, pb, (pb += y[j++].length));
    } else {
      add(ra, pa, (pa += x[i++].length));
    }
  }
  // Mostly rewritten lines read better whole than speckled with marks.
  if (same < 0.4 * Math.max(a.length, b.length)) return null;
  return [ra, rb];
}

/** Wrap character ranges of el's text in <mark>, across any highlight spans. */
export function markRanges(el, ranges) {
  if (!ranges?.length) return;
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n; (n = walk.nextNode()); ) nodes.push(n);
  let pos = 0;
  for (const node of nodes) {
    const start = pos;
    const end = (pos += node.data.length);
    const cuts = ranges.filter(([s, e]) => s < end && e > start).map(([s, e]) => [Math.max(s, start) - start, Math.min(e, end) - start]);
    if (!cuts.length) continue;
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const [s, e] of cuts) {
      if (s > at) frag.append(node.data.slice(at, s));
      frag.append(h("mark", {}, node.data.slice(s, e)));
      at = e;
    }
    if (at < node.data.length) frag.append(node.data.slice(at));
    node.replaceWith(frag);
  }
}

function codeCell(row, hl, lang, ranges) {
  const td = h("td", { class: "code" });
  if (!row) return (td.classList.add("blank"), td);
  let html = null;
  if (hl && lang && row.t !== "note" && row.text.length <= 2000 && window.DOMPurify) {
    try {
      html = window.DOMPurify.sanitize(hl.highlight(row.text, { language: lang, ignoreIllegals: true }).value, HL_CLEAN);
    } catch {}
  }
  if (html != null) td.innerHTML = html;
  else td.textContent = row.text;
  markRanges(td, ranges);
  return td;
}

/** Each del paired with the add at the same place in its change block: Map row -> ranges. */
export function pairWords(rows) {
  const marks = new Map();
  for (let i = 0; i < rows.length; ) {
    if (rows[i].t !== "del" && rows[i].t !== "add") {
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < rows.length && rows[i].t === "del") dels.push(rows[i++]);
    while (i < rows.length && rows[i].t === "add") adds.push(rows[i++]);
    for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
      const r = wordRanges(dels[k].text, adds[k].text);
      if (r) (marks.set(dels[k], r[0]), marks.set(adds[k], r[1]));
    }
  }
  return marks;
}

export function hunkRows(hunk, split, hl, lang) {
  const marks = pairWords(hunk.rows);
  const out = [h("tr", { class: "hunk" }, h("td", { colspan: split ? 4 : 3 }, hunk.head))];
  // A gutter cell that takes review comments carries data-rv="side:n".
  const ln = (n, side) => h("td", { class: "ln", ...(side && n != null ? { "data-rv": `${side}:${n}` } : {}) }, n ?? "");
  if (!split) {
    // Unified: one commentable cell per row, the new line's (the old one's for a deletion).
    for (const r of hunk.rows) out.push(h("tr", { class: r.t }, ln(r.a, r.t === "del" ? "old" : null), ln(r.b, r.t === "add" || r.t === "ctx" ? "new" : null), codeCell(r, hl, lang, marks.get(r))));
    return out;
  }
  const rows = hunk.rows;
  for (let i = 0; i < rows.length; ) {
    const r = rows[i];
    if (r.t === "ctx" || r.t === "note") {
      const side = r.t === "ctx";
      out.push(h("tr", { class: r.t }, ln(r.a, side && "old"), codeCell(r, hl, lang), ln(r.b, side && "new"), codeCell(r, hl, lang)));
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < rows.length && rows[i].t === "del") dels.push(rows[i++]);
    while (i < rows.length && rows[i].t === "add") adds.push(rows[i++]);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const d = dels[k];
      const a = adds[k];
      out.push(h("tr", { class: "pair" }, ln(d?.a, d && "old"), codeCell(d, hl, lang, marks.get(d)), ln(a?.b, a && "new"), codeCell(a, hl, lang, marks.get(a))));
      const tr = out[out.length - 1];
      if (d) (tr.children[0].classList.add("del"), tr.children[1].classList.add("del"));
      if (a) (tr.children[2].classList.add("add"), tr.children[3].classList.add("add"));
    }
  }
  return out;
}

/** A file bigger than this opens on a click: a 200 KB hunk would stall the page. */
export const BIG_FILE = 1500;
export const STATUS = { added: "new", deleted: "deleted", renamed: "renamed" };
export const counts = (adds, dels) => [h("span", { class: "n-add" }, `+${adds}`), " ", h("span", { class: "n-del" }, `\u2212${dels}`)];

/**
 * One file's block: a collapsible header (path, status, counts) and its body.
 * onBody(body) runs after every fill, so the page can put review comments back
 * on a redraw; a bubble passes none.
 */
export function diffBlock(f, { split = false, hl = null, showHead = true, onBody = null } = {}) {
  const lang = langFor(f.path);
  const lines = f.hunks.reduce((n, x) => n + x.rows.length, 0);
  const body = h("div", { class: "dv-body", "data-rv-file": f.path, "data-rv-lang": "diff" });
  const fill = () => {
    if (f.binary) return body.replaceChildren(h("div", { class: "empty" }, "Binary file changed."));
    if (!f.hunks.length) return body.replaceChildren(h("div", { class: "empty" }, f.status === "renamed" ? "Renamed without changes." : "No content changes."));
    body.replaceChildren(h("table", { class: `diff${split ? " split" : ""}` }, split ? h("colgroup", {}, h("col", { class: "c-ln" }), h("col"), h("col", { class: "c-ln" }), h("col")) : null, h("tbody", {}, f.hunks.flatMap((x) => hunkRows(x, split, hl, lang)))));
    if (onBody) queueMicrotask(() => onBody(body)); // a redraw (Split / Unified, Show this diff) brings the comments back
  };
  if (lines > BIG_FILE && !f.loaded) body.append(h("button", { class: "btn dv-load", type: "button", onclick: () => ((f.loaded = true), fill()) }, `Show this diff (${lines} lines)`));
  else fill();
  if (!showHead) return h("section", { class: "dv-file bare" }, body);
  const block = h("section", { class: `dv-file${f.shut ? " shut" : ""}` });
  const head = h(
    "header",
    { title: f.shut ? "Expand" : "Collapse" },
    h("button", { class: "chev", type: "button", "aria-label": "Toggle file" }),
    h("span", { class: "dv-path" }, f.status === "renamed" && f.from !== f.to ? `${f.from} \u2192 ${f.to}` : f.path),
    STATUS[f.status] ? h("span", { class: `dv-status ${f.status}` }, STATUS[f.status]) : null,
    h("span", { class: "dv-n" }, f.binary ? "binary" : counts(f.adds, f.dels)),
  );
  head.addEventListener("click", () => {
    f.shut = !f.shut;
    block.classList.toggle("shut", f.shut);
  });
  block.append(head, body);
  return block;
}

/** The file list above several blocks: each entry opens its file and scrolls to it. (null for one file.) */
export function diffFileList(files, blocks) {
  if (files.length < 2) return null;
  return h(
    "ol",
    { class: "dv-files" },
    files.map((f, i) =>
      h(
        "li",
        {},
        h(
          "a",
          {
            href: "#",
            onclick: (e) => {
              e.preventDefault();
              if (f.shut) blocks[i].querySelector("header").click();
              blocks[i].scrollIntoView({ behavior: "smooth", block: "start" });
            },
          },
          f.path,
        ),
        STATUS[f.status] ? h("span", { class: `dv-status ${f.status}` }, STATUS[f.status]) : null,
        h("span", { class: "dv-n" }, f.binary ? "binary" : counts(f.adds, f.dels)),
      ),
    ),
  );
}

/** A patch as unified file blocks and, for several files, the list above them. */
export function renderDiff(text, opts = {}) {
  const files = parsePatch(text);
  if (!files.length) return h("div", { class: "empty" }, text.trim() ? "No file changes in this patch." : "No changes in this patch.");
  const hl = opts.hl !== undefined ? opts.hl : files.some((f) => langFor(f.path)) ? (window.hljs ?? null) : null;
  const blocks = files.map((f) => diffBlock(f, { split: !!opts.split, hl, showHead: opts.showHead ?? files.length > 1, onBody: opts.onBody }));
  return h("div", { class: `diffview${opts.inModal ? " in-modal" : ""}` }, diffFileList(files, blocks) ?? "", ...blocks);
}

// ── mermaid ────────────────────────────────────────────────────────────────────
// Diagram source drawn by mermaid, which the host loads lazily (opts.loadMermaid)
// and configures itself: the page re-themes it, a bubble has one theme. A host
// that has no `loadMermaid` (so window.mermaid is already there) must have called
// mermaid.initialize({ securityLevel: "strict", startOnLoad: false }) first: strict
// is what refuses scripts and HTML labels. Even then the drawn SVG is mermaid's,
// not ours, so any non-data image it carries loses its href before it goes in.

let mermaidSeq = 0;

export async function renderMermaid(el, source, opts = {}) {
  const loadMermaid = opts.loadMermaid ?? (() => Promise.resolve(window.mermaid));
  // Not "mermaid": mermaid's own startOnLoad scans for that class when its
  // script loads and would empty this box before render() fills it.
  el.classList.add("mmd");
  el._src = source; // kept so a theme change can draw it again
  try {
    const mermaid = await loadMermaid();
    const { svg: drawn } = await mermaid.render(`mmd-${++mermaidSeq}`, source);
    el.innerHTML = drawn;
    for (const n of el.querySelectorAll("img, image"))
      for (const a of ["href", "xlink:href", "src"]) {
        const v = n.getAttribute(a);
        if (v != null && !DATA_IMG.test(v.trim())) n.removeAttribute(a);
      }
    floorMermaid(el.querySelector("svg"));
  } catch (e) {
    el.replaceChildren(h("div", { class: "err" }, `mermaid: ${e.message || e}`), h("pre", {}, source));
  }
}

// How far a diagram may shrink to fit its box. Mermaid draws at width 100% with its natural
// width as the max, so a wide one (a before/after pair side by side, a long LR chain) shrank
// until its labels were a few pixels tall. It now fits down to this share of its drawn size and
// past that keeps that size, and the .mmd box scrolls sideways.
export const MMD_MIN_SCALE = 0.75;

/** The width style for a diagram drawn `natural` px wide: fits, but never under the floor. */
export function mermaidWidth(natural, min = MMD_MIN_SCALE) {
  if (!(natural > 0)) return null;
  return { width: "100%", maxWidth: `${natural}px`, minWidth: `${Math.round(natural * min)}px` };
}

function floorMermaid(svg) {
  if (!svg) return;
  const box = svg.viewBox && svg.viewBox.baseVal;
  const natural = (box && box.width) || parseFloat(svg.style.maxWidth) || 0;
  const style = mermaidWidth(natural);
  if (!style) return;
  svg.removeAttribute("width");
  Object.assign(svg.style, style);
}

// ── widgets ───────────────────────────────────────────────────────────────────
// A `widget` section draws one source natively — a GitHub pull request or issue,
// a Slack or Teams thread, an email, an iMessage thread — with that source's own
// chrome and composer. A widget never acts: each control builds a short prompt
// with nav.mjs's widgetPrompt and hands it to the host through opts.onSend, the
// same bridge every other button on the page uses. Big actions (Send reply,
// Approve, Merge) send on one tap; small pills (a reaction, a label, Snooze,
// Flag, a Tapback) arm on the first tap and send on a "Send?" chip, so a phone
// scroll that grazes one can't fire a prompt.
//
// Widgets build text nodes directly, delegating formatted PR and email bodies
// to the shared sanitizing renderers.

const CW_HEX = /^#[0-9a-f]{6}$/i;
const CW_TONE = /^(ok|warn|bad|accent|dim|c[1-8])$/;
const CW_TAPS = ["\u2764\uFE0F", "\u{1F44D}", "\u{1F44E}", "\u{1F602}", "\u203C\uFE0F", "\u2753"];
const cwHex = (c) => (CW_HEX.test(String(c ?? "")) ? String(c) : "");
const cwTone = (c) => (CW_TONE.test(String(c ?? "")) ? `var(--${c})` : "");
const cwLine = (v, max = 120) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const cwText = (v) => String(v ?? "");
const cwHref = (v) => (typeof v === "string" && /^(?:https:\/\/\S+|(?:message|ms-outlook):\S*)$/i.test(v.trim()) ? v.trim().slice(0, 2000) : "");
// A Join or an Open link leaves the page, so it is https or nothing.
const cwHttpsHref = (v) => (typeof v === "string" && /^https:\/\/\S+$/i.test(v.trim()) ? v.trim().slice(0, 2000) : "");
const cwSendable = (opts) => typeof opts?.onSend === "function";
const cwReplyDirect = (spec) => (spec?.reply && typeof spec.reply === "object" && spec.reply.direct && typeof spec.reply.direct === "object" ? spec.reply.direct : null);

/** Inline text as DOM: `code`, **bold**, [links](https://…), @mentions, text. */
const cwRich = (text, origin) =>
  mentionTokens(text).map((t) =>
    t.t === "a" && origin !== undefined && (!origin || prOrigin(t.href) !== origin) ? `${t.v} (${t.href})` :
    t.t === "code" ? h("code", {}, t.v)
    : t.t === "b" ? h("b", {}, t.v)
    : t.t === "mention" ? h("span", { class: "cw-mention" }, t.v)
    : t.t === "a" ? h("a", { href: t.href, target: "_blank", rel: "noopener noreferrer" }, t.v)
    : t.v,
  );

/** A body as paragraphs, split on blank lines, each with inline markdown. */
const cwParas = (text) => cwText(text).split(/\n\s*\n/).map((p) => h("p", {}, cwRich(p)));

const cwInitials = (name) => {
  const words = cwLine(name, 60).replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  return `${(words[0] || "?")[0] ?? "?"}${(words[1] || "")[0] ?? ""}`.toUpperCase();
};

const CW_AVATAR_DATA = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

/** A square (Slack) or round (Teams, mail, iMessage) avatar: photo data URI when valid, else tinted initials. */
function cwAvatar(name, color, cls = "", avatarData = "") {
  const src = typeof avatarData === "string" && avatarData.length <= 32 * 1024 && CW_AVATAR_DATA.test(avatarData) ? avatarData : "";
  if (src) {
    return h("img", { class: `cw-av cw-av-img${cls ? ` ${cls}` : ""}`, src, alt: cwLine(name, 80) || "" });
  }
  const bg = cwHex(color) || cwTone(color);
  return h("span", { class: `cw-av${cls ? ` ${cls}` : ""}`, ...(bg ? { style: `background:${bg}` } : {}) }, cwInitials(name));
}

/** A primary action: one tap sends the prompt it builds right now. */
async function cwSend(opts, prompt, e, pending, sent) {
  const result = opts.onSend(prompt, e);
  if (result?.then) {
    pending(true);
    const ok = await Promise.resolve(result).catch(() => false);
    pending(false);
    if (!ok) return;
  } else if (result === false) return;
  sent();
}

function cwAction(label, cls, prompt, opts, onSent, onPending) {
  if (!cwSendable(opts)) return h("button", { class: `cw-btn${cls ? ` ${cls}` : ""}`, type: "button", disabled: true, title: "This canvas can't send to pi" }, label);
  const b = h("button", { class: `cw-btn${cls ? ` ${cls}` : ""}`, type: "button" }, label);
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (b.disabled) return;
    const p = prompt();
    if (!p) return;
    void cwSend(opts, p, e, (busy) => {
      b.disabled = busy;
      onPending?.(busy);
    }, () => onSent?.(e));
  });
  return b;
}

/**
 * A small pill that sends only on a second tap: the first arms it and puts a
 * "Send?" chip beside it (the prompt itself is the chip's tooltip, a preview
 * with no debug box). Returns the pill, which onSent may relabel.
 */
function cwPillAction(label, cls, prompt, opts, onSent) {
  if (!cwSendable(opts)) return h("span", { class: `${cls} cw-ro`, title: "Reading only: this canvas can't send to pi" }, label);
  const btn = h("button", { class: cls, type: "button" }, label);
  let armed = null;
  const disarm = () => {
    armed?.remove();
    armed = null;
    btn.classList.remove("cw-armed");
  };
  const fire = (e) => {
    disarm();
    const p = prompt();
    if (!p) return;
    void cwSend(opts, p, e, () => {}, () => onSent?.(e));
  };
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (armed?.isConnected) return fire(e);
    disarm();
    btn.classList.add("cw-armed");
    armed = h("button", { class: "cw-pill cw-confirm", type: "button", title: prompt() || "Send to pi" }, "Send?");
    armed.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      fire(ev);
    });
    btn.after(armed);
  });
  return btn;
}

/** A row of reaction pills; a tap asks the host to add or remove it. */
export function cwReactionRow(reactions, build, opts, emoji) {
  const row = h("div", { class: "cw-rx-row" });
  for (const r of (Array.isArray(reactions) ? reactions : []).slice(0, 12)) {
    const item = { e: cwLine(r?.e, 50), n: Number(r?.n) || 0, on: r?.on === true };
    const face = () => `${item.e}${item.n ? ` ${item.n}` : ""}`;
    const icon = emoji && cwSlackEmoji(item.e, emoji);
    const refresh = () => pill.replaceChildren(icon || item.e, item.n ? ` ${item.n}` : "");
    const pill = reactionNameOk(item.e)
      ? cwPillAction(face(), `cw-pill cw-rx${item.on ? " on" : ""}`, () => build(item, !item.on), opts, () => {
          item.on = !item.on;
          item.n = Math.max(0, item.n + (item.on ? 1 : -1));
          refresh();
          pill.classList.toggle("on", item.on);
        })
      : h("span", { class: `cw-pill cw-rx${item.on ? " on" : ""}` }, face());
    if (icon) refresh();
    row.append(pill);
  }
  return row;
}

function cwReplyAttempt(btn, ta, draft, op, now = () => performance.now()) {
  const label = btn.textContent;
  const original = draft.replace(/\r\n?/g, "\n").trim();
  let timer, firstTap, previous, sendId;
  const reset = () => {
    if (firstTap == null) return;
    clearTimeout(timer);
    firstTap = undefined;
    btn.textContent = label;
  };
  ta.addEventListener("input", reset);
  return (text) => {
    if (!text || text.length > 4000 || text.startsWith("-") || text.includes("<#") || (op === "slack.reply" && text.includes("<!")) || text.includes("\0")) {
      cwShowErr(btn, `Use 1–4000 characters, no leading -, <#${op === "slack.reply" ? ", <!" : ""} or NUL.`);
      return null;
    }
    if (text === original) {
      const at = now();
      if (firstTap == null || at - firstTap >= 5000) {
        reset();
        firstTap = at;
        btn.textContent = "Send the draft as written?";
        timer = setTimeout(reset, 5000);
        return null;
      }
      if (at - firstTap < 600) return null;
    }
    reset();
    if (previous !== text) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      sendId = btoa(String.fromCharCode(...bytes)).slice(0, 22).replace(/\+/g, "-").replace(/\//g, "_");
      previous = text;
    }
    return {
      meta: { composer: true, sendId },
      sent() {
        previous = undefined;
        btn.classList.add("cw-done");
      },
    };
  };
}

/** A composer: a textarea, an optional row of extras, and one send button (or "Draft for me" while empty). */
function cwComposer(opts, { placeholder, label, send, draft = null, cls = "", fill = "", extras = null, onSent = null, direct = null, itemId = "", to = "", off = null }) {
  const ta = h("textarea", { class: "cw-input", rows: 3, placeholder, maxlength: "4000" });
  ta.value = fill;
  const btn = h("button", { class: `cw-btn${cls ? ` ${cls}` : ""}`, type: "button", disabled: true }, label);
  const attempt = cwReplyAttempt(btn, ta, fill, direct?.op, opts?.replyNow);
  const canDirect = () => Boolean(direct) && !off?.() && typeof opts?.onDirectAction === "function";
  if (!cwSendable(opts) && !canDirect()) btn.title = "This canvas can't send to pi";
  const refresh = () => {
    const empty = !ta.value.trim();
    const drafting = empty && typeof draft === "function";
    btn.textContent = drafting ? "Draft for me" : label;
    btn.className = `cw-btn${drafting ? " cw-draft-btn" : cls ? ` ${cls}` : ""}`;
    btn.disabled = ta.disabled || !(cwSendable(opts) || canDirect()) || (empty && !drafting);
  };
  ta.addEventListener("input", refresh);
  btn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (ta.disabled) return;
    const text = ta.value.trim();
    if (!text) {
      if (typeof draft !== "function" || !cwSendable(opts)) return;
      const p = draft();
      if (p) opts.onSend(p, e);
      return;
    }
    if (!canDirect()) {
      const p = send(text);
      if (!p) return;
      return cwSend(opts, p, e, (busy) => {
        ta.disabled = busy;
        refresh();
      }, () => {
        onSent?.(text, e);
        if (ta.value.trim() === text) ta.value = "";
        refresh();
      });
    }
    cwClearErr(btn);
    const reply = attempt(text);
    if (!reply) return;
    btn.classList.add("cw-busy");
    ta.disabled = btn.disabled = true;
    let r;
    try {
      r = await opts.onDirectAction({ ...direct, text }, { itemId: cwLine(itemId, 40), label: cwLine(label, 40), section: cwSectionOf(opts), ...reply.meta });
    } catch (err) {
      r = { ok: false, message: err?.message };
    }
    ta.disabled = false;
    btn.classList.remove("cw-busy");
    if (r && r.ok === false) {
      if (cwMayHaveSent(r)) ta.value = "";
      refresh();
      cwShowErr(btn, r.message, r.kind);
      return;
    }
    reply.sent();
    ta.value = "";
    refresh();
    onSent?.(text, e, { direct: true });
  });
  refresh();
  const btns = h("div", { class: "cw-btns" }, btn);
  return { el: h("div", { class: "cw-compose" }, ta, direct && to ? h("div", { class: "cw-compose-to" }, to) : null, h("div", { class: "cw-compose-foot" }, extras ?? h("span"), btns)), ta, btn, btns, refresh };
}

/** A spec's own actions (the envelope's actions[]), as buttons beside the built-in ones. */
function cwSpecActions(spec, opts) {
  const itemId = cwLine(spec.id, 40);
  return (Array.isArray(spec.actions) ? spec.actions : []).map((a) => {
    const label = cwLine(a?.label, 40) || "Send";
    const cls = a?.style === "primary" ? "cw-btn cw-primary" : "cw-btn";
    const prompt = a?.prompt ? () => widgetPrompt(spec.type, spec, { kind: "custom", prompt: a.prompt }) : null;
    if (a?.direct) return cwDirectBtn(label, `${cls} cw-direct`, { opts, direct: a.direct, prompt, itemId });
    return cwAction(label, a?.style === "primary" ? "cw-primary" : "", prompt, opts);
  });
}

const cwMayHaveSent = (r) => typeof r?.message === "string" && r.message.includes("may have been sent");

/** An error chip after a control, replaced on the next try. */
function cwShowErr(btn, message, kind) {
  let chip = btn.nextElementSibling;
  if (!chip || !chip.classList.contains("cw-direct-err")) {
    chip = h("span", { class: "cw-direct-err", role: "status" });
    btn.after(chip);
  }
  if (kind) chip.dataset.kind = kind;
  else delete chip.dataset.kind;
  chip.textContent = cwLine(message, 200) || "That didn't work";
}

const cwClearErr = (btn) => {
  const chip = btn.nextElementSibling;
  if (chip?.classList?.contains("cw-direct-err")) chip.remove();
};

/** An error slot at the end of `host`, so a grid row keeps its columns clear. */
function cwErrSlot(host) {
  let chip = null;
  return {
    clear() {
      chip?.remove();
      chip = null;
    },
    show(message) {
      chip ??= h("span", { class: "cw-direct-err", role: "status" });
      chip.textContent = cwLine(message, 200) || "That didn't work";
      host.append(chip);
    },
  };
}

/**
 * A button that runs `direct` through opts.onDirectAction, falling back to its
 * prompt through opts.onSend, and is disabled when it has neither. A pending
 * action disables it; a failure shows a chip and leaves the page as it was,
 * and `onDone` runs only after a success. The label is the whole marker: no
 * glyph or icon says "direct".
 */
function cwDirectBtn(label, cls, { opts, direct = null, prompt = null, itemId = "", name = "", onDone = null }) {
  const btn = h("button", { class: cls, type: "button" }, label);
  const canDirect = typeof opts?.onDirectAction === "function" && Boolean(direct);
  if (!canDirect && !(cwSendable(opts) && typeof prompt === "function")) {
    btn.disabled = true;
    btn.title = "This canvas can't run that here";
    return btn;
  }
  btn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled || btn.classList.contains("cw-busy")) return;
    if (!canDirect) {
      const p = typeof prompt === "function" ? prompt() : "";
      if (!p) return;
      return cwSend(opts, p, e, (busy) => {
        btn.disabled = busy;
        btn.classList.toggle("cw-busy", busy);
      }, () => onDone?.(e));
    }
    cwClearErr(btn);
    btn.classList.add("cw-busy");
    btn.setAttribute("aria-busy", "true");
    btn.disabled = true;
    let r;
    try {
      r = await opts.onDirectAction(direct, { itemId, label: cwLine(name || label, 40), section: cwSectionOf(opts) });
    } catch (err) {
      r = { ok: false, message: err?.message };
    }
    btn.classList.remove("cw-busy");
    btn.removeAttribute("aria-busy");
    btn.disabled = false;
    if (r && r.ok === false) {
      cwShowErr(btn, r.message, r.kind);
      return;
    }
    btn.classList.add("cw-done");
    if (r?.message) btn.title = cwLine(r.message, 200);
    onDone?.(r);
  });
  return btn;
}

function cwQuickReplies(list, composer) {
  const row = h("div", { class: "cw-quick" });
  for (const q of Array.isArray(list) ? list : []) {
    const chip = h("button", { class: "cw-chip", type: "button" }, cwLine(q, 200));
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (composer.ta.disabled) return;
      composer.ta.value = String(q);
      composer.refresh();
      composer.ta.focus();
    });
    row.append(chip);
  }
  return row;
}

// ── the diff a PR widget carries ──

function cwReviewThread(mine, open, path, line, ctx) {
  const box = h("div", { class: "cw-thread-box" });
  for (const c of mine) {
    const rm = h("button", { class: "cw-rm", type: "button", title: "Remove this pending comment" }, "Remove");
    rm.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      ctx.st.inline = ctx.st.inline.filter((x) => x !== c);
      ctx.redraw();
    });
    box.append(h("div", { class: "cw-note-card" }, h("div", { class: "cw-note-head" }, h("span", {}, `Pending inline comment · line ${c.line}${c.revision ? ` · ${c.revision.slice(0, 8)}` : ""}`), rm), h("div", { class: "cw-note-body" }, cwRich(c.body, ctx.origin))));
  }
  if (open) {
    const ta = h("textarea", { class: "cw-input", rows: 2, placeholder: `Draft an inline comment on line ${line}…` });
    ta.value = ctx.st.draft;
    ta.addEventListener("input", () => (ctx.st.draft = ta.value));
    const save = h("button", { class: "cw-btn cw-primary", type: "button" }, "Add");
    save.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const body = ta.value.trim();
      if (!body) return;
      ctx.st.inline.push({ ...ctx.st.open, id: `n${Date.now()}`, body });
      ctx.st.open = null;
      ctx.st.draft = "";
      ctx.redraw();
    });
    const cancel = h("button", { class: "cw-btn", type: "button" }, "Cancel");
    cancel.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      ctx.st.open = null;
      ctx.st.draft = "";
      ctx.redraw();
    });
    box.append(h("div", { class: "cw-inline-compose" }, h("div", { class: "cw-hint" }, "Queued into your review prompt"), ta, h("div", { class: "cw-btns" }, cancel, save)));
  }
  return box;
}

function cwDiff(entry, ctx) {
  const out = [];
  const parsed = parsePatch(cwText(entry?.patch));
  const name = cwLine(entry?.file, 300) || "patch";
  if (!parsed.length) return [h("div", { class: "cw-empty" }, `${name}: no hunks to show.`)];
  for (const f of parsed) {
    const path = f.path || name;
    const tbody = h("tbody");
    for (const hunk of f.hunks) {
      tbody.append(h("tr", { class: "cw-hunk" }, h("td", { colspan: 3 }, hunk.head)));
      for (const r of hunk.rows) {
        if (r.t === "note") {
          tbody.append(h("tr", { class: "cw-note" }, h("td", { class: "cw-gut" }), h("td", { class: "cw-ln" }), h("td", { class: "cw-code" }, r.text)));
          continue;
        }
        const deleted = r.t === "del";
        const line = deleted ? r.a : r.b;
        const gut = h("td", { class: "cw-gut" });
        const row = h("tr", { class: `cw-${r.t}` }, gut, h("td", { class: "cw-ln" }, r.t === "del" ? r.a : r.b), h("td", { class: "cw-code" }, r.text));
        if (line != null && cwSendable(ctx.opts)) {
          const plus = h("button", { class: "cw-plus", type: "button", title: `Comment on line ${line}`, "aria-label": `Comment on line ${line}` }, "+");
          const compose = (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (ctx.st.open && ctx.st.draft) return;
            ctx.st.open = { file: path, line, deleted, revision: ctx.revision, original: r.text, index: ctx.index };
            ctx.st.draft = "";
            ctx.redraw();
            ctx.pane.querySelector(".cw-inline-compose textarea")?.focus({ preventScroll: true });
          };
          plus.addEventListener("click", compose);
          row.addEventListener("click", compose);
          gut.append(plus);
        }
        tbody.append(row);
        const matches = c => c?.file === path && c.line === line && !!c.deleted === deleted && (c.original == null || c.original === r.text);
        const mine = ctx.st.inline.filter(matches);
        const open = matches(ctx.st.open);
        if (mine.length || open) {
          ctx.seen ??= new Set();
          for (const comment of mine) ctx.seen.add(comment);
          if (open) ctx.seen.add(ctx.st.open);
        }
        if (mine.length || open) tbody.append(h("tr", { class: "cw-thread" }, h("td", { colspan: 3 }, cwReviewThread(mine, open, path, line, ctx))));
      }
    }
    out.push(
      h(
        "div",
        { class: "cw-diff-file" },
        h("div", { class: "cw-diff-head" }, h("span", { class: "cw-mono" }, path), h("span", { class: "cw-n" }, f.binary ? "binary" : counts(f.adds, f.dels))),
        h("table", { class: "cw-diff" }, h("colgroup", {}, h("col", { class: "cw-c-gut" }), h("col", { class: "cw-c-ln" }), h("col", { class: "cw-c-code" })), tbody),
      ),
    );
  }
  return out;
}

// ── github-pr ──

const CW_PR_STATE = { open: ["● Open", "open"], draft: ["● Draft", "draft"], merged: ["✓ Merged", "merged"], closed: ["✗ Closed", "closed"] };

export function prAction(spec) {
  if ((spec.state || "open") !== "open") return null;
  if (spec.conflicts || spec.mergeStatus === "DIRTY") return "conflicts";
  const checks = Array.isArray(spec.checks) ? spec.checks : [];
  if (checks.some(c => c.status === "bad")) return "fix";
  if (spec.stale || spec.decision === "CHANGES_REQUESTED") return null;
  const running = spec.running || checks.some(c => c.status === "warn");
  if (spec.autoAllowed && (spec.autoMerge || spec.decision === "REVIEW_REQUIRED" || running)) return "auto";
  if (running || (spec.decision && spec.decision !== "APPROVED") || (spec.mergeStatus && spec.mergeStatus !== "CLEAN")) return null;
  return spec.mergeable === true && checks.length && checks.every(c => c.status === "ok") ? "merge" : null;
}

function prOrigin(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" && !u.username && !u.password) return u.origin;
  } catch {}
  return "";
}

function prLink(href, origin) {
  if (!/^https:\/\//i.test(href)) return;
  try {
    const url = new URL(href);
    if (url.username || url.password) return;
    if (origin === "https://github.com" && url.origin === "https://redirect.github.com") url.hostname = "github.com";
    if (url.origin === origin) return url.href;
  } catch {}
}

function prLabelMatches(label, href) {
  if (label === href) return true;
  try { return decodeURI(label) === decodeURI(href); } catch { return false; }
}

function prIdentity(spec) {
  return `${prOrigin(spec.url).slice(8)}/${String(spec.repo).toLowerCase()}#${spec.number}`;
}

const PR_CLEAN = {
  ...MD_CLEAN,
  ALLOWED_TAGS: "p div span h1 h2 h3 h4 h5 h6 strong b em i del s strike code pre ul ol li blockquote table thead tbody tfoot tr th td hr br a sub sup details summary img".split(" "),
  ALLOWED_ATTR: ["href", "open", "class", "start", "src", "alt"],
  ALLOW_ARIA_ATTR: false,
  ALLOW_DATA_ATTR: false,
};

const PR_IMAGE = /^\/s\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/img\/([0-9a-f]{32}\/[A-Za-z0-9_-]{8,8192})$/;

function loadPrImage(img, allowed) {
  const src = img.getAttribute("src");
  const fallback = () => img.replaceWith(img.alt);
  if (!src || (allowed instanceof RegExp && !allowed.test(src))) return fallback();
  img.setAttribute("loading", "lazy");
  img.addEventListener("error", fallback, { once: true });
  if (!img.closest("details:not([open])")) return;
  const slot = document.createElement("span");
  const folds = [];
  const show = () => {
    if (folds.some(fold => !fold.open)) return;
    for (const fold of folds) fold.removeEventListener("toggle", show);
    slot.replaceWith(img);
  };
  for (let fold = img.closest("details"); fold; fold = fold.parentElement?.closest("details")) {
    folds.push(fold);
    fold.addEventListener("toggle", show);
  }
  img.replaceWith(slot);
}

const PR_DROP = "script,style,button,input,textarea,select,iframe,video,audio,object,svg,math,source,track,embed";

function prDroppedOnly(node) {
  if (node.nodeType === 8 || node.matches?.(PR_DROP + ",img")) return true;
  const children = [...node.childNodes].filter(n => n.nodeType !== 3 || n.textContent.trim());
  return children.length > 0 && children.every(prDroppedOnly);
}

function preparePrHtml(root, origin, images) {
  const depths = new WeakMap();
  for (const n of root.querySelectorAll("*")) {
    const depth = (depths.get(n.parentElement) || 0) + 1;
    if (depth > 100) throw new RangeError();
    depths.set(n, depth);
  }
  for (const n of root.querySelectorAll(PR_DROP)) n.remove();
  for (const picture of root.querySelectorAll("picture")) picture.replaceWith(...picture.childNodes);
  for (const a of root.querySelectorAll("a")) {
    const href = a.getAttribute("href") || "";
    const checked = prLink(href, origin);
    if (checked) a.setAttribute("href", checked);
    else {
      const label = a.textContent.trim();
      if (href && !prLabelMatches(label, href) && (label || !a.querySelector("img"))) a.append(` (${href})`);
      a.replaceWith(...a.childNodes);
    }
  }
  const signed = new Map();
  for (const [key, path] of Object.entries(images || {})) {
    try { signed.set(new URL(key).href, path); } catch {}
  }
  const paths = new Set();
  for (const img of root.querySelectorAll("img")) {
    const src = (img.getAttribute("src") || "").trim();
    let path;
    try { path = signed.get(new URL(src).href); } catch {}
    const match = typeof path === "string" && PR_IMAGE.exec(path);
    if (!match || !/^https?:\/\//i.test(src)) {
      img.replaceWith(img.getAttribute("alt") || "");
      continue;
    }
    paths.add(path);
    paths.add(`/canvas-img/${match[1]}/${match[2]}`);
    img.setAttribute("src", path);
    img.removeAttribute("srcset");
  }
  return paths;
}

function cleanPrAttributes(root, origin, paths) {
  for (const n of root.querySelectorAll("*")) {
    for (const attr of n.getAttributeNames()) {
      if (n.localName === "img" && (attr === "alt" || (attr === "src" && paths.has(n.getAttribute(attr))))) continue;
      if (attr === "open" && n.localName === "details") continue;
      if (attr === "start" && n.localName === "ol") continue;
      if (attr === "class" && n.matches("pre > code") && /^language-[\w.+-]+$/.test(n.className)) continue;
      if (attr === "href" && n.localName === "a") {
        const checked = prLink(n.getAttribute(attr), origin);
        if (checked) {
          n.setAttribute(attr, checked);
          continue;
        }
      }
      n.removeAttribute(attr);
    }
  }
}

function prBody(text, origin, images, opts) {
  const source = cwText(text);
  try {
    const body = renderMarkdown(source, { prOrigin: origin, images, imgSrc: opts.imgSrc, onCopy: opts.onCopy });
    body.className = "pr-body";
    return body;
  } catch {
    return h("div", { class: "pr-body" }, h("pre", {}, source));
  }
}

const prReviews = new Map();

export function prReview(spec, previous) {
  const identity = prIdentity(spec);
  const terminal = ["merged", "closed"].includes(spec.state);
  if (previous?.identity === identity) {
    if (terminal && !previous.terminal) previous.collapsed = true;
    previous.terminal = terminal;
    return previous;
  }
  return {
    identity, terminal, collapsed: false, expanded: false, tab: "files", summary: cwText(spec.draft), open: null, draft: "",
    inline: (Array.isArray(spec.inlineComments) ? spec.inlineComments : []).map((c, i) => ({ id: c.id || `i${i}`, file: cwLine(c.file, 300), line: Number(c.line) || 0, body: cwText(c.body) })),
  };
}

function prIcon(name, tone = "dim", size = 18) {
  const paths = {
    pr: "M5 6.5v7M5 6.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm10 0V8a2.5 2.5 0 0 0-2.5-2.5H9.5M15 13.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM11.5 3 9 5.5 11.5 8",
    merged: "M5 6.5v7M5 6.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm10-2.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM5 6.5c0 4 4 6.5 8 6.5",
    person: "M10 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6M4 17a6 6 0 0 1 12 0",
    files: "M6 2.5h5.5l4 4v11H6zM11.5 2.5v4h4", conv: "M3.5 4h13v9.5H9L5.5 16.5v-3h-2z",
    ok: "M4 10.5l4 4 8-9", bad: "M5 5l10 10M15 5L5 15", warn: "M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM10 6v4l2.5 1.5",
    down: "M6 8l4 4 4-4", up: "M6 12l4-4 4 4", back: "M12 4 6 10l6 6", send: "M10 16V4M5 9l5-5 5 5",
  };
  return svg("svg", { width: size, height: size, class: `pr-${tone}`, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": true }, svg("path", { d: paths[name] }));
}

function cwGithubPr(spec, opts) {
  const destination = prPrompt(spec, {kind:'approve'});
  if (!destination || destination.length > WIDGET_PROMPT_MAX) opts = {...opts, onSend:undefined};
  const comments = Array.isArray(spec.comments) ? spec.comments : [];
  const checks = Array.isArray(spec.checks) ? spec.checks : [];
  const files = Array.isArray(spec.diff) ? spec.diff : [];
  const threads = Array.isArray(spec.threads) ? spec.threads : [];
  const history = Array.isArray(spec.reviews) ? spec.reviews : [];
  const origin = prOrigin(spec.url);
  const latest = history.find((r, i) => r.state === spec.decision && r.revision === spec.revision && history.findIndex(x => x.author === r.author) === i);
  const reviewer = latest?.author === "unknown" ? "" : cwLine(latest?.author, 80);
  const missing = field => !!spec.revision && spec[field] == null;
  const reviewText = spec.decision === "REVIEW_REQUIRED" ? (spec.requested ? `Waits for ${cwLine(spec.requested)}’s review` : "Waits for review")
    : spec.decision === "CHANGES_REQUESTED" ? (reviewer ? `${reviewer} asked for changes` : "Changes requested")
    : spec.decision === "APPROVED" ? (reviewer ? `${reviewer} approved` : "Approved") : missing("reviewCount") ? "Not loaded" : history.length ? `${cwLine(history[0].author, 80)} reviewed` : "";
  const key = opts.sectionId && JSON.stringify([opts.reviewScope, opts.sectionId, prIdentity(spec)]);
  const st = prReview(spec, key && prReviews.get(key));
  if (key) prReviews.set(key, st);
  const root = h("div", { class: "cw cw-gh cw-pr" });
  root.review = st;

  const ok = checks.filter((c) => c.status === "ok").length;
  const [stateLabel, stateCls] = Object.hasOwn(CW_PR_STATE, spec.state) ? CW_PR_STATE[spec.state] : CW_PR_STATE.open;
  const branches = spec.base || spec.head ? `${cwLine(spec.base, 160) || "?"} ← ${cwLine(spec.head, 160) || "?"}` : "";
  const metadata = h("div", { class: "cw-head" }, h("h3", { class: "cw-title" }, cwLine(spec.title, 300) || "(untitled)"),
    h("div", { class: "cw-branch cw-mono" }, branches, h("span", { class: "pr-ok" }, ` +${spec.additions || 0}`), h("span", { class: "pr-bad" }, ` −${spec.deletions || 0}`),
      stateCls !== "open" ? h("b", { class: `pr-${stateCls === "closed" ? "bad" : stateCls === "merged" ? "merged" : "dim"}` }, ` ${stateLabel.slice(2)}`) : null));
  metadata.hidden = true;
  const tabs = h("div", { class: "cw-tabs", role: "tablist" });
  const pane = h("div", { class: "cw-pane" });
  const pending = h("span", { class: "cw-pending" });
  const summary = h("textarea", { class: "cw-input cw-summary", rows: 2, placeholder: "Optional review summary or general comment…" });
  summary.value = st.summary;
  summary.addEventListener("input", () => (st.summary = summary.value));

  const checked = action => {
    const prompt = prPrompt(spec, action);
    const over = prompt.length - WIDGET_PROMPT_MAX;
    if (over <= 0) {
      status.classList.remove("show");
      return prompt;
    }
    closeMenu();
    if (action.kind === "comment" && !action.comments) pane.append(status);
    else toolbar.after(status);
    markSent(`Too long by ${over} character${over === 1 ? "" : "s"}`);
    return null;
  };
  const promptFor = kind => {
    if (st.tab !== "files" && st.inline.length) filesPane();
    return checked({ kind, summary: st.summary, comments: st.inline });
  };
  const age = at => {
    const m = Math.floor((Date.now() - Date.parse(at)) / 60000);
    if (!Number.isFinite(m)) return "";
    const days = Math.floor(m / 1440);
    return ` · ${m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${days} day${days === 1 ? "" : "s"} ago`}`;
  };
  const shown = (list, total, noun) => list.length < total ? [h("div", { class: "cw-hint" }, `${list.length} of ${total} ${noun} shown`)] : [];
  const submit = (label, cls, prompt, sent) => {
    const button = cwAction(label, cls, () => !st.sending && prompt(), opts, sent, busy => st.setSending(busy));
    if (st.sending) button.disabled = true;
    return button;
  };
  const convPane = () => {
    const body = text => prBody(text, origin, spec.images, opts);
    const out = [h("div", { class: "cw-card" }, h("div", { class: "cw-card-head" }, `@${cwLine(spec.author, 80) || "author"} opened this pull request${age(spec.createdAt)}${spec.edited ? " · edited" : ""}`), h("div", { class: "cw-card-body" }, body(spec.body || "No description"))), ...shown(history, spec.reviewCount, "reviews"), ...shown(threads, spec.threadCount, "threads"), ...shown(comments, spec.commentCount, "comments")];
    if (spec.decision === "REVIEW_REQUIRED") out.push(h("div", { class: "cw-check" }, reviewText));
    for (const r of history) out.push(h("div", { class: "cw-card" },
      h("div", { class: "cw-card-head" }, `${cwLine(r.author, 80)} ${{ APPROVED: "approved", CHANGES_REQUESTED: "asked for changes" }[r.state] || "reviewed"}${age(r.at)}`),
      r.body ? h("div", { class: "cw-card-body" }, body(r.body)) : null));
    threads.forEach((t, index) => {
      const act = (label, kind) => cwAction(label, kind === "ask" ? "cw-primary" : "", () => widgetPrompt("github-pr", spec, { kind, index }), opts, () => markSent("Sent thread request to pi"));
      out.push(h("div", { class: "cw-card pr-thread" }, h("div", { class: "cw-card-head" }, `${cwLine(t.author, 80)}${age(t.at)}`),
        h("div", { class: "cw-card-body" }, h("div", { class: "cw-mono pr-dim" }, `${cwLine(t.file, 300)}, line ${t.line ?? "?"}`),
          body(t.body), t.resolved ? h("b", { class: "pr-ok" }, "Resolved") : h("div", { class: "cw-btns" }, widgetPrompt('github-pr', spec, {kind:'resolve',index}) ? act("Resolve", "resolve") : null, act(`Ask ${chatName || "chat"}`, "ask")))));
    });
    for (const c of comments) {
      const author = cwLine(c.author, 80) || "someone";
      out.push(
        h(
          "div",
          { class: "cw-card" },
          h("div", { class: "cw-card-head" }, h("span", { class: "cw-card-author" }, c.avatarData ? cwAvatar(author, null, "cw-av-sm", c.avatarData) : null, h("b", {}, `@${author}`), ` commented${age(c.at)}`)),
          h("div", { class: "cw-card-body" }, body(c.body)),
          c.reactions?.length ? cwReactionRow(c.reactions, (item, on) => widgetPrompt("github-pr", spec, { kind: "reaction", emoji: item.e, on, author }), opts) : null,
        ),
      );
    }
    const comment = h("textarea", { class: "cw-input pr-comment", placeholder: "Comment", rows: 2 });
    comment.value = st.comment || "";
    comment.addEventListener("input", () => { st.comment = comment.value; });
    let submitted;
    const post = submit("Comment", "cw-primary pr-post", () => {
      submitted = comment.value;
      return submitted.trim() ? checked({ kind: "comment", summary: submitted }) : null;
    }, () => {
      st.sent = { comment: submitted };
      if (st.comment === submitted) st.comment = "";
      st.show();
    });
    out.push(comment, post);
    return out;
  };
  const checksPane = () =>
    checks.length
      ? shown(checks, spec.checkCount, "checks").concat(checks.map((c) => h("div", { class: "cw-check" }, h("span", { class: `cw-dot ${c.status === "ok" ? "ok" : c.status === "bad" ? "bad" : "warn"}` }), h("b", {}, cwLine(c.name, 140)), c.detail ? h("span", { class: "cw-dim" }, cwLine(c.detail, 160)) : null)))
      : [h("div", { class: "cw-empty" }, missing("checkCount") ? "Not loaded" : "No checks in this widget.")];
  const filesPane = () => {
    const wrap = h("div", { class: "cw-diffs" });
    const ctx = { opts, st, pane, origin, revision: spec.revision, redraw: draw, seen: new Set() };
    if (spec.conflicts) wrap.append(h("div", { class: "pr-conflict" }, h("b", { class: "pr-bad" }, "Merge conflicts"), h("p", {}, `Someone changed the same lines on ${cwLine(spec.base, 160) || "the base branch"}.`), cwAction(labels.conflicts, "cw-primary", () => promptFor("conflicts"), opts, () => markSent("Sent request to pi"))));
    if (!files.length) wrap.append(h("div", { class: "cw-empty" }, "No diff in this widget."));
    for (const [index, entry] of files.entries()) {
      wrap.append(...cwDiff(entry, { ...ctx, index }));
    }
    for (const c of [...st.inline, ...(st.open ? [st.open] : [])]) {
      c.earlier = !ctx.seen?.has(c);
      if (!c.earlier) continue;
      wrap.append(h("div", { class: "cw-stale" }, `${c.file}:${c.line} · Line no longer shown · written on an earlier version`, cwReviewThread(c === st.open ? [] : [c], c === st.open, c.file, c.line, ctx)));
    }
    const left = spec.changedFiles - files.length;
    if (left > 0) wrap.append(h("div", { class: "cw-omitted" }, `${left} file${left === 1 ? "" : "s"} left out. `, origin ? h("a", { href: spec.url, target: "_blank", rel: "noopener noreferrer" }, "View on GitHub") : null));
    return [wrap];
  };

  const tabBtn = (id, label) => {
    const b = h("button", { class: `cw-tab${st.tab === id ? " active" : ""}`, type: "button", role: "tab", "aria-selected": String(st.tab === id), "data-tab": id }, label);
    b.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      st.tab = id;
      draw();
    });
    return b;
  };
  function draw() {
    metadata.hidden = false;
    tabs.replaceChildren(tabBtn("files", "Files"), tabBtn("checks", "Checks"), tabBtn("conv", "Conversation"));
    pane.replaceChildren(...(st.tab === "conv" ? convPane() : st.tab === "checks" ? checksPane() : filesPane()));
    showCount();
  }
  function showCount() {
    const n = st.inline.length;
    pending.textContent = n ? `${n} inline comment${n === 1 ? "" : "s"} queued` : "";
    reviewButton.replaceChildren(n ? `Review ${n}` : "Review", prIcon("down", "current", 15));
    send.hidden = !n;
    send.textContent = `Send ${n} to ${chatName || "chat"}`;
  }

  const status = h("div", { class: "cw-sent-bar", role: "status" });
  const markSent = (note) => {
    status.textContent = note;
    status.classList.add("show");
    if (!root.contains(status)) root.append(status);
  };
  const chatName = cwLine(spec.chatName, 60);
  const receipt = h("div", { class: "cw-sent-bar", role: "status" });
  function showSent() {
    const sent = st.sent;
    if (!sent) return;
    const n = sent.inline?.length;
    const restore = h("button", { type: "button", class: "cw-btn" }, "Bring Back");
    restore.addEventListener("click", () => {
      if (st.sent !== sent) return;
      st.sent = null;
      receipt.replaceChildren();
      receipt.classList.remove("show");
      const prepend = (a, b) => [a, b].filter(Boolean).join("\n");
      if (sent.comment) {
        st.comment = prepend(sent.comment, st.comment);
        st.tab = "conv";
      } else {
        st.inline.unshift(...sent.inline);
        summary.value = st.summary = prepend(sent.summary, st.summary);
        choose(st.verdict ?? sent.verdict);
      }
      draw();
    });
    receipt.replaceChildren(`Sent ${n ? `${n} note${n === 1 ? "" : "s"} ` : ""}to ${chatName || "chat"} `, restore);
    receipt.classList.add("show");
  }
  const review = (label, cls, kind) => {
    let submitted;
    return submit(label, cls, () => {
      if (["comment", "changes"].includes(kind) && !st.summary.trim()) {
        summary.focus({ preventScroll: true });
        return null;
      }
      const prompt = promptFor(kind);
      submitted = { inline: st.inline.map(c => ({ ...c })), summary: st.summary, verdict: st.verdict };
      return prompt;
    }, () => {
      st.sent = submitted;
      if (st.summary === submitted.summary) {
        st.summary = "";
        if (st.verdict === submitted.verdict) st.verdict = null;
      }
      st.inline = st.inline.filter(c => !submitted.inline.some(s => s.id === c.id && s.body === c.body));
      closeMenu();
      st.show();
    });
  };
  // A refresh during Undo draws the PR anew: what was sent leaves the copy on screen, not the old one.
  st.show = () => {
    if (summary.value !== st.summary) summary.value = st.summary;
    choose(st.verdict);
    showSent();
    const active = document.activeElement;
    if (!pane.contains(active) || active.tagName !== "TEXTAREA") return draw();
    showCount();
    if (active.classList.contains("pr-comment")) {
      if (active.value !== st.comment) active.value = st.comment || "";
    } else {
      active.addEventListener("blur", event => {
        if (pane.contains(active) && !pane.contains(event.relatedTarget)) draw();
      }, { once: true });
    }
  };
  const reviews = [
    review("✓ Approve", "cw-approve", "approve"),
    review("✕ Request changes", "cw-changes", "changes"),
    review("Comment", "", "comment"),
  ];
  const send = review("", "cw-send-review", "send");
  st.setSending = busy => {
    st.sending = busy;
    for (const button of [...reviews, send, ...pane.querySelectorAll('.pr-post')]) button.disabled = busy || !cwSendable(opts);
  };
  const candidate = prAction(spec);
  const request = candidate && prPrompt(spec, {kind:candidate});
  const action = request && request.length <= WIDGET_PROMPT_MAX ? candidate : null;
  const confirm = h("div", { class: "cw-merge-question" });
  const merge = label => {
    const button = h("button", { class: "cw-btn cw-merge", type: "button" }, label);
    button.disabled = !cwSendable(opts);
    button.addEventListener("click", () => {
      const cancel = h("button", { type: "button" }, "Cancel");
      cancel.addEventListener("click", () => confirm.replaceChildren());
      const submit = cwAction("Confirm Merge", "cw-approve", () => promptFor("merge"), opts, () => {
        confirm.replaceChildren();
        markSent("Sent squash-merge request to pi");
      });
      confirm.replaceChildren(h("div", {}, request), h("div", { class: "cw-btns" }, submit, cancel));
      closeMenu();
      if (st.expanded) toolbar.after(confirm);
      else button.after(confirm);
    });
    return button;
  };
  const number = `#${spec.number ?? "?"}`;
  const title = cwLine(spec.title, 300) || "(untitled)";
  const reviewButton = h("button", { type: "button", class: "pr-review", "aria-expanded": "false" });
  reviewButton.disabled = !cwSendable(opts);
  const back = h("button", { type: "button", class: "pr-back", "aria-label": "Back" }, prIcon("back", "current"));
  const toolbar = h("div", { class: "pr-toolbar" }, back, h("b", {}, number), reviewButton);
  const cancel = h("button", { type: "button" }, "Cancel");
  const form = h("div", { class: "pr-form" }, summary, h("div", { class: "cw-btns" }, cancel, ...reviews));
  const verdicts = ["Approve", "Request Changes", "Comment"];
  function choose(i) {
    st.verdict = i;
    form.hidden = i == null;
    reviews.forEach((b, index) => { b.hidden = index !== i; });
    summary.placeholder = i === 0 ? "Optional review summary" : verdicts[i] || "Review summary";
    summary.required = i != null && i !== 0;
  }
  choose(st.verdict);
  cancel.addEventListener("click", () => choose(null));
  const menu = h("div", { class: "pr-menu" }, send, ...verdicts.map((label, i) => {
    const b = h("button", { type: "button", disabled: !cwSendable(opts) }, label);
    b.addEventListener("click", () => { closeMenu(); choose(i); summary.focus({ preventScroll: true }); });
    return b;
  }), action === "merge" ? merge("Merge") : null, ...cwSpecActions(spec, opts),
  origin ? h("a", { href: spec.url, target: "_blank", rel: "noopener noreferrer" }, "Open on GitHub") : null);
  function outside(e) {
    if (!menu.contains(e.target) && !reviewButton.contains(e.target)) closeMenu();
  }
  function closeMenu() {
    root.ownerDocument.removeEventListener("click", outside, true);
    menu.hidden = true;
    reviewButton.setAttribute("aria-expanded", "false");
  }
  closeMenu();
  reviewButton.addEventListener("click", () => {
    if (!menu.hidden) return closeMenu();
    confirm.replaceChildren();
    menu.hidden = false;
    menu.scrollTop = 0;
    root.ownerDocument.addEventListener("click", outside, true);
    reviewButton.setAttribute("aria-expanded", "true");
  });
  root.addEventListener("keydown", e => {
    if (e.key !== "Escape" || menu.hidden) return;
    e.stopPropagation();
    closeMenu();
    reviewButton.focus({ preventScroll: true });
  });
  const details = h("div", { class: "cw-pr-details" }, toolbar, receipt, menu, form, pending, metadata, tabs, pane);
  showSent();
  const count = spec.changedFiles ?? files.length;
  const failed = spec.failedCount ?? checks.filter(c => c.status === "bad").length;
  const totalChecks = spec.checkCount ?? checks.length;
  const checkTone = failed ? "bad" : spec.running || ok < checks.length ? "warn" : checks.length ? "ok" : "dim";
  const tone = ({ draft: "dim", closed: "dim", merged: "merged" })[stateCls] || (spec.conflicts || failed || spec.decision === "CHANGES_REQUESTED" ? "bad" : action === "merge" ? "ok" : "warn");
  const checkText = missing("checkCount") ? "Not loaded" : !totalChecks ? "No checks" : failed ? `${failed} of ${totalChecks} checks failed` : spec.runningCount ? `${spec.runningCount} of ${totalChecks} checks running` : ok === checks.length ? `All ${totalChecks} checks passed` : `Checks run, ${ok} of ${totalChecks} done`;
  const toggle = h("button", { class: "cw-toggle", type: "button", "aria-label": `${number} ${title}, ${stateCls}, ${checkText}` });
  const repo = h("div", { class: "pr-repo" }, cwLine(spec.repo, 140), branches ? h("span", { class: "cw-mono" }, ` · ${branches}`) : null, stateCls === "open" ? null : h("b", { class: `pr-${tone}` }, ` · ${stateLabel.slice(2)}`));
  if (stateCls === "open" && !action && !reviewText && !spec.running && ok === checks.length && spec.mergeable === false) {
    const reason = new Map([["BEHIND", "Behind base"], ["BLOCKED", "Blocked by rules"], ["UNKNOWN", "Mergeability unknown"]]);
    repo.append(h("div", { class: "pr-warn" }, reason.get(spec.mergeStatus) || "Not ready to merge"));
  }
  const row = (tab, icon, ...label) => {
    const b = h("button", { class: "pr-row", type: "button", "data-open": tab }, icon, h("span", {}, ...label), h("span", { class: "pr-dim", "aria-hidden": true }, "›"));
    b.addEventListener("click", () => {
      const keyboard = b.matches(":focus-visible");
      opts.onExpand?.();
      st.expanded = true;
      st.tab = tab;
      confirm.replaceChildren();
      draw();
      expand();
      if (keyboard) back.focus({ preventScroll: true });
    });
    return b;
  };
  const unresolved = threads.filter(t => !t.resolved);
  const last = [...threads, ...comments.slice().reverse()].sort((a,b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))[0];
  const nThreads = spec.threadCount ?? threads.length;
  const nComments = spec.commentCount ?? comments.length;
  const total = nThreads + nComments;
  const counts = [total ? `${total} comment${total === 1 ? '' : 's'}` : 'No comments'];
  if (total && unresolved.length === total) counts[0] = `${total} open comment${total === 1 ? '' : 's'}`;
  else if (unresolved.length) counts.push(`${unresolved.length} open${threads.length < nThreads ? ' shown' : ''}`);
  else if (!nComments && nThreads && nThreads === threads.length) counts.push('resolved');
  if (threads.length < nThreads) counts.push(`${threads.length} of ${nThreads} threads shown`);
  if (comments.length < nComments) counts.push(`${comments.length} of ${nComments} comments shown`);
  const commentText = missing('threadCount') || missing('commentCount') ? 'Not loaded' : counts.join(', ');
  const labels = {
    fix: chatName ? `Ask ${chatName} to fix it` : "Fix the failed checks",
    conflicts: chatName ? `Ask ${chatName} to resolve them` : "Resolve the conflicts",
    auto: spec.autoMerge ? "Merges when ready · tap to cancel" : "Merge when ready",
  };
  const main = action === "merge" ? merge("Merge") : action ? cwAction(labels[action], action === "auto" ? "cw-merge" : "", () => promptFor(action), opts, () => markSent("Sent request to pi")) : null;
  if (main) {
    main.classList.add("pr-row", "pr-main");
    main.prepend(prIcon(action === "merge" ? "merged" : action === "auto" ? "warn" : "send", "current"));
  }
  const rows = h("div", { class: "pr-rows" }, repo,
    spec.conflicts ? row("files", prIcon("bad", "bad"), h("b", { class: "pr-bad" }, "Merge conflicts")) : null,
    row("files", prIcon("files"), `${count} file${count === 1 ? "" : "s"} `, h("span", { class: "pr-ok" }, `+${spec.additions || 0}`), h("span", { class: "pr-bad" }, ` −${spec.deletions || 0}`), spec.commits != null ? h("span", { class: "pr-dim" }, ` · ${spec.commits} commit${spec.commits === 1 ? "" : "s"}`) : null),
    row("checks", prIcon(checkTone === "dim" ? "warn" : checkTone, checkTone), checkText),
    reviewText ? row("conv", prIcon("person", spec.decision === "APPROVED" ? "ok" : spec.decision === "CHANGES_REQUESTED" ? "bad" : "dim"), reviewText) : null,
    row("conv", prIcon("conv"), commentText, last ? h("span", { class: "pr-dim" }, ` · ${cwLine(last.author, 80)}: ${cwLine(last.body, 180)}`) : null), main);
  const compact = h("div", { class: "cw-pr-compact" }, toggle, rows);
  function expand() {
    details.hidden = !st.expanded;
    compact.hidden = st.expanded;
    rows.hidden = st.collapsed;
    toggle.setAttribute("aria-expanded", String(!st.collapsed));
    toggle.replaceChildren(prIcon(stateCls === "merged" ? "merged" : "pr", tone, st.collapsed ? 18 : 20),
      h("span", {}, h("span", { class: "pr-dim" }, number), ` ${title}`),
      ...(st.collapsed && !st.terminal && checks.length ? [prIcon(checkTone, checkTone)] : []), prIcon(st.collapsed ? "down" : "up"));
  }
  toggle.addEventListener("click", () => { st.collapsed = !st.collapsed; confirm.replaceChildren(); expand(); });
  back.addEventListener("click", () => { st.expanded = false; closeMenu(); confirm.replaceChildren(); expand(); toggle.focus({ preventScroll: true }); });
  if (spec.stale) root.append(h("div", { class: "cw-hint pr-warn" }, `Not refreshed since ${new Date(spec.stale).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`));
  root.append(compact, details, status);
  expand();
  draw();
  return root;
}

// ── github-issue ──
// An issue's header with toggleable labels, the comment thread, and a composer
// with Post comment, Comment & Close (or Reopen) and a fix request.

function cwGithubIssue(spec, opts) {
  const messages = Array.isArray(spec.messages) ? spec.messages : [];
  const labels = (Array.isArray(spec.labels) ? spec.labels : []).map((l) => ({ ...l, on: l?.on !== false }));
  const st = { open: spec.state !== "closed" };
  const root = h("div", { class: "cw cw-gh cw-issue" });
  const stateEl = h("span", { class: `cw-pill cw-state ${st.open ? "open" : "closed"}` }, st.open ? "● Open" : "✓ Closed");

  const labelPills = labels.map((l) => {
    const face = () => `${l.on ? "✓" : "+"} ${cwLine(l.name, 60)}`;
    const tint = cwHex(l.color) || cwTone(l.color);
    const pill = cwPillAction(face(), `cw-pill cw-label${l.on ? "" : " off"}${tint ? " toned" : ""}`, () => widgetPrompt("github-issue", spec, { kind: "label", label: l.name, on: !l.on }), opts, () => {
      l.on = !l.on;
      pill.textContent = face();
      pill.classList.toggle("off", !l.on);
    });
    if (tint) pill.setAttribute("style", `--cw-label:${tint}`);
    return pill;
  });

  root.append(
    h(
      "div",
      { class: "cw-head" },
      h("div", { class: "cw-repo-row" }, h("span", { class: "cw-mono" }, `GitHub Issue · ${cwLine(spec.repo, 140) || "repository"}`), spec.assignees?.length ? h("span", {}, `Assigned: ${spec.assignees.map((a) => `@${cwLine(a, 80)}`).join(", ")}`) : null),
      h("div", { class: "cw-title-row" }, h("h3", { class: "cw-title" }, cwLine(spec.title, 300) || "(untitled)"), spec.number != null ? h("span", { class: "cw-num" }, `#${spec.number}`) : null),
      h("div", { class: "cw-pill-row" }, stateEl, ...labelPills),
    ),
  );

  const thread = h("div", { class: "cw-thread-list" });
  if (!messages.length) thread.append(h("div", { class: "cw-empty" }, "No comments yet."));
  for (const m of messages) {
    const author = cwLine(m.author, 80) || "someone";
    thread.append(
      h(
        "div",
        { class: "cw-card" },
        h("div", { class: "cw-card-head" }, h("span", { class: "cw-card-author" }, m.avatarData ? cwAvatar(author, null, "cw-av-sm", m.avatarData) : null, h("b", {}, `@${author}`), m.at ? h("span", {}, ` · ${cwLine(m.at, 60)}`) : null), m.role ? h("span", { class: "cw-dim" }, cwLine(m.role, 40)) : null),
        h("div", { class: "cw-card-body cw-pre" }, cwRich(m.body)),
        m.reactions?.length ? cwReactionRow(m.reactions, (item, on) => widgetPrompt("github-issue", spec, { kind: "reaction", emoji: item.e, on, author }), opts) : null,
      ),
    );
  }

  const appendSent = (text) => {
    if (thread.querySelector(".cw-empty")) thread.replaceChildren();
    thread.append(
      h(
        "div",
        { class: "cw-card cw-sent" },
        h("div", { class: "cw-card-head" }, h("b", {}, "You"), h("span", { class: "cw-badge cw-sent-badge" }, "Sent to pi")),
        h("div", { class: "cw-card-body cw-pre" }, cwRich(text)),
      ),
    );
  };
  const composer = cwComposer(opts, {
    placeholder: `Reply to issue${spec.number != null ? ` #${spec.number}` : ""}…`,
    label: "Post comment",
    cls: "cw-primary",
    fill: cwText(spec.draft),
    send: (text) => widgetPrompt("github-issue", spec, { kind: "comment", text }),
    draft: () => widgetPrompt("github-issue", spec, { kind: "draft" }),
    onSent: appendSent,
    extras: cwAction("Ask pi to draft fix", "", () => widgetPrompt("github-issue", spec, { kind: "fix" }), opts),
  });
  const stateBtn = cwAction("", "cw-close", () => composer.ta.disabled ? null : widgetPrompt("github-issue", spec, { kind: st.open ? "close" : "reopen", text: composer.ta.value.trim() }), opts, () => {
    const text = composer.ta.value.trim();
    if (text) {
      appendSent(text);
      composer.ta.value = "";
      composer.refresh();
    }
    st.open = !st.open;
    stateEl.textContent = st.open ? "● Open" : "✓ Closed";
    stateEl.className = `cw-pill cw-state ${st.open ? "open" : "closed"}`;
    stateBtn.textContent = st.open ? "Comment & Close" : "Comment & Reopen";
  }, (busy) => {
    composer.ta.disabled = busy;
    composer.refresh();
  });
  stateBtn.textContent = st.open ? "Comment & Close" : "Comment & Reopen";
  composer.btns.append(stateBtn);

  root.append(thread, composer.el);
  const more = cwSpecActions(spec, opts);
  if (more.length) root.append(h("div", { class: "cw-actions" }, h("div", { class: "cw-btns" }, ...more)));
  return root;
}

// ── slack-thread ──
// Slack's aubergine header, square avatars, @mentions, reactions (+ check), quick
// replies and a reply box with the broadcast checkbox.

const CW_SLACK_ID = /^[CGD][A-Z0-9]{6,}$/;
const CW_SLACK_TS = /^\d{10}(?:\.\d{1,6})?$/;
const CW_SLACK_USER = /^[UWBA][A-Z0-9]{7,15}$/;
const CW_SLACK_QUOTE = /^\s{0,3}(?:>|&gt;)\s?/;
const CW_SLACK_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const CW_SLACK_FENCE = /^\s{0,3}```(.*)$/;
const CW_SLACK_FENCE_END = /```\s*$/;
// Stops before a &lt;/&gt; entity so an escaped angle bracket around a URL ("&lt;https://x&gt;")
// never bleeds into the href.
const CW_SLACK_BARE_URL = /\bhttps?:\/\/(?:(?!&(?:lt|gt);)[^\s<>`|])+/gi;
const cwSlackImage = (src, kb) => typeof src === "string" && src.length <= kb * 1024 && CW_AVATAR_DATA.test(src);

function cwSlackEmoji(token, emoji) {
  const name = /^:([a-z0-9_+'-]{1,100}):$/.exec(token)?.[1];
  const src = name && emoji && Object.hasOwn(emoji, name) && emoji[name];
  return cwSlackImage(src, 48) ? h("img", { class: "cw-emoji", src, alt: token, title: token }) : null;
}

function cwSlackUrl(raw) {
  let open = 0, balancedEnd = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "(") open++;
    if (raw[i] === ")" && open) {
      open--;
      balancedEnd = i + 1;
    }
  }
  let end = raw.length;
  while (end > balancedEnd && /[.,;:!?)\]}'"]/.test(raw[end - 1])) end--;
  return raw.slice(0, end);
}

function cwSlackTheme(root, theme) {
  const bar = cwHex(theme?.bar);
  if (!theme) return;
  const text = cwHex(theme.barText) || "#ffffff";
  const luminance = (hex) => {
    const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
      const c = parseInt(pair, 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (x, y) => {
    const a = luminance(x), b = luminance(y);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  if (bar && contrast(bar, text) >= 3) {
    root.style.setProperty("--cw-slack-bar", bar);
    root.style.setProperty("--cw-slack-bar-text", text);
  }
  // An inline --cw-accent beats the dark-mode CSS default no matter which scheme is active, so a
  // theme's accent is only set when it reads against both the light and dark --cw-bg.
  const accent = cwHex(theme.accent);
  if (accent && contrast(accent, "#ffffff") >= 3 && contrast(accent, "#1a1d21") >= 3) root.style.setProperty("--cw-accent", accent);
}

function cwSlackName(spec) {
  const raw = (cwLine(spec?.channelName, 80) || cwLine(spec?.channel, 80) || "channel").replace(/^#/, "");
  return CW_SLACK_ID.test(raw) && raw.startsWith("D") ? "Direct message" : raw;
}

// A DM, or a group DM: Slack names those after their members ("Ana, Ben") or mpdm-ana--ben-1,
// and a group DM's id can start with C or G like a channel's, so the name decides.
const cwSlackDm = (spec) => {
  const id = cwLine(spec?.channel, 80).replace(/^#/, "");
  if (CW_SLACK_ID.test(id) && id.startsWith("D")) return true;
  const name = cwSlackName(spec);
  return name === "Direct message" || /^mpdm-/.test(name) || name.includes(", ");
};

const cwSlackChan = (spec) => {
  const name = cwSlackName(spec);
  return cwSlackDm(spec) ? name : `#${name}`;
};

// Only the direct fields are bound to the send. channelName is free text.
const cwSlackDestination = (direct) => {
  const bare = cwLine(direct.channel, 80).replace(/^#/, "");
  const channel = CW_SLACK_ID.test(bare) ? bare : `#${bare}`;
  const scope = direct.thread ? `thread ${cwLine(direct.thread, 40)}` : "channel";
  return `Sends to ${cwLine(direct.workspace, 80)} ${channel} (${scope})`;
};

const cwSlackPlain = (s) => String(s ?? "").replace(/&(amp|lt|gt);/g, (_, k) => (k === "amp" ? "&" : k === "lt" ? "<" : ">"));

const CW_SLACK_CLOCK = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const CW_SLACK_WDAY = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const CW_SLACK_MONTH = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const CW_SLACK_STAMP = new Intl.DateTimeFormat("en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });

function cwSlackDate(value) {
  const raw = cwLine(value, 80);
  if (!raw) return null;
  const at =
    CW_SLACK_TS.test(raw) ? new Date(Number(raw.slice(0, 10)) * 1000)
    : CW_ISO_DATE.test(raw) ? new Date(cwIsoish(raw))
    : CW_SLACK_DATE_ONLY.test(raw) ? new Date(Number(raw.slice(0, 4)), Number(raw.slice(5, 7)) - 1, Number(raw.slice(8, 10)))
    : null;
  return !at || Number.isNaN(at.getTime()) ? null : at;
}

export function cwSlackWhen(value, now = new Date()) {
  const at = cwSlackDate(value);
  if (!at) return null;
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(at)) / 86400000);
  const clock = CW_SLACK_CLOCK.format(at);
  const text = days === 0 ? clock : days > 0 && days < 7 ? `${CW_SLACK_WDAY.format(at)} ${clock}` : `${CW_SLACK_MONTH.format(at)}, ${clock}`;
  return { text, at, title: CW_SLACK_STAMP.format(at) };
}

function cwSlackStamp(m, now) {
  const when = cwSlackWhen(m?.ts, now) ?? cwSlackWhen(m?.at, now);
  if (when) return h("time", { class: "cw-time", datetime: when.at.toISOString(), title: when.title }, when.text);
  const raw = cwLine(m?.at, 60) || cwLine(m?.ts, 40);
  return raw ? h("span", { class: "cw-time" }, raw) : null;
}

export function cwSlackEntity(body, ctx) {
  const bar = body.indexOf("|");
  const left = (bar < 0 ? body : body.slice(0, bar)).trim();
  const label = bar < 0 ? "" : cwSlackPlain(body.slice(bar + 1)).trim();
  if (/^(?:https?:\/\/\S+|mailto:\S+)$/i.test(left)) {
    const href = cwSlackPlain(left).slice(0, 2000);
    if (!/^(?:https?:\/\/\S+|mailto:\S+)$/i.test(href)) return null;
    // Slack labels are words, not the mail card's host-like lines: only a label that names
    // a host goes through the mail link check (and its 80-char cut); any other stays whole.
    const shown = !label ? cwMailLabelText(href, href) : cwMailUrlish(label) ? cwMailLabelText(label, href) : label;
    return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, shown);
  }
  if (left[0] === "@" && CW_SLACK_USER.test(left.slice(1))) return h("span", { class: "cw-mention" }, `@${label || cwLine(ctx.users?.[left.slice(1)], 80) || left.slice(1)}`);
  if (left[0] === "#" && CW_SLACK_ID.test(left.slice(1))) {
    const id = left.slice(1);
    const name = label || (id === ctx.channelId ? ctx.channelName : "") || id;
    return h("span", { class: "cw-channel" }, `#${name}`);
  }
  if (/^!(?:here|channel|everyone)$/.test(left)) return h("span", { class: "cw-mention" }, `@${left.slice(1)}`);
  if (/^!subteam\^[A-Z0-9]{1,20}$/.test(left)) return h("span", { class: "cw-mention" }, label ? (label.startsWith("@") ? label : `@${label}`) : "@group");
  if (left.startsWith("!") && label) return h("span", {}, label);
  return null;
}

function cwSlackRun(str) {
  return mentionTokens(cwSlackPlain(str)).map((t) =>
    t.t === "mention" ? h("span", { class: "cw-mention" }, t.v)
    : t.t === "code" ? h("code", {}, t.v)
    : t.t === "b" ? h("b", {}, t.v)
    : t.t === "a" ? h("a", { href: t.href, target: "_blank", rel: "noopener noreferrer" }, t.v)
    : t.v,
  );
}

function cwSlackInline(src, ctx, depth = 0) {
  const s = cwText(src);
  const out = [];
  // A match over 2000 chars is left as plain text rather than linked to a truncated, broken href.
  const urls = new Map([...s.matchAll(CW_SLACK_BARE_URL)].map(u => [u.index, cwSlackUrl(u[0])]).filter(([, u]) => u.length <= 2000));
  const loose = (c) => !/[A-Za-z0-9]/.test(c ?? "");
  let plain = "";
  const flush = () => {
    if (!plain) return;
    out.push(...cwSlackRun(plain));
    plain = "";
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const url = urls.get(i);
    const token = ch === ":" && ctx.emoji && /^:[a-z0-9_+'-]{1,100}:/.exec(s.slice(i, i + 102))?.[0];
    const media = url ? cwSlackEntity(url, ctx) : token && cwSlackEmoji(token, ctx.emoji);
    if (media) {
      flush();
      out.push(media);
      i += (url || token).length;
      continue;
    }
    const mark = depth < 3 && (ch === "*" || ch === "_" || ch === "~") && loose(s[i - 1]);
    if (ch === "`" || ch === "<" || mark) {
      const rest = s.slice(i, i + 2100);
      let m;
      if (ch === "`" && (m = /^`([^`\n]+)`/.exec(rest))) {
        flush();
        out.push(h("code", {}, cwSlackPlain(m[1])));
        i += m[0].length;
        continue;
      }
      if (ch === "<" && (m = /^<([^<>\n]{0,2000})>/.exec(rest))) {
        const entity = cwSlackEntity(m[1], ctx);
        // A null entity falls through: only the "<" is consumed here, so the rest of the match
        // (marks, emoji, urls) is re-parsed as ordinary text instead of swallowed verbatim.
        if (entity) {
          flush();
          out.push(entity);
          i += m[0].length;
          continue;
        }
      }
      if (mark && ch === "*" && (m = /^\*\*([^\n]+?)\*\*/.exec(rest) || /^\*([^\s*](?:[^*\n]*[^\s*])?)\*/.exec(rest)) && loose(s[i + m[0].length])) {
        flush();
        out.push(h("b", {}, ...cwSlackInline(m[1], ctx, depth + 1)));
        i += m[0].length;
        continue;
      }
      if (mark && ch === "_" && (m = /^_([^\s_](?:[^_\n]*[^\s_])?)_/.exec(rest)) && loose(s[i + m[0].length])) {
        flush();
        out.push(h("i", {}, ...cwSlackInline(m[1], ctx, depth + 1)));
        i += m[0].length;
        continue;
      }
      if (mark && ch === "~" && (m = /^~([^\s~](?:[^~\n]*[^\s~])?)~/.exec(rest)) && loose(s[i + m[0].length])) {
        flush();
        out.push(h("s", {}, ...cwSlackInline(m[1], ctx, depth + 1)));
        i += m[0].length;
        continue;
      }
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

function cwSlackBlocks(text, ctx) {
  const lines = cwText(text).split("\n");
  const out = [];
  let run = [];
  const flushRun = () => {
    if (!run.length) return;
    const kids = [];
    run.forEach((l, k) => {
      if (k) kids.push("\n");
      kids.push(...cwSlackInline(l, ctx));
    });
    out.push(h("div", { class: "cw-slack-para" }, ...kids));
    run = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = CW_SLACK_FENCE.exec(lines[i]);
    if (fence) {
      const rest = fence[1];
      const inlineEnd = CW_SLACK_FENCE_END.exec(rest);
      const code = [];
      let j = i;
      if (inlineEnd) code.push(rest.slice(0, inlineEnd.index));
      else {
        if (rest) code.push(rest);
        for (j = i + 1; j < lines.length; j++) {
          const end = CW_SLACK_FENCE_END.exec(lines[j]);
          if (!end) {
            code.push(lines[j]);
            continue;
          }
          if (end.index) code.push(lines[j].slice(0, end.index));
          break;
        }
        if (j >= lines.length) {
          run.push(lines[i]);
          continue;
        }
      }
      flushRun();
      out.push(h("pre", { class: "cw-slack-pre" }, h("code", {}, cwSlackPlain(code.join("\n")))));
      i = j;
      continue;
    }
    if (CW_SLACK_QUOTE.test(lines[i])) {
      flushRun();
      const quote = [];
      while (i < lines.length && CW_SLACK_QUOTE.test(lines[i])) quote.push(lines[i++].replace(CW_SLACK_QUOTE, ""));
      i -= 1;
      out.push(h("div", { class: "cw-slack-quote" }, ...quote.map((q) => h("div", { class: "cw-slack-qline" }, ...cwSlackInline(q, ctx)))));
      continue;
    }
    run.push(lines[i]);
  }
  flushRun();
  if (out.length === 1 && out[0].classList.contains("cw-slack-para") && cwSlackJumbo(out[0])) out[0].classList.add("cw-jumbo");
  return out;
}

// A message is jumbo when it is only emoji (custom :tokens: as <img>, or native pictographs as
// plain text) and whitespace, at most 3 of them in all — "<one native emoji> :party:" counts as 2, not as 1 node.
const CW_SLACK_EMOJI_SEQUENCE = (() => {
  try { return new RegExp("\\p{RGI_Emoji}", "gv"); }
  catch { return /\p{Extended_Pictographic}/gu; }
})();
function cwSlackJumbo(para) {
  const nodes = [...para.childNodes].filter(n => n.nodeType !== 3 || n.textContent.trim());
  if (!nodes.length) return false;
  let count = 0;
  for (const n of nodes) {
    if (n.nodeType === 3) {
      if (n.textContent.replace(CW_SLACK_EMOJI_SEQUENCE, () => { count++; return ""; }).trim()) return false;
    } else if (n.classList?.contains("cw-emoji")) {
      count += 1;
    } else {
      return false;
    }
  }
  return count > 0 && count <= 3;
}

function cwAddReaction(prompt, opts) {
  if (!cwSendable(opts)) return null;
  const btn = cwPillAction("", "cw-rx-add", prompt, opts);
  btn.setAttribute("title", "Add reaction");
  btn.setAttribute("aria-label", "Add reaction");
  btn.replaceChildren(
    svg(
      "svg",
      { viewBox: "0 0 20 20", width: "15", height: "15", "aria-hidden": "true", focusable: "false" },
      svg("circle", { cx: "9", cy: "11", r: "6.2", fill: "none", stroke: "currentColor", "stroke-width": "1.5" }),
      svg("circle", { cx: "6.9", cy: "9.6", r: "0.95", fill: "currentColor" }),
      svg("circle", { cx: "11.1", cy: "9.6", r: "0.95", fill: "currentColor" }),
      svg("path", { d: "M6.4 12.9a3.1 3.1 0 0 0 5.2 0", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" }),
      svg("path", { d: "M16.2 2.4v4.4M14 4.6h4.4", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" }),
    ),
  );
  return btn;
}

function cwSlack(spec, opts) {
  const messages = Array.isArray(spec.messages) ? spec.messages : [];
  const root = h("div", { class: "cw cw-slack" });
  cwSlackTheme(root, spec.theme);
  const chan = cwSlackChan(spec);
  const ws = cwLine(spec.workspace, 80) || "Slack";
  const now = opts?.now instanceof Date ? opts.now : new Date();
  const replyDirect = cwReplyDirect(spec);
  const ctx = {
    users: spec.users && typeof spec.users === "object" ? spec.users : {},
    channelId: CW_SLACK_ID.test(cwLine(spec.channel, 80)) ? cwLine(spec.channel, 80) : "",
    channelName: cwSlackName(spec),
    emoji: spec.emoji,
  };
  // Only a thread ts makes it a thread: several messages without one are a run of top-level
  // posts, drawn in order with no "N replies" and a composer that posts to the conversation.
  // A lone channel message's ts is a thread to start, but not a DM's, and not when a direct send
  // says where it goes: that send posts at top level unless it names a thread.
  const lone = messages.length === 1 && !replyDirect && !cwSlackDm(spec) ? cwLine(messages[0]?.ts, 40) : "";
  const inThread = Boolean(replyDirect ? replyDirect.thread : cwLine(spec.threadTs, 40) || lone);
  const threaded = inThread && messages.length > 1;

  const countEl = h("span", { class: "cw-top-meta" });
  const renderCount = (count) => {
    const replies = Math.max(0, count - 1);
    countEl.textContent = inThread && count > 1 ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "";
  };
  renderCount(messages.length);

  const menuPanel = h("div", { class: "cw-menu-panel", hidden: true });
  const closeMenu = () => {
    menuPanel.hidden = true;
    menuBtn.setAttribute("aria-expanded", "false");
    for (const b of menuPanel.querySelectorAll(".cw-armed")) b.classList.remove("cw-armed");
    for (const b of menuPanel.querySelectorAll(".cw-confirm")) b.remove();
  };
  const menuBtn = h(
    "button",
    { class: "cw-menu-btn", type: "button", title: "Thread actions", "aria-label": "Thread actions", "aria-expanded": "false" },
    "⋯",
  );
  menuBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!menuPanel.hidden) return closeMenu();
    menuPanel.hidden = false;
    menuBtn.setAttribute("aria-expanded", "true");
  });
  const menuItem = (label, build) =>
    cwPillAction(label, "cw-menu-item", build, opts, closeMenu);
  menuPanel.append(
    menuItem("Snooze 2h", () => widgetPrompt("slack-thread", spec, { kind: "snooze" })),
    menuItem("Mark read", () => widgetPrompt("slack-thread", spec, { kind: "read" })),
  );
  const menu = h("div", { class: "cw-menu" }, menuBtn, menuPanel);

  root.append(
    h(
      "div",
      { class: "cw-top" },
      h(
        "span",
        { class: "cw-ws" },
        cwSlackImage(spec.workspaceIcon, 64) ? h("img", { class: "cw-ws-icon", src: spec.workspaceIcon, alt: "" }) : h("span", { class: "cw-ws-dot" }),
        h("span", { class: "cw-top-chan" }, chan),
        h("span", { class: "cw-top-ws" }, ws),
      ),
      h("span", { class: "cw-top-right" }, countEl, menu),
    ),
  );

  let msgCount = messages.length;
  const list = h("div", { class: "cw-msgs" });
  messages.forEach((m, i) => {
    const name = cwLine(m.name, 80) || "someone";
    const rx = cwReactionRow(m.reactions, (item, on) => widgetPrompt("slack-thread", spec, { kind: "reaction", emoji: item.e, on, author: name, ts: m.ts }), opts, ctx.emoji);
    const add = cwAddReaction(() => widgetPrompt("slack-thread", spec, { kind: "reaction", emoji: "\u2705", on: true, author: name, ts: m.ts }), opts);
    if (add) rx.append(add);
    list.append(
      h(
        "div",
        { class: `cw-msg${i === 0 && threaded ? " parent" : ""}` },
        cwAvatar(name, m.color, "cw-square", m.avatarData),
        h(
          "div",
          { class: "cw-msg-main" },
          h("div", { class: "cw-who" }, h("span", { class: "cw-name" }, name), m.badge ? h("span", { class: "cw-badge" }, cwLine(m.badge, 24)) : null, cwSlackStamp(m, now)),
          h("div", { class: "cw-text cw-pre" }, ...cwSlackBlocks(m.text, ctx)),
          rx,
        ),
      ),
    );
    if (i === 0 && threaded) list.append(h("div", { class: "cw-divider" }, `${messages.length - 1} ${messages.length === 2 ? "reply" : "replies"}`));
  });
  root.append(list);

  const showBroadcast = inThread && !cwSlackDm(spec);
  const broadcast = h("input", { class: "cw-checkbox", type: "checkbox" });
  broadcast.checked = showBroadcast && spec.broadcastDefault === true;
  const memo = cwSentMemo(spec, opts);
  const appendSent = (text, direct) => {
    msgCount += 1;
    renderCount(msgCount);
    if (!inThread) {
      // a top-level post: no divider, just the next message
    } else if (msgCount === 2) {
      list.firstElementChild?.classList.add("parent");
      list.append(h("div", { class: "cw-divider" }, "1 reply"));
    } else {
      const div = list.querySelector(".cw-divider");
      if (div) div.textContent = `${msgCount - 1} replies`;
    }
    list.append(
      h(
        "div",
        { class: "cw-msg cw-sent" },
        cwAvatar("You", "#007a5a", "cw-square"),
        h("div", { class: "cw-msg-main" }, h("div", { class: "cw-who" }, h("span", { class: "cw-name" }, "You"), h("span", { class: "cw-badge cw-sent-badge" }, direct ? "Sent" : "Sent to pi")), h("div", { class: "cw-text cw-pre" }, ...cwSlackBlocks(text, ctx))),
      ),
    );
  };
  const composer = cwComposer(opts, {
    placeholder: inThread ? `Reply in thread to ${chan}\u2026` : `Message ${chan}\u2026`,
    label: "Send reply",
    cls: "cw-send",
    fill: memo.sent ? "" : cwText(spec.draft),
    direct: replyDirect,
    itemId: cwLine(spec.id, 40),
    to: replyDirect ? cwSlackDestination(replyDirect) : "",
    off: () => broadcast.checked,
    send: (text) => widgetPrompt("slack-thread", spec, { kind: "reply", text, broadcast: broadcast.checked }),
    draft: () => widgetPrompt("slack-thread", spec, { kind: "draft" }),
    onSent: (text, e, meta) => {
      memo.sent = text;
      memo.direct = Boolean(meta?.direct);
      appendSent(text, meta?.direct);
    },
    extras: showBroadcast ? h("label", { class: "cw-broadcast" }, broadcast, ` Also send to ${chan}`) : null,
  });
  if (spec.quickReplies?.length) root.append(cwQuickReplies(spec.quickReplies, composer));
  root.append(composer.el);
  if (memo.sent) appendSent(memo.sent, memo.direct);
  return root;
}

// ── teams-thread ──
// Teams' purple bar, a carded post with its subject, round avatars, Fluent
// reactions, @mention chips and a reply box.

function cwTeams(spec, opts) {
  const messages = Array.isArray(spec.messages) ? spec.messages : [];
  const root = h("div", { class: "cw cw-teams" });
  const team = cwLine(spec.team, 80);
  const channel = cwLine(spec.channel, 80);
  const subject = cwLine(spec.subject, 160);
  const chatKind = teamsChatKind(spec);
  const kindLabel = { group: "Group chat", oneOnOne: "Chat", meeting: "Meeting chat" }[chatKind] || "Channel post";
  const selfName = cwLine(spec.self, 80).toLowerCase();
  const isSelf = (m) => {
    if (!m) return true;
    if (m.self === true || m.from === "me") return true;
    const n = cwLine(m.name, 80).toLowerCase();
    if (!n || n === "you" || n === "me") return true;
    return Boolean(selfName && n === selfName);
  };
  const replyTarget = [...messages].reverse().find((m) => !isSelf(m));

  root.append(
    h("div", { class: "cw-top" }, h("span", { class: "cw-ws" }, `Microsoft Teams${spec.tenant ? ` \u00b7 ${cwLine(spec.tenant, 80)}` : ""}`), h("span", {}, kindLabel)),
    h(
      "div",
      { class: "cw-sub-head" },
      h("div", {}, h("div", { class: "cw-chan" }, (chatKind ? channel : [team, channel].filter(Boolean).join(" \u00b7 ")) || (chatKind ? kindLabel : "Channel")), subject ? h("div", { class: "cw-sub" }, subject) : null),
      h("div", { class: "cw-btns" }, cwPillAction("Follow up tomorrow", "cw-pill cw-soft", () => widgetPrompt("teams-thread", spec, { kind: "followup", author: replyTarget?.name }), opts)),
    ),
  );

  const post = h("div", { class: "cw-post" }, chatKind && !subject ? null : h("div", { class: "cw-subject" }, subject || "(no subject)"));
  for (const m of messages) {
    const name = cwLine(m.name, 80) || "someone";
    post.append(
      h(
        "div",
        { class: "cw-entry" },
        cwAvatar(name, m.color, "", m.avatarData),
        h("div", { class: "cw-entry-main" }, h("div", { class: "cw-who" }, h("span", { class: "cw-name" }, name), m.at ? h("span", { class: "cw-time" }, cwLine(m.at, 60)) : null), h("div", { class: "cw-text cw-pre" }, cwRich(m.text)), m.reactions?.length ? cwReactionRow(m.reactions, (item, on) => widgetPrompt("teams-thread", spec, { kind: "reaction", emoji: item.e, on, author: name }), opts) : null),
      ),
    );
  }
  const wrap = h("div", { class: "cw-post-wrap" }, post);
  root.append(wrap);

  const mentions = (Array.isArray(spec.mentions) ? spec.mentions : []).map((name) => {
    const chip = h("button", { class: "cw-chip", type: "button" }, `+ @${cwLine(String(name).replace(/^@/, ""), 80)}`);
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const handle = `@${cwLine(String(name).replace(/^@/, ""), 80)}`;
      composer.ta.value = composer.ta.value ? `${composer.ta.value} ${handle}` : handle;
      composer.refresh();
      composer.ta.focus();
    });
    return chip;
  });
  const extras = h("div", { class: "cw-btns" }, ...mentions);
  const composer = cwComposer(opts, {
    placeholder: chatKind ? (chatKind === "oneOnOne" && channel ? `Message ${channel}\u2026` : "Reply in this chat\u2026") : "Reply to this Teams thread\u2026",
    label: "Send reply",
    cls: "cw-send",
    fill: cwText(spec.draft),
    send: (text) => widgetPrompt("teams-thread", spec, { kind: "reply", text }),
    draft: () => widgetPrompt("teams-thread", spec, { kind: "draft", author: replyTarget?.name }),
    onSent: (text) => {
      post.insertBefore(
        h(
          "div",
          { class: "cw-entry cw-sent" },
          cwAvatar("You", "#5b5fc7"),
          h("div", { class: "cw-entry-main" }, h("div", { class: "cw-who" }, h("span", { class: "cw-name" }, "You"), h("span", { class: "cw-badge cw-sent-badge" }, "Sent to pi")), h("div", { class: "cw-text cw-pre" }, cwRich(text))),
        ),
        composer.el,
      );
    },
    extras,
  });
  post.append(composer.el);
  return root;
}

// ── email ──
// One mail card for every client: a mailbox header with an Open link, the
// sender and subject, a summary box over the clipped message, and an icon
// toolbar (Flag, Trash, Archive, Reply) that the reply composer replaces.

const CW_MAIL_MODES = { reply: "Reply", "reply-all": "Reply all", forward: "Forward" };
const cwAddrText = (a) => (typeof a === "string" ? a : [cwLine(a?.name, 120), a?.addr ? `<${cwLine(a.addr, 200)}>` : ""].filter(Boolean).join(" "));
const cwAddrList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(cwAddrText).filter(Boolean).join(", ");
const cwStripPrefix = (s) => cwLine(String(s ?? "").replace(/^\s*((re|fwd|fw):\s*)+/i, ""), 280);

const CW_MAIL_ICONS = {
  flag: "M5 21V4M5 4h11l-2 4 2 4H5",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  archive: "M3 4h18v5H3zM5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4",
  reply: "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 6 6v5",
  open: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  check: "M5 12l5 5 9-10",
  up: "M6 15l6-6 6 6",
  x: "M6 6l12 12M18 6L6 18",
  down: "M6 9l6 6 6-6",
  readopen: "M3 9.5 12 4l9 5.5V20a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM3 9.5l9 5.5 9-5.5",
};

function cwMailIcon(name, size = 20) {
  const el = svg("svg", { class: `cw-ico cw-ico-${name}`, viewBox: "0 0 24 24", width: size, height: size, "aria-hidden": "true" });
  el.append(svg("path", { d: CW_MAIL_ICONS[name], fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" }));
  return el;
}

let cwMailBadge = 0;

/** The Mail app mark: a white envelope on a blue gradient rounded square. */
function cwMailBadgeIcon(size = 22, cls = "cw-micon") {
  const id = `cw-mail-badge-${++cwMailBadge}`;
  const el = svg("svg", { class: cls, viewBox: "0 0 64 64", width: size, height: size, "aria-hidden": "true" });
  const grad = svg("linearGradient", { id, x1: "0", y1: "0", x2: "0", y2: "1" });
  grad.append(svg("stop", { offset: "0", "stop-color": "#4fb3ff" }), svg("stop", { offset: "1", "stop-color": "#1767e8" }));
  const defs = svg("defs");
  defs.append(grad);
  el.append(
    defs,
    svg("rect", { width: "64", height: "64", rx: "14", fill: `url(#${id})` }),
    svg("rect", { x: "12", y: "19", width: "40", height: "27", rx: "3", fill: "#fff" }),
    svg("path", { d: "M13 21l19 14 19-14", fill: "none", stroke: "#9cc3f5", "stroke-width": "2.6", "stroke-linejoin": "round" }),
  );
  return el;
}

function cwSourceIcon(key, size = 14) {
  if (key === "email" || key === "mail" || key === "outlook") return cwMailBadgeIcon(size, "cw-micon cw-sicon");
  const el = svg("svg", { class: `cw-sicon cw-sicon-${key}`, viewBox: "0 0 64 64", width: size, height: size, "aria-hidden": "true" });
  const block = (fill) => svg("rect", { width: "64", height: "64", rx: "14", fill });
  if (key === "slack") {
    const bars = svg("g", { fill: "none", "stroke-width": "7", "stroke-linecap": "round" });
    bars.append(svg("path", { d: "M26 16v14", stroke: "#36c5f0" }), svg("path", { d: "M48 26H34", stroke: "#2eb67d" }), svg("path", { d: "M38 48V34", stroke: "#ecb22e" }), svg("path", { d: "M16 38h14", stroke: "#e01e5a" }));
    el.append(block("#4a154b"), bars);
    return el;
  }
  if (key === "teams") {
    el.append(
      block("#5059c9"),
      svg("rect", { x: "14", y: "20", width: "26", height: "24", rx: "3", fill: "#fff" }),
      svg("path", { d: "M21 27h12M27 27v12", fill: "none", stroke: "#5059c9", "stroke-width": "3.2", "stroke-linecap": "round" }),
      svg("circle", { cx: "47", cy: "24", r: "5", fill: "#c5cbfa" }),
      svg("rect", { x: "42", y: "31", width: "11", height: "13", rx: "4", fill: "#c5cbfa" }),
    );
    return el;
  }
  if (key === "pr" || key === "issue" || key === "github") {
    const mark = svg("g", { transform: "translate(16 16) scale(2)" });
    mark.append(svg("path", { d: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z", fill: "#fff" }));
    el.append(block("#24292f"), mark);
    return el;
  }
  if (key === "imessage" || key === "sms") {
    el.append(block(key === "sms" ? "#34c759" : "#0b84ff"), svg("path", { d: "M32 15c-10.5 0-19 7.2-19 16 0 5 2.7 9.5 7 12.4V51l7.6-4.2c1.4.3 2.9.5 4.4.5 10.5 0 19-7.2 19-16S42.5 15 32 15z", fill: "#fff" }));
    return el;
  }
  return null;
}

function cwLinkLabel(url) {
  const scheme = String(url ?? "").trim();
  if (/^message:/i.test(scheme)) return "Open in Mail";
  if (/^ms-outlook:/i.test(scheme)) return "Open in Outlook";
  const raw = cwHttpsHref(url);
  if (!raw) return "";
  let host = "";
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return "Open link";
  }
  if (host === "outlook.office.com" || host === "outlook.office365.com" || host === "outlook.live.com") return "Open in Outlook";
  if (host === "github.com" || host === "www.github.com") return "Open on GitHub";
  if (host === "slack.com" || host.endsWith(".slack.com")) return "Open in Slack";
  if (host === "teams.microsoft.com") return "Open in Teams";
  return "Open link";
}

const cwAppLabel = (url, app) => {
  const label = cwLinkLabel(url);
  if (label && label !== "Open link") return label;
  return label || "Open link";
};

const CW_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CW_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const cwClock = (d) => `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${d.getHours() < 12 ? "AM" : "PM"}`;
const cwSameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

const CW_ISO_DATE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
const cwIsoish = (raw) => {
  const m = CW_ISO_DATE.exec(raw);
  if (!m) return raw;
  const zone = m[4] ? m[4].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2") : "";
  return `${m[1]}T${m[2]}:${m[3] ?? "00"}${zone}`;
};

/** "Today 6:11 PM", "Yesterday 10:35 PM", else "Mon Dec 1"; a date it can't read stays as written. */
function cwMailWhen(value, now = new Date()) {
  const raw = cwLine(value, 80);
  if (!raw) return "";
  const at =
    /^\d{10,13}$/.test(raw) ? new Date(raw.length === 13 ? Number(raw) : Number(raw) * 1000)
    : /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(Number(raw.slice(0, 4)), Number(raw.slice(5, 7)) - 1, Number(raw.slice(8, 10)))
    : new Date(cwIsoish(raw));
  if (Number.isNaN(at.getTime())) return raw;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (cwSameDay(at, now)) return `Today ${cwClock(at)}`;
  if (cwSameDay(at, yesterday)) return `Yesterday ${cwClock(at)}`;
  return `${CW_WEEKDAYS[at.getDay()]} ${CW_MONTHS[at.getMonth()]} ${at.getDate()}`;
}

const CW_SHADOW_BASE =
  ":host{display:block;font-size:13px;line-height:1.5;word-break:break-word}img{max-width:100%;height:auto;border-radius:4px}pre,code{white-space:pre-wrap;word-break:break-word}a{color:var(--cw-accent,#2f6fd6)}p{margin:0 0 9px}h1,h2,h3{margin:10px 0 4px;font-size:15px}";

const CW_SHADOW_TABLES = "table{width:100%;border-collapse:collapse;margin:8px 0;font-size:12.5px}th,td{padding:5px 8px;border:1px solid var(--cw-line,#e5e5ea);text-align:left}";

const CW_SHADOW_TAIL = "blockquote{margin:6px 0;padding-left:10px;border-left:2px solid var(--cw-line,#e5e5ea);color:var(--cw-dim,#8e8e93)}ul,ol{margin:4px 0 8px;padding-left:20px}";

export const CW_HTML_SHADOW_CSS = CW_SHADOW_BASE + CW_SHADOW_TABLES + CW_SHADOW_TAIL;

export const CW_EMAIL_SHADOW_CSS = CW_SHADOW_BASE + CW_SHADOW_TAIL;

const CW_CLIP_CSS =
  ".cw-clip{max-height:200px;overflow:hidden;-webkit-mask-image:linear-gradient(#000 65%,transparent);mask-image:linear-gradient(#000 65%,transparent)}:host(.exp) .cw-clip{max-height:none;overflow:hidden;contain:paint;-webkit-mask-image:none;mask-image:none}.cw-clip.cw-pan{max-height:70vh;overflow:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;-webkit-mask-image:none;mask-image:none}";

const CW_ZOOM_CSS =
  ":host{position:relative}.cw-fit-reset{position:absolute;z-index:3;top:6px;right:6px;padding:3px 10px;border:1px solid var(--cw-line,#e5e5ea);border-radius:999px;background:var(--cw-bg,#fff);color:var(--cw-accent,#2f6fd6);font:600 11.5px/1.3 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;box-shadow:0 1px 4px rgb(0 0 0 / .2)}.cw-fit-reset[hidden]{display:none}";

const CW_SELF_CLIP_CSS = ".cw-self-clip{overflow:hidden;contain:paint}";

export const CW_FIT_MIN = 0.35;
export const CW_ZOOM_MAX = 3;
const CW_ZOOM_DOUBLE = 2;
const CW_TAP_MS = 320;
const CW_TAP_SLOP = 24;
const CW_ZOOM_EPS = 0.001;

export function cwFitZoom(contentWidth, frameWidth) {
  const content = Number(contentWidth);
  const frame = Number(frameWidth);
  if (!(content > 0) || !(frame > 0) || content <= frame + 2) return 1;
  return Math.max(CW_FIT_MIN, Math.round((frame / content) * 10000) / 10000);
}

export function cwPinchZoom(start, ratio, fit, max = CW_ZOOM_MAX) {
  const from = Number(start);
  const r = Number(ratio);
  const floor = Number(fit);
  const cap = Number(max);
  const low = floor > 0 ? floor : 1;
  if (!(from > 0) || !(r > 0)) return low;
  const top = cap > low ? cap : low;
  return Math.round(Math.min(top, Math.max(low, from * r)) * 10000) / 10000;
}

export function cwZoomAnchor(point, scroll, from, to) {
  const p = Number(point) || 0;
  const s = Number(scroll) || 0;
  const a = Number(from) > 0 ? Number(from) : 1;
  const b = Number(to) > 0 ? Number(to) : a;
  return Math.max(0, Math.round(((s + p) / a) * b - p));
}

const cwZoomable = () => typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("zoom", "0.5");
const CW_FIT_DEBOUNCE = 120;

function cwFitFrame(host, body, wrap, btn, mount) {
  let frameWidth = -1;
  let timer = 0;
  let ro = null;
  let fitted = 1;
  let zoom = 1;
  let naturalW = 0;
  let naturalH = 0;
  const points = new Map();
  const presses = new Map();
  let pinch = null;
  let pinched = false;
  let gestureFrom = 0;
  let lastTap = null;
  const zoomed = () => zoom > fitted + CW_ZOOM_EPS;
  const spilled = () => frameWidth > 0 && naturalW * zoom > frameWidth + 1;
  const reset = () => {
    wrap.style.zoom = "";
    wrap.style.transform = "";
    wrap.style.transformOrigin = "";
    wrap.style.width = "";
    wrap.style.height = "";
    wrap.style.marginBottom = "";
  };
  const read = () => {
    naturalW = wrap.scrollWidth;
    naturalH = wrap.scrollHeight;
  };
  const loose = () => zoomed() || host.hasAttribute?.("data-cw-scroll-x") === true;
  let mounted = false;
  const showFit = (on) => {
    if (!btn) return;
    if (on && !mounted) {
      mount?.(btn);
      mounted = true;
    }
    btn.hidden = !on;
  };

  const paint = (z) => {
    reset();
    zoom = z;
    if (z !== 1) {
      if (cwZoomable()) wrap.style.zoom = String(z);
      else {
        wrap.style.transformOrigin = "top left";
        if (naturalW > 0) wrap.style.width = `${naturalW}px`;
        if (naturalH > 0) wrap.style.marginBottom = `${naturalH * (z - 1)}px`;
        wrap.style.transform = `scale(${z})`;
      }
    }
    const pan = zoomed();
    body.classList.toggle("cw-pan", pan);
    host.classList.toggle("cw-zoomed", pan);
    host.toggleAttribute?.("data-cw-zoomed", pan);
    showFit(pan);
    host.toggleAttribute?.("data-cw-scroll-x", spilled() && !pan);
    body.style.overflowX = !pan && spilled() ? "auto" : "";
  };

  const fit = (force) => {
    const width = host.clientWidth;
    if (!(width > 0) || (!force && width === frameWidth)) return;
    const was = zoom;
    const keep = zoomed();
    frameWidth = width;
    reset();
    read();
    fitted = cwFitZoom(naturalW, width);
    paint(keep ? cwPinchZoom(was, 1, fitted, CW_ZOOM_MAX) : fitted);
  };

  const focusOf = (x, y) => {
    const box = body.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    return [x - (box.left || 0), y - (box.top || 0)];
  };

  const setZoom = (to, fx = 0, fy = 0) => {
    const from = zoom;
    const want = cwPinchZoom(to, 1, fitted, CW_ZOOM_MAX);
    if (Math.abs(want - from) < 0.0005) return;
    const back = Math.abs(want - fitted) < 0.0005;
    const left = back ? 0 : cwZoomAnchor(fx, body.scrollLeft, from, want);
    const top = back ? 0 : cwZoomAnchor(fy, body.scrollTop, from, want);
    if (!naturalW && !naturalH) read();
    paint(want);
    body.scrollLeft = left;
    body.scrollTop = top;
  };

  const at = (e) => ({ x: e.clientX || 0, y: e.clientY || 0 });
  const gap = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) || 1;

  const tap = (e) => {
    const now = Date.now();
    const x = e.clientX || 0;
    const y = e.clientY || 0;
    const near = lastTap && now - lastTap.t <= CW_TAP_MS && Math.abs(x - lastTap.x) <= CW_TAP_SLOP && Math.abs(y - lastTap.y) <= CW_TAP_SLOP;
    lastTap = near ? null : { t: now, x, y };
    if (!near) return;
    const [fx, fy] = focusOf(x, y);
    setZoom(zoomed() ? fitted : CW_ZOOM_DOUBLE, fx, fy);
  };

  const onDown = (e) => {
    if (e.button > 0) return;
    points.set(e.pointerId ?? 0, at(e));
    presses.set(e.pointerId ?? 0, { ...at(e), type: e.pointerType || "" });
    if (points.size === 1) pinched = false;
    if (points.size === 2) {
      const [a, b] = [...points.values()];
      pinch = { d: gap(a, b), z: zoom };
      return;
    }
    if (points.size > 1) return;
    if (loose()) e.stopPropagation?.();
  };

  const onMove = (e) => {
    const id = e.pointerId ?? 0;
    if (!points.has(id)) return;
    points.set(id, at(e));
    if (points.size < 2 || !pinch) return;
    const [a, b] = [...points.values()];
    const [fx, fy] = focusOf((a.x + b.x) / 2, (a.y + b.y) / 2);
    setZoom(cwPinchZoom(pinch.z, gap(a, b) / pinch.d, fitted, CW_ZOOM_MAX), fx, fy);
    pinched = true;
    e.preventDefault?.();
    e.stopPropagation?.();
  };

  const onUp = (e) => {
    const id = e.pointerId ?? 0;
    const start = presses.get(id);
    presses.delete(id);
    const had = points.delete(id);
    if (points.size < 2) pinch = null;
    if (!had) return;
    if (loose()) e.stopPropagation?.();
    if (pinched || points.size || e.type === "pointercancel") return;
    const to = at(e);
    const slid = start ? Math.abs(to.x - start.x) > CW_TAP_SLOP || Math.abs(to.y - start.y) > CW_TAP_SLOP : false;
    if (slid || (start?.type || e.pointerType) === "mouse") {
      lastTap = null;
      return;
    }
    tap(e);
  };

  const onWheel = (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault?.();
    const [fx, fy] = focusOf(e.clientX || 0, e.clientY || 0);
    setZoom(cwPinchZoom(zoom, Math.exp(-(e.deltaY || 0) / 100), fitted, CW_ZOOM_MAX), fx, fy);
  };

  const onGestureStart = (e) => {
    e.preventDefault?.();
    gestureFrom = zoom;
  };

  const onGestureChange = (e) => {
    if (points.size >= 2) return;
    e.preventDefault?.();
    const scale = Number(e.scale) > 0 ? Number(e.scale) : 1;
    if (!gestureFrom) gestureFrom = zoom;
    const [fx, fy] = focusOf(e.clientX || 0, e.clientY || 0);
    setZoom(cwPinchZoom(gestureFrom || zoom, scale, fitted, CW_ZOOM_MAX), fx, fy);
  };

  const onGestureEnd = (e) => {
    gestureFrom = 0;
    e.preventDefault?.();
  };

  const onFit = (e) => {
    e.preventDefault?.();
    e.stopPropagation?.();
    setZoom(fitted);
  };

  const again = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      if (zoomed()) return;
      fit(true);
    }, CW_FIT_DEBOUNCE);
  };
  const imgs = [...wrap.querySelectorAll("img")];
  for (const img of imgs) img.addEventListener("load", again);
  host.addEventListener("pointerdown", onDown);
  host.addEventListener("pointermove", onMove);
  host.addEventListener("pointerup", onUp);
  host.addEventListener("pointercancel", onUp);
  host.addEventListener("wheel", onWheel, { passive: false });
  host.addEventListener("gesturestart", onGestureStart);
  host.addEventListener("gesturechange", onGestureChange);
  host.addEventListener("gestureend", onGestureEnd);
  btn?.addEventListener("click", onFit);
  let unwatch = null;
  let sawConnected = false;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(() => {
      if (!host.isConnected) {
        if (sawConnected) stop();
        return;
      }
      sawConnected = true;
      fit(false);
    });
    ro.observe(host);
  } else unwatch = cwFitOnResize(() => (fit(true), host));
  fit(false);
  function stop() {
    if (timer) clearTimeout(timer);
    timer = 0;
    ro?.disconnect?.();
    ro = null;
    unwatch?.();
    unwatch = null;
    host.removeEventListener("pointerdown", onDown);
    host.removeEventListener("pointermove", onMove);
    host.removeEventListener("pointerup", onUp);
    host.removeEventListener("pointercancel", onUp);
    host.removeEventListener("wheel", onWheel);
    host.removeEventListener("gesturestart", onGestureStart);
    host.removeEventListener("gesturechange", onGestureChange);
    host.removeEventListener("gestureend", onGestureEnd);
    btn?.removeEventListener("click", onFit);
    for (const img of imgs) img.removeEventListener("load", again);
    points.clear();
    presses.clear();
    pinch = null;
  }
  return stop;
}

const CW_MAIL_CLIP_MAX = 200;

/** Untrusted HTML in a shadow root, so its markup can't restyle the page. */
function cwShadow(content, cls, clip = false, base = CW_HTML_SHADOW_CSS) {
  const host = h("div", { class: cls });
  const wrap = h("div", { class: "cw-fit" }, content);
  const body = clip ? h("div", { class: clip === "self" ? "cw-self-clip" : "cw-clip" }, wrap) : wrap;
  const btn = clip ? h("button", { class: "cw-fit-reset", type: "button", title: "Fit to the card", "aria-label": "Fit to the card", hidden: true }, "Fit") : null;
  const root = typeof host.attachShadow === "function" ? host.attachShadow({ mode: "open" }) : null;
  if (root) {
    const css = clip === "self" ? base + CW_SELF_CLIP_CSS + CW_ZOOM_CSS : clip ? base + CW_CLIP_CSS + CW_ZOOM_CSS : base;
    root.append(h("style", {}, css), body);
  } else host.append(body);
  host.cwFitStop = cwFitFrame(host, body, wrap, btn, (b) => (root ?? host).append(b));
  return host;
}

const CW_MAIL_ROLE_LABELS = { trash: "trash", archive: "archive", read: "mark read" };
const cwMailRole = (spec, role) => {
  const acts = Array.isArray(spec.actions) ? spec.actions.filter((a) => a && typeof a === "object") : [];
  const byRole = acts.find((a) => a.role === role);
  if (byRole) return byRole;
  const want = CW_MAIL_ROLE_LABELS[role];
  return want ? acts.find((a) => String(a.label ?? "").trim().toLowerCase() === want) : undefined;
};

const cwExternal = (spec) => spec?.external === true || hasProofpointBanner(spec?.bodyHtml) || hasProofpointBanner(spec?.body);

const cwSrcText = (value) => {
  const parts = cwLine(value, 200).split(/\s+\u00b7\s+/);
  return h("span", { class: "cw-src-label" }, parts.length > 1 ? h("b", {}, parts[0]) : null, parts.length > 1 ? ` \u00b7 ${parts.slice(1).join(" \u00b7 ")}` : parts[0]);
};

const CW_MAIL_DONE = { archive: "Archived", trash: "Moved to Trash", read: "Marked read" };
const CW_MAIL_MEMO = new Map();
const CW_UNDO_TTL_MS = 10 * 60_000;
const CW_FIT_WATCH = new Set();
let cwFitResizeWired = false;

function cwFitOnResize(sync) {
  CW_FIT_WATCH.add(sync);
  if (!cwFitResizeWired && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    cwFitResizeWired = true;
    window.addEventListener("resize", () => {
      for (const fn of CW_FIT_WATCH) {
        const el = fn();
        if (!el || el.isConnected === false) CW_FIT_WATCH.delete(fn);
      }
    });
  }
  return () => CW_FIT_WATCH.delete(sync);
}

const cwSectionOf = (opts) => cwLine(opts?.sectionId, 64);
const CW_SENT_MEMO = new Map();
function cwSentMemo(spec, opts) {
  const key = `${cwSectionOf(opts)}:${cwMailItemId(spec)}`;
  let memo = CW_SENT_MEMO.get(key);
  if (!memo) {
    memo = { sent: "", direct: false };
    CW_SENT_MEMO.set(key, memo);
  }
  return memo;
}
function cwDoneOf(list) {
  const out = new Map();
  for (const e of Array.isArray(list) ? list : []) {
    const id = cwLine(typeof e === "string" ? e : e?.id, 40);
    if (id && !out.has(id)) out.set(id, cwLine(typeof e === "string" ? "" : e?.op, 24));
  }
  return out;
}

const CW_MAIL_ID = /^[0-9]{1,10}$/;
const CW_MAIL_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

// A done entry or a memo belongs to one message on one account: two accounts can
// use the same envelope id, and archiving acme:42 must not hide personal:42.
const deckItemId = Symbol();
const cwMailItemId = (spec) => {
  const id = cwLine(spec?.id, 40) || cwLine(spec?.messageId, 40);
  const account = cwText(spec?.account ?? spec?.mailbox).trim();
  if (!id || !CW_MAIL_ID.test(id) || !CW_MAIL_ACCOUNT.test(account)) return id;
  const key = `${account}:${id}`;
  return key.length <= 40 ? key : id;
};

// A card that names its account and envelope id can fetch the message itself:
// `mail.body` is read-only, so the daemon answers with the text and records nothing.
const CW_MAIL_FOLDER = /^[A-Za-z0-9[][A-Za-z0-9 ._+&()/[\]-]{0,119}$/;
// The card's own folder, or "" for INBOX: the same shape actions.mjs accepts.
const cwMailFolderArg = (value) => {
  const name = cwLine(value, 120);
  if (!name || !CW_MAIL_FOLDER.test(name) || /(^|\/)\.\.(\/|$)/.test(name)) return "";
  return name.toLowerCase() === "inbox" ? "INBOX" : name;
};
const cwMailBodyDirect = (spec, html = true) => {
  // The whole value, never a cut one: a truncated id or account would read
  // another message on another account and still look valid.
  const account = cwText(spec?.account ?? spec?.mailbox).trim();
  const id = cwText(spec?.id).trim();
  if (!CW_MAIL_ACCOUNT.test(account) || !CW_MAIL_ID.test(id)) return null;
  const named = cwText(spec?.folder).trim();
  const folder = cwMailFolderArg(named);
  if (named && !folder) return null;
  const messageId = cwMailMessageIdArg(spec);
  if (spec.messageId !== undefined && !messageId) return null;
  return { op: "mail.body", account, id, ...(folder ? { folder } : {}), ...(messageId ? { messageId } : {}), ...(html ? {} : { html: false }) };
};

// The card's Message-ID, bare, as actions.mjs takes it, or "" when it has none.
const cwMailMessageIdArg = (spec) => {
  const raw = typeof spec?.messageId === "string" ? spec.messageId.trim() : "";
  const bare = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  return /^[!-;=?-~]{3,254}$/.test(bare) ? bare : "";
};

const cwMailOpenHref = (spec) => {
  const bare = cwMailMessageIdArg(spec);
  return bare.includes("@") ? `message://%3C${encodeURIComponent(bare)}%3E` : "";
};

// A move or a read acts on INBOX by uid; a card from another folder is a
// different message with that uid, so its direct control is dropped in favour of
// its prompt. One that stays gets the card's Message-ID, which the daemon checks.
const CW_MAIL_UID_OPS = new Set(["mail.archive", "mail.trash", "mail.read"]);
const cwMailFolderLocked = (spec) => {
  if (spec?.messageId !== undefined && !cwMailMessageIdArg(spec)) return true;
  const raw = cwText(spec?.folder).trim();
  return Boolean(raw) && raw.toLowerCase() !== "inbox";
};
const cwMailDirectFor = (spec, direct) => {
  if (!direct || typeof direct !== "object" || !CW_MAIL_UID_OPS.has(direct.op)) return direct;
  const messageId = cwMailMessageIdArg(spec);
  return messageId ? { ...direct, messageId } : direct;
};

// Message bodies live once per account, folder, uid and Message-ID for the life of the page,
// with the request still in flight kept alongside them: a redraw draws from here
// rather than asking again.
const CW_MAIL_BODY = new Map();
const cwMailBodyKey = (spec) => {
  const direct = cwMailBodyDirect(spec);
  return direct ? `${direct.account}\n${direct.folder ?? ""}\n${direct.id}\n${direct.messageId ?? ""}` : "";
};
const cwMailBodyTextKey = (spec) => {
  const key = cwMailBodyKey(spec);
  return key ? `${key}\ntext` : "";
};
const cwMailBodyHeld = (spec) => {
  const key = cwMailBodyKey(spec);
  return key ? (CW_MAIL_BODY.get(key) ?? null) : null;
};
const cwMailBodyTextHeld = (spec) => {
  const key = cwMailBodyTextKey(spec);
  return key ? (CW_MAIL_BODY.get(key) ?? null) : null;
};
const CW_MAIL_FETCH_MAX = 2;
let cwMailFetching = 0;
const cwMailFetchWaiting = [];

/** Run one body fetch, with at most two in flight per page and the rest queued. */
function cwMailFetch(ask) {
  return new Promise((ok, fail) => {
    const go = () => {
      cwMailFetching++;
      let asked;
      try {
        asked = ask();
      } catch (e) {
        asked = Promise.reject(e);
      }
      Promise.resolve(asked)
        .then(ok, fail)
        .finally(() => {
          cwMailFetching--;
          cwMailFetchWaiting.shift()?.();
        });
    };
    if (cwMailFetching < CW_MAIL_FETCH_MAX) go();
    else cwMailFetchWaiting.push(go);
  });
}

/** Ask for a message once per page: a mail card and the deck's stack peek draw the same answer. */
function cwMailBodyAsk(spec, opts, onUpdate, { html = true } = {}) {
  const direct = cwMailBodyDirect(spec, html);
  if (!direct || typeof opts?.onDirectAction !== "function") return null;
  const key = html ? cwMailBodyKey(spec) : cwMailBodyTextKey(spec);
  const held = CW_MAIL_BODY.get(key);
  if (held?.state === "ok") return held;
  if (held?.state === "loading") {
    held.p?.then(() => onUpdate?.());
    return held;
  }
  const entry = { state: "loading" };
  CW_MAIL_BODY.set(key, entry);
  let asked;
  try {
    asked = cwMailFetch(() => opts.onDirectAction(direct, { itemId: spec[deckItemId] ?? cwMailItemId(spec), section: cwSectionOf(opts) }));
  } catch {
    asked = Promise.reject(new Error("no answer"));
  }
  entry.p = Promise.resolve(asked)
    .then((r) => {
      const raw = typeof r?.body === "string" ? r.body : "";
      if (r?.ok === false && r.kind === "seen") return { state: "ok", body: raw, html: "", seen: true };
      const text = r && r.ok !== false ? raw : "";
      const html = r && r.ok !== false && typeof r.bodyHtml === "string" ? r.bodyHtml : "";
      return text.trim() || html.trim() ? { state: "ok", body: text, html, htmlTruncated: r?.htmlTruncated === true } : { state: "failed" };
    })
    .catch(() => ({ state: "failed" }))
    .then((next) => {
      CW_MAIL_BODY.set(key, { ...next, p: entry.p });
      onUpdate?.();
    });
  return entry;
}

const cwDoneRole = (op) => (op ? cwLine(op.slice(op.lastIndexOf(".") + 1), 16) : "");

function cwMailMemo(spec, opts) {
  const id = cwMailItemId(spec);
  if (!id) return { folded: false, done: "", role: "", undo: "", undoAccount: "", undoUntil: 0, sent: "", plain: false };
  const key = `${cwLine(opts?.sectionId, 80)}:${id}`;
  let memo = CW_MAIL_MEMO.get(key);
  if (!memo) {
    memo = { folded: false, done: "", role: "", undo: "", undoAccount: "", undoUntil: 0, sent: "", plain: false };
    CW_MAIL_MEMO.set(key, memo);
  }
  return memo;
}

// A fetched body is himalaya's text for the message: MML wrappers around each
// part, indentation runs, and every link printed as `label (url)` where the url
// is a tracking redirect hundreds of characters long. The card shows the words
// and the link, never the wrapper or the redirect.
const CW_MAIL_MML_OPEN = /^[ \t]*<#[ \t]?part\b([^>\n]{0,200})>[ \t]*$/i;
const CW_MAIL_MML_CLOSE = /^[ \t]*<#[ \t]?\/[ \t]?part[ \t]?>[ \t]*$/i;
const CW_MAIL_MML_OPEN_TAIL = /^(.*\S)[ \t]*<#[ \t]?part\b([^>\n]{0,200})>[ \t]*$/i;
const CW_MAIL_MML_CLOSE_TAIL = /^(.*\S)[ \t]*<#[ \t]?\/[ \t]?part[ \t]?>[ \t]*$/i;
const CW_MAIL_MML_WRAP = /^[ \t]*<#[ \t]?\/?[ \t]?multipart\b[^>\n]{0,200}>[ \t]*$/i;
const CW_MAIL_MML_TYPE = /type\s*=\s*"?([\w.+-]+\/[\w.+-]+)"?/i;
const CW_MAIL_MML_ATTACH = /filename\s*=|disposition\s*=\s*"?attachment/i;
const CW_MAIL_URL = /^https?:\/\/\S+$/i;
const CW_MAIL_LABEL_MAX = 80;
const CW_MAIL_URL_MAX = 40;
const CW_MAIL_TOKEN_MAX = 60;
const CW_MAIL_HREF_MAX = 2000;

function cwMailUnwrap(text) {
  const parts = [];
  let open = null;
  const append = (line) => {
    if (!open && !parts.at(-1)?.loose) parts.push({ loose: true, lines: [] });
    (open ?? parts.at(-1)).lines.push(line);
  };
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const opened = CW_MAIL_MML_OPEN_TAIL.exec(line);
    if (opened) {
      append(opened[1]);
      open = { attrs: opened[2], lines: [] };
      parts.push(open);
      continue;
    }
    const closed = CW_MAIL_MML_CLOSE_TAIL.exec(line);
    if (closed) {
      append(closed[1]);
      open = null;
      continue;
    }
    const start = CW_MAIL_MML_OPEN.exec(line);
    if (start) {
      open = { attrs: start[1], lines: [] };
      parts.push(open);
      continue;
    }
    if (CW_MAIL_MML_CLOSE.test(line)) {
      open = null;
      continue;
    }
    if (CW_MAIL_MML_WRAP.test(line)) continue;
    append(line);
  }
  const textOf = (p) => p.lines.join("\n");
  const usable = parts.filter((p) => p.loose || !CW_MAIL_MML_ATTACH.test(p.attrs));
  const plain = (p) => !p.loose && CW_MAIL_MML_TYPE.exec(p.attrs)?.[1]?.toLowerCase() === "text/plain" && textOf(p).trim();
  const keep = usable.some(plain) ? usable.filter((p) => p.loose || plain(p)) : usable;
  return keep.map(textOf).join("\n\n");
}

const CW_MAIL_INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufeff\uffa0]/g;
const CW_MAIL_BLANK = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

const cwMailVisible = (text) => String(text ?? "").replace(CW_MAIL_INVISIBLE, "").replace(CW_MAIL_BLANK, " ");

/** Lines as one spaced line each, with runs of blank lines collapsed to one. */
const cwMailSpace = (text) =>
  cwMailVisible(text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** A URL's host and a short path, with the host whole, so the real domain shows. */
const cwMailHost = (url) => {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return "";
  }
};

const cwMailShortUrl = (url) => {
  if (!CW_MAIL_URL.test(String(url))) return "link";
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return "link";
  }
  const host = parsed.hostname;
  if (!host) return "link";
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const room = CW_MAIL_URL_MAX - host.length;
  if (path.length <= room) return `${host}${path}`;
  return room >= 4 ? `${host}${path.slice(0, room - 3)}...` : host;
};

/** A `(url)` word's url, or "" for anything else. */
const cwMailParenUrl = (word) => {
  const m = /^\((https?:\/\/\S+?)\)[.,;:!?]*$/i.exec(String(word));
  return m && CW_MAIL_URL.test(m[1]) ? m[1] : "";
};

const CW_MAIL_LABELISH = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/:?#].*)?$/i;
const CW_MAIL_WIDE_LETTER = /\p{L}/u;
const CW_MAIL_ASCII = /^[\x00-\x7f]*$/;

const cwMailLabelWords = (label) =>
  String(label)
    .split(" ")
    .map((w) => w.replace(/^[\[(<{"']+/, "").replace(/[\])>}"',.;:!?]+$/, ""))
    .filter(Boolean);

const cwMailLabelish = (word) =>
  CW_MAIL_LABELISH.test(word) || (word.includes(".") && !CW_MAIL_ASCII.test(word) && CW_MAIL_WIDE_LETTER.test(word));

const cwMailHostish = (word) => /^(?:https?:\/\/|www\.)/i.test(word) || cwMailLabelish(word);

const cwMailUrlish = (label) => cwMailLabelWords(label).some(cwMailHostish);

const cwMailLabelStart = (words) => {
  let at = words.length;
  let len = 0;
  while (at > 0) {
    const next = len + words[at - 1].length + (len ? 1 : 0);
    if (next > CW_MAIL_LABEL_MAX) break;
    len = next;
    at--;
  }
  return at === words.length && words.length ? words.length - 1 : at;
};

const cwMailLabelHosts = (label) =>
  cwMailLabelWords(label)
    .filter(cwMailHostish)
    .map((w) => {
      if (/^https?:\/\//i.test(w)) return cwMailHost(w);
      if (/^www\./i.test(w)) return cwMailHost(`https://${w}`);
      return cwMailHost(`https://${w.split(/[/:?#]/)[0]}`);
    })
    .filter(Boolean)
    .map((h) => h.toLowerCase().replace(/^www\./, ""));

const cwMailLabelText = (label, href) => {
  const host = cwMailHost(href);
  if (!label) return cwMailShortUrl(href);
  const named = cwLine(label, CW_MAIL_LABEL_MAX);
  if (!host || !cwMailUrlish(named)) return named;
  const own = host.toLowerCase().replace(/^www\./, "");
  const words = cwMailLabelWords(named).filter(cwMailHostish);
  const hosts = cwMailLabelHosts(named);
  const trusted = hosts.length > 0 && hosts.length === words.length && hosts.every((h) => h === own) && words.every((w) => !w.includes("@"));
  return trusted ? named : `${named} (${host})`;
};

const cwMailLink = (href, label) => ({ t: "a", v: cwMailLabelText(label, href), href, title: label ? cwMailHost(href) : "" });

/** A link only for a scheme the card may open; anything else stays its text. */
const cwMailAnchor = (href, label, title) => {
  const safe = CW_MAIL_URL.test(String(href).trim()) ? String(href).trim().slice(0, CW_MAIL_HREF_MAX) : "";
  if (!safe) return String(label);
  return h("a", title ? { href: safe, target: "_blank", rel: "noopener noreferrer", title } : { href: safe, target: "_blank", rel: "noopener noreferrer" }, label);
};

/**
 * One line's words as text and link tokens: `label (url)` keeps the label, a bare
 * URL shows as its host and path, and a `(url)` right after a link is the same
 * redirect printed again.
 */
function cwMailLineTokens(line, out) {
  let run = [];
  let link = false;
  let first = true;
  const text = (v) => {
    if (!v) return;
    if (!first) out.push({ t: "text", v: " " });
    first = false;
    out.push({ t: "text", v });
  };
  const words = (list) => text(list.join(" "));
  const anchor = (href, label) => {
    if (!first) out.push({ t: "text", v: " " });
    first = false;
    out.push(cwMailLink(href, label));
  };
  for (const word of String(line).split(" ").filter(Boolean)) {
    const paren = cwMailParenUrl(word);
    if (paren) {
      if (link) continue;
      const cut = cwMailLabelStart(run);
      words(run.slice(0, cut));
      anchor(paren, run.slice(cut).join(" "));
      run = [];
      link = true;
      continue;
    }
    const bare = word.replace(/[.,;:!?]+$/, "");
    if (CW_MAIL_URL.test(bare)) {
      words(run);
      run = [];
      anchor(bare, "");
      link = true;
      continue;
    }
    run.push(word);
    link = false;
  }
  words(run);
}

/** Text tokens with any unbroken run over 60 chars wrapped, so it cannot widen the card. */
const cwMailTokenNodes = (tokens) =>
  tokens.flatMap((t) =>
    t.t === "a"
      ? [cwMailAnchor(t.href, t.v, t.title)]
      : String(t.v)
          .split(/(\s+)/)
          .filter(Boolean)
          .map((piece) =>
            /\s/.test(piece) ? piece
            : piece.length > CW_MAIL_TOKEN_MAX ? h("span", { class: "cw-long", style: "overflow-wrap:anywhere" }, piece)
            : piece,
          ),
  );

/** A fetched body as paragraphs: MML gone, whitespace tidy, links as links. */
const cwMailBodyParas = (text) => {
  const body = cwMailSpace(cwMailUnwrap(cleanPlainBody(text)));
  if (!body) return [];
  return body.split(/\n\s*\n/).map((block) => {
    const tokens = [];
    block.split("\n").forEach((line, i) => {
      if (i) tokens.push({ t: "text", v: "\n" });
      cwMailLineTokens(line, tokens);
    });
    return h("p", {}, ...cwMailTokenNodes(tokens));
  });
};

function cwMailParts(spec, opts, cfg = {}) {
  const from = spec.from && typeof spec.from === "object" ? spec.from : { name: String(spec.from ?? "") };
  const draft = spec.draft && typeof spec.draft === "object" ? spec.draft : {};
  const folder = cwLine(spec.folder, 120) || "Inbox";
  const account = cwLine(spec.account, 200) || cwLine(spec.mailbox, 120);
  const sender = cwLine(from.name, 120) || cwLine(from.addr, 200) || "Unknown sender";
  const hasSummary = Boolean(cwText(spec.summary).trim());
  const specHtml = Boolean(String(spec.bodyHtml ?? "").trim() && window.DOMPurify);
  const specPlain = Boolean(cwText(spec.body).trim());
  const memo = cwMailMemo(spec, opts);
  const bodyDirect = specHtml || specPlain ? null : cwMailBodyDirect(spec);
  const bodyKey = bodyDirect ? cwMailBodyKey(spec) : "";
  const textKey = bodyKey ? `${bodyKey}\ntext` : "";
  // A body fetched by an earlier draw of this card is this card's body too.
  const bodyHeld = () => (bodyKey ? (CW_MAIL_BODY.get(bodyKey) ?? null) : null);
  const textHeld = () => (textKey ? (CW_MAIL_BODY.get(textKey) ?? null) : null);
  const shownHeld = () => bodyHeld() ?? textHeld();
  const hasBody = () => specHtml || specPlain || shownHeld()?.state === "ok";
  const undoLive = memo.undoUntil > Date.now();
  const heldOp = cwDoneOf(opts?.done).get(cwMailItemId(spec));
  const held = cwDoneRole(heldOp ?? "");
  const st = {
    mode: "reply-all",
    to: "",
    cc: "",
    subject: "",
    body: cwText(draft.body),
    expanded: cfg.expanded === true,
    plain: memo.plain === true,
    composer: false,
    folded: memo.folded === true || (heldOp !== undefined && held !== "read"),
    done: cwLine(memo.done, 24) || (heldOp !== undefined ? CW_MAIL_DONE[held] || "Handled" : ""),
    role: cwLine(memo.role, 16) || held || (heldOp !== undefined ? "done" : ""),
    undo: undoLive ? cwLine(memo.undo, 64) : "",
    undoAccount: undoLive ? cwLine(memo.undoAccount, 32) : "",
    op: cwLine(heldOp, 24),
  };
  const ui = {};
  const root = h("div", { class: cfg.cls || "cw cw-mail" });
  if (st.expanded) root.classList.add("cw-mail-exp");

  const setMode = (next) => {
    st.mode = CW_MAIL_MODES[next] ? next : "reply-all";
    if (st.mode === "forward") {
      st.to = "";
      st.cc = "";
      st.subject = `Fwd: ${cwStripPrefix(draft.subject || spec.subject)}`;
    } else {
      st.to = cwAddrList(draft.to) || cwLine(from.addr, 200) || cwLine(from.name, 120);
      st.cc = st.mode === "reply-all" ? cwAddrList(draft.cc) || cwAddrList(spec.cc) : "";
      st.subject = `Re: ${cwStripPrefix(draft.subject || spec.subject)}`;
    }
    if (ui.seg) for (const b of ui.seg.children) b.classList.toggle("active", b.dataset.mode === st.mode);
    if (ui.ta) ui.ta.placeholder = `${CW_MAIL_MODES[st.mode]} to ${sender}, or leave it empty and tap Draft for me`;
  };

  const setComposer = (open) => {
    st.composer = open === true;
    foot.hidden = st.composer;
    composer.hidden = !st.composer;
    if (st.composer) ui.ta?.focus?.();
  };

  const body = () => {
    const nodes = [];
    if (hasSummary) nodes.push(h("div", { class: "cw-mail-sum" }, h("div", { class: "cw-mail-sum-k" }, "Summary"), ...cwParas(spec.summary)));
    const bd = h("div", { class: "cw-mail-bd" }, ...nodes);
    ui.msg = h("div", { class: "cw-mail-msg" });
    bd.append(ui.msg);
    drawMsg();
    return bd;
  };

  // The message itself: what the spec carried (option A, no fetch), else what
  // `mail.body` answered, else one quiet line while it loads or when it could not.
  const msgState = () => shownHeld() ?? { state: "idle" };
  const plainOf = (text) => h("div", { class: "cw-mail-plain" }, ...cwParas(cleanPlainBody(text)));
  const fetchedOf = (text) => h("div", { class: "cw-mail-plain" }, ...cwMailBodyParas(text));
  const heldHtml = () => {
    const held = shownHeld();
    const html = specHtml ? spec.bodyHtml : held?.state === "ok" ? held.html : "";
    return typeof html === "string" ? html : "";
  };
  const richOf = (html, plain = st.plain) => {
    if (!html || plain) return null;
    const el = renderSanitizedHtml(html, opts);
    return el && (el.textContent.trim() || el.querySelector("img")) ? el : null;
  };
  const bodyText = () => (specHtml || specPlain ? cwText(spec.body) : shownHeld()?.state === "ok" ? cwText(shownHeld().body) : "");
  const seenNote = () => (shownHeld()?.seen === true ? h("div", { class: "cw-mail-seen" }, "This message may now show as read in Mail.") : null);
  function messageContent(rich) {
    const held = shownHeld();
    if (rich) return rich;
    if (specHtml || specPlain) return plainOf(spec.body);
    return held?.state === "ok" ? fetchedOf(held.body) : plainOf(spec.body);
  }
  function drawMsg() {
    const box = ui.msg;
    if (!box) return;
    const drawable = richOf(heldHtml(), false);
    viewBtn.hidden = !(drawable && bodyText().trim());
    viewBtn.textContent = st.plain ? "Show HTML" : "Show text";
    const m = msgState();
    ui.frame?.cwFitStop?.();
    box.replaceChildren();
    if (hasBody()) {
      ui.frame = cwShadow(messageContent(st.plain ? null : drawable), "cw-mail-frame", true, CW_EMAIL_SHADOW_CSS);
      ui.frame.classList.toggle("exp", st.expanded);
      box.append(ui.frame);
      const note = seenNote();
      if (note) box.append(note);
      watchFit();
      return;
    }
    ui.frame = null;
    if (m.state === "loading") box.append(h("div", { class: "cw-mail-msg-load" }, "Loading the message..."));
    else if (m.state === "failed") {
      const failed = h("div", { class: "cw-mail-msg-fail", title: "Tap to try again" }, "Couldn't load the message");
      failed.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        ensureMsg();
      });
      box.append(failed);
    }
    syncMore();
  }
  // `auto` is the mount-time ask, which a host that draws many cards at once and
  // answers only clicks opts out of (`fetchBody: false`).
  function ensureMsg(auto) {
    if (auto && opts?.fetchBody === false) return;
    if (!bodyDirect || typeof opts?.onDirectAction !== "function" || st.folded) return;
    if (specHtml || specPlain) return;
    const held = bodyHeld();
    if (held?.state === "ok") return;
    if (held?.state === "loading") {
      held.p?.then(() => {
        drawMsg();
        syncMore();
      });
      return;
    }
    cwMailBodyAsk(spec, opts, () => {
      drawMsg();
      syncMore();
    });
    drawMsg();
  }

  const replyDirect = cwReplyDirect(spec);
  const readAct = cfg.readAct ?? cwMailRole(spec, "read");
  const canDirect = Boolean(replyDirect) && typeof opts?.onDirectAction === "function";
  const composer = (() => {
    const seg = h(
      "div",
      { class: "cw-seg", hidden: canDirect },
      ...Object.entries(CW_MAIL_MODES).map(([m, label]) => {
        const b = h("button", { class: `cw-seg-btn${st.mode === m ? " active" : ""}`, type: "button", "data-mode": m }, label);
        b.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          setMode(m);
        });
        return b;
      }),
    );
    ui.seg = seg;
    const close = h("button", { class: "cw-mail-x", type: "button", title: "Close reply", "aria-label": "Close reply" }, cwMailIcon("x", 16));
    close.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      setComposer(false);
    });
    const ta = h("textarea", { class: "cw-input cw-draft-body", rows: 4, maxlength: "4000" });
    ta.value = st.body;
    ta.addEventListener("input", () => {
      st.body = ta.value;
      refresh();
    });
    ui.ta = ta;
    const payload = (kind) => () => widgetPrompt("email", spec, { kind, mode: st.mode, to: st.to, cc: st.cc, subject: st.subject, body: st.body });
    const status = h("div", { class: "cw-sent-bar" });
    const markSent = (note) => {
      status.textContent = note;
      status.classList.add("show");
    };
    const draftBtn = cwAction("Draft for me", "", () => widgetPrompt("email", spec, { kind: "ai-draft", mode: st.mode, to: st.to }), opts, () => markSent("Sent draft request to pi"));
    const sendBtn = h("button", { class: "cw-btn cw-primary", type: "button" }, "Send");
    const directHint = canDirect ? h("div", { class: "cw-compose-to" }) : null;
    if (directHint) ui.directHint = directHint;
    if (!cwSendable(opts) && !canDirect) sendBtn.title = "This canvas can't send to pi";
    function refresh() {
      sendBtn.disabled = !(cwSendable(opts) || canDirect) || !st.body.trim();
    }
    const attempt = cwReplyAttempt(sendBtn, ta, cwText(draft.body), replyDirect?.op, opts?.replyNow);
    const sendDirect = async (text) => {
      if (ta.disabled) return;
      cwClearErr(sendBtn);
      const reply = attempt(text);
      if (!reply) return;
      sendBtn.classList.add("cw-busy");
      ta.disabled = sendBtn.disabled = true;
      let r;
      try {
        r = await opts.onDirectAction({ ...replyDirect, text }, { itemId: spec[deckItemId] ?? cwMailItemId(spec), label: "Send reply", section: cwSectionOf(opts), ...reply.meta });
      } catch (err) {
        r = { ok: false, message: err?.message };
      }
      ta.disabled = false;
      sendBtn.classList.remove("cw-busy");
      if (r && r.ok === false) {
        if (cwMayHaveSent(r)) {
          st.body = "";
          ta.value = "";
        }
        refresh();
        cwShowErr(sendBtn, r.message, r.kind);
        return;
      }
      reply.sent();
      memo.sent = text;
      showSent(text);
      st.body = "";
      ta.value = "";
      refresh();
      setComposer(false);
    };
    sendBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.body.trim()) return;
      if (canDirect && st.mode === "reply") return void sendDirect(st.body.trim());
      if (!cwSendable(opts)) return;
      const p = payload("send")();
      if (!p) return;
      if (ta.disabled) return;
      void cwSend(opts, p, e, (busy) => {
        ta.disabled = sendBtn.disabled = seg.inert = busy;
      }, () => {
        st.body = ta.value = "";
        refresh();
        markSent("Sent reply to pi");
      });
    });
    refresh();
    return h("div", { class: "cw-mail-cmp", hidden: true }, h("div", { class: "cw-mail-cmp-top" }, seg, close), ta, directHint, h("div", { class: "cw-mail-cmp-act" }, draftBtn, sendBtn), status);
  })();

  const mailTool = (role, title) => {
    const act = role === "read" ? readAct : cwMailRole(spec, role);
    const prompt = act?.prompt ? () => widgetPrompt("email", spec, { kind: "custom", prompt: act.prompt }) : () => widgetPrompt("email", spec, { kind: role });
    const icon = cwMailIcon(role === "read" ? cfg.readIcon ?? "check" : role);
    const direct = cwMailFolderLocked(spec) ? null : cwMailDirectFor(spec, act?.direct);
    const live = Boolean(direct) && typeof opts?.onDirectAction === "function";
    const btn = direct && typeof cfg.onDirect === "function" && typeof opts?.onDirectAction === "function"
      ? cfg.onDirect(icon, title, { ...act, direct })
      : act?.prompt && cfg.promptButton
        ? cfg.promptButton(icon, title, prompt)
        : direct
          ? cwDirectBtn(icon, "cw-tool", { opts, direct, prompt, itemId: cwMailItemId(spec), name: title, onDone: live ? (r) => markDone(role, title, r, direct) : null })
          : cwPillAction(icon, "cw-tool", prompt, opts);
    btn.title = title;
    btn.setAttribute("aria-label", title);
    (ui.tools ??= new Map()).set(role, btn);
    (ui.names ??= new Map()).set(role, title);
    return btn;
  };

  const clippedBody = () => (ui.frame?.shadowRoot ? ui.frame.shadowRoot.querySelector?.(".cw-clip, .cw-self-clip") ?? null : ui.frame ?? null);
  const bodyFits = (box) => {
    const scroll = box?.scrollHeight;
    const client = box?.clientHeight;
    if (!Number.isFinite(scroll) || !Number.isFinite(client)) return false;
    if (!scroll && !client) return false;
    return scroll <= client + 1;
  };
  const bodyNeedsMore = (box) => {
    if (!box) return !specHtml;
    if (!st.expanded) return bodyFits(box);
    return Number.isFinite(box.scrollHeight) && box.scrollHeight <= CW_MAIL_CLIP_MAX + 1;
  };
  function syncMore() {
    const box = clippedBody();
    const short = bodyNeedsMore(box);
    moreBtn.hidden = !hasBody() || short;
    root.classList.toggle("cw-mail-fits", short);
    return box;
  }
  function watchFit() {
    const box = clippedBody();
    if (!box) return;
    for (const img of box.querySelectorAll?.("img") ?? []) img.addEventListener("load", syncMore, { once: true });
    if (typeof ResizeObserver === "function") {
      ui.fit?.disconnect?.();
      ui.fit = new ResizeObserver(() => syncMore());
      ui.fit.observe(box);
    }
    if (typeof ResizeObserver !== "function") cwFitOnResize(syncMore);
    const fonts = typeof document !== "undefined" ? document.fonts : null;
    fonts?.ready?.then?.(syncMore, () => {});
    syncMore();
  }
  const moreBtn = h("button", { class: "cw-mail-more", type: "button", "aria-expanded": String(st.expanded) }, h("span", {}, st.expanded ? "Show less" : "Show full message"), cwMailIcon("down", 14));
  const viewBtn = h("button", { class: "cw-mail-view", type: "button", hidden: true }, "Show text");
  viewBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    st.plain = !st.plain;
    memo.plain = st.plain;
    drawMsg();
  });
  moreBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    st.expanded = !st.expanded;
    root.classList.toggle("cw-mail-exp", st.expanded);
    ui.frame?.classList.toggle("exp", st.expanded);
    moreBtn.firstChild.textContent = st.expanded ? "Show less" : "Show full message";
    moreBtn.setAttribute("aria-expanded", st.expanded ? "true" : "false");
    syncMore();
  });

  const replyBtn = h("button", { class: "cw-tool cw-mail-reply", type: "button", title: "Reply", "aria-label": "Reply" }, cwMailIcon("reply"));
  replyBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setComposer(true);
  });

  const tools = [];
  if (cfg.showFlag !== false) tools.push(mailTool("flag", "Flag"));
  if (cfg.showRead !== false && readAct) tools.push(mailTool("read", "Mark read"));
  tools.push(mailTool("trash", "Trash"), mailTool("archive", "Archive"), replyBtn);
  const foot = h("div", { class: "cw-mail-foot" }, moreBtn, viewBtn, h("div", { class: "cw-mail-tools" }, ...tools));

  const sourceRow = () => {
    const label = cfg.source ? cwSrcText(cfg.source) : h("span", { class: "cw-src-label" }, account ? h("b", {}, account) : null, account ? " \u00b7 " : "", folder);
    const row = h("div", { class: "cw-src" }, cwMailBadgeIcon(), label);
    const u = cwHref(spec.url) || cwMailOpenHref(spec);
    if (!u) return row;
    const mail = /^message:/i.test(u);
    const label2 = mail ? "Open in Mail" : cwAppLabel(u, cfg.app);
    const open = h("a", { class: `cw-ib cw-mail-open${mail ? " cw-mail-open-mail" : ""}`, href: u, ...(/^https:/i.test(u) ? { target: "_blank" } : {}), rel: "noopener noreferrer", title: label2, "aria-label": label2 }, cwMailIcon("open", 16), mail ? h("span", {}, label2) : null);
    row.append(h("span", { class: "cw-sp" }), open);
    return row;
  };

  const toLine = cwAddrList(spec.to);
  const hasRead = Boolean(cwMailRole(spec, "read"));
  if (hasRead && st.role !== "read" && spec.unread !== false) {
    ui.unread = h("span", { class: "cw-mail-dot", title: "Unread", "aria-label": "Unread" });
    root.classList.add("cw-mail-unread");
  }
  const headRow = h(
    "div",
    { class: "cw-mail-hd" },
    h(
      "div",
      { class: "cw-mail-from" },
      ui.unread ?? null,
      cwAvatar(sender, "#0f6cbd"),
      h("div", { class: "cw-mail-who" }, h("div", { class: "cw-mail-name" }, sender, cwExternal(spec) ? h("span", { class: "cw-mail-ext" }, "External") : null), toLine ? h("div", { class: "cw-mail-to" }, `to ${toLine}`) : null),
      h("div", { class: "cw-mail-when" }, cwMailWhen(spec.date)),
    ),
    h("div", { class: "cw-mail-subj" }, cwLine(spec.subject, 300) || "(no subject)"),
  );

  const doneLine = () => (st.role && st.role !== "read" ? st.done : "");
  const undoBtn = h("button", { class: "cw-mail-fold-undo", type: "button", hidden: true }, "Undo");
  undoBtn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (undoBtn.disabled || undoBtn.classList.contains("cw-busy")) return;
    cwClearErr(undoBtn);
    undoBtn.classList.add("cw-busy");
    undoBtn.disabled = true;
    let r;
    try {
      r = await opts.onDirectAction({ op: "mail.undo", account: st.undoAccount, token: st.undo }, { itemId: cwMailItemId(spec), label: "Undo", section: cwSectionOf(opts) });
    } catch (err) {
      r = { ok: false, message: err?.message };
    }
    undoBtn.classList.remove("cw-busy");
    undoBtn.disabled = false;
    if (r && r.ok === false) {
      cwShowErr(undoBtn, r.message, r.kind);
      return;
    }
    undoDone();
  });
  const foldDone = h("span", { class: "cw-mail-fold-done", hidden: !doneLine() }, doneLine());
  const showBtn = h("button", { class: "cw-ib cw-mail-show", type: "button", title: "Show", "aria-label": "Show" }, cwMailIcon("down", 16));
  const foldRow = h(
    "div",
    { class: "cw-mail-foldrow" },
    cwMailBadgeIcon(),
    foldDone,
    h("span", { class: "cw-mail-fold-subj" }, cwLine(spec.subject, 300) || "(no subject)"),
    h("span", { class: "cw-mail-fold-src" }, cfg.source ? cwLine(cfg.source, 120) : [account, folder].filter(Boolean).join(" \u00b7 ")),
    undoBtn,
    showBtn,
  );
  let src = null;

  function paint() {
    root.classList.toggle("folded", st.folded);
    foldDone.textContent = doneLine();
    foldDone.hidden = !doneLine();
    undoBtn.hidden = !(doneLine() && st.undo && !String(st.op).startsWith("outlook.") && Date.now() < memo.undoUntil && typeof opts?.onDirectAction === "function");
    if (ui.directHint) ui.directHint.textContent = `Replies to ${cwLine(spec.reply?.to ?? from.addr, 254) || "unverified address (send blocked)"}`;
    for (const row of [src, headRow]) {
      row.setAttribute("role", "button");
      row.setAttribute("tabindex", "0");
      row.setAttribute("aria-expanded", String(!st.folded));
    }
    showBtn.setAttribute("aria-expanded", String(!st.folded));
  }

  function setFold(next) {
    const fold = next === true;
    if (fold === st.folded) return;
    const held = root.contains(document.activeElement);
    const from = root.offsetHeight;
    st.folded = fold;
    memo.folded = fold;
    paint();
    if (held) (fold ? showBtn : headRow).focus();
    ensureMsg();
    const to = root.offsetHeight;
    if (!from || !to || typeof root.animate !== "function") return;
    root.style.overflow = "hidden";
    const anim = root.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 160, easing: "ease-out" });
    anim.onfinish = () => {
      root.style.overflow = "";
    };
  }

  function applyDone() {
    if (!st.role) return;
    const btn = ui.tools?.get(st.role);
    if (btn) {
      btn.classList.add("cw-done");
      btn.title = st.role === "read" ? "Read" : "Done";
      if (st.role === "read") btn.setAttribute("aria-label", "Read");
      btn.disabled = true;
    }
    if (st.role === "read") {
      ui.unread?.remove();
      ui.unread = null;
      root.classList.remove("cw-mail-unread");
      return;
    }
    for (const role of ["trash", "archive"]) {
      const other = ui.tools?.get(role);
      if (other && other !== btn) {
        other.disabled = true;
        other.title = "Done";
      }
    }
  }

  function markDone(role, title, result = null, direct = null) {
    const key = cwLine(role, 16).toLowerCase();
    if (!key) return;
    st.role = key;
    st.undo = typeof result?.undo === "string" ? result.undo : "";
    st.undoAccount = cwLine(direct?.account, 32);
    st.op = cwLine(direct?.op, 24);
    st.done = (st.op === "outlook.trash" ? "Moved to Deleted Items" : CW_MAIL_DONE[key]) || cwLine(title, 40) || "Done";
    memo.role = key;
    memo.done = st.done;
    memo.undo = st.undo;
    memo.undoAccount = st.undoAccount;
    memo.undoUntil = st.undo ? Date.now() + CW_UNDO_TTL_MS : 0;
    if (st.undo) setTimeout(paint, CW_UNDO_TTL_MS)?.unref?.();
    setFold(key !== "read");
    paint();
    applyDone();
  }

  function undoDone() {
    st.role = "";
    st.done = "";
    st.undo = "";
    st.undoAccount = "";
    st.op = "";
    memo.role = "";
    memo.done = "";
    memo.undo = "";
    memo.undoAccount = "";
    memo.undoUntil = 0;
    memo.folded = false;
    memo.sent = "";
    for (const role of ["archive", "trash"]) {
      const btn = ui.tools?.get(role);
      if (!btn) continue;
      btn.classList.remove("cw-done");
      btn.disabled = false;
      const name = ui.names?.get(role);
      if (!name) continue;
      btn.title = name;
      btn.setAttribute("aria-label", name);
    }
    setFold(false);
    paint();
    applyDone();
  }

  const headerTap = (e) => {
    if (e.target.closest?.("button, a, input, textarea, select")) return;
    e.preventDefault();
    setFold(!st.folded);
  };
  const headerKey = (e) => {
    if (e.target !== e.currentTarget) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    setFold(!st.folded);
  };

  const sentBox = h("div", { class: "cw-mail-sent", hidden: true });
  function showSent(text) {
    sentBox.hidden = false;
    sentBox.replaceChildren(h("b", {}, "Sent"), h("blockquote", {}, cwText(text)));
  }

  showBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setFold(false);
  });
  foldRow.addEventListener("click", headerTap);

  function draw() {
    src = sourceRow();
    root.append(foldRow, src, headRow, body(), foot, composer, sentBox);
    src.addEventListener("click", headerTap);
    src.addEventListener("keydown", headerKey);
    headRow.addEventListener("click", headerTap);
    headRow.addEventListener("keydown", headerKey);
  }

  setMode(canDirect ? "reply" : CW_MAIL_MODES[draft.mode] ? draft.mode : "reply-all");
  if (draft.subject) st.subject = cwLine(draft.subject, 300);
  if (draft.to) st.to = cwAddrList(draft.to);
  if (draft.cc) st.cc = cwAddrList(draft.cc);
  draw();
  paint();
  applyDone();
  watchFit();
  ensureMsg(true);
  if (memo.sent) showSent(memo.sent);
  root.cwMailStop = () => {
    ui.frame?.cwFitStop?.();
    ui.fit?.disconnect?.();
    ui.fit = null;
  };
  return { root, source: src, foldRow, headRow };
}

function cwEmail(spec, opts) {
  return cwMailParts(spec, opts).root;
}

// ── imessage ──
// iMessage (blue) or SMS (green) bubbles, a Tapback picker on a tap, quick
// replies, and a rounded composer with a circular send.

function cwIMessage(spec, opts) {
  const sms = spec.protocol === "sms";
  const msgs = (Array.isArray(spec.messages) ? spec.messages : []).map((m) => ({ ...m }));
  const st = { picker: null };
  const root = h("div", { class: `cw cw-im${sms ? " sms" : ""}` });

  const head = h("div", { class: "cw-im-head" }, spec.avatarData ? cwAvatar(spec.contact, null, "cw-im-av", spec.avatarData) : spec.avatar ? h("span", { class: "cw-av cw-im-av" }, cwLine(spec.avatar, 4)) : cwAvatar(spec.contact, null, "cw-im-av"), h("div", { class: "cw-im-name" }, cwLine(spec.contact, 80) || "Messages"), h("div", { class: "cw-im-sub" }, `${sms ? "Text Message · SMS" : "iMessage · Mobile"}${spec.sublabel ? ` · ${cwLine(spec.sublabel, 80)}` : ""}`));
  root.append(head);

  const stream = h("div", { class: "cw-im-stream" });
  const pickerFor = (m) => {
    const picker = h("div", { class: "cw-tap-picker" });
    for (const e of CW_TAPS) {
      const on = m.tapback === e;
      picker.append(
        cwPillAction(e, `cw-tap${on ? " on" : ""}`, () => widgetPrompt("imessage", spec, { kind: "tapback", emoji: e, on: !on, text: m.text }), opts, () => {
          m.tapback = on ? "" : e;
          st.picker = null;
          draw();
        }),
      );
    }
    return picker;
  };
  function draw() {
    stream.replaceChildren();
    if (!msgs.length) stream.append(h("div", { class: "cw-empty" }, "No messages yet."));
    msgs.forEach((m, i) => {
      const mine = m.from === "me";
      const row = h("div", { class: `cw-row ${mine ? "me" : "them"}` });
      const bubble = h("div", { class: "cw-bubble", role: "button", tabindex: "0" }, m.tapback ? h("span", { class: "cw-tap-badge" }, cwLine(m.tapback, 8)) : null, cwRich(m.text));
      const toggle = (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        if (!cwSendable(opts)) return;
        st.picker = st.picker === i ? null : i;
        draw();
      };
      bubble.addEventListener("click", toggle);
      bubble.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") toggle(e);
      });
      row.append(bubble);
      if (st.picker === i) row.append(pickerFor(m));
      if (mine && i === msgs.length - 1 && m.delivered) row.append(h("div", { class: "cw-delivered" }, cwLine(m.delivered, 40)));
      stream.append(row);
    });
  }

  const input = h("textarea", { class: "cw-im-input", rows: 1, placeholder: sms ? "Text Message" : "iMessage" });
  input.value = cwText(spec.draft);
  if (!cwSendable(opts)) {
    input.disabled = true;
    input.placeholder = "Reading only";
  }
  const sendBtn = h("button", { class: "cw-im-send", type: "button", title: `Send ${sms ? "SMS" : "iMessage"}`, "aria-label": "Send" }, "↑");
  const refresh = () => {
    const empty = !input.value.trim();
    sendBtn.disabled = !cwSendable(opts);
    sendBtn.textContent = empty ? "Draft for me" : "↑";
    sendBtn.className = empty ? "cw-btn cw-im-draft" : "cw-im-send";
    sendBtn.title = empty ? "Ask pi to draft a reply" : `Send ${sms ? "SMS" : "iMessage"}`;
    sendBtn.setAttribute("aria-label", empty ? "Draft for me" : "Send");
  };
  const fire = (e) => {
    if (input.disabled || !cwSendable(opts)) return;
    const text = input.value.trim();
    if (!text) {
      const p = widgetPrompt("imessage", spec, { kind: "draft" });
      if (p) opts.onSend(p, e);
      return;
    }
    const p = widgetPrompt("imessage", spec, { kind: "send", text });
    if (!p) return;
    void cwSend(opts, p, e, (busy) => {
      input.disabled = sendBtn.disabled = busy;
    }, () => {
      msgs.push({ id: `sent-${Date.now()}`, from: "me", text, delivered: "Sent to pi" });
      if (input.value.trim() === text) input.value = "";
      refresh();
      draw();
    });
  };
  input.addEventListener("input", refresh);
  sendBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    fire(e);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      fire(e);
    }
  });
  refresh();

  const composer = { ta: input, refresh };
  if (spec.quickReplies?.length) root.append(cwQuickReplies(spec.quickReplies, composer));
  root.append(stream, h("div", { class: "cw-im-compose" }, h("div", { class: "cw-im-input-wrap" }, input, sendBtn)));
  draw();
  return root;
}

// -- triage-deck --
// One deck of actionable items from any source, each a card that dismisses
// optimistically, with a source filter, a live count and a 3 s Undo toast.

const CW_SOURCES = {
  slack: ["Slack", "Slack", "#4a154b"],
  teams: ["Teams", "Teams", "#5b5fc7"],
  email: ["Mail", "Mail", "#0f6cbd"],
  outlook: ["Outlook", "Outlook", "#0f6cbd"],
  mail: ["Mail", "Mail", "#0f6cbd"],
  pr: ["PR", "GitHub", "#2da44e"],
  github: ["PR", "GitHub", "#2da44e"],
  issue: ["Issue", "GitHub", "#2da44e"],
  imessage: ["iMsg", "Messages", "#0b84ff"],
  sms: ["iMsg", "Messages", "#2da44e"],
  reminders: ["Reminders", "Reminders", "#e0803a"],
  calendar: ["Calendar", "Calendar", "#0f6cbd"],
};

function cwSource(s) {
  const key = String(s ?? "").toLowerCase();
  const hit = CW_SOURCES[key];
  return hit ? { key, label: hit[0], app: hit[1], color: hit[2] } : { key, label: cwLine(key, 12) || "Item", app: cwLine(key, 12) || "the app", color: "" };
}

const CW_DECK_TONES = 8;

const cwDeckTone = (name) => {
  const key = cwLine(name, 80).toLowerCase();
  let n = 0;
  for (let i = 0; i < key.length; i++) n = (n * 31 + key.charCodeAt(i)) % 100003;
  return key ? `c${(n % CW_DECK_TONES) + 1}` : "";
};

const cwDeckChip = (it) => cwLine(it.workspace, 40) || cwLine(it.account, 40) || cwLine(it.host, 40);

const cwDeckWhen = (value, cls, now = new Date()) => {
  const raw0 = cwLine(value, 60);
  if (CW_SLACK_DATE_ONLY.test(raw0)) {
    const at = cwSlackDate(raw0);
    if (at) {
      const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const days = Math.round((day(now) - day(at)) / 86400000);
      const text = days === 0 ? "Today" : days > 0 && days < 7 ? CW_SLACK_WDAY.format(at) : CW_SLACK_MONTH.format(at);
      return h("time", { class: cls, datetime: raw0 }, text);
    }
  }
  const when = cwSlackWhen(/^\d{13}$/.test(raw0) ? String(Number(raw0) / 1000) : value, now);
  if (when) return h("time", { class: cls, datetime: when.at.toISOString(), title: when.title }, when.text);
  const raw = cwLine(value, 60);
  return raw ? h("span", { class: cls }, raw) : null;
};

const cwDeckOpenLabel = (it, href) => (/^message:/i.test(href) ? "Open in Mail" : cwAppLabel(href, it.source.app));

const CW_DECK_LAYOUT_KEY = "cw-deck-layout";
const CW_DECK_PAST = { archive: "archived", trash: "trashed", read: "read", reply: "replied", flag: "flagged", unflag: "unflagged", done: "handled", toggle: "updated", snooze: "snoozed" };

const cwDeckLayoutOf = (v) => (v === "list" || v === "stack" ? v : "");

function cwDeckLayoutStored() {
  try {
    return cwDeckLayoutOf(window.localStorage.getItem(CW_DECK_LAYOUT_KEY));
  } catch {
    return "";
  }
}

function cwDeckLayoutStore(next) {
  try {
    window.localStorage.setItem(CW_DECK_LAYOUT_KEY, next);
  } catch {}
}

const cwDeckPastWord = (op, label) => CW_DECK_PAST[cwDoneRole(op)] || cwLine(label, 40).toLowerCase();

function cwDeckPeek(text) {
  const body = cwMailSpace(cwMailUnwrap(cleanPlainBody(text)));
  const tokens = [];
  body
    .split("\n")
    .filter(Boolean)
    .slice(0, 3)
    .forEach((line, i) => {
      if (i) tokens.push({ t: "text", v: " " });
      cwMailLineTokens(line, tokens);
    });
  return tokens.map((t) => t.v).join("").slice(0, 320);
}

const CW_DECK_LIVE = new Map();

export function updateWidgetDone(sectionId, done) {
  const key = cwLine(sectionId, 80);
  const live = key ? CW_DECK_LIVE.get(key) : null;
  if (typeof live?.setDone !== "function") return false;
  live.setDone(done);
  return true;
}
// A done id lives for this deck, in memory, until the daemon's own done list
// carries it and then drops it again (an undo from another device): a
// sessionStorage copy would leak one session's handled items into the next
// session's page, since moving between sessions reloads the same tab.
const CW_DECK_DONE = new Set();
const CW_DECK_FLIGHT = new Set();
let CW_DECK_SEQ = 0;

function cwDeckRemember(key) {
  CW_DECK_DONE.add(key);
}

function cwDeckForget(key) {
  CW_DECK_DONE.delete(key);
}

function cwTriageDeck(spec, opts) {
  const items = (Array.isArray(spec.items) ? spec.items : []).map((it, i) => ({ ...it, id: cwLine(it.id, 40) || `item-${i}`, source: cwSource(it.source) }));
  const undoMs = Number.isFinite(opts?.undoMs) ? Math.max(0, opts.undoMs) : 3000;
  const st = { filter: "all", open: null, layout: cwDeckLayoutOf(spec.layout) || cwDeckLayoutStored() || "stack", hidden: new Set(), toast: null, noteTimer: null, pending: new Map(), rows: new Map(), handled: [] };
  const sectionId = cwLine(opts?.sectionId, 80);
  const done = CW_DECK_DONE;
  let held = cwDoneOf(opts?.done);
  let dragged = false;
  const now = opts?.now instanceof Date ? opts.now : new Date();
  const itemKey = (id) => `${sectionId}:${cwLine(id, 40)}`;
  const root = h("div", { class: "cw cw-deck" });
  const count = h("span", { class: "cw-deck-count" });
  const filters = h("div", { class: "cw-deck-filters" });
  const list = h("div", { class: "cw-deck-list" });
  const layoutBtn = h("button", { class: "cw-pill cw-deck-layout", type: "button" });
  layoutBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setLayout(st.layout === "stack" ? "list" : "stack");
  });
  const toastText = h("span", { class: "cw-deck-toast-text" });
  const undo = h("button", { class: "cw-btn cw-deck-undo", type: "button" }, "Undo");
  const toast = h("div", { class: "cw-deck-toast", role: "status", hidden: true }, toastText, undo);

  root.append(
    h(
      "div",
      { class: "cw-head cw-deck-head" },
      h("div", { class: "cw-deck-head-row" }, h("div", { class: "cw-deck-head-l" }, h("h3", { class: "cw-deck-title" }, cwLine(spec.title, 160) || "Triage"), count), layoutBtn),
      spec.subtitle ? h("div", { class: "cw-dim cw-deck-subtitle" }, cwLine(spec.subtitle, 160)) : null,
    ),
    filters,
    list,
    toast,
  );

  function paintLayout() {
    const asList = st.layout === "list";
    layoutBtn.textContent = asList ? "Stack" : "List";
    layoutBtn.title = asList ? "Show the deck as a stack" : "Show the deck as a list";
    layoutBtn.setAttribute("aria-label", layoutBtn.title);
    layoutBtn.setAttribute("aria-pressed", String(!asList));
  }

  function setLayout(next) {
    const wanted = cwDeckLayoutOf(next) || "stack";
    if (wanted === st.layout) return;
    st.layout = wanted;
    st.open = null;
    cwDeckLayoutStore(wanted);
    paintLayout();
    draw();
  }

  const active = () => items.filter((it) => !st.hidden.has(it.id) && !held.has(it.id) && !done.has(itemKey(it.id)) && !CW_DECK_FLIGHT.has(itemKey(it.id)));

  const clearNoteTimer = () => {
    clearTimeout(st.noteTimer);
    st.noteTimer = null;
  };

  const runPending = async (p) => {
    const key = itemKey(p.id);
    CW_DECK_FLIGHT.add(key);
    let r;
    try {
      r = await opts.onDirectAction(p.direct, { itemId: p.id, label: p.label, section: cwSectionOf(opts) });
    } catch (e) {
      r = { ok: false, message: e?.message };
    }
    CW_DECK_FLIGHT.delete(key);
    if (r && r.ok === false) {
      st.hidden.delete(p.id);
      st.handled = st.handled.filter((rec) => rec !== p.rec);
      note(r.message);
      return;
    }
    cwDeckRemember(key);
  };

  const commit = (id) => {
    const p = st.pending.get(id);
    if (!p) return;
    st.pending.delete(id);
    clearTimeout(p.timer);
    if (st.toast?.id === id) st.toast = null;
    runPending(p);
  };

  /** A plain status in the toast slot: no Undo, gone in a few seconds. Never touches a queued action. */
  const note = (message) => {
    clearNoteTimer();
    const t = { id: null, note: cwLine(message, 160) || "That didn't work", undoable: false };
    st.toast = t;
    st.noteTimer = setTimeout(() => {
      st.noteTimer = null;
      if (st.toast === t) st.toast = null;
      draw();
    }, 5000);
    st.noteTimer?.unref?.();
    draw();
  };

  const collapseRow = (it) => {
    const el = st.rows.get(it.id);
    if (!el) return;
    st.rows.delete(it.id);
    const h0 = el.offsetHeight;
    if (!h0 || typeof el.animate !== "function") {
      el.remove();
      return;
    }
    el.classList.add("cw-deck-out");
    el.style.overflow = "hidden";
    const anim = el.animate([{ height: `${h0}px`, opacity: 1 }, { height: "0px", opacity: 0 }], { duration: 160, easing: "ease-out" });
    anim.onfinish = () => el.remove();
  };

  const queueSkip = (it) => {
    if (st.pending.has(it.id)) return;
    st.hidden.add(it.id);
    if (st.open === it.id) st.open = null;
    for (const id of [...st.pending.keys()]) commit(id);
    clearNoteTimer();
    const rec = { id: it.id, word: "kept unread", skip: true };
    st.handled.push(rec);
    const t = { id: it.id, note: `Kept ${cwLine(it.title, 80)} unread`, undoable: true };
    st.toast = t;
    st.noteTimer = setTimeout(() => {
      st.noteTimer = null;
      if (st.toast === t) st.toast = null;
      drawToast();
    }, undoMs);
    st.noteTimer?.unref?.();
    collapseRow(it);
    if (st.layout === "stack") drawList();
    else if (!active().some((x) => st.filter === "all" || x.source.label === st.filter)) drawList();
    drawHead();
    drawToast();
  };

  /**
   * A direct action runs only once its 3 s Undo window closes, or at once when the page hides or a redraw
   * replaces this deck: only Undo cancels, and it tells the daemon to forget the id too. Every item keeps
   * its own window and toast, so a second click commits the older action at once; a failure brings the card back.
   */
  const queueDirect = (it, direct, label) => {
    if (st.pending.has(it.id)) return;
    st.hidden.add(it.id);
    if (st.open === it.id) st.open = null;
    for (const id of [...st.pending.keys()]) commit(id);
    clearNoteTimer();
    const p = { id: it.id, direct, label, timer: null, rec: { id: it.id, word: cwDeckPastWord(direct?.op, label) } };
    st.handled.push(p.rec);
    p.timer = setTimeout(() => {
      st.pending.delete(it.id);
      if (st.toast?.id === it.id) st.toast = null;
      drawToast();
      runPending(p);
    }, undoMs);
    p.timer?.unref?.();
    st.pending.set(it.id, p);
    st.toast = { id: it.id, note: `Handled ${cwLine(it.title, 80)}`, undoable: true };
    collapseRow(it);
    if (st.layout === "stack") drawList();
    else if (!active().some((x) => st.filter === "all" || x.source.label === st.filter)) drawList();
    drawHead();
    drawToast();
  };

  // Leaving the page commits every queued action at once; only Undo cancels, and the listener stays armed for a bfcache restore.
  const flushAll = () => {
    for (const id of [...st.pending.keys()]) commit(id);
  };
  const onHide = () => {
    if (document.visibilityState === "hidden") flushAll();
  };
  const liveKey = sectionId || `#${++CW_DECK_SEQ}`;
  const detach = () => {
    window.removeEventListener("pagehide", flushAll);
    document.removeEventListener("visibilitychange", onHide);
    observer?.disconnect();
    if (CW_DECK_LIVE.get(liveKey) === live) CW_DECK_LIVE.delete(liveKey);
  };
  const live = { flush: flushAll, off: detach, setDone: (marks) => {
    const before = held;
    held = cwDoneOf(marks);
    for (const it of items) {
      if (before.has(it.id) && !held.has(it.id)) {
        CW_DECK_DONE.delete(itemKey(it.id));
        st.hidden.delete(it.id);
      }
    }
    updateRows();
  } };

  function updateRows() {
    const open = st.rows.get(st.open);
    const shown = shownNow();
    const index = shown.findIndex((it) => it.id === st.open);
    if (index < 0 || !open?.querySelector('.cw-mail-cmp:not([hidden])')) return draw();
    drawHead();
    drawToast();
    if (st.layout === "stack") return;
    for (const [id, row] of st.rows) {
      if (row === open) continue;
      row.remove();
      st.rows.delete(id);
    }
    for (const [i, it] of shown.entries()) {
      if (i === index) continue;
      const row = card(it);
      st.rows.set(it.id, row);
      list.insertBefore(row, i < index ? open : null);
    }
  }
  let attached = false;
  const observer =
    typeof MutationObserver === "function" && typeof document !== "undefined" && document.body
      ? new MutationObserver(() => {
          if (root.isConnected) {
            attached = true;
            return;
          }
          if (!attached) return;
          flushAll();
          detach();
        })
      : null;
  if (typeof window !== "undefined" && window?.addEventListener) {
    const prev = CW_DECK_LIVE.get(liveKey);
    prev?.flush();
    prev?.off();
    CW_DECK_LIVE.set(liveKey, live);
    window.addEventListener("pagehide", flushAll);
    document.addEventListener("visibilitychange", onHide);
    observer?.observe(document.body, { childList: true, subtree: true });
  }

  undo.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const t = st.toast;
    if (!t) return;
    if (t.undoable && t.id) {
      const p = st.pending.get(t.id);
      const skipped = p ? null : (st.handled.find((rec) => rec.skip && rec.id === t.id) ?? null);
      if (p) {
        clearTimeout(p.timer);
        st.pending.delete(t.id);
        st.handled = st.handled.filter((rec) => rec !== p.rec);
      } else if (skipped) {
        st.handled = st.handled.filter((rec) => rec !== skipped);
      }
      if (!skipped && typeof opts?.onUndone === "function") Promise.resolve(opts.onUndone({ itemId: t.id, section: cwSectionOf(opts) })).catch(() => {});
      cwDeckForget(itemKey(t.id));
      st.hidden.delete(t.id);
    }
    clearNoteTimer();
    st.toast = null;
    draw();
  });

  const filterPill = (key, label) => {
    const on = st.filter === key;
    const b = h("button", { class: `cw-pill cw-deck-filter${on ? " on" : ""}`, type: "button", "aria-pressed": String(on) }, label);
    b.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      st.filter = key;
      draw();
    });
    return b;
  };

  const isMail = (it) => it.source.key === "email" || it.source.key === "mail" || it.source.key === "outlook";

  function inlineFor(it, deep = false) {
    const acts = Array.isArray(it.actions) ? it.actions : [];
    const slots = isMail(it)
      ? [["trash", "trash", "Trash"], ...(deep ? [["read", "check", "Mark read"]] : []), ["archive", "archive", "Archive"]]
      : [["read", "check", "Mark read"], ["reply", "reply", "Reply"]];
    const used = new Set();
    const out = [];
    for (const [match, icon, label] of slots) {
      const want = [match, label.toLowerCase()];
      const hit = acts.find((a) => {
        if (!a || used.has(a)) return false;
        const role = String(a.role ?? "").trim().toLowerCase();
        const name = String(a.label ?? "").trim().toLowerCase();
        return want.includes(role) || want.includes(name);
      });
      if (!hit) continue;
      if (cwMailFolderLocked(it) && !hit.prompt) continue;
      used.add(hit);
      out.push({ icon, label, act: hit });
    }
    return out;
  }

  const editors = new Map();
  let activeEditor;
  const showEditor = (editor, btn, focus) => {
    const host = btn.closest(".cw-deck-item, .cw-deck-stack");
    if (!host) return;
    activeEditor?.trigger.setAttribute("aria-expanded", "false");
    activeEditor?.el.remove();
    activeEditor = editor;
    editor.trigger = btn;
    btn.setAttribute("aria-expanded", "true");
    host.append(editor.el);
    if (focus) editor.ta.focus();
  };
  function promptButton(it, face, cls, label, prompt) {
    if (!prompt || !cwSendable(opts)) return cwDirectBtn(face, cls, { opts });
    const key = JSON.stringify([it.id, label, prompt()]);
    const btn = h("button", { class: cls, type: "button", "aria-expanded": "false" }, face);
    if (activeEditor && editors.get(key) === activeEditor) activeEditor.next = btn;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (editors.get(key)?.ta.disabled) return;
      if (editors.has(key)) return showEditor(editors.get(key), btn, true);
      const fill = prompt();
      const cancel = h("button", { class: "cw-btn", type: "button" }, "Cancel");
      const composer = cwComposer(opts, {
        placeholder: "Instruction for pi", label: "Send", fill, extras: cancel,
        send: (text) => text,
        onSent: () => {
          editors.delete(key);
          if (activeEditor === composer) activeEditor = null;
          st.hidden.add(it.id);
          if (st.open === it.id) st.open = null;
          st.handled.push({ id: it.id, word: "handled" });
          updateRows();
        },
      });
      composer.ta.setAttribute("aria-label", `${label}: instruction for pi`);
      editors.set(key, composer);
      cancel.addEventListener("click", () => {
        if (composer.ta.disabled) return;
        editors.delete(key);
        activeEditor = null;
        composer.el.remove();
        composer.trigger.setAttribute("aria-expanded", "false");
        composer.trigger.focus();
      });
      showEditor(composer, btn, true);
    });
    return btn;
  }

  function inlineBtn(it, slot, asText = false) {
    const { icon, label, act } = slot;
    const cls = asText ? `cw-btn cw-deck-stack-btn cw-deck-stack-${icon}` : `cw-deck-ia-btn cw-deck-ia-${icon}`;
    const face = asText ? label : cwMailIcon(icon, 20);
    if (slot.skip) {
      const btn = h("button", { class: cls, type: "button" }, face);
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        queueSkip(it);
      });
      btn.title = label;
      btn.setAttribute("aria-label", label);
      return btn;
    }
    const prompt = act?.prompt ? () => widgetPrompt("triage-deck", it, { kind: "custom", prompt: act.prompt }) : null;
    const direct = cwMailFolderLocked(it) ? null : cwMailDirectFor(it, act.direct);
    let btn;
    if (direct && typeof opts?.onDirectAction === "function") {
      btn = h("button", { class: cls, type: "button" }, face);
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (btn.disabled) return;
        queueDirect(it, direct, label);
      });
    } else {
      btn = promptButton(it, face, cls, label, prompt);
    }
    btn.title = label;
    btn.setAttribute("aria-label", label);
    return btn;
  }

  const KEEP_UNREAD = { icon: "keepunread", label: "Keep Unread", skip: true };

  function stackBtns(it) {
    const inline = inlineFor(it, true);
    if (!isMail(it)) return inline.map((slot) => inlineBtn(it, slot, true));
    const slotFor = (icon) => inline.find((s) => s.icon === icon) ?? null;
    return [slotFor("check"), KEEP_UNREAD, slotFor("archive")].filter(Boolean).map((slot) => inlineBtn(it, slot, true));
  }

  function mailSpecOf(it) {
    // A row that carries no account still names one in its own mail actions:
    // that is the account the card's message lives on.
    const actAccount = (Array.isArray(it.actions) ? it.actions : [])
      .map((a) => a?.direct)
      .find((d) => d && typeof d.op === "string" && d.op.startsWith("mail.") && String(d.id) === String(it.id) && cwText(d.account).trim());
    const mailAccount = cwText(it.account ?? it.mailbox).trim() || cwText(actAccount?.account).trim();
    return {
      [deckItemId]: it.id,
      from: { name: it.from || "" },
      subject: it.title,
      date: it.at,
      summary: it.summary,
      body: it.body,
      bodyHtml: it.bodyHtml,
      url: it.url,
      ...(it.messageId !== undefined ? { messageId: it.messageId } : {}),
      ...(it.unread === undefined ? {} : { unread: it.unread }),
      to: it.to,
      id: it.id,
      ...(mailAccount ? { account: mailAccount } : {}),
      ...(it.folder ? { folder: it.folder } : {}),
      ...(it.reply ? { reply: it.reply } : {}),
      actions: Array.isArray(it.actions) ? it.actions : [],
    };
  }

  function mailCard(it) {
    const mailSpec = mailSpecOf(it);
    const read = inlineFor(it, true).find((slot) => slot.label === "Mark read") ?? null;
    const parts = cwMailParts(mailSpec, opts, {
      cls: "cw-mail cw-deck-mail",
      expanded: true,
      source: it.host || it.source.label,
      app: it.source.app,
      showFlag: Boolean(cwMailRole(mailSpec, "flag")),
      showRead: Boolean(read),
      readAct: read?.act,
      readIcon: "readopen",
      promptButton: (icon, title, prompt) => promptButton(it, icon, "cw-tool", title, prompt),
      onDirect: (icon, title, act) => {
        const b = h("button", { class: "cw-tool cw-deck-ia-btn", type: "button" }, icon);
        b.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          queueDirect(it, act.direct, title);
        });
        return b;
      },
    });
    const close = () => {
      const b = h("button", { class: "cw-ib cw-deck-collapse", type: "button", title: "Close", "aria-label": "Close" }, cwMailIcon("up", 16));
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        st.open = null;
        draw();
      });
      return b;
    };
    parts.source.append(close());
    parts.foldRow.append(close());
    return parts.root;
  }

  function detail(it, skip) {
    const box = h("div", { class: "cw-deck-detail" });
    const full = cwText(it.body).trim() || cwText(it.summary).trim();
    if (full) box.append(h("div", { class: "cw-deck-full" }, ...cwParas(full)));
    const deeper = actsFor(it, skip);
    if (deeper) box.append(deeper);
    const href = cwHttpsHref(it.url) || cwMailOpenHref(it);
    if (href) {
      const mail = /^message:/i.test(href);
      const label = cwDeckOpenLabel(it, href);
      box.append(h("a", { class: `cw-ib cw-deck-open${mail ? " cw-deck-open-mail" : ""}`, href, ...(mail ? {} : { target: "_blank" }), rel: "noopener noreferrer", title: label, "aria-label": label }, cwMailIcon("open", 16), h("span", {}, label)));
    }
    return box.childElementCount ? box : null;
  }

  function actsFor(it, skip = []) {
    const acts = h("div", { class: "cw-deck-acts" });
    for (const a of Array.isArray(it.actions) ? it.actions : []) {
      if (skip.includes(a)) continue;
      const label = cwLine(a?.label, 40) || "Open";
      const cls = `cw-pill cw-deck-act${a?.direct ? " cw-direct" : ""}${a?.style === "primary" ? " cw-primary" : ""}`;
      const prompt = a?.prompt ? () => widgetPrompt("triage-deck", it, { kind: "custom", prompt: a.prompt }) : null;
      const direct = cwMailFolderLocked(it) ? null : cwMailDirectFor(it, a?.direct);
      if (direct && typeof opts?.onDirectAction === "function") {
        const btn = h("button", { class: cls, type: "button" }, label);
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (btn.disabled) return;
          queueDirect(it, direct, cwLine(label, 40));
        });
        acts.append(btn);
        continue;
      }
      acts.append(promptButton(it, label, cls, label, prompt));
    }
    return acts.children.length ? acts : null;
  }

  function card(it) {
    const open = st.open === it.id;
    const inline = inlineFor(it);
    if (open && isMail(it)) {
      const el = h("div", { class: "cw-deck-item open" }, mailCard(it));
      const drawn = new Set(inlineFor(it, true).map((slot) => slot.act));
      const skip = Array.isArray(it.actions) ? it.actions.filter((a) => a && (a.role || drawn.has(a))) : [];
      const deeper = actsFor(it, skip);
      if (deeper) el.append(h("div", { class: "cw-deck-detail cw-deck-more" }, deeper));
      return el;
    }
    const row = h(
      "div",
      { class: "cw-deck-row", role: "button", tabindex: "0", "aria-expanded": String(open) },
      cwAvatar(it.from || it.source.label, cwDeckTone(it.from || it.source.label), "cw-deck-av", it.avatarData),
      h(
        "div",
        { class: "cw-deck-meta" },
        h(
          "div",
          { class: "cw-deck-top" },
          h(
            "div",
            { class: "cw-deck-who-row" },
            h("b", { class: "cw-deck-who" }, cwLine(it.from, 80) || it.source.label),
            it.badge ? h("span", { class: "cw-deck-badge" }, cwLine(it.badge, 160)) : null,
            cwDeckChip(it) ? h("span", { class: "cw-deck-chip" }, cwDeckChip(it)) : null,
          ),
          it.at ? cwDeckWhen(it.at, "cw-deck-at", now) : null,
        ),
        h("div", { class: "cw-deck-subj" }, cwLine(it.title, 300)),
        h("div", { class: "cw-deck-sum" }, cwSourceIcon(it.source.key, 14), h("span", { class: "cw-deck-sum-text" }, cwLine(it.summary, 400))),
      ),
      inline.length ? h("div", { class: "cw-deck-ia" }, ...inline.map((slot) => inlineBtn(it, slot))) : null,
    );
    const toggle = (e) => {
      e?.preventDefault?.();
      st.open = st.open === it.id ? null : it.id;
      draw();
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter" || e.key === " ") toggle(e);
    });
    return h("div", { class: `cw-deck-item${open ? " open" : ""}` }, row, open ? detail(it, inline.map((slot) => slot.act)) : null);
  }

  function drawHead() {
    const n = active().length;
    count.textContent = n ? `${n} left` : "";
    const labels = [];
    for (const it of items) if (!labels.includes(it.source.label)) labels.push(it.source.label);
    filters.hidden = labels.length < 2;
    filters.replaceChildren(...(filters.hidden ? [] : [filterPill("all", `All (${n})`), ...labels.map((label) => filterPill(label, label))]));
  }

  function drawToast() {
    toast.hidden = !st.toast;
    toastText.textContent = st.toast ? st.toast.note : "";
    undo.hidden = !st.toast?.undoable;
  }

  const shownNow = () => active().filter((it) => st.filter === "all" || it.source.label === st.filter);

  const topItem = () => shownNow()[0] ?? null;

  const swipeRole = (it, right) => (isMail(it) ? (right ? "read" : "archive") : right ? "archive" : "trash");

  function deckSlot(it, role) {
    if (typeof opts?.onDirectAction !== "function") return null;
    const usable = (slot) => {
      const direct = cwMailFolderLocked(it) ? null : cwMailDirectFor(it, slot.act?.direct);
      return direct ? { direct, label: slot.label } : null;
    };
    const known = inlineFor(it, true).find((slot) => slot.icon === (role === "read" ? "check" : role));
    if (known) return usable(known);
    const act = (Array.isArray(it.actions) ? it.actions : []).find((a) => String(a?.role ?? "").trim().toLowerCase() === role);
    if (!act) return null;
    return usable({ icon: role, label: cwLine(act.label, 40) || (role === "archive" ? "Archive" : role === "read" ? "Mark read" : "Trash"), act });
  }

  function tallyText() {
    const counts = new Map();
    for (const rec of st.handled) counts.set(rec.word, (counts.get(rec.word) ?? 0) + 1);
    return [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([word, n]) => `${n} ${word}`)
      .join(", ");
  }

  function doneBox() {
    const tally = tallyText();
    return h("div", { class: "cw-deck-done" }, h("b", {}, "All caught up"), tally ? h("span", { class: "cw-deck-done-count" }, tally) : null);
  }

  function stackHead(it) {
    return h(
      "div",
      { class: "cw-deck-stack-hd" },
      cwAvatar(it.from || it.source.label, cwDeckTone(it.from || it.source.label), "cw-deck-av", it.avatarData),
      h(
        "div",
        { class: "cw-deck-stack-who-row" },
        h("b", { class: "cw-deck-stack-who" }, cwLine(it.from, 80) || it.source.label),
        it.badge ? h("span", { class: "cw-deck-badge" }, cwLine(it.badge, 160)) : null,
        cwDeckChip(it) ? h("span", { class: "cw-deck-chip" }, cwDeckChip(it)) : null,
      ),
      it.at ? cwDeckWhen(it.at, "cw-deck-stack-at", now) : null,
    );
  }

  function stackPeek(it) {
    const own = cwText(it.body).trim();
    if (own) return cwDeckPeek(own);
    if (!isMail(it)) return "";
    const spec = mailSpecOf(it);
    const body = cwMailBodyHeld(spec) ?? cwMailBodyTextHeld(spec);
    return body?.state === "ok" ? cwDeckPeek(body.body) : "";
  }

  function wireSwipe(el, it, stamp) {
    let drag = null;
    const widthOf = () => el.getBoundingClientRect?.().width || el.offsetWidth || 300;
    const calm = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const reach = () => widthOf() * 0.35;
    const flingReach = () => Math.max(40, widthOf() * 0.12);
    const mine = (e) => !drag || e.pointerId == null || e.pointerId === drag.id;
    const mark = (role, show) => {
      if (!role || show <= 0) {
        stamp.hidden = true;
        stamp.style.opacity = "";
        return;
      }
      stamp.hidden = false;
      stamp.textContent = role === "archive" ? "ARCHIVE" : role === "read" ? "READ" : "TRASH";
      stamp.className = `cw-deck-stack-stamp cw-deck-stack-stamp-${role}`;
      stamp.style.opacity = String(Math.min(1, show).toFixed(2));
    };
    const settle = () => {
      el.classList.remove("cw-deck-dragging");
      el.style.transform = "";
      mark("", 0);
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.isPrimary === false && drag?.axis === "x") {
        const stealing = drag.id;
        drag = null;
        dragged = false;
        settle();
        if (stealing != null) {
          try {
            el.releasePointerCapture?.(stealing);
          } catch {}
        }
        return;
      }
      if (e.button > 0 || e.isPrimary === false || drag) return;
      if (e.target !== el && e.target.closest?.("button, a, input, textarea, select, [data-cw-zoomed], [data-cw-scroll-x]")) return;
      dragged = false;
      drag = { id: e.pointerId ?? null, x: e.clientX || 0, y: e.clientY || 0, dx: 0, t: Date.now(), axis: "", target: e.target };
    });
    el.addEventListener("pointermove", (e) => {
      if (!drag || !mine(e)) return;
      if (drag.target?.closest?.("[data-cw-zoomed], [data-cw-scroll-x]")) {
        drag = null;
        return;
      }
      const dx = (e.clientX || 0) - drag.x;
      const dy = (e.clientY || 0) - drag.y;
      if (!drag.axis) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          drag = null;
          return;
        }
        drag.axis = "x";
        dragged = true;
        el.classList.add("cw-deck-dragging");
        if (drag.id != null) {
          try {
            el.setPointerCapture?.(drag.id);
          } catch {}
        }
      }
      drag.dx = dx;
      const role = swipeRole(it, dx >= 0);
      const slot = deckSlot(it, role);
      const held = slot ? dx : Math.max(-24, Math.min(24, dx));
      el.style.transform = calm() ? `translateX(${held}px)` : `translateX(${held}px) rotate(${held / 40}deg)`;
      mark(slot ? role : "", slot ? Math.abs(dx) / reach() : 0);
      e.preventDefault?.();
    });
    const release = () => {
      if (!drag) return;
      const moved = drag;
      drag = null;
      settle();
      if (moved.axis !== "x") return;
      const ms = Math.max(1, Date.now() - moved.t);
      const speed = Math.abs(moved.dx) / ms;
      const past = Math.abs(moved.dx) >= reach() || (ms >= 16 && Math.abs(moved.dx) >= flingReach() && speed > 0.6);
      if (!past) return;
      const slot = deckSlot(it, swipeRole(it, moved.dx >= 0));
      if (!slot) return;
      queueDirect(it, slot.direct, slot.label);
    };
    el.addEventListener("pointerup", (e) => {
      if (!mine(e)) return;
      release();
    });
    el.addEventListener("pointercancel", (e) => {
      if (!mine(e)) return;
      drag = null;
      dragged = false;
      settle();
    });
  }

  function stackTop(it) {
    const el = h("div", {
      class: "cw-deck-stack-card cw-deck-stack-top",
      role: "button",
      tabindex: "0",
      "aria-expanded": "false",
      "aria-keyshortcuts": "ArrowLeft ArrowRight Enter",
      "aria-label": cwLine([it.from || it.source.label, it.title].filter(Boolean).join(": "), 200),
    });
    el.append(stackHead(it), h("div", { class: "cw-deck-stack-subj" }, cwLine(it.title, 300)));
    if (cwText(it.summary).trim()) el.append(h("div", { class: "cw-deck-stack-sum" }, cwSourceIcon(it.source.key, 14), h("span", { class: "cw-deck-stack-sum-text" }, cwLine(it.summary, 400))));
    const peek = stackPeek(it);
    if (peek) el.append(h("div", { class: "cw-deck-stack-peek" }, peek));
    const btns = stackBtns(it);
    const stamp = h("div", { class: "cw-deck-stack-stamp", hidden: true });
    const wrap = h("div", { class: "cw-deck-stack-wrap", "data-cw-hswipe": "" }, el, btns.length ? h("div", { class: "cw-deck-stack-btns" }, ...btns) : null, stamp);
    const open = (e) => {
      e?.preventDefault?.();
      st.open = it.id;
      draw();
    };
    el.addEventListener("click", (e) => {
      if (dragged || !list.contains(el)) {
        dragged = false;
        return;
      }
      if (e.target !== el && e.target.closest?.("button, a")) return;
      open(e);
    });
    el.addEventListener("keydown", (e) => {
      if (e.target !== el) return;
      if (e.key === "Enter" || e.key === " ") open(e);
    });
    wireSwipe(wrap, it, stamp);
    return wrap;
  }

  function drawStack(shown) {
    const top = shown[0];
    dragged = false;
    const stack = h("div", { class: "cw-deck-stack" });
    if (st.open === top.id) {
      const el = card(top);
      st.rows.set(top.id, el);
      stack.append(el);
      list.append(stack);
      return;
    }
    const behind = shown.slice(1, 3);
    for (let i = behind.length - 1; i >= 0; i--) stack.append(h("div", { class: `cw-deck-stack-card cw-deck-stack-${i + 2}`, "aria-hidden": "true" }, stackHead(behind[i])));
    stack.append(stackTop(top));
    list.append(stack);
    const mail = isMail(top) ? mailSpecOf(top) : null;
    const body = mail ? (cwMailBodyHeld(mail) ?? cwMailBodyTextHeld(mail)) : null;
    if (mail && opts?.fetchBody !== false && !cwText(top.body).trim() && !cwText(top.bodyHtml).trim() && body?.state !== "ok" && body?.state !== "failed") {
      const id = top.id;
      cwMailBodyAsk(
        mail,
        opts,
        () => {
          if (st.layout === "stack" && st.open == null && topItem()?.id === id && !list.querySelector(".cw-deck-dragging")) drawList();
        },
        { html: false },
      );
    }
  }

  function drawList() {
    const focused = list.contains(document.activeElement);
    if (activeEditor) activeEditor.next = null;
    st.rows.clear();
    for (const card of list.querySelectorAll(".cw-mail")) card.cwMailStop?.();
    list.replaceChildren();
    const live = active();
    const shown = live.length ? shownNow() : [];
    if (!live.length) list.append(doneBox());
    else if (!shown.length) list.append(h("div", { class: "cw-empty" }, "Nothing left in this filter."));
    else if (st.layout === "stack") drawStack(shown);
    else
      for (const it of shown) {
        const el = card(it);
        st.rows.set(it.id, el);
        list.append(el);
      }
    if (activeEditor?.next) showEditor(activeEditor, activeEditor.next, focused);
    else activeEditor = null;
    if (focused && !list.contains(document.activeElement)) list.querySelector(".cw-deck-stack-top")?.focus?.({ preventScroll: true });
  }

  function draw() {
    drawHead();
    drawToast();
    drawList();
  }

  const keyFree = (e) => {
    const t = e.target;
    if (!t || t === root) return true;
    const tagName = String(t.tagName ?? "").toLowerCase();
    if (tagName === "input" || tagName === "textarea" || tagName === "select" || t.isContentEditable) return false;
    return typeof t.closest !== "function" || !t.closest("button, a, input, textarea, select, [contenteditable=true]");
  };

  const focusTop = () => list.querySelector(".cw-deck-stack-top")?.focus?.({ preventScroll: true });

  root.addEventListener("keydown", (e) => {
    if (st.layout !== "stack") return;
    if (e.key === "Escape") {
      if (st.open == null) return;
      const t = e.target;
      if (t?.isContentEditable || /^(input|textarea|select)$/i.test(t?.tagName ?? "")) return;
      e.preventDefault();
      st.open = null;
      draw();
      focusTop();
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (e.repeat) return;
    if (!keyFree(e)) return;
    const top = topItem();
    const slot = top ? deckSlot(top, swipeRole(top, e.key === "ArrowRight")) : null;
    if (!slot) return;
    e.preventDefault();
    queueDirect(top, slot.direct, slot.label);
    focusTop();
  });

  paintLayout();
  draw();
  return root;
}

// -- reminders --
// A list of reminders with a circular checkbox that toggles directly, due
// pills (overdue red, today amber), a snooze chip and an optional composer.

function cwReminders(spec, opts) {
  const items = (Array.isArray(spec.items) ? spec.items : []).map((it, i) => ({ ...it, id: cwLine(it.id, 40) || `rem-${i}`, done: it.done === true }));
  const st = { filter: "all" };
  const root = h("div", { class: "cw cw-reminders" });
  const count = h("span", { class: "cw-pill cw-rem-count" });
  const filters = h("div", { class: "cw-deck-filters cw-rem-filters" });
  const list = h("div", { class: "cw-rem-list" });
  const addRow = h("div", { class: "cw-rem-add" });

  root.append(
    h("div", { class: "cw-head cw-rem-head" }, h("h3", { class: "cw-rem-heading" }, cwLine(spec.title, 160) || "Reminders"), spec.list ? h("span", { class: "cw-pill cw-rem-listname" }, cwLine(spec.list, 60)) : null, count),
    filters,
    list,
  );
  if (spec.canAdd) root.append(addRow);

  const openCount = () => items.filter((it) => !it.done).length;
  const countUp = () => {
    const n = openCount();
    count.textContent = n ? `${n} open` : "All done";
  };

  const dueClass = (it) => (it.overdue ? "over" : /today/i.test(String(it.due ?? "")) ? "today" : "later");

  const filterPill = (key, label) => {
    const on = st.filter === key;
    const b = h("button", { class: `cw-pill cw-deck-filter${on ? " on" : ""}`, type: "button", "aria-pressed": String(on) }, label);
    b.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      st.filter = key;
      draw();
    });
    return b;
  };

  function row(it) {
    const el = h("div", { class: `cw-rem${it.done ? " done" : ""}` });
    const canDirect = Boolean(it.direct) && typeof opts?.onDirectAction === "function";
    const hasPrompt = Boolean(it.prompt) && cwSendable(opts);
    // Only Complete runs `direct`; a reopen is a prompt, or the control is off,
    // so un-checking never repeats the op the daemon already ran.
    const usable = () => (canDirect && !it.done) || hasPrompt;
    const chk = h("button", { class: "cw-chk", type: "button" });
    const body = h("div", { class: "cw-rem-body" }, h("div", { class: "cw-rem-title" }, cwLine(it.title, 300)));
    const err = cwErrSlot(body);
    const paint = () => {
      el.classList.toggle("done", it.done);
      chk.textContent = it.done ? "\u2713" : "";
      chk.setAttribute("aria-pressed", String(it.done));
      chk.title = it.done ? "Reopen" : "Complete";
      chk.disabled = !usable();
      if (chk.disabled) chk.title = "This canvas can't run that here";
    };
    chk.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (chk.disabled) return;
      const before = it.done;
      const direct = canDirect && !before ? it.direct : null;
      if (!direct) {
        if (!hasPrompt) return;
        return cwSend(opts, it.prompt, e, (busy) => {
          chk.disabled = busy;
        }, () => {
          it.done = !before;
          paint();
          countUp();
        });
      }
      it.done = !before;
      paint();
      countUp();
      err.clear();
      chk.classList.add("cw-busy");
      chk.disabled = true;
      let r;
      try {
        r = await opts.onDirectAction(direct, { itemId: it.id, label: "Complete", section: cwSectionOf(opts) });
      } catch (failure) {
        r = { ok: false, message: failure?.message };
      }
      chk.classList.remove("cw-busy");
      if (r && r.ok === false) {
        it.done = before;
        paint();
        countUp();
        err.show(r.message);
        return;
      }
      paint();
    });

    const sub = h("div", { class: "cw-rem-sub" });
    if (it.due) sub.append(h("span", { class: `cw-due ${dueClass(it)}` }, cwLine(it.due, 80)));
    if (it.list) sub.append(h("span", { class: "cw-pill cw-rem-tag" }, cwLine(it.list, 60)));
    if (it.priority) sub.append(h("span", { class: `cw-rem-pri ${it.priority}`, title: `${it.priority === "high" ? "High" : it.priority === "low" ? "Low" : "Medium"} priority` }, it.priority === "high" ? "!!" : "!"));
    if (!it.done) {
      const snooze = h("button", { class: "cw-mini", type: "button", title: "Snooze to tomorrow 8 AM" }, "Tomorrow 8 AM");
      if (!cwSendable(opts)) snooze.disabled = true;
      snooze.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!cwSendable(opts)) return;
        opts.onSend(`Snooze the reminder "${cwLine(it.title, 120)}" to tomorrow 8 AM.`, e);
      });
      sub.append(snooze);
    }

    body.append(sub, it.notes ? h("div", { class: "cw-rem-notes" }, cwLine(it.notes, 400)) : null);
    el.append(chk, body);
    paint();
    return el;
  }

  function draw() {
    const lists = [];
    for (const it of items) if (it.list && !lists.includes(it.list)) lists.push(it.list);
    filters.hidden = lists.length < 2;
    filters.replaceChildren(...(filters.hidden ? [] : [filterPill("all", "All"), ...lists.map((l) => filterPill(l, l))]));
    const shown = items.filter((it) => st.filter === "all" || it.list === st.filter);
    list.replaceChildren();
    if (!shown.length) list.append(h("div", { class: "cw-empty" }, items.length ? "No reminders in this list." : "No reminders."));
    for (const it of shown) list.append(row(it));
    if (!addRow.childElementCount) {
      const input = h("input", { class: "cw-rem-add-input", type: "text", placeholder: "+ Add reminder\u2026" });
      const add = h("button", { class: "cw-btn cw-primary cw-rem-add-btn", type: "button" }, "Add");
      if (!cwSendable(opts)) {
        input.disabled = true;
        add.disabled = true;
      }
      const commit = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const text = input.value.trim();
        if (!text || !cwSendable(opts)) return;
        void cwSend(opts, `Add a reminder: "${text}"${spec.list ? ` (list: ${cwLine(spec.list, 60)})` : ""}`, e, (busy) => {
          input.disabled = add.disabled = busy;
        }, () => {
          if (input.value.trim() === text) input.value = "";
        });
      };
      add.addEventListener("click", commit);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") commit(e);
      });
      addRow.append(input, add);
    }
    countUp();
  }

  draw();
  return root;
}

// -- calendar --
// A time rail of events: a colour bar, the Now / countdown pill, Join, RSVP
// pills (direct where the spec carries one) and a Prep brief button.

const CW_RSVP = [
  ["accept", "Accept", "accepted"],
  ["maybe", "Maybe", "tentative"],
  ["decline", "Decline", "declined"],
];

function cwCalendar(spec, opts) {
  const events = (Array.isArray(spec.events) ? spec.events : []).map((ev, i) => ({ ...ev, id: cwLine(ev.id, 40) || `ev-${i}` }));
  const st = { open: null };
  const root = h("div", { class: "cw cw-cal" });
  const list = h("div", { class: "cw-cal-list" });
  root.append(h("div", { class: "cw-head cw-cal-head" }, h("h3", { class: "cw-cal-title" }, cwLine(spec.title, 160) || "Schedule"), spec.date ? h("span", { class: "cw-pill cw-cal-date" }, cwLine(spec.date, 80)) : null));
  root.append(list);

  const when = (ev) => {
    const start = cwLine(ev.start, 20);
    const end = cwLine(ev.end, 20);
    return `${start}${end ? `-${end}` : ""}`;
  };

  function row(ev) {
    const open = st.open === ev.id;
    const bar = h("div", { class: "cw-ev-bar", style: `background:${cwHex(ev.color) || cwTone(ev.color) || "var(--cw-accent)"}` });
    const time = h("div", { class: "cw-ev-time" }, h("b", {}, cwLine(ev.start, 20)), cwLine(ev.end, 20));
    const badge = ev.now
      ? h("span", { class: "cw-now" }, cwLine(ev.countdown, 40) ? `Now \u00b7 ${cwLine(ev.countdown, 40)}` : "Now")
      : ev.countdown
        ? h("span", { class: "cw-now cw-soon" }, cwLine(ev.countdown, 40))
        : null;
    const head = h("div", { class: "cw-ev-head" }, h("div", { class: "cw-ev-title" }, cwLine(ev.title, 300), badge));
    const meta = [cwLine(ev.calendar, 60), (ev.attendees || []).map((a) => cwLine(a, 80)).filter(Boolean).join(", ")].filter(Boolean).join(" \u00b7 ");
    const acts = h("div", { class: "cw-ev-acts" });
    const join = cwHttpsHref(ev.joinUrl);
    if (join) acts.append(h("a", { class: "cw-btn cw-ev-join", href: join, target: "_blank", rel: "noopener noreferrer" }, "Join \u2197"));
    for (const [key, label, value] of CW_RSVP) {
      const d = ev.rsvp?.[key];
      if (d == null) continue;
      const selected = ev.status === value;
      const cls = `cw-btn cw-pill cw-rsvp${selected ? " sel" : ""}${d === true ? "" : " cw-direct"}`;
      const prompt = () => `Mark "${cwLine(ev.title, 120)}" ${value} on ${cwLine(spec.date, 40) || when(ev)}.`;
      acts.append(
        d === true
          ? cwAction(label, `cw-pill cw-rsvp${selected ? " sel" : ""}`, prompt, opts)
          : cwDirectBtn(label, cls, {
              opts,
              direct: d,
              prompt,
              itemId: ev.id,
              onDone: () => {
                ev.status = value;
                draw();
              },
            }),
      );
    }
    const prep = () => `Prep brief for "${cwLine(ev.title, 120)}" (${when(ev)})${ev.attendees?.length ? ` with ${ev.attendees.map((a) => cwLine(a, 80)).join(", ")}` : ""}.`;
    acts.append(cwAction("Prep brief", "cw-pill cw-ev-prep", prep, opts));

    const detail = h(
      "div",
      { class: "cw-ev-detail", hidden: !open },
      ev.prepNote ? h("div", { class: "cw-ev-note" }, cwRich(ev.prepNote)) : null,
      ev.attendees?.length ? h("div", { class: "cw-ev-people" }, (ev.attendees || []).map((a) => cwLine(a, 80)).join(", ")) : null,
    );
    head.addEventListener("click", (e) => {
      e.preventDefault();
      st.open = st.open === ev.id ? null : ev.id;
      draw();
    });
    return h("div", { class: `cw-ev${ev.now ? " now" : ""}${open ? " open" : ""}` }, bar, time, h("div", { class: "cw-ev-body" }, head, meta ? h("div", { class: "cw-ev-meta" }, meta) : null, acts, detail));
  }

  function draw() {
    list.replaceChildren();
    if (!events.length) list.append(h("div", { class: "cw-empty" }, "Nothing on the calendar."));
    for (const ev of events) list.append(row(ev));
  }

  draw();
  return root;
}

const CW_MAKERS = { "github-pr": cwGithubPr, "github-issue": cwGithubIssue, "slack-thread": cwSlack, "teams-thread": cwTeams, email: cwEmail, imessage: cwIMessage, "triage-deck": cwTriageDeck, reminders: cwReminders, calendar: cwCalendar };

/**
 * A widget section, drawn natively from its spec. opts.onSend(prompt, e) hands
 * a control's message to the host (the page's sendOrCopy, a bubble's app);
 * opts.onCopy is accepted for parity and unused. Without onSend every control is
 * disabled, so a read-only render can't pretend to send.
 */
export function renderWidget(spec, opts = {}) {
  const s = spec && typeof spec === "object" ? spec : {};
  const make = CW_MAKERS[s.type];
  if (!make) return h("div", { class: "cw cw-unknown" }, h("div", { class: "empty" }, `unknown widget type ${cwLine(s.type, 40) || "(none)"}`));
  const el = make(s, opts);
  // The GitHub makers put a spec's own actions in their action bars; the other
  // sources get one compact row under their composer. An action the widget drew
  // itself (a role: flag, trash, archive) is not repeated there.
  const own = Array.isArray(s.actions) ? s.actions.filter((a) => !a?.role) : [];
  if (s.type !== "github-pr" && s.type !== "github-issue" && own.length) {
    el.append(h("div", { class: "cw-actions cw-spec-actions" }, h("div", { class: "cw-btns" }, ...cwSpecActions({ ...s, actions: own }, opts))));
  }
  return el;
}
