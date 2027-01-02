import { describe, expect, it } from 'vitest';
import {
  EDGE_ARTICLE_POLICY,
  EDGE_TREND_CATEGORIES,
  currentEdgeSlot,
  edgeArticleRejection,
  edgeArticleTick,
  initialEdgeArticleState,
  nextEdgeForm,
  pickTrendSources,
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

describe('Edge workplace & AI industry outlook autopilot (154061340 小陈的小木屋)', () => {
  it('opens only during the Beijing noon window 12:00-13:30', () => {
    expect(currentEdgeSlot(Date.parse('2027-01-03T11:59:00+08:00'))).toBeNull();
    expect(currentEdgeSlot(Date.parse('2027-01-03T12:00:00+08:00'))).toEqual({ day: '2027-01-03', slot: 'noon', id: '2027-01-03-noon' });
    expect(currentEdgeSlot(Date.parse('2027-01-03T13:29:00+08:00'))).toEqual({ day: '2027-01-03', slot: 'noon', id: '2027-01-03-noon' });
    expect(currentEdgeSlot(Date.parse('2027-01-03T13:30:00+08:00'))).toBeNull();
  });

  it('alternates career-talk and industry-outlook, reserving build-log for >=6 posts with domain budget', () => {
    expect(nextEdgeForm([], true)).toBe('career-talk');
    expect(nextEdgeForm(['career-talk'], true)).toBe('industry-outlook');
    expect(nextEdgeForm(['career-talk', 'industry-outlook'], true)).toBe('career-talk');
    const six = Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? 'career-talk' : 'industry-outlook')) as ('career-talk' | 'industry-outlook')[];
    expect(nextEdgeForm(six, false)).toBe('career-talk');
    expect(nextEdgeForm(six, true)).toBe('build-log');
    expect(nextEdgeForm([...six, 'build-log'], true)).toBe('career-talk');
  });

  it('restricts trend sources strictly to frontier and career (excluding dry technical manuals and frontend-core)', () => {
    const catalog = [
      leaf('frontend-core', 'css-bfc', '2027-01-03'),
      leaf('server', 'mysql-mvcc', '2027-01-03'),
      leaf('agent-llm', 'rag-chunking', '2027-01-03'),
      leaf('frontier', 'ai-speed-doubled', '2027-01-02'),
      leaf('career', 'agent-role-shift', '2027-01-01'),
    ];
    expect(EDGE_TREND_CATEGORIES).toEqual(['frontier', 'career']);
    const first = pickTrendSources(catalog, [], null);
    expect(first.map(l => l.category)).toEqual(['frontier', 'career']);
    const afterFrontier = pickTrendSources(catalog, [catalog[3]!.url], 'frontier');
    expect(afterFrontier.map(l => l.category)).toEqual(['career']);
  });

  it('rejects numbered CSDN-style textbook lists, pure-frontend titles, AI cliches, and unpermitted domains', () => {
    const validTalk = {
      decision: 'write' as const,
      title: '大厂待了几年才懂，选组真比头衔重要',
      body: '刚毕业那会儿我也盯着公司名气和职级头衔看，真在一线干了五六年才发现，决定你两年后能不能涨薪跳槽的几乎全是组里的业务含金量。\n\n'
        + '同样在大厂，有人天天在边缘业务里改文案配活动页，干满三年出去面全栈发现啥核心链路都没碰过；有人在核心业务里从接口、数据到AI落地全扛一遍，哪怕头衔普通，换坑时也特别抢手。\n\n'
        + '拿了offer或者准备转岗前，别光听HR画饼，多打听一下这个组今年的核心指标是什么、人手够不够、离钱有多近。\n\n'
        + '#大厂职场# #秋招春招# #全栈开发#',
      notes: '',
    };
    expect(edgeArticleRejection(validTalk, 'career-talk', { domain: false })).toBeUndefined();
    expect(edgeArticleRejection({
      ...validTalk,
      body: '做上下文压缩很容易踩坑，跑线上才发现最容易丢掉否定词和数字单位，下面按步骤拆一下。\n\n'
        + '1.先划保护区，把系统指令、当前目标、关键数字和单位、权限状态、来源ID、时间顺序全部放进去，绝不能直接交给模型自动重写。\n\n'
        + '2.压缩手段按风险从低到高排序，先删重复和过期寒暄，再抽取关键字段，最后实在塞不下才启用学习式摘要。\n\n'
        + '3.长对话用结构化状态代替反复全文摘要，顺手把并发流式输出的覆盖游标卡死，避免晚到结果污染状态。\n\n#AI行业#',
    }, 'industry-outlook', { domain: false })).toBe('textbook-list');
    expect(edgeArticleRejection({ ...validTalk, title: 'CSS居中布局怎么做' }, 'career-talk', { domain: false })).toBe('title');
    expect(edgeArticleRejection({ ...validTalk, title: '选组这块，专抠这几个坑' }, 'career-talk', { domain: false })).toBe('title');
    expect(edgeArticleRejection({
      ...validTalk,
      body: validTalk.body.replace('#大厂职场#', '顺手记在自己搭的agent-journey.cn里了。\n\n#大厂职场#'),
    }, 'career-talk', { domain: false })).toBe('domain-present');
    expect(edgeArticleRejection({
      ...validTalk,
      title: '模型迭代这么快，普通开发以后拼什么',
      body: validTalk.body.replace('#大厂职场#', '完整前沿观察顺手记在自己搭的agent-journey.cn里了。\n\n#AI行业#'),
    }, 'industry-outlook', { domain: true })).toBeUndefined();
  });

  it('publishes career-talk and industry-outlook as dynamics bound strictly to Edge 154061340', async () => {
    const savedBodies: any[] = [];
    let currentForm: 'career-talk' | 'industry-outlook' = 'career-talk';
    const deps: EdgeArticleDeps = {
      now: () => Date.parse('2027-01-03T12:10:00+08:00'),
      sleep: async () => undefined,
      notify: async () => undefined,
      online: async () => true,
      promotionAllowed: true,
      knowledgeCatalog: async () => [leaf('frontier', 'ai-speed-doubled')],
      source: async () => '# AI 变强的速度翻了一倍\n'.repeat(30),
      hotSamples: async () => [{ title: '纯前端转全栈怎么准备', hot: 900, views: 5000, comments: 40, length: 120, excerpt: '最近感觉纯前端岗位少了好多' }],
      generate: async () => ({
        value: currentForm === 'career-talk'
          ? {
              decision: 'write',
              title: '纯前端变少后，往全栈转别只学框架',
              body: '今年看下来纯切图和单点业务页的岗位确实在肉眼可见变少，身边不少干了三四年的前端朋友都在琢磨往AI全栈转。\n\n'
                + '最容易走弯路的是把后端和AI当成背新框架清单，跟着视频抄一堆Demo其实面试一问就露馅。真正在组里值钱的是能独立把一条业务链路扛下来：需求怎么拆、数据怎么存、接口超时怎么兜底、接模型以后效果不好怎么排查。\n\n'
                + '先把现在手头业务往上游服务端和下游数据多伸半步，比闭门攒十个玩具项目实在得多。\n\n#大厂职场# #全栈开发#',
              notes: '',
            }
          : {
              decision: 'write',
              title: '模型迭代越来越快，普通开发以后拼什么',
              body: '最近看模型圈的新动作，能力翻倍的周期又被压缩了一截，以前还要团队花两周搭的常规代码和页面，现在一个人配好工具一下午就能跑通原型。\n\n'
                + '这意味着只靠熟练写CRUD或者切页面已经很难拉开身价了，招聘端对初、中级开发的筛选标准正在悄悄变化。越靠近业务判断、系统边界和复杂异常兜底的人越吃香，只会按文档翻译需求的岗位挤压会越来越明显。\n\n'
                + '对在职和校招同学来说，早点跳出单一工种视角，练清楚全链路交付和把AI工具用稳的能力，比焦虑模型会不会取代自己有用得多。\n\n#AI行业# #大厂职场# #全栈开发#',
              notes: '',
            },
      }),
      api: async (path, method = 'GET', body) => {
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
          return { publication: { state: 'published', evidence: 'observed' }, receipt: { url: 'https://www.nowcoder.com/feed/main/detail/abcdef123456' } };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    };

    const state = initialEdgeArticleState();
    const first = await edgeArticleTick(state, deps, { live: true, save: async () => undefined });
    expect(first).toMatchObject({ outcome: 'published', form: 'career-talk', format: 'dynamic' });
    expect(savedBodies[0]).toMatchObject({ browser: 'edge', accountId: '154061340', provenance: 'personal', format: 'dynamic' });

    currentForm = 'industry-outlook';
    const second = await edgeArticleTick(state, { ...deps, now: () => Date.parse('2027-01-04T12:10:00+08:00') }, { live: true, save: async () => undefined });
    expect(second).toMatchObject({ outcome: 'published', form: 'industry-outlook', format: 'dynamic' });
    expect(savedBodies[1]).toMatchObject({ browser: 'edge', accountId: '154061340', provenance: 'personal', format: 'dynamic' });
  });

  it('publishes an owner-approved queuedDraft verbatim on the next live noon slot without calling generate, then resumes rotation', async () => {
    let generateCalls = 0;
    const publishedIds: string[] = [];
    const state = { ...initialEdgeArticleState(), queuedDraft: { id: 'article-6659bf748f5b', form: 'career-talk' as const } };
    const deps: EdgeArticleDeps = {
      now: () => Date.parse('2027-01-03T12:05:00+08:00'),
      sleep: async () => undefined,
      notify: async () => undefined,
      online: async () => true,
      promotionAllowed: true,
      knowledgeCatalog: async () => [],
      source: async () => '',
      generate: async () => { generateCalls++; throw new Error('should not generate when queuedDraft is present'); },
      api: async (path, method = 'GET') => {
        if (path === '/runtime?browser=edge') return { connected: true, channel: 'collector', browserFamily: 'edge', active: false };
        if (path === `/limits?accountId=${EDGE_ARTICLE_POLICY.accountId}`) return { verification: null, nextAllowedAt: null, domainBudget: { allowNext: true } };
        if (path === '/article-6659bf748f5b' && method === 'GET') {
          return {
            entry: {
              id: 'article-6659bf748f5b', revision: 1, contentHash: 'b'.repeat(64), status: 'draft',
              title: '头两年真别拿大厂平台去换小厂AI岗', body: '正文内容\n\n第二段',
              browser: 'edge', accountId: '154061340', format: 'dynamic', provenance: 'personal',
              sourceUrls: ['https://www.agent-journey.cn/knowledge'], publicationAttempts: [],
            },
          };
        }
        if (path === '/article-6659bf748f5b/preview' && method === 'POST') {
          return {
            entry: {
              id: 'article-6659bf748f5b', revision: 1, contentHash: 'b'.repeat(64),
              preview: { identity: { userId: '154061340' } },
            },
          };
        }
        if (path === '/article-6659bf748f5b/publish' && method === 'POST') {
          publishedIds.push('article-6659bf748f5b');
          return { publication: { state: 'published', evidence: 'observed' }, receipt: { url: 'https://www.nowcoder.com/feed/main/detail/live123' } };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    };
    const res = await edgeArticleTick(state, deps, { live: true, save: async () => undefined });
    expect(res).toMatchObject({ outcome: 'published', articleId: 'article-6659bf748f5b', form: 'career-talk', format: 'dynamic', queued: true });
    expect(generateCalls).toBe(0);
    expect(publishedIds).toEqual(['article-6659bf748f5b']);
    expect(state.queuedDraft).toBeNull();
    expect(state.forms).toEqual(['career-talk']);
    expect(nextEdgeForm(state.forms, true)).toBe('industry-outlook');
  });
});
