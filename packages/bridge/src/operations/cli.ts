import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { operationDraftImportSchema, operationIdSchema, operationPublishSchema, nowcoderPublishingPolicySchema, nowcoderVerificationResumeSchema } from '@data-collector/shared';

import { workflowKey, workflowRequestSchema } from './workflowStore.js';
import { getRecoveryFailureAdvice, recoveryAdviceSchema, recoveryAttemptSchema } from './recovery.js';
import { jobIssues, jobStatus } from '../autopilot/core.js';
import { join } from 'node:path';
import { runAutopilot, type Attempt, type Recovery, type RunSummary } from './autopilot.js';
import { loadConfig } from '../config.js';

interface OperationsIo { stdout(value: string): void; stderr(value: string): void }
interface OperationsCredentials { baseUrl: string; token: string }
class OperationsRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export async function runOperationsCli(args: string[], credentials: OperationsCredentials | (() => Promise<OperationsCredentials>), io: OperationsIo): Promise<number> {
  const action = args[2];
  const values = new Map<string, string>();
  const allowed = new Set(['--source', '--id', '--file', '--port', '--config', '--library', '--query', '--limit', '--pages', '--revision', '--key', '--wait', '--attempt', '--check-url', '--browser', '--account', '--since']);
  let send = false, verificationCompleted = false;
  for (let index = 3; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (key === '--send' && !send) { send = true; index--; continue; }
    if (key === '--verification-completed' && !verificationCompleted) { verificationCompleted = true; index--; continue; }
    if (!key || !allowed.has(key) || !value || value.startsWith('--') || values.has(key)) throw new Error('牛客运营命令参数无效');
    values.set(key, value);
  }
  const actionOptions: Record<string, string[]> = { list: [], add: ['--source'], brief: ['--id'], draft: ['--file'], search: ['--query', '--limit'], context: ['--id', '--pages'], account: ['--id'], publish: ['--id', '--revision', '--key', '--browser', '--account', '--since'], verify: ['--id', '--key', '--pages'], workflow: ['--file', '--id', '--wait'], stats: ['--id'], limits: [], recovery: ['--attempt'], configure: ['--file'], resume: ['--id', '--check-url'], autopilot: [], 'autopilot-status': [] };
  if (!action || !actionOptions[action] || [...values.keys()].some(key => !['--port', '--config', '--library', ...actionOptions[action]!].includes(key)) || (send && action !== 'publish' && action !== 'workflow' && action !== 'autopilot') || (verificationCompleted && action !== 'resume')) throw new Error('牛客运营命令参数无效');
  if (action === 'resume' && !verificationCompleted) throw new Error('恢复需要确认已手动完成验证：--verification-completed');
  let loadedCredentials: OperationsCredentials | undefined;
  const request = async (path: string, method = 'GET', body?: unknown, timeout = 100_000) => {
    if (!loadedCredentials) {
      try { loadedCredentials = typeof credentials === 'function' ? await credentials() : credentials; }
      catch (error) {
        if (action !== 'recovery') throw error;
        throw new OperationsRequestError(401, 'LOCAL_AUTH_UNAVAILABLE', '本机连接授权不可用，请保留配置并恢复已配置插件的连接');
      }
    }
    const response = await fetch(`${loadedCredentials.baseUrl}/v1/nowcoder/operations${path}`, {
      method, signal: AbortSignal.timeout(timeout),
      headers: { authorization: `Bearer ${loadedCredentials.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as { error?: { code?: string; message?: string } };
    if (!response.ok) throw new OperationsRequestError(response.status, result.error?.code ?? 'OPERATIONS_REQUEST_FAILED', result.error?.message ?? `读取牛客运营记录失败：HTTP ${response.status}`);
    return result;
  };
  let result: unknown;
  if (action === 'autopilot-status') {
    const now = Date.now(), jobs = await jobStatus(join(loadConfig(values.has('--config') ? { configDir: values.get('--config')! } : {}).configDir, 'nowcoder-autopilot'), now);
    result = { jobs, issues: jobIssues(jobs, now) };
  } else if (action === 'autopilot') {
    // Without --send this is a rehearsal: it reads and drafts but never reaches a publish request.
    const watchdog = setTimeout(() => process.exit(3), 10 * 60_000); watchdog.unref();
    const summary = (raw: unknown) => raw as RunSummary;
    result = await runAutopilot({ configDir: loadConfig(values.has('--config') ? { configDir: values.get('--config')! } : {}).configDir, live: send, deps: {
      recovery: async attempt => recoveryAdviceSchema.parse(await request(`/recovery?attempt=${attempt}`, 'GET', undefined, 25_000)) as Recovery,
      probeVerification: async id => {
        try { await request('/publishing/resume', 'POST', nowcoderVerificationResumeSchema.parse({ id, verificationCompleted: true }), 180_000); }
        catch (error) { if (error instanceof OperationsRequestError) return 'still_required'; throw error; }
        // Trust only the stored state afterwards, not the response shape.
        return ((await request('/publishing')) as { verification: unknown }).verification === null ? 'cleared' : 'still_required';
      },
      startWorkflow: async (raw, live) => summary(await request('/workflow', 'POST', { ...workflowRequestSchema.parse(raw), ...(live ? { send: true } : {}) })),
      getWorkflow: async id => summary(await request(`/workflow/${workflowKey.parse(id)}`, 'GET', undefined, 10_000)),
      attempts: async id => ((await request(`/${operationIdSchema.parse(id)}`, 'GET', undefined, 10_000)) as unknown as { entry: { publicationAttempts?: Attempt[] } }).entry.publicationAttempts ?? [],
    } });
    clearTimeout(watchdog);
  } else if (action === 'recovery') {
    const attempt = recoveryAttemptSchema.parse(values.get('--attempt'));
    try {
      const raw = await request(`/recovery?attempt=${attempt}`, 'GET', undefined, 25_000);
      const parsed = recoveryAdviceSchema.safeParse(raw);
      result = parsed.success ? parsed.data : getRecoveryFailureAdvice({ now: Date.now(), attempt, code: 'RECOVERY_RESPONSE_INVALID', message: '本机恢复状态无法核验，稍后只读重查', requiresUser: false });
    } catch (error) {
      const api = error instanceof OperationsRequestError ? error : undefined;
      result = getRecoveryFailureAdvice({ now: Date.now(), attempt, code: api?.code ?? 'BRIDGE_UNAVAILABLE',
        message: api?.message ?? '本机服务暂不可用，保留进度并等待恢复',
        requiresUser: api?.status === 401 || api?.status === 403 || ['PUBLISH_HISTORY_UNAVAILABLE', 'PUBLISH_CONTROL_CORRUPT'].includes(api?.code ?? '') });
    }
  } else if (action === 'limits') {
    result = await request('/publishing');
  } else if (action === 'configure' && values.has('--file')) {
    const path = values.get('--file')!;
    if (!isAbsolute(path) || (await stat(path)).size > 16_000) throw new Error('发布限制需要16KB以内的本机绝对路径JSON文件');
    const policy = nowcoderPublishingPolicySchema.parse(JSON.parse(await readFile(path, 'utf8')));
    result = await request('/publishing', 'PUT', policy);
  } else if (action === 'resume') {
    const input = nowcoderVerificationResumeSchema.parse({ id: values.get('--id'), verificationCompleted, ...(values.has('--check-url') ? { checkUrl: values.get('--check-url') } : {}) });
    result = await request('/publishing/resume', 'POST', input);
  } else if (action === 'workflow') {
    if (values.has('--file') === values.has('--id')) throw new Error('workflow需要且仅需要 --file 或 --id');
    const wait = Number(values.get('--wait') ?? 0);
    if (!Number.isInteger(wait) || wait < 0 || wait > 3_600_000) throw new Error('--wait须为0–3600000毫秒');
    if (values.has('--file')) {
      const path = values.get('--file')!;
      if (!isAbsolute(path) || (await stat(path)).size > 256_000) throw new Error('批次需要256KB以内的本机绝对路径JSON文件');
      const raw = JSON.parse(await readFile(path, 'utf8'));
      if (raw?.kind === 'publish' && !send) throw new Error('发布批次必须显式 --send');
      const manifest = workflowRequestSchema.parse(raw);
      result = await request('/workflow', 'POST', { ...manifest, ...(send ? { send: true } : {}) });
    } else {
      if (send) throw new Error('查询原运行不接受 --send');
      result = await request(`/workflow/${workflowKey.parse(values.get('--id'))}`);
    }
    const deadline = Date.now() + wait;
    const running = () => ['running', 'queued'].includes((result as { status: string }).status);
    while (running() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
      result = await request(`/workflow/${workflowKey.parse((result as { runId: string }).runId)}`);
    }
    if (wait > 0 && running()) {
      result = { ...(result as object), waitingTimedOut: true, query: `nowcoder ops workflow --id ${(result as { runId: string }).runId} --wait 600000`, message: '客户端等待到期；Bridge原批次仍继续，未取消，请查询原runId，勿新建补发' };
      io.stdout(`${JSON.stringify(result)}\n`); return 1;
    }
  } else if (action === 'stats' && values.has('--id')) {
    result = await request(`/workflow/${workflowKey.parse(values.get('--id'))}/stats`);
  } else if (action === 'search' && values.has('--query')) {
    const limit = Number(values.get('--limit') ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('搜索条数须为1–20');
    result = await request('/search', 'POST', { query: values.get('--query'), limit });
  } else if (action === 'account' && values.has('--id')) {
    result = await request('/'+operationIdSchema.parse(values.get('--id'))+'/account','POST',{});
  } else if (action === 'context' && values.has('--id')) {
    const id = operationIdSchema.parse(values.get('--id')), maxPages = Number(values.get('--pages') ?? 1);
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 3) throw new Error('读取页数须为1–3');
    result = await request(`/${id}/context`, 'POST', { maxPages });
  } else if (action === 'verify' && values.has('--id') && values.has('--key')) {
    const id = operationIdSchema.parse(values.get('--id')), maxPages = Number(values.get('--pages') ?? 1);
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 3) throw new Error('读取页数须为1–3');
    result = await request(`/${id}/verify`, 'POST', { key: values.get('--key'), maxPages });
  } else if (action === 'publish' && values.has('--id')) {
    if (!send) throw new Error('发送评论必须显式提供 --send；请先审阅已保存的草稿');
    const id = operationIdSchema.parse(values.get('--id'));
    const stored = await request(`/${id}`) as { entry: { contextHash: string } };
    const ownerFields = ['--browser','--account','--since'].filter(k=>values.has(k));
    if (ownerFields.length && ownerFields.length !== 3) throw new Error('评论预期账号须完整提供 --browser --account --since');
    const input = operationPublishSchema.parse({ revision: Number(values.get('--revision')), contextHash: stored.entry.contextHash, key: values.get('--key'), send: true,
      ...(ownerFields.length ? { expectedOwner: { browser: values.get('--browser'), accountId: values.get('--account'), since: values.get('--since') } } : {}) });
    result = await request(`/${id}/publish`, 'POST', input);
  } else if (action === 'list' && !values.has('--source') && !values.has('--id') && !values.has('--file')) {
    result = await request('');
  } else if (action === 'add' && values.has('--source') && !values.has('--id') && !values.has('--file')) {
    result = await request('', 'POST', { sourceId: values.get('--source') });
  } else if (action === 'brief' && values.has('--id') && !values.has('--source') && !values.has('--file')) {
    result = await request(`/${encodeURIComponent(values.get('--id')!)}?brief=1`);
  } else if (action === 'draft' && values.has('--file') && !values.has('--source') && !values.has('--id')) {
    const path = values.get('--file')!;
    if (!isAbsolute(path) || (await stat(path)).size > 64_000) throw new Error('草稿必须来自64KB以内的本机绝对路径JSON文件');
    const draft = operationDraftImportSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    result = await request(`/${draft.opportunityId}`, 'PUT', { revision: draft.revision, contextHash: draft.contextHash, drafts: draft.drafts,
      ...(draft.conversationHash ? { conversationHash: draft.conversationHash } : {}) });
  } else {
    throw new Error('用法：nowcoder ops autopilot [--send] | autopilot-status | recovery [--attempt N] | limits | configure --file /absolute/policy.private.json | resume --id VERIFICATION_ID --verification-completed | workflow --file /absolute/request.private.json [--send] [--wait 600000] | workflow --id RUN_ID [--wait 600000] | stats --id RUN_ID | search --query 关键词 [--limit 10] | add --source ID | account --id ID | context --id ID [--pages 1] | brief --id ID | draft --file /absolute/draft.private.json | publish --id ID --revision N --key KEY --send | verify --id ID --key KEY [--pages 1] | list');
  }
  if ((action === 'add' || action === 'draft') && result && typeof result === 'object' && 'entry' in result) {
    const { body, conversation, ...entry } = (result as { entry: Record<string, unknown> }).entry;
    void body; void conversation; result = { entry };
  }
  io.stdout(`${JSON.stringify(result)}\n`);
  return (action === 'workflow' && (result as { status: string }).status === 'needs_attention') ? 1 : 0;
}
