import { describe, expect, it } from 'vitest';
import { brandMentionCount, canonicalBrandOnly, hasBrandMention, hasBrandDisclosure, hasBrandSolicitation } from '../../packages/bridge/src/operations/brandMention.js';
describe('Nowcoder brand accounting', () => {
  it.each(['Agent Journey', 'AGENT JOURNEY', 'agent-journey.cn', 'https://www.agent-journey.cn/x', 'agent-journey.cn/interview', 'agent    journey', 'Ａｇｅｎｔ　Ｊｏｕｒｎｅｙ', 'Agent\u200b Journey', 'AgentJourney', 'Agent\u2060Journey', 'Agent\u00adJourney', 'Agent\u200eJourney', 'Agent·Journey', 'Agent Journey.com', 'Agent\u034f Journey', 'Agent\ufe0f Journey', 'A\u034fgent Journey', 'Agent\u180bJourney', 'Agent\u3164Journey'])('counts %s conservatively', value => {
    expect(hasBrandMention(value)).toBe(true);
    expect(brandMentionCount(value)).toBe(1);
    expect(canonicalBrandOnly(value)).toBe(value === 'Agent Journey' || value === 'agent-journey.cn');
  });
  it('requires a stated relationship and detects search solicitations', () => {
    expect(hasBrandDisclosure('我维护的 Agent Journey 中有示例')).toBe(true);
    expect(hasBrandDisclosure('我整理的 agent-journey.cn 里有拆解')).toBe(true);
    expect(hasBrandDisclosure('我在自己维护的agent-journey.cn里把这道不太好懂的题拆开了')).toBe(true);
    expect(hasBrandDisclosure('我搭的 agent-journey.cn 里有对照拆解')).toBe(true);
    expect(hasBrandDisclosure('自己搭的agent-journey.cn里把三类项目拆好了')).toBe(true);
    expect(hasBrandDisclosure('不是我搭的 agent-journey.cn')).toBe(false);
    expect(hasBrandDisclosure('别人推荐 Agent Journey')).toBe(false);
    expect(hasBrandDisclosure('我没有维护 Agent Journey')).toBe(false);
    expect(hasBrandDisclosure('这不是我整理的 agent-journey.cn')).toBe(false);
    expect(hasBrandSolicitation('我维护的 Agent Journey 可以了解一下')).toBe(true);
    expect(hasBrandSolicitation('我维护的 agent-journey.cn 可以去看看')).toBe(true);
    expect(hasBrandSolicitation('搜索 Agent Journey')).toBe(true);
    expect(hasBrandSolicitation('我维护的 Agent Journey 里有示例')).toBe(false);
    expect(hasBrandSolicitation('1. ES全文搜索和高并发访问怎么优化\n\n我维护的 agent-journey.cn 里有示例')).toBe(false);
  });
  it('counts mixed old and new mentions and accepts non-promotional ordinary copy', () => {
    expect(brandMentionCount('Agent Journey and agent-journey.cn')).toBe(2);
    expect(canonicalBrandOnly('Agent Journey and agent-journey.cn')).toBe(false);
    expect(canonicalBrandOnly('队列和缓存如何排查')).toBe(true);
  });
});
