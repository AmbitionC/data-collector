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
const stateSchema = z.object({
  schemaVersion: z.literal(1), policy: nowcoderPublishingPolicySchema,
  verification: nowcoderVerificationPauseSchema.nullable(),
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
  private seenFile = false;
  private memoryPause: NowcoderVerificationPause | undefined;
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
  constructor(private readonly path: string, private readonly history: () => Promise<PublishingHistoryEntry[]>,
    private readonly options: ControlOptions = {}) {
    this.sharedAccount = options.sharedAccount ?? (() => false);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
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
  private async read(persist = true): Promise<{ state: State; events: HistoryEvent[] }> {
    let events: HistoryEvent[];
    try { events = z.array(historyEntry).parse(await this.history()); }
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
      state = { schemaVersion: 1, policy: { ...DEFAULT_NOWCODER_PUBLISHING_POLICY }, verification: null, clearedRequestIds: [], knownRequestIds: [] }; fresh = true;
    }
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
          ...(unresolved.channel === 'article' ? { channel: 'article', articleId: unresolved.opportunityId, browser: unresolved.browser!, accountId: unresolved.accountId! } : { opportunityId: unresolved.opportunityId }),
          key: unresolved.publication.key, requestId: unresolved.publication.requestId };
        this.memoryPause = state.verification; fresh = true;
      }
    }
    this.memoryPause = state.verification ?? undefined;
    if (fresh && persist) await this.write(state);
    return { state, events };
  }
  private availableAt(state: State, events: HistoryEvent[], count = 1, channel: 'comment' | 'article' = 'comment', now = this.now()): number {
    const times = events.map(e => Date.parse(e.publication.createdAt)).sort((a, b) => a - b);
    const intervalAt = Math.max(now, times.length ? times[times.length - 1]! + state.policy.minIntervalMs : now);
    if (channel === 'article') return intervalAt;
    const channelTimes = events.filter(e => e.channel === 'comment').map(e => Date.parse(e.publication.createdAt)).sort((a, b) => a - b);
    const hour = channelTimes.filter(t => t > now - HOUR), day = channelTimes.filter(t => t > now - DAY);
    const maxHour = state.policy.maxPerHour, maxDay = state.policy.maxPer24Hours;
    return Math.max(intervalAt,
      hour.length + count > maxHour ? hour[hour.length + count - maxHour - 1]! + HOUR : now,
      day.length + count > maxDay ? day[day.length + count - maxDay - 1]! + DAY : now);
  }
  /** An unconfirmed linked submission reserves capacity. Only confirmed plain submissions grow the allowance. */
  private domainBudget(events: HistoryEvent[], now: number, channel: NowcoderPublishingChannel,
    articleAccountId = this.options.articleAccountId): NowcoderDomainBudget | undefined {
    let route: Route | undefined;
    try { route = this.options.commentRoute?.(); } catch { return undefined; }
    const account = channel === 'article' ? articleAccountId : route?.accountId;
    const since = route ? Date.parse(route.since) : 0;
    const { days, maxPercent } = NOWCODER_DOMAIN_POLICY;
    let counted = 0, withDomain = 0, unconfirmedWithDomain = 0;
    for (const event of events) {
      const { publication, hasDomain } = event;
      const at = Date.parse(publication.diagnostics?.submitClickedAt ?? publication.createdAt);
      if (publication.state === 'rejected' || at <= now - days * DAY || at > now) continue;
      if (event.channel === 'article') {
        if (event.accountId !== account) continue;
      } else if (route?.accountId !== account || at < since) continue;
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
  private summarize(state: State, events: HistoryEvent[], now = this.now()): NowcoderPublishingStatus {
    const times = events.filter(e => e.channel === 'comment').map(e => Date.parse(e.publication.createdAt)), earliest = this.availableAt(state, events, 1, 'comment', now);
    return { schemaVersion: 1, domainBudget: this.domainBudget(events, now, 'comment'), policy: state.policy,
      usage: { lastHour: times.filter(t => t > now - HOUR).length, last24Hours: times.filter(t => t > now - DAY).length },
      nextAllowedAt: earliest > now ? new Date(earliest).toISOString() : null, verification: state.verification };
  }
  async status(): Promise<NowcoderPublishingStatus> {
    return this.serialize(async () => { const { state, events } = await this.read(); return this.summarize(state, events); });
  }
  async recoverySnapshot(): Promise<{ now: number; publishing: NowcoderPublishingStatus }> {
    return this.serialize(async () => {
      const { state, events } = await this.read(false), now = this.now();
      return { now, publishing: this.summarize(state, events, now) };
    });
  }
  async articleStatus(accountId = this.options.articleAccountId): Promise<ArticlePublishingStatus> {
    return this.serialize(async () => {
      const { state, events } = await this.read(), now = this.now(), earliest = this.availableAt(state, events, 1, 'article', now);
      return { schemaVersion: 1, domainBudget: this.domainBudget(events, now, 'article', accountId),
        policy: { minIntervalMs: state.policy.minIntervalMs, maxPer24Hours: null },
        usage: { last24Hours: events.filter(e => e.channel === 'article' && Date.parse(e.publication.createdAt) > now - DAY).length },
        nextAllowedAt: earliest > now ? new Date(earliest).toISOString() : null, verification: verificationBlocks(state.verification, 'article') ? state.verification : null };
    });
  }
  async assertArticleCapacity(hasDomain = false, accountId = this.options.articleAccountId): Promise<void> {
    const status = await this.articleStatus(accountId);
    if (status.verification) throw new HttpError(409, 'PUBLISH_VERIFICATION_PAUSED', '发文账号的牛客验证尚待处理，发文已暂停；请完成原页验证后核验恢复');
    if (status.nextAllowedAt) throw new HttpError(429, 'PUBLISH_INTERVAL_REQUIRED', `两个渠道共用发布间隔，请在 ${status.nextAllowedAt} 后重试；未发送`);
    checkDomainBudget(hasDomain, status.domainBudget);
  }
  async assertCapacity(count = 1, ignoreInterval = false, hasDomain = false): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('发布数量无效');
    await this.serialize(async () => {
      const { state, events } = await this.read(), status = this.summarize(state, events);
      if (verificationBlocks(status.verification, 'comment')) throw new HttpError(409, 'PUBLISH_VERIFICATION_PAUSED', '评论账号的牛客验证尚待处理，评论已暂停；完成原页验证后显式核验恢复');
      if (count > status.policy.maxPerHour || count > status.policy.maxPer24Hours) throw new HttpError(429, 'PUBLISH_BUDGET_EXHAUSTED', '整批数量超过本机累计上限，请缩小清单并重新审阅；未发送');
      if (status.usage.lastHour + count > status.policy.maxPerHour || status.usage.last24Hours + count > status.policy.maxPer24Hours) {
        throw new HttpError(429, 'PUBLISH_BUDGET_EXHAUSTED', `本机累计上限内整批可用额度不足，按当前记录最早 ${new Date(this.availableAt(state, events, count)).toISOString()} 可容纳本清单；保留未执行条目，届时重新读取语境并审阅`);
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
    return this.serialize(async () => { const { state, events } = await this.read(); state.policy = policy; await this.write(state); return this.summarize(state, events); });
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
      const { state, events } = await this.read();
      if (state.verification?.id !== id) throw new HttpError(409, 'PUBLISH_VERIFICATION_CHANGED', '待处理验证已变化，请重读发布状态；未恢复');
      const pause = state.verification;
      const owner = pause.articleId ?? pause.opportunityId;
      const linkedRequests = owner && pause.key ? events.filter(e => e.opportunityId === owner && e.publication.key === pause.key).map(e => e.publication.requestId) : [];
      state.clearedRequestIds = [...new Set([...state.clearedRequestIds, pause.requestId, ...linkedRequests])];
      state.verification = null; await this.write(state); this.memoryPause = undefined;
      for (const channel of ['comment', 'article'] as const) if (verificationBlocks(pause, channel)) this.clearedPauseEpoch[channel] = epoch[channel];
    });
  }
}
