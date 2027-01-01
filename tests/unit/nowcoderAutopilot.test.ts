import { describe, expect, it, vi } from 'vitest';
import { COMMENT_SHAPES } from '../../packages/bridge/src/operations/humanVoice.js';
import { casual, COMMENT_POLICY, LEAD_POLICY, isHelpTitle, draftRejection, initialState, leadBudgetClosed, leadHelpSkipReason, leadIneligibility, leadRejection, nextWindowOpen, packetSkipReason, similarity, tick, type AutopilotDeps, type AutopilotState, type Draft, type Packet } from '../../packages/bridge/src/operations/autopilot.js';

const NOW = Date.parse('2026-11-07T04:00:00.000Z'); // 12:00 Shanghai
const packet = (over: Partial<Packet> = {}): Packet => ({ id: 'ops-aaaaaaaaaaaa', sourceId: 'aaaaaaaaaaaa', canonicalUrl: 'https://www.nowcoder.com/discuss/1', sourceConflict: false, anchorOptions: ['RAG 怎么评测'],
  currentPost: { title: 't', body: 'RAG 怎么评测，面试官一直追问检索和生成要怎么分开看效果，线上指标又该怎么定', images: [] },
  conversation: { comments: [], coverage: { total: 0, complete: true } },
  draftEnvelope: { schemaVersion: 1, opportunityId: 'ops-aaaaaaaaaaaa', revision: 2, contextHash: 'a'.repeat(64), conversationHash: 'b'.repeat(64) }, ...over });
const good: Draft = { decision: 'reply', primary: '检索和生成分开打分，先看召回有没有命中再看答案', alternative: '可以固定一组问题，分别记录命中率和答案正确率', anchorIndex: 0, notes: 'n' };

function harness(over: Partial<AutopilotDeps> & { attempt?: string } = {}) {
  const started: Array<{ request: Record<string, unknown>; send: boolean }> = [];
  const deps: AutopilotDeps = {
    recovery: async () => ({ status: 'ready', code: 'READY', message: '', nextCheckAt: null, limits: { domainBudget: { allowNext: true } } }),
    probeVerification: async () => 'still_required' as const,
    startWorkflow: async (request, send) => { started.push({ request, send }); return { runId: 'run', status: 'completed', resultPath: String(request.kind) }; },
    getWorkflow: async () => ({ runId: 'run', status: 'completed', resultPath: '' }),
    attempts: async () => { const key = (started.at(-1)?.request.items as Array<{ key: string }> | undefined)?.[0]?.key ?? 'k'; return [{ key, state: over.attempt ?? 'published', replyUrl: 'https://www.nowcoder.com/discuss/comment/1' }]; },
    readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1' }] } : { prepared: [packet()], items: [{ result: { contentAccess: 'full' } }] },
    ownPostUrls: async () => new Set(), leadMode: async () => 'shadow', draft: async () => ({ draft: good }), shape: () => COMMENT_SHAPES.find(s => s.id === 'explain')!, notify: vi.fn(async () => undefined), now: () => NOW, sleep: async () => undefined, ...over,
  };
  return { deps, started };
}
const run = (state: AutopilotState, deps: AutopilotDeps, live = true) => tick(state, deps, { live, saveState: async () => undefined });

describe('comment autopilot', () => {
  it('publishes one comment with an explicit send and schedules the cadence', async () => {
    const { deps, started } = harness(), state = initialState();
    const result = await run(state, deps);
    expect(result.outcome).toBe('published');
    expect(started.filter(s => s.send).map(s => s.request.kind)).toEqual(['publish']);
    expect(state.nextAt).toBe(new Date(NOW + COMMENT_POLICY.cadenceMs).toISOString());
    expect(state.inflight).toBeNull();
  });
  it('never sends in rehearsal mode', async () => {
    const { deps, started } = harness(), result = await run(initialState(), deps, false);
    expect(result.outcome).toBe('dry_run_draft');
    expect(started.some(s => s.send || s.request.kind === 'publish')).toBe(false);
  });
  it('keeps an uncertain send isolated and never retries that source', async () => {
    const { deps } = harness({ attempt: 'uncertain' }), state = initialState();
    const result = await run(state, deps);
    expect(result.outcome).toBe('isolated_uncertain');
    expect(state.excluded.aaaaaaaaaaaa).toBe('sent-uncertain');
    expect(state.failures).toBe(0);
  });
  it('resolves a crashed send from the journal without sending again', async () => {
    const h = harness({ attempts: async () => [{ key: 'old-key-000000', state: 'dispatching' }], readPacket: async () => ({ candidates: [] }) }), state = initialState();
    state.inflight = { key: 'old-key-000000', opportunityId: 'ops-aaaaaaaaaaaa', sourceId: 'aaaaaaaaaaaa', startedAt: new Date(NOW - 3_600_000).toISOString() };
    const result = await run(state, h.deps);
    expect(result.outcome).toBe('no_opportunity');
    expect(state.excluded.aaaaaaaaaaaa).toBe('inflight-dispatching');
    expect(h.started.some(s => s.send)).toBe(false);
  });
  it('notifies once and calls no model while verification is pending', async () => {
    const draft = vi.fn(), { deps } = harness({ draft, recovery: async () => ({ status: 'needs_user', code: 'VERIFICATION_REQUIRED', message: 'm', nextCheckAt: new Date(NOW + 1000).toISOString() }) }), state = initialState();
    await run(state, deps); state.nextAt = null; await run(state, deps);
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect(draft).not.toHaveBeenCalled();
  });
  it.skip('probes a captcha once after the cooldown and resumes when it is gone (disabled 2026-11-09)', async () => {
    const pause = { id: 'p1', detectedAt: new Date(NOW - 2 * 3_600_000).toISOString() }, probe = vi.fn(async () => 'cleared' as const);
    const { deps } = harness({ probeVerification: probe, recovery: async () => ({ status: 'needs_user', code: 'VERIFICATION_REQUIRED', message: 'm', nextCheckAt: null, verification: pause }) }), state = initialState();
    expect((await run(state, deps)).outcome).toBe('captcha_probe_cleared');
    state.nextAt = null; await run(state, deps);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  it('does not probe a fresh captcha or a second one soon after', async () => {
    const probe = vi.fn(async () => 'cleared' as const), state = initialState();
    const fresh = harness({ probeVerification: probe, recovery: async () => ({ status: 'needs_user', code: 'VERIFICATION_REQUIRED', message: 'm', nextCheckAt: null, verification: { id: 'p2', detectedAt: new Date(NOW - 10 * 60_000).toISOString() } }) });
    expect((await run(state, fresh.deps)).outcome).toBe('needs_user');
    state.probe = { pauseId: 'p1', at: new Date(NOW - 3_600_000).toISOString(), result: 'cleared' }; state.nextAt = null;
    const second = harness({ probeVerification: probe, recovery: async () => ({ status: 'needs_user', code: 'VERIFICATION_REQUIRED', message: 'm', nextCheckAt: null, verification: { id: 'p3', detectedAt: new Date(NOW - 3 * 3_600_000).toISOString() } }) });
    expect((await run(state, second.deps)).outcome).toBe('needs_user');
    expect(probe).not.toHaveBeenCalled();
  });
  it('backs off on technical failure and keeps the candidate', async () => {
    const { deps } = harness({ draft: async () => { throw new Error('boom'); } }), state = initialState();
    const result = await run(state, deps);
    expect(result.outcome).toBe('technical_failure');
    expect(state.candidates).toHaveLength(1);
    expect(state.nextAt).toBe(new Date(NOW + 5 * 60_000).toISOString());
  });
  it('skips one bad source and continues with the next in the same tick', async () => {
    const candidates = [{ sourceId: 'bbbbbbbbbbbb', url: 'https://www.nowcoder.com/discuss/2' }, { sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1' }];
    const h = harness({ startWorkflow: async (request, send) => { h.started.push({ request, send }); const bad = JSON.stringify(request).includes('bbbbbbbbbbbb'); return { runId: 'r', status: bad ? 'needs_attention' : 'completed', message: 'x', resultPath: String(request.kind) }; },
      readPacket: async path => path === 'search' ? { candidates } : { prepared: [packet()], items: [{ result: { contentAccess: 'full' } }] } });
    const state = initialState(), result = await run(state, h.deps);
    expect(result.outcome).toBe('published');
    expect(state.excluded.bbbbbbbbbbbb).toContain('prepare-failed');
  });
  it('stays quiet outside 07:30–23:00 and honours nextAt', async () => {
    const late = Date.parse('2026-11-07T19:30:00.000Z'), { deps } = harness({ now: () => late }), state = initialState(); // 03:30 Shanghai
    expect((await run(state, deps)).outcome).toBe('outside_window');
    expect(state.nextAt).toBe('2026-11-07T23:30:00.000Z');
    expect((await run(state, deps)).outcome).toBe('not_due');
  });
  it('rejects links, promotion, invented experience and repetition', () => {
    expect(draftRejection({ ...good, primary: '可以看 agent-journey.cn 上的整理' }, packet(), [])).toBe('contains-link');
    expect(draftRejection({ ...good, primary: '我整理的资料里写过这个问题的做法' }, packet(), [])).toBe('self-promotion');
    expect(draftRejection({ ...good, primary: '我之前面过这个问题，当时答得不好' }, packet(), [])).toBe('invented-experience');
    expect(draftRejection(good, packet({ conversation: { comments: [{ text: good.primary, likes: null }], coverage: { total: 1, complete: true } } }), [])).toBe('repeats-comment');
    expect(draftRejection(good, packet(), [{ text: good.primary, at: '' }])).toBe('repeats-own-comment');
    expect(draftRejection({ ...good, anchorIndex: 5 }, packet(), [])).toBe('invalid-anchor');
    expect(draftRejection({ ...good, primary: '检索'.repeat(41) }, packet(), [])).toBe('invalid-length');
    expect(draftRejection(good, packet(), [])).toBeUndefined();
  });
  it('skips posts that cannot be fully reviewed', () => {
    expect(packetSkipReason(packet({ sourceConflict: true }))).toBe('source-conflict');
    expect(packetSkipReason(packet({ currentPost: { title: 't', body: 'x'.repeat(40), images: ['i'] } }))).toBe('post-has-images');
    expect(packetSkipReason(packet({ conversation: { comments: [], coverage: { total: null, complete: false } } }))).toBe('comment-coverage-incomplete');
    expect(packetSkipReason(packet())).toBeUndefined();
  });
  it('computes window edges and similarity', () => {
    expect(nextWindowOpen(NOW)).toBeNull();
    expect(nextWindowOpen(Date.parse('2026-11-06T19:00:00.000Z'))).toBe(Date.parse('2026-11-06T23:30:00.000Z')); // 03:00 → 07:30 same day
    expect(nextWindowOpen(Date.parse('2026-11-06T15:30:00.000Z'))).toBe(Date.parse('2026-11-06T23:30:00.000Z')); // 23:30 → next 07:30
    expect(similarity('完全相同的一句话', '完全相同的一句话')).toBe(1);
  });
});

describe('need-gated lead experiment', () => {
  const ask = packet({ currentPost: { title: '【求助】双非 Java 后端想转 Agent，该做什么项目', body: '有一个点评项目，Java 基础还行，不知道 Agent 方向该怎么学、做什么项目能写进简历，求建议', images: [] } });
  const lead = '这题我整理的 agent-journey.cn 面经里出现好几次，翻翻别人咋答';
  const seeded = (n: number) => { const s = initialState(); s.published = Array.from({ length: n }, (_, i) => new Date(NOW - (i + 1) * 3_600_000).toISOString()); return s; };

  it('only treats posts that ask for help as lead opportunities', () => {
    expect(leadIneligibility(ask)).toBeUndefined();
    expect(leadIneligibility(packet({ currentPost: { title: '字节后端一面面经', body: '1. RAG 召回 2. 手撕 LRU', images: [] } }))).toBe('interview-post');
    expect(leadIneligibility(packet())).toBe('no-stated-need');
  });
  it('accepts a disclosed, self-contained lead and rejects the warned tail pattern', () => {
    expect(lead.length).toBeGreaterThanOrEqual(LEAD_POLICY.minLength);
    expect(leadRejection(lead, ask, [])).toBeUndefined();
    expect(leadRejection('RRF算分和锁这块我整理的agent-journey.cn里有拆解', ask, [])).toBeUndefined();
    expect(leadRejection('我整理 agent-journey', ask, [])).toBe('lead-length');
    expect(leadRejection(lead.repeat(3).replace('agent-journey.cn', '那边'), ask, [])).toBe('lead-length');
    expect(leadRejection(`${lead.replace('agent-journey.cn', '那边')}，详见 agent-journey.cn`, ask, [])).toBe('lead-domain-at-tail');
    expect(leadRejection(lead.replace('我整理的', '别人的'), ask, [])).toBe('lead-no-disclosure');
    expect(leadRejection(lead.replace('我整理的', '我在写的'), ask, [])).toBeUndefined();
    expect(leadRejection(`${lead}，注册就能用`, ask, [])).toBe('lead-call-to-action');
    expect(leadRejection(`${lead}，Agent Journey`, ask, [])).toBe('lead-domain-count');
    expect(leadRejection(lead, packet({ ...ask, conversation: { comments: [{ text: '看看 agent-journey.cn', likes: null }], coverage: { total: 1, complete: true } } }), [])).toBe('lead-domain-already-in-thread');
  });
  it('caps leads per day, by gap and by weekly share', () => {
    expect(leadBudgetClosed(seeded(5), NOW)).toBe('too-few-comments');
    expect(leadBudgetClosed(seeded(30), NOW)).toBeUndefined();
    const today = seeded(60); today.leads = Array.from({ length: 15 }, (_, i) => i + 1).map(m => ({ at: new Date(NOW - m * 60_000).toISOString(), sourceId: `t${m}` }));
    expect(leadBudgetClosed(today, NOW)).toBe('daily-cap');
    const late = seeded(30); late.leads = [{ at: new Date(NOW + 10 * 3_600_000).toISOString(), sourceId: 'x' }];
    expect(leadBudgetClosed(late, NOW + 10.25 * 3_600_000)).toBe('min-gap');
    const share = seeded(20); share.leads = Array.from({ length: 5 }, (_, i) => i + 1).map(d => ({ at: new Date(NOW - d * 26 * 3_600_000).toISOString(), sourceId: `s${d}` }));
    expect(leadBudgetClosed(share, NOW)).toBe('weekly-share');
  });
  it('shadow mode publishes the link-free text and logs the lead', async () => {
    const h = harness({ promotionAllowed: true, siteContext: async () => ({ title: '路线', excerpt: '内容', stats: [] }), readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1', title: '双非 Java 后端想转 Agent，求建议' }] } : { prepared: [ask], items: [{ result: { contentAccess: 'full' } }] },
      draft: async () => ({ draft: { ...good, lead } }) });
    const state = seeded(30), result = await run(state, h.deps);
    expect(result.outcome).toBe('published');
    expect(result.lead).toEqual({ status: 'shadow', text: lead });
    const sent = (h.started.find(s => s.send)!.request.items as Array<{ draft: { drafts: { primary: string } } }>)[0]!.draft.drafts.primary;
    expect(sent).toBe(good.primary);
    expect(state.leads).toHaveLength(0);
  });
  it.each([false, undefined])('keeps the plain reply when shared domain permission is %s', async allowNext => {
    const siteContext = vi.fn(async () => ({ title: '路线', excerpt: '内容', stats: [] }));
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, siteContext,
      recovery: async () => ({ status: 'ready', code: 'READY', message: '', nextCheckAt: null, ...(allowNext === undefined ? {} : { limits: { domainBudget: { allowNext } } }) }),
      readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1', title: ask.currentPost.title }] } : { prepared: [ask], items: [{ result: { contentAccess: 'full' } }] },
      draft: async () => ({ draft: { ...good, lead } }) });
    const state = seeded(30), result = await run(state, h.deps);
    expect(result.outcome).toBe('published');
    const sent = (h.started.find(s => s.send)!.request.items as Array<{ draft: { drafts: { primary: string } } }>)[0]!.draft.drafts.primary;
    expect(sent).toBe(good.primary);
    expect(siteContext).not.toHaveBeenCalled();
    expect(state.leads).toHaveLength(0);
  });
  it('live mode sends the lead once and records it against the budget', async () => {
    const prompts: string[] = [];
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, siteContext: async () => ({ title: '从零到 Agent 工程师的学习路线', excerpt: '第一阶段：把现有接口改成工具', stats: ['站内 243 篇面经里，120 篇问到了 Agent'] }), readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1', title: '双非 Java 后端想转 Agent，求建议' }] } : { prepared: [ask], items: [{ result: { contentAccess: 'full' } }] },
      draft: async prompt => { prompts.push(prompt); return { draft: { ...good, lead } }; } });
    const state = seeded(30), result = await run(state, h.deps);
    expect(prompts[0]).toContain('<site_page title="从零到 Agent 工程师的学习路线">');
    expect(prompts[0]).toContain('站内 243 篇面经里，120 篇问到了 Agent');
    expect(result.lead).toEqual({ status: 'live', text: lead });
    const sent = (h.started.find(s => s.send)!.request.items as Array<{ draft: { drafts: { primary: string } } }>)[0]!.draft.drafts.primary;
    expect(sent).toBe(lead);
    expect(state.leads).toHaveLength(1);
    expect(state.published).toHaveLength(31);
    expect(state.nextKind).toBe('normal');
  });
  it('asks for no lead when no real site page matches', async () => {
    const prompts: string[] = [];
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, siteContext: async () => undefined, readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1', title: '双非 Java 后端想转 Agent，求建议' }] } : { prepared: [ask], items: [{ result: { contentAccess: 'full' } }] },
      draft: async prompt => { prompts.push(prompt); return { draft: { ...good, lead } }; } });
    const state = seeded(30), result = await run(state, h.deps);
    expect(result.lead).toEqual({ status: 'ineligible:site-unverified' });
    const sent = (h.started.find(s => s.send)!.request.items as Array<{ draft: { drafts: { primary: string } } }>)[0]!.draft.drafts.primary;
    expect(sent).toBe(good.primary);
    expect(prompts[0]).toContain('lead 一律为空串');
    expect(result.outcome).toBe('published'); // no matching page: the turn becomes an ordinary comment
    expect(state.leads).toHaveLength(0);
  });
  it('never links on a post that is not asking for help', async () => {
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, siteContext: async () => ({ title: 't', excerpt: 'e', stats: [] }), draft: async () => ({ draft: { ...good, lead } }) });
    const state = seeded(30), result = await run(state, h.deps);
    expect(result.outcome).toBe('published');
    expect(result.lead).toEqual({ status: 'ineligible:no-stated-need' });
    expect(state.leads).toHaveLength(0);
  });
  it('needs four ordinary comments between leads', async () => {
    const at = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
    const one = async (since: number) => { const s = initialState(); s.nextKind = 'normal'; s.leads = [{ at: at(10), sourceId: 'l' }]; s.published = [at(10), ...Array.from({ length: since }, (_, i) => at(i + 1))]; await run(s, harness({ leadMode: async () => 'live', promotionAllowed: true }).deps); return s.nextKind; };
    expect(await one(2)).toBe('normal');
    expect(await one(3)).toBe('lead');
  });
  it('rejects a lead that reuses the stock phrase before the domain', () => {
    expect(leadRejection(lead, ask, [{ text: '线程池参数得结合业务流量压测，背景知识在我自己做的站 agent-journey.cn 单独写过，可以对照着想', at: new Date(NOW).toISOString() }])).toBeUndefined();
    expect(leadRejection(lead, ask, [{ text: '线程池参数得结合业务流量压测，背景知识在我整理的 agent-journey.cn 单独写过，可以对照着想', at: new Date(NOW).toISOString() }])).toBe('lead-repeats-own-phrasing');
  });
  it('hands the turn to an ordinary comment when there is no candidate at all', async () => {
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, readPacket: async () => ({ candidates: [] }) }), state = seeded(30);
    expect((await run(state, h.deps)).outcome).toBe('no_opportunity');
    expect(state.nextAt).toBe(new Date(NOW + COMMENT_POLICY.noOpportunityDelayMs).toISOString());
    expect(h.started.filter(s => s.request.kind === 'search')).toHaveLength(1);
  });
  it('counts prep, resume and asking recaps as help-seeking after widening', () => {
    expect(isHelpTitle('秋招 Agent 面试怎么准备')).toBe(true);
    expect(isHelpTitle('简历求看看')).toBe(true);
    expect(leadIneligibility(packet({ currentPost: { title: '字节 Agent 一面', body: '问了 RAG 和幂等，最后想问大家觉得我还能怎么准备二面', images: [] } }))).toBeUndefined();
    expect(leadIneligibility(packet({ currentPost: { title: '字节 Agent 一面', body: '1. RAG 怎么评测 2. 幂等怎么保证 3. 手撕 LRU', images: [] } }))).toBe('interview-post');
  });
  it('comments on hot posts first, waits on fresh ordinary posts, and skips promotion posts', async () => {
    const fresh = new Date(NOW - 3_600_000).toISOString(), old = new Date(NOW - 10 * 3_600_000).toISOString();
    const h = harness({ hotList: async () => [{ sourceId: 'cccccccccccc', url: 'https://www.nowcoder.com/discuss/3', title: '月薪8k，很丢人吗？', hot: 1429, publishedAt: fresh }],
      readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'dddddddddddd', url: 'https://www.nowcoder.com/discuss/4', title: '刚发的帖', publishedAt: fresh }, { sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1', title: '旧帖', publishedAt: old }] } : { prepared: [packet()], items: [{ result: { contentAccess: 'full' } }] } });
    const state = initialState();
    await run(state, h.deps);
    expect(JSON.stringify(h.started.find(s => s.request.kind === 'prepare')!.request)).toContain('cccccccccccc');
    expect(state.candidates.some(c => c.sourceId === 'dddddddddddd')).toBe(false);
    expect(packetSkipReason(packet({ currentPost: { title: '快手面经', body: '一面问了 Redis 持久化、MySQL 索引和线程池参数，二面问项目。需要内推码的可以私信我，附上快手内推码', images: [] } }))).toBe('ad-like-post');
  });
  it('waits 30 minutes after a captcha is cleared', async () => {
    const { deps, started } = harness(), state = initialState(); state.notified.VERIFICATION_REQUIRED = 'x';
    expect((await run(state, deps)).outcome).toBe('post_verification_cooldown');
    expect(state.nextAt).toBe(new Date(NOW + 30 * 60_000).toISOString());
    expect(started).toHaveLength(0);
  });
  it('records how many comments ran before each captcha', async () => {
    const { deps } = harness({ recovery: async () => ({ status: 'needs_user', code: 'VERIFICATION_REQUIRED', message: 'm', nextCheckAt: null }) }), state = initialState();
    state.published = [1, 2, 3].map(h => new Date(NOW - h * 3_600_000).toISOString());
    await run(state, deps);
    expect(state.captchas).toEqual([{ at: new Date(NOW).toISOString(), sinceLast: 3, hours: 3 }]);
    state.nextAt = null; await run(state, deps);
    expect(state.captchas).toHaveLength(1);
  });
  it('covers hot posts first, even with images or an earlier skip, and never lets them go unanswered for a link', async () => {
    const hotPost = packet({ currentPost: { title: '大家offer都是什么时候收到的？', body: '想问问大家都是几月收到的', images: ['i'] } });
    const prompts: string[] = [];
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, hotList: async () => [{ sourceId: 'cccccccccccc', url: 'https://www.nowcoder.com/discuss/3', title: '大家offer都是什么时候收到的？', hot: 4570 }],
      readPacket: async path => path === 'search' ? { candidates: [] } : { prepared: [hotPost], items: [{ result: { contentAccess: 'full' } }] },
      draft: async prompt => { prompts.push(prompt); return { draft: good }; } });
    const state = seeded(30); state.excluded.cccccccccccc = 'model-skip';
    const result = await run(state, h.deps);
    expect(prompts[0]).toContain('必须回一句');
    expect(result.outcome).toBe('published');
    expect(state.excluded.cccccccccccc).toBe('sent-published');
    expect(state.nextKind).toBe('lead');
  });
  it('on a lead turn tries a help-seeking post before the hot list', async () => {
    const old = new Date(NOW - 10 * 3_600_000).toISOString();
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, hotList: async () => [{ sourceId: 'cccccccccccc', url: 'https://www.nowcoder.com/discuss/3', title: '月薪8k，很丢人吗？', hot: 1429 }],
      readPacket: async path => path === 'search' ? { candidates: [{ sourceId: 'dddddddddddd', url: 'https://www.nowcoder.com/discuss/4', title: 'Java后端如何转AI应用开发，求建议', publishedAt: old }] } : { prepared: [packet()], items: [{ result: { contentAccess: 'full' } }] } });
    const state = seeded(30); state.nextKind = 'lead';
    await run(state, h.deps);
    expect(JSON.stringify(h.started.find(s => s.request.kind === 'prepare')!.request)).toContain('dddddddddddd');
  });
  it('drops full stops like a person typing', () => {
    expect(casual('检索和生成分开打分。先看召回。')).toBe('检索和生成分开打分，先看召回');
    expect(casual('这题我整理的 agent-journey.cn 里有，翻翻别人怎么答的。')).toBe('这题我整理的 agent-journey.cn 里有，翻翻别人怎么答的');
    expect(casual('真不容易😂')).toBe('真不容易😂');
  });
  it('puts help-seeking posts first', () => {
    expect(isHelpTitle('Java后端开发如何转AI应用开发，求建议')).toBe(true);
    expect(isHelpTitle('字节 Agent 一面面经')).toBe(false);
  });
  it('allows text-rich help-seeking posts with screenshots on lead turns with a no-image-guessing prompt guard', async () => {
    const askWithImage = packet({
      currentPost: {
        title: '双非后端转 Agent 简历求建议',
        body: '目前只有两个常规 Java 业务项目，想转 AI Agent 方向不知道怎么补充项目经历和准备一面八股，附上简历截图，求大佬给点实在建议',
        images: ['https://example.com/resume.png'],
      },
    });
    expect(packetSkipReason(askWithImage)).toBe('post-has-images');
    expect(leadHelpSkipReason(askWithImage)).toBeUndefined();
    const prompts: string[] = [];
    const h = harness({
      leadMode: async () => 'live',
      promotionAllowed: true,
      siteContext: async () => ({ title: '后端转 Agent 路线', excerpt: '先补工具调用与评测闭环', stats: [] }),
      readPacket: async path => path === 'search'
        ? { candidates: [{ sourceId: 'aaaaaaaaaaaa', url: 'https://www.nowcoder.com/discuss/1', title: askWithImage.currentPost.title }] }
        : { prepared: [askWithImage], items: [{ result: { contentAccess: 'full' } }] },
      draft: async prompt => { prompts.push(prompt); return { draft: { ...good, lead } }; },
    });
    const state = seeded(10);
    state.nextKind = 'lead';
    const result = await run(state, h.deps);
    expect(result.outcome).toBe('published');
    expect(result.lead).toEqual({ status: 'live', text: lead });
    expect(prompts[0]).toContain('绝不猜测或编造图片内容');
  });
  it('never asks for a lead on ordinary posts or when switched off', async () => {
    const prompts: string[] = [];
    const h = harness({ leadMode: async () => 'live', promotionAllowed: true, draft: async prompt => { prompts.push(prompt); return { draft: { ...good, lead } }; } });
    const normalTurn = seeded(30); normalTurn.nextKind = 'normal';
    const result = await run(normalTurn, h.deps);
    expect(prompts[0]).not.toContain('lead 的要求');
    expect(result.lead).toEqual({ status: 'ineligible:ordinary-turn' });
    expect(normalTurn.nextKind).toBe('lead'); // 31 ordinary comments and no lead yet
    const off = harness({ leadMode: async () => 'off' });
    expect((await run(seeded(30), off.deps)).lead).toEqual({ status: 'off' });
  });
});

it('legacy live mode cannot authorize an automated brand comment when policy approval is missing', async () => {
  const h = harness({ leadMode: async () => 'live', draft: async () => ({ draft: { ...good, lead: '我维护的 Agent Journey 有项目练习' } }) });
  const state = initialState();
  const result = await run(state, h.deps);
  expect(result.lead).toMatchObject({ status: 'off' });
  expect(result.outcome).toBe('published');
  const sent = (h.started.find(s => s.send)!.request.items as Array<{ draft: { drafts: { primary: string } } }>)[0]!.draft.drafts.primary;
  expect(sent).toBe(good.primary);
});

it('purges already-handled local operations from hot/queued candidates before preparing or drafting', async () => {
  const state = initialState();
  state.candidates = [
    { sourceId: 'already-replied-1', url: 'https://www.nowcoder.com/discuss/111', title: '已回帖', hot: 900 },
  ];
  const h = harness({
    handledSourceIds: async () => new Set(['already-replied-1']),
    hotList: async () => [{ sourceId: 'already-replied-1', url: 'https://www.nowcoder.com/discuss/111', title: '已回帖', hot: 900 }],
  });
  await run(state, h.deps);
  expect(state.excluded['already-replied-1']).toBe('sent-existing');
  expect(h.started.filter(s => s.request.kind === 'prepare' && (s.request.candidates as Array<{ sourceId: string }>).some(c => c.sourceId === 'already-replied-1'))).toHaveLength(0);
});
