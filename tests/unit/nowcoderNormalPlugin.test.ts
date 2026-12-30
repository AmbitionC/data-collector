import {describe,it,expect} from 'vitest';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// @ts-expect-error isolated ESM CLI
import {createNormalPluginAdapter,exactSingleRoundGroups,exactLedgerGroups,exactCapturedOrderedGroups} from '../../scripts/nowcoder-normal-plugin.mjs';
// @ts-expect-error isolated ESM CLI
import {runReviewTick,hashText,validateCandidate,legacyReservations} from '../../scripts/nowcoder-review-queue.mjs';
const time=Date.parse('2026-12-29T03:15:00Z'), now=()=>time;
const edge={browser:'edge',accountId:'154061340',since:'2026-12-26T07:42:10.359Z'};
const chrome={browser:'chrome',accountId:'544222414',since:'2026-11-25T15:01:47.000Z'};
const url='https://www.nowcoder.com/discuss/123456',sid=hashText(url).slice(0,12), id='ops-'+sid;
const body='切换商圈后旧请求仍可能返回，怎样更新结果？',title='Agent 面试后的疑问',anchor='切换商圈后旧请求仍可能返回';
const policy={schemaVersion:1,mode:'future_normal_authorized',ownerApprovalMessageId:'fixture-owner-message',approvedAt:'2026-12-28T14:00:00Z',effectiveDate:'2026-12-29',scope:'three_daily_non_promotional_slots'};
const ledger=()=>({commentsState:{schemaVersion:1,inflight:null,excluded:{}},articlesState:{schemaVersion:1,inflight:null,used:[]},operations:[],articles:[]});
const bundle={paths:[{name:'guardrails',sha256:'a'.repeat(64)}],text:'fixture approved skill'};
const writer={model:'gemini-4-neon-xhigh',status:'SUCCESS',conversationId:'writer-1',responseSha256:'a'.repeat(64)};
const reviewer={model:'gemini-4-neon-xhigh',status:'SUCCESS',conversationId:'reviewer-2',responseSha256:'b'.repeat(64)};
function fixture(fault:string){
 const home='/synthetic/home', root=home+'/.data-collector/nowcoder-review-only/test', route=home+'/.data-collector/nowcoder-autopilot/comments.route.json',op=home+'/.data-collector/nowcoder-operations/'+id+'.json',source=home+'/Documents/data-collector/牛客网/'+sid+'-fixture/source.json';
 const files=new Map<string,Buffer>(), calls:string[][]=[];let sends=0;
 const set=(p:string,x:any)=>files.set(p,Buffer.from(JSON.stringify(x)));
 set(route,edge);
 set(source,{document:{source:'nowcoder',canonicalUrl:url,title,text:body,author:fault==='own-source'?'edge fixture':'external fixture',images:[],sourceMetadata:fault==='missing-author-uid'?{}:{authorUid:['own-source','renamed-own-source'].includes(fault)?edge.accountId:'777777',authorUidEvidence:'visible_main_post_profile_anchor'}}});
 const hasComments=['nonzero-comments','known-own-reply','known-own-text','own-name-visible','incomplete-comments','comment-images','missing-ledger'].includes(fault);
 const replyUrl='https://www.nowcoder.com/discuss/comment/123';
 const context={sourceUrl:url,readAt:new Date(time).toISOString(),post:{title,body,images:[]},comments:hasComments?[{url:replyUrl,parentUrl:null,text:fault==='own-name-visible'?'edge fixture 也回复过了':'已有评论讨论缓存',images:fault==='comment-images'?['https://example.com/image.png']:[],isAuthor:false,likes:null}]:[],coverage:{complete:fault!=='incomplete-comments',hasMore:fault==='incomplete-comments',total:hasComments?1:0,observed:hasComments?1:0,limitations:[]}};
 const opEntry={id,sourceId:sid,status:'queued',revision:2,canonicalUrl:url,contextHash:'c'.repeat(64),conversation:{hash:'d'.repeat(64),snapshot:context},publicationAttempts:[]};
 const badUrl='https://www.nowcoder.com/discuss/123457',badId=hashText(badUrl).slice(0,12),badPath=home+'/Documents/data-collector/牛客网/'+badId+'-fixture/source.json';
 if(['first-ineligible','first-network','all-ineligible'].includes(fault))set(badPath,{document:{source:'nowcoder',canonicalUrl:badUrl,title,text:body,author:'external',images:[{}],sourceMetadata:{}}});
 const who=(a:any)=>({userId:a.accountId,nickname:a.browser+' fixture',profileUrl:'https://www.nowcoder.com/users/'+a.accountId,observedAt:new Date(time).toISOString()});
 const io={
  read:async(p:string)=>{const v=files.get(p);if(!v)throw Error('missing '+p);return v},
  missing:async(p:string)=>fault==='collection-busy'&&p.endsWith('collection.lock')?false:!files.has(p),
  atomic:async(p:string,b:Buffer)=>{files.set(p,b)},
  mkdir:async()=>{}, health:async()=>({ok:true,version:'fixture',nowcoderOperationsActive:false,nowcoderArticlesActive:false,directedRunActive:false}),
  run:async(args:string[],opts?:any)=>{calls.push(args);const a=args[2];
   if(a==='recovery')return {status:'ready',requiresUser:fault==='verification',canPrepareNewWork:true};
   if(a==='limits')return {verification:null,policy:{minIntervalMs:120000,maxPerHour:2,maxPer24Hours:15},usage:{lastHour:fault==='hourly-recent-send'?1:0,last24Hours:1}};
   if(a==='account'){const wanted=args[1]==='articles'?chrome:JSON.parse(files.get(route)!.toString());return {kind:'account',identity:who(fault==='wrong-owner'?{...wanted,accountId:'999'}:wanted),commentAccount:wanted};}
   if(a==='search')return {candidates:[...(['first-ineligible','first-network','all-ineligible'].includes(fault)?[{sourceId:badId,url:badUrl,title,publishedAt:new Date(time-1000).toISOString()}]:[]),...(fault==='all-ineligible'?[]:[{sourceId:sid,url,title,publishedAt:new Date(time-(fault==='older-valid'?8*86400000:1000)).toISOString()}])]};
   if(args[0]==='collect'){if(args[1]===badUrl&&fault==='first-network')throw Error('network failed');return (args[1]===badUrl?badPath:source).replace('source.json','index.md')+'\n';}
   if(a==='add'){set(op,{...opEntry,revision:1});return {entry:{...opEntry,revision:1}}}
   if(a==='context'){set(op,opEntry);return {id,revision:2,contextHash:opEntry.contextHash,conversationHash:opEntry.conversation.hash,sourceUntrusted:context};}
   if(a==='draft'){const d=JSON.parse(files.get(args[4])!.toString());const e={...opEntry,status:'drafted',revision:3,drafts:d.drafts,draftConversationHash:d.conversationHash};set(op,e);if(fault==='route-switch-after-draft')set(route,chrome);return {entry:e};}
   if(a==='publish'){const active=JSON.parse(files.get(route)!.toString());if(args[args.indexOf('--browser')+1]!==active.browser||args[args.indexOf('--account')+1]!==active.accountId||args[args.indexOf('--since')+1]!==active.since)throw Error('expected owner changed');sends++;if(fault==='uncertain')throw Error('ACK lost');const account=JSON.parse(files.get(route)!.toString());return {publication:{key:args[8],state:'published',evidence:'observed',replyUrl:'https://www.nowcoder.com/discuss/comment/999',commentAccount:account}}}
   if(a==='verify'){return {publication:{key:args[6],state:'published',evidence:'observed',replyUrl:'https://www.nowcoder.com/discuss/comment/999',commentAccount:JSON.parse(files.get(route)!.toString())}}}
   throw Error('unexpected fixture '+args.join(' '));
  },publicBody:async()=>{throw Error('no external read in comment fixture')}
 };
 return {home,root,io,calls,files,route,op,get sends(){return sends}};
}
describe('one legacy useful-question search per existing slot',()=>{
 it.each([
  ['2026-12-30-am','实习 请教'],
  ['2026-12-30-chrome','面试 怎么准备'],
  ['2026-12-31-am','Agent 项目 怎么做'],
  ['2026-12-31-chrome','RAG 评测'],
 ])('keeps the original search budget and rotates %s',async(slot,query)=>{
  const f=fixture('all-ineligible');
  const a=createNormalPluginAdapter({home:f.home,root:f.root,policy,io:f.io,now});
  await expect(a.prepare({kind:'comments',slot,account:slot.endsWith('chrome')?chrome:edge,reserved:[],reservedIds:[],legacy:ledger()})).rejects.toThrow('无合格候选');
  expect(f.calls.filter(x=>x[2]==='search')).toEqual([['nowcoder','ops','search','--query',query,'--limit','10']]);
  expect(f.sends).toBe(0);
 });
});
describe('original normal plugin adapter with fake CLI only',()=>{
 it.each(['ok','chrome','own-source','renamed-own-source','missing-author-uid','route-switch-after-draft','nonzero-comments','older-valid','known-own-reply','known-own-text','own-name-visible','incomplete-comments','comment-images','missing-ledger','wrong-owner','verification','collection-busy','uncertain','first-ineligible','first-network','all-ineligible'])('uses original source/owner/coverage/normal CLI sequence (%s)',async fault=>{
  const f=fixture(fault), account=fault==='chrome'?chrome:edge,at=fault==='chrome'?Date.parse('2026-12-29T05:30:00Z'):time;
  // Fixture time is used for original evidence and current account observations.
  const a=createNormalPluginAdapter({home:f.home,root:f.root,policy,io:f.io,now});
  let c:any[]=[];try{c=await a.prepare({kind:'comments',slot:'2026-12-29-am',account,reserved:[],reservedIds:[],legacy:fault==='missing-ledger'?ledger():{...ledger(),replyUrls:fault==='known-own-reply'?['https://www.nowcoder.com/discuss/comment/123']:[],replyTexts:fault==='known-own-text'?['已有评论讨论缓存']:[]}});}catch{}
  if(['first-network','all-ineligible'].includes(fault))expect(f.calls.filter(a=>a[0]==='collect')).toHaveLength(1);
  if(fault==='first-ineligible')expect(f.calls.filter(a=>a[0]==='collect')).toHaveLength(2);
  if(!['ok','chrome','uncertain','route-switch-after-draft','first-ineligible','nonzero-comments','older-valid'].includes(fault)){expect(c).toHaveLength(0);expect(f.sends).toBe(0);await a.close();return;}
  expect(c).toHaveLength(1);expect(c[0].context.commentsComplete).toBe(true);
  expect(f.calls.find(a=>a[2]==='search')?.at(-1)).toBe('10');
  if(fault==='nonzero-comments'){expect(c[0].material).toContain('已有评论讨论缓存');expect(c[0].context.noOwnReply).toBeUndefined();expect(c[0].context.managedReplyClear).toBe(true);expect(c[0].context.visibleCommentAuthorIdentity).toBe('unknown'); expect(validateCandidate(c[0],true)).toEqual(c[0]);expect(()=>validateCandidate(c[0],false)).toThrow();}
  const draft={title,body:'旧请求取消后也要检查请求版本，防止晚到的数据覆盖新商圈。',anchor};
  const attempt={id:'a'.repeat(64),kind:'comments',account,draft,draftSha256:hashText(JSON.stringify(draft)),workflowMode:'future_normal',publicationKey:'normal-fixture-key'};
  const pre=await a.preflight(attempt,c[0]);expect(pre?.ok).toBe(true);
  if(fault==='route-switch-after-draft'){await expect(a.send({attempt,candidate:c[0],key:attempt.publicationKey})).rejects.toThrow('expected owner changed');expect(f.sends).toBe(0);await expect(a.close()).rejects.toThrow('route changed externally');return;}
  if(fault==='uncertain')await expect(a.send({attempt,candidate:c[0],key:attempt.publicationKey})).rejects.toThrow('ACK lost');
  else {const out=await a.send({attempt,candidate:c[0],key:attempt.publicationKey});expect(out?.publication?.state).toBe('published');expect(out?.verification?.evidence).toBe('observed');expect(out?.publication?.account?.accountId).toBe(account.accountId);}
  expect(f.sends).toBe(1);await a.close();expect(JSON.parse(f.files.get(f.route)!.toString())).toEqual(edge);
 });
 it('keeps managed reply URLs and exact sent text across original accounts without claiming comment authors',()=>{
   const x=legacyReservations({...ledger(),operations:[{canonicalUrl:url,sourceId:sid,status:'replied',drafts:{primary:'真实已有回复'},replyUrl:'https://www.nowcoder.com/discuss/comment/11',publicationAttempts:[{state:'published',replyUrl:'https://www.nowcoder.com/discuss/comment/12'}]}]});
   expect(x.urls).toContain(url);expect(x.replyUrls.sort()).toEqual(['https://www.nowcoder.com/discuss/comment/11','https://www.nowcoder.com/discuss/comment/12']);expect(x.replyTexts).toEqual(['真实已有回复']);
 });
 it('preserves only exact contiguous published question groups',()=>{
   expect(exactSingleRoundGroups('<summary>（1）问题一？</summary><summary>（2）问题二？</summary>')).toEqual(['问题一？','问题二？']);
   expect(exactSingleRoundGroups('<summary>（1）问题一？</summary><summary>（3）问题二？</summary>')).toEqual([]);
 });
 it('preserves original Unicode codepoint span and refuses same-group splitting or raw reorder',()=>{
  const text='1、🧪缓存锁、互斥锁区别？\n2、如何查慢查询？',groups=['🧪缓存锁、互斥锁区别？','如何查慢查询？'];
  const rows=[{sourceId:sid,articleKey:'fixture',questions:groups.map(q=>{let start=[...text.slice(0,text.indexOf(q))].length;return {sourceId:sid,sourceSpan:[start,start+[...q].length],sourceLiteral:q,publicQuestion:q}})}];
  const ledger={schemaVersion:1,kind:'interview-question-ledger',rows};
  expect(exactLedgerGroups(text,ledger,sid,'fixture',groups)).toEqual(groups);
  expect(exactLedgerGroups(text,ledger,sid,'fixture',['🧪缓存锁？','互斥锁区别？',groups[1]])).toEqual([]);
  expect(exactLedgerGroups(text,ledger,sid,'fixture',groups.slice().reverse())).toEqual([]);
 });
 it('normal future slot reserves no-eligible before a second source search',async()=>{
   const root=await mkdtemp(join(tmpdir(),'normal-provider-'));let reads=0;
   const args={root,candidates:[],legacy:ledger(),kind:'comments',slot:'2026-12-29-am',now,loadSkills:async()=>bundle,
    generate:async()=>{throw Error('no model')},review:async()=>{throw Error('no model')},
    normal:{policy,prepare:async()=>{reads++;return []},calibrate:async()=>{throw Error('no blind')},preflight:async()=>null,send:async()=>{throw Error('no send')}}};
   expect((await runReviewTick(args)).state).toBe('no_eligible');
   expect((await runReviewTick(args)).state).toBe('slot_used');expect(reads).toBe(1);
 });
});

describe('normal article original preview/receipt boundary',()=>{
 it.each(['ok','preview-drift','wrong-receipt','unknown-ack','old-source'])('only posts a new independently authorized exact article candidate (%s)',async fault=>{
  const home='/synthetic/home',root=home+'/.data-collector/nowcoder-review-only/test',files=new Map<string,Buffer>(), at=()=>Date.parse('2026-12-29T10:45:00Z');let sends=0,entry:any;
  const source=Buffer.from('synthetic independently approved source receipt'),sourceReceiptSha256=hashText(source.toString());
  const candidate={schemaVersion:1,kind:'discussion',sourceUrl:url,aliases:['https://www.agent-journey.cn/interview?activeKey=fixture'],material:'合成求职场景：两份offer，浮动部分不明。',materialSha256:hashText('合成求职场景：两份offer，浮动部分不明。'),sourceReceiptSha256,approvedForModel:true,sourceReview:'verified_public',scope:'non_promotional',title:'两份offer先看保底'};
  files.set(root+'/evidence/'+sourceReceiptSha256+'.json',source);
  const identity={userId:chrome.accountId,nickname:'chrome fixture',profileUrl:'https://www.nowcoder.com/users/'+chrome.accountId,observedAt:new Date(at()).toISOString()};
  const io={
   read:async(p:string)=>{const b=files.get(p);if(!b)throw Error('fixture missing '+p);return b},missing:async(p:string)=>!files.has(p),atomic:async(p:string,b:Buffer)=>{files.set(p,b)},mkdir:async()=>{},
   health:async()=>({ok:true,version:'fixture',nowcoderOperationsActive:false,nowcoderArticlesActive:false,directedRunActive:false}),
   publicBody:async()=>{throw Error('no external read in existing source fixture')},
   run:async(args:string[])=>{
    const a=args[2];if(a==='recovery')return {status:'ready',requiresUser:false,canPrepareNewWork:true};
    if(a==='limits')return {verification:null,policy:{minIntervalMs:120000},usage:{last24Hours:0}};
    if(a==='account')return {kind:'account',identity};
    if(a==='draft'){const d=JSON.parse(files.get(args[4])!.toString());entry={...d,id:'article-123456789abc',revision:1,status:'draft',contentHash:'c'.repeat(64),publicationAttempts:[]};return {entry};}
    if(a==='preview')return {entry:{...entry,body:fault==='preview-drift'?'tampered':entry.body,preview:{identity,contentHash:entry.contentHash}}};
    if(a==='publish'){sends++;if(fault==='unknown-ack')throw Error('lost ACK');return {publication:{state:'published',evidence:'observed',key:args[8],postUrl:'https://www.nowcoder.com/discuss/12345'},receipt:{accountId:fault==='wrong-receipt'?'999':chrome.accountId,title:entry.title,body:entry.body,url:'https://www.nowcoder.com/discuss/12345'}}}
    if(a==='verify')return {publication:{state:'published',evidence:'observed',key:args[6],postUrl:'https://www.nowcoder.com/discuss/12345'},receipt:{accountId:chrome.accountId,title:entry.title,body:entry.body,url:'https://www.nowcoder.com/discuss/12345'}};
    throw Error('unexpected fixture CLI');
   }
  };
  const a=createNormalPluginAdapter({home,root,policy,io,queuedArticles:async()=>[candidate],now:at});
  if(fault==='old-source'){await expect(a.prepare({kind:'articles',account:chrome,reserved:[url],reservedIds:[],legacy:{publishedTexts:[]}})).rejects.toThrow();expect(sends).toBe(0);return;}
  const cs=await a.prepare({kind:'articles',account:chrome,reserved:[],reservedIds:[],legacy:{publishedTexts:[]}});expect(cs).toHaveLength(1);
  const draft={title:candidate.title,body:'浮动奖金单列，先比较能确定的收入。'},attempt={id:'a'.repeat(64),kind:'articles',account:chrome,draft,draftSha256:hashText(JSON.stringify(draft)),workflowMode:'future_normal',publicationKey:'normal-fixture-key'};
  expect((await a.preflight(attempt,cs[0]))?.ok).toBe(true);
  if(fault==='preview-drift'||fault==='unknown-ack'){await expect(a.send({attempt,candidate:cs[0],key:attempt.publicationKey})).rejects.toThrow();expect(sends).toBe(fault==='unknown-ack'?1:0);}
  else{const r=await a.send({attempt,candidate:cs[0],key:attempt.publicationKey});expect(sends).toBe(1);if(fault==='ok')expect(r.verification.account.accountId).toBe(chrome.accountId);else expect(r.verification).toBeUndefined();}
 });
});

describe('normal article source uses exact independently audited evidence, not collector activation',()=>{
 it.each(['ok','stale-projection','no-active-index','older-audit-current-body','older-audit-public-drift','audit-commit-drift','comment-quota','comment-quota-verification','comment-quota-unhealthy','comment-quota-article-held','comment-min-interval','public-drift','unverified-binding','multi-round','missing-ledger','split-group','bad-span','old-queue-verified','old-queue-split','old-queue-missing-ledger'])('derives only real terminal single-round question groups (%s)',async fault=>{
  const home='/synthetic/home',root=home+'/.data-collector/nowcoder-review-only/test',reports=home+'/.data-collector/reports/nowcoder-daily-content',at=()=>Date.parse('2026-12-29T10:45:00Z');
  const files=new Map<string,Buffer>(),store=(p:string,v:any)=>{const b=Buffer.from(JSON.stringify(v));files.set(p,b);return {path:p,sha256:hashText(b.toString())}};
  const rawText='1、缓存穿透怎么办？\n2、如何检测慢查询？', rawQuestions=['缓存穿透怎么办？','如何检测慢查询？'];
  const commit='a'.repeat(40),key='baidu-base-2',path='interview/baidu/base/baidu-base-2.md',snapshot=reports+'/snapshot',source=store(reports+'/raw.json',{document:{canonicalUrl:url,title:fault==='multi-round'?'百度后端一二面':'百度后端一面',images:[],text:rawText}}),
   sourceReview=store(reports+'/source-review.json',{status:'approved',sourceId:sid,canonicalUrl:url}),
   questionLedger=store(reports+'/question-ledger.json',{schemaVersion:1,kind:'interview-question-ledger',rows:[{sourceId:sid,articleKey:key,questions:rawQuestions.map((q,i)=>{const start=[...rawText.slice(0,rawText.indexOf(q))].length;return {sourceId:sid,sourceSpan:[start+(fault==='bad-span'&&i===0?1:0),start+[...q].length],sourceLiteral:q,publicQuestion:q};})}]}),
   terminal=store(reports+'/terminal.json',{evidence:['missing-ledger','old-queue-missing-ledger'].includes(fault)?{}:{questionLedger},status:'end_to_end_verified',articleKeys:[key],sourceIds:[sid],databaseVerified:1,sourceReviews:[sourceReview]});
  const article=Buffer.from('<details><summary>（1）缓存穿透怎么办？</summary></details>\n<details><summary>（2）如何检测慢查询？</summary></details>'+(fault==='split-group'?'<details><summary>（3）额外拆组？</summary></details>':''));files.set(snapshot+'/'+path,article);
  const articleSha256=hashText(article.toString()),tree=store(snapshot+'/interview/_tree.json',[{key,isLeaf:true,label:'百度后端一面：缓存'}]);
  const review=store(reports+'/binding.json',{schemaVersion:1,kind:'nowcoder-source-binding-review',reviewer:'synthetic fixture',reviewedAt:new Date(at()).toISOString(),entries:[{articleKey:key,path,articleSha256,sourceIds:[sid],sourceSha256:{[sid]:source.sha256},decision:fault==='unverified-binding'?'not_verified':'verified'}]});
  const h=store(reports+'/history.json',{records:{[sid]:{status:'published',source:'nowcoder',url,originalBodyEvidenceFile:source.path,originalBodySha256:source.sha256,sourceReviewPath:sourceReview.path,evidenceGrade:'A',articleKey:key,publicFiles:[path],publicationReceipt:terminal,publishedAt:'2026-12-28T12:00:00Z'}}});
  const pr=store(reports+'/projection.json',{published:{commit,treeSha256:tree.sha256},bindings:[{articleKey:key,path,articleSha256,sourceIds:[sid],review:{status:'verified',receipt:review}}]});
  const audit=store(reports+'/audit.json',{complete:true,publishedCommit:fault==='audit-commit-drift'?'c'.repeat(40):commit,identities:1,articles:1,verifiedArticles:1,issues:[],projectionSha256:pr.sha256});
  store(reports+'/state.private.json',{sourceHistoryPath:h.path,sourceHistorySha256:h.sha256,collectorIdentityProjection:{...pr,refreshRequired:['stale-projection','no-active-index','older-audit-current-body','older-audit-public-drift'].includes(fault),activeLoadedCommit:fault==='no-active-index'?null:commit,currentDefaultCommit:fault.startsWith('older-audit')?'b'.repeat(40):commit,publicInventoryMatchesCurrentDefault:!fault.startsWith('older-audit'),publishedInventory:{snapshot,commit},auditPath:audit.path}});
  const io={read:async(p:string)=>{const q=files.get(p);if(!q)throw Error('fixture missing');return q},missing:async(p:string)=>!files.has(p),atomic:async(p:string,b:Buffer)=>{files.set(p,b)},mkdir:async()=>{},health:async()=>({ok:true,version:'fixture',buildId:'fixture-build',nowcoderOperationsActive:false,nowcoderArticlesActive:false,directedRunActive:false,articleRuntime:{connected:fault!=='comment-quota-unhealthy',browserFamily:'chrome',active:false,version:'fixture',buildId:'fixture-build',capabilities:['nowcoder-article-publishing-v1']}}),
   run:async(args:string[])=>args[2]==='recovery'?(fault.startsWith('comment-')?{status:'waiting',code:'PUBLISH_WAIT',requiresUser:false,canPrepareNewWork:false,verification:fault==='comment-quota-verification'?{id:'blocked'}:null,limits:{verification:null,nextAllowedAt:'2026-12-29T11:00:00Z',policy:{maxPerHour:2,maxPer24Hours:15},usage:{lastHour:fault==='comment-min-interval'?1:2,last24Hours:2}}}:{status:'ready',requiresUser:false,canPrepareNewWork:true}):args[2]==='limits'?{verification:null,nextAllowedAt:fault==='comment-quota-article-held'?'2026-12-29T11:00:00Z':null,policy:{minIntervalMs:120000},usage:{last24Hours:0}}:{kind:'account',identity:{userId:chrome.accountId,nickname:'fixture',profileUrl:'https://www.nowcoder.com/users/'+chrome.accountId,observedAt:new Date(at()).toISOString()}},
   publicBody:async()=>['public-drift','older-audit-public-drift'].includes(fault)?Buffer.from('changed'):article};
  const oldQueue=fault.startsWith('old-queue-')?[{kind:'interview',sourceUrl:url,questionGroups:fault==='old-queue-split'?['缓存穿透？','怎么办？','如何检测慢查询？']:rawQuestions}]:[];
  const a=createNormalPluginAdapter({home,root,policy,io,now:at,queuedArticles:async()=>oldQueue});
  let c:any[]=[];try{c=await a.prepare({kind:'articles',account:chrome,reserved:[],reservedIds:[],legacy:{publishedTexts:[]}});}catch(e){if(!fault.startsWith('comment-'))throw e;}
  if(['ok','stale-projection','no-active-index','older-audit-current-body','old-queue-verified','comment-quota'].includes(fault))expect(c[0]?.questionGroups).toEqual(['缓存穿透怎么办？','如何检测慢查询？']);else expect(c).toHaveLength(0);
 });
});


describe('existing approved hot topic discussion source',()=>{
 it.each(['ok','pool-drift','own-uid','image','reserved','source-drift','brief-drift','old-own','unknown-uid'])('uses only pinned pool and original public source (%s)',async fault=>{
  const home='/synthetic/home',root=home+'/.data-collector/nowcoder-review-only/test',files=new Map<string,Buffer>(),at=()=>Date.parse('2026-12-29T10:45:00Z');
  const poolPath=home+'/Documents/Codex/2026-12-28/Xhs-Feedback-Minimal/topic-import-final.private.json',skillPath=home+'/.codex/skills/ops-writing-guardrails/references/hot-post-evidence.md',sourcePath=home+'/Documents/data-collector/牛客网/'+sid+'-fixture/source.json';
  const pool=Buffer.from(JSON.stringify([{url,title:'新人如何请教',conflict:'新人独立解决与及时请教的取舍。',observedAt:'2026-12-28T14:43:22Z',heat:fault==='old-own'?'本人既有公开发布帖':'历史观察热榜，非今日'}]));
  const skill=Buffer.from('[topic-import-final.private.json]('+poolPath+')，SHA256 `'+hashText(pool.toString())+'`');
  files.set(poolPath,fault==='pool-drift'?Buffer.from('changed'):pool);files.set(skillPath,skill);
  const doc={source:'nowcoder',canonicalUrl:url,title:'新人怎样提问',text:'遇到不熟悉的问题，可以先整理具体尝试，再确认导师的可用时间。',author:'公开外部作者',images:fault==='image'?[{}]:[],sourceMetadata:{contentAccess:'full',authorUid:fault==='own-uid'?edge.accountId:fault==='unknown-uid'?undefined:'777777',authorUidEvidence:'visible_main_post_profile_anchor'}};
  files.set(sourcePath,Buffer.from(JSON.stringify({document:doc})));
  const calls:string[][]=[];const read=async(p:string)=>{if(!files.has(p))throw Error('fixture missing');return files.get(p)!;};
  const io={read,missing:async(p:string)=>!files.has(p),atomic:async(p:string,b:Buffer)=>{files.set(p,b)},mkdir:async()=>{},health:async()=>({ok:true,version:'fixture',nowcoderOperationsActive:false,nowcoderArticlesActive:false,directedRunActive:false}),publicBody:async()=>{throw Error('not needed')},
   run:async(args:string[])=>{calls.push(args);if(args[0]==='collect')return sourcePath.replace('source.json','index.md');if(args[2]==='recovery')return {status:'ready',requiresUser:false,canPrepareNewWork:true};if(args[2]==='limits')return {verification:null,policy:{minIntervalMs:120000},usage:{last24Hours:0}};if(args[2]==='account')return {kind:'account',identity:{userId:chrome.accountId,nickname:'fixture',profileUrl:'https://www.nowcoder.com/users/'+chrome.accountId,observedAt:new Date(at()).toISOString()}};throw Error('unexpected call')}};
  const a=createNormalPluginAdapter({home,root,policy,hotEvidenceSha256:hashText(skill.toString()),io,now:at});let c:any[]=[];
  try{c=await a.prepare({kind:'articles',account:chrome,reserved:fault==='reserved'?[url]:[],reservedIds:[],legacy:{publishedTexts:[]}})}catch{}
  if(!['ok','source-drift','brief-drift'].includes(fault)){expect(c).toHaveLength(0);expect(calls.some(v=>v[2]==='publish')).toBe(false);if(['pool-drift','reserved','old-own'].includes(fault))expect(calls.some(v=>v[0]==='collect')).toBe(false);return;}
  expect(c).toHaveLength(1);expect(c[0].kind).toBe('discussion');expect(c[0].material).toContain('历史观察');expect(c[0].writerBrief).toContain('新人独立解决');expect(c[0].writerBrief).not.toContain(doc.text);expect(c[0].aliases).toEqual([]);
  if(fault==='source-drift')files.set(sourcePath,Buffer.from('changed'));
  if(fault==='brief-drift')c[0].writerBrief+='伪造观点';
  const draft={title:'新人如何请教',body:'先说明已经尝试过什么，再问同事是否方便给一个方向。'};
  const attempt={id:'a'.repeat(64),kind:'articles',account:chrome,draft,draftSha256:hashText(JSON.stringify(draft)),workflowMode:'future_normal',publicationKey:'normal-fixture-key'};
  const pre=await a.preflight(attempt,c[0]);expect(!!pre).toBe(fault==='ok');
 });
});

describe('original captured ordered-list single interview independent of website publication',()=>{
 it('reads actual list values, not punctuation or flattened line breaks',()=>{
  const d={html:'<h3>面经：</h3><ol><li level="1" value="1">自我介绍</li><li level="1" value="2">🧪 缓存锁？互斥锁？</li></ol><p></p><a>#面经#</a>',text:'面经：自我介绍🧪 缓存锁？互斥锁？#面经#'};
  const g=exactCapturedOrderedGroups(d);expect(g.map((x:any)=>x.sourceLiteral)).toEqual(['自我介绍','🧪 缓存锁？互斥锁？']);expect([...d.text].slice(...g[1].sourceSpan).join('')).toBe(g[1].sourceLiteral);
  expect(exactCapturedOrderedGroups({...d,html:d.html.replace('value="2"','value="3"')})).toEqual([]);
  expect(exactCapturedOrderedGroups({...d,html:d.html+'<ol><li value="1">另一面</li></ol>'})).toEqual([]);
  expect(exactCapturedOrderedGroups({...d,text:d.text+'额外问题？'})).toEqual([]);
  expect(exactCapturedOrderedGroups({...d,text:d.text.replace('互斥锁？','')})).toEqual([]);
 });
 it.each(['ok','used','own','image','incomplete','source-drift','note-drift'])('uses existing public catalogue evidence, no site history terminal (%s)',async fault=>{
  const home='/synthetic/home',root=home+'/.data-collector/nowcoder-review-only/test',library=home+'/Documents/data-collector',at=()=>Date.parse('2026-12-29T10:45:00Z'),relativePath='牛客网/人工智能/2026/'+sid+'-fixture/index.md',source=library+'/'+relativePath.replace('index.md','source.json'),files=new Map<string,Buffer>(),calls:string[][]=[];
  const catalog=[{source:'not-nowcoder',title:'private ignored',relativePath:'not-read'},{source:'nowcoder',id:sid,url,title:'大模型应用实习一面',relativePath}];
  files.set(library+'/_catalog/index.json',Buffer.from(JSON.stringify(catalog)));
  const doc={source:'nowcoder',canonicalUrl:url,title:'大模型应用实习一面',publishedAt:'2026-04-08T13:34:00Z',html:'<h3>面经：</h3><ol><li level="1" value="1">自我介绍</li><li level="1" value="2">缓存锁？互斥锁？</li></ol>',text:'面经：自我介绍缓存锁？互斥锁？',images:fault==='image'?[{}]:[],sourceMetadata:{contentAccess:fault==='incomplete'?'partial':'full',authorUidEvidence:'visible_main_post_profile_anchor',authorUid:fault==='own'?chrome.accountId:'777777'}};
  files.set(source,Buffer.from(JSON.stringify({document:doc})));
  const io={read:async(p:string)=>{const v=files.get(p);if(!v)throw Error('not found');return v},missing:async(p:string)=>!files.has(p),atomic:async(p:string,b:Buffer)=>{files.set(p,b)},mkdir:async()=>{},health:async()=>({ok:true,version:'fixture',nowcoderOperationsActive:false,nowcoderArticlesActive:false,directedRunActive:false}),publicBody:async()=>{throw Error('website not needed')},run:async(args:string[])=>{calls.push(args);if(args[0]==='collect')return source.replace('source.json','index.md');if(args[2]==='recovery')return {status:'ready',requiresUser:false,canPrepareNewWork:true};if(args[2]==='limits')return {verification:null,policy:{minIntervalMs:120000},usage:{last24Hours:0}};if(args[2]==='account')return {kind:'account',identity:{userId:chrome.accountId,nickname:'fixture',profileUrl:'https://www.nowcoder.com/users/'+chrome.accountId,observedAt:new Date(at()).toISOString()}};throw Error('unexpected') }};
  const a=createNormalPluginAdapter({home,root,policy,io,now:at});let c:any[]=[];try{c=await a.prepare({kind:'articles',account:chrome,reserved:fault==='used'?[url]:[],reservedIds:[],legacy:{publishedTexts:[]}})}catch{}
  if(!['ok','source-drift','note-drift'].includes(fault)){expect(c).toHaveLength(0);expect(calls.some(x=>x[2]==='publish')).toBe(false);return}
  expect(c).toHaveLength(1);expect(c[0].sourceBasis).toBe('independent_captured_single_round');expect(c[0].questionGroups).toEqual(['自我介绍','缓存锁？互斥锁？']);expect(c[0].aliases).toEqual([]);expect(c[0].sourceNote).toContain('2026-04-08');expect(validateCandidate(c[0],true)).toEqual(c[0]);expect(()=>validateCandidate(c[0],false)).toThrow();
  if(fault==='source-drift')files.set(source,Buffer.from('changed'));if(fault==='note-drift')c[0].sourceNote='伪造今日';
  const draft={title:doc.title,body:'自我介绍'};const attempt={id:'a'.repeat(64),kind:'articles',account:chrome,draft,draftSha256:hashText(JSON.stringify(draft)),workflowMode:'future_normal',publicationKey:'normal-fixture-key'};
  expect(!!await a.preflight(attempt,c[0])).toBe(fault==='ok');
 });
});

it('restored hourly policy refuses a second comment during the rolling hour, before search',async()=>{
 const f=fixture('hourly-recent-send'), p={...policy,scope:'hourly_non_promotional_operations'};
 const a=createNormalPluginAdapter({home:f.home,root:f.root,policy:p,io:f.io,now});
 await expect(a.prepare({kind:'comments',slot:'2026-12-30-comment-17',account:edge,reserved:[],reservedIds:[],legacy:ledger()})).rejects.toThrow('original comment limits held');
 expect(f.calls.some(x=>x[2]==='search')).toBe(false);expect(f.sends).toBe(0);
});

it('hourly provider waits read-only during cooldown and varies only query on a proven empty supply',async()=>{
 const p={...policy,scope:'hourly_non_promotional_operations'}, held=fixture('hourly-recent-send');
 const a=createNormalPluginAdapter({home:held.home,root:held.root,policy:p,io:held.io,now});
 expect(await a.admit({kind:'comments',slot:'2026-12-30-comment-17'})).toEqual({wait:true});
 expect(held.calls).toEqual([['nowcoder','ops','limits']]);expect(held.sends).toBe(0);
 const empty=fixture('all-ineligible'), b=createNormalPluginAdapter({home:empty.home,root:empty.root,policy:p,io:empty.io,now});
 for(const sourceTries of [1,2,3])await expect(b.prepare({kind:'comments',slot:'2026-12-30-comment-17',account:edge,reserved:[],reservedIds:[],legacy:ledger(),sourceTries})).rejects.toMatchObject({code:'NORMAL_SOURCE_EMPTY'});
 expect(empty.calls.filter(x=>x[2]==='search').map(x=>x[4])).toEqual(['Agent 项目 怎么做','面试 怎么准备','RAG 评测']);
 expect(empty.sends).toBe(0);
});

describe('original live hot list for restored PM article',()=>{
 it.each(['feed','discuss','own','image','unknown-uid','reserved','previous-round','source-drift','brief-drift'])('uses only fresh genuine captured hot candidates (%s)',async fault=>{
  const home='/synthetic/home',root=home+'/.data-collector/nowcoder-review-only/test',files=new Map<string,Buffer>(),at=()=>Date.parse('2026-12-30T10:45:00Z');
  const url=fault==='discuss'?'https://www.nowcoder.com/discuss/234567':'https://www.nowcoder.com/feed/main/detail/88f10f7de6ca44b88025d705093eed02', sid=hashText(url).slice(0,12);
  const path=home+'/Documents/data-collector/牛客网/'+sid+'-fixture/source.json',skillPath=home+'/.codex/skills/ops-writing-guardrails/references/hot-post-evidence.md',skill=Buffer.from('历史写作参考，不作候选白名单。');files.set(skillPath,skill);
  const doc={source:'nowcoder',canonicalUrl:url,title:'实习新人先问还是先查',text:'如果新人遇到系统问题，应先区分线上故障和本地卡点。',author:'外部作者',images:fault==='image'?[{}]:[],sourceMetadata:{contentAccess:'full',authorUid:fault==='own'?chrome.accountId:fault==='unknown-uid'?undefined:'777777',authorUidEvidence:'visible_main_post_profile_anchor'}};files.set(path,Buffer.from(JSON.stringify({document:doc})));
  const calls:string[][]=[],read=async(p:string)=>{if(!files.has(p))throw Error('missing');return files.get(p)!};let hotCalls=0;
  const io={read,missing:async(p:string)=>!files.has(p),atomic:async(p:string,b:Buffer)=>{files.set(p,b)},mkdir:async()=>{},health:async()=>({ok:true,version:'fixture',nowcoderOperationsActive:false,nowcoderArticlesActive:false,directedRunActive:false}),publicBody:async()=>{throw Error('no public body')},hotList:async()=>{hotCalls++;return [{url,sourceId:sid,title:doc.title,hot:200}]},
   run:async(args:string[])=>{calls.push(args);if(args[0]==='collect')return path.replace('source.json','index.md');if(args[2]==='recovery')return {status:'ready',requiresUser:false,canPrepareNewWork:true};if(args[2]==='limits')return {verification:null,policy:{minIntervalMs:120000},usage:{last24Hours:0}};if(args[2]==='account')return {kind:'account',identity:{userId:chrome.accountId,nickname:'fixture',profileUrl:'https://www.nowcoder.com/users/'+chrome.accountId,observedAt:new Date(at()).toISOString()}};throw Error('unexpected '+args)}};
  const a=createNormalPluginAdapter({home,root,policy:{...policy,scope:'hourly_non_promotional_operations'},hotEvidenceSha256:hashText(skill.toString()),io,now:at});
  const good=['feed','discuss','source-drift','brief-drift'].includes(fault), req={kind:'articles',slot:'2026-12-30-pm',account:chrome,reserved:fault==='reserved'?[url]:[],reservedIds:[],priorCheckedSourceIds:fault==='previous-round'?[sid]:[],legacy:ledger()};
  if(!good){await expect(a.prepare(req)).rejects.toMatchObject({code:'NORMAL_SOURCE_EMPTY'});expect(hotCalls).toBe(1);expect(calls.some(x=>x[2]==='publish')).toBe(false);if(['reserved','previous-round'].includes(fault))expect(calls.some(x=>x[0]==='collect')).toBe(false);return;}
  const c=await a.prepare(req);expect(hotCalls).toBe(1);expect(c).toHaveLength(1);expect(c[0].kind).toBe('discussion');expect(c[0].sourceUrl).toBe(url);expect(c[0].material).toContain(doc.text);expect(c[0].writerBrief).not.toContain(doc.text);
  if(fault==='source-drift')files.set(path,Buffer.from('changed'));if(fault==='brief-drift')c[0].writerBrief+='伪造事实';
  const draft={title:'先确定风险再决定要不要问',body:'如果影响线上用户，先通知同事；本地问题先自行排查。'};
  const pre=await a.preflight({id:'a'.repeat(64),kind:'articles',account:chrome,draft,draftSha256:hashText(JSON.stringify(draft)),workflowMode:'future_normal',publicationKey:'fixture'},c[0]);expect(!!pre).toBe(!fault.endsWith('drift'));expect(calls.some(x=>x[2]==='publish')).toBe(false);
 });
});
