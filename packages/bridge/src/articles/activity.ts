import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { articleInspectTabSchema, articleInspectUrlSchema, articlePublishSchema, browserFamilySchema, nowcoderAccountIdSchema, nowcoderVerificationResumeSchema,
  publishingReferenceUrlSchema, NOWCODER_ARTICLE_EDITOR_URL, type ArticleAction, type ArticleResult, type BrowserFamily, verificationBlocks } from '@data-collector/shared';
import { HttpError } from '../server/http.js';
import type { NowcoderPublishingControl } from '../operations/publishingControl.js';
import { defaultFetchDetail } from './prune.js';
import type { NowcoderArticle, NowcoderArticlesStore } from './store.js';

interface Transport { assertAvailable(browser?: BrowserFamily): void; execute(action: ArticleAction, requestId: string, browser?: BrowserFamily): Promise<ArticleResult> }
type FetchDetail = (postId: string) => Promise<{ exists: boolean; views: number; likes: number; comments: number }>;
type FindPublishedUrl = (accountId: string, title: string, waitForIndex: boolean) => Promise<string | undefined>;

const normTitle = (value: string) => value.replace(/[\u200b-\u200d\ufeff]/gu, '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
export async function defaultFindPublishedPostUrl(accountId: string, title: string, waitForIndex = false): Promise<string | undefined> {
  if (process.env.VITEST) return undefined;
  const target = normTitle(title);
  if (!target) return undefined;
  const attempts = waitForIndex ? 4 : 1;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise<void>(resolve => setTimeout(resolve, 2500));
    try {
      const response = await fetch('https://gw-c.nowcoder.com/api/sparta/pc/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'all', query: title, page: 1, tag: [], order: 'create', gioParams: {} }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) continue;
      const json = await response.json() as { data?: { records?: Array<{ data?: { contentData?: Record<string, unknown>; momentData?: Record<string, unknown>; userBrief?: Record<string, unknown> } }> } };
      const urls = new Set<string>();
      for (const record of json.data?.records ?? []) {
        const content = record.data?.contentData;
        const moment = record.data?.momentData;
        const item = content ?? moment;
        if (!item) continue;
        const uid = String(item.authorId ?? item.userId ?? record.data?.userBrief?.userId ?? '');
        if (uid !== accountId) continue;
        if (normTitle(String(item.title ?? '')) !== target) continue;
        if (content && /^\d+$/u.test(String(content.id ?? ''))) {
          urls.add(`https://www.nowcoder.com/discuss/${String(content.id)}`);
        } else if (moment && /^[a-z0-9]+$/iu.test(String(moment.uuid ?? ''))) {
          urls.add(`https://www.nowcoder.com/feed/main/detail/${String(moment.uuid)}`);
        }
      }
      if (urls.size === 1) return [...urls][0];
      if (urls.size > 1) return undefined;
    } catch { /* Read-only fallback stays best-effort and bounded. */ }
  }
  return undefined;
}

export class NowcoderArticlesActivity {
  private active = 0;
  private readonly publishing = new Set<string>();
  private readonly fetchDetail: FetchDetail;
  private readonly findPublishedUrl: FindPublishedUrl;
  constructor(private readonly store: NowcoderArticlesStore, private readonly transport: Transport, private readonly control: NowcoderPublishingControl, fetchDetail: FetchDetail = defaultFetchDetail, findPublishedUrl: FindPublishedUrl = defaultFindPublishedPostUrl) {
    this.fetchDetail = fetchDetail;
    this.findPublishedUrl = findPublishedUrl;
  }
  get busy(): boolean { return this.active > 0; }
  isPublishing(id: string): boolean { return this.publishing.has(id); }
  private async assertSiteAccess(accountId?: string): Promise<void> {
    await this.control.assertAccountAccess('article', accountId);
    if (verificationBlocks((await this.control.status()).verification, 'article')) throw new HttpError(409, 'PUBLISH_VERIFICATION_PAUSED', '牛客验证尚待处理，发文已暂停；请完成原页验证后显式核验恢复');
  }
  private reference(result: ArticleResult): string {
    if (result.kind === 'attention' && result.tabUrl) {
      const url = new URL(result.tabUrl); url.search = ''; url.hash = '';
      const parsed = publishingReferenceUrlSchema.safeParse(url.href); if (parsed.success) return parsed.data;
    }
    return NOWCODER_ARTICLE_EDITOR_URL;
  }
  private async observe(result: ArticleResult, requestId: string, browser: BrowserFamily, accountId: string, articleId?: string, key?: string): Promise<boolean> {
    if (result.kind === 'attention') await this.control.observeAccessRestriction('article', requestId, result.code, accountId);
    const observed = (result.kind === 'attention' && result.code === 'VERIFICATION_REQUIRED') || Boolean(result.diagnostics?.verificationObservedAt);
    if (observed) await this.control.pause({ sourceUrl: this.reference(result), requestId, channel: 'article', browser, accountId,
      ...(articleId ? { articleId } : {}), ...(key ? { key } : {}) });
    return observed;
  }
  private async probe(browser: BrowserFamily, accountId: string, articleId?: string): Promise<ArticleResult> {
    await this.assertSiteAccess(accountId); this.transport.assertAvailable(browser);
    const requestId = randomUUID(), result = await this.transport.execute({ kind: 'account', expectedAccountId: accountId }, requestId, browser);
    if (await this.observe(result, requestId, browser, accountId, articleId)) return { kind: 'attention', code: 'VERIFICATION_REQUIRED', message: '牛客要求验证，已暂停两个发布渠道，请在保留页面完成验证', submission: 'not_attempted', ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}), ...(result.kind === 'attention' && result.tabUrl ? { tabUrl: result.tabUrl } : {}) };
    if (result.kind === 'account' && result.identity.userId !== accountId) throw new HttpError(409, 'ARTICLE_ACCOUNT_MISMATCH', '当前实际账号与文章绑定账号不符，未发送');
    if (result.kind !== 'account' && result.kind !== 'attention') throw new HttpError(409, 'ARTICLE_RESULT_INVALID', '账号核验返回了错误结果，未发送');
    return result;
  }
  async account(browserRaw: BrowserFamily, accountRaw: string): Promise<ArticleResult> {
    const browser = browserFamilySchema.parse(browserRaw), accountId = nowcoderAccountIdSchema.parse(accountRaw);
    this.active++; try { return await this.probe(browser, accountId); } finally { this.active--; }
  }
  async inspect(browserRaw: BrowserFamily, accountRaw: string, urlRaw: string, clickTabsRaw?: string[]): Promise<ArticleResult> {
    const browser = browserFamilySchema.parse(browserRaw), accountId = nowcoderAccountIdSchema.parse(accountRaw), url = articleInspectUrlSchema.parse(urlRaw);
    const clickTabs = clickTabsRaw?.length ? z.array(articleInspectTabSchema).max(3).parse(clickTabsRaw) : undefined;
    this.active++;
    try {
      await this.assertSiteAccess(accountId);
      this.transport.assertAvailable(browser);
      const requestId = randomUUID();
      const result = await this.transport.execute({ kind: 'article-inspect', url, expectedAccountId: accountId, ...(clickTabs ? { clickTabs } : {}) }, requestId, browser);
      await this.observe(result, requestId, browser, accountId);
      return result;
    } finally { this.active--; }
  }
  private async required(id: string): Promise<NowcoderArticle> {
    const entry = await this.store.get(id); if (!entry) throw new HttpError(404, 'ARTICLE_NOT_FOUND', '文章记录不存在'); return entry;
  }
  async preview(id: string): Promise<unknown> {
    this.active++;
    try {
      const entry = await this.required(id);
      if (entry.publicationAttempts.some(a => a.state !== 'rejected')) return { entry, readOnly: true, message: '文章已有发布记录；请查看原回执或只读核验' };
      const result = await this.probe(entry.browser, entry.accountId, id);
      if (result.kind === 'attention') return { entry, attention: result };
      if (result.kind !== 'account') throw new HttpError(409, 'ARTICLE_RESULT_INVALID', '账号核验结果无效');
      return { entry: await this.store.savePreview(id, result.identity), limits: await this.control.articleStatus(entry.accountId) };
    } finally { this.active--; }
  }
  async publish(id: string, raw: unknown): Promise<unknown> {
    const input = articlePublishSchema.parse(raw);
    if (this.publishing.has(id)) throw new HttpError(409, 'ARTICLE_BUSY', '该文章发送仍在执行，请等待原回执');
    this.active++; this.publishing.add(id);
    let release: (() => void) | undefined;
    try {
      const entry = await this.required(id);
      if (entry.browser !== input.browser || entry.accountId !== input.accountId) throw new HttpError(409, 'ARTICLE_ACCOUNT_MISMATCH', '发送目标与文章绑定账号或浏览器不符');
      if (!entry.publicationAttempts.some(a => a.key === input.key)) {
        if (entry.revision !== input.revision || entry.contentHash !== input.contentHash) throw new HttpError(409, 'ARTICLE_STALE', '文章内容或版本已变化，请重读');
        if (!entry.preview) throw new HttpError(409, 'ARTICLE_PREVIEW_REQUIRED', '请先预览文章并核对账号');
        release = this.control.claimPublication();
        await this.control.assertArticleCapacity(false, entry.accountId);
        const actual = await this.probe(entry.browser, entry.accountId, id);
        if (actual.kind === 'attention') return { id, revision: entry.revision, attention: actual };
      }
      const started = await this.store.beginPublication(id, input, randomUUID());
      if (!started.dispatch) return { id, revision: started.entry.revision, publication: started.publication, ...(started.entry.receipt ? { receipt: started.entry.receipt } : {}) };
      let result: ArticleResult;
      try {
        // A context result on either channel can establish this latch while the
        // journal is being written. No await between final fence and dispatch.
        result = this.control.accessPendingFor('article', entry.accountId)
          ? { kind: 'attention', code: 'PUBLISH_ACCOUNT_ACCESS_PAUSED', message: '账号访问受限，未点击发送；须核实解除', submission: 'not_attempted' }
          : this.control.verificationPendingFor('article')
          ? { kind: 'attention', code: 'PUBLISH_VERIFICATION_PAUSED', message: '发送前出现待处理验证，本条未点击发送', submission: 'not_attempted' }
          : await this.transport.execute({ kind: 'article-publish', title: started.entry.title, body: started.entry.body,
            expectedAccountId: started.entry.accountId, provenance: started.entry.provenance,
            ...(started.entry.format ? { format: started.entry.format } : {}) }, started.publication.requestId, started.entry.browser);
      } catch { result = { kind: 'attention', code: 'ARTICLE_PUBLICATION_INTERRUPTED', message: '文章发送中断，结果待核验，禁止自动重发', submission: 'uncertain' }; }
      // Nowcoder /users/<id> can omit freshly published 2027 discuss posts; fall back to read-only search + strict detail verification.
      if (result.kind === 'attention' && result.code === 'RECEIPT_NOT_OBSERVED' && result.diagnostics?.submitClickedAt) {
        const candidateUrl = await this.findPublishedUrl(started.entry.accountId, started.entry.title, true).catch(() => undefined);
        if (candidateUrl) {
          const verified = await this.transport.execute({ kind: 'article-verify', title: started.entry.title, body: started.entry.body,
            expectedAccountId: started.entry.accountId, postUrl: candidateUrl }, randomUUID(), started.entry.browser).catch(() => undefined);
          if (verified?.kind === 'article-verified' && verified.receipt) {
            result = { kind: 'article-published', receipt: verified.receipt, diagnostics: { ...verified.diagnostics, ...result.diagnostics, ...(verified.diagnostics?.receiptObservedAt ? { receiptObservedAt: verified.diagnostics.receiptObservedAt } : {}) } };
          }
        }
      }
      try { await this.observe(result, started.publication.requestId, started.entry.browser, started.entry.accountId, id, input.key); }
      catch (error) { await this.store.finishPublication(id, input.key, result); throw error; }
      const publication = await this.store.finishPublication(id, input.key, result), saved = await this.required(id);
      return { id, revision: saved.revision, publication, ...(saved.receipt ? { receipt: saved.receipt } : {}), ...(result.kind === 'attention' ? { attention: result } : {}) };
    } finally { release?.(); this.active--; this.publishing.delete(id); }
  }
  private verificationAction(entry: NowcoderArticle, key: string): ArticleAction {
    const attempt = entry.publicationAttempts.find(a => a.key === key);
    if (!attempt) throw new HttpError(404, 'ARTICLE_ATTEMPT_REQUIRED', '未找到原始文章发送记录');
    return { kind: 'article-verify', title: entry.title, body: entry.body, expectedAccountId: entry.accountId, ...(attempt.postUrl ? { postUrl: attempt.postUrl } : {}) };
  }
  async verify(id: string, key: string): Promise<unknown> {
    z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/u).parse(key);
    if (this.publishing.has(id)) throw new HttpError(409, 'ARTICLE_BUSY', '文章发送仍在执行，请等待原回执');
    this.active++;
    try {
      const entry = await this.required(id), attempt = entry.publicationAttempts.find(a => a.key === key);
      if (!attempt) throw new HttpError(404, 'ARTICLE_ATTEMPT_REQUIRED', '未找到原始文章发送记录');
      if (attempt.state === 'published' || attempt.state === 'rejected') return { id, publication: attempt, ...(entry.receipt ? { receipt: entry.receipt } : {}) };
      await this.assertSiteAccess(entry.accountId); this.transport.assertAvailable(entry.browser);
      const requestId = randomUUID();
      let result = await this.transport.execute(this.verificationAction(entry, key), requestId, entry.browser);
      if (result.kind === 'article-verified' && !result.receipt && !attempt.postUrl) {
        const candidateUrl = await this.findPublishedUrl(entry.accountId, entry.title, false).catch(() => undefined);
        if (candidateUrl) {
          const detailed = await this.transport.execute({ kind: 'article-verify', title: entry.title, body: entry.body,
            expectedAccountId: entry.accountId, postUrl: candidateUrl }, randomUUID(), entry.browser);
          if (detailed.kind === 'article-verified' && detailed.receipt) result = detailed;
        }
      }
      if (await this.observe(result, requestId, entry.browser, entry.accountId, id, key) || result.kind === 'attention') return { id, publication: attempt, attention: result };
      return { id, publication: await this.store.reconcile(id, key, result), ...((await this.required(id)).receipt ? { receipt: (await this.required(id)).receipt } : {}) };
    } finally { this.active--; }
  }
  async resumeVerification(raw: unknown): Promise<unknown> {
    const input = nowcoderVerificationResumeSchema.parse(raw); this.active++;
    try {
      const pause = (await this.control.status()).verification;
      if (!pause || pause.id !== input.id || pause.channel !== 'article') throw new HttpError(409, 'PUBLISH_VERIFICATION_CHANGED', '待处理验证已变化，请重新读取状态');
      if (!pause.browser || !pause.accountId) throw new HttpError(409, 'ARTICLE_ACCOUNT_REQUIRED', '原验证记录缺少浏览器或账号绑定，保持暂停');
      const entry = pause.articleId ? await this.required(pause.articleId) : undefined;
      if (entry && (entry.browser !== pause.browser || entry.accountId !== pause.accountId)) throw new HttpError(409, 'ARTICLE_ACCOUNT_MISMATCH', '原验证与当前文章绑定不符，保持暂停');
      this.transport.assertAvailable(pause.browser);
      const requestId = randomUUID(), result = await this.transport.execute(entry && pause.key ? this.verificationAction(entry, pause.key) : { kind: 'account', expectedAccountId: pause.accountId }, requestId, pause.browser);
      if (await this.observe(result, requestId, pause.browser, pause.accountId, pause.articleId, pause.key) || result.kind === 'attention') return { status: await this.control.status(), attention: result };
      if ((result.kind !== 'account' && result.kind !== 'article-verified') || result.identity.userId !== pause.accountId) throw new HttpError(409, 'ARTICLE_ACCOUNT_MISMATCH', '未确认原账号，保持暂停');
      let publication;
      if (entry && pause.key) publication = await this.store.reconcile(entry.id, pause.key, result);
      else if (result.kind !== 'account' || result.identity.userId !== pause.accountId) throw new HttpError(409, 'ARTICLE_ACCOUNT_MISMATCH', '未确认原账号，保持暂停');
      await this.control.clearVerification(input.id);
      return { status: await this.control.status(), ...(publication ? { publication } : {}) };
    } finally { this.active--; }
  }
  async deleteArticle(id: string, reason = 'prune-low-engagement'): Promise<unknown> {
    if (this.publishing.has(id)) throw new HttpError(409, 'ARTICLE_BUSY', '文章操作仍在执行，请等待回执');
    this.active++; this.publishing.add(id);
    try {
      const entry = await this.required(id);
      if (entry.status !== 'published' || !entry.receipt) throw new HttpError(409, 'ARTICLE_NOT_PUBLISHED', '仅已发布文章可执行删除');
      if (entry.prunedAt) return { id, alreadyPruned: true, deleted: true, entry };
      const postUrl = entry.receipt.url;
      const postId = postUrl.match(/\/(?:discuss\/(\d+)|feed\/main\/detail\/([a-z0-9]+))$/iu)?.[1]
        ?? postUrl.match(/\/feed\/main\/detail\/([a-z0-9]+)$/iu)?.[1];
      await this.assertSiteAccess(entry.accountId);
      this.transport.assertAvailable(entry.browser);
      const requestId = randomUUID();
      const result = await this.transport.execute({ kind: 'article-delete', postUrl, expectedAccountId: entry.accountId }, requestId, entry.browser);
      if (await this.observe(result, requestId, entry.browser, entry.accountId, id) || result.kind === 'attention') {
        return { id, deleted: false, attention: result };
      }
      if (result.kind !== 'article-deleted' || result.identity.userId !== entry.accountId || result.postUrl !== postUrl) {
        throw new HttpError(409, 'ARTICLE_RESULT_INVALID', '删除结果与原文章或绑定账号不符，未标记清理');
      }
      let remoteGone = !postId;
      if (postId) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const detail = await this.fetchDetail(postId).catch(() => undefined);
          if (detail && !detail.exists) { remoteGone = true; break; }
          if (attempt < 2) await new Promise<void>(resolve => setTimeout(resolve, 1000));
        }
      }
      if (!remoteGone) {
        return { id, deleted: false, attention: { kind: 'attention', code: 'DELETE_REMOTE_STILL_VISIBLE', message: '浏览器已完成删除跳转，但公开详情接口仍可读取该帖，暂未标记已删', submission: 'uncertain' } };
      }
      const updated = await this.store.markPruned(id, reason);
      return { id, deleted: true, postUrl, deletedAt: result.deletedAt, entry: updated };
    } finally { this.active--; this.publishing.delete(id); }
  }
}
