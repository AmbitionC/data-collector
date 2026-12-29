import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { operationPublishSchema, nowcoderVerificationResumeSchema, sanitizeOperationError, type NowcoderOperation, type NowcoderOperationAction, type NowcoderOperationResult, verificationBlocks } from '@data-collector/shared';
import { discoverNowcoderDirectedCandidates } from '../nowcoderDirected/discovery.js';
import { HttpError } from '../server/http.js';
import { matchesOwner, type ExpectedCommentOwner, type VerifiedCommentRoute } from './commentRoute.js';
import type { NowcoderOperationsStore } from './store.js';
import type { NowcoderPublishingControl } from './publishingControl.js';

interface Transport {
  assertAvailable(): void;
  execute(action: NowcoderOperationAction, requestId: string, owner?: VerifiedCommentRoute): Promise<NowcoderOperationResult>;
}
export class NowcoderOperationsActivity {
  private active = 0;
  private readonly publishing = new Set<string>();
  constructor(private readonly store: NowcoderOperationsStore, private readonly transport: Transport, private readonly fetcher: typeof fetch,
    readonly publishingControl?: NowcoderPublishingControl,
    /** Confirms the logged-in account before a routed comment is journaled; throws when it is not the assigned one. */
    private readonly confirmAccount?: (entry: NowcoderOperation, expected?: ExpectedCommentOwner, resume?: boolean) => Promise<VerifiedCommentRoute>) {}
  get busy(): boolean { return this.active > 0; }
  isPublishing(id: string): boolean { return this.publishing.has(id); }

  async assertSiteAccess(): Promise<void> {
    await this.publishingControl?.assertAccountAccess('comment');
    if (verificationBlocks((await this.publishingControl?.status())?.verification, 'comment')) throw new HttpError(409, 'PUBLISH_VERIFICATION_PAUSED', '牛客验证尚待处理，请完成原页验证后显式核验恢复');
  }

  private async originalOwner(entry: NowcoderOperation, expected?: ExpectedCommentOwner, resume = false) {
    if (!expected) return undefined;
    await this.publishingControl?.assertAccountAccess('comment', expected.accountId);
    const owner = await this.confirmAccount?.(entry, expected, resume);
    if (!owner || !matchesOwner(owner.binding, expected)) throw new HttpError(409, 'COMMENT_ACCOUNT_MISMATCH', '原评论账号未核实，保持原记录');
    this.assertCurrent(owner);
    return owner;
  }

  private assertCurrent(owner?: VerifiedCommentRoute) {
    if (owner && !owner.current()) throw new HttpError(409, 'COMMENT_ROUTE_CHANGED', '评论账号或插件连接发生变化，保持原记录');
  }

  private async observeVerification(result: NowcoderOperationResult, sourceUrl: string, requestId: string, opportunityId?: string, key?: string, owner?: VerifiedCommentRoute): Promise<void> {
    if (result.kind === 'attention') await this.publishingControl?.observeAccessRestriction('comment', requestId, result.code, owner?.binding.accountId);
    if (result.kind === 'attention' && result.code === 'VERIFICATION_REQUIRED') {
      await this.publishingControl?.pause({ sourceUrl, requestId,
        ...(owner ? { browser: owner.binding.browser, accountId: owner.binding.accountId } : {}), ...(opportunityId ? { opportunityId } : {}), ...(key ? { key } : {}) });
    }
  }

  async search(query: string, limit = 10): Promise<unknown> {
    z.string().trim().min(1).max(100).parse(query); z.number().int().min(1).max(20).parse(limit);
    await this.assertSiteAccess();
    const replied = new Set((await this.store.list()).filter(e => e.status === 'replied').map(e => e.canonicalUrl));
    const found = await discoverNowcoderDirectedCandidates(this.fetcher, { queries: [query], target: Math.min(10, limit), sort: 'latest', maxPagesPerQuery: 1, maxRequests: 1 }, replied, new Date());
    return { provider: 'nowcoder-json', sort: 'latest', requestBudget: 1,
      candidates: found.candidates.slice(0, limit).map(c => ({ sourceId: c.id, url: c.canonicalUrl, title: c.title, snippet: c.snippet?.slice(0, 240) ?? '', publishedAt: c.publishedAt })),
      hasMore: found.candidates.length > limit || found.diagnostics.stops.some(s => s.reason !== 'end_of_results' && s.reason !== 'empty_page'),
      diagnostics: found.diagnostics };
  }

  /** Existing owner probe, scoped to a queued source; never journals or sends a comment. */
  async account(id: string): Promise<unknown> {
    this.active++;
    try {
      await this.assertSiteAccess();
      this.transport.assertAvailable();
      const entry = await this.store.get(id);
      if (!entry || entry.status !== 'queued' || entry.publicationAttempts?.length) throw new HttpError(409, 'COMMENT_ACCOUNT_SOURCE_UNAVAILABLE', '只对当前未发送候选核验实际评论账号');
      const owner = await this.confirmAccount?.(entry);
      this.assertCurrent(owner);
      if (!owner?.identity || owner.identity.userId !== owner.binding.accountId || owner.identity.profileUrl !== 'https://www.nowcoder.com/users/'+owner.binding.accountId) {
        throw new HttpError(409, 'COMMENT_OWNER_UNVERIFIED', '评论账号未核实');
      }
      return { kind: 'account', identity: owner.identity, commentAccount: owner.binding };
    } finally { this.active--; }
  }

  async context(id: string, maxPages = 1): Promise<unknown> {
    z.number().int().min(1).max(3).parse(maxPages);
    this.active++;
    try {
      await this.assertSiteAccess();
      this.transport.assertAvailable();
      const entry = await this.store.get(id);
      if (!entry) throw new HttpError(404, 'OPERATIONS_NOT_FOUND', '运营记录不存在');
      const pending = entry.publicationAttempts?.find(a => a.state === 'dispatching' || a.state === 'uncertain');
      const owner = await this.originalOwner(entry, pending?.commentAccount);
      const requestId = randomUUID();
      const result = await this.transport.execute({ kind: 'context', url: entry.canonicalUrl, maxPages }, requestId, owner);
      await this.observeVerification(result, entry.canonicalUrl, requestId, id, pending?.key, owner);
      this.assertCurrent(owner);
      if (result.kind === 'attention') return result;
      if (result.kind !== 'context') throw new HttpError(409, 'OPERATIONS_RESULT_INVALID', '插件返回了错误的操作结果');
      if (entry.publicationAttempts?.some(a => a.state === 'dispatching' || a.state === 'uncertain')) {
        return { id, revision: entry.revision, contextHash: entry.contextHash, verificationOnly: true, sourceUntrusted: result.snapshot };
      }
      const saved = await this.store.saveConversation(id, result.snapshot);
      return { id, revision: saved.revision, contextHash: saved.contextHash, conversationHash: saved.conversation!.hash,
        sourceUntrusted: saved.conversation!.snapshot };
    } finally { this.active--; }
  }

  async publish(id: string, raw: unknown): Promise<unknown> {
    const input = operationPublishSchema.parse(raw);
    this.active++;
    if (this.publishing.has(id)) { this.active--; throw new HttpError(409, 'OPERATIONS_BUSY', '该帖发送仍在执行，请等待回执'); }
    this.publishing.add(id);
    let release: (() => void) | undefined;
    try {
      // An existing durable attempt can be inspected even while the extension is offline.
      const existing = await this.store.get(id);
      let owner: VerifiedCommentRoute | undefined;
      if (!existing?.publicationAttempts?.some(a => a.key === input.key)) {
        if (!existing) throw new HttpError(404, 'OPERATIONS_NOT_FOUND', '运营记录不存在');
        if (existing.status === 'replied' || existing.publicationAttempts?.some(a => a.state !== 'rejected')) {
          throw new HttpError(409, 'OPERATIONS_UNRESOLVED', '已有发送记录，请先核验，禁止重复评论');
        }
        release = this.publishingControl?.claimPublication();
        this.transport.assertAvailable();
        if (this.confirmAccount) {
          await this.assertSiteAccess();
          owner = await this.confirmAccount(existing, input.expectedOwner);
        }
      }
      if (input.expectedOwner && !existing?.publicationAttempts?.some(a=>a.key===input.key) &&
        (!owner || !matchesOwner(owner.binding,input.expectedOwner) || !owner.current())) throw new HttpError(409, 'COMMENT_ACCOUNT_MISMATCH', '预期评论账号未核实，未发送');
      const started = await this.store.beginPublication(id, input, randomUUID(), owner);
      if (!started.dispatch) return { id, revision: started.entry.revision, publication: started.publication };
      let result: NowcoderOperationResult;
      try {
        // No await between the final in-memory pause fence and dispatch. A
        // concurrent context result may establish a pause while journaling.
        result = owner && !owner.current()
          ? { kind: 'attention', code: 'COMMENT_ROUTE_CHANGED', message: '核验后账号或插件连接已变化，未发送', submission: 'not_attempted' }
          : this.publishingControl?.accessPendingFor('comment', owner?.binding.accountId)
          ? { kind: 'attention', code: 'PUBLISH_ACCOUNT_ACCESS_PAUSED', message: '账号访问受限，未点击发送；须核实解除', submission: 'not_attempted' }
          : this.publishingControl?.verificationPendingFor('comment')
          ? { kind: 'attention', code: 'PUBLISH_VERIFICATION_PAUSED', message: '发送前已出现待处理验证，本条未点击发送；请完成原页验证后核验恢复', submission: 'not_attempted' }
          : await this.transport.execute({ kind: 'publish', url: started.entry.canonicalUrl,
            text: started.entry.drafts!.primary, expected: started.entry.conversation!.snapshot }, started.publication.requestId, owner);
      } catch (error) {
        result = { kind: 'attention', code: 'PUBLICATION_INTERRUPTED', message: '插件发送中断，结果待核验，禁止自动重发', submission: 'uncertain',
          failure: { stage: 'transport', occurredAt: new Date().toISOString(), clickState: 'unknown', error: sanitizeOperationError(error) } };
      }
      // Pause globally before persisting the individual result. Preserve the
      // original journal even if writing the global pause fails.
      try { await this.observeVerification(result, started.entry.canonicalUrl, started.publication.requestId, id, input.key, owner); }
      catch (error) { await this.store.finishPublication(id, input.key, result); throw error; }
      const publication = await this.store.finishPublication(id, input.key, result);
      return { id, revision: (await this.store.get(id))!.revision, publication,
        ...(publication.state === 'published' && result.kind === 'published' ? { receipt: result.receipt } : result.kind === 'attention' ? { attention: result } : {}) };
    } finally { release?.(); this.active--; this.publishing.delete(id); }
  }

  async verify(id: string, key: string, maxPages = 1): Promise<unknown> {
    z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/u).parse(key);
    z.number().int().min(1).max(3).parse(maxPages);
    if (this.publishing.has(id)) throw new HttpError(409, 'OPERATIONS_BUSY', '该帖发送仍在执行，请等待回执');
    this.active++;
    try {
      const entry = await this.store.get(id), publication = entry?.publicationAttempts?.find(a => a.key === key);
      if (!entry || !publication) throw new HttpError(404, 'OPERATIONS_ATTEMPT_REQUIRED', '未找到指定发送记录');
      if (publication.state === 'published' || publication.state === 'rejected') return { id, publication };
      await this.assertSiteAccess();
      this.transport.assertAvailable();
      const owner = await this.originalOwner(entry, publication.commentAccount);
      const requestId = randomUUID();
      const result = await this.transport.execute({ kind: 'context', url: entry.canonicalUrl, maxPages }, requestId, owner);
      await this.observeVerification(result, entry.canonicalUrl, requestId, id, key, owner);
      this.assertCurrent(owner);
      if (result.kind === 'attention') return { id, publication, attention: result };
      if (result.kind !== 'context') throw new HttpError(409, 'OPERATIONS_RESULT_INVALID', '核验必须返回只读上下文');
      return { id, publication: await this.store.reconcilePublication(id, key, result.snapshot), coverage: result.snapshot.coverage };
    } finally { this.active--; }
  }

  async resumeVerification(raw: unknown): Promise<unknown> {
    const input = nowcoderVerificationResumeSchema.parse(raw);
    const control = this.publishingControl;
    if (!control) throw new HttpError(409, 'PUBLISH_CONTROL_UNAVAILABLE', '发布保护尚未配置');
    this.active++;
    try {
      const pause = (await control.status()).verification;
      if (!pause || pause.id !== input.id) throw new HttpError(409, 'PUBLISH_VERIFICATION_CHANGED', '待处理验证已变化，请重读发布状态；未恢复');
      this.transport.assertAvailable();
      const entry = pause.opportunityId ? await this.store.get(pause.opportunityId) : undefined;
      const prior = entry?.publicationAttempts?.find(a => a.key === pause.key);
      if (pause.channel === 'article' || (pause.key && !prior) || (!!pause.accountId !== !!pause.browser)
        || (pause.accountId && !entry) || (entry && entry.canonicalUrl !== pause.sourceUrl)) {
        throw new HttpError(409, 'COMMENT_ACCOUNT_MISMATCH', '原验证与当前账号或发送记录不符，保持暂停');
      }
      const expected = pause.browser && pause.accountId ? { browser: pause.browser, accountId: pause.accountId } : undefined;
      if (prior?.commentAccount && expected && !matchesOwner(prior.commentAccount, expected)) {
        throw new HttpError(409, 'COMMENT_ACCOUNT_MISMATCH', '验证码与原评论账号不符，保持暂停');
      }
      const owner = entry ? await this.originalOwner(entry, prior?.commentAccount ?? expected, true) : undefined;
      // 2026-11-11: a challenged post can be deleted, leaving a pause nobody can clear. Only then may another public
      // post stand in for the read-only check; the original comment stays unresolved and is never re-sent.
      if (input.checkUrl && !await originalPostGone(pause.sourceUrl)) throw new HttpError(409, 'ORIGINAL_POST_STILL_EXISTS', '原帖仍在，请在原帖完成验证');
      const checkUrl = input.checkUrl ?? pause.sourceUrl, requestId = randomUUID();
      const result = await this.transport.execute({ kind: 'context', url: checkUrl, maxPages: 1 }, requestId, owner);
      this.assertCurrent(owner);
      if (result.kind === 'attention') {
        await this.observeVerification(result, pause.sourceUrl, requestId, pause.opportunityId, pause.key, owner);
        return { status: await control.status(), attention: result };
      }
      if (result.kind !== 'context' || result.snapshot.sourceUrl !== checkUrl) throw new HttpError(409, 'OPERATIONS_RESULT_INVALID', '恢复核验必须返回只读上下文');
      const publication = !input.checkUrl && pause.opportunityId && pause.key
        ? await this.store.reconcilePublication(pause.opportunityId, pause.key, result.snapshot) : undefined;
      this.assertCurrent(owner);
      await control.clearVerification(input.id);
      return { status: await control.status(), ...(publication ? { publication } : {}) };
    } finally { this.active--; }
  }
}

/** True only when Nowcoder's public detail API answers for the post with no content at all. */
export async function originalPostGone(url: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const discuss = /\/discuss\/(\d+)/u.exec(url)?.[1], moment = /\/feed\/main\/detail\/([0-9a-f]{32})/u.exec(url)?.[1];
  const api = discuss ? `https://gw-c.nowcoder.com/api/sparta/detail/content-data/detail/${discuss}` : moment ? `https://gw-c.nowcoder.com/api/sparta/detail/moment-data/detail/${moment}` : undefined;
  if (!api) return false;
  try {
    const body = await (await fetcher(api, { signal: AbortSignal.timeout(10_000) })).json() as { success?: boolean; data?: { title?: string | null; content?: string | null; id?: unknown } | null };
    return body.success === true && !!body.data && !body.data.title && !body.data.content && body.data.id == null;
  } catch { return false; }
}
