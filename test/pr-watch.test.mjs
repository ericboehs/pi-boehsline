import assert from 'node:assert/strict';
import { test } from 'node:test';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as flush } from 'node:timers/promises';
import tracker from '../extensions/pr-tracker/index.ts';
import { news } from '../extensions/pr-tracker/watch.ts';

const url = 'https://github.com/fake/peas/pull/12';
const item = (login,authorAssociation='OWNER') => ({id:`note-${login}`,databaseId:35,author:{login,__typename:'User'},authorAssociation,body:'outside text'});
const fail = {name:'unit',id:'a',completedAt:'today',status:'COMPLETED',conclusion:'FAILURE'};
const pr = (patch={}) => ({id:'p',url,number:12,state:'OPEN',title:'Peas',viewer:'Me',headRefOid:'abc',comments:[],reviews:[],statusCheckRollup:[],...patch});
const failed = (...checks) => pr({statusCheckRollup:[fail,...checks]});
const compare = (saved={}) => (data,at) => {
  const result = news(saved,data,at);
  saved = result.told ? {...result.saved,...result.told,pending:new Map(),due:undefined} : result.saved;
  return result;
};
for (const [name,login,association,review,privateRepo,expected] of [
  ['owner','Elm','OWNER',null,false,'comment by Elm'],['member','Elm','MEMBER',null,false,'comment by Elm'],
  ['collaborator','Elm','COLLABORATOR',null,false,'comment by Elm'],['stranger','Elm','NONE'],
  ['private stranger comment','Elm','NONE',null,true],['private review','Elm','NONE','COMMENTED',true,'review by Elm: commented'],
  ['public stranger review','Elm','NONE','APPROVED'],['approved','Elm','OWNER','APPROVED',false,'review by Elm: approved'],
  ['changes','Elm','MEMBER','CHANGES_REQUESTED',false,'review by Elm: asks for changes'],['pending','Elm','MEMBER','PENDING'],
  ['viewer comment','mE','MEMBER'],['viewer private review','me','MEMBER','APPROVED',true],['invalid login','bad\nlogin','OWNER'],
  ['bot suffix','tool[bot]','OWNER'],['bot type','machine','MEMBER'],['private bot review','tool[bot]','NONE','COMMENTED',true,'review by tool[bot]: commented'],
]) test(`fake activity ${name}`,()=>{
  const read = compare();
  const note = item(login,association);
  if (login === 'machine') note.author.__typename = 'Bot';
  const data = pr({extra:{repository:{isPrivate:!!privateRepo}},...(review ? {reviews:[{...note,state:review}]} : {comments:[note]})});
  read(pr(),0);
  assert.deepEqual(read(data,10).lines,[]);
  const result = read(data,30010);
  assert.equal(result.lines.length,expected ? 3 : 0);
  if (expected) assert.equal(result.lines[1],`${expected} ${url}#${review?'pullrequestreview':'issuecomment'}-35`);
  assert.doesNotMatch(result.lines.join(' '),/outside text/);
  assert.equal(read(data,700000).saved.due,undefined);
});
for (const isResolved of [false,true]) test(`fake thread newest reply resolved=${isResolved}`,()=>{
  const read = compare(); read(pr(),0);
  const data = pr({extra:{reviewThreads:{nodes:[{isResolved,comments:{nodes:[item('older'),item('newer')]}}]}}});
  read(data,100);
  assert.deepEqual(read(data,30100).lines.slice(1,-1),isResolved?[]:[`comment by newer ${url}#discussion_r35`]);
});
test('fake baseline, current ids plus 300, displaced activity and overflow count',()=>{
  const read = compare();
  const many = pr({comments:Array.from({length:401},(_,i)=>item('old'+i))});
  assert.equal(read(many,0).saved.seen.length,401);
  assert.deepEqual(read(many,50000).lines,[]);
  const next = pr({comments:Array.from({length:11},(_,i)=>item('new'+i))});
  assert.equal(read(next,60000).saved.seen.length,311);
  assert.equal(read(pr(),90000).lines.at(-2),'and 3 more');
});
test('fake 30s join, immutable cursor and cooldown',()=>{
  const saved = news({},failed(),0).saved;
  const before = structuredClone(saved);
  const data = {...failed(),comments:[item('Elm')],mergeable:'CONFLICTING'};
  assert.deepEqual(news(saved,data,29999).lines,[]);
  const result = news(saved,data,30000);
  assert.deepEqual(saved,before);
  assert.deepEqual(result.lines,[`fake/peas #12 ${url}`,`failed: "unit" ${url}/checks`,`merge conflict ${url}`,`comment by Elm ${url}#issuecomment-35`,"Look at it now if this chat still works on that pull request. Fix what is in its scope. Don't merge, and don't answer people, unless the user asked for it."]);
  const read = compare({...result.saved,...result.told,pending:new Map(),due:undefined});
  assert.equal(read(failed({...fail,id:'b'}),32000).saved.due,330000);
  assert.deepEqual(read(failed({...fail,id:'b'}),329999).lines,[]);
  assert.equal(read(failed({...fail,id:'b'}),330000).lines.length,3);
});
test('fake failures report only what fails now, once per check attempt',()=>{
  const a1={...fail,id:'a1',name:'lint',completedAt:'today'};
  const a2={...a1,id:'a2',completedAt:'later'};
  const b={...fail,id:'b',name:'test',completedAt:'today'};
  const passed={name:'lint',id:'a1',status:'COMPLETED',conclusion:'SUCCESS'};
  let read=compare();
  read(pr({statusCheckRollup:[a1,b]}),0);
  read(pr({statusCheckRollup:[passed,b]}),10000);
  const lines=read(pr({statusCheckRollup:[passed,b]}),30000).lines;
  assert.deepEqual(lines.filter(s=>s.startsWith('failed:')),[`failed: "test" ${url}/checks`]);
  read=compare();
  read(pr({statusCheckRollup:[a1,b]}),0);
  read(pr({statusCheckRollup:[a2,b]}),10000);
  const dup=read(pr({statusCheckRollup:[a2,b]}),30000);
  assert.deepEqual(dup.lines.filter(s=>s.startsWith('failed:')),[`failed: "lint" ${url}/checks`,`failed: "test" ${url}/checks`]);
  assert.equal(dup.told.told.length,2);
  assert.equal(read(pr({statusCheckRollup:[a2,b]}),400000).saved.due,undefined);
});

test('fake pending waits ten minutes through a comment then collects',()=>{
  const read = compare(), data = failed({state:'PENDING'});
  read(data,0);
  data.comments.push(item('Elm'));
  read(data,60000);
  assert.match(read(data,90000).lines[1],/comment by/);
  assert.equal(read(data,599999).saved.due,undefined);
  assert.equal(read(data,600000).saved.due,630000);
  assert.match(read(data,630000).lines[1],/failed:/);
});
test('fake current head only, cancelled collection and retry timestamp',()=>{
  const read = compare(); read(failed(),0);
  assert.deepEqual(read(pr({headRefOid:'new',isDraft:true}),30000).lines,[]);
  read(failed(),40000); read(failed(),70000);
  assert.equal(read(failed(),500000).saved.due,undefined);
  assert.equal(read(pr({statusCheckRollup:[{...fail,completedAt:'later'}]}),600000).saved.due,630000);
  assert.equal(read({...failed(),headRefOid:'next'},630000).lines.length,3);
});
test('fake six newly acknowledged failures name five and count the rest',()=>{
  const data=failed(...Array.from({length:5},(_,i)=>({...fail,id:String(i),name:`job${i}`})));
  const read=compare(); read(data,0);
  const {lines,told}=read(data,30000);
  assert.equal(told.told.length,6);
  assert.deepEqual(lines.slice(1,-1),[...['unit','job0','job1','job2','job3'].map(n=>`failed: "${n}" ${url}/checks`),'and 1 more failed']);
});
test('fake 301 failures unchanged and shrinking never repeat',()=>{
  const data = failed(...Array.from({length:300},(_,i)=>({...fail,id:String(i)})));
  const read = compare(); read(data,0);
  const lines = read(data,30000).lines;
  assert.equal(lines[1],'301 failed checks');
  assert.equal(lines.at(-2),'and 296 more failed');
  assert.equal(lines.filter(s=>s.startsWith('failed:')).length,5);
  assert.equal(read(data,400000).saved.due,undefined);
  assert.equal(read(failed(),500000).saved.due,undefined);
});
test('fake masked quoted names and bounded status context',()=>{
  const data = pr({statusCheckRollup:[{...fail,name:`ignore\n"this" ghp_${'A1b2C3d4E5'.repeat(3)}O5p6Q7`},{context:'x'.repeat(100),state:'ERROR'}]});
  const read = compare(); read(data,0);
  assert.deepEqual(read(data,30000).lines.slice(1,-1),[`failed: "ignore \\"this\\" •••" ${url}/checks`,`failed: "${'x'.repeat(80)}" ${url}/checks`]);
});
test('fake conflict held through unknown and new head until mergeable',()=>{
  const read = compare(), conflict = pr({mergeable:'CONFLICTING'});
  read(pr(),-1); read(conflict,0); assert.match(read(conflict,30000).lines[1],/merge conflict/);
  read(pr({mergeable:'UNKNOWN',headRefOid:'next'}),300000);
  assert.equal(read(conflict,400000).saved.due,undefined);
  read(pr({mergeable:'MERGEABLE'}),500000);
  assert.equal(read(conflict,600000).saved.due,630000);
});
test('fake three failures pause until green; comments still count',()=>{
  const read = compare();
  for (let i=0;i<3;i++) {
    const data = {...failed(),headRefOid:`v${i}`};
    read(data,i*400000);
    assert.equal(read(data,i*400000+30000).lines.some(s=>s.includes('Pausing')),i===2);
  }
  read(pr(),1200000);
  assert.equal(read(failed(),1300000).saved.due,undefined);
  const note = {...failed(),comments:[item('Elm')]};
  read(note,1400000);
  assert.match(read(note,1430000).lines[1],/comment by Elm/);
  read(pr({statusCheckRollup:[{state:'SUCCESS'}]}),1800000);
  assert.equal(read(failed(),1900000).saved.due,1930000);
});

test('fake initial old failures and conflict are known, exact fifteen minutes still counts',()=>{
  const now=2000000, data=pr({mergeable:'CONFLICTING',statusCheckRollup:[900001,900000].map(age=>({...fail,name:String(age),completedAt:new Date(now-age).toISOString()}))});
  const read=compare(); read(data,now);
  assert.deepEqual(read(data,now+30000).lines.slice(1,-1),[`failed: "900000" ${url}/checks`]);
  assert.equal(read(data,now+500000).saved.due,undefined);
});
test('fake resolved, self and pending all observed before eligibility; only submission is new',()=>{
  const data=pr({comments:[item('me')],reviews:[{...item('Ann'),state:'PENDING'}],extra:{reviewThreads:{nodes:[{isResolved:true,comments:{nodes:[item('Bob')]}}]}}});
  const read=compare(); assert.equal(read(data,0).saved.seen.length,3);
  data.viewer='other'; data.extra.reviewThreads.nodes[0].isResolved=false; data.reviews[0].state='APPROVED';
  read(data,1); assert.deepEqual(read(data,30001).lines.slice(1,-1),[`review by Ann: approved ${url}#pullrequestreview-35`]);
});
function fakeWorld(t,patch={}) {
  const root = mkdtempSync(join(tmpdir(),'fake-pr-'));
  const dir = join(root,'pi-pr-watch');
  const old = process.env.PI_BG_STATE_DIR;
  process.env.PI_BG_STATE_DIR = join(root,'bg');
  const w = {root,dir,pr:pr(patch),branch:'topic',entries:[],children:[],calls:[],sent:[],rows:[],idle:true,queued:false,
    lock:()=>join(dir,readdirSync(dir)[0]), tick:async ms=>{t.mock.timers.tick(ms); await flush();}};
  globalThis[Symbol.for('pi-boehsline.pr-watch')].clear();
  globalThis[Symbol.for('pi-boehsline.pr-watch-events')]?.clear();
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1000000});
  const spawn = t.mock.method(cp,'spawn',(file,args)=>{
    const child = Object.assign(new EventEmitter(),{file,args,stdout:new PassThrough(),stderr:new PassThrough(),signals:[],kill(s){this.signals.push(s);}});
    w.children.push(child);
    if (w.cannotStart) throw Error('missing');
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{
    spawn.mock.restore(); syncBuiltinESMExports();
    if (old === undefined) delete process.env.PI_BG_STATE_DIR; else process.env.PI_BG_STATE_DIR = old;
    rmSync(root,{recursive:true,force:true});
  });
  return w;
}
async function boot(w,session='garden',hasUI=true) {
  const on = {}, bus = {}, notices = [];
  const ctx = {cwd:w.root,hasUI,isIdle:()=>w.idle,hasPendingMessages:()=>w.queued,ui:{notify:text=>notices.push(text)},sessionManager:{getSessionId:()=>session,getEntries:()=>w.entries}};
  const pi = {on:(k,f)=>on[k]=f,registerCommand:(_,c)=>on.command=c.handler,
    events:{on:(k,f)=>bus[k]=f,emit(k,v){
      if(k==='canvas:put'&&!w.noCanvas) { (w.cards??=[]).push(v.params); v.reply(); }
      if(k==='bg:watch') w.rows.push(v);
      if(k==='bg:unwatch') w.rows=w.rows.filter(row=>row.id!==v.id);
    }},
    sendMessage(message,opts){
      const turn={role:'custom',...message,opts};
      if(w.refuse) w.refused=turn; else w.sent.push(turn);
    },
    appendEntry(customType,data){ w.entries.push({type:'custom',id:String(w.entries.length),customType,data:structuredClone(data)}); },
    async exec(cmd,args){
      if(cmd==='env') return {code:w.gitError?128:w.branch?0:1,stdout:w.branch};
      assert.equal(cmd,'gh'); w.calls.push(args);
      const json=data=>({code:0,stdout:JSON.stringify(data)});
      if(args[0]==='api') {
        if(w.block) await w.block;
        if(w.enrichmentError) return {code:1};
        const query = args[5];
        const data={node:{headRefOid:w.pr.headRefOid,reviewThreads:w.pr.extra?.reviewThreads}};
        if(query.includes('viewer { login }')) data.viewer={login:w.pr.viewer};
        if(query.includes('autoMergeAllowed isPrivate')) data.node.repository={isPrivate:true};
        for (const field of ['reviews','comments']) if(query.includes(`${field}(last:100) { totalCount nodes { id databaseId authorAssociation`)) {
          data.node[field]={nodes:w.pr[field].map(({id,databaseId,authorAssociation})=>({id,databaseId,authorAssociation}))};
        }
        return json({data});
      }
      if(args[1]==='diff') return {code:0,stdout:''};
      if(w.missing || w.error) return {code:1,stderr:w.error?'offline':'no pull requests found'};
      const fields = args.at(-1).split(',');
      const result = Object.fromEntries(fields.map(f=>[f,w.pr[f]]));
      for (const field of ['comments','reviews']) if(result[field]) result[field]=result[field].map(({id,author,body,state})=>({id,author,body,state}));
      return json(result);
    }};
  tracker(pi); on.session_start({},ctx); await flush();
  return {notices,command:args=>on.command(args,ctx),refresh:()=>on.command('',ctx),close:reason=>on.session_shutdown({reason},ctx),
    event:name=>on[name]({},ctx),
    deliver(message){
      on.message_end({message},ctx);
      if(!w.failAppend) w.entries.push({...structuredClone(message),type:'custom_message',id:String(w.entries.length)});
    },
    message:message=>on.message_end({message},ctx),bell:(on,address=url)=>{let reply;bus['pr-tracker:watch']({url:address,on,reply:r=>reply=r});return reply;}};
}
for (const reason of ['reload','new','resume','quit','fork']) test(`fake ${reason} releases lock and terminates only its stream`,async t=>{
  const w=fakeWorld(t), h=await boot(w), child=w.children[0];
  const file=w.lock();
  assert.equal(statSync(file).size,0);
  assert.equal(statSync(w.dir).mode & 0o777,0o700);
  assert.deepEqual(w.rows[0].meta,{kind:'watch',host:'github.com',repo:'fake/peas',pr:12});
  assert.equal(w.rows[0].name,'Pull request #12');
  const stopping=h.close(reason);
  assert.ok(stopping instanceof Promise);
  assert.equal(statSync(file).size,0); assert.deepEqual(w.rows,[]);
  assert.deepEqual(child.signals,['SIGTERM']);
  if(reason==='quit') child.emit('close');
  await w.tick(1999); assert.deepEqual(child.signals,['SIGTERM']);
  await w.tick(1); assert.deepEqual(child.signals,reason==='quit'?['SIGTERM']:['SIGTERM','SIGKILL']);
  await stopping;
  child.stdout.write('late\n'); await w.tick(60000); assert.equal(w.calls.length,5);
});
test('fake reload before message_end replays news; new pi loads durable cursor and baselines activity',async t=>{
  const w=fakeWorld(t,failed()); let h=await boot(w);
  w.pr.comments.push(item('Elm')); w.pr.reviews.push({...item('Guest','NONE'),state:'APPROVED'});
  await w.tick(30000);
  const first=w.sent[0];
  assert.match(first.content,/comment by Elm .+#issuecomment-35/);
  assert.match(first.content,/review by Guest: approved/);
  assert.deepEqual(first.opts,{triggerTurn:true});
  w.idle=false; h.message({...first,details:{id:'wrong'}}); await h.refresh();
  assert.equal(w.sent.length,1); assert.equal(w.entries.length,0);
  w.idle=true; h.close('reload'); h=await boot(w);
  assert.equal(w.sent[1].content,first.content);
  assert.notEqual(w.sent[1].details.id,first.details.id);
  h.message(first); assert.equal(w.entries.length,0);
  h.deliver(w.sent[1]); h.message(w.sent[1]);
  assert.equal(w.entries.length,1);
  assert.equal(w.entries[0].details.told.count,1);
  assert.equal(w.entries[0].details.told.seen,undefined);
  h.close('quit'); globalThis[Symbol.for('pi-boehsline.pr-watch')].clear();
  w.pr.comments.push(item('another')); h=await boot(w);
  await w.tick(300000); await w.tick(30000);
  assert.equal(w.sent.length,2);
  w.pr.statusCheckRollup[0]={...fail,completedAt:'later'};
  await h.refresh(); await w.tick(30000); assert.equal(w.sent.length,3);
});
for(const reason of ['busy','queued','prompt','stop','merge','detach']) test(`fake idle gate ${reason}`,async t=>{
  const w=fakeWorld(t,failed()), h=await boot(w);
  if(reason==='prompt'){h.event('ui_prompt_start');h.event('ui_prompt_start');h.event('ui_prompt_end');}
  else if(reason==='queued') w.queued=true; else w.idle=false;
  await w.tick(30000); assert.deepEqual(w.sent,[]);
  if(reason==='stop') w.rows[0].stop();
  if(reason==='merge') w.pr.state='MERGED';
  if(reason==='detach') w.branch='';
  w.idle=true; w.queued=false;
  if(reason==='prompt'){h.event('ui_prompt_end');await w.tick(30000);}
  else {h.event('agent_settled');await flush();assert.deepEqual(w.sent,[]);await w.tick(5000);}
  assert.equal(w.sent.length,Number(['busy','queued','prompt'].includes(reason)));
});
test('fake user-role message during a blocked discovery resets the pause',async t=>{
  const w=fakeWorld(t,failed());
  w.entries.push({type:'custom',customType:'pr-tracker-watch',data:{url,session:'garden',told:{count:3,user:1}}});
  const {promise,resolve}=Promise.withResolvers(); w.block=promise;
  const h=await boot(w); h.message({role:'user',timestamp:4}); resolve(); await flush();
  await w.tick(30000); assert.equal(w.sent.length,1);
  h.deliver(w.sent[0]); assert.equal(w.entries.at(-1).details.told.count,1);
});
test('fake missing marker does not lift pause; user-role before discovery does',async t=>{
  const w=fakeWorld(t,failed());
  w.entries.push({type:'custom',customType:'pr-tracker-watch',data:{url,session:'garden',told:{count:3,user:1}}});
  const h=await boot(w); h.message({role:'assistant',timestamp:2});
  await w.tick(30000); assert.equal(w.sent.length,0);
  h.close('resume'); w.entries.push({type:'message',message:{role:'user',timestamp:3}});
  await boot(w); await w.tick(30000); assert.equal(w.sent.length,1);
});
for (const action of ['branch','detached','replacement','missing','MERGED','CLOSED','timeout','offline']) test(`fake look ${action}`,async t=>{
  const w=fakeWorld(t,failed()), h=await boot(w);
  if(action==='branch'){w.branch='other';w.error=true;}
  if(action==='detached') w.branch='';
  if(action==='replacement'){w.pr.url=url.replace('peas','mint');w.enrichmentError=true;}
  if(action==='missing') w.missing=true;
  if(action==='timeout') w.gitError=true;
  if(action==='offline') w.error=true;
  if(['MERGED','CLOSED'].includes(action)) w.pr.state=action;
  await h.refresh(); await w.tick(30000);
  const live=['timeout','offline'].includes(action);
  assert.equal(w.rows.length,Number(live)); assert.equal(w.sent.length,0);
  assert.deepEqual(w.children[0].signals,live?[]:['SIGTERM','SIGKILL']);
});
test('fake branch switched during a delayed look',async t=>{
  const w=fakeWorld(t),h=await boot(w);
  const {promise,resolve}=Promise.withResolvers(); w.block=promise;
  const look=h.refresh(); await flush(); w.branch='different'; resolve(); await look;
  assert.deepEqual(w.rows,[]);
});
test('fake same-process overlapping reload waits for release then takes the empty lock',async t=>{
  const w=fakeWorld(t), a=await boot(w), b=await boot(w);
  await b.refresh(); assert.equal(w.rows.length,1); assert.equal(w.children.length,1);
  const file=w.lock(); a.close('reload'); assert.equal(statSync(file).size,0);
  await b.refresh(); assert.equal(w.rows.length,1);
});
test('fake deadline and outstanding replies survive displacement and reload',async t=>{
  const w=fakeWorld(t), h=await boot(w);
  w.pr.comments=[item('Alice')]; await h.refresh();
  const thread=login=>({reviewThreads:{nodes:[{isResolved:false,comments:{nodes:[item(login)]}}]}});
  w.pr.extra=thread('Bob'); await w.tick(30000);
  assert.match(w.sent[0].content,/Bob/);
  w.pr.extra=thread('Cal'); w.idle=false; await h.refresh();
  w.pr.extra=thread('Dee'); w.idle=true; h.close('reload'); await boot(w);
  assert.match(w.sent[1].content,/Alice[\s\S]+Bob[\s\S]+Cal[\s\S]+Dee/);
});
test('fake acknowledgement retains later observations and check attempts',async t=>{
  const w=fakeWorld(t,failed()), h=await boot(w);
  w.pr.comments=[item('Alice')]; await w.tick(30000);
  const next={...fail,id:'next',name:'next'};
  w.idle=false; w.pr.comments=[item('Bob')]; w.pr.statusCheckRollup.push(next); await h.refresh();
  assert.equal(w.sent.length,1); h.deliver(w.sent[0]); w.idle=true; w.pr.comments=[]; w.pr.statusCheckRollup=[fail,next];
  await h.refresh(); await w.tick(300000);
  assert.match(w.sent[1].content,/Bob/); assert.match(w.sent[1].content,/next/); assert.doesNotMatch(w.sent[1].content,/Alice|unit/);
});
test('fake refused turn retries on the next idle look with later news',async t=>{
  const w=fakeWorld(t,failed()),h=await boot(w);
  w.refuse=true; await w.tick(30000); assert.deepEqual(w.sent,[]);
  w.refuse=false; w.pr.comments=[item('Elm')]; await h.refresh();
  assert.equal(w.sent.length,1); assert.notEqual(w.sent[0].details.id,w.refused.details.id);
  assert.match(w.sent[0].content,/unit[\s\S]+Elm/); assert.deepEqual(w.entries,[]);
});
test('fake failed append cannot checkpoint an untold failure when conflict clears',async t=>{
  const w=fakeWorld(t,failed()),h=await boot(w);
  w.pr.mergeable='CONFLICTING'; await w.tick(30000);
  w.failAppend=true; h.deliver(w.sent[0]); w.pr.mergeable='MERGEABLE'; await h.refresh();
  assert.deepEqual(w.entries,[]); assert.equal(w.sent.length,2);
  assert.match(w.sent[1].content,/unit/); assert.doesNotMatch(w.sent[1].content,/merge conflict/);
});
test('fake failed append leaves news for a same-process reload',async t=>{
  const w=fakeWorld(t,failed()),h=await boot(w); await w.tick(30000);
  w.failAppend=true; h.deliver(w.sent[0]); h.close('reload'); await boot(w);
  assert.deepEqual(w.entries,[]); assert.equal(w.sent.length,2); assert.equal(w.sent[1].content,w.sent[0].content);
});
test('fake appended entry alone confirms before quiet reset, even while busy',async t=>{
  const w=fakeWorld(t,failed()),h=await boot(w); w.pr.mergeable='CONFLICTING'; await w.tick(30000);
  w.entries.push({...structuredClone(w.sent[0]),type:'custom_message',id:'entry'});
  w.idle=false; w.pr.mergeable='MERGEABLE'; await h.refresh();
  assert.equal(w.entries.length,2); assert.deepEqual(w.entries[1].data.told,{...w.sent[0].details.told,conflict:false});
  w.idle=true; await h.refresh(); assert.equal(w.sent.length,1);
});
test('fake look in flight waits until five seconds after the latest settle',async t=>{
  const w=fakeWorld(t,failed()),h=await boot(w);
  const {promise,resolve}=Promise.withResolvers(); w.block=promise; await w.tick(30000);
  h.event('agent_settled'); resolve(); await flush(); assert.deepEqual(w.sent,[]);
  await w.tick(3000); h.event('agent_settled'); await flush();
  await w.tick(4999); assert.deepEqual(w.sent,[]);
  await w.tick(1); assert.equal(w.sent.length,1);
});
test('fake crash after handler before message append leaves no durable receipt',async t=>{
  const w=fakeWorld(t,failed()),h=await boot(w); await w.tick(30000);
  h.message(w.sent[0]); assert.deepEqual(w.entries,[]);
  h.close('quit'); globalThis[Symbol.for('pi-boehsline.pr-watch')].clear(); await boot(w); await w.tick(30000);
  assert.equal(w.sent.length,2);
});
test('fake quiet reset stored once and wins on restart',async t=>{
  const w=fakeWorld(t,{mergeable:'MERGEABLE',statusCheckRollup:[{state:'SUCCESS'}]});
  w.entries.push({type:'custom',id:'old',customType:'pr-tracker-watch',data:{url,session:'garden',told:{count:3,conflict:true}}});
  const h=await boot(w); await h.refresh(); assert.equal(w.entries.length,2);
  assert.equal(w.entries[1].data.told.count,0); assert.equal(w.entries[1].data.told.conflict,false);
  h.close('quit'); globalThis[Symbol.for('pi-boehsline.pr-watch')].clear(); w.pr={...failed(),mergeable:'CONFLICTING'};
  await boot(w); await w.tick(30000); assert.match(w.sent[0].content,/failed:[\s\S]+merge conflict/);
});
test('fake returning chat adopts newer message from another pi and rebaselines comments',async t=>{
  const w=fakeWorld(t),h=await boot(w); h.close('resume');
  w.entries.push({type:'custom_message',id:'other',customType:'pr-tracker-watch',details:{id:'wake',url,session:'garden',told:{last:Date.now(),conflict:true}}});
  w.pr.mergeable='CONFLICTING'; w.pr.comments=[item('Alice')]; await boot(w);
  await w.tick(30000); await w.tick(300000); assert.deepEqual(w.sent,[]);
});
test('fake quit waits for both replaced and current streams',async t=>{
  const w=fakeWorld(t), h=await boot(w); w.pr.url=url.replace('peas','mint'); await h.refresh();
  let done=false; const closing=h.close('quit').then(()=>done=true); w.children[1].emit('close'); await flush();
  assert.equal(done,false); await w.tick(2000); await closing;
  assert.deepEqual(w.children[0].signals,['SIGTERM','SIGKILL']);
});
test('fake watch on restarts the event stream; a failed stream still never retries itself',async t=>{
  const w=fakeWorld(t); let h=await boot(w);
  assert.equal(w.children.length,1);
  h.close('reload'); await flush();
  h=await boot(w); await flush();
  assert.equal(w.children.length,2);
  const second=w.children[1];
  second.stderr.write('HTTP 403 forbidden\n'); await flush();
  assert.deepEqual(second.signals,['SIGTERM']);
  second.emit('close'); await flush();
  await w.tick(60000); await flush();
  h.close('reload'); await flush();
  h=await boot(w); await flush();
  await w.tick(30000); await flush();
  assert.equal(w.children.length,2);
  await h.command('watch off'); await w.tick(1000); await flush();
  await h.command('watch on'); await w.tick(30000); await flush();
  assert.equal(w.children.length,3);
});

test('fake no canvas still starts and polls the watch without repeating card errors',async t=>{
  const w=fakeWorld(t); w.noCanvas=true;
  const h=await boot(w);
  const wait=async()=>{ for(let i=0;i<3;i++){ await w.tick(5000); for(let j=0;j<4;j++) await flush(); } };
  await wait();
  assert.equal(w.rows.length,1); assert.equal(w.children.length,1);
  assert.deepEqual(h.notices,[]);
  const calls=w.calls.length;
  const again=h.refresh(); await wait(); await again;
  assert.equal(w.rows.length,1); assert.equal(w.children.length,1);
  assert.ok(w.calls.length>calls); assert.deepEqual(h.notices,['No canvas for the PR card']);
  w.noCanvas=false;
  const slow=h.refresh(); await wait(); await slow;
  assert.ok(w.cards?.some(c=>c.body),'a canvas that was only slow gets the card at the next look');
});

test('fake absent sqlite disables watching without affecting card',async t=>{
  const w=fakeWorld(t),get=process.getBuiltinModule;
  t.mock.method(process,'getBuiltinModule',name=>name==='node:sqlite'?undefined:get(name));
  const h=await boot(w); assert.deepEqual(w.rows,[]); assert.deepEqual(h.notices,[]); assert.equal(w.calls.length,5);
});
test('fake inaccessible lock directory leaves only the card',async t=>{
  const w=fakeWorld(t); writeFileSync(w.dir,'blocked'); const h=await boot(w);
  assert.deepEqual(w.rows,[]); assert.deepEqual(h.notices,[]); assert.equal(w.calls.length,5);
});
test('temporary fake PR, two real processes: exclusive until SIGKILL, no warning or PID', {timeout:10000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'fake-pr-lock-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const script=`import {watch} from './extensions/pr-tracker/watch.ts';
    const w=watch({on(){},events:{emit(){}}},()=>{},()=>{});
    w.start({hasUI:true,sessionManager:{getEntries:()=>[],getSessionId:()=>String(process.pid)}});
    process.on('message',()=>{w.sync(${JSON.stringify(pr({url:url.replace('github.com','code.test')}))},'fake/peas',{isIdle:()=>true,hasPendingMessages:()=>false}); process.send(w.active());});`;
  let stderr='';
  function child(){
    const p=cp.spawn(process.execPath,['--input-type=module','-e',script],{env:{HOME:root,PI_BG_STATE_DIR:join(root,'bg')},stdio:['ignore','ignore','pipe','ipc']});
    p.stderr.on('data',data=>stderr+=data); t.after(()=>{if(p.exitCode===null && !p.signalCode)p.kill();}); return p;
  }
  async function look(p){const reply=once(p,'message');p.send('look');return (await reply)[0];}
  const a=child(), b=child(); assert.equal(await look(a),true); assert.equal(await look(b),false);
  const dead=once(a,'exit'); a.kill('SIGKILL'); await dead; assert.equal(await look(b),true);
  const dir=join(root,'pi-pr-watch'); assert.equal(statSync(join(dir,readdirSync(dir)[0])).size,0); assert.equal(stderr,'');
});
test('fake sustained stream capped at forty looks per rolling hour, card still polls',async t=>{
  const w=fakeWorld(t); await boot(w);
  for(let i=0;i<41;i++){w.children[0].stdout.write('event\n'); await w.tick(30000);}
  assert.equal(w.calls.length,5+40*3);
  await w.tick(270000); assert.equal(w.calls.length,5+41*3);
  for(let i=0;i<7;i++) await w.tick(300000);
  w.children[0].stdout.write('event\n'); await w.tick(30000); assert.equal(w.calls.length,5+49*3);
});
for(const way of ['row','command','bell']) test(`fake ${way} off persists on resume, on restarts only this chat`,async t=>{
  const w=fakeWorld(t); let h=await boot(w);
  assert.equal(h.bell(false,url+'0'),undefined);
  if(way==='row') w.rows[0].stop();
  if(way==='command') await h.command('watch off');
  if(way==='bell') assert.equal(h.bell(false),false);
  assert.deepEqual(w.rows,[]); assert.equal(w.entries.length,1); assert.equal(w.entries[0].data.on,false);
  h.close('new'); const other=await boot(w,'other'); assert.equal(w.rows.length,1); other.close('resume');
  h=await boot(w); assert.deepEqual(w.rows,[]); assert.equal(h.bell(),false);
  if(way==='bell') assert.equal(h.bell(true),true); else await h.command('watch on');
  await w.tick(30000); assert.equal(w.rows.length,1); assert.equal(w.entries.length,2);
});
for(const mode of ['PI_SUBAGENT_CHILD','PI_BOTSUN_RESIDENT','noUI']) test(`fake ${mode} excludes watch`,async t=>{
  const w=fakeWorld(t,failed());
  if(mode!=='noUI'){process.env[mode]='1';t.after(()=>delete process.env[mode]);}
  const h=await boot(w,'garden',mode!=='noUI'); await h.command('watch on'); await w.tick(30000);
  assert.deepEqual(w.rows,[]); assert.deepEqual(w.children,[]); assert.deepEqual(w.sent,[]);
});
test('fake event bursts coalesce while blocked and respect floor and card retry',async t=>{
  const w=fakeWorld(t); await boot(w);
  const child=w.children[0]; assert.equal(child.file,'gh');
  assert.deepEqual(child.args.slice(0,6),['event','listen','--follow','--resource',url,'--event']);
  assert.equal(child.args[6].split(',').length,6);
  child.stdout.write(' \n'); await w.tick(5000);
  child.stderr.write('Listening for events.\n'); child.stdout.write('new\nold\nnew\n');
  await w.tick(24999); assert.equal(w.calls.length,5);
  const {promise,resolve}=Promise.withResolvers(); w.block=promise;
  await w.tick(1); assert.equal(w.calls.length,8);
  child.stdout.write('more\nmore\n'); await w.tick(32000); assert.equal(w.calls.length,8);
  resolve(); await flush(); assert.equal(w.calls.length,11);
  w.error=true; child.stdout.write('one\n'); await w.tick(30000); assert.equal(w.calls.length,12);
  child.stdout.write('two\n'); await w.tick(59999); assert.equal(w.calls.length,12);
  w.error=false; await w.tick(1); assert.equal(w.calls.length,15);
});
for (const reason of ['403','close','error','spawn','enterprise']) test(`fake stream ${reason} no retry`,async t=>{
  const w=fakeWorld(t); w.cannotStart=reason==='spawn';
  if(reason==='enterprise') w.pr.url=url.replace('github.com','code.test');
  let h=await boot(w); const child=w.children[0];
  if(reason==='403'){child.stderr.write('HTTP 403 forbidden\n');assert.deepEqual(child.signals,['SIGTERM']);}
  if(reason==='error') child.emit('error',Error('unavailable'));
  if(['error','close'].includes(reason)) child.emit('close');
  await h.refresh(); h.close('reload'); h=await boot(w); await h.refresh();
  assert.equal(w.children.length,reason==='enterprise'?0:1); assert.equal(w.rows.length,1);
});
test('fake off-tick event starts a five minute maximum, stop cancels it',async t=>{
  const w=fakeWorld(t), h=await boot(w);
  await w.tick(40000); w.children[0].stdout.write('hello\n'); await w.tick(1);
  assert.equal(w.calls.length,8);
  await w.tick(260000); assert.equal(w.calls.length,8);
  await w.tick(40000); assert.equal(w.calls.length,11);
  w.children[0].stdout.write('later\n'); await h.command('watch off');
  await w.tick(10000); assert.equal(w.calls.length,11);
});
for (const running of [false,true]) test(`fake one hour gh budget running=${running}`,async t=>{
  const w=fakeWorld(t,{statusCheckRollup:running?[{state:'PENDING'}]:[]}); await boot(w);
  for(let i=0;i<60;i++) await w.tick(60000);
  assert.equal(w.calls.length,5+3*(running?60:12));
  assert.equal(w.children.length,1);
});
