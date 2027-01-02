import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { commentAccountsPath, commentRoutePath, readCommentAccounts, readCommentRoute, writeCommentRoute } from '../../packages/bridge/src/operations/commentRoute.js';
import { NowcoderPublishingControl } from '../../packages/bridge/src/operations/publishingControl.js';
import { NowcoderOperationsActivity } from '../../packages/bridge/src/operations/activity.js';
import { initialState, leadBudgetClosed, pickCommentAccount } from '../../packages/bridge/src/operations/autopilot.js';
import { postHoldUntil, readPostHold, readPostHoldForAccount } from '../../packages/bridge/src/operations/postSpacing.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const dirs = createTemporaryDirectoryTracker();
afterEach(() => dirs.cleanup());
const sourceUrl = 'https://www.nowcoder.com/discuss/123456';

it('reads the route, defaults when absent, and stops on an invalid file', async () => {
  const root = await dirs.create('comment-route-'), path = commentRoutePath(root);
  expect(readCommentRoute(root)).toBeUndefined();
  await mkdir(dirname(path), { recursive: true });
  const route = { browser: 'chrome', accountId: '544222414', since: '2026-11-25T14:00:00.000Z' };
  await writeFile(path, JSON.stringify(route)); expect(readCommentRoute(root)).toEqual(route);
  await writeFile(path, '{}'); expect(() => readCommentRoute(root)).toThrow(/格式无效/u);
});

it.each([undefined, 'article'] as const)('pauses both channels for one shared account (%s)', async channel => {
  const root = await dirs.create('comment-route-');
  const control = new NowcoderPublishingControl(join(root, 'c.json'), async () => [], { sharedAccount: () => true });
  const paused = await control.pause({ sourceUrl, requestId: randomUUID(), ...(channel ? { channel, browser: 'chrome' as const, accountId: '544222414' } : {}) });
  expect(control.verificationPendingFor('comment') && control.verificationPendingFor('article')).toBe(true);
  await control.clearVerification(paused.id);
  expect(control.verificationPendingFor('comment') || control.verificationPendingFor('article')).toBe(false);
});

it('never journals a comment when the logged-in account is not the assigned one', async () => {
  const beginPublication = vi.fn(), execute = vi.fn();
  const activity = new NowcoderOperationsActivity({ get: async () => ({}), beginPublication } as never, { assertAvailable: () => undefined, execute }, fetch, undefined,
    async () => { throw new Error('账号不符'); });
  await expect(activity.publish('ops-abcdef123456', { revision: 1, key: 'route-test-key-1', contextHash: 'a'.repeat(64), send: true })).rejects.toThrow('账号不符');
  expect(beginPublication).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
});

it('counts only the assigned account when deciding on a link', () => {
  const now = Date.parse('2026-11-27T04:00:00Z'), since = '2026-11-26T00:00:00.000Z', at = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const old = Array.from({ length: 20 }, (_, i) => at(60 + i));
  const state = { ...initialState(), published: [...old, ...Array.from({ length: 9 }, (_, i) => at(i + 1))], leads: old.map(a => ({ at: a, sourceId: 'x' })) };
  expect(leadBudgetClosed(state, now)).toBe('weekly-share');
  expect(leadBudgetClosed(state, now, since)).toBeUndefined();
  expect(leadBudgetClosed({ ...state, published: state.published.slice(0, 28) }, now, since)).toBe('too-few-comments');
});

it('gives the hour around a post to the post', () => {
  const at = (hm: string) => Date.parse(`2026-11-26T${hm}:00+08:00`), open = { settled: () => false }, done = { settled: () => true, lastAttemptAt: new Date(at('10:32')).toISOString() };
  expect(postHoldUntil(at('09:44'), open)).toBeNull();
  expect(postHoldUntil(at('09:46'), open)).toBe(at('10:35'));
  expect(postHoldUntil(at('11:00'), open)).toBe(at('11:05'));
  expect(postHoldUntil(at('10:40'), done)).toBe(at('11:32'));
  expect(postHoldUntil(at('11:32'), done)).toBeNull();
  expect(postHoldUntil(at('11:00'), { settled: () => true })).toBeNull(); // gave up: comments carry on
  expect(postHoldUntil(at('12:00'), open)).toBeNull();
  expect(postHoldUntil(at('18:00'), open)).toBe(at('18:35'));
});

it('does not hold Edge comments around Chrome posts when comments.route.json binds a different account', async () => {
  const root = await dirs.create('post-hold-');
  const routeFile = commentRoutePath(root);
  await mkdir(dirname(routeFile), { recursive: true });
  await mkdir(join(root, 'nowcoder-articles'), { recursive: true });
  await writeFile(join(root, 'nowcoder-autopilot', 'articles.json'), JSON.stringify({ slots: {} }));
  const duringSlot = Date.parse('2026-12-31T10:35:00+08:00');
  await writeFile(routeFile, JSON.stringify({ browser: 'edge', accountId: '154061340', since: '2026-12-30T14:00:00.000Z' }));
  expect(await readPostHold(root, duringSlot)).toBeNull();
  await writeFile(routeFile, JSON.stringify({ browser: 'chrome', accountId: '544222414', since: '2026-12-30T14:00:00.000Z' }));
  expect(await readPostHold(root, duringSlot)).not.toBeNull();
});

it('isolates Edge noon post hold (154061340) from Chrome post hold (544222414) per account', async () => {
  const root = await dirs.create('edge-post-hold-');
  await mkdir(join(root, 'nowcoder-autopilot'), { recursive: true });
  await mkdir(join(root, 'nowcoder-articles'), { recursive: true });
  await writeFile(join(root, 'nowcoder-autopilot', 'articles.json'), JSON.stringify({ slots: { '2027-01-03-am': { state: 'published' } } }));
  // Before Edge state file exists, Edge does not hold.
  const noonSlot = Date.parse('2027-01-03T12:05:00+08:00');
  expect(await readPostHoldForAccount(root, '154061340', noonSlot)).toBeNull();
  // Once Edge state file exists and noon slot is open, Edge yields at noon while Chrome stays unheld.
  await writeFile(join(root, 'nowcoder-autopilot', 'articles-154061340.json'), JSON.stringify({ slots: {} }));
  expect(await readPostHoldForAccount(root, '154061340', noonSlot)).not.toBeNull();
  expect(await readPostHoldForAccount(root, '544222414', noonSlot)).toBeNull();
});

it('alternates dual comment accounts fairly, skips held Chrome post slots for Edge, and locks to active verification', async () => {
  const root = await dirs.create('dual-accounts-');
  const edge = { browser: 'edge' as const, accountId: '154061340', since: '2026-12-26T07:42:10.359Z' };
  const chrome = { browser: 'chrome' as const, accountId: '544222414', since: '2026-11-25T15:01:47.000Z' };
  await mkdir(dirname(commentAccountsPath(root)), { recursive: true });
  await writeFile(commentAccountsPath(root), JSON.stringify([edge, chrome]));
  expect(readCommentAccounts(root)).toEqual([edge, chrome]);
  await writeCommentRoute(root, chrome);
  expect(readCommentRoute(root)).toEqual(chrome);

  const now = Date.parse('2026-12-31T14:00:00+08:00');
  const states: Record<string, ReturnType<typeof initialState>> = {
    '154061340': { ...initialState(), lastAttemptAt: '2026-12-31T05:00:00.000Z' },
    '544222414': { ...initialState(), lastAttemptAt: '2026-12-31T04:00:00.000Z' },
  };
  // Chrome attempted earlier, so Chrome goes first when unheld.
  const first = await pickCommentAccount([edge, chrome], now, { loadState: async a => states[a.accountId]! });
  expect(first).toMatchObject({ due: true, account: chrome });
  // When Chrome is in its post hold, Edge runs instead.
  const held = await pickCommentAccount([edge, chrome], now, {
    loadState: async a => states[a.accountId]!,
    postHoldFor: async id => id === '544222414' ? now + 300_000 : null,
  });
  expect(held).toMatchObject({ due: true, account: edge });
  // Active verification pins scheduling to the paused account.
  const locked = await pickCommentAccount([edge, chrome], now, {
    loadState: async a => states[a.accountId]!,
    verificationAccountId: '154061340',
  });
  expect(locked).toMatchObject({ due: true, account: edge });
});

it('routes only confirmed Edge comments to the collector and only Chrome comments to the article socket', async () => {
  const { commentChannel, verifyCommentOwner } = await import('../../packages/bridge/src/operations/commentRoute.js');
  const since = '2026-01-01T00:00:00.000Z', observedAt = '2026-01-02T00:00:00.000Z';
  const edge = { browser: 'edge' as const, accountId: '654321', since };
  const chrome = { browser: 'chrome' as const, accountId: '123456', since };
  const account = (userId: string) => ({ kind: 'account' as const,
    identity: { userId, nickname: '合成', profileUrl: 'https://www.nowcoder.com/users/' + userId, observedAt } });
  const edgeSocket = {}, chromeSocket = {};
  const edgeRuntime = { route: edge, socket: edgeSocket, matches: true, connected: true };
  const chromeRuntime = { route: chrome, socket: chromeSocket, matches: true, connected: true };
  let live: typeof edgeRuntime | typeof chromeRuntime = edgeRuntime;
  const read = () => live;
  expect(commentChannel(undefined)).toBe('collector');
  expect(commentChannel(edge)).toBe('collector');
  expect(commentChannel(chrome)).toBe('articles');
  const first = await verifyCommentOwner(read, async () => account('654321'));
  expect(first.binding).toEqual({ ...edge, observedAt });
  expect(first.current(chromeSocket)).toBe(false);
  live = chromeRuntime;
  expect(first.current()).toBe(false);
  const second = await verifyCommentOwner(read, async () => account('123456'));
  expect(second.current(chromeSocket)).toBe(true);
  live = { ...chromeRuntime, route: { ...chrome, since: observedAt } };
  expect(second.current()).toBe(false);
  live = { ...chromeRuntime, socket: {} };
  expect(second.current()).toBe(false);
  live = chromeRuntime;
  await expect(verifyCommentOwner(read, async () => account('654321'))).rejects.toMatchObject({ code: 'COMMENT_ACCOUNT_MISMATCH' });
  await expect(verifyCommentOwner(read, async () => { live = edgeRuntime; return account('123456'); })).rejects.toMatchObject({ code: 'COMMENT_ROUTE_CHANGED' });
  await expect(verifyCommentOwner(() => ({ ...edgeRuntime, route: undefined }), async () => account('654321'))).rejects.toMatchObject({ code: 'COMMENT_OWNER_UNVERIFIED' });
  await expect(verifyCommentOwner(read, async () => ({ kind: 'attention', code: 'VERIFICATION_REQUIRED', message: '验证', submission: 'not_attempted' }))).rejects.toMatchObject({ code: 'VERIFICATION_REQUIRED' });
});
