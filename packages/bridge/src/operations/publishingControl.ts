import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_NOWCODER_PUBLISHING_POLICY, NOWCODER_DOMAIN_POLICY, type NowcoderDomainBudget, nowcoderPublishingPolicySchema, nowcoderVerificationPauseSchema,
  operationIdSchema, articleIdSchema, publishingReferenceUrlSchema, operationPublicationSchema, browserFamilySchema, nowcoderAccountIdSchema,
  type NowcoderPublishingPolicy, type NowcoderPublishingStatus, type NowcoderVerificationPause, type ArticlePublishingStatus, verificationBlocks, type NowcoderPublishingChannel } from '@data-collector/shared';
import { atomicWriteText } from '../library/writer.js';
import { HttpError } from '../server/http.js';
import type { CommentRoute } from './commentRoute.js';

const historyEntry = z.object({ opportunityId: z.union([operationIdSchema, articleIdSchema]), sourceUrl: publishingReferenceUrlSchema,
  publication: operationPublicationSchema, channel: z.enum(['comment', 'article']).default('comment'),
  browser: browserFamilySchema.optional(), accountId: nowcoderAccountIdSchema.optional(), hasDomain: z.boolean().optional(),
}).refine(e => e.channel === 'article' ? e.opportunityId.startsWith('article-') && !!e.browser && !!e.accountId : e.opportunityId.startsWith('ops-'), '历史所属渠道不符');
export type PublishingHistoryEntry = z.input<typeof historyEntry>;
type HistoryEvent = z.output<typeof historyEntry>;
type HistoryInput = PublishingHistoryEntry[] | { attempts: PublishingHistoryEntry[]; manualReplyBounds: string[] };
type History = { attempts: HistoryEvent[]; manual: number[] };
const accessRestrictionSchema = z.object({
  channel: z.enum(['comment', 'article']), accountId: nowcoderAccountIdSchema.optional(),
  detectedAt: z.string().datetime(), requestId: z.string().uuid(), until: z.string().datetime().nullable(),
}).strict();
type AccessRestriction = z.infer<typeof accessRestrictionSchema>;
const stateSchema = z.object({
  schemaVersion: z.literal(1), policy: nowcoderPublishingPolicySchema,
  verification: nowcoderVerificationPauseSchema.nullable(),
  accessRestrictions: z.array(accessRestrictionSchema).max(1000).default([]),
  clearedRequestIds: z.array(z.string().uuid()).max(40_000),
  knownRequestIds: z.array(z.string().uuid()).max(40_000).default([]),
}).strict();
type State = z.infer<typeof stateSchema>;
const HOUR = 3_600_000, DAY = 24 * HOUR;

type Route = Pick<CommentRoute, 'accountId' | 'since'>;
type ControlOptions = { now?: () => number; sleep?: (ms: number) => Promise<void>; sharedAccount?: () => boolean;
  commentRoute?: () => Route | undefined; articleAccountId?: string };

function checkDomainBudget(hasDomain: boolean, budget: NowcoderDomainBudget | undefined): void {
  if (hasDomain && !budget?.allowNext) throw new HttpError(429, 'PUBLISH_DOMAIN_SHARE',
    `近 ${NOWCODER_DOMAIN_POLICY.days} 天帖子和评论合计带域名的比例上限为 ${NOWCODER_DOMAIN_POLICY.maxPercent}%，当前没有可用额度，请使用无域名内容`);
}

export class NowcoderPublishingControl {
  private pending: Promise<unknown> = Promise.resolve();
  // Admission serializes the durable write. Hold this separate guard through owner checks and the receipt.
  private inFlight = false;
  claimPublication(): () => void {
    if (this.inFlight) throw new HttpError(409, 'PUBLISH_BUSY', '已有发送正在核验或等待回执，本次未发送');
    this.inFlight = true;
    return () => { this.inFlight = false; };
  }
  private seenFile = false;
  private memoryPause: NowcoderVerificationPause | undefined;
  private memoryRestrictions: AccessRestriction[] = [];
  private observedPauseEpoch = { comment: 0, article: 0 };
  private clearedPauseEpoch = { comment: 0, article: 0 };
  /** Synchronous fence before dispatch, per channel: the other account's captcha does not stop this one. */
  verificationPendingFor(channel: NowcoderPublishingChannel): boolean {
    return verificationBlocks(this.memoryPause, channel) || this.observedPauseEpoch[channel] > this.clearedPauseEpoch[channel];
  }
  readonly now: () => number;
  /** True while one account serves both channels: its captcha must stop comments and posts alike. */
  private readonly sharedAccount: () => boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly path: string, private readonly history: () => Promise<HistoryInput>,
    private readonly options: ControlOptions = {}) {
    this.sharedAccount = options.sharedAccount ?? (() => false);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }
  private accessBlocked(channel: NowcoderPublishingChannel, accountId?: string): AccessRestriction | undefined {
    const routeAccount = (() => { try { return this.options.commentRoute?.()?.accountId; } catch { return undefined; } })();
    const target = accountId ?? (channel === 'comment' ? routeAccount : this.options.articleAccountId);
    return this.memoryRestrictions.find(r => (r.until === null || Date.parse(r.until) > this.now())
      && (r.channel === channel || (!!r.accountId && r.accountId === target) || (!r.accountId && this.sharedAccount())));
  }
  accessPendingFor(channel: NowcoderPublishingChannel, accountId?: string): boolean { return !!this.accessBlocked(channel, accountId); }
  private assertAccess(channel: NowcoderPublishingChannel, accountId?: string): void {
    const r = this.accessBlocked(channel, accountId);
    if (r) throw new HttpError(r.until ? 429 : 409, r.until ? 'PUBLISH_ACCESS_BACKOFF' : 'PUBLISH_ACCOUNT_RESTRICTED',
      r.until ? `牛客访问受限，暂停至 ${r.until} 后再核对，不切换账号；未发送` : '牛客当前账号明确受限，暂停发布；须独立核实解除依据并人工复核，不自动解除或切号');
  }
  async assertAccountAccess(channel: NowcoderPublishingChannel, accountId?: string): Promise<void> {
    await this.serialize(async () => { await this.read(); this.assertAccess(channel, accountId); });
  }
  async observeAccessRestriction(channel: NowcoderPublishingChannel, requestId: string, code: string, accountId?: string): Promise<void> {
    if (code !== 'ACCOUNT_RESTRICTED' && code !== 'ACCESS_RESTRICTED') return;
    const at = this.now(), routeAccount = (() => { try { return this.options.commentRoute?.()?.accountId; } catch { return undefined; } })();
    const bound = accountId ?? (channel === 'comment' ? routeAccount : this.options.articleAccountId);
    const restriction: AccessRestriction = { channel, ...(bound ? { accountId: bound } : {}), requestId,
      detectedAt: new Date(at).toISOString(), until: code === 'ACCOUNT_RESTRICTED' ? null : new Date(at + 30 * 60_000).toISOString() };
    if (!this.memoryRestrictions.some(r => r.requestId === requestId)) this.memoryRestrictions.push(restriction);
    await this.serialize(async () => { await this.read(); });
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work); this.pending = result.catch(() => undefined); return result;
  }
  private async write(state: State): Promise<void> {
    const checked = stateSchema.parse(state);
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await atomicWriteText(dirname(this.path), this.path, `${JSON.stringify(checked, null, 2)}\n`);
    this.seenFile = true;
  }
  private async read(persist = true): Promise<{ state: State; history: History }> {
    let events: HistoryEvent[], manual: number[];
    try {
      const rows = await this.history();
      events = z.array(historyEntry).parse(Array.isArray(rows) ? rows : rows.attempts);
      manual = Array.isArray(rows) ? [] : z.array(z.iso.datetime()).parse(rows.manualReplyBounds).map(Date.parse);
    }
    catch { throw new HttpError(409, 'PUBLISH_HISTORY_UNAVAILABLE', '发布历史记录不可用，请核对本机运营记录；已停止发布'); }
    let state: State, fresh = false;
    try {
      const info = await lstat(this.path);
      if (!info.isFile() || info.size > 5_000_000) throw new Error('invalid state file');
      state = stateSchema.parse(JSON.parse(await readFile(this.path, 'utf8'))); this.seenFile = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || this.seenFile) {
        throw new HttpError(409, 'PUBLISH_CONTROL_CORRUPT', '发布保护记录损坏或丢失，请保留文件后核对；已停止发布');
      }
      state = { schemaVersion: 1, policy: { ...DEFAULT_NOWCODER_PUBLISHING_POLICY }, verification: null, accessRestrictions: [], clearedRequestIds: [], knownRequestIds: [] }; fresh = true;
    }
    // Retain persisted restrictions and the synchronous latch even on failed writes.
    // Journal reconstruction covers a failure between observation and pause persistence.
    const record = (entry: AccessRestriction) => {
      if (!state.accessRestrictions.some(r => r.requestId === entry.requestId)) {
        state.accessRestrictions.push(entry); fresh = true;
      }
    };
    for (const restriction of this.memoryRestrictions) record(restriction);
    for (const event of events) {
      const code = event.publication.attentionCode;
      if (code !== 'ACCOUNT_RESTRICTED' && code !== 'ACCESS_RESTRICTED') continue;
      const at = event.publication.updatedAt;
      if (code === 'ACCESS_RESTRICTED' && Date.parse(at) + 30 * 60_000 <= this.now()) continue;
      record({ channel: event.channel, ...(event.accountId ? { accountId: event.accountId } : {}),
        detectedAt: at, requestId: event.publication.requestId,
        until: code === 'ACCOUNT_RESTRICTED' ? null : new Date(Date.parse(at) + 30 * 60_000).toISOString() });
    }
    const activeRestrictions = state.accessRestrictions.filter(r => r.until === null || Date.parse(r.until) > this.now());
    if (activeRestrictions.length !== state.accessRestrictions.length) { state.accessRestrictions = activeRestrictions; fresh = true; }
    this.memoryRestrictions = activeRestrictions;
    const observed = new Set(events.map(event => event.publication.requestId));
    if (state.knownRequestIds.some(id => !observed.has(id))) throw new HttpError(409, 'PUBLISH_HISTORY_UNAVAILABLE', '已记录的发布历史缺失，请保留本机记录后核对；已停止发布');
    if (observed.size !== state.knownRequestIds.length) { state.knownRequestIds = [...observed]; fresh = true; }
    if (this.memoryPause && state.verification?.id !== this.memoryPause.id) { state.verification = this.memoryPause; fresh = true; }
    if (!state.verification) {
      const unresolved = events.filter(e => ['uncertain', 'dispatching', 'rejected'].includes(e.publication.state)
        && !state.clearedRequestIds.includes(e.publication.requestId)
        && (e.publication.attentionCode === 'VERIFICATION_REQUIRED' || /^牛客要求验证/u.test(e.publication.message ?? '')))
        .sort((a, b) => b.publication.updatedAt.localeCompare(a.publication.updatedAt))[0];
      if (unresolved) {
        state.verification = { id: unresolved.publication.requestId, detectedAt: unresolved.publication.updatedAt, sourceUrl: unresolved.sourceUrl,
          ...(unresolved.channel === 'article' ? { channel: 'article', articleId: unresolved.opportunityId, browser: unresolved.browser!, accountId: unresolved.accountId! } : {
            opportunityId: unresolved.opportunityId, ...(unresolved.publication.commentAccount ? {
              browser: unresolved.publication.commentAccount.browser, accountId: unresolved.publication.commentAccount.accountId,
            } : {}) }),
          key: unresolved.publication.key, requestId: unresolved.publication.requestId };
        this.memoryPause = state.verification; fresh = true;
      }
    }
    this.memoryPause = state.verification ?? undefined;
    if (fresh && persist) await this.write(state);
    return { state, history: { attempts: events, manual } };
  }
  private availableAt(state: State, history: History, count = 1, channel: 'comment' | 'article' = 'comment', now = this.now()): number {
    const times = history.attempts.map(e => Date.parse(e.publication.createdAt)).concat(history.manual).sort((a, b) => a - b);
    const intervalAt = Math.max(now, times.length ? times[times.length - 1]! + state.policy.minIntervalMs : now);
    if (channel === 'article') return intervalAt;
    const channelTimes = history.attempts.filter(e => e.channel === 'comment').map(e => Date.parse(e.publication.createdAt)).concat(history.manual).sort((a, b) => a - b);
    const hour = channelTimes.filter(t => t > now - HOUR), day = channelTimes.filter(t => t > now - DAY);
    const maxHour = state.policy.maxPerHour, maxDay = state.policy.maxPer24Hours;
    return Math.max(intervalAt,
      hour.length + count > maxHour ? hour[hour.length + count - maxHour - 1]! + HOUR : now,
      day.length + count > maxDay ? day[day.length + count - maxDay - 1]! + DAY : now);
  }
  /** An unconfirmed linked submission reserves capacity. Only confirmed plain submissions grow the allowance. */
  private domainBudget(history: History, now: number, channel: NowcoderPublishingChannel,
    articleAccountId = this.options.articleAccountId): NowcoderDomainBudget | undefined {
    let route: Route | undefined;
    try { route = this.options.commentRoute?.(); } catch { return undefined; }
    const account = channel === 'article' ? articleAccountId : route?.accountId;
    // A socket or the start time of the latest assignment cannot identify a previous author.
    if (!account) return undefined;
    const { days, maxPercent } = NOWCODER_DOMAIN_POLICY;
    // Manual replies lack verified outgoing text and owner binding: reserve each in-window manual
    // reply conservatively as one worst-case unconfirmed domain unit on both accounts rather than
    // erasing budget visibility for a full week. Since (D+k+1)/(C+k+1) is monotonic in k, reserving
    // all M manual replies is a strict mathematical upper bound on true share.
    const manualInWindow = history.manual.filter(bound => bound > now - days * DAY).length;
    let counted = manualInWindow, withDomain = manualInWindow, unconfirmedWithDomain = manualInWindow;
    for (const event of history.attempts) {
      const { publication, hasDomain } = event;
      const at = Date.parse(publication.diagnostics?.submitClickedAt ?? publication.createdAt);
      if (publication.state === 'rejected' || at <= now - days * DAY || at > now) continue;
      // Legacy unbound plain comments never grant credit, and cannot increase domain share;
      // unbound domain or unknown-copy attempts still fail closed.
      if (!event.accountId) {
        if (hasDomain !== false) return undefined;
        continue;
      }
      if (event.accountId !== account) continue;
      if (hasDomain === undefined) return undefined;
      if (publication.state !== 'published') {
        if (!hasDomain) continue;
        unconfirmedWithDomain++;
      }
      counted++;
      if (hasDomain) withDomain++;
    }
    return { days, maxPercent, counted, withDomain, unconfirmedWithDomain,
      allowNext: (withDomain + 1) * 100 <= (counted + 1) * maxPercent };
  }
  private summarize(state: State, history: History, now = this.now()): NowcoderPublishingStatus {
    const times = history.attempts.filter(e => e.channel === 'comment').map(e => Date.parse(e.publication.createdAt)), earliest = this.availableAt(state, history, 1, 'comment', now);
    return { schemaVersion: 1, domainBudget: this.domainBudget(history, now, 'comment'), policy: state.policy,
      usage: { lastHour: times.filter(t => t > now - HOUR).length, last24Hours: times.filter(t => t > now - DAY).length },
      ...(history.manual.some(t => t > now - DAY) ? { manualReservations: {
        lastHour: history.manual.filter(t => t > now - HOUR).length, last24Hours: history.manual.filter(t => t > now - DAY).length,
      } } : {}),
      nextAllowedAt: earliest > now ? new Date(earliest).toISOString() : null, verification: state.verification };
  }
  async status(): Promise<NowcoderPublishingStatus> {
    return this.serialize(async () => { const { state, history } = await this.read(); return this.summarize(state, history); });
  }
  async recoverySnapshot(): Promise<{ now: number; publishing: NowcoderPublishingStatus }> {
    return this.serialize(async () => {
      const { state, history } = await this.read(false), now = this.now();
      return { now, publishing: this.summarize(state, history, now) };
    });
  }
  async articleStatus(accountId = this.options.articleAccountId): Promise<ArticlePublishingStatus> {
    return this.serialize(async () => {
      const { state, history } = await this.read(), now = this.now(), earliest = this.availableAt(state, history, 1, 'article', now);
      return { schemaVersion: 1, domainBudget: this.domainBudget(history, now, 'article', accountId),
        policy: { minIntervalMs: state.policy.minIntervalMs, maxPer24Hours: null },
        usage: { last24Hours: history.attempts.filter(e => e.channel === 'article' && Date.parse(e.publication.createdAt) > now - DAY).length },
        nextAllowedAt: earliest > now ? new Date(earliest).toISOString() : null, verification: verificationBlocks(state.verification, 'article') ? state.verification : null };
    });
  }
  async assertArticleCapacity(hasDomain = false, accountId = this.options.articleAccountId): Promise<void> {
    await this.assertAccountAccess('article', accountId);
    const status = await this.articleStatus(accountId);
    if (status.verification) throw new HttpError(409, 'PUBLISH_VERIFICATION_PAUSED', '发文账号的牛客验证尚待处理，发文已暂停；请完成原页验证后核验恢复');
    if (status.nextAllowedAt) throw new HttpError(429, 'PUBLISH_INTERVAL_REQUIRED', `两个渠道共用发布间隔，请在 ${status.nextAllowedAt} 后重试；未发送`);
    checkDomainBudget(hasDomain, status.domainBudget);
  }
  async assertCapacity(count = 1, ignoreInterval = false, hasDomain = false): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('发布数量无效');
    await this.serialize(async () => {
      const { state, history } = await this.read(), status = this.summarize(state, history);
      this.assertAccess('comment');
      if (verificationBlocks(status.verification, 'comment')) throw new HttpError(409, 'PUBLISH_VERIFICATION_PAUSED', '评论账号的牛客验证尚待处理，评论已暂停；完成原页验证后显式核验恢复');
      if (count > status.policy.maxPerHour || count > status.policy.maxPer24Hours) throw new HttpError(429, 'PUBLISH_BUDGET_EXHAUSTED', '整批数量超过本机累计上限，请缩小清单并重新审阅；未发送');
      if (status.usage.lastHour + (status.manualReservations?.lastHour ?? 0) + count > status.policy.maxPerHour
        || status.usage.last24Hours + (status.manualReservations?.last24Hours ?? 0) + count > status.policy.maxPer24Hours) {
        throw new HttpError(429, 'PUBLISH_BUDGET_EXHAUSTED', `本机累计上限内整批可用额度不足，按当前记录最早 ${new Date(this.availableAt(state, history, count)).toISOString()} 可容纳本清单；保留未执行条目，届时重新读取语境并审阅`);
      }
      if (!ignoreInterval && status.nextAllowedAt) throw new HttpError(429, 'PUBLISH_INTERVAL_REQUIRED', `发布间隔未到，请在 ${status.nextAllowedAt} 后重试原清单；未发送`);
      checkDomainBudget(hasDomain, status.domainBudget);
    });
  }
  async waitForSlot(latestContextAt: string): Promise<void> {
    for (;;) {
      await this.assertCapacity(1, true);
      const status = await this.status(), delay = status.nextAllowedAt ? Date.parse(status.nextAllowedAt) - this.now() : 0;
      if (delay <= 0) return;
      if (this.now() + delay >= Date.parse(latestContextAt) + 30 * 60_000) {
        throw new HttpError(409, 'PUBLISH_CONTEXT_WOULD_EXPIRE', '发布间隔超过当前语境有效期，请稍后重新读取并审阅；未发送');
      }
      await this.sleep(Math.min(delay, 1000));
    }
  }
  async configure(raw: unknown): Promise<NowcoderPublishingStatus> {
    const policy: NowcoderPublishingPolicy = nowcoderPublishingPolicySchema.parse(raw);
    return this.serialize(async () => { const { state, history } = await this.read(); state.policy = policy; await this.write(state); return this.summarize(state, history); });
  }
  async pause(input: Omit<NowcoderVerificationPause, 'id' | 'detectedAt'>): Promise<NowcoderVerificationPause> {
    const shared = this.sharedAccount();
    const verification = nowcoderVerificationPauseSchema.parse({ ...input, ...(shared ? { allChannels: true } : {}), id: randomUUID(), detectedAt: new Date(this.now()).toISOString() });
    // Observation fences both channels synchronously, before queued history or
    // filesystem reads. A failed persistence keeps this latch closed.
    const channel = input.channel ?? 'comment';
    this.observedPauseEpoch[channel]++;
    if (shared) this.observedPauseEpoch[channel === 'comment' ? 'article' : 'comment']++;
    return this.serialize(async () => {
      const { state } = await this.read();
      if (state.verification?.requestId === input.requestId) return state.verification;
      // The other account is already paused: keep its record and widen it, so neither channel resumes early.
      if (state.verification && !verificationBlocks(state.verification, channel)) {
        state.verification = { ...state.verification, allChannels: true }; this.memoryPause = state.verification; await this.write(state); return state.verification;
      }
      this.memoryPause = verification; state.verification = verification; await this.write(state); return verification;
    });
  }
  async clearVerification(id: string): Promise<void> {
    const epoch = { ...this.observedPauseEpoch };
    await this.serialize(async () => {
      const { state, history } = await this.read();
      if (state.verification?.id !== id) throw new HttpError(409, 'PUBLISH_VERIFICATION_CHANGED', '待处理验证已变化，请重读发布状态；未恢复');
      const pause = state.verification;
      const owner = pause.articleId ?? pause.opportunityId;
      const linkedRequests = owner && pause.key ? history.attempts.filter(e => e.opportunityId === owner && e.publication.key === pause.key).map(e => e.publication.requestId) : [];
      state.clearedRequestIds = [...new Set([...state.clearedRequestIds, pause.requestId, ...linkedRequests])];
      state.verification = null; await this.write(state); this.memoryPause = undefined;
      for (const channel of ['comment', 'article'] as const) if (verificationBlocks(pause, channel)) this.clearedPauseEpoch[channel] = epoch[channel];
    });
  }
}
