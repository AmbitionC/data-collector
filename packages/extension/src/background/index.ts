import { descriptorForHost, isListPage, nowcoderScheduleConfigSchema, parseSupportedUrl, operationIdSchema, connectionRoleSchema } from '@data-collector/shared';
import {
  isCollecting,
  commitAutoReload,
  updateBanner,
  type UpdateSignal,
} from './autoReload.js';
import { injectionPlan } from './injection.js';
import {
  BridgeConnection,
  type ExtensionStorage,
  type SocketLike,
} from './connection.js';
import {
  JobRunner,
  trustedZsxqContentCompleteness,
  type BrowserTab,
  type ExtractionResponse,
  type TabsApi,
} from './jobs.js';
import { OwnedTabRegistry, type OwnedTabsStorage } from './ownedTabs.js';
import { planErrorNeedsAttention } from './planAttention.js';
import { HotMaterialSession } from './hotMaterials.js';
import { NowcoderOperationsRunner } from './nowcoderOperations.js';
import { runNowcoderOperationPage, readNowcoderOperationProgress } from './nowcoderOperationsPage.js';
import { NowcoderArticlesRunner } from './nowcoderArticles.js';
import { InvestOutreachRunner } from './investOutreach.js';
import { runInvestOutreachPage } from './investOutreachPage.js';
import { runNowcoderArticlePage } from './nowcoderArticlesPage.js';
import { collectedDocumentSchema, type CollectedDocument } from '@data-collector/shared';

const storage: ExtensionStorage = {
  get: keys => chrome.storage.local.get(keys),
  set: values => chrome.storage.local.set(values),
  remove: keys => chrome.storage.local.remove(keys),
};

const sessionStorage: OwnedTabsStorage = {
  get: keys => chrome.storage.session.get(keys),
  set: values => chrome.storage.session.set(values),
};
const ownedTabs = new OwnedTabRegistry(sessionStorage, {
  remove: id => chrome.tabs.remove(id),
});

const tabs: TabsApi = {
  create: async input => {
    const { purpose = 'remote-job', ...chromeInput } = input;
    const tab = await chrome.tabs.create(chromeInput) as BrowserTab;
    await ownedTabs.track(tab, purpose);
    return tab;
  },
  remove: id => ownedTabs.close(id),
  reload: async id => { await chrome.tabs.reload(id); },
  update: async (id, input) => { await chrome.tabs.update(id, input); },
  handoff: (id, url) => ownedTabs.handoff(id, url),
  query: async input => chrome.tabs.query(input as chrome.tabs.QueryInfo) as Promise<BrowserTab[]>,
  sendMessage: async (id, message) =>
    chrome.tabs.sendMessage(id, message) as Promise<ExtractionResponse>,
  // 注入而不是刷新：刷新会把知识星球的「精华」分类退回默认的「最新」，
  // 用户在精华页发起的采集就采成了别的内容。清单与理由见 injection.ts。
  inject: async (id: number) => {
    let url: string | undefined;
    try {
      url = (await chrome.tabs.get(id)).url;
    } catch {
      // 标签页刚被关掉：按「不需要主世界钩子」处理，内容脚本那步自己会抛错。
    }
    for (const step of injectionPlan(url)) {
      const done = chrome.scripting.executeScript({
        target: { tabId: id },
        files: step.files,
        ...(step.world ? { world: step.world } : {}),
      });
      if (step.required) await done;
      else await done.catch(() => undefined);
    }
  },
};

function tabWaitAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('牛客定向采集已取消');
  error.name = 'AbortError';
  return error;
}

function waitForTabComplete(
  tabId: number,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(tabWaitAbortError(signal));
  return chrome.tabs.get(tabId).then(tab => {
    if (signal?.aborted) throw tabWaitAbortError(signal);
    if (tab.status === 'complete') return;
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('页面加载超时'));
      }, timeoutMs);
      const onUpdated = (updatedId: number, change: { status?: string }) => {
        if (updatedId === tabId && change.status === 'complete') {
          cleanup();
          resolve();
        }
      };
      const onRemoved = (removedId: number) => {
        if (removedId === tabId) {
          cleanup();
          const error = new Error('采集标签页已关闭');
          error.name = 'CollectorTabClosedError';
          reject(error);
        }
      };
      const onAbort = () => {
        cleanup();
        reject(tabWaitAbortError(signal));
      };
      const cleanup = () => {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        signal?.removeEventListener('abort', onAbort);
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  });
}

const browserFamily = /\bEdg\//u.test(navigator.userAgent) ? 'edge'
  : /\b(?:HeadlessChrome|Chrome|Chromium)\//u.test(navigator.userAgent) ? 'chrome' : undefined;
const connection = new BridgeConnection({
  storage,
  extensionId: chrome.runtime.id,
  ...(browserFamily ? { browserFamily } : {}),
  socketFactory: url => new WebSocket(url) as unknown as SocketLike,
  fetch,
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
  clearInterval: handle => clearInterval(handle as number),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: handle => clearTimeout(handle as number),
});
const expectedContentBuildId = runningBuildId();
const runner = new JobRunner({
  tabs,
  bridge: connection,
  waitForTabComplete,
  requireContentProtocol: true,
  ...(expectedContentBuildId ? { expectedContentBuildId } : {}),
  // 批量采集会跑很久，进度写进 storage 由侧栏轮询展示。
  reportBatch: progress => { void chrome.storage.local.set({ batch: progress }); },
  // 逐条结果单独存：明细列表要用，也方便出问题时直接看每条的判定。
  reportItems: items => { void chrome.storage.local.set({ batchItems: items }); },
  // 本机库是唯一的去重依据：采之前先问一遍库里有什么，已有的不再重复采。
  knownUrls: async () => {
    const entries = (await connection.library()) as { url?: unknown; materialKind?: unknown; id?: string }[];
    return new Set(entries.filter(entry => entry.materialKind !== 'nowcoder-hot' && !entry.id?.startsWith('hot-')).map(entry => String(entry.url ?? '')).filter(Boolean));
  },
  knownContent: async () => {
    // 旧 Bridge 的目录没有 contentComplete；此时退回 knownUrls，不能把所有旧条目每天重投。
    if (!connection.supportsVersion('0.4.29')) return undefined;
    const entries = (await connection.library()) as Array<{
      id?: string;
      materialKind?: string;
      url?: unknown;
      contentComplete?: unknown;
      contentCompletenessVersion?: unknown;
    }>;
    return new Map(entries
      .filter(entry => entry.materialKind !== 'nowcoder-hot' && !entry.id?.startsWith('hot-'))
      .map(entry => {
        const url = String(entry.url ?? '');
        const complete = trustedZsxqContentCompleteness(entry);
        return [url, complete] as const;
      })
      .filter(([url]) => Boolean(url)));
  },
  knownZsxqIndex: () => connection.zsxqIndex(),
  storedDocument: async id => {
    const entry = await connection.libraryEntry(id) as { document?: CollectedDocument; sync?: { state?: string } };
    if (!entry.document) throw new Error('知识星球完整留存正文不可读取，请更新本机服务');
    return { ...entry.document, deliveryPending: entry.sync?.state === 'pending' || entry.sync?.state === 'failed' };
  },
});
let activePlanCollections = 0;
const operationsRunner = new NowcoderOperationsRunner({
  create: url => tabs.create({ url, active: false, purpose: 'nowcoder-operations' }),
  close: id => ownedTabs.close(id),
  handoff: (id, url) => ownedTabs.handoff(id, url, { preservePrevious: true }),
  wait: id => waitForTabComplete(id),
  execute: async (tabId, action, executionId, deadlineAt) => {
    const results = await chrome.scripting.executeScript({ target: { tabId }, func: runNowcoderOperationPage, args: [JSON.stringify(action), executionId, deadlineAt] });
    return results[0]?.result;
  },
  readProgress: async (tabId, executionId) => {
    const results = await chrome.scripting.executeScript({ target: { tabId }, func: readNowcoderOperationProgress, args: [executionId] });
    return results[0]?.result;
  },
});
connection.onOperations((action, dispatchedAt) => operationsRunner.run(action, dispatchedAt));
const findNowcoderArticleCandidate = async (accountId: string, title: string, waitForIndex = false): Promise<string | undefined> => {
  const norm = (value: string) => value.replace(/[\u200b-\u200d\ufeff]/gu, '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const target = norm(title);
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
        const itemTitle = norm(String(item.title ?? ''));
        if (itemTitle !== target) continue;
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
};
const articlesRunner = new NowcoderArticlesRunner({
  create: url => tabs.create({ url, active: false, purpose: 'nowcoder-operations' }),
  get: async id => { const tab = await chrome.tabs.get(id); return tab.url ? { url: tab.url } : {}; },
  close: id => ownedTabs.close(id),
  handoff: (id, url) => ownedTabs.handoff(id, url, { preservePrevious: true }),
  wait: id => waitForTabComplete(id),
  execute: async (tabId, action) => {
    const results = await chrome.scripting.executeScript({ target: { tabId }, func: runNowcoderArticlePage, args: [action] });
    return results[0]?.result;
  },
  findCandidate: findNowcoderArticleCandidate,
});
connection.setArticleHandler(action => articlesRunner.run(action));
const outreachRunner = new InvestOutreachRunner({
  create: url => tabs.create({ url, active: false, purpose: 'nowcoder-operations' }),
  get: async id => { const tab = await chrome.tabs.get(id); return tab.url ? { url: tab.url } : {}; },
  close: id => ownedTabs.close(id),
  handoff: (id, url) => ownedTabs.handoff(id, url, { preservePrevious: true }),
  wait: id => waitForTabComplete(id),
  execute: async (tabId, action) => {
    const results = await chrome.scripting.executeScript({ target: { tabId }, func: runInvestOutreachPage, args: [action] });
    return results[0]?.result;
  },
});
connection.setOutreachHandler(action => outreachRunner.run(action));
const hotMaterials = new HotMaterialSession({
  storage: sessionStorage,
  readList: () => runner.previewHotList(),
  library: async () => await connection.library() as { id: string; url: string; materialKind?: string }[],
  save: document => runner.saveHotDocument(document),
});
const activePlanAttempts = new Set<string>();
connection.onCollect((requestId, url, interactive, ownership) =>
  runner.runRemoteJob(requestId, url, interactive, ownership));
connection.onCancel((requestId, directedRunId, directedRunAttempt) =>
  runner.cancelRemoteJob(requestId, directedRunId, directedRunAttempt));
connection.onJobAcknowledged(requestId => runner.acknowledgeRemoteJob(requestId));
connection.onPlanCollect(async (requestId, payload) => {
  connection.send('plan.started', requestId, {
    planId: payload.planId,
    batchId: payload.batchId,
    attempt: payload.attempt,
  });
  const attemptKey = `${payload.batchId}\u0000${payload.attempt}`;
  // Bridge 未看见首个回执时会重发完全相同的 attempt；再次确认即可，不能再开一轮采集。
  if (activePlanAttempts.has(attemptKey)) return;
  activePlanAttempts.add(attemptKey);
  if (payload.planId !== 'zsxq-chen-teacher') {
    connection.send('plan.result', requestId, {
      batchId: payload.batchId,
      attempt: payload.attempt,
      discovered: 0,
      error: `扩展不支持计划：${payload.planId}`,
    });
    activePlanAttempts.delete(attemptKey);
    return;
  }
  activePlanCollections += 1;
  try {
    await runner.runZsxqCollectionPlan(
      payload.batchId,
      payload.attempt,
      result => {
        connection.send('plan.result', requestId, {
          batchId: payload.batchId,
          attempt: payload.attempt,
          ...result,
        });
      },
      {
        force: payload.force === true,
        ...(payload.zsxqMode ? { zsxqMode: payload.zsxqMode } : {}),
        ...(payload.zsxqDateRange ? { zsxqDateRange: payload.zsxqDateRange } : {}),
        ...(payload.targetDays ? { targetDays: payload.targetDays } : {}),
        ...(payload.resumeCursor ? { resumeCursor: payload.resumeCursor } : {}),
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '知识星球计划采集失败';
    connection.send('plan.result', requestId, {
      batchId: payload.batchId,
      attempt: payload.attempt,
      discovered: 0,
      error: message,
      ...(planErrorNeedsAttention(message)
        ? { needsAttention: true }
        : {}),
    });
  } finally {
    activePlanCollections = Math.max(0, activePlanCollections - 1);
    activePlanAttempts.delete(attemptKey);
  }
});

async function configureSidePanel(): Promise<void> {
  const sidePanel = (chrome as typeof chrome & {
    sidePanel?: {
      setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void>;
    };
  }).sidePanel;
  if (!sidePanel?.setPanelBehavior) return;
  await sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
}

/**
 * 本扩展这份产物的构建标记，打包时由 esbuild 烙进来。
 * 直接跑源码（测试、调试）时它不存在——那时一律按「不知道」处理，什么都不做。
 */
function runningBuildId(): string | undefined {
  return typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : undefined;
}

/** 把散在 storage 里的几项拼成一次判断所需的全部输入。 */
function updateSignal(values: Record<string, unknown>): UpdateSignal {
  const update = values.update as { buildFailed?: boolean; message?: string } | undefined;
  return {
    builtBuildId: values.buildId as string | undefined,
    runningBuildId: runningBuildId(),
    triedBuildId: values.autoReloadTried as string | undefined,
    buildFailed: update?.buildFailed === true,
    updateMessage: update?.message,
    directedRunActive: values.directedRunActive === true,
    busy: connection.busy || hotMaterials.processing || operationsRunner.busy || articlesRunner.busy || outreachRunner.busy || isCollecting({
      batch: values.batch as { phase?: string; updatedAt?: number } | undefined,
      lastJobStatus: values.lastJobStatus as string | undefined,
      lastJobUpdatedAt: values.lastJobUpdatedAt as number | undefined,
      activePlanCollections,
      now: Date.now(),
    }),
  };
}

async function status() {
  const values = await chrome.storage.local.get([
    'bridgeStatus',
    'lastJobId',
    'lastJobStatus',
    'lastJobUpdatedAt',
    'lastJobUrl',
    'lastJobError',
    'lastOutputPath',
    'lastSinkIds',
    'routing',
    'batch',
    'update',
    'buildId',
    'autoReloadTried',
    'batchItems',
    'directedRunActive',
  ]);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let supported = false;
  let list = false;
  let routeTargets: string[] = [];
  let destinations: { id: string; label: string; categories: string[] }[] = [];
  let defaultSinkIds: string[] = [];
  let syncTarget: string | undefined;
  if (tab?.url) {
    try {
      const parsed = parseSupportedUrl(tab.url);
      supported = true;
      // 列表 / 精华页：一屏多条，走批量保存而不是单页保存。
      list = isListPage(parsed);
      const source = descriptorForHost(new URL(tab.url).hostname)?.id;
      const routing = values.routing as
        | {
            sinks?: { id: string; label: string; categories: string[] }[];
            defaults?: Record<string, string[]>;
          }
        | undefined;
      if (Array.isArray(routing?.sinks)) destinations = routing.sinks;
      if (source && Array.isArray(routing?.defaults?.[source])) {
        defaultSinkIds = routing.defaults[source];
        routeTargets = defaultSinkIds.map(
          id => destinations.find(sink => sink.id === id)?.label ?? id,
        );
        // 路由表在新链路里表示「同步去向」：采集只落本机库，同步是之后的显式动作。
        syncTarget = routeTargets.find(label => label !== '本机库');
      }
    } catch {
      supported = false;
    }
  }
  const banner = updateBanner(updateSignal(values));
  return {
    bridgeStatus: values.bridgeStatus ?? 'disconnected',
    ...(banner.available ? { updateAvailable: true, updateNote: banner.note } : {}),
    lastJobId: values.lastJobId,
    lastJobStatus: values.lastJobStatus,
    lastJobUrl: values.lastJobUrl,
    lastJobError: values.lastJobError,
    lastOutputPath: values.lastOutputPath,
    lastSinkIds: values.lastSinkIds,
    batch: values.batch,
    batchItems: values.batchItems,
    page: {
      supported,
      list,
      title: tab?.title ?? '',
      url: tab?.url ?? '',
      routeTargets,
      destinations,
      defaultSinkIds,
      ...(syncTarget ? { syncTarget } : {}),
    },
  };
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  const request = message as { type?: string; overrides?: unknown };
  const action = async () => {
    if (request.type === 'status.get') {
      return status();
    }
    if (request.type === 'connection.role.get' || request.type === 'connection.role.set') {
      if (request.type === 'connection.role.set') {
        const role = connectionRoleSchema.safeParse((request as { role?: unknown }).role);
        if (!role.success) throw new Error('请选择采集与评论或牛客发文角色');
        const values = await chrome.storage.local.get(['batch', 'lastJobStatus', 'lastJobUpdatedAt', 'directedRunActive']);
        const signal = updateSignal(values);
        if (signal.busy || signal.directedRunActive || connection.busy || activePlanAttempts.size > 0) {
          throw new Error('浏览器操作进行中，请完成后再保存连接角色');
        }
        await connection.setConnectionRole(role.data);
      }
      const values = await chrome.storage.local.get(['connectionRole', 'bridgeStatus']);
      const role = connectionRoleSchema.safeParse(values.connectionRole ?? 'collector');
      if (!role.success) throw new Error('已保存的连接角色无效，请重新选择并保存');
      return { role: role.data, bridgeStatus: values.bridgeStatus ?? 'disconnected', ...(browserFamily ? { browserFamily } : {}) };
    }
    if (request.type === 'operations.list') return connection.operations();
    if (request.type === 'operations.limits') return connection.operations('/publishing');
    if (request.type === 'operations.add') {
      return connection.operations('', 'POST', { sourceId: (request as { sourceId?: unknown }).sourceId });
    }
    if (request.type === 'operations.get' || request.type === 'operations.update' || request.type === 'operations.brief') {
      const input = request as { id?: unknown; patch?: unknown };
      const id = operationIdSchema.parse(input.id);
      if (request.type === 'operations.update') return connection.operations(`/${id}`, 'PUT', input.patch);
      return connection.operations(`/${id}${request.type === 'operations.brief' ? '?brief=1' : ''}`);
    }
    if (request.type === 'hot.preview' || request.type === 'hot.save' || request.type === 'hot.export') {
      // Older Bridge schemas strip unknown fields, which would destroy the private-material boundary.
      if (!connection.supportsHotMaterials()) throw new Error('本机服务尚未声明热帖素材支持，请使用配套版本后重试');
      if (request.type === 'hot.preview') return hotMaterials.preview();
      if (request.type === 'hot.save') {
        const input = request as unknown as { token: string; selections: import('@data-collector/shared').HotSelection[] };
        return hotMaterials.save(input.token, input.selections);
      }
      const entries = await connection.library() as { id: string; materialKind?: string }[];
      const materials: { id: string; document: CollectedDocument }[] = [];
      for (const entry of entries.filter(entry => entry.materialKind === 'nowcoder-hot' || entry.id.startsWith('hot-'))) {
        const content = await connection.libraryEntry(entry.id) as { document?: CollectedDocument };
        const document = collectedDocumentSchema.parse(content.document) as CollectedDocument;
        if (!document.operationMaterial) throw new Error('素材元信息缺失，已停止导出；请核对本机库');
        materials.push({ id: entry.id, document });
      }
      return { schemaVersion: 1, type: 'nowcoder-hot-materials', visibility: 'private', exportedAt: new Date().toISOString(), materials };
    }
    if (request.type === 'capture.current') {
      // 单页任务与批量记录互斥：同一页不可能两者同时进行，清掉另一边免得状态打架。
      await chrome.storage.local.remove(['batch', 'batchItems']);
      const jobId = await runner.captureCurrent(
        (request.overrides ?? {}) as {
          userCategory?: string;
          userTags?: string[];
          sinks?: string[];
        },
      );
      return { jobId };
    }
    if (request.type === 'capture.list') {
      await chrome.storage.local.set({
        lastJobId: '',
        lastJobStatus: '',
        lastJobUrl: '',
        lastJobError: '',
        lastOutputPath: '',
      });
      const overrides = (request.overrides ?? {}) as {
        userCategory?: string;
        userTags?: string[];
        sinks?: string[];
        maxItems?: number;
        refresh?: boolean;
      };
      return runner.captureList(overrides, {
        // 采够目标条数就自动停，用户不必盯着手动停。
        ...(overrides.maxItems ? { maxItems: overrides.maxItems } : {}),
        // 「连已入库的一起重采」：采集器修好后整体刷新用，平时关着。
        ...(overrides.refresh ? { refresh: true } : {}),
        // 「继续采下一批」是续采，保留上一批的处理标记；重新发起则先把页面还原。
        ...((request as { continuation?: boolean }).continuation === true
          ? { continuation: true }
          : {}),
      });
    }
    if (request.type === 'batch.report') {
      // 一份全量报告：批量记录 + 逐条结果 + 页面诊断（含主世界钩子统计）。
      // 用户要的是「一次性把问题解决」，那就让一次复制带走全部上下文。
      const values = await chrome.storage.local.get(['batch', 'batchItems']);
      const diagnostics = await runner
        .diagnoseList()
        .catch(error => `（页面诊断取不到：${error instanceof Error ? error.message : error}）`);
      return {
        report: [
          `构建版本：${chrome.runtime.getManifest().version}`,
          `时间：${new Date().toISOString()}`,
          '',
          '== 本轮批量 ==',
          JSON.stringify(values.batch ?? null, null, 2),
          '',
          '== 逐条结果 ==',
          JSON.stringify(values.batchItems ?? [], null, 2),
          '',
          '== 页面诊断 ==',
          diagnostics,
        ].join('\n'),
      };
    }
    if (request.type === 'list.itemDiagnose' && typeof (request as { key?: unknown }).key === 'string') {
      return { diagnostics: await runner.itemDiagnostics((request as { key: string }).key) };
    }
    if (request.type === 'library.list') {
      return { entries: await connection.library() };
    }
    if (request.type === 'plans.status') {
      return connection.planStatus();
    }
    if (request.type === 'plans.nowcoderSchedule.get') {
      return connection.nowcoderSchedule();
    }
    if (request.type === 'plans.nowcoderSchedule.configure') {
      return connection.configureNowcoderSchedule((request as { config?: unknown }).config);
    }
    if (request.type === 'plans.run') {
      const input = request as { planId?: unknown; force?: unknown; nowcoderReviewOnly?: unknown; nowcoderCompanies?: unknown };
      if (input.planId !== 'zsxq-chen-teacher' && input.planId !== 'nowcoder-agent-market') {
        throw new Error('未知的采集计划');
      }
      if (input.nowcoderReviewOnly !== undefined || input.nowcoderCompanies !== undefined) {
        if (input.planId !== 'nowcoder-agent-market' || input.nowcoderReviewOnly !== true) {
          throw new Error('公司筛选只适用于牛客面经的仅待审核模式');
        }
        const companies = input.nowcoderCompanies === undefined ? undefined : nowcoderScheduleConfigSchema.parse({
          enabled: false, companies: input.nowcoderCompanies, reviewOnly: true,
        }).companies;
        return connection.runPlan(input.planId, input.force === true, {
          nowcoderReviewOnly: true, ...(companies ? { nowcoderCompanies: companies } : {}),
        });
      }
      return connection.runPlan(input.planId, input.force === true);
    }
    if (request.type === 'library.entry' && typeof (request as { id?: unknown }).id === 'string') {
      return connection.libraryEntry((request as { id: string }).id);
    }
    if (request.type === 'library.sync') {
      return connection.syncLibrary({
        ...(Array.isArray((request as { ids?: unknown }).ids)
          ? { ids: (request as { ids: string[] }).ids }
          : {}),
        ...((request as { pending?: unknown }).pending === true ? { pending: true } : {}),
      });
    }
    if (request.type === 'library.delete') {
      const input = request as { ids?: string[]; all?: boolean };
      const outcome = await connection.deleteLibrary({
        ...(input.ids ? { ids: input.ids } : {}),
        ...(input.all ? { all: true } : {}),
      });
      // 清空只删得掉本机库里的文件，可「采过没有」的判断还挂在另外两处，
      // 库一空它们就是脏的：页面上的已处理标记会让重采整批跳过，
      // 上一轮的采集明细说的则是一批已经不存在的东西。一起清掉。
      if (input.all) {
        await chrome.storage.local.remove(['batch', 'batchItems']);
        await runner.resetPageMarks();
      }
      return outcome;
    }
    if (request.type === 'list.locate') {
      return { found: await runner.highlight(String((request as { key?: unknown }).key ?? '')) };
    }
    if (request.type === 'batch.stop') {
      runner.stopBatch();
      return { stopped: true };
    }
    if (request.type === 'batch.diagnose') {
      return { diagnostics: await runner.diagnoseList() };
    }
    if (request.type === 'batch.dismiss') {
      await chrome.storage.local.remove(['batch', 'batchItems']);
      return status();
    }
    if (request.type === 'extension.reload') {
      const values = await chrome.storage.local.get(['batch', 'lastJobStatus', 'lastJobUpdatedAt', 'directedRunActive']);
      const signal = updateSignal(values);
      if (signal.busy || signal.directedRunActive || activePlanAttempts.size > 0) throw new Error('浏览器操作进行中，请完成后再重新加载插件');
      // 未打包扩展重新加载会重新读磁盘上的文件，等同于扩展管理页那个 ↻ 按钮。
      chrome.runtime.reload();
      return { reloading: true };
    }
    if (request.type === 'connection.retry') {
      await startExtension(true);
      return status();
    }
    if (request.type === 'library.reveal' && typeof (request as { path?: unknown }).path === 'string') {
      await connection.reveal((request as { path: string }).path);
      return { revealed: true };
    }
    throw new Error('不支持的扩展操作');
  };
  void action()
    .then(value => sendResponse({ ok: true, value }))
    .catch(error =>
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : '扩展操作失败',
      }),
    );
  return true;
});

/**
 * 磁盘上有新产物就自己重新加载，用户不必再去 edge://extensions，也不必等侧栏那个横幅。
 *
 * 先把「为哪个构建重载过」写进磁盘再动手——`chrome.runtime.reload()` 之后这段代码
 * 就不再运行了，写在后面等于没写。加载的目录要是根本不是这份产物（用户从别处加载的），
 * 重载完版本还是没变，这条记录就是唯一能挡住无限重载的东西。
 */
let autoReloadFlight: Promise<void> | undefined;
async function maybeAutoReload(): Promise<void> {
  if (autoReloadFlight) return autoReloadFlight;
  const keys = [
    'update',
    'buildId',
    'autoReloadTried',
    'batch',
    'lastJobStatus',
    'lastJobUpdatedAt',
    'directedRunActive',
  ];
  autoReloadFlight = (async () => {
    const signal = updateSignal(await chrome.storage.local.get(keys));
    await commitAutoReload(signal, {
      remember: buildId => chrome.storage.local.set({ autoReloadTried: buildId }),
      restore: previous => previous === undefined ? chrome.storage.local.remove('autoReloadTried') : chrome.storage.local.set({ autoReloadTried: previous }),
      latest: async () => updateSignal(await chrome.storage.local.get(keys)),
      reload: () => chrome.runtime.reload(),
    });
  })();
  try { await autoReloadFlight; } finally { autoReloadFlight = undefined; }
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create('bridge-reconnect', { periodInMinutes: 1 });
  void startExtension().catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => {
  void startExtension().catch(() => undefined);
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== 'bridge-reconnect') return;
  // 连不上也要接着看一眼：产物可能是用户自己构建的，不必等服务活过来。
  void startExtension()
    .catch(() => undefined)
    .then(() => maybeAutoReload());
});
let staleTabsCleaned = false;
let staleTabsCleanup: Promise<void> | undefined;
async function startExtension(forceRetry = false): Promise<void> {
  if (!staleTabsCleaned) {
    staleTabsCleanup ??= ownedTabs.cleanupStale()
      .then(() => { staleTabsCleaned = true; })
      .finally(() => { staleTabsCleanup = undefined; });
    // Await the exact flight before it can clear the shared slot. Reading the slot again after an
    // unrelated await could mistake a rejected cleanup for success and open the Bridge socket.
    await staleTabsCleanup;
  }
  await configureSidePanel();
  if (forceRetry) await connection.retry();
  else await connection.start();
}

void startExtension().catch(() => undefined);
