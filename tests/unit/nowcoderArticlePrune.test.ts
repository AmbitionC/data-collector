import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditPruneCandidates, defaultFetchDetail } from '../../packages/bridge/src/articles/prune.js';
import { NowcoderArticlesActivity } from '../../packages/bridge/src/articles/activity.js';
import { NowcoderArticlesStore } from '../../packages/bridge/src/articles/store.js';
import { PublicationAdmissionQueue } from '../../packages/bridge/src/operations/admission.js';
import { NowcoderPublishingControl } from '../../packages/bridge/src/operations/publishingControl.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const dirs = createTemporaryDirectoryTracker();
afterEach(() => { vi.unstubAllGlobals(); return dirs.cleanup(); });

const NOW = Date.parse('2026-12-31T08:00:00.000Z');
const DAY = 86_400_000;

async function seed(dir: string, id: string, postId: string, ageDays: number, extra: Record<string, unknown> = {}) {
  const createdAt = new Date(NOW - ageDays * DAY).toISOString();
  await writeFile(join(dir, `${id}.json`), JSON.stringify({
    schemaVersion: 1, id, revision: 2, title: `帖子 ${id}`, body: '正文', browser: 'chrome', accountId: '544222414',
    provenance: 'compiled', sourceUrls: [], contentHash: 'a'.repeat(64), status: 'published', createdAt, updatedAt: createdAt,
    publicationAttempts: [], receipt: { url: `https://www.nowcoder.com/discuss/${postId}`, title: `帖子 ${id}`, body: '正文', accountId: '544222414', observedAt: createdAt },
    ...extra,
  }));
}

describe('nowcoder articles prune audit', () => {
  it('selects oldest/lowest-view zero-engagement posts within limit and preserves local ledgers', async () => {
    const root = await dirs.create('prune-'), dir = join(root, 'nowcoder-articles');
    await mkdir(dir, { recursive: true });
    await seed(dir, 'article-111111111111', '1001', 20);
    await seed(dir, 'article-222222222222', '1002', 25);
    await seed(dir, 'article-777777777777', '1007', 35);  // oldest even with higher views
    await seed(dir, 'article-333333333333', '1003', 5);   // too recent
    await seed(dir, 'article-444444444444', '1004', 30);  // has like
    await seed(dir, 'article-555555555555', '1005', 30);  // already deleted remotely
    await seed(dir, 'article-666666666666', '1006', 40, { prunedAt: '2026-12-20T00:00:00.000Z' }); // already marked

    const metrics: Record<string, { exists: boolean; views: number; likes: number; comments: number }> = {
      '1001': { exists: true, views: 180, likes: 0, comments: 0 },
      '1002': { exists: true, views: 120, likes: 0, comments: 0 },
      '1007': { exists: true, views: 240, likes: 0, comments: 0 },
      '1003': { exists: true, views: 90, likes: 0, comments: 0 },
      '1004': { exists: true, views: 150, likes: 1, comments: 0 },
      '1005': { exists: false, views: 0, likes: 0, comments: 0 },
    };
    const report = await auditPruneCandidates({
      configDir: root, minAgeDays: 14, maxViews: 300, maxLikes: 0, maxComments: 0, limit: 2, markGone: true,
      now: () => NOW, fetchDetail: async id => metrics[id]!,
    });
    expect(report.scanned).toBe(6);
    expect(report.alive).toBe(5);
    expect(report.totalMatching).toBe(3);
    expect(report.candidates.map(c => c.id)).toEqual(['article-777777777777', 'article-222222222222']);
    expect(report.alreadyGone).toMatchObject([{ id: 'article-555555555555', marked: true }]);
    const marked = JSON.parse(await readFile(join(dir, 'article-555555555555.json'), 'utf8'));
    expect(marked.prunedAt).toBe(new Date(NOW).toISOString());
    expect(marked.pruneReason).toBe('remote-already-deleted');
  });

  it('treats null title + null frequencyData shell from Nowcoder detail API as non-existent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, code: 0, data: { title: null, frequencyData: null } }))));
    expect(await defaultFetchDetail('946503817128869888')).toEqual({ exists: false, views: 0, likes: 0, comments: 0 });
  });

  it('deletes a published article via transport, confirms remote absence, and marks prunedAt without touching publicationAttempts', async () => {
    const root = await dirs.create('prune-exec-');
    let store!: NowcoderArticlesStore;
    const control = new NowcoderPublishingControl(join(root, 'control.json'), async () => (await store.list()).flatMap(e => e.publicationAttempts.map(publication => ({ opportunityId: e.id, sourceUrl: 'https://www.nowcoder.com/creation/write/article', channel: 'article' as const, browser: e.browser, accountId: e.accountId, publication }))));
    store = new NowcoderArticlesStore(join(root, 'articles'), { admission: new PublicationAdmissionQueue(), beforePublication: () => control.assertArticleCapacity(), afterPublication: async () => { await control.status(); } });
    const identity = { userId: '544222414', nickname: '测试', profileUrl: 'https://www.nowcoder.com/users/544222414', observedAt: new Date().toISOString() };
    const imported = await store.import({ schemaVersion: 1, title: '测试标题', body: '测试正文内容', browser: 'chrome', accountId: '544222414', provenance: 'compiled', sourceUrls: [] });
    const previewed = await store.savePreview(imported.id, identity);
    const { publication } = await store.beginPublication(previewed.id, { revision: previewed.revision, contentHash: previewed.contentHash, key: 'prune-test-key-001', browser: 'chrome', accountId: '544222414', send: true }, randomUUID());
    const postUrl = 'https://www.nowcoder.com/discuss/999001';
    await store.finishPublication(previewed.id, publication.key, { kind: 'article-published', receipt: { url: postUrl, title: '测试标题', body: '测试正文内容', accountId: '544222414', observedAt: new Date().toISOString() } });
    const transport = {
      assertAvailable: vi.fn(),
      execute: vi.fn(async () => ({ kind: 'article-deleted' as const, postUrl, identity, deletedAt: new Date().toISOString() })),
    };
    const activity = new NowcoderArticlesActivity(store, transport, control, async () => ({ exists: false, views: 0, likes: 0, comments: 0 }));
    const res = await activity.deleteArticle(previewed.id, 'prune:age=20d,views=150') as any;
    expect(res).toMatchObject({ id: previewed.id, deleted: true, postUrl });
    const saved = await store.get(previewed.id);
    expect(saved?.prunedAt).toBeTruthy();
    expect(saved?.pruneReason).toBe('prune:age=20d,views=150');
    expect(saved?.publicationAttempts).toHaveLength(1);
    expect(saved?.contentHash).toBe(previewed.contentHash);
  });
});
