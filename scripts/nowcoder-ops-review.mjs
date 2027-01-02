#!/usr/bin/env node
/**
 * Read-only Nowcoder dual-account operations review collector & report generator.
 * - Reads local ~/.data-collector/{nowcoder-articles,nowcoder-operations,nowcoder-autopilot}
 * - Queries Nowcoder public read-only APIs (zero browser usage, zero mutations)
 * - Outputs structured Markdown + JSON review snapshot to ~/.data-collector/nowcoder-review/
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DETAIL_DISCUSS = 'https://gw-c.nowcoder.com/api/sparta/detail/content-data/detail/';
const DETAIL_MOMENT = 'https://gw-c.nowcoder.com/api/sparta/detail/moment-data/detail/';
const COMMENT_LIST = 'https://gw-c.nowcoder.com/api/sparta/comment/list-by-page';
const HOT_URL = 'https://gw-c.nowcoder.com/api/sparta/hot-search/top-hot-pc';

const ACCOUNT_NAMES = {
  '544222414': '妙脆角猫正在思考中 (Chrome)',
  '154061340': '小陈的小木屋 (Edge)',
};

export const AI_RISK_RE = /(?:像|是|很|有点|浓浓的?|依旧|还是|纯|真|感觉|明显|一眼|这是).{0,6}(?:ai|gpt|人机|机器人|机翻|脚本|水军|营销)|(?:ai|人机|机器人|机翻|水军|广告|营销号|推销|推广).{0,6}(?:味|回复|写|生成|发|评论|号|怪|吧|吗|么|啊|了)|转人工|哪来的机器人|怎么天天在评论区|推销狂|复制粘贴/iu;
const POSITIVE_REPLY_RE = /谢谢|感谢|有道理|确实|学到了|收藏|受教|赞同|中肯|厉害|太真实|好帖/u;
const DOMAIN_RE = /agent-journey\.cn|agent\s*journey/iu;
const DAY_MS = 86_400_000;

function parseArgs(argv) {
  const opts = {
    days: 14,
    configDir: join(homedir(), '.data-collector'),
    outDir: undefined,
    skipHot: false,
    notify: false,
    json: false,
    maxNormalCommentChecks: 35,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--days' && argv[i + 1]) opts.days = Math.max(1, Math.min(90, Number(argv[++i]) || 14));
    else if (arg === '--config' && argv[i + 1]) opts.configDir = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--max-comments' && argv[i + 1]) opts.maxNormalCommentChecks = Math.max(0, Math.min(200, Number(argv[++i]) || 35));
    else if (arg === '--skip-hot') opts.skipHot = true;
    else if (arg === '--notify') opts.notify = true;
    else if (arg === '--json') opts.json = true;
  }
  opts.outDir = opts.outDir ?? join(opts.configDir, 'nowcoder-review');
  return opts;
}

const stripHtml = (s = '') => String(s)
  .replace(/<br\s*\/?>/giu, ' ')
  .replace(/<\/(p|div|li|h[1-6])>/giu, ' ')
  .replace(/<[^>]+>/gu, '')
  .replace(/&nbsp;/gu, ' ')
  .replace(/&lt;/gu, '<')
  .replace(/&gt;/gu, '>')
  .replace(/&amp;/gu, '&')
  .replace(/\s+/gu, ' ')
  .trim();

const median = nums => {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

const avg = nums => (nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10 : 0);

const cstDate = (ms = Date.now()) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);

async function fetchJson(url, timeoutMs = 10_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function parsePostUrl(url = '') {
  const mDiscuss = url.match(/\/discuss\/(\d+)/u);
  if (mDiscuss) return { format: 'article', id: mDiscuss[1] };
  const mFeed = url.match(/\/feed\/main\/detail\/([a-z0-9]+)/iu);
  if (mFeed) return { format: 'dynamic', id: mFeed[1] };
  return null;
}

async function fetchPostDetail(postRef) {
  const url = postRef.format === 'article' ? `${DETAIL_DISCUSS}${postRef.id}` : `${DETAIL_MOMENT}${postRef.id}`;
  const payload = await fetchJson(url);
  const data = payload?.data;
  if (!data || (!data.title && !data.content && !data.frequencyData)) {
    return { exists: false, views: 0, likes: 0, comments: 0, collects: 0, entityId: null, entityType: null };
  }
  const f = data.frequencyData ?? {};
  return {
    exists: true,
    views: Number(f.viewCnt ?? 0),
    likes: Number(f.likeCnt ?? 0),
    comments: Number(f.totalCommentCnt ?? f.commentCnt ?? 0),
    collects: Number(f.followCnt ?? 0),
    entityId: data.entityId ?? null,
    entityType: data.entityType ?? (postRef.format === 'article' ? 8 : 74),
  };
}

async function fetchCommentsPage(entityId, entityType, page = 1, pageSize = 20) {
  const url = `${COMMENT_LIST}?entityId=${encodeURIComponent(entityId)}&entityType=${encodeURIComponent(entityType)}&page=${page}&pageSize=${pageSize}`;
  const payload = await fetchJson(url);
  const d = payload?.data ?? {};
  return {
    total: Number(d.total ?? 0),
    totalPage: Number(d.totalPage ?? 0),
    records: Array.isArray(d.records) ? d.records : [],
  };
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }));
  return results;
}

async function loadJsonDir(dir) {
  const names = (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.json'));
  const items = [];
  for (const name of names) {
    const parsed = await readFile(join(dir, name), 'utf8').then(s => JSON.parse(s), () => undefined);
    if (parsed) items.push(parsed);
  }
  return items;
}

function classifyArticleMeta(entry, slotMeta) {
  if (slotMeta?.form) return slotMeta.form;
  if (entry.format === 'dynamic') return 'dynamic-short';
  const src = (entry.sourceUrls ?? [])[0] ?? '';
  if (src.includes('/soe/')) return 'soe';
  if (src.includes('/knowledge/')) return 'knowledge';
  if (src.includes('/interview/')) return 'interview';
  if (entry.provenance === 'personal') return 'evening-hot';
  return 'compiled';
}

function buildMarkdownReport(summary) {
  const lines = [];
  lines.push(`# 牛客双账号运营复盘报告（${summary.window.startDate} ～ ${summary.window.endDate}，近 ${summary.window.days} 天）`);
  lines.push('');
  lines.push(`> 生成时间：${summary.observedAt} ｜ 纯只读核验，未修改任何线上配置或写入规则。`);
  lines.push('');

  lines.push('## 一、核心数据快照（按账号）');
  lines.push('');
  lines.push('| 账号 | 发帖数（存活/总计） | 阅读中位数 | 均赞/均评/均藏 | 帖子带域名 | 评论数（带域名 / 占比） | 引流评存活 | AI味/负面风险 |');
  lines.push('| --- | ---: | ---: | --- | ---: | --- | --- | ---: |');
  for (const accountId of ['544222414', '154061340']) {
    const p = summary.posts.byAccount[accountId] ?? { total: 0, alive: 0, medianViews: 0, avgLikes: 0, avgComments: 0, avgCollects: 0, withDomain: 0, aiRiskCount: 0 };
    const c = summary.comments.byAccount[accountId] ?? { total: 0, withDomain: 0, domainPct: 0, leadAlive: 0, leadMissing: 0, leadChecked: 0, aiRiskCount: 0 };
    const leadSurv = c.leadChecked > 0 ? `${c.leadAlive}/${c.leadChecked} (缺失${c.leadMissing})` : '无';
    lines.push(`| ${ACCOUNT_NAMES[accountId]} | ${p.alive}/${p.total} | ${p.medianViews} | ${p.avgLikes} / ${p.avgComments} / ${p.avgCollects} | ${p.withDomain} | ${c.total} (${c.withDomain} / ${c.domainPct}%) | ${leadSurv} | ${p.aiRiskCount + c.aiRiskCount} |`);
  }
  lines.push('');

  lines.push('## 二、帖子表现拆解（文章 vs 动态 / 有无域名 / 类型）');
  lines.push('');
  lines.push('| 维度分组 | 存活篇数 | 阅读中位数 | 平均阅读 | 总赞 | 总评 | 总藏 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of summary.posts.breakdowns) {
    lines.push(`| ${row.label} | ${row.count} | ${row.medianViews} | ${row.avgViews} | ${row.totalLikes} | ${row.totalComments} | ${row.totalCollects} |`);
  }
  lines.push('');

  lines.push('### 跑赢样本（Top 5）');
  lines.push('');
  if (!summary.posts.top.length) {
    lines.push('- 窗口内暂无存活帖子。');
  } else {
    for (const p of summary.posts.top) {
      lines.push(`- **${p.title}**（${p.accountShort}｜${p.format === 'dynamic' ? '动态' : '文章'}｜${p.kind}｜${p.hasDomain ? '带域名' : '无域名'}｜${p.date}）：👁 ${p.views} · 👍 ${p.likes} · 💬 ${p.comments} · ⭐ ${p.collects} — ${p.url}`);
    }
  }
  lines.push('');

  lines.push('### 跑输样本（Bottom 5，发布 ≥2 天）');
  lines.push('');
  if (!summary.posts.bottom.length) {
    lines.push('- 窗口内暂无满足 ≥2 天的待诊断低互动样本。');
  } else {
    for (const p of summary.posts.bottom) {
      lines.push(`- **${p.title}**（${p.accountShort}｜${p.format === 'dynamic' ? '动态' : '文章'}｜${p.kind}｜${p.hasDomain ? '带域名' : '无域名'}｜${p.date}）：👁 ${p.views} · 👍 ${p.likes} · 💬 ${p.comments} · ⭐ ${p.collects} — ${p.url}`);
    }
  }
  lines.push('');

  lines.push('## 三、引流存活与评论区反馈巡检');
  lines.push('');
  lines.push(`- 窗口内共发出评论 **${summary.comments.total}** 条，其中带 \`agent-journey.cn\` 引流评 **${summary.comments.withDomain}** 条（总体占比 **${summary.comments.domainPct}%**）。`);
  if (summary.comments.leadDetails.length) {
    lines.push('');
    lines.push('| 日期 | 账号 | 存活状态 | 点赞 | 楼中楼 | 评论摘要 | 原帖 |');
    lines.push('| --- | --- | --- | ---: | ---: | --- | --- |');
    for (const l of summary.comments.leadDetails) {
      const statusLabel = l.survival === 'alive' ? '✅ 存活' : l.survival === 'missing' ? '❌ 疑似消失' : l.survival === 'post_gone' ? '⚠️ 原帖已删' : '❔ 翻页未见';
      lines.push(`| ${l.date} | ${l.accountShort} | ${statusLabel} | ${l.likes ?? '-'} | ${l.subReplies.length} | ${l.text.replace(/\|/gu, ' ').slice(0, 48)} | ${l.postUrl} |`);
    }
  }
  lines.push('');

  lines.push('### ⚠️ 疑似 AI 味 / 推销负面反馈告警');
  lines.push('');
  if (!summary.aiRiskAlerts.length) {
    lines.push('- ✅ 本窗口巡检的所有帖子评论区与已查评论楼中楼，**未发现**「AI / 人机 / 机器人 / 广告 / 转人工」等负面指认。');
  } else {
    for (const a of summary.aiRiskAlerts) {
      lines.push(`- **[${a.channel}]** ${a.accountShort}（${a.date}）原文：「${a.ourText.slice(0, 60)}」→ 读者回复：「**${a.replyText}**」 (${a.url})`);
    }
  }
  lines.push('');

  lines.push('### 👍 正向高互动回复摘录');
  lines.push('');
  if (!summary.positiveReplies.length) {
    lines.push('- 本窗口暂无新增高亮正向回复。');
  } else {
    for (const r of summary.positiveReplies.slice(0, 10)) {
      lines.push(`- **[${r.channel}]** ${r.accountShort}（${r.date}）原文：「${r.ourText.slice(0, 48)}」→ 读者：「${r.replyText.slice(0, 80)}」`);
    }
  }
  lines.push('');

  if (summary.hotList.length) {
    lines.push('## 四、同期牛客热榜参照（Top 10）');
    lines.push('');
    for (let i = 0; i < summary.hotList.length; i++) {
      lines.push(`${i + 1}. ${summary.hotList[i].title}（热度 ${summary.hotList[i].hot}）`);
    }
    lines.push('');
  }

  lines.push('## 五、自动初步诊断与待确认行动建议');
  lines.push('');
  for (const rec of summary.recommendations) {
    lines.push(`- ${rec}`);
  }
  lines.push('');
  lines.push('> 如需沉淀为写作规范，请调用 `nowcoder-ops-review` Skill 人工复核后再追加到 `interview-ops-writing/references/hot-post-learnings.md` 或 `tests/fixtures/nowcoder-ai-smell/cases.json`。');
  return `${lines.join('\n')}\n`;
}

export async function runReview(opts) {
  const nowMs = Date.now();
  const cutoffMs = nowMs - opts.days * DAY_MS;

  // Load slot state maps to enrich post kind/form metadata.
  const slotByArticleId = new Map();
  for (const file of ['articles.json', 'articles-154061340.json']) {
    const st = await readFile(join(opts.configDir, 'nowcoder-autopilot', file), 'utf8').then(s => JSON.parse(s), () => undefined);
    for (const [slotId, info] of Object.entries(st?.slots ?? {})) {
      if (info?.articleId) slotByArticleId.set(info.articleId, { slotId, ...info });
    }
  }

  // 1. Scan published posts in window.
  const rawArticles = await loadJsonDir(join(opts.configDir, 'nowcoder-articles'));
  const windowArticles = rawArticles
    .filter(a => a.status === 'published' && a.receipt?.url && Date.parse(a.createdAt) >= cutoffMs)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const postResults = await mapPool(windowArticles, 6, async entry => {
    const url = entry.receipt.url;
    const ref = parsePostUrl(url);
    const hasDomain = DOMAIN_RE.test(`${entry.title}\n${entry.body ?? ''}`);
    const slotMeta = slotByArticleId.get(entry.id);
    const kind = classifyArticleMeta(entry, slotMeta);
    const base = {
      id: entry.id,
      accountId: entry.accountId,
      accountShort: entry.accountId === '154061340' ? '小陈(Edge)' : '妙脆角(Chrome)',
      title: entry.title,
      url,
      date: cstDate(Date.parse(entry.createdAt)),
      createdAt: entry.createdAt,
      ageHours: Math.round((nowMs - Date.parse(entry.createdAt)) / 3_600_000),
      format: ref?.format ?? (entry.format === 'dynamic' ? 'dynamic' : 'article'),
      kind,
      hasDomain,
      pruned: Boolean(entry.prunedAt),
      exists: false,
      views: 0,
      likes: 0,
      comments: 0,
      collects: 0,
      replies: [],
    };
    if (!ref) return base;
    try {
      const det = await fetchPostDetail(ref);
      Object.assign(base, { exists: det.exists, views: det.views, likes: det.likes, comments: det.comments, collects: det.collects });
      if (det.exists && det.entityId && det.comments > 0) {
        const cPage = await fetchCommentsPage(det.entityId, det.entityType, 1, 20).catch(() => ({ records: [] }));
        base.replies = cPage.records
          .filter(r => String(r.authorId ?? r.userBrief?.userId ?? '') !== entry.accountId)
          .map(r => ({
            id: String(r.id ?? ''),
            author: r.userBrief?.nickname ?? '',
            text: stripHtml(r.content ?? ''),
            likes: Number(r.likeCnt ?? 0),
          }))
          .filter(r => r.text);
      }
    } catch { /* best effort */ }
    return base;
  });

  // 2. Scan published comments in window.
  const rawOps = await loadJsonDir(join(opts.configDir, 'nowcoder-operations'));
  const commentEvents = [];
  for (const op of rawOps) {
    for (const att of op.publicationAttempts ?? []) {
      if (att.state !== 'published') continue;
      const atMs = Date.parse(att.diagnostics?.submitClickedAt ?? att.createdAt ?? op.updatedAt ?? 0);
      if (!atMs || atMs < cutoffMs) continue;
      const accountId = att.commentAccount?.accountId ?? 'unknown';
      const replyUrl = att.replyUrl ?? op.replyUrl ?? '';
      const commentId = replyUrl.match(/\/comment\/(\d+)/u)?.[1] ?? null;
      const text = op.drafts?.primary ?? '';
      const hasDomain = DOMAIN_RE.test(text);
      commentEvents.push({
        opId: op.id,
        accountId,
        accountShort: accountId === '154061340' ? '小陈(Edge)' : accountId === '544222414' ? '妙脆角(Chrome)' : accountId,
        postUrl: op.canonicalUrl ?? '',
        postTitle: op.title ?? '',
        replyUrl,
        commentId,
        text,
        hasDomain,
        atMs,
        date: cstDate(atMs),
        survival: 'unchecked',
        likes: null,
        subReplies: [],
      });
    }
  }
  commentEvents.sort((a, b) => b.atMs - a.atMs);

  // Check ALL domain-lead comments + newest N normal comments.
  const toCheck = [];
  let normalPicked = 0;
  for (const ev of commentEvents) {
    if (ev.hasDomain) toCheck.push(ev);
    else if (normalPicked < opts.maxNormalCommentChecks) { toCheck.push(ev); normalPicked++; }
  }

  // Deduplicate post detail fetches across comments.
  const postDetailCache = new Map();
  const getCachedDetail = async postUrl => {
    if (postDetailCache.has(postUrl)) return postDetailCache.get(postUrl);
    const ref = parsePostUrl(postUrl);
    if (!ref) return null;
    const det = await fetchPostDetail(ref).catch(() => null);
    postDetailCache.set(postUrl, det);
    return det;
  };

  await mapPool(toCheck, 5, async ev => {
    if (ev.commentId) {
      // Check sub-replies directly via comment entityType=2.
      const sub = await fetchCommentsPage(ev.commentId, 2, 1, 20).catch(() => ({ records: [] }));
      ev.subReplies = sub.records
        .filter(r => String(r.authorId ?? r.userBrief?.userId ?? '') !== ev.accountId)
        .map(r => ({
          id: String(r.id ?? ''),
          author: r.userBrief?.nickname ?? '',
          text: stripHtml(r.content ?? ''),
        }))
        .filter(r => r.text);
    }
    const det = await getCachedDetail(ev.postUrl);
    if (!det) { ev.survival = 'fetch_error'; return; }
    if (!det.exists) { ev.survival = 'post_gone'; return; }
    if (!det.entityId || !ev.commentId) { ev.survival = 'unverified'; return; }
    let found = null;
    let totalPage = 1;
    for (let page = 1; page <= Math.min(3, totalPage); page++) {
      const p = await fetchCommentsPage(det.entityId, det.entityType, page, 20).catch(() => null);
      if (!p) { ev.survival = 'fetch_error'; return; }
      totalPage = Math.max(1, p.totalPage);
      found = p.records.find(r => String(r.id) === ev.commentId);
      if (found) break;
    }
    if (found) {
      ev.survival = 'alive';
      ev.likes = Number(found.likeCnt ?? 0);
    } else {
      ev.survival = totalPage > 3 ? 'unverified_deep' : 'missing';
    }
  });

  // 3. Aggregate metrics & AI risk / positive alerts.
  const aiRiskAlerts = [];
  const positiveReplies = [];

  const postsByAccount = {};
  for (const id of ['544222414', '154061340']) {
    const mine = postResults.filter(p => p.accountId === id);
    const alive = mine.filter(p => p.exists && !p.pruned);
    let aiRiskCount = 0;
    for (const p of alive) {
      for (const r of p.replies) {
        if (AI_RISK_RE.test(r.text)) {
          aiRiskCount++;
          aiRiskAlerts.push({ channel: '帖子评论区', accountShort: p.accountShort, date: p.date, ourText: p.title, replyText: r.text, url: p.url });
        } else if (POSITIVE_REPLY_RE.test(r.text) || r.likes >= 1 || r.text.length >= 12) {
          positiveReplies.push({ channel: '帖子评论区', accountShort: p.accountShort, date: p.date, ourText: p.title, replyText: r.text, url: p.url });
        }
      }
    }
    postsByAccount[id] = {
      total: mine.length,
      alive: alive.length,
      medianViews: median(alive.map(p => p.views)),
      avgViews: avg(alive.map(p => p.views)),
      avgLikes: avg(alive.map(p => p.likes)),
      avgComments: avg(alive.map(p => p.comments)),
      avgCollects: avg(alive.map(p => p.collects)),
      withDomain: mine.filter(p => p.hasDomain).length,
      aiRiskCount,
    };
  }

  const alivePosts = postResults.filter(p => p.exists && !p.pruned);
  const groupStats = (label, list) => ({
    label,
    count: list.length,
    medianViews: median(list.map(p => p.views)),
    avgViews: avg(list.map(p => p.views)),
    totalLikes: list.reduce((s, p) => s + p.likes, 0),
    totalComments: list.reduce((s, p) => s + p.comments, 0),
    totalCollects: list.reduce((s, p) => s + p.collects, 0),
  });
  const breakdowns = [
    groupStats('形态：文章 (/discuss)', alivePosts.filter(p => p.format === 'article')),
    groupStats('形态：动态 (/feed)', alivePosts.filter(p => p.format === 'dynamic')),
    groupStats('域名：带 agent-journey.cn', alivePosts.filter(p => p.hasDomain)),
    groupStats('域名：纯内容 0 域名', alivePosts.filter(p => !p.hasDomain)),
    ...[...new Set(alivePosts.map(p => p.kind))].map(k => groupStats(`类型：${k}`, alivePosts.filter(p => p.kind === k))),
  ].filter(r => r.count > 0);

  const scorePost = p => p.views + p.likes * 60 + p.comments * 80 + p.collects * 50;
  const top = [...alivePosts].sort((a, b) => scorePost(b) - scorePost(a)).slice(0, 5);
  const bottom = [...alivePosts].filter(p => p.ageHours >= 48).sort((a, b) => scorePost(a) - scorePost(b)).slice(0, 5);

  const commentsByAccount = {};
  for (const id of ['544222414', '154061340']) {
    const mine = commentEvents.filter(c => c.accountId === id);
    const leads = mine.filter(c => c.hasDomain);
    const checkedLeads = leads.filter(c => c.survival !== 'unchecked' && c.survival !== 'fetch_error');
    let aiRiskCount = 0;
    for (const c of mine) {
      for (const r of c.subReplies) {
        if (AI_RISK_RE.test(r.text)) {
          aiRiskCount++;
          aiRiskAlerts.push({ channel: c.hasDomain ? '引流评论楼中楼' : '普通评论楼中楼', accountShort: c.accountShort, date: c.date, ourText: c.text, replyText: r.text, url: c.postUrl });
        } else if (POSITIVE_REPLY_RE.test(r.text) || r.text.length >= 6) {
          positiveReplies.push({ channel: c.hasDomain ? '引流评论楼中楼' : '普通评论楼中楼', accountShort: c.accountShort, date: c.date, ourText: c.text, replyText: r.text, url: c.postUrl });
        }
      }
    }
    commentsByAccount[id] = {
      total: mine.length,
      withDomain: leads.length,
      domainPct: mine.length ? Math.round((leads.length * 1000) / mine.length) / 10 : 0,
      leadChecked: checkedLeads.length,
      leadAlive: checkedLeads.filter(c => c.survival === 'alive').length,
      leadMissing: checkedLeads.filter(c => c.survival === 'missing').length,
      aiRiskCount,
    };
  }

  // 4. Optional external hot list.
  let hotList = [];
  if (!opts.skipHot) {
    const hotPayload = await fetchJson(HOT_URL).catch(() => null);
    hotList = (hotPayload?.data?.result ?? []).slice(0, 10).map(x => ({
      title: stripHtml(x.title ?? ''),
      hot: Number(x.hotValueFromDolphin ?? 0),
    })).filter(x => x.title);
  }

  // 5. Generate objective diagnosis recommendations.
  const recommendations = [];
  const totalLeads = commentEvents.filter(c => c.hasDomain);
  const missingLeads = totalLeads.filter(c => c.survival === 'missing');
  if (missingLeads.length > 0) {
    recommendations.push(`⚠️ 检测到 ${missingLeads.length}/${totalLeads.length} 条带域名引流评论在原帖中不可见（疑似折叠或清理），建议核查对应话术与发评频率。`);
  } else if (totalLeads.length === 0) {
    recommendations.push('引流检查：本窗口评论中带 `agent-journey.cn` 为 0 条，请核查 `comments.lead.json` 开关、发评占比门槛与求助帖命中条件。');
  } else {
    recommendations.push(`✅ 本窗口 ${totalLeads.length} 条带域名引流评无明确缺失（存活 ${totalLeads.filter(c => c.survival === 'alive').length} 条）。`);
  }
  if (aiRiskAlerts.length > 0) {
    recommendations.push(`⚠️ 发现 ${aiRiskAlerts.length} 条疑似被读者质疑 AI/推广的回复，建议把对应原文加入 \`tests/fixtures/nowcoder-ai-smell/cases.json\` 并复核提示词。`);
  } else {
    recommendations.push('✅ 巡检期间未发现读者指认「AI / 人机 / 推销」的负面楼中楼回复。');
  }
  const artStats = breakdowns.find(b => b.label.includes('文章'));
  const dynStats = breakdowns.find(b => b.label.includes('动态'));
  if (artStats && dynStats) {
    recommendations.push(`文章 vs 动态对照：文章（${artStats.count}篇）阅读中位 ${artStats.medianViews} / 总评 ${artStats.totalComments}；动态（${dynStats.count}篇）阅读中位 ${dynStats.medianViews} / 总评 ${dynStats.totalComments}，持续追踪双轨表现再决定配比。`);
  } else if (!dynStats) {
    recommendations.push('动态数据尚未累积：双轨动态形态刚上线，下周复盘重点对比「动态 vs 文章」的阅读中位数与评论互动率。');
  }

  const totalComments = commentEvents.length;
  const totalCommentLeads = totalLeads.length;
  const summary = {
    observedAt: new Date(nowMs).toISOString(),
    window: { days: opts.days, startDate: cstDate(cutoffMs), endDate: cstDate(nowMs) },
    posts: {
      total: postResults.length,
      alive: alivePosts.length,
      byAccount: postsByAccount,
      breakdowns,
      top,
      bottom,
    },
    comments: {
      total: totalComments,
      withDomain: totalCommentLeads,
      domainPct: totalComments ? Math.round((totalCommentLeads * 1000) / totalComments) / 10 : 0,
      checked: toCheck.length,
      byAccount: commentsByAccount,
      leadDetails: totalLeads.map(l => ({
        date: l.date,
        accountShort: l.accountShort,
        survival: l.survival,
        likes: l.likes,
        text: l.text,
        postUrl: l.postUrl,
        subReplies: l.subReplies,
      })),
    },
    aiRiskAlerts,
    positiveReplies,
    hotList,
    recommendations,
  };

  await mkdir(opts.outDir, { recursive: true, mode: 0o700 });
  const stamp = cstDate(nowMs);
  const mdPath = join(opts.outDir, `weekly-${stamp}.md`);
  const jsonPath = join(opts.outDir, `weekly-${stamp}.json`);
  const md = buildMarkdownReport(summary);
  await writeFile(mdPath, md, { mode: 0o600 });
  await writeFile(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });

  if (opts.notify && process.platform === 'darwin') {
    const msg = `近${opts.days}天发帖${summary.posts.alive}篇/评论${summary.comments.total}条(引流${summary.comments.withDomain}条)，AI告警${aiRiskAlerts.length}条，报告已生成`;
    await new Promise(resolve => {
      execFile('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(msg)} with title "牛客运营周复盘"`], () => resolve());
    });
  }

  return { mdPath, jsonPath, summary };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseArgs(process.argv);
  const { mdPath, jsonPath, summary } = await runReview(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ mdPath, jsonPath, summary }, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ mdPath, jsonPath, window: summary.window, postsAlive: summary.posts.alive, commentsTotal: summary.comments.total, commentLeads: summary.comments.withDomain, aiRiskAlerts: summary.aiRiskAlerts.length }, null, 2)}\n`);
  }
}
