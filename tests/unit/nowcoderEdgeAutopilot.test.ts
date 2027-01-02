import { describe, expect, it, vi } from 'vitest';
import {
  EDGE_ARTICLE_POLICY,
  FULLSTACK_CATEGORIES,
  currentEdgeSlot,
  edgeArticleRejection,
  edgeArticleTick,
  initialEdgeArticleState,
  nextEdgeForm,
  pickKnowledgeSources,
  type EdgeArticleDeps,
  type KnowledgeLeaf,
} from '../../packages/bridge/src/articles/edgeAutopilot.js';

const leaf = (category: string, key: string, updatedAt = '2027-01-02'): KnowledgeLeaf => ({
  key,
  category,
  label: `${category}-${key}`,
  url: `https://font-end-journey-resources.oss-cn-hangzhou.aliyuncs.com/knowledge/${category}/${key}.md`,
  updatedAt,
});

describe('Edge fullstack autopilot (154061340 小陈的小木屋)', () => {
  it('opens only during the Beijing noon window 12:00-13:30', () => {
    expect(currentEdgeSlot(Date.parse('2027-01-03T11:59:00+08:00'))).toBeNull();
    expect(currentEdgeSlot(Date.parse('2027-01-03T12:00:00+08:00'))).toEqual({ day: '2027-01-03', slot: 'noon', id: '2027-01-03-noon' });
    expect(currentEdgeSlot(Date.parse('2027-01-03T13:29:00+08:00'))).toEqual({ day: '2027-01-03', slot: 'noon', id: '2027-01-03-noon' });
    expect(currentEdgeSlot(Date.parse('2027-01-03T13:30:00+08:00'))).toBeNull();
  });

  it('alternates fullstack-note and veteran-dynamic, reserving build-log for >=9 posts with domain budget', () => {
    expect(nextEdgeForm([], true)).toBe('fullstack-note');
    expect(nextEdgeForm(['fullstack-note'], true)).toBe('veteran-dynamic');
    expect(nextEdgeForm(['fullstack-note', 'veteran-dynamic'], true)).toBe('fullstack-note');
    const nine = Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? 'fullstack-note' : 'veteran-dynamic')) as ('fullstack-note' | 'veteran-dynamic')[];
    expect(nextEdgeForm(nine, false)).toBe('veteran-dynamic');
    expect(nextEdgeForm(nine, true)).toBe('build-log');
    expect(nextEdgeForm([...nine, 'build-log'], true)).toBe('veteran-dynamic');
  });

  it('excludes legacy pure frontend-core and rotates cleanly across the 6 fullstack/AI categories', () => {
    const catalog = [
      leaf('frontend-core', 'css-bfc', '2027-01-03'),
      leaf('agent-llm', 'rag-eval', '2027-01-02'),
      leaf('frontier', 'agent-memory', '2027-01-02'),
      leaf('server', 'mysql-mvcc', '2027-01-01'),
      leaf('data', 'redis-aof', '2027-01-01'),
      leaf('career', 'fullstack-roadmap', '2027-01-01'),
      leaf('cs-algorithm', 'lru-cache', '2027-01-01'),
    ];
    expect(FULLSTACK_CATEGORIES).not.toContain('frontend-core');
    const first = pickKnowledgeSources(catalog, [], null);
    expect(first.map(l => l.category)).toEqual(['agent-llm', 'frontier', 'server', 'data', 'career', 'cs-algorithm']);
    const afterAgent = pickKnowledgeSources(catalog, [catalog[1]!.url], 'agent-llm');
    expect(afterAgent[0]!.category).toBe('frontier');
    expect(afterAgent.some(l => l.category === 'frontend-core')).toBe(false);
  });

  it('rejects pure-frontend titles, AI comma cliches, unpermitted domains, and fabricated interview lines', () => {
    const validNote = {
      decision: 'write' as const,
      title: 'Agent上下文压缩的几个取舍点',
      body: '做长对话Agent时最容易踩的不是模型能力不够，而是上下文越攒越长以后，前面的关键约束被后面的工具回包冲掉。\n\n'
        + '1. 滑动窗口最省事，只保留最近几轮对话就行，但跨多轮的工具调用参数很容易在窗口滑过去以后丢失，模型就会反复重新查同一份数据，延迟和Token开销一起涨。\n\n'
        + '2. 定期摘要能压住上下文长度，关键是不能把结构化状态也压缩成自然语言，像订单号、本地文件路径、上一步失败码这类精确字段必须单独留结构化槽位，摘要只保留推理过程。\n\n'
        + '3. 真正上线跑起来以后，更稳的做法是把最近几轮原文和外部状态表分开存，大块工具原始输出先落盘再只喂摘要和索引，需要细节的时候再按需回查，避免一上来就把整段JSON塞进提示词。\n\n'
        + '4. 压缩触发阈值也要留出余量，别等逼近上下文上限才仓促总结，留出百分之二十左右的缓冲给多步工具调用和错误恢复，线上报错率会明显低很多。\n\n'
        + '工程上先别急着堆复杂记忆框架，把状态分层和截断边界定清楚，稳定性往往比单纯换更大的模型提升更直接。\n\n'
        + '#全栈开发# #Agent# #AI工程#',
      notes: '',
    };
    expect(edgeArticleRejection(validNote, 'fullstack-note', { domain: false })).toBeUndefined();
    expect(edgeArticleRejection({ ...validNote, title: 'CSS居中布局怎么做' }, 'fullstack-note', { domain: false })).toBe('title');
    expect(edgeArticleRejection({ ...validNote, title: 'Agent这块，专抠这几个坑' }, 'fullstack-note', { domain: false })).toBe('title');
    expect(edgeArticleRejection({
      ...validNote,
      body: `${validNote.body.replace('#全栈开发#', '细节顺手归档在自己搭的agent-journey.cn笔记库里了。\n\n#全栈开发#')}`,
    }, 'fullstack-note', { domain: false })).toBe('domain-present');
    expect(edgeArticleRejection({
      ...validNote,
      body: `${validNote.body.replace('#全栈开发#', '细节顺手归档在自己搭的agent-journey.cn笔记库里了。\n\n#全栈开发#')}`,
    }, 'fullstack-note', { domain: true })).toBeUndefined();
    expect(edgeArticleRejection({
      ...validNote,
      body: `我昨天刚面完回来总结一下。\n\n${validNote.body}`,
    }, 'fullstack-note', { domain: false })).toBe('invented-experience');
  });

  it('publishes fullstack-note as article and veteran-dynamic as dynamic bound strictly to Edge 154061340', async () => {
    const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
    const savedBodies: any[] = [];
    let currentForm: 'fullstack-note' | 'veteran-dynamic' = 'fullstack-note';
    const deps: EdgeArticleDeps = {
      now: () => Date.parse('2027-01-03T12:10:00+08:00'),
      sleep: async () => undefined,
      notify: async () => undefined,
      online: async () => true,
      promotionAllowed: true,
      knowledgeCatalog: async () => [leaf('agent-llm', 'context-compaction')],
      source: async () => '# Agent Context Compaction\n'.repeat(30),
      hotSamples: async () => [{ title: '纯前端转全栈怎么准备', hot: 900, views: 5000, comments: 40, length: 120, excerpt: '最近感觉纯前端岗位少了好多' }],
      generate: async () => ({
        value: currentForm === 'fullstack-note'
          ? {
              decision: 'write',
              title: 'Agent上下文压缩怎么落到工程里',
              body: '做多轮Agent服务时，上下文无限制膨胀既拖慢首字延迟，也容易让模型忘掉前面定好的约束，尤其接了十几个工具以后更明显。\n\n'
                + '1. 简单截断最近N轮最容易丢掉早期工具返回的结构化ID，线上经常出现模型重复调同一个查询接口，或者把早先用户否掉的方案又重新执行一遍。\n\n'
                + '2. 把对话摘要和结构化状态拆开存会稳很多：自然语言负责留推理线索和已确认结论，关键参数、文件路径、失败原因放进独立状态字段，每轮按固定结构注入。\n\n'
                + '3. 真要降成本，优先压缩冗长的工具原始输出，比如大段日志、网页HTML或数据库全量列表，只保留裁剪后的关键行和引用标识，而不是把用户刚提过的核心要求揉进模糊摘要里。\n\n'
                + '4. 回放排查也要提前考虑，每次触发压缩时顺手记下原始轮次范围和摘要版本，线上出异常才能分清是模型推理错了还是压缩丢了关键信息。\n\n'
                + '很多时候效果抖动不是模型不够强，而是喂进去的上下文信噪比太低，先把状态边界理顺再调提示词会省事得多。\n\n#全栈开发# #Agent#',
              notes: '',
            }
          : {
              decision: 'write',
              title: '往AI全栈转先补哪块最实在',
              body: '今年纯切图和单点业务页的岗位确实肉眼可见变少了，想往全栈和AI工程靠的话，别一上来就只背框架名词。\n\n'
                + '先把一条完整链路打通更实在：接口设计、数据库索引和事务、异步任务超时重试，再加上模型工具调用和上下文状态管理。\n\n'
                + '能独立把一个带真实数据流和异常兜底的服务跑稳，面试时比堆十个Demo有说服力得多。\n\n#全栈开发# #AI工程#',
              notes: '',
            },
      }),
      api: async (path, method = 'GET', body) => {
        calls.push({ path, method, body });
        if (path === '/runtime?browser=edge') return { connected: true, channel: 'collector', browserFamily: 'edge', active: false };
        if (path === `/limits?accountId=${EDGE_ARTICLE_POLICY.accountId}`) return { verification: null, nextAllowedAt: null, domainBudget: { allowNext: true } };
        if (path === '' && method === 'POST') {
          savedBodies.push(body);
          return { entry: { id: 'article-abcdef123456', revision: 1, contentHash: 'a'.repeat(64) } };
        }
        if (path === '/article-abcdef123456/preview') {
          return { entry: { id: 'article-abcdef123456', revision: 1, contentHash: 'a'.repeat(64), preview: { identity: { userId: EDGE_ARTICLE_POLICY.accountId } } } };
        }
        if (path === '/article-abcdef123456/publish') {
          return { publication: { state: 'published', evidence: 'observed' }, receipt: { url: 'https://www.nowcoder.com/discuss/999001' } };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    };

    const state = initialEdgeArticleState();
    const first = await edgeArticleTick(state, deps, { live: true, save: async () => undefined });
    expect(first).toMatchObject({ outcome: 'published', form: 'fullstack-note', format: 'article' });
    expect(savedBodies[0]).toMatchObject({ browser: 'edge', accountId: '154061340', provenance: 'compiled' });
    expect(savedBodies[0].format).toBeUndefined();

    currentForm = 'veteran-dynamic';
    const second = await edgeArticleTick(state, { ...deps, now: () => Date.parse('2027-01-04T12:10:00+08:00') }, { live: true, save: async () => undefined });
    expect(second).toMatchObject({ outcome: 'published', form: 'veteran-dynamic', format: 'dynamic' });
    expect(savedBodies[1]).toMatchObject({ browser: 'edge', accountId: '154061340', provenance: 'personal', format: 'dynamic' });
    expect(calls.some(c => c.path === '/runtime?browser=edge')).toBe(true);
    expect(calls.some(c => c.path === '/limits?accountId=154061340')).toBe(true);
  });
});
