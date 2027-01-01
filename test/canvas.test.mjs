/**
 * Tests for the session canvas: pure helpers in canvas.ts, tree readers in
 * canvas/daemon.mjs, and a real daemon on a spare port with a temp root.
 *
 *   node --test .pi-agent/test/canvas.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test('fake PR extra fields survive widget normalization without unexpected properties', () => {
  const spec={type:'github-pr',chatName:'Maple',autoAllowed:true,autoMerge:true,commits:3,edited:true,createdAt:'2020-01-01',conflicts:true,decision:'REVIEW_REQUIRED',requested:'Rosa',reviews:[{author:'Max',state:'COMMENTED',body:'hi'}],threads:[{author:'Rosa',body:'question',file:'a.rb',line:1,commentId:89,resolved:false}]};
  assert.deepEqual(JSON.parse(normalizeWidget({...spec,ignored:'unknown'})),spec);
  assert.throws(()=>normalizeWidget({...spec,threads:Array(31).fill(spec.threads[0])}),/at most 30/);
});

test('temporary fake session hooks anchor on start, resume and tree change', async t => {
  const root=mkdtempSync(join(tmpdir(),'fake-pr-hooks-'));
  const old=process.env.PI_CANVAS_ROOT;
  process.env.PI_CANVAS_ROOT=root;
  t.after(()=>{ if(old===undefined) delete process.env.PI_CANVAS_ROOT; else process.env.PI_CANVAS_ROOT=old; rmSync(root,{recursive:true,force:true}); });
  const handlers={}, entries=[];
  const pi=new Proxy({on:(name,fn)=>handlers[name]=fn,appendEntry:(customType,data)=>{entries.push({customType,data}); throw Error('stop before daemon');}}, {get:(o,k)=>o[k]??(()=>{})});
  await canvasExtension(pi);
  mkdirSync(join(root,'fake'));
  writeFileSync(join(root,'fake','sections.json'),JSON.stringify([{kind:'widget',title:'Fake',id:'github-pr',identity:'code.test/o/r#4'}]));
  const ctx={sessionManager:{getSessionId:()=> 'fake',getBranch:()=>[]}};
  for(const reason of ['startup','resume','tree']) assert.throws(()=>handlers[reason==='tree'?'session_tree':'session_start']({reason},ctx),/stop before daemon/);
  assert.deepEqual(entries.map(x=>x.data.identity),Array(3).fill('code.test/o/r#4'));
});

test('fake sibling branches each get one marker despite title changes and resume', () => {
  const entries = [{id:'root'}, {id:'a',parentId:'root'}, {id:'b',parentId:'root'}];
  for (let leaf of ['a','b','a1','b1']) {
    const branch = () => {
      const result = [];
      for (let id = leaf; id;) { const entry = entries.find(e=>e.id===id); result.unshift(entry); id=entry.parentId; }
      return result;
    };
    const pi = {appendEntry(customType,data){entries.push({type:'custom',customType,data,parentId:leaf,id:leaf+'1'});leaf+='1';}};
    postThreadCard(pi,{sessionManager:{getBranch:branch,getEntries:()=>entries}},{id:'github-pr',kind:'widget',identity:'code.test/o/r#4',title:leaf},true);
    assert.equal(branch().filter(x=>x.customType==='canvas-card').length,1);
  }
  assert.equal(entries.length,5);
});

test("fake resumed session anchors one private entry per tracked PR only on opt-in", () => {
  const entries = [];
  const pi = { appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) };
  const post = (title, thread) => postThreadCard(pi, { sessionManager: { getBranch: () => structuredClone(entries) } }, { id: "github-pr", title, identity:`example.test/o/garden#${title.at(-1)}`, kind: "widget", body: "not sent" }, thread);
  post("garden #1", false);
  assert.equal(entries.length, 0);
  post("garden #1", true);
  post("garden #1", true);
  assert.deepEqual(entries, [{ type: "custom", customType: "canvas-card", data: { id: "github-pr", title: "garden #1", identity:'example.test/o/garden#1', kind: "widget" } }]);
  post("garden #2", true);
  assert.equal(entries.length, 2);
});

import canvasExtension, { imageSigner, postThreadCard, ActivityTracker, daemonModules, daemonVersion, STATUS_PROMPT, checkChart, KINDS, TOOL_KINDS, helpText, parseHelpTopics, specForError, compareOptions, deliverInbox, drainReadyInbox, normalizeSpec, parseDelimited, diffSkipReason, fileId, filesMarkdown, refreshFiles, snapshotBase, syncCopies, gitDiff, isSensitivePath, jobsSpec, jobsCard, durableViews, readDurableViews, scheduledSpec, sessionViews, MAX_SCHEDULED, logTail, looksLikeDiff, makePatch, isSectionId, parseExtras, shotsMarkdown, agentTraffic, agentsMarkdown, bashExit, runSpec, streamable, tailLines, readPeers, resolvePeerName, tallyFiles, lastReply, sessionInfo, uniichatInfo, lastTurn, mergeOps, normalizeCode, normalizeOptions, normalizeTracker, normalizeTree, normalizeWidget, hasExternalSenderBanner, withoutExternalBanner, slackCachedAvatar, slackCachedChannelName, slackCachedUserId, teemsCachedAvatar, githubCachedAvatar, imessageCachedAvatar, WIDGET_TYPES, WIDGET_MAX_TEXT, WIDGET_MAX_EMAIL_BODY, WIDGET_MAX_BYTES, WIDGET_MAX_DECK_ITEMS, WIDGET_MAX_REMINDERS, WIDGET_MAX_EVENTS, parseLineRange, nextSteps, claimInbox, ackInbox, withoutNextSteps, leftHalfBounds, openTodos, parseStatus, tmuxMeta, todoBoard, turnDigest, upsertSection, worthStatus } from "../extensions/canvas/index.ts";
import { checkImagePath, signBodyHtml, signPrImages } from "../extensions/canvas/image-proxy.mjs";
import { allowedHost, byteRange, clipTarget, hiddenChange, newestMtime, sectionsChanged, sessionOf, visibleSections, latestClient, listSessions, pageSections, prune, queueMessage, queueNote, readAcks, readReply, readWatch, replyPreview, sessionForPane, sessionState, tmuxOf, withKit, PLAN_JS, SANDBOXED_SECTION_CSP, scriptableType, parseGitStatus, usageRows, gitInfo, sessionInfoOf } from "../extensions/canvas/daemon.mjs";

const msg = (role, content, extra = {}) => ({ type: "message", message: { role, content, ...extra } });

// Run from inside pi (a subagent, a bash tool call), these switch the canvas
// off for this process, and the extension tests below would see nothing.
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_CANVAS;

test("section ids are lowercase slugs", () => {
  assert.equal(isSectionId("hook-points"), true);
  assert.equal(isSectionId("a"), true);
  assert.equal(isSectionId("Plan"), false);
  assert.equal(isSectionId("../x"), false);
  assert.equal(isSectionId("-x"), false);
  assert.equal(isSectionId("x".repeat(65)), false);
  assert.equal(isSectionId(undefined), false);
});

test("lastTurn reads the newest user prompt, tools, files and final reply", () => {
  const branch = [
    msg("user", "old prompt"),
    msg("assistant", [{ type: "text", text: "old reply" }]),
    msg("user", [{ type: "text", text: "plan the canvas" }]),
    msg("assistant", [
      { type: "text", text: "looking" },
      { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls -la\n  ~/x" } },
      { type: "toolCall", id: "c2", name: "edit", arguments: { path: "a.ts", edits: [] } },
    ]),
    msg("toolResult", [{ type: "text", text: "boom" }], { toolCallId: "c1", isError: true }),
    msg("user", "[cross-agent from pi-x] hi"),
    msg("assistant", [{ type: "toolCall", id: "c3", name: "write", arguments: { path: "b.ts" } }, { type: "text", text: "done" }]),
  ];
  const t = lastTurn(branch);
  assert.equal(t.user, "plan the canvas");
  assert.deepEqual(t.tools.map((x) => x.name), ["bash", "edit", "write"]);
  assert.equal(t.tools[0].arg, "ls -la ~/x");
  assert.equal(t.tools[0].error, true);
  assert.equal(t.tools[1].error, false);
  assert.deepEqual(t.files, ["a.ts", "b.ts"]);
  assert.equal(t.reply, "done");
});

test("lastReply: the newest assistant message with text, and the user prompt it answered", () => {
  assert.equal(lastReply([]), null);
  assert.equal(lastReply([msg("user", "hi")]), null, "no reply yet");
  const branch = [
    msg("user", "old prompt"),
    msg("assistant", [{ type: "text", text: "old reply" }]),
    msg("user", [{ type: "text", text: "plan the canvas" }]),
    msg("assistant", [{ type: "text", text: "Checking:" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }]),
    msg("toolResult", [{ type: "text", text: "ok" }], { toolCallId: "c1" }),
    msg("user", "[cross-agent from pi-x] hi"),
    msg("assistant", [{ type: "text", text: "Done." }, { type: "text", text: "Next steps: …" }]),
    msg("assistant", [{ type: "toolCall", id: "c2", name: "read", arguments: {} }]),
  ];
  // The final message's text (its Next steps block cut), not the earlier narration; the prompt skips the other agent's message.
  assert.deepEqual(lastReply(branch), { prompt: "plan the canvas", text: "Done." });
  assert.equal(lastReply([msg("user", "x".repeat(5000)), msg("assistant", [{ type: "text", text: "y" }])]).prompt.length, 2000);
  assert.equal(lastReply([msg("user", "q"), msg("assistant", [{ type: "text", text: "Done.\n\nNext steps:\n1. Push" }])]).text, "Done.", "Next steps cut");
  assert.deepEqual(lastReply([msg("user", "q"), msg("assistant", [{ type: "text", text: "Done.\n\nNext steps:\n1. Push" }])]).next, ["Push"], "but kept as options");
});

test("nextSteps: the closing block's numbered options, as plain text", () => {
  assert.deepEqual(nextSteps("Done.\n\nNext steps:\n1. Push `d25f6f0`\n2) **Add sources**\n- not numbered\n3. Ship it"), ["Push `d25f6f0`", "Add sources", "Ship it"]);
  assert.deepEqual(nextSteps("Next steps are below.\n1. not this\n\n**Next steps:**\n1. this"), ["this"], "the last block");
  assert.deepEqual(nextSteps("No list.\n1. a"), []);
  assert.equal(nextSteps(`Next steps:\n${Array.from({ length: 9 }, (_, i) => `${i + 1}. x`).join("\n")}`).length, 6, "at most six");
});

for (const phase of ["compacting", "between runs", "aborting"]) {
  test(`temporary inbox waits while ${phase}, then delivers once`, (t) => {
    const { root, mk } = tempRoot();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mk("live", { pid: process.pid });
    const dir = join(root, "live");
    const { id } = queueMessage(root, "live", { text: "sample" });
    const tracker = new ActivityTracker();
    const sent = [], pi = { sendUserMessage: (...args) => sent.push(args) };
    const ctx = { isIdle: () => false, signal: phase === "between runs" ? undefined : new AbortController().signal };
    if (phase === "compacting") tracker.handle({ type: "session_before_compact" });
    if (phase === "aborting") ctx.signal = AbortSignal.abort();
    const drain = () => drainReadyInbox(dir, pi, ctx, tracker);
    drain();
    assert.deepEqual(readdirSync(join(dir, "inbox")), [`${id}.json`]);
    assert.deepEqual(readAcks(dir), []);
    assert.deepEqual(sent, []);
    tracker.handle({ type: "session_compact" });
    ctx.isIdle = () => phase !== "compacting";
    drain(); drain();
    assert.deepEqual(sent, phase === "compacting" ? [["sample", { deliverAs: "steer" }]] : [["sample"]]);
    assert.equal(readAcks(dir)[0].id, id);
  });
}

test('temporary inbox reports waiting through session end and clears on resume', t => {
  const { root, mk } = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mk('sample', { pid: process.pid });
  const { id } = queueMessage(root, 'sample', { text: 'sample instruction' });
  assert.equal(sessionState(root, 'sample').waiting, true);
  mk('sample', { ended: '2026-01-01T00:00:00Z' });
  assert.equal(sessionState(root, 'sample').waiting, true);
  mk('sample', { pid: process.pid });
  assert.deepEqual(claimInbox(join(root, 'sample')).map(m => m.id), [id]);
  assert.equal(sessionState(root, 'sample').waiting, false);
  ackInbox(join(root, 'sample'), [{ id, how: 'failed' }]);
  mk('sample', { ended: '2026-01-02T00:00:00Z' });
  assert.equal(sessionState(root, 'sample').acks[0].how, 'failed');
});

test("talk-back: queueMessage writes the inbox, claimInbox takes it once, ackInbox reports back", () => {
  const { root, mk } = tempRoot();
  try {
    mk("live", { pid: process.pid });
    mk("gone", { pid: process.pid, ended: "2026-01-01T00:00:00Z" });
    assert.deepEqual(queueMessage(root, "live", { text: "  " }), { status: 400, error: "text is empty" });
    assert.equal(queueMessage(root, "live", { text: "x".repeat(20_001) }).status, 413);
    assert.equal(queueMessage(root, "gone", { text: "hi" }).status, 409, "ended sessions take nothing");
    assert.equal(queueMessage(root, "nope", { text: "hi" }).status, 409, "nor unknown ones");
    const stamp = 1_726_000_000_000;
    const a = queueMessage(root, "live", { text: " first ", mode: "followUp" }, () => stamp);
    const b = queueMessage(root, "live", { text: "second", mode: "bogus" }, () => stamp);
    assert.match(a.id, /^\d+-[a-f0-9]{8}$/);
    assert.equal(a.id.slice(0, 13), String(stamp));
    assert.equal(b.id.slice(0, 13), String(stamp), "same millisecond");
    assert.ok(a.id < b.id, "same-millisecond ids still sort oldest first");
    const inbox = join(root, "live", "inbox");
    assert.equal(statSync(inbox).mode & 0o777, 0o700);
    assert.equal(statSync(join(inbox, `${a.id}.json`)).mode & 0o777, 0o600);
    writeFileSync(join(inbox, "1-ff.json"), "{not json");
    const got = claimInbox(join(root, "live"));
    assert.deepEqual(got.map((m) => [m.text, m.mode]), [["first", "followUp"], ["second", "steer"]], "oldest first; bad files dropped; unknown modes steer");
    assert.deepEqual(readdirSync(inbox), [], "claimed means gone");
    assert.deepEqual(claimInbox(join(root, "live")), [], "so it goes out once");
    assert.deepEqual(claimInbox(join(root, "gone")), [], "no inbox yet");
    for (let i = 0; i < 20; i++) queueMessage(root, "live", { text: `m${i}` });
    assert.equal(queueMessage(root, "live", { text: "one too many" }).status, 429);
    ackInbox(join(root, "live"), [{ id: a.id, how: "followUp" }, { id: b.id, how: "prompt" }], "2026-05-01T00:00:00Z");
    assert.deepEqual(readAcks(join(root, "live")).map((x) => x.how), ["followUp", "prompt"]);
    assert.deepEqual(sessionState(root, "live").acks.map((x) => x.id), [a.id, b.id], "the page gets them");
    ackInbox(join(root, "live"), Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, how: "steer" })));
    assert.equal(readAcks(join(root, "live")).length, 10, "only the last ten");
    assert.deepEqual(sessionState(root, "gone").acks, [], "not for ended sessions");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a direct action's note waits in the same inbox, and pi hears it on the next turn only", () => {
  const { root, mk } = tempRoot();
  try {
    mk("live", { pid: process.pid });
    mk("gone", { pid: process.pid, ended: "2026-01-01T00:00:00Z" });
    assert.deepEqual(queueNote(root, "live", "  "), { status: 400, error: "text is empty" });
    assert.equal(queueNote(root, "live", "x".repeat(501)).status, 413);
    assert.equal(queueNote(root, "gone", "hi").status, 409, "an ended session takes no note");
    const n = queueNote(root, "live", " Canvas: the user marked acme #notifications read ");
    assert.match(n.id, /^\d+-[a-f0-9]{8}$/);
    assert.equal(statSync(join(root, "live", "inbox", `${n.id}.json`)).mode & 0o777, 0o600);
    const got = claimInbox(join(root, "live"));
    assert.deepEqual(got, [{ id: n.id, text: "Canvas: the user marked acme #notifications read", mode: "steer", note: true }], "a note arrives trimmed, marked, and no longer a message");

    const sent = [];
    const pi = {
      sendMessage: (message, options) => sent.push(["note", message, options]),
      sendUserMessage: (text, options) => sent.push(["user", text, options]),
    };
    const acks = deliverInbox([...got, { id: "m1", text: "also this", mode: "followUp" }, { id: "m2", text: "and this", mode: "steer" }], pi, true);
    assert.deepEqual(acks, [{ id: n.id, how: "note" }, { id: "m1", how: "prompt" }, { id: "m2", how: "followUp" }], "a note is acked as a note, and never takes the prompt slot");
    assert.deepEqual(sent[0], ["note", { customType: "canvas-action", content: "Canvas: the user marked acme #notifications read", display: true }, { deliverAs: "nextTurn" }]);
    assert.deepEqual(sent.slice(1), [["user", "also this", undefined], ["user", "and this", { deliverAs: "followUp" }]]);
    assert.ok(sent.filter((x) => x[0] === "note").every((x) => x[2].deliverAs === "nextTurn" && !("triggerTurn" in x[2])));

    const busy = [];
    const busyPi = { sendMessage: (m, o) => busy.push([m.content, o.deliverAs]), sendUserMessage: (t) => busy.push(["user", t]) };
    assert.deepEqual(deliverInbox([{ id: "a", text: "Canvas: the user archived personal message 783", mode: "steer", note: true }], busyPi, false), [{ id: "a", how: "note" }]);
    assert.deepEqual(busy, [["Canvas: the user archived personal message 783", "nextTurn"]], "a busy agent still gets the note, and no turn");

    const broken = { sendMessage: () => { throw new Error("no"); }, sendUserMessage: () => {} };
    assert.deepEqual(deliverInbox([{ id: "z", text: "n", mode: "steer", note: true }], broken, true), [{ id: "z", how: "failed" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("withoutNextSteps: the closing Next steps block goes; all of it stays when that is all there is", () => {
  assert.equal(withoutNextSteps("Done.\n\nNext steps:\n1. Push\n2. More"), "Done.");
  assert.equal(withoutNextSteps("Done.\n\n**Next steps:**\n1. a"), "Done.");
  assert.equal(withoutNextSteps("Done.\n\n## Next steps\n- a"), "Done.");
  assert.equal(withoutNextSteps("Plan: next steps first.\nNext steps are below.\n\nNext steps:\n1. a"), "Plan: next steps first.\nNext steps are below.", "the last one");
  assert.equal(withoutNextSteps("Next steps:\n1. a"), "Next steps:\n1. a");
  assert.equal(withoutNextSteps("The next stepsister."), "The next stepsister.");
  assert.equal(withoutNextSteps("No list here."), "No list here.");
});

test("lastTurn on an empty branch is empty", () => {
  assert.deepEqual(lastTurn([]), { user: "", tools: [], files: [], ops: [], images: [], reply: "" });
});

test("lastTurn collects successful edits and writes, and images the agent read", () => {
  const t = lastTurn([
    msg("user", "fix it"),
    msg("assistant", [
      { type: "toolCall", id: "e1", name: "edit", arguments: { path: "a.ts", edits: [] } },
      { type: "toolCall", id: "e2", name: "edit", arguments: { path: "a.ts", edits: [] } },
      { type: "toolCall", id: "e3", name: "edit", arguments: { path: "bad.ts", edits: [] } },
      { type: "toolCall", id: "w1", name: "write", arguments: { path: "b.md" } },
      { type: "toolCall", id: "r1", name: "read", arguments: { path: "/tmp/shot.PNG" } },
      { type: "toolCall", id: "r2", name: "read", arguments: { path: "/tmp/shot.PNG" } },
      { type: "toolCall", id: "r3", name: "read", arguments: { path: "notes.md" } },
      { type: "toolCall", id: "r4", name: "read", arguments: { path: "/tmp/gone.png" } },
      { type: "toolCall", id: "k2", name: "canvas", arguments: { kind: "markdown", id: "t", body: "x" } },
      { type: "toolCall", id: "k3", name: "canvas", arguments: { kind: "markdown", id: "t", remove: true } },
    ]),
    msg("toolResult", [{ type: "text", text: "no match" }], { toolCallId: "e3", isError: true }),
    msg("toolResult", [{ type: "text", text: "ENOENT" }], { toolCallId: "r4", isError: true }),
  ]);
  assert.deepEqual(t.ops, [
    { tool: "edit", path: "a.ts", id: "e1" },
    { tool: "edit", path: "a.ts", id: "e2" },
    { tool: "write", path: "b.md", id: "w1" },
  ]);
  assert.deepEqual(t.images, ["/tmp/shot.PNG"]);
  assert.equal(t.canvasSections, 1);
});

test("parseExtras keeps an auto- prefixed section", () => {
  const reply = JSON.stringify({ goal: "g", section: { id: "Auto-State Matrix!", title: "States", markdown: "| a | b |\n|---|---|" } });
  const x = parseExtras(`\`\`\`json\n${reply}\n\`\`\``);
  assert.deepEqual(x.section, { id: "auto-state-matrix", title: "States", markdown: "| a | b |\n|---|---|" });
  assert.deepEqual(parseExtras('{"goal":"g","section":null}'), { section: null });
  assert.deepEqual(parseExtras('{"section":{"title":"Commands","markdown":"  "}}').section, null);
  assert.equal(parseExtras('{"section":{"title":"Run These","markdown":"x"}}').section.id, "auto-run-these");
  assert.deepEqual(parseExtras("not json"), { section: null });
});

test("parseExtras refuses a pinned or widget section id", () => {
  const body = (id) => JSON.stringify({ goal: "g", section: { id, title: "Mine", markdown: "x" } });
  // auto-files, auto-screenshots, auto-jobs, auto-tasks, auto-agents, auto-running are the canvas's own cards.
  for (const id of ["files", "auto-files", "Auto-Files", "screenshots", "auto-screenshots", "jobs", "tasks", "agents", "running", "auto-running"]) {
    assert.deepEqual(parseExtras(body(id)), { section: null }, id);
  }
  assert.deepEqual(parseExtras('{"section":{"title":"Screenshots","markdown":"x"}}'), { section: null }, "a title alone can name one too");
  assert.equal(parseExtras('{"section":{"title":"Run These","markdown":"x"}}').section.id, "auto-run-these", "its own sections still land");
  assert.equal(parseExtras('{"section":{"title":"Files changed per run","markdown":"x"}}').section.id, "auto-files-changed-per-run", "a longer slug is not the widget's id");
});

test("tallyFiles and filesMarkdown keep a running table, newest first", () => {
  let files = tallyFiles({}, [{ tool: "write", path: "src/a.ts" }, { tool: "edit", path: "src/a.ts" }], "/repo", "2026-10-07T10:00:00.000Z");
  files = tallyFiles(files, [{ tool: "edit", path: "/repo/b|c.md" }, { tool: "edit", path: "/elsewhere/x" }], "/repo", "2026-10-07T11:00:00.000Z");
  assert.deepEqual(files["/repo/src/a.ts"], { edits: 1, writes: 1, at: "2026-10-07T10:00:00.000Z" });
  const md = filesMarkdown(files, "/repo");
  const rows = md.split("\n").slice(2);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /^\| `b\\\|c\.md` \| 1 edit \|/);
  assert.match(rows[1], /^\| `\/elsewhere\/x` \| 1 edit \|/);
  assert.match(rows[2], /^\| `src\/a\.ts` \| written, 1 edit \| <time class="rel" datetime="2026-10-07T10:00:00\.000Z">Oct 7 [^<]+<\/time> \|$/);
  assert.match(filesMarkdown(files, "/repo", 1), /…and 2 more$/);
});

test("isSensitivePath and diffSkipReason keep secrets and binaries off the page", () => {
  for (const p of ["/r/.env", "/r/.env.local", "/r/server.pem", "/h/.ssh/config", "/r/aws_credentials.json", "/r/id_ed25519", "/r/api-token.txt", "/h/.docker/config.json", "/h/.config/gh/hosts.yml", "/h/.config/gcloud/credentials.db", "/h/.pi/agent/auth.json", "/r/config/auth.json"]) assert.ok(isSensitivePath(p), p);
  // A case-insensitive volume (the default on a Mac) answers ~/.SSH/config with
  // the same file, so the folder rule is judged on the lower-cased path.
  for (const p of ["/h/.SSH/config", "/h/.AWS/credentials", "/h/.Config/GH/hosts.yml", "/h/.PI/Agent/auth.json"]) assert.ok(isSensitivePath(p), p);
  for (const p of ["/r/src/app.ts", "/r/README.md", "/r/environment.rb", "/r/keyboard.js", "/r/tokenizer.ts", "/r/secretary.md", "/r/.sshx/config", "/r/docker/config.json"]) assert.ok(!isSensitivePath(p), p);
  const dir = mkdtempSync(join(tmpdir(), "canvas-diff-"));
  try {
    writeFileSync(join(dir, "bin.dat"), Buffer.from([1, 0, 2]));
    writeFileSync(join(dir, "ok.txt"), "hi\n");
    assert.equal(diffSkipReason(join(dir, "bin.dat")), "binary");
    assert.equal(diffSkipReason(join(dir, "ok.txt")), "");
    assert.equal(diffSkipReason(join(dir, "new.txt")), "", "a missing file is a new file");
    assert.equal(diffSkipReason(join(dir, ".env")), "sensitive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("makePatch diffs from the base or from nothing, under the display path", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-diff-"));
  try {
    writeFileSync(join(dir, "base"), "one\ntwo\nthree\n");
    writeFileSync(join(dir, "cur.txt"), "one\n2\nthree\nfour\n");
    const p = makePatch(join(dir, "base"), join(dir, "cur.txt"), "src/cur.txt");
    assert.deepEqual([p.adds, p.dels], [2, 1]);
    assert.match(p.patch, /^--- a\/src\/cur\.txt\n\+\+\+ b\/src\/cur\.txt\n@@ /);
    assert.match(p.patch, /^-two$/m);
    const fresh = makePatch(null, join(dir, "cur.txt"), "cur.txt");
    assert.match(fresh.patch, /^--- \/dev\/null\n\+\+\+ b\/cur\.txt/);
    assert.equal(fresh.adds, 4);
    writeFileSync(join(dir, "same"), "one\ntwo\nthree\n");
    assert.deepEqual(makePatch(join(dir, "base"), join(dir, "same"), "same"), { patch: "", adds: 0, dels: 0 });
    const gone = makePatch(join(dir, "base"), join(dir, "deleted"), "deleted");
    assert.match(gone.patch, /\+\+\+ \/dev\/null/);
    assert.equal(gone.dels, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitDiff diffs a ref or range, adds named untracked files and drops secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-git-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
  try {
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    writeFileSync(join(dir, ".env"), "KEY=old\n");
    git("add", ".");
    git("commit", "-qm", "first");
    writeFileSync(join(dir, "a.txt"), "one\n2\n");
    writeFileSync(join(dir, ".env"), "KEY=new\n");
    writeFileSync(join(dir, "new.txt"), "fresh\n");
    const all = gitDiff(dir);
    assert.match(all.patch, /^diff --git a\/a\.txt b\/a\.txt$/m);
    assert.ok(!all.patch.includes("KEY="), "the .env change is left out");
    assert.deepEqual(all.dropped, [".env"]);
    assert.ok(!all.patch.includes("new.txt"), "untracked files only when named");
    const named = gitDiff(dir, "HEAD", ["new.txt", "a.txt"]);
    assert.match(named.patch, /\+\+\+ b\/new\.txt\n@@ -0,0 \+1 @@\n\+fresh/);
    assert.ok(looksLikeDiff(named.patch));
    assert.equal(gitDiff(dir, "staged").patch, "");
    git("commit", "-qam", "second");
    assert.match(gitDiff(dir, "HEAD~1..HEAD").patch, /^\+2$/m);
    assert.throws(() => gitDiff(dir, "--output=/tmp/x"), /not a plain ref/);
    assert.throws(() => gitDiff(tmpdir()), /not inside a git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filesMarkdown links a diffed path to its patch and notes skipped ones", () => {
  const files = tallyFiles({}, [{ tool: "edit", path: "a.ts" }, { tool: "edit", path: ".env" }, { tool: "edit", path: "c.ts" }], "/repo", "2026-10-07T10:00:00.000Z");
  const diffs = {
    "/repo/a.ts": { base: "base-1", patch: "diff-1.patch", adds: 3, dels: 1 },
    "/repo/.env": { base: null, patch: "diff-2.patch", skip: "sensitive" },
    "/repo/c.ts": { base: "base-3", patch: "diff-3.patch" },
  };
  const md = filesMarkdown(files, "/repo", 40, { diffs, sessionId: "s 1" });
  assert.match(md, /\| \[`a\.ts`\]\(\/s\/s%201\/f\/diff-1\.patch\) \| 1 edit · \+3\u00a0−1 \|/);
  assert.match(md, /\| `\.env` \| 1 edit · no diff \(sensitive\) \|/);
  assert.match(md, /\| `c\.ts` \| 1 edit \|/, "no patch yet, no link");

  const copies = { "/repo/a.ts": { file: "cur-1.txt", mtimeMs: 1, size: 1 }, "/repo/c.ts": { file: "cur-3.txt", mtimeMs: 1, size: 1 }, "/repo/.env": { skip: "sensitive" } };
  const both = filesMarkdown(files, "/repo", 40, { diffs, copies, sessionId: "s1" });
  assert.match(both, /\[`a\.ts`\]\(\/s\/s1\/f\/cur-1\.txt#diff\)/, "a copy with a diff");
  assert.match(both, /\[`c\.ts`\]\(\/s\/s1\/f\/cur-3\.txt\)/, "a copy alone");
  assert.match(both, /\| `\.env` \|/);
});

test("a symlink's target is judged too, and what the page gets is an empty patch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-link-"));
  try {
    const home = join(dir, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "config"), "Host *\n  IdentityFile ~/.ssh/id_ed25519\n");
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "proj", "app.ts"), "let a = 1;\n");
    const leak = join(dir, "notes.txt");
    // An ordinary file at pi's first edit, then a link into ~/.ssh in its place.
    writeFileSync(leak, "host *\n");
    const d = join(dir, "sess");
    mkdirSync(d);
    snapshotBase(d, leak);
    rmSync(leak);
    symlinkSync(join(home, ".ssh", "config"), leak);
    const fine = join(dir, "app-copy.ts");
    symlinkSync(join(dir, "proj", "app.ts"), fine);
    assert.equal(isSensitivePath(leak), false, "its own name is an ordinary one");
    const c = syncCopies(d, [leak, fine], {});
    assert.deepEqual(c[leak], { skip: "sensitive" });
    assert.equal(c[fine].file, `cur-${fileId(fine)}.txt`, "the ordinary file is the one copied onto the page");
    assert.deepEqual(readdirSync(d).sort(), ["auto-diffs.json", `cur-${fileId(fine)}.txt`, `base-${fileId(leak)}`].sort());
    // What the page shows is the patch, so that is what the claim is about: the
    // sensitive link gets an empty one, never the ~/.ssh file's contents.
    const out = await refreshFiles(d, tallyFiles({}, [{ tool: "edit", path: leak }], dir), new Set([leak]), dir);
    const patch = readFileSync(join(d, `diff-${fileId(leak)}.patch`), "utf8");
    assert.equal(patch, "");
    assert.ok(!patch.includes("IdentityFile"));
    assert.equal(out.diffs[leak].skip, "sensitive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed base read in a temp folder waits for the next edit instead of showing a new file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-base-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "work.rb");
  symlinkSync(file, file);
  snapshotBase(dir, file);
  rmSync(file);
  writeFileSync(file, "old\n");
  const files = tallyFiles({}, [{ tool: "edit", path: file }], dir);
  const settle = () => refreshFiles(dir, files, new Set([file]), dir);
  const before = (await settle()).diffs[file];
  assert.equal(before.skip, "unreadable");
  assert.equal(existsSync(join(dir, before.patch)), false);
  snapshotBase(dir, file);
  writeFileSync(file, "new\n");
  const after = (await settle()).diffs[file];
  assert.equal(after.skip, undefined);
  assert.equal(readFileSync(join(dir, after.base), "utf8"), "old\n");
  assert.match(readFileSync(join(dir, after.patch), "utf8"), /-old\n\+new/);
});

test("a skip a later read can cure is retried and cleared; a sensitive one stands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-retry-"));
  try {
    const d = join(dir, "sess");
    mkdirSync(d);
    const cure = join(dir, "a.rb");
    const keep = join(dir, ".env");
    writeFileSync(cure, "one\n");
    writeFileSync(keep, "KEY=1\n");
    const stamp = (p) => ({ mtimeMs: statSync(p).mtimeMs, size: statSync(p).size });
    // An entry as a settle during an editor's save-by-rename left it: no inode it
    // could read, so "changed" rather than a label for the rest of the session.
    const idx = {
      [cure]: { base: `base-${fileId(cure)}`, patch: `diff-${fileId(cure)}.patch`, skip: "changed", ...stamp(cure) },
      [keep]: { base: null, patch: `diff-${fileId(keep)}.patch`, skip: "sensitive", ...stamp(keep) },
    };
    writeFileSync(join(d, `base-${fileId(cure)}`), "one\n");
    writeFileSync(join(d, "auto-diffs.json"), JSON.stringify(idx, null, 2));
    const files = tallyFiles({}, [{ tool: "edit", path: cure }, { tool: "edit", path: keep }], dir);
    // Neither file moved, so only the retry rule re-diffs the "changed" one.
    const out = await refreshFiles(d, files, new Set(), dir);
    assert.equal(out.diffs[cure].skip, undefined, "the curable skip was tried again and cleared");
    assert.equal(out.diffs[cure].adds, 0, "and diffed (the copy still holds the base)");
    assert.equal(existsSync(join(d, idx[cure].patch)), true, "so it has a patch again");
    assert.equal(out.diffs[keep].skip, "sensitive", "a sensitive file stays skipped");
    assert.equal(existsSync(join(d, idx[keep].patch)), false, "and never gets a patch");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshFiles: a deleted file keeps its base's deletion diff, a skipped one gets none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-gone-"));
  try {
    const d = join(dir, "sess");
    mkdirSync(d);
    const gone = join(dir, "gone.rb");
    writeFileSync(gone, "one\ntwo\n");
    snapshotBase(d, gone);
    rmSync(gone);
    const out = await refreshFiles(d, tallyFiles({}, [{ tool: "edit", path: gone }], dir), new Set([gone]), dir);
    // Nothing live to read, and the base is a copy pi wrote: the deletion still shows.
    const patch = readFileSync(join(d, `diff-${fileId(gone)}.patch`), "utf8");
    assert.match(patch, /^--- a\/gone\.rb\n\+\+\+ \/dev\/null$/m);
    assert.equal(out.diffs[gone].dels, 2);
    assert.equal(out.diffs[gone].skip, undefined, "an ordinary deletion is not a skip");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncCopies copies changed files, refreshes on change and drops unfit or deleted ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-copies-"));
  try {
    const d = join(dir, "sess");
    mkdirSync(d);
    const a = join(dir, "a.rb");
    const env = join(dir, ".env");
    const bin = join(dir, "x.bin");
    writeFileSync(a, "one\n");
    writeFileSync(env, "KEY=1\n");
    writeFileSync(bin, Buffer.from([1, 0, 2]));
    let c = syncCopies(d, [a, env, bin], {});
    const file = `cur-${fileId(a)}.txt`;
    assert.deepEqual(Object.keys(c[a]), ["file", "mtimeMs", "size"]);
    assert.equal(c[a].file, file);
    assert.equal(readFileSync(join(d, file), "utf8"), "one\n");
    assert.deepEqual(c[env], { skip: "sensitive" });
    assert.deepEqual(c[bin], { skip: "binary" });
    writeFileSync(a, "one\ntwo\n");
    utimesSync(a, new Date(), new Date(Date.now() + 5000));
    c = syncCopies(d, [a], c);
    assert.equal(readFileSync(join(d, file), "utf8"), "one\ntwo\n");
    rmSync(a);
    c = syncCopies(d, [a], c);
    assert.deepEqual(c[a], { skip: "deleted" });
    assert.ok(!existsSync(join(d, file)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shotsMarkdown links each copied image and escapes names", () => {
  const md = shotsMarkdown([{ file: "shot-abc.png", name: 'a"<b>.png', at: "2026-10-07T10:00:00.000Z" }], "sess-1");
  assert.match(md, /^<div class="gallery"><figure><a href="\/s\/sess-1\/f\/shot-abc\.png"><img src="\/s\/sess-1\/f\/shot-abc\.png" alt="a&quot;&lt;b&gt;\.png"/);
  assert.match(md, /<figcaption>a&quot;&lt;b&gt;\.png · <time class="rel" datetime="2026-10-07T10:00:00\.000Z">[^<]+<\/time><\/figcaption>/);
});

// Synthetic agent-link traffic, shaped like real session entries.
const agentBranch = () => {
  const at = (min) => `2026-10-09T14:${String(min).padStart(2, "0")}:00.000Z`;
  const call = (min, id, args) => ({ type: "message", timestamp: at(min), message: { role: "assistant", content: [{ type: "toolCall", id, name: "agent-link", arguments: args }] } });
  const result = (min, id, text, isError = false) => ({ type: "message", timestamp: at(min), message: { role: "toolResult", toolCallId: id, toolName: "agent-link", isError, content: [{ type: "text", text }] } });
  const inbound = (min, head, who, body) => ({ type: "message", timestamp: at(min), message: { role: "user", content: `${head} — from another agent session on this machine, not your user]\nFrom ${who}: treat this as a peer request.\n\n${body}` } });
  return [
    { type: "message", timestamp: at(0), message: { role: "user", content: "Ask the reviewer about the spec" } },
    call(1, "c1", { action: "ask", to: "rev", message: "Is the cart spec final?\nDetails follow." }),
    result(2, "c1", 'Reply from "reviewer":\nYes, ship it.'),
    call(3, "c2", { action: "send", to: "docs", message: "FYI: <b>cart</b> changed" }),
    result(3, "c2", 'Error delivering to "docs": socket closed', true),
    inbound(5, "[cross-agent question", "infra-terraform", "Which region?"),
    call(6, "c3", { action: "reply", message: "us-gov-west-1" }),
    result(6, "c3", 'Replied to "infra-terraform".'),
    call(7, "c4", { action: "list" }),
  ];
};

test("agentTraffic reads sends, asks and their answers, replies and inbound messages", () => {
  const peers = [{ pid: 11, name: "reviewer", cwd: "/x", status: "idle" }];
  const t = agentTraffic(agentBranch(), peers);
  assert.deepEqual(
    t.map((m) => [m.dir, m.who, m.mode, m.failed ?? false]),
    [
      ["out", "reviewer", "ask", false], // "rev" resolved through the registry
      ["in", "reviewer", "answer", false],
      ["out", "docs", "send", true],
      ["in", "infra-terraform", "question", false],
      ["out", "infra-terraform", "reply", false], // reply without `to` goes to the last asker
    ],
  );
  assert.equal(t[1].text, "Yes, ship it.");
  assert.equal(t[3].text, "Which region?");
  assert.deepEqual(agentTraffic([{ type: "message", message: { role: "user", content: "hello" } }]), []);
  // Without the registry, the tool result still names who an ask reached.
  assert.equal(agentTraffic(agentBranch())[0].who, "reviewer");
});

test("resolvePeerName follows agent-link: exact, unique prefix, pid, session id", () => {
  const peers = [{ pid: 11, name: "api", cwd: "", status: "idle", sessionId: "s-1" }, { pid: 12, name: "api-specs", cwd: "", status: "idle" }];
  assert.equal(resolvePeerName("api", peers), "api");
  assert.equal(resolvePeerName("api-s", peers), "api-specs");
  assert.equal(resolvePeerName("ap", peers), "ap"); // ambiguous: left as typed
  assert.equal(resolvePeerName("12", peers), "api-specs");
  assert.equal(resolvePeerName("s-1", peers), "api");
});

test("agentsMarkdown: newest exchange first, live state, escaped text, a link to the peer's canvas", () => {
  const peers = [{ pid: 11, name: "reviewer", cwd: "/x/repo", status: "tool:bash", sessionId: "sess-r" }];
  const md = agentsMarkdown(agentBranch().length && agentTraffic(agentBranch(), peers), peers, (sid) => sid === "sess-r");
  const rows = md.split("\n");
  assert.equal(rows.length, 3);
  assert.match(rows[0], /^<details class="agent gone" data-agent="infra-terraform">.*<b>infra-terraform<\/b><span class="n">↑1 ↓1 · /);
  assert.match(rows[0], /<span class="pv">↑ us-gov-west-1<\/span>/);
  // The open list is newest first, and every time is a <time class="rel"> the page can make relative.
  assert.match(rows[0], /<ul><li class="out">.*<li class="in">/);
  assert.match(rows[0], /<span class="when">↑ <time class="rel" datetime="[^"]+">[^<]+<\/time> · /);
  assert.match(rows[1], /class="agent gone" data-agent="docs">.*<b>docs<\/b>.*send \(failed\)<\/span>FYI: &lt;b&gt;cart&lt;\/b&gt; changed/);
  assert.match(rows[2], /class="agent busy" data-agent="reviewer"><summary><span class="dot" title="tool:bash"><\/span><b>reviewer<\/b>/);
  assert.match(rows[2], /<span class="pv">↓ Yes, ship it\.<\/span>/);
  assert.match(rows[2], /<p class="where">\/x\/repo · <a href="\/s\/sess-r">canvas page<\/a><\/p>/);
  assert.ok(!md.includes("\n\n"), "no blank lines: each row stays one HTML block");
  // The modal shows each message whole: newlines kept as &#10;, the last 30.
  const many = Array.from({ length: 35 }, (_, i) => ({ who: "w", dir: i % 2 ? "in" : "out", at: `2026-10-09T12:${String(i).padStart(2, "0")}:00Z`, mode: "send", text: i === 34 ? "line 1\n\nline <2>" : `m${i}` }));
  const md2 = agentsMarkdown(many, []);
  assert.equal((md2.match(/<li /g) || []).length, 30);
  assert.match(md2, /<\/span>line 1&#10;&#10;line &lt;2&gt;<\/li>/);
  assert.ok(!md2.includes("\n"), "one line");
});

test("readPeers keeps live registry entries and drops dead ones and this process", () => {
  const d = mkdtempSync(join(tmpdir(), "peers-"));
  writeFileSync(join(d, "a.json"), JSON.stringify({ pid: process.ppid, name: "parent", cwd: "/p", status: "idle", sessionId: "s-p" }));
  writeFileSync(join(d, "b.json"), JSON.stringify({ pid: 999999, name: "dead", cwd: "/d", status: "idle" }));
  writeFileSync(join(d, "c.json"), JSON.stringify({ pid: process.pid, name: "me", cwd: "/m", status: "idle" }));
  writeFileSync(join(d, "d.json"), "{not json");
  assert.deepEqual(readPeers(d).map((p) => p.name), ["parent"]);
  assert.deepEqual(readPeers(join(d, "missing")), []);
  rmSync(d, { recursive: true, force: true });
});

test("short tool-free turns do not trigger a status run", () => {
  assert.equal(worthStatus({ user: "hi", tools: [], files: [], reply: "hello" }), false);
  assert.equal(worthStatus({ user: "hi", tools: [], files: [], reply: "x".repeat(400) }), true);
  assert.equal(worthStatus({ user: "hi", tools: [{ name: "read", arg: "a", error: false }], files: [], reply: "" }), true);
});

test("turnDigest carries previous status, tools, files and todos", () => {
  const d = turnDigest(
    { user: "go", tools: [{ name: "bash", arg: "make", error: true }], files: ["x.ts"], reply: "ok" },
    { goal: "G", now: "N", done: ["d"], open: [], next: [] },
    { name: "s", cwd: "/r", todo: ["[ ] #1 thing"] },
  );
  assert.match(d, /Previous status: \{"goal":"G"/);
  assert.match(d, /- bash: make \(failed\)/);
  assert.match(d, /Files changed: x\.ts/);
  assert.match(d, /- \[ \] #1 thing/);
  assert.match(turnDigest({ user: "", tools: [], files: [], reply: "" }, null), /Previous status: none/);
  const withSecs = turnDigest({ user: "", tools: [], files: [], reply: "" }, null, { sections: [{ id: "plan", title: "Plan", kind: "steps" }, { id: "auto-notes", title: "Notes", kind: "markdown", by: "auto" }] });
  assert.match(withSecs, /- plan: Plan \[steps\] \(agent's\)/);
  assert.match(withSecs, /- auto-notes: Notes \[markdown\] \(yours\)/);
});

test("lastTurn names a canvas post by kind and id, not by its file path", () => {
  const call = (args) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "canvas", arguments: args }] } });
  const t = lastTurn([
    { type: "message", message: { role: "user", content: "post it" } },
    call({ kind: "table", id: "commits-table", path: "/tmp/commits.json" }),
    call({ kind: "markdown", id: "old", remove: true }),
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "/tmp/a.txt" } }] } },
  ]);
  assert.deepEqual(t.tools.map((x) => x.arg), ["table commits-table", "remove old", "/tmp/a.txt"]);
});

test("lastTurn counts edits a codemode script made, from the result's nestedCalls", () => {
  const t = lastTurn([
    { type: "message", message: { role: "user", content: "fix it" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: { code: "..." } }] } },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "codemode",
        isError: false,
        nestedCalls: {
          complete: false,
          calls: [
            { id: "c1/1", name: "edit", arguments: { path: "a.md" }, status: "ok" },
            { id: "c1/2", name: "write", argumentsBytes: 900000, status: "ok" },
            { id: "c1/3", name: "edit", arguments: { path: "bad.md" }, status: "error" },
            { id: "c1/4", name: "read", arguments: { path: "r.md" }, status: "ok" },
          ],
        },
      },
    },
  ]);
  assert.deepEqual(t.ops, [{ tool: "edit", path: "a.md", id: "c1/1" }]);
  assert.deepEqual(t.files, ["a.md"]);
  // Live tool_result ops fill in the call whose arguments were omitted, without doubling c1/1.
  const merged = mergeOps(t.ops, [
    { tool: "edit", path: "a.md", id: "c1/1" },
    { tool: "write", path: "big.md", id: "c1/2" },
  ]);
  assert.deepEqual(merged.map((o) => o.path), ["a.md", "big.md"]);
});

test("canvas prompt is lean, names every kind, and keeps the safety and event rules", async () => {
  assert.match(STATUS_PROMPT, /restate one on the same topic in another form/);
  let tool;
  const pi = new Proxy({}, { get: (_, k) => (k === "registerTool" ? (d) => (tool = d) : k === "getSessionName" ? () => "" : k === "on" ? () => {} : () => {}) });
  await canvasExtension(pi);
  assert.match(tool.promptSnippet, /checklists, command output, timelines/);
  const chars = tool.description.length + JSON.stringify(tool.parameters).length + tool.promptGuidelines.join("").length + (tool.promptSnippet?.length ?? 0);
  assert.ok(chars <= 3500, `canvas schema + description + rules is ${chars} chars (~${Math.round(chars / 2.8)} tokens)`);
  const rules = tool.promptGuidelines.join("\n");
  assert.match(rules, /as you work, unasked: tables, .*plans \(steps\).*via other agents \(pipeline\)/);
  assert.match(rules, /blockquote, > on every line, not a code fence/);
  assert.match(tool.description, /notes, not approvals/);
  assert.match(rules, /\[event\].*widget.*canvas.*never codemode/s);
  assert.match(rules, /canvas help/);
  assert.match(rules, /external:true/);
  // Every kind has one line saying when to use it, and the everyday ones their shape.
  assert.equal(tool.parameters.properties.kind.type, "string", "a plain string enum, not 24 const objects");
  assert.deepEqual(tool.parameters.properties.kind.enum, [...TOOL_KINDS]);
  assert.ok(tool.parameters.properties.kind.enum.includes("help"));
  for (const k of KINDS) assert.match(tool.description, new RegExp(`^- ${k}: \\S`, "m"), `description covers ${k}`);
  for (const k of ["markdown", "table", "steps", "options", "terminal", "chart", "stats", "code", "diff", "image", "mermaid"]) {
    assert.match(tool.description, new RegExp(`^- ${k}: [^.]*;`, "m"), `${k} has a short shape`);
  }
  assert.match(tool.description, /kind:"help"/);
  for (const re of [/no secrets/, /Leave auto-\* sections alone/, /direct acts immediately/, /own address\/channel\/workspace/, /409 on reused messageId/, /mail\.reply one reply\.to/]) {
    assert.match(tool.description, re);
  }
});

test("canvas help for every kind and widget type names every field its validator reads", () => {
  const src = readFileSync(new URL("../extensions/canvas/index.ts", import.meta.url), "utf8");
  const at = (s) => {
    const i = src.indexOf(s);
    assert.ok(i >= 0, `found ${s}`);
    return i;
  };
  const js = new Set("length slice trim map filter forEach some every entries keys values push replace split join toLowerCase toUpperCase test exec match startsWith endsWith includes indexOf findIndex find reduce at sort reverse String Number Boolean Object Array JSON Math Date Buffer max min floor ceil abs isFinite isInteger from assign create freeze call apply bind".split(" "));
  const fields = (text) => {
    const re = /\b(?:s|spec|it|ev|st|c|k|o|n|ln|g|draft|a|head|item|reply|d|opts)\??\.([A-Za-z_][A-Za-z0-9_]*)/g;
    return [...new Set([...text.matchAll(re)].map((m) => m[1]).filter((p) => !js.has(p)))];
  };
  const check = (help, text, label, ignore = []) => {
    assert.ok(help, `${label} has help`);
    for (const p of fields(text)) {
      if (ignore.includes(p)) continue;
      assert.ok(new RegExp(`\\b${p}\\b`).test(help), `${label} help names ${p}`);
    }
  };
  const kindSlices = {
    terminal: [at('if (kind === "terminal")'), at('if (kind === "stats")')],
    stats: [at('if (kind === "stats")'), at('if (kind === "tracker")')],
    table: [at('if (kind === "table")'), at('if (kind === "steps")')],
    steps: [at('if (kind === "steps")'), at('if (kind === "json")')],
    timeline: [at('if (kind === "timeline")'), at('throw new Error(`${kind} has no spec`)')],
    pipeline: [at('export function normalizePipeline'), at('/**\n * A kanban board')],
    kanban: [at('export function normalizeKanban'), at('const TODO_ITEM')],
    tracker: [at('export function normalizeTracker'), at('export const TEAMS_CHAT_TYPES')],
    code: [at('export function normalizeCode'), at('/**\n * A file tree')],
    tree: [at('export function normalizeTree'), at('/**\n * Choices side by side')],
    options: [at('export function normalizeOptions'), at('export function normalizeKanban')],
    compare: [at('export function compareOptions'), at('const CHART_TYPES')],
    chart: [at('export function checkChart'), at('export default function canvas')],
  };
  for (const [kind, [a, b]] of Object.entries(kindSlices)) {
    check(helpText(kind), src.slice(a, b), kind, kind === "tree" ? ["ts"] : kind === "chart" ? ["to", "direct"] : []);
  }
  for (const k of KINDS) assert.ok(helpText(k), `help for ${k}`);
  for (const t of WIDGET_TYPES) assert.ok(helpText(`widget ${t}`), `help for widget ${t}`);
  const fnStart = at('export function normalizeWidget');
  const fnEnd = at('export function formatDecided');
  const fn = src.slice(fnStart, fnEnd);
  check(helpText("widget"), fn.slice(0, fn.indexOf('if (type === "github-pr"')), "widget");
  const branch = (type) => {
    let a;
    if (type === "slack-thread" || type === "teams-thread") a = fn.indexOf('if (type === "slack-thread" || type === "teams-thread")');
    else a = fn.indexOf(`if (type === "${type}"`);
    let b;
    if (type === "github-pr") b = fn.indexOf('} else if (type === "github-issue")');
    else if (type === "github-issue") b = fn.indexOf('} else if (type === "slack-thread" ||');
    else if (type === "slack-thread" || type === "teams-thread") b = fn.indexOf('} else if (type === "email")');
    else if (type === "email") b = fn.indexOf('} else if (type === "triage-deck")');
    else if (type === "triage-deck") b = fn.indexOf('} else if (type === "reminders")');
    else if (type === "reminders") b = fn.indexOf('} else if (type === "calendar")');
    else if (type === "calendar") b = fn.indexOf('} else {');
    else b = fn.indexOf("let json = JSON.stringify(out);");
    return fn.slice(a, b);
  };
  for (const t of ["github-pr", "github-issue", "email", "triage-deck", "reminders", "calendar"]) check(helpText(`widget ${t}`), branch(t), `widget ${t}`);
  check(helpText("widget slack-thread") + "\n" + helpText("widget teams-thread"), branch("slack-thread"), "slack/teams thread");
  const imessageStart = fn.indexOf('} else {\n    const img = avatarData');
  check(helpText("widget imessage"), fn.slice(imessageStart, fn.indexOf("let json = JSON.stringify(out);")), "widget imessage", ["emoji"]);
  assert.deepEqual(parseHelpTopics("widget email slack-thread, pipeline").topics, ["widget email", "widget slack-thread", "pipeline"]);
  assert.deepEqual(parseHelpTopics("triage-deck").topics, ["widget triage-deck"]);
});

test("canvas help makes no section, and first-use rules come once, again after compact/tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-help-test-"));
  const oldRoot = process.env.PI_CANVAS_ROOT;
  process.env.PI_CANVAS_ROOT = root;
  try {
    let tool;
    const handlers = new Map();
    const active = ["read", "bash", "canvas", "agent-link"];
    const pi = new Proxy({}, { get: (_, k) => {
      if (k === "registerTool") return (d) => (tool = d);
      if (k === "on") return (e, fn) => handlers.set(e, [...(handlers.get(e) ?? []), fn]);
      if (k === "getActiveTools") return () => [...active];
      if (k === "setActiveTools") return () => {};
      if (k === "getAllTools") return () => active.map((name) => ({ name }));
      if (k === "getSessionName") return () => "";
      if (k === "events") return { on: () => {}, emit: () => {} };
      return () => {};
    }});
    await canvasExtension(pi);
    const ctx = {
      cwd: tmpdir(), hasUI: false, mode: "print", isIdle: () => true,
      sessionManager: { getSessionId: () => "help-test", getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
      ui: new Proxy({}, { get: () => () => {} }),
      modelRegistry: { getAvailable: () => [], getProviderAuth: async () => undefined },
    };
    const exec = (params) => tool.execute("call", params, undefined, undefined, ctx);
    const fire = async (event, payload = {}) => { for (const fn of handlers.get(event) ?? []) await fn({ type: event, ...payload }, ctx); };
    // Help needs no tool_search and writes no section.
    const put = await tool.execute("canvas:put", { id: "internal", kind: "markdown", body: "fake" }, undefined, undefined, ctx);
    assert.ok(!put.isError);
    assert.doesNotMatch(put.content[0].text, /Canvas rules:/);
    const beforeHelp = readFileSync(join(root, "help-test", "sections.json"), "utf8");
    const help = await exec({ kind: "help", body: "widget email" });
    assert.match(help.content[0].text, /subject \(required\)/);
    assert.match(help.content[0].text, /external/);
    assert.equal(readFileSync(join(root, "help-test", "sections.json"), "utf8"), beforeHelp, "help makes no section");
    assert.deepEqual(active, ["read", "bash", "canvas", "agent-link"], "canvas stays active without tool_search");
    // The first successful answer (here help) carries the how-to rules; the next does not.
    assert.match(help.content[0].text, /lightest canvas kind that fits/);
    assert.match(help.content[0].text, /stable id; replace it as the topic changes/);
    assert.match(help.content[0].text, /post a pipeline section/);
    const second = await exec({ id: "note", kind: "markdown", body: "hello again" });
    assert.doesNotMatch(second.content[0].text, /Canvas rules:/);
    for (const event of ["session_compact", "session_tree"]) {
      await fire(event);
      const again = await exec({ id: "note", kind: "markdown", body: `after ${event}` });
      assert.match(again.content[0].text, /Canvas rules:/, event);
    }
    // An [event] custom message gets its widget's help right away.
    const returned = [];
    for (const fn of handlers.get("before_agent_start") ?? []) returned.push(await fn({ type: "before_agent_start", messageType: "custom", message: { content: "[event] slack: mention in #eng\n\nhello" } }, ctx));
    const msg = returned.find((r) => r?.message?.customType === "canvas-event-help");
    assert.ok(msg, "event help message returned");
    assert.match(msg.message.content, /widget type: slack-thread/);
    assert.match(msg.message.content, /channel \(required/);
  } finally {
    if (oldRoot === undefined) delete process.env.PI_CANVAS_ROOT;
    else process.env.PI_CANVAS_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("every validation error carries the exact fields of its kind or widget type", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-err-test-"));
  const oldRoot = process.env.PI_CANVAS_ROOT;
  process.env.PI_CANVAS_ROOT = root;
  try {
    let tool;
    const pi = new Proxy({}, { get: (_, k) => (k === "registerTool" ? (d) => (tool = d) : k === "getSessionName" ? () => "" : k === "on" ? () => {} : () => {}) });
    await canvasExtension(pi);
    const ctx = {
      cwd: tmpdir(), hasUI: false, mode: "print", isIdle: () => true,
      sessionManager: { getSessionId: () => "err-test", getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
      ui: new Proxy({}, { get: () => () => {} }),
      modelRegistry: { getAvailable: () => [], getProviderAuth: async () => undefined },
    };
    const exec = (params) => tool.execute("call", params, undefined, undefined, ctx);
    const cases = [
      [{ id: "x", kind: "table", body: "{}" }, /columns/],
      [{ id: "x", kind: "chart", body: "{}" }, /series/],
      [{ id: "x", kind: "options", body: "{}" }, /recommended/],
      [{ id: "x", kind: "widget", body: JSON.stringify({ type: "email" }) }, /subject \(required\)/],
      [{ id: "x", kind: "widget", body: JSON.stringify({ type: "slack-thread", channel: "c", messages: [] }) }, /slack\.reply/],
      [{ id: "x", kind: "compare", paths: ["a"] }, /mode\?: slider/],
    ];
    for (const [params, field] of cases) {
      await assert.rejects(exec(params), (e) => {
        assert.match(e.message, /Shape \(canvas help "/);
        assert.match(e.message, field);
        assert.ok(e.message.includes(helpText(params.kind === "widget" ? `widget ${JSON.parse(params.body).type}` : params.kind)));
        return true;
      });
    }
    // Every kind and widget type has a spec to append, and unknown topics list the choices.
    for (const k of KINDS) assert.ok(specForError(k).includes(helpText(k)));
    for (const t of WIDGET_TYPES) assert.ok(specForError("widget", JSON.stringify({ type: t })).includes(helpText(`widget ${t}`)));
    assert.match(specForError(undefined), /Canvas kinds:/);
  } finally {
    if (oldRoot === undefined) delete process.env.PI_CANVAS_ROOT;
    else process.env.PI_CANVAS_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseLineRange reads one line or a range", () => {
  assert.deepEqual(parseLineRange("40-45"), [40, 45]);
  assert.deepEqual(parseLineRange("42"), [42, 42]);
  assert.deepEqual(parseLineRange(7), [7, 7]);
  assert.deepEqual(parseLineRange("3 – 9"), [3, 9]);
  for (const bad of ["9-3", "0", "a-b", "", -1, null]) assert.equal(parseLineRange(bad), null, String(bad));
});

test("normalizeCode keeps the asked lines, ranges and notes, and checks they fit", () => {
  const src = `${Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
  const s = JSON.parse(normalizeCode({ lines: "40-45", highlight: ["42"], notes: [{ lines: "43-44", text: "here `x`", tone: "warn" }], caption: "c" }, src, "lib/a.ts", ".ts"));
  assert.equal(s.path, "lib/a.ts");
  assert.equal(s.lang, "typescript");
  assert.equal(s.start, 40);
  assert.equal(s.total, 60);
  assert.equal(s.code.split("\n").length, 6);
  assert.equal(s.code.split("\n")[0], "line 40");
  assert.deepEqual(s.highlight, [[42, 42]]);
  assert.deepEqual(s.notes, [{ from: 43, to: 44, text: "here `x`", tone: "warn" }]);
  // A range past the end is clipped; no options means the whole file.
  assert.equal(JSON.parse(normalizeCode({ lines: "58-90" }, src, "a")).code, "line 58\nline 59\nline 60");
  assert.equal(JSON.parse(normalizeCode(null, "a\r\nb\r\n", "Makefile")).code, "a\nb");
  assert.equal(JSON.parse(normalizeCode(null, "x", "Dockerfile")).lang, "dockerfile", "known file names");
  assert.equal(JSON.parse(normalizeCode({ lang: "Ruby" }, "x", "a.txt")).lang, "ruby", "lang wins over the extension");
  assert.equal(JSON.parse(normalizeCode(null, "x", "a.unknown", ".unknown")).lang, undefined);
  assert.throws(() => normalizeCode({ lines: "40-45", highlight: ["50"] }, src, "a"), /outside the lines shown \(40-45\)/);
  assert.throws(() => normalizeCode({ lines: "40-45", notes: [{ lines: "39", text: "t" }] }, src, "a"), /notes\[0\]\.lines/);
  assert.throws(() => normalizeCode({ notes: [{ lines: "1" }] }, src, "a"), /needs text/);
  assert.throws(() => normalizeCode({ notes: [{ lines: "1", text: "t", tone: "pink" }] }, src, "a"), /tone must be/);
  assert.throws(() => normalizeCode({ lines: "61" }, src, "a"), /file has 60 lines/);
  assert.throws(() => normalizeCode({ lines: "forty" }, src, "a"), /lines must be a range/);
  assert.throws(() => normalizeCode(null, "a\u0000b", "a"), /binary/);
  assert.throws(() => normalizeCode(null, "x\n".repeat(2500), "a"), /at most 2000/);
  assert.throws(() => normalizeCode([], src, "a"), /JSON object/);
});

test("normalizeTree takes a map, an array or entries, and tells tags from notes", () => {
  const t = JSON.parse(normalizeTree({ root: "repo", caption: "c", entries: { "src/a.ts": "added", "./src/lib/b.ts": { tag: "changed", note: "n" }, "docs/": "the docs", "README.md": "Changed" } }));
  assert.equal(t.root, "repo");
  assert.deepEqual(t.entries, [
    { path: "src/a.ts", tag: "added" },
    { path: "src/lib/b.ts", tag: "changed", note: "n" },
    { path: "docs/", note: "the docs" },
    { path: "README.md", tag: "changed" },
  ]);
  assert.deepEqual(JSON.parse(normalizeTree(["a", { path: "b", tag: "deleted" }, "a"])).entries, [{ path: "a" }, { path: "b", tag: "deleted" }], "repeats dropped");
  assert.deepEqual(JSON.parse(normalizeTree({ "x/y": true })).entries, [{ path: "x/y" }], "a bare map");
  assert.throws(() => normalizeTree({ entries: { a: { tag: "new" } } }), /tag must be one of/);
  assert.throws(() => normalizeTree({ entries: [] }), /at least one/);
  assert.throws(() => normalizeTree("src"), /tree needs entries/);
  assert.throws(() => normalizeTree(["/"]), /needs a path/);
});

test("normalizeOptions checks choices, scores and one recommendation", () => {
  const o = JSON.parse(normalizeOptions({ question: "Which?", options: [{ label: "A", pros: ["fast"], cons: [""], scores: { Effort: 2 }, recommended: true, pick: "do A" }, "B"] }));
  assert.equal(o.question, "Which?");
  assert.deepEqual(o.options[0], { label: "A", pros: ["fast"], scores: { Effort: 2 }, recommended: true, pick: "do A" });
  assert.deepEqual(o.options[1], { label: "B" });
  assert.equal(JSON.parse(normalizeOptions(["x", "y"])).options.length, 2, "a bare array");
  assert.throws(() => normalizeOptions({ options: ["only"] }), /at least two/);
  assert.throws(() => normalizeOptions(Array(7).fill("x")), /at most 6/);
  assert.throws(() => normalizeOptions([{ label: "a", recommended: true }, { label: "b", recommended: true }]), /at most one/);
  assert.throws(() => normalizeOptions([{ label: "a", scores: { x: 6 } }, "b"]), /from 0 to 5/);
  assert.throws(() => normalizeOptions([{ label: "a", pros: "fast" }, "b"]), /array of strings/);
  assert.throws(() => normalizeOptions([{}, "b"]), /needs a label/);
});

test("a tracker is a title, and an optional number, state, note and link", () => {
  const t = JSON.parse(normalizeTracker({ id: 213, title: "Show the card", state: "doing", note: "waiting on Alex", href: "http://bench.lab.home/#/projects/4/features/213" }));
  assert.equal(t.source, undefined);
  assert.equal(t.id, "213");
  assert.equal(t.state, "doing");
  assert.equal(t.href, "http://bench.lab.home/#/projects/4/features/213");
  assert.equal(JSON.parse(normalizeTracker({ id: "#42", title: "x" })).id, "42");
  assert.throws(() => normalizeTracker({}), /title/);
  assert.throws(() => normalizeTracker({ title: "x", href: "ftp://nope" }), /http/);
  assert.equal(JSON.parse(normalizeSpec("tracker", JSON.stringify({ title: "An issue", source: "GitHub" }))).source, undefined);
});

test("byteRange reads a Range header against a size", () => {
  assert.deepEqual(byteRange("bytes=2-5", 10), { start: 2, end: 5 });
  assert.deepEqual(byteRange("bytes=4-", 10), { start: 4, end: 9 });
  assert.deepEqual(byteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(byteRange("bytes=0-99", 10), { start: 0, end: 9 }, "an end past the file is clipped");
  assert.deepEqual(byteRange("bytes=10-", 10), { bad: true });
  for (const h of [undefined, "", "bytes=-", "items=1-2", "bytes=1-2,4-5"]) assert.equal(byteRange(h, 10), null, String(h));
});

test("parseStatus accepts fenced JSON and clamps lists", () => {
  const s = parseStatus('```json\n{"goal":"Build canvas","now":"testing","done":["a","b","c","d","e","f","g"],"open":[1,"q"],"next":["n"]}\n```');
  assert.equal(s.goal, "Build canvas");
  assert.equal(s.done.length, 6);
  assert.deepEqual(s.open, ["q"]);
  assert.equal(parseStatus("no json here"), null);
  assert.equal(parseStatus('{"goal":""}'), null);
  assert.equal(parseStatus("{broken"), null);
});

test("openTodos keeps open, claimed and blocked tasks", () => {
  const t = openTodos("# Tasks\n- [x] #1 done\n- [ ] #2 open\n- [/] #3 mine [@pi]\n- [!] #4 stuck\n- [-] #5 dropped");
  assert.deepEqual(t, ["[ ] #2 open", "[/] #3 mine [@pi]", "[!] #4 stuck"]);
});

test("upsertSection replaces by id and moves it last", () => {
  const a = { id: "a", title: "A", kind: "markdown", file: "a.md", order: 100, at: "1" };
  const b = { id: "b", title: "B", kind: "markdown", file: "b.md", order: 100, at: "1" };
  const list = upsertSection([a, b], { ...a, title: "A2", at: "2" });
  assert.deepEqual(list.map((s) => `${s.id}:${s.title}`), ["b:B", "a:A2"]);
});

test("leftHalfBounds reads display 1 from wrangle displays", () => {
  const out = "0  x=0       y=30      1440x2530\n1  x=-1920   y=351     1920x1080\n";
  assert.deepEqual(leftHalfBounds(out), [-1920, 351, -960, 1431]);
  assert.equal(leftHalfBounds("0  x=0 y=30 1440x900"), undefined);
});

test("allowedHost accepts only loopback names on the port", () => {
  assert.equal(allowedHost("127.0.0.1:8790", 8790), true);
  assert.equal(allowedHost("localhost:8790", 8790), true);
  assert.equal(allowedHost("evil.example:8790", 8790), false);
  assert.equal(allowedHost("127.0.0.1:9999", 8790), false);
  assert.equal(allowedHost(undefined, 8790), false);
});

/** A port nothing holds right now (the daemon's own bind can still race, but with no one). */
async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "canvas-test-"));
  const mk = (id, meta, files = {}) => {
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, "meta.json"), JSON.stringify({ id, ...meta }));
    for (const [n, v] of Object.entries(files)) writeFileSync(join(root, id, n), v);
  };
  return { root, mk };
}

test("listSessions puts live sessions first and summarizes them", () => {
  const { root, mk } = tempRoot();
  try {
    mk("dead1", { name: "old", pid: 999999, ended: "2026-01-01T00:00:00Z" });
    mk("live1", { name: "now", pid: process.pid }, {
      "status.json": JSON.stringify({ goal: "g", now: "n", open: ["a", "b"], done: ["c"] }),
      "sections.json": JSON.stringify([{ id: "a", file: "a.md" }]),
    });
    mkdirSync(join(root, ".vendor"));
    const list = listSessions(root);
    assert.deepEqual(list.map((s) => s.id), ["live1", "dead1"]);
    assert.equal(list[0].live, true);
    assert.equal(list[0].sections, 1);
    assert.equal("findings" in list[0], false, "no findings count any more");
    assert.deepEqual([list[0].open, list[0].next, list[0].done], [2, 0, 1]);
    assert.deepEqual([list[1].open, list[1].next, list[1].done], [0, 0, 0]);
    assert.equal(list[1].live, false);
    assert.equal(sessionState(root, "live1").status.goal, "g");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon reports pi's program state, done for unknown, ended when pi is gone", () => {
  const { root, mk } = tempRoot();
  try {
    mk("busy", { pid: process.pid }, { "activity.json": JSON.stringify({ state: "working" }) });
    mk("ask", { pid: process.pid }, { "activity.json": JSON.stringify({ state: "blocked", message: "Allow bash?", at: "2026-10-09T18:00:00.000Z" }) });
    mk("legacy", { pid: process.pid }, { "activity.json": JSON.stringify({ state: "waiting" }) });
    mk("old", { pid: process.pid }); // written before activity.json existed
    mk("gone", { pid: 999999 }, { "activity.json": JSON.stringify({ state: "working", message: "x" }) });
    assert.equal(sessionState(root, "busy").activity, "working");
    assert.deepEqual([sessionState(root, "ask").activity, sessionState(root, "ask").activityMessage], ["blocked", "Allow bash?"]);
    assert.equal(sessionState(root, "legacy").activity, "done");
    assert.equal(sessionState(root, "old").activity, "done");
    assert.deepEqual([sessionState(root, "gone").activity, sessionState(root, "gone").activityMessage], ["ended", ""]);
    assert.equal(listSessions(root).find((s) => s.id === "ask").activityMessage, "Allow bash?");
    assert.equal(listSessions(root).find((s) => s.id === "ask").activityAt, "2026-10-09T18:00:00.000Z", "when the state changed, for the waiting banner");
    assert.equal(sessionState(root, "gone").activityAt, undefined, "no change time once pi is gone");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon passes the current or last turn through, and drops a malformed one", () => {
  const { root, mk } = tempRoot();
  try {
    mk("run", { pid: process.pid }, { "turn.json": JSON.stringify({ n: 2, started: "2026-10-09T18:00:00.000Z" }) });
    mk("done", { pid: process.pid }, { "turn.json": JSON.stringify({ n: 3, started: "2026-10-09T18:00:00.000Z", ended: "2026-10-09T18:04:00.000Z", extra: 1 }) });
    mk("bad", { pid: process.pid }, { "turn.json": JSON.stringify({ started: 5 }) });
    mk("none", { pid: process.pid });
    assert.deepEqual(sessionState(root, "run").turn, { started: "2026-10-09T18:00:00.000Z" });
    assert.deepEqual(sessionState(root, "done").turn, { started: "2026-10-09T18:00:00.000Z", ended: "2026-10-09T18:04:00.000Z" });
    assert.equal(sessionState(root, "bad").turn, undefined);
    assert.equal(sessionState(root, "none").turn, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon carries the last response from reply.json", () => {
  const { root, mk } = tempRoot();
  try {
    mk("a", { pid: process.pid });
    assert.equal(sessionState(root, "a").reply, null);
    writeFileSync(join(root, "a", "reply.json"), JSON.stringify({ prompt: "why?", text: "Because.", at: "2026-10-12T15:00:00.000Z" }));
    assert.deepEqual(sessionState(root, "a").reply, { prompt: "why?", text: "Because.", at: "2026-10-12T15:00:00.000Z", next: [] });
    writeFileSync(join(root, "a", "reply.json"), JSON.stringify({ text: "Because.", next: ["Push", 3, " ", "x".repeat(2000)] }));
    assert.deepEqual(sessionState(root, "a").reply.next.map((t) => t.length), [4, 1000], "Next steps: strings only, clipped");
    assert.equal(listSessions(root).find((s) => s.id === "a").reply, "Because.", "the list gets a preview");
    writeFileSync(join(root, "a", "reply.json"), JSON.stringify({ prompt: 3, text: "x".repeat(200_000) }));
    const r = readReply(join(root, "a"));
    assert.equal(r.prompt, "");
    assert.equal(r.text.length, 100_000);
    writeFileSync(join(root, "a", "reply.json"), JSON.stringify({ text: "  " }));
    assert.equal(readReply(join(root, "a")), null, "blank");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("replyPreview: one line of plain text for the session list", () => {
  assert.equal(replyPreview("Added **Last response**.\n\n- Renders [as markdown](https://x.y)\n- Copy `it`\n\n| A | B |\n|---|---|\n| 1 | 2 |"), "Added Last response. Renders as markdown · Copy it · A B · 1 2");
  assert.equal(replyPreview("## Done\n\n```sh\nmake deploy\n```\n\nsnake_case and 2*3*4 stay; _it_ *it* ~~gone~~ ![img](u)"), "Done · snake_case and 2*3*4 stay; it it gone");
  assert.equal(replyPreview("```\nunclosed\nfence"), "");
  assert.equal(replyPreview("x".repeat(300)).length, 240);
  assert.ok(replyPreview("x".repeat(300)).endsWith("…"));
  assert.equal(replyPreview(null), "");
});

test("daemon shows the watcher's snapshot on every page while its pi lives", () => {
  const { root, mk } = tempRoot();
  try {
    mk("a", { pid: process.pid });
    mk("b", { pid: process.pid });
    assert.equal(sessionState(root, "a").watch, null, "no watcher");
    writeFileSync(join(root, ".watch.json"), JSON.stringify({ pid: process.pid, at: "2026-10-12T15:00:00.000Z", started: true, needs: [{ n: 3, from: "Dana" }] }));
    for (const id of ["a", "b"]) assert.deepEqual(sessionState(root, id).watch, { at: "2026-10-12T15:00:00.000Z", started: true, needs: [{ n: 3, from: "Dana" }] }, `page ${id}, without the pid`);
    assert.equal(readWatch(root).needs[0].from, "Dana");
    assert.ok(!listSessions(root).some((s) => s.id.startsWith(".")), "not a session");
    writeFileSync(join(root, ".watch.json"), JSON.stringify({ pid: 999999, started: true }));
    assert.equal(readWatch(root), null, "its pi is gone");
    writeFileSync(join(root, ".watch.json"), "{nope");
    assert.equal(readWatch(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("canvas.ts writes watch:state to <root>/.watch.json (mode 600) and removes it on null", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-watch-"));
  const was = process.env.PI_CANVAS_ROOT;
  process.env.PI_CANVAS_ROOT = root;
  try {
    const on = {};
    const events = { on: (name, fn) => (on[name] = fn), emit: () => {} };
    const pi = new Proxy({}, { get: (_, k) => (k === "events" ? events : k === "getSessionName" ? () => "" : () => {}) });
    await canvasExtension(pi);
    const file = join(root, ".watch.json");
    on["watch:state"]({ started: true, needs: [{ n: 1, from: "Dana", text: "hi" }] });
    const w = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(w.pid, process.pid);
    assert.equal(w.needs[0].from, "Dana");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const at = w.at;
    await new Promise((r) => setTimeout(r, 5));
    on["watch:state"]({ started: true, needs: [{ n: 1, from: "Dana", text: "hi" }] });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).at, at, "unchanged: not rewritten");
    on["watch:state"](null);
    assert.equal(existsSync(file), false);
    writeFileSync(file, JSON.stringify({ pid: 999999 }));
    on["watch:state"](null);
    assert.equal(existsSync(file), true, "another pi's file stays");
  } finally {
    if (was === undefined) delete process.env.PI_CANVAS_ROOT;
    else process.env.PI_CANVAS_ROOT = was;
    rmSync(root, { recursive: true, force: true });
  }
});

test("ActivityTracker follows pi's program status rules", () => {
  const t = new ActivityTracker();
  const run = (...events) => {
    for (const e of events) t.handle(typeof e === "string" ? { type: e } : e);
    return t.current();
  };
  const reply = (extra = {}) => ({ type: "message_end", message: { role: "assistant", stopReason: "stop", ...extra } });
  assert.deepEqual(t.current(), { state: "idle" }, "starts idle");
  assert.deepEqual(run("agent_start"), { state: "working" });
  assert.deepEqual(run({ type: "message_end", message: { role: "user" } }), { state: "working" }, "user messages do not decide");
  assert.deepEqual(run(reply(), { type: "agent_settled", aborted: false }), { state: "done" });

  // A dialog blocks over everything, the newest one wins, and closing restores.
  assert.deepEqual(run("agent_start", { type: "ui_prompt_start", kind: "confirm", title: "Allow bash?\nrm -rf x" }), { state: "blocked", message: "Allow bash?" });
  assert.deepEqual(run({ type: "ui_prompt_start", kind: "select", title: "Pick" }), { state: "blocked", message: "Pick" });
  assert.deepEqual(run({ type: "ui_prompt_end", kind: "select", title: "Pick" }), { state: "blocked", message: "Allow bash?" });
  assert.deepEqual(run({ type: "ui_prompt_end", kind: "confirm", title: "Allow bash?\nrm -rf x" }), { state: "working" });

  // An error is replaced by a successful retry; a final error sticks.
  assert.deepEqual(run(reply({ stopReason: "error", errorMessage: "server_busy\ndetails" }), reply(), { type: "agent_settled" }), { state: "done" });
  assert.deepEqual(run("agent_start", reply({ stopReason: "error", errorMessage: "\n  quota exceeded\nmore" }), { type: "agent_settled" }), { state: "error", message: "quota exceeded" });

  // Cancelling settles idle.
  assert.deepEqual(run("agent_start", { type: "agent_settled", aborted: true }), { state: "idle" });

  // Compaction is working; a manual one outside a run ends done, a failed one error.
  assert.deepEqual(run({ type: "session_before_compact", reason: "manual" }), { state: "working", message: "Compacting context" });
  assert.deepEqual(run({ type: "session_compact", reason: "manual" }), { state: "done" });
  assert.deepEqual(run({ type: "session_before_compact", reason: "manual" }, { type: "session_compact_failed", reason: "manual", aborted: false, errorMessage: "too big" }), { state: "error", message: "too big" });
  assert.deepEqual(run({ type: "session_before_compact", reason: "manual" }, { type: "session_compact_failed", reason: "manual", aborted: true }), { state: "idle" });
});

test("prune keeps a fresh empty session folder", () => {
  const { root } = tempRoot();
  try {
    mkdirSync(join(root, "empty1"));
    assert.deepEqual(prune(root, 30, Date.now(), { sessionFiles: new Map() }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prune removes sent records with the session canvas", () => {
  const { root, mk } = tempRoot();
  try {
    mk("old-dead", { pid: 999999 });
    const sent = join(root, "old-dead", "sent");
    mkdirSync(sent);
    writeFileSync(join(sent, "abcdef0123456789_-abcd"), "ok");
    assert.deepEqual(prune(root, 30, Date.now() + 40 * 86_400_000, { sessionFiles: new Map() }), ["old-dead"]);
    assert.equal(existsSync(sent), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prune deletes only old sessions whose pi is gone", () => {
  const { root, mk } = tempRoot();
  try {
    mk("old-dead", { pid: 999999 });
    mk("old-live", { pid: process.pid });
    mk("new-dead", { pid: 999999 });
    const past = new Date(Date.now() - 40 * 86_400_000);
    for (const id of ["old-dead", "old-live"]) {
      utimesSync(join(root, id, "meta.json"), past, past);
      utimesSync(join(root, id), past, past);
    }
    // No transcript map: no session has one, so nothing is kept for a transcript's sake.
    assert.deepEqual(prune(root, 30, Date.now(), { sessionFiles: new Map() }), ["old-dead"]);
    assert.deepEqual(listSessions(root).map((s) => s.id).sort(), ["new-dead", "old-live"]);
    // A transcript still in use keeps a dead folder: /resume into an old folder leaves its meta
    // saying ended, so the folder alone can't say nobody is in it. prune.mjs reads the same map.
    utimesSync(join(root, "new-dead", "meta.json"), past, past);
    utimesSync(join(root, "new-dead"), past, past);
    assert.deepEqual(prune(root, 30, Date.now(), { sessionFiles: new Map([["new-dead", Date.now() - 86_400_000]]) }), []);
    assert.deepEqual(prune(root, 30, Date.now(), { sessionFiles: new Map([["new-dead", Date.now() - 40 * 86_400_000]]) }), ["new-dead"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function get(port, path, host = `127.0.0.1:${port}`, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host, ...extra } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function post(port, path, body, headers) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("clipTarget clips the real file for a copy, a named copy for a diff, else the session file", () => {
  const { root, mk } = tempRoot();
  try {
    const real = join(root, "work", "page.mjs");
    mkdirSync(join(root, "work"));
    writeFileSync(real, "x");
    mk("s1", { pid: process.pid }, {
      "auto-copies.json": JSON.stringify({ [real]: { file: "cur-aaaaaaaaaaaa.txt" }, "/gone/old.rb": { file: "cur-bbbbbbbbbbbb.txt" } }),
      "auto-diffs.json": JSON.stringify({ [real]: { patch: "diff-aaaaaaaaaaaa.patch" } }),
      "cur-aaaaaaaaaaaa.txt": "x",
      "cur-bbbbbbbbbbbb.txt": "y",
      "diff-aaaaaaaaaaaa.patch": "p",
      "plan.md": "# p",
      "base-aaaaaaaaaaaa": "x",
    });
    const dir = join(root, "s1");
    assert.deepEqual(clipTarget(root, "s1", "cur-aaaaaaaaaaaa.txt"), { path: real });
    assert.deepEqual(clipTarget(root, "s1", "cur-bbbbbbbbbbbb.txt"), { copy: [join(dir, "cur-bbbbbbbbbbbb.txt"), "old.rb"] }, "gone: the copy, under its name");
    assert.deepEqual(clipTarget(root, "s1", "diff-aaaaaaaaaaaa.patch"), { copy: [join(dir, "diff-aaaaaaaaaaaa.patch"), "page.mjs.patch"] });
    assert.deepEqual(clipTarget(root, "s1", "plan.md"), { path: join(dir, "plan.md") });
    assert.equal(clipTarget(root, "s1", "base-aaaaaaaaaaaa"), null);
    assert.equal(clipTarget(root, "s1", "nope.md"), null);
    assert.equal(clipTarget(root, "../s1", "plan.md"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PLAN_JS: an html-plan keeps its answers through the page, not its own origin", async () => {
  const { runInNewContext } = await import("node:vm");
  const posted = [];
  const parent = { postMessage: (data) => posted.push(data) };
  const window = { name: 'canvas-store:{"answer":"yes","n":7}', parent };
  runInNewContext(PLAN_JS, { window, Proxy, Map, Array, JSON, Object, String, setTimeout, clearTimeout });
  const ls = window.localStorage;
  assert.equal(window.name, "", "the hand-over is read once and cleared");
  assert.equal(ls.getItem("answer"), "yes", "starts from what the page saved");
  assert.equal(ls.getItem("n"), null, "non-string values are dropped");
  assert.equal(ls.answer, "yes", "property access works like Storage");
  ls.setItem("q2", "b");
  ls.q3 = "c";
  delete ls.answer;
  assert.equal(ls.length, 2);
  assert.deepEqual(Object.keys(ls).sort(), ["q2", "q3"]);
  assert.equal(posted.length, 0, "changes are batched");
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ canvasPlanStore: { q2: "b", q3: "c" } }], "one post with the whole store");
  window.sessionStorage.setItem("tmp", "1");
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(posted.length, 1, "sessionStorage is in memory only");
});

test("scriptable section types get the sandbox CSP; images, PDFs and video don't", () => {
  for (const t of ["text/html; charset=utf-8", "image/svg+xml", "application/xhtml+xml", "text/xml"]) assert.ok(scriptableType(t), t);
  for (const t of ["image/png", "application/pdf", "video/mp4", "text/plain; charset=utf-8", "application/json; charset=utf-8"]) assert.ok(!scriptableType(t), t);
  assert.match(SANDBOXED_SECTION_CSP, /^default-src[\s\S]*; sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads$/);
  assert.match(SANDBOXED_SECTION_CSP, /media-src 'self' data: blob:/, "inline audio and video (a voice sample's data: URI) play");
});

test("withKit puts the kit and frame script at the top of the head, unless the page opts out", () => {
  const css = ":root{--x:1}";
  const full = withKit("<!doctype html><html><head><title>t</title></head><body>b</body></html>", css);
  assert.match(full, /^<!doctype html><html><head><style id="canvas-kit">\n:root\{--x:1\}<\/style>\n<script>[\s\S]+<\/script>\n<title>t<\/title>/);
  assert.match(withKit("<html lang=en><body>b</body></html>", css), /^<html lang=en><style id="canvas-kit">/);
  assert.match(withKit("<!DOCTYPE html>\n<div>x</div>", css), /^<!DOCTYPE html><style id="canvas-kit">/, "never before the doctype");
  assert.match(withKit("<div>x</div>", css), /^<!doctype html>\n<style id="canvas-kit">[\s\S]*<div>x<\/div>$/, "a fragment gets a doctype");
  const off = withKit('<head><meta name="canvas-kit" content="off"></head>', css);
  assert.doesNotMatch(off, /canvas-kit">/);
  assert.match(off, /<script>[\s\S]*canvasFrame/, "the frame script stays, so the frame still sizes");
});

test("the page links render.css before its own <style>", () => {
  const daemon = readFileSync(new URL("../extensions/canvas/daemon.mjs", import.meta.url), "utf8");
  const page = readFileSync(new URL("../extensions/canvas/page.mjs", import.meta.url), "utf8");
  const link = daemon.indexOf('<link rel="stylesheet" href="/assets/render.css">');
  assert.ok(link > 0, "the shell links the renderers' stylesheet");
  assert.ok(link < daemon.indexOf('<script src="/assets/page.mjs"'), "before the page module runs");
  // The page appends its own rules to <head> while that module runs, so the link comes first.
  assert.match(page, /const style = document\.createElement\("style"\);\nstyle\.textContent = CSS;\ndocument\.head\.append\(style\);/);
});

test("checkChart accepts good specs and explains bad ones", () => {
  const ok = (s) => assert.equal(checkChart(JSON.stringify(s)), "");
  ok({ type: "bar", labels: ["a", "b"], series: [{ name: "x", data: [1, null] }] });
  ok({ type: "scatter", series: [{ data: [[1, 2], { x: 3, y: 4 }] }] });
  ok({ type: "donut", labels: ["a", "b"], series: [{ data: [3, 0] }] });
  assert.match(checkChart("{nope"), /must be JSON/);
  assert.match(checkChart("[]"), /JSON object/);
  assert.match(checkChart('{"type":"radar","series":[]}'), /bar, line, area, scatter, pie, donut/);
  assert.match(checkChart('{"type":"bar","series":[]}'), /needs series/);
  assert.match(checkChart('{"type":"line","labels":["a"],"series":[{"data":["1"]}]}'), /must be numbers/);
  assert.match(checkChart('{"type":"line","labels":["a","b"],"series":[{"data":[1]}]}'), /has 1 values but there are 2 labels/);
  assert.match(checkChart('{"type":"line","series":[{"data":[1]}]}'), /needs labels/);
  assert.match(checkChart('{"type":"scatter","series":[{"data":[1,2]}]}'), /\[x, y\] pairs/);
  assert.match(checkChart('{"type":"pie","labels":["a"],"series":[{"data":[-1]}]}'), /one series of values that aren't negative/);
});

test("normalizeSpec: terminal takes plain text or a spec, and keeps only known fields", () => {
  assert.deepEqual(JSON.parse(normalizeSpec("terminal", "\x1b[31mboom\x1b[0m\n")), { output: "\x1b[31mboom\x1b[0m\n" });
  assert.deepEqual(JSON.parse(normalizeSpec("terminal", '{"ok":true}')), { output: '{"ok":true}' }, "a command's own JSON is output");
  const s = JSON.parse(normalizeSpec("terminal", JSON.stringify({ command: "npm test", output: "x", exit: 1, duration: 4.2, cwd: "/tmp", junk: 1 })));
  assert.deepEqual(s, { command: "npm test", cwd: "/tmp", exit: 1, duration: 4.2, output: "x" });
  assert.throws(() => normalizeSpec("terminal", '{"output":"x","exit":"1"}'), /exit must be an integer/);
  assert.throws(() => normalizeSpec("terminal", '{"output":"x","command":["ls"]}'), /command must be a string/);
});

test("normalizeSpec: stats takes a list or {items} and explains bad items", () => {
  assert.deepEqual(JSON.parse(normalizeSpec("stats", '[{"label":"Tests","value":31,"delta":2}]')), { items: [{ label: "Tests", value: 31, delta: 2 }] });
  assert.equal(JSON.parse(normalizeSpec("stats", '{"items":[{"label":"p95","value":"120 ms","good":"down","spark":[1,null,3]}]}')).items[0].good, "down");
  assert.throws(() => normalizeSpec("stats", "[]"), /needs items/);
  assert.throws(() => normalizeSpec("stats", '[{"value":1}]'), /items\[0\] needs a label/);
  assert.throws(() => normalizeSpec("stats", '[{"label":"a","value":null}]'), /value must be a number or text/);
  assert.throws(() => normalizeSpec("stats", '[{"label":"a","value":1,"good":"left"}]'), /up, down or none/);
  assert.throws(() => normalizeSpec("stats", '[{"label":"a","value":1,"spark":["1"]}]'), /spark must be numbers/);
  assert.throws(() => normalizeSpec("stats", "{nope"), /stats body must be JSON/);
});

test("normalizeSpec: table takes rows with or without columns, or CSV/TSV", () => {
  assert.deepEqual(JSON.parse(normalizeSpec("table", '[{"a":1}]')), { rows: [{ a: 1 }] });
  const t = JSON.parse(normalizeSpec("table", JSON.stringify({ columns: ["name", { label: "Size", type: "bar" }], rows: [["x", 3]] })));
  assert.equal(t.columns[1].type, "bar");
  assert.throws(() => normalizeSpec("table", '{"rows":[]}'), /table needs rows/);
  assert.throws(() => normalizeSpec("table", '{"rows":[1]}'), /array of cells or an object/);
  assert.throws(() => normalizeSpec("table", '{"columns":["a"],"rows":[[1,2]]}'), /rows\[0\] has more cells than there are columns \(1\)/);
  assert.throws(() => normalizeSpec("table", '{"columns":[{"label":"a","type":"pie"}],"rows":[[1]]}'), /type must be one of/);
  const csv = JSON.parse(normalizeSpec("table", 'repo,stars,note\napi,12,"a, b"\nweb,3.5,"say ""hi"""\n', ".csv"));
  assert.deepEqual(csv, { columns: [{ label: "repo" }, { label: "stars" }, { label: "note" }], rows: [["api", 12, "a, b"], ["web", 3.5, 'say "hi"']] });
  assert.deepEqual(parseDelimited("a\tb\r\n1\tx\r\n", "\t"), { columns: [{ label: "a" }, { label: "b" }], rows: [[1, "x"]] });
});

test("normalizeSpec: pipeline turns steps into one lane and checks statuses, loops and limits", () => {
  const p = JSON.parse(
    normalizeSpec(
      "pipeline",
      JSON.stringify({
        title: "T-1",
        stages: [
          { label: "Intake", note: "T-1", status: "done" },
          { label: "Design", steps: ["Architect", { label: "Critic", status: "done", badge: "9/10", extra: 1 }], loop: "revise" },
          { label: "Build", lanes: [{ label: "Package 1", steps: [{ label: "Impl", status: "back" }] }, { steps: ["Test"] }] },
        ],
      }),
    ),
  );
  assert.equal(p.title, "T-1");
  assert.deepEqual(p.stages[0], { label: "Intake", note: "T-1", status: "done", lanes: [] });
  assert.deepEqual(p.stages[1].lanes, [{ steps: [{ label: "Architect", status: "todo" }, { label: "Critic", status: "done", badge: "9/10" }] }]);
  assert.deepEqual(p.stages[1].loop, { label: "revise" });
  assert.deepEqual(p.stages[2].lanes[0], { label: "Package 1", steps: [{ label: "Impl", status: "back" }] });
  assert.equal(JSON.parse(normalizeSpec("pipeline", '[{"label":"Only"}]')).stages.length, 1);
  assert.throws(() => normalizeSpec("pipeline", "[]"), /pipeline needs stages/);
  assert.throws(() => normalizeSpec("pipeline", '[{"label":"A","steps":[{"label":"x","status":"done-ish"}]}]'), /stages\[0\]\.steps\[0\]\.status must be one of/);
  assert.throws(() => normalizeSpec("pipeline", '[{"label":"A","steps":["x"],"lanes":[]}]'), /steps or lanes, not both/);
  assert.throws(() => normalizeSpec("pipeline", '[{"label":"A","steps":["x"],"loop":"again"}]'), /loop needs at least two steps/);
  assert.throws(() => normalizeSpec("pipeline", '[{"steps":["x"]}]'), /stages\[0\] needs a label/);
  assert.throws(() => normalizeSpec("pipeline", JSON.stringify(Array.from({ length: 17 }, (_, i) => ({ label: `s${i}` })))), /at most 16 stages/);
});

test("normalizeSpec: kanban keeps known card fields and checks tones, limits and sizes", () => {
  const k = JSON.parse(
    normalizeSpec(
      "kanban",
      JSON.stringify({
        title: "Triage",
        columns: [
          { label: "New", tone: "dim", cards: ["Flaky login test", { title: "Slow index", id: 42, note: "p95 3s", tag: "perf", owner: "pi-a1b2", tone: "warn", extra: "x" }] },
          { label: "Doing", tone: "c1", limit: 2, more: 3 },
        ],
        caption: "from GitHub",
      }),
    ),
  );
  assert.equal(k.title, "Triage");
  assert.deepEqual(k.columns[0].cards, [{ title: "Flaky login test" }, { title: "Slow index", id: "42", note: "p95 3s", tag: "perf", owner: "pi-a1b2", tone: "warn" }], "unknown fields are dropped");
  assert.deepEqual(k.columns[1], { label: "Doing", tone: "c1", limit: 2, more: 3, cards: [] });
  assert.equal(k.caption, "from GitHub");
  assert.equal(JSON.parse(normalizeSpec("kanban", '[{"label":"Only","cards":["a"]}]')).columns.length, 1, "a bare array of columns");
  assert.throws(() => normalizeSpec("kanban", "[]"), /kanban needs columns/);
  assert.throws(() => normalizeSpec("kanban", '[{"cards":[]}]'), /columns\[0\] needs a label/);
  assert.throws(() => normalizeSpec("kanban", '[{"label":"A","tone":"pink"}]'), /columns\[0\]\.tone must be one of/);
  assert.throws(() => normalizeSpec("kanban", '[{"label":"A","limit":0}]'), /limit must be a whole number of at least 1/);
  assert.throws(() => normalizeSpec("kanban", '[{"label":"A","cards":[{"note":"no title"}]}]'), /cards\[0\] needs a title/);
  assert.throws(() => normalizeSpec("kanban", JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ label: `c${i}` })))), /at most 8 columns/);
  assert.throws(() => normalizeSpec("kanban", JSON.stringify([{ label: "A", cards: Array(51).fill("x") }])), /at most 50 cards/);
  assert.throws(() => normalizeSpec("kanban", JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ label: `c${i}`, cards: Array(41).fill("x") })))), /at most 200 cards/);
  const linked = JSON.parse(normalizeSpec("kanban", JSON.stringify({ progress: true, columns: [{ label: "Done", compact: true, cards: [{ title: "Issue", href: "https://github.com/o/r/issues/1" }] }] })));
  assert.deepEqual(linked, { progress: true, columns: [{ label: "Done", compact: true, cards: [{ title: "Issue", href: "https://github.com/o/r/issues/1" }] }] });
  assert.throws(() => normalizeSpec("kanban", '[{"label":"A","cards":[{"title":"x","href":"javascript:alert(1)"}]}]'), /href must be an http\(s\) URL/);
  assert.equal(JSON.parse(normalizeSpec("kanban", JSON.stringify([{ label: "A", cards: ["y".repeat(400)] }]))).columns[0].cards[0].title.length, 300, "long titles kept to 300");
});

test("todoBoard turns .pi/TODO.md into Open, Claimed, Blocked and Done columns", () => {
  const md = [
    "# Tasks",
    "",
    "<!-- Shared by you and pi agents. [ ] open ... -->",
    "- [ ] #1 Write the README",
    "- [/] #2 Build the board [@pi-a1b2]",
    "- [!] #3 Ship it [@eric] [blocked: waiting on review]",
    "- [x] #4 Old thing [@eric]",
    "- [-] #5 Dropped idea",
    "- [x] #6 Newer thing",
    "  - [ ] Hand-added subtask",
    "Some note line",
  ].join("\n");
  const b = todoBoard(md);
  assert.deepEqual(b.columns.map((c) => [c.label, c.tone, c.cards.length]), [["Open", "dim", 2], ["Claimed", "c1", 1], ["Blocked", "warn", 1], ["Done", "ok", 2]]);
  assert.equal(b.progress, true);
  assert.equal(b.columns[3].compact, true, "Done is compact");
  assert.deepEqual(b.columns[0].cards, [{ title: "Write the README", id: "#1" }, { title: "Hand-added subtask" }]);
  assert.deepEqual(b.columns[1].cards[0], { title: "Build the board", id: "#2", owner: "pi-a1b2" });
  assert.deepEqual(b.columns[2].cards[0], { title: "Ship it", id: "#3", owner: "eric", note: "Blocked: waiting on review" });
  assert.deepEqual(b.columns[3].cards.map((c) => c.id), ["#6", "#4"], "Done: newest first");
  assert.equal(b.caption, "1 dropped");
  const many = todoBoard(Array.from({ length: 8 }, (_, i) => `- [x] #${i + 1} t${i}`).join("\n"));
  assert.deepEqual([many.columns[3].cards.length, many.columns[3].more], [5, 3], "Done keeps five, counts the rest");
  assert.equal(todoBoard("# Tasks\n\nnothing yet\n"), null);
  assert.equal(todoBoard("- [-] #1 only dropped"), null);
  assert.doesNotThrow(() => normalizeSpec("kanban", JSON.stringify(todoBoard(md))), "the board is a valid kanban spec");
});

test("normalizeSpec: steps, json and timeline", () => {
  assert.deepEqual(JSON.parse(normalizeSpec("steps", '["plan",{"label":"build","status":"done","note":"ok"}]')), { steps: [{ label: "plan", status: "todo" }, { label: "build", status: "done", note: "ok" }] });
  assert.equal(JSON.parse(normalizeSpec("steps", '{"title":"Ship","steps":["a"]}')).title, "Ship");
  assert.throws(() => normalizeSpec("steps", "[]"), /steps needs steps/);
  assert.throws(() => normalizeSpec("steps", '[{"label":"a","status":"maybe"}]'), /steps\[0\]\.status must be one of/);
  assert.throws(() => normalizeSpec("steps", '[{"status":"done"}]'), /steps\[0\] needs a label/);

  const raw = '{\n  "b": 1,\n  "a": [true, null]\n}';
  assert.equal(normalizeSpec("json", raw), raw, "json is kept as written");
  assert.equal(normalizeSpec("json", "42"), "42");
  assert.throws(() => normalizeSpec("json", "{a:1}"), /json body must be JSON/);

  assert.deepEqual(JSON.parse(normalizeSpec("timeline", '[{"at":"2025-10-09T12:00:00Z","title":"deploy","tone":"ok"}]')), { events: [{ at: "2025-10-09T12:00:00Z", title: "deploy", tone: "ok" }] });
  assert.equal(JSON.parse(normalizeSpec("timeline", '{"events":[{"title":"x"}],"order":"given"}')).order, "given");
  assert.throws(() => normalizeSpec("timeline", '{"events":[]}'), /timeline needs events/);
  assert.throws(() => normalizeSpec("timeline", '[{"at":"now"}]'), /events\[0\] needs a title/);
  assert.throws(() => normalizeSpec("timeline", '[{"title":"x","tone":"pink"}]'), /tone must be one of/);
  assert.throws(() => normalizeSpec("timeline", '[{"title":"x","at":{}}]'), /at must be/);
  assert.throws(() => normalizeSpec("timeline", '{"events":[{"title":"x"}],"order":"random"}'), /order must be time or given/);
});

test('fake canvas watch has an address but never reads a log', async () => {
  const meta = {kind:'watch',host:'code.test',repo:'garden/peas',pr:12};
  const row = {id:'abcdef',name:'Pull request #12',command:'PR',startedAt:1000,meta};
  const [job] = jobsSpec([row,{...row,endedAt:2000}],()=>assert.fail('read log')).jobs;
  assert.deepEqual([job.kind,job.host,job.repo,job.pr,job.tail],['watch','code.test','garden/peas',12,null]);
  assert.deepEqual(jobsSpec([{...row,endedAt:2000}],()=>assert.fail()).jobs,[]);
  const page = (await import('node:fs')).readFileSync(new URL('../extensions/canvas/page.mjs', import.meta.url), 'utf8');
  const body = page.split('case "jobs":').find(s => s.includes('followJobs(')).split('case "json":')[0];
  const render = new Function('fetch','url','renderJobs','followJobs','jobDetail','h',`return (async () => {${body}})()`);
  const line = await render(async () => ({text: () => JSON.stringify({jobs:[job]})}), '', s => assert.deepEqual(s.jobs,[]), s => s, null, (tag,_,children) => ({tag,children}));
  assert.deepEqual(line.children,[{tag:'small',children:'Watching PR #12'}]);
});

test("Background jobs: log tails and the card spec", () => {
  assert.equal(logTail("a\n\x1b[32mb\x1b[0m\nprog 10%\rprog 90%\rprog 100%\n\n"), "a\nb\nprog 100%", "colours dropped, \\r keeps the last state, trailing blanks trimmed");
  assert.equal(logTail("1\n2\n3\n4", 2), "3\n4");
  const logs = { "/t/a.log": "one\ntwo", "/t/b.log": "x", "/t/c.log": "secret!" };
  const read = (p) => logs[p] ?? null;
  const jobs = [
    { id: "done1", name: "old", command: "make", logPath: "/t/b.log", startedAt: 1000, endedAt: 5000, exitCode: 0, signal: null },
    { id: "run2", name: "vite", command: "npx   vite\n --port 3000", logPath: "/t/a.log", startedAt: 3000 },
    { id: "run1", name: "rspec", command: "bundle exec rspec", logPath: "/t/a.log", startedAt: 2000 },
    { id: "done2", name: "op", command: "op read op://x/y > /dev/null", logPath: "/t/c.log", startedAt: 1000, endedAt: 9000, exitCode: 1, signal: null, killedByUser: true },
  ];
  const spec = jobsSpec(jobs, read);
  assert.deepEqual(spec.jobs.map((j) => j.id), ["run1", "run2", "done2", "done1"], "running oldest first, then finished newest first");
  const [r1, r2, d2, d1] = spec.jobs;
  assert.equal(r2.command, "npx vite --port 3000", "one line");
  assert.deepEqual([r1.started, r1.ended, r1.tail, r1.hidden], ["1970-01-01T00:00:02.000Z", null, "one\ntwo", false]);
  assert.deepEqual([d2.tail, d2.hidden, d2.stopped, d2.exit], [null, true, true, 1], "a secret-printing command never shows its log");
  assert.deepEqual([d1.exit, d1.ended, d1.log], [0, "1970-01-01T00:00:05.000Z", "/t/b.log"]);
  assert.equal(jobsSpec([{ id: "x", name: "x", command: "x", logPath: "/gone.log", startedAt: 0 }], read).jobs[0].tail, null, "an unreadable log");
  assert.equal("title" in r1, false, "a plain bash job: no title field");
  const titled = jobsSpec([{ id: "sa", name: "sa:worker", title: "Work log order", command: "PI_SUBAGENT_CHILD=1 pi ... 'Task: First `cd ~/tmp/wt-x`'", logPath: "/t/a.log", startedAt: 0 }], read).jobs[0];
  assert.deepEqual([titled.name, titled.title], ["sa:worker", "Work log order"], "a subagent's title beside its name; the command stays");
  assert.match(titled.command, /Task: First/);
});

test("Scheduled: session views keep only the contract's fields", () => {
  const views = sessionViews([
    { id: "s1", name: "x".repeat(80), kind: "interval", every: "every 5m", next: "2026-10-31T12:04:12.000Z", last: null, status: "armed", source: "session", prompt: "SECRET full prompt", cwd: "/x", model: "m" },
    { id: "a1", name: "remind me", kind: "once", every: "once", next: null, last: null, status: "paused", source: "agent" },
    { id: "bad", kind: "weekly" },
    null,
  ]);
  assert.deepEqual(views.map((v) => Object.keys(v).sort()), [0, 1].map(() => ["every", "id", "kind", "last", "name", "next", "runId", "scope", "since", "source", "status"]));
  assert.deepEqual(views.map((v) => v.since), [null, null], "a session timer has no run start");
  assert.deepEqual(views.map((v) => v.scope), ["session", "session"], "session-scheduler timers are this session's");
  assert.equal(views[0].name.length, 40);
  assert.ok(views[0].name.endsWith("…"));
  assert.equal(JSON.stringify(views).includes("SECRET"), false);
  assert.deepEqual([views[1].status, views[1].source, views[1].next], ["paused", "agent", null]);
  assert.deepEqual(sessionViews("nope"), []);
});

test("Scheduled: durable tasks come from a temp store, every cwd's, with no private fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-sched-"));
  const store = join(root, "scheduler");
  const was = process.env.PI_SCHEDULER_DIR;
  process.env.PI_SCHEDULER_DIR = store;
  try {
    const here = join(root, "proj");
    const other = join(root, "other");
    mkdirSync(here);
    mkdirSync(other);
    symlinkSync(here, join(root, "link"));
    mkdirSync(store);
    const base = { createdAt: 1, nextRunAt: Date.parse("2026-10-31T15:30:00Z"), deliver: "mail me", model: "x/y", runnerHost: "h" };
    const tasks = [
      { ...base, id: "d1", name: "backup", kind: "daily", dailyAt: "15:30", prompt: "SECRET one", cwd: here, lastRunAt: Date.parse("2026-10-30T15:30:00Z"), lastStatus: "ok" },
      { ...base, id: "d2", kind: "cron", cronExpr: "30 15 * * 1-5", prompt: "  first line of the prompt that goes on and on past forty\nSECRET second line", cwd: join(root, "link"), runningSince: 5, runnerPid: 42 },
      { ...base, id: "d3", kind: "interval", intervalMs: 300_000, prompt: "nightly check\nSECRET three", cwd: here, paused: true, lastStatus: "error" },
      { ...base, id: "d4", kind: "interval", intervalMs: 300_000, prompt: "elsewhere\nSECRET", cwd: other },
      { ...base, id: "d5", kind: "once", prompt: "no cwd\nSECRET" },
      { id: "junk", kind: "interval", prompt: "SECRET malformed", cwd: here },
    ];
    writeFileSync(join(store, "tasks.json"), JSON.stringify({ version: 1, tasks }));
    // As of 1 min after d2's claim (runningSince 5): a live run, its runner on another host.
    const views = readDurableViews(undefined, "", 60_005);
    assert.deepEqual(views.map((v) => v.id), ["d1", "d2", "d3", "d4", "d5"], "every valid task on this Mac, whatever its cwd (or none)");
    assert.equal(JSON.stringify(views).match(/SECRET|mail me|x\/y|"h"|42|proj|other/g), null, "no prompt beyond the label, deliver, model, runner or cwd");
    const [d1, d2, d3, d4] = views;
    assert.deepEqual(d1, { id: "d1", name: "backup", kind: "daily", every: "daily 15:30", next: "2026-10-31T15:30:00.000Z", last: "2026-10-30T15:30:00.000Z", status: "ok", source: "durable", scope: "host", since: null, runId: null });
    assert.equal(d2.name, "first line of the prompt that goes on a…");
    assert.equal(d2.name.length, 40);
    assert.deepEqual([d2.every, d2.status, d2.last, d2.since], ["cron 30 15 * * 1-5", "running", null, "1970-01-01T00:00:00.005Z"], "a running task's since is this run's start");
    assert.deepEqual([d3.since, d4.since], [null, null], "not running: no since");
    assert.equal(d2.runId, "5", "a running task's runId (its runningSince): Botsun finds runs/<id>/<runId>.log from it, no path in the feed");
    assert.deepEqual([d3.runId, d4.runId], [null, null], "not running: no runId");
    assert.equal(durableViews([{ ...tasks[0], lastStatus: "stopped" }])[0].status, "stopped", "a run Botsun's Stop ended");
    // A stale claim is not a run: no clock counting from it, no runId to tail.
    const stale = (task, now) => {
      const [v] = durableViews([task], "", now);
      return [v.status, v.since, v.runId];
    };
    assert.deepEqual(stale(tasks[1], 7 * 3_600_000), ["armed", null, null], "past its timeout + CLAIM_STALE_MS");
    assert.deepEqual(stale({ ...tasks[1], lastStatus: "ok" }, 7 * 3_600_000), ["ok", null, null], "its last status shows");
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => gone.on("exit", r));
    assert.deepEqual(stale({ ...tasks[1], runnerHost: hostname(), runnerPid: gone.pid }, 60_005), ["armed", null, null], "this Mac's runner is gone");
    assert.deepEqual(stale({ ...tasks[1], runnerHost: hostname(), runnerPid: process.pid }, 60_005), ["running", "1970-01-01T00:00:00.005Z", "5"], "a live runner's claim still runs");
    assert.deepEqual([d3.name, d3.status, d3.next, d3.every], ["nightly check", "paused", null, "every 5m"]);
    assert.equal(d4.scope, "host", "another directory's task is the host's");
    assert.deepEqual(readDurableViews(join(root, "missing.json")), [], "no store: none");
    writeFileSync(join(store, "tasks.json"), "{nope");
    assert.deepEqual(readDurableViews(), [], "unreadable: none, no throw");
    // One odd task (a non-string name, a last run out of Date's range) is skipped, not the list.
    const odd = [{ ...base, id: "o1", kind: "once", prompt: "odd name", cwd: here, name: 5 }, { ...base, id: "o2", kind: "once", prompt: "far", cwd: here, lastRunAt: 1e20 }, tasks[0]];
    assert.deepEqual(durableViews(odd).map((v) => [v.id, v.name]), [["o1", "odd name"], ["d1", "backup"]]);
  } finally {
    if (was === undefined) delete process.env.PI_SCHEDULER_DIR;
    else process.env.PI_SCHEDULER_DIR = was;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Scheduled: a durable task is this session's only when its createdBySession is this session; else the host's", () => {
  const here = mkdtempSync(join(tmpdir(), "canvas-scope-"));
  try {
    const base = { createdAt: 1, nextRunAt: Date.parse("2026-10-31T15:30:00Z"), kind: "daily", dailyAt: "15:30", cwd: here };
    const tasks = [
      { ...base, id: "mine", prompt: "mine", createdBySession: "sess-a" },
      { ...base, id: "theirs", prompt: "theirs", createdBySession: "sess-b" },
      { ...base, id: "cli", prompt: "memory-review" },
      { ...base, id: "odd", prompt: "odd", createdBySession: 7 },
    ];
    const scopes = (sid) => Object.fromEntries(durableViews(tasks, sid).map((v) => [v.id, v.scope]));
    assert.deepEqual(scopes("sess-a"), { mine: "session", theirs: "host", cli: "host", odd: "host" });
    assert.deepEqual(scopes("sess-b"), { mine: "host", theirs: "session", cli: "host", odd: "host" });
    assert.deepEqual(scopes(""), { mine: "host", theirs: "host", cli: "host", odd: "host" }, "no session id yet: all the host's");
    assert.equal(JSON.stringify(durableViews(tasks, "sess-a")).includes("sess-"), false, "the session id itself never goes in the feed");
    // The card keeps scope beside every existing field.
    const card = JSON.parse(jobsCard([], [...sessionViews([{ id: "s1", name: "loop", kind: "interval", every: "every 5m", next: null }]), ...durableViews(tasks, "sess-a")], () => null));
    assert.deepEqual(Object.fromEntries(card.scheduled.map((v) => [v.id, v.scope])), { s1: "session", mine: "session", theirs: "host", cli: "host", odd: "host" });
  } finally {
    rmSync(here, { recursive: true, force: true });
  }
});

test("Scheduled: host tasks show from any cwd, so every session lists memory-review and nightly-backup", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-host-"));
  try {
    const store = join(root, "tasks.json");
    const base = { createdAt: 1, nextRunAt: Date.parse("2026-10-31T09:00:00Z"), kind: "daily", dailyAt: "09:00" };
    const tasks = [
      { ...base, id: "mr", name: "memory-review", prompt: "review memory", cwd: join(root, "notes") },
      { ...base, id: "nb", name: "nightly-backup", prompt: "check the backup", cwd: join(root, "ops"), createdBySession: "sess-old" },
      { ...base, id: "mine", name: "mine", prompt: "mine", cwd: join(root, "proj"), createdBySession: "sess-a" },
    ];
    writeFileSync(store, JSON.stringify({ version: 1, tasks }));
    // No cwd goes in: every session, wherever it runs, gets the same list.
    const views = readDurableViews(store, "sess-a");
    assert.deepEqual(views.map((v) => [v.name, v.scope]), [["memory-review", "host"], ["nightly-backup", "host"], ["mine", "session"]]);
    // After /fork the session id is new: the parent's task is the host's in the fork.
    assert.equal(readDurableViews(store, "sess-fork").find((v) => v.id === "mine").scope, "host");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Scheduled: soonest first, paused last, at most 20; the jobs card keeps timers alone and goes when both are empty", () => {
  const v = (id, next, status = "armed") => ({ id, name: id, kind: "interval", every: "every 5m", next, last: null, status, source: "session" });
  const order = scheduledSpec([v("p", null, "paused"), v("late", "2026-10-31T13:00:00Z"), v("none", null), v("soon", "2026-10-31T12:01:00Z")]);
  assert.deepEqual(order.map((x) => x.id), ["soon", "late", "none", "p"]);
  assert.equal(scheduledSpec(Array.from({ length: 30 }, (_, i) => v(`t${i}`, new Date(Date.UTC(2026, 9, 31, 12, i)).toISOString()))).length, MAX_SCHEDULED);
  const read = () => null;
  const job = { id: "j", name: "vite", command: "vite", logPath: "/t/a.log", startedAt: 0 };
  assert.equal(jobsCard([], [], read), null, "both empty: the card goes");
  const timersOnly = JSON.parse(jobsCard([], [v("soon", "2026-10-31T12:01:00Z")], read));
  assert.deepEqual([timersOnly.jobs, timersOnly.scheduled.map((x) => x.id)], [[], ["soon"]], "timers but no jobs: the card stays");
  const both = JSON.parse(jobsCard([job], [v("p", null, "paused"), v("soon", "2026-10-31T12:01:00Z")], read));
  assert.deepEqual([both.jobs.map((j) => j.id), both.scheduled.map((x) => x.id)], [["j"], ["soon", "p"]]);
  assert.deepEqual(JSON.parse(jobsCard([job], [], read)).scheduled, [], "jobs only: an empty group");
});

test("Background jobs: auto-jobs stays on disk for Botsun but the page never gets it (PI_CANVAS_SHOW_JOBS=1 brings it back)", () => {
  const { root, mk } = tempRoot();
  const was = process.env.PI_CANVAS_SHOW_JOBS;
  delete process.env.PI_CANVAS_SHOW_JOBS;
  try {
    // As canvas.ts's writeJobs/putMarkdown write it: the body from jobsCard and the list entry Botsun matches on.
    const v = { id: "t1", name: "nightly", kind: "interval", every: "every 5m", next: "2026-10-31T12:01:00Z", last: null, status: "armed", source: "session" };
    const body = jobsCard([{ id: "j", name: "vite", command: "vite", logPath: "/t/a.log", startedAt: 0 }], [v], () => null);
    const jobs = { id: "auto-jobs", title: "Background jobs", kind: "jobs", file: "auto-jobs.jobs", at: "2026-10-31T12:00:00.000Z", by: "auto" };
    const notes = { id: "notes", title: "Notes", kind: "markdown", file: "notes.md", at: "2026-10-31T12:00:00.000Z" };
    const list = JSON.stringify([jobs, notes], null, 2);
    mk("s1", { name: "busy", pid: process.pid }, { "sections.json": list, "auto-jobs.jobs": body, "notes.md": "hi" });

    assert.deepEqual(sessionState(root, "s1").sections.map((s) => s.id), ["notes"], "no card, no Contents entry");
    assert.equal("showJobs" in sessionState(root, "s1"), false);
    assert.equal(listSessions(root).find((s) => s.id === "s1").sections, 1, "not counted on the index");
    assert.equal(hiddenChange("s1/auto-jobs.jobs"), true, "its body is a hidden section's");
    assert.equal(hiddenChange("s1/auto-jobs.jobs.tmp-1"), true);
    for (const f of ["s1/sections.json", "s1/notes.md", "s1/auto-jobsx.md", "s1/turn.json"]) assert.equal(hiddenChange(f), false, f);

    // Botsun's feed is untouched: the same file, the same entry and fields (SESSION_ONLY: kind "jobs", file "auto-jobs.jobs").
    assert.equal(readFileSync(join(root, "s1", "sections.json"), "utf8"), list);
    assert.equal(readFileSync(join(root, "s1", "auto-jobs.jobs"), "utf8"), body);
    assert.deepEqual(JSON.parse(list).find((s) => s.id === "auto-jobs"), jobs);
    assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ["jobs", "scheduled"]);
    assert.deepEqual(JSON.parse(body).scheduled.map((x) => x.id), ["t1"]);

    // The escape hatch.
    assert.deepEqual(pageSections([jobs, notes], { PI_CANVAS_SHOW_JOBS: "1" }).map((s) => s.id), ["auto-jobs", "notes"]);
    assert.equal(hiddenChange("s1/auto-jobs.jobs", { PI_CANVAS_SHOW_JOBS: "1" }), false);
    process.env.PI_CANVAS_SHOW_JOBS = "1";
    assert.deepEqual(sessionState(root, "s1").sections.map((s) => s.id), ["auto-jobs", "notes"]);
    assert.equal(sessionState(root, "s1").showJobs, true, "tells the page to draw it");
    assert.equal(listSessions(root).find((s) => s.id === "s1").sections, 2);
    assert.deepEqual(pageSections(null), []);
  } finally {
    if (was === undefined) delete process.env.PI_CANVAS_SHOW_JOBS;
    else process.env.PI_CANVAS_SHOW_JOBS = was;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Running: tail, exit code, secret commands and the spec", () => {
  assert.equal(tailLines("a\nb\nc\nd", 2), "c\nd");
  assert.equal(tailLines("a\nb", 5), "a\nb");
  assert.deepEqual(bashExit("built\n\nCommand exited with code 2", true), { output: "built", exit: 2 });
  assert.deepEqual(bashExit("all good", false), { output: "all good", exit: 0 });
  assert.deepEqual(bashExit("partial\n\nCommand timed out after 30 seconds", true), { output: "partial\n\nCommand timed out after 30 seconds", exit: undefined });
  assert.ok(streamable("npm test && make build"));
  assert.ok(streamable("bin/environment-check"));
  for (const c of ["op read op://x/y", "security find-generic-password -s x -w", "printenv", "gh auth token", "env | sort", "ls; env"]) assert.ok(!streamable(c), c);
  const t0 = Date.parse("2026-10-09T12:00:00Z");
  const live = JSON.parse(runSpec({ command: "make", cwd: "/w", started: t0, output: "1\n2" }));
  assert.deepEqual(live, { command: "make", cwd: "/w", output: "1\n2", started: "2026-10-09T12:00:00.000Z", running: true });
  const done = JSON.parse(runSpec({ command: "make", cwd: "/w", started: t0, output: "ok", ended: t0 + 72_400, exit: 0 }));
  assert.equal(done.running, false);
  assert.equal(done.duration, 72);
  assert.equal(done.exit, 0);
  // The spec survives normalizeSpec with its running fields; a bad start is dropped.
  assert.equal(JSON.parse(normalizeSpec("terminal", JSON.stringify(live))).running, true);
  assert.equal(JSON.parse(normalizeSpec("terminal", JSON.stringify({ ...live, started: "soon" }))).running, undefined);
});

test("compareOptions checks labels and mode", () => {
  assert.deepEqual(compareOptions(undefined), {});
  assert.deepEqual(compareOptions('{"labels":["main","branch"],"mode":"onion"}'), { labels: ["main", "branch"], mode: "onion" });
  assert.throws(() => compareOptions('{"labels":["one"]}'), /two strings/);
  assert.throws(() => compareOptions('{"mode":"flip"}'), /slider, side, onion/);
});

test("daemon serves pages, state and sections, and refuses bad hosts and paths", async () => {
  const { root, mk } = tempRoot();
  const port = 18790 + Math.floor(Math.random() * 1000);
  mk("s1", { name: "test", pid: process.pid }, {
    "sections.json": JSON.stringify([
      { id: "a", kind: "html", file: "a.html", order: 1, at: "t" },
      { id: "p", kind: "html-plan", file: "p.html", order: 2, at: "t" },
      { id: "c", kind: "chart", file: "c.chart", order: 3, at: "t" },
      { id: "w", kind: "widget", file: "w.widget", order: 4, at: "t" },
    ]),
    "a.html": "<p>hi</p>",
    "p.html": "<!doctype html><p>plan</p>",
    "c.chart": '{"type":"bar","labels":["a"],"series":[{"data":[1]}]}',
    "w.widget": '{"type":"imessage","contact":"Jordan","messages":[{"from":"them","text":"<script>alert(1)</script>"}]}',
    "t.term": '{"output":"ok"}',
    "j.jsonv": '{"a":1}',
    "s.steps": '{"steps":[]}',
    "b.kanban": '{"columns":[]}',
    "l.timeline": '{"events":[]}',
    "k.compare": '{"before":"k-before.png","after":"k-after.png"}',
    "k-before.png": "png",
    "v.mp4": "0123456789",
    "d.pdf": "%PDF-1.4",
    "x.code": '{"path":"a.ts","start":1,"total":1,"code":"a"}',
    "x.tree": '{"entries":[{"path":"a"}]}',
    "x.options": '{"options":[{"label":"A"},{"label":"B"}]}',
    "diff-0123abcd.patch": "--- a/x\n+++ b/x\n",
    "cur-0123abcd.txt": "<script>alert(1)</script>",
    "base-0123abcd": "secret original",
  });
  // Run it through a symlinked directory, the way pi reaches it via
  // ~/.pi/agent/extensions. A main-module check on raw paths exits silently.
  const link = join(root, ".ext");
  symlinkSync(fileURLToPath(new URL("../extensions/", import.meta.url)), link);
  const daemon = join(link, "canvas", "daemon.mjs");
  // agent-link's registry: one live agent (the test runner), one dead, one with a folder that must not leak.
  const peersDir = join(root, "peers");
  mkdirSync(peersDir);
  writeFileSync(join(peersDir, "1.json"), JSON.stringify({ pid: process.pid, name: "reviewer", status: "tool:bash", cwd: "/secret/folder", sessionId: "sid-1" }));
  writeFileSync(join(peersDir, "2.json"), JSON.stringify({ pid: 999999, name: "dead", status: "idle" }));
  const child = spawn(process.execPath, [daemon, "--port", String(port), "--root", root, "--omarchy", join(root, "no-omarchy"), "--peers", peersDir, "--version", "t1"], { stdio: "ignore" });
  try {
    let up;
    for (let i = 0; i < 50 && !up; i++) {
      await new Promise((r) => setTimeout(r, 100));
      up = await get(port, "/health").catch(() => undefined);
    }
    assert.equal(JSON.parse(up.body).version, "t1");
    assert.equal((await get(port, "/health", "evil.example")).status, 421);
    const page = await get(port, "/s/s1");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
    const state = JSON.parse((await get(port, "/api/s/s1")).body);
    assert.equal(state.meta.name, "test");
    assert.equal(state.sections[0].id, "a");
    const sec = await get(port, "/s/s1/f/a.html");
    assert.match(sec.body, /^<!doctype html>\n<style id="canvas-kit">[\s\S]*--c1:[\s\S]*<\/style>\n<script>[\s\S]*canvasFrame[\s\S]*<\/script>\n<p>hi<\/p>$/, "html sections get the kit and frame script");
    assert.match(sec.headers["content-security-policy"], /connect-src 'none'/);
    // Opaque origin however the section is opened (a frame, or an escaped popup).
    assert.match(sec.headers["content-security-policy"], /; sandbox allow-scripts [^;]*$/);
    assert.doesNotMatch(sec.headers["content-security-policy"], /allow-same-origin/);
    const plan = await get(port, "/s/s1/f/p.html");
    assert.match(plan.body, /^<!doctype html><script>[\s\S]*canvasPlanStore[\s\S]*<\/script>\n<p>plan<\/p>$/, "html-plan gets the store script");
    assert.match(plan.headers["content-security-policy"], /; sandbox allow-scripts /);
    assert.doesNotMatch(plan.headers["content-security-policy"], /allow-same-origin/);
    const chart = await get(port, "/s/s1/f/c.chart");
    assert.equal(chart.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(JSON.parse(chart.body).type, "bar");
    assert.equal((await get(port, "/s/s1/f/t.term")).headers["content-type"], "application/json; charset=utf-8");
    for (const f of ["j.jsonv", "s.steps", "b.kanban", "l.timeline"]) assert.equal((await get(port, `/s/s1/f/${f}`)).status, 200, f);
    assert.equal(JSON.parse((await get(port, "/s/s1/f/k.compare")).body).after, "k-after.png");
    const png = await get(port, "/s/s1/f/k-before.png");
    assert.equal(png.headers["content-type"], "image/png", "compare images are served");
    assert.doesNotMatch(png.headers["content-security-policy"], /sandbox/, "images can't script, so no sandbox");
    for (const f of ["x.code", "x.tree", "x.options", "w.widget"]) assert.equal((await get(port, `/s/s1/f/${f}`)).headers["content-type"], "application/json; charset=utf-8", f);
    // A widget's JSON is data: the daemon hands it over as application/json, so a
    // <script> a message carries is text the renderer draws, never markup it runs.
    const widget = await get(port, "/s/s1/f/w.widget");
    assert.equal(widget.body, JSON.parse(widget.body) && JSON.stringify(JSON.parse(widget.body)), "served as JSON, not HTML");
    assert.equal(JSON.parse(widget.body).messages[0].text, "<script>alert(1)</script>", "the payload is untouched");
    assert.match(widget.headers["content-security-policy"], /connect-src 'none'/, "the section CSP");
    assert.doesNotMatch(widget.headers["content-security-policy"], /sandbox/, "JSON can't script, so it never needs the sandbox");
    const vid = await get(port, "/s/s1/f/v.mp4");
    assert.equal(vid.headers["content-type"], "video/mp4");
    assert.equal(vid.headers["accept-ranges"], "bytes");
    assert.equal(vid.body, "0123456789");
    const part = await get(port, "/s/s1/f/v.mp4", undefined, { range: "bytes=2-5" });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], "bytes 2-5/10");
    assert.equal(part.body, "2345");
    assert.equal((await get(port, "/s/s1/f/v.mp4", undefined, { range: "bytes=-3" })).body, "789", "a suffix range");
    assert.equal((await get(port, "/s/s1/f/v.mp4", undefined, { range: "bytes=20-" })).status, 416);
    const pdf = await get(port, "/s/s1/f/d.pdf");
    assert.equal(pdf.headers["content-type"], "application/pdf");
    assert.match(pdf.headers["content-security-policy"], /connect-src 'none'/, "a pdf gets the section CSP");
    for (const a of ["page.mjs", "render.mjs", "theme.mjs", "nav.mjs", "theme-boot.js"]) assert.equal((await get(port, `/assets/${a}`)).headers["content-type"], "text/javascript; charset=utf-8", a);
    const renderCss = await get(port, "/assets/render.css");
    assert.equal(renderCss.headers["content-type"], "text/css; charset=utf-8", "the renderers' stylesheet");
    assert.match(renderCss.body, /\.kb-card/, "it carries the kanban rules");
    assert.match(renderCss.body, /^\.chev\b/m, "and the base rules the renderers' own markup needs, not just page chrome");
    assert.match(renderCss.body, /^\.btn\b/m);
    assert.match(page.body, /<link rel="stylesheet" href="\/assets\/render\.css">/, "the page links it before its own style");
    assert.ok(Object.keys(JSON.parse((await get(port, "/assets/themes.json")).body).themes).length >= 20, "Omarchy themes are served");
    assert.match(page.body, /<script src="\/assets\/theme-boot\.js"><\/script>[\s\S]*page\.mjs/, "the theme boot script runs before the page module");
    assert.match(sec.body, /canvasTheme/, "html frames listen for the theme");
    assert.equal((await get(port, "/s/s1/f/meta.json")).status, 404);
    const patch = await get(port, "/s/s1/f/diff-0123abcd.patch");
    assert.equal(patch.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal((await get(port, "/s/s1/f/base-0123abcd")).status, 404, "diff bases are never served");
    const copy = await get(port, "/s/s1/f/cur-0123abcd.txt");
    assert.equal(copy.status, 200);
    assert.match(copy.headers["content-type"], /^text\/plain/, "file copies never render as html");
    assert.equal((await get(port, "/s/s1/f/..%2Fs1%2Fmeta.json")).status, 404);
    assert.equal((await get(port, "/s/..%2F..%2Fetc/f/a.html")).status, 404);
    // Clip: only from the page itself, only for the session's files. (No
    // request here gets through to clippy, so the clipboard stays untouched.)
    assert.equal((await post(port, "/s/s1/clip", { file: "a.html" }, {})).status, 403, "needs the page's header");
    assert.equal((await post(port, "/s/s1/clip", { file: "a.html" }, { "x-canvas-clip": "1", origin: "https://evil.example" })).status, 403, "foreign origin");
    assert.equal((await post(port, "/s/s1/clip", { file: "a.html" }, { "x-canvas-clip": "1", origin: "null" })).status, 403, "an opaque-origin html frame");
    assert.equal((await post(port, "/s/s1/clip", { file: "base-0123abcd" }, { "x-canvas-clip": "1" })).status, 404, "bases are never clipped");
    assert.equal((await post(port, "/s/s1/clip", { file: "../s1/meta.json" }, { "x-canvas-clip": "1" })).status, 404);
    assert.equal((await post(port, "/s/s1/f/a.html", {}, { "x-canvas-clip": "1" })).status, 405, "everything else stays read-only");
    const list = JSON.parse((await get(port, "/api/sessions")).body);
    assert.equal(list[0].id, "s1");
    assert.deepEqual(JSON.parse((await get(port, "/api/system-theme")).body), { theme: null }, "no Omarchy here");
    assert.deepEqual(JSON.parse((await get(port, "/api/peers")).body), { peers: [{ name: "reviewer", status: "tool:bash" }] }, "live agents only, name and status only");
  } finally {
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("tmux follow: pane and socket in meta, pane to live session, last-used client", () => {
  assert.deepEqual(tmuxMeta({ TMUX: "/private/tmp/tmux-501/default,123,4", TMUX_PANE: "%12" }), { tmux: { pane: "%12", socket: "/private/tmp/tmux-501/default" } });
  assert.deepEqual(tmuxMeta({ TMUX_PANE: "%12" }), {}, "outside tmux");
  assert.deepEqual(tmuxMeta({ TMUX: "/s,1,2", TMUX_PANE: "%12", PI_CANVAS_TMUX: "0" }), {}, "turned off");
  assert.deepEqual(tmuxMeta({ TMUX: "/s,1,2", TMUX_PANE: "12; rm -rf" }), {}, "odd pane ids are dropped");
  assert.equal(tmuxOf({ tmux: { pane: "%1", socket: "relative" } }), null);
  assert.equal(latestClient("100\t/dev/ttys001\n300\t/dev/ttys006\n200\t/dev/ttys002\n"), "/dev/ttys006");
  assert.equal(latestClient(""), "", "nobody attached");
  const { root, mk } = tempRoot();
  try {
    const t = (pane, socket = "/sock") => ({ tmux: { pane, socket } });
    mk("old", { pid: 999999, started: "2026-01-01T00:00:00Z", ...t("%5") });
    mk("now", { pid: process.pid, started: "2026-01-02T00:00:00Z", ...t("%5") });
    mk("ended", { pid: process.pid, ended: "2026-01-03T00:00:00Z", ...t("%6") });
    mk("other", { pid: process.pid, ...t("%7", "/other-server") });
    assert.equal(sessionForPane(root, "%5"), "now", "a reused pane keeps only the live pi");
    assert.equal(sessionForPane(root, "%5", "/sock"), "now");
    assert.equal(sessionForPane(root, "%6"), null, "ended");
    assert.equal(sessionForPane(root, "%7", "/sock"), null, "same pane id on another tmux server");
    assert.equal(sessionForPane(root, "%9"), null);
    assert.equal(sessionForPane(root, "../x"), null);
    const s = sessionState(root, "now");
    assert.equal(s.tmux, true);
    assert.equal(s.meta.tmux, undefined, "the page never sees the socket path");
    assert.equal(sessionState(root, "old").tmux, false, "not live");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** What canvas.ts's putMarkdown writes for a changed body: the body, then sections.json with a fresh `at`, both via writeAtomic's `<path>.<pid>.tmp` + rename. */
function putSectionLikeCanvas(d, sec) {
  const atomic = (path, data) => {
    writeFileSync(`${path}.${process.pid}.tmp`, data);
    renameSync(`${path}.${process.pid}.tmp`, path);
  };
  const listPath = join(d, "sections.json");
  const list = existsSync(listPath) ? JSON.parse(readFileSync(listPath, "utf8")) : [];
  atomic(join(d, sec.file), sec.body);
  atomic(listPath, JSON.stringify(upsertSection(list, { id: sec.id, title: sec.title, kind: sec.kind, file: sec.file, at: new Date().toISOString(), ...(sec.by ? { by: sec.by } : {}) }), null, 2));
}

test("daemon: auto-jobs ticks (body + sections.json with a fresh at) are reported as nothing and don't move updated; a visible change publishes", async () => {
  const { root, mk } = tempRoot();
  // A port of the OS's choosing, not one of a hand-picked band: a stray daemon from
  // another test in that band would answer /health and the streams below.
  const port = await freePort();
  const env = { ...process.env };
  delete env.PI_CANVAS_SHOW_JOBS;
  const jobs = (tail) => ({ id: "auto-jobs", title: "Background jobs", kind: "jobs", file: "auto-jobs.jobs", by: "auto", body: jobsCard([{ id: "j", name: "vite", command: "vite", logPath: "/t/a.log", startedAt: 0 }], [], () => tail) });
  const notes = (body) => ({ id: "notes", title: "Notes", kind: "markdown", file: "notes.md", body });
  const d = join(root, "s1");
  const was = process.env.PI_CANVAS_SHOW_JOBS;
  delete process.env.PI_CANVAS_SHOW_JOBS;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../extensions/canvas/daemon.mjs", import.meta.url)), "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--version", "t4"], { stdio: "ignore", env });
  const streams = [];
  try {
    for (let i = 0; i < 50 && !(await get(port, "/health").catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(JSON.parse(readFileSync(join(root, ".daemon.json"), "utf8")).pid, child.pid, "our daemon is the one on this port");
    const listen = (path) => {
      const s = { events: "" };
      return new Promise((resolve) => {
        const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
          res.on("data", (chunk) => {
            s.events += chunk;
            if (s.events.includes("event: hello")) resolve(s);
          });
        });
        streams.push(req);
        req.end();
      });
    };
    const page = await listen("/api/s/s1/events");
    const index = await listen("/api/events");
    // The session's own files, written now that the watcher is up.
    mk("s1", { pid: process.pid });
    putSectionLikeCanvas(d, notes("hi"));
    putSectionLikeCanvas(d, jobs("line 0"));
    const old = new Date(Date.now() - 60_000);
    for (const f of readdirSync(d)) utimesSync(join(d, f), old, old);
    // Wait for the watcher to report a change of ours before measuring. It may have been
    // armed after these writes (and replays nothing from before it was), and under a load
    // spike it can be seconds behind, so keep writing the body until it speaks. The body's
    // own write moves no section's `at`, so `updated` below is where the setup left it.
    for (let i = 0; i < 120 && !page.events.includes("event: changed"); i++) {
      writeFileSync(join(d, "notes.md"), `hi ${i}\n`);
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.match(page.events, /event: changed\ndata: \{"id":"s1"\}/, "the watcher reports a visible change");
    // And for its reports to go quiet: everything it saw before the ticks is out by then.
    for (let i = 0, quiet = 0; i < 100 && quiet < 3; i++) {
      const n = page.events.length + index.events.length;
      await new Promise((r) => setTimeout(r, 200));
      quiet = page.events.length + index.events.length === n ? quiet + 1 : 0;
    }
    const updated = sessionState(root, "s1").updated;
    page.events = index.events = "";

    // What the page shows now, before the ticks below.
    const seen = new Map([["s1", visibleSections(root, "s1")]]);
    // Two ticks, as writeJobs makes them every 2 s while a job runs: a new log tail each time.
    putSectionLikeCanvas(d, jobs("line 1"));
    await new Promise((r) => setTimeout(r, 300));
    putSectionLikeCanvas(d, jobs("line 2"));
    await new Promise((r) => setTimeout(r, 700));
    // No `changed` event is asserted on: a busy machine can deliver an older write's event
    // at any moment, which says nothing about the ticks. The watcher's own decision is what
    // matters, and this is the function it calls.
    assert.equal(sectionsChanged(root, "s1", seen), false, "a tick changes nothing the page shows, so it publishes nothing");
    assert.equal(sessionState(root, "s1").updated, updated, "updated (the session's ago and order) doesn't move");
    assert.match(readFileSync(join(d, "auto-jobs.jobs"), "utf8"), /line 2|"jobs"/, "the body Botsun reads still changed");

    // A visible section's change still publishes, and moves updated.
    page.events = index.events = "";
    putSectionLikeCanvas(d, notes("hello again"));
    for (let i = 0; i < 100 && !(page.events.includes("event: changed") && index.events.includes("event: changed")); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(page.events, /event: changed\ndata: \{"id":"s1"\}/);
    assert.match(index.events, /event: changed/);
    assert.ok(sessionState(root, "s1").updated > updated);
  } finally {
    for (const s of streams) s.destroy();
    child.kill();
    if (was === undefined) delete process.env.PI_CANVAS_SHOW_JOBS;
    else process.env.PI_CANVAS_SHOW_JOBS = was;
    rmSync(root, { recursive: true, force: true });
  }
});

test("sessionOf: an event belongs to a session folder, never to the root's own basename", () => {
  const { root } = tempRoot();
  try {
    mkdirSync(join(root, "s1"));
    // The watcher reports the root's own mtime by its basename, and a root under a temp
    // folder (`canvas-test-…`) is named exactly like a session id: publishing that would
    // tell every index viewer about a session that isn't there.
    assert.equal(basename(root).startsWith("canvas-test-"), true);
    assert.equal(sessionOf("s1/notes.md", root), "s1");
    assert.equal(sessionOf("s1", root), "s1");
    assert.equal(sessionOf(basename(root), root), "", "the root's own report names no session");
    assert.equal(sessionOf(".daemon.json", root), "");
    assert.equal(sessionOf("a b/x", root), "");
    assert.equal(sessionOf("", root), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("newestMtime and sectionsChanged leave hidden sections out (PI_CANVAS_SHOW_JOBS=1 counts them)", () => {
  const { root, mk } = tempRoot();
  try {
    const at = (iso) => ({ at: iso });
    const list = (jobsAt) => JSON.stringify([
      { id: "notes", title: "Notes", kind: "markdown", file: "notes.md", ...at("2026-10-31T12:00:00.000Z") },
      { id: "auto-jobs", title: "Background jobs", kind: "jobs", file: "auto-jobs.jobs", by: "auto", ...at(jobsAt) },
    ]);
    mk("s1", { pid: process.pid }, { "sections.json": list("2026-10-31T12:00:00.000Z"), "notes.md": "hi", "auto-jobs.jobs": "{}" });
    const d = join(root, "s1");
    const t = new Date("2026-10-31T12:00:00.000Z");
    for (const f of readdirSync(d)) utimesSync(join(d, f), t, t);
    const base = newestMtime(d, {});
    assert.equal(base, t.getTime());
    const seen = new Map();
    assert.equal(sectionsChanged(root, "s1", seen, {}), true, "the first look counts");

    // A tick: the body and the hidden entry's at move, and a staging file sits beside them.
    writeFileSync(join(d, "auto-jobs.jobs"), "{\"jobs\":[]}");
    writeFileSync(join(d, "sections.json"), list("2026-10-31T13:00:00.000Z"));
    utimesSync(join(d, "sections.json"), new Date("2026-10-31T13:00:00.000Z"), new Date("2026-10-31T13:00:00.000Z"));
    writeFileSync(join(d, `sections.json.${process.pid}.tmp`), "[]");
    assert.equal(newestMtime(d, {}), base, "hidden at, body, sections.json mtime and *.tmp don't count");
    assert.equal(sectionsChanged(root, "s1", seen, {}), false, "only a hidden entry changed");
    assert.equal(visibleSections(root, "s1", {}), JSON.stringify([JSON.parse(list("x"))[0]]));

    // Shown again, the same tick counts.
    assert.ok(newestMtime(d, { PI_CANVAS_SHOW_JOBS: "1" }) > base);
    assert.equal(sectionsChanged(root, "s1", new Map([["s1", visibleSections(root, "s1", {})]]), { PI_CANVAS_SHOW_JOBS: "1" }), true);

    // A visible entry's change does.
    writeFileSync(join(d, "sections.json"), list("2026-10-31T13:00:00.000Z").replace("Notes", "Notes 2"));
    assert.equal(sectionsChanged(root, "s1", seen, {}), true);

    // An empty folder falls back to its own mtime, not 0.
    mk("s2", {});
    rmSync(join(root, "s2", "meta.json"));
    assert.ok(newestMtime(join(root, "s2"), {}) > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon /follow tells pages which session tmux moved to; /focus and /follow need the header", async () => {
  const { root, mk } = tempRoot();
  const port = 18790 + Math.floor(Math.random() * 1000);
  mk("s1", { pid: process.pid, tmux: { pane: "%5", socket: "/sock" } });
  mk("s2", { pid: process.pid });
  const child = spawn(process.execPath, [fileURLToPath(new URL("../extensions/canvas/daemon.mjs", import.meta.url)), "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--version", "t3"], { stdio: "ignore" });
  let stream;
  try {
    for (let i = 0; i < 50 && !(await get(port, "/health").catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 100));
    let events = "";
    await new Promise((resolve) => {
      stream = request({ host: "127.0.0.1", port, path: "/api/events", headers: { host: `127.0.0.1:${port}` } }, (res) => {
        res.on("data", (d) => {
          events += d;
          if (events.includes("event: hello")) resolve();
        });
      });
      stream.end();
    });
    assert.equal((await post(port, "/follow", { pane: "%5" }, {})).status, 403, "needs the header");
    assert.equal((await post(port, "/follow", { pane: "%5" }, { "x-canvas": "1", origin: "https://evil.example" })).status, 403, "foreign origin");
    assert.equal((await post(port, "/s/s1/focus", {}, {})).status, 403, "needs the header");
    assert.equal((await post(port, "/s/s2/focus", {}, { "x-canvas": "1" })).status, 404, "not in tmux: nothing to run");
    assert.equal((await post(port, "/s/s2/send", { text: "hi" }, {})).status, 403, "send needs the header");
    assert.equal((await post(port, "/s/s2/send", { text: "hi" }, { "x-canvas": "1", origin: "https://evil.example" })).status, 403, "and this page's origin");
    assert.equal((await post(port, "/s/s2/send", { text: "hi" }, { "x-canvas": "1", origin: `http://127.0.0.1:${port}` })).status, 200);
    assert.equal(readdirSync(join(root, "s2", "inbox")).length, 1);
    assert.equal((await post(port, "/s/s2/send", { text: "" }, { "x-canvas": "1" })).status, 400);
    assert.equal((await post(port, "/follow", { pane: "%9" }, { "x-canvas": "1" })).status, 200, "a non-pi pane is ignored");
    assert.equal((await post(port, "/follow", { pane: "%5", socket: "/sock" }, { "x-canvas": "1" })).status, 200);
    for (let i = 0; i < 20 && !events.includes("event: follow"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(events, /event: follow\ndata: \{"id":"s1"\}/);
    assert.equal(events.match(/event: follow/g).length, 1, "only the pi pane");
  } finally {
    stream?.destroy();
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon follows the Omarchy theme: serves it, and tells pages when it switches", async () => {
  const { root } = tempRoot();
  const port = await freePort();
  // A fake ~/.local/state/omarchy/current, switched the way omarchy-theme-set
  // does it: stage next-theme, rm the theme folder, mv the stage in, write theme.name.
  const cur = join(root, ".omarchy-current");
  const put = (name, bg, fg) => {
    const next = join(cur, "next-theme");
    mkdirSync(next, { recursive: true });
    writeFileSync(join(next, "colors.toml"), `mode = "dark"\naccent = "#7aa2f7"\nbackground = "${bg}"\nforeground = "${fg}"\n`);
    rmSync(join(cur, "theme"), { recursive: true, force: true });
    execFileSync("mv", [next, join(cur, "theme")]);
    writeFileSync(join(cur, "theme.name"), `${name}\n`);
  };
  put("tokyo-night", "#1a1b26", "#a9b1d6");
  const link = join(root, ".ext");
  symlinkSync(fileURLToPath(new URL("../extensions/", import.meta.url)), link);
  const child = spawn(process.execPath, [join(link, "canvas", "daemon.mjs"), "--port", String(port), "--root", root, "--omarchy", cur, "--version", "t2"], { stdio: "ignore" });
  let stream;
  try {
    for (let i = 0; i < 50 && !(await get(port, "/health").catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(JSON.parse(readFileSync(join(root, ".daemon.json"), "utf8")).pid, child.pid, "our daemon is the one on this port");
    const first = JSON.parse((await get(port, "/api/system-theme")).body).theme;
    assert.equal(first.name, "tokyo-night");
    assert.equal(first.colors.background, "#1a1b26");
    let buf = "";
    stream = request({ host: "127.0.0.1", port, path: "/api/events", headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.on("data", (d) => (buf += d));
    });
    stream.end();
    await new Promise((r) => setTimeout(r, 300));
    // The watcher may be armed after the stream opens and can lag under load, so
    // switch again (the way omarchy-theme-set does) until it speaks. Each switch
    // waits out the daemon's 300 ms debounce: switching faster restarts its timer
    // every time, so it never reads the theme and never speaks.
    const EVENT = /event: system-theme\ndata: (.*)\n/;
    for (let i = 0; i < 20 && !EVENT.test(buf); i++) {
      put("flexoki-light", "#fffcf0", "#100f0f");
      for (let j = 0; j < 10 && !EVENT.test(buf); j++) await new Promise((r) => setTimeout(r, 100));
    }
    const m = buf.match(EVENT);
    assert.ok(m, "no system-theme event");
    assert.deepEqual(JSON.parse(m[1]), { name: "flexoki-light" });
    assert.equal(JSON.parse((await get(port, "/api/system-theme")).body).theme.colors.background, "#fffcf0");
  } finally {
    stream?.destroy();
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemonVersion covers every local module the daemon imports, so a fix in actions.mjs restarts it", () => {
  const names = daemonModules().map((p) => p.split("/").pop());
  for (const name of ["daemon.mjs", "actions.mjs", "image-proxy.mjs", "render.mjs", "page.mjs", "prune.mjs", "safe-git.ts"]) assert.ok(names.includes(name), name);
});

test("daemonVersion includes PI_CANVAS_THEME, so changing it restarts a running daemon", () => {
  const plain = daemonVersion({});
  assert.match(plain, /^[0-9a-f]{12}$/);
  assert.equal(daemonVersion({ PI_CANVAS_THEME: " System " }), `${plain}+theme=system`);
  assert.equal(daemonVersion({ PI_CANVAS_THEME: "tokyo-night" }), plain, "ignored values don't restart it");
});

test("daemonVersion hashes every page module, so editing one restarts a running daemon", () => {
  const h = createHash("sha1");
  for (const f of ["daemon.mjs", "page.mjs", "render.mjs", "nav.mjs", "theme.mjs", "meeting-feed.mjs", "meeting-page.mjs", "meetings-page.mjs", "actions.mjs", "image-proxy.mjs", "../../lib/scheduled-reset.ts", "../../lib/safe-git.ts", "../../lib/botsun-cards.ts", "prune.mjs"]) h.update(readFileSync(fileURLToPath(new URL(`../extensions/canvas/${f}`, import.meta.url))));
  assert.equal(daemonVersion({}), h.digest("hex").slice(0, 12));
});

test("PI_CANVAS_THEME=system puts the default in the page shell; unset leaves it out", async () => {
  const { root } = tempRoot();
  const daemon = fileURLToPath(new URL("../extensions/canvas/daemon.mjs", import.meta.url));
  const shell = async (theme) => {
    const port = 20790 + Math.floor(Math.random() * 1000);
    const env = { ...process.env, PI_CANVAS_THEME: theme };
    const child = spawn(process.execPath, [daemon, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--version", "t4"], { stdio: "ignore", env });
    try {
      for (let i = 0; i < 50 && !(await get(port, "/health").catch(() => undefined)); i++) await new Promise((r) => setTimeout(r, 100));
      return (await get(port, "/")).body;
    } finally {
      child.kill();
    }
  };
  try {
    assert.match(await shell("system"), /<meta name="canvas-theme-default" content="system">\n<script src="\/assets\/theme-boot\.js">/);
    assert.doesNotMatch(await shell(""), /canvas-theme-default/);
    assert.doesNotMatch(await shell("<script>"), /canvas-theme-default|<script>"/, "only system is served");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sessionInfo: model, thinking only for reasoning models, context, prompts, replies and cost", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "a" } },
    { type: "message", message: { role: "assistant", content: [], usage: { cost: { total: 0.01234 } } } },
    { type: "compaction" },
    { type: "message", message: { role: "user", content: "b" } },
    { type: "message", message: { role: "assistant", content: [], usage: { cost: { total: "x" } } } },
  ];
  const model = { provider: "anthropic", id: "claude-opus-5", name: "Opus 5", reasoning: true, contextWindow: 200000, apiKey: "never" };
  const info = sessionInfo(branch, { model, thinking: "high", usage: { tokens: 96000, contextWindow: 200000, percent: 48 } });
  assert.deepEqual(info, { model: { provider: "anthropic", id: "claude-opus-5", name: "Opus 5", reasoning: true }, thinking: "high", context: { tokens: 96000, window: 200000, percent: 48 }, prompts: 2, replies: 2, cost: 0.0123 });
  assert.equal(sessionInfo([], { model: { ...model, reasoning: false }, thinking: "high" }).thinking, undefined);
  assert.deepEqual(sessionInfo([], { usage: { tokens: null, contextWindow: 0, percent: null }, model }).context, { tokens: null, window: 200000, percent: null });
  assert.equal("uniichat" in sessionInfo([], {}), false, "no uniichat key when it isn't loaded");
  assert.equal(sessionInfo([], { uniichat: undefined }).uniichat, null, "loaded but no snapshot");
});

test("uniichatInfo: known fields only, typed", () => {
  assert.deepEqual(uniichatInfo({ enabled: true, messages: 12, viewBytes: 90000, queued: "3", dir: "/secret/path", compactor: "x/y at low" }), { enabled: true, messages: 12, viewBytes: 90000, compactor: "x/y at low" });
  assert.deepEqual(uniichatInfo({ enabled: "yes" }), { enabled: false });
  assert.equal(uniichatInfo(null), undefined);
});

test("parseGitStatus: branch, upstream, ahead/behind and file counts", () => {
  const text = ["# branch.oid abc123", "# branch.head master", "# branch.upstream origin/master", "# branch.ab +2 -1", "1 M. N... 100644 100644 100644 a b x.rb", "1 .M N... 100644 100644 100644 a b y.rb", "1 MM N... 100644 100644 100644 a b z.rb", "2 R. N... 100644 100644 100644 a b R100 n.rb	o.rb", "u UU N... 1 2 3 4 a b c w.rb", "? new.rb", "? other.rb", ""].join("\n");
  assert.deepEqual(parseGitStatus(text), { branch: "master", oid: "abc123", upstream: "origin/master", ahead: 2, behind: 1, staged: 3, modified: 2, untracked: 2, conflicts: 1 });
  assert.deepEqual(parseGitStatus("# branch.oid (initial)\n# branch.head main\n"), { branch: "main", oid: "(initial)", upstream: "", ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, conflicts: 0 });
});

test("usageRows: the session's provider first, stale entries dropped, text cleaned", () => {
  const now = Date.parse("2026-05-01T12:00:00Z");
  const cache = {
    "copilot-window": { value: "61% \x1b[31mpremium\x1b[0m", commandText: "Premium: 61%\nResets: Jun 1", resetMs: Date.parse("2026-06-01T00:00:00Z"), fetchedAt: now - 60000 },
    "claude-window": { value: "5h 20%", fetchedAt: now - 120000, resetDate: "2026-05-03" },
    "codex-window": { value: "old", fetchedAt: now - 8 * 86400000 },
    "mystery": { value: "7", commandText: "7", fetchedAt: now },
    "broken": { value: 3, fetchedAt: now },
  };
  assert.deepEqual(usageRows(cache, "anthropic", now), [
    { label: "Claude", value: "5h 20%", resetDate: "2026-05-03", fetchedAt: "2026-05-01T11:58:00.000Z", current: true },
    { label: "Copilot", value: "61% premium", detail: "Premium: 61%\nResets: Jun 1", resetAt: "2026-06-01T00:00:00.000Z", fetchedAt: "2026-05-01T11:59:00.000Z" },
    { label: "mystery", value: "7", fetchedAt: "2026-05-01T12:00:00.000Z" },
  ]);
  assert.deepEqual(usageRows(null, "x"), []);
  assert.deepEqual(usageRows([], "x"), []);

  // Family-variant keys (claude's model-family filter): one driver row, the
  // freshest variant winning over the older plain key.
  assert.deepEqual(usageRows({
    "claude-window": { value: "5h 20% 3.4/7D: 33%", fetchedAt: now - 120000 },
    "claude-window:opus": { value: "5h 20% 3.4/7D: 40%", fetchedAt: now - 30000 },
  }, "anthropic", now), [
    { label: "Claude", value: "5h 20% 3.4/7D: 40%", fetchedAt: "2026-05-01T11:59:30.000Z", current: true },
  ]);
});

test("gitInfo and sessionInfoOf: a real repo, a plain folder, a missing one", async () => {
  const realpathOf = (p) => realpathSync(p);
  const root = mkdtempSync(join(tmpdir(), "canvas-info-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "1");
    git("add", "a.txt");
    git("-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first commit");
    writeFileSync(join(repo, "a.txt"), "2");
    writeFileSync(join(repo, "b.txt"), "new");
    const g = await gitInfo(repo);
    assert.equal(g.branch, "main");
    assert.equal(g.modified, 1);
    assert.equal(g.untracked, 1);
    assert.equal(g.last.subject, "first commit");
    assert.equal(realpathOf(g.root), realpathOf(repo));
    assert.equal(await gitInfo(join(root)), null, "not a repo");
    assert.equal(await gitInfo(join(root, "gone")), null);
    assert.equal(await gitInfo("relative/path"), null);

    const sroot = join(root, "canvas");
    mkdirSync(join(sroot, "s1"), { recursive: true });
    writeFileSync(join(sroot, "s1", "meta.json"), JSON.stringify({ id: "s1", cwd: repo, pid: process.pid, started: "2026-05-01T00:00:00Z" }));
    writeFileSync(join(sroot, "s1", "info.json"), JSON.stringify({ model: { provider: "github-copilot", id: "m" }, prompts: 1 }));
    writeFileSync(join(root, "usage.json"), JSON.stringify({ "copilot-window": { value: "10%", fetchedAt: Date.now() } }));
    const d = await sessionInfoOf(sroot, "s1", join(root, "usage.json"));
    assert.equal(d.live, true);
    assert.equal(d.pid, process.pid);
    assert.equal(d.info.prompts, 1);
    assert.equal(d.usage[0].current, true);
    assert.equal(d.git.branch, "main");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── widgets ──────────────────────────────────────────────────────────────────

test("normalizeWidget reads the temporary Slack users map once per widget", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-users-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const users = JSON.stringify({ U0ADA0001: "Ada", U0SAM0001: "Sam" });
  writeFileSync(join(dir, "users-acme.json"), users);
  const parse = t.mock.method(JSON, "parse");
  const widget = { type: "slack-thread", channel: "eng", workspace: "acme", messages: [{ name: "Ada", text: "a" }, { name: "Sam", text: "b" }] };
  for (let n = 1; n <= 2; n++) {
    normalizeWidget(widget, undefined, dir);
    assert.equal(parse.mock.calls.filter(({ arguments: [raw] }) => raw === users).length, n);
  }
});

test("normalizeWidget treats a null Slack theme as absent", () => {
  const card = { type: "slack-thread", channel: "eng", theme: null, messages: [{ userId: "U0ADA0001", name: "Ada", text: "hi" }] };
  assert.equal(Object.hasOwn(JSON.parse(normalizeWidget(card, undefined, "")), "theme"), false);
});

test("normalizeWidget limits the bare Message-ID, not its brackets", () => {
  const msgId = (messageId) => JSON.parse(normalizeWidget({ type: "email", subject: "s", messageId })).messageId;
  const longest = "a".repeat(242) + "@example.com";
  assert.equal(msgId(`<${longest}>`), longest);
  assert.equal(msgId(longest), longest);
  assert.throws(() => msgId(longest + "x"), /messageId/);
});

test("normalizeWidget takes the six types and keeps only the source's typed fields", () => {
  assert.deepEqual([...WIDGET_TYPES], ["github-pr", "github-issue", "slack-thread", "teams-thread", "email", "imessage", "triage-deck", "reminders", "calendar"]);
  assert.equal(normalizeSpec("widget", JSON.stringify({ type: "email", subject: "Hi", body: "b" })).includes('"type":"email"'), true, "widget is a spec kind");

  const pr = JSON.parse(
    normalizeWidget({
      type: "github-pr",
      repo: "acme/widgets",
      number: "#418",
      title: "fix(watchdog): pin the leaf cert",
      state: "OPEN",
      author: "sam",
      head: "fix/x",
      base: "main",
      additions: 55,
      deletions: 3,
      body: "On CA-signed hosts `roots` pinned the leaf.",
      checks: [{ name: "cargo test", status: "ok", detail: "59 suites" }, { name: "clippy", status: "odd" }],
      comments: [{ id: "c1", author: "@alex", at: "12m ago", body: "Does `x` cover **both**?", reactions: [{ e: "👍", n: 2, on: true }, { e: "👀", n: "1" }] }],
      diff: "--- a/x.rs\n+++ b/x.rs\n@@ -1 +1 @@\n-a\n+b\n",
      inlineComments: [{ file: "x.rs", line: 1, body: "why?" }],
      draft: "Looking now",
    }),
  );
  assert.equal(pr.type, "github-pr");
  const tracked = JSON.parse(normalizeWidget({ type: "github-pr", changedFiles: 32, mergeable: false, statusText: "checks running" }));
  assert.deepEqual([tracked.changedFiles, tracked.mergeable, tracked.statusText], [32, false, "checks running"]);
  assert.equal(pr.number, 418, "a #418 string becomes the number");
  assert.equal(pr.state, "open", "state is lowercased");
  assert.equal(pr.diff[0].file, "changes.patch", "a bare patch gets a name");
  assert.equal(pr.checks[1].status, "warn", "an unknown check status reads as warn");
  assert.deepEqual(pr.comments[0].reactions[1], { e: "👀", n: 1, on: false });
  assert.equal(pr.inlineComments[0].line, 1);
  assert.equal(pr.draft, "Looking now");

  const issue = JSON.parse(normalizeWidget({ type: "github-issue", repo: "a/b", number: 392, title: "APNs fails", state: "closed", assignees: ["eric"], labels: [{ name: "bug", color: "#cf222e", on: true }, { name: "p1", on: false }, "rust"], messages: [{ id: "m0", author: "sam", role: "Author", at: "1h ago", body: "OSStatus -36", reactions: [{ e: "👀", n: 1 }] }] }));
  assert.equal(issue.state, "closed");
  assert.deepEqual(issue.labels, [{ name: "bug", color: "#cf222e", on: true }, { name: "p1", on: false }, { name: "rust", on: true }], "a label string is an on label");
  assert.equal(issue.messages[0].role, "Author");

  const slack = JSON.parse(normalizeWidget({ type: "slack-thread", workspace: "Acme", channel: "platform-dev", threadTs: "1764878120.441900", messages: [{ name: "Alex Rivera", color: "#2b6cb0", badge: "Lead", at: "2:14 PM", text: "did the CR get drafted?" }, { name: "Samira Patel", text: "attached to `#214`" }], quickReplies: ["On it", "LGTM"], broadcastDefault: true }));
  assert.equal(slack.channel, "platform-dev");
  assert.deepEqual(slack.quickReplies, ["On it", "LGTM"]);
  assert.equal(slack.broadcastDefault, true);
  assert.equal(slack.messages[0].color, "#2b6cb0");

  const teams = JSON.parse(normalizeWidget({ type: "teams-thread", tenant: "Acme", team: "Platform Operations", channel: "General", subject: "Q4 maintenance", mentions: ["Jordan Lee"], messages: [{ name: "Jordan Lee", text: "Hi @Sam" }] }));
  assert.equal(teams.team, "Platform Operations");
  assert.deepEqual(teams.mentions, ["Jordan Lee"]);

  const email = JSON.parse(normalizeWidget({ type: "email", client: "outlook", account: "sam@example.com", subject: "Re: Release 4.16 CR", from: { name: "Dana Park", addr: "dana@example.com" }, to: "Sam Taylor <sam@example.com>", cc: [{ name: "Alex" }], date: "Fri 2:41 PM", body: "Hi Sam,\n\nTwo items.", quoted: "On Dec 3, Sam wrote:", attachments: ["plan.pdf (184 KB)", { name: "evidence.txt", size: "12 KB" }], draft: { mode: "reply-all", to: ["dana@example.com"], subject: "Re: Release 4.16 CR", body: "Will do." } }));
  assert.equal(email.client, "outlook");
  assert.equal(email.to[0], "Sam Taylor <sam@example.com>", "a string recipient is kept as one");
  const fromText = (from) => JSON.parse(normalizeWidget({ type: "email", subject: "s", from })).from;
  assert.equal(fromText("é@example.com"), "é@example.com");
  assert.deepEqual(fromText("Sam Taylor <sam@example.com>"), { name: "Sam Taylor", addr: "sam@example.com" }, "a Name <addr> sender gets an addr the reply can bind to");
  assert.deepEqual(fromText(' "Park, Dana" <dana@example.com> '), { name: "Park, Dana", addr: "dana@example.com" });
  assert.deepEqual(fromText("dana@example.com"), { addr: "dana@example.com" });
  assert.equal(fromText("Dana <a@b.com>, Eve <e@b.com>"), "Dana <a@b.com>, Eve <e@b.com>", "two addresses stay text, so nothing binds");
  assert.equal(fromText("Dana Park"), "Dana Park");
  assert.deepEqual(email.attachments, [{ name: "plan.pdf (184 KB)" }, { name: "evidence.txt", size: "12 KB" }]);
  assert.equal(email.draft.mode, "reply-all");
  assert.equal(JSON.parse(normalizeWidget({ type: "email", subject: "s", client: "gmail" })).client, undefined, "an unknown client is left out, so the page picks");
  const openUrl = (url) => JSON.parse(normalizeWidget({ type: "email", subject: "s", url })).url;
  assert.equal(openUrl("https://mail.example.com/m/1"), "https://mail.example.com/m/1", "an https Open link is kept");
  assert.equal(openUrl("message://%3Cabc%40example.com%3E"), "message://%3Cabc%40example.com%3E", "a Mail.app message: link is kept");
  assert.equal(openUrl("ms-outlook://emails/1"), "ms-outlook://emails/1", "an Outlook app link is kept");
  assert.equal(openUrl("http://mail.example.com/m/1"), undefined, "plain http is never an email Open link");
  assert.equal(openUrl("javascript:alert(1)"), undefined);
  assert.equal(openUrl(" https://mail.example.com/m/1 "), "https://mail.example.com/m/1", "an Open link is trimmed, so no whitespace is carried");
  const msgId = (v) => JSON.parse(normalizeWidget({ type: "email", subject: "s", messageId: v })).messageId;
  assert.equal(msgId("abc.123@example.com"), "abc.123@example.com", "a bare Message-ID is kept");
  assert.equal(msgId("<abc.123@example.com>"), "abc.123@example.com", "the angle brackets are stripped");
  assert.equal(msgId(" <abc.123@example.com> "), "abc.123@example.com");
  assert.equal(msgId(""), undefined, "an empty messageId is left out");
  for (const bad of ["<>", "abc", "abc@@example.com\nBcc: x", "abc @example.com", "<abc@example.com", "ab<c@example.com", "ab>c@example.com", "a".repeat(251) + "@example.com", "caf\u00e9@example.com"]) {
    assert.throws(() => normalizeWidget({ type: "email", subject: "s", messageId: bad }), /messageId/, JSON.stringify(bad));
  }
  assert.equal(JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "email", title: "t", messageId: "<deck.item@example.com>" }] })).items[0].messageId, "deck.item@example.com", "a deck item carries its Message-ID");
  assert.throws(() => normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "email", title: "t", messageId: "nope" }] }), /items\[0\]\.messageId/);
  const unreadFlag = (v) => JSON.parse(normalizeWidget({ type: "email", subject: "s", unread: v })).unread;
  assert.equal(unreadFlag(false), false, "an email card's unread: false is kept, so the card knows the message is read");
  assert.equal(unreadFlag(true), true);
  assert.equal(unreadFlag(undefined), undefined, "no unread field is left out, so old specs behave the same");
  assert.equal(unreadFlag(null), undefined, "null is the same as unset");
  for (const bad of ["no", 0, 1, []]) assert.throws(() => normalizeWidget({ type: "email", subject: "s", unread: bad }), /unread must be true or false/, JSON.stringify(bad));
  const deckUnread = (v) => JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "email", title: "t", unread: v }] })).items[0].unread;
  assert.equal(deckUnread(false), false, "a deck item carries its own unread flag");
  assert.equal(deckUnread(undefined), undefined);
  assert.throws(() => normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "email", title: "t", unread: "no" }] }), /items\[0\]\.unread must be true or false/);

  const im = JSON.parse(normalizeWidget({ type: "imessage", protocol: "sms", contact: "Jordan", sublabel: "Mobile", messages: [{ id: "i1", from: "them", text: "Tacos tonight?" }, { id: "i2", from: "me", text: "Thai!", tapback: "❤️", delivered: "Delivered" }], quickReplies: ["Heading down in 10!"] }));
  assert.equal(im.protocol, "sms");
  assert.equal(im.messages[1].tapback, "❤️");
  assert.equal(im.messages[1].from, "me");

  const withActions = JSON.parse(normalizeWidget({ type: "imessage", contact: "K", messages: [], actions: [{ label: "Call back", prompt: "Call Jordan back", style: "primary" }] }));
  assert.deepEqual(withActions.actions, [{ label: "Call back", prompt: "Call Jordan back", style: "primary" }]);
});

test("normalizeWidget strips an external-sender banner and tags the email External", () => {
  const banner = '<div id="pfptBanner"><b>ZjQcmQRYFpfptBannerStart</b> outside the organization <b>ZjQcmQRYFpfptBannerEnd</b></div><p>real</p>';
  const told = JSON.parse(normalizeWidget({ type: "email", subject: "s", external: true, body: "Hi Sam,\n\n\n\nTwo items." }));
  assert.equal(told.external, true, "an agent can say so itself");
  const found = JSON.parse(normalizeWidget({ type: "email", subject: "s", bodyHtml: banner.padEnd(1000, " ") }));
  assert.equal(found.external, true, "the banner in the body is enough");
  assert.equal(found.bodyHtml.trim().endsWith("<p>real</p>"), true, "the banner element and its markers are gone from bodyHtml");
  assert.ok(!found.bodyHtml.includes("ZjQcmQRYFpfptBanner"), "no marker survives");
  const plain = JSON.parse(normalizeWidget({ type: "email", subject: "s", body: "before ZjQcmQRYFpfptBannerStart outside ZjQcmQRYFpfptBannerEnd after" }));
  assert.equal(plain.body, "before  after", "the plain body loses the banner between the markers");
  assert.equal(plain.external, true);
  assert.equal(JSON.parse(normalizeWidget({ type: "email", subject: "s", body: "hi" })).external, undefined, "no banner, no flag, no tag");
  assert.equal(JSON.parse(normalizeWidget({ type: "email", subject: "s", external: "yes", body: "hi" })).external, undefined, "only a real true counts");
  assert.equal(hasExternalSenderBanner("x ZjQcmQRYFpfptBannerEnd y"), true);
  assert.equal(withoutExternalBanner("a ZjQcmQRYFpfptBannerStart b ZjQcmQRYFpfptBannerEnd c"), "a  c");
  assert.equal(withoutExternalBanner("nothing"), "nothing");
});

test("withoutExternalBanner cuts text between a start and its end, never tags, never the rest of the mail", () => {
  assert.equal(
    withoutExternalBanner("<p>a ZjQcmQRYFpfptBannerStart <b>hidden</b> ZjQcmQRYFpfptBannerEnd b</p>"),
    "<p>a <b></b> b</p>",
    "the text and markers go; the tags stay balanced",
  );
  assert.equal(
    withoutExternalBanner("<p>first</p><p>ZjQcmQRYFpfptBannerStart</p><p>keep this</p>"),
    "<p>first</p><p></p><p>keep this</p>",
    "a start with no end loses only the marker, not the message after it",
  );
  assert.equal(withoutExternalBanner("<p>a ZjQcmQRYFpfptBannerEnd b ZjQcmQRYFpfptBannerEnd c</p>"), "<p>a  b  c</p>", "stray end markers go on their own");
  const attr = '<a href="https://example.com/?q=ZjQcmQRYFpfptBannerStart">x</a>';
  assert.equal(withoutExternalBanner(attr), attr, "a marker inside an attribute is markup, not text");
  assert.equal(withoutExternalBanner('<p title="<x>">a < b ZjQcmQRYFpfptBannerStart c</p>'), '<p title="<x>">a < b  c</p>', "a stray < in prose stays text");
});

function fakeSignedPr(fields) {
  const signer = Object.assign(assert.fail.bind(assert), { prImages: spec => signPrImages(spec, 'fake-session', 'test-only') });
  return JSON.parse(normalizeSpec('widget', JSON.stringify({ type:'github-pr', changedFiles:1, images:{ 'https://fake.test/a':'forged' }, ...fields }), '', signer));
}

test('fake temporary PR session uses the canvas writer signer', t => {
  const root = mkdtempSync(join(tmpdir(), 'fake-pr-images-'));
  const previous = process.env.PI_CANVAS_ROOT;
  process.env.PI_CANVAS_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CANVAS_ROOT;
    else process.env.PI_CANVAS_ROOT = previous;
    rmSync(root, { recursive:true, force:true });
  });
  const spec = {type:'github-pr', body:'![view](https://fake.test/view)', images:{other:'fake'}};
  const saved = JSON.parse(normalizeSpec('widget', JSON.stringify(spec), '', imageSigner('made-up')));
  assert.deepEqual(Object.keys(saved.images), ['https://fake.test/view']);
  assert.match(saved.images['https://fake.test/view'], /^\/s\/made-up\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+$/);
});

test('fake signed PR keeps conversation text when signed paths exceed the card budget', () => {
  const reviews = Array.from({length:10}, (_,i) => ({author:'A', state:'COMMENTED', body:i < 5
    ? Array.from({length:6}, (_,j) => `![](${'https://fake.test/'+i+j+'a'.repeat(2020)})`).join(' ')
    : 'x'.repeat(16000)}));
  const spec = fakeSignedPr({reviews});
  assert.equal(spec.reviews.at(-1).body.length, 16000);
  assert.ok(Object.keys(spec.images).length < 30);
  assert.ok(Buffer.byteLength(JSON.stringify(spec)) <= WIDGET_MAX_BYTES);
});

test('fake signed PR rebuilds its image map across all four bodies', () => {
  const spec = fakeSignedPr({ body:'![figure](https://fake.test/a)', reviews:[{ author:'A', state:'COMMENTED', body:'<IMG SRC="https://fake.test/b?x=1&amp;y=2">' }], threads:[{ author:'B', file:'a', line:2, commentId:3, body:'![x](http://fake.test/c?a=1&#38;b=2 "title")' }], comments:[{author:'C',body:'<img src=https://fake.test/d>'}] });
  assert.deepEqual(Object.keys(spec.images), ['https://fake.test/a','https://fake.test/b?x=1&y=2','http://fake.test/c?a=1&b=2','https://fake.test/d']);
  for (const [url,path] of Object.entries(spec.images)) {
    const [, , session, , sig, b64] = path.split('/');
    assert.equal(session, 'fake-session');
    assert.equal(checkImagePath('test-only', session, sig, b64), url);
  }
});

test('fake signed PR omits incoming paths, pixels, non-web and oversized addresses', () => {
  const body = '<img width="1" src="https://fake.test/a"><img height=0 src="https://fake.test/b"><img style="height:1px" src="https://fake.test/c">![local](file:///x) ![big](https://fake.test/' + 'a'.repeat(2048) + ')';
  assert.ok(!('images' in fakeSignedPr({body})));
});

test('fake signed PR limits distinct images to 30 including a 2048-character URL', () => {
  const first = 'https://fake.test/'.padEnd(2048,'a');
  const body = `![](${first}) ` + Array.from({length:32}, (_,i) => `![](https://fake.test/${i})`).join(' ');
  const { images } = fakeSignedPr({body});
  assert.equal(Object.keys(images).length, 30);
  assert.ok(images[first]);
  assert.ok(!images['https://fake.test/29']);
});

test("normalizeWidget signs an email's remote images for its session and keeps a role on a toolbar action", () => {
  const secret = "a1".repeat(32);
  const sign = (html) => signBodyHtml(html, "sess-1", secret);
  const html = '<p>hi</p><img src="https://example.com/a.png" width="1" height="1"><img src="https://example.com/b.png">';
  const email = JSON.parse(normalizeWidget({ type: "email", subject: "s", bodyHtml: html, folder: "Inbox", actions: [{ label: "Archive", role: "archive", prompt: "Archive it" }, { label: "File away", prompt: "File it" }] }, sign));
  assert.equal(email.folder, "Inbox", "the new folder label is carried");
  assert.ok(!email.bodyHtml.includes("example.com/a.png"), "a 1x1 tracking pixel is dropped at write time");
  const path = /src="(\/s\/sess-1\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/.exec(email.bodyHtml)[1];
  const [, , sessionId, , sig, b64] = path.split("/");
  assert.equal(checkImagePath(secret, sessionId, sig, b64), "https://example.com/b.png", "the src is a signed path the daemon can verify");
  assert.deepEqual(email.actions.map((a) => a.role), ["archive", undefined], "a toolbar role survives, and an action without one gains none");
  const readRole = JSON.parse(normalizeWidget({ type: "email", subject: "s", messageId: "abc123@example.com", actions: [{ label: "Mark as read", role: "read", direct: { op: "mail.read", account: "acme", id: "7" } }, { label: "Flag", role: "flag", prompt: "Flag it" }] }));
  assert.deepEqual(readRole.actions.map((a) => a.role), ["read", "flag"], "a read role survives normalization too, so the card keeps its check, its swipe and its unread dot");
  const deckRead = JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "i2", source: "email", title: "T", actions: [{ label: "Mark as read", role: "read", direct: { op: "mail.read", account: "acme", id: "7" } }] }] }));
  assert.deepEqual(deckRead.items[0].actions.map((a) => a.role), ["read"], "and a deck item's read role is kept the same way");
  assert.equal(JSON.parse(normalizeWidget({ type: "email", subject: "s", bodyHtml: html })).bodyHtml, html, "with no signer the body is left as it was");
  assert.equal(JSON.parse(normalizeWidget({ type: "email", subject: "s", bodyHtml: html }, () => signBodyHtml(html, "", secret))).bodyHtml, html, "no session, no signing");

  const deck = JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "i1", source: "email", title: "T", bodyHtml: html }] }, sign));
  assert.ok(deck.items[0].bodyHtml.includes("/s/sess-1/img/"), "a deck item's bodyHtml is signed the same way");
  assert.ok(!deck.items[0].bodyHtml.includes("example.com/a.png"), "its tracking pixel is gone too");
});

for (const kind of ["email", "deck"]) {
  const identity = { account: "acme", id: "42", messageId: "abc123@example.com" };
  const build = (fields) => {
    const card = { ...identity, reply: { direct: { op: "mail.reply", ...fields } } };
    const spec = kind === "email" ? { type: "email", subject: "Subject", ...card }
      : { type: "triage-deck", items: [{ source: "email", title: "Title", ...card }] };
    const normalized = JSON.parse(normalizeWidget(spec));
    return (kind === "email" ? normalized : normalized.items[0]).reply.direct;
  };
  for (const [field, value] of Object.entries({ account: "other", id: "43", messageId: "other@example.com" })) {
    test(`mail binding ${kind}: refuses mismatched ${field}`, () => {
      assert.throws(() => build({ ...identity, [field]: value }), new RegExp(`direct[.]${field} must be the card's own ${field}`));
    });
  }
  test(`mail binding ${kind}: accepts matching numeric id`, () => {
    assert.deepEqual(build({ id: 42 }), { op: "mail.reply", ...identity });
  });
  test(`mail binding ${kind}: fills all identity fields`, () => {
    assert.deepEqual(build({}), { op: "mail.reply", ...identity });
  });
}

test("normalizeWidget carries a reply's direct op for the composer's Send", () => {
  const slack = JSON.parse(normalizeWidget({ type: "slack-thread", workspace: "acme", channel: "platform-dev", threadTs: "1764878120.441900", reply: { direct: { op: "slack.reply", workspace: "acme", channel: "#platform-dev", thread: "1764878120.441900" } }, messages: [{ name: "Alex Rivera", text: "did the CR get drafted?" }] }));
  assert.deepEqual(slack.reply, { direct: { op: "slack.reply", workspace: "acme", channel: "#platform-dev", thread: "1764878120.441900" } });
  const mail = JSON.parse(normalizeWidget({ type: "email", subject: "Release 4.16", from: { name: "Dana Park", addr: "dana.park@example.com" }, body: "Two items.", account: "acme", id: "42", messageId: "abc123@example.com", reply: { direct: { op: "mail.reply", account: "acme", id: "42" } } }));
  assert.deepEqual(mail.reply, { direct: { op: "mail.reply", account: "acme", id: "42", messageId: "abc123@example.com" } }, "a mail reply carries the card's messageId, required");
  assert.throws(() => normalizeWidget({ type: "email", subject: "S", reply: { direct: { op: "mail.reply", account: "acme", id: "42" } } }), /needs a messageId/, "a card with no Message-ID cannot build a mail reply");
  assert.throws(() => normalizeWidget({ type: "email", subject: "S", messageId: "abc123@example.com", reply: { direct: { op: "mail.reply", account: "acme", id: "42", messageId: "not a message id" } } }), /messageId must be a Message-ID/, "and one it cannot read is refused too");
  assert.throws(() => normalizeWidget({ type: "email", subject: "S", account: "acme", id: "42", messageId: "abc@example.com", reply: { to: "é@example.com", direct: { op: "mail.reply", account: "acme", id: "42" } } }), /reply.to/);
  const deckMail = JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "42", account: "acme", source: "email", title: "T", messageId: "abc123@example.com", reply: { to: "dana@example.com", sendPrompt: "Reply: {text}", direct: { op: "mail.reply", account: "acme", id: "42" } } }] }));
  assert.deepEqual(deckMail.items[0].reply, { to: "dana@example.com", sendPrompt: "Reply: {text}", direct: { op: "mail.reply", account: "acme", id: "42", messageId: "abc123@example.com" } }, "a deck item's reply keeps its fallback prompt and its mail direct");
  const mailWithId = JSON.parse(normalizeWidget({ type: "email", subject: "S", account: "acme", id: "42", messageId: "abc123@example.com", reply: { direct: { op: "mail.reply", account: "acme", id: "42" } } }));
  assert.equal(mailWithId.reply.direct.messageId, "abc123@example.com", "the email card's reply is pinned to its own message too");
  const own = JSON.parse(normalizeWidget({ type: "email", subject: "S", account: "acme", id: "42", messageId: "given@example.com", reply: { direct: { op: "mail.reply", account: "acme", id: "42", messageId: "given@example.com" } } }));
  assert.equal(own.reply.direct.messageId, "given@example.com", "a matching explicit messageId is retained");
  assert.equal(JSON.parse(normalizeWidget({ type: "email", subject: "S", reply: { direct: null } })).reply, undefined, "no direct, no reply block");
  assert.throws(() => normalizeWidget({ type: "email", subject: "S", reply: { direct: { op: "Mail Reply" } } }), /reply\.direct\.op/);
  assert.throws(() => normalizeWidget({ type: "email", subject: "S", reply: "mail.reply" }), /reply must be an object/);
});

test("a typed reply uses only the op its card can send", () => {
  const messages = [{ name: "Ada Lovelace", text: "hi" }];
  const slackReply = { op: "slack.reply", workspace: "acme", channel: "C0ENG0001" };
  const mailReply = { op: "mail.reply", account: "acme", id: "42" };
  assert.throws(
    () => normalizeWidget({ type: "email", subject: "S", messageId: "abc123@example.com", reply: { direct: slackReply } }),
    /slack\.reply needs a card channel, so only a slack-thread card can send one/,
    "an email card can never post to a Slack channel behind its own back",
  );
  const deckSlack = JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "ev-1", source: "slack", title: "T", reply: { sendPrompt: "Reply: {text}", direct: slackReply } }] }));
  assert.equal(deckSlack.items[0].reply.direct, undefined, "a deck item has no channel of its own, so the slack direct is dropped");
  assert.equal(deckSlack.items[0].reply.sendPrompt, "Reply: {text}", "and its prompt, which sends to pi instead, stays");
  assert.throws(
    () => normalizeWidget({ type: "slack-thread", workspace: "acme", channel: "C0ENG0001", messages, reply: { direct: mailReply } }),
    /a slack-thread card replies with slack\.reply, not mail\.reply/,
    "and a slack-thread card never sends mail",
  );
  const mail = JSON.parse(normalizeWidget({ type: "email", subject: "S", account: "acme", id: "42", messageId: "abc123@example.com", reply: { direct: mailReply } }));
  assert.deepEqual(mail.reply.direct, { ...mailReply, messageId: "abc123@example.com" }, "the mail card's own mail.reply still works");
});

test("a slack reply direct must name the card's own channel and workspace", () => {
  const card = (reply, extra = {}) =>
    normalizeWidget({
      type: "slack-thread",
      workspace: "acme",
      channel: "C0ENG0001",
      messages: [{ name: "Ada Lovelace", text: "hi" }],
      reply: { direct: reply },
      ...extra,
    });
  const direct = { op: "slack.reply", workspace: "acme", channel: "C0ENG0001" };
  const threadTs = "1764878120.441900";
  assert.throws(() => card(direct, { threadTs }), /direct\.thread/);
  assert.throws(() => card({ ...direct, thread: "1764878120.441901" }, { threadTs }), /direct\.thread/);
  assert.equal(JSON.parse(card({ ...direct, thread: threadTs }, { threadTs })).reply.direct.thread, threadTs);
  assert.equal(JSON.parse(card(direct)).reply.direct.channel, "C0ENG0001", "the card's own channel");
  assert.deepEqual(
    JSON.parse(
      normalizeWidget({
        type: "slack-thread",
        workspace: "acme",
        channel: "platform-dev",
        messages: [{ name: "Ada Lovelace", text: "hi" }],
        reply: { direct: { ...direct, channel: "#platform-dev" } },
      }),
    ).reply.direct.channel,
    "#platform-dev",
    "a #name and its name are the same channel",
  );
  assert.throws(() => card({ ...direct, channel: "C0OTHER01" }), /direct\.channel must be the card's own channel/, "another id is refused");
  assert.throws(() => card({ ...direct, channel: "#other-channel" }), /direct\.channel must be the card's own channel/, "another name is refused");
  assert.throws(() => card({ ...direct, workspace: "beta" }), /direct\.workspace must be the card's own workspace/, "another workspace is refused");
  assert.throws(() => card({ op: "slack.reply", channel: "C0ENG0001" }), /direct\.workspace must be the card's own workspace/, "a missing workspace is refused too: slk would use its own default");
  assert.throws(
    () =>
      normalizeWidget({
        type: "slack-thread",
        channel: "platform-dev",
        messages: [{ name: "Ada Lovelace", text: "hi" }],
        reply: { direct: { op: "slack.reply", workspace: "acme", channel: "platform-dev" } },
      }),
    /direct\.workspace must be the card's own workspace/,
    "a card with no workspace cannot vouch for the reply's: general exists in every workspace",
  );
});

test("actions[] can never carry text or a send op: a typed reply comes from the composer only", () => {
  const base = { type: "email", subject: "Release 4.16", from: { name: "Dana Park", addr: "dana.park@example.com" } };
  for (const op of ["slack.reply", "mail.reply"]) {
    assert.throws(
      () => normalizeWidget({ ...base, actions: [{ label: "Send", direct: { op, account: "acme", id: "42" } }] }),
      /a typed reply comes from the composer, never a button/,
      `${op} is never a button`,
    );
  }
  assert.throws(() => normalizeWidget({ ...base, actions: [{ label: "Mark read", direct: { op: "mail.read", account: "acme", id: "42", text: "agent words" } }] }), /a typed reply comes from the composer, never a button/, "a text key is refused whatever the op");
  const dropped = JSON.parse(normalizeWidget({ ...base, actions: [{ label: "Mark read", direct: { op: "mail.read", account: "acme", id: "42" }, text: "agent words" }] }));
  assert.equal(dropped.actions[0].text, undefined, "a text beside direct is never carried to the page");
  const ok = JSON.parse(normalizeWidget({ ...base, actions: [{ label: "Mark read", direct: { op: "mail.read", account: "acme", id: "42" } }] }));
  assert.deepEqual(ok.actions[0].direct, { op: "mail.read", account: "acme", id: "42" }, "a read op with no text is still a fine button");
});

test("normalizeWidget takes the triage deck, reminders and calendar, and carries direct actions", () => {
  const deck = JSON.parse(
    normalizeWidget({
      type: "triage-deck",
      title: "Morning Triage",
      subtitle: "laptop + studio",
      items: [
        {
          id: "ev-1",
          source: "SLACK",
          host: "workstation",
          to: "sam.taylor@example.com",
          badge: "#platform-dev",
          from: "Alex Rivera",
          at: "11:42 AM",
          title: "Mentioned @channel",
          summary: "Can you confirm?",
          body: "Full thread",
          bodyHtml: "<p>Optional html</p>",
          url: "https://example.test/archives/1",
          reply: { placeholder: "Reply in thread", draftPrompt: "Draft a reply", sendPrompt: "Reply: {text}" },
          actions: [
            { label: "Mark read", direct: { op: "mail.read", account: "acme", id: "42" } },
            { label: "Remind me", prompt: "Create a reminder to follow up" },
          ],
        },
      ],
    }),
  );
  assert.equal(deck.type, "triage-deck");
  assert.equal(deck.subtitle, "laptop + studio");
  assert.equal(deck.items[0].source, "slack", "the source is lowercased");
  assert.equal(deck.items[0].host, "workstation");
  assert.equal(deck.items[0].to, "sam.taylor@example.com", "a row's to line is carried");
  assert.deepEqual(deck.items[0].actions[0], { label: "Mark read", prompt: "", direct: { op: "mail.read", account: "acme", id: "42" }, style: "plain" });
  assert.equal(deck.items[0].actions[1].direct, undefined);
  assert.deepEqual(deck.items[0].reply, { placeholder: "Reply in thread", draftPrompt: "Draft a reply", sendPrompt: "Reply: {text}" });
  assert.equal(deck.items[0].url, "https://example.test/archives/1");
  assert.equal(JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "slack", title: "t", url: "http://example.test/x" }] })).items[0].url, undefined, "an http:// Open link is left out");
  assert.throws(() => normalizeWidget({ type: "triage-deck", items: Array.from({ length: WIDGET_MAX_DECK_ITEMS + 1 }, (_, i) => ({ id: `i${i}`, source: "slack", title: "t" })) }), /at most 25/);
  assert.throws(() => normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "slack", title: "t", body: "x".repeat(WIDGET_MAX_EMAIL_BODY + 1) }] }), /over 64 KB/);
  assert.throws(() => normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "slack", title: "t", bodyHtml: "x".repeat(WIDGET_MAX_EMAIL_BODY + 1) }] }), /over 64 KB/);
  assert.throws(() => normalizeWidget({ type: "triage-deck", items: [{ source: "slack", title: "t" }] }), /items\[0\]\.id is required/);

  const deckWith = (layout) => normalizeWidget({ type: "triage-deck", ...(layout === undefined ? {} : { layout }), items: [{ id: "i", source: "slack", title: "t" }] });
  assert.equal(JSON.parse(deckWith(undefined)).layout, undefined, "unset, so the page's own choice stands");
  assert.equal(JSON.parse(deckWith(null)).layout, undefined);
  assert.equal(JSON.parse(deckWith("stack")).layout, "stack");
  assert.equal(JSON.parse(deckWith("list")).layout, "list");
  assert.equal(JSON.parse(deckWith(" LIST ")).layout, "list", "trimmed and lowercased");
  for (const bad of ["grid", "", "lists", 5, true, {}]) assert.throws(() => deckWith(bad), /layout must be stack or list/, JSON.stringify(bad));

  const deckWorkspace = (v) => JSON.parse(normalizeWidget({ type: "triage-deck", items: [{ id: "i", source: "slack", title: "t", workspace: v }] })).items[0];
  assert.equal(deckWorkspace("Acme Corp").workspace, "Acme Corp", "a plain workspace label is carried");
  assert.equal(deckWorkspace(" acme.dev_1-2 ").workspace, "acme.dev_1-2", "trimmed, dots, dashes and underscores are fine");
  assert.equal(deckWorkspace("a").workspace, "a", "one character is the floor");
  assert.equal(deckWorkspace("x".repeat(40)).workspace, "x".repeat(40), "forty is the cap");
  assert.equal(deckWorkspace(undefined).workspace, undefined, "it is optional");
  assert.equal(deckWorkspace("").workspace, undefined, "an empty one is no chip");
  assert.equal(deckWorkspace("\u00a0").workspace, undefined, "a blank one is no chip either");
  for (const bad of ["x".repeat(41), "acme/corp", "acme:corp", "acme@corp", "Acme\nCorp", "acme\u00e9", "#general", 5, true, {}, []]) {
    assert.throws(() => deckWorkspace(bad), /items\[0\]\.workspace/, JSON.stringify(bad));
  }

  const rem = JSON.parse(
    normalizeWidget({
      type: "reminders",
      title: "Reminders",
      list: "Work",
      canAdd: true,
      items: [{ id: "r1", title: "Send the weekly report", list: "Work", due: "Today - 5:00 PM", overdue: false, priority: "high", done: false, notes: "Q4 figures", direct: { op: "reminder.toggle", ref: { id: "r1" } }, prompt: "Add a reminder" }],
    }),
  );
  assert.equal(rem.canAdd, true);
  assert.equal(rem.list, "Work");
  assert.deepEqual(rem.items[0].direct, { op: "reminder.toggle", ref: { id: "r1" } });
  assert.equal(rem.items[0].priority, "high");
  assert.equal(rem.items[0].overdue, undefined, "false is left out");
  assert.equal(rem.items[0].done, undefined);
  assert.equal(rem.items[0].prompt, "Add a reminder");
  assert.throws(() => normalizeWidget({ type: "reminders", items: Array.from({ length: WIDGET_MAX_REMINDERS + 1 }, (_, i) => ({ id: `r${i}`, title: "t" })) }), /at most 50/);

  const cal = JSON.parse(
    normalizeWidget({
      type: "calendar",
      title: "Today's Schedule",
      date: "Friday, Dec 5",
      events: [
        {
          id: "cal-1",
          title: "Daily Standup",
          start: "09:00",
          end: "09:30",
          calendar: "Work",
          color: "accent",
          status: "accepted",
          now: true,
          countdown: "12m left",
          joinUrl: "https://example.test/join/1",
          attendees: ["Alex Rivera", "+4"],
          prepNote: "DB scan update",
          rsvp: { accept: { op: "calendar.rsvp", ref: { id: "cal-1" }, status: "accepted" }, decline: true },
        },
      ],
    }),
  );
  assert.equal(cal.date, "Friday, Dec 5");
  assert.equal(cal.events[0].status, "accepted");
  assert.equal(cal.events[0].now, true);
  assert.deepEqual(cal.events[0].attendees, ["Alex Rivera", "+4"]);
  assert.deepEqual(cal.events[0].rsvp, { accept: { op: "calendar.rsvp", ref: { id: "cal-1" }, status: "accepted" }, decline: true });
  assert.throws(() => normalizeWidget({ type: "calendar", events: Array.from({ length: WIDGET_MAX_EVENTS + 1 }, (_, i) => ({ id: `c${i}`, title: "t", start: "09:00" })) }), /at most 30/);
  assert.equal(JSON.parse(normalizeWidget({ type: "calendar", events: [{ id: "c", title: "t", start: "09:00", joinUrl: "javascript:alert(1)" }] })).events[0].joinUrl, undefined);
  assert.equal(JSON.parse(normalizeWidget({ type: "calendar", events: [{ id: "c", title: "t", start: "09:00", joinUrl: "http://example.test/join" }] })).events[0].joinUrl, undefined, "an http:// Join link is left out");

  for (const bad of [
    { op: "Shell", account: "acme" },
    { op: "mail.archive", "bad key": "x" },
    { op: "mail.archive", account: "acme", id: { deep: { deeper: { deepest: 1 } } } },
    { op: "a.b.c.d.e" },
    { account: "acme" },
    { op: "mail.archive", account: "x".repeat(200) },
  ]) {
    assert.throws(() => normalizeWidget({ type: "reminders", items: [{ id: "r", title: "t", direct: bad }] }), /direct/, JSON.stringify(bad));
  }
  assert.throws(() => normalizeWidget({ type: "imessage", contact: "K", messages: [], actions: [{ label: "x" }] }), /needs a prompt or a direct action/);
  assert.equal(JSON.parse(normalizeWidget({ type: "email", id: "mail-1", subject: "s", actions: [{ label: "Archive", direct: { op: "mail.archive", account: "acme", id: "7" } }] })).id, "mail-1");
});

test("normalizeWidget refuses bad types, oversized fields and too many of a thing", () => {
  assert.throws(() => normalizeWidget({ type: "github" }), /type must be one of github-pr, github-issue/);
  assert.throws(() => normalizeWidget({ type: "slack-thread", channel: "#c", messages: [] }), /at least one message/);
  assert.throws(() => normalizeWidget({ type: "slack-thread", channel: "#c", messages: [{ name: "a", text: "x".repeat(WIDGET_MAX_TEXT + 1) }] }), /over 16 KB/);
  assert.throws(() => normalizeWidget({ type: "email", subject: "s", body: "x".repeat(WIDGET_MAX_EMAIL_BODY + 1) }), /over 64 KB/);
  assert.throws(() => normalizeWidget({ type: "email", subject: "s", body: "ok", bodyHtml: "x".repeat(WIDGET_MAX_EMAIL_BODY + 1) }), /over 64 KB/);
  const bigEmail = JSON.parse(normalizeWidget({ type: "email", subject: "s", body: "a".repeat(20_000), bodyHtml: "<p>hi</p>", quoted: "q".repeat(20_000) }));
  assert.equal(bigEmail.body.length, 20_000);
  assert.equal(bigEmail.bodyHtml, "<p>hi</p>");
  assert.equal(bigEmail.quoted.length, 20_000);
  assert.throws(() => normalizeWidget({ type: "github-issue", title: "T", messages: Array.from({ length: 51 }, () => ({ author: "a", body: "b" })) }), /at most 50/);
  assert.throws(() => normalizeWidget({ type: "github-pr", repo: "a/b", comments: Array.from({ length: 51 }, () => ({ author: "a", body: "b" })) }), /at most 50/);
  assert.throws(() => normalizeWidget({ type: "github-pr", repo: "a/b", diff: [{ file: "x", patch: "@@ -1 +1 @@\n-a\n+b\n".repeat(134) }] }), /at most 400 lines/);
  assert.throws(() => normalizeWidget({ type: "github-pr", repo: "a/b", inlineComments: Array.from({ length: 51 }, () => ({ file: "x", line: 1, body: "b" })) }), /at most 50/);
  assert.throws(() => normalizeWidget({ type: "github-issue", title: "T", messages: Array.from({ length: 50 }, () => ({ author: "a", body: "x".repeat(WIDGET_MAX_TEXT - 10) })) }), /at most 256 KB/);
  assert.throws(() => normalizeWidget({ type: "imessage", messages: [] }), /contact is required/);
  assert.throws(() => normalizeWidget({ type: "imessage", contact: "K", messages: [], actions: {} }), /actions must be an array/);
  assert.throws(() => normalizeWidget({ type: "email", subject: "s", from: {} }), /from needs a name or an addr/);
  assert.throws(() => normalizeWidget({ type: "email", subject: "s", cc: [{}] }), /cc\[0\] needs a name or an addr/);
  assert.throws(() => normalizeWidget({ type: "github-issue", messages: [] }), /title is required/);
  assert.throws(() => normalizeWidget({ type: "github-pr", repo: "a/b", additions: 1.5 }), /whole number/);
  assert.throws(() => normalizeWidget("nope"), /JSON object/);
  // An unsafe colour or link is dropped, never carried into an attribute.
  const safe = JSON.parse(normalizeWidget({ type: "github-issue", title: "T", url: "javascript:alert(1)", labels: [{ name: "bad", color: "red;background:url(x)" }, { name: "ok", color: "#AbCdEf" }, { name: "tone", color: "ok" }], messages: [] }));
  assert.equal(safe.url, undefined);
  assert.deepEqual(safe.labels.map((l) => l.color), [undefined, "#AbCdEf", "ok"]);

  // Avatar data URIs: raster data:image/* survives; http(s)/svg dropped; slackCachedAvatar resolves cached user ids.
  const px = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const av = JSON.parse(normalizeWidget({ type: "slack-thread", channel: "c", messages: [{ name: "A", avatarData: px, text: "hi" }, { name: "B", avatarUrl: "https://example.test/a.png", text: "no" }, { name: "C", avatarData: "data:image/svg+xml;base64,PHN2Zz4=", text: "no" }] }));
  assert.equal(av.messages[0].avatarData, px);
  assert.equal(av.messages[1].avatarData, undefined);
  assert.equal(av.messages[2].avatarData, undefined);
  const avDir = mkdtempSync(join(tmpdir(), "canvas-slk-av-"));
  try {
    writeFileSync(join(avDir, "avatar-U0123456789.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
    writeFileSync(join(avDir, "avatar-00000000-0000-4000-8000-000000000001.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
    writeFileSync(join(avDir, "avatar-alice_example.com.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(avDir, "avatar-ericboehs.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(avDir, "octocat.webp"), Buffer.from([0x52, 0x49, 0x46, 0x46]));
    symlinkSync(join(avDir, "avatar-ericboehs.png"), join(avDir, "avatar-symlinked.png"));
    symlinkSync(avDir, join(avDir, "linked-dir"));
    writeFileSync(join(avDir, "avatar-big.png"), Buffer.alloc(24 * 1024 + 1));
    assert.equal(slackCachedAvatar("U0123456789", avDir), "data:image/jpeg;base64,/9j/");
    assert.equal(slackCachedAvatar("U0123456789", join(avDir, "linked-dir")), undefined, "a symlinked cache dir is refused");
    assert.equal(slackCachedAvatar("../etc/passwd", avDir), undefined);
    assert.equal(slackCachedAvatar("U9999999999", avDir), undefined);

    assert.equal(teemsCachedAvatar("00000000-0000-4000-8000-000000000001", avDir), "data:image/jpeg;base64,/9j/");
    assert.equal(teemsCachedAvatar("alice@example.com", avDir), "data:image/png;base64,iVBORw==");
    assert.equal(teemsCachedAvatar("..", avDir), undefined);
    assert.equal(teemsCachedAvatar("../secret", avDir), undefined);

    assert.equal(githubCachedAvatar("@EricBoehs", avDir), "data:image/png;base64,iVBORw==");
    assert.equal(githubCachedAvatar("octocat", avDir), "data:image/webp;base64,UklGRg==");
    assert.equal(githubCachedAvatar("big", avDir), undefined, "an avatar over 24 KB is refused");
    assert.equal(githubCachedAvatar("symlinked", avDir), undefined, "symlinks are refused");
    assert.equal(githubCachedAvatar("../etc/passwd", avDir), undefined);

    writeFileSync(join(avDir, "avatar-5555550100.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
    assert.equal(imessageCachedAvatar("+1 (555) 555-0100", { cacheDir: avDir, addressBookRoot: join(avDir, "none") }), "data:image/jpeg;base64,/9j/");
    assert.equal(imessageCachedAvatar("../etc/passwd", { cacheDir: avDir, addressBookRoot: join(avDir, "none") }), undefined);
  } finally {
    rmSync(avDir, { recursive: true, force: true });
  }
});

test("a slack-thread names its channel, keeps each ts, and takes Slack's own reaction shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-slk-ch-"));
  try {
    writeFileSync(join(dir, "channels-acme.json"), JSON.stringify({ "eng-platform": "C0ENG0001", "design": "C0DES0001" }));
    writeFileSync(join(dir, "channels-big.json"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x7b));
    writeFileSync(join(dir, "channels-bad.json"), "{not json");
    mkdirSync(join(dir, "channels-sub.json"));
    symlinkSync(dir, join(dir, "linked"));
    symlinkSync(join(dir, "channels-acme.json"), join(dir, "channels-link.json"));
    const spec = (s) => JSON.parse(normalizeWidget({ type: "slack-thread", messages: [{ name: "Ada Lovelace", text: "hi" }], ...s }, undefined, dir));

    assert.equal(spec({ workspace: "acme", channel: "C0ENG0001" }).channelName, "eng-platform", "an id is looked up in slk's channel cache");
    assert.equal(spec({ workspace: "acme", channel: "C0ENG0001" }).channel, "C0ENG0001", "the id itself is kept for reply.direct");
    assert.equal(spec({ channel: "eng-platform" }).channelName, "eng-platform", "a channel name is shown as it is");
    assert.equal(spec({ channel: "#eng-platform" }).channelName, "eng-platform", "a leading # is dropped");
    assert.equal(spec({ workspace: "acme", channel: "C9NOCACHE" }).channelName, "C9NOCACHE", "an id with no cached name falls back to the id");
    assert.equal(spec({ workspace: "acme", channel: "D0DM00001" }).channelName, "Direct message", "a DM id with no name says so");
    assert.equal(spec({ workspace: "acme", channel: "D0DM00001", channelName: "Ada Lovelace" }).channelName, "Ada Lovelace", "a given name wins over the fallback");
    assert.equal(spec({ workspace: "../../etc", channel: "C0ENG0001" }).channelName, "C0ENG0001", "a workspace that is not a plain name reads no cache");
    assert.equal(spec({ workspace: "big", channel: "C0ENG0001" }).channelName, "C0ENG0001", "a cache file over 2 MB is ignored");
    assert.equal(spec({ workspace: "bad", channel: "C0ENG0001" }).channelName, "C0ENG0001", "an unreadable cache file is ignored");
    assert.equal(spec({ workspace: "sub", channel: "C0ENG0001" }).channelName, "C0ENG0001", "a cache path that is not a regular file is never opened");
    assert.equal(spec({ channel: "C0ENG0001", channelName: "eng-platform" }).channelName, "eng-platform", "a given name wins without reading the cache");
    assert.equal(spec({ workspace: "acme", channel: "C0ENG0001", reply: { direct: { op: "slack.reply", workspace: "acme", channel: "C0ENG0001", thread: "1796655182.924959" } } }).channelName, "eng-platform", "a reply direct on the card's own channel and workspace is fine");
    assert.equal(slackCachedChannelName("C0ENG0001", "link", dir), undefined, "a symlinked cache file is refused");
    assert.equal(slackCachedChannelName("C0ENG0001", "acme", join(dir, "nope")), undefined, "a missing cache folder is ignored");
    assert.equal(slackCachedChannelName("C0ENG0001", "acme", join(dir, "linked")), undefined, "a symlinked cache folder is refused");
    assert.equal(slackCachedChannelName("C0ENG0001", "ACME", dir), undefined, "a workspace that is not a plain name reads nothing");
    assert.equal(slackCachedChannelName("not-an-id", "acme", dir), undefined);

    writeFileSync(join(dir, "users-acme.json"), JSON.stringify({ U0ADA0001: "Ada Lovelace", U0SAM0001: "Sam Doe", U0SAM0002: "Sam Doe", "not-a-user-id": "Grace Hopper" }));
    mkdirSync(join(dir, "images"));
    writeFileSync(join(dir, "images", "avatar-U0ADA0001.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.equal(slackCachedUserId("Ada Lovelace", "acme", dir), "U0ADA0001", "a name maps to its one user id");
    assert.equal(slackCachedUserId(" Ada Lovelace ", "acme", dir), "U0ADA0001", "surrounding spaces are ignored");
    assert.equal(slackCachedUserId("Sam Doe", "acme", dir), undefined, "a name two users share picks neither");
    assert.equal(slackCachedUserId("Grace Hopper", "acme", dir), undefined, "a key that is not a user id is never returned");
    assert.equal(slackCachedUserId("Ada Lovelace", "../acme", dir), undefined, "a workspace that is not a plain name reads nothing");
    const face = (s) => spec({ channel: "C0ENG0001", ...s }).messages[0].avatarData;
    assert.match(face({ workspace: "acme" }) ?? "", /^data:image\/png;base64,/, "a message with only a name gets its cached avatar");
    assert.match(face({ workspace: "acme", reply: { direct: { op: "slack.reply", workspace: "acme", channel: "C0ENG0001", thread: "1796655182.924959" } } }) ?? "", /^data:image\/png;base64,/, "the card's own workspace names the users cache");
    assert.equal(face({ workspace: "acme", messages: [{ name: "Sam Doe", text: "hi" }] }), undefined, "an ambiguous name gets no avatar");
    assert.equal(face({}), undefined, "no workspace, no lookup");

    const users = spec({ channel: "eng-platform", users: { U0ADA0001: "Ada Lovelace", "not-a-user-id": "X", U0ADA0002: "a".repeat(100) } }).users;
    assert.deepEqual(Object.keys(users), ["U0ADA0001", "U0ADA0002"], "an id that is not a Slack user id is left out");
    assert.equal(users.U0ADA0002.length, 80, "a user's name is one line of at most 80");
    assert.equal(spec({ channel: "c", users: { "not-a-user-id": 5 } }).users, undefined, "an id that is not a Slack id is dropped before its name is read");
    assert.throws(() => spec({ channel: "c", users: { U0ADA0002: 5 } }), /users\.U0ADA0002 must be a string/);

    const ts = spec({ channel: "c", messages: [{ name: "Ada Lovelace", ts: "1796655182.924959", at: "2026-12-07T08:53:02", text: "hi" }] }).messages[0];
    assert.equal(ts.ts, "1796655182.924959", "a message keeps its own ts");
    assert.equal(ts.at, "2026-12-07T08:53:02", "and the time it came with");

    const rx = spec({
      channel: "c",
      messages: [{ name: "Ada Lovelace", text: "hi", reactions: [{ name: "+1", count: 2 }, { name: "+1::skin-tone-3", count: 1 }, { name: "+1", count: "3", on: true }, { name: "white_check_mark", count: 1 }, { name: "party_parrot", count: 1 }, { name: "eyes", count: 1 }] }],
    }).messages[0].reactions;
    assert.deepEqual(rx[0], { e: "\u{1F44D}", n: 6, on: true }, "a skin tone merges into its base name and the counts sum");
    assert.deepEqual(rx[1], { e: "\u2705", n: 1, on: false }, "a Slack name becomes its emoji");
    assert.deepEqual(rx[2], { e: ":party_parrot:", n: 1, on: false }, "a name with no emoji shows as :name:");
    assert.deepEqual(rx[3], { e: "\u{1F440}", n: 1, on: false });
    assert.equal(rx.length, 4, "the merged names are one reaction each");
    assert.deepEqual(spec({ channel: "c", messages: [{ name: "A", text: "hi", reactions: [{ e: "\u{1F44D}", n: 2 }] }] }).messages[0].reactions[0], { e: "\u{1F44D}", n: 2, on: false }, "the emoji shape is unchanged");

    const colon = spec({ channel: "c", messages: [{ name: "A", text: "hi", reactions: [{ name: ":+1::skin-tone-2:", count: 1 }, { name: ":+1:", count: 1 }] }] }).messages[0].reactions;
    assert.deepEqual(colon, [{ e: "\u{1F44D}", n: 2, on: false }], "the colon-wrapped skin-tone form merges into its base");

    const many = [{ name: "+1", count: 1 }, ...Array.from({ length: 9 }, (_, k) => ({ name: `custom_${k}`, count: 1 })), { name: "+1::skin-tone-5", count: 2 }];
    const merged = spec({ channel: "c", messages: [{ name: "A", text: "hi", reactions: many }] }).messages[0].reactions;
    assert.equal(merged.length, 10, "more reactions than the cap are trimmed, never refused");
    assert.deepEqual(merged[0], { e: "\u{1F44D}", n: 3, on: false }, "the merge happens before the trim");

    const github = JSON.parse(normalizeWidget({ type: "github-issue", repo: "a/b", number: 7, title: "t", messages: [{ id: "m0", author: "a", body: "b", reactions: [{ e: "\u{1F44D}", n: 1 }, { e: "\u{1F44D}", n: 2 }] }] })).messages[0].reactions;
    assert.equal(github.length, 2, "only a slack card merges duplicate reactions");

    const huge = Array.from({ length: 201 }, () => ({ name: "+1", count: 1 }));
    assert.throws(() => spec({ channel: "c", messages: [{ name: "A", text: "hi", reactions: huge }] }), /reactions takes at most 200/, "a slack reaction list is refused whole before the loop");
    const full = Array.from({ length: 200 }, (_, k) => ({ name: k % 2 ? "+1" : "eyes", count: 1 }));
    const mergedFull = spec({ channel: "c", messages: [{ name: "A", text: "hi", reactions: full }] }).messages[0].reactions;
    assert.deepEqual(mergedFull, [{ e: "\u{1F440}", n: 100, on: false }, { e: "\u{1F44D}", n: 100, on: false }], "200 rows merge in one pass, in first-seen order");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("imessageCachedAvatar reads a Contacts SQLite DB in a weird path and writes an atomic 0600 JPEG", { skip: !(() => { try { execFileSync("python3", ["-c", "import sqlite3"], { stdio: "ignore" }); execFileSync("sips", ["-h"], { stdio: "ignore" }); return true; } catch { return false; } })() }, () => {
  const { root } = tempRoot();
  // A path with a space, "#" and "?" only works if the SQLite URI is quoted.
  const addressBookRoot = join(root, "Address Book #1?");
  mkdirSync(addressBookRoot, { recursive: true });
  const db = join(addressBookRoot, "AddressBook-v22.abcddb");
  const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==", "base64");
  try {
    execFileSync("python3", ["-c", `
import sqlite3, sys
db, jpeg = sys.argv[1], bytes.fromhex(sys.argv[2])
con = sqlite3.connect(db)
con.executescript("""
CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZTHUMBNAILIMAGEDATA BLOB);
CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT);
CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS TEXT);
""")
con.execute("INSERT INTO ZABCDRECORD VALUES (1, 'Casey', 'Example', ?)", (jpeg,))
con.execute("INSERT INTO ZABCDPHONENUMBER VALUES (1, '+1 (555) 555-0100')")
con.commit()
con.close()
`, db, jpeg.toString("hex")]);
    const cacheDir = join(root, "avatar-cache");
    const uri = imessageCachedAvatar("+1 (555) 555-0100", { cacheDir, addressBookRoot });
    assert.match(uri, /^data:image\/jpeg;base64,/);
    const out = join(cacheDir, "avatar-5555550100.jpg");
    assert.equal(statSync(out).mode & 0o777, 0o600, "the cached JPEG is private");
    assert.equal(readdirSync(cacheDir).some((n) => n.startsWith(".tmp-")), false, "no temp file is left behind");
    assert.equal(imessageCachedAvatar("+1 (555) 555-0199", { cacheDir, addressBookRoot }), undefined, "an unknown handle finds no match");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("normalizeWidget takes a Teams group, 1:1 or meeting chat without a team", () => {
  const group = JSON.parse(normalizeWidget({ type: "teams-thread", chatType: "group", channel: "Release crew", chat: "19:abc123@thread.v2", messages: [{ name: "Jordan Lee", text: "Shipped" }] }));
  assert.equal(group.chatType, "group");
  assert.equal(group.channel, "Release crew");
  assert.equal(group.chat, "19:abc123@thread.v2");
  assert.equal(group.team, undefined, "a chat has no team");
  assert.equal(group.subject, undefined);

  const inferred = 'teams-thread with no team and no chatType must say its kind';
  assert.throws(() => normalizeWidget({ type: "teams-thread", channel: "Release crew", messages: [{ name: "Jordan Lee", text: "Shipped" }] }), /chatType is required/, inferred);

  const dm = JSON.parse(normalizeWidget({ type: "teams-thread", chatType: "oneOnOne", channel: "Jordan Lee", subject: "Rollout", messages: [{ name: "Jordan Lee", text: "Hi" }] }));
  assert.equal(dm.subject, "Rollout", "a chat may still carry a subject");

  const post = JSON.parse(normalizeWidget({ type: "teams-thread", team: "Platform", channel: "General", subject: "Q4", messages: [{ name: "Jordan Lee", text: "Hi" }] }));
  assert.equal(post.chatType, "channel");
  assert.equal(post.team, "Platform");

  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "channel", channel: "General", subject: "Q4", messages: [{ name: "A", text: "x" }] }), /team/);
  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "channel", team: "Platform", channel: "General", messages: [{ name: "A", text: "x" }] }), /subject/);
  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "dm", channel: "x", messages: [{ name: "A", text: "x" }] }), /chatType must be one of/);
  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "group", channel: "x", chat: "not-a-chat", messages: [{ name: "A", text: "x" }] }), /chat must be a Teams chat id/);
  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "group", channel: "x", chat: '19:abc"@thread.v2', messages: [{ name: "A", text: "x" }] }), /chat must be a Teams chat id/, "a quote is not a chat id");
  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "group", channel: "x", chat: `19:${"a".repeat(181)}`, messages: [{ name: "A", text: "x" }] }), /chat must be a Teams chat id/, "nor is one over 180 characters");
  assert.equal(JSON.parse(normalizeWidget({ type: "teams-thread", chatType: "group", channel: "x", chat: `19:${"a".repeat(180)}`, messages: [{ name: "A", text: "x" }] })).chat, `19:${"a".repeat(180)}`, "180 characters still fit");
  assert.throws(() => normalizeWidget({ type: "teams-thread", chatType: "group", messages: [{ name: "A", text: "x" }] }), /channel/);
});
