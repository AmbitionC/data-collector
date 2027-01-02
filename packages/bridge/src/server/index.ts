import { knownNowcoderSources } from '../nowcoderDirected/knownSources.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { WebSocket, type RawData } from 'ws';
import {
  APP_VERSION,
  NOWCODER_HOT_MATERIAL_CAPABILITY,
  NOWCODER_OPERATIONS_CAPABILITY,
  NOWCODER_BROWSER_OPERATIONS_CAPABILITY,
  NOWCODER_ARTICLE_CAPABILITY,
  INVEST_OUTREACH_CAPABILITY,
  COLLECTOR_CHANNEL_CLAIM_CAPABILITY,
  articleImportSchema,
  browserFamilySchema,
  nowcoderAccountIdSchema,
  operationAddSchema,
  operationUpdateSchema,
  EXTENSION_REPLACED_CLOSE_CODE,
  EXTENSION_REPLACED_CLOSE_REASON,
  TRUSTED_EXTENSION_ID,
  ZSXQ_COMPLETE_CONTENT_CAPABILITY,
  bridgeAuthorizedPayloadSchema,
  COLLECTION_PLAN_IDS,
  NOWCODER_SCHEDULE_COMPANIES,
  nowcoderScheduleConfigSchema,
  collectionPlanAttemptSchema,
  descriptorForHost,
  extensionHelloPayloadSchema,
  extensionPlanResultPayloadSchema,
  planStartedPayloadSchema,
  zsxqDateRangeSchema,
  jobResultPayloadSchema,
  nowcoderDirectedCancelRequestSchema,
  nowcoderDirectedCancelResponseSchema,
  nowcoderDirectedRetryRequestSchema,
  nowcoderDirectedRetryResponseSchema,
  nowcoderDirectedStartRequestSchema,
  nowcoderDirectedStartResponseSchema,
  nowcoderSearchPreviewRequestSchema,
  nowcoderSearchPreviewResponseSchema,
  wsEnvelopeSchema,
  stableContentId,
  type CollectedDocument,
  type CollectionPlanAttempt,
  type JobRecord,
  type WsEnvelope,
} from '@data-collector/shared';
import { AccessTokenManager } from '../auth.js';
import { loadConfig, type ConfigOverrides } from '../config.js';
import { NowcoderScheduleStore } from '../plans/nowcoderSchedule.js';
import { commentChannel, readCommentRoute, verifyCommentOwner } from '../operations/commentRoute.js';
import { createNowcoderPublishingStores } from '../operations/publishingStores.js';
import { getNowcoderRecoveryAdvice, getRecoveryFailureAdvice, recoveryAttemptSchema } from '../operations/recovery.js';
import { NowcoderOperationsTransport } from '../operations/transport.js';
import { NowcoderOperationsWorkflow, workflowRequestSchema } from '../operations/workflow.js';
import { NowcoderOperationsActivity } from '../operations/activity.js';
import { NowcoderArticlesActivity } from '../articles/activity.js';
import { ArticleTransport } from '../articles/transport.js';
import { readCompanyInventory } from '../plans/nowcoderInventory.js';
import { NowcoderCollectionStopError, NowcoderRequestPacer, detectNowcoderResponseStop, type NowcoderCollectionStopCode } from '../plans/nowcoderPacing.js';
import { JobStore } from '../jobs/store.js';
import type { ResolveAddresses } from '../library/assets.js';
import { loadSinksConfig, SinkRouter, type SinkResult } from '../sinks/index.js';
import { attachExtensionWebSocket } from './websocket.js';
import { bearerToken, HttpError, isLoopback, readJson, sendJson } from './http.js';
import { existsSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearLibrary,
  deleteEntries,
  listLibrary,
  loadZsxqLibraryIndex,
  markPushedEntries,
  pendingIds,
  readEntry,
  syncEntries,
} from '../library/index.js';
import { PendingPushWatchdog } from '../sinks/pendingPushWatchdog.js';
import {
  buildStampCommit,
  shouldDeferArtifactUpdate,
  updateWorkspace,
  type UpdateOutcome,
} from '../autoUpdate.js';
import { runGit, runTool, terminateActiveToolProcesses } from '../git.js';
import { OutreachTransport } from '../outreach/transport.js';
import { InvestOutreachService } from '../outreach/service.js';
import { homedir } from 'node:os';
import {
  FeJourneyCollector,
  FeJourneyCandidateIndex,
  type CandidateIndexOpenOptions,
  discoverGithubProjects,
  discoverNowcoderPlanCandidates,
  discoverNowcoderUrls,
  saveCollectedDocument,
  type FeJourneyRunOptions,
  type FeJourneyRunReport,
} from '../feJourney/index.js';
import {
  CollectionPlanService,
  CollectionPlanStore,
  PlanStartAcks,
  ZsxqDayLedgerStore,
  filterProcessedNowcoderDocuments,
  loadProcessedNowcoderHistory,
  pendingNowcoderPlanJobs,
  selectNowcoderPlanCandidates,
  type ExtensionPlanResult,
  planStartAckKey,
} from '../plans/index.js';
import { writePlanBenchmark } from '../plans/benchmark.js';
import {
  NowcoderDirectedBoundaryError,
  NowcoderDirectedService,
} from '../nowcoderDirected/service.js';
import { NowcoderDirectedStore } from '../nowcoderDirected/store.js';
import { NowcoderDirectedPublisher } from '../nowcoderDirected/publisher.js';
import {
  NowcoderDirectedSearchError,
  NowcoderDirectedSessionController,
} from '../nowcoderDirected/sessionController.js';
import { projectOrganized } from '../library/storedDocument.js';
import { NowcoderDirectedSelectionCoordinator } from '../nowcoderDirected/selection.js';
import {
  ArtifactReaderCoordinator,
  type ArtifactReaderCoordinatorLike,
  type ArtifactReaderHandle,
  type ArtifactUpdateIntent,
} from '../artifactReaderCoordinator.js';
import {
  acquireArtifactLease,
} from '../../../../scripts/artifact-lease.mjs';

/** 删除请求：要么给明确的 id 列表，要么显式 all:true —— 不接受隐式全删。 */
const deleteLibrarySchema = z.object({
  ids: z.array(z.string().min(1).max(200)).max(2_000).optional(),
  all: z.boolean().optional(),
});

const ZSXQ_COMPLETE_CONTENT_MINIMUM_EXTENSION_VERSION = '0.4.29';

function versionAtLeast(actual: string | undefined, minimum: string): boolean {
  if (!actual) return false;
  const parse = (value: string): number[] =>
    value.split('.').slice(0, 3).map(part => Number.parseInt(part, 10));
  const left = parse(actual);
  const right = parse(minimum);
  if (left.length !== 3 || right.length !== 3 || [...left, ...right].some(Number.isNaN)) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! > right[index]!;
  }
  return true;
}


const createJobSchema = z.object({
  id: z.string().min(1).max(100).optional(),
  url: z.string().url().max(4096),
  requestedBy: z.enum(['codex', 'cli', 'extension']).default('cli'),
  materialKind: z.literal('nowcoder-hot').optional(),
  /** 用户为本次采集显式选择的落地去向（sink id）；缺省按来源默认路由。 */
  sinks: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  batchId: z.string().trim().min(1).max(200).optional(),
  planId: z.enum(COLLECTION_PLAN_IDS).optional(),
  attempt: collectionPlanAttemptSchema.optional(),
}).superRefine((input, context) => {
  if (input.materialKind && (input.requestedBy !== 'extension' || input.planId || input.batchId)) {
    context.addIssue({ code: 'custom', path: ['materialKind'], message: '热帖素材只支持扩展手动保存' });
  }
  if (Boolean(input.batchId) !== Boolean(input.planId)) {
    context.addIssue({ code: 'custom', path: ['batchId'], message: 'batchId 与 planId 必须同时提供' });
  }
  if (input.planId === 'zsxq-chen-teacher' && !input.attempt) {
    context.addIssue({ code: 'custom', path: ['attempt'], message: '知识星球计划子任务必须绑定尝试令牌' });
  }
  if (input.attempt && input.planId !== 'zsxq-chen-teacher') {
    context.addIssue({ code: 'custom', path: ['attempt'], message: '只有知识星球计划支持尝试令牌' });
  }
});
const progressSchema = z.object({ stage: z.enum(['collecting']) });
// While cancelling, a terminal result proves remote cleanup; its document is never ingested.
// Old workers can replay a closed result whose content fails the normal collection schema.
const cancelledResultSchema = z.object({ document: z.record(z.string(), z.unknown()) });
const SERVER_CLOSE_FAILED_MESSAGE = '本机服务未能安全关闭';
const errorSchema = z.object({
  code: z.string().min(1).max(100),
  message: z.string().min(1).max(1000),
  needsAttention: z.boolean().optional(),
});
const revealSchema = z.object({ path: z.string().trim().min(1).max(4096) });
const syncLibrarySchema = z.object({
  ids: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  /** 同步全部未同步的条目；必须显式请求，绝不把「没传 ids」理解成「同步全部」。 */
  pending: z.boolean().optional(),
});
const runFeJourneySchema = z.object({
  force: z.boolean().default(false),
  nowcoder: z.boolean().default(true),
  github: z.boolean().default(true),
}).strict();

const DIRECTED_ROUTE_ERRORS: Record<string, {
  status: number;
  code: string;
  message: string;
}> = {
  '搜索会话已过期': {
    status: 410,
    code: 'NOWCODER_SESSION_EXPIRED',
    message: '牛客搜索会话已过期',
  },
  '所选候选不属于搜索会话': {
    status: 409,
    code: 'NOWCODER_CANDIDATE_NOT_OWNED',
    message: '所选候选不属于该牛客搜索会话',
  },
  '显式排除后候选不足目标': { status: 409, code: 'NOWCODER_EXCLUSION_TARGET_UNAVAILABLE', message: '显式排除后候选不足原目标' },
  '幂等键已用于不同请求': {
    status: 409,
    code: 'NOWCODER_IDEMPOTENCY_CONFLICT',
    message: '牛客定向幂等键已用于不同请求',
  },
  '重试必须使用新的幂等键': {
    status: 409,
    code: 'NOWCODER_IDEMPOTENCY_CONFLICT',
    message: '牛客定向重试必须使用新的幂等键',
  },
  '已有活跃定向运行': {
    status: 409,
    code: 'NOWCODER_ACTIVE_RUN_CONFLICT',
    message: '已有活跃的牛客定向运行',
  },
  '定向运行尝试已过期': {
    status: 409,
    code: 'NOWCODER_ATTEMPT_STALE',
    message: '牛客定向运行尝试已过期',
  },
  '定向运行已越过取消截止点': {
    status: 409,
    code: 'NOWCODER_PUBLISHING_CANCEL_CONFLICT',
    message: '牛客定向运行已越过取消截止点',
  },
};

function directedRouteError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof z.ZodError) {
    return new HttpError(400, 'INVALID_REQUEST', '牛客定向请求参数无效');
  }
  if (error instanceof NowcoderDirectedSearchError) {
    return new HttpError(503, error.code, error.message);
  }
  if (error instanceof NowcoderDirectedBoundaryError) {
    return new HttpError(error.status, error.code, error.message);
  }
  const known = error instanceof Error ? DIRECTED_ROUTE_ERRORS[error.message] : undefined;
  if (known) return new HttpError(known.status, known.code, known.message);
  return new HttpError(
    503,
    'NOWCODER_DIRECTED_UNAVAILABLE',
    '牛客定向服务暂时不可用',
  );
}

async function directedRoute<T>(operation: () => Promise<T> | T): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw directedRouteError(error);
  }
}

function directedRouteId(raw: string): string {
  try {
    const id = decodeURIComponent(raw).trim();
    if (id.length === 0) throw new Error('empty');
    return id;
  } catch {
    throw new HttpError(400, 'INVALID_REQUEST', '牛客定向资源 ID 无效');
  }
}

/** macOS 系统通知（其他平台只写日志）。通知失败绝不影响服务。 */
function macSystemNotify(title: string, message: string): Promise<void> {
  console.warn(`[notify] ${title}：${message}`);
  if (process.platform !== 'darwin') return Promise.resolve();
  return new Promise<void>(resolveNotify => {
    const child = spawn(
      '/usr/bin/osascript',
      ['-e', `display notification ${JSON.stringify(message)} with title "Data Collector" subtitle ${JSON.stringify(title)} sound name "Basso"`],
      { stdio: 'ignore' },
    );
    child.on('close', () => resolveNotify());
    child.on('error', () => resolveNotify());
  });
}

export interface StartBridgeOptions extends ConfigOverrides {
  fetch?: typeof fetch;
  /** Bounded startup read, injectable for deterministic local fault tests. */
  candidateIndexOpenOptions?: CandidateIndexOpenOptions;
  resolveAddresses?: ResolveAddresses;
  reveal?: (path: string) => Promise<void>;
  /**
   * artifact authority：稳定扩展产物所在的仓库根目录。知识星球 build-id 精确门禁与
   * package/sink 跨进程租约始终依赖它，不能因为关闭自动更新而一起关闭。
   *
   * **缺省不发现**：库函数被调用时不会猜仓库；生产 CLI 会显式传 discoverRepoRoot。
   */
  repoRoot?: string | null;
  /** 是否周期拉新并重新构建；repoRoot 存在时默认开启，`--no-update` 显式关闭。 */
  enableAutoUpdate?: boolean;
  /** 自更新检查间隔（毫秒），默认 10 分钟。 */
  updateIntervalMs?: number;
  /** 可注入的更新实现（测试用）。 */
  runUpdate?: (repoRoot: string) => Promise<UpdateOutcome>;
  /** 可注入的 artifact build-id 读取实现（测试竞态用）。 */
  readArtifactBuildId?: (repoRoot: string) => Promise<string | undefined>;
  /** 可注入的进程内 artifact reader 协调器（确定性竞态测试用）。 */
  artifactReaderCoordinator?: ArtifactReaderCoordinatorLike;
  /** 更新完成后怎么退出（默认 process.exit(0)，交给登录项拉起来）。测试用。 */
  exit?: () => void;
  /** 只有常驻 CLI 服务显式开启 FeJourney GitHub 周期；嵌入式/测试启动不产生后台网络请求。 */
  enableFeJourneyScheduler?: boolean;
  /** 到期检查间隔，默认 15 分钟。 */
  feJourneyCheckIntervalMs?: number;
  /** 常驻服务才开启两个固定采集计划；测试/嵌入启动不产生定时任务。 */
  enableCollectionPlanScheduler?: boolean;
  collectionPlanCheckIntervalMs?: number;
  /** invest-model 本机工作区（引流稿件出箱）；缺省 ~/code/invest-model，不存在则不启用。 */
  investOutreachRepoPath?: string;
  outreachCheckIntervalMs?: number;
  /** 补推巡检间隔，默认 10 分钟。 */
  pushWatchdogIntervalMs?: number;
}

export interface BridgeHandle {
  url: string;
  wsUrl: string;
  close(): Promise<void>;
}

/**
 * 仓库根目录：本文件在 <repo>/packages/bridge/dist/server/index.js，回退四层即仓库根。
 * 推导不出来（比如被单独拷贝出去用）就返回 undefined，自更新自动关闭。
 */
export function discoverRepoRoot(): string | undefined {
  try {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const root = resolvePath(here, '..', '..', '..', '..');
    return existsSync(join(root, '.git')) ? root : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 浏览器实际加载的那份产物的构建标记。
 *
 * 「插件是不是最新的」只有这一个可靠依据：这个文件里写的，和扩展打包时烙进
 * `__BUILD_ID__` 的，是同一份内容的两种读法。拿 git HEAD 去比是不行的——
 * 构建失败时 HEAD 已经动了而产物没动，插件会永远显示「有新版」。
 */
async function readBuildId(repoRoot: string): Promise<string | undefined> {
  try {
    const text = await readFile(
      join(repoRoot, 'artifacts', 'data-collector-extension', 'build-id.txt'),
      'utf8',
    );
    return text.trim() || undefined;
  } catch {
    // 还没打包过就是没有，如实返回空，别编。
    return undefined;
  }
}

/** 真正去跑 git / npm；只在这里碰子进程，纯逻辑留在 autoUpdate.ts 里好测。 */
const processUpdateHost = {
  run: (command: string, args: readonly string[], cwd: string): Promise<string> =>
    runTool(command, args, cwd),
  builtCommit: async (repoRoot: string): Promise<string | undefined> => {
    const buildId = await readBuildId(repoRoot);
    return buildId ? buildStampCommit(buildId) : undefined;
  },
  now: () => new Date().toISOString(),
};

function envelope<T>(type: string, requestId: string, payload: T): WsEnvelope<string, T> {
  return {
    protocolVersion: 1,
    type,
    requestId,
    timestamp: new Date().toISOString(),
    payload,
  };
}

function messageText(data: RawData): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return data.toString('utf8');
}

async function defaultReveal(path: string): Promise<void> {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', ['-R', path]]
      : process.platform === 'win32'
        ? ['explorer.exe', [`/select,${path}`]]
        : ['xdg-open', [dirname(path)]];
  await new Promise<void>((resolveSpawn, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolveSpawn();
    });
  });
}

/** 词法 + realpath 双重判断：candidate 是否确实落在 root 之内。 */
async function containedBy(root: string, candidate: string): Promise<boolean> {
  const lexicalRelative = relative(root, candidate);
  if (lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative)) return false;
  try {
    const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
    const realRelative = relative(realRoot, realCandidate);
    return !realRelative.startsWith('..') && !isAbsolute(realRelative);
  } catch {
    // 目录不存在或路径通过符号链接跑出去了，都不放行。
    return false;
  }
}

/**
 * 「在文件夹中查看」的越界校验。
 *
 * 允许的不止本机库：默认路由可能把内容只投到仓库收件箱，那时产出路径根本不在
 * 本机库下，只认库根目录会把这些条目一律 400 —— 用户点了按钮却毫无反应。
 * 放行范围严格等于「我们自己写过内容的根目录」，不多一个。
 */
async function verifiedRevealPath(roots: readonly string[], requestedPath: string): Promise<string> {
  const candidate = resolve(requestedPath);
  for (const root of roots) {
    if (root && (await containedBy(root, candidate))) return candidate;
  }
  throw new HttpError(400, 'INVALID_LIBRARY_PATH', '只能打开 Data Collector 自己写入的文件');
}

export async function startBridge(options: StartBridgeOptions = {}): Promise<BridgeHandle> {
  const config = loadConfig(options);
  const { publishingControl, operations, articles } = createNowcoderPublishingStores(config);
  const activeOperations = new Set<Promise<unknown>>();
  let closing = false;
  const trackOperation = <T>(operation: Promise<T>): Promise<T> => {
    activeOperations.add(operation);
    void operation.then(
      () => activeOperations.delete(operation),
      () => activeOperations.delete(operation),
    );
    return operation;
  };
  const drainActiveOperations = async (): Promise<void> => {
    while (activeOperations.size > 0) {
      await Promise.allSettled([...activeOperations]);
    }
  };
  const repoRoot = options.repoRoot ?? undefined;
  const enableAutoUpdate = options.enableAutoUpdate ?? repoRoot !== undefined;
  const readArtifactBuildId = options.readArtifactBuildId ?? readBuildId;
  // semver + capability 无法区分同一版本号下较早的 dirty bundle；固定计划只能由
  // 与本机 artifact 完全同一 build-id 的扩展执行。
  const startupExtensionBuildId = repoRoot ? await readArtifactBuildId(repoRoot) : undefined;
  let currentArtifactBuildId = startupExtensionBuildId;
  const refreshArtifactBuildId = async (): Promise<string | undefined> => {
    if (!repoRoot) return undefined;
    currentArtifactBuildId = await readArtifactBuildId(repoRoot);
    return currentArtifactBuildId;
  };
  let resumeDeferredUpdate = (): void => undefined;
  let resumeArtifactIdle = (): void => undefined;
  const artifactReaders = options.artifactReaderCoordinator ?? new ArtifactReaderCoordinator({
      acquirePhysical: async () => repoRoot
        ? await acquireArtifactLease(repoRoot, { role: 'artifact-reader' })
        : { release: async () => undefined },
    });
  artifactReaders.setOnIdle(() => resumeArtifactIdle());
  const access = await AccessTokenManager.open(config.authFile);
  // Legacy files do not have directed pins. Load the directed run store first, then install
  // its exact active proof set before terminal pruning can discard recovery evidence.
  const jobs = await JobStore.open(config.jobsFile, { deferPrune: true });
  let directedStore: NowcoderDirectedStore | undefined;
  let directedError: {
    code: 'DIRECTED_STORE_UNAVAILABLE' | 'DIRECTED_RECOVERY_FAILED';
    message: string;
  } | undefined;
  const quarantineDirectedError = (
    code: 'DIRECTED_STORE_UNAVAILABLE' | 'DIRECTED_RECOVERY_FAILED',
    message: string,
  ): void => {
    directedError = { code, message };
    console.warn(`[nowcoder-directed] ${message}`);
  };
  try {
    directedStore = await NowcoderDirectedStore.open(
      join(config.configDir, 'nowcoder-directed.json'),
    );
  } catch {
    quarantineDirectedError('DIRECTED_STORE_UNAVAILABLE', '牛客定向状态不可用');
  }
  if (directedStore) await jobs.reconcileDirectedPins(
    directedStore.reconciliationSnapshots().map(snapshot => ({
      runId: snapshot.id,
      attempt: snapshot.attempt,
      jobIds: snapshot.currentJobIds,
    })),
  );
  let candidateIndex: FeJourneyCandidateIndex | undefined;
  let candidateIndexError: string | undefined;
  try {
    candidateIndex = await FeJourneyCandidateIndex.open(config.libraryRoot, options.candidateIndexOpenOptions);
  } catch (error) {
    candidateIndexError = `fe-journey 候选索引不可用：${error instanceof Error ? error.message : error}`;
    console.warn(`[fe-journey] ${candidateIndexError}`);
  }
  const requireCandidateIndex = (): void => {
    if (!candidateIndex) throw new HttpError(
      503, 'FE_JOURNEY_INDEX_UNAVAILABLE', candidateIndexError ?? 'fe-journey 候选索引不可用',
    );
  };
  const isFixedNowcoderChild = (job: Pick<JobRecord, 'batchId' | 'planId' | 'directedRunId'>): boolean => (
    job.planId === 'nowcoder-agent-market'
    && job.batchId !== undefined
    && job.directedRunId === undefined
  );
  // Index unavailable: do not consume recovery budget or rewrite durable fixed children.
  const protectedRecoveryJobIds = (): string[] => jobs.list()
    .filter(job => job.directedRunId !== undefined || (!candidateIndex && isFixedNowcoderChild(job)))
    .map(job => job.id);
  // Ordinary/fixed-plan jobs keep the existing recovery behavior. Directed jobs are recovered
  // later from the durable current-run/current-round fence so an old attempt never becomes queued.
  const startupRecovery = await jobs.recover(new Set(
    protectedRecoveryJobIds(),
  ));
  let planStore: CollectionPlanStore | undefined;
  let zsxqLedger: ZsxqDayLedgerStore | undefined;
  let nowcoderSchedule: NowcoderScheduleStore | undefined;
  let planStoreError: string | undefined;
  try {
    planStore = await CollectionPlanStore.open(config.plansFile);
    zsxqLedger = await ZsxqDayLedgerStore.open(config.zsxqLedgerFile);
    nowcoderSchedule = await NowcoderScheduleStore.open(config.nowcoderScheduleFile);
  } catch (error) {
    planStoreError = error instanceof Error ? error.message : String(error);
    console.warn(`[plans] ${planStoreError}`);
  }
  const sinksConfig = await loadSinksConfig(config.sinksFile);
  const router = SinkRouter.build(
    sinksConfig,
    {
      libraryRoot: config.libraryRoot,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.resolveAddresses ? { resolveAddresses: options.resolveAddresses } : {}),
    },
    message => console.warn(`[sinks] ${message}`),
  );
  const reveal = options.reveal ?? defaultReveal;

  // 本次进程内的「任务 → 用户选定去向」覆盖表。Bridge 重启后该覆盖丢失，
  // 任务回退到来源默认路由（安全的降级，不会写到未选定的目标）。
  const sinkOverrides = new Map<string, string[]>();
  /** 结果已进入本 Bridge 的 sink，扩展换连时不得把它回滚重派。 */
  const persistingJobIds = new Set<string>();
  /**
   * 知识星球 sink 与 artifact 生成必须互斥。同一进程的 updater 若在完整性校验后、
   * Markdown 原子写完成前把 A 替换成 B，A 的旧正文会先污染磁盘，再被错误报成 saved。
   */
  const zsxqPersistingJobIds = new Set<string>();
  const persistenceDrainWaiters = new Set<() => void>();
  const waitForPersistenceDrain = (): Promise<void> => {
    if (persistingJobIds.size === 0) return Promise.resolve();
    return new Promise(resolveDrain => persistenceDrainWaiters.add(resolveDrain));
  };
  type PendingJobNotice =
    | {
        type: 'job.saved';
        payload: {
          outputPath?: string;
          results: SinkResult[];
          attempt?: CollectionPlanAttempt;
        };
        zsxq: boolean;
      }
    | {
        type: 'job.failed';
        payload: {
          code: string;
          message: string;
          attempt?: CollectionPlanAttempt;
        };
        zsxq: boolean;
      };
  const pendingJobNotices = new Map<string, PendingJobNotice>();
  let extensionSocket: WebSocket | undefined;
  let extensionReady = false;
  let extensionVersion: string | undefined;
  let extensionBuildId: string | undefined;
  let articleSocket: WebSocket | undefined;
  let articleReady = false;
  /** Retained across a socket replacement so a living Service Worker is not recovered as a crash. */
  let lastExtensionRuntimeId: string | undefined;
  const extensionRuntime = new WeakMap<WebSocket, {
    version: string;
    buildId?: string;
    runtimeId?: string;
    browserFamily?: 'chrome' | 'edge';
    capabilities: string[];
  }>();
  const extensionHasZsxqProtocol = (socket = extensionSocket): boolean => {
    const runtime = socket ? extensionRuntime.get(socket) : undefined;
    return versionAtLeast(runtime?.version, ZSXQ_COMPLETE_CONTENT_MINIMUM_EXTENSION_VERSION)
      && runtime?.capabilities.includes(ZSXQ_COMPLETE_CONTENT_CAPABILITY) === true;
  };
  const extensionMatchesArtifact = (
    socket = extensionSocket,
    artifactBuildId = currentArtifactBuildId,
  ): boolean => {
    const runtime = socket ? extensionRuntime.get(socket) : undefined;
    return repoRoot === undefined
      || (
        artifactBuildId !== undefined
        && runtime?.buildId === artifactBuildId
      );
  };
  const extensionCanCollectZsxq = (
    socket = extensionSocket,
    artifactBuildId = currentArtifactBuildId,
  ): boolean => extensionHasZsxqProtocol(socket)
    && extensionMatchesArtifact(socket, artifactBuildId);
  const flushPendingJobNotices = (socket = extensionSocket): void => {
    if (
      !socket ||
      socket !== extensionSocket ||
      !extensionReady ||
      socket.readyState !== WebSocket.OPEN
    ) return;
    for (const [jobId, notice] of pendingJobNotices) {
      if (notice.zsxq && !extensionCanCollectZsxq(socket)) continue;
      socket.send(JSON.stringify(envelope(notice.type, jobId, notice.payload)));
      pendingJobNotices.delete(jobId);
    }
  };
  const publishJobNotice = (job: JobRecord, notice: PendingJobNotice): void => {
    pendingJobNotices.set(job.id, notice);
    flushPendingJobNotices();
  };
  const isZsxqJob = (job: Pick<JobRecord, 'url'>): boolean =>
    descriptorForHost(new URL(job.url).hostname)?.id === 'zsxq';
  const publishDurableJobNotice = (job: JobRecord): void => {
    if (job.status === 'saved') {
      publishJobNotice(job, {
        type: 'job.saved',
        payload: {
          ...(job.outputPath ?? job.markdownOutput?.outputPath
            ? { outputPath: job.outputPath ?? job.markdownOutput!.outputPath }
            : {}),
          results: [],
          ...(job.planAttempt ? { attempt: job.planAttempt } : {}),
        },
        zsxq: isZsxqJob(job),
      });
      return;
    }
    if (job.status === 'failed' || job.status === 'needs_attention') {
      publishJobNotice(job, {
        type: 'job.failed',
        payload: {
          code: job.errorCode ?? (job.status === 'failed' ? 'CANCELLED' : 'COLLECTION_FAILED'),
          message: job.errorMessage ?? '牛客定向采集已终止',
          ...(job.planAttempt ? { attempt: job.planAttempt } : {}),
        },
        // A failure carries no collected ZSXQ content and must reach even the stale runtime
        // whose result was rejected, otherwise that runtime cannot tombstone the requestId.
        zsxq: false,
      });
    }
  };
  let collectionPlans: CollectionPlanService | undefined;
  const reviewPacers = new Map<string, NowcoderRequestPacer>();
  const reviewPacer = (batchId: string): NowcoderRequestPacer => {
    let pacer = reviewPacers.get(batchId);
    if (!pacer) { pacer = new NowcoderRequestPacer(); reviewPacers.set(batchId, pacer); }
    // Only the currently running batch can send. Old pacing state has no future authority.
    if (reviewPacers.size > 100) {
      for (const id of reviewPacers.keys()) if (id !== batchId && planStore?.get(id)?.status !== 'running') reviewPacers.delete(id);
    }
    return pacer;
  };
  let directedService: NowcoderDirectedService | undefined;
  // Preserve the healthy service's existing authority; degraded startup has no service,
  // so retain the durable store's actual active state rather than reporting false.
  const hasActiveDirectedRun = (): boolean => directedService?.hasActiveRun() ?? directedStore?.hasActiveRun() ?? false;
  let directedSelection: NowcoderDirectedSelectionCoordinator | undefined;
  const notifyJobTerminal = async (
    job: JobRecord,
    fixedPlanRejection?: string,
  ): Promise<void> => {
    if (job.nowcoderReviewOnly && job.batchId && ['AUTH_REQUIRED', 'RATE_LIMITED', 'CAPTCHA_REQUIRED'].includes(job.errorCode ?? '')) {
      reviewPacer(job.batchId).stop(new NowcoderCollectionStopError(job.errorCode as NowcoderCollectionStopCode, job.errorMessage ?? '牛客要求人工处理'));
    }
    try {
      if (fixedPlanRejection !== undefined) {
        await collectionPlans?.onJobRejected(job, fixedPlanRejection);
      } else {
        await collectionPlans?.onJobTerminal(job);
      }
    } catch (error) {
      console.warn(`[plans] 任务终态同步失败：${error instanceof Error ? error.message : error}`);
    }
    try {
      await directedService?.onJobTerminal(job);
    } catch (error) {
      console.warn(`[nowcoder-directed] 任务终态同步失败：${error instanceof Error ? error.message : error}`);
    }
  };
  const planStartAcks = new PlanStartAcks();
  const hasActiveZsxqAttempt = (): boolean => planStore?.active('zsxq-chen-teacher')
    .some(batch => batch.preparationAttempt !== undefined) === true;

  // ── 自更新 ───────────────────────────────────────────────────────────
  // 失败一律只记录、不抛：更新是附加能力，绝不能把采集服务带下水。
  let update: UpdateOutcome | undefined;
  let restartPending = false;
  // 更新完成后，新扩展会因加载新产物而换连。它完成 hello 且旧 sink 写入排空后，
  // 这条连接本身就是安全交接点；不能再等它主动断开，否则旧 Bridge 会永久驻留。
  let restartHandoffSocket: WebSocket | undefined;
  let restartHandoffReady = false;
  let restartIntent: ArtifactUpdateIntent | undefined;
  let updateCheckInFlight = false;
  let externalOperations = 0;
  const commentRuntime = () => {
    const route = readCommentRoute(config.configDir), article = commentChannel(route) === 'articles';
    const socket = article ? articleSocket : extensionSocket;
    const runtime = socket ? extensionRuntime.get(socket) : undefined;
    return { socket, route, capabilities: runtime?.capabilities ?? [], matches: extensionMatchesArtifact(socket),
      connected: (article ? articleReady : extensionReady) && (!route || runtime?.browserFamily === route.browser) };
  };
  const operationsTransport = new NowcoderOperationsTransport(() => {
    const current = commentRuntime();
    return { socket: current.socket, capabilities: current.capabilities,
      ready: !closing && !updateCheckInFlight && !restartPending && current.connected && current.matches
        && !(hasActiveDirectedRun())
        && !(current.socket === articleSocket && (articlesActivity.busy || articleTransport.busy || outreachBusy()))
        && !(current.socket === extensionSocket && articleTransport.busyOn(extensionSocket)) };
  });
  const operationsActivity = new NowcoderOperationsActivity(operations, operationsTransport, options.fetch ?? fetch, publishingControl,
    (entry, expected, resume) => verifyCommentOwner(commentRuntime, async route => {
      if (route.browser === 'chrome' && !resume) return articlesActivity.account(route.browser, route.accountId);
      const requestId = crypto.randomUUID();
      const result = route.browser === 'chrome'
        ? await articleTransport.execute({ kind: 'account', expectedAccountId: route.accountId }, requestId, route.browser)
        : await operationsTransport.account(route.accountId, requestId);
      if (result.kind === 'attention') await publishingControl.observeAccessRestriction('comment', requestId, result.code, route.accountId);
      if ((result.kind === 'attention' && result.code === 'VERIFICATION_REQUIRED') || result.diagnostics?.verificationObservedAt) {
        if (!resume) await publishingControl.pause({ requestId, sourceUrl: entry.canonicalUrl, opportunityId: entry.id,
          browser: route.browser, accountId: route.accountId });
        throw new HttpError(409, 'VERIFICATION_REQUIRED', '牛客要求验证，保留原页并停止发布');
      }
      return result;
    }, expected));
  const articleTransport = new ArticleTransport(() => ({
    socket: articleSocket,
    ready: !closing && !updateCheckInFlight && !restartPending && articleReady && extensionMatchesArtifact(articleSocket),
    capabilities: articleSocket ? extensionRuntime.get(articleSocket)?.capabilities ?? [] : [],
    browserFamily: articleSocket ? extensionRuntime.get(articleSocket)?.browserFamily : undefined,
    runtimeId: articleSocket ? extensionRuntime.get(articleSocket)?.runtimeId : undefined,
  }), undefined, () => ({
    socket: extensionSocket,
    ready: !closing && !updateCheckInFlight && !restartPending && extensionReady && extensionMatchesArtifact(extensionSocket)
      && !hasActiveDirectedRun() && !operationsActivity.busy && !operationsWorkflow.busy
      && !(planStore?.active().length ?? 0) && !jobs.list().some(job => ['queued', 'dispatched', 'collecting'].includes(job.status)),
    capabilities: extensionSocket ? extensionRuntime.get(extensionSocket)?.capabilities ?? [] : [],
    browserFamily: extensionSocket ? extensionRuntime.get(extensionSocket)?.browserFamily : undefined,
    runtimeId: extensionSocket ? extensionRuntime.get(extensionSocket)?.runtimeId : undefined,
  }));
  const articlesActivity = new NowcoderArticlesActivity(articles, articleTransport, publishingControl);
  const outreachTransport = new OutreachTransport(() => ({
    socket: articleSocket,
    ready: !closing && !updateCheckInFlight && !restartPending && articleReady && extensionMatchesArtifact(articleSocket)
      && !articlesActivity.busy && !articleTransport.busy,
    capabilities: articleSocket ? extensionRuntime.get(articleSocket)?.capabilities ?? [] : [],
  }));
  const outreach = new InvestOutreachService({
    configDir: config.configDir,
    repoPath: options.investOutreachRepoPath ?? join(homedir(), 'code', 'invest-model'),
    git: runGit,
    execute: (action, requestId) => outreachTransport.execute(action, requestId),
    available: () => outreachTransport.isAvailable(),
  });
  const outreachBusy = (): boolean => outreach.busy || outreachTransport.busy;
  const articleRuntime = (browser?: 'chrome' | 'edge') => {
    if (browser === 'edge') {
      const runtime = extensionSocket ? extensionRuntime.get(extensionSocket) : undefined;
      return {
        connected: extensionReady && extensionSocket?.readyState === WebSocket.OPEN && runtime?.browserFamily === 'edge',
        channel: 'collector',
        ...(runtime ? { ...runtime } : {}),
        active: articlesActivity.busy || articleTransport.busyOn(extensionSocket) || hasActiveDirectedRun()
          || operationsActivity.busy || operationsWorkflow.busy
          || (planStore?.active().length ?? 0) > 0
          || jobs.list().some(job => ['queued', 'dispatched', 'collecting'].includes(job.status)),
      };
    }
    const runtime = articleSocket ? extensionRuntime.get(articleSocket) : undefined;
    return { connected: articleReady && articleSocket?.readyState === WebSocket.OPEN, channel: 'articles',
      ...(runtime ? { ...runtime } : {}), active: articlesActivity.busy || articleTransport.busy };
  };
  const workflowCollectionJobs = new Set<string>();
  const operationsWorkflow = new NowcoderOperationsWorkflow(join(config.configDir, 'nowcoder-workflows'), operations, operationsActivity, async (candidate, observe) => {
    operationsTransport.assertAvailable();
    const job = await jobs.create({ url: candidate.url, requestedBy: 'codex' });
    workflowCollectionJobs.add(job.id);
    try {
    await observe({ jobId: job.id, status: job.status });
    await dispatch(job);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const current = jobs.get(job.id);
      if (closing) return { jobId: job.id, status: 'needs_attention', message: 'Bridge关闭，保留job并停止批次，未重跑' };
      if (!current) return { jobId: job.id, status: 'failed', message: '精确job记录缺失，未使用其他来源替代' };
      if (current.status === 'saved') {
        const document = await storedDocumentFor(current);
        if (!document || document.source !== 'nowcoder' || document.canonicalUrl !== candidate.url || document.truncated || document.sourceMetadata?.contentAccess !== 'full' || document.sourceMetadata?.operationsCollectionJobId !== current.id || document.sourceMetadata?.operationsExtractorContentAccess !== 'full') return { jobId: current.id, status: 'needs_attention', errorCode: 'OPERATIONS_SOURCE_INCOMPLETE', message: '当前精确job缺少完整正文与来源证明，未使用搜索短摘或旧采集替代' };
        return { jobId: current.id, status: 'saved', contentAccess: 'full' };
      }
      if (['failed', 'needs_attention'].includes(current.status)) return { jobId: current.id, status: current.status, ...(current.errorCode ? { errorCode: current.errorCode } : {}), ...(current.errorMessage ? { message: current.errorMessage } : {}) };
      if (Date.now() >= deadline) return { jobId: job.id, status: 'timeout', message: '60秒采集等待到期，job未取消；批次停止，请核对原job' };
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    } finally { workflowCollectionJobs.delete(job.id); }
  });
  await operationsWorkflow.recover();
  let updateCheckDeferred = false;
  const updateDrainWaiters = new Set<() => void>();
  const waitForUpdateDrain = (): Promise<void> => {
    if (!updateCheckInFlight) return Promise.resolve();
    return new Promise(resolveDrain => updateDrainWaiters.add(resolveDrain));
  };
  const acquireZsxqPersistenceLease = (jobId: string): Promise<void> | undefined => {
    // 必须同步置位，调用者随后才允许第一次 await 文件租约。已经在跑的 updater 无法
    // 中断，就等它排空；新的 updater 一看到 Set 非空会延期，不能从两层租约间穿过。
    zsxqPersistingJobIds.add(jobId);
    if (!updateCheckInFlight) return undefined;
    return (async () => {
      while (updateCheckInFlight) await waitForUpdateDrain();
    })();
  };
  let feJourneyRuns = 0;
  const runUpdate = options.runUpdate ?? (root => updateWorkspace(root, processUpdateHost));
  const exit = options.exit ?? ((): void => process.exit(0));

  /**
   * 服务自己也得重启一次，拉下来的服务端代码才作数——进程跑的是内存里那份旧的。
   * 登录项（launchd 的 KeepAlive / systemd 的 Restart=always）会立刻把它拉起来，
   * 用户什么都不用做。
   *
   * 只在**没有扩展连着、也没有本进程 sink 写入**的时候退出。queued/dispatched/collecting
   * 都是磁盘上的 durable 状态，新进程启动会 recover；拿它们挡重启会让离线任务永久锁死升级。
   */
  // A frozen fixed-plan parent is not an idle update window, but healthy fixed-plan
  // update/restart semantics remain unchanged.
  const hasUpdateBlockingRun = (): boolean => (hasActiveDirectedRun())
    || (!candidateIndex && (planStore?.active('nowcoder-agent-market').length ?? 0) > 0);
  const maybeRestart = (): void => {
    if (closing || !restartPending) return;
    if (operationsWorkflow.busy || operationsActivity.busy || operationsTransport.busy || articlesActivity.busy || articleTransport.busy || outreachBusy()) return;
    // 新 build-id 可能已经落盘，但打包子进程还在收尾。先记住交接，
    // 等 runUpdate 真正返回后再退出，避免杀掉尚未完成的更新。
    if (updateCheckInFlight) return;
    if (shouldDeferArtifactUpdate(
      artifactReaders.snapshot(),
      hasUpdateBlockingRun(),
    )) return;
    if (!restartIntent) {
      const intent = artifactReaders.tryBeginUpdate(hasUpdateBlockingRun());
      if (!intent) return;
      intent.handoffToRestart();
      restartIntent = intent;
    }
    if (
      extensionSocket?.readyState === WebSocket.OPEN
      && !(restartHandoffReady && extensionSocket === restartHandoffSocket)
    ) return;
    if (persistingJobIds.size > 0) return;
    if (feJourneyRuns > 0) return;
    restartPending = false;
    restartHandoffSocket = undefined;
    restartHandoffReady = false;
    restartIntent.release();
    restartIntent = undefined;
    console.warn('[update] 新版本已构建，本机服务重启以生效');
    exit();
  };

  const checkForUpdate = async (): Promise<void> => {
    if (closing || !repoRoot || !enableAutoUpdate || updateCheckInFlight) return;
    const readerState = artifactReaders.snapshot();
    if (
      zsxqPersistingJobIds.size > 0
      || operationsWorkflow.busy || operationsActivity.busy || operationsTransport.busy || articlesActivity.busy || articleTransport.busy || outreachBusy()
      || hasActiveZsxqAttempt()
      || shouldDeferArtifactUpdate(readerState, hasUpdateBlockingRun())
    ) {
      updateCheckDeferred = true;
      return;
    }
    const updateIntent = artifactReaders.tryBeginUpdate(hasUpdateBlockingRun());
    if (!updateIntent) {
      updateCheckDeferred = true;
      return;
    }
    updateCheckDeferred = false;
    updateCheckInFlight = true;
    let handedToRestart = false;
    try {
      try {
        update = await runUpdate(repoRoot);
        if (update.changed) console.warn(`[update] ${update.message}`);
        // 构建失败时产物还是旧的，重启只会把好好的服务换成同一份代码——没有意义。
        if (update.changed && !update.buildFailed) {
          restartPending = true;
          updateIntent.handoffToRestart();
          restartIntent = updateIntent;
          handedToRestart = true;
        }
      } catch (error) {
        console.warn(`[update] 检查更新失败：${error instanceof Error ? error.message : error}`);
      }
    } finally {
      if (!handedToRestart) updateIntent.release();
      updateCheckInFlight = false;
      for (const resolveDrain of updateDrainWaiters) resolveDrain();
      updateDrainWaiters.clear();
      maybeRestart();
      // A plan may have been queued while this update was already in flight. Resume it only after
      // the updater has completely released its package process and the exact artifact can be read.
      setImmediate(() => {
        if (closing) return;
        const pending = planStore?.active('zsxq-chen-teacher')
          .find(batch => batch.preparationAttempt === undefined);
        if (!pending || !collectionPlans) return;
        void trackOperation(collectionPlans.run('zsxq-chen-teacher').catch(error => {
          console.warn(`[plans] 更新后恢复知识星球采集失败：${error instanceof Error ? error.message : error}`);
        }));
      });
    }
  };
  resumeDeferredUpdate = (): void => {
    setImmediate(() => {
      if (closing) return;
      if (
        updateCheckDeferred
        && zsxqPersistingJobIds.size === 0
        && !hasActiveZsxqAttempt()
        && !shouldDeferArtifactUpdate(
          artifactReaders.snapshot(),
          hasUpdateBlockingRun(),
        )
      ) void trackOperation(checkForUpdate());
    });
  };
  resumeArtifactIdle = (): void => {
    resumeDeferredUpdate();
    setImmediate(maybeRestart);
  };
  let updateTimer: NodeJS.Timeout | undefined;


  /** Persist a fixed child terminal under the same lease as sink+saved, then notify outside it. */
  const terminalizeFixedNowcoderChild = async (
    job: JobRecord,
    status: 'failed' | 'needs_attention',
    patch: { errorCode: string; errorMessage: string },
  ): Promise<{ job?: JobRecord; transitioned: boolean }> => {
    const fixed = isFixedNowcoderChild(job);
    const outcome = fixed && collectionPlans
      ? await collectionPlans.terminalizeFixedNowcoderChild(job, status, patch)
      : { job: await jobs.transition(job.id, status, patch), transitioned: true };
    if (fixed && outcome.job) publishDurableJobNotice(outcome.job);
    if (fixed && outcome.job && outcome.transitioned) await notifyJobTerminal(outcome.job);
    return outcome;
  };

  /**
   * Fixed-plan parent state is the durable authority for both dispatch and result persistence.
   * Re-read it at every async boundary; an old child must never revive a stopped batch.
   */
  const fenceFixedNowcoderChild = async (
    job: JobRecord,
    message: string,
  ): Promise<JobRecord | undefined> => {
    if (!isFixedNowcoderChild(job)) return jobs.get(job.id);
    if (collectionPlans?.acceptsFixedNowcoderJob(job)) return jobs.get(job.id);
    const current = jobs.get(job.id);
    if (!current) return undefined;
    if (
      current.status === 'saved'
      || current.status === 'failed'
      || current.status === 'needs_attention'
    ) return undefined;
    try {
      await terminalizeFixedNowcoderChild(current, 'failed', {
        errorCode: 'STALE_PLAN_RUN',
        errorMessage: message,
      });
    } catch (error) {
      const after = jobs.get(current.id);
      if (
        after?.status === 'saved'
        || after?.status === 'failed'
        || after?.status === 'needs_attention'
      ) return undefined;
      throw error;
    }
    return undefined;
  };

  const dispatch = async (job: JobRecord, targetSocket = extensionSocket, pacingApplied = false): Promise<void> => {
    if (
      !targetSocket ||
      targetSocket !== extensionSocket ||
      !extensionReady ||
      targetSocket.readyState !== WebSocket.OPEN ||
      job.status !== 'queued'
      || job.materialKind === 'nowcoder-hot'
    ) return;
    // No index: leave durable directed/fixed children frozen without reading known sources.
    if (!candidateIndex && (job.directedRunId || isFixedNowcoderChild(job))) return;
    if (job.nowcoderReviewOnly && job.batchId && !pacingApplied) {
      try {
        const duplicate = await reviewPacer(job.batchId).run(async () => {
          const known = await knownNowcoderSources({ ...nowcoderSourceInput,
            jobs: jobs.list().filter(current => current.id !== job.id) });
          if (known.urls.has(job.url)) return true;
          await dispatch(job, targetSocket, true);
          return false;
        }, () =>
          !closing && targetSocket === extensionSocket && extensionReady
          && targetSocket?.readyState === WebSocket.OPEN
          && jobs.get(job.id)?.status === 'queued'
          && collectionPlans?.acceptsFixedNowcoderJob(job) === true);
        // Release the pacing queue before reconciliation can schedule its next child.
        if (duplicate && collectionPlans?.acceptsFixedNowcoderJob(job) && jobs.get(job.id)?.status === 'queued') {
          await terminalizeFixedNowcoderChild(job, 'failed', {
            errorCode: 'SOURCE_ALREADY_COLLECTED', errorMessage: '该来源已在本地或待审链中，无需重采',
          });
        }
      } catch (error) {
        if (error instanceof NowcoderCollectionStopError && collectionPlans?.acceptsFixedNowcoderJob(job)) {
          await terminalizeFixedNowcoderChild(job, 'needs_attention', { errorCode: error.code, errorMessage: error.message });
        } else if (collectionPlans?.acceptsFixedNowcoderJob(job) && jobs.get(job.id)?.status === 'queued'
          && targetSocket === extensionSocket && targetSocket?.readyState === WebSocket.OPEN && !closing) throw error;
      }
      return;
    }
    if (job.directedRunId && !directedService?.canDispatch(job)) return;
    if (job.directedRunId && !await directedService?.guardJobBoundary(job, 'before-dispatch')) return;
    if (isFixedNowcoderChild(job) && (
      !collectionPlans || !collectionPlans.acceptsFixedNowcoderJob(job)
    )) {
      await terminalizeFixedNowcoderChild(job, 'failed', {
        errorCode: 'STALE_PLAN_RUN',
        errorMessage: '牛客固定采集计划已结束，任务未派发',
      });
      return;
    }
    const zsxqJob = isZsxqJob(job);
    // 恢复中的子任务也必须服从完整正文能力门禁。artifact 可能在 Bridge 运行中
    // 被打包流程原地替换，所以每次 dispatch 都重新读磁盘，不能信启动时快照。
    if (zsxqJob) {
      const artifactBuildId = await refreshArtifactBuildId();
      if (
        targetSocket !== extensionSocket
        || targetSocket.readyState !== WebSocket.OPEN
        || !extensionCanCollectZsxq(targetSocket, artifactBuildId)
      ) return;
    }
    if (
      job.planId === 'zsxq-chen-teacher'
      && !collectionPlans?.isCurrentJobAttempt(job)
    ) {
      const failed = await jobs.transition(job.id, 'failed', {
        errorCode: 'STALE_PLAN_ATTEMPT',
        errorMessage: '知识星球采集尝试已过期',
      });
      await notifyJobTerminal(failed);
      return;
    }
    const jobSource = descriptorForHost(new URL(job.url).hostname)?.id;
    if (
      !candidateIndex &&
      (jobSource === 'nowcoder' || jobSource === 'github')
    ) {
      const failed = await jobs.transition(job.id, 'failed', {
        errorCode: 'FE_JOURNEY_INDEX_UNAVAILABLE',
        errorMessage: candidateIndexError ?? 'fe-journey 候选索引不可用',
      });
      await notifyJobTerminal(failed);
      return;
    }
    try {
      await jobs.transition(job.id, 'dispatched');
    } catch (error) {
      // A second dispatcher may be holding an older queued snapshot. Once another dispatcher
      // claimed it, this loser has no terminal authority over the child.
      if (jobs.get(job.id)?.status !== 'queued') return;
      throw error;
    }
    // 状态落盘期间连接或磁盘 artifact 都可能已被替换；发送前再做最后一道 fence。
    if (targetSocket !== extensionSocket || targetSocket.readyState !== WebSocket.OPEN) {
      if (jobs.get(job.id)?.status === 'dispatched') await jobs.transition(job.id, 'queued');
      return;
    }
    if (zsxqJob) {
      const artifactBuildId = await refreshArtifactBuildId();
      if (
        targetSocket !== extensionSocket
        || targetSocket.readyState !== WebSocket.OPEN
        || !extensionCanCollectZsxq(targetSocket, artifactBuildId)
      ) {
        await jobs.transition(job.id, 'queued');
        return;
      }
    }
    const latest = jobs.get(job.id);
    if (!latest) return;
    if (
      latest.directedRunId
      && !await directedService?.guardJobBoundary(latest, 'before-job-collect-send')
    ) {
      if (latest.status === 'dispatched') await jobs.transition(latest.id, 'queued');
      return;
    }
    // The final directed guard awaits a disk artifact read. The authenticated socket can be
    // replaced during that await, so re-read every send fence immediately before the frame.
    const sendCandidate = jobs.get(latest.id);
    if (
      targetSocket !== extensionSocket
      || !extensionReady
      || targetSocket.readyState !== WebSocket.OPEN
    ) {
      if (sendCandidate?.status === 'dispatched') await jobs.transition(sendCandidate.id, 'queued');
      return;
    }
    if (!sendCandidate || sendCandidate.status !== 'dispatched') return;
    if (!await fenceFixedNowcoderChild(
      sendCandidate,
      '牛客固定采集计划已结束，任务未派发',
    )) return;
    if (
      sendCandidate.directedRunId
      && (
        !directedService?.ownsCurrentJob(sendCandidate)
        || !directedService.acceptsResult(sendCandidate)
      )
    ) {
      const fenced = await jobs.transition(sendCandidate.id, 'failed', {
        errorCode: 'STALE_DIRECTED_RUN',
        errorMessage: '牛客定向运行已变化，任务未派发',
      });
      await notifyJobTerminal(fenced);
      return;
    }
    const collectFrame = () => {
      // No await may separate this final fixed-parent check from socket.send. The losing path
      // terminalizes asynchronously because the wire boundary itself must stay synchronous.
      if (
        isFixedNowcoderChild(sendCandidate)
        && !collectionPlans?.acceptsFixedNowcoderJob(sendCandidate)
      ) {
        void fenceFixedNowcoderChild(sendCandidate, '牛客固定采集计划已结束，任务未派发')
          .catch(error => console.warn('固定牛客任务发送围栏清理失败', error));
        return;
      }
      if (sendCandidate.nowcoderReviewOnly && sendCandidate.batchId) {
        reviewPacer(sendCandidate.batchId).markRequestStart();
      }
      targetSocket.send(JSON.stringify(envelope('job.collect', sendCandidate.id, {
        url: sendCandidate.url,
        interactive: sendCandidate.directedRunId ? false : !sendCandidate.batchId,
        ...(sendCandidate.directedRunId && sendCandidate.directedRunAttempt
          ? {
              directedRunId: sendCandidate.directedRunId,
              directedRunAttempt: sendCandidate.directedRunAttempt,
            }
          : {}),
      })));
    };
    if (sendCandidate.directedRunId) {
      await directedService?.dispatchCurrent(sendCandidate, () => {
        if (
          targetSocket !== extensionSocket
          || !extensionReady
          || targetSocket.readyState !== WebSocket.OPEN
        ) throw new Error('扩展连接已在定向派发截止点变化');
        collectFrame();
      });
    } else {
      collectFrame();
    }
  };

  const dispatchQueued = async (targetSocket = extensionSocket): Promise<void> => {
    const fixedBatchesDispatched = new Set<string>();
    for (const job of jobs.list('queued')) {
      if (isFixedNowcoderChild(job)) {
        const batchId = job.batchId!;
        if (fixedBatchesDispatched.has(batchId)) continue;
        const hasInFlightSibling = jobs.list().some(sibling => (
          sibling.id !== job.id
          && sibling.batchId === batchId
          && sibling.planId === 'nowcoder-agent-market'
          && (sibling.status === 'dispatched' || sibling.status === 'collecting')
        ));
        if (hasInFlightSibling) continue;
        fixedBatchesDispatched.add(batchId);
      }
      await dispatch(job, targetSocket);
    }
  };
  const collectorFetcher = options.fetch ?? fetch;

  const storedDocumentFor = async (job: JobRecord): Promise<CollectedDocument | undefined> => {
    if (job.directedRunId && !directedService?.ownsCurrentJob(job)) return undefined;
    if (!job.outputPath) return undefined;
    try {
      return projectOrganized(JSON.parse(
        await readFile(join(dirname(job.outputPath), 'source.json'), 'utf8'),
      ) as unknown).document;
    } catch {
      return undefined;
    }
  };

  const directedLiveEvidence = async () => {
    const socket = extensionSocket;
    const runtime = socket ? extensionRuntime.get(socket) : undefined;
    const artifactBuildId = await refreshArtifactBuildId();
    const socketStillCurrent = Boolean(
      socket
      && socket === extensionSocket
      && socket.readyState === WebSocket.OPEN
      && runtime,
    );
    return {
      applicationVersion: APP_VERSION,
      ...(startupExtensionBuildId ? { bridgeBuildId: startupExtensionBuildId } : {}),
      ...(artifactBuildId ? { artifactBuildId } : {}),
      extensionOnline: socketStillCurrent,
      ...(runtime?.version ? { extensionVersion: runtime.version } : {}),
      ...(runtime?.buildId ? { extensionBuildId: runtime.buildId } : {}),
      ...(runtime?.runtimeId ? { extensionRuntimeId: runtime.runtimeId } : {}),
      ...(runtime ? { extensionCapabilities: [...runtime.capabilities] } : {}),
      observedAt: new Date().toISOString(),
    };
  };
  const nowcoderTarget = router.directedSyncTarget('nowcoder');
  const nowcoderTargetRoot = nowcoderTarget?.root;
  const nowcoderSourceInput = {
    libraryRoot: config.libraryRoot,
    targetRoot: nowcoderTargetRoot,
    inboxDir: nowcoderTarget?.sink.inboxDir,
    historyRoot: config.interviewInventoryRoot,
    historyPath: config.interviewHistoryPath,
    historyCommit: config.interviewInventoryCommit,
  };
  const explicitHistoryOptions = {
    ...(config.interviewInventoryRoot ? { historyRoot: config.interviewInventoryRoot } : {}),
    ...(config.interviewHistoryPath ? { historyPath: config.interviewHistoryPath } : {}),
    ...(config.interviewInventoryCommit ? { historyCommit: config.interviewInventoryCommit } : {}),
  };
  const directedSessionController = directedStore
    ? new NowcoderDirectedSessionController({
        store: directedStore,
        jobs,
        libraryRoot: config.libraryRoot,
        ...(nowcoderTargetRoot ? { targetRoot: nowcoderTargetRoot } : {}),
        ...(nowcoderTarget ? { inboxDir: nowcoderTarget.sink.inboxDir } : {}),
        ...explicitHistoryOptions,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      })
    : undefined;
  const directedPublisher = directedStore
    ? new NowcoderDirectedPublisher({
        store: directedStore,
        libraryRoot: config.libraryRoot,
        resolveTarget: source => router.syncTarget(source),
        finalizePublished: async (runId, attempt) => {
          if (!directedService) throw new Error('牛客定向服务尚未就绪');
          return await directedService.finalizePublished(runId, attempt);
        },
      })
    : undefined;
  directedService = directedStore && candidateIndex
    ? new NowcoderDirectedService({
        store: directedStore,
        jobs,
        dispatch,
        knownSourceUrls: async excludeRunId => (await knownNowcoderSources({
          ...nowcoderSourceInput,
          jobs: jobs.list(), excludeRunId,
        })).urls,
        sendCancel: async job => {
          const socket = extensionSocket;
          if (!socket || !extensionReady || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify(envelope('job.cancel', job.id, {
            directedRunId: job.directedRunId,
            directedRunAttempt: job.directedRunAttempt,
          })));
        },
        acknowledgeTerminal: async job => { publishDurableJobNotice(job); },
        replayProvenTerminal: async job => {
          const socket = extensionSocket;
          if (!socket || !extensionReady || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify(envelope('job.collect', job.id, {
            url: job.url,
            interactive: false,
            directedRunId: job.directedRunId,
            directedRunAttempt: job.directedRunAttempt,
          })));
        },
        ownedTabsClear: async snapshot => directedStore!.hasCompleteTabClearEvidence(
          snapshot.id,
          snapshot.attempt,
        ),
        isPersistenceInFlight: jobId => persistingJobIds.has(jobId),
        artifactReaders,
        liveEvidence: directedLiveEvidence,
        reconcileSelection: async context => directedSelection
          ? await directedSelection.reconcile(context)
          : { state: 'paused' },
        recoverPublisher: async context => {
          await directedPublisher!.recover(context);
        },
        reportRecoveryFailure: error => quarantineDirectedError(error.code, error.message),
      })
    : undefined;
  if (directedService) {
    directedSelection = new NowcoderDirectedSelectionCoordinator({
      store: directedStore!,
      service: () => directedService!,
      libraryRoot: config.libraryRoot,
      ...(nowcoderTargetRoot ? { targetRoot: nowcoderTargetRoot } : {}),
        ...explicitHistoryOptions,
    });
  }
  if (directedService) {
    try {
      // Reacquire the durable run reader before the updater gets its first opportunity. With no
      // extension hello yet, live recovery pauses without dropping the reader or changing phase.
      await directedService.initialize();
    } catch {
      quarantineDirectedError('DIRECTED_RECOVERY_FAILED', '牛客定向运行恢复不可用');
    }
  }
  const requireDirectedHttp = () => {
    requireCandidateIndex();
    const controller = directedSessionController;
    const store = directedStore;
    const service = directedService;
    if (!controller || !store || !service) {
      throw new HttpError(
        503,
        'NOWCODER_DIRECTED_UNAVAILABLE',
        '牛客定向服务暂时不可用',
      );
    }
    return { controller, store, service };
  };
  if (repoRoot && enableAutoUpdate) {
    updateTimer = setInterval(
      () => void trackOperation(checkForUpdate()),
      options.updateIntervalMs ?? 10 * 60_000,
    );
    updateTimer.unref?.();
    void trackOperation(checkForUpdate());
  }

  collectionPlans = planStore && nowcoderSchedule
    ? new CollectionPlanService({
        store: planStore,
        jobs,
        nowcoderSchedule,
        canCollectNowcoder: () => Boolean(candidateIndex),
        companyInventory: async () => {
          requireCandidateIndex();
          const resourceRoot = config.interviewInventoryRoot ?? router.syncTarget('nowcoder')?.root;
          if (!resourceRoot) throw new Error('请先配置面经资源仓库；库存不可核验，待审核收集未开始');
          return await readCompanyInventory(resourceRoot, config.libraryRoot, new Date().toISOString(), config.interviewHistoryPath, config.interviewInventoryCommit);
        },
        extensionConnected: () => !operationsWorkflow.busy && extensionReady && extensionSocket?.readyState === WebSocket.OPEN,
        canCollectZsxq: extensionCanCollectZsxq,
        canStartZsxqAttempt: () => !operationsWorkflow.busy && persistingJobIds.size === 0
          && !updateCheckInFlight
          && artifactReaders.snapshot().updateState === 'idle',
        discoverNowcoder: async (knownUrls, batch) => {
          requireCandidateIndex();
          const known = await knownNowcoderSources({ ...nowcoderSourceInput, jobs: jobs.list() });
          const urls = new Set([...knownUrls, ...known.urls]);
          if (!batch?.nowcoderReviewOnly) return discoverNowcoderPlanCandidates(collectorFetcher, urls);
          const pacedFetch: typeof fetch = (input, init) => reviewPacer(batch.id).run(async () => {
            const response = await collectorFetcher(input, init);
            const stop = await detectNowcoderResponseStop(response);
            if (stop) throw stop;
            return response;
          }, () => !closing && planStore?.get(batch.id)?.status === 'running');
          return discoverNowcoderPlanCandidates(pacedFetch, urls, { reviewOnly: true, ...(batch.nowcoderCompanies ? { companies: batch.nowcoderCompanies } : {}) });
        },
        dispatch,
        collectZsxq: async (
          batchId,
          planId,
          attempt,
          force,
          mode,
          targetDays,
          resumeCursor,
          dateRange,
        ) => {
          const targetSocket = extensionSocket;
          const artifactBuildId = await refreshArtifactBuildId();
          if (
            !targetSocket ||
            !extensionReady ||
            targetSocket.readyState !== WebSocket.OPEN ||
            targetSocket !== extensionSocket ||
            !extensionCanCollectZsxq(targetSocket, artifactBuildId)
          ) {
            throw new Error('知识星球采集命令未派发：扩展连接或构建证明已变化');
          }
          const message = JSON.stringify(envelope('plan.collect', batchId, {
            batchId,
            planId,
            attempt,
            ...(force ? { force: true } : {}),
            zsxqMode: mode,
            targetDays: [...targetDays],
            ...(resumeCursor ? { resumeCursor } : {}),
            ...(dateRange ? { zsxqDateRange: dateRange } : {}),
          }));
          await planStartAcks.dispatch(planStartAckKey(batchId, attempt), () => {
            if (
              targetSocket !== extensionSocket
              || !extensionReady
              || targetSocket.readyState !== WebSocket.OPEN
            ) throw new Error('扩展连接已在接单确认前变化');
            targetSocket.send(message);
          });
          return true;
        },
        ...(zsxqLedger ? { zsxqLedger } : {}),
        onZsxqAttemptTerminal: () => resumeDeferredUpdate(),
        replayDurableJobTerminal: job => { publishDurableJobNotice(job); },
        shouldAutoSync: async job => {
          const document = await storedDocumentFor(job);
          if (!document) return false;
          if (job.planId === 'zsxq-chen-teacher') {
            return document.sourceMetadata?.authorRole === 'owner' && document.truncated === false;
          }
          const grade = document.sourceMetadata?.evidenceGrade;
          return grade === 'A' || grade === 'B';
        },
        pendingNowcoderJobs: async deliveryBatchId => pendingNowcoderPlanJobs(
          jobs.list(),
          new Set(await pendingIds(config.libraryRoot, deliveryBatchId)),
        ),
        selectNowcoderJobs: async (planJobs, now) => {
          const readable: Array<{ job: JobRecord; document: CollectedDocument }> = [];
          const rejected: Array<{ url: string; reason: string }> = [];
          for (const planJob of planJobs) {
            const document = await storedDocumentFor(planJob);
            if (document) readable.push({ job: planJob, document });
            else rejected.push({ url: planJob.url, reason: '本机文档不可读' });
          }
          const targetRoot = router.syncTarget('nowcoder')?.root;
          const processed = targetRoot
            ? filterProcessedNowcoderDocuments(
                readable.map(item => item.document),
                await loadProcessedNowcoderHistory(targetRoot),
              )
            : {
                eligible: readable.map(item => item.document),
                rejected: [] as Array<{ url: string; reason: string }>,
              };
          const selection = selectNowcoderPlanCandidates(
            processed.eligible,
            now,
          );
          const acceptedUrls = new Set(selection.accepted.map(document => document.canonicalUrl));
          return {
            accepted: readable
              .filter(item => acceptedUrls.has(item.document.canonicalUrl))
              .map(item => item.job),
            coverage: selection.coverage,
            rejected: rejected.concat(processed.rejected, selection.rejected),
          };
        },
        coverageKey: async job => {
          if (job.planId !== 'nowcoder-agent-market') return undefined;
          const document = await storedDocumentFor(job);
          const grade = document?.sourceMetadata?.evidenceGrade;
          const company = document?.sourceMetadata?.company;
          return (grade === 'A' || grade === 'B') && typeof company === 'string'
            ? company
            : undefined;
        },
        syncJob: async (job, deliveryBatchId) => {
          const outcome = await syncEntries(
            config.libraryRoot,
            [stableContentId(job.url)],
            source => router.syncTarget(source),
            undefined,
            deliveryBatchId
              ? { deliveryBatchId, deliveryPlanId: 'nowcoder-agent-market' }
              : job.planId === 'zsxq-chen-teacher'
                ? { skipDelivered: true }
                : {},
          );
          if (outcome.failed > 0 || outcome.synced === 0) throw new Error('自动同步未送达目标收件箱');
        },
        syncNowcoderJobs: async (planJobs, deliveryBatchId) => {
          const ids = [...new Set(planJobs.map(job => stableContentId(job.url)))];
          const outcome = await syncEntries(
            config.libraryRoot,
            ids,
            source => router.syncTarget(source),
            undefined,
            {
              deliveryBatchId,
              deliveryPlanId: 'nowcoder-agent-market',
              atomic: true,
            },
          );
          if (outcome.failed > 0 || outcome.synced !== ids.length) {
            throw new Error('自动同步未送达目标收件箱');
          }
        },
        writeBenchmark: async (batch, jobs) => {
          await writePlanBenchmark(config.configDir, batch, jobs, {
            metadataFor: async job => {
              const document = await storedDocumentFor(job);
              if (!document) return undefined;
              return {
                company: document.sourceMetadata?.company,
                evidenceGrade: document.sourceMetadata?.evidenceGrade,
                questionCount: document.sourceMetadata?.questionCount,
                clusterId: document.feJourney?.clusterId,
              };
            },
          });
        },
      })
    : undefined;
  for (const terminal of startupRecovery.terminalized) {
    publishDurableJobNotice(terminal);
    await notifyJobTerminal(terminal);
  }

  const feJourneyConfigured = sinksConfig.sinks['fe-journey']?.type === 'repo-inbox';
  const feJourneyEnabled = feJourneyConfigured && Boolean(candidateIndex);
  const feJourneyCollector = await FeJourneyCollector.open({
    stateFile: join(config.configDir, 'fe-journey-state.json'),
    enabled: feJourneyEnabled,
    ...(feJourneyConfigured && candidateIndexError ? { disabledError: candidateIndexError } : {}),
    now: () => new Date().toISOString(),
    knownNowcoderUrls: () => new Set(
      jobs.list()
        .filter(job => job.materialKind !== 'nowcoder-hot' && job.status !== 'failed' && job.status !== 'needs_attention')
        .map(job => job.url)
        .filter(url => url.startsWith('https://www.nowcoder.com/')),
    ),
    discoverNowcoder: async knownUrls => {
      const known = await knownNowcoderSources({ ...nowcoderSourceInput, jobs: jobs.list() });
      return await discoverNowcoderUrls(collectorFetcher, new Set([...knownUrls, ...known.urls]));
    },
    enqueueNowcoder: async url => {
      const id = `fe-journey-nowcoder-${stableContentId(url)}`;
      const existing = jobs.get(id);
      if (existing) {
        if (existing.status !== 'failed' && existing.status !== 'needs_attention') return false;
        const retried = await jobs.retry(id);
        await dispatch(retried);
        return true;
      }
      const job = await jobs.create({ id, url, requestedBy: 'codex' });
      await dispatch(job);
      return true;
    },
    discoverGithub: () => discoverGithubProjects(collectorFetcher, () => new Date().toISOString()),
    saveGithub: async document => {
      const results = await saveCollectedDocument(router, candidateIndex, document);
      return results.some(result => result.sinkId === 'markdown' && result.ok);
    },
  });
  const runFeJourney = async (
    runOptions: FeJourneyRunOptions = {},
  ): Promise<FeJourneyRunReport> => {
    feJourneyRuns += 1;
    try {
      return await feJourneyCollector.run(runOptions);
    } finally {
      feJourneyRuns -= 1;
      // HTTP 手动触发时先让响应写回；常驻调度同样在本轮事件结束后再重启。
      setImmediate(maybeRestart);
    }
  };

  const handleSocketMessage = async (socket: WebSocket, data: RawData): Promise<void> => {
    if (socket === articleSocket) {
      const message = wsEnvelopeSchema.parse(JSON.parse(messageText(data)));
      if (message.type === 'extension.hello') {
        const hello = extensionHelloPayloadSchema.parse(message.payload);
        if (!hello.browserFamily || !hello.capabilities?.includes(NOWCODER_ARTICLE_CAPABILITY)) throw new Error('发文连接缺少浏览器身份或发文能力');
        await refreshArtifactBuildId();
        if (socket !== articleSocket) return;
        extensionRuntime.set(socket, { version: hello.version, browserFamily: hello.browserFamily,
          capabilities: [...hello.capabilities], ...(hello.buildId ? { buildId: hello.buildId } : {}),
          ...(hello.runtimeId ? { runtimeId: hello.runtimeId } : {}) });
        articleReady = true;
        return;
      }
      if (message.type === 'article.result' && articleReady) {
        articleTransport.receive(socket, message.requestId, message.payload);
        setImmediate(maybeRestart);
        return;
      }
      if (message.type === 'operations.result' && articleReady) {
        operationsTransport.receive(socket, message.requestId, message.payload);
        setImmediate(maybeRestart);
        return;
      }
      if (message.type === 'outreach.result' && articleReady) {
        outreachTransport.receive(socket, message.requestId, message.payload);
        setImmediate(maybeRestart);
        return;
      }
      if (message.type === 'bridge.ping') {
        socket.send(JSON.stringify(envelope('bridge.pong', message.requestId, {})));
        return;
      }
      throw new Error('发文连接不接受采集或评论消息');
    }
    if (socket !== extensionSocket) throw new Error('扩展连接已被替换');
    const parsedEnvelope = wsEnvelopeSchema.parse(JSON.parse(messageText(data)));
    if (parsedEnvelope.type === 'operations.result') {
      operationsTransport.receive(socket, parsedEnvelope.requestId, parsedEnvelope.payload);
      return;
    }
    if (parsedEnvelope.type === 'edge-article.result') {
      articleTransport.receive(socket, parsedEnvelope.requestId, parsedEnvelope.payload);
      setImmediate(maybeRestart);
      return;
    }
    if (parsedEnvelope.type === 'extension.hello') {
      const hello = extensionHelloPayloadSchema.parse(parsedEnvelope.payload);
      const sameRuntimeReconnect = hello.runtimeId !== undefined
        && hello.runtimeId === lastExtensionRuntimeId;
      // Record authenticated socket evidence while this socket is deliberately not ready. Active
      // directed recovery validates/appends it before any reconnect path can dispatch work.
      const helloArtifactBuildId = await refreshArtifactBuildId();
      if (socket !== extensionSocket) return;
      extensionRuntime.set(socket, {
        version: hello.version,
        ...(hello.buildId ? { buildId: hello.buildId } : {}),
        ...(hello.runtimeId ? { runtimeId: hello.runtimeId } : {}),
        ...(hello.browserFamily ? { browserFamily: hello.browserFamily } : {}),
        capabilities: [...(hello.capabilities ?? [])],
      });
      lastExtensionRuntimeId = hello.runtimeId;
      if (
        hello.buildId !== undefined
        && hello.buildId === helloArtifactBuildId
        && helloArtifactBuildId !== startupExtensionBuildId
      ) {
        restartPending = true;
        restartHandoffSocket = socket;
      }
      if (directedService) {
        try {
          await directedService.observeExtensionEvidence();
        } catch {
          quarantineDirectedError('DIRECTED_RECOVERY_FAILED', '牛客定向运行恢复不可用');
        }
      }
      if (socket !== extensionSocket) return;
      if (!extensionReady) {
        const recovered = await jobs.recover(new Set([
          ...persistingJobIds,
          ...protectedRecoveryJobIds(),
        ]), sameRuntimeReconnect ? 'socket-reconnect' : 'worker-loss');
        for (const terminal of recovered.terminalized) {
          publishDurableJobNotice(terminal);
          await notifyJobTerminal(terminal);
        }
      }
      // recover 会触发文件 I/O；等待期间这个 socket 可能已被新版连接替换。
      if (socket !== extensionSocket) return;
      extensionReady = true;
      extensionVersion = hello.version;
      extensionBuildId = hello.buildId;
      // 旧连接可能已完成了一个 sink 写入；先把终态回执交给当前扩展，再下发新任务。
      flushPendingJobNotices(socket);
      // sink 写入与 attempt 换代必须串行：否则旧轮结果可在新轮开始后落盘。
      await waitForPersistenceDrain();
      if (socket !== extensionSocket) return;
      if (socket === restartHandoffSocket) {
        restartHandoffReady = true;
        maybeRestart();
        // 若还有定时采集在收尾，保留空闲连接等它排空；不要在待重启进程里再派新任务。
        return;
      }
      await collectionPlans?.onExtensionConnected({
        runDue: options.enableCollectionPlanScheduler ?? false,
        ...(hello.runtimeId ? { runtimeId: hello.runtimeId } : {}),
      }).catch(error => {
        console.warn(`[plans] 扩展重连补跑失败：${error instanceof Error ? error.message : error}`);
      });
      if (socket !== extensionSocket) return;
      if (directedService) {
        try {
          await directedService.reconcileAll();
          if (directedError?.code === 'DIRECTED_RECOVERY_FAILED') directedError = undefined;
        } catch {
          quarantineDirectedError('DIRECTED_RECOVERY_FAILED', '牛客定向运行恢复不可用');
        }
      }
      if (socket !== extensionSocket) return;
      await dispatchQueued(socket);
      return;
    }
    if (parsedEnvelope.type === 'bridge.ping') {
      socket.send(JSON.stringify(envelope('bridge.pong', parsedEnvelope.requestId, {})));
      return;
    }
    if (parsedEnvelope.type === 'plan.started') {
      if (!collectionPlans) throw new Error(planStoreError ?? '固定采集计划不可用');
      const started = planStartedPayloadSchema.parse(parsedEnvelope.payload);
      if (!candidateIndex && started.planId === 'nowcoder-agent-market') return;
      if (parsedEnvelope.requestId !== started.batchId) {
        throw new Error('知识星球计划接单确认与批次编号不一致');
      }
      const artifactBuildId = await refreshArtifactBuildId();
      if (socket !== extensionSocket) return;
      if (
        started.planId === 'zsxq-chen-teacher'
        && !extensionCanCollectZsxq(socket, artifactBuildId)
      ) throw new Error('当前扩展构建无权确认知识星球计划');
      await collectionPlans.assertJobAttempt(
        started.batchId,
        started.planId,
        started.attempt,
      );
      planStartAcks.ack(planStartAckKey(started.batchId, started.attempt));
      return;
    }
    if (parsedEnvelope.type === 'plan.result') {
      if (!collectionPlans) throw new Error(planStoreError ?? '固定采集计划不可用');
      const result = extensionPlanResultPayloadSchema.parse(parsedEnvelope.payload);
      const batch = planStore?.get(result.batchId);
      if (!candidateIndex && batch?.planId === 'nowcoder-agent-market') return;
      if (batch?.planId === 'zsxq-chen-teacher') {
        const artifactBuildId = await refreshArtifactBuildId();
        if (socket !== extensionSocket) return;
        if (!extensionCanCollectZsxq(socket, artifactBuildId)) {
          throw new Error('当前扩展版本或构建产物不具备知识星球完整正文采集能力');
        }
      }
      await collectionPlans.onExtensionPlanResult(result as ExtensionPlanResult);
      resumeDeferredUpdate();
      return;
    }
    const job = jobs.get(parsedEnvelope.requestId);
    if (!job) throw new Error(`任务不存在：${parsedEnvelope.requestId}`);
    if (
      job.directedRunId === undefined
      && (parsedEnvelope.type === 'job.result' || parsedEnvelope.type === 'job.error')
      && (job.status === 'saved' || job.status === 'failed' || job.status === 'needs_attention')
    ) {
      // Terminal acknowledgement replay is capability-independent and idempotent. It must run
      // before ZSXQ build gates and must not repeat a sink, state transition, or plan callback.
      publishDurableJobNotice(job);
      return;
    }
    // In a degraded process, preserve durable running children and ignore late frames.
    // Existing immutable terminal acknowledgements above remain replayable.
    if (!candidateIndex && (job.directedRunId || isFixedNowcoderChild(job))) return;
    if (isFixedNowcoderChild(job) && (
      !collectionPlans || !collectionPlans.acceptsFixedNowcoderJob(job)
    )) {
      if (job.status === 'saved' || job.status === 'failed' || job.status === 'needs_attention') {
        // The extension may replay the same terminal after a socket replacement. Re-emit only
        // its durable acknowledgement; plan callbacks remain exactly-once.
        publishDurableJobNotice(job);
        return;
      }
      await terminalizeFixedNowcoderChild(job, 'failed', {
        errorCode: 'STALE_PLAN_RUN',
        errorMessage: '牛客固定采集计划已结束，迟到结果已拒绝',
      });
      return;
    }
    if (
      job.directedRunId
      && directedService?.acceptsCancellationTerminal(job)
      && (parsedEnvelope.type === 'job.result' || parsedEnvelope.type === 'job.error')
    ) {
      let kind: 'cancelled_after_close' | 'remote_terminal_after_close';
      if (parsedEnvelope.type === 'job.error') {
        const terminalError = errorSchema.parse(parsedEnvelope.payload);
        kind = terminalError.code === 'CANCELLED'
          ? 'cancelled_after_close'
          : 'remote_terminal_after_close';
      } else {
        // The authenticated, owned terminal comes only after remote tabs close. Validate its
        // shell without letting rejected content prevent cancellation; never persist this body.
        cancelledResultSchema.parse(parsedEnvelope.payload);
        kind = 'remote_terminal_after_close';
      }
      if (await directedService.onCancellationTerminal(job, kind)) return;
    }
    if (
      job.directedRunId
      && (parsedEnvelope.type === 'job.result' || parsedEnvelope.type === 'job.error')
    ) {
      if (parsedEnvelope.type === 'job.result') {
        jobResultPayloadSchema.parse(parsedEnvelope.payload);
      } else {
        errorSchema.parse(parsedEnvelope.payload);
      }
      // A terminal frame is also the durable proof that this exact job no longer owns a remote
      // tab. Persist that proof before JobStore or any sink transition so a crash cannot cause a
      // cancelling restart to redispatch the job.
      if (!await directedService?.recordRemoteTerminalEvidence(job)) return;
      const durable = jobs.get(job.id);
      if (durable && (
        durable.status === 'saved'
        || durable.status === 'failed'
        || durable.status === 'needs_attention'
      )) {
        // Terminal tuples are acknowledged at least once, including after reconnect/replay. The
        // acknowledgement is emitted only after both proof and JobStore terminal state are durable.
        publishDurableJobNotice(durable);
        await notifyJobTerminal(durable);
        return;
      }
    }
    // Directed progress/result/error is fenced before parsing or touching JobStore/sinks/index.
    if (job.directedRunId) {
      if (!directedService?.acceptsResult(job)) return;
      const boundary = parsedEnvelope.type === 'job.progress'
        ? 'before-progress'
        : parsedEnvelope.type === 'job.result'
          ? 'before-result'
          : parsedEnvelope.type === 'job.error'
            ? 'before-error'
            : undefined;
      if (boundary && !await directedService.guardJobBoundary(job, boundary)) return;
    }
    const zsxqJob = isZsxqJob(job);
    let artifactBuildId: string | undefined;
    if (zsxqJob) {
      artifactBuildId = await refreshArtifactBuildId();
      if (socket !== extensionSocket) return;
    }
    const zsxqRuntimeAuthorized = !zsxqJob
      || extensionCanCollectZsxq(socket, artifactBuildId);
    const artifactDrifted = zsxqJob
      && extensionHasZsxqProtocol(socket)
      && !extensionMatchesArtifact(socket, artifactBuildId);
    if (
      !zsxqRuntimeAuthorized
      && !(parsedEnvelope.type === 'job.result' && artifactDrifted)
    ) {
      throw new Error('当前扩展版本或构建产物不具备知识星球完整正文采集能力');
    }
    // requestId 只能驱动它创建时所属的当前 attempt。换代后旧轮的
    // progress/result/error 全部丢弃，避免旧快照先把新轮同 URL 任务置为 saved。
    if (
      job.planId === 'zsxq-chen-teacher'
      && !collectionPlans?.isCurrentJobAttempt(job)
    ) return;
    if (parsedEnvelope.type === 'job.progress') {
      progressSchema.parse(parsedEnvelope.payload);
      if (
        job.status === 'dispatched' ||
        (job.status === 'queued' && job.requestedBy === 'extension')
      ) {
        await jobs.transition(job.id, 'collecting');
      }
      return;
    }
    if (parsedEnvelope.type === 'job.result') {
      const result = jobResultPayloadSchema.parse(parsedEnvelope.payload);
      if (Boolean(result.document.operationMaterial) !== (job.materialKind === 'nowcoder-hot')) {
        throw new Error('热帖素材快照与任务类型不一致，已拒绝保存');
      }
      if (result.document.canonicalUrl !== job.url) {
        throw new Error('回传内容 URL 与采集任务不一致');
      }
      if (job.status === 'saved' || job.status === 'failed' || job.status === 'needs_attention') {
        // A terminal result may be replayed after its first acknowledgement was lost.
        // Re-emit the notice for every remote job without repeating sinks or plan callbacks.
        publishDurableJobNotice(job);
        return;
      }
      // 必须在第一个 await 前打标；否则换连 hello 可以在状态落盘间隙把它重派。
      persistingJobIds.add(job.id);
      let holdsZsxqPersistenceLease = false;
      let artifactReader: ArtifactReaderHandle | undefined;
      try {
        if (zsxqJob) {
          // updater 已经在跑时先等它完整结束；随后下面会重新读取 artifact 并拒绝旧 A。
          // 反过来一旦拿到租约，checkForUpdate 会延后到本次 sink 全部结束。
          const updateDrain = acquireZsxqPersistenceLease(job.id);
          holdsZsxqPersistenceLease = true;
          if (updateDrain) await updateDrain;
          // 外部 package 只持有文件租约而没有本进程 update intent；此时仍须先等它
          // 释放，再读取最终 build-id。若本进程已进入 restart，则先复核 A/B 并拒绝旧结果。
          if (artifactReaders.snapshot().updateState === 'idle') {
            artifactReader = await artifactReaders.acquireReader('zsxq-persistence');
          }
        } else if (job.directedRunId) {
          artifactReader = await artifactReaders.acquireReader('nowcoder-directed-persistence');
        }
        let current = job;
        if (job.directedRunId && !directedService?.acceptsResult(job)) return;
        if (job.status === 'queued' || job.status === 'dispatched') {
          current = await jobs.transition(job.id, 'collecting');
        }
        if (!await fenceFixedNowcoderChild(
          current,
          '牛客固定采集计划已结束，迟到结果未入库',
        )) return;
        // artifact 可在任务已经下发后被原地覆盖。结果进入 sink 前再次现读磁盘；
        // 旧构建即使带着对 A 的完整性证明，也不能在当前 artifact 已是 B 时落库。
        let sinkArtifactBuildId: string | undefined;
        if (zsxqJob) {
          sinkArtifactBuildId = await refreshArtifactBuildId();
          if (!extensionCanCollectZsxq(socket, sinkArtifactBuildId)) {
            const terminal = await jobs.transition(current.id, 'needs_attention', {
              errorCode: 'EXTENSION_UPDATE_REQUIRED',
              errorMessage: '扩展构建已落后于当前磁盘产物，已拒绝知识星球正文入库',
            });
            publishDurableJobNotice(terminal);
            await notifyJobTerminal(terminal, '扩展构建已过期');
            return;
          }
          // 先完成上面的 A/B 构建复核：若 updater 已把 A 换成 B，旧结果应进入
          // needs_attention，而不是因 restart intent 拒绝 reader 后误报普通保存失败。
          if (!artifactReader) {
            artifactReader = await artifactReaders.acquireReader('zsxq-persistence');
          }
        }
        // 所有知识星球入库都必须带新版扩展给出的显式完整证明。
        // 固定计划、侧栏单条/批量与恢复重派全部走同一条 sink 前防线。
        const zsxqCompletenessProven = result.document.truncated === false
          && result.document.sourceMetadata?.contentCompletenessVersion
            === ZSXQ_COMPLETE_CONTENT_CAPABILITY
          && (
            repoRoot === undefined
            || (
              sinkArtifactBuildId !== undefined
              && result.document.sourceMetadata?.contentCompletenessBuildId
                === sinkArtifactBuildId
            )
          );
        if (zsxqJob && !zsxqCompletenessProven) {
          const terminal = await jobs.transition(current.id, 'needs_attention', {
            errorCode: 'INCOMPLETE_CONTENT',
            errorMessage: '知识星球正文不完整，已拒绝归档和交付',
          });
          publishDurableJobNotice(terminal);
          await notifyJobTerminal(terminal, '正文不完整');
          return;
        }
        // This is the final fence before candidate preparation, Markdown save and index commit.
        if (current.directedRunId && !directedService?.acceptsResult(current)) return;
        if (
          current.directedRunId
          && !await directedService?.guardJobBoundary(current, 'before-result-save')
        ) return;
        const override = sinkOverrides.get(job.id);
        let document: CollectedDocument = job.batchId && job.planId
          ? {
              ...(result.document as CollectedDocument),
              sourceMetadata: {
                ...(result.document.sourceMetadata ?? {}),
                batchId: job.batchId,
                planId: job.planId,
                ...(job.nowcoderReviewOnly ? { nowcoderReviewOnly: true } : {}),
              },
            }
          : result.document as CollectedDocument;
        if (workflowCollectionJobs.has(job.id)) {
          // Preserve the extractor's actual proof before generic Nowcoder enrichment reclassifies access.
          document = { ...document, sourceMetadata: { ...document.sourceMetadata,
            operationsCollectionJobId: job.id,
            operationsExtractorContentAccess: result.document.sourceMetadata?.contentAccess === 'full' ? 'full' : 'unconfirmed' } };
        }
        if (job.requestedBy === 'cli' && job.id.startsWith('nowcoder-research-') && document.source === 'nowcoder') {
          document = { ...document, sourceMetadata: { ...document.sourceMetadata, collectionJobId: job.id } };
        }
        const persistSink = async () => await saveCollectedDocument(
          router,
          candidateIndex,
          document,
          override,
          current.directedRunId && current.directedRunAttempt
            ? {
                runId: current.directedRunId,
                attempt: current.directedRunAttempt,
                currentJobId: current.id,
              }
            : undefined,
        );
        const commitSaved = async (sinkResults: Awaited<ReturnType<typeof persistSink>>) => {
          const succeeded = sinkResults.filter(sinkResult => sinkResult.ok);
          if (succeeded.length === 0) {
            const detail = sinkResults
              .map(sinkResult => `${sinkResult.sinkId}: ${sinkResult.detail?.error ?? '失败'}`)
              .join('；');
            throw new Error(`所有落地目标均失败：${detail || '无可用目标'}`);
          }
          const markdownResults = succeeded.filter(sinkResult =>
            router.isTrustedLocalEvidenceResult(sinkResult));
          if (current.directedRunId && markdownResults.length !== 1) {
            throw new Error('定向牛客结果未形成可验证的本机 Markdown 快照');
          }
          const markdown = markdownResults[0];
          const primary = current.directedRunId ? markdown! : succeeded[0]!;
          const saved = await jobs.transition(job.id, 'saved', {
            outputPath: primary.outputRef,
            ...(markdown ? { markdownOutput: { sinkId: 'markdown', outputPath: markdown.outputRef } } : {}),
          });
          return { saved, sinkResults, primary };
        };
        const persisted = isFixedNowcoderChild(current)
          ? await collectionPlans?.persistFixedNowcoderChild(current, persistSink, commitSaved)
          : await commitSaved(await persistSink());
        if (!persisted) {
          await fenceFixedNowcoderChild(current, '牛客固定采集计划已结束，结果未提交为已保存');
          return;
        }
        const { saved, sinkResults, primary } = persisted;
        publishJobNotice(saved, {
          type: 'job.saved',
          payload: {
            outputPath: primary.outputRef,
            results: sinkResults,
            ...(saved.planAttempt ? { attempt: saved.planAttempt } : {}),
          },
          zsxq: isZsxqJob(saved),
        });
        await notifyJobTerminal(saved);
        return;
      } catch (error) {
        const latest = jobs.get(job.id);
        if (
          latest &&
          (!latest.directedRunId || directedService?.acceptsResult(latest)) &&
          latest.status !== 'saved' &&
          latest.status !== 'failed' &&
          latest.status !== 'needs_attention'
        ) {
          const message = error instanceof Error ? error.message : '内容落地失败';
          const directedSaveCode = typeof error === 'object' && error !== null && 'code' in error
            && (error.code === 'DIRECTED_LOCAL_LIBRARY_CORRUPT'
              || error.code === 'DIRECTED_CANDIDATE_CATALOG_CORRUPT')
            ? error.code
            : undefined;
          const errorCode = directedSaveCode ?? 'SAVE_FAILED';
          console.warn(`[jobs] 任务 ${latest.id} 落地失败：${message}`);
          if (isFixedNowcoderChild(latest)) {
            await terminalizeFixedNowcoderChild(latest, 'failed', {
              errorCode,
              errorMessage: message,
            });
            return;
          }
          const failed = await jobs.transition(latest.id, 'failed', {
            errorCode,
            errorMessage: message,
          });
          publishDurableJobNotice(failed);
          await notifyJobTerminal(failed);
          return;
        }
        throw error;
      } finally {
        try {
          if (holdsZsxqPersistenceLease) zsxqPersistingJobIds.delete(job.id);
          persistingJobIds.delete(job.id);
          if (persistingJobIds.size === 0) {
            for (const resolveDrain of persistenceDrainWaiters) resolveDrain();
            persistenceDrainWaiters.clear();
          }
          sinkOverrides.delete(job.id);
          // 扩展可能在 sink 写入期间为加载新产物而断开；写完这一刻才是真正安全窗口。
          setImmediate(() => {
            maybeRestart();
            resumeDeferredUpdate();
          });
        } finally {
          // The short logical reader deliberately outlives sink/index, terminal notification,
          // directed selection/finalization, and the persisting-job fence itself. If terminal
          // handling releases the run reader, this operation reader still owns the physical lease.
          if (artifactReader) await artifactReader.release();
        }
      }
    }
    if (parsedEnvelope.type === 'job.error') {
      const error = errorSchema.parse(parsedEnvelope.payload);
      if (job.directedRunId && !directedService?.acceptsResult(job)) return;
      sinkOverrides.delete(job.id);
      const status = error.needsAttention ? 'needs_attention' : 'failed';
      const outcome = await terminalizeFixedNowcoderChild(job, status, {
        errorCode: error.code,
        errorMessage: error.message,
      });
      const terminal = outcome.job;
      if (!terminal) return;
      if (!outcome.transitioned) return;
      if (
        terminal.directedRunId
        && terminal.directedRunAttempt
        && error.code === 'TAB_CLOSED_BY_USER'
      ) {
        await directedService?.cancelRun(terminal.directedRunId, terminal.directedRunAttempt);
      }
      // Fixed child terminalization already published/notified after releasing its batch lock.
      // Keep the special ZSXQ rejection path for non-fixed jobs.
      if (!isFixedNowcoderChild(job)) {
        publishDurableJobNotice(terminal);
        await notifyJobTerminal(
          terminal,
          isZsxqJob(job) && error.code === 'INCOMPLETE_CONTENT' ? '正文不完整' : undefined,
        );
      }
      resumeDeferredUpdate();
      return;
    }
    throw new Error(`不支持的 WebSocket 消息：${parsedEnvelope.type}`);
  };

  const route = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!isLoopback(request)) throw new HttpError(403, 'LOOPBACK_ONLY', '只允许本机访问');
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && requestUrl.pathname === '/health') {
      // 每次都现读：用户自己跑一次 npm run package 也该立刻算数，不用等下一轮自更新。
      const buildId = await refreshArtifactBuildId();
      return sendJson(response, 200, {
        ok: true,
        candidateIndexAvailable: Boolean(candidateIndex),
        ...(!candidateIndex ? { candidateIndexError: 'FE_JOURNEY_INDEX_UNAVAILABLE' } : {}),
        version: APP_VERSION,
        bridgeCapabilities: [NOWCODER_HOT_MATERIAL_CAPABILITY, NOWCODER_OPERATIONS_CAPABILITY, NOWCODER_BROWSER_OPERATIONS_CAPABILITY, NOWCODER_ARTICLE_CAPABILITY, COLLECTOR_CHANNEL_CLAIM_CAPABILITY, INVEST_OUTREACH_CAPABILITY],
        collectorChannelOccupied: extensionSocket?.readyState === WebSocket.OPEN,
        nowcoderOperationsActive: operationsWorkflow.busy || operationsActivity.busy || operationsTransport.busy,
        nowcoderArticlesActive: articlesActivity.busy || articleTransport.busy,
        articleRuntime: articleRuntime(),
        ...(extensionReady && extensionSocket && extensionRuntime.get(extensionSocket)?.browserFamily ? { primaryBrowser: extensionRuntime.get(extensionSocket)!.browserFamily } : {}),
        trustedExtensionId: TRUSTED_EXTENSION_ID,
        extensionConnected: extensionReady && extensionSocket?.readyState === WebSocket.OPEN,
        directedRunActive: hasActiveDirectedRun(),
        ...(extensionReady && extensionVersion ? { extensionVersion } : {}),
        ...(extensionReady && extensionBuildId ? { extensionBuildId } : {}),
        ...(extensionReady && extensionSocket ? {
          extensionCapabilities: extensionRuntime.get(extensionSocket)?.capabilities ?? [],
        } : {}),
        routing: router.describeRouting(),
        // 同步去向：采集只落本机库，这里说明「之后会同步到哪」。
        syncTargets: router.describeSyncTargets(),
        ...(planStoreError ? { planError: planStoreError } : {}),
        ...(directedError ? { directedError } : {}),
        // 扩展据此判断「我加载的是不是当前这一版」，是就不打扰，不是就自己重新加载。
        ...(buildId ? { buildId } : {}),
        ...(update ? { update } : {}),
      });
    }
    const jobMatch = requestUrl.pathname.match(/^\/v1\/jobs\/([^/]+)$/);
    /*
     * `/v1/*` 一律需要令牌，**绝不用白名单逐条列举受保护路由**。
     *
     * 白名单会漂移：新增接口时忘了往名单里加，表现是这个接口上线即 404。
     * 实测踩过——/v1/library/entry 与 /v1/library/sync 就这样静静地 404 了，
     * 而扩展把 404 解读成「这一条已经不在本机知识库里了」，
     * 把人往完全错误的方向指。默认受保护，未知路径照旧落到末尾的 404。
     */
    if (!requestUrl.pathname.startsWith('/v1/')) {
      throw new HttpError(404, 'NOT_FOUND', '接口不存在');
    }

    const token = bearerToken(request) ?? '';
    if (!access.verify(token)) throw new HttpError(401, 'UNAUTHORIZED', '访问令牌无效');

    // Admission is synchronous after auth and before reading any request body. Keep the
    // reservation through every handler await, including job insertion and persistence.
    // Workflow-owned calls use the injected store/activity/collector directly, never this lease.
    const externalConflict = request.method !== 'GET'
      && requestUrl.pathname !== '/v1/nowcoder/operations/workflow'
      && !requestUrl.pathname.startsWith('/v1/nowcoder/articles')
      && (requestUrl.pathname.startsWith('/v1/nowcoder/') || requestUrl.pathname.startsWith('/v1/jobs')
        || requestUrl.pathname === '/v1/fe-journey/collect' || requestUrl.pathname.startsWith('/v1/plans'));
    if (externalConflict && operationsWorkflow.busy) throw new HttpError(409, 'WORKFLOW_BUSY', '运营批次正在执行，外部修改已暂停');
    if (externalConflict) externalOperations++;
    try {
    if (requestUrl.pathname === '/v1/nowcoder/operations/recovery' && request.method === 'GET') {
      const input = z.object({ attempt: recoveryAttemptSchema }).strict().parse(Object.fromEntries(requestUrl.searchParams));
      try {
        await refreshArtifactBuildId();
        const snapshot = await publishingControl.recoverySnapshot(), comments = commentRuntime();
        return sendJson(response, 200, getNowcoderRecoveryAdvice({ ...snapshot, attempt: input.attempt, runtime: {
          connected: extensionReady && extensionSocket?.readyState === WebSocket.OPEN && comments.connected && comments.socket?.readyState === WebSocket.OPEN,
          supported: comments.capabilities.includes(NOWCODER_BROWSER_OPERATIONS_CAPABILITY),
          buildMatches: extensionMatchesArtifact() && comments.matches, updating: updateCheckInFlight || restartPending || closing,
          busy: externalOperations > 0 || operationsWorkflow.busy || operationsActivity.busy || operationsTransport.busy
            || articlesActivity.busy || articleTransport.busy || (hasActiveDirectedRun())
            || (planStore?.active().length ?? 0) > 0 || jobs.list().some(job => ['queued', 'dispatched', 'collecting'].includes(job.status)),
        } }));
      } catch (error) {
        return sendJson(response, 200, getRecoveryFailureAdvice({ now: Date.now(), attempt: input.attempt,
          code: error instanceof HttpError ? error.code : 'RECOVERY_CHECK_FAILED',
          message: error instanceof HttpError ? error.message : '本机恢复状态暂不可用，保留记录后稍后重查', requiresUser: error instanceof HttpError }));
      }
    }
    if (requestUrl.pathname === '/v1/nowcoder/operations/workflow' && request.method === 'POST') {
      const raw = z.record(z.string(), z.unknown()).parse(await readJson(request));
      const { send, ...manifest } = raw;
      const input = { request: workflowRequestSchema.parse(manifest), send: z.literal(true).optional().parse(send) };
      if (externalOperations > 0 || (!operationsWorkflow.busy && (operationsActivity.busy || operationsTransport.busy || updateCheckInFlight || restartPending || closing || (hasActiveDirectedRun()) || (planStore?.active().length ?? 0) > 0 || jobs.list().some(job => ['queued', 'dispatched', 'collecting'].includes(job.status))))) throw new HttpError(409, 'WORKFLOW_BUSY', '采集、更新或牛客操作正在执行');
      return sendJson(response, 202, await operationsWorkflow.start(input.request, input.send === true));
    }
    const workflowMatch = requestUrl.pathname.match(/^\/v1\/nowcoder\/operations\/workflow\/([a-zA-Z0-9_-]{12,100})(\/stats)?$/u);
    if (workflowMatch && request.method === 'GET') return sendJson(response, 200, await operationsWorkflow.get(workflowMatch[1]!));
    if (operationsWorkflow.busy && request.method !== 'GET' && !requestUrl.pathname.startsWith('/v1/nowcoder/articles') && (requestUrl.pathname.startsWith('/v1/nowcoder/') || requestUrl.pathname.startsWith('/v1/jobs') || requestUrl.pathname === '/v1/fe-journey/collect' || requestUrl.pathname.startsWith('/v1/plans'))) throw new HttpError(409, 'WORKFLOW_BUSY', '运营批次正在执行，外部修改已暂停');
    if (requestUrl.pathname === '/v1/nowcoder/articles') {
      if (request.method === 'GET') return sendJson(response, 200, { entries: (await articles.list()).map(({ body: _body, ...entry }) => entry) });
      if (request.method === 'POST') return sendJson(response, 200, { entry: await articles.import(articleImportSchema.parse(await readJson(request))) });
    }
    if (requestUrl.pathname === '/v1/nowcoder/articles/runtime' && request.method === 'GET') {
      const browserParam = requestUrl.searchParams.get('browser');
      return sendJson(response, 200, articleRuntime(browserParam ? browserFamilySchema.parse(browserParam) : undefined));
    }
    if (requestUrl.pathname === '/v1/outreach' && request.method === 'GET') return sendJson(response, 200, await outreach.status());
    if (requestUrl.pathname === '/v1/outreach/run' && request.method === 'POST') {
      if (outreachBusy()) throw new HttpError(409, 'OUTREACH_BUSY', '引流发布正在执行');
      return sendJson(response, 200, await outreach.tick());
    }
    if (requestUrl.pathname === '/v1/outreach/resume' && request.method === 'POST') {
      z.object({ handled: z.literal(true) }).strict().parse(await readJson(request));
      return sendJson(response, 200, await outreach.resume());
    }
    if (requestUrl.pathname === '/v1/outreach/policy' && request.method === 'PUT') {
      return sendJson(response, 200, await outreach.configure(await readJson(request)));
    }
    if (requestUrl.pathname === '/v1/nowcoder/articles/limits' && request.method === 'GET') {
      const accountParam = requestUrl.searchParams.get('accountId');
      return sendJson(response, 200, await publishingControl.articleStatus(accountParam ? nowcoderAccountIdSchema.parse(accountParam) : undefined));
    }
    if (requestUrl.pathname === '/v1/nowcoder/articles/account' && request.method === 'POST') {
      const input = z.object({ browser: browserFamilySchema, accountId: nowcoderAccountIdSchema }).strict().parse(await readJson(request));
      return sendJson(response, 200, await articlesActivity.account(input.browser, input.accountId));
    }
    if (requestUrl.pathname === '/v1/nowcoder/articles/inspect' && request.method === 'POST') {
      const input = z.object({ browser: browserFamilySchema, accountId: nowcoderAccountIdSchema, url: z.string().url().max(4096), clickTabs: z.array(z.string().min(1).max(20)).max(3).optional() }).strict().parse(await readJson(request));
      return sendJson(response, 200, await articlesActivity.inspect(input.browser, input.accountId, input.url, input.clickTabs));
    }
    const articleMatch = requestUrl.pathname.match(/^\/v1\/nowcoder\/articles\/(article-[a-f0-9]{12})(?:\/(preview|publish|verify|delete))?$/u);
    if (articleMatch) {
      const id = articleMatch[1]!, action = articleMatch[2];
      if (!action && request.method === 'GET') {
        const entry = await articles.get(id);
        if (!entry) throw new HttpError(404, 'ARTICLE_NOT_FOUND', '文章记录不存在');
        return sendJson(response, 200, { entry });
      }
      if (action && request.method === 'POST') {
        const input = await readJson(request);
        if (action === 'preview') { z.object({}).strict().parse(input); return sendJson(response, 200, await articlesActivity.preview(id)); }
        if (action === 'publish') return sendJson(response, 200, await articlesActivity.publish(id, input));
        if (action === 'delete') {
          const value = z.object({ reason: z.string().trim().min(1).max(300).optional() }).strict().parse(input);
          return sendJson(response, 200, await articlesActivity.deleteArticle(id, value.reason));
        }
        const value = z.object({ key: z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/u) }).strict().parse(input);
        return sendJson(response, 200, await articlesActivity.verify(id, value.key));
      }
    }
    if (requestUrl.pathname === '/v1/nowcoder/operations') {
      if (request.method === 'GET') return sendJson(response, 200, { entries: await operations.list() });
      if (request.method === 'POST') {
        const input = operationAddSchema.parse(await readJson(request));
        return sendJson(response, 200, { entry: await operations.add(input.sourceId) });
      }
    }
    if (requestUrl.pathname === '/v1/nowcoder/operations/search' && request.method === 'POST') {
      const input = z.object({ query: z.string().trim().min(1).max(100), limit: z.number().int().min(1).max(20).default(10) }).strict().parse(await readJson(request));
      return sendJson(response, 200, await operationsActivity.search(input.query, input.limit));
    }
    const operationAction = requestUrl.pathname.match(/^\/v1\/nowcoder\/operations\/(ops-[a-f0-9]{12})\/(account|context|publish|verify)$/u);
    if (operationAction && request.method === 'POST') {
      const input = await readJson(request);
      const result = operationAction[2] === 'account' ? (() => { z.object({}).strict().parse(input); return operationsActivity.account(operationAction[1]!); })()
        : operationAction[2] === 'context'
        ? operationsActivity.context(operationAction[1]!, z.object({ maxPages: z.number().int().min(1).max(3).default(1) }).strict().parse(input).maxPages)
        : operationAction[2] === 'verify' ? (() => {
          const value = z.object({ key: z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/u), maxPages: z.number().int().min(1).max(3).default(1) }).strict().parse(input);
          return operationsActivity.verify(operationAction[1]!, value.key, value.maxPages);
        })()
        : operationsActivity.publish(operationAction[1]!, input);
      return sendJson(response, 200, await result);
    }
    if (requestUrl.pathname === '/v1/nowcoder/operations/publishing') {
      if (request.method === 'GET') return sendJson(response, 200, await publishingControl.status());
      if (request.method === 'PUT') return sendJson(response, 200, await publishingControl.configure(await readJson(request)));
    }
    if (requestUrl.pathname === '/v1/nowcoder/operations/publishing/resume' && request.method === 'POST') {
      if (operationsActivity.busy || operationsTransport.busy || articlesActivity.busy || articleTransport.busy) throw new HttpError(409, 'OPERATIONS_BUSY', '牛客操作仍在执行，请等待回执');
      const input = await readJson(request);
      return sendJson(response, 200, await ((await publishingControl.status()).verification?.channel === 'article'
        ? articlesActivity.resumeVerification(input) : operationsActivity.resumeVerification(input)));
    }
    const operationMatch = requestUrl.pathname.match(/^\/v1\/nowcoder\/operations\/([^/]+)$/u);
    if (operationMatch?.[1]) {
      const id = operationMatch[1];
      if (request.method === 'GET') {
        if (requestUrl.searchParams.get('brief') === '1') return sendJson(response, 200, await operations.brief(id));
        const entry = await operations.get(id);
        if (!entry) throw new HttpError(404, 'OPERATIONS_NOT_FOUND', '运营记录不存在');
        return sendJson(response, 200, { entry });
      }
      if (request.method === 'PUT') {
        const input = operationUpdateSchema.parse(await readJson(request));
        if (operationsActivity.isPublishing(id)) throw new HttpError(409, 'OPERATIONS_BUSY', '该帖发送仍在执行，请等待回执');
        return sendJson(response, 200, { entry: await operations.update(id, input) });
      }
    }

    const nowcoderSessionMatch = requestUrl.pathname.match(
      /^\/v1\/nowcoder\/search-sessions\/([^/]+)$/u,
    );
    const nowcoderRunMatch = requestUrl.pathname.match(/^\/v1\/nowcoder\/runs\/([^/]+)$/u);
    const nowcoderCancelMatch = requestUrl.pathname.match(
      /^\/v1\/nowcoder\/runs\/([^/]+)\/cancel$/u,
    );
    const nowcoderRetryMatch = requestUrl.pathname.match(
      /^\/v1\/nowcoder\/runs\/([^/]+)\/retry$/u,
    );

    if (request.method === 'POST' && requestUrl.pathname === '/v1/nowcoder/search-sessions') {
      const { controller } = requireDirectedHttp();
      return await directedRoute(async () => {
        const input = nowcoderSearchPreviewRequestSchema.parse(await readJson(request));
        const session = await controller.create(input);
        return sendJson(
          response,
          201,
          nowcoderSearchPreviewResponseSchema.parse({ session }),
        );
      });
    }
    if (request.method === 'GET' && nowcoderSessionMatch?.[1]) {
      const { store } = requireDirectedHttp();
      const id = directedRouteId(nowcoderSessionMatch[1]);
      const session = store.getSession(id);
      if (!session) {
        throw new HttpError(
          404,
          'NOWCODER_SESSION_NOT_FOUND',
          '牛客搜索会话不存在',
        );
      }
      return sendJson(response, 200, nowcoderSearchPreviewResponseSchema.parse({ session }));
    }
    if (request.method === 'POST' && requestUrl.pathname === '/v1/nowcoder/runs') {
      const { store, service } = requireDirectedHttp();
      return await directedRoute(async () => {
        const input = nowcoderDirectedStartRequestSchema.parse(await readJson(request));
        if (!store.getSession(input.searchSessionId)) {
          throw new HttpError(
            404,
            'NOWCODER_SESSION_NOT_FOUND',
            '牛客搜索会话不存在',
          );
        }
        const result = await service.startRun(input);
        return sendJson(
          response,
          result.created ? 202 : 200,
          nowcoderDirectedStartResponseSchema.parse({ run: result.run }),
        );
      });
    }
    if (request.method === 'GET' && nowcoderRunMatch?.[1]) {
      const { store } = requireDirectedHttp();
      const id = directedRouteId(nowcoderRunMatch[1]);
      const run = store.getRun(id);
      if (!run) {
        throw new HttpError(404, 'NOWCODER_RUN_NOT_FOUND', '牛客定向运行不存在');
      }
      return sendJson(response, 200, nowcoderDirectedStartResponseSchema.parse({ run }));
    }
    if (request.method === 'POST' && nowcoderCancelMatch?.[1]) {
      const { store, service } = requireDirectedHttp();
      return await directedRoute(async () => {
        const id = directedRouteId(nowcoderCancelMatch[1]!);
        const input = nowcoderDirectedCancelRequestSchema.parse(await readJson(request));
        const current = store.getRun(id);
        if (!current) {
          throw new HttpError(404, 'NOWCODER_RUN_NOT_FOUND', '牛客定向运行不存在');
        }
        if (current.attempt !== input.attempt) {
          throw new HttpError(
            409,
            'NOWCODER_ATTEMPT_STALE',
            '牛客定向运行尝试已过期',
          );
        }
        const run = await service.cancelRun(id, input.attempt);
        return sendJson(
          response,
          200,
          nowcoderDirectedCancelResponseSchema.parse({ run }),
        );
      });
    }
    if (request.method === 'POST' && nowcoderRetryMatch?.[1]) {
      const { store, service } = requireDirectedHttp();
      return await directedRoute(async () => {
        const id = directedRouteId(nowcoderRetryMatch[1]!);
        const input = nowcoderDirectedRetryRequestSchema.parse(await readJson(request));
        if (!store.getRun(id)) {
          throw new HttpError(404, 'NOWCODER_RUN_NOT_FOUND', '牛客定向运行不存在');
        }
        const result = await service.retryRun(id, input);
        return sendJson(
          response,
          result.created ? 202 : 200,
          nowcoderDirectedRetryResponseSchema.parse({ run: result.run }),
        );
      });
    }

    if (request.method === 'POST' && requestUrl.pathname === '/v1/jobs') {
      const input = createJobSchema.parse(await readJson(request));
      const inputSource = descriptorForHost(new URL(input.url).hostname)?.id;
      if ((inputSource === 'nowcoder' || inputSource === 'github') && input.materialKind !== 'nowcoder-hot') requireCandidateIndex();
      const artifactBuildId = inputSource === 'zsxq'
        ? await refreshArtifactBuildId()
        : undefined;
      if (
        inputSource === 'zsxq'
        && !extensionCanCollectZsxq(extensionSocket, artifactBuildId)
      ) {
        throw new HttpError(
          409,
          'EXTENSION_UPDATE_REQUIRED',
          `知识星球完整正文采集要求扩展版本至少为 ${ZSXQ_COMPLETE_CONTENT_MINIMUM_EXTENSION_VERSION}、具备完整性能力标识，且构建与当前磁盘产物一致`,
        );
      }
      if (input.batchId && input.planId) {
        try {
          await collectionPlans?.assertJobAttempt(input.batchId, input.planId, input.attempt);
        } catch (error) {
          throw new HttpError(
            409,
            'STALE_PLAN_ATTEMPT',
            error instanceof Error ? error.message : '固定采集计划尝试已过期',
          );
        }
      }
      const job = await jobs.create({
        url: input.url,
        requestedBy: input.requestedBy,
        ...(input.materialKind ? { materialKind: input.materialKind } : {}),
        ...(input.id
          ? { id: input.id }
          : input.batchId
            ? {
                id: input.attempt
                  ? `${input.batchId}-${input.attempt}-${stableContentId(input.url)}`
                  : `${input.batchId}-${stableContentId(input.url)}`,
              }
            : {}),
        ...(input.batchId ? { batchId: input.batchId } : {}),
        ...(input.planId ? { planId: input.planId } : {}),
        ...(input.attempt ? { planAttempt: input.attempt } : {}),
      });
      try {
        await collectionPlans?.onJobCreated(job);
      } catch (error) {
        // 在计划预检与 JobStore 落盘之间可能恰好发生重连换代。
        // 二次原子校验是最终权威；旧代任务绝不回传 202。
        if (job.status === 'queued') {
          const failed = await jobs.transition(job.id, 'failed', {
            errorCode: 'STALE_PLAN_ATTEMPT',
            errorMessage: error instanceof Error ? error.message : '固定采集计划尝试已过期',
          }).catch(() => undefined);
          if (failed) {
            publishDurableJobNotice(failed);
            await notifyJobTerminal(failed);
          }
        }
        throw new HttpError(
          409,
          'STALE_PLAN_ATTEMPT',
          error instanceof Error ? error.message : '固定采集计划尝试已过期',
        );
      }
      if (input.sinks?.length) sinkOverrides.set(job.id, input.sinks);
      sendJson(response, 202, job);
      if (job.requestedBy !== 'extension') await dispatch(job);
      return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/v1/plans/status') {
      if (!collectionPlans) {
        throw new HttpError(409, 'COLLECTION_PLANS_UNAVAILABLE', planStoreError ?? '固定采集计划不可用');
      }
      return sendJson(response, 200, {
        ...collectionPlans.status(),
        directedRunActive: hasActiveDirectedRun(),
      });
    }
    if ((request.method === 'GET' || request.method === 'PUT') && requestUrl.pathname === '/v1/plans/nowcoder-schedule') {
      if (!nowcoderSchedule || !collectionPlans) throw new HttpError(409, 'COLLECTION_PLANS_UNAVAILABLE', planStoreError ?? '牛客调度配置不可用');
      return sendJson(response, 200, request.method === 'GET' ? nowcoderSchedule.settings()
        : await nowcoderSchedule.configure(nowcoderScheduleConfigSchema.parse(await readJson(request))));
    }
    if (request.method === 'GET' && requestUrl.pathname === '/v1/plans/batches') {
      if (!collectionPlans) {
        throw new HttpError(409, 'COLLECTION_PLANS_UNAVAILABLE', planStoreError ?? '固定采集计划不可用');
      }
      const limit = z.coerce.number().int().min(1).max(100).parse(
        requestUrl.searchParams.get('limit') ?? '20',
      );
      const rawPlanId = requestUrl.searchParams.get('planId');
      const planId = rawPlanId === null ? undefined : z.enum(COLLECTION_PLAN_IDS).parse(rawPlanId);
      return sendJson(response, 200, {
        batches: collectionPlans.batches(limit, planId),
      });
    }
    if (request.method === 'POST' && requestUrl.pathname === '/v1/plans/run') {
      if (!collectionPlans) {
        throw new HttpError(409, 'COLLECTION_PLANS_UNAVAILABLE', planStoreError ?? '固定采集计划不可用');
      }
      const input = z.object({
        planId: z.enum(COLLECTION_PLAN_IDS),
        force: z.boolean().optional(),
        nowcoderReviewOnly: z.literal(true).optional(),
        nowcoderCompanies: z.array(z.enum(NOWCODER_SCHEDULE_COMPANIES)).min(1).max(5).optional(),
        zsxqMode: z.enum(['daily-ledger', 'owner-history']).optional(),
        zsxqDateRange: zsxqDateRangeSchema.optional(),
      }).strict().superRefine((value, context) => {
        if ((value.nowcoderReviewOnly || value.nowcoderCompanies) && value.planId !== 'nowcoder-agent-market') {
          context.addIssue({ code: 'custom', path: ['nowcoderReviewOnly'], message: '只有牛客面经计划支持待审核模式与公司筛选' });
        }
        if (value.nowcoderCompanies && (!value.nowcoderReviewOnly || new Set(value.nowcoderCompanies).size !== value.nowcoderCompanies.length)) {
          context.addIssue({ code: 'custom', path: ['nowcoderCompanies'], message: '公司筛选需要待审核模式且不能重复' });
        }
        if (value.zsxqMode && value.planId !== 'zsxq-chen-teacher') {
          context.addIssue({
            code: 'custom',
            path: ['zsxqMode'],
            message: '只有知识星球计划支持逐日或历史模式',
          });
        }
      }).parse(await readJson(request));
      if (input.planId === 'nowcoder-agent-market') requireCandidateIndex();
      if (input.planId === 'zsxq-chen-teacher') await refreshArtifactBuildId();
      return sendJson(response, 202, await collectionPlans.run(
        input.planId,
        {
          ...(input.force === undefined ? {} : { force: input.force }),
          ...(input.nowcoderReviewOnly ? { nowcoderReviewOnly: true as const } : {}),
          ...(input.nowcoderCompanies ? { nowcoderCompanies: input.nowcoderCompanies } : {}),
          ...(input.zsxqMode ? { zsxqMode: input.zsxqMode } : {}),
          ...(input.zsxqDateRange ? { zsxqDateRange: input.zsxqDateRange } : {}),
        },
      ));
    }
    if (request.method === 'GET' && requestUrl.pathname === '/v1/fe-journey/status') {
      return sendJson(response, 200, feJourneyCollector.status());
    }
    if (request.method === 'POST' && requestUrl.pathname === '/v1/fe-journey/collect') {
      requireCandidateIndex();
      const input = runFeJourneySchema.parse(await readJson(request));
      if (!feJourneyCollector.status().enabled) {
        const status = feJourneyCollector.status();
        throw new HttpError(
          409,
          'FE_JOURNEY_DISABLED',
          status.error ?? '本机未启用固定 fe-journey 收件箱，定时采集保持关闭',
        );
      }
      return sendJson(response, 200, await runFeJourney(input));
    }
    if (request.method === 'GET' && requestUrl.pathname === '/v1/library') {
      return sendJson(response, 200, { entries: await listLibrary(config.libraryRoot) });
    }
    if (request.method === 'GET' && requestUrl.pathname === '/v1/library/zsxq-index') {
      return sendJson(response, 200, { entries: await loadZsxqLibraryIndex(config.libraryRoot) });
    }
    if (request.method === 'GET' && requestUrl.pathname === '/v1/library/entry') {
      const id = requestUrl.searchParams.get('id')?.trim() ?? '';
      if (!id) throw new HttpError(400, 'INVALID_REQUEST', '缺少条目 id');
      const entry = await readEntry(config.libraryRoot, id);
      // 索引里有、文件没了也算「找不到」——绝不返回一片空白让用户以为内容就是空的。
      if (!entry) throw new HttpError(404, 'ENTRY_NOT_FOUND', '这一条已经不在本机知识库里了');
      return sendJson(response, 200, entry);
    }
    if (request.method === 'POST' && requestUrl.pathname === '/v1/library/sync') {
      const input = syncLibrarySchema.parse(await readJson(request));
      const ids = input.pending ? await pendingIds(config.libraryRoot) : input.ids ?? [];
      const outcome = await syncEntries(
        config.libraryRoot,
        ids,
        source => router.syncTarget(source),
      );
      return sendJson(response, 200, outcome);
    }
    if (request.method === 'POST' && requestUrl.pathname === '/v1/library/delete') {
      requireCandidateIndex();
      const input = deleteLibrarySchema.parse(await readJson(request));
      const removeCandidates = (ids: readonly string[]): Promise<void> =>
        candidateIndex?.remove(ids) ?? Promise.resolve();
      // 「清空」必须显式请求，绝不把「没传 ids」理解成「删全部」。
      const outcome = input.all
        ? await clearLibrary(config.libraryRoot, removeCandidates)
        : await deleteEntries(config.libraryRoot, input.ids ?? [], removeCandidates);
      return sendJson(response, 200, outcome);
    }
    if (request.method === 'POST' && requestUrl.pathname === '/v1/reveal') {
      const input = revealSchema.parse(await readJson(request));
      const path = await verifiedRevealPath(
        [config.libraryRoot, ...router.revealRoots()],
        input.path,
      );
      await reveal(path);
      return sendJson(response, 200, { ok: true });
    }
    if (request.method === 'GET' && jobMatch?.[1]) {
      const job = jobs.get(decodeURIComponent(jobMatch[1]));
      if (!job) throw new HttpError(404, 'JOB_NOT_FOUND', '任务不存在');
      return sendJson(response, 200, job);
    }
    throw new HttpError(404, 'NOT_FOUND', '接口不存在');
    } finally { if (externalConflict) externalOperations--; }
  };

  const server = createServer((request, response) => {
    void trackOperation(route(request, response).catch(error => {
      const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500;
      const code = error instanceof HttpError ? error.code : error instanceof z.ZodError ? 'INVALID_REQUEST' : 'INTERNAL_ERROR';
      const message = error instanceof Error ? error.message : '未知错误';
      sendJson(response, status, { error: { code, message } });
    }));
  });

  const websocketServer = attachExtensionWebSocket({
    server,
    access,
    onConnection: (socket, authorization) => {
      // Health is only a hint. Recheck vacancy synchronously at connection
      // admission so a delayed recovery cannot replace a newer live collector.
      if (authorization.claimVacant && extensionSocket?.readyState === WebSocket.OPEN) {
        socket.close(EXTENSION_REPLACED_CLOSE_CODE, EXTENSION_REPLACED_CLOSE_REASON);
        return;
      }
      if (authorization.bootstrapToken) {
        socket.send(
          JSON.stringify(
            envelope(
              'bridge.authorized',
              'authorization',
              bridgeAuthorizedPayloadSchema.parse({ token: authorization.bootstrapToken }),
            ),
          ),
        );
      }
      if (authorization.channel === 'articles') {
        if (articleSocket && articleSocket.readyState === WebSocket.OPEN) {
          articleTransport.disconnect(articleSocket);
          outreachTransport.disconnect(articleSocket);
          articleSocket.close(EXTENSION_REPLACED_CLOSE_CODE, EXTENSION_REPLACED_CLOSE_REASON);
        }
        articleSocket = socket;
        articleReady = false;
      } else {
      if (extensionSocket && extensionSocket.readyState === WebSocket.OPEN) {
        operationsTransport.disconnect(extensionSocket);
        articleTransport.disconnect(extensionSocket);
        extensionSocket.close(
          EXTENSION_REPLACED_CLOSE_CODE,
          EXTENSION_REPLACED_CLOSE_REASON,
        );
      }
      extensionSocket = socket;
      restartHandoffSocket = restartPending ? socket : undefined;
      restartHandoffReady = false;
      extensionReady = false;
      extensionVersion = undefined;
      extensionBuildId = undefined;
      }
      let messageQueue: Promise<void> = Promise.resolve();
      let policyViolated = false;
      const rejectInvalidMessage = (error: unknown): void => {
        if (policyViolated) return;
        policyViolated = true;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify(
              envelope('protocol.error', 'protocol', {
                code: 'INVALID_MESSAGE',
                message: error instanceof Error ? error.message : '消息无效',
              }),
            ),
          );
          socket.close(1008, 'invalid protocol message');
        }
      };
      socket.on('message', data => {
        // hello 处理链会下发 plan.collect 并等待 plan.started；若确认消息也排在同一
        // 串行队列后面，就会形成自锁。接单确认只触碰 attempt fence 与内存 waiter，
        // 可安全地作为唯一的队外控制消息处理。
        let planStartAck = false;
        try {
          planStartAck = (JSON.parse(messageText(data)) as { type?: unknown }).type === 'plan.started';
        } catch {
          // 无效 JSON 仍交给串行处理路径生成统一协议错误。
        }
        if (planStartAck) {
          void trackOperation(handleSocketMessage(socket, data)).catch(rejectInvalidMessage);
          return;
        }
        messageQueue = trackOperation(messageQueue
          .then(() => handleSocketMessage(socket, data))
          .catch(rejectInvalidMessage));
      });
      socket.once('close', () => {
        operationsTransport.disconnect(socket);
        articleTransport.disconnect(socket);
        outreachTransport.disconnect(socket);
        if (articleSocket === socket) { articleSocket = undefined; articleReady = false; setImmediate(maybeRestart); }
        if (extensionSocket === socket) {
          extensionSocket = undefined;
          if (restartHandoffSocket === socket) restartHandoffSocket = undefined;
          restartHandoffReady = false;
          extensionReady = false;
          extensionVersion = undefined;
          extensionBuildId = undefined;
          // 不等下一轮（生产默认 10 分钟）更新检查；短暂断连就是旧进程退出的窗口。
          setImmediate(maybeRestart);
        }
      });
    },
  });

  server.listen(config.port, config.host);
  await once(server, 'listening');
  let feJourneyTimer: NodeJS.Timeout | undefined;
  if (options.enableFeJourneyScheduler && feJourneyCollector.status().enabled) {
    const runScheduledCollection = (): void => {
      if (closing) return;
      // Scheduled FeJourney work must never open browser tabs without a visible user-owned run.
      // Nowcoder remains available through the explicit fixed/directed/manual plugin flows.
      void trackOperation(runFeJourney({ nowcoder: false, github: true }).catch(error => {
        console.warn(`[fe-journey] 定时采集失败：${error instanceof Error ? error.message : error}`);
      }));
    };
    runScheduledCollection();
    feJourneyTimer = setInterval(
      runScheduledCollection,
      options.feJourneyCheckIntervalMs ?? 15 * 60_000,
    );
    feJourneyTimer.unref?.();
  }
  let collectionPlanTimer: NodeJS.Timeout | undefined;
  if (options.enableCollectionPlanScheduler && collectionPlans) {
    collectionPlanTimer = setInterval(() => {
      if (closing || operationsWorkflow.busy) return;
      void trackOperation(collectionPlans.runDuePlans().catch(error => {
        console.warn(`[plans] 到期检查失败：${error instanceof Error ? error.message : error}`);
      }));
    }, options.collectionPlanCheckIntervalMs ?? 15 * 60_000);
    collectionPlanTimer.unref?.();
  }
  /*
   * 补推巡检（2026-12-09）：采集内容提交进本机仓库却没推上 GitHub 时，云端 Agent 看不到，
   * 以前要等第二天采集才顺带推上去、中间没有任何提醒。这里每 10 分钟补推一次，
   * 推不上去超过 15 分钟就弹系统通知。
   */
  let pushWatchdogTimer: NodeJS.Timeout | undefined;
  if (options.enableCollectionPlanScheduler) {
    const pushWatchdog = new PendingPushWatchdog({
      targets: () => router.pushTargets(),
      onRecovered: targetId => markPushedEntries(config.libraryRoot, targetId),
      notify: (title, message) => macSystemNotify(title, message),
    });
    const runPushWatchdog = () => {
      if (closing) return;
      void trackOperation(pushWatchdog.tick().catch(error => {
        console.warn(`[push] 补推巡检失败：${error instanceof Error ? error.message : error}`);
      }));
    };
    pushWatchdogTimer = setInterval(runPushWatchdog, options.pushWatchdogIntervalMs ?? 10 * 60_000);
    pushWatchdogTimer.unref?.();
  }
  let outreachTimer: NodeJS.Timeout | undefined;
  if (options.enableCollectionPlanScheduler) {
    outreachTimer = setInterval(() => {
      if (closing || updateCheckInFlight || restartPending || outreachBusy()) return;
      void trackOperation(outreach.tick().then(result => {
        if (result.outcome !== 'idle' && result.outcome !== 'disabled') console.warn(`[outreach] ${result.outcome}：${result.detail}`);
      }).catch(error => {
        console.warn(`[outreach] 检查失败：${error instanceof Error ? error.message : error}`);
      }));
    }, options.outreachCheckIntervalMs ?? 15 * 60_000);
    outreachTimer.unref?.();
  }
  const address = server.address() as AddressInfo;
  const url = `http://${config.host}:${address.port}`;
  let closePromise: Promise<void> | undefined;
  const closeFailedError = new Error(SERVER_CLOSE_FAILED_MESSAGE);
  return {
    url,
    wsUrl: `ws://${config.host}:${address.port}/v1/extension`,
    close() {
      closePromise ??= (async () => {
        closing = true;
        operationsTransport.disconnect();
        articleTransport.disconnect();
        outreachTransport.disconnect();
        if (updateTimer) clearInterval(updateTimer);
        // 服务已经明确进入关闭流程，不再等待外部更新命令优雅退出；立即收掉整棵树，
        // 否则忽略 TERM 的 git/npm 孙进程会反过来卡住 Node 的自然退出。
        terminateActiveToolProcesses('SIGKILL');
        if (feJourneyTimer) clearInterval(feJourneyTimer);
        if (collectionPlanTimer) clearInterval(collectionPlanTimer);
        if (outreachTimer) clearInterval(outreachTimer);
        if (pushWatchdogTimer) clearInterval(pushWatchdogTimer);
        for (const socket of websocketServer.clients) socket.close(1001, 'server shutdown');
        const websocketClosed = new Promise<void>(resolveClosed => {
          websocketServer.close(() => resolveClosed());
        });
        const serverClosed = server.listening ? once(server, 'close').then(() => undefined) : Promise.resolve();
        server.close();
        // 先等所有入口彻底关闭，保证不会再登记新操作；再排空关闭前已经接收的工作。
        let cleanupFailed = false;
        const endpointResults = await Promise.allSettled([serverClosed, websocketClosed]);
        if (endpointResults.some(result => result.status === 'rejected')) cleanupFailed = true;
        try {
          await drainActiveOperations();
          await operationsWorkflow.drain();
        } catch {
          cleanupFailed = true;
        }
        try {
          await directedService?.close();
        } catch {
          cleanupFailed = true;
        }
        try {
          restartIntent?.release();
        } catch {
          cleanupFailed = true;
        } finally {
          restartIntent = undefined;
        }
        try {
          await artifactReaders.close();
        } catch {
          cleanupFailed = true;
        }
        if (cleanupFailed) throw closeFailedError;
      })();
      return closePromise;
    },
  };
}
