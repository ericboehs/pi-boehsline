// The canvas page has no network of its own (its CSP allows img-src 'self'
// only), so a remote <img> in an email body is fetched by the daemon instead.
// A section write signs each remote URL with an HMAC of
// (session id, url) under a per-canvas secret, and the page's <img src> becomes
// /s/<session>/img/<sig>/<base64url(url)>. The daemon checks that signature
// before it fetches anything, then refuses every address that isn't public:
// it resolves the name itself, vets each answer, and connects to the address it
// vetted, so a second DNS answer can't swap in a private one.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";

export const IMG_SECRET_FILE = "image-secret";
export const IMG_MAX_PER_BODY = 60;
export const IMG_MAX_BYTES = 5 * 1024 * 1024;
export const IMG_CACHE_BYTES = 50 * 1024 * 1024;
export const IMG_TIMEOUT_MS = 10_000;
export const IMG_MAX_REDIRECTS = 3;
export const IMG_MAX_INFLIGHT = 12;
export const IMG_MAX_QUEUE = 200;
export const IMG_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon"]);
export const IMG_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cache-Control": "private, max-age=86400",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SIG_RE = /^[0-9a-f]{32}$/;
const B64_RE = /^[A-Za-z0-9_-]{8,8192}$/;
const REMOTE = /^https?:\/\//i;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

/**
 * The canvas-wide signing key, 32 random bytes as hex, created once with mode
 * 0600. The file is never a symlink and is put in place by a hard link that fails if one exists, so a
 * link planted in the canvas root can neither be read through nor written to.
 */
export function readImageSecret(root) {
  const path = join(root, IMG_SECRET_FILE);
  const existing = () => {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return "";
    }
    if (!st.isFile()) return "";
    try {
      const hex = readFileSync(path, "utf8").trim();
      return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
    } catch {
      return "";
    }
  };
  const had = existing();
  if (had) return had;
  let planted = null;
  try {
    planted = lstatSync(path);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  if (planted && !planted.isFile()) throw Object.assign(new Error("the image secret is not a plain file"), { code: "EINVAL" });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const hex = randomBytes(32).toString("hex");
  const temp = join(root, `${IMG_SECRET_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  writeFileSync(temp, hex, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temp, path);
  } catch (e) {
    try {
      unlinkSync(temp);
    } catch {}
    if (e?.code !== "EEXIST") throw e;
    const raced = existing();
    if (!raced) throw Object.assign(new Error("the image secret is not a valid key"), { code: "EINVAL" });
    return raced;
  }
  try {
    unlinkSync(temp);
  } catch {}
  chmodSync(path, 0o600);
  return existing() || hex;
}

export function imageSig(secret, sessionId, url) {
  return createHmac("sha256", String(secret)).update(`${sessionId}\n${url}`).digest("hex").slice(0, 32);
}

export const imageUrlPath = (sessionId, sig, url) => `/s/${encodeURIComponent(sessionId)}/img/${sig}/${Buffer.from(String(url), "utf8").toString("base64url")}`;

export const signedImageUrl = (secret, sessionId, url) => imageUrlPath(sessionId, imageSig(secret, sessionId, url), url);

/** The URL a signed image path names, or null when the session, sig or encoding doesn't check out. */
export function checkImagePath(secret, sessionId, sig, b64) {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
  if (typeof sig !== "string" || !SIG_RE.test(sig) || typeof b64 !== "string" || !B64_RE.test(b64)) return null;
  const url = Buffer.from(b64, "base64url").toString("utf8");
  if (!REMOTE.test(url) || /\s/.test(url) || Buffer.from(url, "utf8").toString("base64url") !== b64) return null;
  const want = Buffer.from(imageSig(secret, sessionId, url), "hex");
  const got = Buffer.from(sig, "hex");
  return got.length === want.length && timingSafeEqual(got, want) ? url : null;
}

// A CSS length in px: absolute units convert exactly, and a font-relative one is measured
// against a 16px font (0.0625em is the 1px a tracking pixel hides behind). A percentage is
// left out: it depends on the box it sits in, so 1% of a wide table is not a pixel. The same
// test reads a bare `width`/`height` attribute (HTML's default unit there is px).
const TINY_PX_PER_UNIT = { px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, em: 16, rem: 16, ex: 8, ch: 8 };
const tinyLength = (value) => {
  const m = /^\s*(\d*\.?\d+)\s*([a-z]*)\s*$/i.exec(String(value).replace(/!\s*important\s*$/i, ""));
  if (!m) return false;
  const px = TINY_PX_PER_UNIT[(m[2] || "px").toLowerCase()];
  return px !== undefined && Number(m[1]) * px <= 1;
};
const tinyStyle = (style) =>
  typeof style === "string" &&
  style.split(";").some((decl) => {
    const at = decl.indexOf(":");
    if (at < 0) return false;
    const prop = decl.slice(0, at).trim().toLowerCase();
    return (prop === "width" || prop === "height") && tinyLength(decl.slice(at + 1));
  });

const isWs = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** An attribute value as a browser decodes it, so `&amp;` in a URL signs as `&`. */
function decodeEntities(value) {
  return String(value).replace(/&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,9}));/g, (all, dec, hex, named) => {
    if (dec || hex) {
      const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[named.toLowerCase()] ?? all;
  });
}

const escapeAttr = (value) => String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const RAW_TEXT = new Set(["script", "style", "textarea", "title"]);

/**
 * One tag from `start`, tokenized the way a browser reads it: quoted values may
 * hold `>` and whitespace, an unquoted one ends at whitespace or `>` (keeping a
 * trailing `/` only when the tag ends there). Null when the tag never closes.
 */
function parseTag(text, start) {
  if (text.startsWith("<!--", start)) {
    const short = text.startsWith("<!-->", start) ? 5 : text.startsWith("<!--->", start) ? 6 : 0;
    const close = text.indexOf("-->", start + 4);
    const end = short ? start + short : close === -1 ? text.length : close + 3;
    return { name: "", attrs: [], closing: true, end };
  }
  const closing = text[start + 1] === "/";
  let i = start + 1 + (closing ? 1 : 0);
  if (!closing && (text[i] === "!" || text[i] === "?")) {
    const end = text.indexOf(">", i);
    return end === -1 ? null : { name: "", attrs: [], closing: true, end: end + 1 };
  }
  if (!/[A-Za-z]/.test(text[i] ?? "")) return null;
  const nameAt = i;
  while (i < text.length && !isWs(text[i]) && text[i] !== ">" && text[i] !== "/") i += 1;
  const name = text.slice(nameAt, i).toLowerCase();
  const attrs = [];
  for (;;) {
    while (i < text.length && isWs(text[i])) i += 1;
    if (i >= text.length) return null;
    if (text[i] === ">") return { name, attrs, closing, end: i + 1 };
    if (text[i] === "/") {
      i += 1;
      continue;
    }
    const attrAt = i;
    if (text[i] === "=") i += 1;
    while (i < text.length && !isWs(text[i]) && text[i] !== "=" && text[i] !== ">" && text[i] !== "/") i += 1;
    const attrName = text.slice(attrAt, i).toLowerCase();
    if (!attrName) {
      i += 1;
      continue;
    }
    while (i < text.length && isWs(text[i])) i += 1;
    let value = null;
    if (text[i] === "=") {
      i += 1;
      while (i < text.length && isWs(text[i])) i += 1;
      if (text[i] === '"' || text[i] === "'") {
        const quote = text[i];
        const at = i + 1;
        i = text.indexOf(quote, at);
        if (i === -1) return null;
        value = text.slice(at, i);
        i += 1;
      } else {
        const at = i;
        while (i < text.length && !isWs(text[i]) && text[i] !== ">") i += 1;
        const unquoted = text.slice(at, i);
        value = text[i] === ">" && unquoted.endsWith("/") ? unquoted.slice(0, -1) : unquoted;
      }
    }
    attrs.push({ name: attrName, value });
  }
}

const serializeImg = (attrs) => `<img${attrs.map(({ name, value }) => (value == null ? ` ${name}` : ` ${name}="${escapeAttr(decodeEntities(value))}"`)).join("")}>`;

const attrOf = (attrs, name) => attrs.find((a) => a.name === name);

export function signPrImages(spec, sessionId, secret) {
  if (!SESSION_ID.test(sessionId)) return;
  const bodies = [spec.body, ...[spec.reviews, spec.threads, spec.comments].flatMap(rows => (rows || []).map(row => row.body))];
  const images = new Map();
  let key;
  for (const body of bodies) {
    if (!body) continue;
    const pattern = /<img(?=[\s/>])|!\[(?:\\.|[^\]\\\n])*\]\(\s*(?:<([^>\n]+)>|((?:\\.|[^\s()\\]|\([^()\s]*\))+))/gi;
    for (const match of body.matchAll(pattern)) {
      let src = match[1] || match[2];
      if (!src) {
        const tag = parseTag(body, match.index);
        if (!tag) break;
        const attr = name => decodeEntities(attrOf(tag.attrs, name)?.value ?? "").trim();
        if (tinyLength(attr("width")) || tinyLength(attr("height")) || tinyStyle(attr("style"))) continue;
        src = attr("src");
      } else src = decodeEntities(src.replace(/\\([()])/g, "$1"));
      if (!REMOTE.test(src) || src.length > 2048 || images.has(src) || !URL.canParse(src)) continue;
      key ??= typeof secret === "function" ? secret() : secret;
      images.set(src, signedImageUrl(key, sessionId, src));
      if (images.size === 30) return Object.fromEntries(images);
    }
  }
  return images.size ? Object.fromEntries(images) : undefined;
}

/**
 * The first srcset candidate, when it is remote. A signed srcset is more
 * trouble than it is worth (the sanitizer drops the attribute, and its commas
 * are ambiguous with data: URIs), so signing drops srcset and promotes its
 * first remote candidate to src instead.
 */
function srcsetFirst(value) {
  const first = String(value).split(",")[0].trim().split(/\s+/)[0] || "";
  return REMOTE.test(first) ? first : "";
}

/**
 * Sign every remote <img src> in an email body, promote a remote srcset's first
 * candidate to src (and drop the srcset), drop 1x1 tracking pixels and anything
 * past IMG_MAX_PER_BODY, and leave cid:/data: srcs exactly as they are.
 * `secret` may be a function so the key is only read once a body actually
 * carries a remote image.
 */
export function signBodyHtml(html, sessionId, secret) {
  const text = String(html ?? "");
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId) || !/<img[\s/>]/i.test(text)) return text;
  let key = "";
  const sign = (url) => {
    if (!key) key = typeof secret === "function" ? secret() : String(secret ?? "");
    return signedImageUrl(key, sessionId, url);
  };
  let count = 0;
  const rewrite = (attrs) => {
    const width = attrOf(attrs, "width")?.value;
    const height = attrOf(attrs, "height")?.value;
    if (tinyLength(decodeEntities(width ?? "")) || tinyLength(decodeEntities(height ?? ""))) return null;
    if (tinyStyle(decodeEntities(attrOf(attrs, "style")?.value ?? ""))) return null;
    const src = attrOf(attrs, "src")?.value;
    const srcset = attrOf(attrs, "srcset")?.value;
    const srcUrl = src == null ? "" : decodeEntities(src).trim();
    const promoted = srcset == null ? "" : srcsetFirst(decodeEntities(srcset));
    const target = REMOTE.test(srcUrl) ? srcUrl : promoted;
    if (!target) return undefined;
    if (count >= IMG_MAX_PER_BODY) return null;
    count += 1;
    const kept = [];
    let placed = false;
    for (const a of attrs) {
      if (a.name === "srcset") continue;
      if (a.name === "src") {
        if (placed) continue;
        placed = true;
        kept.push({ name: "src", value: sign(target) });
        continue;
      }
      kept.push(a);
    }
    if (!placed) kept.push({ name: "src", value: sign(target) });
    return kept;
  };
  const out = [];
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf("<", i);
    if (at === -1) {
      out.push(text.slice(i));
      break;
    }
    const tag = parseTag(text, at);
    if (!tag) {
      out.push(text.slice(i, at + 1));
      i = at + 1;
      continue;
    }
    out.push(text.slice(i, at));
    if (tag.closing || !tag.name || RAW_TEXT.has(tag.name)) {
      let stop = tag.end;
      if (!tag.closing && RAW_TEXT.has(tag.name)) {
        const close = new RegExp(`</${tag.name}\\s*>`, "i").exec(text.slice(tag.end));
        stop = close ? tag.end + close.index + close[0].length : text.length;
      }
      out.push(text.slice(at, stop));
      i = stop;
      continue;
    }
    if (tag.name !== "img") {
      out.push(text.slice(at, tag.end));
      i = tag.end;
      continue;
    }
    const attrs = rewrite(tag.attrs);
    out.push(attrs === null ? "" : attrs === undefined ? text.slice(at, tag.end) : serializeImg(attrs));
    i = tag.end;
  }
  return out.join("");
}

function ipv4Number(address) {
  const parts = String(address).split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n > 255)) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function ipv6Groups(address) {
  let s = String(address).replace(/%.*$/, "").toLowerCase();
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const n = ipv4Number(v4[1]);
    if (n == null) return null;
    s = `${s.slice(0, v4.index)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  const all = fill > 0 ? [...left, ...Array(fill).fill("0"), ...right] : [...left, ...right];
  if (all.length !== 8) return null;
  const groups = all.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.some(Number.isNaN) ? null : groups;
}

const V4_BLOCKED = [
  [0x00000000, 0xff000000],
  [0x0a000000, 0xff000000],
  [0x64400000, 0xffc00000],
  [0x7f000000, 0xff000000],
  [0xa9fe0000, 0xffff0000],
  [0xac100000, 0xfff00000],
  [0xc0000000, 0xffffff00],
  [0xc0000200, 0xffffff00],
  [0xc0a80000, 0xffff0000],
  [0xc6120000, 0xfffe0000],
  [0xc6336400, 0xffffff00],
  [0xcb007100, 0xffffff00],
  [0xe0000000, 0xf0000000],
  [0xf0000000, 0xf0000000],
];

function blocked4(n) {
  if (n == null) return true;
  return V4_BLOCKED.some(([base, mask]) => ((n & mask) >>> 0) === base);
}

const groupsZero = (g, n) => g.slice(0, n).every((x) => x === 0);
const embedded4 = (g, at) => ((g[at] << 16) | g[at + 1]) >>> 0;

/**
 * True for loopback, private, link-local, CGNAT, multicast, unspecified, the
 * IPv6 forms that carry or tunnel an IPv4 address (mapped, translated,
 * compatible, NAT64, 6to4, Teredo) and IPv4 special-use ranges.
 */
export function addressBlocked(address) {
  const ip = String(address ?? "").trim().replace(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 4) return blocked4(ipv4Number(ip));
  if (version !== 6) return true;
  const g = ipv6Groups(ip);
  if (!g) return true;
  if (groupsZero(g, 8)) return true;
  if (groupsZero(g, 7) && g[7] === 1) return true;
  if (groupsZero(g, 5) && g[5] === 0xffff) return blocked4(embedded4(g, 6));
  if (groupsZero(g, 4) && g[4] === 0xffff && g[5] === 0) return blocked4(embedded4(g, 6));
  if (groupsZero(g, 6)) return blocked4(embedded4(g, 6));
  if (g[0] === 0x64 && g[1] === 0xff9b) return groupsZero(g.slice(2), 4) ? blocked4(embedded4(g, 6)) : true;
  if (g[0] === 0x2002) return blocked4(embedded4(g, 1));
  if (g[0] === 0x2001 && g[1] === 0) return true;
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;
  if (g[0] === 0x0100 && groupsZero(g.slice(1), 3)) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xfe00) === 0xfe00) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

/** Every answer a name has, so the caller can refuse the name when any of them is private. */
async function lookupHost(hostname) {
  return (await dnsLookup(hostname, { all: true, verbatim: true })).map((e) => ({ address: e.address, family: e.family }));
}

/**
 * One GET, pinned to `address`: the client resolves nothing, and reads at most
 * `maxBytes`. SNI is only sent for a real name (an IP literal is not a valid
 * RFC 6066 server name). `signal` aborts the request from anywhere, which is
 * how one wall-clock deadline covers every redirect hop.
 */
export function requestOptions(url, address, family, signal) {
  const secure = url.protocol === "https:";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return {
    protocol: url.protocol,
    hostname: host,
    port: url.port ? Number(url.port) : secure ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    method: "GET",
    headers: { "user-agent": UA, accept: "image/*,*/*;q=0.5", "accept-encoding": "identity" },
    lookup: (_name, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
    ...(secure && !isIP(host) ? { servername: host } : {}),
    ...(signal ? { signal } : {}),
  };
}

export function requestOnce({ url, address, family, signal, timeout = IMG_TIMEOUT_MS, maxBytes = IMG_MAX_BYTES }) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    const req = (secure ? httpsRequest : httpRequest)({ ...requestOptions(url, address, family, signal), timeout }, (res) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const fail = (e) => {
        if (done) return;
        done = true;
        res.destroy();
        reject(e);
      };
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          fail(Object.assign(new Error("image over 5 MB"), { tooLarge: true }));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (done) return;
        done = true;
        resolve({ status: res.statusCode || 0, type: String(res.headers["content-type"] || ""), headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on("error", fail);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("image fetch timed out"), { timeout: true })));
    req.on("error", reject);
    req.end();
  });
}

function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", stop, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", stop);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", stop);
        reject(e);
      },
    );
  });
}

/**
 * The daemon's side: verify a signed path, vet the name and every address it
 * resolves to, follow at most three redirects (each vetted again), keep one
 * 50 MB LRU of what it fetched, and answer with an allow-listed image type or
 * a refusal. `lookup` and `request` are injected by tests, so nothing here
 * needs a network.
 */
export function createImageProxy({ secret = () => "", lookup = lookupHost, request = requestOnce, maxBytes = IMG_MAX_BYTES, maxCache = IMG_CACHE_BYTES, deadlineMs = IMG_TIMEOUT_MS, maxInflight = IMG_MAX_INFLIGHT, maxQueue = IMG_MAX_QUEUE } = {}) {
  const cache = new Map();
  const pending = new Map();
  let cacheBytes = 0;
  let active = 0;
  const waiting = [];
  const slot = () =>
    new Promise((resolve, reject) => {
      if (active < maxInflight) {
        active += 1;
        resolve();
        return;
      }
      if (waiting.length >= maxQueue) {
        reject(Object.assign(new Error("image queue is full"), { status: 503 }));
        return;
      }
      waiting.push(resolve);
    });
  const free = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  const take = (url) => {
    const hit = cache.get(url);
    if (!hit) return null;
    cache.delete(url);
    cache.set(url, hit);
    return hit;
  };
  const put = (url, type, body) => {
    if (body.length > maxCache) return;
    const old = cache.get(url);
    if (old) {
      cacheBytes -= old.body.length;
      cache.delete(url);
    }
    cache.set(url, { type, body });
    cacheBytes += body.length;
    for (const [key, entry] of cache) {
      if (cacheBytes <= maxCache) break;
      cacheBytes -= entry.body.length;
      cache.delete(key);
    }
  };
  const key = () => (typeof secret === "function" ? secret() : String(secret ?? ""));

  async function vetted(raw, signal) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { status: 400, error: "bad url" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return { status: 403, error: "scheme" };
    if (url.username || url.password) return { status: 403, error: "credentials" };
    if (url.port && url.port !== "80" && url.port !== "443") return { status: 403, error: "port" };
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!host) return { status: 403, error: "host" };
    let answers;
    try {
      answers = await untilAborted(lookup(host), signal);
    } catch {
      return { status: 502, error: "dns" };
    }
    if (!Array.isArray(answers) || !answers.length) return { status: 502, error: "dns" };
    for (const a of answers) if (!a || addressBlocked(a.address)) return { status: 403, error: "address" };
    return { url, address: answers[0].address, family: answers[0].family };
  }

  async function get(raw, url) {
    const control = new AbortController();
    const expired = () => control.signal.aborted;
    const timer = setTimeout(() => control.abort(new Error("image fetch timed out")), deadlineMs);
    const failed = (status, error) => ({ status: expired() ? 504 : status, error: expired() ? "image fetch timed out" : error, url: String(raw) });
    let current = url;
    try {
      for (let hop = 0; ; hop += 1) {
        const v = await vetted(current, control.signal);
        if (expired()) return failed(504, "image fetch timed out");
        if (v.status) return { status: v.status, error: v.error, url: String(raw) };
        let res;
        try {
          res = await request({ url: v.url, address: v.address, family: v.family, signal: control.signal, maxBytes });
        } catch (e) {
          return failed(e?.tooLarge ? 413 : 502, e?.message || "fetch failed");
        }
        if (REDIRECTS.has(res.status)) {
          const location = res.headers?.location;
          if (!location) return { status: 502, error: "redirect without location", url: String(raw) };
          if (hop >= IMG_MAX_REDIRECTS) return { status: 502, error: "too many redirects", url: String(raw) };
          try {
            current = new URL(String(location), v.url).toString();
          } catch {
            return { status: 502, error: "bad redirect", url: String(raw) };
          }
          continue;
        }
        if (res.status < 200 || res.status > 299) return { status: 502, error: `upstream ${res.status}`, url: String(raw) };
        const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body ?? []);
        if (body.length > maxBytes) return { status: 413, error: "image over 5 MB", url: String(raw) };
        const type = String(res.type || "").split(";")[0].trim().toLowerCase();
        if (!IMG_TYPES.has(type)) return { status: 415, error: "type", url: String(raw) };
        return { status: 200, type, body, url: String(raw) };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    cacheBytes: () => cacheBytes,
    inFlight: () => active,
    async fetch(raw) {
      const asked = String(raw);
      const hit = take(asked);
      if (hit) return { status: 200, type: hit.type, body: hit.body, url: asked, cached: true };
      const running = pending.get(asked);
      if (running) return running;
      const one = (async () => {
        try {
          await slot();
        } catch {
          return { status: 503, error: "image queue is full", url: asked };
        }
        try {
          let url;
          try {
            url = new URL(asked).toString();
          } catch {
            return { status: 400, error: "bad url", url: asked };
          }
          const got = await get(asked, url);
          if (got.status === 200) put(asked, got.type, got.body);
          return got;
        } finally {
          free();
        }
      })();
      pending.set(asked, one);
      try {
        return await one;
      } finally {
        pending.delete(asked);
      }
    },
    async fetchSigned(sessionId, sig, b64) {
      const url = checkImagePath(key(), sessionId, sig, b64);
      if (!url) return { status: 403, error: "bad signature" };
      return this.fetch(url);
    },
  };
}
