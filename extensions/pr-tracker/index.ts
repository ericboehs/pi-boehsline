import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { outcome, watch } from './watch.ts';
import { piGit } from "../../lib/safe-git.ts";

const SECTION_ID = "github-pr";
const POLL_MS = 60_000;
const budget = Symbol.for('pi-boehsline.pr-watch-events');
const eventLooks = (globalThis as typeof globalThis & { [budget]?: Map<string,number[]> })[budget] ??= new Map<string,number[]>();
const GH_TIMEOUT_MS = 15_000;
const GIT_TIMEOUT_MS = 3_000;
const FIELDS = "number,title,url,state,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup,author,headRefName,baseRefName,headRefOid,additions,deletions,body,comments,changedFiles,id,createdAt,mergeable,reviews,reviewRequests,autoMergeRequest";

const EXTRA = `query($id:ID!) { viewer { login } node(id:$id) { ... on PullRequest {
  headRefOid lastEditedAt commits { totalCount } repository { autoMergeAllowed isPrivate }
  comments(last:100) { totalCount nodes { id databaseId authorAssociation author { __typename } } }
  reviews(last:100) { totalCount nodes { id databaseId authorAssociation } }
  reviewThreads(last:30) { totalCount nodes { isResolved path line originalLine comments(last:1) {
    nodes { id databaseId authorAssociation author { login __typename } body createdAt }
  } } }
} } }`;

export type Reply = { id?: string; authorAssociation?: string; author?: { login: string; __typename?: string }; createdAt?: string; body: string; databaseId?: number };
type Extra = {
  headRefOid: string; lastEditedAt?: string; commits?: { totalCount: number };
  repository?: { autoMergeAllowed?: boolean; isPrivate?: boolean };
  comments?: { totalCount: number; nodes?: Reply[] }; reviews?: { totalCount: number; nodes?: Reply[] };
  reviewThreads?: { totalCount: number; nodes: { isResolved: boolean; path: string; line?: number; originalLine?: number; comments: { nodes: Reply[] } }[] };
};

export type Check = { id?: string; completedAt?: string; createdAt?: string; targetUrl?: string; detailsUrl?: string; name?: string; context?: string; description?: string; status?: string; conclusion?: string; state?: string };
export type Pr = {
  viewer?: string;
  number: number;
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  author?: { login: string };
  body?: string;
  id?: string;
  createdAt?: string;
  comments?: Reply[];
  mergeable?: string;
  reviews?: (Reply & { state: string; submittedAt?: string; commit?: { oid: string } })[];
  reviewRequests?: { login?: string; name?: string }[];
  autoMergeRequest?: unknown;
  extra?: Extra;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED" | string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  mergeStateStatus?: string | null;
  statusCheckRollup?: Check[] | null;
};
export type Tracker = { title: string; id: string; state: string; note?: string; href: string };

/** "8/8 checks passed", "1 of 8 checks failed", "3 of 8 checks running", or "" with no checks. */
export function checksText(checks: Check[] | null | undefined): { text: string; failed: boolean } {
  const list = (checks || []).map(outcome).filter((o) => o !== "skip");
  if (!list.length) return { text: "", failed: false };
  const n = (o: string) => list.filter((x) => x === o).length;
  if (n("fail")) return { text: `${n("fail")} of ${list.length} checks failed`, failed: true };
  if (n("pending")) return { text: `${n("pending")} of ${list.length} checks running`, failed: false };
  return { text: `${list.length}/${list.length} checks passed`, failed: false };
}

function reviewFor(pr: Pr) {
  const requested = pr.reviewRequests?.map(r => r.login || r.name).filter(Boolean).join(", ").slice(0, 120);
  return { requested, decision: pr.reviewDecision || (requested ? "REVIEW_REQUIRED" : undefined) };
}

const REVIEW: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" };
const MERGE: Record<string, string> = { CLEAN: "ready to merge", DIRTY: "merge conflicts", BEHIND: "behind base", BLOCKED: "blocked by rules", UNSTABLE: "mergeable, checks unstable" };

/** The tracker card for a PR: a state word canvas colors, and a note that says why. */
export function trackerFor(pr: Pr, decision = reviewFor(pr).decision): Tracker {
  const checks = checksText(pr.statusCheckRollup);
  let state: string;
  if (pr.state === "MERGED") state = "merged";
  else if (pr.state === "CLOSED") state = "closed";
  else if (pr.isDraft) state = "draft";
  else if (checks.failed) state = "failed";
  else if (decision === "REVIEW_REQUIRED" || decision === "CHANGES_REQUESTED") state = "review";
  else if (decision === "APPROVED") state = "approved";
  else state = "open";
  const open = pr.state === "OPEN";
  const note = [
    open ? checks.text : "",
    open && decision ? REVIEW[decision] || "" : "",
    open && !pr.isDraft && pr.mergeStateStatus ? MERGE[pr.mergeStateStatus] || "" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return { title: pr.title, id: String(pr.number), state, ...(note ? { note } : {}), href: pr.url };
}

type Patch = { file: string; patch: string };

export function boundedDiff(raw: string): Patch[] {
  const files: Patch[] = [];
  let lines = 0;
  let bytes = 0;
  for (const part of raw.replace(/\r\n?/g, "\n").split(/^diff --git /m).slice(1)) {
    const file = part.match(/^a\/.+? b\/(.+)$/m)?.[1];
    const patch = `diff --git ${part.replace(/\n$/, "")}`;
    if (!file || file.length > 300 || !file.trim() || Buffer.byteLength(patch) > 16384) break;
    lines += patch.split("\n").length;
    bytes += Buffer.byteLength(JSON.stringify({ file, patch }));
    if (lines > 400 || files.length >= 20 || bytes > 96 * 1024) break;
    files.push({ file, patch });
  }
  return files;
}

function clipped(text = "") {
  return Buffer.from(text.slice(0, 16384)).subarray(0, 16380).toString();
}

export function widgetFor(pr: Pr, repo: string, diff: Patch[]) {
  const checks = (pr.statusCheckRollup ?? []).filter(c => outcome(c) !== "skip").map(c => ({
    name: (c.name || c.context || "Check").trim().slice(0, 140) || "Check",
    status: ({ fail: "bad", pending: "warn", pass: "ok", skip: "warn" })[outcome(c)],
    detail: (c.description || c.conclusion || c.state || c.status || "pending").slice(0, 160),
  }));
  const comments = (pr.comments ?? []).slice(-50).map(c => ({ author: c.author?.login || "unknown", at: c.createdAt, body: clipped(c.body) }));
  const reviews = (pr.reviews ?? []).slice(-30).reverse().map(r => ({ author: r.author?.login || "unknown", state: r.state, revision: r.commit?.oid, at: r.submittedAt, body: clipped(r.body) }));
  const threads = (pr.extra?.reviewThreads?.nodes ?? []).slice(-30).reverse().flatMap(t => {
    const c = t.comments.nodes.at(-1);
    return c ? [{ author: c.author?.login || "unknown", file: t.path, line: t.line ?? t.originalLine, resolved: t.isResolved, body: clipped(c.body), at: c.createdAt, commentId: c.databaseId }] : [];
  });
  const { requested, decision } = reviewFor(pr);
  const tracker = trackerFor(pr, decision);
  const conflicts = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
  const widget = {
    type: "github-pr", repo, number: pr.number, url: pr.url, title: pr.title.slice(0, 300),
    state: pr.state === "OPEN" && pr.isDraft ? "draft" : pr.state.toLowerCase(),
    statusText: tracker.note, conflicts, decision, requested, reviews, threads, revision: pr.headRefOid,
    checkCount: pr.statusCheckRollup?.length == null ? undefined : checks.length,
    failedCount: checks.filter(c => c.status === "bad").length,
    runningCount: checks.filter(c => c.status === "warn").length,
    threadCount: pr.extra?.reviewThreads?.totalCount,
    reviewCount: pr.reviews && (pr.extra?.reviews?.totalCount ?? pr.reviews.length),
    commentCount: pr.comments && (pr.extra?.comments?.totalCount ?? pr.comments.length),
    mergeStatus: pr.mergeStateStatus, running: checks.some(c => c.status === "warn"),
    createdAt: pr.createdAt, edited: Boolean(pr.extra?.lastEditedAt), commits: pr.extra?.commits?.totalCount,
    autoAllowed: pr.extra?.repository?.autoMergeAllowed === true, autoMerge: Boolean(pr.autoMergeRequest),
    mergeable: pr.state === "OPEN" && pr.mergeable === "MERGEABLE" && pr.mergeStateStatus === "CLEAN" && !pr.isDraft && (!decision || decision === "APPROVED") && checks.length > 0 && checks.every(c => c.status === "ok"),
    author: pr.author?.login, head: pr.headRefName, base: pr.baseRefName,
    additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changedFiles ?? diff.length,
    body: clipped(pr.body), comments, diff, checks: checks.sort((a, b) => Number(b.status === "bad") - Number(a.status === "bad")).slice(0, 30),
  };
  while (Buffer.byteLength(JSON.stringify(widget)) > 230 * 1024) {
    if (comments.length) comments.shift();
    else if (reviews.length) reviews.pop();
    else if (threads.length) threads.pop();
    else if (widget.diff.length) widget.diff = widget.diff.slice(0, -1);
    else break;
  }
  return widget;
}

export default function prTracker(pi: ExtensionAPI) {
  let cached: { head: string; diff: Patch[] } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastBranch = "";
  let lastBody: string | undefined;
  let failures = 0;
  let retryAt = 0;
  let settled = -Infinity;
  let wanted: 'settle' | 'event' | 'deadline' | 'command' | undefined;
  let eventTimer: ReturnType<typeof setTimeout> | undefined;
  let eventAt = Infinity, lastLook = -Infinity;
  const watcher = watch(pi, schedule, cancelEvent);
  function cancelEvent() {
    clearTimeout(eventTimer);
    eventAt = Infinity;
  }
  function schedule(at?: number) {
    const due = Math.max(at || lastLook + 30_000, Date.now(), retryAt);
    if (!ctxRef || eventAt <= due) return;
    const session = at === undefined ? ctxRef.sessionManager.getSessionId() : undefined;
    const recent = session ? (eventLooks.get(session) ?? []).filter(time => time > due - 60 * POLL_MS) : [];
    if (recent.length >= 40) return;
    clearTimeout(eventTimer);
    eventAt = due;
    eventTimer = setTimeout(() => {
      eventAt = Infinity;
      if (session) eventLooks.set(session,[...recent,Date.now()]);
      if (ctxRef) void kick(ctxRef, at ? 'deadline' : 'event');
    }, Math.max(0, due - Date.now()));
    eventTimer.unref?.();
  }
  let refreshed = 0;
  let open = false; // the branch's PR is open: worth polling
  let running: Promise<void> | undefined;
  let ctxRef: ExtensionContext | undefined;

  // No answer means no canvas, or a slow one: false, and the next card tries again.
  const put = (ctx: ExtensionContext, params: Record<string, unknown>) =>
    new Promise<boolean>((resolve, reject) => {
      const t = setTimeout(() => resolve(false), 5_000);
      pi.events?.emit?.("canvas:put", { params, ctx, reply: (error?: unknown) => {
        clearTimeout(t);
        if (error) reject(error);
        else resolve(true);
      } });
    });

  async function branchOf(cwd: string): Promise<string> {
    const r = await piGit(pi, ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeout: GIT_TIMEOUT_MS }).catch(() => undefined);
    if (r?.code === 1 && !r.killed) return '';
    if (r?.code !== 0 || !r.stdout.trim()) throw Error('Branch unavailable');
    return r.stdout.trim();
  }

  async function read(cwd: string, ...args: string[]) {
    const result = await pi.exec("gh", args, { cwd, timeout: GH_TIMEOUT_MS });
    if (result.code !== 0) throw Error("GitHub unavailable");
    return result.stdout;
  }

  async function prOf(ctx: ExtensionContext): Promise<Pr | undefined> {
    const { cwd } = ctx;
    const found = await pi.exec("gh", ["pr", "view", "--json", "url"], { cwd, timeout: GH_TIMEOUT_MS });
    if (found.code !== 0) {
      if (/^no pull requests found(?: for branch .+)?$/i.test(found.stderr.trim())) return;
      throw Error("Discovery failed");
    }
    const url = new URL(JSON.parse(found.stdout).url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !/^\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url.pathname)) throw Error("Invalid PR");
    if (ctxRef === ctx) watcher.end(url.href);
    const pr: Pr = JSON.parse(await read(cwd, "pr", "view", url.href, "--json", FIELDS));
    if (pr.url !== url.href || !pr.id || !pr.headRefOid) throw Error("Missing head");
    if (ctxRef === ctx && ['MERGED','CLOSED'].includes(pr.state)) watcher.end();
    if (ctxRef === ctx && lastBody && cached?.head !== `${pr.url}:${pr.headRefOid}`) await stale(ctx);
    const result = JSON.parse(await read(cwd, "api", "graphql", "--hostname", url.host, "-f", `query=${EXTRA}`, "-f", `id=${pr.id}`));
    if (result.errors?.length || !result.data?.node) throw Error("Incomplete response");
    if (result.data.node.headRefOid !== pr.headRefOid) throw changed;
    pr.viewer = result.data.viewer?.login;
    pr.extra = result.data.node;
    for (const field of ['comments','reviews'] as const) {
      const details = new Map(pr.extra?.[field]?.nodes?.map(c => [c.id,c]));
      for (const c of pr[field] ?? []) {
        const info = details.get(c.id);
        if (info) Object.assign(c,info,{author:{...c.author,...info.author}});
      }
    }
    return pr;
  }
  const changed = Error("Head changed");

  async function stale(ctx: ExtensionContext) {
    if (lastBody === '') return;
    await put(ctx, { kind: 'widget', id: SECTION_ID, stale: refreshed || true, thread: true });
    if (ctxRef === ctx) lastBody = undefined;
  }

  async function refresh(ctx: ExtensionContext, reason: string): Promise<void> {
    if (reason === 'poll' && eventAt <= Date.now()) return;
    if (reason === 'event' && Date.now() < Math.max(lastLook + 30_000, retryAt)) return schedule(0);
    if (reason === 'start') await stale(ctx);
    const branch = await branchOf(ctx.cwd);
    if (ctxRef !== ctx) return;
    if (!branch || branch !== lastBranch) watcher.end();
    if (!branch) throw Error('Detached HEAD');
    if (reason !== 'command' && Date.now() < retryAt) return;
    if (reason === 'poll' && branch === lastBranch && !failures) {
      if (!open) return;
      if (lastBody && Date.now() > settled + 10 * POLL_MS && !JSON.parse(lastBody).running && Date.now() - refreshed < 5 * POLL_MS) return;
    }
    cancelEvent();
    lastLook = Date.now();
    lastBranch = branch;
    const pr = await prOf(ctx);
    if (ctxRef !== ctx) return;
    if (!pr) {
      watcher.end();
      if (lastBody !== "") await put(ctx, { kind: "widget", id: SECTION_ID, remove: true });
      open = false;
      failures = retryAt = 0;
      lastBody = "";
      return;
    }
    const url = new URL(pr.url);
    const repo = url.pathname.match(/^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/);
    if (url.protocol !== "https:" || !repo?.[1] || pr.number < 1 || !Number.isSafeInteger(pr.number) || Number(repo[2]) !== pr.number) throw Error("Invalid number");
    const head = `${pr.url}:${pr.headRefOid}`;
    if (cached?.head !== head) {
      const diff = await read(ctx.cwd, "pr", "diff", pr.url, "--color", "never");
      const after = JSON.parse(await read(ctx.cwd, "pr", "view", pr.url, "--json", "headRefOid"));
      if (ctxRef !== ctx) return;
      if (after.headRefOid !== pr.headRefOid) throw changed;
      cached = { head, diff: boundedDiff(diff) };
    }
    const body = JSON.stringify({ ...widgetFor(pr, repo[1], cached.diff), chatName: pi.getSessionName?.() });
    const identity = `${url.host}/${repo[1].toLowerCase()}#${pr.number}`;
    const drawn = body === lastBody || await put(ctx, { kind: "widget", id: SECTION_ID, title: `GitHub · ${repo[1]} #${pr.number}`, body, thread: true, identity });
    if (ctxRef !== ctx) return;
    const after = await branchOf(ctx.cwd);
    if (ctxRef !== ctx) return;
    if (after !== branch) { watcher.end(); throw changed; }
    open = pr.state === "OPEN";
    failures = retryAt = 0;
    refreshed = Date.now();
    if (drawn) lastBody = body;
    watcher.sync(pr, repo[1], ctx, settled + 5000);
    if (watcher.active()) schedule(lastLook + 5 * POLL_MS);
  }

  const kick = (ctx: ExtensionContext, reason: 'poll' | 'settle' | 'event' | 'deadline' | 'command' | 'start'): Promise<void> => {
    if (reason === 'settle') settled = Date.now();
    if (running) {
      if (reason === 'command' || (reason === 'settle' && wanted !== 'command') || ((reason === 'event' || reason === 'deadline') && !wanted)) wanted = reason;
      return running;
    }
    ctxRef = ctx;
    running = refresh(ctx, reason)
      .catch(async error => {
        if (ctxRef !== ctx) return;
        open = true;
        retryAt = error === changed ? 0 : Date.now() + [1, 2, 5][Math.min(failures++, 2)]! * POLL_MS;
        await stale(ctx).catch(() => {});
      }).then(() => {
        if (ctxRef !== ctx) return;
        running = undefined;
        const next = wanted;
        wanted = undefined;
        if (next) return kick(ctx, next);
      });
    return running;
  };

  pi.on("session_start", (_e, ctx) => {
    watcher.start(ctx);
    cancelEvent();
    lastLook = -Infinity;
    lastBranch = "";
    lastBody = undefined;
    failures = retryAt = refreshed = 0;
    settled = -Infinity;
    wanted = undefined;
    cached = undefined;
    running = undefined;
    open = false;
    void kick(ctx, 'start');
    if (timer) clearInterval(timer);
    timer = setInterval(() => ctxRef && void kick(ctxRef, 'poll'), POLL_MS);
    timer.unref?.();
  });

  pi.on("agent_settled", (_e, ctx) => void kick(ctx, 'settle'));

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    cancelEvent();
    ctxRef = undefined;
    return watcher.close();
  });

  pi.registerCommand("pr-tracker", {
    description: "Refresh the canvas card for this branch's GitHub PR or watch on|off",
    handler: async (args, ctx) => {
      if (args.trim()) {
        const match = /^watch (on|off)$/.exec(args.trim());
        if (!match) return ctx.ui.notify('Usage: /pr-tracker watch on|off', 'warning');
        const ok = watcher.toggle(match[1] === 'on');
        return ctx.ui.notify(ok ? `PR watch ${match[1]}` : 'No open PR for this chat', 'info');
      }
      await kick(ctx, 'command');
      ctx.ui.notify(failures ? "PR card not refreshed" : lastBody ? `PR card: ${JSON.parse(lastBody).state}` : lastBody === "" ? "No PR for this branch" : "No canvas for the PR card", "info");
    },
  });
}
