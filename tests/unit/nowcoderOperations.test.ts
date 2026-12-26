import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stableContentId, type CollectedDocument } from '@data-collector/shared';
import { MarkdownLibrary } from '../../packages/bridge/src/library/index.js';
import { organize } from '../../packages/bridge/src/organize/index.js';
import { NowcoderOperationsStore } from '../../packages/bridge/src/operations/store.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const temporaryDirectories = createTemporaryDirectoryTracker();
afterEach(() => temporaryDirectories.cleanup());
async function fixture(untitled = false) {
  const root = await temporaryDirectories.create('nowcoder-ops-store-');
  const libraryRoot = join(root, 'library'), storeRoot = join(root, 'private');
  const url = 'https://www.nowcoder.com/feed/main/detail/abcdef123456';
  const document: CollectedDocument = { schemaVersion: 1, source: 'nowcoder', kind: 'post', url, canonicalUrl: url,
    title: 'Agent 项目怎么做', text: '学习了 LangGraph，但不知道下一步做什么，求建议。', html: '<p>学习了 LangGraph，但不知道下一步做什么，求建议。</p>',
    images: [], collectedAt: '2026-10-28T06:00:00.000Z', ...(untitled ? { sourceMetadata: { contentAccess: 'full', nowcoderTitleKind: 'absent', nowcoderTitleProof: 'matched-feed-state-v1' } } : {}) };
  const saved = await new MarkdownLibrary({ root: libraryRoot }).save(organize(document));
  return { root, libraryRoot, storeRoot, url, saved, sourceId: stableContentId(url), store: new NowcoderOperationsStore(storeRoot, libraryRoot) };
}

describe('private operations source boundaries', () => {
  it('binds objectively untitled sources to a new fingerprint rather than display text; label cannot be an anchor', async () => {
    const c = await fixture(true), entry = await c.store.add(c.sourceId);
    expect(entry).toMatchObject({title:'无独立标题的动态',titleKind:'absent',titleProof:'matched-feed-state-v1'});
    const draft = {primary:'先做一个小任务。',alternative:'把运行步骤先写清楚。',tone:'practical' as const,anchor:'无独立标题',notes:''};
    await expect(c.store.update(entry.id,{revision:entry.revision,contextHash:entry.contextHash,drafts:draft})).rejects.toThrow('锚点');
    const legacy = {sourceUrl:c.url, readAt:new Date().toISOString(),post:{title:entry.title,body:entry.body,images:[]},comments:[],coverage:{total:0,observed:0,pagesRead:1,hasMore:false,complete:true,limitations:[]}};
    await expect(c.store.saveConversation(entry.id,legacy)).rejects.toMatchObject({code:'OPERATIONS_TITLE_EVIDENCE_MISMATCH'});
    const snapshot={...legacy,post:{...legacy.post,titleKind:'absent' as const,titleProof:'matched-feed-state-v1' as const}};
    const saved=await c.store.saveConversation(entry.id,snapshot);
    expect(await c.store.preparationPacket(entry.id)).toMatchObject({sourceConflict:false,currentPost:{titleKind:'absent'}});
    expect((await c.store.get(entry.id))?.contextHash).toBe(entry.contextHash);
    expect(entry.contextHash).not.toBe(createHash('sha256').update(`${entry.title}\n${entry.body}`).digest('hex'));
    const realDraft={...draft,anchor:'LangGraph'};
    const approved=await c.store.update(entry.id,{revision:saved.revision,contextHash:saved.contextHash,conversationHash:saved.conversation!.hash,drafts:realDraft});
    // Candidate phase is explicitly review-only, not a new unattended-send pathway.
    await expect(c.store.beginPublication(entry.id,{revision:approved.revision,contextHash:approved.contextHash,key:'synthetic-untitled-01',send:true},'12345678-1234-4234-8234-123456789012')).rejects.toMatchObject({code:'OPERATIONS_TITLE_REVIEW_REQUIRED'});
    expect((await c.store.get(entry.id))?.publicationAttempts).toBeUndefined();
  });
  it('rejects an uncorroborated titleless draft or mismatch rather than using the UI label',async()=>{
    const c=await fixture(true), entry=await c.store.add(c.sourceId);
    const draft={primary:'先做一个小任务。',alternative:'先明确可运行的步骤。',tone:'practical' as const,anchor:'LangGraph',notes:''};
    await expect(c.store.update(entry.id,{revision:entry.revision,contextHash:entry.contextHash,drafts:draft})).rejects.toMatchObject({code:'OPERATIONS_TITLE_EVIDENCE_MISMATCH'});
    const snapshot={sourceUrl:c.url,readAt:new Date().toISOString(),post:{title:entry.title,titleKind:'absent' as const,titleProof:'matched-feed-state-v1' as const,body:'不同的正文',images:[]},comments:[],coverage:{total:0,observed:0,pagesRead:1,hasMore:false,complete:true,limitations:[]}};
    const saved=await c.store.saveConversation(entry.id,snapshot);
    await expect(c.store.update(entry.id,{revision:saved.revision,contextHash:saved.contextHash,conversationHash:saved.conversation!.hash,drafts:draft})).rejects.toMatchObject({code:'OPERATIONS_TITLE_EVIDENCE_MISMATCH'});
  });
  it('legacy source fingerprint stays exact; newly proved titlelessness cannot silently migrate it',async()=>{
    const c=await fixture(), original=await c.store.add(c.sourceId);
    expect(original.contextHash).toBe(createHash('sha256').update(`${original.title}\n${original.body}`).digest('hex'));
    const path=join(dirname(c.saved.markdownPath),'source.json');const raw=JSON.parse(await readFile(path,'utf8'));raw.document.sourceMetadata={contentAccess:'full',nowcoderTitleKind:'absent',nowcoderTitleProof:'matched-feed-state-v1'};await writeFile(path,JSON.stringify(raw));
    await expect(c.store.add(c.sourceId)).rejects.toMatchObject({code:'OPERATIONS_TITLE_REVIEW_REQUIRED'});
    expect(await c.store.get(original.id)).toEqual(original);
  });
  it('preserves drafts after duplicate enqueue and process restart', async () => {
    const c = await fixture(), entry = await c.store.add(c.sourceId);
    const updated = await c.store.update(entry.id, { revision: 1, contextHash: entry.contextHash,
      drafts: { primary: '先做一个小任务。', alternative: '选一个已有项目，加一项能验证的能力，再记录自己做过哪些取舍。', tone: 'practical', anchor: 'LangGraph', notes: '' } });
    const reopened = new NowcoderOperationsStore(c.storeRoot, c.libraryRoot);
    expect(await reopened.add(c.sourceId)).toEqual(updated);
    expect((await reopened.get(entry.id))?.drafts?.primary).toBe('先做一个小任务。');
  });

  it('rejects a source snapshot whose canonical identity disagrees with the catalog', async () => {
    const c = await fixture();
    const sourcePath = join(dirname(c.saved.markdownPath), 'source.json');
    const value = JSON.parse(await readFile(sourcePath, 'utf8'));
    value.document.canonicalUrl = 'https://www.nowcoder.com/discuss/999999';
    await writeFile(sourcePath, JSON.stringify(value));
    await expect(c.store.add(c.sourceId)).rejects.toThrow('身份');
    expect(await c.store.list()).toEqual([]);
  });

  it('does not replace a corrupt operations record with an empty queue', async () => {
    const c = await fixture();
    await mkdir(c.storeRoot, { recursive: true });
    await writeFile(join(c.storeRoot, 'ops-000000000000.json'), '{broken');
    await expect(c.store.list()).rejects.toThrow('损坏');
    expect(await readFile(join(c.storeRoot, 'ops-000000000000.json'), 'utf8')).toBe('{broken');
  });

  it('accepts one of two simultaneous edits and rejects the stale edit', async () => {
    const c = await fixture(), entry = await c.store.add(c.sourceId);
    const outcomes = await Promise.allSettled([
      c.store.update(entry.id, { revision: 1, note: 'first' }),
      c.store.update(entry.id, { revision: 1, note: 'second' }),
    ]);
    expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(item => item.status === 'rejected')).toHaveLength(1);
    expect((await c.store.get(entry.id))?.revision).toBe(2);
  });

  it('never allows an unrelated patch to rewrite the frozen context hash', async () => {
    const c = await fixture(), entry = await c.store.add(c.sourceId);
    await expect(c.store.update(entry.id, { revision: 1, contextHash: '0'.repeat(64), note: 'note' })).rejects.toThrow('正文');
    expect((await c.store.get(entry.id))?.contextHash).toBe(entry.contextHash);
  });

  it('rejects a persisted publication claim without a draft and comment link', async () => {
    const c = await fixture(), entry = await c.store.add(c.sourceId);
    const path = join(c.storeRoot, `${entry.id}.json`);
    await writeFile(path, JSON.stringify({ ...entry, status: 'replied' }));
    await expect(c.store.get(entry.id)).rejects.toThrow('损坏');
    await expect(c.store.list()).rejects.toThrow('损坏');
  });
});
