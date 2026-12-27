import {
  COLLECTION_PLAN_IDS,
  stableContentId,
  zsxqDateRangeSchema,
  type CollectionBatch,
  type CollectionPlanAttempt,
  type CollectionPlanRejection,
  type CollectionPlanId,
  type CollectionPlanTrigger,
  type JobRecord,
  type ZsxqCollectionMode,
  type ZsxqDateRange,
  type ZsxqDayDraft,
  type ZsxqOwnerAudit,
  type ZsxqOwnerCheckpoint,
} from '@data-collector/shared';
import type { JobStore } from '../jobs/store.js';
import type { NowcoderDiscoveryCandidate } from '../feJourney/nowcoderDiscovery.js';
import { FE_JOURNEY_PRESET } from '../feJourney/preset.js';
import { knownNowcoderPlanUrls } from './nowcoderHistory.js';
import {
  NOWCODER_COMPANIES,
  PRIMARY_NOWCODER_COMPANIES,
  type CompanyId,
} from './nowcoderPlan.js';
import type { CollectionPlanStore } from './store.js';
import type { ZsxqDayLedgerStore } from './zsxqLedger.js';
import type { NowcoderScheduleConfig, NowcoderScheduleStore } from './nowcoderSchedule.js';
import { selectCompanyCandidates, type CompanyInventory } from './nowcoderInventory.js';

const PLAN_HOURS: Record<CollectionPlanId, number> = {
  'zsxq-chen-teacher': 8,
  'nowcoder-agent-market': 9,
};

const NOWCODER_CONTENT_REJECTION_CODES = new Map([
  ['UNSUPPORTED_LAYOUT', '页面结构不含可采集正文'],
]);
const MAX_PLAN_ERROR_LENGTH = 2_000;
const BENCHMARK_FAILURE_MESSAGE = '基准报告写入失败';
const NOWCODER_ACCESS_STOP_CODES = new Set(['AUTH_REQUIRED', 'RATE_LIMITED', 'CAPTCHA_REQUIRED']);

function benchmarkFailureError(prior?: string): string {
  if (!prior) return BENCHMARK_FAILURE_MESSAGE;
  const suffix = `；${BENCHMARK_FAILURE_MESSAGE}`;
  return `${prior.slice(0, MAX_PLAN_ERROR_LENGTH - suffix.length)}${suffix}`;
}

export interface PlanDueState {
  due: boolean;
  targetAt: string;
  nextRunAt: string;
}

function shanghaiDay(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso));
}

function targetAt(planId: CollectionPlanId, day: string): string {
  const utcHour = PLAN_HOURS[planId] - 8;
  return `${day}T${String(utcHour).padStart(2, '0')}:00:00.000Z`;
}

function nextShanghaiDay(day: string): string {
  const next = new Date(`${day}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

export function planDueState(
  planId: CollectionPlanId,
  now: string,
  lastStartedAt?: string,
): PlanDueState {
  const day = shanghaiDay(now);
  const todayTarget = targetAt(planId, day);
  const alreadyRanToday = lastStartedAt ? shanghaiDay(lastStartedAt) === day : false;
  const due = !alreadyRanToday && Date.parse(now) >= Date.parse(todayTarget);
  const nextRunAt = due
    ? todayTarget
    : Date.parse(now) < Date.parse(todayTarget) && !alreadyRanToday
      ? todayTarget
      : targetAt(planId, nextShanghaiDay(day));
  return { due, targetAt: todayTarget, nextRunAt };
}

export interface CollectionPlanServiceDependencies {
  store: CollectionPlanStore;
  jobs: JobStore;
  now?: () => string;
  extensionConnected: () => boolean;
  /** Candidate index unavailable: freeze Nowcoder collection/selection, not unrelated plans. */
  canCollectNowcoder?: () => boolean;
  /** 当前扩展是否具备知识星球完整正文采集与审计能力。 */
  canCollectZsxq?: () => boolean;
  /** sink 正在保存当前轮结果时不得换代 attempt。 */
  canStartZsxqAttempt?: () => boolean;
  discoverNowcoder: (knownUrls: ReadonlySet<string>, batch?: CollectionBatch) => Promise<NowcoderDiscoveryCandidate[]>;
  nowcoderSchedule?: NowcoderScheduleStore;
  companyInventory?: () => Promise<CompanyInventory>;
  dispatch: (job: JobRecord) => Promise<void>;
  collectZsxq: (
    batchId: string,
    planId: 'zsxq-chen-teacher',
    attempt: CollectionPlanAttempt,
    force: boolean,
    mode: ZsxqCollectionMode,
    targetDays: readonly string[],
    resumeCursor?: string,
    dateRange?: ZsxqDateRange,
  ) => Promise<true>;
  zsxqLedger?: ZsxqDayLedgerStore;
  /** 当前知识星球 attempt 已可靠写入终态，可释放外部互斥门禁。 */
  onZsxqAttemptTerminal?: (batch: CollectionBatch) => void;
  /** 重启恢复时重放已持久化的子任务终态，供扩展建立耐久 ack。 */
  replayDurableJobTerminal?: (job: JobRecord) => void | Promise<void>;
  shouldAutoSync: (job: JobRecord) => Promise<boolean>;
  pendingNowcoderJobs?: (deliveryBatchId: string) => Promise<readonly JobRecord[]>;
  selectNowcoderJobs: (
    jobs: readonly JobRecord[],
    now: string,
  ) => Promise<{
    accepted: JobRecord[];
    coverage: Record<string, number>;
    rejected: Array<{ url: string; reason: string }>;
  }>;
  coverageKey?: (job: JobRecord) => Promise<string | undefined>;
  syncJob: (job: JobRecord, deliveryBatchId?: string) => Promise<void>;
  syncNowcoderJobs?: (jobs: readonly JobRecord[], deliveryBatchId: string) => Promise<void>;
  writeBenchmark?: (batch: CollectionBatch, jobs: readonly JobRecord[]) => Promise<void>;
}

export interface ExtensionPlanResult {
  batchId: string;
  attempt: CollectionPlanAttempt;
  discovered: number;
  coverage?: Record<string, number>;
  rejections?: Record<string, number>;
  rejectionDetails?: CollectionPlanRejection[];
  error?: string;
  needsAttention?: boolean;
  prepared?: boolean;
  checkpoint?: ZsxqOwnerCheckpoint;
  dayDrafts?: ZsxqDayDraft[];
  ownerAudit?: ZsxqOwnerAudit;
}

function rotatedCompanies(now: string): CompanyId[] {
  const day = Math.floor(Date.parse(`${shanghaiDay(now)}T00:00:00.000Z`) / 86_400_000);
  const offset = ((day % PRIMARY_NOWCODER_COMPANIES.length) + PRIMARY_NOWCODER_COMPANIES.length)
    % PRIMARY_NOWCODER_COMPANIES.length;
  return [
    ...PRIMARY_NOWCODER_COMPANIES.map((_, index) =>
      PRIMARY_NOWCODER_COMPANIES[(index + offset) % PRIMARY_NOWCODER_COMPANIES.length]!),
    'other',
  ];
}

function selectDiscoveryRound(
  candidates: readonly NowcoderDiscoveryCandidate[],
  now: string,
  limit: number,
): NowcoderDiscoveryCandidate[] {
  const buckets = new Map<CompanyId, NowcoderDiscoveryCandidate[]>(
    NOWCODER_COMPANIES.map(company => [company, candidates.filter(item => item.queryCompany === company)]),
  );
  const selected: NowcoderDiscoveryCandidate[] = [];
  let advanced = true;
  while (selected.length < limit && advanced) {
    advanced = false;
    for (const company of rotatedCompanies(now)) {
      const candidate = buckets.get(company)?.shift();
      if (!candidate) continue;
      selected.push(candidate);
      advanced = true;
      if (selected.length >= limit) break;
    }
  }
  return selected;
}

function findDurableNowcoderStopSignal(
  jobs: readonly JobRecord[],
  batchId: string,
): JobRecord | undefined {
  return jobs.find(job => (
    job.batchId === batchId
    && (job.status === 'failed' || job.status === 'needs_attention')
    && (job.errorCode === 'TAB_CLOSED_BY_USER' || job.errorCode === 'RECOVERY_LIMIT_EXCEEDED' || NOWCODER_ACCESS_STOP_CODES.has(job.errorCode ?? ''))
  ));
}

export class CollectionPlanService {
  private readonly now: () => string;
  private readonly executing = new Set<string>();
  /**
   * `collectZsxq` 只负责把长任务派给扩展，返回后 staging 仍在进行。
   * 同一 Bridge 进程里的 WebSocket 重连不得把这个活跃 attempt 当成进程恢复并换代；
   * Bridge 真正重启后此表为空，持久化中的未完成 attempt 仍会按原逻辑恢复重派。
   */
  private readonly liveZsxqAttempts = new Map<string, {
    attempt: CollectionPlanAttempt;
    runtimeId?: string;
  }>();
  private extensionRuntimeId: string | undefined;
  private readonly syncedJobs = new Set<string>();
  private readonly coveredJobs = new Set<string>();
  private readonly advancingBatches = new Set<string>();
  private readonly batchSyncErrors = new Map<string, string[]>();
  /** Fixed detail persistence and parent stop share one short per-batch linearization point. */
  private readonly fixedNowcoderBatchTails = new Map<string, Promise<void>>();
  /** Set synchronously, before a stop waits behind a save, so every other path fails closed. */
  private readonly stoppingNowcoderBatches = new Set<string>();

  constructor(private readonly dependencies: CollectionPlanServiceDependencies) {
    this.now = dependencies.now ?? (() => new Date().toISOString());
  }

  private lastScheduledStartedAt(planId: CollectionPlanId): string | undefined {
    return this.dependencies.store.latest(planId, 180).find(batch => (
      batch.trigger === 'scheduled'
      // 旧批次没有 trigger；历史 force 批次明确是手动补采，其余按旧日任务兼容。
      || (batch.trigger === undefined && batch.force !== true)
    ))?.startedAt;
  }

  status(): { plans: Array<{
    id: CollectionPlanId;
    due: boolean;
    pending: boolean;
    nextRunAt: string;
    latest?: CollectionBatch;
  }>; nowcoderSchedule?: NowcoderScheduleConfig } {
    return {
      plans: COLLECTION_PLAN_IDS.map(id => {
        const latest = this.dependencies.store.latest(id, 1)[0];
        const due = planDueState(id, this.now(), this.lastScheduledStartedAt(id));
        return {
          id,
          due: due.due && (id !== 'nowcoder-agent-market' || (this.dependencies.nowcoderSchedule?.settings().enabled !== false && this.dependencies.canCollectNowcoder?.() !== false)),
          pending: latest?.status === 'running' && !this.canExecute(id),
          nextRunAt: due.nextRunAt,
          ...(latest ? { latest } : {}),
        };
      }),
      ...(this.dependencies.nowcoderSchedule ? { nowcoderSchedule: this.dependencies.nowcoderSchedule.settings() } : {}),
    };
  }

  batches(limit = 20, planId?: CollectionPlanId): CollectionBatch[] {
    return this.dependencies.store.latest(planId, limit);
  }

  async run(
    planId: CollectionPlanId,
    options: {
      force?: boolean;
      trigger?: CollectionPlanTrigger;
      nowcoderReviewOnly?: true;
      nowcoderCompanies?: CollectionBatch['nowcoderCompanies'];
      zsxqMode?: ZsxqCollectionMode;
      zsxqDateRange?: ZsxqDateRange;
    } = {},
  ): Promise<CollectionBatch> {
    if (planId === 'nowcoder-agent-market' && this.dependencies.canCollectNowcoder?.() === false) throw new Error('FE_JOURNEY_INDEX_UNAVAILABLE');
    if ((options.nowcoderReviewOnly || options.nowcoderCompanies) && planId !== 'nowcoder-agent-market') throw new Error('待审核模式只适用于牛客面经计划');
    if (options.nowcoderCompanies && (!options.nowcoderReviewOnly || new Set(options.nowcoderCompanies).size !== options.nowcoderCompanies.length)) throw new Error('公司筛选需要待审核模式且不能重复');
    if (options.zsxqDateRange) {
      const range = zsxqDateRangeSchema.parse(options.zsxqDateRange);
      if (planId !== 'zsxq-chen-teacher' || options.zsxqMode === 'owner-history') {
        throw new Error('日期补采只适用于知识星球逐日模式');
      }
      if (range.until > shanghaiDay(this.now())) throw new Error('日期补采不能包含未来日期');
    }
    const running = this.dependencies.store.active(planId)[0];
    if (running && !options.force) {
      if (Boolean(running.nowcoderReviewOnly) !== Boolean(options.nowcoderReviewOnly)) throw new Error('牛客已有不同交付模式的批次，请等待结束');
      if (JSON.stringify(running.zsxqDateRange) !== JSON.stringify(options.zsxqDateRange)) {
        throw new Error('知识星球已有不同日期范围的任务运行中，请等待该批次结束');
      }
      if (this.dependencies.extensionConnected()) {
        if (
          running.planId === 'zsxq-chen-teacher'
          && running.preparationStatus === 'completed'
        ) {
          await this.reconcileZsxqBatch(running.id);
        } else await this.execute(running);
      }
      return this.dependencies.store.get(running.id) ?? running;
    }
    const batch = await this.dependencies.store.start(
      planId,
      {
        trigger: options.trigger ?? 'manual',
        ...(options.nowcoderReviewOnly ? { nowcoderReviewOnly: true as const } : {}),
        ...(options.nowcoderCompanies ? { nowcoderCompanies: options.nowcoderCompanies } : {}),
        ...(options.force === undefined ? {} : { force: options.force }),
        ...(options.zsxqDateRange ? { zsxqDateRange: options.zsxqDateRange } : {}),
        ...(planId === 'zsxq-chen-teacher'
          ? { zsxqMode: options.zsxqMode ?? 'daily-ledger' }
          : {}),
      },
    );
    if (this.dependencies.extensionConnected()) await this.execute(batch);
    return this.dependencies.store.get(batch.id) ?? batch;
  }

  async runDuePlans(): Promise<void> {
    for (const planId of COLLECTION_PLAN_IDS) {
      if (planId === 'nowcoder-agent-market' && this.dependencies.canCollectNowcoder?.() === false) continue;
      const schedule = planId === 'nowcoder-agent-market' ? this.dependencies.nowcoderSchedule?.settings() : undefined;
      if (schedule && (!schedule.enabled || !this.dependencies.extensionConnected())) continue;
      if (planDueState(planId, this.now(), this.lastScheduledStartedAt(planId)).due) {
        await this.run(planId, { trigger: 'scheduled', ...(schedule ? { nowcoderReviewOnly: true as const, nowcoderCompanies: schedule.companies } : {}) });
      }
    }
  }

  async onExtensionConnected(options: { runDue?: boolean; runtimeId?: string } = {}): Promise<void> {
    if (
      options.runtimeId !== undefined
      && this.extensionRuntimeId !== undefined
      && options.runtimeId !== this.extensionRuntimeId
    ) {
      // 新 Service Worker 不可能继续旧 worker 内存里的采集协程；释放门禁，让持久化
      // 游标按相同批次的新 attempt 恢复。普通网络重连的 runtimeId 相同，不会换代。
      for (const [batchId, live] of this.liveZsxqAttempts) {
        if (live.runtimeId !== options.runtimeId) this.liveZsxqAttempts.delete(batchId);
      }
    }
    if (options.runtimeId !== undefined) this.extensionRuntimeId = options.runtimeId;
    const recent = this.dependencies.store.latest(undefined, 100);
    const persistedBatches = recent.concat(
      this.dependencies.store.active().filter(batch => !recent.some(item => item.id === batch.id)),
    );
    for (const persisted of persistedBatches) {
      if (persisted.planId === 'nowcoder-agent-market' && this.dependencies.canCollectNowcoder?.() === false) continue;
      if (
        persisted.planId === 'nowcoder-agent-market'
        && persisted.status !== 'running'
        && persisted.selectionStatus === 'completed'
      ) {
        const durableStopSignal = findDurableNowcoderStopSignal(
          this.dependencies.jobs.list(),
          persisted.id,
        );
        try {
          if (durableStopSignal) {
            await this.dependencies.replayDurableJobTerminal?.(durableStopSignal);
          }
        } finally {
          await this.cleanStoppedNowcoderChildren(persisted);
        }
        continue;
      }
      const batch = persisted.planId === 'nowcoder-agent-market' && persisted.selectionStatus !== 'completed'
        ? await this.dependencies.store.attachRecoveredJobs(
            persisted.id,
            this.dependencies.jobs.list()
              .filter(job => job.batchId === persisted.id)
              .map(job => job.id),
          )
        : persisted;
      const jobs = this.dependencies.jobs.list();
      const attached = jobs.filter(job => job.batchId === batch.id);
      if (batch.planId === 'nowcoder-agent-market' && batch.status === 'running') {
        // A process can exit after the child terminal is durable but before onJobTerminal persists
        // the parent stop. Repair that crash gap before reconnect dispatch sees any queued sibling.
        const durableStopSignal = findDurableNowcoderStopSignal(attached, batch.id);
        if (durableStopSignal) {
          try {
            await this.dependencies.replayDurableJobTerminal?.(durableStopSignal);
          } finally {
            await this.onJobTerminal(durableStopSignal);
          }
          continue;
        }
      }
      if (
        batch.planId === 'nowcoder-agent-market' &&
        batch.status !== 'running' &&
        batch.selectionStatus === 'pending'
      ) {
        await this.advanceNowcoderBatch(batch);
        continue;
      }
      if (batch.status !== 'running') continue;
      if (batch.planId === 'zsxq-chen-teacher') {
        // 旧运行中批次没有 preparationStatus，也按未完成处理。即使已经创建了
        // 部分子任务，也必须重跑发现/staging；任务 ID 稳定，重放是幂等的。
        if (batch.preparationStatus !== 'completed') await this.execute(batch);
        else await this.reconcileZsxqBatch(batch.id);
        continue;
      }
      if (
        batch.planId === 'nowcoder-agent-market' &&
        batch.selectionStatus === 'pending' &&
        attached.length === 0
      ) {
        const reconciled = await this.dependencies.store.reconcile(batch.id, jobs);
        await this.advanceNowcoderBatch(reconciled);
        continue;
      }
      // Bridge 已在 extension.hello 前把 dispatched/collecting 恢复为 queued 并重派。
      // 这里若再次执行发现，会覆盖原批次 discovered/coverage，甚至重复分发同一批子任务。
      if (attached.length > 0) {
        const reconciled = await this.dependencies.store.reconcile(batch.id, jobs);
        if (
          reconciled.planId === 'nowcoder-agent-market' &&
          reconciled.selectionStatus === 'pending' &&
          this.nowcoderRoundTerminal(reconciled.id)
        ) await this.advanceNowcoderBatch(reconciled);
      } else await this.execute(batch);
    }
    if (options.runDue) await this.runDuePlans();
  }

  async assertJobAttempt(
    batchId: string,
    planId: CollectionPlanId,
    attempt?: CollectionPlanAttempt,
  ): Promise<void> {
    if (planId !== 'zsxq-chen-teacher') return;
    if (!attempt) throw new Error('知识星球采集任务缺少尝试令牌');
    await this.dependencies.store.assertPreparationAttempt(batchId, attempt);
  }

  isCurrentJobAttempt(job: Pick<JobRecord, 'batchId' | 'planId' | 'planAttempt'>): boolean {
    if (!job.batchId || job.planId !== 'zsxq-chen-teacher' || !job.planAttempt) return false;
    const batch = this.dependencies.store.get(job.batchId);
    return batch?.status === 'running' && batch.preparationAttempt === job.planAttempt;
  }

  /** Fixed Nowcoder children are valid only while their owning batch is still running. */
  acceptsFixedNowcoderJob(job: Pick<JobRecord, 'batchId' | 'planId'>): boolean {
    if (job.planId !== 'nowcoder-agent-market' || !job.batchId) return true;
    return !this.stoppingNowcoderBatches.has(job.batchId)
      && this.hasDurableFixedNowcoderParent(job.batchId);
  }

  /**
   * Runs a fixed child sink and its durable saved transition under the same batch lock as stop.
   * The caller publishes terminal notices only after this returns, avoiding plan recursion in lock.
   */
  async persistFixedNowcoderChild<T, R>(
    job: JobRecord,
    persist: () => Promise<T>,
    commit: (value: T) => Promise<R>,
  ): Promise<R | undefined> {
    if (!job.batchId || job.planId !== 'nowcoder-agent-market' || job.directedRunId) {
      return await commit(await persist());
    }
    return await this.withFixedNowcoderBatchLock(job.batchId, async () => {
      const current = this.dependencies.jobs.get(job.id);
      if (
        !current
        || current.status === 'saved'
        || current.status === 'failed'
        || current.status === 'needs_attention'
      ) return undefined;
      if (!this.acceptsFixedNowcoderJob(job)) return undefined;
      const value = await persist();
      // A stop that arrives after this lock was acquired linearizes after this commit. It blocks
      // new work immediately via stoppingNowcoderBatches, but cannot split sink from saved.
      if (!this.hasDurableFixedNowcoderParent(job.batchId!)) return undefined;
      return await commit(value);
    });
  }

  /**
   * Serializes a fixed child terminal against its sink+saved commit.  Plan advancement stays
   * outside this lock: callers publish/notify only after receiving this durable outcome.
   */
  async terminalizeFixedNowcoderChild(
    job: JobRecord,
    status: 'failed' | 'needs_attention',
    patch: { errorCode: string; errorMessage: string },
  ): Promise<{ job?: JobRecord; transitioned: boolean }> {
    if (!job.batchId || job.planId !== 'nowcoder-agent-market' || job.directedRunId) {
      return { job: await this.dependencies.jobs.transition(job.id, status, patch), transitioned: true };
    }
    return await this.withFixedNowcoderBatchLock(job.batchId, async () => {
      const current = this.dependencies.jobs.get(job.id);
      if (!current) return { transitioned: false };
      if (
        current.status === 'saved'
        || current.status === 'failed'
        || current.status === 'needs_attention'
      ) return { job: current, transitioned: false };
      return {
        job: await this.dependencies.jobs.transition(current.id, status, patch),
        transitioned: true,
      };
    });
  }

  async onJobCreated(job: JobRecord): Promise<void> {
    if (!job.batchId || !job.planId) return;
    await this.dependencies.store.attachJob(job.batchId, job.id, job.planAttempt);
  }

  async onExtensionPlanResult(result: ExtensionPlanResult): Promise<CollectionBatch> {
    const persisted = this.dependencies.store.get(result.batchId);
    if (!persisted) throw new Error(`采集批次不存在：${result.batchId}`);
    if (persisted.status !== 'running' || persisted.planId !== 'zsxq-chen-teacher') return persisted;
    // 账本与批次必须共用同一道 attempt fence。迟到页不能先碰账本、再由批次层忽略。
    if (persisted.preparationAttempt !== result.attempt) return persisted;
    if (result.error) {
      const terminal = await this.dependencies.store.finishPreparationWithError(
        result.batchId,
        result.attempt,
        result.error,
        result.needsAttention === true,
      );
      this.releaseLiveZsxqAttempt(result.batchId, result.attempt);
      if (terminal.status === 'running') return terminal;
      const finalized = await this.finalizeZsxqLedger(terminal);
      const reported = await this.persistTerminalBenchmark(finalized);
      this.clearBatchRuntime(result.batchId);
      return reported;
    }
    if (result.checkpoint && result.ownerAudit) {
      await this.dependencies.zsxqLedger?.recordPage(
        result.batchId,
        result.attempt,
        result.checkpoint,
        result.dayDrafts ?? [],
        result.ownerAudit,
      );
    }
    // 重连可能让旧一轮和新一轮 staging 短暂并行；迟到的 prepared:false
    // 既不能回退完成态，也不能覆盖已完成轮次的发现/拒绝统计。
    if (persisted.preparationStatus === 'completed' && result.prepared !== true) {
      return this.reconcileZsxqBatch(result.batchId);
    }
    const prepared = await this.dependencies.store.recordPreparationResult(
      result.batchId,
      result.attempt,
      {
        discovered: result.discovered,
        prepared: result.prepared === true,
        ...(result.coverage ? { coverage: result.coverage } : {}),
        ...(result.rejections ? { rejections: result.rejections } : {}),
        ...(result.rejectionDetails ? { rejectionDetails: result.rejectionDetails } : {}),
        ...(result.ownerAudit ? { ownerAudit: result.ownerAudit } : {}),
      },
    );
    if (result.prepared === true) {
      this.releaseLiveZsxqAttempt(result.batchId, result.attempt);
    }
    // 成功结果必须显式证明 staging 已完成；省略 prepared 的旧消息只能保持运行，
    // 由能力门禁/下一次重连重新采集，不能把半批任务结算成成功。
    if (prepared.preparationStatus !== 'completed') return prepared;
    return this.reconcileZsxqBatch(result.batchId);
  }

  /**
   * `saved` 只证明本机 sink 已落盘；固定计划的交付确认必须另行持久化。
   * deliveryIds 是跨进程幂等事实，内存 Set 只负责抑制同一进程里的重复回调。
   */
  private async syncSavedPlanJob(job: JobRecord): Promise<void> {
    if (!job.batchId || !job.planId || job.planId === 'nowcoder-agent-market' || job.status !== 'saved') return;
    const batch = this.dependencies.store.get(job.batchId);
    if (!batch || batch.status !== 'running') return;
    const contentId = stableContentId(job.url);
    if (batch.deliveryIds.includes(contentId)) {
      this.syncedJobs.add(job.id);
      return;
    }
    if (this.syncedJobs.has(job.id)) return;
    this.syncedJobs.add(job.id);
    try {
      if (!await this.dependencies.shouldAutoSync(job)) return;
      await this.dependencies.syncJob(job);
      await this.dependencies.store.markDelivered(job.batchId, contentId);
    } catch (error) {
      this.recordSyncError(job.batchId, error);
    }
  }

  /** 重连前先补齐当前 attempt 的所有 saved 交付，再做唯一一次终态结算。 */
  private async reconcileZsxqBatch(batchId: string): Promise<CollectionBatch> {
    const batch = this.dependencies.store.get(batchId);
    const jobs = this.dependencies.jobs.list();
    if (batch?.status === 'running') {
      for (const job of jobs) {
        if (
          job.batchId === batchId
          && job.planId === 'zsxq-chen-teacher'
          && job.planAttempt === batch.preparationAttempt
          && job.status === 'saved'
        ) await this.syncSavedPlanJob(job);
      }
    }
    let reconciled = await this.dependencies.store.reconcile(batchId, jobs);
    if (reconciled.status !== 'running') {
      await this.surfaceSyncErrors(batchId);
      reconciled = this.dependencies.store.get(batchId) ?? reconciled;
      reconciled = await this.finalizeZsxqLedger(reconciled);
      this.clearBatchRuntime(batchId);
    }
    return reconciled;
  }

  private async finalizeZsxqLedger(batch: CollectionBatch): Promise<CollectionBatch> {
    const ledger = this.dependencies.zsxqLedger;
    if (
      !ledger
      || batch.planId !== 'zsxq-chen-teacher'
      || batch.status === 'running'
      || !batch.preparationAttempt
    ) return batch;
    try {
      const audit = await ledger.finalize(batch.id, batch.preparationAttempt, {
        status: batch.status,
        ...(batch.error ? { errorCode: batch.error.slice(0, 100) } : {}),
      });
      if (!audit && batch.status === 'completed') {
        return this.dependencies.store.attention(
          batch.id,
          '知识星球逐日账本结算失败：扩展未提交只看星主审计事实',
        );
      }
      if (!audit) return batch;
      const audited = await this.dependencies.store.recordOwnerAudit(batch.id, audit);
      if (
        audit.failed > 0
        || audit.failedDays > 0
        || audit.safetyCapReached
        || (audited.zsxqMode === 'owner-history' && audit.exhausted !== true)
      ) {
        const ledgerError =
          `知识星球逐日账本未通过：failed=${audit.failed}，failedDays=${audit.failedDays}，`
          + `exhausted=${String(audit.exhausted)}，safetyCapReached=${String(audit.safetyCapReached)}`;
        return this.dependencies.store.attention(
          batch.id,
          batch.error ? `${batch.error}；${ledgerError}` : ledgerError,
        );
      }
      return audited;
    } catch (error) {
      const message = `知识星球逐日账本结算失败：${error instanceof Error ? error.message : String(error)}`;
      return this.dependencies.store.attention(batch.id, message);
    }
  }

  async onJobTerminal(job: JobRecord): Promise<void> {
    if (!job.batchId || !job.planId) return;
    if (job.planId === 'nowcoder-agent-market' && this.dependencies.canCollectNowcoder?.() === false) return;
    const currentBatch = this.dependencies.store.get(job.batchId);
    if (currentBatch?.status !== 'running') return;
    if (job.planId === 'zsxq-chen-teacher' && !this.isCurrentJobAttempt(job)) return;
    // A user-close/recovery-limit is a fail-closed control signal. Handle it before any
    // unrelated await (coverage/sync) so stopping intent is visible in this same turn.
    if (job.planId === 'nowcoder-agent-market' && job.errorCode === 'TAB_CLOSED_BY_USER') {
      await this.stopNowcoderBatch(currentBatch, job, {
        parentMessage: '用户关闭了牛客采集页面，已停止本次牛客运行',
        siblingCode: 'PLAN_STOPPED_BY_USER',
        siblingMessage: '用户关闭了牛客采集页面，所属计划已停止',
      });
      return;
    }
    if (job.planId === 'nowcoder-agent-market' && job.errorCode === 'RECOVERY_LIMIT_EXCEEDED') {
      await this.stopNowcoderBatch(currentBatch, job, {
        parentMessage: '牛客采集任务已用尽自动恢复次数，已停止本次牛客运行',
        siblingCode: 'PLAN_STOPPED_AFTER_RECOVERY_LIMIT',
        siblingMessage: '同批任务已用尽自动恢复次数，所属计划已停止',
      });
      return;
    }
    if (job.planId === 'nowcoder-agent-market' && NOWCODER_ACCESS_STOP_CODES.has(job.errorCode ?? '')) {
      await this.stopNowcoderBatch(currentBatch, job, {
        parentMessage: `牛客要求人工处理（${job.errorCode}），已停止本次运行`,
        siblingCode: 'PLAN_STOPPED_ACCESS_REQUIRED',
        siblingMessage: '同批任务遇到登录、验证码或限流，所属计划已停止',
      });
      return;
    }
    if (job.planId !== 'nowcoder-agent-market' && job.status === 'saved' && !this.coveredJobs.has(job.id)) {
      this.coveredJobs.add(job.id);
      const key = await this.dependencies.coverageKey?.(job);
      if (key) {
        const batch = this.dependencies.store.get(job.batchId);
        if (batch) {
          const coverage = { ...(batch.coverage ?? {}), [key]: (batch.coverage?.[key] ?? 0) + 1 };
          await this.dependencies.store.markDiscovery(batch.id, batch.discovered, coverage);
        }
      }
    }
    await this.syncSavedPlanJob(job);
    if (job.status !== 'saved' && job.status !== 'failed' && job.status !== 'needs_attention') return;
    if (job.planId === 'zsxq-chen-teacher') {
      await this.reconcileZsxqBatch(job.batchId);
      return;
    }
    const reconciled = await this.dependencies.store.reconcile(
      job.batchId,
      this.dependencies.jobs.list(),
    );
    if (job.planId !== 'nowcoder-agent-market') {
      if (reconciled.status !== 'running') {
        await this.surfaceSyncErrors(job.batchId);
        this.clearBatchRuntime(job.batchId);
      }
      return;
    }
    if (!this.nowcoderRoundTerminal(reconciled.id)) {
      await this.dispatchNextNowcoderJob(reconciled.id);
      return;
    }
    await this.advanceNowcoderBatch(reconciled);
  }

  private async stopNowcoderBatch(
    batch: CollectionBatch,
    job: JobRecord,
    stop: { parentMessage: string; siblingCode: string; siblingMessage: string },
  ): Promise<void> {
    // This assignment deliberately precedes the first await. It fail-closes new dispatch and
    // advance work while an already-acquired persistence lease linearizes before this stop.
    this.stoppingNowcoderBatches.add(batch.id);
    try {
      await this.withFixedNowcoderBatchLock(batch.id, async () => {
        // Persist the parent stop first. This is the durable dispatch/ingress fence: if the process
        // exits while terminalizing siblings below, a restart still cannot reopen any queued child.
        // A concurrent terminal can have won before this invocation got the batch lease. Preserve
        // that first durable reason; this late invocation still performs idempotent cleanup/recount.
        const durable = this.dependencies.store.get(batch.id);
        let terminal = durable?.planId === 'nowcoder-agent-market'
          && durable.status !== 'running'
          && durable.selectionStatus === 'completed'
          ? durable
          : await this.dependencies.store.stopNowcoder(batch.id, stop.parentMessage);
        await this.terminalizeQueuedNowcoderSiblings(batch.id, job.id, stop.siblingCode, stop.siblingMessage);
        terminal = terminal.nowcoderReviewOnly ? await this.freezeTerminalReview(terminal)
          : await this.dependencies.store.reconcileStoppedNowcoder(batch.id, this.dependencies.jobs.list());
        await this.persistTerminalBenchmark(terminal);
        this.clearBatchRuntime(batch.id);
      });
      this.stoppingNowcoderBatches.delete(batch.id);
    } catch (error) {
      // Keep the intent on failure: reopening a partially stopped fixed batch is unsafe.
      throw error;
    }
  }

  private hasDurableFixedNowcoderParent(batchId: string): boolean {
    const batch = this.dependencies.store.get(batchId);
    return batch?.planId === 'nowcoder-agent-market'
      && batch.status === 'running'
      && batch.selectionStatus !== 'completed';
  }

  private async withFixedNowcoderBatchLock<T>(
    batchId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.fixedNowcoderBatchTails.get(batchId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.catch(() => undefined).then(async () => await gate);
    this.fixedNowcoderBatchTails.set(batchId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.fixedNowcoderBatchTails.get(batchId) === tail) {
        this.fixedNowcoderBatchTails.delete(batchId);
      }
    }
  }

  private async cleanStoppedNowcoderChildren(batch: CollectionBatch): Promise<void> {
    await this.terminalizeQueuedNowcoderSiblings(
      batch.id,
      undefined,
      'PLAN_STOPPED_PARENT',
      '所属牛客固定计划已结束，任务已清理',
    );
    if (batch.nowcoderReviewOnly && (batch.reviewIds === undefined || batch.reviewIds.length !== batch.accepted)) {
      await this.withFixedNowcoderBatchLock(batch.id, async () => { await this.freezeTerminalReview(batch); });
    }
    // Parent counters are a frozen selection snapshot after terminalization. Only the active
    // stop path may recount under its batch lock; reconnect cleanup must not mix detail-job
    // counters back into an already-finalized selection.
    this.clearBatchRuntime(batch.id);
  }

  private async freezeTerminalReview(
    batch: CollectionBatch,
    prepared?: Awaited<ReturnType<CollectionPlanService['selectSaved']>>,
  ): Promise<CollectionBatch> {
    if (!batch.nowcoderReviewOnly) return batch;
    const jobs = this.dependencies.jobs.list();
    let selection: Awaited<ReturnType<CollectionPlanService['selectSaved']>>;
    try { selection = prepared ?? await this.selectSaved(batch, jobs.filter(job => job.batchId === batch.id)); }
    catch (error) {
      return await this.dependencies.store.recordTerminalReviewSelection(batch.id, [],
        Object.fromEntries(NOWCODER_COMPANIES.map(company => [company, 0])), batch.rejections ?? {}, jobs, 0,
        `已保存来源筛选失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return await this.dependencies.store.recordTerminalReviewSelection(batch.id,
      selection.selection.accepted.map(job => stableContentId(job.url)), selection.selection.coverage,
      selection.rejectionCounts, jobs, selection.contentRejectionFailures.length);
  }

  /** A queued snapshot can race a dispatcher; never let one loser abort sibling cleanup. */
  private async terminalizeQueuedNowcoderSiblings(
    batchId: string,
    excludedJobId: string | undefined,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    const queuedIds = this.dependencies.jobs.list('queued')
      .filter(job => (
        job.batchId === batchId
        && job.planId === 'nowcoder-agent-market'
        && job.id !== excludedJobId
      ))
      .map(job => job.id);
    for (const id of queuedIds) {
      try {
        await this.dependencies.jobs.transition(id, 'failed', { errorCode, errorMessage });
      } catch (error) {
        const current = this.dependencies.jobs.get(id);
        // Another path has already terminalized or claimed it. The durable parent fence makes a
        // claimed child harmless; continue cleaning the remaining snapshot instead of aborting.
        if (!current || current.status !== 'queued') continue;
        throw error;
      }
    }
  }

  private fixedNowcoderHardStopped(batchId: string): boolean {
    const current = this.dependencies.store.get(batchId);
    return current?.planId === 'nowcoder-agent-market'
      && current.status !== 'running'
      && current.selectionStatus === 'completed';
  }

  private async dispatchNextNowcoderJob(batchId: string): Promise<void> {
    const batch = this.dependencies.store.get(batchId);
    if (
      !batch
      || batch.planId !== 'nowcoder-agent-market'
      || batch.status !== 'running'
      || batch.selectionStatus === 'completed'
      || this.stoppingNowcoderBatches.has(batchId)
    ) return;
    // This is intentionally before selecting a queued child: a concurrent caller may already
    // have claimed the first sibling and not yet reached the extension send boundary.
    if (this.dependencies.jobs.list().some(job => (
      job.batchId === batchId
      && job.planId === 'nowcoder-agent-market'
      && (job.status === 'dispatched' || job.status === 'collecting')
    ))) return;
    const next = this.dependencies.jobs.list('queued')
      .find(job => job.batchId === batchId && job.planId === 'nowcoder-agent-market');
    if (!next) return;
    try {
      await this.dependencies.dispatch(next);
    } catch (error) {
      // Another dispatch path may have claimed this queued snapshot while this call awaited.
      // It is not a dispatch failure and must not overwrite the winner with failed.
      if (this.dependencies.jobs.get(next.id)?.status !== 'queued') return;
      const failed = await this.dependencies.jobs.transition(next.id, 'failed', {
        errorCode: 'DISPATCH_FAILED',
        errorMessage: error instanceof Error ? error.message : '任务分发失败',
      });
      await this.onJobTerminal(failed);
    }
  }

  /** 记录 Bridge 运行期防线拒绝的计划子任务，再按终态推进批次。 */
  async onJobRejected(job: JobRecord, reason: string): Promise<void> {
    if (job.batchId && job.planId) {
      if (job.planId === 'zsxq-chen-teacher' && !this.isCurrentJobAttempt(job)) return;
      await this.dependencies.store.recordRejection(job.batchId, { url: job.url, reason });
    }
    await this.onJobTerminal(job);
  }

  async advanceNowcoderBatch(batch: CollectionBatch): Promise<void> {
    if (this.dependencies.canCollectNowcoder?.() === false) return;
    if (
      batch.selectionStatus === 'completed'
      || this.stoppingNowcoderBatches.has(batch.id)
      || this.advancingBatches.has(batch.id)
    ) return;
    this.advancingBatches.add(batch.id);
    try {
      let current = await this.dependencies.store.attachRecoveredJobs(
        batch.id,
        this.dependencies.jobs.list().filter(job => job.batchId === batch.id).map(job => job.id),
      );
      if (this.fixedNowcoderHardStopped(current.id) || this.stoppingNowcoderBatches.has(current.id)) return;
      if (current.status !== 'running') {
        const resumed = await this.resumeNowcoderSelection(current);
        if (!resumed || resumed.status !== 'running') return;
        current = resumed;
      }
      while (current.selectionStatus !== 'completed') {
        if (this.fixedNowcoderHardStopped(current.id) || this.stoppingNowcoderBatches.has(current.id)) return;
        const jobs = this.dependencies.jobs.list();
        const attached = jobs.filter(job => job.batchId === current.id);
        let prepared: Awaited<ReturnType<CollectionPlanService['selectSaved']>>;
        try {
          prepared = await this.selectSaved(current, attached);
        } catch (error) {
          if (this.fixedNowcoderHardStopped(current.id) || this.stoppingNowcoderBatches.has(current.id)) return;
          const terminal = await this.dependencies.store.attention(
            current.id,
            `牛客真实性筛选失败：${error instanceof Error ? error.message : String(error)}`,
          );
          await this.persistTerminalBenchmark(terminal);
          this.clearBatchRuntime(current.id);
          return;
        }
        if (this.fixedNowcoderHardStopped(current.id) || this.stoppingNowcoderBatches.has(current.id)) return;

        const target = FE_JOURNEY_PRESET.nowcoder.planTargetAccepted;
        if (prepared.selection.accepted.length >= target) {
          await this.finalizeExactTen(current, prepared);
          return;
        }

        const attempted = attached.filter(job => job.errorCode !== 'SOURCE_ALREADY_COLLECTED');
        const wholeBatchLayoutOutage = attempted.length > 0 &&
          prepared.saved.length === 0 &&
          attempted.every(job =>
            job.status === 'failed' && NOWCODER_CONTENT_REJECTION_CODES.has(job.errorCode ?? ''));
        if (wholeBatchLayoutOutage) {
          const terminal = await this.dependencies.store.finalizeSelection(
            current.id,
            0,
            prepared.selection.coverage,
            prepared.rejectionCounts,
            undefined,
            0,
            [],
          );
          await this.persistTerminalBenchmark(terminal);
          this.clearBatchRuntime(current.id);
          return;
        }

        const budget = FE_JOURNEY_PRESET.nowcoder.planDetailBudget;
        if (attached.length >= budget) {
          await this.attentionWithoutDelivery(current, prepared, '已达到 24 条详情任务安全上限');
          return;
        }

        const roundSize = attached.length === 0
          ? FE_JOURNEY_PRESET.nowcoder.planInitialRoundSize
          : FE_JOURNEY_PRESET.nowcoder.planRefillRoundSize;
        let next: NowcoderDiscoveryCandidate[];
        try {
          next = await this.discoverRound(current, Math.min(roundSize, budget - attached.length));
        } catch (error) {
          if (this.fixedNowcoderHardStopped(current.id) || this.stoppingNowcoderBatches.has(current.id)) return;
          let terminal = await this.dependencies.store.fail(
            current.id,
            error instanceof Error ? error.message : '固定采集计划执行失败',
          );
          terminal = await this.freezeTerminalReview(terminal, prepared);
          await this.persistTerminalBenchmark(terminal);
          this.clearBatchRuntime(current.id);
          return;
        }
        if (this.fixedNowcoderHardStopped(current.id) || this.stoppingNowcoderBatches.has(current.id)) return;
        if (next.length === 0) {
          await this.attentionWithoutDelivery(current, prepared, '公开候选已耗尽');
          return;
        }

        const resumed = await this.resumeNowcoderCollection(current);
        if (!resumed || resumed.status !== 'running' || resumed.selectionStatus === 'completed') return;
        current = resumed;
        current = await this.createAttachAndDispatch(current, attached.length, next);
        if (!this.nowcoderRoundTerminal(current.id)) return;
      }
    } finally {
      this.advancingBatches.delete(batch.id);
    }
  }

  private async selectSaved(batch: CollectionBatch, attached: readonly JobRecord[]) {
    const saved = attached.filter(candidate => candidate.status === 'saved');
    const pooled = batch.nowcoderReviewOnly ? []
      : (await this.dependencies.pendingNowcoderJobs?.(batch.id) ?? []).filter(job => !job.nowcoderReviewOnly);
    const candidatesByContentId = new Map<string, JobRecord>();
    for (const candidate of [...saved, ...pooled]) {
      const contentId = stableContentId(candidate.url);
      if (!candidatesByContentId.has(contentId)) candidatesByContentId.set(contentId, candidate);
    }
    const selectionCandidates = [...candidatesByContentId.values()];
    // 搜索结果会混入求建议、招聘等非面经详情页。只在同批至少有一页成功抽取、
    // 足以证明采集器仍可用时，才把布局不支持降级为内容过滤；整批都失败仍保留故障信号。
    const contentRejectionFailures = saved.length === 0
      ? []
      : attached.filter(candidate =>
        candidate.status === 'failed' &&
        NOWCODER_CONTENT_REJECTION_CODES.has(candidate.errorCode ?? ''));
    const selection = selectionCandidates.length === 0
      ? {
          accepted: [],
          coverage: { bytedance: 0, tencent: 0, alibaba: 0, ant: 0, other: 0 },
          rejected: [],
        }
      : await this.dependencies.selectNowcoderJobs(selectionCandidates, batch.startedAt);
    const currentUrls = new Set(saved.map(job => job.url));
    const rejectionCounts: Record<string, number> = { ...(batch.rejections ?? {}) };
    for (const rejected of selection.rejected.filter(item => currentUrls.has(item.url))) {
      rejectionCounts[rejected.reason] = (rejectionCounts[rejected.reason] ?? 0) + 1;
    }
    const duplicates = attached.filter(job => job.status === 'failed' && job.errorCode === 'SOURCE_ALREADY_COLLECTED');
    if (duplicates.length > 0) rejectionCounts['来源已在本地或待审链中'] = duplicates.length;
    for (const rejected of contentRejectionFailures) {
      const reason = NOWCODER_CONTENT_REJECTION_CODES.get(rejected.errorCode ?? '')!;
      rejectionCounts[reason] = (rejectionCounts[reason] ?? 0) + 1;
    }
    return { saved, selection, rejectionCounts, contentRejectionFailures };
  }

  private async discoverRound(
    batch: CollectionBatch,
    limit: number,
  ): Promise<NowcoderDiscoveryCandidate[]> {
    const jobs = this.dependencies.jobs.list();
    const known = knownNowcoderPlanUrls(jobs, batch.id, this.now());
    const inventory = batch.nowcoderReviewOnly && this.dependencies.companyInventory
      ? await this.dependencies.companyInventory() : undefined;
    const order = inventory && this.dependencies.nowcoderSchedule
      ? await this.dependencies.nowcoderSchedule.prioritize(inventory, batch.nowcoderCompanies) : undefined;
    const discovered = await this.dependencies.discoverNowcoder(known, batch);
    const unique = [...new Map(discovered.map(candidate => [candidate.url, candidate])).values()]
      .filter(candidate => !known.has(candidate.url));
    if (inventory && order) return selectCompanyCandidates(unique, inventory, order, limit);
    return selectDiscoveryRound(batch.nowcoderCompanies ? unique.filter(candidate => batch.nowcoderCompanies!.includes(candidate.queryCompany)) : unique, batch.startedAt, limit);
  }

  private async createAttachAndDispatch(
    batch: CollectionBatch,
    attachedCount: number,
    candidates: readonly NowcoderDiscoveryCandidate[],
  ): Promise<CollectionBatch> {
    const active = this.dependencies.store.get(batch.id);
    if (!active || active.status !== 'running' || active.selectionStatus === 'completed') return active ?? batch;
    const staged: JobRecord[] = [];
    for (const candidate of candidates) {
      staged.push(await this.dependencies.jobs.create({
        id: `${batch.id}-${stableContentId(candidate.url)}`,
        url: candidate.url,
        requestedBy: 'codex',
        batchId: batch.id,
        planId: batch.planId,
        ...(batch.nowcoderReviewOnly ? { nowcoderReviewOnly: true as const } : {}),
      }));
    }
    const discovered = await this.dependencies.store.markDiscovery(
      batch.id,
      Math.max(batch.discovered, attachedCount + staged.length),
      batch.coverage ?? { bytedance: 0, tencent: 0, alibaba: 0, ant: 0, other: 0 },
      batch.rejections ?? {},
    );
    if (!discovered) {
      await this.failNowcoderOrphans(staged);
      return this.dependencies.store.get(batch.id) ?? batch;
    }
    const attached = await this.dependencies.store.attachRound(batch.id, staged.map(job => job.id));
    if (!attached) {
      await this.failNowcoderOrphans(staged);
      return this.dependencies.store.get(batch.id) ?? batch;
    }
    if (!await this.dependencies.store.markSelectionPending(batch.id)) {
      await this.cleanStoppedNowcoderChildren(this.dependencies.store.get(batch.id) ?? batch);
      return this.dependencies.store.get(batch.id) ?? batch;
    }
    await this.dispatchNextNowcoderJob(batch.id);
    return this.dependencies.store.reconcile(batch.id, this.dependencies.jobs.list());
  }

  private async failNowcoderOrphans(jobs: readonly JobRecord[]): Promise<void> {
    for (const orphan of jobs) {
      if (this.dependencies.jobs.get(orphan.id)?.status !== 'queued') continue;
      await this.dependencies.jobs.transition(orphan.id, 'failed', {
        errorCode: 'PLAN_STOPPED_PARENT',
        errorMessage: '所属牛客固定计划已结束，未归属任务已清理',
      });
    }
  }

  /** Keep store's explicit invalid-state throws, but treat a concurrent hard-stop as a fence. */
  private async resumeNowcoderSelection(batch: CollectionBatch): Promise<CollectionBatch | undefined> {
    const current = this.dependencies.store.get(batch.id);
    if (!current || current.selectionStatus === 'completed') return current;
    if (current.status === 'running') return current;
    try {
      return current.selectionStatus === 'pending'
        ? await this.dependencies.store.resumeSelection(current.id)
        : await this.dependencies.store.resumeCollection(current.id);
    } catch (error) {
      const after = this.dependencies.store.get(batch.id);
      if (!after || after.selectionStatus === 'completed') return after;
      throw error;
    }
  }

  private async resumeNowcoderCollection(batch: CollectionBatch): Promise<CollectionBatch | undefined> {
    const current = this.dependencies.store.get(batch.id);
    if (!current || current.selectionStatus === 'completed') return current;
    try {
      return await this.dependencies.store.resumeCollection(current.id);
    } catch (error) {
      const after = this.dependencies.store.get(batch.id);
      if (!after || after.selectionStatus === 'completed') return after;
      throw error;
    }
  }

  private async finalizeExactTen(
    batch: CollectionBatch,
    prepared: Awaited<ReturnType<CollectionPlanService['selectSaved']>>,
  ): Promise<void> {
    const accepted = prepared.selection.accepted.slice(
      0,
      FE_JOURNEY_PRESET.nowcoder.planTargetAccepted,
    );
    if (batch.nowcoderReviewOnly) {
      await this.dependencies.store.markDiscovery(batch.id, Math.max(batch.discovered, accepted.length),
        prepared.selection.coverage, prepared.rejectionCounts);
      if (this.fixedNowcoderHardStopped(batch.id) || this.stoppingNowcoderBatches.has(batch.id)) return;
      const terminal = await this.dependencies.store.finalizeSelection(batch.id, accepted.length,
        prepared.selection.coverage, prepared.rejectionCounts, undefined,
        prepared.contentRejectionFailures.length, [], accepted.map(job => stableContentId(job.url)));
      await this.persistTerminalBenchmark(terminal);
      this.clearBatchRuntime(batch.id);
      return;
    }
    const delivered = new Set(accepted.map(job => stableContentId(job.url)));
    if (this.dependencies.syncNowcoderJobs) {
      try {
        await this.dependencies.syncNowcoderJobs(accepted, batch.id);
      } catch (error) {
        this.recordSyncError(batch.id, error);
      }
    } else {
      for (const job of accepted) {
        try {
          await this.dependencies.syncJob(job, batch.id);
        } catch (error) {
          this.recordSyncError(batch.id, error);
        }
      }
    }
    if (this.fixedNowcoderHardStopped(batch.id) || this.stoppingNowcoderBatches.has(batch.id)) return;
    const syncErrors = this.batchSyncErrors.get(batch.id);
    if (syncErrors?.length || delivered.size !== accepted.length) {
      const message = syncErrors?.length
        ? `自动同步失败：${syncErrors.join('；')}`
        : `自动同步结果不足 ${accepted.length} 条`;
      const terminal = await this.dependencies.store.retrySelection(batch.id, message);
      await this.persistTerminalBenchmark(terminal);
      this.clearBatchRuntime(batch.id);
      return;
    }
    await this.dependencies.store.markDiscovery(
      batch.id,
      Math.max(batch.discovered, accepted.length),
      prepared.selection.coverage,
      prepared.rejectionCounts,
    );
    if (this.fixedNowcoderHardStopped(batch.id) || this.stoppingNowcoderBatches.has(batch.id)) return;
    const terminal = await this.dependencies.store.finalizeSelection(
      batch.id,
      accepted.length,
      prepared.selection.coverage,
      prepared.rejectionCounts,
      undefined,
      prepared.contentRejectionFailures.length,
      [...delivered],
    );
    await this.persistTerminalBenchmark(terminal);
    this.clearBatchRuntime(batch.id);
  }

  private async attentionWithoutDelivery(
    batch: CollectionBatch,
    prepared: Awaited<ReturnType<CollectionPlanService['selectSaved']>>,
    reason: string,
  ): Promise<void> {
    await this.dependencies.store.markDiscovery(
      batch.id,
      Math.max(batch.discovered, prepared.selection.accepted.length),
      prepared.selection.coverage,
      prepared.rejectionCounts,
    );
    if (this.fixedNowcoderHardStopped(batch.id) || this.stoppingNowcoderBatches.has(batch.id)) return;
    const terminal = await this.dependencies.store.finalizeSelection(
      batch.id,
      prepared.selection.accepted.length,
      prepared.selection.coverage,
      prepared.rejectionCounts,
      `牛客合格候选不足 10 条（${prepared.selection.accepted.length}/10）：${reason}`,
      prepared.contentRejectionFailures.length,
      [],
      batch.nowcoderReviewOnly ? prepared.selection.accepted.map(job => stableContentId(job.url)) : undefined,
    );
    await this.persistTerminalBenchmark(terminal);
    this.clearBatchRuntime(batch.id);
  }

  private nowcoderRoundTerminal(batchId: string): boolean {
    const attached = this.dependencies.jobs.list().filter(job => job.batchId === batchId);
    return attached.length > 0 && attached.every(job =>
      job.status === 'saved' || job.status === 'failed' || job.status === 'needs_attention');
  }

  private recordSyncError(batchId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const current = this.batchSyncErrors.get(batchId) ?? [];
    if (!current.includes(message)) current.push(message);
    this.batchSyncErrors.set(batchId, current);
  }

  private async surfaceSyncErrors(batchId: string): Promise<void> {
    const errors = this.batchSyncErrors.get(batchId);
    if (!errors || errors.length === 0) return;
    await this.dependencies.store.attention(batchId, `自动同步失败：${errors.join('；')}`);
  }

  private async persistTerminalBenchmark(batch: CollectionBatch): Promise<CollectionBatch> {
    if (
      batch.planId !== 'nowcoder-agent-market' ||
      batch.status === 'running' ||
      !this.dependencies.writeBenchmark
    ) return batch;
    const allJobs = this.dependencies.jobs.list();
    const jobs = allJobs.filter(job => job.batchId === batch.id);
    const delivered = new Set(batch.deliveryIds);
    const contributorByContentId = new Map<string, JobRecord>();
    for (const job of allJobs) {
      const contentId = stableContentId(job.url);
      if (!delivered.has(contentId) || job.status !== 'saved') continue;
      const existing = contributorByContentId.get(contentId);
      if (
        !existing
        || job.batchId === batch.id
        || (existing.batchId !== batch.id && job.updatedAt > existing.updatedAt)
      ) contributorByContentId.set(contentId, job);
    }
    for (const contributor of contributorByContentId.values()) {
      if (!jobs.some(job => job.id === contributor.id)) jobs.push(contributor);
    }
    try {
      await this.dependencies.writeBenchmark(batch, jobs);
      return batch;
    } catch {
      return this.dependencies.store.attention(
        batch.id,
        benchmarkFailureError(batch.error),
      );
    }
  }

  private clearBatchRuntime(batchId: string): void {
    for (const job of this.dependencies.jobs.list()) {
      if (job.batchId !== batchId) continue;
      this.syncedJobs.delete(job.id);
      this.coveredJobs.delete(job.id);
    }
    this.batchSyncErrors.delete(batchId);
    this.liveZsxqAttempts.delete(batchId);
  }

  private releaseLiveZsxqAttempt(batchId: string, attempt: CollectionPlanAttempt): void {
    if (this.liveZsxqAttempts.get(batchId)?.attempt === attempt) {
      this.liveZsxqAttempts.delete(batchId);
    }
  }

  private async execute(batch: CollectionBatch): Promise<void> {
    if (
      batch.planId === 'zsxq-chen-teacher'
      && this.liveZsxqAttempts.has(batch.id)
    ) return;
    if (this.executing.has(batch.id) || !this.canExecute(batch.planId)) return;
    this.executing.add(batch.id);
    let zsxqAttempt: CollectionPlanAttempt | undefined;
    try {
      if (batch.planId === 'zsxq-chen-teacher') {
        const preparing = await this.dependencies.store.beginPreparation(batch.id);
        zsxqAttempt = preparing.preparationAttempt;
        if (!zsxqAttempt) throw new Error('知识星球采集尝试未生成');
        this.liveZsxqAttempts.set(batch.id, {
          attempt: zsxqAttempt,
          ...(this.extensionRuntimeId ? { runtimeId: this.extensionRuntimeId } : {}),
        });
        const mode = preparing.zsxqMode ?? 'daily-ledger';
        const ledgerRequest = this.dependencies.zsxqLedger?.requestFor(mode)
          ?? { targetDays: [] as string[] };
        await this.dependencies.zsxqLedger?.beginAttempt(
          batch.id,
          zsxqAttempt,
          mode,
          ledgerRequest.targetDays,
        );
        const dispatched = await this.dependencies.collectZsxq(
          batch.id,
          batch.planId,
          zsxqAttempt,
          batch.force === true,
          mode,
          ledgerRequest.targetDays,
          ledgerRequest.resumeCursor,
          preparing.zsxqDateRange,
        );
        if (dispatched !== true) throw new Error('知识星球采集命令未派发');
        return;
      }
      await this.advanceNowcoderBatch(batch);
    } catch (error) {
      const message = error instanceof Error ? error.message : '固定采集计划执行失败';
      const terminal = zsxqAttempt
        ? await this.dependencies.store.finishPreparationWithError(
            batch.id,
            zsxqAttempt,
            message,
            false,
          )
        : await this.dependencies.store.fail(batch.id, message);
      const finalized = zsxqAttempt ? await this.finalizeZsxqLedger(terminal) : terminal;
      const reported = await this.persistTerminalBenchmark(finalized);
      if (zsxqAttempt) this.releaseLiveZsxqAttempt(batch.id, zsxqAttempt);
      if (zsxqAttempt && reported.status !== 'running') {
        this.dependencies.onZsxqAttemptTerminal?.(reported);
      }
    } finally {
      this.executing.delete(batch.id);
    }
  }

  private canExecute(planId: CollectionPlanId): boolean {
    if (!this.dependencies.extensionConnected()) return false;
    if (planId === 'nowcoder-agent-market' && this.dependencies.canCollectNowcoder?.() === false) return false;
    return planId !== 'zsxq-chen-teacher' || (
      this.dependencies.canCollectZsxq?.() !== false
      && this.dependencies.canStartZsxqAttempt?.() !== false
    );
  }
}
