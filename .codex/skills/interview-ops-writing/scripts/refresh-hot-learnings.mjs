#!/usr/bin/env node
/**
 * Read-only Nowcoder hot-post & recent-interview sampler for refreshing
 * `references/hot-post-learnings.md`. Never posts, logs in, or copies personal identities.
 */
const HOT_URL = 'https://gw-c.nowcoder.com/api/sparta/hot-search/top-hot-pc';
const SEARCH_URL = 'https://gw-c.nowcoder.com/api/sparta/pc/search';
const DETAIL_DISCUSS = 'https://gw-c.nowcoder.com/api/sparta/detail/content-data/detail/';
const DETAIL_FEED = 'https://gw-c.nowcoder.com/api/sparta/detail/moment-data/detail/';

const stripHtml = (s = '') => String(s)
  .replace(/<br\s*\/?>/giu, '\n')
  .replace(/<\/(p|div|li|h[1-6])>/giu, '\n')
  .replace(/<[^>]+>/gu, '')
  .replace(/&nbsp;/gu, ' ')
  .replace(/&lt;/gu, '<')
  .replace(/&gt;/gu, '>')
  .replace(/&amp;/gu, '&')
  .replace(/\n{3,}/gu, '\n\n')
  .trim();

async function getJson(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const queries = ['字节 面经', '腾讯 面经', '美团 面经', 'Agent 面经'];
const hot = ((await getJson(HOT_URL)).data?.result ?? []).slice(0, 10).map(x => ({
  title: stripHtml(x.title),
  hot: x.hotValueFromDolphin ?? 0,
}));

const seen = new Set();
const samples = [];
for (const query of queries) {
  const payload = await getJson(SEARCH_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'post', query, order: 'create', page: 1 }),
  }).catch(() => ({ data: { records: [] } }));
  for (const rec of (payload.data?.records ?? []).slice(0, 8)) {
    const d = rec.data ?? rec;
    const c = d.contentData ?? d.momentData ?? d;
    const isFeed = Boolean(d.momentData || (c.uuid && !d.contentData));
    const id = isFeed ? (c.uuid ?? d.uuid) : (c.id ?? d.id);
    const key = `${isFeed ? 'f' : 'd'}:${id}`;
    if (!id || seen.has(key)) continue;
    seen.add(key);
    const det = await getJson((isFeed ? DETAIL_FEED : DETAIL_DISCUSS) + id).then(r => r.data ?? {}, () => ({}));
    const body = stripHtml(det.content ?? det.richText ?? '');
    if (body.length < 80) continue;
    const f = det.frequencyData ?? {};
    samples.push({
      title: stripHtml(det.title ?? c.title ?? ''),
      views: f.viewCnt ?? 0,
      likes: f.likeCnt ?? 0,
      comments: f.totalCommentCnt ?? 0,
      length: body.length,
      firstLine: body.split('\n')[0]?.slice(0, 90) ?? '',
      hasTopicTags: /#[^#\n]{2,15}#/u.test(body),
    });
  }
}

samples.sort((a, b) => (b.views + b.likes * 30 + b.comments * 40) - (a.views + a.likes * 30 + a.comments * 40));
const directToQuestions = samples.filter(s => /^(一面|二面|三面|1[.、\s]|一、|0?1[｜|]|Q1|自我介绍|面试|202\d|1️⃣)/iu.test(s.firstLine)).length;
process.stdout.write(`${JSON.stringify({
  observedAt: new Date().toISOString(),
  hotList: hot,
  interviewStats: {
    sampled: samples.length,
    directToQuestions,
    hasTopicTags: samples.filter(s => s.hasTopicTags).length,
    medianLength: samples.map(s => s.length).sort((a, b) => a - b)[Math.floor(samples.length / 2)] ?? 0,
  },
  topInterviews: samples.slice(0, 12),
}, null, 2)}\n`);
