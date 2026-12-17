import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMMENT_SHAPES, articleSmell, articleSmells, commentSmell, pickShape } from '../../packages/bridge/src/operations/humanVoice.js';
import { reasonText } from '../../packages/bridge/src/articles/autopilot.js';

interface Case { id: string; type: 'comment' | 'article'; signal: string; ours: string; tags: string[] }
const { cases } = JSON.parse(readFileSync(new URL('../fixtures/nowcoder-ai-smell/cases.json', import.meta.url), 'utf8')) as { cases: Case[] };
const shape = (id: string) => COMMENT_SHAPES.find(s => s.id === id)!;
const comments = cases.filter(c => c.type === 'comment'), articles = cases.filter(c => c.type === 'article');

describe('reverse test set: comments readers called AI', () => {
  it('has every case the 2026-12-17 scan found', () => {
    expect(comments.filter(c => c.signal === 'called-ai')).toHaveLength(5);
    expect(articles).toHaveLength(4);
  });
  it('none of them fits the short shapes that most comments now take', () => {
    for (const c of comments) for (const id of ['react', 'ask']) expect(commentSmell(c.ours, shape(id)), `${c.id} as ${id}`).toBeDefined();
  });
  it('quoting the post, reviewing it, or asking for a résumé is rejected whatever the shape', () => {
    for (const c of comments.filter(c => c.tags.some(t => ['quote-marks', 'commentator-voice', 'asks-for-material', 'filler-ending'].includes(t)))) {
      expect(commentSmell(c.ours, undefined), c.id).toBeDefined();
    }
  });
  it('lets through the way real users reply', () => {
    for (const text of ['学到了！', '笑死了，没上班也仿佛在上班', '佬是秋招嘛', '太真实了', '无java', '已经两周多了，甚至联系不到校招hr', '蹲[牛泪]我也想知道']) {
      expect(commentSmell(text, undefined), text).toBeUndefined();
    }
    expect(commentSmell('笑死', shape('react'))).toBeUndefined();
    expect(commentSmell('base在哪呀', shape('ask'))).toBeUndefined();
  });
  it('allows one either-or question but not two close together', () => {
    expect(commentSmell('是校招还是社招呀', undefined, ['笑死'])).toBeUndefined();
    expect(commentSmell('是校招还是社招呀', undefined, ['是轮询还是 SSE 呀', '笑死'])).toBe('smell-binary-question-again');
  });
  it('spreads shapes by weight and keeps one post on one shape', () => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 2000; i++) { const id = pickShape(`post-${i}:20261217`).id; counts[id] = (counts[id] ?? 0) + 1; }
    expect(counts.react! / 2000).toBeGreaterThan(0.3);
    expect(counts.explain! / 2000).toBeLessThan(0.15);
    expect(pickShape('abc:20261217')).toBe(pickShape('abc:20261217'));
  });
});

describe('reverse test set: posts readers called AI', () => {
  it('rejects every called-out post as the recognised template', () => {
    for (const a of articles) expect(articleSmell(a.ours), a.id).toMatch(/^ai-template:/u);
  });
  it('a single habit on its own is ordinary writing', () => {
    expect(articleSmell('拿这场字节一面的题练了一遍。\n\n1. 讲讲 RAG\n\n想问问大家都怎么准备的？')).toBeUndefined();
    expect(articleSmells('我维护一个 AI 面经站。')).toEqual(['identity-line']);
  });
  it('tells the rewrite which habits to drop', () => {
    expect(reasonText('ai-template:identity-line+closing-ask')).toContain('想问问');
    expect(reasonText('length')).toBe('篇幅不在要求范围内');
  });
});
