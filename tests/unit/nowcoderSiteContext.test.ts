import { describe, expect, it } from 'vitest';
import { countTerms, pickPage, statLines, type SitePage } from '../../packages/bridge/src/operations/siteContext.js';

const pages: SitePage[] = [
  { module: 'knowledge', key: 'agent-learning-roadmap', label: '从零到 Agent 工程师的学习路线', filePath: 'agent' },
  { module: 'knowledge', key: 'rag-evaluation', label: 'RAG 评测：检索与生成分开度量', filePath: 'llm/rag' },
  { module: 'knowledge', key: 'agent-resume-interview', label: 'AI / Agent 岗位简历与面试', filePath: 'agent' },
  { module: 'knowledge', key: 'frontier-multi-agent-skill', label: '多 Agent 与 Skill 专题：子 Agent 往回收、Skill 路由成瓶颈', filePath: 'frontier' },
  { module: 'knowledge', key: 'llm-token-context', label: 'Token、Context Window 与 KV Cache', filePath: 'llm/basics' },
];
describe('lead grounding', () => {
  it('picks the page whose title phrases appear in the post', () => {
    expect(pickPage(pages, '面试被问 RAG 评测怎么做，检索和生成怎么分开看')?.key).toBe('rag-evaluation');
    expect(pickPage(pages, 'Context Window 不够用怎么办')?.key).toBe('llm-token-context');
  });
  it('falls back to the roadmap only for route questions', () => {
    expect(pickPage(pages, 'Java 后端想转大模型，求一个学习路线')?.key).toBe('agent-learning-roadmap');
    expect(pickPage(pages, '秋招面试怎么准备')?.key).toBe('agent-resume-interview');
    expect(pickPage(pages, '今天好累')).toBeUndefined();
  });
  it('answers a resume question with the resume guide, not a page that only shares the word Agent', () => {
    expect(pickPage(pages, '求大佬帮看agent简历\n两个 Agent 项目，帮忙看看')?.key).toBe('agent-resume-interview');
    expect(pickPage(pages, '多 Agent 协作里 Skill 路由怎么做')?.key).toBe('frontier-multi-agent-skill');
  });
  it('states only counted numbers for terms the post mentions', () => {
    const stats = countTerms(['RAG 和 Redis', 'RAG 幂等', 'Kafka']);
    expect(statLines(stats, '想补 RAG 和 Kafka')).toEqual(['站内 3 篇面经里，2 篇问到了 RAG', '站内 3 篇面经里，1 篇问到了 Kafka']);
    expect(statLines(stats, '今天好累')).toEqual([]);
    expect(countTerms(['Google algorithm', 'Go 并发']).counts.Go).toBe(1);
  });
});
