import { describe, expect, it, vi } from 'vitest';
import { articleRejection, articleTick, dataRejection, currentSlot, extractQuestions, initialArticleState, nextForm, pickSources, remember, repetition, type ArticleDeps, type GeneratedArticle, type Leaf } from '../../packages/bridge/src/articles/autopilot.js';

const AM = Date.parse('2026-11-07T02:40:00.000Z'); // 10:40 Shanghai
const body = `今晚拿这场的题自己模拟练习一遍，下面是我挑的几题。\n\n1. 队列不一致怎么定位？\n\n${'先画时间线，再看消息和状态。'.repeat(30)}`;
const article: GeneratedArticle = { decision: 'write', title: '腾讯 后台开发二面', body, notes: '' };
const leaf: Leaf = { key: 'k', company: 'Tencent', label: 'l', url: 'https://x/k.md', updatedAt: '2026-11-01' };
function harness(publication: Record<string, unknown> = { state: 'published', evidence: 'observed' }) {
  const calls: Array<[string, string | undefined]> = [];
  const deps: ArticleDeps = { now: () => AM, sleep: async () => undefined, notify: vi.fn(async () => undefined), catalog: async () => [leaf], source: async () => 'q', generate: async () => ({ value: article }),
    api: async (path, method) => { calls.push([path, method]);
      if (path === '/runtime') return { connected: true, active: false };
      if (path === '/limits') return { verification: null, nextAllowedAt: null };
      if (path.endsWith('/publish')) return { publication, receipt: { url: 'u' } };
      return { entry: { id: 'article-1', revision: 1, contentHash: 'h', preview: { identity: { userId: '544222414' } } } }; } };
  return { deps, calls };
}
const run = (state: ReturnType<typeof initialArticleState>, deps: ArticleDeps, live = true) => articleTick(state, deps, { live, save: async () => undefined });

describe('article autopilot', () => {
  it('publishes once per slot', async () => {
    const { deps, calls } = harness(), state = initialArticleState();
    expect((await run(state, deps)).outcome).toBe('published');
    expect((await run(state, deps)).outcome).toBe('not_due');
    expect(calls.filter(([p]) => p.endsWith('/publish'))).toHaveLength(1);
  });
  it('never reaches publish in rehearsal', async () => {
    const { deps, calls } = harness();
    expect((await run(initialArticleState(), deps, false)).outcome).toBe('dry_run_draft');
    expect(calls.some(([p]) => p.endsWith('/publish'))).toBe(false);
  });
  it('waits out a network outage without using a try, then publishes', async () => {
    let up = false, now = AM; const { deps } = harness(); deps.now = () => now; deps.online = async () => { if (!up) throw new Error('fetch failed'); return true; };
    const state = initialArticleState();
    for (let i = 0; i < 40; i++) { await run(state, deps); now += 60_000; }
    expect(state.tries).toEqual({}); expect(state.slots).toEqual({}); expect(deps.notify).toHaveBeenCalledOnce();
    up = true; now += 5 * 60_000;
    expect((await run(state, deps)).outcome).toBe('published');
  });
  it('marks an uncertain slot done without retrying', async () => {
    const { deps } = harness({ state: 'uncertain' }), state = initialArticleState();
    expect((await run(state, deps)).outcome).toBe('isolated_uncertain');
    expect((await run(state, deps)).outcome).toBe('not_due');
    expect(deps.notify).toHaveBeenCalledOnce();
  });
  it('resolves a crashed attempt from the journal', async () => {
    const { deps, calls } = harness(), state = initialArticleState(), id = '2026-11-07-am';
    state.inflight = { key: 'key-000000000', id: 'article-1', slot: id };
    state.retryAt = new Date(AM + 60_000).toISOString();
    expect((await run(state, deps)).outcome).toBe('not_due');
    expect(state.slots[id]).toBeUndefined();
    expect(state.inflight).toBeNull();
    expect(calls.some(([p]) => p.endsWith('/publish'))).toBe(false);
  });
  it('closes the slot when the journal shows an attempt', async () => {
    const h = harness(), api = h.deps.api, state = initialArticleState(), id = '2026-11-07-am';
    h.deps.api = async (p, m, b) => p === '/article-1' ? { entry: { publicationAttempts: [{ key: 'key-000000000', state: 'uncertain' }] } } : api(p, m, b);
    state.inflight = { key: 'key-000000000', id: 'article-1', slot: id };
    expect(await run(state, h.deps)).toMatchObject({ outcome: 'isolated_uncertain', detail: 'recovered' }); // logged, not silent
    expect(state.slots[id]?.state).toBe('uncertain');
  });
  it('keeps the slot open when the plugin refuses before clicking', async () => {
    const { deps } = harness({ state: 'rejected', message: 'x' }), state = initialArticleState();
    expect((await run(state, deps)).outcome).toBe('rejected');
    expect(state.slots['2026-11-07-am']).toBeUndefined();
    expect(deps.notify).not.toHaveBeenCalled();
  });
  it('rejects a different account', async () => {
    const h = harness(), api = h.deps.api;
    h.deps.api = async (p, m, b) => p.endsWith('/preview') ? { entry: { preview: { identity: { userId: '1' } } } } : api(p, m, b);
    expect((await run(initialArticleState(), h.deps)).detail).toBe('account-mismatch');
  });
  it('caps model calls when a slot keeps failing', async () => {
    let now = AM; const generate = vi.fn(async () => ({ value: { ...article, decision: 'skip' as const } })), { deps } = harness(); deps.now = () => now; deps.generate = generate; deps.catalog = async () => [{ ...leaf, url: `u${generate.mock.calls.length}` }];
    const state = initialArticleState();
    for (let minute = 0; minute < 80; minute++) { await run(state, deps); now += 60_000; }
    expect(generate).toHaveBeenCalledTimes(3);
    expect(state.slots['2026-11-07-am']?.state).toBe('gave_up');
  });
  it('enforces windows, rotation and content rules', () => {
    expect(currentSlot(AM)?.id).toBe('2026-11-07-am');
    expect(currentSlot(Date.parse('2026-11-07T05:00:00.000Z'))?.id).toBe('2026-11-07-am'); // late attempts until 13:30
    expect(currentSlot(Date.parse('2026-11-07T06:00:00.000Z'))).toBeNull();
    expect(pickSources([leaf, { ...leaf, company: 'Meituan', url: 'm' }], [], 'Bytedance')[0]?.company).toBe('Meituan');
    expect(articleRejection(article, 'Tencent')).toBeUndefined();
    expect(articleRejection({ ...article, title: '腾讯 二面｜整理版' }, 'Tencent')).toBe('title');
    expect(articleRejection({ ...article, body: body.replace('今晚拿这场的题自己模拟练习一遍', '这场面试题如下') }, 'Tencent')).toBe('missing-practice-context');
    expect(articleRejection({ ...article, body: body.replace('下面是', '今天热榜上看到，下面是') }, 'Tencent')).toBe('mentions-hot-list');
    expect(articleRejection({ ...article, body: `${body}\n\n这里我卡了` }, 'Tencent')).toBe('stock-phrase');
    expect(articleRejection({ ...article, body: `${body}\n\n面试官问我这题` }, 'Tencent')).toBe('invented-experience');
    expect(articleRejection({ ...article, body: `${body}\n\nhttps://a.cn` }, 'Tencent')).toBe('promotion');
    for (const head of ['第1题：', '第一题，', '1）', '一、']) expect(articleRejection({ ...article, body: body.replace('1. ', head) }, 'Tencent')).toBeUndefined();
    expect(articleRejection({ ...article, body: body.replace('1. ', '') }, 'Tencent')).toBe('layout');
  });
});

describe('data posts', () => {
  const bundle = { lines: ['站内已发布面经：243 篇', '问到 上下文 的：156 篇，占 64%'], numbers: new Set(['243', '156', '64%', '64']) };
  const body = `整理面经时发现一件事，大家最怕的不是算法题。\n\n1. 站内 243 篇面经里，156 篇问到了上下文，占 64%。准备时先把上下文管理讲顺。\n\n这些面经我都看过。${'后面是建议。'.repeat(40)}\n\n你们最近被问最多的是哪个？`;
  const ok = { decision: 'write' as const, title: 'AI 面试最怕被问哪一题？', body, notes: '' };
  it('accepts a post whose numbers all come from the site', () => expect(dataRejection(ok, bundle)).toBeUndefined());
  it('rejects invented numbers, invented experience and extra links', () => {
    expect(dataRejection({ ...ok, body: body.replace('64%', '70%') }, bundle)).toBe('unbacked-number');
    expect(dataRejection({ ...ok, body: `${body}\n\n我当过面试官` }, bundle)).toBe('invented-experience');
    expect(dataRejection({ ...ok, body: `${body}\n\nagent-journey.cn` }, bundle)).toBe('domain-present');
    expect(dataRejection({ ...ok, title: '243 篇面经统计告诉你' }, bundle)).toBe('title');
    expect(dataRejection({ ...ok, title: '这个标题写得特别特别长长长长长长长长长长长长长长长长长长长长长' }, bundle)).toBe('title');
  });
  it('writes a data post in the evening slot', async () => {
    const PM = Date.parse('2026-11-07T10:40:00.000Z'), prompts: string[] = [];
    const { deps, calls } = harness(); deps.now = () => PM; deps.dataBundle = async () => bundle; deps.generate = async prompt => { prompts.push(prompt); return { value: ok }; };
    expect((await run(initialArticleState(), deps)).outcome).toBe('published');
    expect(prompts[0]).toContain('<stats>');
    expect(calls.find(([p, m]) => p === '' && m === 'POST')).toBeTruthy();
  });
});

describe('anti-template (2026-12-09 owner: posts all looked the same)', () => {
  const post = (title: string, body: string): GeneratedArticle => ({ decision: 'write', title, body, notes: '' });
  it('rejects a post that reuses a recent opening or closing, ignoring the title', () => {
    const state = initialArticleState();
    remember(state, 'data', post('反问能问项目有没有人用吗', '面 AI 应用岗，直接问这个 Agent 现在有人用吗\n\n中间\n\n最近在面的朋友，你们会问到这一步吗？'));
    expect(repetition(post('别的', '面 AI 应用岗，直接问这个 Agent 有没有在跑\n\n中间\n\n收尾不一样的一句话'), state.recent!)).toBe('repeated-opening');
    expect(repetition(post('别的', '完全不同的开头一句\n\n中间\n\n最近在面的朋友，你们会问到这一步吗'), state.recent!)).toBe('repeated-closing');
    expect(repetition(post('别的', '完全不同的开头一句\n\n中间\n\n评论区说说你们怎么选'), state.recent!)).toBeUndefined();
    remember(state, 'interview', post('字节飞书AI应用工程师一面', '字节飞书AI应用工程师一面的题我练了一遍\n\n1. 题\n\n结尾甲'));
    expect(repetition(post('字节飞书AI应用工程师一面', '字节飞书AI应用工程师一面跨度很大\n\n1. 题\n\n结尾乙'), state.recent!)).toBeUndefined();
  });
  it('bans the fixed site sentence and identity line, and alternates the morning link', async () => {
    expect(articleRejection({ ...article, body: `${body}\n\n这场面试的完整题目和解析在我自己维护的 agent-journey.cn` }, 'Tencent')).toBe('stock-phrase');
    expect(articleRejection({ ...article, body: `${body}\n\n我在 agent-journey.cn 把这题拆了` }, 'Tencent', { domain: false })).toBe('domain-present');
    const prompts: string[] = [], { deps } = harness(); deps.generate = async prompt => { prompts.push(prompt); return { value: { ...article, body: `${body}\n\n我在 agent-journey.cn 把这题拆了` } }; };
    const state = initialArticleState(); remember(state, 'interview', { ...article, body: `${body}\n\nagent-journey.cn` });
    expect((await run(state, deps)).outcome).toBe('no_article');
    expect(prompts[0]).toContain('这一篇不提任何网站');
    expect(prompts[1]).toContain('<style_guide>');
  });
  it('rotates evening forms and needs real questions for the substance forms', () => {
    expect([nextForm(undefined), nextForm('list'), nextForm('view'), nextForm('ask')]).toEqual(['list', 'view', 'ask', 'list']);
    const bundle = { lines: [], numbers: new Set<string>() };
    expect(dataRejection(post('最近 Agent 面经里追问最狠的几道', `开头一句\n\n1. 题一\n\n2. 题二\n\n${'说明。'.repeat(200)}`), bundle, { form: 'list' })).toBe('layout');
    expect(dataRejection(post('大家怎么选', `我维护面经站，看了不少真实面经。\n\n${'选项。'.repeat(40)}`), bundle, { form: 'ask' })).toBe('stock-phrase');
  });
  it('reads questions from a site interview', () => {
    const md = '### 字节飞书 AI 应用一面：Runtime\n\n<details><summary>（1）1～N 选 K 个数，复杂度是多少？</summary></details>\n<details data-knowledge-key="x"><summary>（2）为什么不直接用 Claude Code？</summary></details>';
    expect(extractQuestions(md)).toEqual({ title: '字节飞书 AI 应用一面：Runtime', questions: ['1～N 选 K 个数，复杂度是多少？', '为什么不直接用 Claude Code？'] });
  });
});

describe('seeding recent posts', () => {
  it('rebuilds recent from sent articles and starts the evening rotation at the list form', async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
    const { seedRecent } = await import('../../packages/bridge/src/articles/autopilot.js');
    const dir = await mkdtemp(join(tmpdir(), 'seed-'));
    await writeFile(join(dir, 'article-a.json'), JSON.stringify({ status: 'published', createdAt: '2026-12-08T10:00:00Z', title: '找实习还要不要挑方向', body: '想做 Agent\n\n正在找实习的，你们现在还坚持方向吗', provenance: 'personal' }));
    await writeFile(join(dir, 'article-b.json'), JSON.stringify({ status: 'draft', createdAt: '2026-12-08T11:00:00Z', title: 'x', body: 'y', provenance: 'personal' }));
    const state = initialArticleState(); await seedRecent(state, dir);
    expect(state.recent?.map(p => [p.kind, p.title])).toEqual([['data', '找实习还要不要挑方向']]);
    expect(nextForm(state.dataForms?.at(-1))).toBe('list');
  });
});

describe('stability (2026-12-09 owner: a scheduled post must not fail while running)', () => {
  const PM = Date.parse('2026-11-07T10:40:00.000Z');
  it('rewrites a rejected draft with the reason instead of giving up the slot', async () => {
    const prompts: string[] = [], { deps } = harness(); let n = 0;
    deps.generate = async prompt => { prompts.push(prompt); n += 1; return { value: n <= 2 ? { ...article, body: `${body}\n\n这里我卡了` } : article }; };
    expect((await run(initialArticleState(), deps)).outcome).toBe('published');
    expect(prompts.some(p => p.includes('<previous_attempt>') && p.includes('固定句子'))).toBe(true);
  });
  it('retries a model call that timed out once', async () => {
    const { deps } = harness(); let calls = 0;
    deps.generate = async () => { calls += 1; if (calls === 1) throw new Error('起草超时'); return { value: article }; };
    expect((await run(initialArticleState(), deps)).outcome).toBe('published');
  });
  it('tells the user once when the plugin stays disconnected, and once more if the slot is missed', async () => {
    let now = PM; const h = harness(), api = h.deps.api; h.deps.now = () => now;
    h.deps.api = async (p, m, b) => p === '/runtime' ? { connected: false } : api(p, m, b);
    const wake = vi.fn(async () => undefined); h.deps.wakeBrowser = wake;
    const state = initialArticleState(); state.slots['2026-11-07-am'] = { state: 'published' };
    for (let i = 0; i < 200; i++) { await run(state, h.deps); now += 60_000; }
    const messages = (h.deps.notify as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('插件没连上');
    expect(messages[1]).toContain('2026-11-07-pm 没发出');
    expect(state.slots['2026-11-07-pm']?.state).toBe('missed');
    expect(wake.mock.calls.length).toBeGreaterThanOrEqual(10); // every 10 minutes from minute 3
  });
  it('reports a slot during which the runner never ran', async () => {
    const { deps } = harness(); deps.now = () => Date.parse('2026-11-07T14:00:00.000Z'); // 22:00, both slots over
    const state = initialArticleState(); state.slots['2026-11-07-am'] = { state: 'published' };
    expect((await run(state, deps)).outcome).toBe('not_due');
    expect(deps.notify).toHaveBeenCalledWith(expect.stringContaining('没有跑起来'));
  });
});

describe('watchdog (12-01/12-03/12-04: killed silently right after sending)', () => {
  it('outlasts the tick budget plus one draft and the publish, and ends before the lock goes stale', async () => {
    const { ARTICLE_POLICY } = await import('../../packages/bridge/src/articles/autopilot.js');
    expect(ARTICLE_POLICY.draftWorstMs).toBeGreaterThanOrEqual(3 * ARTICLE_POLICY.codexTimeoutMs);
    expect(ARTICLE_POLICY.tickBudgetMs + ARTICLE_POLICY.draftWorstMs + ARTICLE_POLICY.publishWorstMs).toBeLessThan(ARTICLE_POLICY.watchdogMs);
    expect(ARTICLE_POLICY.watchdogMs).toBeLessThan(ARTICLE_POLICY.lockStaleMs);
  });
  it('logs the killed run and tells the user', async () => {
    const { mkdtemp, mkdir, readFile } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
    const { recordWatchdog } = await import('../../packages/bridge/src/articles/autopilot.js');
    const dir = await mkdtemp(join(tmpdir(), 'wd-')); await mkdir(join(dir, 'nowcoder-autopilot'));
    const notify = vi.fn(async () => undefined);
    await recordWatchdog(dir, true, notify);
    expect(JSON.parse(await readFile(join(dir, 'nowcoder-autopilot', 'articles.log.jsonl'), 'utf8'))).toMatchObject({ outcome: 'technical_failure', detail: 'watchdog' });
    expect(notify).toHaveBeenCalledOnce();
  });
});
