import { describe,it,expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error isolated operator CLI module
import { slotFor, normalSlotsFor, slotSourceRetryAllowed, nextNormalSlot, recentChromeArticle, reviewAccount, validateCandidate, sourceIdentities, legacyReservations, runReviewTick, hashText, loadSkillBundle, readApprovedQueue, validateHandoff } from '../../scripts/nowcoder-review-queue.mjs';
const url='https://www.nowcoder.com/discuss/123456';
const facts='合成RRF练习：两个检索列表均命中文档B。';
const base=()=>({schemaVersion:1,kind:'discussion',sourceUrl:url,aliases:['https://font-end-journey-resources.oss-cn-hangzhou.aliyuncs.com/interview/example.md'],material:facts,materialSha256:hashText(facts),sourceReceiptSha256:'a'.repeat(64),approvedForModel:true,sourceReview:'verified_public',scope:'non_promotional',title:'RRF 排名练习'});
const ledger=()=>({commentsState:{schemaVersion:1,inflight:null,excluded:{}},articlesState:{schemaVersion:1,inflight:null,used:[]},operations:[],articles:[]});
const bundle=()=>({paths:[{name:'guardrails',sha256:'b'.repeat(64)},{name:'nowcoder-discussion',sha256:'c'.repeat(64)}],text:'本机approved skill exact actual fixture text'});
describe('review-only queue',()=>{
 it('keeps the original Shanghai slots and adds one distinct daily Chrome comment window',()=>{
   for (const date of ['2026-12-27','2026-12-28','2026-12-29','2026-12-30']) {
     const morning=slotFor(new Date(date+'T03:15:00Z')),midday=slotFor(new Date(date+'T05:30:00Z')),evening=slotFor(new Date(date+'T10:45:00Z'));
     expect(morning).toEqual({kind:'comments',slot:date+'-am'});
     expect(reviewAccount(morning.kind,morning.slot)).toEqual({browser:'edge',accountId:'154061340'});
     expect(evening).toEqual({kind:'articles',slot:date+'-pm'});
     expect(reviewAccount(evening.kind,evening.slot)).toEqual({browser:'chrome',accountId:'544222414'});
     expect(slotFor(new Date(date+'T03:35:00Z'))).toBeNull();
     expect(slotFor(new Date(date+'T11:05:00Z'))).toBeNull();
     if (date<'2026-12-28') expect(midday).toBeNull(); // no retroactive slot or history reassignment
     else {
       expect(midday).toEqual({kind:'comments',slot:date+'-chrome'});
       expect(reviewAccount(midday.kind,midday.slot)).toEqual({browser:'chrome',accountId:'544222414'});
     }
     expect(slotFor(new Date(date+'T05:29:00Z'))).toBeNull();
     expect(slotFor(new Date(date+'T05:50:00Z'))).toBeNull();
   }
 });
 it('accepts all three actual daily slots at the tick entry, but cannot reuse the Chrome slot for articles or before activation',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-daily-tick-')),deps={root,candidates:[],legacy:ledger(),loadSkills:async()=>{throw Error('must not load')}};
   for(const time of ['03:15','05:30','10:45']){
     const slot=slotFor(new Date('2026-12-28T'+time+':00Z'));
     expect((await runReviewTick({...deps,...slot})).state).toBe('no_eligible');
   }
   await expect(runReviewTick({...deps,kind:'articles',slot:'2026-12-28-chrome'})).rejects.toThrow('invalid review queue input');
   await expect(runReviewTick({...deps,kind:'comments',slot:'2026-12-27-chrome'})).rejects.toThrow('invalid review queue input');
 });
 it.each(['practice','question-set'])('excludes archived %s from scheduling and handoff',async kind=>{
   const root=await mkdtemp(join(tmpdir(),'review-scope-'));
   const x={...base(),kind,sourceNote:'原序',questionGroups:['原第1组：题目']};
   const result=await runReviewTick({root,kind:'articles',slot:'2026-12-28-pm',candidates:[x],legacy:ledger(),loadSkills:async()=>{throw Error('must not load')}});
   expect(result).toMatchObject({state:'no_eligible',canPublish:false});
   expect(()=>validateHandoff({attempt:{},candidate:x})).toThrow('outside approved scope');
 });
 it('keeps one canonical identity across tracking variants and accounts',()=>expect(sourceIdentities({...base(),sourceUrl:url+'/?utm_source=x#x'})).toEqual(sourceIdentities(base())));
 it.each(['unknownKind','badHash','notApproved','promotion','wrongAccount','missingAlias','untrustedOrigin'])('fails closed before model on %s',mode=>{
   const x=base() as Record<string,unknown>;
   if(mode==='unknownKind')x.kind='unknown';if(mode==='badHash')x.materialSha256='0'.repeat(64);if(mode==='notApproved')x.approvedForModel=false;if(mode==='promotion')x.scope='promote';if(mode==='wrongAccount')x.accountId='evil';if(mode==='missingAlias')x.aliases=[];if(mode==='untrustedOrigin')x.sourceUrl='https://other.net/post/1';
   expect(()=>validateCandidate(x)).toThrow();
 });
 it('rejects reply without complete titled text context or with images',()=>{
   const x={...base(),kind:'reply',aliases:[],context:{titleState:'unknown',commentsComplete:true,hasImages:false,contextSha256:'d'.repeat(64),noOwnReply:true,noOwnSource:true,observedAt:new Date().toISOString()}};
   expect(()=>validateCandidate(x)).toThrow();
   expect(()=>validateCandidate({...x,context:{...x.context,titleState:'present',hasImages:true}})).toThrow();
 });
 it('reserves published, unresolved and own-post identities across both previous accounts',()=>{
   const l=ledger();l.operations=[{canonicalUrl:url,status:'replied',sourceId:'123456abcdef',publicationAttempts:[]},{canonicalUrl:'https://www.nowcoder.com/discuss/99',status:'queued',sourceId:'123456abcdee',publicationAttempts:[{state:'uncertain'}]}] as never;
   l.articles=[{status:'published',sourceUrls:base().aliases,publicationAttempts:[{state:'published',postUrl:'https://www.nowcoder.com/discuss/98'}]}] as never;
   const r=legacyReservations(l);expect(r.urls).toContain(url);expect(r.urls).toContain('https://www.nowcoder.com/discuss/99');expect(r.urls).toContain('https://www.nowcoder.com/discuss/98');expect(r.urls).toContain(base().aliases[0]);
 });
 it('does not treat unavailable or inflight old ledgers as empty history',()=>{
   expect(()=>legacyReservations({...ledger(),operations:undefined})).toThrow();
   expect(()=>legacyReservations({...ledger(),commentsState:{...ledger().commentsState,inflight:{id:'pending'}}})).toThrow();
 });
 it('passes actual loaded Skill text to generation and independent review, queues only exact draft requiring human',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-queue-'));let calls=0;
   const res=await runReviewTick({root,candidates:[base()],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async(p:string)=>{calls++;expect(p).toContain(bundle().text);return {title:'RRF 排名练习',body:'用两条列表手算融合分，B 两路各排名第二。',decision:'write'};},review:async(p:string)=>{calls++;expect(p).toContain(bundle().text);return {decision:'approve',reason:'教学构造表述明确'};}});
   expect(calls).toBe(2);expect(res.state).toBe('awaiting_human');expect(res.canPublish).toBe(false);expect(res.account).toEqual({browser:'chrome',accountId:'544222414'});
   const again=await runReviewTick({root,candidates:[base()],legacy:ledger(),kind:'articles',slot:'2026-12-28-am',loadSkills:async()=>bundle(),generate:async()=>{throw Error('should not run')},review:async()=>{throw Error('should not run')}});
   expect(again.state).toBe('no_eligible');
 });
 it('checks legacy duplicates before model; failed or rejected draft cannot be auto-retried',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-queue-'));let calls=0;
   const l=ledger();l.articles=[{status:'draft',sourceUrls:base().aliases,publicationAttempts:[]}] as never;
   const deps={root,candidates:[base()],legacy:l,kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>{calls++;throw Error('boom')},review:async()=>{throw Error('no')}};
   expect((await runReviewTick(deps)).state).toBe('no_eligible');expect(calls).toBe(0);
   expect((await runReviewTick({...deps,legacy:ledger()})).state).toBe('held');expect(calls).toBe(1);
   expect((await runReviewTick({...deps,legacy:ledger(),slot:'2026-12-28-am'})).state).toBe('no_eligible');expect(calls).toBe(1);
 });
 it('verifies exact material-to-receipt file hash before accepting a queued source',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-receipt-'));await mkdir(join(root,'inbox'));await mkdir(join(root,'evidence'));
   const upstream='reports/nowcoder-daily-content/terminal.json',upRaw=JSON.stringify({status:'end_to_end_verified',articleKeys:['fixture'],databaseVerified:1});await mkdir(join(root,'reports/nowcoder-daily-content'),{recursive:true});await writeFile(join(root,upstream),upRaw);
   const historyPath='reports/nowcoder-daily-content/history.json',reviewPath='reports/nowcoder-daily-content/review.json',sid=hashText(url).slice(0,12),historyRaw=JSON.stringify({records:{[sid]:{status:'published',articleKey:'fixture',url,publicationReceipt:{sha256:hashText(upRaw)}}}}),reviewRaw=JSON.stringify({eligible:true,sourceId:sid,canonicalUrl:url});await writeFile(join(root,historyPath),historyRaw);await writeFile(join(root,reviewPath),reviewRaw);
   const x=base(),receipt={schemaVersion:1,status:'verified_public',approvedForModel:true,kind:x.kind,sourceUrl:x.sourceUrl,aliases:x.aliases,materialSha256:x.materialSha256,candidateSha256:hashText(JSON.stringify({...x,sourceReceiptSha256:undefined})),upstreamReceiptSha256:[hashText(upRaw),hashText(historyRaw),hashText(reviewRaw)],upstreamFiles:[{relativePath:upstream,sha256:hashText(upRaw),role:'publication'},{relativePath:historyPath,sha256:hashText(historyRaw),role:'source-history'},{relativePath:reviewPath,sha256:hashText(reviewRaw),role:'source-review'}],articleKey:'fixture',evidenceType:'published_interview_terminal'};
   const raw=JSON.stringify(receipt);x.sourceReceiptSha256=hashText(raw);
   const evidence=join(root,'evidence',x.sourceReceiptSha256+'.json'),candidate=join(root,'inbox','candidate-'+hashText(sourceIdentities(x).join('\n'))+'.json');
   await writeFile(evidence,raw);await writeFile(candidate,JSON.stringify(x));expect(await readApprovedQueue(root,root)).toEqual([x]);
   await writeFile(join(root,upstream),upRaw+' ');await expect(readApprovedQueue(root,root)).rejects.toThrow('upstream evidence changed');await writeFile(join(root,upstream),upRaw);
   await writeFile(evidence,raw+' ');await expect(readApprovedQueue(root,root)).rejects.toThrow('source receipt hash mismatch');
 });
 it('blocks a newly reserved source after generation/review, never declares publishable',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-race-'));const fresh=ledger();fresh.articles=[{status:'draft',sourceUrls:base().aliases,publicationAttempts:[]}] as never;
   const result=await runReviewTick({root,candidates:[base()],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({decision:'write',title:'RRF练习',body:'用两路排名求和。'}),review:async()=>({decision:'approve',reason:'verified'}),refreshLegacy:async()=>fresh});
   expect(result.state).toBe('held');expect(result.canPublish).toBe(false);
 });
 it('loads exact pinned router/guardrails/canonical and one selected leaf, rejects changed Skill before model',async()=>{
   const home=await mkdtemp(join(tmpdir(),'review-skills-')),repoRoot=join(home,'repo'),specs=[['router','.codex/skills/journeys-public-content/SKILL.md'],['routes','.codex/skills/journeys-public-content/references/routes.md'],['guardrails','.codex/skills/ops-writing-guardrails/SKILL.md'],['hot-evidence','.codex/skills/ops-writing-guardrails/references/hot-post-evidence.md'],['canonical','repo/.codex/skills/data-collector-delivery/SKILL.md'],['nowcoder-practice-article','.codex/skills/nowcoder-practice-article/SKILL.md'],...['nowcoder-hot-writing','nowcoder-voice','nowcoder-ai-smell','nowcoder-articles'].map(n=>[n,'repo/.codex/skills/data-collector-delivery/references/'+n+'.md']),['knowledge-writing','.codex/skills/generate-knowledge-docs/SKILL.md']];
   const pins:Record<string,string>={};
   for(const [name,rel] of specs){const path=join(home,rel!);await mkdir(path.slice(0,path.lastIndexOf('/')),{recursive:true});const raw='actual fixture '+name;await writeFile(path,raw);pins[name!]=hashText(raw);}
   const actual=await loadSkillBundle({...base(),kind:'practice'},{home,repoRoot,pins});
   expect(actual.text).toContain('actual fixture nowcoder-practice-article');expect(actual.paths).toHaveLength(11);
   await writeFile(join(home,specs[5]![1]!),'changed skill');await expect(loadSkillBundle({...base(),kind:'practice'},{home,repoRoot,pins})).rejects.toThrow('skill approval pin mismatch');
 });

 it('locks original question groups and source note, model may only write the intro',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-interview-'));
   const x={...base(),kind:'interview',title:'某团队二面',sourceNote:'按已核记录题意原序练，非现场回答。',questionGroups:['自我介绍','怎么处理短链冲突？']};
   const result=await runReviewTick({root,candidates:[x],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({decision:'write',title:x.title,body:'短链冲突这题留意唯一约束。'}),review:async(prompt:string)=>{expect(prompt).toContain('1、自我介绍');expect(prompt).toContain('2、怎么处理短链冲突？');return {decision:'approve',reason:'source order intact'};}});
   expect(result.state).toBe('awaiting_human');expect(result.draft.body).toContain(x.sourceNote);
 });

 it('stale or future comment contexts never invoke models',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-stale-'));
   const now=Date.now(),x={...base(),kind:'reply',aliases:[],context:{titleState:'present',commentsComplete:true,hasImages:false,noOwnReply:true,noOwnSource:true,contextSha256:'d'.repeat(64),observedAt:new Date(now-31*60_000).toISOString()}};
   const deps={root,legacy:ledger(),kind:'comments',slot:'2026-12-27-am',loadSkills:async()=>{throw Error('must not load')},generate:async()=>{throw Error('must not run')},review:async()=>{throw Error('must not run')},now:()=>now};
   expect((await runReviewTick({...deps,candidates:[x]})).state).toBe('no_eligible');
   expect((await runReviewTick({...deps,candidates:[{...x,context:{...x.context,observedAt:new Date(now+5000).toISOString()}}]})).state).toBe('no_eligible');
 });

 it('manual handoff requires exact owner approval/hash/account and checks new reservations; never sends',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-handoff-'));const x=base(),l=ledger();
   const attempt=await runReviewTick({root,candidates:[x],legacy:l,kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({decision:'write',title:'RRF练习',body:'按两路排名求和。'}),review:async()=>({decision:'approve',reason:'verified'})});
   const approval={schemaVersion:1,approvedByOwner:true,decision:'approve_manual_handoff',id:attempt.id,draftSha256:attempt.draftSha256,account:attempt.account,ownerMessageId:'synthetic-approved',approvedAt:new Date().toISOString()};
   expect(validateHandoff({attempt,approval,candidate:x,legacy:l})).toMatchObject({state:'manual_handoff',canPublish:false,requiresHumanSubmit:true});
   expect(()=>validateHandoff({attempt,approval:{...approval,draftSha256:'0'.repeat(64)},candidate:x,legacy:l})).toThrow();
   expect(()=>validateHandoff({attempt,approval:{...approval,account:{browser:'edge',accountId:'154061340'}},candidate:x,legacy:l})).toThrow();
   const duplicate=ledger();duplicate.articles=[{status:'published',sourceUrls:x.aliases,publicationAttempts:[]}] as never;
   expect(()=>validateHandoff({attempt,approval,candidate:x,legacy:duplicate})).toThrow('source now reserved');
 });

 it('preserves actual site activeKey and rejects legacy generic-source exact title or substantial question overlap',async()=>{
   const a={...base(),aliases:['https://www.agent-journey.cn/interview?activeKey=source-a&utm_source=x']};
   const b={...base(),aliases:['https://www.agent-journey.cn/interview?activeKey=source-b']};
   expect(sourceIdentities(a)).not.toEqual(sourceIdentities(b));
   const root=await mkdtemp(join(tmpdir(),'review-legacy-generic-')),x={...base(),kind:'interview',title:'某团队二面',sourceNote:'按原记录顺序练。',questionGroups:['如何保障短链生成时唯一性？','有哪些分布式锁方案可以选择？','如何用评测集验证检索召回？']};
   const l=ledger();l.articles=[{status:'published',title:'不同标题',body:x.questionGroups.join('\n'),sourceUrls:['https://www.agent-journey.cn/interview'],publicationAttempts:[]}] as never;
   expect((await runReviewTick({root,candidates:[x],legacy:l,kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>{throw Error('should not load')},generate:async()=>{throw Error('should not run')},review:async()=>{throw Error('should not run')}})).state).toBe('no_eligible');
 });

 it('final composed question notes cannot bypass no-promotion guard',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-final-guard-')),x={...base(),kind:'interview',title:'某团队一面',sourceNote:'按题意练。',questionGroups:['如何加群？']};
   const result=await runReviewTick({root,candidates:[x],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({decision:'write',title:x.title,body:'先看一下这条题。'}),review:async()=>{throw Error('must not call review')}});
   expect(result.state).toBe('held');expect(result.reason).toContain('promotion');
 });
 it('reserves bare-domain Nowcoder identities against www source aliases',()=>{
   const l=ledger();l.operations=[{status:'replied',canonicalUrl:'https://nowcoder.com/discuss/123456',sourceId:'abcdef123456',publicationAttempts:[]}] as never;
   expect(legacyReservations(l).urls).toContain(url);
 });

 it('actual context receipt requires matching fresh full text snapshot and independent two-account owner scope, not arbitrary SHA',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-context-'));for(const d of ['inbox','evidence','nowcoder-operations','reports/nowcoder-daily-content','nowcoder-review-only/staged'])await mkdir(join(root,d),{recursive:true});
   const observedAt=new Date().toISOString(),x={...base(),kind:'reply',aliases:[],context:{titleState:'present',commentsComplete:true,hasImages:false,noOwnReply:true,noOwnSource:true,contextSha256:'d'.repeat(64),observedAt}};
   const contextPath='nowcoder-operations/ops-test.json',ownerPath='nowcoder-review-only/staged/owner.json';
   const ctx={canonicalUrl:url,conversation:{hash:x.context.contextSha256,snapshot:{sourceUrl:url,readAt:observedAt,post:{title:'具体问题',body:'真实有用的问题',images:[]},coverage:{complete:true,hasMore:false,total:0,observed:0,limitations:[]},comments:[]}}};
   const owner={decision:'verified_no_own_source_or_reply',sourceUrl:url,contextSha256:x.context.contextSha256,observedAt,accountIds:['154061340','544222414'],reviewer:'human_verified_public_ui'};
   async function prepare(context:unknown,scope:unknown,includeScope=true){
     const a=JSON.stringify(context),b=JSON.stringify(scope);await writeFile(join(root,contextPath),a);await writeFile(join(root,ownerPath),b);
     const upstreamFiles=[{role:'context',relativePath:contextPath,sha256:hashText(a)},...(includeScope?[{role:'owner-scope',relativePath:ownerPath,sha256:hashText(b)}]:[])];
     const receipt={schemaVersion:1,status:'verified_public',approvedForModel:true,kind:x.kind,sourceUrl:x.sourceUrl,aliases:[],materialSha256:x.materialSha256,candidateSha256:hashText(JSON.stringify({...x,sourceReceiptSha256:undefined})),upstreamFiles,upstreamReceiptSha256:upstreamFiles.map(f=>f.sha256),evidenceType:'reviewed_public_context',contextSha256:x.context.contextSha256,observedAt};
     const raw=JSON.stringify(receipt);x.sourceReceiptSha256=hashText(raw);await writeFile(join(root,'evidence',x.sourceReceiptSha256+'.json'),raw);await writeFile(join(root,'inbox','candidate-'+hashText(sourceIdentities(x).join('\n'))+'.json'),JSON.stringify(x));
   }
   await prepare(ctx,owner);expect(await readApprovedQueue(root,root)).toEqual([x]);
   await prepare(ctx,owner,false);await expect(readApprovedQueue(root,root)).rejects.toThrow('scope missing');
   await prepare({...ctx,canonicalUrl:'https://www.nowcoder.com/discuss/999'},owner);await expect(readApprovedQueue(root,root)).rejects.toThrow('scope missing');
   await prepare(ctx,{...owner,accountIds:['154061340']});await expect(readApprovedQueue(root,root)).rejects.toThrow('scope missing');
 });
 it('review failure preserves writer draft receipt while remaining held and not re-runnable',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-held-draft-')),x=base();
   const result=await runReviewTick({root,candidates:[x],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({value:{decision:'write',title:'RRF练习',body:'按两路排名求和。'},receipt:{status:'SUCCESS'}}),review:async()=>{throw Error('review timeout')}});
   expect(result.state).toBe('held');expect(result.draftSha256).toMatch(/^[a-f0-9]{64}$/);expect(result.modelReceipts.writer.status).toBe('SUCCESS');expect(result.canPublish).toBe(false);
 });

 it('rejects duplicate source note in intro; no generic note required for a fully specified interview',async()=>{
   const root=await mkdtemp(join(tmpdir(),'review-double-note-')),x={...base(),kind:'interview',title:'某团队二面',sourceNote:'原记录未披露具体岗位和日期。',questionGroups:['自我介绍','短链设计']};
   const result=await runReviewTick({root,candidates:[x],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({decision:'write',title:x.title,body:'原记录未披露具体岗位和日期。短链这题注意读写比。'}),review:async()=>{throw Error('must not review duplicate')}});
   expect(result.state).toBe('held');expect(result.reason).toBe('intro duplicates source limitation');
   const r2=await runReviewTick({root:await mkdtemp(join(tmpdir(),'review-no-note-')),candidates:[{...x,sourceNote:''}],legacy:ledger(),kind:'articles',slot:'2026-12-27-am',loadSkills:async()=>bundle(),generate:async()=>({decision:'write',title:x.title,body:'短链这题注意读写比。'}),review:async()=>({decision:'approve',reason:'verified'})});
   expect(r2.draft.body).toBe('短链这题注意读写比。\n\n1、自我介绍\n\n2、短链设计');
 });

});

describe('source-free original article with an existing plugin receipt',()=>{
 const recorded=()=>{
   const content={title:'合成练习',body:'用两个列表验证一次计算',browser:'chrome',accountId:'544222414',provenance:'personal',sourceUrls:[]};
   const contentHash=hashText(JSON.stringify(content)), observedAt='2026-01-01T12:00:00.000Z';
   const receipt={url:'https://www.nowcoder.com/discuss/314159',title:content.title,body:content.body,accountId:content.accountId,observedAt};
   return {schemaVersion:1,id:'article-abc123456789',...content,contentHash,status:'published',
     preview:{identity:{userId:content.accountId,profileUrl:'https://www.nowcoder.com/users/'+content.accountId},contentHash},
     receipt,publicationAttempts:[{state:'published',postUrl:receipt.url,evidence:'observed',draftHash:contentHash}]};
 };
 it('keeps the actual post URL and original text reserved without inventing a source or changing the ledger',()=>{
   const a=recorded(),before=JSON.stringify(a);
   const r=legacyReservations({...ledger(),articles:[a]});
   expect(r.urls).toEqual([a.receipt.url]);
   expect(r.publishedTexts).toEqual([{title:a.title,body:a.body}]);
   expect(JSON.stringify(a)).toBe(before);
 });
 it.each(['absent','compiled','draft','wrongAccount','otherBrowser','wrongPreview','missingReceipt','wrongAuthor','changedBody','wrongUrl',
   'badHash','staleDraft','noAttempt','uncertain','notObserved','extraAttempt','tamperedText','badReceiptTime'])('refuses missing or conflicting evidence: %s',mode=>{
   const a=recorded(),p=a.publicationAttempts[0]!;
   switch(mode){
     case 'absent': Reflect.deleteProperty(a,'sourceUrls');break;
     case 'compiled': a.provenance='compiled';break;
     case 'draft': a.status='draft';break;
     case 'wrongAccount': a.accountId='654321';break;
     case 'otherBrowser': a.browser='edge';break;
     case 'wrongPreview': a.preview.identity.userId='654321';break;
     case 'missingReceipt': Reflect.deleteProperty(a,'receipt');break;
     case 'wrongAuthor': a.receipt.accountId='654321';break;
     case 'changedBody': a.receipt.body+='增补';break;
     case 'wrongUrl': p.postUrl=a.receipt.url='https://example.net/discuss/314159';break;
     case 'badHash': a.contentHash='0'.repeat(64);break;
     case 'staleDraft': p.draftHash='0'.repeat(64);break;
     case 'noAttempt': a.publicationAttempts=[];break;
     case 'uncertain': p.state='uncertain';break;
     case 'notObserved': p.evidence='manual';break;
     case 'extraAttempt': a.publicationAttempts.push({...p,state:'dispatching'});break;
     case 'tamperedText': a.body=a.receipt.body='未经复核的不同内容';break;
     case 'badReceiptTime': a.receipt.observedAt='unknown';break;
   }
   expect(()=>legacyReservations({...ledger(),articles:[a]})).toThrow('invalid articles ledger');
 });
});

describe('future explicitly authorized normal mode boundary',()=>{
 const now=()=>Date.parse('2026-12-29T10:45:00Z');
 const policy={schemaVersion:1,mode:'future_normal_authorized',ownerApprovalMessageId:'fixture-owner-message',approvedAt:'2026-12-28T14:00:00Z',effectiveDate:'2026-12-29',scope:'three_daily_non_promotional_slots'};
 const facts='合成求职讨论：两个岗位保证薪资不同，浮动部分不明确。';
 const c=()=>({...base(),material:facts,materialSha256:hashText(facts),title:'两份offer先比较保底',kind:'discussion',writerBrief:'两份offer的确定收入与浮动风险存在取舍，不能替当事人虚构选择。'});
 const draft={value:{decision:'write',title:'两份offer先比较保底',body:'浮动奖金单列。把确定能拿到的钱算清楚，再看通勤和工作内容。'},receipt:{model:'gemini-4-neon-xhigh',status:'SUCCESS',conversationId:'writer-session',responseSha256:'a'.repeat(64)}};
 const review={value:{decision:'approve',reason:'真实条件和意见对应，不虚构事实。',scope:'ordinary_job_discussion',sourceFactsVerified:true,nonPromotional:true,prediction:{hypothesis:'可能帮助读者比较确定收入',falsifier:'若真实回应未提到比较取舍则不支持',confidence:'low'}},receipt:{model:'gemini-4-neon-xhigh',status:'SUCCESS',conversationId:'reviewer-session',responseSha256:'b'.repeat(64)}};
 it.each(['ok','old-date','same-model-session','review-missing','review-reject','account-mismatch','source-drift','preflight-hold','uncertain','bad-verify','wrong-url-kind','wrong-receipt-owner','blind-missing','blind-same-session','prediction-drift','old-attempt','outside-slot'])('never bypasses old human or normal exact dispatch gate (%s)',async fault=>{
   const root=await mkdtemp(join(tmpdir(),'normal-slot-'));let sends=0,writes=0;
   const slot='2026-12-29-pm',kind='articles';
   const p={...policy,...(fault==='old-date'?{effectiveDate:'2026-12-30'}:{})};
   const opt={root,candidates:[c()],legacy:ledger(),kind,slot,loadSkills:async()=>({...bundle(),paths:[...bundle().paths,{name:'content-calibration',sha256:'e'.repeat(64)}]}),now:fault==='outside-slot'?()=>Date.parse('2026-12-29T12:10:00Z'):now,generate:async(prompt:string)=>{writes++;if(fault==='old-attempt'){expect(prompt).toContain(facts);expect(prompt).not.toContain('无新增观点则skip')}else{expect(prompt).not.toContain(facts);expect(prompt).toContain(c().writerBrief);expect(prompt).toContain('无新增观点则skip')}return draft},review:async(prompt:string)=>{expect(prompt).toContain(facts);return fault==='review-missing'?{value:review.value}:fault==='same-model-session'?{...review,receipt:{...review.receipt,conversationId:'writer-session'}}:fault==='review-reject'?{...review,value:{decision:'reject',reason:'不合格'}}:review}};
   const normal={policy:p,calibrate:async(prompt:string)=>{expect(prompt).not.toContain(facts);if(fault==='blind-missing')return {};return {value:{dimensions:['reader_problem','promise_delivery','concrete_value','credible_voice','format_complete'].map(dimension=>({dimension,score:3,confidence:'low',evidence:'确知的稿内条件'})),mostLikelyFailure:'读者不关心薪酬结构',prediction:{hypothesis:'帮助比较保底收入',falsifier:'真实回应不涉及保底',confidence:'low'}},receipt:{model:'gemini-4-neon-xhigh',status:'SUCCESS',conversationId:fault==='blind-same-session'?'writer-session':'blind-third',responseSha256:'c'.repeat(64)}}},preflight:async(a:any)=>{if(fault==='prediction-drift')await writeFile(a.prediction.path,'changed');return fault==='preflight-hold'?null:{ok:true,account:fault==='account-mismatch'?{browser:'edge',accountId:'154061340'}:a.account,draftSha256:a.draftSha256,sourceReceiptSha256:fault==='source-drift'?'f'.repeat(64):a.sourceReceiptSha256}},send:async({attempt,key}:any)=>{sends++;const r={state:'published',key,evidence:'observed',...(fault==='wrong-url-kind'?{replyUrl:'https://www.nowcoder.com/discuss/comment/12345678'}:{postUrl:'https://www.nowcoder.com/discuss/12345678'}),account:fault==='wrong-receipt-owner'?{browser:'edge',accountId:'154061340'}:attempt.account};if(fault==='uncertain')throw Error('unknown ACK');return {publication:r,verification:{...r,...(fault==='bad-verify'?{key:'different-key'}:{})}}}};
   if(fault==='old-attempt'){const o=await runReviewTick({...opt});expect(o.state).toBe('awaiting_human');const a=await runReviewTick({...opt,normal});expect(a.state).toBe('slot_used');expect(sends).toBe(0);return;}
   if(fault==='old-date'||fault==='outside-slot'){await expect(runReviewTick({...opt,normal})).rejects.toThrow();expect(sends).toBe(0);expect(writes).toBe(0);return;}
   const result=await runReviewTick({...opt,normal});
   if(fault==='ok'){expect(result.state).toBe('normal_published');expect(sends).toBe(1);expect(result.canPublish).toBe(false);}
   else if(['uncertain','bad-verify','wrong-url-kind','wrong-receipt-owner'].includes(fault)){expect(result.state).toBe('normal_uncertain');expect(sends).toBe(1);}
   else {expect(['held','needs_revision']).toContain(result.state);expect(sends).toBe(0);}
   const again=await runReviewTick({...opt,normal});expect(again.state).toBe('slot_used');expect(sends).toBe(['ok','uncertain','bad-verify','wrong-url-kind','wrong-receipt-owner'].includes(fault)?1:0);
 });
});

describe('restored original hourly normal cadence',()=>{
 const policy={scope:'hourly_non_promotional_operations',effectiveAt:'2026-12-30T09:30:00Z'};
 it('does not create prior slots and preserves the two original article windows',()=>{
  expect(normalSlotsFor(new Date('2026-12-30T09:29:59Z'),policy)).toEqual([]);
  expect(normalSlotsFor(new Date('2026-12-30T09:30:00Z'),policy)).toEqual([{kind:'comments',slot:'2026-12-30-comment-17'}]);
  expect(normalSlotsFor(new Date('2026-12-30T10:45:00Z'),policy)).toEqual([{kind:'articles',slot:'2026-12-30-pm'},{kind:'comments',slot:'2026-12-30-comment-18'}]);
  expect(normalSlotsFor(new Date('2026-12-31T02:32:00Z'),policy)).toEqual([{kind:'articles',slot:'2026-12-31-article-am'},{kind:'comments',slot:'2026-12-31-comment-10'}]);
  expect(normalSlotsFor(new Date('2026-12-31T15:00:00Z'),policy)).toEqual([]);
  expect(normalSlotsFor(new Date('2026-12-30T23:29:59Z'),policy)).toEqual([]);
 });
 it('uses stable hourly keys and scheduled account ownership, not error-based fallbacks',()=>{
  expect(normalSlotsFor(new Date('2026-12-31T00:29:59Z'),policy)).toEqual([{kind:'comments',slot:'2026-12-31-comment-07'}]);
  expect(normalSlotsFor(new Date('2026-12-31T00:30:00Z'),policy)).toEqual([{kind:'comments',slot:'2026-12-31-comment-08'}]);
  expect(reviewAccount('comments','2026-12-31-comment-07')).toEqual({browser:'edge',accountId:'154061340'});
  expect(reviewAccount('comments','2026-12-31-comment-08')).toEqual({browser:'chrome',accountId:'544222414'});
 });
 it('only retries article supply after a confirmed zero-candidate outcome and 15 minutes',()=>{
  const now=Date.parse('2026-12-31T10:45:00Z'), old={state:'no_eligible',sourceTries:1,checkedAt:new Date(now-900000).toISOString()};
  expect(slotSourceRetryAllowed(old,now)).toBe(true);
  for(const x of [{...old,state:'held'},{...old,state:'normal_uncertain'},{...old,state:'reserved'},{...old,sourceTries:3},{...old,checkedAt:new Date(now-899999).toISOString()}])expect(slotSourceRetryAllowed(x,now)).toBe(false);
 });
});

it('does not replace an earlier PM article attempt or replay an old comment slot on same day',async()=>{
 const root=await mkdtemp(join(tmpdir(),'normal-hourly-five-'));await mkdir(join(root,'attempts'));await mkdir(join(root,'normal-slots'));
 const policy={scope:'hourly_non_promotional_operations',effectiveAt:'2026-12-30T09:30:00Z'};
 await writeFile(join(root,'attempts','a'.repeat(64)+'.json'),JSON.stringify({kind:'articles',slot:'2026-12-30-pm',state:'normal_published'}));
 await writeFile(join(root,'normal-slots','2026-12-30-comment-18.json'),JSON.stringify({state:'held'}));
 expect(await nextNormalSlot(root,policy,new Date('2026-12-30T10:45:00Z'))).toBeNull();
 expect(await nextNormalSlot(root,policy,new Date('2026-12-30T11:30:00Z'))).toEqual({kind:'comments',slot:'2026-12-30-comment-19'});
});

it('hourly normal source retry is bounded, never dispatches and preserves same-day authorization',async()=>{
 const root=await mkdtemp(join(tmpdir(),'hourly-no-source-'));
 const policy={schemaVersion:1,mode:'future_normal_authorized',ownerApprovalMessageId:'fixture-owner',approvedAt:'2026-12-30T08:25:20Z',effectiveDate:'2026-12-30',effectiveAt:'2026-12-30T09:30:00Z',scope:'hourly_non_promotional_operations'};
 let time=Date.parse('2026-12-30T10:30:00Z'), prepares=0;
 const normal={policy,prepare:async()=>{prepares++;return []},preflight:async()=>{throw Error('not dispatched')},send:async()=>{throw Error('not dispatched')},calibrate:async()=>{throw Error('not drafted')}};
 const opts={root,candidates:[],legacy:ledger(),kind:'articles',slot:'2026-12-30-pm',now:()=>time,normal,loadSkills:async()=>{throw Error('not drafted')},generate:async()=>{throw Error('not drafted')},review:async()=>{throw Error('not drafted')}};
 expect((await runReviewTick(opts)).state).toBe('no_eligible');
 time+=14*60000;expect((await runReviewTick(opts)).state).toBe('slot_used');
 time+=60000;expect((await runReviewTick(opts)).state).toBe('no_eligible');
 time+=15*60000;expect((await runReviewTick(opts)).state).toBe('no_eligible');
 time+=15*60000;expect((await runReviewTick(opts)).state).toBe('slot_used');
 expect(prepares).toBe(3);
});

it('waits without reserving a comment hour, retries explicit empty supply, never retries unknown prepare',async()=>{
 const root=await mkdtemp(join(tmpdir(),'hourly-comment-cooldown-'));
 const policy={schemaVersion:1,mode:'future_normal_authorized',ownerApprovalMessageId:'fixture-owner',approvedAt:'2026-12-30T08:25:20Z',effectiveDate:'2026-12-30',effectiveAt:'2026-12-30T09:30:00Z',scope:'hourly_non_promotional_operations'};
 let time=Date.parse('2026-12-30T09:30:00Z'),wait=true,tries:number[]=[];
 const normal={policy,admit:async()=>({wait}),prepare:async(r:any)=>{tries.push(r.sourceTries);if(r.sourceTries===3)throw Error('unknown network failure');throw Object.assign(Error('zero eligible sources'),{code:'NORMAL_SOURCE_EMPTY'})},preflight:async()=>{throw Error('must not dispatch')},send:async()=>{throw Error('must not dispatch')},calibrate:async()=>{throw Error('must not generate')}};
 const opts={root,candidates:[],legacy:ledger(),kind:'comments',slot:'2026-12-30-comment-17',now:()=>time,normal,loadSkills:async()=>{throw Error('must not generate')},generate:async()=>{throw Error('must not generate')},review:async()=>{throw Error('must not generate')}};
 expect((await runReviewTick(opts)).state).toBe('cooldown_wait');expect(tries).toEqual([]);
 time+=7*60000;wait=false;expect((await runReviewTick(opts)).state).toBe('no_eligible');
 time+=14*60000;expect((await runReviewTick(opts)).state).toBe('slot_used');
 time+=60000;expect((await runReviewTick(opts)).state).toBe('no_eligible');
 time+=15*60000;expect((await runReviewTick(opts)).state).toBe('held');
 time+=15*60000;expect((await runReviewTick(opts)).state).toBe('slot_used');expect(tries).toEqual([1,2,3]);
});

it('holds only Chrome comment after a real same-account article, preserving Edge',async()=>{
 const t=Date.parse('2026-12-30T10:45:00Z'), article={browser:'chrome',accountId:'544222414',publicationAttempts:[{state:'published',diagnostics:{submitClickedAt:new Date(t-120000).toISOString()}}]};
 expect(recentChromeArticle({articles:[article]},t)).toBe(true);
 expect(recentChromeArticle({articles:[article]},t+58*60000)).toBe(false);
 expect(recentChromeArticle({articles:[{...article,accountId:'other'}]},t)).toBe(false);
 const root=await mkdtemp(join(tmpdir(),'hourly-shared-chrome-'));await mkdir(join(root,'attempts'));await mkdir(join(root,'normal-slots'));
 const policy={scope:'hourly_non_promotional_operations',effectiveAt:'2026-12-30T09:30:00Z'};
 const r={slot:'2026-12-30-pm',normalPolicySha256:hashText(JSON.stringify(policy)),state:'no_eligible',sourceTries:1,checkedAt:new Date(t-60000).toISOString()};
 await writeFile(join(root,'normal-slots','2026-12-30-pm.json'),JSON.stringify(r));
 expect(await nextNormalSlot(root,policy,new Date(t))).toBeNull(); // Chrome 18:30 waits for priority article retry.
 await writeFile(join(root,'normal-slots','2026-12-30-pm.json'),JSON.stringify({...r,checkedAt:new Date(t+45*60000).toISOString()}));
 expect(await nextNormalSlot(root,policy,new Date(t+45*60000))).toEqual({kind:'comments',slot:'2026-12-30-comment-19'}); // Edge independent.
});

it('carries exactly checked real source IDs over a no-send article retry without changing slot',async()=>{
 const root=await mkdtemp(join(tmpdir(),'hot-retry-ids-')),policy={schemaVersion:1,mode:'future_normal_authorized',ownerApprovalMessageId:'fixture-owner',approvedAt:'2026-12-30T08:25:20Z',effectiveDate:'2026-12-30',effectiveAt:'2026-12-30T09:30:00Z',scope:'hourly_non_promotional_operations'};
 let time=Date.parse('2026-12-30T10:30:00Z');const previous:string[][]=[];
 const normal={policy,admit:async()=>({wait:false}),prepare:async(r:any)=>{previous.push(r.priorCheckedSourceIds);throw Object.assign(Error('no new eligible hot source'),{code:'NORMAL_SOURCE_EMPTY',checkedSourceIds:r.sourceTries===1?['a'.repeat(12)]:['b'.repeat(12)]})},preflight:async()=>{throw Error('must not dispatch')},send:async()=>{throw Error('must not dispatch')},calibrate:async()=>{throw Error('must not draft')}};
 const opts={root,candidates:[],legacy:ledger(),kind:'articles',slot:'2026-12-30-pm',now:()=>time,normal,loadSkills:async()=>{throw Error('must not draft')},generate:async()=>{throw Error('must not draft')},review:async()=>{throw Error('must not draft')}};
 expect((await runReviewTick(opts)).state).toBe('no_eligible');time+=15*60000;expect((await runReviewTick(opts)).state).toBe('no_eligible');time+=15*60000;expect((await runReviewTick(opts)).state).toBe('no_eligible');expect(previous).toEqual([[],['a'.repeat(12)],['a'.repeat(12),'b'.repeat(12)]]);
});
