/**
 * Signed remote images for widget bodies: the signing the extension does when
 * it writes an email (image-proxy.mjs), the daemon's SSRF guards, its cache and
 * headers, and the GET /s/<id>/img/<sig>/<b64> route. Nothing here touches a
 * network: the resolver and the HTTP client are injected, and every daemon
 * route runs on a spare loopback port with a temp root.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { IMG_HEADERS, IMG_MAX_BYTES, IMG_MAX_PER_BODY, addressBlocked, checkImagePath, createImageProxy, imageSig, readImageSecret, requestOptions, signBodyHtml, signedImageUrl } from "../extensions/canvas/image-proxy.mjs";

const SECRET = "a1".repeat(32);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const signedPath = (value) => {
  const m = /^\/s\/([^/]+)\/img\/([0-9a-f]{32})\/([A-Za-z0-9_-]+)$/.exec(value);
  return m ? { sessionId: m[1], sig: m[2], b64: m[3] } : null;
};

test("signBodyHtml signs remote srcs, drops srcset (promoting its first candidate), pixels, cid: and data:", () => {
  const html = [
    '<img src="https://example.com/a.png" width="1" height="1">',
    '<img src="https://example.com/b.png">',
    '<img src="data:image/png;base64,AA" srcset="https://example.com/c2.png 2x, https://example.com/c3.png 3x" width="80">',
    '<img src="cid:inline">',
    '<img src="data:image/png;base64,AA" width="80" height="0">',
    '<p>hello</p>',
  ].join("");
  const out = signBodyHtml(html, "sess-1", SECRET);
  assert.ok(!out.includes("example.com/a.png"), "a 1x1 tracking pixel is dropped");
  assert.ok(!out.includes("height=\"0\""), "a zero-height image goes too");
  const srcs = [...out.matchAll(/src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  assert.equal(srcs.length, 2, "the plain remote src and the promoted srcset candidate");
  const parts = signedPath(srcs[0]);
  assert.equal(checkImagePath(SECRET, "sess-1", parts.sig, parts.b64), "https://example.com/b.png", "the signature verifies");
  assert.equal(checkImagePath(SECRET, "sess-2", parts.sig, parts.b64), null, "and is bound to its session");
  assert.equal(checkImagePath("b".repeat(64), "sess-1", parts.sig, parts.b64), null, "and to the secret");
  assert.equal(imageSig(SECRET, "sess-1", "https://example.com/b.png"), parts.sig, "the sig is the HMAC of session and url, 32 hex");
  assert.equal(signedImageUrl(SECRET, "sess-1", "https://example.com/b.png"), srcs[0], "the written path is the signed url");
  assert.ok(!out.includes("srcset="), "srcset never survives signing");
  const promoted = signedPath(srcs[1]);
  assert.equal(checkImagePath(SECRET, "sess-1", promoted.sig, promoted.b64), "https://example.com/c2.png", "a data: src's remote srcset candidate becomes the src");
  assert.equal((out.match(/data:image\/png;base64,AA/g) || []).length, 0, "a data: src a remote srcset promoted is replaced, and the zero-height one is dropped");
  assert.ok(out.includes('src="cid:inline"'), "a cid: src stays as it is");
  assert.ok(out.includes("<p>hello</p>"));
});

test("a tracking pixel sized by a width or height attribute is dropped too", () => {
  const html = [
    '<img src="https://example.com/a1.png" width="0.5">',
    '<img src="https://example.com/a2.png" height="0.5pt">',
    '<img src="https://example.com/a3.png" width="0">',
    '<img src="https://example.com/keep-a.png" width="0.5%">',
    '<img src="https://example.com/keep-b.png" width="1pt">',
    '<img src="https://example.com/keep-c.png" height="2">',
  ].join("");
  const out = signBodyHtml(html, "sess-1", SECRET);
  for (const gone of ["a1.png", "a2.png", "a3.png"]) assert.ok(!out.includes(gone), `${gone} is a pixel and never reaches the page`);
  const srcs = [...out.matchAll(/src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/g)].map((m) => signedPath(m[1]));
  assert.deepEqual(srcs.map((s) => checkImagePath(SECRET, "sess-1", s.sig, s.b64)).sort(), ["https://example.com/keep-a.png", "https://example.com/keep-b.png", "https://example.com/keep-c.png"], "a percentage, a 1pt attribute and 2px are not pixels");
});

test("a tracking pixel sized by an inline style is dropped too", () => {
  const html = [
    '<img src="https://example.com/s1.png" style="width:1px;height:1px">',
    '<img src="https://example.com/s2.png" style="HEIGHT: 0px !important; border:0">',
    '<img src="https://example.com/s3.png" style="width: 1.0px; color: red">',
    '<img src="https://example.com/s4.png" style="width:0.5px; height:0.5px">',
    '<img src="https://example.com/s5.png" style="width:0.5pt; height:0.5pt">',
    '<img src="https://example.com/s6.png" style="width:0.0625em; height:0.0625em">',
    '<img src="https://example.com/keep.png" style="width:2px; height:2px">',
    '<img src="https://example.com/keep2.png" style="max-width:1px">',
    '<img src="https://example.com/keep3.png" style="width:1em; height:1em">',
  ].join("");
  const out = signBodyHtml(html, "sess-1", SECRET);
  for (const gone of ["s1.png", "s2.png", "s3.png", "s4.png", "s5.png", "s6.png"]) assert.ok(!out.includes(gone), `${gone} is a pixel and never reaches the page`);
  const srcs = [...out.matchAll(/src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  assert.equal(srcs.length, 3, "a 2px image, a max-width image and a 1em image are not pixels");
  assert.deepEqual(srcs.map((s) => checkImagePath(SECRET, "sess-1", signedPath(s).sig, signedPath(s).b64)).sort(), ["https://example.com/keep.png", "https://example.com/keep2.png", "https://example.com/keep3.png"]);
});

test("signBodyHtml reads attributes like a browser: quoted >, &amp;, whitespace and an unquoted src", () => {
  const html = ['<img alt="a>b" src=" https://example.com/q.png?a=1&amp;b=2 ">', '<img src=https://example.com/unquoted.png/>', '<img src="https://example.com/keep.png">'].join("");
  const out = signBodyHtml(html, "sess-1", SECRET);
  const urls = [...out.matchAll(/src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/g)].map((m) => {
    const p = signedPath(m[1]);
    return checkImagePath(SECRET, "sess-1", p.sig, p.b64);
  });
  assert.deepEqual(urls, ["https://example.com/q.png?a=1&b=2", "https://example.com/unquoted.png", "https://example.com/keep.png"], "the decoded, trimmed url is what is signed");
  assert.ok(out.includes('alt="a&gt;b"'), "the rest of the signed tag is re-escaped, not corrupted");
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

test("signBodyHtml decodes an attribute before it escapes it, so entities round-trip once", () => {
  const html = '<img alt="Tom &amp; Jerry" title="a &amp;amp; b" src="https://example.com/e.png">';
  const out = signBodyHtml(html, "sess-1", SECRET);
  assert.ok(out.includes('alt="Tom &amp; Jerry"'), "an entity in alt is not escaped a second time");
  assert.ok(out.includes('title="a &amp;amp; b"'), "a doubly encoded value is left as it was written");
  assert.ok(!out.includes("&amp;amp; Jerry"), "nothing gains an extra &amp;");
});

test("signBodyHtml leaves exactly one src: the signed one", () => {
  const out = signBodyHtml('<img alt="x" src="https://example.com/1.png" src="https://example.com/2.png">', "sess-1", SECRET);
  assert.equal((out.match(/\bsrc=/g) || []).length, 1, "the duplicate src is dropped, not re-serialized raw");
  const m = /src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/.exec(out);
  const parts = signedPath(m[1]);
  assert.equal(checkImagePath(SECRET, "sess-1", parts.sig, parts.b64), "https://example.com/1.png", "the first src is the one signed");
  assert.ok(!out.includes("2.png"), "the second url is gone from the body");
});

test("signBodyHtml matches its tags on the text itself, so a two-unit lowercase can't desync it", () => {
  const out = signBodyHtml('\u0130\u0130<img src="https://example.com/i.png">\u0130<img src="https://example.com/j.png">', "sess-1", SECRET);
  const urls = [...out.matchAll(/\/img\/[0-9a-f]{32}\/([A-Za-z0-9_-]+)/g)].map((m) => {
    const url = Buffer.from(m[1], "base64url").toString("utf8");
    return url;
  });
  assert.deepEqual(urls, ["https://example.com/i.png", "https://example.com/j.png"], "every image after the dotted capital I is still signed");
});

test("signBodyHtml ends a comment at --> and treats a stray < in prose as text", () => {
  const mso = '<!--[if mso]><table><tr><td><img src="https://example.com/mso.png"></td></tr></table><![endif]--><img src="https://example.com/a.png">';
  const msoOut = signBodyHtml(mso, "sess-1", SECRET);
  assert.equal((msoOut.match(/\/img\//g) || []).length, 1, "an image inside an Outlook conditional comment is not signed");
  assert.ok(msoOut.includes('<img src="https://example.com/mso.png">'), "the conditional comment is left alone");
  const gt = signBodyHtml('<!-- if a > b <script> --><img src="https://example.com/b.png">', "sess-1", SECRET);
  assert.equal((gt.match(/\/img\//g) || []).length, 1, "a > inside a comment does not end it or open raw text");
  const prose = signBodyHtml('<p>Value < 10 <img src="https://example.com/c.png"> and <<img src="https://example.com/d.png"></p>', "sess-1", SECRET);
  assert.equal((prose.match(/\/img\//g) || []).length, 2, "a < not followed by a letter is text");
  assert.ok(prose.includes("Value < 10 "));
  const unclosed = signBodyHtml('<img src="https://example.com/e.png"><!-- <img src="https://example.com/f.png">', "sess-1", SECRET);
  assert.equal((unclosed.match(/\/img\//g) || []).length, 1, "an unclosed comment runs to the end");
});

test("signBodyHtml skips comments, raw-text elements and other tags' attributes", () => {
  const html = [
    '<!-- <img src="https://example.com/commented.png"> -->',
    '<script>var s = \'<img src="https://example.com/script.png">\';</script>',
    '<style>/* <img src="https://example.com/style.png"> */</style>',
    '<textarea><img src="https://example.com/textarea.png"></textarea>',
    '<title><img src="https://example.com/title.png"></title>',
    '<a title="<img src=https://example.com/attr.png>">link</a>',
    '<img src="https://example.com/real.png">',
  ].join("");
  const out = signBodyHtml(html, "sess-1", SECRET);
  assert.equal((out.match(/\/img\//g) || []).length, 1, "only the real image is signed");
  assert.ok(out.includes('title="<img src=https://example.com/attr.png>"'), "an image written inside an attribute stays text");
  assert.ok(out.includes("<!-- <img src=\"https://example.com/commented.png\"> -->"), "a commented image is left alone");
  assert.ok(out.includes('<script>var s = \'<img src="https://example.com/script.png">\';</script>'), "script text is not markup");
  assert.ok(out.includes("<style>/* <img src=\"https://example.com/style.png\"> */</style>"));
  assert.ok(out.includes("<textarea><img src=\"https://example.com/textarea.png\"></textarea>"));
  assert.ok(out.includes("<title><img src=\"https://example.com/title.png\"></title>"));
  const m = /src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/.exec(out);
  assert.equal(Buffer.from(signedPath(m[1]).b64, "base64url").toString("utf8"), "https://example.com/real.png");

  const commented = `${'<!--<img src="https://example.com/c.png">-->'.repeat(IMG_MAX_PER_BODY)}<img src="https://example.com/only.png">`;
  const capped = signBodyHtml(commented, "sess-1", SECRET);
  assert.equal((capped.match(/\/img\//g) || []).length, 1, "commented images never count toward the cap");
});

test("signBodyHtml trims an unquoted trailing slash only when the tag ends there", () => {
  const out = signBodyHtml('<img src=https://example.com/p/ alt="x"><img src=https://example.com/q/>', "sess-1", SECRET);
  const urls = [...out.matchAll(/src="\/s\/sess-1\/img\/[0-9a-f]{32}\/([A-Za-z0-9_-]+)"/g)].map((m) => Buffer.from(m[1], "base64url").toString("utf8"));
  assert.deepEqual(urls, ["https://example.com/p/", "https://example.com/q"], "a / before whitespace is part of the url, a / before > is not");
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
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith(".tmp")), [], "the temp file is renamed away");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readImageSecret refuses a symlink and never writes through it", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-img-link-"));
  try {
    writeFileSync(join(root, "elsewhere"), "e".repeat(64), { mode: 0o600 });
    symlinkSync(join(root, "elsewhere"), join(root, "image-secret"));
    assert.throws(() => readImageSecret(root), /not a plain file/, "a planted symlink is refused");
    assert.equal(readFileSync(join(root, "elsewhere"), "utf8"), "e".repeat(64), "and nothing was written through it");
    assert.equal(statSync(join(root, "elsewhere")).mode & 0o777, 0o600, "its target is untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readImageSecret links its temp file into place, so an existing key is never overwritten", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-img-race-"));
  try {
    writeFileSync(join(root, "image-secret"), "not-a-key", { mode: 0o600 });
    assert.throws(() => readImageSecret(root), /not a valid key/, "a file that is already there is not replaced");
    assert.equal(readFileSync(join(root, "image-secret"), "utf8"), "not-a-key", "the file is left exactly as it was");
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith(".tmp")), [], "and no temp file is left behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("addressBlocked refuses loopback, private, link-local, CGNAT, multicast, special-use and their IPv6 forms", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.5.4", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "239.1.1.1", "0.0.0.0", "192.0.0.1", "192.0.2.5", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9", "::", "::1", "::127.0.0.1", "::169.254.169.254", "fe80::1", "fec0::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:192.168.1.1", "::ffff:0:10.0.0.1", "::ffff:0:a9fe:a9fe", "64:ff9b::127.0.0.1", "64:ff9b::a00:1", "64:ff9b:1::1", "2002:7f00:1::1", "2002:a00:1::1", "2001::1", "2001:0:1::1", "100::1", "100::ffff:1", "2001:db8::1", "not-an-ip"])
    assert.equal(addressBlocked(ip), true, `${ip} is refused`);
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8", "::ffff:0:808:808", "64:ff9b::808:808", "2002:808:808::1", "100:0:0:1::1"])
    assert.equal(addressBlocked(ip), false, `${ip} is public`);
});

const fake = ({ answers = {}, reply = null, onRequest = null, options = {} } = {}) => {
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
    ...options,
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

test("one fetch per url in flight: two callers share the same request and the same answer", async () => {
  let fetches = 0;
  const proxy = createImageProxy({
    secret: SECRET,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => {
      fetches += 1;
      await new Promise((r) => setTimeout(r, 5));
      return { status: 200, type: "image/png", headers: {}, body: PNG };
    },
  });
  const url = "https://cdn.example.com/shared.png";
  const [a, b] = await Promise.all([fetchSignedUrl(proxy, "sess-1", url), fetchSignedUrl(proxy, "sess-1", url)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a, b, "the second caller gets the first caller's promise");
  assert.equal(fetches, 1, "one fetch for both");
});

test("the proxy runs at most twelve fetches at once and queues the rest", async () => {
  let live = 0;
  let peak = 0;
  const proxy = createImageProxy({
    secret: SECRET,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 4));
      live -= 1;
      return { status: 200, type: "image/png", headers: {}, body: PNG };
    },
    maxInflight: 3,
  });
  const urls = Array.from({ length: 9 }, (_, i) => `https://cdn.example.com/${i}.png`);
  const got = await Promise.all(urls.map((u) => fetchSignedUrl(proxy, "sess-1", u)));
  assert.deepEqual(got.map((g) => g.status), [200, 200, 200, 200, 200, 200, 200, 200, 200]);
  assert.equal(peak, 3, "three at a time, the rest queued");
  assert.equal(proxy.inFlight(), 0, "every slot is given back");
});

test("a stalled DNS answer is cut by the deadline instead of holding the slot", async () => {
  const proxy = createImageProxy({
    secret: SECRET,
    lookup: () => new Promise((r) => setTimeout(() => r([{ address: "93.184.216.34", family: 4 }]), 1500)),
    request: async () => ({ status: 200, type: "image/png", headers: {}, body: PNG }),
    deadlineMs: 40,
  });
  const started = Date.now();
  const got = await fetchSignedUrl(proxy, "sess-1", "https://cdn.example.com/slow.png");
  assert.equal(got.status, 504, "a resolver slower than the deadline is a timed out fetch");
  assert.ok(Date.now() - started < 500, "the deadline ended it, nothing waited on getaddrinfo");
  assert.equal(proxy.inFlight(), 0, "the slot is given back before the resolver answers");
});

test("the wait queue is capped, and past it a request is a 503", async () => {
  const proxy = createImageProxy({
    secret: SECRET,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { status: 200, type: "image/png", headers: {}, body: PNG };
    },
    maxInflight: 1,
    maxQueue: 2,
  });
  const urls = Array.from({ length: 4 }, (_, i) => `https://cdn.example.com/q${i}.png`);
  const got = await Promise.all(urls.map((u) => fetchSignedUrl(proxy, "sess-1", u)));
  assert.deepEqual(got.map((g) => g.status), [200, 200, 200, 503], "one runs, two wait, the fourth is refused");
  assert.equal(got[3].error, "image queue is full");
  assert.equal(proxy.inFlight(), 0);
});

test("the fetch deadline is one wall clock across all hops, not a socket idle timeout", async () => {
  const hang = (opts) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ status: 200, type: "image/png", headers: {}, body: PNG }), 3000);
      opts.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        },
        { once: true },
      );
    });
  const base = { secret: SECRET, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
  const nowhere = createImageProxy({ ...base, request: hang, deadlineMs: 30 });
  const started = Date.now();
  const got = await fetchSignedUrl(nowhere, "sess-1", "https://cdn.example.com/slow.png");
  assert.equal(got.status, 504, "a server that never answers is a 504");
  assert.equal(got.error, "image fetch timed out");
  assert.ok(Date.now() - started < 2000, "the deadline ended it, nothing waited on the socket");

  let hops = 0;
  const bothHops = createImageProxy({
    ...base,
    deadlineMs: 80,
    request: async (opts) => {
      hops += 1;
      if (hops === 1) {
        await new Promise((r) => setTimeout(r, 50));
        return { status: 302, type: "", headers: { location: "https://cdn.example.com/second.png" }, body: Buffer.alloc(0) };
      }
      return hang(opts);
    },
  });
  const second = await fetchSignedUrl(bothHops, "sess-1", "https://cdn.example.com/first.png");
  assert.equal(second.status, 504, "the deadline covers every hop, so the second hop inherits what is left");
  assert.equal(hops, 2, "the redirect was followed, then cut off");
});

test("a 304 is not a redirect: only 301, 302, 303, 307 and 308 are followed", async () => {
  for (const status of [300, 304, 305, 306, 399]) {
    const { proxy, calls } = fake({ reply: () => ({ status, type: "image/png", headers: { location: "https://cdn.example.com/next.png" }, body: PNG }) });
    assert.equal((await fetchSignedUrl(proxy, "sess-1", "https://cdn.example.com/a.png")).status, 502, `${status} is not followed`);
    assert.equal(calls.filter(([kind]) => kind === "request").length, 1, `${status}: one request, no hop`);
  }
  for (const status of [301, 302, 303, 307, 308]) {
    const { proxy, calls } = fake({
      reply: (opts) => (opts.url.pathname === "/a.png" ? { status, type: "", headers: { location: "/b.png" }, body: Buffer.alloc(0) } : { status: 200, type: "image/png", headers: {}, body: PNG }),
    });
    assert.equal((await fetchSignedUrl(proxy, "sess-1", "https://cdn.example.com/a.png")).status, 200, `${status} is followed`);
    assert.equal(calls.filter(([kind]) => kind === "request").length, 2);
  }
});

test("requestOptions pins the vetted address and sends SNI only for a real name", () => {
  const opts = requestOptions(new URL("https://cdn.example.com/a.png?q=1"), "93.184.216.34", 4);
  assert.equal(opts.hostname, "cdn.example.com", "the Host name stays the name");
  assert.equal(opts.servername, "cdn.example.com", "a name gets SNI");
  assert.equal(opts.path, "/a.png?q=1");
  const answers = [];
  opts.lookup("cdn.example.com", {}, (err, address) => answers.push([err, address]));
  assert.deepEqual(answers, [[null, "93.184.216.34"]], "the pinned address, with no second lookup");
  for (const raw of ["https://93.184.216.34/a.png", "https://[2606:4700:4700::1111]/a.png"]) {
    const pinned = requestOptions(new URL(raw), "2606:4700:4700::1111", 6);
    assert.equal(pinned.servername, undefined, `${raw}: an IP literal is not a server name`);
  }
  const control = new AbortController();
  assert.equal(requestOptions(new URL("https://cdn.example.com/a.png"), "93.184.216.34", 4, control.signal).signal, control.signal, "the deadline's signal reaches the request");
});

test("the headers the route serves an image with", () => {
  assert.deepEqual(IMG_HEADERS, {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, max-age=86400",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
});

test("the daemon signs a message's html for the asking session, and drops its pixels", () => {
  const html = '<p>hi</p><img src="https://pixel.example.com/t.gif" width="1" height="1"><img src="https://cdn.example.com/a.png" srcset="https://cdn.example.com/b.png 2x">';
  const out = daemon.bodyHtmlForPage(html, "sess-1");
  assert.ok(!out.includes("pixel.example.com"), "a 1x1 tracking pixel never reaches the page");
  assert.ok(!out.includes("srcset="), "and a srcset is signed as a plain src");
  const signed = signedPath(/src="([^"]+)"/.exec(out)[1]);
  assert.equal(checkImagePath(readFileSync(join(ROOT, "image-secret"), "utf8").trim(), "sess-1", signed.sig, signed.b64), "https://cdn.example.com/a.png", "the one image is signed with the canvas key, for this session");
  assert.equal(daemon.bodyHtmlForPage("", "sess-1"), "", "no html is no answer");
  assert.equal(daemon.bodyHtmlForPage(undefined, "sess-1"), "", "and never a string from something else");
});

test("a signed html over the page's cap is dropped and flagged, never sent half of it", () => {
  const images = '<img src="https://cdn.example.com/a.png">'.repeat(60);
  const html = `<p>${"x".repeat(512 * 1024 - 3000)}</p>${images}`;
  const answer = daemon.readOnlyBody({ ok: true, body: "hi", bodyHtml: html }, "sess-1");
  assert.equal(answer.bodyHtml, undefined, "signing pushed it past what the page takes, so none of it is sent");
  assert.equal(answer.htmlTruncated, true, "and the page is told, instead of the cap dropping it in silence");
  assert.equal(answer.body, "hi");
  assert.deepEqual(daemon.readOnlyBody({ ok: true, body: "hi", bodyHtml: "<p>x</p>" }, "sess-1"), { ok: true, body: "hi", bodyHtml: "<p>x</p>" }, "an html inside the cap is sent as it was signed");
  assert.deepEqual(daemon.readOnlyBody({ ok: true, body: "hi", htmlTruncated: true }, "sess-1"), { ok: true, body: "hi", htmlTruncated: true }, "actions' own flag still rides along");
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
    // agent: false: each test closes its own server on this port, and a kept-alive socket to the last one hangs up.
    const req = request({ agent: false, host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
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

test("a rejected image fetch is a 500, not a hung request", async () => {
  daemon.setImageProxy({
    fetchSigned: async () => {
      throw new Error("secret unavailable");
    },
  });
  const server = createServer(daemon.safeHandler(daemon.handler));
  await new Promise((r) => server.listen(daemon.PORT, "127.0.0.1", r));
  try {
    const got = await Promise.race([get(daemon.PORT, signedImageUrl(SECRET, "sess-1", "https://cdn.example.com/a.png")), new Promise((r) => setTimeout(() => r({ status: 0 }), 1500))]);
    assert.equal(got.status, 500, "safeHandler sees the rejection and answers");
  } finally {
    await new Promise((r) => server.close(r));
    daemon.setImageProxy(null);
  }
});
