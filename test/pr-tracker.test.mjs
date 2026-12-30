import assert from "node:assert/strict";
import test from "node:test";

import prTracker, { boundedDiff, checksText, trackerFor, widgetFor } from "../extensions/pr-tracker/index.ts";

const pr = (o = {}) => ({ id: 'fake-pr', headRefOid: 'abcd', number: 4, title: "A card", url: "https://github.com/o/r/pull/4", state: "OPEN", isDraft: false, reviewDecision: null, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", statusCheckRollup: [], ...o });
const run = (conclusion, status = "COMPLETED") => ({ status, conclusion });

test("checksText counts check runs and status contexts, skipping neutral ones", () => {
  assert.deepEqual(checksText([]), { text: "", failed: false });
  assert.deepEqual(checksText([run("SUCCESS"), run("SUCCESS"), run("SKIPPED")]), { text: "2/2 checks passed", failed: false });
  assert.deepEqual(checksText([run("SUCCESS"), run("", "IN_PROGRESS")]), { text: "1 of 2 checks running", failed: false });
  assert.deepEqual(checksText([run("SUCCESS"), run("FAILURE"), run("", "QUEUED")]), { text: "1 of 3 checks failed", failed: true });
  assert.deepEqual(checksText([{ state: "SUCCESS" }, { state: "PENDING" }]), { text: "1 of 2 checks running", failed: false });
});

test("trackerFor picks a state canvas colors and a note that says why", () => {
  assert.deepEqual(trackerFor(pr({ statusCheckRollup: [run("SUCCESS")], reviewDecision: "APPROVED" })), {
    title: "A card", id: "4", state: "approved", note: "1/1 checks passed · approved · ready to merge", href: "https://github.com/o/r/pull/4",
  });
  assert.equal(trackerFor(pr({ statusCheckRollup: [run("FAILURE")] })).state, "failed");
  assert.equal(trackerFor(pr({ reviewDecision: "REVIEW_REQUIRED" })).state, "review");
  assert.equal(trackerFor(pr({ reviewRequests: [{login:'Elm'}] })).state, 'review');
  assert.equal(trackerFor(pr()).state, "open");
  assert.equal(trackerFor(pr({ reviewDecision: "APPROVED", statusCheckRollup: [run("FAILURE")] })).state, "failed");
  assert.equal(trackerFor(pr({ isDraft: true, statusCheckRollup: [run("FAILURE")] })).state, "draft");
  const merged = trackerFor(pr({ state: "MERGED", statusCheckRollup: [run("SUCCESS")], reviewDecision: "APPROVED" }));
  assert.equal(merged.state, "merged");
  assert.equal(merged.note, undefined);
  assert.equal(trackerFor(pr({ state: "CLOSED" })).state, "closed");
  assert.equal(trackerFor(pr({ mergeStateStatus: "DIRTY" })).note, "merge conflicts");
});

function projectNode(query, node) {
  const tokens = query.split('... on PullRequest')[1].replace(/\([^)]*\)/g, '').match(/\w+|[{}]/g);
  function selection() {
    tokens.shift();
    const fields = {};
    while (tokens[0] !== '}') {
      const name = tokens.shift();
      fields[name] = tokens[0] === '{' ? selection() : value => value;
    }
    tokens.shift();
    const pick = value => Array.isArray(value) ? value.map(pick) : value && Object.fromEntries(
      Object.keys(fields).map(name => [name, fields[name](value[name])])
    );
    return pick;
  }
  return selection()(node);
}

test('fake GraphQL selection omits unrequested permission and nested fields', () => {
  assert.deepEqual(projectNode('... on PullRequest { repository { name } }', {repository:{name:'garden',autoMergeAllowed:true}}), {repository:{name:'garden'}});
});

/** A fake pi: records handlers and canvas:put emits; exec answers from `world`. */
function fakePi(world) {
  const on = {};
  const puts = [];
  const pi = {
    on: (name, fn) => (on[name] = fn),
    registerCommand: (_, command) => on.command = command.handler,
    events: { emit(name, p) {
      if (name !== 'canvas:put') return;
      if (!p.params.stale || world.saved || puts.length) puts.push(p.params);
      p.reply?.(null, {});
    } },
    exec: async (cmd, args) => {
      if (cmd === 'gh') (world.calls ??= []).push(args);
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
        world.query = args;
        const node = projectNode(args.find(a=>a.startsWith('query=')),world.node ?? {headRefOid:world.pr.headRefOid});
        return { code: 0, stdout: JSON.stringify({ data: { node } }) };
      }
      if (cmd === "gh" && args[1] === "diff") {
        world.diffs = (world.diffs || 0) + 1;
        world.diffURL = args[2];
        return { code: world.diffFail ? 1 : 0, stdout: world.patch ?? '' };
      }
      if (cmd === "env") return world.branch ? { code: 0, stdout: `${world.branch}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "" };
      if (cmd === 'gh' && args[1] === 'view') {
        if (!world.pr || world.error) return {code:1, stderr:world.error || 'no pull requests found'};
        if (args.at(-1) === 'url') return {code:0, stdout:JSON.stringify({url:world.pr.url})};
        if (args[2] !== world.pr.url) throw Error('wrong repository');
        if (args.at(-1) === 'headRefOid') return {code:0, stdout:JSON.stringify({headRefOid:world.after ?? world.pr.headRefOid})};
        const selected = args.at(-1).split(',').map(name => [name, world.pr[name]]);
        return {code:0,stdout:JSON.stringify(Object.fromEntries(selected))};
      }
      throw new Error(cmd);
    },
  };
  prTracker(pi);
  return { on, puts };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test("posts the card, skips unchanged ones, replaces on change and removes when the PR goes away", async () => {
  const world = { branch: "feat/x", pr: pr() };
  const { on, puts } = fakePi(world);
  const ctx = { cwd: "/tmp" };
  on.session_start({}, ctx);
  await settle();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].id, "github-pr");
  assert.equal(puts[0].kind, "widget");
  assert.equal(puts[0].thread, true);
  assert.equal(puts[0].title, "GitHub · o/r #4");
  assert.equal(JSON.parse(puts[0].body).state, "open");

  on.agent_settled({}, ctx);
  await settle();
  assert.equal(puts.length, 1, "unchanged card not reposted");

  world.pr = pr({ state: "MERGED" });
  on.agent_settled({}, ctx);
  await settle();
  assert.equal(JSON.parse(puts[1].body).state, "merged");

  world.branch = "main";
  world.pr = undefined;
  on.agent_settled({}, ctx);
  await settle();
  assert.deepEqual(puts[2], { kind: "widget", id: "github-pr", remove: true });

  on.agent_settled({}, ctx);
  await settle();
  assert.equal(puts.length, 3, "nothing to remove twice");
  on.session_shutdown({}, ctx);
});

for (const when of ['graphql','diff']) test(`fake push during ${when} never publishes a mixed head`, async () => {
  const world = {branch:'topic', pr:pr({url:'https://code.example.test/o/r/pull/4'}),patch};
  if (when === 'diff') world.after = 'ffff'; else world.node = {headRefOid:'ffff'};
  const {on,puts} = fakePi(world);
  const ctx = {cwd:'/tmp'};
  on.session_start({},ctx);
  await settle();
  assert.equal(puts.filter(p=>p.body).length,0);
  world.after = world.node = undefined;
  on.agent_settled({},ctx);
  await settle();
  assert.equal(world.diffURL,world.pr.url);
  assert.equal(world.query[3],'code.example.test');
  assert.equal(puts.at(-1).identity,'code.example.test/o/r#4');
  assert.equal(world.diffs,when === 'diff' ? 2 : 1);
  on.session_shutdown({},ctx);
});

test('fake failures retry on minute ticks 1, 3 and 8 then return to normal', async t => {
  t.mock.timers.enable({apis:['Date'], now:1000});
  let poll;
  t.mock.method(globalThis,'setInterval',fn=>{poll=fn;return {unref(){}};});
  const world = {branch:'topic',pr:pr(),patch,error:'rate limit'};
  const {on,puts} = fakePi(world);
  const ctx = {cwd:'/tmp'};
  on.session_start({},ctx);
  await settle();
  const attempts = [];
  for (let minute=1; minute<=8; minute++) {
    if (minute===8) world.error = null;
    const before = world.calls.length;
    on.agent_settled({},ctx);
    await settle();
    assert.equal(world.calls.length,before);
    t.mock.timers.tick(60000);
    poll();
    await settle();
    if (world.calls.length>before) attempts.push(minute);
  }
  assert.deepEqual(attempts,[1,3,8]);
  assert.equal(JSON.parse(puts.at(-1).body).revision,'abcd');
  on.session_shutdown({},ctx);
});

test('fake outage preserves a PR and retries a failed diff', async () => {
  const world = {branch:'topic',pr:pr(),patch};
  const {on,puts} = fakePi(world);
  const ctx = {cwd:'/tmp'};
  on.session_start({},ctx);
  await settle();
  world.error = 'rate limit';
  on.agent_settled({},ctx);
  await settle();
  assert.ok(puts[1].stale);
  assert.equal(puts[1].remove,undefined);
  world.error = null;
  world.pr.headRefOid = 'fffa';
  world.diffFail = true;
  ctx.ui = {notify(){}};
  await on.command('',ctx);
  await settle();
  assert.ok(puts[2].stale);
  world.diffFail = false;
  await on.command('',ctx);
  await settle();
  assert.equal(world.diffs,3);
  assert.equal(JSON.parse(puts[3].body).revision,'fffa');
  on.session_shutdown({},ctx);
});

test('fake saved card is stale before discovery and cleared by the first good read', async () => {
  const world={saved:true,branch:'topic',pr:pr()};
  const {on,puts}=fakePi(world);
  on.session_start({}, {cwd:'/tmp'});
  assert.equal(puts[0]?.stale,true);
  assert.equal(world.calls,undefined);
  await settle();
  assert.equal(JSON.parse(puts[1].body).stale,undefined);
  on.session_shutdown({},{});
});

test('fake green card becomes stale on a racing head', async () => {
  const world = {branch:'topic',pr:pr({statusCheckRollup:[run('SUCCESS')]})};
  const {on,puts} = fakePi(world);
  const ctx = {cwd:'/tmp'};
  on.session_start({},ctx);
  await settle();
  assert.equal(JSON.parse(puts[0].body).mergeable,true);
  world.node = {headRefOid:'new'};
  on.agent_settled({},ctx);
  await settle();
  assert.ok(puts.at(-1).stale);
  on.session_shutdown({},ctx);
});

test('fake overlapping settles want one more discovery', async () => {
  const world = {branch:'topic'};
  const {on} = fakePi(world);
  const ctx = {cwd:'/tmp'};
  on.session_start({},ctx);
  for(let i=0;i<6;i++) on.agent_settled({},ctx);
  await settle();
  assert.equal(world.calls.length,2);
  on.session_shutdown({},ctx);
});

test('fake idle, active, running and terminal gh budgets', async t => {
  t.mock.timers.enable({apis:['Date'],now:1000});
  let poll;
  t.mock.method(globalThis,'setInterval',fn=>{poll=fn;return {unref(){}};});
  const world = {branch:'topic',pr:pr()};
  const {on} = fakePi(world);
  const ctx = {cwd:'/tmp'};
  on.session_start({},ctx);
  await settle();
  const minutes = async n => {while(n--){ t.mock.timers.tick(60000); poll(); await settle(); }};
  await minutes(5);
  assert.equal(world.calls.length,8);
  on.agent_settled({},ctx);
  await settle();
  await minutes(11);
  assert.equal(world.calls.length,41);
  world.pr.statusCheckRollup = [run('', 'IN_PROGRESS')];
  await minutes(5);
  assert.equal(world.calls.length,47);
  world.pr.state = 'CLOSED';
  await minutes(6);
  assert.equal(world.calls.length,50);
  on.session_shutdown({},ctx);
});

const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n";
test("fake gh loads the diff once per head, not for a check change", async () => {
  const world = { branch: "topic", pr: pr({ headRefOid: "abc", changedFiles: 1 }), patch };
  const { on, puts } = fakePi(world);
  const ctx = { cwd: "/tmp" };
  on.session_start({}, ctx);
  await settle();
  world.pr.statusCheckRollup = [{ context: "lint", state: "SUCCESS" }];
  on.agent_settled({}, ctx);
  await settle();
  assert.equal(world.diffs, 1);
  assert.equal(JSON.parse(puts[1].body).diff[0].file, "a");
  assert.equal(JSON.parse(puts[1].body).mergeable, true);
  world.pr.headRefOid = "def";
  on.agent_settled({}, ctx);
  await settle();
  assert.equal(world.diffs, 2);
  assert.equal(puts.filter(p=>p.body).length, 3);
  assert.ok(puts[2].stale);
  assert.equal(JSON.parse(puts[3].body).revision, 'def');
  on.session_shutdown({}, ctx);
});

test('fake GraphQL adds commits, auto-merge permission and 30 latest threads in reverse order', async () => {
  const world = { branch:'topic', pr:pr({id:'fake-pr',headRefOid:'abc',reviewRequests:[{login:'Rosa'}],autoMergeRequest:{enabled:true}}), patch,
    node:{headRefOid:'abc',commits:{totalCount:6},repository:{autoMergeAllowed:true},reviewThreads:{nodes:Array.from({length:30},(_,line)=>({line,path:'fake.rb',isResolved:!!line,comments:{nodes:[{author:{login:'Elm'},body:'nice',databaseId:line+10}]}}))}} };
  const {on,puts}=fakePi(world);
  on.session_start({}, {cwd:'/tmp'});
  await settle();
  assert.match(world.query.join(' '), /reviewThreads\(last:30\)/);
  assert.equal(world.query.at(-1),'id=fake-pr');
  const spec=JSON.parse(puts[0].body);
  assert.deepEqual([spec.decision,spec.requested,spec.commits,spec.autoMerge,spec.autoAllowed],['REVIEW_REQUIRED','Rosa',6,true,true]);
  assert.equal(spec.threads.length,30);
  assert.equal(spec.threads[0].line,29);
  assert.equal(spec.threads.at(-1).resolved,false);
  on.session_shutdown({},{});
});

for (const [mergeable,mergeStateStatus,reviewDecision] of [['UNKNOWN','CLEAN',null],['MERGEABLE','BLOCKED',null],['CONFLICTING','DIRTY',null],['MERGEABLE','CLEAN','CHANGES_REQUESTED']]) test(`fake ${mergeable} ${mergeStateStatus} ${reviewDecision} never ready`,()=>{
  const spec=widgetFor(pr({mergeable,mergeStateStatus,reviewDecision,statusCheckRollup:[run('SUCCESS')]}),'garden/planner',[]);
  assert.equal(spec.mergeable,false);
  assert.equal(spec.conflicts,mergeable==='CONFLICTING');
});

test("fake diff stops at whole-file boundaries for line, byte and file limits", () => {
  assert.equal(boundedDiff(patch.repeat(30)).length, 20);
  assert.equal(boundedDiff(patch + patch + "+x\n".repeat(400)).length, 1);
  assert.equal(boundedDiff(patch + patch + "x".repeat(17000)).length, 1);
});

test("fake PR carries metadata, limits comments and never hides a late failure behind passing checks", () => {
  const widget = widgetFor(pr({ author: { login: "fern" }, headRefName: "one", baseRefName: "two", body: "hello", additions: 9, deletions: 2,
    comments: Array(51).fill({ author: { login: "elm" }, body: "thanks" }),
    statusCheckRollup: [...Array(30).fill(run("SUCCESS")), { name: "lint", ...run("FAILURE") }] }), "o/r", []);
  assert.deepEqual([widget.author, widget.head, widget.base, widget.body, widget.additions, widget.deletions], ["fern", "one", "two", "hello", 9, 2]);
  assert.equal(widget.comments.length, 50);
  assert.equal(widget.comments[0].author, "elm");
  assert.equal(widget.checks.length, 30);
  assert.deepEqual(widget.checks[0], { name: "lint", status: "bad", detail: "FAILURE" });
  assert.equal(widget.mergeable, false);
});
