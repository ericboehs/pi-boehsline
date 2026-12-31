import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { maskDiffSecrets } from '../../lib/cursor-diff.ts';
import type { Check, Pr, Reply } from './index.ts';

const minute = 60_000, kind = 'pr-tracker-watch';
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const clean = (name = 'Check') => Array.from(maskDiffSecrets(name).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()).slice(0, 80).join('') || 'Check';
const verdicts: Record<string,string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'asks for changes', COMMENTED: 'commented' };
const events = ['review.submitted','comment.created','state.changed','head.changed','merge_conflict','check_suite.status.changed']
  .map(name => `com.github.pull_request.${name}.v1`).join(',');

type Told = { head?: string; told?: string[]; last?: number; conflict?: boolean; count?: number; user?: number };
type Saved = Told & { seen?: string[]; first?: number; due?: number; pending?: Map<string,string>; failures?: Map<string,Check> };
export function outcome(c: Check): 'pass' | 'fail' | 'pending' | 'skip' {
  const v = String(c.conclusion || c.state || '').toUpperCase();
  if (c.status && c.status.toUpperCase() !== 'COMPLETED') return 'pending';
  if (v === 'SUCCESS') return 'pass';
  if (['NEUTRAL','SKIPPED','STALE'].includes(v)) return 'skip';
  return ['PENDING','EXPECTED','QUEUED','IN_PROGRESS',''].includes(v) ? 'pending' : 'fail';
}

function cursor({seen,pending,failures,due,first,...told}: Saved): Told { return told; }
export function news(previous: Saved, pr: Pr, now: number, user = 0): {lines:string[]; saved:Saved; told?:Told} {
  const saved = { ...previous }, lines: string[] = [], url = pr.url;
  if (pr.state !== 'OPEN' || !pr.headRefOid) return { lines, saved };
  const pending = new Map(previous.pending), ids = new Set<string>(), seen = new Set(previous.seen);
  function add(item: Reply, anchor: string, state?: string, resolved = false) {
    if (!item.id) return;
    const login = item.author?.login, id = state === 'PENDING' ? `pending:${item.id}` : item.id, review = anchor === 'pullrequestreview-';
    ids.add(id);
    if (resolved || !login || !/^[\w-]{1,100}(?:\[bot\])?$/i.test(login) || !pr.viewer || login.toLowerCase() === pr.viewer.toLowerCase()) return;
    if (!(review && pr.extra?.repository?.isPrivate) && !['OWNER','MEMBER','COLLABORATOR'].includes(item.authorAssociation ?? '')) return;
    if (!review && (item.author?.__typename === 'Bot' || /\[bot\]$/i.test(login))) return;
    const verdict = state && Object.hasOwn(verdicts,state) && verdicts[state];
    if (review && !verdict) return;
    const link = Number.isSafeInteger(item.databaseId) ? `${url}#${anchor}${item.databaseId}` : url;
    if (previous.seen && !seen.has(id)) pending.set(id, `${review ? `review by ${login}: ${verdict}` : `comment by ${login}`} ${link}`);
  }
  for (const c of pr.comments ?? []) add(c,'issuecomment-');
  for (const r of pr.reviews ?? []) add(r,'pullrequestreview-',r.state);
  for (const t of pr.extra?.reviewThreads?.nodes ?? []) {
    const c = t.comments.nodes.at(-1);
    if (c) add(c,'discussion_r',undefined,t.isResolved);
  }
  saved.seen = [...Array.from(seen).filter(id => !ids.has(id)).slice(-300), ...ids];
  saved.pending = pending;
  const checks = pr.statusCheckRollup ?? [], failed = checks.filter(c => outcome(c) === 'fail');
  const running = checks.some(c => outcome(c) === 'pending');
  if (!running && !failed.length && checks.some(c => outcome(c) === 'pass')) saved.count = 0;
  if (saved.head !== pr.headRefOid) { saved.head = pr.headRefOid; saved.told = []; delete saved.first; }
  saved.first = failed.length ? saved.first ?? now : undefined;
  const attempt = (c: Check) => hash(JSON.stringify([c.id ?? c.detailsUrl ?? c.targetUrl, c.name ?? c.context, c.completedAt ?? c.createdAt]));
  if (!Object.keys(previous).length) {
    saved.conflict = pr.mergeable === 'CONFLICTING';
    saved.told = failed.filter(c => Date.parse(c.completedAt ?? c.createdAt ?? '') < now - 15 * minute).map(attempt);
  }
  if (user > (saved.user ?? 0)) { saved.user = user; saved.count = 0; }
  const told = new Set(saved.told);
  saved.failures = new Map(failed.map(c => [attempt(c), c]));
  for (const id of told) saved.failures.delete(id);
  const fresh = [...saved.failures.values()];
  const report = fresh.length && (saved.count ?? 0) < 3 && (!running || now >= saved.first! + 10 * minute);
  if (pr.mergeable === 'MERGEABLE') saved.conflict = false;
  const conflict = pr.mergeable === 'CONFLICTING' && !saved.conflict;
  if (report || conflict || pending.size) saved.due ??= Math.max(now + 30_000, (saved.last ?? -Infinity) + 5 * minute);
  else delete saved.due;
  if (saved.due === undefined || now < saved.due) return { lines, saved };
  lines.push(`${new URL(url).pathname.split('/').slice(1,3).join('/')} #${pr.number} ${url}`);
  const receipt = {...cursor(saved),last:now};
  if (report) {
    receipt.told = [...told, ...fresh.map(attempt)];
    receipt.count = (saved.count ?? 0) + 1;
    if (failed.length > 100) lines.push(`${failed.length} failed checks`);
    for (const c of fresh.slice(0,5)) lines.push(`failed: ${JSON.stringify(clean(c.name || c.context))} ${url}/checks`);
    if (fresh.length > 5) lines.push(`and ${fresh.length - 5} more failed`);
    if (receipt.count === 3) lines.push('Three failed-check wakes in a row. Pausing failed checks until a user-role message or checks pass.');
  }
  if (conflict) { receipt.conflict = true; lines.push(`merge conflict ${url}`); }
  lines.push(...Array.from(pending.values()).slice(0,8));
  if (pending.size > 8) lines.push(`and ${pending.size - 8} more`);
  lines.push("Look at it now if this chat still works on that pull request. Fix what is in its scope. Don't merge, and don't answer people, unless the user asked for it.");
  return { lines, saved, told:receipt };
}

const slot = Symbol.for('pi-boehsline.pr-watch');
type Memory = { saved: Saved; attempted?: boolean; receipt?: string };
const memory = (globalThis as typeof globalThis & { [slot]?: Map<string,Memory> })[slot] ??= new Map<string,Memory>();
function lock(url: string) {
  const state = process.env.PI_BG_STATE_DIR ?? join(process.env.XDG_STATE_HOME || join(homedir(),'.local','state'),'pi-bg');
  const dir = join(dirname(state),'pi-pr-watch');
  let db: DatabaseSync | undefined;
  const warn = process.emitWarning;
  try {
    mkdirSync(dir,{recursive:true,mode:0o700});
    process.emitWarning = ((...args: Parameters<typeof warn>) => { if (!String(args[0]).includes('SQLite is an experimental feature')) warn(...args); }) as typeof warn;
    const {DatabaseSync} = process.getBuiltinModule('node:sqlite')!;
    db = new DatabaseSync(join(dir,hash(url.toLowerCase())+'.sqlite'),{timeout:0});
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch { db?.close(); return; } finally { process.emitWarning = warn; }
}

export function watch(pi: ExtensionAPI, look: (at?: number) => void, cancel: () => void) {
  let session = '', url = '', id = '', user = 0, prompts = 0, child: ChildProcess | undefined, db: DatabaseSync | undefined;
  let sent: { id:string; ids:string[]; told:Told } | undefined;
  const stopping = new Set<Promise<void>>(), disabled = new Set<string>();
  const key = (address: string) => `${session}:${address.toLowerCase()}`;
  function stopStream() {
    const proc = child; child = undefined;
    if (!proc) return;
    const done = new Promise<void>(resolve => {
      const kill = setTimeout(() => { proc.kill('SIGKILL'); resolve(); },2000);
      proc.once('close',() => { clearTimeout(kill); resolve(); });
      proc.kill('SIGTERM');
    });
    stopping.add(done);
    void done.then(()=>stopping.delete(done));
  }
  function end(next = '') {
    if (next === url) return;
    if (child && url) {
      const m = memory.get(key(url));
      if (m) delete m.attempted;
    }
    cancel(); stopStream();
    db?.close(); db = sent = undefined;
    if (id) pi.events.emit('bg:unwatch',{id});
    id = url = '';
  }
  function start(ctx: ExtensionContext) {
    end(); disabled.clear(); user = prompts = 0;
    session = ctx.hasUI && !process.env.PI_SUBAGENT_CHILD && !process.env.PI_BOTSUN_RESIDENT ? ctx.sessionManager.getSessionId() : '';
    if (!session) return;
    const history = new Map<string,Memory>();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === 'message' && entry.message.role === 'user') user = entry.message.timestamp;
      if ((entry.type !== 'custom' && entry.type !== 'custom_message') || entry.customType !== kind) continue;
      const data = (entry.type === 'custom' ? entry.data : entry.details) as { session:string; url:string; on?:boolean; told?:Told; id?:string };
      if (data?.session !== session || !data.url) continue;
      const k = key(data.url);
      if (data.told) history.set(k,{saved:data.told,receipt:data.id ?? entry.id});
      else if (data.on) disabled.delete(k); else if (data.on === false) disabled.add(k);
    }
    for (const [k,h] of history) {
      const m = memory.get(k);
      if (!m || (m.receipt !== h.receipt && (h.saved.last ?? 0) >= (m.saved.last ?? 0))) memory.set(k,{...h,attempted:m?.attempted});
    }
  }
  function toggle(on: boolean) {
    if (!session || !url) return false;
    const k = key(url), address = url;
    if (disabled.has(k) !== on) return true;
    pi.appendEntry(kind,{session,url,on});
    if (on) {
      const m = memory.get(k);
      if (m) delete m.attempted;
      disabled.delete(k);
      look(0);
    }
    else { disabled.add(k); end(); url = address; }
    return true;
  }
  pi.events?.on?.('pr-tracker:watch',raw => {
    const req = raw as {url:string; on?:boolean; reply?:(on?:boolean)=>void};
    if (!url || typeof req?.url !== 'string' || key(req.url) !== key(url)) return req?.reply?.();
    if (typeof req.on === 'boolean') toggle(req.on);
    req.reply?.(!disabled.has(key(url)));
  });
  pi.on('ui_prompt_start',()=>{ prompts++; });
  pi.on('ui_prompt_end',()=>{ if (prompts && !--prompts && id) look(0); });
  pi.on('message_end',({message}) => { if (message.role === 'user') user = message.timestamp; });
  const idle = (ctx: ExtensionContext) => !prompts && ctx.isIdle() && !ctx.hasPendingMessages();
  function confirm(m: Memory, ctx: ExtensionContext) {
    if (!sent) return;
    const {id,told,ids} = sent, s = m.saved;
    const found = ctx.sessionManager.getEntries().some(e=>e.type === 'custom_message' && e.customType === kind && (e.details as {id?:string})?.id === id);
    if (found || idle(ctx)) sent = undefined;
    if (!found) return;
    for (const item of ids) s.pending?.delete(item);
    if (s.head === told.head) {
      s.told = told.told;
      for (const attempt of told.told ?? []) s.failures?.delete(attempt);
    }
    s.last = told.last; s.count = told.count; s.conflict = told.conflict; delete s.due;
    m.receipt = id;
  }
  function sync(pr: Pr, repo: string, ctx: ExtensionContext, sendAt: number) {
    if (!session || pr.state !== 'OPEN') return end();
    end(pr.url); url = pr.url;
    const k = key(url), host = new URL(url).host;
    if (disabled.has(k)) return;
    const m: Memory = memory.get(k) ?? {saved:{}}; memory.set(k,m);
    if (!id) {
      db = lock(url);
      if (!db) return;
      id = randomBytes(3).toString('hex');
      const row = id, meta = {kind:'watch',host,repo,pr:pr.number};
      pi.events.emit('bg:watch',{id,name:`Pull request #${pr.number}`,meta,startedAt:Date.now(),stop:()=>id === row && toggle(false)});
      if (!id) return;
      if (host === 'github.com' && !m.attempted) {
        m.attempted = true;
        try {
          const proc = child = spawn('gh',['event','listen','--follow','--resource',url,'--event',events],{stdio:['ignore','pipe','pipe']});
          proc.on('error',()=>{}).once('close',()=>{ if (child === proc) child = undefined; });
          for (const input of [proc.stdout,proc.stderr]) createInterface({input}).on('line',line=>{
            if (proc !== child || !line.trim()) return;
            if (input === proc.stderr && /\b(401|403|404|forbidden|unauthorized)\b/i.test(line)) stopStream();
            look();
          });
        } catch {}
      }
    }
    confirm(m,ctx);
    const before = m.saved, now = Date.now();
    const {lines,saved,told} = news(before,pr,now,user);
    m.saved = saved;
    if (saved.due && saved.due > now) look(saved.due);
    if (told && now < sendAt) look(sendAt);
    else if (told && !sent && idle(ctx)) {
      sent = {id:randomUUID(),ids:[...saved.pending!.keys()],told};
      try { pi.sendMessage({customType:kind,details:{id:sent.id,session,url,told},display:true,content:lines.join('\n')},{triggerTurn:true}); return; }
      catch { sent = undefined; }
    }
    if ((before.conflict && !saved.conflict) || (before.count && !saved.count)) {
      pi.appendEntry(kind,{session,url,told:cursor(saved)});
      m.receipt = ctx.sessionManager.getEntries().at(-1)?.id;
    }
  }
  return {start,end,sync,toggle,active:()=>!!id,close(){ end(); session = ''; sent = undefined; return Promise.all(stopping).then(()=>{}); }};
}
