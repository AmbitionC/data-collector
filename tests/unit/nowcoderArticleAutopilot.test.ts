import { describe, expect, it, vi } from 'vitest';
import { articleRejection, articleTick, dataRejection, currentSlot, extractQuestions, formatArticleBody, initialArticleState, isSoeDay, nextForm, nextInterviewStyle, pickSoeQuestions, pickSources, remember, repetition, soeModuleLines, soeRejection, styleGuide, topicRoundupRejection, type ArticleDeps, type GeneratedArticle, type Leaf, type SoePaper, type SoeQuestion } from '../../packages/bridge/src/articles/autopilot.js';

const AM = Date.parse('2026-11-07T02:40:00.000Z'); // 10:40 Shanghai
const body = `今晚拿这场的题自己模拟练习一遍，下面是我挑的几题。\n\n1. 队列不一致怎么定位？\n\n${'先画时间线，再看消息和状态。'.repeat(30)}`;
const article: GeneratedArticle = { decision: 'write', title: '腾讯 后台开发二面', body, notes: '' };
const leaf: Leaf = { key: 'k', company: 'Tencent', label: 'l', url: 'https://x/k.md', updatedAt: '2026-11-01' };
function harness(publication: Record<string, unknown> = { state: 'published', evidence: 'observed' }) {
  const calls: Array<[string, string | undefined]> = [];
  const deps: ArticleDeps = { now: () => AM, sleep: async () => undefined, notify: vi.fn(async () => undefined), catalog: async () => [leaf], source: async () => 'q', generate: async () => ({ value: article }),
    api: async (path, method) => { calls.push([path, method]);
      if (path === '/runtime') return { connected: true, active: false };
      if (path === '/limits') return { verification: null, nextAllowedAt: null, domainBudget: { allowNext: true } };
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
  it.each([true, false, undefined])('chooses a plain morning post when shared domain permission is %s', async allowNext => {
    const { deps } = harness(), api = deps.api, prompts: string[] = [];
    deps.api = async (path, ...args) => path === '/limits' ? (allowNext === undefined ? {} : { domainBudget: { allowNext } }) : api(path, ...args);
    deps.generate = async prompt => { prompts.push(prompt); return { value: article }; };
    expect((await run(initialArticleState(), deps)).outcome).toBe('published');
    expect(prompts[0]).toContain('这一篇不提任何网站');
    expect(articleRejection({ ...article, title: '腾讯 AGENT-JOURNEY.CN' }, 'Tencent', { domain: false })).toBe('domain-present');
  });
  it('leaves the slot open when a comment consumes the last mention during article preparation', async () => {
    const state = initialArticleState(), { deps, calls } = harness(), api = deps.api;
    deps.promotionAllowed = true;
    let reads = 0;
    deps.api = async (path, ...args) => path === '/limits' ? { domainBudget: { allowNext: ++reads === 1 } } : api(path, ...args);
    deps.generate = async () => ({ value: { ...article, body: [body, '我维护的 Agent Journey 里把这题拆了'].join('\n\n') } });
    const result = await run(state, deps);
    expect(calls.some(([p]) => p.endsWith('/publish'))).toBe(false);
    expect(result).toMatchObject({ outcome: 'no_article', detail: 'domain-share' });
    expect(state.inflight).toBeNull();
    expect(state.slots).toEqual({});
    expect(state.used).toEqual([]);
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
    // Zero-opener bare-modules style is valid without forced "整理/备考/模拟/练习" opening words.
    expect(articleRejection({ ...article, body: `一、项目深挖\n\n1. 队列不一致怎么定位？\n\n${'2. 异步消费怎么保证幂等和重试上限？\n\n'.repeat(12)}#面经# #腾讯#` }, 'Tencent')).toBeUndefined();
    expect(formatArticleBody('二、Embedding与RRF\n6. 第一问\n7. 第二问\nA. 选项甲\nB. 选项乙')).toBe('二、Embedding与RRF\n\n6. 第一问\n\n7. 第二问\nA. 选项甲\nB. 选项乙');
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
  it('writes a data post in the evening slot and routes ask/view to dynamic format', async () => {
    const PM = Date.parse('2026-11-07T10:40:00.000Z'), prompts: string[] = [], payloads: unknown[] = [];
    const { deps, calls } = harness(), origApi = deps.api;
    deps.now = () => PM; deps.dataBundle = async () => bundle; deps.generate = async prompt => { prompts.push(prompt); return { value: ok }; };
    deps.api = async (path, method, body) => { if (path === '' && method === 'POST') payloads.push(body); return origApi(path, method, body); };
    const res = await run(initialArticleState(), deps);
    expect(res).toMatchObject({ outcome: 'published', form: 'ask', format: 'dynamic' });
    expect(prompts[0]).toContain('<stats>');
    expect(calls.find(([p, m]) => p === '' && m === 'POST')).toBeTruthy();
    expect(payloads[0]).toMatchObject({ format: 'dynamic' });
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
  it('bans the fixed site sentence and identity line, keeps simple honest domain rules, and alternates the morning link', async () => {
    expect(articleRejection({ ...article, body: `${body}\n\n这场面试的完整题目和解析在我自己维护的 agent-journey.cn` }, 'Tencent')).toBe('stock-phrase');
    expect(articleRejection({ ...article, body: `${body}\n\n我在 agent-journey.cn 把这题拆了` }, 'Tencent', { domain: false })).toBe('domain-present');
    expect(articleRejection({ ...article, body: `${body}\n\n这道题在agent-journey.cn上有拆解。` }, 'Tencent', { domain: true })).toBe('brand-disclosure');
    expect(articleRejection({ ...article, body: `${body}\n\n这道题的拆解我也整理在自己维护的agent-journey.cn里了，可以去看看。` }, 'Tencent', { domain: true })).toBe('brand-solicitation');
    expect(articleRejection({ ...article, body: `${body}\n\n这道题的拆解我也整理在自己维护的agent-journey.cn里了。` }, 'Tencent', { domain: true })).toBeUndefined();
    // Simple generalized rule allows honest disclosure in any position (including opening source attribution).
    expect(articleRejection({ ...article, body: `顺手把这场归档到自己维护的agent-journey.cn了。\n\n${body}` }, 'Tencent', { domain: true })).toBeUndefined();
    const prompts: string[] = [], { deps } = harness(); deps.promotionAllowed = true; deps.generate = async prompt => { prompts.push(prompt); return { value: { ...article, body: `${body}\n\n这道题的拆解我也整理在自己维护的agent-journey.cn里了。` } }; };
    const state = initialArticleState(); remember(state, 'interview', { ...article, body: `${body}\n\n这道题的拆解我也整理在自己维护的agent-journey.cn里了。` });
    expect((await run(state, deps)).outcome).toBe('no_article');
    expect(prompts[0]).toContain('这一篇不提任何网站');
    expect(prompts[1]).toContain('<style_guide>');
  });
  it('rotates morning interview styles and tilts evening forms toward ask without hashtag closing collisions', () => {
    expect([nextInterviewStyle(undefined), nextInterviewStyle('bare-modules'), nextInterviewStyle('hook-feel-full'), nextInterviewStyle('topic-roundup')])
      .toEqual(['bare-modules', 'hook-feel-full', 'topic-roundup', 'bare-modules']);
    expect([nextForm([]), nextForm(['ask']), nextForm(['ask', 'list']), nextForm(['ask', 'list', 'ask']), nextForm(['ask', 'list', 'ask', 'view'])])
      .toEqual(['ask', 'list', 'ask', 'view', 'ask']);
    const state = initialArticleState();
    remember(state, 'interview', post('字节一面', '第一段甲\n\n中间内容不同\n\n结尾甲不一样\n\n#面经# #Agent面经# #后端面试#'));
    expect(repetition(post('腾讯一面', '第一段乙\n\n另一场题目\n\n结尾乙也不一样\n\n#面经# #Agent面经# #后端面试#'), state.recent!)).toBeUndefined();
    const roundupBody = `翻了自己维护的agent-journey.cn近期几场大厂一面，问到RAG和重试的追问很集中。\n\n${Array.from({ length: 8 }, (_, i) => `${i + 1}. 字节一面：关于上下文压缩和工具超时兜底第${i + 1}问怎么处理？这里重点分清重试边界。`).join('\n\n')}\n\n#面经# #Agent面经#`;
    expect(topicRoundupRejection(post('字节美团快手Agent一面高频题', roundupBody), { domain: true })).toBeUndefined();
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
    expect(nextForm(state.dataForms)).toBe('list');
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

describe('央国企 posts (2026-12-14 owner: reach the 国央企 audience already on nowcoder)', () => {
  const TUE_AM = Date.parse('2026-12-15T02:40:00.000Z'); // Tuesday 10:40 Shanghai
  const paper: SoePaper = { slug: 'icbc', short: '工商银行', count: 141, modules: { 常识判断: { 常识: { 政治时政: 14, 法律: 5 } }, 专业知识: { 专业知识: { 经济金融: 40, 计算机: 12 } } } };
  const q = (id: string, module: string, stem: string, extra: Partial<SoeQuestion> = {}): SoeQuestion => ({ id, module, type: module, point: 'p', stem, options: { A: '甲', B: '乙', C: '丙', D: '丁' }, material: null, figs: [], ...extra });
  const bank = [q('icbc-001', '常识判断', '下列哪项属于宪法规定的公民基本权利（ ）'), q('icbc-002', '专业知识', '商业银行最主要的资金来源是（ ）'), q('icbc-003', '专业知识', 'TCP 协议工作在网络模型的哪一层（ ）'),
    q('icbc-004', '数量关系', '材料中，哪一数据是先验概率（ ）', { material: 'icbc-m5' }), q('icbc-005', '言语理解', '依次填入画横线部分最恰当的一项是（ ）')];
  const soeBody = `这两天在刷工商银行的汇编卷，最大的感觉是专业知识占得比我想的多。\n\n专业知识 52 题，经济金融就有 40，常识判断 19 题，计算机 12 道。\n\n1. 下列哪项属于宪法规定的公民基本权利（ ）\nA. 甲 B. 乙 C. 丙 D. 丁\n\n2. 商业银行最主要的资金来源是（ ）\nA. 甲 B. 乙 C. 丙 D. 丁\n\n3. TCP 协议工作在网络模型的哪一层（ ）\nA. 甲 B. 乙 C. 丙 D. 丁\n\n${'第二题看着简单，但很容易把存款和借款混在一起，选之前先想清楚负债端到底靠什么。'.repeat(5)}\n\n这家的题我维护的 Agent Journey 里整理好了，按模块刷。答案先不放，评论区对一下。`;
  const soeArticle: GeneratedArticle = { decision: 'write', title: '工商银行笔试到底考些什么', body: soeBody, notes: '' };
  const numbers = new Set(['141', '14', '5', '40', '12', '19', '52']);
  it('runs only on Tuesday and Friday mornings', () => {
    expect(isSoeDay(TUE_AM)).toBe(true); expect(isSoeDay(TUE_AM + 86_400_000)).toBe(false); expect(isSoeDay(TUE_AM + 3 * 86_400_000)).toBe(true);
  });
  it('keeps stand-alone questions only and spreads them over modules', () => {
    const picked = pickSoeQuestions(bank);
    expect(picked.map(x => x.id)).not.toContain('icbc-004');
    expect(picked.slice(0, 3).map(x => x.module)).toEqual(['常识判断', '专业知识', '言语理解']);
  });
  it('lists module counts that the post may quote', () => {
    expect(soeModuleLines(paper)).toEqual(['专业知识 52 题：经济金融 40、计算机 12', '常识判断 19 题：政治时政 14、法律 5']);
  });
  it('accepts a grounded post and rejects real-exam claims, invented numbers, extra links and missing questions', () => {
    expect(soeRejection(soeArticle, paper, bank, numbers)).toBeUndefined();
    expect(soeRejection({ ...soeArticle, title: '农行笔试考什么' }, paper, bank, numbers)).toBe('title');
    expect(soeRejection({ ...soeArticle, body: soeBody.replace('汇编卷', '真题') }, paper, bank, numbers)).toBe('called-real-exam');
    expect(soeRejection({ ...soeArticle, body: soeBody.replace('40', '45') }, paper, bank, numbers)).toBe('unbacked-number');
    expect(soeRejection({ ...soeArticle, body: `${soeBody}\n\n再说一次 agent-journey.cn` }, paper, bank, numbers)).toBe('domain-repeated');
    expect(soeRejection({ ...soeArticle, body: soeBody.replace('TCP 协议工作在网络模型的哪一层', '这题我就不抄了') }, paper, bank, numbers)).toBe('missing-questions');
    expect(soeRejection({ ...soeArticle, body: soeBody.replace('这两天在刷', '我去年考过') }, paper, bank, numbers)).toBe('invented-experience');
  });
  it('also suppresses the domain in the written-test slot when the shared cap is reached', async () => {
    const { deps, calls } = harness(), api = deps.api, prompts: string[] = [];
    deps.api = async (path, ...args) => path === '/limits' ? { domainBudget: { allowNext: false } } : api(path, ...args);
    deps.now = () => TUE_AM; deps.generate = async prompt => { prompts.push(prompt); return { value: soeArticle }; };
    deps.soe = { papers: async () => [paper], questions: async () => bank };
    await run(initialArticleState(), deps);
    expect(prompts[0]).toContain('这一篇不提任何网站');
    expect(calls.some(([p]) => p.endsWith('/publish'))).toBe(false);
  });
  it('writes the Tuesday morning post from the bank, then rotates to another paper', async () => {
    const { deps, calls } = harness(); deps.now = () => TUE_AM; deps.generate = async () => ({ value: { ...soeArticle, body: soeArticle.body.replace('这家的题我维护的 Agent Journey 里整理好了，按模块刷。', '') } });
    deps.soe = { papers: async () => [paper, { ...paper, slug: 'abc', short: '农业银行', count: 108 }], questions: async () => bank };
    const state = initialArticleState();
    expect(await run(state, deps)).toMatchObject({ outcome: 'published', kind: 'soe', paper: 'icbc' });
    expect(state.soeUsed).toEqual(['icbc']); expect(state.recent?.at(-1)?.kind).toBe('soe');
    expect(calls.filter(([p]) => p.endsWith('/publish'))).toHaveLength(1);
  });
  it('falls back to the interview post when the bank cannot be read, and leaves other days alone', async () => {
    const { deps } = harness(); deps.now = () => TUE_AM; deps.soe = { papers: async () => { throw new Error('down'); }, questions: async () => [] };
    const fallback = await run(initialArticleState(), deps);
    expect(fallback.outcome).toBe('published'); expect(fallback.kind).toBeUndefined();
    const other = harness(); other.deps.now = () => TUE_AM + 86_400_000; const papers = vi.fn(async () => [paper]); other.deps.soe = { papers, questions: async () => bank };
    await run(initialArticleState(), other.deps); expect(papers).not.toHaveBeenCalled();
  });
  it('loads the canonical interview-ops-writing skill without stale November templates and rejects legacy source-date disclosures', async () => {
    const guide = await styleGuide();
    expect(guide).toContain('interview-ops-writing');
    expect(guide).toContain('零开场');
    expect(guide).not.toContain('保持“模拟备考”语境清楚');
    expect(guide).not.toContain('短提问三天最多一次');
    expect(articleRejection({
      decision: 'write',
      title: '快手电商 大模型数据应用开发实习一面',
      body: `原帖发布于 2026 年 4 月 8 日，以下为原记录的 14 组问题。\n\n1. Netty 多路复用？\n\n${'补充一些具体场景与追问细节。'.repeat(20)}`,
      notes: '',
    }, 'Kuaishou')).toBe('invented-experience');
    const cleanListBody = '1. 字节一面：RRF 融合时分母常数 k 怎么选？为什么不能直接把向量相似度和 BM25 原始分相加？很多同学卡在量纲和排序鲁棒性上。\n\n2. 美团一面：向量召回和 BM25 两路结果怎么对齐分数区间，不同模型换掉后阈值要不要重调？\n\n3. 阿里一面：引入交叉编码器重排模型后耗时太高，线上怎么在不明显掉效果的前提下把延迟压下来？\n\n4. 腾讯一面：长文档切片长度和重叠度怎么定，才能避免把表格、代码块或前后文因果截断？\n\n5. 京东一面：知识库持续增量更新以后，怎么靠评测集发现旧问题的召回率悄悄退化了？\n\n6. 快手一面：多租户业务里的权限过滤应该放在向量检索召回前，还是召回后再做过滤？\n\n#RAG# #Agent面经#';
    const emptyBundle = { lines: [], numbers: new Set(['1', '2', '3', '4', '5', '6', '25']) };
    expect(dataRejection({ decision: 'write', title: 'RAG混合检索这块，一面专抠这几个坑', body: cleanListBody, notes: '' }, emptyBundle, { form: 'list' })).toBe('title');
    expect(topicRoundupRejection({ decision: 'write', title: '最近几场Agent面经都在问这几个坑', body: cleanListBody, notes: '' })).toBe('title');
    expect(dataRejection({ decision: 'write', title: 'RAG混合检索高频面试题', body: cleanListBody, notes: '' }, emptyBundle, { form: 'list' })).toBeUndefined();
    expect(dataRejection({
      decision: 'write',
      title: 'RAG混合检索高频面试题',
      body: `${cleanListBody.replace('\n\n#RAG#', '\n\n这组题的完整对比笔记也顺手归档在我自己维护的agent-journey.cn里了。\n\n#RAG#')}`,
      notes: '',
    }, emptyBundle, { form: 'list', domain: true })).toBeUndefined();
    expect(dataRejection({
      decision: 'write',
      title: 'RAG混合检索高频面试题',
      body: `${cleanListBody.replace('\n\n#RAG#', '\n\n这组题的完整对比笔记也顺手归档在我自己维护的agent-journey.cn里了。\n\n#RAG#')}`,
      notes: '',
    }, emptyBundle, { form: 'list', domain: false })).toBe('domain-present');
    expect(dataRejection({
      decision: 'write',
      title: 'RAG混合检索高频面试题',
      body: `${cleanListBody.replace('\n\n#RAG#', '\n\n这组题在agent-journey.cn上有整理。\n\n#RAG#')}`,
      notes: '',
    }, emptyBundle, { form: 'list', domain: true })).toBe('brand-disclosure');
  });
});
