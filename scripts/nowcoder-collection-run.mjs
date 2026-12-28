#!/usr/bin/env node
// One interview-collection run in a fresh Codex session. It shares no context with
// comments or articles: the only memory between runs is a small private handoff file.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createRunMeter } from './codex-run-meter.mjs';

const root = process.env.NOWCODER_AUTOPILOT_DIR ?? join(homedir(), '.data-collector/nowcoder-autopilot');
const binary = process.env.NOWCODER_AUTOPILOT_CODEX ?? join(homedir(), '.local/bin/codex');
// The interactive desktop default may not be available to the scheduled CLI.
const model = process.env.NOWCODER_COLLECTION_MODEL?.trim() || process.env.NOWCODER_AUTOPILOT_MODEL?.trim() || 'gpt-6.1-sol';
const maxMs = Number(process.env.NOWCODER_COLLECTION_MAX_MS ?? 120 * 60_000);
// Input (cached included) plus output, sub-agents included. Publishing runs used 11–21M in 2026-11/12; the session
// reads usage.json and wraps up at the soft limit, the runner kills it at the hard one.
const maxTokens = Number(process.env.NOWCODER_COLLECTION_MAX_TOKENS ?? 30_000_000);
const softTokens = Number(process.env.NOWCODER_COLLECTION_SOFT_TOKENS ?? Math.round(maxTokens * 0.6));
// Without a readable meter there is no token limit, so such a run gets a much shorter time limit instead.
const unmeteredMs = Number(process.env.NOWCODER_COLLECTION_UNMETERED_MS ?? 30 * 60_000);
const pollMs = Number(process.env.NOWCODER_COLLECTION_POLL_MS ?? 15_000);
const sessionsDir = process.env.NOWCODER_COLLECTION_SESSIONS_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
const collectorCli = process.env.NOWCODER_COLLECTION_CLI ?? join(homedir(), 'code/data-collector/packages/bridge/dist/cli.js');
const lock = join(root, 'collection.lock'), handoff = join(root, 'collection.handoff.md'), log = join(root, 'collection.log.jsonl'), usageFile = join(root, 'collection.usage.json');
const record = entry => appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });

if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < maxMs + 10 * 60_000) { record({ outcome: 'already_running' }); process.exit(0); }
rmSync(lock, { force: true });
const fd = openSync(lock, 'wx', 0o600); writeSync(fd, String(process.pid)); closeSync(fd);

// Verification, login or access restrictions only the user can lift: never start on one, stop when one appears.
const checkRecovery = () => new Promise(resolve => execFile(process.execPath, [collectorCli, 'nowcoder', 'ops', 'recovery'], { timeout: 30_000 }, (error, stdout) => {
  try {
    const state = JSON.parse(stdout);
    if (state.requiresUser === true) return resolve({ outcome: 'needs_user', detail: `${state.code} ${state.message}` });
    if (!error && state.requiresUser === false) return resolve(undefined);
  } catch { /* unreadable recovery state */ }
  resolve({ outcome: 'failed', detail: '无法确认牛客登录和验证状态，未启动采集' });
}));

// A compact, read-only hint avoids reloading multi-megabyte private history just
// to locate the next safe stage. Known saved-stage integrity is a startup gate, not release approval.
const stateFile = process.env.NOWCODER_COLLECTION_STATE_FILE
  ?? join(homedir(), '.data-collector/reports/nowcoder-daily-content/state.private.json');
const scalar = value => typeof value === 'boolean' || (Number.isSafeInteger(value) && value >= 0)
  || (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value)) ? value : undefined;
const select = (object, keys) => Object.fromEntries(keys
  .map(key => [key, scalar(object?.[key])]).filter(([, value]) => value !== undefined));
// Locate exact, bounded references from the authoritative private state only.
// A matching hash supports continuation, never source approval or release authorization.
const evidenceHint = (ref, evidenceRoot) => {
  const expected = ref?.sha256;
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)
    || typeof ref?.path !== 'string' || !isAbsolute(ref.path)) return { status: 'missing' };
  try {
    const path = realpathSync(ref.path);
    const rel = relative(evidenceRoot, path);
    if (!rel || isAbsolute(rel) || rel.split(sep)[0] === '..' || rel.length > 300) return { status: 'outside_scope', sha256: expected };
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return { status: 'unavailable', sha256: expected };
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    return { status: digest === expected ? 'verified' : 'mismatch', relativePath: rel, sha256: expected, bytes: stat.size };
  } catch { return { status: 'unavailable', sha256: expected }; }
};
// Ready-for-freeze is a distinct checkpoint emitted at the safe boundary
// AFTER weights, backlinks and Skill trace are prepared, BEFORE candidate commit.
// Its safeCheckpoint is prose; the authority is the exact closeout reference.
const resumeReadyForFreezeHint = (publication, evidenceRoot) => {
  const evidence = {
    draft: evidenceHint(publication.draft,evidenceRoot),
    processingManifest: evidenceHint(publication.processingManifest,evidenceRoot),
    safeCheckpoint: evidenceHint(publication.closeout,evidenceRoot),
    finalQuestionLedger: evidenceHint(publication.finalQuestionLedger,evidenceRoot),
    historyPrepared: evidenceHint(publication.historyPrepared,evidenceRoot),
    sourceReviews: [], rejectedReviews: [], draftFiles: [],
  };
  const fail = problem => ({mode:'checkpoint_mismatch_inspect_only',evidence,problem});
  const readVerified = hint => {
    if (hint?.status !== 'verified') return undefined;
    try {
      const bytes=readFileSync(join(evidenceRoot,hint.relativePath));
      if (bytes.length > 2*1024*1024 || createHash('sha256').update(bytes).digest('hex')!==hint.sha256) return undefined;
      return JSON.parse(bytes);
    } catch {return undefined;}
  };
  const sameRef=(a,b)=>a?.path===b?.path && a?.sha256===b?.sha256 && typeof b?.sha256==='string';
  const original=publication.originalRuns;
  const flags=publication.status==='draft_ready_for_freeze_not_reviewed' && publication.publishedOrCounted===false
    && publication.roundClosed===true && publication.requiresUser===false && publication.automaticResume===true
    && publication.resume?.mode==='resume_draft_weights_pending' && publication.resume.weightsAlreadyPrepared===true
    && publication.resume.finalSkillBindingsComplete===true && publication.resume.doNotRecollect===true
    && publication.resume.doNotRepeatUnchangedSourceReview===true && Array.isArray(original) && original.length===1
    && (publication.rejectedRuns===undefined || (Array.isArray(publication.rejectedRuns)&&publication.rejectedRuns.length===0));
  if (!flags) return fail('ready_checkpoint_flags_inconsistent');
  const run=original[0];
  const sourceReview=evidenceHint(run?.sourceReview,evidenceRoot);
  evidence.sourceReviews.push({...select(run,['runId','publishedOrCounted']),sourceReview});
  const closeout=readVerified(evidence.safeCheckpoint);
  if (!closeout) return fail('ready_closeout_unreadable');
  for(const [name,ref] of Object.entries({nativeTerminal:closeout.nativeTerminal,weightPreparation:closeout.weightPreparation,
    treeValidation:closeout.validation?.tree,fullTests:closeout.validation?.fullTests,...(closeout.validation?.targetedRecheck ? {targetedRecheck:closeout.validation.targetedRecheck}:{})})) evidence[name]=evidenceHint(ref,evidenceRoot);
  const c=closeout.counts;
  if (closeout.schemaVersion!==1 || closeout.kind!=='round-safe-closeout' || closeout.status!==publication.status
    || closeout.publishedOrCounted!==false || closeout.requiresUser!==false || closeout.currentHeadIsBase!==true
    || closeout.candidateCommit!==null || closeout.pullRequest!==null || !/^[a-f0-9]{40}$/u.test(publication.baseCommit??'')
    || closeout.baseCommit!==publication.baseCommit || closeout.masterRecheckedAtBoundary!==publication.baseCommit
    || closeout.worktree!==publication.worktree || closeout.branch!==publication.branch || run.publishedOrCounted!==false
    || !run.runId || closeout.runId!==run.runId || !run.sourceId || closeout.sourceId!==run.sourceId
    || !run.articleKeyCandidate || closeout.articleKey!==run.articleKeyCandidate
    || !sameRef(closeout.sourceReview,run.sourceReview) || !sameRef(closeout.workingHistory,publication.historyPrepared)
    || !sameRef(closeout.questionLedger,publication.finalQuestionLedger) || !sameRef(closeout.knowledgeProcessing,publication.processingManifest)
    || c?.nativeRuns!==1 || c.publications!==0 || c.nativeCompleted!==1 || c.sourceApproved!==1
    || !Number.isSafeInteger(c.questions) || c.questions<3 || !Number.isSafeInteger(c.bound) || !Number.isSafeInteger(c.pending)
    || c.bound<0 || c.pending<0 || c.bound+c.pending!==c.questions || closeout.validation?.treeErrors!==0
    || closeout.validation?.diffCheckPassed!==true) return fail('ready_closeout_identity_inconsistent');
  const terminal=readVerified(evidence.nativeTerminal),review=readVerified(sourceReview);
  if (terminal?.id!==run.runId || terminal.status!=='completed' || terminal.accepted!==1 || terminal.delivered!==1 || terminal.terminalOwnedTabs!==0
    || review?.runId!==run.runId || review.sourceId!==run.sourceId || !['eligible','eligible_with_source_limits'].includes(review.decision)
    || review.publicationApproval!==false || review.publicRepositoryModified!==false) return fail('ready_native_or_source_identity_inconsistent');
  const worktree=realpathSync(publication.worktree), relWorktree=relative(evidenceRoot,worktree);
  if (!relWorktree || isAbsolute(relWorktree) || relWorktree.split(sep)[0]==='..' || !statSync(worktree).isDirectory()) return fail('ready_worktree_outside_scope');
  const files=closeout.draftFiles;
  if (!Array.isArray(files)|| files.length<1 || files.length>100) return fail('ready_draft_files_unbounded');
  const seen=new Set(); let draftListed=false;
  for(const [i,file] of files.entries()) {
    if (typeof file?.path!=='string' || isAbsolute(file.path) || file.path.split(/[\\/]/u).some(part=>!part||part==='.'||part==='..') || seen.has(file.path)) {
      evidence.draftFiles.push({index:i,status:'invalid_path'});continue;
    }
    seen.add(file.path);
    const path=join(worktree,file.path); let resolved;
    try {resolved=realpathSync(path);} catch {evidence.draftFiles.push({index:i,status:'unavailable'});continue;}
    const rel=relative(worktree,resolved);
    if (rel!==file.path || isAbsolute(rel) || rel.split(sep)[0]==='..') {evidence.draftFiles.push({index:i,status:'outside_scope'});continue;}
    const hint=evidenceHint({path,sha256:file.sha256},evidenceRoot);
    // Keep only count/status in prompt, not individual paths or contents.
    evidence.draftFiles.push({index:i,status:hint.status});
    if (file.sha256===publication.draft?.sha256 && resolved===realpathSync(publication.draft.path)) draftListed=true;
  }
  const refs=['draft','processingManifest','safeCheckpoint','finalQuestionLedger','historyPrepared','nativeTerminal','weightPreparation','treeValidation','fullTests',...(Object.hasOwn(evidence,'targetedRecheck')?['targetedRecheck']:[])];
  const verified=evidence.draftFiles.filter(x=>x.status==='verified').length;
  if (!draftListed || verified!==files.length || sourceReview.status!=='verified' || !refs.every(k=>evidence[k]?.status==='verified')) return fail('ready_evidence_mismatch');
  // This is input integrity only, not authorization, content or technical approval.
  return {mode:'resume_draft_ready_for_freeze',evidence:{...evidence,draftFiles:undefined},draftFilesVerified:verified,
    ...select(publication,['baseCommit']),...select(run,['runId'])};
};
// Observed 2026-12-27 frozen partial closeout: keep original state shape,
// verify its actual receipts, and never upgrade either partial into approval.
const observedFrozenShape = p => p?.stage === 'frozen' || p?.status === 'frozen_independent_review_incomplete'
  || (p?.stage !== 'frozen_content_review_incomplete' && p?.resume?.mode === 'resume_frozen_content_review_incomplete');
// The real continuation closeout retains origin day/session but records the new
// round separately. Its pinned evidence envelope is distinct from the first freeze.
const observedRefrozenHint = (p, state, evidenceRoot) => {
  const round=state.collectionRound, e={safeCheckpoint:evidenceHint(round?.closeout,evidenceRoot),
    freeze:evidenceHint(p?.freeze,evidenceRoot),contentReview:evidenceHint(p?.contentReviewPartial,evidenceRoot),
    technicalReview:evidenceHint(p?.technicalReviewPartial,evidenceRoot)};
  const fail=problem=>({mode:'checkpoint_mismatch_inspect_only',checkpointSchema:'observed_frozen_partial_closeout_v1',evidence:e,problem});
  const same=(a,b)=>a?.path===b?.path&&a?.sha256===b?.sha256&&typeof b?.sha256==='string';
  const read=hint=>{if(hint?.status!=='verified')return undefined;try{const raw=readFileSync(join(evidenceRoot,hint.relativePath));
    if(raw.length>2*1024*1024||createHash('sha256').update(raw).digest('hex')!==hint.sha256)return undefined;return JSON.parse(raw);}catch{return undefined;}};
  const commit=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v),digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
  const day=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v),slot=v=>['0900','1500','2100'].includes(v);
  const head=p.headSha,base=p.baseCommit,publicationDigest=p.publicationDigest,dir=p.currentEvidenceDirectory;
  if(p.stage!=='frozen'||p.status!=='frozen_independent_review_incomplete'||p.resume?.mode!=='resume_frozen_content_review_incomplete'
    ||p.resume?.checkpointSchema!=='observed_frozen_partial_closeout_v1'||p.resume?.automatic!==undefined
    ||p.resume?.requiresUser!==false||p.requiresUser!==false||p.publishedOrCounted!==false||p.roundClosed!==true
    ||p.freezeCount!==2||!commit(head)||!commit(base)||head===base||!digest(publicationDigest)
    ||!Number.isSafeInteger(p.pr?.number)||p.pr.number<1||p.pr?.state!=='OPEN'||p.pr?.isDraft!==true||p.pr?.headSha!==head
    ||typeof p.runId!=='string'||!p.runId||typeof p.idempotencyKey!=='string'||!p.idempotencyKey
    ||!day(p.day)||!slot(p.session)||!day(round?.day)||!slot(round?.session)
    ||round.day+round.session<=p.day+p.session||typeof p.directory!=='string'||typeof dir!=='string'
    ||dir!==join(p.directory,'resume-'+round.day.replaceAll('-','')+'-'+round.session)
    ||round.evidenceDirectory!==dir||p.resume.evidenceDirectory!==dir
    ||p.directory!==join(evidenceRoot,p.day,'session-'+p.session)
    ||round.status!=='closed_wrap_up_frozen_independent_review_incomplete'||round.stage!=='frozen'||round.roundClosed!==true
    ||round.nativeRunsStarted!==0||round.previews!==0||round.publications!==0||round.completed!==0
    ||round.requiresUser!==false||round.publishedOrCounted!==false||!same(round.closeout,p.safeCheckpoint))
    return fail('observed_refrozen_flags_inconsistent');
  const c=read(e.safeCheckpoint),f=read(e.freeze),content=read(e.contentReview),technical=read(e.technicalReview);
  if(!c||!f||!content||!technical||Object.values(e).some(h=>h.status!=='verified'))return fail('observed_refrozen_receipt_unreadable');
  const refs=c.evidence;
  if(!refs||c.schemaVersion!==1||c.checkpointSchema!=='observed_frozen_partial_closeout_v1'||c.status!==round.status
    ||c.day!==round.day||c.session!==round.session||c.originDay!==p.day||c.originSession!==p.session
    ||c.repo!==join(p.directory,'resource-worktree')||c.wrapUp!==true||c.requiresUser!==false||c.publishedOrCounted!==false
    ||c.nativeRunsStarted!==0||c.previews!==0||c.publications!==0||c.completed!==0||c.workingTreeClean!==true
    ||c.refreezesThisRound!==1||c.workersReturnedTerminal!==true||c.runId!==p.runId||c.prNumber!==p.pr.number
    ||c.baseCommit!==base||c.candidateCommit!==head||c.publicationDigest!==publicationDigest
    ||c.contentDecision!=='partial'||c.technicalDecision!=='not_approved'
    ||!same(refs.freeze,p.freeze)||!same(refs.contentReview,p.contentReviewPartial)||!same(refs.technicalReview,p.technicalReviewPartial)
    ||state.sourceHistoryPath!==refs.historyPublishedAuthoritativeUnchanged?.path
    ||f.baseCommit!==base||f.reviewedHeadSha!==head||f.publicationDigest!==publicationDigest
    ||!same(f.history,refs.historyPrepared)||!same(f.questionLedger,refs.finalQuestionLedger)
    ||!same(f.processingManifest,refs.processingManifest)||!same(f.sourceReview,refs.sourceReview)||!same(f.nativeTerminal,refs.nativeTerminal)
    ||!Array.isArray(f.sourceEvidence)||f.sourceEvidence.length!==1||!same(f.sourceEvidence[0],refs.sourceEvidence)
    ||content.schemaVersion!==1||content.kind!=='independent-resource-content-review'||content.decision!=='partial'||content.approved!==false
    ||content.stopBoundary?.wrapUp!==true||!Array.isArray(content.remaining)||content.remaining.length<1
    ||technical.status!=='partial_wrap_up'||technical.decision!=='not_approved'||technical.baseCommit!==base
    ||technical.candidateCommit!==head||technical.publicationDigest!==publicationDigest||!same(technical.freeze,p.freeze)
    ||!Array.isArray(c.remaining)||c.remaining.length<1)
    return fail('observed_refrozen_receipt_identity_inconsistent');
  for(const name of ['processingManifest','finalQuestionLedger','historyPrepared','historyPublishedAuthoritativeUnchanged','verification','sourceReview','nativeTerminal','sourceEvidence'])
    e[name]=evidenceHint(refs[name],evidenceRoot);
  const addAudits=(name,actual,pinned)=>{
    if(!Array.isArray(actual)||!Array.isArray(pinned)||actual.length!==4||pinned.length!==4
       ||new Set(actual.map(a=>a?.path)).size!==4||actual.some((a,i)=>!same(a,pinned[i])))return false;
    for(let i=0;i<4;i++){ e[name+i]=evidenceHint(actual[i],evidenceRoot); if(e[name+i].status!=='verified')return false; }
    return true;
  };
  if(!addAudits('contentAudit',content.completedEvidence,c.contentCompletedEvidence)
     ||!addAudits('technicalAudit',technical.audits,c.technicalCompletedAudits)
     ||Object.values(e).some(h=>h.status!=='verified'))return fail('observed_refrozen_evidence_mismatch');
  const src=read(e.sourceReview),native=read(e.nativeTerminal);
  const contentKinds=['independent-final-byte-and-heat-audit','independent-execution-audit','independent-pdf-static-pin-audit','independent-reader-variant-review'];
  const technicalKinds=['independent-technical-core-audit','independent-pdf-static-audit','independent-boundary-audit','independent-private-pin-audit'];
  const contentAudits=contentKinds.map((_,i)=>read(e['contentAudit'+i]));
  const technicalAudits=technicalKinds.map((_,i)=>read(e['technicalAudit'+i]));
  const emptyErrors=(a,optional=false)=>a!==undefined&&((optional&&a.errors===undefined)||Array.isArray(a.errors)&&a.errors.length===0);
  if(contentAudits.some((a,i)=>a?.kind!==contentKinds[i]||!emptyErrors(a,i===3))
     ||technicalAudits.some((a,i)=>a?.kind!==technicalKinds[i]||!emptyErrors(a)||technical.audits[i]?.errors!==0||c.technicalCompletedAudits[i]?.errors!==0))
    return fail('observed_refrozen_audit_scope_inconsistent');
  const [byte]=contentAudits,[core,pdf,boundary]=technicalAudits;
  if(pdf.candidateCommit!==head||pdf.publicationDigest!==publicationDigest
    ||boundary.candidateCommit!==head||boundary.baseCommit!==base||boundary.publicationDigest!==publicationDigest)
    return fail('observed_refrozen_audit_identity_inconsistent');
  const sourceId=f.sourceEvidence[0].sourceId;
  if(typeof sourceId!=='string'||!sourceId||src?.status!=='approved'||src?.runId!==p.runId||src?.sourceId!==sourceId
    ||native?.run?.id!==p.runId||native.run.spec?.idempotencyKey!==p.idempotencyKey||!Array.isArray(native.run.idempotencyLineage)||!native.run.idempotencyLineage.includes(p.idempotencyKey)||native.run.status!=='completed'||!Array.isArray(native.run.deliveryIds)||native.run.deliveryIds.length!==1||native.run.deliveryIds[0]!==sourceId
    ||byte?.kind!=='independent-final-byte-and-heat-audit'||byte.freezeSha256!==p.freeze.sha256||byte.head!==head||byte.base!==base||byte.publicationDigest!==publicationDigest
    ||core?.kind!=='independent-technical-core-audit'||core.candidateCommit!==head||core.baseCommit!==base||core.publicationDigest!==publicationDigest)
    return fail('observed_refrozen_audit_identity_inconsistent');
  return {mode:'resume_frozen_content_review_incomplete',checkpointSchema:'observed_frozen_partial_closeout_v1',evidence:e,
    baseCommit:base,candidateCommit:head,publicationDigest,prNumber:p.pr.number,runId:p.runId,
    contentDecision:content.decision,technicalDecision:technical.decision,continuationRound:true};
};
const observedFrozenHint = (p, state, evidenceRoot) => {
  if(p?.currentEvidenceDirectory!==undefined||p?.resume?.evidenceDirectory!==undefined)return observedRefrozenHint(p,state,evidenceRoot);
  const round=state.collectionRound, e={safeCheckpoint:evidenceHint(round?.closeout,evidenceRoot),
    freeze:evidenceHint(p?.freeze,evidenceRoot),contentReview:evidenceHint(p?.contentReviewPartial,evidenceRoot),
    technicalReview:evidenceHint(p?.technicalReviewPartial,evidenceRoot),processingManifest:evidenceHint(round?.processingManifest,evidenceRoot)};
  const fail=problem=>({mode:'checkpoint_mismatch_inspect_only',checkpointSchema:'observed_frozen_partial_closeout_v1',evidence:e,problem});
  const same=(a,b)=>a?.path===b?.path&&a?.sha256===b?.sha256&&typeof b?.sha256==='string';
  const read=hint=>{if(hint?.status!=='verified')return undefined;try{const raw=readFileSync(join(evidenceRoot,hint.relativePath));
    if(raw.length>2*1024*1024||createHash('sha256').update(raw).digest('hex')!==hint.sha256)return undefined;return JSON.parse(raw);}catch{return undefined;}};
  const commit=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v),digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
  const head=p.headSha,base=p.baseCommit,publicationDigest=p.publicationDigest;
  if(p.stage!=='frozen'||p.status!=='frozen_independent_review_incomplete'||p.resume?.mode!=='resume_frozen_content_review_incomplete'
    ||p.resume?.automatic!==true||p.resume?.requiresUser!==false||p.requiresUser!==false||p.publishedOrCounted!==false||p.roundClosed!==true
    ||!Number.isSafeInteger(p.freezeCount)||p.freezeCount<1||p.freezeCount>2||!commit(head)||!commit(base)||head===base||!digest(publicationDigest)
    ||!Number.isSafeInteger(p.pr?.number)||p.pr.number<1||p.pr?.state!=='OPEN'||p.pr?.isDraft!==true||p.pr?.headSha!==head
    ||typeof p.runId!=='string'||!p.runId||typeof p.idempotencyKey!=='string'||!p.idempotencyKey
    ||round?.day!==p.day||round?.session!==p.session||round?.directory!==p.directory||round?.roundClosed!==true
    ||round?.status!=='closed_wrap_up_frozen_independent_review_incomplete'||round?.publications!==0||round?.completed!==0)
    return fail('observed_frozen_flags_inconsistent');
  const closeout=read(e.safeCheckpoint), freeze=read(e.freeze), content=read(e.contentReview), technical=read(e.technicalReview);
  if(!closeout||!freeze||!content||!technical||Object.values(e).some(h=>h.status!=='verified'))return fail('observed_frozen_receipt_unreadable');
  for(const [name,ref] of Object.entries({finalQuestionLedger:closeout.questionLedger,historyPrepared:closeout.historyPrepared,
    historyPublishedAuthoritativeUnchanged:closeout.historyPublishedAuthoritativeUnchanged,verification:closeout.verification,
    sourceReview:closeout.sourceReview,nativeTerminal:freeze.nativeTerminal,sourceEvidence:freeze.sourceEvidence?.[0]}))e[name]=evidenceHint(ref,evidenceRoot);
  if(Object.values(e).some(h=>h.status!=='verified'))return fail('observed_frozen_evidence_mismatch');
  const src=read(e.sourceReview),native=read(e.nativeTerminal);
  if(closeout.schemaVersion!==1||closeout.kind!=='collection-round-closeout'||closeout.status!==round.status
    ||closeout.day!==p.day||closeout.session!==p.session||closeout.publications!==0||closeout.endToEndCompleted!==0
    ||closeout.wrapUpObserved!==true||closeout.requiresUser!==false||closeout.runId!==p.runId||closeout.idempotencyKey!==p.idempotencyKey
    ||closeout.baseCommit!==base||closeout.reviewedHeadSha!==head||closeout.publicationDigest!==publicationDigest
    ||closeout.pr?.number!==p.pr.number||closeout.pr?.headSha!==head||closeout.pr?.state!=='OPEN'||closeout.pr?.isDraft!==true
    ||!same(closeout.freeze,p.freeze)||!same(closeout.contentReviewPartial,p.contentReviewPartial)||!same(closeout.technicalReviewPartial,p.technicalReviewPartial)
    ||!same(closeout.processingManifest,round.processingManifest)||state.sourceHistoryPath!==closeout.historyPublishedAuthoritativeUnchanged?.path
    ||freeze.baseCommit!==base||freeze.reviewedHeadSha!==head||freeze.publicationDigest!==publicationDigest
    ||!same(freeze.history,closeout.historyPrepared)||!same(freeze.questionLedger,closeout.questionLedger)
    ||!same(freeze.processingManifest,closeout.processingManifest)||!same(freeze.sourceReview,closeout.sourceReview)
    ||!Array.isArray(freeze.sourceEvidence)||freeze.sourceEvidence.length!==1||freeze.sourceEvidence[0].sourceId!==closeout.sourceId
    ||src?.status!=='approved'||src?.runId!==p.runId||src?.sourceId!==closeout.sourceId
    ||native?.run?.id!==p.runId||native.run.status!=='completed'||!Array.isArray(native.run.deliveryIds)||native.run.deliveryIds.length!==1||native.run.deliveryIds[0]!==closeout.sourceId
    ||content.decision!=='partial'||content.status!=='PARTIAL_WRAPUP_REQUIRED'||content.approved!==false
    ||content.reviewedHeadSha!==head||content.reviewedBaseSha!==base||content.publicationDigest!==publicationDigest||!same(content.freeze,p.freeze)
    ||technical.decision!=='not_approved'||technical.status!=='partial_wrap_up'||technical.candidateCommit!==head
    ||technical.baseCommit!==base||technical.publicationDigest!==publicationDigest||!same(technical.freeze,p.freeze)
    ||!Array.isArray(closeout.notPerformed)||!['owner release intent','merge','sync'].every(k=>closeout.notPerformed.includes(k)))
    return fail('observed_frozen_receipt_identity_inconsistent');
  return {mode:'resume_frozen_content_review_incomplete',checkpointSchema:'observed_frozen_partial_closeout_v1',evidence:e,
    baseCommit:base,candidateCommit:head,publicationDigest,prNumber:p.pr.number,runId:p.runId,
    contentDecision:content.decision,technicalDecision:technical.decision};
};
const resumeEvidenceHint = publication => {
  const frozen = publication?.stage === 'frozen_content_review_incomplete';
  const ready=publication?.stage==='draft_ready_for_freeze';
  if (publication?.stage !== 'draft_weights_pending' && !frozen && !ready) return undefined;
  let evidenceRoot;
  try { evidenceRoot = dirname(realpathSync(stateFile)); } catch {
    return { mode: 'checkpoint_mismatch_inspect_only', problem: 'state_path_unavailable' };
  }
  if (ready) return resumeReadyForFreezeHint(publication,evidenceRoot);
  const original = publication.originalRuns;
  const rejected = publication.rejectedRuns;
  const boundedRuns = runs => Array.isArray(runs) && runs.length <= 3
    ? runs.map(run => ({ ...select(run, ['runId', 'eligible', 'nativeStatus', 'publishedOrCounted']),
      sourceReview: evidenceHint(run?.sourceReview, evidenceRoot) }))
    : [];
  const sourceReviews = boundedRuns(original);
  const rejectedReviews = boundedRuns(rejected);
  const evidence = {
    draft: evidenceHint(publication.draft, evidenceRoot),
    processingManifest: evidenceHint(publication.processingManifest, evidenceRoot),
    safeCheckpoint: evidenceHint(publication.safeCheckpoint, evidenceRoot),
    sourceReviews,
    rejectedReviews,
  };
  const flags = publication.status === (frozen ? 'draft_pr_frozen_unpublished' : 'draft_prepared_unpublished')
    && publication.publishedOrCounted === false && publication.roundClosed === true
    && publication.resumeNextRound === true && publication.requiresUser === false
    && Array.isArray(original) && original.length > 0 && original.length === sourceReviews.length
    && Array.isArray(rejected) && rejected.length === rejectedReviews.length
    && original.length + rejected.length <= 3;
  const checks = [evidence.draft, evidence.processingManifest, evidence.safeCheckpoint,
    ...sourceReviews.map(x => x.sourceReview), ...rejectedReviews.map(x => x.sourceReview)];
  const details = {};
  let frozenConsistent = true;
  if (frozen) {
    const refs = {
      freeze: publication.freeze, finalQuestionLedger: publication.finalQuestionLedger,
      actualSkillExecutionTrace: publication.actualSkillExecutionTrace, ci: publication.ci?.evidence,
      contentReview: publication.finalReviews?.content, technicalReview: publication.finalReviews?.technical,
    };
    for (const [name, ref] of Object.entries(refs)) {
      evidence[name] = evidenceHint(ref, evidenceRoot);
      checks.push(evidence[name]);
    }
    Object.assign(details, select(publication, ['baseCommit', 'candidateCommit', 'publicationDigest', 'prNumber']),
      { contentDecision: scalar(publication.finalReviews?.content?.decision),
        technicalDecision: scalar(publication.finalReviews?.technical?.decision),
        ciRunId: scalar(publication.ci?.runId) });
    // Verify cross-receipt identity, not approval. The bounded local technical review
    // remains bounded; the incomplete content review must never be treated as approval.
    const readVerified = name => {
      const hint = evidence[name];
      if (hint?.status !== 'verified') return undefined;
      try {
        const raw = readFileSync(join(evidenceRoot, hint.relativePath));
        if (raw.length > 2 * 1024 * 1024 || createHash('sha256').update(raw).digest('hex') !== hint.sha256) return undefined;
        return JSON.parse(raw);
      } catch { return undefined; }
    };
    if (checks.every(x => x.status === 'verified')) {
      const closeout = readVerified('safeCheckpoint'), freeze = readVerified('freeze'),
        ci = readVerified('ci'), content = readVerified('contentReview'), technical = readVerified('technicalReview');
      const sameRef = (left, right) => left?.path === right?.path && left?.sha256 === right?.sha256 && typeof right?.sha256 === 'string';
      const head = publication.candidateCommit, digest = publication.publicationDigest, base = publication.baseCommit;
      const ciRunId = publication.ci?.runId, contentIncomplete = 'NOT_APPROVED_INCOMPLETE_WRAP_UP';
      frozenConsistent = typeof head === 'string' && /^[a-f0-9]{40}$/.test(head)
        && typeof base === 'string' && /^[a-f0-9]{40}$/.test(base)
        && head !== base && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) && Number.isSafeInteger(publication.prNumber) && publication.prNumber > 0
        && Number.isSafeInteger(ciRunId) && ciRunId > 0
        && publication.ownerIntentSubmitted !== true && publication.prDraft !== false
        && closeout?.stage === publication.stage && closeout.status === 'round_closed_wrap_up_unpublished'
        && closeout.requiresUser !== true && closeout.resumeNextRound !== false && closeout.roundClosed !== false
        && closeout.publishedOrCounted === false && closeout.ownerIntentSubmitted === false && closeout.prDraft === true
        && closeout.candidateCommit === head && closeout.baseCommit === base && closeout.publicationDigest === digest
        && closeout.prNumber === publication.prNumber && closeout.prCiRunId === publication.ci?.runId
        && closeout.prCiConclusion === 'success' && publication.ci?.conclusion === 'success'
        && ci?.id === publication.ci?.runId && ci?.head_sha === head && ci?.conclusion === 'success' && ci?.status === 'completed'
        && sameRef(closeout.freeze, refs.freeze) && sameRef(closeout.questionLedger, refs.finalQuestionLedger)
        && sameRef(closeout.processingFinal, refs.actualSkillExecutionTrace)
        && Array.isArray(original) && original.length === 1 && typeof original[0]?.runId === 'string'
        && original[0].runId.length > 0 && closeout.originalRunId === original[0].runId
        && sameRef(closeout.sourceReview, original[0].sourceReview)
        && sameRef(closeout.finalReviews?.content, refs.contentReview) && sameRef(closeout.finalReviews?.technical, refs.technicalReview)
        && closeout.finalReviews?.content?.decision === 'not_approved'
        && closeout.finalReviews.content.status === contentIncomplete
        && publication.finalReviews?.content?.status === contentIncomplete
        && closeout.finalReviews?.technical?.decision === 'PASS_BOUNDED_LOCAL_SINGLE_OWNER_GATE'
        && sameRef(freeze?.questionLedger, refs.finalQuestionLedger)
        && freeze?.reviewedHeadSha === head && freeze?.baseCommit === base && freeze?.publicationDigest === digest
        && content?.reviewedHeadSha === head && content?.publicationDigest === digest && content?.decision === 'not_approved'
        && content.status === contentIncomplete && details.contentDecision === 'not_approved' && technical?.candidateCommit === head
        && technical?.publicationDigest === digest && technical?.decision === 'PASS_BOUNDED_LOCAL_SINGLE_OWNER_GATE'
        && details.technicalDecision === technical?.decision;
    }
  }
  const ok = flags && frozenConsistent && checks.every(x => x.status === 'verified');
  return { mode: ok
    ? (frozen ? 'resume_frozen_content_review_incomplete' : 'resume_draft_weights_pending')
    : 'checkpoint_mismatch_inspect_only', evidence, ...(ok ? details : {}),
    ...(!flags ? { problem: 'checkpoint_flags_inconsistent' } : !frozenConsistent ? { problem: 'frozen_receipt_identity_inconsistent' } : {}) };
};
const checkpointHint = () => {
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) return { available: false };
    const publication = state.activeCollectionPublication;
    let resume;
    try {
      resume = observedFrozenShape(publication)
        ? observedFrozenHint(publication,state,dirname(realpathSync(stateFile)))
        : resumeEvidenceHint(publication);
    } catch {
      // An identified saved stage with malformed evidence must not fall back to
      // the generic discovery prompt. Unknown/missing state retains old behavior.
      if (observedFrozenShape(publication)||['draft_weights_pending', 'frozen_content_review_incomplete','draft_ready_for_freeze'].includes(publication?.stage)) {
        resume = { mode: 'checkpoint_mismatch_inspect_only', problem: 'checkpoint_evidence_unreadable' };
      }
    }
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    return {
      available: true, today,
      publication: {
        ...select(publication, ['status', 'stage', 'day', 'session', 'pr', 'head', 'finalHead', 'mergeSha',
          'publishedOrCounted', 'roundClosed', 'requiresUser', 'automaticResume']),
        ...(Array.isArray(publication?.originalRuns) ? { originalRunCount: publication.originalRuns.length } : {}),
      },
      resume,
      projection: select(state.collectorIdentityProjection, ['refreshRequired', 'currentDefaultCommit', 'activeLoadedCommit']),
      activeBatch: select(state.activeBatch, ['status', 'stage', 'runId', 'idempotencyKey', 'sessionId', 'batchId']),
      todayCounts: select(state.days?.[today], ['target', 'interviewsPublished', 'databaseVerified',
        'endToEndCompleted', 'knowledgeCreated', 'knowledgeMateriallyUpdated', 'knowledgeReused', 'goalSatisfied']),
      lastRound: select(state.collectionRound, ['day', 'session', 'status', 'nativeRunsStarted', 'previews', 'publications', 'completed']),
    };
  } catch { return { available: false }; }
};
const checkpointBlockReason = hint => {
  const resume = hint.resume;
  if (resume?.mode !== 'checkpoint_mismatch_inspect_only') return undefined;
  const e = resume.evidence ?? {};
  const refs = [['draft', e.draft], ['processingManifest', e.processingManifest], ['safeCheckpoint', e.safeCheckpoint],
    ...['freeze', 'finalQuestionLedger', 'actualSkillExecutionTrace', 'ci', 'contentReview', 'technicalReview','historyPrepared','historyPublishedAuthoritativeUnchanged','verification','sourceReview','sourceEvidence','nativeTerminal','weightPreparation','treeValidation','fullTests','targetedRecheck']
      .filter(name => Object.hasOwn(e, name)).map(name => [name, e[name]]),
    ...Object.keys(e).filter(name=>/^(content|technical)Audit[0-3]$/.test(name)).map(name=>[name,e[name]]),
    ...(e.sourceReviews ?? []).map((r, i) => [`sourceReviews[${i}]`, r.sourceReview]),
    ...(e.rejectedReviews ?? []).map((r, i) => [`rejectedReviews[${i}]`, r.sourceReview]),
    ...(e.draftFiles??[]).map((r,i)=>[`draftFiles[${i}]`,r])];
  const failures = refs.filter(([, ref]) => ref?.status !== 'verified')
    .map(([name, ref]) => `${name}:${ref?.status ?? 'missing'}`);
  if (resume.problem) failures.push(resume.problem);
  return `已保存断点需确定性复核（${failures.join(', ') || 'checkpoint_inconsistent'}）；未启动模型、未新增采集，请保留原稿和证据`;
};
const makePrompt = () => {
  const previous = existsSync(handoff) ? readFileSync(handoff, 'utf8').slice(0, 4000) : '（首次运行，没有交接）';
  const base = `${readFileSync(join(root, 'collection.prompt.md'), 'utf8')}\n\n<previous_handoff>\n${previous}\n</previous_handoff>`;
  const current = checkpointHint();
  const blocked = checkpointBlockReason(current);
  if (blocked) return { blocked };
  // This opt-out only disables advisory context; it cannot bypass SHA verification.
  if (process.env.NOWCODER_COLLECTION_CHECKPOINT_HINT === 'off' && current.resume?.mode!=='resume_draft_ready_for_freeze' && current.resume?.checkpointSchema!=='observed_frozen_partial_closeout_v1') return { prompt: base };
  const hint = JSON.stringify(current);
  return { prompt: `${base}\n\n<current_checkpoint_readonly>\n${hint}\n</current_checkpoint_readonly>\n上述仅是本次启动时的只读阶段提示，不是授权或审核证据。先核实权威状态、原run/PR、凭证哈希、当前实际加载pin和账户保护，再续接最早未完成阶段。已终验批次只做必要库存刷新，不重复加工/发布；不可跳过任何既有门禁，不另开并行写入。缺失或矛盾时仅取必要原始字段诊断。避免整份输出私账，逐阶段重新核对用量和状态。
【与原有质量和预算规则同时适用的阶段纪律】
- 若 resume.mode 为 resume_draft_ready_for_freeze，原草稿、逐题ledger、知识Skill回执、权重/反链、原生终态与源审已绑定完整closeout，尚未提交候选、冻结或独立终审。先核真实工作树HEAD/远端master、变更清单无新增漂移、逐一核证，已有权重和Skill只做必要no-op复查，不重建、不新增素材/preview/run，不把源审当发布批准。确认未变则冻结实际候选并做独立最终内容/技术审核，仍需全历史热度去重重投影和受影响兄弟稳定排序，随后原PR/CI/owner意图/合并/同步/PDF/DB/逐篇回读等原门禁。发现不一致只诊断/修正、重新冻结并独立复审。
- 若 checkpoint 的 resume.mode 为 resume_draft_weights_pending，优先按原run、原草稿与处理manifest、原closeout和来源审查SHA续接权重/双向关联/目录树/逐题ledger及实际Skill执行回执；再冻结精确最终输入，独立最终内容和技术审查，按原PR、CI、同步、PDF和逐篇回读验收。不得新建 preview、native run 或重审未变的终态来源来填数量。如果标记 checkpoint_mismatch_inspect_only，先核实不一致的证据，不能把提示当成通过，更不能另找来源绕过。
- 若 resume.checkpointSchema 为 observed_frozen_partial_closeout_v1，原实际冻结closeout及两份partial均核SHA/同源身份；它们只是原范围未完证据，不是任何发布批准。优先确认原PR、当前真实远端master及原冻结base；漂移时只以原候选与新base真实差异做受控rebase/refreeze、重新核权重与受影响兄弟排序及同新HEAD完整独立内容/技术审查，不改变原source/已准备历史/原回执。不得新建 preview、native run 或重复采集；旧冻结证据保留，未通过只收尾，不计数或新发现。
- 若 resume.continuationRound 为 true，立即核当前远端master和PR head；同一冻结SHA、范围未漂移时，本轮已完成的4份内容/4份技术审计仅作为已pin的部分覆盖，按closeout的remaining补最终独立绑定审核，不重复运行已核的全历史重投影、PDF或长审计，不执行旧未执行的审核回执草稿充当批准；如有漂移或发现问题仍按前项受控重冻和完整审查。真实独立的新批准与全部正式发布门禁不变。
- 若 resume.mode 为 resume_frozen_content_review_incomplete，按原冻结候选提交/摘要/PR、终态逐题ledger、Skill回执、CI和独立审核凭证续接。不要重建原稿、重复已核验的权重/绑定/Skill或重复采集。先核对实际远端head和base、冻结输入及凭证一致，独立内容审核以已核验内容审核及closeout记录的全部剩余事项为准（当前批次包括全历史热度去重重投影、受影响兄弟稳定排序），保留本次真实覆盖、必要补审及独立最终明确批准，既有 not_approved 不得当成通过。原有技术局部审核只在完全同SHA/范围且符合现行门禁时作其范围内证据，不是发布批准；若内容需修正则重新冻结并按现有规则复审。原冻结稿与权重经独立复核确实无需修正时，正式权重验证须为no-op；若发现实际问题，应修正、重新计算权重/绑定、冻结并复审。独立最终审查、原PR/CI、私有门禁、owner授权、同步/PDF/DB/逐篇回读及其他必需门禁无一减免。未过门禁不得合并、计数或发布；若证据或远端PR漂移，停止推进，诊断原批及凭证，不另开新来源。
- 来源审查终态即关闭对应 worker（确认其已写真实receipt并返回，使用现有代理生命周期操作）；不把已完成审查者的长历史用于另一阶段，不为凑数量追问已拒来源。新阶段确需独立人审时，在输入齐备、冻结SHA明确且使用量允许后新建独立短上下文审查者，仅传必要范围、证据路径、SHA和具体待审问题；工具支持时不继承无关历史。源审与最终内容/技术审核职责仍独立，不能由准备者自行批准。
- 默认每次工具输出不超过4000字：用脚本投影具体字段、计数、哈希和短错误；先列文件，必要时按指定段落读。不要反复 cat 全部 state、历史、完整目录、原始搜索/研究JSON或CI日志；逐篇完整源文与必要图像、技术材料仍须实际查看，可分段、明确覆盖，禁止省略。相同需要审查的图片用冻结路径/哈希定位，仅为审查必要时展示；不得因此取消独立核查。
- 每开阶段/子代理/后续指令前读取 usage，wrapUp=true 时不得开新阶段、预览、代理或额外研究，只让已运行任务停在可证安全边界和写交接；只做停止/收尾沟通。cachedTokens等仅供定位开销，原softLimit/hardLimit继续按全部输入（含缓存）+输出，不能减去缓存或调整上限。所有保护、题目证据、发布权与用户约束保持不变。` };
};
// 2026-11-24 user: a dropped connection must not cost the whole slot. A session that dies within minutes is
// started again after a pause; one that worked for a while is left for the next schedule, with its handoff.
const quickFailureMs = 10 * 60_000;
const retryDelays = (process.env.NOWCODER_COLLECTION_RETRY_MS ?? '300000,600000,1200000,1800000')
  .split(',').filter(value => value.trim()).map(Number).filter(ms => Number.isFinite(ms) && ms >= 0);
const attemptRun = () => new Promise(resolve => {
const started = Date.now();
let prepared;
try { prepared = makePrompt(); } catch {
  resolve({ outcome: 'failed', code: null, tokens: 0, elapsedMs: Date.now() - started,
    retryable: false, detail: '无法读取面经采集提示词或交接文件，未启动采集' });
  return;
}
if (prepared.blocked) {
  resolve({ outcome: 'failed', code: null, tokens: 0, elapsedMs: Date.now() - started,
    retryable: false, detail: prepared.blocked });
  return;
}
const prompt = prepared.prompt;
let tokens = 0, usage, stopped, errors = '', blocked, unavailableModel = false;
const meter = createRunMeter({ sessionsDir, startedAt: started });
const child = spawn(binary, ['exec', '--skip-git-repo-check', '--sandbox', 'danger-full-access', '--cd', join(homedir(), 'code/data-collector'), '-m', model, '-c', 'model_reasoning_effort="high"',
  // Every model call re-reads the whole context (window 475k), so compact early: this is what a long run costs.
  '-c', `model_auto_compact_token_limit=${process.env.NOWCODER_COLLECTION_COMPACT_TOKENS ?? 150_000}`, '--json', '-'], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
// Signal the whole group: a surviving grandchild would otherwise keep stdout open and wedge this run.
const killGroup = signal => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
const stop = reason => { stopped ??= reason; killGroup('SIGTERM'); setTimeout(() => killGroup('SIGKILL'), 10_000).unref(); };
const timer = setTimeout(() => stop('time_limit'), maxMs);
const measure = () => {
  usage = meter.read() ?? usage;
  if (usage) tokens = Math.max(tokens, usage.tokens);
  writeFileSync(usageFile, `${JSON.stringify({ at: new Date().toISOString(), tokens,
    ...(usage ? { meteredTokens: usage.tokens, cachedTokens: usage.cached,
      noncachedTokens: Math.max(0, tokens - usage.cached), outputTokens: usage.output, sessions: usage.sessions } : {}),
    softLimit: softTokens, hardLimit: maxTokens, elapsedMinutes: Math.round((Date.now() - started) / 60_000),
    wrapUp: tokens >= softTokens })}\n`, { mode: 0o600 });
  if (tokens > maxTokens) stop('token_limit');
  else if (!usage && Date.now() - started > unmeteredMs) stop('usage_unreadable');
};
measure();
const meterTimer = setInterval(measure, pollMs);
const blockTimer = setInterval(() => void checkRecovery().then(reason => {
  if (reason?.outcome === 'needs_user' && !stopped && child.exitCode === null && child.signalCode === null) {
    blocked = reason.detail;
    stop('needs_user');
  }
}), pollMs * 4);
const addError = chunk => {
  const text = errors + chunk;
  if (/\bmodel_(?:not_found|not_in_accessible_catalog)\b|model is not supported when using Codex/i.test(text)) unavailableModel = true;
  errors = text.slice(-2000);
};
child.stderr.on('data', addError);
let pending = '';
child.stdout.on('data', chunk => {
  const lines = (pending + chunk).split('\n'); pending = lines.pop();
  for (const line of lines) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'thread.started') meter.setRoot(event.thread_id);
    if (event.type === 'turn.completed') tokens = Math.max(tokens, (event.usage?.input_tokens ?? 0) + (event.usage?.output_tokens ?? 0));
    if (event.type === 'turn.failed' || event.type === 'error') addError(`\n${event.error?.code ?? event.code ?? ''} ${event.error?.message ?? event.message ?? ''}`);
  }
});
child.stdin.on('error', () => undefined);
child.stdin.end(prompt);
const finish = () => { clearTimeout(timer); clearInterval(meterTimer); clearInterval(blockTimer); };
child.on('error', error => { finish(); resolve({ outcome: 'failed', code: null, tokens, elapsedMs: Date.now() - started, detail: error.message }); });
child.on('exit', () => { finish(); killGroup('SIGKILL'); });
// Wait for both output streams to drain before classifying the failure.
child.on('close', code => {
  measure();
  const outcome = stopped ?? (code === 0 ? 'finished' : 'failed');
  if (outcome === 'failed' && unavailableModel) {
    resolve({ outcome, code, tokens, elapsedMs: Date.now() - started, retryable: false, detail: '当前命令行账号不支持所选模型，请检查 NOWCODER_COLLECTION_MODEL' });
    return;
  }
  resolve({ outcome, code, tokens, ...(usage ? { cachedTokens: usage.cached, sessions: usage.sessions } : {}), elapsedMs: Date.now() - started,
    ...(blocked ? { detail: blocked } : outcome === 'failed' && errors.trim() ? { detail: errors.trim().slice(-600) } : {}) });
});
});

let result;
for (let attempt = 0; ; attempt++) {
  utimesSync(lock, new Date(), new Date());
  const blockedBefore = await checkRecovery();
  result = blockedBefore ? { ...blockedBefore, code: null, tokens: 0, elapsedMs: 0 } : await attemptRun();
  record({ ...result, attempt });
  if (result.outcome !== 'failed' || result.retryable === false || result.elapsedMs >= quickFailureMs || attempt >= retryDelays.length) break;
  await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
}
rmSync(lock, { force: true });
// The session marks anything only the user can unblock with a 需要用户： line; alert once per distinct line.
const need = (existsSync(handoff) ? readFileSync(handoff, 'utf8') : '').split('\n').find(line => line.startsWith('需要用户：'));
const lastPath = join(root, 'collection.alerted.txt'), last = existsSync(lastPath) ? readFileSync(lastPath, 'utf8') : '';
const millions = `${(result.tokens / 1e6).toFixed(0)}M`;
const why = { token_limit: `token 到上限（${millions}），已停止，下轮按交接继续`, usage_unreadable: '读不到 token 用量，已提前停止', time_limit: `到时限（用量 ${millions}），下轮按交接继续`,
  needs_user: `牛客需要你本人处理，已停止采集：${result.detail}`, failed: `failed${result.detail ? `：${result.detail.split('\n').at(-1).slice(0, 160)}` : ''}` }[result.outcome];
const alert = need && need !== last ? need : result.outcome !== 'finished' ? `面经采集本轮异常结束：${why ?? result.outcome}` : undefined;
if (alert) {
  if (process.env.NOWCODER_COLLECTION_ALERTS !== 'off') await import('../packages/bridge/dist/autopilot/core.js').then(({ notifyUser }) => notifyUser(join(homedir(), '.data-collector'))(alert)).catch(() => undefined);
  if (need) writeFileSync(lastPath, need, { mode: 0o600 }); }
process.exit(result.outcome === 'finished' ? 0 : 1);
