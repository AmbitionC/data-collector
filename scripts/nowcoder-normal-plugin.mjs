// Future normal mode is a narrow adapter to the existing local plugin CLI.
// It never constructs a human approval or a second publication endpoint.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {readFile,writeFile,lstat,realpath,rename,mkdir} from 'node:fs/promises';
import {join,dirname,isAbsolute,relative,sep} from 'node:path';
const call=promisify(execFile),hash=v=>createHash('sha256').update(v).digest('hex');
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),fail=v=>{throw Error(v)};
const norm=s=>String(s??'').normalize('NFKC').replace(/\s+/gu,' ').trim(),compact=s=>norm(s).replace(/\s+/gu,'');
const urlOk=u=>typeof u==='string'&&/^https:\/\/www\.nowcoder\.com\/(?:discuss\/\d+|feed\/main\/detail\/[a-f0-9]+)$/u.test(u);
const accountEq=(a,b)=>a?.accountId===b?.accountId&&a?.browser===b?.browser;
const ROUTES={edge:{browser:'edge',accountId:'154061340',since:'2026-12-26T07:42:10.359Z'},chrome:{browser:'chrome',accountId:'544222414',since:'2026-11-25T15:01:47.000Z'}};
const roleEq=(a,b)=>accountEq(a,b)&&a.since===b.since;
const safeText=s=>typeof s==='string'&&s.trim()&&s.length<=16000&&!/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|\/Users\/|身份证号|微信号)/iu.test(s);
const singleRound=s=>typeof s==='string'&&(s.match(/一面|二面|三面|四面|终面/gu)??[]).length===1&&!/一二面|一二三面|一[、/和+与]二面|多轮|合集/u.test(s);
const beneath=(root,p)=>typeof p==='string'&&isAbsolute(p)&&relative(root,p).split(sep)[0]!=='..'&&relative(root,p)!=='';
async function actualRead(p,max=2*1024*1024){const s=await lstat(p);if(!s.isFile()||s.isSymbolicLink()||s.size>max||await realpath(p)!==p)fail('unsafe normal evidence');return await readFile(p)}
async function actualMissing(p){try{await lstat(p);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
async function atomic(p,bytes){const tmp=p+'.normal-'+process.pid;await writeFile(tmp,bytes,{flag:'wx',mode:0o600});await rename(tmp,p)}
const parse=b=>JSON.parse(b.toString());
export function normalPluginIO({home}){
  // Always the already installed canonical plugin, not the candidate snapshot.
  const binary=join(home,'code/data-collector/packages/bridge/dist/cli.js');
  return {read:actualRead,missing:actualMissing,atomic,mkdir:async p=>{await mkdir(p,{recursive:true,mode:0o700});if(await realpath(p)!==p)fail('normal evidence directory redirected')},
    run:async(args,{raw=false}={})=>{const r=await call(process.execPath,[binary,...args],{timeout:120000,maxBuffer:2*1024*1024});return raw?r.stdout:JSON.parse(r.stdout)},
    hotList:async()=>{const {fetchHotList}=await import(join(home,'code/data-collector/packages/bridge/dist/operations/hotList.js'));return await fetchHotList()},
    publicBody:async path=>{if(!/^interview\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+\.md$/u.test(path))fail('unsafe public path');const r=await fetch('https://font-end-journey-resources.oss-cn-hangzhou.aliyuncs.com/'+path,{redirect:'error',signal:AbortSignal.timeout(15000)});if(!r.ok)fail('public body unavailable');const b=Buffer.from(await r.arrayBuffer());if(b.length>2*1024*1024)fail('public body too large');return b},
    health:async()=>{const r=await fetch('http://127.0.0.1:17321/health',{signal:AbortSignal.timeout(3000)});if(!r.ok)fail('Bridge unavailable');return await r.json()}};
}
const sourceId=u=>hash(u).slice(0,12);
const reserved=(x,r)=>[x.sourceUrl,...(x.aliases??[])].some(u=>r.reserved.includes(u)||r.reservedIds.includes(sourceId(u))||r.reservedIds.includes(sourceId(u.replace('://www.nowcoder.com/','://nowcoder.com/'))));
function coverage(c){return urlOk(c?.sourceUrl)&&safeText(c?.post?.title)&&safeText(c.post.body)&&Array.isArray(c.post.images)&&!c.post.images.length&&Array.isArray(c.comments)&&c.coverage?.complete===true&&c.coverage.hasMore===false&&c.coverage.total===c.comments.length&&c.coverage.observed===c.comments.length&&Array.isArray(c.coverage.limitations)&&!c.coverage.limitations.length
 &&c.comments.every(x=>/^https:\/\/www\.nowcoder\.com\/discuss\/comment\/\d+$/u.test(x?.url)&&safeText(x.text)&&Array.isArray(x.images)&&!x.images.length&&typeof x.isAuthor==='boolean');}
function managedReplyClear(c,legacy,names){
 if(!c.comments.length)return true;
 if(!Array.isArray(legacy?.replyUrls)||!Array.isArray(legacy?.replyTexts))return false;
 return c.comments.every(x=>!legacy.replyUrls.includes(x.url)&&!legacy.replyTexts.some(t=>compact(t)===compact(x.text))&&!names.some(n=>n&&norm(x.text).includes(norm(n))));
}
function normalizedQuestion(q){return q.replace(/^\s*(?:[（(]\s*\d+\s*[)）]|\d+\s*[、.．)])\s*/u,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').trim()}
export function exactSingleRoundGroups(body){const raw=[...body.matchAll(/<summary>([\s\S]*?)<\/summary>/gu)].map(m=>m[1].trim());if(!raw.length||raw.length>80||raw.some((s,i)=>{const n=s.match(/^\s*(?:[（(]\s*(\d+)\s*[)）]|(\d+)\s*[、.．)])/u);return !n||Number(n[1]??n[2])!==i+1||/<[^>]+>/u.test(s)}))return [];const groups=raw.map(normalizedQuestion);return groups.every(s=>safeText(s)&&s.length<=1000)?groups:[]}
// A published heading is not a raw question group. This intentionally
// supports only independently mapped, explicitly numbered original groups.
export function exactLedgerGroups(sourceText,ledger,sid,articleKey,publicGroups){
  if(typeof sourceText!=='string'||ledger?.schemaVersion!==1||ledger.kind!=='interview-question-ledger'||!Array.isArray(ledger.rows))return [];
  const rows=ledger.rows.filter(x=>x.sourceId===sid&&x.articleKey===articleKey);if(rows.length!==1)return [];
  const qs=rows[0].questions,marks=[...sourceText.matchAll(/^[ \t\u00a0]*(?:[（(]\s*(\d+)\s*[)）]|(\d+)[、.．）)])[ \t\u00a0]*/gmu)],cp=[...sourceText];
  if(!Array.isArray(qs)||!qs.length||qs.length!==marks.length||qs.length!==publicGroups.length)return [];
  const idx=n=>[...sourceText.slice(0,n)].length;
  for(let i=0;i<qs.length;i++){
    const q=qs[i],m=marks[i],n=Number(m[1]??m[2]),start=idx(m.index),body=idx(m.index+m[0].length),end=i+1<marks.length?idx(marks[i+1].index):cp.length;
    const span=q.sourceSpan;
    if(n!==i+1||q.sourceId!==sid||!Array.isArray(span)||span.length!==2||span.some(v=>!Number.isSafeInteger(v))||span[0]<start||span[1]>end||span[0]>=span[1]
      ||cp.slice(span[0],span[1]).join('')!==q.sourceLiteral||span[0]>body&&cp.slice(body,span[0]).join('').trim()
      ||cp.slice(span[1],end).join('').trim()||norm(q.publicQuestion)!==norm(publicGroups[i]))return [];
  }
  return publicGroups;
}
// The extractor preserves explicit source list numbers in sanitized HTML
// even when document.text flattens line breaks. Do not infer groups from
// punctuation or site summary blocks; accept only an exact complete list.
export function exactCapturedOrderedGroups(d){
 if(typeof d?.html!=='string'||typeof d.text!=='string')return [];
 const lists=[...d.html.matchAll(/<ol(?:\s[^>]*?)?>([\s\S]*?)<\/ol>/gu)];
 if(lists.length!==1)return [];
 const li=/<li\s+([^>]+)>([\s\S]*?)<\/li>/gu,items=[...lists[0][1].matchAll(li)];
 if(!items.length||items.length>80||lists[0][1].replace(li,'').trim())return [];
 const decode=t=>t.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/giu,m=>{const k=m.slice(1,-1);const names={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};if(k[0]==='#'){const n=k[1]?.toLowerCase()==='x'?parseInt(k.slice(2),16):Number(k.slice(1));try{return String.fromCodePoint(n)}catch{return m}}return names[k.toLowerCase()]??m});
 let cursor=0;const groups=[];
 for(let i=0;i<items.length;i++){
  const [,attrs,html]=items[i],n=attrs.match(/(?:^|\s)value=["'](\d+)["'](?:\s|$)/u),level=attrs.match(/(?:^|\s)level=["'](\d+)["'](?:\s|$)/u);
  if(!n||Number(n[1])!==i+1||level&&level[1]!=='1'||/<[^>]+>/u.test(html))return [];
  const q=decode(html).trim();if(!safeText(q)||q.length>1000)return [];
  const start=d.text.indexOf(q,cursor);if(start<0)return [];
  const gap=d.text.slice(cursor,start).trim();if(i===0?!/^(?:面经[:：]?|题目[:：]?)?$/u.test(gap):!!gap)return [];
  const end=start+q.length;groups.push({sourceGroup:i+1,sourceSpan:[[...d.text.slice(0,start)].length,[...d.text.slice(0,end)].length],sourceLiteral:q});cursor=end;
 }
 if(!/^(?:\s*#[^#\r\n]+#\s*)*$/u.test(d.text.slice(cursor)))return [];
 return groups;
}
function treeLeaf(xs,key){for(const x of xs){if(x.key===key&&x.isLeaf)return x;const q=treeLeaf(x.children??[],key);if(q)return q;}return null;}
export function createNormalPluginAdapter({home,root,policy,hotEvidenceSha256,io,queuedArticles=async()=>[],now=Date.now}){
 const config=join(home,'.data-collector'),autopilot=join(config,'nowcoder-autopilot'),routePath=join(autopilot,'comments.route.json'),reports=join(config,'reports','nowcoder-daily-content'),library=join(home,'Documents','data-collector'),statePath=join(reports,'state.private.json');
 const receipts=new Map();let originalRoute=null,expectedRoute=null,prepared=null;
 const json=async(p,max)=>parse(await io.read(p,max));
 async function ref(x){if(!sha(x?.sha256)||!beneath(reports,x.path))fail('missing official source pin');const b=await io.read(x.path);if(hash(b)!==x.sha256)fail('official source pin drift');return parse(b)}
 async function idle(kind='comments'){if(!await io.missing(join(autopilot,'collection.lock')))fail('collection busy');const h=await io.health();if(!h.ok||!h.version||h.nowcoderOperationsActive||h.nowcoderArticlesActive||h.directedRunActive)fail('original Bridge busy');const r=await io.run(['nowcoder','ops','recovery']);if(r.status==='ready'&&r.requiresUser===false&&r.canPrepareNewWork===true)return;
  // This recovery API checks the comment ledger. Only a proven comment
  // hourly/day quota wait may defer to the independent original article
  // limits and Chrome account endpoint; all other recovery holds remain.
  const l=r.limits,ar=h.articleRuntime,commentQuota=Number.isInteger(l?.policy?.maxPerHour)&&l.policy.maxPerHour>0&&Number.isInteger(l?.policy?.maxPer24Hours)&&l.policy.maxPer24Hours>0&&Number.isInteger(l?.usage?.lastHour)&&Number.isInteger(l?.usage?.last24Hours)&&(l.usage.lastHour>=l.policy.maxPerHour||l.usage.last24Hours>=l.policy.maxPer24Hours);
  if(kind==='articles'&&r.status==='waiting'&&r.code==='PUBLISH_WAIT'&&r.requiresUser===false&&r.canPrepareNewWork===false&&r.verification===null&&l?.verification===null&&Number.isFinite(Date.parse(l.nextAllowedAt))&&Date.parse(l.nextAllowedAt)>now()&&commentQuota&&ar?.connected===true&&ar.browserFamily==='chrome'&&ar.active===false&&ar.version===h.version&&typeof h.buildId==='string'&&ar.buildId===h.buildId&&ar.capabilities?.includes('nowcoder-article-publishing-v1'))return;
  fail('original recovery gate held')}
 // Do not consume a future hourly slot just because the previous real
 // comment's rolling hour has not elapsed. Only known quota/interval waits
 // are retryable reads; the existing recovery gate handles every other hold.
 async function admit(r){
  if(policy.scope!=='hourly_non_promotional_operations'||r.kind!=='comments')return {wait:false};
  const l=await io.run(['nowcoder','ops','limits']);
  const valid=l.verification===null&&Number.isInteger(l.policy?.maxPerHour)&&l.policy.maxPerHour>0&&l.policy.maxPerHour<=2&&Number.isInteger(l.policy?.maxPer24Hours)&&l.policy.maxPer24Hours>0&&l.policy.maxPer24Hours<=15&&l.policy.minIntervalMs>=120000&&Number.isInteger(l.usage?.lastHour)&&l.usage.lastHour>=0&&Number.isInteger(l.usage?.last24Hours)&&l.usage.last24Hours>=0;
  return {wait:valid&&(l.usage.lastHour>0||l.usage.last24Hours>=l.policy.maxPer24Hours||Number.isFinite(Date.parse(l.nextAllowedAt))&&Date.parse(l.nextAllowedAt)>now())};
 }
 async function limits(kind){const l=await io.run(['nowcoder',kind==='comments'?'ops':'articles','limits']);if(l.verification!==null||l.nextAllowedAt&&Date.parse(l.nextAllowedAt)>now()||!l.policy||!l.usage)fail('original limits held');if(!(l.policy.minIntervalMs>=120000))fail('original interval held');if(kind==='comments'&&(!(l.policy.maxPerHour>0&&l.policy.maxPerHour<=2&&l.policy.maxPer24Hours>0&&l.policy.maxPer24Hours<=15)||!(l.usage.lastHour<l.policy.maxPerHour&&l.usage.last24Hours<l.policy.maxPer24Hours)||(policy.scope==='hourly_non_promotional_operations'&&l.usage.lastHour!==0)))fail('original comment limits held')}
 function identity(p,a){if(p.kind!=='account'||p.identity?.userId!==a.accountId||p.identity.profileUrl!=='https://www.nowcoder.com/users/'+a.accountId||!p.identity.nickname||!(now()-Date.parse(p.identity.observedAt)>=0&&now()-Date.parse(p.identity.observedAt)<=300000))fail('actual account not verified');return p.identity}
 async function chrome(){return identity(await io.run(['nowcoder','articles','account','--browser','chrome','--account','544222414']),ROUTES.chrome)}
 async function commentOwner(id,a){const p=await io.run(['nowcoder','ops','account','--id',id]);if(!roleEq(p.commentAccount,ROUTES[a.browser]))fail('original routed owner mismatch');return identity(p,a)}
 async function routeFor(wanted){const r=await io.read(routePath);if(!roleEq(parse(r),ROUTES.edge))fail('default Edge route not verified');originalRoute=r;expectedRoute=ROUTES[wanted.browser];if(!accountEq(expectedRoute,wanted))fail('wrong route');if(wanted.browser==='chrome')await io.atomic(routePath,Buffer.from(JSON.stringify(expectedRoute)))}
 async function routeCheck(wanted){if(!roleEq(await json(routePath),ROUTES[wanted.browser]))fail('route changed')}
 async function close(){if(!originalRoute)return;if(!roleEq(await json(routePath),expectedRoute))fail('route changed externally; keep original evidence');await io.atomic(routePath,originalRoute);originalRoute=null}
 async function save(c,e){const raw=Buffer.from(JSON.stringify(e)),digest=hash(raw);await io.mkdir(join(root,'evidence'));const p=join(root,'evidence','normal-'+digest+'.json');if(await io.missing(p))await io.atomic(p,raw);if(hash(await io.read(p))!==digest)fail('normal evidence drift');c.sourceReceiptSha256=digest;receipts.set(digest,{path:p,e});return c}
 async function comment(r){
  await idle();await limits('comments');if(!roleEq(await json(routePath),ROUTES.edge))fail('default route not verified');
  // Reuse the previous autopilot HELP/COMMENT query vocabulary, without
  // its extra searches or old publishing policy. A stable slot has one page.
  const day=Math.floor(Date.parse(r.slot.slice(0,10)+'T00:00:00Z')/86400000);
  const anchor=Math.floor(Date.parse('2026-12-30T00:00:00Z')/86400000);
  if(!Number.isSafeInteger(day))fail('invalid comment discovery slot date');
  const queries=r.slot.endsWith('-chrome')?['面试 怎么准备','RAG 评测']:['实习 请教','Agent 项目 怎么做'];
  const hourlyQueries=['实习 请教','Agent 项目 怎么做','面试 怎么准备','RAG 评测','简历 求建议','LangGraph','秋招 怎么复习','Agent 工具调用'];
  const hour=r.slot.match(/-comment-(\d{2})$/u);
  const query=hour?hourlyQueries[((day-anchor+Number(hour[1])+(r.sourceTries??1)-1)%hourlyQueries.length+hourlyQueries.length)%hourlyQueries.length]:queries[((day-anchor)%queries.length+queries.length)%queries.length];
  const search=await io.run(['nowcoder','ops','search','--query',query,'--limit','10']);
  if(!Array.isArray(search.candidates)||search.candidates.length>10)fail('invalid source search');
  const choices=search.candidates.filter(c=>urlOk(c.url)&&c.sourceId===sourceId(c.url)&&safeText(c.title)&&!/内推|招聘/u.test(c.title)&&Number.isFinite(Date.parse(c.publishedAt))&&now()-Date.parse(c.publishedAt)>=0&&!reserved({sourceUrl:c.url},r));
  const seen=new Set(),rejected={source:0,own:0,used:0,context:0};
  for(const x of choices){
  if(seen.has(x.sourceId))continue;
  if(seen.size){await idle();await limits('comments');}
  seen.add(x.sourceId);
  const index=(await io.run(['collect',x.url,'--wait','60000'],{raw:true})).trim();
  if(!beneath(library,index)||!index.endsWith('/index.md')||!dirname(index).split('/').at(-1).startsWith(x.sourceId+'-'))fail('original collection path mismatch');
  const sourcePath=join(dirname(index),'source.json'),raw=await io.read(sourcePath),d=parse(raw).document;
  if(!d||d.source!=='nowcoder'||d.canonicalUrl!==x.url)fail('original collected source identity mismatch');
  if(!safeText(d.title)||!safeText(d.text)||!safeText(d.author)||/^(匿名|未知|不详|unknown|anonymous)(用户)?$/iu.test(norm(d.author))||!Array.isArray(d.images)||d.images.length||d.sourceMetadata?.authorUidEvidence!=='visible_main_post_profile_anchor'||!/^\d{1,20}$/u.test(String(d.sourceMetadata?.authorUid??''))){rejected.source++;continue;}
  const add=await io.run(['nowcoder','ops','add','--source',x.sourceId]);if(add.entry?.id!=='ops-'+x.sourceId||add.entry.canonicalUrl!==x.url)fail('original operation identity mismatch');
  if(add.entry.status!=='queued'||add.entry.publicationAttempts?.length){rejected.used++;continue;}
  // Real Edge probe while original default route is still held. Chrome's
  // account probe uses only its existing article socket, never Edge.
  const ed=await commentOwner(add.entry.id,ROUTES.edge),ch=await chrome();
  if([ed,ch].some(p=>p.userId===String(d.sourceMetadata.authorUid)||norm(p.nickname)===norm(d.author))){rejected.own++;continue;}
  await routeFor(r.account);await routeCheck(r.account);await commentOwner(add.entry.id,r.account);
  const context=await io.run(['nowcoder','ops','context','--id',add.entry.id,'--pages','1']),c=context.sourceUntrusted;
  if(context.id!==add.entry.id||!sha(context.contextHash)||!sha(context.conversationHash)||c.sourceUrl!==x.url||!c.post||norm(c.post.title)!==norm(d.title)||compact(c.post.body)!==compact(d.text)||now()-Date.parse(c.readAt)<0||now()-Date.parse(c.readAt)>1800000)fail('original context identity/coverage snapshot drift');
  if(!coverage(c)||!managedReplyClear(c,r.legacy,[ed.nickname,ch.nickname])){rejected.context++;await close();continue;}
  const opPath=join(config,'nowcoder-operations',context.id+'.json'),op=await json(opPath);
  if(op.id!==context.id||op.sourceId!==x.sourceId||op.status!=='queued'||op.revision!==context.revision||op.contextHash!==context.contextHash||op.conversation?.hash!==context.conversationHash||op.publicationAttempts?.length)fail('original stored context drift');
  const material=c.comments.length?[c.post.body,'已完整观察的匿名评论（只作语境，不冒充作者；anchor仍取原帖正文）：',...c.comments.map(x=>(x.isAuthor?'楼主：':'其他评论：')+x.text)].join('\n'):c.post.body;
  if(!safeText(material)){rejected.context++;await close();continue;}
  const candidate={schemaVersion:1,kind:'reply',sourceUrl:x.url,aliases:[],material,materialSha256:hash(material),sourceReceiptSha256:'',approvedForModel:true,sourceReview:'verified_public',scope:'non_promotional',title:c.post.title,context:{titleState:'present',commentsComplete:true,hasImages:false,...(c.comments.length?{managedReplyClear:true,visibleCommentAuthorIdentity:'unknown'}:{noOwnReply:true}),noOwnSource:true,observedAt:c.readAt,contextSha256:context.conversationHash}};
  return [await save(candidate,{schemaVersion:1,kind:'normal_plugin_public_source',basis:'original_plugin_observed_source_not_human_receipt',sourceUrl:x.url,sourceId:x.sourceId,sourcePath,sourceSha256:hash(raw),opPath,operationId:context.id,revision:context.revision,contextHash:context.contextHash,conversationHash:context.conversationHash,observedAt:c.readAt,authorStableUidVerified:true,authorUidSha256:hash(String(d.sourceMetadata.authorUid)),authorDisplayNameDifferent:true,priorOwnSourceExcluded:true,observedComments:c.comments.length,managedReplyClear:true,visibleCommentAuthorIdentity:c.comments.length?'unknown':'no_comments',materialSha256:candidate.materialSha256})];
  }
  if(seen.size){const message='已查'+seen.size+'条，原文/作者UID/图片不合格'+rejected.source+'，本人来源'+rejected.own+'，既有机会/发送'+rejected.used+'，语境不足'+rejected.context+'；无合格候选，未发送';if(policy.scope==='hourly_non_promotional_operations')throw Object.assign(Error(message),{code:'NORMAL_SOURCE_EMPTY'});fail(message);}
  return [];
 }
 // Use only the existing approved hot-topic pool (the Skill pins its file
 // and observation). No fabricated interview terminal, no separate feed.
 async function hotDiscussion(r){
  if(!hotEvidenceSha256)return [];
  const skillPath=join(home,'.codex','skills','ops-writing-guardrails','references','hot-post-evidence.md'),skill=await io.read(skillPath);
  if(hash(skill)!==hotEvidenceSha256)fail('approved hot evidence changed');
  const live=policy.scope==='hourly_non_promotional_operations';let candidates,poolPath,poolSha;
  if(live){
   // Reuse the original autopilot's public hot-list discovery. Every item
   // must still pass the same canonical plugin detail-capture gates below.
   const list=await io.hotList(),observedAt=new Date(now()).toISOString();
   if(!Array.isArray(list)||list.length>20)fail('invalid original hot list');
   const prior=new Set(r.priorCheckedSourceIds??[]);
   candidates=list.map((x,i)=>({...x,rank:i+1,observedAt,heat:'当前公开热榜观察，第'+(i+1)+'项'+(Number.isFinite(x.hot)&&x.hot>1?'，平台热度'+x.hot:''),conflict:'围绕当前公开讨论的实际题名：'+x.title+'，只讨论一般条件或选择，不当作亲历'}))
    .filter(x=>urlOk(x.url)&&x.sourceId===sourceId(x.url)&&safeText(x.title)&&x.title.length<=120&&!prior.has(x.sourceId)&&!reserved({sourceUrl:x.url},r));
  }else{
  const pins=[...skill.toString().matchAll(/\[topic-import-final\.private\.json\]\(([^)]+)\)，SHA256 `([a-f0-9]{64})`/gu)];
  if(pins.length!==1||!beneath(join(home,'Documents','Codex'),pins[0][1]))return [];
  ;[,poolPath,poolSha]=pins[0];const poolBytes=await io.read(poolPath);
  if(hash(poolBytes)!==poolSha)fail('approved hot pool changed');
  const pool=parse(poolBytes);if(!Array.isArray(pool)||pool.length>100)return [];
  candidates=pool.filter(x=>urlOk(x.url)&&/^https:\/\/www\.nowcoder\.com\/discuss\/\d+$/u.test(x.url)&&safeText(x.title)&&safeText(x.conflict)&&safeText(x.heat)&&Number.isFinite(Date.parse(x.observedAt))&&Date.parse(x.observedAt)<=now()&&!/本人既有|本账号旧帖/u.test(x.heat)&&!reserved({sourceUrl:x.url},r));
  }
  const seen=new Set();
  for(const x of candidates.slice(0,5)){
   if(seen.has(x.url))continue;seen.add(x.url);
   await idle('articles');await limits('articles');
   const index=(await io.run(['collect',x.url,'--wait','60000'],{raw:true})).trim(),sid=sourceId(x.url);
   if(!beneath(library,index)||!index.endsWith('/index.md')||!dirname(index).split('/').at(-1).startsWith(sid+'-'))fail('original hot source path mismatch');
   const sourcePath=join(dirname(index),'source.json'),raw=await io.read(sourcePath),d=parse(raw).document;
   if(!d||d.source!=='nowcoder'||d.canonicalUrl!==x.url)fail('original hot source identity mismatch');
   if(!safeText(d.title)||!safeText(d.text)||!safeText(d.author)||d.truncated||d.sourceMetadata?.contentAccess!=='full'||!Array.isArray(d.images)||d.images.length||d.sourceMetadata?.authorUidEvidence!=='visible_main_post_profile_anchor'||!/^\d{1,20}$/u.test(String(d.sourceMetadata?.authorUid??''))||Object.values(ROUTES).some(a=>a.accountId===String(d.sourceMetadata.authorUid)))continue;
   const material=['已核真实公开讨论原文（不要冒充作者或复述私人身份）：',d.text,(live?'当前榜单观察：':'历史观察：')+x.observedAt+'；'+x.heat,'独立观点方向（不是实际作者事实）：'+x.conflict].join('\n');
   if(!safeText(material))continue;
   const writerBrief=['已核选题矛盾与事实边界：'+x.conflict,'观察时间：'+x.observedAt+(live?'（仅本次榜单观察，不声称原作者经历、招聘事实或具体结果）':'（仅历史观察，不声称今日热榜；原作者自述或一般建议不当独立事实）')].join('\n');
   if(!safeText(writerBrief))continue;
   const c={schemaVersion:1,kind:'discussion',sourceUrl:x.url,aliases:[],material,materialSha256:hash(material),writerBrief,sourceReceiptSha256:'',approvedForModel:true,sourceReview:'verified_public',scope:'non_promotional',title:x.title};
   return [await save(c,{schemaVersion:1,kind:live?'normal_live_hot_discussion':'normal_existing_hot_discussion',basis:live?'original_public_hot_list_and_plugin_read':'approved_shared_hot_pool_and_original_plugin_read',sourceUrl:x.url,sourceId:sid,sourcePath,sourceSha256:hash(raw),authorUidSha256:hash(String(d.sourceMetadata.authorUid)),skillPath,skillSha256:hotEvidenceSha256,...(live?{observation:{rank:x.rank,title:x.title,sourceUrl:x.url,sourceId:sid,observedAt:x.observedAt,...(Number.isFinite(x.hot)&&x.hot>1?{hot:x.hot}:{}),...(Number.isFinite(Date.parse(x.publishedAt))?{publishedAt:x.publishedAt}:{})}}:{poolPath,poolSha256:poolSha}),observedAt:x.observedAt,writerBriefSha256:hash(writerBrief),materialSha256:c.materialSha256})];
  }
  if(live)throw Object.assign(Error('当前热榜发现'+candidates.length+'条，已核'+seen.size+'条，无合格新候选，未发送'),{code:'NORMAL_SOURCE_EMPTY',checkedSourceIds:[...seen].map(sourceId)});
  return [];
 }
 async function independentArticle(r){
  // Reuse Data Collector's existing public-capture catalogue, not the
  // unrelated site publication queue. Filter metadata before reading sources.
  const catalog=join(library,'_catalog','index.json');
  if(await io.missing(catalog))return [];
  const rows=await json(catalog,8*1024*1024);if(!Array.isArray(rows))return [];
  const seen=new Set();let fresh=0;
  const choices=rows.filter(x=>x?.source==='nowcoder'&&urlOk(x.url)&&x.id===sourceId(x.url)&&singleRound(x.title)&&/Agent|AI|大模型|全栈|后端/iu.test(x.title)&&safeText(x.title)&&!reserved({sourceUrl:x.url},r)&&typeof x.relativePath==='string'&&!isAbsolute(x.relativePath)&&!x.relativePath.split('/').includes('..')&&x.relativePath.startsWith('牛客网/')&&x.relativePath.endsWith('/index.md')&&dirname(x.relativePath).split('/').at(-1).startsWith(x.id+'-')).slice(0,20);
  for(const x of choices){
   if(seen.has(x.id))continue;seen.add(x.id);
   const localPath=join(library,dirname(x.relativePath),'source.json');if(!beneath(library,localPath)||await io.missing(localPath))continue;
   const old=(await json(localPath)).document;if(old?.source!=='nowcoder'||old.canonicalUrl!==x.url||old.sourceMetadata?.contentAccess!=='full'||!Array.isArray(old.images)||old.images.length||!exactCapturedOrderedGroups(old).length)continue;
   if(fresh>=3)break;fresh++;
   await idle('articles');await limits('articles');
   const index=(await io.run(['collect',x.url,'--wait','60000'],{raw:true})).trim();if(!beneath(library,index)||!index.endsWith('/index.md')||!dirname(index).split('/').at(-1).startsWith(x.id+'-'))fail('original independent interview source path mismatch');
   const sourcePath=join(dirname(index),'source.json'),raw=await io.read(sourcePath),d=parse(raw).document;
   if(d?.source!=='nowcoder'||d.canonicalUrl!==x.url||!singleRound(d.title)||!safeText(d.title)||d.title.length>50||d.truncated||d.sourceMetadata?.contentAccess!=='full'||!Array.isArray(d.images)||d.images.length||d.sourceMetadata?.authorUidEvidence!=='visible_main_post_profile_anchor'||!/^\d{1,20}$/u.test(String(d.sourceMetadata.authorUid??''))||Object.values(ROUTES).some(a=>a.accountId===String(d.sourceMetadata.authorUid))||!Number.isFinite(Date.parse(d.publishedAt))||Date.parse(d.publishedAt)>now())continue;
   const proof=exactCapturedOrderedGroups(d);if(!proof.length)continue;
   const groups=proof.map(q=>q.sourceLiteral),date=new Date(Date.parse(d.publishedAt)+8*3600000).toISOString().slice(0,10),note='原帖发布于 '+date+'，以下按原记录 '+groups.length+' 组顺序列题。';
   const material=['真实单场原帖（非本人亲历，不声称网站入库或当日面试）：',...groups].join('\n');if(!safeText(material))continue;
   const c={schemaVersion:1,kind:'interview',sourceBasis:'independent_captured_single_round',sourceUrl:x.url,aliases:[],material,materialSha256:hash(material),sourceReceiptSha256:'',approvedForModel:true,sourceReview:'verified_public',scope:'non_promotional',title:d.title,sourceNote:note,questionGroups:groups};
   return [await save(c,{schemaVersion:1,kind:'normal_independent_interview_source',basis:'original_public_capture_ordered_list_exact',sourceUrl:x.url,sourceId:x.id,sourcePath,sourceSha256:hash(raw),authorUidSha256:hash(String(d.sourceMetadata.authorUid)),publishedAt:d.publishedAt,sourceNote:note,groupProof:proof,materialSha256:c.materialSha256})];
  }
  return [];
 }
 async function article(r){
  await idle('articles');await limits('articles');await chrome();
  // Preserve independently approved discussions. A historical human-review
  // interview receipt is not proof of raw question groups for normal mode.
  // Prioritize its source only through the same independently pinned raw ledger.
  const queued=(await queuedArticles()).filter(c=>['interview','discussion'].includes(c.kind)&&!reserved(c,r));
  const hourly=policy.scope==='hourly_non_promotional_operations', morning=hourly&&r.slot.endsWith('-article-am');
  const existing=morning?undefined:queued.find(c=>c.kind==='discussion');
  if(existing){const p=join(root,'evidence',existing.sourceReceiptSha256+'.json');if(hash(await io.read(p))!==existing.sourceReceiptSha256)fail('source receipt drift');receipts.set(existing.sourceReceiptSha256,{path:p,e:{kind:'normal_existing_public_source',sourceSha256:existing.sourceReceiptSha256}});return [existing]}
  if(!morning){const hot=await hotDiscussion(r);if(hot.length)return hot;if(hourly)return [];}
  const independent=await independentArticle(r);if(independent.length)return independent;
  const s=await json(statePath),pin=s.collectorIdentityProjection;
  // Article selection uses an independently verified publication snapshot. The
  // collector's active runtime pin is unrelated: only this exact article may
  // proceed when its current public bytes still match its reviewed binding,
  // original groups and end-to-end terminal evidence below.
  if(!pin||!sha(s.sourceHistorySha256)||!sha(pin.sha256))return [];
  const h=await ref({path:s.sourceHistoryPath,sha256:s.sourceHistorySha256}),pr=await ref(pin),snapshot=pin.publishedInventory?.snapshot;
  const reviewedCommit=pr.published?.commit;
  if(!/^[a-f0-9]{40}$/u.test(reviewedCommit??'')||pin.publishedInventory?.commit!==reviewedCommit||!Array.isArray(pr.bindings)||!beneath(reports,snapshot))return [];
  if(!beneath(reports,pin.auditPath))return [];const audit=await json(pin.auditPath);if(audit.complete!==true||audit.publishedCommit!==reviewedCommit||audit.articles!==pr.bindings.length||audit.verifiedArticles!==audit.articles||audit.identities!==Object.keys(h.records??{}).length||!Array.isArray(audit.issues)||audit.issues.length||audit.projectionSha256!==undefined&&audit.projectionSha256!==pin.sha256)return [];
  const treeBytes=await io.read(join(snapshot,'interview','_tree.json'));if(hash(treeBytes)!==pr.published.treeSha256)return [];
  const priority=new Set(queued.filter(c=>c.kind==='interview').map(c=>c.sourceUrl));
  const tree=parse(treeBytes),records=Object.entries(h.records??{}).filter(([,x])=>x.status==='published'&&x.source==='nowcoder'&&urlOk(x.url)&&x.originalBodyEvidenceFile&&sha(x.originalBodySha256)&&x.sourceReviewPath&&['A','B'].includes(x.evidenceGrade)).sort((a,b)=>Number(priority.has(b[1].url))-Number(priority.has(a[1].url))||String(b[1].publishedAt).localeCompare(String(a[1].publishedAt)));
  for(const [sid,x] of records){
   const b=pr.bindings.find(b=>b.articleKey===x.articleKey&&b.sourceIds?.length===1&&b.sourceIds[0]===sid&&b.review?.status==='verified'),leaf=treeLeaf(tree,x.articleKey);
   if(!b||!leaf||!singleRound(leaf.label)||!sha(b.articleSha256)||!x.publicFiles?.includes(b.path)||!/^interview\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+\.md$/u.test(b.path))continue;
   const aliases=['https://font-end-journey-resources.oss-cn-hangzhou.aliyuncs.com/'+b.path,'https://www.agent-journey.cn/interview?activeKey='+x.articleKey];if(reserved({sourceUrl:x.url,aliases},r))continue;
   const br=await ref(b.review.receipt),bind=br.entries?.find(v=>v.articleKey===x.articleKey);if(br.schemaVersion!==1||br.kind!=='nowcoder-source-binding-review'||!br.reviewer||!br.reviewedAt||!bind||bind.path!==b.path||bind.decision!=='verified'||bind.articleSha256!==b.articleSha256||bind.sourceIds?.length!==1||bind.sourceIds[0]!==sid||bind.sourceSha256?.[sid]!==x.originalBodySha256)continue;
   if(!x.publicationReceipt)continue;const t=await ref(x.publicationReceipt);if(!['end_to_end_verified','verified_end_to_end_same_commit'].includes(t.status)||!t.articleKeys?.includes(x.articleKey)||!t.sourceIds?.includes(sid)||!(t.databaseVerified>0))continue;const sr=[...(t.sourceReviews??[]),t.evidence?.sourceReview].find(v=>v?.path===x.sourceReviewPath);if(!sr||!t.evidence?.questionLedger)continue;const review=await ref(sr),approvedLedger=await ref(t.evidence.questionLedger);
   const source=await ref({path:x.originalBodyEvidenceFile,sha256:x.originalBodySha256}),d=source.document;if(d?.canonicalUrl!==x.url||!singleRound(d.title)||!Array.isArray(d.images)||d.images.length)continue;
   if(!beneath(reports,x.sourceReviewPath))continue;
   if(!(review.status==='approved'||review.eligible===true)||review.sourceId!==sid||review.canonicalUrl&&review.canonicalUrl!==x.url)continue;
   const local=await io.read(join(snapshot,b.path)),pub=await io.publicBody(b.path);if(hash(local)!==b.articleSha256||hash(pub)!==b.articleSha256)continue;
   const groups=exactLedgerGroups(d.text,approvedLedger,sid,x.articleKey,exactSingleRoundGroups(pub.toString())),title=leaf.label.split(/[：:]/u)[0].trim();if(!groups.length||!safeText(title)||!singleRound(title)||title.length>50)continue;
   const prior=queued.filter(q=>q.kind==='interview'&&q.sourceUrl===x.url);if(prior.some(q=>!Array.isArray(q.questionGroups)||q.questionGroups.length!==groups.length||q.questionGroups.some((v,i)=>norm(v)!==norm(groups[i]))))continue;
   const material=['已发布单场面经，原题顺序如下：',...groups].join('\n');if(!safeText(material))continue;
   const c={schemaVersion:1,kind:'interview',sourceUrl:x.url,aliases,material,materialSha256:hash(material),sourceReceiptSha256:'',approvedForModel:true,sourceReview:'verified_public',scope:'non_promotional',title,sourceNote:groups.some(q=>/题干未记录|题面未记录|题面缺失|具体内容未记录/u.test(q))?'原记录中标出的缺失题干不补写。':'',questionGroups:groups};
   return [await save(c,{schemaVersion:1,kind:'normal_published_interview_source',basis:'existing_authoritative_publication_and_verified_binding',sourceUrl:x.url,sourceId:sid,articlePath:b.path,articleSha256:b.articleSha256,sourceReviewPath:x.sourceReviewPath,sourceReviewSha256:sr.sha256,historyPath:s.sourceHistoryPath,historySha256:s.sourceHistorySha256,projectionPath:pin.path,projectionSha256:pin.sha256,reviewedPublicationCommit:reviewedCommit,questionLedger:t.evidence.questionLedger,sourcePath:x.originalBodyEvidenceFile,sourceSha256:x.originalBodySha256,materialSha256:c.materialSha256})];
  }
  return [];
 }
 async function prepare(r){return await(r.kind==='comments'?comment(r):article(r))}
 async function preflight(a,c){
  const item=receipts.get(c.sourceReceiptSha256);if(!item||hash(await io.read(item.path))!==c.sourceReceiptSha256)return null;
  const e=item.e;await idle(a.kind);await limits(a.kind);
  if(e.kind==='normal_existing_public_source'){
   const found=(await queuedArticles()).find(x=>x.sourceReceiptSha256===c.sourceReceiptSha256);if(!found||JSON.stringify(found)!==JSON.stringify(c))return null;await chrome();
  }else if(e.kind==='normal_live_hot_discussion'){
   const raw=await io.read(e.sourcePath);if(hash(raw)!==e.sourceSha256)return null;const d=parse(raw).document;
   if(hash(await io.read(e.skillPath))!==e.skillSha256||hash(String(c.writerBrief??''))!==e.writerBriefSha256||hash(c.material)!==e.materialSha256||d?.canonicalUrl!==c.sourceUrl||e.observation?.sourceUrl!==c.sourceUrl||e.observation?.sourceId!==sourceId(c.sourceUrl)||d.sourceMetadata?.authorUidEvidence!=='visible_main_post_profile_anchor'||hash(String(d.sourceMetadata?.authorUid))!==e.authorUidSha256)return null;await chrome();
  }else if(e.kind==='normal_existing_hot_discussion'){
   if(hash(await io.read(e.sourcePath))!==e.sourceSha256||hash(await io.read(e.skillPath))!==e.skillSha256||hash(await io.read(e.poolPath))!==e.poolSha256||hash(String(c.writerBrief??''))!==e.writerBriefSha256)return null;await chrome();
  }else if(e.kind==='normal_independent_interview_source'){
   const raw=await io.read(e.sourcePath);if(hash(raw)!==e.sourceSha256)return null;const d=parse(raw).document,proof=exactCapturedOrderedGroups(d);
   if(c.kind!=='interview'||c.sourceBasis!=='independent_captured_single_round'||c.aliases.length||c.sourceNote!==e.sourceNote||d?.canonicalUrl!==c.sourceUrl||d.title!==c.title||hash(String(d.sourceMetadata?.authorUid))!==e.authorUidSha256||d.publishedAt!==e.publishedAt||JSON.stringify(proof)!==JSON.stringify(e.groupProof)||JSON.stringify(proof.map(q=>q.sourceLiteral))!==JSON.stringify(c.questionGroups)||hash(c.material)!==e.materialSha256)return null;
   await chrome();
  }else{
   if(hash(await io.read(e.sourcePath))!==e.sourceSha256)return null;
   if(a.kind==='comments'){
    await routeCheck(a.account);await commentOwner(e.operationId,a.account);const op=await json(e.opPath);
    if(op.id!==e.operationId||op.revision!==e.revision||op.contextHash!==e.contextHash||op.conversation?.hash!==e.conversationHash||op.status!=='queued'||op.publicationAttempts?.length||!coverage(op.conversation.snapshot)||now()-Date.parse(e.observedAt)>1800000||now()-Date.parse(e.observedAt)<0||!op.conversation.snapshot.post.body.includes(a.draft.anchor))return null;
   }else{await chrome();if(hash(await io.read(e.historyPath))!==e.historySha256||hash(await io.read(e.projectionPath))!==e.projectionSha256||hash(await io.read(e.sourceReviewPath))!==e.sourceReviewSha256||hash(await io.read(e.questionLedger.path))!==e.questionLedger.sha256||hash(await io.publicBody(e.articlePath))!==e.articleSha256)return null;}
  }
  prepared={id:a.id,source:c.sourceReceiptSha256,draft:a.draftSha256,e};return {ok:true,account:a.account,draftSha256:a.draftSha256,sourceReceiptSha256:c.sourceReceiptSha256};
 }
 async function send({attempt:a,candidate:c,key}){
  if(!prepared||prepared.id!==a.id||prepared.source!==c.sourceReceiptSha256||prepared.draft!==a.draftSha256||a.workflowMode!=='future_normal'||a.publicationKey!==key||!safeText(a.draft.body))fail('normal send not preflighted');
  const e=prepared.e,p=join(root,'evidence','normal-draft-'+a.id+'.json');await idle(a.kind);await limits(a.kind);
  if(a.kind==='comments'){
   await routeCheck(a.account);await commentOwner(e.operationId,a.account);
   await io.atomic(p,Buffer.from(JSON.stringify({schemaVersion:1,opportunityId:e.operationId,revision:e.revision,contextHash:e.contextHash,conversationHash:e.conversationHash,drafts:{primary:a.draft.body,alternative:a.draft.body,tone:'contextual',anchor:a.draft.anchor,notes:'未来正常槽：原插件完整语境，原管理台账未见本人回复；独立双审；非推广。'}})));
   const saved=await io.run(['nowcoder','ops','draft','--file',p]),v=saved.entry;
   if(v?.id!==e.operationId||v.status!=='drafted'||v.contextHash!==e.contextHash||v.revision!==e.revision+1||v.publicationAttempts?.length)fail('original comment draft changed');
   const stored=await json(e.opPath);if(stored.drafts?.primary!==a.draft.body||stored.drafts.anchor!==a.draft.anchor||stored.draftConversationHash!==e.conversationHash)fail('stored comment draft drift');
   const x=await io.run(['nowcoder','ops','publish','--id',v.id,'--revision',String(v.revision),'--key',key,'--browser',a.account.browser,'--account',a.account.accountId,'--since',ROUTES[a.account.browser].since,'--send']),ap=x.publication;
   if(ap?.state!=='published'||ap.evidence!=='observed'||ap.key!==key||!roleEq(ap.commentAccount,ROUTES[a.account.browser]))return {publication:ap};
   const y=await io.run(['nowcoder','ops','verify','--id',v.id,'--key',key,'--pages','1']),vp=y.publication;
   return {publication:{...ap,account:ap.commentAccount},verification:{...vp,account:vp?.commentAccount}};
  }
  await chrome();
  const d={schemaVersion:1,title:a.draft.title,body:a.draft.body,browser:a.account.browser,accountId:a.account.accountId,provenance:'compiled',sourceUrls:[c.sourceUrl,...c.aliases]};
  await io.atomic(p,Buffer.from(JSON.stringify(d)));
  const x=await io.run(['nowcoder','articles','draft','--file',p]),v=x.entry;
  if(!v?.id||v.status!=='draft'||v.browser!==a.account.browser||v.accountId!==a.account.accountId||v.title!==d.title||v.publicationAttempts?.length)fail('original article draft changed');
  const preview=await io.run(['nowcoder','articles','preview','--id',v.id]),pe=preview.entry;
  if(pe?.id!==v.id||pe.title!==d.title||pe.body!==d.body||pe.contentHash!==v.contentHash||pe.preview?.identity?.userId!==a.account.accountId||pe.preview.contentHash!==pe.contentHash||pe.publicationAttempts?.length)fail('original article preview not exact');
  const p1=await io.run(['nowcoder','articles','publish','--id',pe.id,'--revision',String(pe.revision),'--key',key,'--browser',a.account.browser,'--account',a.account.accountId,'--send']),ap=p1.publication,ar=p1.receipt;
  if(ap?.state!=='published'||ap.evidence!=='observed'||ap.key!==key||ar?.accountId!==a.account.accountId||ar.title!==d.title||norm(ar.body)!==norm(d.body)||ar.url!==ap.postUrl)return {publication:ap};
  const p2=await io.run(['nowcoder','articles','verify','--id',v.id,'--key',key]),vp=p2.publication,vr=p2.receipt;
  if(vr?.accountId!==a.account.accountId||vr.title!==d.title||norm(vr.body)!==norm(d.body)||vr.url!==vp?.postUrl)return {publication:ap,verification:vp};
  return {publication:{...ap,account:a.account},verification:{...vp,account:a.account}};
 }
 return {policy,admit,prepare,preflight,send,close};
}
