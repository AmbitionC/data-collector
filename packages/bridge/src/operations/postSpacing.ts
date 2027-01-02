import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ARTICLE_POLICY } from '../articles/autopilot.js';
import { EDGE_ARTICLE_POLICY } from '../articles/edgeAutopilot.js';
import { readCommentRoute } from './commentRoute.js';

/** 2026-11-25 user: while one account does both, a post takes the place of that hour's comment. */
export const POST_SPACING = { beforeMs: 45 * 60_000, afterMs: 60 * 60_000, recheckMs: 5 * 60_000 } as const;
export interface PostRecord { settled(slotId: string): boolean; lastAttemptAt?: string }
export interface SlotWindow { id: string; start: number; end: number }

/** When comments may next be considered; null when no post is near. */
export function postHoldUntil(now: number, posts: PostRecord, slots: SlotWindow[] = [
  { id: 'am', ...ARTICLE_POLICY.slots.am },
  { id: 'pm', ...ARTICLE_POLICY.slots.pm },
]): number | null {
  const after = posts.lastAttemptAt ? Date.parse(posts.lastAttemptAt) + POST_SPACING.afterMs : 0;
  if (now < after) return after;
  const day = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10), midnight = Date.parse(`${day}T00:00:00+08:00`);
  for (const slot of slots) {
    // Comments yield only the first 90 minutes; the later part of a slot is for late attempts and must not stall comments (2026-12-09).
    const start = midnight + slot.start * 60_000, end = Math.min(midnight + slot.end * 60_000, start + 90 * 60_000);
    if (now < start - POST_SPACING.beforeMs || now >= end || posts.settled(`${day}-${slot.id}`)) continue;
    return Math.min(end, Math.max(start, now) + POST_SPACING.recheckMs);
  }
  return null;
}

/** Undefined hold when the account does not publish articles. Unreadable post records throw, so nothing is sent blind. */
export async function readPostHoldForAccount(configDir: string, accountId: string | undefined, now: number): Promise<number | null> {
  if (!accountId) return null;
  let stateFile: string;
  let slots: SlotWindow[];
  if (accountId === ARTICLE_POLICY.accountId) {
    stateFile = join(configDir, 'nowcoder-autopilot', 'articles.json');
    slots = [{ id: 'am', ...ARTICLE_POLICY.slots.am }, { id: 'pm', ...ARTICLE_POLICY.slots.pm }];
  } else if (accountId === EDGE_ARTICLE_POLICY.accountId) {
    stateFile = join(configDir, 'nowcoder-autopilot', EDGE_ARTICLE_POLICY.stateFile);
    slots = [{ id: 'noon', ...EDGE_ARTICLE_POLICY.slot }];
  } else {
    return null;
  }
  let state: { slots: Record<string, unknown> };
  try {
    state = JSON.parse(await readFile(stateFile, 'utf8')) as { slots: Record<string, unknown> };
  } catch (error) {
    // Edge publishing state file may not exist before its first run; treat as no-hold until enabled/created.
    if (accountId === EDGE_ARTICLE_POLICY.accountId && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const root = join(configDir, 'nowcoder-articles'), times: string[] = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue;
    const entry = JSON.parse(await readFile(join(root, name), 'utf8')) as { accountId?: string; publicationAttempts?: Array<{ state: string; createdAt: string }> };
    if (entry.accountId && entry.accountId !== accountId) continue;
    for (const attempt of entry.publicationAttempts ?? []) if (attempt.state !== 'rejected') times.push(attempt.createdAt);
  }
  const lastAttemptAt = times.sort().at(-1);
  return postHoldUntil(now, { settled: id => !!state.slots[id], ...(lastAttemptAt ? { lastAttemptAt } : {}) }, slots);
}

export async function readPostHold(configDir: string, now: number): Promise<number | null> {
  const route = readCommentRoute(configDir);
  return readPostHoldForAccount(configDir, route?.accountId, now);
}
