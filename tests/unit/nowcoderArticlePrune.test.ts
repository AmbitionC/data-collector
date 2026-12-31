import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditPruneCandidates } from '../../packages/bridge/src/articles/prune.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const dirs = createTemporaryDirectoryTracker();
afterEach(() => dirs.cleanup());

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
    await seed(dir, 'article-333333333333', '1003', 5);   // too recent
    await seed(dir, 'article-444444444444', '1004', 30);  // has like
    await seed(dir, 'article-555555555555', '1005', 30);  // already deleted remotely
    await seed(dir, 'article-666666666666', '1006', 40, { prunedAt: '2026-12-20T00:00:00.000Z' }); // already marked

    const metrics: Record<string, { exists: boolean; views: number; likes: number; comments: number }> = {
      '1001': { exists: true, views: 180, likes: 0, comments: 0 },
      '1002': { exists: true, views: 120, likes: 0, comments: 0 },
      '1003': { exists: true, views: 90, likes: 0, comments: 0 },
      '1004': { exists: true, views: 150, likes: 1, comments: 0 },
      '1005': { exists: false, views: 0, likes: 0, comments: 0 },
    };
    const report = await auditPruneCandidates({
      configDir: root, minAgeDays: 14, maxViews: 300, maxLikes: 0, maxComments: 0, limit: 1, markGone: true,
      now: () => NOW, fetchDetail: async id => metrics[id]!,
    });
    expect(report.scanned).toBe(5);
    expect(report.alive).toBe(4);
    expect(report.totalMatching).toBe(2);
    expect(report.candidates.map(c => c.id)).toEqual(['article-222222222222']);
    expect(report.alreadyGone).toMatchObject([{ id: 'article-555555555555', marked: true }]);
    const marked = JSON.parse(await readFile(join(dir, 'article-555555555555.json'), 'utf8'));
    expect(marked.prunedAt).toBe(new Date(NOW).toISOString());
    expect(marked.pruneReason).toBe('remote-already-deleted');
  });
});
