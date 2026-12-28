import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain script without types
import { createRunMeter } from '../../scripts/codex-run-meter.mjs';

const RUNNER = join(__dirname, '../../scripts/nowcoder-collection-run.mjs');
let home: string, root: string, sessions: string;

const folder = (at = new Date()) => join(sessions, String(at.getFullYear()), String(at.getMonth() + 1).padStart(2, '0'), String(at.getDate()).padStart(2, '0'));
const meta = (id: string, parent?: string) => `${JSON.stringify({ type: 'session_meta', payload: { id, source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : 'exec' } })}\n`;
const used = (input: number, output = 0, cached = 1) => `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } })}\n`;
const script = (name: string, body: string) => { const path = join(home, name); writeFileSync(path, body); chmodSync(path, 0o755); return path; };
const cli = (requiresUser: boolean) => script('cli.cjs', `console.log(JSON.stringify({ requiresUser: ${requiresUser}, code: 'VERIFICATION', message: '需要验证' }));`);
const codex = (body: string) => script('codex', `#!${process.execPath}
const fs = require('node:fs'), say = value => process.stdout.write(JSON.stringify(value) + '\\n');
fs.writeFileSync(${JSON.stringify(join(home, 'args.json'))}, JSON.stringify(process.argv.slice(2)));
${body}`);
const run = (env: Record<string, string> = {}) => new Promise<{ code: number; entry: Record<string, unknown> }>(resolve => {
  execFile(process.execPath, [RUNNER], { env: {
    HOME: home, NOWCODER_COLLECTION_ALERTS: 'off', NOWCODER_AUTOPILOT_DIR: root, NOWCODER_AUTOPILOT_CODEX: join(home, 'codex'), NOWCODER_COLLECTION_CLI: join(home, 'cli.cjs'),
    NOWCODER_COLLECTION_SESSIONS_DIR: sessions, NOWCODER_COLLECTION_POLL_MS: '50', NOWCODER_COLLECTION_RETRY_MS: '', NOWCODER_COLLECTION_MAX_MS: '10000', ...env } },
  error => resolve({ code: error ? Number(error.code) : 0, entry: JSON.parse(readFileSync(join(root, 'collection.log.jsonl'), 'utf8').trim().split('\n').at(-1)!) }));
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'collection-run-')); root = join(home, 'pilot'); sessions = join(home, 'sessions');
  for (const path of [root, folder(), join(home, 'code/data-collector')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(root, 'collection.prompt.md'), 'prompt');
  cli(false);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('codex run meter', () => {
  it('sums the run and its nested sub-agents, not other sessions, and follows a file as it grows', () => {
    const meter = createRunMeter({ sessionsDir: sessions, startedAt: Date.now() - 1000 });
    meter.setRoot('root');
    expect(meter.read()).toBeUndefined();
    writeFileSync(join(folder(), 'a.jsonl'), meta('root') + used(100, 5));
    writeFileSync(join(folder(), 'b.jsonl'), meta('child', 'root') + used(30));
    writeFileSync(join(folder(), 'c.jsonl'), meta('grandchild', 'child') + used(7));
    writeFileSync(join(folder(), 'd.jsonl'), meta('someone-else') + used(9000));
    expect(meter.read()).toMatchObject({ tokens: 142, sessions: 3 });
    const next = used(200, 5);
    writeFileSync(join(folder(), 'a.jsonl'), next.slice(0, 20), { flag: 'a' });
    expect(meter.read()).toMatchObject({ tokens: 142 });
    writeFileSync(join(folder(), 'a.jsonl'), next.slice(20), { flag: 'a' });
    expect(meter.read()).toMatchObject({ tokens: 242 });
  });
});

describe('nowcoder collection runner', () => {
  it.each([
    ['', '', 'gpt-6.1-sol'],
    ['  ', 'shared', 'shared'],
    [' local ', 'shared', 'local'],
  ])('selects the collection model (%j) before the shared model (%j)', async (local, shared, expected) => {
    codex('process.exit(0);');
    const { code } = await run({ NOWCODER_COLLECTION_MODEL: local, NOWCODER_AUTOPILOT_MODEL: shared });
    expect(code).toBe(0);
    const args: string[] = JSON.parse(readFileSync(join(home, 'args.json'), 'utf8'));
    expect(args[args.indexOf('-m') + 1]).toBe(expected);
  });

  it.each([
    "say({type:'turn.failed',error:{code:'model_not_found',message:'legacy model'}});",
    "console.error('The selected model is not supported when using Codex with a ChatGPT account.');",
  ])('does not retry an unavailable model even if the error scrolls out of the log (%s)', async failure => {
    codex(failure + "console.error('x'.repeat(3000)); process.exitCode = 1;");
    const { code, entry } = await run({ NOWCODER_COLLECTION_RETRY_MS: '0,0' });
    expect(code).toBe(1);
    expect(entry).toMatchObject({ outcome: 'failed', attempt: 0, tokens: 0 });
    expect(entry.detail).toContain('NOWCODER_COLLECTION_MODEL');
  });

  it('retries a dropped connection only when a retry is configured', async () => {
    codex("say({type:'turn.failed',error:{message:'stream disconnected'}}); process.exitCode=1;");
    expect((await run()).entry).toMatchObject({ outcome: 'failed', attempt: 0 });
    expect((await run({ NOWCODER_COLLECTION_RETRY_MS: '0' })).entry).toMatchObject({ outcome: 'failed', attempt: 1 });
  });

  it('checks for user restrictions again before retrying', async () => {
    codex(`fs.writeFileSync(${JSON.stringify(join(home, 'cli.cjs'))}, "console.log(JSON.stringify({requiresUser:true,code:'VERIFICATION',message:'verify'}))"); process.exitCode = 1;`);
    expect((await run({ NOWCODER_COLLECTION_RETRY_MS: '0' })).entry).toMatchObject({ outcome: 'needs_user', detail: 'VERIFICATION verify' });
  });

  it('does not start an unchecked run when recovery is unavailable', async () => {
    script('cli.cjs', "console.log('not a recovery response');");
    codex('process.exit(0);');
    const { code, entry } = await run();
    expect(code).toBe(1);
    expect(entry).toMatchObject({ outcome: 'failed', tokens: 0 });
    expect(existsSync(join(home, 'args.json'))).toBe(false);
  });

  it('supplies a bounded current checkpoint instead of raw historical state on each retry', async () => {
    const stateFile = join(home, 'state.json');
    const first = {
      activeCollectionPublication: {
        status: 'safe_checkpoint', stage: 'processing', publishedOrCounted: false,
        automaticResume: false, pr: 88, originalRuns: [{ secret: 'RAW-SOURCE-MUST-NOT-ENTER-PROMPT' }],
      },
      collectorIdentityProjection: { refreshRequired: false, activeLoadedCommit: 'a'.repeat(40) },
      sourceExclusions: Array.from({ length: 1000 }, () => 'RAW-HISTORY-MUST-NOT-ENTER-PROMPT'),
    };
    const completed = {
      ...first, activeCollectionPublication: {
        ...first.activeCollectionPublication, status: 'end_to_end_verified_inventory_refresh_pending',
        stage: 'publication_complete', publishedOrCounted: true, roundClosed: true,
        mergeSha: 'b'.repeat(40),
      },
      collectorIdentityProjection: { ...first.collectorIdentityProjection, refreshRequired: true },
    };
    writeFileSync(stateFile, JSON.stringify(first));
    const capture = join(home, 'prompts.jsonl');
    codex(`
      const prompt = fs.readFileSync(0, 'utf8');
      fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify(prompt) + '\\n');
      if (fs.readFileSync(${JSON.stringify(capture)}, 'utf8').trim().split('\\n').length === 1) {
        fs.writeFileSync(${JSON.stringify(stateFile)}, ${JSON.stringify(JSON.stringify(completed))});
        say({type:'turn.failed',error:{message:'stream disconnected'}}); process.exitCode=1;
      }
    `);
    const { code, entry } = await run({ NOWCODER_COLLECTION_RETRY_MS: '0', NOWCODER_COLLECTION_STATE_FILE: stateFile });
    expect(code).toBe(0);
    expect(entry.attempt).toBe(1);
    const prompts = readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('"status":"safe_checkpoint"');
    expect(prompts[1]).toContain('"status":"end_to_end_verified_inventory_refresh_pending"');
    expect(prompts[1]).toContain('"refreshRequired":true');
    expect(prompts[1]).not.toContain('RAW-SOURCE-MUST-NOT-ENTER-PROMPT');
    expect(prompts[1]).not.toContain('RAW-HISTORY-MUST-NOT-ENTER-PROMPT');
    expect(prompts[1].length).toBeLessThan(3000);
  });

  it.each(['valid','draft-byte','source-ref','flag','extra-file-ref','closeout-id'])('recognizes the actual ready-for-freeze checkpoint with exact bytes (%s)', async mode => {
    const stateFile=join(home,'state.json'), e=join(home,'evidence'), w=join(e,'resource-worktree');mkdirSync(w,{recursive:true});
    const ref=(name:string, value:unknown, raw=false)=>{const path=join(e,name), bytes=raw?String(value):JSON.stringify(value);writeFileSync(path,bytes);return {path,sha256:createHash('sha256').update(bytes).digest('hex')};};
    const draft=ref('resource-worktree/draft.md','synthetic ready article',true), extra=ref('resource-worktree/weights.json','synthetic weights',true);
    const runId='run-1',sourceId='source-1',articleKey='source-article',base='a'.repeat(40);
    const sourceReview=ref('source.json',{runId,sourceId,decision:'eligible_with_source_limits',publicationApproval:false,publicRepositoryModified:false});
    const nativeTerminal=ref('terminal.json',{id:runId,status:'completed',accepted:1,delivered:1,terminalOwnedTabs:0});
    const processingManifest=ref('processing.json',{status:'done'}), finalQuestionLedger=ref('ledger.json',{questions:3}),historyPrepared=ref('history.json',{history:'private'}),weightPreparation=ref('weights.json',{complete:true});
    const validation={tree:ref('tree.log','pass',true),treeErrors:0,fullTests:ref('test.log','pass',true),fullTestsSummary:{tests:1,pass:1,fail:0},diffCheckPassed:true};
    const closeout=ref('closeout.json',{schemaVersion:1,kind:'round-safe-closeout',status:'draft_ready_for_freeze_not_reviewed',runId:mode==='closeout-id'?'other':runId,sourceId,articleKey,baseCommit:base,currentHeadIsBase:true,candidateCommit:null,pullRequest:null,masterRecheckedAtBoundary:base,worktree:w,branch:'content/fixture',draftFiles:[{path:'draft.md',sha256:draft.sha256},{path:mode==='extra-file-ref'?'../weights.json':'weights.json',sha256:extra.sha256}],nativeTerminal,sourceReview,workingHistory:historyPrepared,questionLedger:finalQuestionLedger,knowledgeProcessing:processingManifest,weightPreparation,validation,counts:{nativeRuns:1,publications:0,nativeCompleted:1,sourceApproved:1,questions:3,bound:1,pending:2},publishedOrCounted:false,requiresUser:false});
    writeFileSync(stateFile,JSON.stringify({activeCollectionPublication:{status:'draft_ready_for_freeze_not_reviewed',stage:'draft_ready_for_freeze',worktree:w,branch:'content/fixture',baseCommit:base,originalRuns:[{runId,sourceId,articleKeyCandidate:articleKey,sourceReview,publishedOrCounted:false}],publishedOrCounted:false,roundClosed:true,requiresUser:false,automaticResume:mode!=='flag',safeCheckpoint:'only prose, not evidence',draft,processingManifest,finalQuestionLedger,historyPrepared,closeout,resume:{mode:'resume_draft_weights_pending',weightsAlreadyPrepared:true,finalSkillBindingsComplete:true,doNotRecollect:true,doNotRepeatUnchangedSourceReview:true}}}));
    if(mode==='draft-byte')writeFileSync(extra.path,'tampered');if(mode==='source-ref')writeFileSync(sourceReview.path,'tampered');
    const capture=join(home,'prompt.txt');codex(`fs.writeFileSync(${JSON.stringify(capture)},fs.readFileSync(0,'utf8'));process.exitCode=0;`);
    const {code,entry}=await run({NOWCODER_COLLECTION_STATE_FILE:stateFile,NOWCODER_COLLECTION_RETRY_MS:'0,0',NOWCODER_COLLECTION_CHECKPOINT_HINT:'off'});
    if(mode!=='valid'){expect(code).toBe(1);expect(entry).toMatchObject({outcome:'failed',tokens:0,attempt:0,retryable:false});expect(existsSync(capture)).toBe(false);expect(existsSync(join(root,'collection.lock'))).toBe(false);return;}
    expect(code, JSON.stringify(entry)).toBe(0);const prompt=readFileSync(capture,'utf8');expect(prompt).toContain('"mode":"resume_draft_ready_for_freeze"');expect(prompt).toContain('"draftFilesVerified":2');expect(prompt).not.toContain('synthetic ready article');expect(prompt).not.toContain('synthetic weights');
  });

  it.each([[false, false], [true, false], [true, true]])('resumes a saved draft or blocks on SHA mismatch (tampered=%s, hint disabled=%s)', async (tampered, hintDisabled) => {
    const stateFile = join(home, 'state.json');
    const e = join(home, 'evidence');
    mkdirSync(e);
    const ref = (name: string, content: string) => {
      const path = join(e, name);
      writeFileSync(path, content);
      return { path, sha256: createHash('sha256').update(content).digest('hex') };
    };
    const sourceReview = ref('source-review.json', JSON.stringify({ eligible: true, decision: 'eligible' }));
    const rejection = ref('rejected-review.json', JSON.stringify({ eligible: false, decision: 'rejected' }));
    const draft = ref('draft.md', 'original question draft');
    const processingManifest = ref('manifest.json', JSON.stringify({ status: 'draft_weights_pending' }));
    const safeCheckpoint = ref('checkpoint.json', JSON.stringify({
      status: 'round_closed_wrap_up_unpublished', noReplay: true, publicationSubmitted: false,
    }));
    writeFileSync(stateFile, JSON.stringify({
      activeCollectionPublication: {
        status: 'draft_prepared_unpublished', stage: 'draft_weights_pending',
        requiresUser: false, publishedOrCounted: false, roundClosed: true,
        resumeNextRound: true, originalRuns: [{ runId: 'run-1', sourceReview }],
        rejectedRuns: [{ runId: 'run-2', eligible: false, sourceReview: rejection }],
        draft, processingManifest, safeCheckpoint,
      },
      collectorIdentityProjection: { refreshRequired: false },
    }));
    if (tampered) writeFileSync(draft.path, 'unreviewed change');
    const capture = join(home, 'prompt.txt');
    codex(`fs.writeFileSync(${JSON.stringify(capture)}, fs.readFileSync(0,'utf8')); process.exitCode=0;`);
    const { code, entry } = await run({ NOWCODER_COLLECTION_STATE_FILE: stateFile, NOWCODER_COLLECTION_RETRY_MS: '0,0',
      ...(hintDisabled ? { NOWCODER_COLLECTION_CHECKPOINT_HINT: 'off' } : {}) });
    if (tampered) {
      expect(code).toBe(1);
      expect(entry).toMatchObject({ outcome: 'failed', tokens: 0, attempt: 0, retryable: false });
      expect(entry.detail).toContain('draft:mismatch');
      expect(existsSync(capture)).toBe(false);
      expect(existsSync(join(home, 'args.json'))).toBe(false);
      expect(existsSync(join(root, 'collection.lock'))).toBe(false);
      return;
    }
    expect(code).toBe(0);
    const prompt = readFileSync(capture, 'utf8');
    expect(prompt).toContain('"mode":"resume_draft_weights_pending"');
    expect(prompt).toContain('不得新建 preview、native run');
    expect(prompt).toContain('来源审查终态即关闭对应 worker');
    expect(prompt).toContain('默认每次工具输出不超过4000字');
    expect(prompt).toContain('独立最终内容和技术审查');
    expect(prompt).not.toContain('original question draft');
    expect(prompt).toContain(draft.sha256);
  });

  it.each(['ok', 'freeze', 'ledger', 'trace', 'ci', 'content', 'technical', 'head', 'flags', 'hint-off', 'malformed-head', 'missing-ci-id', 'zero-ci-id', 'content-rejected', 'owner-drift', 'run-drift', 'ledger-crossref'])(
    'resumes frozen review only with exact saved receipts (%s)', async fault => {
      const stateFile = join(home, 'state.json');
      const ref = (name: string, value: unknown) => {
        const path = join(home, name);
        const raw = JSON.stringify(value);
        writeFileSync(path, raw);
        return { path, sha256: createHash('sha256').update(raw).digest('hex') };
      };
      const candidateCommit = 'a'.repeat(40), baseCommit = 'b'.repeat(40), publicationDigest = 'c'.repeat(64);
      const finalQuestionLedger = ref('ledger.json', { synthetic: true });
      const closeoutLedger = fault === 'ledger-crossref' ? ref('other-ledger.json', { synthetic: 'other' }) : finalQuestionLedger;
      const freeze = ref('freeze.json', { baseCommit, reviewedHeadSha: candidateCommit, publicationDigest, questionLedger: finalQuestionLedger });
      const actualSkillExecutionTrace = ref('trace.json', { synthetic: true });
      const sourceReview = ref('source.json', { synthetic: true });
      const contentStatus = fault === 'content-rejected' ? 'FULL_REJECTED' : 'NOT_APPROVED_INCOMPLETE_WRAP_UP';
      const content = { ...ref('content.json', { reviewedHeadSha: candidateCommit, publicationDigest, decision: 'not_approved', status: contentStatus, privateNote: 'sensitive-parsed-receipt' }), decision: 'not_approved', status: contentStatus };
      const technical = { ...ref('technical.json', { candidateCommit, publicationDigest, decision: 'PASS_BOUNDED_LOCAL_SINGLE_OWNER_GATE' }), decision: 'PASS_BOUNDED_LOCAL_SINGLE_OWNER_GATE' };
      const ciRunId = fault === 'missing-ci-id' ? undefined : fault === 'zero-ci-id' ? 0 : 42;
      const ci = { runId: ciRunId, conclusion: 'success', evidence: ref('ci.json', { id: ciRunId, head_sha: candidateCommit, conclusion: 'success', status: 'completed' }) };
      const safeCheckpoint = ref('closeout.json', { candidateCommit, baseCommit, publicationDigest, prNumber: 290, prDraft: true, ownerIntentSubmitted: false, prCiRunId: ciRunId, originalRunId: fault === 'run-drift' ? 'other-run' : 'run-1', prCiConclusion: 'success', stage: 'frozen_content_review_incomplete', status: 'round_closed_wrap_up_unpublished', publishedOrCounted: false, freeze, questionLedger: closeoutLedger, processingFinal: actualSkillExecutionTrace, sourceReview, finalReviews: { content, technical } });
      const publication = {
        status: 'draft_pr_frozen_unpublished', stage: 'frozen_content_review_incomplete', requiresUser: false,
        publishedOrCounted: false, roundClosed: true, resumeNextRound: true, originalRuns: [{ runId: 'run-1', sourceReview }],
        rejectedRuns: [{ runId: 'run-2', sourceReview: ref('reject.json', {}) }],
        draft: ref('draft.json', 'sensitive fixture'), processingManifest: ref('manifest.json', {}),
        safeCheckpoint, candidateCommit, baseCommit, publicationDigest, prNumber: 290, freeze, finalQuestionLedger,
        actualSkillExecutionTrace, ci, finalReviews: { content, technical },
      };
      const tamper = { freeze, ledger: finalQuestionLedger, trace: actualSkillExecutionTrace, ci: ci.evidence, content, technical }[fault];
      if (tamper) writeFileSync(tamper.path, 'changed');
      if (fault === 'head') publication.candidateCommit = 'd'.repeat(40);
      if (fault === 'malformed-head') Object.assign(publication, { candidateCommit: { toString: null, valueOf: null } });
      if (fault === 'flags') publication.publishedOrCounted = true;
      if (fault === 'owner-drift') Object.assign(publication, { ownerIntentSubmitted: true });
      if (fault === 'hint-off') writeFileSync(content.path, 'changed');
      writeFileSync(stateFile, JSON.stringify({ activeCollectionPublication: publication }));
      const capture = join(home, 'prompt.txt');
      codex(`fs.writeFileSync(${JSON.stringify(capture)}, fs.readFileSync(0,'utf8')); process.exitCode=0;`);
      const { code, entry } = await run({ NOWCODER_COLLECTION_STATE_FILE: stateFile, NOWCODER_COLLECTION_RETRY_MS: '0,0',
        ...(fault === 'hint-off' ? { NOWCODER_COLLECTION_CHECKPOINT_HINT: 'off' } : {}) });
      if (fault !== 'ok') {
        expect(code).toBe(1);
        expect(entry).toMatchObject({ outcome: 'failed', tokens: 0, retryable: false, attempt: 0 });
        expect(existsSync(capture)).toBe(false);
        expect(existsSync(join(root, 'collection.lock'))).toBe(false);
        return;
      }
      expect(code).toBe(0);
      const prompt = readFileSync(capture, 'utf8');
      expect(prompt).toContain('"mode":"resume_frozen_content_review_incomplete"');
      expect(prompt).toContain('"contentDecision":"not_approved"');
      expect(prompt).toContain('"prNumber":290');
      expect(prompt).toContain('全历史热度去重重投影');
      expect(prompt).not.toContain('sensitive fixture');
      expect(prompt).not.toContain('sensitive-parsed-receipt');
    });

  it.each(['ok','hint-off','freeze','closeout','source','ledger','history','native','content','technical','head','run','round','flags','mode','approval','history-path'])(
    'recognizes the observed frozen partial closeout shape without generic discovery (%s)', async fault => {
      const stateFile=join(home,'state.json'), dir=join(home,'2026-12-27/session-2100'); mkdirSync(dir,{recursive:true});
      const ref=(name:string,value:unknown)=>{const path=join(dir,name),raw=JSON.stringify(value);writeFileSync(path,raw);return {path,sha256:createHash('sha256').update(raw).digest('hex')};};
      const baseCommit='a'.repeat(40),headSha='b'.repeat(40),publicationDigest='c'.repeat(64),runId='test-original-run',sourceId='abc123def456',idempotencyKey='test-original-key',day='2026-12-27',session='2100';
      const pr={number:333,state:'OPEN',isDraft:true,headSha};
      const questionLedger=ref('ledger.json',{privateNote:'DO_NOT_PRINT_PRIVATE_LEDGER'}),processingManifest=ref('processing.json',{}), historyPrepared=ref('history400.json',{}),historyPublishedAuthoritativeUnchanged=ref('history399.json',{}),verification=ref('verification.json',{});
      const sourceReview=ref('source.json',{status:'approved',runId,sourceId}),nativeTerminal=ref('native.json',{run:{id:runId,status:'completed',deliveryIds:[sourceId]}}), sourceEvidence={...ref('raw-source.json',{privateNote:'DO_NOT_PRINT_PRIVATE_SOURCE'}),sourceId};
      const freeze=ref('freeze.json',{baseCommit,reviewedHeadSha:headSha,publicationDigest,history:historyPrepared,questionLedger,processingManifest,sourceReview,nativeTerminal,sourceEvidence:[sourceEvidence]});
      const contentReviewPartial=ref('content.json',{decision:fault==='approval'?'approved':'partial',status:'PARTIAL_WRAPUP_REQUIRED',approved:false,reviewedHeadSha:headSha,reviewedBaseSha:baseCommit,publicationDigest,freeze});
      const technicalReviewPartial=ref('technical.json',{decision:'not_approved',status:'partial_wrap_up',candidateCommit:headSha,baseCommit,publicationDigest,freeze});
      const closeout=ref('closeout.json',{schemaVersion:1,kind:'collection-round-closeout',status:'closed_wrap_up_frozen_independent_review_incomplete',day,session,publications:0,endToEndCompleted:0,wrapUpObserved:true,requiresUser:false,sourceId,runId,idempotencyKey,pr,baseCommit,reviewedHeadSha:headSha,publicationDigest,freeze,sourceReview,questionLedger,processingManifest,verification,historyPrepared,historyPublishedAuthoritativeUnchanged,contentReviewPartial,technicalReviewPartial,notPerformed:['owner release intent','merge','sync']});
      const publication={day,session,directory:dir,status:'frozen_independent_review_incomplete',stage:'frozen',runId,idempotencyKey,baseCommit,headSha,publicationDigest,freeze,publishedOrCounted:false,roundClosed:true,freezeCount:1,resume:{mode:'resume_frozen_content_review_incomplete',automatic:true,requiresUser:false},pr,requiresUser:false,contentReviewPartial,technicalReviewPartial};
      const round={day,session,directory:dir,status:'closed_wrap_up_frozen_independent_review_incomplete',publications:0,completed:0,roundClosed:true,processingManifest,closeout};
      const tamper:Record<string,{path:string}>= {freeze,closeout,source:sourceReview,ledger:questionLedger,history:historyPrepared,native:nativeTerminal,content:contentReviewPartial,technical:technicalReviewPartial};
      if(tamper[fault])writeFileSync(tamper[fault].path,'changed');
      if(fault==='head')publication.headSha='d'.repeat(40);
      if(fault==='run')publication.runId='wrong-run';
      if(fault==='round')round.status='wrong-round';
      if(fault==='flags')publication.publishedOrCounted=true;
      if(fault==='mode')publication.resume.mode='discover';
      writeFileSync(stateFile,JSON.stringify({activeCollectionPublication:publication,collectionRound:round,sourceHistoryPath:fault==='history-path'?historyPrepared.path:historyPublishedAuthoritativeUnchanged.path}));
      const capture=join(home,'prompt.txt');codex(`fs.writeFileSync(${JSON.stringify(capture)}, fs.readFileSync(0,'utf8')); process.exitCode=0;`);
      const {code,entry}=await run({NOWCODER_COLLECTION_STATE_FILE:stateFile,NOWCODER_COLLECTION_RETRY_MS:'0,0',...(fault==='hint-off'?{NOWCODER_COLLECTION_CHECKPOINT_HINT:'off'}:{})});
      if(fault!=='ok'&&fault!=='hint-off'){
        expect(code).toBe(1);expect(entry).toMatchObject({outcome:'failed',tokens:0,retryable:false,attempt:0});expect(existsSync(capture)).toBe(false);expect(existsSync(join(root,'collection.lock'))).toBe(false);return;
      }
      expect(code).toBe(0);const prompt=readFileSync(capture,'utf8');expect(prompt).toContain('"mode":"resume_frozen_content_review_incomplete"');expect(prompt).toContain('"checkpointSchema":"observed_frozen_partial_closeout_v1"');expect(prompt).toContain('"technicalDecision":"not_approved"');expect(prompt).toContain('"contentDecision":"partial"');expect(prompt).toContain('不得新建 preview、native run');expect(prompt).not.toContain('DO_NOT_PRINT_PRIVATE_LEDGER');expect(prompt).not.toContain('DO_NOT_PRINT_PRIVATE_SOURCE');
    });

  it.each(['ok','hint-off','origin','round','dir','automatic','source-key','head','closeout-ref','ledger-crossref','history-path','published','new-run','preview','content-approved','technical-approved','audit-crossref','audit-tamper','byte-head','native-key','native-source','freeze-tamper','technical-pdf-head','technical-pdf-digest','technical-boundary-base','content-audit-kind','technical-audit-kind','audit-errors','audit-ref-errors','variant-errors'])(
    'strictly resumes the observed second-round refrozen closeout (%s)', async fault => {
      const stateFile=join(home,'state.json'), day='2026-12-27',session='2100',day2='2026-12-28',session2='0900', origin=join(realpathSync(home),day,'session-'+session), dir=join(origin,'resume-20261228-0900');mkdirSync(dir,{recursive:true});
      const ref=(name:string,value:unknown)=>{const path=join(dir,name),raw=JSON.stringify(value);writeFileSync(path,raw);return {path,sha256:createHash('sha256').update(raw).digest('hex')};};
      const baseCommit='a'.repeat(40),headSha='b'.repeat(40),publicationDigest='c'.repeat(64),runId='original-run',sourceId='abc123def456',idempotencyKey='original-key';
      const pr={number:333,state:'OPEN',isDraft:true,headSha};
      const questionLedger=ref('ledger.json',{secret:'DO_NOT_PRINT_PRIVATE_LEDGER'}),processingManifest=ref('processing.json',{}),historyPrepared=ref('history400.json',{}),historyPublishedAuthoritativeUnchanged=ref('history399.json',{}),verification=ref('verification.json',{}),sourceReview=ref('source.json',{status:'approved',runId,sourceId}),nativeTerminal=ref('native.json',{run:{id:runId,status:'completed',spec:{idempotencyKey:fault==='native-key'?'other':idempotencyKey},idempotencyLineage:[idempotencyKey],deliveryIds:[fault==='native-source'?'other':sourceId]}}),sourceEvidence={...ref('raw.json',{}),sourceId};
      const freeze=ref('freeze.json',{baseCommit,reviewedHeadSha:headSha,publicationDigest,history:historyPrepared,questionLedger,processingManifest,sourceReview,nativeTerminal,sourceEvidence:[sourceEvidence]});
      const byte=ref('byte.json',{kind:'independent-final-byte-and-heat-audit',head:fault==='byte-head'?'d'.repeat(40):headSha,base:baseCommit,publicationDigest,freezeSha256:freeze.sha256,errors:[]});
      const contentCompletedEvidence=[byte,ref('execution.json',{kind:fault==='content-audit-kind'?'other':'independent-execution-audit',errors:fault==='audit-errors'?['failure']:[]}),ref('pdf.json',{kind:'independent-pdf-static-pin-audit',errors:[]}),ref('variants.json',{kind:'independent-reader-variant-review',...(fault==='variant-errors'?{errors:['failure']}:{})})];
      const technicalCompletedAudits=[{...ref('core.json',{kind:'independent-technical-core-audit',candidateCommit:headSha,baseCommit,publicationDigest,errors:[]}),errors:0},{...ref('tech-pdf.json',{kind:'independent-pdf-static-audit',candidateCommit:fault==='technical-pdf-head'?'d'.repeat(40):headSha,publicationDigest:fault==='technical-pdf-digest'?'e'.repeat(64):publicationDigest,errors:[]}),errors:0},{...ref('boundary.json',{kind:'independent-boundary-audit',candidateCommit:headSha,baseCommit:fault==='technical-boundary-base'?'d'.repeat(40):baseCommit,publicationDigest,errors:[]}),errors:0},{...ref('pins.json',{kind:fault==='technical-audit-kind'?'other':'independent-private-pin-audit',errors:[]}),errors:fault==='audit-ref-errors'?1:0}];
      const contentReviewPartial=ref('content.json',{schemaVersion:1,kind:'independent-resource-content-review',decision:fault==='content-approved'?'approved':'partial',approved:false,stopBoundary:{wrapUp:true},remaining:['finish binding'],completedEvidence:contentCompletedEvidence});
      const technicalReviewPartial=ref('technical.json',{decision:fault==='technical-approved'?'approved':'not_approved',status:'partial_wrap_up',baseCommit,candidateCommit:headSha,publicationDigest,freeze,audits:technicalCompletedAudits});
      const evidence={freeze,contentReview:contentReviewPartial,technicalReview:technicalReviewPartial,processingManifest,finalQuestionLedger:fault==='ledger-crossref'?ref('other-ledger.json',{}):questionLedger,historyPrepared,sourceReview,nativeTerminal,sourceEvidence,verification,historyPublishedAuthoritativeUnchanged};
      const closeout=ref('closeout.json',{schemaVersion:1,checkpointSchema:'observed_frozen_partial_closeout_v1',day:day2,session:session2,originDay:fault==='origin'?'2026-12-26':day,originSession:session,repo:join(origin,'resource-worktree'),status:'closed_wrap_up_frozen_independent_review_incomplete',wrapUp:true,requiresUser:false,publishedOrCounted:false,nativeRunsStarted:0,previews:0,publications:0,completed:0,workingTreeClean:true,refreezesThisRound:1,workersReturnedTerminal:true,runId,prNumber:333,baseCommit,candidateCommit:headSha,publicationDigest,contentDecision:'partial',technicalDecision:'not_approved',evidence,contentCompletedEvidence:fault==='audit-crossref'?[ref('other-byte.json',{}),...contentCompletedEvidence.slice(1)]:contentCompletedEvidence,technicalCompletedAudits,remaining:['not approved']});
      const publication={day,session,directory:origin,currentEvidenceDirectory:fault==='dir'?origin:dir,status:'frozen_independent_review_incomplete',stage:'frozen',runId,idempotencyKey:fault==='source-key'?'other-key':idempotencyKey,baseCommit,headSha:fault==='head'?'d'.repeat(40):headSha,publicationDigest,freeze,publishedOrCounted:fault==='published',roundClosed:true,freezeCount:2,resume:{mode:'resume_frozen_content_review_incomplete',checkpointSchema:'observed_frozen_partial_closeout_v1',requiresUser:false,evidenceDirectory:dir,...(fault==='automatic'?{automatic:true}:{})},pr,requiresUser:false,contentReviewPartial,technicalReviewPartial,safeCheckpoint:fault==='closeout-ref'?ref('other-closeout.json',{}):closeout};
      const round={day:day2,session:fault==='round'?'1500':session2,status:'closed_wrap_up_frozen_independent_review_incomplete',requiresUser:false,publishedOrCounted:false,stage:'frozen',nativeRunsStarted:fault==='new-run'?1:0,previews:fault==='preview'?1:0,publications:0,completed:0,roundClosed:true,evidenceDirectory:dir,closeout};
      if(fault==='audit-tamper')writeFileSync(contentCompletedEvidence[1].path,'changed');
      if(fault==='freeze-tamper')writeFileSync(freeze.path,'changed');
      writeFileSync(stateFile,JSON.stringify({activeCollectionPublication:publication,collectionRound:round,sourceHistoryPath:fault==='history-path'?historyPrepared.path:historyPublishedAuthoritativeUnchanged.path}));
      const capture=join(home,'prompt.txt');codex(`fs.writeFileSync(${JSON.stringify(capture)},fs.readFileSync(0,'utf8'));process.exitCode=0;`);
      const {code,entry}=await run({NOWCODER_COLLECTION_STATE_FILE:stateFile,NOWCODER_COLLECTION_RETRY_MS:'0,0',...(fault==='hint-off'?{NOWCODER_COLLECTION_CHECKPOINT_HINT:'off'}:{})});
      if(fault!=='ok'&&fault!=='hint-off'){expect(code).toBe(1);expect(entry).toMatchObject({outcome:'failed',tokens:0,retryable:false,attempt:0});expect(existsSync(capture)).toBe(false);expect(existsSync(join(root,'collection.lock'))).toBe(false);return;}
      expect(code,JSON.stringify(entry)).toBe(0);const prompt=readFileSync(capture,'utf8');expect(prompt).toContain('"continuationRound":true');expect(prompt).toContain('"contentDecision":"partial"');expect(prompt).toContain('"technicalDecision":"not_approved"');expect(prompt).not.toContain('DO_NOT_PRINT_PRIVATE_LEDGER');
    });

  it('does not spawn a worker if the required collection prompt disappears', async () => {
    rmSync(join(root, 'collection.prompt.md'));
    codex('process.exit(0);');
    const { code, entry } = await run({ NOWCODER_COLLECTION_RETRY_MS: '0,0' });
    expect(code).toBe(1);
    expect(entry).toMatchObject({ outcome: 'failed', tokens: 0, attempt: 0, retryable: false });
    expect(existsSync(join(home, 'args.json'))).toBe(false);
    expect(existsSync(join(root, 'collection.lock'))).toBe(false);
  });

  it('stops a run that passes the token limit while it is still working', async () => {
    codex(`say({ type: 'thread.started', thread_id: 'root' });
fs.writeFileSync(${JSON.stringify(join(folder(), 'a.jsonl'))}, ${JSON.stringify(meta('root') + used(5000, 0, 4990))});
setInterval(() => {}, 1000);`);
    const { code, entry } = await run({ NOWCODER_COLLECTION_MAX_TOKENS: '1000' });
    expect(code).toBe(1);
    expect(entry).toMatchObject({ outcome: 'token_limit', tokens: 5000 });
    expect(JSON.parse(readFileSync(join(root, 'collection.usage.json'), 'utf8'))).toMatchObject({ wrapUp: true, hardLimit: 1000, tokens: 5000, cachedTokens: 4990, noncachedTokens: 10, outputTokens: 0, sessions: 1 });
    expect(JSON.parse(readFileSync(join(home, 'args.json'), 'utf8'))).not.toContain('--ephemeral');
  });

  it('gives up early when usage cannot be read, and records usage when the time limit hits', async () => {
    codex(`say({ type: 'thread.started', thread_id: 'root' }); setInterval(() => {}, 1000);`);
    expect((await run({ NOWCODER_COLLECTION_UNMETERED_MS: '200' })).entry).toMatchObject({ outcome: 'usage_unreadable' });
    // The meter intentionally ignores stale sessions. Create usage in the child, after preflight.
    codex(`fs.writeFileSync(${JSON.stringify(join(folder(), 'a.jsonl'))}, ${JSON.stringify(meta('root') + used(321))});
say({ type: 'thread.started', thread_id: 'root' }); setInterval(() => {}, 1000);`);
    expect((await run({ NOWCODER_COLLECTION_MAX_MS: '2000' })).entry).toMatchObject({ outcome: 'time_limit', tokens: 321 });
  });

  it('keeps the reason a run failed', async () => {
    codex(`say({ type: 'turn.failed', error: { message: 'stream disconnected' } }); process.exitCode = 1;`);
    const { entry } = await run();
    expect(entry).toMatchObject({ outcome: 'failed', code: 1 });
    expect(entry.detail).toContain('stream disconnected');
  });

  it('never starts while only the user can lift a restriction, and stops when one appears', async () => {
    cli(true); codex('process.exit(0);');
    expect((await run()).entry).toMatchObject({ outcome: 'needs_user', tokens: 0 });
    expect(existsSync(join(home, 'args.json'))).toBe(false);
    cli(false);
    codex(`fs.writeFileSync(${JSON.stringify(join(home, 'cli.cjs'))}, "console.log(JSON.stringify({ requiresUser: true, code: 'VERIFICATION', message: 'x' }))"); setInterval(() => {}, 1000);`);
    expect((await run()).entry).toMatchObject({ outcome: 'needs_user', detail: 'VERIFICATION x' });
  });
});
