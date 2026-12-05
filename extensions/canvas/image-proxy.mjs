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
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const IMG_TAG = /<img\b[^>]*>/gi;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

/** The canvas-wide signing key, 32 random bytes as hex, created once with mode 0600. */
export function readImageSecret(root) {
  const path = join(root, IMG_SECRET_FILE);
  const existing = () => {
    try {
      const hex = readFileSync(path, "utf8").trim();
      return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
    } catch {
      return "";
    }
  };
  const had = existing();
  if (had) return had;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const hex = randomBytes(32).toString("hex");
  try {
    writeFileSync(path, hex, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    const won = existing();
    if (won) return won;
    writeFileSync(path, hex, { mode: 0o600 });
  }
  chmodSync(path, 0o600);
  return hex;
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

const attrRe = (name) => new RegExp(`(\\s${name}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'\`>]+))`, "i");

function attrValue(tag, name) {
  const m = attrRe(name).exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? "") : null;
}

const setAttrValue = (tag, name, value) => tag.replace(attrRe(name), (_all, head) => `${head}"${value}"`);

const tiny = (v) => typeof v === "string" && /^\s*[01]\s*(px)?\s*$/i.test(v);

function srcsetRemote(value) {
  return String(value)
    .split(",")
    .some((part) => REMOTE.test(part.trim().split(/\s+/, 1)[0] || ""));
}

function signSrcset(value, sign) {
  return String(value)
    .split(",")
    .map((part) => {
      const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
      return m && REMOTE.test(m[2]) ? `${m[1]}${sign(m[2])}${m[3]}` : part;
    })
    .join(",");
}

/**
 * Sign every remote <img src> and srcset entry in an email body, drop 1x1
 * tracking pixels and anything past IMG_MAX_PER_BODY, and leave cid:/data:
 * srcs exactly as they are. `secret` may be a function so the key is only
 * read once a body actually carries a remote image.
 */
export function signBodyHtml(html, sessionId, secret) {
  const text = String(html ?? "");
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return text;
  let key = "";
  const sign = (url) => {
    if (!key) key = typeof secret === "function" ? secret() : String(secret ?? "");
    return signedImageUrl(key, sessionId, url);
  };
  let count = 0;
  return text.replace(IMG_TAG, (tag) => {
    if (tiny(attrValue(tag, "width")) || tiny(attrValue(tag, "height"))) return "";
    const src = attrValue(tag, "src");
    const srcset = attrValue(tag, "srcset");
    const remoteSrc = typeof src === "string" && REMOTE.test(src);
    const remoteSet = srcset != null && srcsetRemote(srcset);
    if (!remoteSrc && !remoteSet) return tag;
    if (count >= IMG_MAX_PER_BODY) return "";
    count += 1;
    let out = tag;
    if (remoteSrc) out = setAttrValue(out, "src", sign(src));
    if (remoteSet) out = setAttrValue(out, "srcset", signSrcset(srcset, sign));
    return out;
  });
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
  [0xc0a80000, 0xffff0000],
  [0xe0000000, 0xf0000000],
  [0xf0000000, 0xf0000000],
];

function blocked4(n) {
  if (n == null) return true;
  return V4_BLOCKED.some(([base, mask]) => ((n & mask) >>> 0) === base);
}

/** True for loopback, private, link-local, CGNAT, multicast, unspecified and IPv4-mapped forms of them. */
export function addressBlocked(address) {
  const ip = String(address ?? "").trim().replace(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 4) return blocked4(ipv4Number(ip));
  if (version !== 6) return true;
  const g = ipv6Groups(ip);
  if (!g) return true;
  if (g.every((x) => x === 0)) return true;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return blocked4(((g[6] << 16) | g[7]) >>> 0);
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return blocked4(g[7]);
  if ((g[0] & 0xfe00) === 0xfe00) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

/** Every answer a name has, so the caller can refuse the name when any of them is private. */
async function lookupHost(hostname) {
  return (await dnsLookup(hostname, { all: true, verbatim: true })).map((e) => ({ address: e.address, family: e.family }));
}

/** One GET, pinned to `address`: the client resolves nothing, and reads at most `maxBytes`. */
export function requestOnce({ url, address, family, timeout = IMG_TIMEOUT_MS, maxBytes = IMG_MAX_BYTES }) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const req = (secure ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : secure ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { "user-agent": UA, accept: "image/*,*/*;q=0.5", "accept-encoding": "identity" },
        lookup: (_name, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
        ...(secure ? { servername: host } : {}),
        timeout,
      },
      (res) => {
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
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("image fetch timed out"), { timeout: true })));
    req.on("error", reject);
    req.end();
  });
}

/**
 * The daemon's side: verify a signed path, vet the name and every address it
 * resolves to, follow at most three redirects (each vetted again), keep one
 * 50 MB LRU of what it fetched, and answer with an allow-listed image type or
 * a refusal. `lookup` and `request` are injected by tests, so nothing here
 * needs a network.
 */
export function createImageProxy({ secret = () => "", lookup = lookupHost, request = requestOnce, maxBytes = IMG_MAX_BYTES, maxCache = IMG_CACHE_BYTES } = {}) {
  const cache = new Map();
  let cacheBytes = 0;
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

  async function vetted(raw) {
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
      answers = await lookup(host);
    } catch {
      return { status: 502, error: "dns" };
    }
    if (!Array.isArray(answers) || !answers.length) return { status: 502, error: "dns" };
    for (const a of answers) if (!a || addressBlocked(a.address)) return { status: 403, error: "address" };
    return { url, address: answers[0].address, family: answers[0].family };
  }

  async function get(raw, url) {
    let current = url;
    for (let hop = 0; ; hop += 1) {
      const v = await vetted(current);
      if (v.status) return { status: v.status, error: v.error, url: String(raw) };
      let res;
      try {
        res = await request({ url: v.url, address: v.address, family: v.family, timeout: IMG_TIMEOUT_MS, maxBytes });
      } catch (e) {
        return { status: e?.tooLarge ? 413 : e?.timeout ? 504 : 502, error: e?.message || "fetch failed", url: String(raw) };
      }
      if (res.status >= 300 && res.status < 400) {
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
  }

  return {
    cacheBytes: () => cacheBytes,
    async fetch(raw) {
      const asked = String(raw);
      const hit = take(asked);
      if (hit) return { status: 200, type: hit.type, body: hit.body, url: asked, cached: true };
      let url;
      try {
        url = new URL(asked).toString();
      } catch {
        return { status: 400, error: "bad url", url: asked };
      }
      const got = await get(asked, url);
      if (got.status === 200) put(asked, got.type, got.body);
      return got;
    },
    async fetchSigned(sessionId, sig, b64) {
      const url = checkImagePath(key(), sessionId, sig, b64);
      if (!url) return { status: 403, error: "bad signature" };
      return this.fetch(url);
    },
  };
}
