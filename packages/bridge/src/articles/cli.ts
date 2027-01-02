import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { loadConfig } from '../config.js';
import { ARTICLE_POLICY, recordWatchdog, runArticleAutopilot } from './autopilot.js';
import { EDGE_ARTICLE_POLICY, recordEdgeWatchdog, runEdgeArticleAutopilot } from './edgeAutopilot.js';
import { auditPruneCandidates } from './prune.js';
import { articleIdSchema, articleImportSchema, articleInspectUrlSchema, articlePublishSchema, browserFamilySchema, nowcoderAccountIdSchema } from '@data-collector/shared';

interface Io { stdout(value: string): void; stderr(value: string): void }
const keySchema = z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/u);
export async function runArticlesCli(args: string[], credentials: { baseUrl: string; token: string }, io: Io): Promise<number> {
  const action = args[2], values = new Map<string, string>(); let send = false, markGone = false, execute = false;
  const options: Record<string, string[]> = { list: [], runtime: [], limits: [], draft: ['--file'], preview: ['--id'],
    account: ['--browser', '--account'], inspect: ['--browser', '--account', '--url'], publish: ['--id', '--revision', '--key', '--browser', '--account'], verify: ['--id', '--key'], autopilot: [],
    prune: [] };
  const optionalFlags: Record<string, string[]> = {
    runtime: ['--browser'],
    limits: ['--account'],
    autopilot: ['--account'],
    prune: ['--min-age-days', '--max-views', '--max-likes', '--max-comments', '--limit'],
    inspect: ['--tabs'],
  };
  if (!action || !options[action]) throw new Error('用法：nowcoder articles <list|runtime|limits|draft|account|inspect|preview|publish|verify|autopilot|prune>');
  for (let i = 3; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--send' && (action === 'publish' || action === 'autopilot') && !send) { send = true; continue; }
    if (flag === '--mark-gone' && action === 'prune' && !markGone) { markGone = true; continue; }
    if (flag === '--execute' && action === 'prune' && !execute) { execute = true; continue; }
    if (![...options[action]!, ...(optionalFlags[action] ?? []), '--port', '--config', '--library'].includes(flag) || values.has(flag) || !args[i + 1] || args[i + 1]!.startsWith('--')) throw new Error('牛客文章命令参数无效');
    values.set(flag, args[++i]!);
  }
  // Complete syntactic admission before the first HTTP request.
  for (const flag of options[action]!) if (!values.has(flag)) throw new Error(`缺少参数：${flag}`);
  const id = values.has('--id') ? articleIdSchema.parse(values.get('--id')) : undefined;
  const key = values.has('--key') ? keySchema.parse(values.get('--key')) : undefined;
  const browser = values.has('--browser') ? browserFamilySchema.parse(values.get('--browser')) : undefined;
  const accountId = values.has('--account') ? nowcoderAccountIdSchema.parse(values.get('--account')) : undefined;
  const revision = values.has('--revision') ? z.number().int().positive().parse(Number(values.get('--revision'))) : undefined;
  if (action === 'publish' && !send) throw new Error('发布文章必须显式 --send；请先核对正文、浏览器和账号');
  const request = async (path: string, method = 'GET', body?: unknown): Promise<any> => {
    const response = await fetch(`${credentials.baseUrl}/v1/nowcoder/articles${path}`, { method,
      signal: AbortSignal.timeout(100_000), headers: { authorization: `Bearer ${credentials.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as { error?: { message?: string } };
    if (!response.ok) throw new Error(result.error?.message ?? `文章操作失败：HTTP ${response.status}`);
    return result;
  };
  let result: any;
  if (action === 'prune') {
    const configDir = loadConfig(values.has('--config') ? { configDir: values.get('--config')! } : {}).configDir;
    const parseNonNeg = (flag: string) => values.has(flag) ? z.number().int().nonnegative().parse(Number(values.get(flag))) : undefined;
    const minAgeDays = parseNonNeg('--min-age-days'), maxViews = parseNonNeg('--max-views'), maxLikes = parseNonNeg('--max-likes'), maxComments = parseNonNeg('--max-comments'), rawLimit = parseNonNeg('--limit');
    const limit = execute ? Math.min(rawLimit ?? 3, 5) : rawLimit;
    const report = await auditPruneCandidates({
      configDir,
      ...(minAgeDays !== undefined ? { minAgeDays } : {}),
      ...(maxViews !== undefined ? { maxViews } : {}),
      ...(maxLikes !== undefined ? { maxLikes } : {}),
      ...(maxComments !== undefined ? { maxComments } : {}),
      ...(limit !== undefined ? { limit } : {}),
      markGone: markGone || execute,
    });
    if (!execute) {
      result = report;
    } else {
      const executed: Array<{ id: string; url: string; title: string; deleted: boolean; deletedAt?: string; attention?: unknown; error?: string }> = [];
      let stoppedByAttention = false;
      for (let i = 0; i < report.candidates.length; i++) {
        const candidate = report.candidates[i]!;
        if (i > 0) await new Promise<void>(resolve => setTimeout(resolve, 4000));
        const reason = `prune:age=${candidate.ageDays}d,views=${candidate.views},likes=${candidate.likes},comments=${candidate.comments}`;
        try {
          const response = await request(`/${candidate.id}/delete`, 'POST', { reason });
          if (response?.attention || !response?.deleted) {
            executed.push({ id: candidate.id, url: candidate.url, title: candidate.title, deleted: false, ...(response?.attention ? { attention: response.attention } : {}) });
            stoppedByAttention = true;
            break;
          }
          executed.push({ id: candidate.id, url: candidate.url, title: candidate.title, deleted: true, ...(response.deletedAt ? { deletedAt: response.deletedAt } : {}) });
        } catch (error) {
          executed.push({ id: candidate.id, url: candidate.url, title: candidate.title, deleted: false, error: error instanceof Error ? error.message : String(error) });
          stoppedByAttention = true;
          break;
        }
      }
      result = { ...report, execute: true, executed, ...(stoppedByAttention ? { attention: executed.at(-1)?.attention ?? { code: 'PRUNE_EXECUTION_STOPPED', message: executed.at(-1)?.error ?? '清理中断' } } : {}) };
      const logDir = join(configDir, 'nowcoder-autopilot');
      await mkdir(logDir, { recursive: true, mode: 0o700 });
      await appendFile(join(logDir, 'articles-prune.log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), thresholds: report.thresholds, scanned: report.scanned, alreadyGone: report.alreadyGone.length, deleted: executed.filter(x => x.deleted).map(x => ({ id: x.id, url: x.url, title: x.title })), stoppedByAttention })}\n`);
    }
  } else if (action === 'autopilot') {
    // Without --send this imports and previews one draft; it never reaches the publish endpoint.
    const configDir = loadConfig(values.has('--config') ? { configDir: values.get('--config')! } : {}).configDir;
    if (accountId === EDGE_ARTICLE_POLICY.accountId) {
      const watchdog = setTimeout(() => { io.stdout(`${JSON.stringify({ outcome: 'technical_failure', detail: 'watchdog' })}\n`); void recordEdgeWatchdog(configDir, send).finally(() => process.exit(3)); }, EDGE_ARTICLE_POLICY.watchdogMs); watchdog.unref();
      result = await runEdgeArticleAutopilot({ configDir, live: send, api: request });
      clearTimeout(watchdog);
    } else if (!accountId || accountId === ARTICLE_POLICY.accountId) {
      const watchdog = setTimeout(() => { io.stdout(`${JSON.stringify({ outcome: 'technical_failure', detail: 'watchdog' })}\n`); void recordWatchdog(configDir, send).finally(() => process.exit(3)); }, ARTICLE_POLICY.watchdogMs); watchdog.unref();
      result = await runArticleAutopilot({ configDir, live: send, api: request });
      clearTimeout(watchdog);
    } else {
      throw new Error(`未配置账号 ${accountId} 的自动发文策略`);
    }
  } else if (action === 'draft') {
    const file = values.get('--file')!;
    if (!isAbsolute(file) || (await stat(file)).size > 128_000) throw new Error('草稿须为128KB以内的本机绝对路径JSON文件');
    result = await request('', 'POST', articleImportSchema.parse(JSON.parse(await readFile(file, 'utf8'))));
    if (result.entry) { const { body: _body, ...entry } = result.entry; result = { entry }; }
  } else if (action === 'publish') {
    const saved = await request(`/${id}`);
    result = await request(`/${id}/publish`, 'POST', articlePublishSchema.parse({ revision, contentHash: saved.entry.contentHash, key, browser, accountId, send: true }));
  } else if (action === 'preview') result = await request(`/${id}/preview`, 'POST', {});
  else if (action === 'account') result = await request('/account', 'POST', { browser, accountId });
  else if (action === 'inspect') {
    const tabs = values.get('--tabs')?.split(',').map(s => s.trim()).filter(Boolean);
    result = await request('/inspect', 'POST', { browser, accountId, url: articleInspectUrlSchema.parse(values.get('--url')), ...(tabs?.length ? { clickTabs: tabs } : {}) });
  }
  else if (action === 'verify') result = await request(`/${id}/verify`, 'POST', { key });
  else if (action === 'runtime') result = await request(browser ? `/runtime?browser=${encodeURIComponent(browser)}` : '/runtime');
  else if (action === 'limits') result = await request(accountId ? `/limits?accountId=${encodeURIComponent(accountId)}` : '/limits');
  else result = await request(action === 'list' ? '' : `/${action}`);
  io.stdout(`${JSON.stringify(result)}\n`);
  return result?.attention || result?.kind === 'attention' || (['publish', 'verify'].includes(action) && result?.publication?.state !== 'published') ? 1 : 0;
}
