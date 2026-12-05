/**
 * Signed remote images for widget bodies: the signing the extension does when
 * it writes an email (image-proxy.mjs), the daemon's SSRF guards, its cache and
 * headers, and the GET /s/<id>/img/<sig>/<b64> route. Nothing here touches a
 * network: the resolver and the HTTP client are injected, and every daemon
 * route runs on a spare loopback port with a temp root.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { IMG_HEADERS, IMG_MAX_BYTES, IMG_MAX_PER_BODY, addressBlocked, checkImagePath, createImageProxy, imageSig, readImageSecret, signBodyHtml, signedImageUrl } from "../extensions/canvas/image-proxy.mjs";

const SECRET = "a1".repeat(32);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const signedPath = (value) => {
  const m = /^\/s\/([^/]+)\/img\/([0-9a-f]{32})\/([A-Za-z0-9_-]+)$/.exec(value);
  return m ? { sessionId: m[1], sig: m[2], b64: m[3] } : null;
};

test("signBodyHtml signs remote srcs and srcset entries, drops pixels, leaves cid: and data: alone", () => {
  const html = [
    '<img src="https://example.com/a.png" width="1" height="1">',
    '<img src="https://example.com/b.png" srcset="https://example.com/b2.png 2x, data:image/png;base64,AA 3x">',
    '<img src="cid:inline">',
    '<img src="data:image/png;base64,AA" width="80" height="0">',
    '<p>hello</p>',
  ].join("");
  const out = signBodyHtml(html, "sess-1", SECRET);
  assert.ok(!out.includes("example.com/a.png"), "a 1x1 tracking pixel is dropped");
  assert.ok(!out.includes("height=\"0\""), "a zero-height image goes too");
  const src = /src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/.exec(out);
  assert.ok(src, "the remote src became a signed same-origin path");
  const parts = signedPath(src[1]);
  assert.equal(checkImagePath(SECRET, "sess-1", parts.sig, parts.b64), "https://example.com/b.png", "the signature verifies");
  assert.equal(checkImagePath(SECRET, "sess-2", parts.sig, parts.b64), null, "and is bound to its session");
  assert.equal(checkImagePath("b".repeat(64), "sess-1", parts.sig, parts.b64), null, "and to the secret");
  assert.equal(imageSig(SECRET, "sess-1", "https://example.com/b.png"), parts.sig, "the sig is the HMAC of session and url, 32 hex");
  assert.equal(signedImageUrl(SECRET, "sess-1", "https://example.com/b.png"), src[1], "the written path is the signed url");
  assert.ok(out.includes('srcset="/s/sess-1/img/'), "srcset entries are signed");
  assert.ok(out.includes("data:image/png;base64,AA"), "a data: src stays as it is");
  assert.ok(out.includes('src="cid:inline"'), "a cid: src stays as it is");
  assert.ok(out.includes("<p>hello</p>"));
});

test("signBodyHtml caps a body at 60 images and does nothing without a session", () => {
  const many = Array.from({ length: IMG_MAX_PER_BODY + 5 }, (_, i) => `<img src="https://example.com/${i}.png">`).join("");
  const out = signBodyHtml(many, "sess-1", SECRET);
  assert.equal((out.match(/<img\b/g) || []).length, IMG_MAX_PER_BODY, "the cap holds");
  assert.equal((out.match(/\/img\//g) || []).length, IMG_MAX_PER_BODY);
  const bare = '<img src="https://example.com/a.png">';
  assert.equal(signBodyHtml(bare, "not a session id", SECRET), bare, "no valid session, no signing");
  assert.equal(signBodyHtml("no images here", "sess-1", () => assert.fail("never asked for the key")), "no images here", "the key is only read once an image needs it");
});

test("readImageSecret makes one 0600 key and keeps it", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-img-"));
  try {
    const first = readImageSecret(root);
    assert.match(first, /^[0-9a-f]{64}$/, "32 random bytes as hex");
    assert.equal(statSync(join(root, "image-secret")).mode & 0o777, 0o600, "mode 0600");
    assert.equal(readImageSecret(root), first, "created once, then read");
    chmodSync(join(root, "image-secret"), 0o644);
    assert.equal(readImageSecret(root), first, "the same key even if the mode drifted");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("addressBlocked refuses loopback, private, link-local, CGNAT, multicast and their mapped forms", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.5.4", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "239.1.1.1", "0.0.0.0", "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:192.168.1.1", "not-an-ip"])
    assert.equal(addressBlocked(ip), true, `${ip} is refused`);
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(addressBlocked(ip), false, `${ip} is public`);
});

const fake = ({ answers = {}, reply = null, onRequest = null } = {}) => {
  const calls = [];
  const table = { "cdn.example.com": [{ address: "93.184.216.34", family: 4 }], ...answers };
  const proxy = createImageProxy({
    secret: SECRET,
    lookup: async (host) => {
      calls.push(["lookup", host]);
      if (!table[host]) throw Object.assign(new Error("no such host"), { code: "ENOTFOUND" });
      return table[host];
    },
    request: async (opts) => {
      calls.push(["request", opts.url.toString(), opts.address]);
      onRequest?.(opts, calls);
      return reply ? reply(opts, calls) : { status: 200, type: "image/png", headers: {}, body: PNG };
    },
  });
  return { proxy, calls };
};

const fetchSignedUrl = (proxy, sessionId, url, secret = SECRET) => {
  const parts = signedPath(signedImageUrl(secret, sessionId, url));
  return proxy.fetchSigned(parts.sessionId, parts.sig, parts.b64);
};

test("the proxy refuses a bad signature before it resolves anything", async () => {
  const { proxy, calls } = fake();
  const got = await proxy.fetchSigned("sess-1", "0".repeat(32), Buffer.from("https://cdn.example.com/a.png").toString("base64url"));
  assert.equal(got.status, 403);
  assert.deepEqual(calls, [], "no DNS, no fetch");
  assert.equal((await proxy.fetchSigned("sess-1", "nope", "abc")).status, 403);
});

test("the proxy refuses a private answer, and every answer a public name also has", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fd00::1"]) {
    const { proxy, calls } = fake({ answers: { "internal.example.com": [{ address: ip, family: ip.includes(":") ? 6 : 4 }] } });
    const got = await fetchSignedUrl(proxy, "sess-1", "https://internal.example.com/secret.png");
    assert.equal(got.status, 403, `${ip} is refused`);
    assert.equal(calls.filter(([kind]) => kind === "request").length, 0, `${ip}: nothing is fetched`);
  }
  const mixed = fake({ answers: { "mixed.example.com": [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }] } });
  assert.equal((await fetchSignedUrl(mixed.proxy, "sess-1", "https://mixed.example.com/a.png")).status, 403, "a name with any private answer is refused");
  assert.equal(mixed.calls.filter(([kind]) => kind === "request").length, 0);
});

test("the proxy refuses credentials, odd ports and non-http schemes", async () => {
  const { proxy } = fake();
  for (const url of ["https://user:pw@cdn.example.com/a.png", "https://cdn.example.com:8443/a.png", "ftp://cdn.example.com/a.png", "file:///etc/passwd"]) {
    const got = await fetchSignedUrl(proxy, "sess-1", url);
    assert.notEqual(got.status, 200, `${url} is refused`);
  }
});

test("the proxy re-vets every redirect and stops after three", async () => {
  let hop = 0;
  const toPrivate = fake({
    answers: { "internal.example.com": [{ address: "10.1.2.3", family: 4 }] },
    reply: () => ({ status: 302, type: "", headers: { location: "https://internal.example.com/next.png" }, body: Buffer.alloc(0) }),
  });
  const redirected = await fetchSignedUrl(toPrivate.proxy, "sess-1", "https://cdn.example.com/a.png");
  assert.equal(redirected.status, 403, "a redirect to a private address is refused");
  assert.equal(toPrivate.calls.filter(([kind]) => kind === "request").length, 1, "the first hop was fetched, the second was not");

  const loop = fake({
    reply: () => ({ status: 302, type: "", headers: { location: "https://cdn.example.com/again.png" }, body: Buffer.alloc(0) }),
    onRequest: () => (hop += 1),
  });
  const got = await fetchSignedUrl(loop.proxy, "sess-1", "https://cdn.example.com/a.png");
  assert.equal(got.status, 502);
  assert.equal(hop, 4, "the first request plus three redirects");

  const relative = fake({
    answers: { "files.example.com": [{ address: "93.184.216.34", family: 4 }] },
    reply: (opts) => (opts.url.pathname === "/a.png" ? { status: 301, type: "", headers: { location: "/b.png" }, body: Buffer.alloc(0) } : { status: 200, type: "image/png", headers: {}, body: PNG }),
  });
  const ok = await fetchSignedUrl(relative.proxy, "sess-1", "https://files.example.com/a.png");
  assert.equal(ok.status, 200, "a relative Location is followed");
  assert.equal(relative.calls.filter(([kind]) => kind === "request")[1][1], "https://files.example.com/b.png");
});

test("the proxy serves only an allow-listed image type and a body under 5 MB", async () => {
  for (const type of ["image/svg+xml", "text/html", "text/plain", "application/octet-stream"]) {
    const { proxy } = fake({ reply: () => ({ status: 200, type, headers: {}, body: PNG }) });
    assert.equal((await fetchSignedUrl(proxy, "sess-1", "https://cdn.example.com/a.png")).status, 415, `${type} is refused`);
  }
  for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon"]) {
    const { proxy } = fake({ reply: () => ({ status: 200, type: `${type}; charset=binary`, headers: {}, body: PNG }) });
    const got = await fetchSignedUrl(proxy, "sess-1", "https://cdn.example.com/a.png");
    assert.equal(got.status, 200, `${type} is served`);
    assert.equal(got.type, type, "with the type, without its parameters");
  }
  const big = fake({ reply: () => ({ status: 200, type: "image/png", headers: {}, body: Buffer.alloc(IMG_MAX_BYTES + 1) }) });
  assert.equal((await fetchSignedUrl(big.proxy, "sess-1", "https://cdn.example.com/a.png")).status, 413, "an oversized answer is refused");
  const cut = fake({
    reply: () => {
      throw Object.assign(new Error("image over 5 MB"), { tooLarge: true });
    },
  });
  assert.equal((await fetchSignedUrl(cut.proxy, "sess-1", "https://cdn.example.com/a.png")).status, 413, "a stream cut at the cap is refused");
  const down = fake({ answers: {} });
  const notFound = await fetchSignedUrl(down.proxy, "sess-1", "https://nowhere.example.com/a.png");
  assert.equal(notFound.status, 502, "a name that doesn't resolve is a failed fetch");
});

test("the proxy caches what it fetched, keyed by url", async () => {
  const { proxy, calls } = fake();
  const url = "https://cdn.example.com/cache.png";
  const first = await fetchSignedUrl(proxy, "sess-1", url);
  const again = await fetchSignedUrl(proxy, "sess-1", url);
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.deepEqual([...again.body], [...PNG]);
  assert.deepEqual(again.body, first.body);
  assert.equal(again.cached, true, "the second answer is the cache");
  assert.equal(calls.filter(([kind]) => kind === "request").length, 1, "one fetch for two requests");
  assert.ok(proxy.cacheBytes() >= PNG.length);
  const other = await fetchSignedUrl(proxy, "sess-1", "https://cdn.example.com/other.png");
  assert.equal(other.status, 200);
  assert.equal(other.cached, undefined, "a different url is a different key");
  assert.equal(calls.filter(([kind]) => kind === "request").length, 2);
});

test("the headers the route serves an image with", () => {
  assert.deepEqual(IMG_HEADERS, {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, max-age=86400",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
});

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

const get = (port, path) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

const ROOT = mkdtempSync(join(tmpdir(), "canvas-img-root-"));
process.env.PI_CANVAS_ROOT = ROOT;
process.env.PI_CANVAS_PORT = String(await freePort());
mkdirSync(join(ROOT, "sess-1"), { recursive: true });
const daemon = await import("../extensions/canvas/daemon.mjs");
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("the daemon route serves only a signed image for a real session, with its headers and no page header", async () => {
  const { proxy, calls } = fake();
  daemon.setImageProxy(proxy);
  const server = createServer(daemon.safeHandler(daemon.handler));
  await new Promise((r) => server.listen(daemon.PORT, "127.0.0.1", r));
  const port = daemon.PORT;
  try {
    const path = signedImageUrl(SECRET, "sess-1", "https://cdn.example.com/a.png");
    const ok = await get(port, path);
    assert.equal(ok.status, 200, "a signed GET needs no x-canvas header");
    assert.equal(ok.headers["content-type"], "image/png");
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["content-security-policy"], "default-src 'none'; sandbox");
    assert.equal(ok.headers["cache-control"], "private, max-age=86400");
    assert.equal(ok.headers["cross-origin-resource-policy"], "same-origin");
    assert.deepEqual([...ok.body], [...PNG]);

    const bad = await get(port, path.replace(/\/[0-9a-f]{32}\//, `/${"0".repeat(32)}/`));
    assert.equal(bad.status, 403, "a bad signature is a 403");
    const unknown = await get(port, signedImageUrl(SECRET, "no-such-session", "https://cdn.example.com/a.png"));
    assert.equal(unknown.status, 404, "a session that isn't there is a 404");
    assert.equal(calls.filter(([kind]) => kind === "request").length, 1, "only the one image was fetched");
  } finally {
    await new Promise((r) => server.close(r));
    daemon.setImageProxy(null);
  }
});
