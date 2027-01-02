import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteText } from '../library/writer.js';
import type { NowcoderArticle } from './store.js';

const DETAIL_DISCUSS = 'https://gw-c.nowcoder.com/api/sparta/detail/content-data/detail/';
const DETAIL_MOMENT = 'https://gw-c.nowcoder.com/api/sparta/detail/moment-data/detail/';
const DAY_MS = 86_400_000;

export interface PruneOptions {
  configDir: string;
  minAgeDays?: number;
  maxViews?: number;
  maxLikes?: number;
  maxComments?: number;
  limit?: number;
  markGone?: boolean;
  now?: () => number;
  fetchDetail?: (postId: string) => Promise<{ exists: boolean; views: number; likes: number; comments: number }>;
}

export interface PruneCandidate {
  id: string;
  url: string;
  title: string;
  createdAt: string;
  ageDays: number;
  views: number;
  likes: number;
  comments: number;
}

export interface PruneReport {
  observedAt: string;
  thresholds: { minAgeDays: number; maxViews: number; maxLikes: number; maxComments: number; limit: number };
  scanned: number;
  alive: number;
  alreadyGone: Array<{ id: string; url: string; title: string; createdAt: string; marked?: boolean }>;
  totalMatching: number;
  candidates: PruneCandidate[];
}

export async function defaultFetchDetail(postId: string): Promise<{ exists: boolean; views: number; likes: number; comments: number }> {
  const base = /^\d+$/u.test(postId) ? DETAIL_DISCUSS : DETAIL_MOMENT;
  const response = await fetch(`${base}${postId}`, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as { data?: { title?: string | null; content?: string | null; frequencyData?: { viewCnt?: number; likeCnt?: number; totalCommentCnt?: number } | null } | null };
  const data = payload.data;
  if (!data || (!data.title && !data.content && !data.frequencyData)) return { exists: false, views: 0, likes: 0, comments: 0 };
  const f = data.frequencyData ?? {};
  return { exists: true, views: Number(f.viewCnt ?? 0), likes: Number(f.likeCnt ?? 0), comments: Number(f.totalCommentCnt ?? 0) };
}

/**
 * Audits published Nowcoder articles on disk and selects old, low-engagement candidates
 * for persona maintenance. Read-only by default; `--mark-gone` records already-deleted
 * posts locally via `prunedAt` without removing the durable JSON ledger.
 */
export async function auditPruneCandidates(options: PruneOptions): Promise<PruneReport> {
  const minAgeDays = options.minAgeDays ?? 14;
  const maxViews = options.maxViews ?? 300;
  const maxLikes = options.maxLikes ?? 0;
  const maxComments = options.maxComments ?? 0;
  const limit = options.limit ?? 3;
  const nowMs = (options.now ?? Date.now)();
  const fetchDetail = options.fetchDetail ?? defaultFetchDetail;
  const dir = join(options.configDir, 'nowcoder-articles');

  const files = (await readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith('.json'));
  const published: Array<{ file: string; entry: NowcoderArticle; url: string; postId: string }> = [];
  for (const file of files) {
    const entry = await readFile(join(dir, file), 'utf8').then(raw => JSON.parse(raw) as NowcoderArticle, () => undefined);
    const url = entry?.receipt?.url;
    const match = url?.match(/\/(?:discuss\/(\d+)|feed\/main\/detail\/([a-z0-9]+))$/iu);
    const postId = match?.[1] ?? match?.[2];
    if (!entry || entry.status !== 'published' || entry.prunedAt || !url || !postId) continue;
    published.push({ file, entry, url, postId });
  }

  const alive: PruneCandidate[] = [];
  const alreadyGone: PruneReport['alreadyGone'] = [];
  for (let i = 0; i < published.length; i += 8) {
    const batch = await Promise.all(published.slice(i, i + 8).map(async item => {
      try {
        const stats = await fetchDetail(item.postId);
        return { item, stats, error: false as const };
      } catch {
        return { item, stats: undefined, error: true as const };
      }
    }));
    for (const row of batch) {
      if (row.error || !row.stats) continue;
      if (!row.stats.exists) {
        let marked = false;
        if (options.markGone) {
          const updated: NowcoderArticle = {
            ...row.item.entry,
            prunedAt: new Date(nowMs).toISOString(),
            pruneReason: 'remote-already-deleted',
            updatedAt: new Date(nowMs).toISOString(),
          };
          await atomicWriteText(dir, join(dir, row.item.file), `${JSON.stringify(updated, null, 2)}\n`);
          marked = true;
        }
        alreadyGone.push({ id: row.item.entry.id, url: row.item.url, title: row.item.entry.title, createdAt: row.item.entry.createdAt, ...(marked ? { marked: true } : {}) });
        continue;
      }
      const ageDays = Math.floor((nowMs - Date.parse(row.item.entry.createdAt)) / DAY_MS);
      alive.push({
        id: row.item.entry.id,
        url: row.item.url,
        title: row.item.entry.title,
        createdAt: row.item.entry.createdAt,
        ageDays,
        views: row.stats.views,
        likes: row.stats.likes,
        comments: row.stats.comments,
      });
    }
  }

  const matching = alive
    .filter(c => c.ageDays >= minAgeDays && c.views <= maxViews && c.likes <= maxLikes && c.comments <= maxComments)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.views - b.views);

  return {
    observedAt: new Date(nowMs).toISOString(),
    thresholds: { minAgeDays, maxViews, maxLikes, maxComments, limit },
    scanned: published.length,
    alive: alive.length,
    alreadyGone,
    totalMatching: matching.length,
    candidates: matching.slice(0, limit),
  };
}
