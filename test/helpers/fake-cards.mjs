// Botsun's host socket op `cards`, faked after botsun-server's cards.rs and
// botsun-store's cards.rs (ADR-0164), on a socket in a temporary home. It reads
// the made-up chat's own sections.json, so an open question is only in
// `questions[]`, a row is only there when the server would send one, and
// `answered` carries no time.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { optionPrompt } from "../../extensions/canvas/nav.mjs";

const DAEMON = fileURLToPath(new URL("../../extensions/canvas/daemon.mjs", import.meta.url));
const PROGRESS = new Set(["steps", "pipeline", "kanban", "timeline"]);
export const QUESTION = "needs-m3k7q2x1";
export const ASK = "beaac436eeca26f2";
export const POST = { "x-canvas": "1", "content-type": "application/json" };

const made = [];
export function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
export function removeTempDirs() {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await sleep(25);
  }
}

/** A made-up chat s1 with these cards: [{ section, body }]. */
export function madeUpChat(cards, { ended = false } = {}) {
  const root = tempDir("needs-made-up-root-");
  const dir = join(root, "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ id: "s1", pid: process.pid, name: "Demo", cwd: "/tmp", ended: ended ? new Date().toISOString() : undefined }));
  for (const c of cards) writeFileSync(join(dir, c.section.file), JSON.stringify(c.body));
  writeFileSync(join(dir, "sections.json"), JSON.stringify(cards.map((c) => c.section)));
  return root;
}

const names = (root, want) => {
  try {
    return readdirSync(join(root, "s1", "inbox")).filter(want);
  } catch {
    return [];
  }
};
export const queued = (root) => names(root, (n) => /^\d+-[a-f0-9]+\.json$/.test(n)).map((n) => JSON.parse(readFileSync(join(root, "s1", "inbox", n), "utf8")).text);
export const staged = (root) => names(root, (n) => n.startsWith("."));

export async function fakeCards({ root, old = false, state = tempDir("needs-made-up-state-") } = {}) {
  const requests = [];
  const rows = [];
  const marks = new Map();
  let nextId = 1;
  let listed = true; // whether the owner lists the made-up chat
  let rule = null; // (msg, answer) => what to do instead of answering: "hang", "close", a reply, or undefined

  const version = (dir, s) => Math.trunc(Math.max(Date.parse(s.at) || 0, statSync(join(dir, s.file)).mtimeMs));
  const cards = () => {
    const dir = join(root, "s1");
    return JSON.parse(readFileSync(join(dir, "sections.json"), "utf8")).map((s) => {
      const auto = s.by === "auto" || s.id.startsWith("auto-");
      const v = version(dir, s);
      const mark = marks.get(s.id) ?? {};
      const archived = (mark.archived ?? 0) > 0 && mark.archived >= v;
      const open = !auto && s.kind === "options" && !archived && !s.over;
      const isNew = !auto && v > (mark.read ?? 0) && !s.identity && !s.needs && !s.over && !PROGRESS.has(s.kind) && !open;
      let q = null;
      if (s.kind === "options") {
        const spec = JSON.parse(readFileSync(join(dir, s.file), "utf8"));
        const options = (spec.options ?? []).map((o, i) => ({ label: o.label, prompt: optionPrompt(spec, i) }));
        const identity = [spec.question ?? "", ...options.map((o) => [o.label, o.prompt])];
        const ask = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
        q = { session: "s1", section: s.id, version: v, ...(s.needs ? { needs: s.needs } : {}), ask, question: spec.question ?? "", why: spec.caption ?? "", options };
      }
      return { s, v, auto, mark, archived, open, isNew, q };
    });
  };
  const answerTo = (section, ask) => rows.find((r) => r.section === section && r.ask === ask);
  const decided = (r) => ({ id: r.id, session: "s1", chat: "Demo", question: r.question, options: r.options, picked: r.picked, label: r.picked == null ? null : r.options[r.picked], note: r.note, at: new Date(r.at).toISOString(), via: r.via, device: r.device, confirmed: true });
  const already = (r) => {
    const { picked, label, note, at, via, device } = decided(r);
    return { error: "already answered", decided: { picked, label, note, at, via, device } };
  };
  const insert = (q, row) => {
    const r = { id: nextId++, section: q.section, ask: q.ask, question: q.question, options: q.options.map((o) => o.label), picked: null, note: null, device: null, client: null, at: Date.now(), ...row };
    rows.push(r);
    return r;
  };
  const questionOf = (section) => cards().find((c) => c.s.id === section && c.q && !c.auto);
  const chosen = (q, text) => {
    const i = q.options.findIndex((o) => text === o.prompt || text.startsWith(`${o.prompt}\n\n`));
    if (i < 0) return null;
    return { picked: i, note: text.slice(q.options[i].prompt.length + 2) || null };
  };

  const answer = (msg) => {
    if (old || msg.op !== "cards") return { error: "unknown relay op" };
    if (["state", "claim", "decided"].includes(msg.do) && !(listed && msg.session === "s1")) return { error: "unknown chat" };
    if (msg.do === "state") {
      const all = cards().filter((c) => !c.auto);
      const seen = all.flatMap((c) => {
        const a = c.q && answerTo(c.s.id, c.q.ask);
        if (!c.isNew && !c.archived && !c.mark.fold && !a && !c.s.over) return [];
        const text = a ? (a.picked == null ? (a.note ?? "").slice(0, 200) : a.options[a.picked]) : "";
        return [{ session: "s1", id: c.s.id, title: c.s.title, kind: c.s.kind, version: c.v, ...(a ? { answered: { ...(a.picked == null ? {} : { picked: a.picked }), text } } : {}), ...(c.s.over ? { over: true } : {}), ...(c.isNew ? { new: true } : {}), ...(c.archived ? { archived: true } : {}), ...(c.mark.fold ? { fold: c.mark.fold } : {}) }];
      });
      return { rev: "r", questions: all.filter((c) => c.open && c.q && !answerTo(c.s.id, c.q.ask)).map((c) => c.q), cards: seen };
    }
    if (msg.do === "mark") {
      for (const m of msg.marks) {
        const c = cards().find((x) => x.s.id === m.section && !x.auto);
        if (!c) continue;
        const mark = marks.get(m.section) ?? {};
        if (m.read) mark.read = Math.min(m.version, c.v);
        if (m.archived !== undefined) mark.archived = m.archived ? Math.min(m.version, c.v) : 0;
        if (m.fold) mark.fold = m.fold;
        marks.set(m.section, mark);
      }
      return { rev: "r2" };
    }
    if (msg.do === "claim") {
      const mine = rows.find((r) => r.via === "web" && r.client === msg.client && r.section === msg.section && r.ask === msg.ask);
      if (mine) return { ok: true, id: mine.id };
      const c = questionOf(msg.section);
      const pick = c && c.q.ask === msg.ask ? chosen(c.q, msg.text) : null;
      if (!pick) return { error: "the question changed" };
      const prior = answerTo(msg.section, msg.ask);
      if (prior) return already(prior);
      if (!c.open) return { error: "the question changed" };
      return { ok: true, id: insert(c.q, { ...pick, via: "web", client: msg.client }).id };
    }
    if (msg.do === "release") {
      const { op: _op, do: _do, ...own } = msg;
      if (Object.keys(own).sort().join() !== "ask,client,section,session") return { error: "invalid cards request" };
      const at = rows.findIndex((r) => r.via === "web" && msg.session === "s1" && ["section", "ask", "client"].every((k) => r[k] === msg[k]));
      if (at >= 0) rows.splice(at, 1);
      return { ok: true };
    }
    if (msg.do === "decided") return { decided: [...rows].reverse().slice(0, 50).map(decided) };
    return { error: "unknown cards op" };
  };

  const socks = new Set();
  const server = net.createServer((sock) => {
    let buf = "";
    socks.add(sock);
    sock.on("close", () => socks.delete(sock));
    sock.on("error", () => {});
    sock.setEncoding("utf8");
    sock.on("data", async (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        requests.push(msg);
        const said = rule ? await rule(msg, answer) : undefined;
        if (said === "hang") continue;
        if (said === "close") {
          sock.destroy();
          continue;
        }
        sock.write(`${JSON.stringify(said ?? answer(msg))}\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(join(state, "owner-relay.sock"), resolve));
  return {
    state,
    requests,
    rows,
    marks,
    asked: (what) => requests.filter((r) => r.do === what),
    answer,
    rule: (fn) => (rule = fn),
    unlist: () => (listed = false),
    /** The phone's answer to an open question of the chat. */
    phoneAnswer: (section, label, device = "iPad", note = null) => {
      const { q } = questionOf(section);
      return insert(q, { picked: q.options.findIndex((o) => o.label === label), note, via: "device", device });
    },
    close: () => {
      for (const s of socks) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

export function http(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let said = "";
      res.on("data", (d) => (said += d));
      res.on("end", () => resolve({ status: res.statusCode, body: said, headers: res.headers }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (body != null) req.end(typeof body === "string" ? body : JSON.stringify(body));
    else req.end();
  });
}

export async function daemonOn(root, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--meeting", join(root, "no-meeting"), "--version", "t"], {
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  await until(() => http(port, "GET", "/health").catch(() => undefined), "the canvas daemon", 10_000);
  const stop = (signal = "SIGTERM") =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", resolve);
      child.kill(signal);
    });
  return { port, stop };
}

export const pickBody = (text = "Not now", ask = ASK, section = QUESTION) => ({ text, mode: "steer", pick: { section, ask } });
export const tap = (d, body = pickBody()) => http(d.port, "POST", "/s/s1/send", body, POST);
