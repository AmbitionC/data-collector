import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { stableContentId, type NowcoderConversationSnapshot } from '@data-collector/shared';
import { NowcoderOperationsStore } from '../../packages/bridge/src/operations/store.js';
import { NowcoderOperationsActivity } from '../../packages/bridge/src/operations/activity.js';
import { NowcoderPublishingControl } from '../../packages/bridge/src/operations/publishingControl.js';
import { PublicationAdmissionQueue } from '../../packages/bridge/src/operations/admission.js';
import { NowcoderArticlesStore } from '../../packages/bridge/src/articles/store.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';
const dirs = createTemporaryDirectoryTracker();
afterEach(() => dirs.cleanup());
async function fixture() {
  const root = await dirs.create('publish-admission-'), ops = join(root, 'ops'); await mkdir(ops);
  let store: NowcoderOperationsStore;
  const control = new NowcoderPublishingControl(join(root, 'control.json'), async () =>
    (await store.list()).flatMap(e => (e.publicationAttempts ?? []).map(publication => ({ opportunityId: e.id, sourceUrl: e.canonicalUrl, publication }))));
  store = new NowcoderOperationsStore(ops, root, { beforePublication: () => control.assertCapacity(), afterPublication: async () => { await control.status(); } });
  async function seed(n: number) {
    const url = `https://www.nowcoder.com/discuss/${n}`, id = `ops-${stableContentId(url)}`, now = new Date().toISOString(), title = 'Agent 项目求助', body = '学习 LangGraph，下一步想做一个实际项目';
    await writeFile(join(ops, `${id}.json`), JSON.stringify({ schemaVersion: 1, visibility: 'private', id, sourceId: stableContentId(url), canonicalUrl: url, title, body, contextHash: createHash('sha256').update(`${title}\n${body}`).digest('hex'), collectedAt: now, createdAt: now, updatedAt: now, revision: 1, status: 'queued', assessment: { fit: 'high', intent: 'learning', angle: '', reason: '', limitations: [] }, note: '' }));
    const snapshot: NowcoderConversationSnapshot = { sourceUrl: url, readAt: now, post: { title, body, images: [] }, comments: [], coverage: { total: 0, observed: 0, pagesRead: 1, hasMore: false, complete: true, limitations: [] } };
    const saved = await store.saveConversation(id, snapshot);
    const entry = await store.update(id, { revision: saved.revision, contextHash: saved.contextHash, conversationHash: saved.conversation!.hash, drafts: { primary: '先做一个能用的小项目', alternative: '拿自己的资料试一遍', tone: 'contextual', anchor: 'LangGraph', notes: '' } });
    const input = { revision: entry.revision, contextHash: entry.contextHash, key: `publish-admission-${n}`, send: true as const };
    return { id, url, snapshot, entry, input };
  }
  return { root, store, control, seed };
}
it('admits only one of concurrent different-post attempts before either transport can send', async () => {
  const c = await fixture(), a = await c.seed(123456), b = await c.seed(234567);
  const results = await Promise.allSettled([
    c.store.beginPublication(a.id, a.input, '12345678-1234-4234-8234-123456789012'),
    c.store.beginPublication(b.id, b.input, '12345678-1234-4234-8234-123456789013'),
  ]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect((await c.store.list()).flatMap(e => e.publicationAttempts ?? [])).toHaveLength(1);
  expect((await c.control.status()).usage.lastHour).toBe(1);
});
it.each(['comment', 'article'])('shares durable admission between two stores when %s enters first', async first => {
  const c = await fixture(), seeded = await c.seed(123456), admission = new PublicationAdmissionQueue();
  const control = new NowcoderPublishingControl(join(c.root, 'shared-control.json'), async () => [
    ...(await comments.list()).flatMap(e => (e.publicationAttempts ?? []).map(publication => ({ opportunityId: e.id, sourceUrl: e.canonicalUrl, publication }))),
    ...(await articles.list()).flatMap(e => e.publicationAttempts.map(publication => ({ opportunityId: e.id, sourceUrl: 'https://www.nowcoder.com/creation/write/article', channel: 'article' as const, browser: e.browser, accountId: e.accountId, publication }))),
  ]);
  const comments = new NowcoderOperationsStore(join(c.root, 'ops'), c.root, { admission, beforePublication: () => control.assertCapacity(), afterPublication: async () => { await control.status(); } });
  const articles = new NowcoderArticlesStore(join(c.root, 'articles'), { admission, beforePublication: () => control.assertArticleCapacity(), afterPublication: async () => { await control.articleStatus(); } });
  let a = await articles.import({ schemaVersion: 1, title: '字节 Agent 备考整理', body: '整理题单，非亲历\nSSE和工具调用', browser: 'chrome', accountId: '544222414', provenance: 'compiled', sourceUrls: [] });
  a = await articles.savePreview(a.id, { userId: a.accountId, nickname: '测试', profileUrl: `https://www.nowcoder.com/users/${a.accountId}`, observedAt: new Date().toISOString() });
  const sendComment = () => comments.beginPublication(seeded.id, seeded.input, '12345678-1234-4234-8234-123456789012');
  const sendArticle = () => articles.beginPublication(a.id, { revision: a.revision, contentHash: a.contentHash, browser: a.browser, accountId: a.accountId, key: 'cross-store-article-key', send: true }, '12345678-1234-4234-8234-123456789013');
  const results = await Promise.allSettled(first === 'comment' ? [sendComment(), sendArticle()] : [sendArticle(), sendComment()]);
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
  expect((await comments.list()).flatMap(e => e.publicationAttempts ?? []).length + (await articles.list()).flatMap(e => e.publicationAttempts).length).toBe(1);
  expect((await control.status()).usage.lastHour).toBe(first === 'comment' ? 1 : 0);
  expect((await control.articleStatus()).usage.last24Hours).toBe(first === 'article' ? 1 : 0);
});
it('allows readonly original-key replay while paused but no new source or key', async () => {
  const c = await fixture(), a = await c.seed(123456), b = await c.seed(234567);
  await c.store.beginPublication(a.id, a.input, '12345678-1234-4234-8234-123456789012');
  await c.control.pause({ sourceUrl: a.url, opportunityId: a.id, key: a.input.key, requestId: '12345678-1234-4234-8234-123456789012' });
  expect(await c.store.beginPublication(a.id, a.input, '12345678-1234-4234-8234-123456789013')).toMatchObject({ dispatch: false });
  await expect(c.store.beginPublication(b.id, b.input, '12345678-1234-4234-8234-123456789014')).rejects.toThrow(/验证/u);
  expect((await c.store.get(b.id))?.publicationAttempts).toBeUndefined();
});
it('persists a page challenge globally and resumes by readonly original-key reconciliation', async () => {
  const c = await fixture(), a = await c.seed(123456); const actions: string[] = [];
  const activity = new NowcoderOperationsActivity(c.store, { assertAvailable() {}, async execute(action) {
    actions.push(action.kind);
    if (action.kind === 'publish') return { kind: 'attention', code: 'VERIFICATION_REQUIRED', message: '牛客要求验证，请在保留的页面完成验证', submission: 'uncertain' };
    return { kind: 'context', snapshot: { ...a.snapshot, comments: [{ url: 'https://www.nowcoder.com/discuss/comment/778899', parentUrl: null, text: a.entry.drafts!.primary, images: [], isAuthor: false, likes: null }], coverage: { ...a.snapshot.coverage, total: 1, observed: 1 } } };
  } }, fetch, c.control);
  expect(await activity.publish(a.id, a.input)).toMatchObject({ publication: { state: 'uncertain' } });
  const pause = (await c.control.status()).verification!; expect(pause).toBeTruthy();
  const result = await activity.resumeVerification({ id: pause.id, verificationCompleted: true });
  expect(result).toMatchObject({ status: { verification: null }, publication: { state: 'published', replyUrl: 'https://www.nowcoder.com/discuss/comment/778899' } });
  expect(actions).toEqual(['publish', 'context']);
  expect((await c.store.get(a.id))?.publicationAttempts).toHaveLength(1);
});
it('cannot clear a newer challenge with an older in-flight resume request', async () => {
  const c = await fixture(), a = await c.seed(123456);
  const old = await c.control.pause({ sourceUrl: a.url, opportunityId: a.id, requestId: '12345678-1234-4234-8234-123456789012' });
  let finish!: () => void;
  const activity = new NowcoderOperationsActivity(c.store, { assertAvailable() {}, async execute() { await new Promise<void>(r => { finish = r; }); return { kind: 'context', snapshot: a.snapshot }; } }, fetch, c.control);
  const pending = activity.resumeVerification({ id: old.id, verificationCompleted: true });
  const rejected = expect(pending).rejects.toThrow(/变化/u);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  const newer = await c.control.pause({ sourceUrl: a.url, requestId: '12345678-1234-4234-8234-123456789013' });
  finish(); await rejected;
  expect((await c.control.status()).verification?.id).toBe(newer.id);
});
it('retains a pre-submit challenge in its original journal if global pause persistence fails', async () => {
  const c = await fixture(), a = await c.seed(123456), path = join(c.root, 'control.json');
  const activity = new NowcoderOperationsActivity(c.store, { assertAvailable() {}, async execute() {
    await rm(path); await mkdir(path);
    return { kind: 'attention', code: 'VERIFICATION_REQUIRED', message: '牛客要求验证', submission: 'not_attempted' };
  } }, fetch, c.control);
  await expect(activity.publish(a.id, a.input)).rejects.toThrow(/损坏/u);
  expect((await c.store.get(a.id))!.publicationAttempts?.[0]).toMatchObject({ state: 'rejected', attentionCode: 'VERIFICATION_REQUIRED' });
  await rm(path, { recursive: true });
  const reopened = new NowcoderPublishingControl(path, async () => (await c.store.list()).flatMap(e => (e.publicationAttempts ?? []).map(publication => ({ opportunityId: e.id, sourceUrl: e.canonicalUrl, publication }))));
  await expect(reopened.assertCapacity()).rejects.toThrow(/验证/u);
});
it('does not reach transport when durable history acknowledgement fails after journaling', async () => {
  const c = await fixture(), a = await c.seed(123456);
  const store = new NowcoderOperationsStore(join(c.root, 'ops'), c.root, { beforePublication: () => c.control.assertCapacity(), afterPublication: async () => { throw new Error('history marker write failed'); } });
  const execute = vi.fn();
  const activity = new NowcoderOperationsActivity(store, { assertAvailable() {}, execute }, fetch, c.control);
  await expect(activity.publish(a.id, a.input)).rejects.toThrow(/history marker/u);
  expect(execute).not.toHaveBeenCalled();
  expect((await store.get(a.id))!.publicationAttempts).toMatchObject([{ key: a.input.key, state: 'dispatching' }]);
});
it('a verification pause established after admission still fences the final transport dispatch', async () => {
  const c = await fixture(), a = await c.seed(123456); let finish!: () => void;
  const store = new NowcoderOperationsStore(join(c.root, 'ops'), c.root, { beforePublication: () => c.control.assertCapacity(), afterPublication: async () => {
    await c.control.status(); await new Promise<void>(resolve => { finish = resolve; });
  } });
  const execute = vi.fn(async () => { throw new Error('must never submit'); });
  const activity = new NowcoderOperationsActivity(store, { assertAvailable() {}, execute }, fetch, c.control);
  const pending = activity.publish(a.id, a.input);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  const pause = await c.control.pause({ sourceUrl: a.url, requestId: '12345678-1234-4234-8234-123456789099' });
  finish(); const result = await pending;
  expect(execute).not.toHaveBeenCalled();
  expect(result).toMatchObject({ publication: { state: 'rejected' }, attention: { code: 'PUBLISH_VERIFICATION_PAUSED', submission: 'not_attempted' } });
  expect((await c.control.status()).verification?.id).toBe(pause.id);
});

it('uses only outgoing copy from both stores and refuses a stale linked draft before recording any attempt', async () => {
  const { createNowcoderPublishingStores } = await import('../../packages/bridge/src/operations/publishingStores.js');
  const c = await fixture(), seeded = await c.seed(123456);
  await rename(join(c.root, 'ops'), join(c.root, 'nowcoder-operations'));
  await mkdir(join(c.root, 'nowcoder-autopilot'));
  const accountId = '123456', browser = 'chrome' as const;
  await writeFile(join(c.root, 'nowcoder-autopilot', 'comments.route.json'), JSON.stringify({ accountId, browser, since: '2026-01-01T00:00:00.000Z' }));
  const { operations, articles, publishingControl } = createNowcoderPublishingStores({ configDir: c.root, libraryRoot: c.root });
  const changed = await operations.update(seeded.id, { revision: seeded.entry.revision, contextHash: seeded.entry.contextHash, conversationHash: seeded.entry.conversation!.hash,
    drafts: { ...seeded.entry.drafts!, primary: '参见 Agent-Journey.cn 里面的题' } });
  await expect(operations.beginPublication(seeded.id, { ...seeded.input, revision: changed.revision }, '12345678-1234-4234-8234-123456789012')).rejects.toMatchObject({ code: 'PUBLISH_DOMAIN_SHARE' });
  expect((await operations.get(seeded.id))?.publicationAttempts ?? []).toHaveLength(0);
  const prepare = async (title: string) => {
    const draft = await articles.import({ schemaVersion: 1, title, body: '整理题单，非亲历\nSSE和工具调用', browser, accountId, provenance: 'compiled', sourceUrls: ['https://agent-journey.cn/'] });
    const a = await articles.savePreview(draft.id, { userId: accountId, nickname: '测试', profileUrl: 'https://www.nowcoder.com/users/' + accountId, observedAt: new Date().toISOString() });
    return () => articles.beginPublication(a.id, { revision: a.revision, contentHash: a.contentHash, browser, accountId, key: 'cross-store-article-key', send: true }, '12345678-1234-4234-8234-123456789013');
  };
  for (const title of ['题单 agent-journey.cn', '题单 Agent Journey', '题单 ＡＧＥＮＴ　ＪＯＵＲＮＥＹ']) {
    await expect((await prepare(title))()).rejects.toMatchObject({ code: 'PUBLISH_DOMAIN_SHARE' });
  }
  expect((await articles.list()).flatMap(e => e.publicationAttempts)).toHaveLength(0);
  const { entry, publication, dispatch } = await (await prepare('字节 Agent 备考整理'))();
  expect(dispatch).toBe(true);
  expect((await publishingControl.status()).domainBudget).toMatchObject({ counted: 0, withDomain: 0, allowNext: false });
  await articles.finishPublication(entry.id, publication.key, { kind: 'article-published', receipt: {
    title: entry.title, body: entry.body, url: 'https://www.nowcoder.com/discuss/123456', accountId, observedAt: new Date().toISOString(),
  } });
  expect((await publishingControl.status()).domainBudget).toMatchObject({ counted: 1, withDomain: 0, allowNext: false });
});
it('fences simultaneous comment and article promotion even with shared capacity, preserving both original histories', async () => {
  const { createNowcoderPublishingStores } = await import('../../packages/bridge/src/operations/publishingStores.js');
  const { randomUUID } = await import('node:crypto');
  const c = await fixture(), seeded = await c.seed(123456);
  await rename(join(c.root, 'ops'), join(c.root, 'nowcoder-operations'));
  await mkdir(join(c.root, 'nowcoder-autopilot'));
  const accountId = '123456', browser = 'chrome' as const;
  await writeFile(join(c.root, 'nowcoder-autopilot', 'comments.route.json'), JSON.stringify({ accountId, browser, since: '2026-01-01T00:00:00.000Z' }));
  const { operations, articles, publishingControl } = createNowcoderPublishingStores({ configDir: c.root, libraryRoot: c.root });
  for (let i = 0; i < 16; i++) {
    const a = await articles.import({ schemaVersion: 1, title: '往期题单 ' + i, body: '备考题单，非亲历', browser, accountId, provenance: 'compiled', sourceUrls: [] });
    const at = new Date(Date.now() - (30 + i * 6) * 3_600_000).toISOString(), url = 'https://www.nowcoder.com/discuss/' + (800000 + i);
    await writeFile(join(c.root, 'nowcoder-articles', a.id + '.json'), JSON.stringify({
      ...a, createdAt: at, updatedAt: at, status: 'published', receipt: { url, title: a.title, body: a.body, accountId, observedAt: at },
      publicationAttempts: [{ key: 'plain-history-' + i, requestId: randomUUID(), draftHash: a.contentHash, requestedRevision: a.revision, state: 'published', evidence: 'observed', postUrl: url, createdAt: at, updatedAt: at }],
    }));
  }
  expect((await publishingControl.status()).domainBudget).toMatchObject({ counted: 16, withDomain: 0, allowNext: true });
  const updateComment = async (copy: string) => {
    const current = (await operations.get(seeded.id))!;
    const entry = await operations.update(seeded.id, { revision: current.revision, contextHash: current.contextHash, conversationHash: current.conversation!.hash,
      drafts: { ...current.drafts!, primary: copy } });
    return () => operations.beginPublication(seeded.id, { ...seeded.input, revision: entry.revision }, randomUUID());
  };
  const repeated = await updateComment('我维护的 Agent Journey 中有示例，Agent Journey 也有题');
  await expect(repeated()).rejects.toMatchObject({ code: 'PUBLISH_BRAND_REPEATED' });
  for (const copy of ['我维护的 Agent\u034f Journey 有项目练习', '我维护的 Agent\ufe0f Journey 有项目练习']) {
    await expect((await updateComment(copy))()).rejects.toMatchObject({ code: 'PUBLISH_BRAND_FORMAT' });
    let disguised = await articles.import({ schemaVersion: 1, title: '备考题单', body: copy, browser, accountId, provenance: 'compiled', sourceUrls: [] });
    disguised = await articles.savePreview(disguised.id, { userId: accountId, nickname: '测试', profileUrl: 'https://www.nowcoder.com/users/' + accountId, observedAt: new Date().toISOString() });
    await expect(articles.beginPublication(disguised.id, { revision: disguised.revision, contentHash: disguised.contentHash, browser, accountId, key: 'disguised-brand-key', send: true }, randomUUID())).rejects.toMatchObject({ code: 'PUBLISH_BRAND_FORMAT' });
    expect((await articles.get(disguised.id))?.publicationAttempts ?? []).toHaveLength(0);
  }
  const brandComment = await updateComment('我维护的 Agent Journey 有项目练习');
  let a = await articles.import({ schemaVersion: 1, title: '备考题单', body: '我维护的 Agent Journey 有题目', browser, accountId, provenance: 'compiled', sourceUrls: [] });
  a = await articles.savePreview(a.id, { userId: accountId, nickname: '测试', profileUrl: 'https://www.nowcoder.com/users/' + accountId, observedAt: new Date().toISOString() });
  const publishArticle = () => articles.beginPublication(a.id, { revision: a.revision, contentHash: a.contentHash, browser, accountId, key: 'new-article-brand-key', send: true }, randomUUID());
  const concurrent = await Promise.allSettled([brandComment(), publishArticle()]);
  expect(concurrent).toMatchObject([{ status: 'rejected', reason: { code: 'PUBLISH_BRAND_REVIEW_REQUIRED' } }, { status: 'rejected', reason: { code: 'PUBLISH_BRAND_REVIEW_REQUIRED' } }]);
  expect((await operations.get(seeded.id))?.publicationAttempts ?? []).toHaveLength(0);
  expect((await articles.get(a.id))?.publicationAttempts ?? []).toHaveLength(0);
  expect((await publishingControl.status()).domainBudget).toMatchObject({ counted: 16, withDomain: 0, allowNext: true });
});
