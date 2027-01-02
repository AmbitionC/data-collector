import {
  APP_VERSION,
  NOWCODER_ARTICLE_CAPABILITY,
  COLLECTOR_CHANNEL_CLAIM_CAPABILITY,
  INVEST_OUTREACH_CAPABILITY,
  outreachActionSchema,
  outreachResultSchema,
  type OutreachAction,
  type OutreachResult,
  articleActionSchema,
  articleResultSchema,
  connectionRoleSchema,
  type ArticleAction,
  type ArticleResult,
  type BrowserFamily,
  type ConnectionRole,
  NOWCODER_HOT_MATERIAL_CAPABILITY,
  NOWCODER_OPERATIONS_CAPABILITY,
  NOWCODER_BROWSER_OPERATIONS_CAPABILITY,
  nowcoderOperationActionSchema,
  commentAccountProbeSchema,
  nowcoderOperationResultSchema,
  type NowcoderOperationAction,
  type NowcoderOperationResult,
  JOB_STATUSES,
  EXTENSION_REPLACED_CLOSE_CODE,
  EXTENSION_REPLACED_CLOSE_REASON,
  NOWCODER_DETAIL_CAPABILITY,
  ZSXQ_COMPLETE_CONTENT_CAPABILITY,
  bridgeAuthorizedPayloadSchema,
  collectionPlanAttemptSchema,
  nowcoderScheduleConfigSchema,
  jobCancelPayloadSchema,
  jobCollectPayloadSchema,
  jobFailedPayloadSchema,
  jobSavedPayloadSchema,
  planCollectPayloadSchema,
  wsEnvelopeSchema,
  type CollectionPlanAttempt,
  type CollectionPlanId,
  type JobRecord,
  type NowcoderDirectedRunAttempt,
  type NowcoderScheduleConfig,
  type ZsxqCollectionMode,
  type ZsxqDateRange,
  type ZsxqLibraryIndexEntry,
} from '@data-collector/shared';

export interface ExtensionStorage {
  get(keys?: string | string[] | Record<string, unknown>): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface SocketLike {
  readyState: number;
  addEventListener(type: string, listener: (event: {
    data?: string;
    code?: number;
    reason?: string;
  }) => void): void;
  send(value: string): void;
  close(): void;
}

interface ConnectionDependencies {
  storage: ExtensionStorage;
  extensionId: string;
  browserFamily?: BrowserFamily;
  socketFactory: (url: string) => SocketLike;
  fetch: typeof fetch;
  setInterval: (callback: () => void, milliseconds: number) => unknown;
  clearInterval: (handle: unknown) => void;
  setTimeout: (callback: () => void, milliseconds: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface DirectedRemoteJobOwnership {
  directedRunId: string;
  directedRunAttempt: NowcoderDirectedRunAttempt;
}

export interface NowcoderReviewPlanOptions {
  nowcoderReviewOnly: true;
  nowcoderCompanies?: NowcoderScheduleConfig['companies'];
}

function scheduleConfiguration(input: unknown): NowcoderScheduleConfig {
  const parsed = nowcoderScheduleConfigSchema.safeParse(input);
  if (!parsed.success) throw new Error('牛客调度配置响应无效；需要已知公司和仅待审核模式');
  return parsed.data;
}

type CollectHandler = (
  requestId: string,
  url: string,
  interactive: boolean,
  ownership?: DirectedRemoteJobOwnership,
) => void | Promise<void>;
type CancelHandler = (
  requestId: string,
  directedRunId: string,
  directedRunAttempt: NowcoderDirectedRunAttempt,
) => void | Promise<void>;
type JobAcknowledgedHandler = (requestId: string) => void | Promise<void>;
type PlanCollectHandler = (
  requestId: string,
  payload: {
    batchId: string;
    planId: CollectionPlanId;
    attempt: CollectionPlanAttempt;
    force?: boolean;
    zsxqMode?: ZsxqCollectionMode;
    zsxqDateRange?: ZsxqDateRange;
    targetDays?: string[];
    resumeCursor?: string;
  },
) => void | Promise<void>;

const DEFAULT_PORT = 17321;
const PLAN_REJECTIONS_MINIMUM_BRIDGE_VERSION = '0.4.11';
const PLAN_REJECTION_DETAILS_MINIMUM_BRIDGE_VERSION = '0.4.29';

function versionAtLeast(actual: string | undefined, minimum: string): boolean {
  if (!actual) return false;
  const parse = (value: string) => value.split('.').slice(0, 3).map(part => Number.parseInt(part, 10));
  const left = parse(actual);
  const right = parse(minimum);
  if (left.length !== 3 || right.length !== 3 || [...left, ...right].some(Number.isNaN)) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index]! !== right[index]!) return left[index]! > right[index]!;
  }
  return true;
}

interface ConnectionTransition {
  generation: number;
  values: Record<string, unknown>;
}

interface JobTerminalNotice {
  status: 'saved' | 'failed';
  attempt?: CollectionPlanAttempt;
  message?: string;
}

interface JobTerminalWaiter {
  expectedAttempt?: CollectionPlanAttempt;
  resolve: () => void;
  reject: (error: Error) => void;
  timeoutHandle?: unknown;
  settled: boolean;
}

// Image downloads, repository writes and delivery sync all finish before Bridge emits the durable
// terminal acknowledgement. Real ZSXQ posts with remote media can legitimately take over a minute;
// keep this below the 30-minute plan deadline while leaving enough room for slow attachment hosts.
const JOB_TERMINAL_ACK_TIMEOUT_MS = 10 * 60_000;
const RECENT_JOB_TERMINAL_LIMIT = 100;

export class BridgeConnection {
  /** 区分同一 worker 的 WebSocket 重连与 Service Worker 真正重启。 */
  private readonly runtimeId = crypto.randomUUID();
  private socket: SocketLike | undefined;
  private pingTimer: unknown;
  private reconnectTimer: unknown;
  private reconnectAttempt = 0;
  private collectHandler: CollectHandler | undefined;
  private cancelHandler: CancelHandler | undefined;
  private jobAcknowledgedHandler: JobAcknowledgedHandler | undefined;
  private planCollectHandler: PlanCollectHandler | undefined;
  private operationsHandler: ((action: NowcoderOperationAction, dispatchedAt: number) => Promise<NowcoderOperationResult>) | undefined;
  private readonly operationsRequests = new Map<string, Promise<NowcoderOperationResult>>();
  private articleHandler: ((action: ArticleAction) => Promise<ArticleResult>) | undefined;
  private readonly articleRequests = new Map<string, { signature: string; kind: ArticleAction['kind']; result: Promise<ArticleResult> }>();
  private activeOperations = 0;
  private activeArticles = 0;
  private outreachHandler: ((action: OutreachAction) => Promise<OutreachResult>) | undefined;
  private readonly outreachRequests = new Map<string, { signature: string; result: Promise<OutreachResult> }>();
  private connectionRole: ConnectionRole = 'collector';
  private roleChanging = false;
  private stopped = false;
  private startPromise: Promise<void> | undefined;
  private generation = 0;
  private latestTransition: ConnectionTransition | undefined;
  private latestJobTransition: ConnectionTransition | undefined;
  private tokenInvalidation: Promise<void> | undefined;
  private ignoreStoredToken = false;
  private reconnectSuppressed = false;
  private bridgeVersion: string | undefined;
  private bridgeCapabilities = new Set<string>();
  /** WebSocket 终态可能比调用方注册 waiter 更快，保留一个有界抢先回执缓存。 */
  private readonly recentJobTerminals = new Map<string, JobTerminalNotice>();
  private readonly jobTerminalWaiters = new Map<string, Set<JobTerminalWaiter>>();
  private readonly activeCollects = new Map<string, { handlers: number; terminalSent: boolean }>();

  constructor(private readonly dependencies: ConnectionDependencies) {}

  onCollect(handler: CollectHandler): void {
    this.collectHandler = handler;
  }

  onCancel(handler: CancelHandler): void {
    this.cancelHandler = handler;
  }

  onJobAcknowledged(handler: JobAcknowledgedHandler): void {
    this.jobAcknowledgedHandler = handler;
  }

  onPlanCollect(handler: PlanCollectHandler): void {
    this.planCollectHandler = handler;
  }

  onOperations(handler: (action: NowcoderOperationAction, dispatchedAt: number) => Promise<NowcoderOperationResult>): void {
    this.operationsHandler = handler;
  }

  setArticleHandler(handler: (action: ArticleAction) => Promise<ArticleResult>): void {
    this.articleHandler = handler;
  }

  setOutreachHandler(handler: (action: OutreachAction) => Promise<OutreachResult>): void {
    this.outreachHandler = handler;
  }

  get busy(): boolean {
    return this.roleChanging || this.activeCollects.size > 0 || this.activeOperations > 0 || this.activeArticles > 0;
  }

  async setConnectionRole(raw: ConnectionRole): Promise<void> {
    const role = connectionRoleSchema.parse(raw);
    if (this.roleChanging || this.busy) throw new Error('浏览器操作进行中，请完成后再保存连接角色');
    this.roleChanging = true;
    try {
      // Fence incoming work before the asynchronous settings write. Request caches survive roles.
      this.stop();
      await this.startPromise;
      try {
        await this.dependencies.storage.set({ connectionRole: role });
      } catch (error) {
        // A failed save retains the old stored role and restores its connection.
        await this.startConnection({ force: true, preserveVacancyClaim: true });
        throw error;
      }
      this.connectionRole = role;
      await this.startConnection({ force: true });
    } finally {
      this.roleChanging = false;
    }
  }

  async start(options: { force?: boolean } = {}): Promise<void> {
    if (this.roleChanging) return;
    await this.startConnection(options);
  }

  private async startConnection(options: { force?: boolean; preserveVacancyClaim?: boolean }): Promise<void> {
    const force = options.force === true;
    if (force && !options.preserveVacancyClaim) this.reconnectSuppressed = false;
    this.stopped = false;
    if (this.startPromise) {
      await this.startPromise;
      if (force && this.reconnectSuppressed) {
        if (!options.preserveVacancyClaim) this.reconnectSuppressed = false;
        await this.startConnection(options);
      }
      return;
    }
    const startPromise = this.startOnce(force, options.preserveVacancyClaim === true);
    this.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) this.startPromise = undefined;
    }
  }

  async retry(): Promise<void> {
    await this.start({ force: true });
  }

  /** 尽力刷新「去向/分类」路由缓存；失败忽略（连接问题由 WebSocket 反映）。 */
  private async refreshRouting(port: number): Promise<{ trustedExtensionId?: unknown; collectorChannelOccupied?: unknown; articleRuntime?: unknown } | undefined> {
    try {
      // 必须先取成局部变量再调用：写成 this.dependencies.fetch(...) 会把 dependencies
      // 当作 fetch 的接收者，浏览器抛 Illegal invocation，又被下面的 catch 吞掉，
      // 表现为「改了 Bridge 配置必须重装扩展」。
      const fetcher = this.dependencies.fetch;
      const response = await fetcher(`http://127.0.0.1:${port}/health`);
      if (!response.ok) return;
      const health = (await response.json()) as {
        version?: unknown;
        bridgeCapabilities?: unknown;
        routing?: unknown;
        update?: unknown;
        buildId?: unknown;
        directedRunActive?: unknown;
        trustedExtensionId?: unknown;
        collectorChannelOccupied?: unknown;
        articleRuntime?: unknown;
      };
      await this.dependencies.storage.set({
        ...(health.routing && typeof health.routing === 'object'
          ? { routing: health.routing }
          : {}),
        // 本机服务会自己拉新代码并重新构建；扩展据此提示「有新版可加载」。
        ...(health.update && typeof health.update === 'object' ? { update: health.update } : {}),
        // 磁盘上那份产物的构建标记。和本扩展烙进来的一比就知道自己是不是最新的。
        ...(typeof health.buildId === 'string' ? { buildId: health.buildId } : {}),
        ...(typeof health.directedRunActive === 'boolean'
          ? { directedRunActive: health.directedRunActive }
          : {}),
      });
      if (typeof health.version === 'string') this.bridgeVersion = health.version;
      this.bridgeCapabilities = new Set(Array.isArray(health.bridgeCapabilities) && health.bridgeCapabilities.every(value => typeof value === 'string') ? health.bridgeCapabilities : []);
      return health;
    } catch {
      // 忽略。
    }
  }

  private async startOnce(force: boolean, preserveVacancyClaim: boolean): Promise<void> {
    const startGeneration = this.generation;
    await this.tokenInvalidation;
    const settings = await this.settings();
    const takeover = force && !preserveVacancyClaim;
    if (takeover && settings.claimOnly) {
      await this.dependencies.storage.remove('collectorClaimOnly');
      settings.claimOnly = false;
    }
    this.connectionRole = settings.role;
    // 每次建连都重新验证；health 失败时必须保守按旧 Bridge 发送。
    this.bridgeVersion = undefined;
    this.bridgeCapabilities.clear();
    // Even displaced clients must keep learning new builds. Otherwise their
    // persisted replaced state also prevents the normal automatic update.
    const recovery = !takeover && (this.reconnectSuppressed || settings.status === 'replaced' || (settings.role === 'collector' && settings.claimOnly));
    const health = settings.token || recovery ? await this.refreshRouting(settings.port) : undefined;
    if (this.socket?.readyState === 0 || this.socket?.readyState === 1) return;
    let claimVacant = false;
    if (recovery) {
      this.reconnectSuppressed = true;
      const article = health?.articleRuntime && typeof health.articleRuntime === 'object' ? health.articleRuntime as Record<string, unknown> : undefined;
      const otherBrowser = article?.browserFamily === 'chrome' || article?.browserFamily === 'edge';
      claimVacant = !this.busy && settings.role === 'collector' && Boolean(this.dependencies.browserFamily)
        && health?.trustedExtensionId === this.dependencies.extensionId
        && this.bridgeCapabilities.has(COLLECTOR_CHANNEL_CLAIM_CAPABILITY)
        && health?.collectorChannelOccupied === false
        && (settings.claimOnly || (article?.connected === true && otherBrowser && article?.browserFamily !== this.dependencies.browserFamily));
      if (!claimVacant) { await this.transition(startGeneration, { bridgeStatus: 'replaced' }); return; }
      // Persist intent before any transient status, bootstrap or socket can
      // fail. A worker restart must never turn this into a normal takeover.
      if (!settings.claimOnly) await this.dependencies.storage.set({ collectorClaimOnly: true });
      if (this.stopped) return;
    }
    // 已授权时先尽力刷新一次路由：即使当前已连接（下面会提前 return），
    // Bridge 侧改了去向/分类也能生效，不需要重装扩展。
    const generation = ++this.generation;
    const bootstrap = !settings.token;
    if (bootstrap) {
      let trustedExtensionId: string;
      try {
        const fetcher = this.dependencies.fetch;
        const response = await fetcher(
          `http://127.0.0.1:${settings.port}/health`,
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const health = (await response.json()) as {
          version?: unknown;
          bridgeCapabilities?: unknown;
          trustedExtensionId?: unknown;
          routing?: unknown;
          buildId?: unknown;
          directedRunActive?: unknown;
        };
        if (typeof health.trustedExtensionId !== 'string') {
          throw new Error('Bridge health response is missing trustedExtensionId');
        }
        trustedExtensionId = health.trustedExtensionId;
        if (typeof health.version === 'string') this.bridgeVersion = health.version;
        this.bridgeCapabilities = new Set(Array.isArray(health.bridgeCapabilities) && health.bridgeCapabilities.every(value => typeof value === 'string') ? health.bridgeCapabilities : []);
        // 缓存路由说明（可选去向 + 各自分类 + 来源默认去向），供侧边栏渲染选择器。
        if (health.routing && typeof health.routing === 'object') {
          await this.dependencies.storage.set({ routing: health.routing });
        }
        if (typeof health.buildId === 'string') {
          await this.dependencies.storage.set({ buildId: health.buildId });
        }
        if (typeof health.directedRunActive === 'boolean') {
          await this.dependencies.storage.set({ directedRunActive: health.directedRunActive });
        }
      } catch {
        await this.markDisconnected(generation);
        return;
      }
      if (trustedExtensionId !== this.dependencies.extensionId) {
        this.cancelReconnect();
        await this.transition(generation, { bridgeStatus: 'identity_error' });
        return;
      }
    }
    if (!this.isCurrent(generation)) return;
    if (claimVacant && !this.bridgeCapabilities.has(COLLECTOR_CHANNEL_CLAIM_CAPABILITY)) {
      await this.transition(generation, { bridgeStatus: 'protocol_error' });
      return;
    }

    // An old Bridge ignores unknown query parameters and would steal the collector channel.
    if (settings.role === 'articles' && (!this.bridgeCapabilities.has(NOWCODER_ARTICLE_CAPABILITY)
      || !this.dependencies.browserFamily)) {
      this.cancelReconnect();
      await this.transition(generation, { bridgeStatus: 'protocol_error' });
      return;
    }

    if (!(await this.transition(generation, { bridgeStatus: 'connecting' }))) return;
    let socket: SocketLike;
    try {
      // Old Bridges ignore unknown query parameters. A distinct path makes a
      // downgrade between health and upgrade fail with404 instead of taking over.
      const path = claimVacant ? '/v1/extension/claim-collector' : '/v1/extension';
      const url = bootstrap
          ? `ws://127.0.0.1:${settings.port}${path}?bootstrap=1`
          : `ws://127.0.0.1:${settings.port}${path}?token=${encodeURIComponent(settings.token!)}`;
      socket = this.dependencies.socketFactory(`${url}${settings.role === 'articles' ? '&channel=articles' : ''}${claimVacant ? '&claim=vacant' : ''}`);
    } catch {
      await this.markDisconnected(generation);
      return;
    }
    if (!this.isCurrent(generation)) {
      socket.close();
      return;
    }
    this.socket = socket;
    let disconnected = false;
    let announced = false;
    let connectionReady: Promise<boolean> | undefined;
    const isCurrent = () =>
      this.isCurrent(generation) && !disconnected && this.socket === socket;

    const announce = async (token?: string): Promise<void> => {
      if (announced || !isCurrent()) return;
      if (token && !connectionReady) {
        connectionReady = this.transition(generation, {
          bridgeToken: token,
          bridgeStatus: 'connected',
        });
      }
      if (bootstrap && !connectionReady) return;
      connectionReady ??= this.transition(generation, { bridgeStatus: 'connected' });
      const readyCommitted = await connectionReady;
      if (token && readyCommitted) this.ignoreStoredToken = false;
      if (!readyCommitted) return;
      if (announced || !isCurrent() || socket.readyState !== 1) return;
      announced = true;
      this.reconnectSuppressed = false;
      this.reconnectAttempt = 0;
      this.cancelReconnect();
      const runningBuildId = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : undefined;
      const articleCompatible = this.bridgeCapabilities.has(NOWCODER_ARTICLE_CAPABILITY);
      this.send('extension.hello', 'extension', {
        version: APP_VERSION,
        ...(runningBuildId ? { buildId: runningBuildId } : {}),
        runtimeId: this.runtimeId,
        ...(articleCompatible && this.dependencies.browserFamily ? { browserFamily: this.dependencies.browserFamily } : {}),
        capabilities: (settings.role === 'articles'
          ? [NOWCODER_ARTICLE_CAPABILITY, ...(this.operationsHandler ? [NOWCODER_BROWSER_OPERATIONS_CAPABILITY] : []), ...(this.bridgeCapabilities.has(INVEST_OUTREACH_CAPABILITY) && this.outreachHandler ? [INVEST_OUTREACH_CAPABILITY] : [])]
          : [NOWCODER_DETAIL_CAPABILITY, ZSXQ_COMPLETE_CONTENT_CAPABILITY, NOWCODER_BROWSER_OPERATIONS_CAPABILITY])
          .sort((left, right) => left.localeCompare(right)),
      });
      this.startKeepalive();
    };

    socket.addEventListener('open', () => {
      void announce();
    });
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string' || !isCurrent()) return;
      void this.handleMessage(
        event.data,
        generation,
        isCurrent,
        token => announce(token),
      );
    });
    const disconnect = (event: { code?: number; reason?: string } = {}) => {
      if (disconnected || this.socket !== socket) return;
      const replaced =
        event.code === EXTENSION_REPLACED_CLOSE_CODE &&
        event.reason === EXTENSION_REPLACED_CLOSE_REASON;
      disconnected = true;
      this.bridgeCapabilities.clear();
      if (replaced) {
        this.reconnectSuppressed = true;
        this.cancelReconnect();
      }
      if (socket.readyState !== 3) socket.close();
      if (this.socket === socket) this.socket = undefined;
      if (this.pingTimer !== undefined) {
        this.dependencies.clearInterval(this.pingTimer);
        this.pingTimer = undefined;
      }
      const ready = connectionReady;
      const invalidateStoredToken = !replaced && !bootstrap && !announced;
      void (async () => {
        if (ready) {
          try {
            await ready;
          } catch {
            // The disconnected transition below remains authoritative.
          }
        }
        if (replaced) {
          await this.transition(generation, { bridgeStatus: 'replaced' });
          return;
        }
        if (invalidateStoredToken) await this.invalidateStoredToken();
        await this.markDisconnected(generation);
      })();
    };
    socket.addEventListener('close', disconnect);
    socket.addEventListener('error', () => disconnect());
    if (socket.readyState === 1 && !bootstrap) void announce();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.pingTimer !== undefined) {
      this.dependencies.clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    this.cancelReconnect();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  send(type: string, requestId: string, payload: unknown): void {
    if (this.connectionRole === 'articles' && !['extension.hello', 'bridge.ping', 'article.result', 'operations.result'].includes(type)) {
      throw new Error('发文连接不能发送采集或评论消息');
    }
    const socket = this.socket;
    if (socket?.readyState !== 1) throw new Error('Bridge WebSocket 未连接');
    let compatiblePayload = payload;
    if (type === 'plan.result' && typeof payload === 'object' && payload !== null) {
      const planPayload = { ...payload as Record<string, unknown> };
      // prepared 是 ZSXQ 两阶段 staging 的标识。旧/未知 Bridge 无法可靠接收
      // rejection audit；宁可让上层收敛成 attention，也绝不能删字段后假绿。
      if (
        typeof planPayload.prepared === 'boolean'
        && !versionAtLeast(this.bridgeVersion, PLAN_REJECTION_DETAILS_MINIMUM_BRIDGE_VERSION)
      ) {
        throw new Error('BRIDGE_UPDATE_REQUIRED：当前 Bridge 无法接收知识星球正文完整性审计结果');
      }
      if (!versionAtLeast(this.bridgeVersion, PLAN_REJECTIONS_MINIMUM_BRIDGE_VERSION)) {
        delete planPayload.rejections;
      }
      if (!versionAtLeast(this.bridgeVersion, PLAN_REJECTION_DETAILS_MINIMUM_BRIDGE_VERSION)) {
        delete planPayload.rejectionDetails;
      }
      compatiblePayload = planPayload;
    }
    socket.send(
      JSON.stringify({
        protocolVersion: 1,
        type,
        requestId,
        timestamp: new Date().toISOString(),
        payload: compatiblePayload,
      }),
    );
    if (type === 'job.result' || type === 'job.error') {
      const active = this.activeCollects.get(requestId);
      if (active) active.terminalSent = true;
    }
    const localStatus =
      type === 'job.progress'
        ? 'collecting'
        : type === 'job.result'
          ? 'organizing'
          : type === 'job.error'
            ? ((payload as { needsAttention?: boolean }).needsAttention ? 'needs_attention' : 'failed')
            : undefined;
    if (localStatus) {
      const generation = this.generation;
      const isCurrent = () => this.isCurrent(generation) && this.socket === socket;
      const errorMessage =
        type === 'job.error' && typeof (payload as { message?: unknown }).message === 'string'
          ? (payload as { message: string }).message
          : '';
      void this.transitionJob(generation, isCurrent, {
        lastJobId: requestId,
        lastJobStatus: localStatus,
        lastJobError: errorMessage,
      });
    }
  }

  async createJob(
    url: string,
    overrides?: {
      userCategory?: string;
      userTags?: string[];
      sinks?: string[];
      materialKind?: 'nowcoder-hot';
      batchId?: string;
      planId?: CollectionPlanId;
      attempt?: CollectionPlanAttempt;
    },
  ): Promise<{ id: string }> {
    const settings = await this.settings();
    if (!settings.token) throw new Error('浏览器扩展仍在自动连接 Bridge');
    if (overrides?.materialKind && !this.supportsHotMaterials()) throw new Error('本机服务尚未声明热帖素材支持');
    const generation = this.generation;
    const isCurrent = () => this.isCurrent(generation);
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(
      `http://127.0.0.1:${settings.port}/v1/jobs`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${settings.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          url,
          requestedBy: 'extension',
          ...(overrides?.materialKind ? { materialKind: overrides.materialKind } : {}),
          ...(overrides?.sinks?.length ? { sinks: overrides.sinks } : {}),
          ...(overrides?.batchId ? { batchId: overrides.batchId } : {}),
          ...(overrides?.planId ? { planId: overrides.planId } : {}),
          ...(overrides?.attempt ? { attempt: overrides.attempt } : {}),
        }),
      },
    );
    if (!response.ok) throw new Error(`创建采集任务失败：HTTP ${response.status}`);
    const job = (await response.json()) as { id?: unknown };
    if (typeof job.id !== 'string') throw new Error('Bridge 返回了无效任务');
    await this.transitionJob(generation, isCurrent, {
      lastJobId: job.id,
      lastJobStatus: 'queued',
      lastJobUrl: url,
      lastJobError: '',
    });
    return { id: job.id };
  }

  /**
   * 等待 Bridge 的持久化终态。WebSocket notice 是快路径；若 Bridge 恰好在
   * JobStore 落盘后、发 notice 前重启，超时时再查 JobStore，避免把成功误报失败。
   */
  waitForJobTerminal(
    jobId: string,
    expectedAttempt?: CollectionPlanAttempt,
    timeoutMs = JOB_TERMINAL_ACK_TIMEOUT_MS,
  ): Promise<void> {
    const recent = this.recentJobTerminals.get(jobId);
    if (recent) {
      this.recentJobTerminals.delete(jobId);
      const error = this.jobTerminalError(jobId, recent, expectedAttempt);
      return error ? Promise.reject(error) : Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: JobTerminalWaiter = {
        ...(expectedAttempt ? { expectedAttempt } : {}),
        resolve,
        reject,
        settled: false,
      };
      const waiters = this.jobTerminalWaiters.get(jobId) ?? new Set<JobTerminalWaiter>();
      waiters.add(waiter);
      this.jobTerminalWaiters.set(jobId, waiters);
      waiter.timeoutHandle = this.dependencies.setTimeout(() => {
        void this.recoverPersistedJobTerminal(jobId)
          .then(notice => {
            if (waiter.settled) return;
            if (notice) {
              this.recordJobTerminal(jobId, notice);
              return;
            }
            this.finishJobTerminalWaiter(
              jobId,
              waiter,
              new Error(`等待 Bridge 持久化回执超时：${jobId}`),
            );
          })
          .catch(() => {
            this.finishJobTerminalWaiter(
              jobId,
              waiter,
              new Error(`等待 Bridge 持久化回执超时：${jobId}`),
            );
          });
      }, Math.max(1, timeoutMs));
    });
  }

  private jobTerminalError(
    jobId: string,
    notice: JobTerminalNotice,
    expectedAttempt?: CollectionPlanAttempt,
  ): Error | undefined {
    if (expectedAttempt && notice.attempt !== expectedAttempt) {
      return new Error(
        `固定计划任务回执尝试不匹配：${jobId}（期望 ${expectedAttempt}，收到 ${notice.attempt ?? '缺失'}）`,
      );
    }
    return notice.status === 'failed'
      ? new Error(notice.message ?? `Bridge 持久化失败：${jobId}`)
      : undefined;
  }

  private finishJobTerminalWaiter(
    jobId: string,
    waiter: JobTerminalWaiter,
    error?: Error,
  ): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.timeoutHandle !== undefined) {
      this.dependencies.clearTimeout(waiter.timeoutHandle);
    }
    const waiters = this.jobTerminalWaiters.get(jobId);
    waiters?.delete(waiter);
    if (waiters?.size === 0) this.jobTerminalWaiters.delete(jobId);
    if (error) waiter.reject(error);
    else waiter.resolve();
  }

  private recordJobTerminal(jobId: string, notice: JobTerminalNotice): void {
    const waiters = this.jobTerminalWaiters.get(jobId);
    if (waiters?.size) {
      for (const waiter of [...waiters]) {
        this.finishJobTerminalWaiter(
          jobId,
          waiter,
          this.jobTerminalError(jobId, notice, waiter.expectedAttempt),
        );
      }
      return;
    }
    this.recentJobTerminals.delete(jobId);
    this.recentJobTerminals.set(jobId, notice);
    while (this.recentJobTerminals.size > RECENT_JOB_TERMINAL_LIMIT) {
      const oldest = this.recentJobTerminals.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.recentJobTerminals.delete(oldest);
    }
  }

  /** Read durable state before accepting work beyond the bounded worker acknowledgement cache. */
  async getJob(jobId: string): Promise<Pick<JobRecord,
    'id' | 'url' | 'status' | 'directedRunId' | 'directedRunAttempt'>> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/jobs/${encodeURIComponent(jobId)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`读取采集任务失败：HTTP ${response.status}`);
    const raw = await response.json() as Record<string, unknown>;
    if (
      !raw || raw.id !== jobId || typeof raw.url !== 'string'
      || !JOB_STATUSES.includes(raw.status as JobRecord['status'])
      || (raw.directedRunId !== undefined && typeof raw.directedRunId !== 'string')
      || (raw.directedRunAttempt !== undefined && typeof raw.directedRunAttempt !== 'string')
    ) throw new Error('Bridge 返回了无效任务');
    return raw as unknown as Pick<JobRecord,
      'id' | 'url' | 'status' | 'directedRunId' | 'directedRunAttempt'>;
  }

  private async recoverPersistedJobTerminal(jobId: string): Promise<JobTerminalNotice | undefined> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/jobs/${encodeURIComponent(jobId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) return undefined;
    const raw = await response.json() as {
      id?: unknown;
      status?: unknown;
      planAttempt?: unknown;
      errorMessage?: unknown;
    };
    if (raw.id !== jobId) return undefined;
    const parsedAttempt = collectionPlanAttemptSchema.safeParse(raw.planAttempt);
    const attempt = parsedAttempt.success ? parsedAttempt.data : undefined;
    if (raw.status === 'saved') {
      return { status: 'saved', ...(attempt ? { attempt } : {}) };
    }
    if (raw.status === 'failed' || raw.status === 'needs_attention') {
      return {
        status: 'failed',
        ...(attempt ? { attempt } : {}),
        ...(typeof raw.errorMessage === 'string' ? { message: raw.errorMessage } : {}),
      };
    }
    return undefined;
  }

  /** 当前 Bridge 是否达到某项扩展侧兼容逻辑要求的最低版本。 */
  supportsHotMaterials(): boolean {
    return this.socket?.readyState === 1 && this.bridgeCapabilities.has(NOWCODER_HOT_MATERIAL_CAPABILITY);
  }

  async operations(path = '', method: 'GET' | 'POST' | 'PUT' = 'GET', body?: unknown): Promise<unknown> {
    if (this.socket?.readyState !== 1 || !this.bridgeCapabilities.has(NOWCODER_OPERATIONS_CAPABILITY)) {
      throw new Error('本机服务尚未声明牛客运营支持，请使用配套版本后重试');
    }
    const { baseUrl, token } = await this.authorized();
    const response = await this.fetchWithDeadline(`${baseUrl}/v1/nowcoder/operations${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, '牛客运营请求超时，请保留草稿后重试');
    const result = await response.json() as { error?: { message?: string } };
    if (!response.ok) throw new Error(result.error?.message ?? `牛客运营请求失败：HTTP ${response.status}`);
    return result;
  }

  supportsVersion(minimum: string): boolean {
    return versionAtLeast(this.bridgeVersion, minimum);
  }

  /** 已入库内容列表（供侧栏的「已入库」页面）。 */
  async library(): Promise<unknown[]> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/library`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`读取已入库内容失败：HTTP ${response.status}`);
    const body = (await response.json()) as { entries?: unknown };
    return Array.isArray(body.entries) ? body.entries : [];
  }

  /** 固定知识星球计划使用的正文无关紧凑索引，供打开帖子前去重。 */
  async zsxqIndex(): Promise<ZsxqLibraryIndexEntry[]> {
    const { baseUrl, token } = await this.authorized();
    const response = await this.fetchWithDeadline(
      `${baseUrl}/v1/library/zsxq-index`,
      {
      headers: { authorization: `Bearer ${token}` },
      },
      '知识星球去重索引请求超时',
    );
    if (!response.ok) throw new Error(`读取知识星球去重索引失败：HTTP ${response.status}`);
    const body = (await response.json()) as { entries?: unknown };
    if (!Array.isArray(body.entries)) throw new Error('知识星球去重索引响应无效');
    return body.entries as ZsxqLibraryIndexEntry[];
  }

  /** 固定采集计划状态（受 Bridge token 保护，不把令牌暴露给侧栏）。 */
  async planStatus(): Promise<unknown> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/plans/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`读取采集任务失败：HTTP ${response.status}`);
    const body = await response.json() as { nowcoderSchedule?: unknown };
    if (body.nowcoderSchedule !== undefined) scheduleConfiguration(body.nowcoderSchedule);
    return body;
  }

  async nowcoderSchedule(): Promise<NowcoderScheduleConfig> {
    const { baseUrl, token } = await this.authorized();
    const response = await this.fetchWithDeadline(`${baseUrl}/v1/plans/nowcoder-schedule`, {
      headers: { authorization: `Bearer ${token}` },
    }, '读取牛客调度配置超时');
    if (!response.ok) throw new Error(`读取牛客调度配置失败：HTTP ${response.status}`);
    return scheduleConfiguration(await response.json());
  }

  async configureNowcoderSchedule(input: unknown): Promise<NowcoderScheduleConfig> {
    const config = scheduleConfiguration(input);
    const { baseUrl, token } = await this.authorized();
    const response = await this.fetchWithDeadline(`${baseUrl}/v1/plans/nowcoder-schedule`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(config),
    }, '保存牛客调度配置超时');
    if (!response.ok) throw new Error(`保存牛客调度配置失败：HTTP ${response.status}`);
    return scheduleConfiguration(await response.json());
  }

  /** 立即运行一条固定计划；force 用于用户明确点击的重试/补跑。 */
  async runPlan(planId: CollectionPlanId, force = false, review?: NowcoderReviewPlanOptions): Promise<unknown> {
    if (review && (planId !== 'nowcoder-agent-market' || review.nowcoderReviewOnly !== true)) {
      throw new Error('只有牛客面经计划支持仅待审核模式');
    }
    if (review?.nowcoderCompanies) scheduleConfiguration({ enabled: false, companies: review.nowcoderCompanies, reviewOnly: true });
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/plans/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ planId, ...(force ? { force: true } : {}), ...(review ? {
        nowcoderReviewOnly: true,
        ...(review.nowcoderCompanies ? { nowcoderCompanies: review.nowcoderCompanies } : {}),
      } : {}) }),
    });
    if (!response.ok) throw new Error(`启动采集任务失败：HTTP ${response.status}`);
    return response.json();
  }

  /** 读一条已入库内容的正文（供侧栏「查看内容」）。 */
  async libraryEntry(id: string): Promise<unknown> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(
      `${baseUrl}/v1/library/entry?id=${encodeURIComponent(id)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (response.status === 404) throw new Error('这一条已经不在本机知识库里了');
    if (!response.ok) throw new Error(`读取内容失败：HTTP ${response.status}`);
    return response.json();
  }

  /** 把已入库条目同步到目标仓库收件箱；pending 表示「全部未同步的」。 */
  async syncLibrary(input: { ids?: string[]; pending?: boolean }): Promise<unknown> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/library/sync`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error(`同步失败：HTTP ${response.status}`);
    return response.json();
  }

  /** 删除已入库条目；all 为 true 表示清空（必须由调用方显式指定）。 */
  async deleteLibrary(input: { ids?: string[]; all?: boolean }): Promise<{ deleted: number }> {
    const { baseUrl, token } = await this.authorized();
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(`${baseUrl}/v1/library/delete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error(`删除失败：HTTP ${response.status}`);
    return (await response.json()) as { deleted: number };
  }

  private async authorized(): Promise<{ baseUrl: string; token: string }> {
    const settings = await this.settings();
    if (!settings.token) throw new Error('浏览器扩展仍在自动连接 Bridge');
    return { baseUrl: `http://127.0.0.1:${settings.port}`, token: settings.token };
  }

  private async fetchWithDeadline(
    url: string,
    init: RequestInit,
    timeoutMessage: string,
    timeoutMs = 15_000,
  ): Promise<Response> {
    const controller = new AbortController();
    let timeoutHandle: unknown;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = this.dependencies.setTimeout(() => {
        controller.abort();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
    });
    try {
      const fetcher = this.dependencies.fetch;
      return await Promise.race([
        fetcher(url, { ...init, signal: controller.signal }),
        timeout,
      ]);
    } finally {
      if (timeoutHandle !== undefined) this.dependencies.clearTimeout(timeoutHandle);
    }
  }

  async reveal(path: string): Promise<void> {
    const settings = await this.settings();
    if (!settings.token) throw new Error('浏览器扩展仍在自动连接 Bridge');
    const fetcher = this.dependencies.fetch;
    const response = await fetcher(
      `http://127.0.0.1:${settings.port}/v1/reveal`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${settings.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ path }),
      },
    );
    if (!response.ok) throw new Error(`打开知识库文件失败：HTTP ${response.status}`);
  }

  private async settings(): Promise<{ token?: string; port: number; status?: string; role: ConnectionRole; claimOnly: boolean }> {
    const values = await this.dependencies.storage.get([
      'bridgeToken',
      'bridgePort',
      'bridgeStatus',
      'connectionRole',
      'collectorClaimOnly',
    ]);
    return {
      ...(!this.ignoreStoredToken && typeof values.bridgeToken === 'string'
        ? { token: values.bridgeToken }
        : {}),
      port: typeof values.bridgePort === 'number' ? values.bridgePort : DEFAULT_PORT,
      role: connectionRoleSchema.parse(values.connectionRole ?? 'collector'),
      claimOnly: values.collectorClaimOnly !== undefined && values.collectorClaimOnly !== false,
      ...(typeof values.bridgeStatus === 'string' ? { status: values.bridgeStatus } : {}),
    };
  }

  private async invalidateStoredToken(): Promise<void> {
    if (this.tokenInvalidation) return this.tokenInvalidation;
    this.ignoreStoredToken = true;
    const invalidation = this.dependencies.storage.remove('bridgeToken').catch(() => undefined);
    this.tokenInvalidation = invalidation;
    try {
      await invalidation;
    } finally {
      if (this.tokenInvalidation === invalidation) this.tokenInvalidation = undefined;
    }
  }

  private async handleMessage(
    raw: string,
    generation: number,
    isCurrent: () => boolean,
    authorize: (token: string) => Promise<void>,
  ): Promise<void> {
    let message;
    try {
      message = wsEnvelopeSchema.parse(JSON.parse(raw));
    } catch {
      if (isCurrent()) {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
      }
      return;
    }
    if (!isCurrent()) return;

    if (this.connectionRole === 'articles' && message.type !== 'bridge.authorized' && message.type !== 'article.execute' && message.type !== 'outreach.execute' && message.type !== 'operations.execute') return;
    if (message.type === 'outreach.execute') {
      if (this.connectionRole !== 'articles' || !this.outreachHandler) return;
      const parsed = outreachActionSchema.safeParse(message.payload);
      if (!parsed.success) return;
      const action = parsed.data, signature = JSON.stringify(action);
      let cached = this.outreachRequests.get(message.requestId);
      if (cached && cached.signature !== signature) {
        this.send('outreach.result', message.requestId, { kind: 'attention', code: 'OUTREACH_REQUEST_CONFLICT', message: '引流请求编号已绑定其他内容，请先核验原记录', submission: 'uncertain' });
        return;
      }
      if (!cached) {
        if (this.outreachRequests.size >= 100) this.outreachRequests.clear();
        this.activeArticles += 1;
        const result = Promise.resolve().then(() => this.outreachHandler!(action))
          .then(rawResult => outreachResultSchema.parse(rawResult))
          .catch((): OutreachResult => ({ kind: 'attention', code: 'OUTREACH_FAILED', message: '引流发布插件操作失败，请核验', submission: action.kind === 'outreach-publish' ? 'uncertain' : 'not_attempted' }))
          .finally(() => { this.activeArticles -= 1; });
        cached = { signature, result };
        this.outreachRequests.set(message.requestId, cached);
      }
      const result = await cached.result;
      if (isCurrent()) this.send('outreach.result', message.requestId, result);
      return;
    }
    if (message.type === 'edge-article.execute') {
      if (this.connectionRole !== 'collector' || this.dependencies.browserFamily !== 'edge' || !this.articleHandler) return;
      const parsed = articleActionSchema.safeParse(message.payload);
      if (!parsed.success) return;
      const action = parsed.data, signature = JSON.stringify(action);
      let cached = this.articleRequests.get(message.requestId);
      if (cached && cached.signature !== signature) {
        this.send('edge-article.result', message.requestId, { kind: 'attention', code: 'ARTICLE_REQUEST_CONFLICT', message: '发文请求编号已绑定其他内容，请先核验原记录', submission: action.kind === 'article-publish' || cached.kind === 'article-publish' ? 'uncertain' : 'not_attempted' });
        return;
      }
      if (!cached) {
        if (this.busy) {
          this.send('edge-article.result', message.requestId, { kind: 'attention', code: 'COLLECTOR_BUSY', message: 'Edge 采集或评论任务正在运行，暂不发文', submission: 'not_attempted' });
          return;
        }
        if (this.articleRequests.size >= 100) {
          this.send('edge-article.result', message.requestId, { kind: 'attention', code: 'ARTICLE_REQUEST_LIMIT', message: '本次插件会话的发文记录已满，请先核验已有记录', submission: 'not_attempted' });
          return;
        }
        this.activeArticles += 1;
        const result = Promise.resolve().then(() => this.articleHandler!(action))
          .then(rawResult => articleResultSchema.parse(rawResult))
          .catch((): ArticleResult => ({ kind: 'attention', code: 'ARTICLE_FAILED', message: '发文插件操作失败，请核验原记录', submission: action.kind === 'article-publish' ? 'uncertain' : 'not_attempted' }))
          .finally(() => { this.activeArticles -= 1; });
        cached = { signature, kind: action.kind, result };
        this.articleRequests.set(message.requestId, cached);
      }
      const result = await cached.result;
      if (isCurrent()) this.send('edge-article.result', message.requestId, result);
      return;
    }

    if (message.type === 'article.execute') {
      if (this.connectionRole !== 'articles' || !this.articleHandler) return;
      const parsed = articleActionSchema.safeParse(message.payload);
      if (!parsed.success) return;
      const action = parsed.data, signature = JSON.stringify(action);
      let cached = this.articleRequests.get(message.requestId);
      if (cached && cached.signature !== signature) {
        this.send('article.result', message.requestId, { kind: 'attention', code: 'ARTICLE_REQUEST_CONFLICT', message: '发文请求编号已绑定其他内容，请先核验原记录', submission: action.kind === 'article-publish' || cached.kind === 'article-publish' ? 'uncertain' : 'not_attempted' });
        return;
      }
      if (!cached) {
        if (this.articleRequests.size >= 100) {
          this.send('article.result', message.requestId, { kind: 'attention', code: 'ARTICLE_REQUEST_LIMIT', message: '本次插件会话的发文记录已满，请先核验已有记录', submission: 'not_attempted' });
          return;
        }
        this.activeArticles += 1;
        const result = Promise.resolve().then(() => this.articleHandler!(action))
          .then(rawResult => articleResultSchema.parse(rawResult))
          .catch((): ArticleResult => ({ kind: 'attention', code: 'ARTICLE_FAILED', message: '发文插件操作失败，请核验原记录', submission: action.kind === 'article-publish' ? 'uncertain' : 'not_attempted' }))
          .finally(() => { this.activeArticles -= 1; });
        cached = { signature, kind: action.kind, result };
        this.articleRequests.set(message.requestId, cached);
      }
      const result = await cached.result;
      if (isCurrent()) this.send('article.result', message.requestId, result);
      return;
    }

    if (message.type === 'operations.execute') {
      const probe = commentAccountProbeSchema.safeParse(message.payload);
      if (probe.success) {
        // Never forward a caller-supplied action to the article handler on the collector.
        const blocked = { kind: 'attention', code: 'COMMENT_OWNER_UNVERIFIED', message: '未能核实评论账号，未发送', submission: 'not_attempted' };
        const { expectedAccountId } = probe.data;
        if (this.connectionRole !== 'collector' || this.dependencies.browserFamily !== 'edge'
          || !this.articleHandler || !this.operationsHandler || this.busy || this.operationsRequests.has(message.requestId)) {
          if (isCurrent()) this.send('operations.result', message.requestId, blocked);
          return;
        }
        this.activeOperations++;
        try {
          const result = articleResultSchema.parse(await this.articleHandler({ kind: 'account', expectedAccountId }));
          const valid = result.kind === 'attention' || (result.kind === 'account' && result.identity.userId === expectedAccountId);
          if (isCurrent()) this.send('operations.result', message.requestId, valid ? result : blocked);
        } catch {
          if (isCurrent()) this.send('operations.result', message.requestId, blocked);
        } finally { this.activeOperations--; }
        return;
      }
      const parsed = nowcoderOperationActionSchema.safeParse(message.payload);
      if (!parsed.success || !this.operationsHandler) return;
      let flight = this.operationsRequests.get(message.requestId);
      if (!flight) {
        if (this.operationsRequests.size >= 100) {
          this.send('operations.result', message.requestId, { kind: 'attention', code: 'OPERATIONS_REQUEST_LIMIT', message: '本次插件会话的发送记录已满，请先核验已有记录', submission: 'not_attempted' });
          return;
        }
        this.activeOperations += 1;
        flight = Promise.resolve().then(() => this.operationsHandler!(parsed.data, Date.parse(message.timestamp)))
          .finally(() => { this.activeOperations -= 1; });
        this.operationsRequests.set(message.requestId, flight);
      }
      try {
        const result = nowcoderOperationResultSchema.parse(await flight);
        if (isCurrent()) this.send('operations.result', message.requestId, result);
      } catch {
        if (isCurrent()) this.send('operations.result', message.requestId, { kind: 'attention', code: 'OPERATIONS_FAILED', message: '插件操作失败，请核验', submission: parsed.data.kind === 'publish' ? 'uncertain' : 'not_attempted' });
      }
      if (parsed.data.kind === 'context') this.operationsRequests.delete(message.requestId);
      return;
    }

    if (message.type === 'bridge.authorized') {
      let payload;
      try {
        payload = bridgeAuthorizedPayloadSchema.parse(message.payload);
      } catch {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
        return;
      }
      try {
        await authorize(payload.token);
      } catch {
        // 授权落盘/连接切换属于运行时故障，不得伪报协议损坏。
      }
      return;
    }

    if (message.type === 'job.collect') {
      let payload;
      try {
        payload = jobCollectPayloadSchema.parse(message.payload);
      } catch {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
        return;
      }
      const active = this.activeCollects.get(message.requestId)
        ?? { handlers: 0, terminalSent: false };
      active.handlers += 1;
      this.activeCollects.set(message.requestId, active);
      try {
        if (isCurrent()) {
          await this.transitionJob(generation, isCurrent, {
            lastJobId: message.requestId,
            lastJobStatus: 'collecting',
            lastJobUrl: payload.url,
            lastJobError: '',
            lastOutputPath: '',
            lastSinkIds: [],
          });
          // transitionJob=false 只表示侧栏状态已被更新的一条覆盖，绝不表示这个任务可丢弃。
          // 牛客一批会快速下发 12 条，存储写入重叠时每条仍必须进入采集队列。
          if (isCurrent()) {
            if (payload.directedRunId && payload.directedRunAttempt) {
              await this.collectHandler?.(
                message.requestId,
                payload.url,
                false,
                {
                  directedRunId: payload.directedRunId,
                  directedRunAttempt: payload.directedRunAttempt,
                },
              );
            } else {
              await this.collectHandler?.(message.requestId, payload.url, payload.interactive);
            }
          }
        }
      } catch (error) {
        // Admission can fail before JobRunner installs a terminal outbox. Report that
        // rejection as a job failure; swallowing it leaves Bridge stuck at dispatched.
        if (isCurrent() && !active.terminalSent && payload.directedRunId === undefined) {
          this.send('job.error', message.requestId, {
            code: 'COLLECTION_FAILED',
            message: error instanceof Error ? error.message : '浏览器采集失败',
            needsAttention: false,
          });
        }
      } finally {
        active.handlers -= 1;
        if (active.handlers === 0 && this.activeCollects.get(message.requestId) === active) {
          this.activeCollects.delete(message.requestId);
        }
      }
      return;
    }

    if (message.type === 'job.cancel') {
      let payload;
      try {
        payload = jobCancelPayloadSchema.parse(message.payload);
      } catch {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
        return;
      }
      try {
        if (isCurrent()) {
          await this.cancelHandler?.(
            message.requestId,
            payload.directedRunId,
            payload.directedRunAttempt,
          );
        }
      } catch {
        // 物理标签页关闭可重试；只有载荷解析失败才是协议错误。
      }
      return;
    }

    if (message.type === 'plan.collect') {
      let payload;
      try {
        payload = planCollectPayloadSchema.parse(message.payload);
      } catch {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
        return;
      }
      try {
        if (isCurrent()) await this.planCollectHandler?.(message.requestId, {
          batchId: payload.batchId,
          planId: payload.planId,
          attempt: payload.attempt,
          ...(payload.force === undefined ? {} : { force: payload.force }),
          ...(payload.zsxqMode ? { zsxqMode: payload.zsxqMode } : {}),
          ...(payload.zsxqDateRange ? { zsxqDateRange: payload.zsxqDateRange } : {}),
          ...(payload.targetDays ? { targetDays: payload.targetDays } : {}),
          ...(payload.resumeCursor ? { resumeCursor: payload.resumeCursor } : {}),
        });
      } catch {
        // 计划处理器错误不是 WebSocket 协议错误。
      }
      return;
    }

    if (message.type === 'job.saved' && isCurrent()) {
      let payload;
      try {
        // Bridge 的 job.saved 载荷为 { outputPath, results }（多 sink 后的首要产出路径）。
        payload = jobSavedPayloadSchema.parse(message.payload);
      } catch {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
        return;
      }
      try {
        this.recordJobTerminal(message.requestId, {
          status: 'saved',
          ...(payload.attempt ? { attempt: payload.attempt } : {}),
        });
        // 真正写成功的去向要留下来：默认路由可能同时写两处，结果屏光说「本地知识库」
        // 是在骗人——用户正是因此搞不清内容到底进了哪里。
        const sinkIds = Array.isArray(payload.results)
          ? (payload.results as { sinkId?: unknown; ok?: unknown }[])
              .filter(result => result?.ok === true && typeof result.sinkId === 'string')
              .map(result => result.sinkId as string)
          : [];
        await this.transitionJob(generation, isCurrent, {
          lastJobId: message.requestId,
          lastJobStatus: 'saved',
          lastSinkIds: sinkIds,
          ...(typeof payload.outputPath === 'string'
            ? { lastOutputPath: payload.outputPath }
            : {}),
        });
      } catch {
        // 侧栏状态写失败不代表协议载荷无效。
      }
      try {
        await this.jobAcknowledgedHandler?.(message.requestId);
      } catch {
        // Bridge 终态已持久化；本地 lifecycle 释放失败只能局部重试。
      }
      return;
    }

    if (message.type === 'job.failed' && isCurrent()) {
      let payload;
      try {
        payload = jobFailedPayloadSchema.parse(message.payload);
      } catch {
        await this.transition(generation, { bridgeStatus: 'protocol_error' });
        return;
      }
      try {
        this.recordJobTerminal(message.requestId, {
          status: 'failed',
          message: payload.message,
          ...(payload.attempt ? { attempt: payload.attempt } : {}),
        });
        await this.transitionJob(generation, isCurrent, {
          lastJobId: message.requestId,
          lastJobStatus: 'failed',
          lastJobError: payload.message,
        });
      } catch {
        // 侧栏状态写失败不代表协议载荷无效。
      }
      try {
        await this.jobAcknowledgedHandler?.(message.requestId);
      } catch {
        // Bridge 终态已持久化；本地 lifecycle 释放失败只能局部重试。
      }
    }
  }

  private startKeepalive(): void {
    if (this.pingTimer !== undefined) this.dependencies.clearInterval(this.pingTimer);
    this.pingTimer = this.dependencies.setInterval(() => {
      if (this.socket?.readyState === 1) {
        this.send('bridge.ping', 'keepalive', {});
      }
    }, 20_000);
  }

  private async markDisconnected(generation: number): Promise<void> {
    if (!(await this.transition(generation, { bridgeStatus: 'disconnected' }))) return;
    if (!this.isCurrent(generation) || this.reconnectTimer !== undefined) return;
    const delay = Math.min(30_000, 1_000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.dependencies.setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.start();
    }, delay);
  }

  private isCurrent(generation: number): boolean {
    return !this.stopped && generation === this.generation;
  }

  private async transition(
    generation: number,
    values: Record<string, unknown>,
  ): Promise<boolean> {
    if (!this.isCurrent(generation)) return false;
    const transition = { generation, values };
    this.latestTransition = transition;
    await this.dependencies.storage.set(values);
    if (this.latestTransition !== transition) {
      let latest = this.latestTransition;
      while (latest) {
        await this.dependencies.storage.set(latest.values);
        if (this.latestTransition === latest) break;
        latest = this.latestTransition;
      }
      return false;
    }
    return this.isCurrent(generation);
  }

  private async transitionJob(
    generation: number,
    isCurrent: () => boolean,
    values: Record<string, unknown>,
  ): Promise<boolean> {
    if (!isCurrent()) return false;
    // 单页任务也必须有心跳时间：若 Service Worker 中途被回收，旧的 collecting
    // 不能永远阻止扩展加载新版。每个真实状态跃迁都会刷新这枚时间戳。
    const stampedValues: Record<string, unknown> = { ...values, lastJobUpdatedAt: Date.now() };
    const previous = this.latestJobTransition?.values;
    const transitionValues =
      previous?.lastJobId === stampedValues.lastJobId
        ? { ...previous, ...stampedValues }
        : stampedValues;
    const transition = { generation, values: transitionValues };
    this.latestJobTransition = transition;
    await this.dependencies.storage.set(stampedValues);
    if (this.latestJobTransition !== transition) {
      let latest = this.latestJobTransition;
      while (latest) {
        await this.dependencies.storage.set(latest.values);
        if (this.latestJobTransition === latest) break;
        latest = this.latestJobTransition;
      }
      return false;
    }
    return isCurrent();
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer === undefined) return;
    this.dependencies.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }
}
