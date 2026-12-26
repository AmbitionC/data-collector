import { canonicalizeUrl } from '@data-collector/shared';
import { buildDocument, elementText, parsePublishedAt } from './common.js';
import { ExtractionError, type Clock } from './types.js';
export { extractNowcoderHotList } from './nowcoderHot.js';

const LOGIN_SELECTORS = [
  '.login-modal',
  '.nc-login-modal',
  '[class*="login-container"]',
  'form[action*="login"]',
];

const CAPTCHA_SELECTORS = [
  '.captcha-modal', '.nc-captcha-modal', '.captcha-container', '#captcha',
  '.geetest_panel', '.geetest_widget', '.yidun_panel', '.verify-dialog',
];
const VERIFICATION_TITLE = /^(?:安全验证|人机验证|访问验证|请完成验证|滑动验证|Access Verification|Security Verification)(?:\s*[-_|｜]\s*牛客(?:网)?)?$/iu;

const RATE_LIMIT_TITLE = /^(?:(?:HTTP(?:\s+ERROR)?\s+)?429(?:\s+Too\s+Many\s+Requests)?|Too\s+Many\s+Requests|请求过于频繁|访问过于频繁)(?:\s*[-_|｜]\s*(?:牛客(?:网)?|nginx))?$/iu;
const ACCESS_DENIED_TITLE = /^(?:(?:HTTP(?:\s+ERROR)?\s+)?403(?:\s+Forbidden)?|Forbidden|Access\s+Denied|访问被拒绝|禁止访问)(?:\s*[-_|｜]\s*(?:牛客(?:网)?|nginx))?$/iu;

const TITLE_SELECTORS = [
  '.post-title',
  '.discuss-title',
  '[class*="post-title"]',
  '[class*="discuss-title"]',
  'h1',
];

// 顺序：feed/main/detail 的真实正文容器优先，其后是讨论区/其它页型与通用兜底。
const CONTENT_SELECTORS = [
  '.feed-content-text',
  '.nc-slate-editor-content',
  '.post-topic-des',
  '.nc-post-content',
  '.js-post-content',
  '.feed-content-detail',
  '.discuss-main',
  '[class*="feed-content"]',
  '[class*="post-content"]',
  'article',
];

// feed/main/detail 的图片画廊与正文是兄弟节点，采集时并入正文一起提取。
const GALLERY_SELECTORS = ['.feed-img', '[class*="feed-img"]', '.feed-content-imgs'];

const AUTHOR_SELECTORS = [
  '.user-nickname .name-text',
  '.name-text',
  '.js-nc-wrap-link .name',
  '.feed-nickname',
  '.author-name',
  '.nc-user-name',
  '[class*="nickname"]',
  '[class*="author-name"]',
];

const TIME_SELECTORS = [
  '.time-text',
  'time',
  '.post-time',
  '.feed-time',
  '[class*="post-time"]',
];

type ContentAccess = 'full' | 'truncated' | 'paywalled';

interface EmbeddedNowcoderPost {
  title?: string;
  author?: string;
  createdAt?: string;
  content?: Element;
}

const PAYWALL_SIGNAL = /剩余\s*\d{1,3}\s*%\s*内容|(?:订阅专栏|购买|付费)后(?:可)?继续查看/u;
const TRUNCATION_SIGNAL = /(?:^|\s)(?:展开全部|展开全文|阅读全文|显示全部)(?:\s|$)/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function firstString(value: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function embeddedTimestamp(value: unknown): string | undefined {
  let date: Date | undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 10_000_000_000 ? value * 1_000 : value);
  } else if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    date = Number.isFinite(numeric)
      ? new Date(numeric < 10_000_000_000 ? numeric * 1_000 : numeric)
      : new Date(value);
  }
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

function detailId(url: URL): string | undefined {
  return url.pathname.match(/\/(?:discuss|detail)\/([^/]+)/)?.[1];
}

function objectId(value: Record<string, unknown>): string | undefined {
  for (const key of ['contentId', 'postId', 'discussId', 'id']) {
    const candidate = value[key];
    if (typeof candidate === 'string' || typeof candidate === 'number') return String(candidate);
  }
  return undefined;
}

function findEmbeddedObject(value: unknown, expectedId: string, seen = new Set<object>()): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    for (const child of value) {
      const found = findEmbeddedObject(child, expectedId, seen);
      if (found) return found;
    }
    return undefined;
  }
  const current = record(value);
  if (!current || seen.has(current)) return undefined;
  seen.add(current);
  if (objectId(current) === expectedId) {
    const content = firstString(current, ['content', 'contentHtml', 'postContent', 'description']);
    const title = firstString(current, ['title', 'subject']);
    if (content && title) return current;
  }
  for (const child of Object.values(current)) {
    const found = findEmbeddedObject(child, expectedId, seen);
    if (found) return found;
  }
  return undefined;
}

/**
 * DOM 语义容器缺失时，只接受「对象 ID 与当前详情 URL 完全相同」的 JSON 状态。
 * 页面里还有推荐帖、榜单和作者卡，按字段名全局找第一段 content 会串到别的内容。
 */
function embeddedNowcoderPost(document: Document, url: URL): EmbeddedNowcoderPost | undefined {
  const expectedId = detailId(url);
  if (!expectedId) return undefined;
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[type="application/json"]')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script.textContent ?? '');
    } catch {
      continue;
    }
    const value = findEmbeddedObject(parsed, expectedId);
    if (!value) continue;
    const html = firstString(value, ['content', 'contentHtml', 'postContent', 'description']);
    const title = firstString(value, ['title', 'subject']);
    if (!html || !title) continue;
    const content = document.createElement('article');
    content.innerHTML = html;
    const authorRecord = record(value.author) ?? record(value.user) ?? record(value.creator);
    const author = firstString(value, ['authorName', 'nickname'])
      ?? (authorRecord ? firstString(authorRecord, ['name', 'nickname', 'authorName']) : undefined);
    const createdAt = embeddedTimestamp(
      value.createdAt ?? value.createTime ?? value.publishTime ?? value.publishedAt,
    );
    return { title, content, ...(author ? { author } : {}), ...(createdAt ? { createdAt } : {}) };
  }
  return undefined;
}

function contentAccessOf(document: Document, content: Element, postBody: Element | null): ContentAccess {
  const evidence = `${visibleText(content)} ${visibleText(document.body)}`;
  if (PAYWALL_SIGNAL.test(evidence)) return 'paywalled';
  let truncated = TRUNCATION_SIGNAL.test(visibleText(content));
  if (!truncated && postBody?.matches('.nc-slate-editor-content')) {
    // Slate's fold control can be beside the editor. Keep its access evidence
    // without collecting the surrounding title, dialogs or comment thread.
    const boundary = postBody.closest('.post-content-box,section,article') ?? postBody.parentElement;
    truncated = [...boundary?.querySelectorAll('button,a,[role="button"]') ?? []].some(control =>
      !postBody.contains(control)
      && !control.closest('.js-comment-container,.comment-list,.comment-box,.subcomment-box')
      && TRUNCATION_SIGNAL.test(visibleText(control)));
  }
  return truncated ? 'truncated' : 'full';
}

function firstWithin(root: ParentNode, selectors: string[], onlyVisible = false): Element | null {
  for (const selector of selectors) {
    const element = onlyVisible
      ? [...root.querySelectorAll(selector)].find(candidate => !isHidden(candidate))
      : root.querySelector(selector);
    if (element) return element;
  }
  return null;
}

function isHidden(element: Element): boolean {
  let current: Element | null = element;
  while (current) {
    if (
      current.hasAttribute('hidden') ||
      current.getAttribute('aria-hidden') === 'true' ||
      /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/i.test(current.getAttribute('style') ?? '')
    ) return true;
    const style = current.ownerDocument.defaultView?.getComputedStyle(current);
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse'
      || style?.opacity === '0' || style?.contentVisibility === 'hidden') return true;
    current = current.parentElement;
  }
  return false;
}

function visibleText(element: Element): string {
  const walker = element.ownerDocument.createTreeWalker(element, 4);
  const parts: string[] = [];
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (parent && !isHidden(parent)) parts.push(node.textContent ?? '');
    node = walker.nextNode();
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** 常驻登录组件不等于访问限制；只接受当前可见的阅读限制或活动模态登录框。 */
function hasVisibleLoginBlock(document: Document): boolean {
  const view = document.defaultView;
  const hasLayout = document.documentElement.getClientRects().length > 0;
  const viewportWidth = view?.innerWidth ?? 0;
  const viewportHeight = view?.innerHeight ?? 0;
  const readingRestriction = /(?:请先|需要|必须)?登[录陆](?:后|才能|以)[^。！？\n]{0,16}(?:查看|阅读|访问|继续)|(?:查看|阅读|访问)[^。！？\n]{0,12}(?:先|需要|必须)登[录陆]|(?:sign|log)\s*in\s+to\s+(?:view|read|continue)/iu;
  for (const selector of LOGIN_SELECTORS) {
    for (const element of document.querySelectorAll(selector)) {
      if (isHidden(element)) continue;
      // DOM-only fixtures have no layout. In a browser, zero-area/offscreen layers cannot
      // block reading; checking the viewport also excludes collapsed/translated remnants.
      if (hasLayout && ![...element.getClientRects()].some(rect => rect.width > 0 && rect.height > 0
        && rect.bottom > 0 && rect.right > 0 && rect.top < viewportHeight && rect.left < viewportWidth)) continue;
      const text = visibleText(element);
      if (readingRestriction.test(text)) return true;
      let modal = element.closest('[role="dialog"][aria-modal="true"]');
      if (!modal) {
        try { modal = element.closest('dialog:modal'); } catch { /* Older DOM engines lack :modal. */ }
      }
      // Some login overlays have no ARIA role. A visible, hit-testing layer covering the
      // viewport still blocks reading; a small fixed login badge does not establish that.
      if (!modal && hasLayout) {
        for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
          const style = view?.getComputedStyle(ancestor);
          if ((style?.position !== 'fixed' && style?.position !== 'absolute') || style.pointerEvents === 'none') continue;
          if ([...ancestor.getClientRects()].some(rect => rect.left <= 0 && rect.top <= 0
            && rect.right >= viewportWidth && rect.bottom >= viewportHeight)) {
            modal = ancestor;
            break;
          }
        }
      }
      if (modal && !isHidden(modal)
        && (/登[录陆]|(?:sign|log)\s*in/iu.test(text) || element.querySelector('input[type="password"]'))) return true;
    }
  }
  return false;
}

/**
 * 语义选择器全部落空时，在正文块里挑一个唯一高置信度的候选（导航/评论/侧栏比重高的块降权）。
 * 只有当最高分明显领先次高分时才采用，避免误选。
 */
function scoredFallback(document: Document): Element | null {
  const candidates = [...document.querySelectorAll('main, article, section, div')]
    .filter(element => !isHidden(element))
    .map(element => {
      const text = visibleText(element);
      const paragraphs = element.querySelectorAll('p').length;
      const linkElements = [...element.querySelectorAll('a')].filter(link => !isHidden(link));
      const linkTextLength = linkElements.reduce((total, link) => total + visibleText(link).length, 0);
      const navigationRatio = linkTextLength / Math.max(1, text.length);
      const heading = element.querySelector('h1, h2, [role="heading"]');
      const directHeading = heading?.parentElement === element;
      const controls = element.querySelectorAll('button, input, textarea, select').length;
      const paragraphDensity = text.length / Math.max(1, paragraphs);
      const score =
        Math.min(text.length, 5_000) +
        paragraphs * 120 +
        Math.min(paragraphDensity, 160) +
        (directHeading ? 260 : heading ? 60 : 0) -
        linkTextLength * 2 -
        linkElements.length * 30 -
        navigationRatio * 400 -
        controls * 50;
      return { element, text, score };
    })
    .filter(candidate => candidate.text.length >= 80)
    .sort((a, b) => b.score - a.score);

  if (!candidates[0]) return null;
  if (candidates[1] && candidates[0].score < candidates[1].score * 1.15) return null;
  return candidates[0].element;
}

/**
 * 牛客时间戳常见三种：ISO / `YYYY-MM-DD HH:MM` / 当年帖子的 `MM-DD HH:MM`（无年份）。
 * 前两种交给通用解析；最后一种按采集年份补齐，若补出的时间明显晚于当下则回退到上一年
 *（跨年边界，例如 12 月的帖子在次年 1 月采集）。
 */
function nowcoderPublishedAt(raw: string, datetime: string | null, nowIso: string): string | undefined {
  // 有 ISO datetime 属性时优先用它。
  if (datetime && datetime.includes('T')) {
    const exact = parsePublishedAt(raw, datetime);
    if (exact) return exact;
  }
  // 当年 `MM-DD HH:MM`（无年份）先于通用解析处理——通用解析会把它误判成含糊日期。
  const match = raw.match(/^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (match) {
    const [, month, day, hour, minute] = match;
    const now = new Date(nowIso);
    const build = (year: number): Date =>
      new Date(
        `${year}-${month!.padStart(2, '0')}-${day!.padStart(2, '0')}T${hour!.padStart(2, '0')}:${minute}:00+08:00`,
      );
    let date = build(now.getUTCFullYear());
    if (Number.isNaN(date.getTime())) return undefined;
    if (date.getTime() > now.getTime() + 2 * 86_400_000) date = build(now.getUTCFullYear() - 1);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  // 其它格式（ISO / `YYYY-MM-DD HH:MM` / 中文日期）交给通用解析。
  return parsePublishedAt(raw, datetime);
}

/** 若正文命中语义容器，且同一区块存在图片画廊（feed/main/detail 中与正文并列），并入一起提取。 */
function withGallery(document: Document, content: Element): Element {
  const region = content.closest('section, article') ?? content.parentElement;
  const gallery = region ? firstWithin(region, GALLERY_SELECTORS) : null;
  if (!gallery || gallery === content || content.contains(gallery)) return content;
  const combined = document.createElement('div');
  combined.append(content.cloneNode(true));
  combined.append(gallery.cloneNode(true));
  return combined;
}

/** Only page-level error labels count; technical prose and headings inside post bodies do not. */
function explicitAccessPageCode(document: Document): 'RATE_LIMITED' | 'AUTH_REQUIRED' | undefined {
  const pageHeadings = [...document.querySelectorAll('body > h1, body > h2, main > h1, main > h2, [role="main"] > h1, [role="main"] > h2')]
    .filter(heading => !isHidden(heading) && !heading.closest(CONTENT_SELECTORS.join(',')))
    .map(heading => visibleText(heading));
  const labels = [document.title.trim(), ...pageHeadings];
  if (labels.some(label => RATE_LIMIT_TITLE.test(label))) return 'RATE_LIMITED';
  if (labels.some(label => ACCESS_DENIED_TITLE.test(label))) return 'AUTH_REQUIRED';
  return undefined;
}

function hasUntitledFeedEvidence(doc: Document, url: string, body: Element | null, isVisible: (node: Element) => boolean, normalized: (value: string) => string): boolean {
  // Absence alone is not proof: require the unique matched feed state to
  // explicitly expose an empty title and the exact visible body. Do not infer
  // identity from the browser tab label, a sibling card or the body's first line.
  const match = url.match(/^https:\/\/www\.nowcoder\.com\/feed\/main\/detail\/([a-z0-9]+)$/iu);
  if (!match || !body || !body.matches('.feed-content-text') || !isVisible(body)
      || body.closest('aside,nav,.comment-list,.comment-box,.subcomment-box')
      || doc.querySelectorAll('.feed-content-text').length !== 1
      || doc.querySelector('h1,.post-title,.discuss-title,[class*="post-title"],[class*="discuss-title"]')) return false;
  const counter = doc.querySelector('.comment-title'), list = doc.querySelector('.comment-list');
  if (!counter || !list || !isVisible(counter) || !isVisible(list) || !normalized(counter.textContent ?? '')
      || [...doc.querySelectorAll('.loading,.is-loading,.el-loading-mask,[role="progressbar"],[aria-busy="true"]')].some(isVisible)) return false;
  const visibleBody = normalized((body as HTMLElement).innerText ?? body.textContent ?? '');
  if (visibleBody.length < 2 || /(?:展开全文|展开全部|阅读全文|显示全部|继续查看|剩余\d{1,3}%内容)/u.test(visibleBody)
      || /^(?:正在加载|加载中|loading)[.。…]*$/iu.test(visibleBody)
      || [...body.querySelectorAll('.vue-ellipsis-js-suffix,[aria-expanded="false"]')].some(isVisible)) return false;
  const scripts = [...doc.querySelectorAll<HTMLScriptElement>('script[type="application/json"]')];
  let budget = 5000, bytes = 0;
  const objects: Record<string, unknown>[] = [];
  for (const script of scripts) {
    const raw = script.textContent ?? ''; bytes += raw.length;
    if (bytes > 1_000_000) return false;
    let value: unknown; try { value = JSON.parse(raw); } catch { continue; }
    const pending: unknown[] = [value];
    while (pending.length) {
      if (--budget < 0) return false;
      const item = pending.pop();
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item)) { for (const child of item) pending.push(child); continue; }
      const obj = item as Record<string, unknown>;
      if (['id','contentId','postId','discussId'].some(key => obj[key] === match[1])) objects.push(obj);
      for (const child of Object.values(obj)) pending.push(child);
    }
  }
  if (objects.length !== 1) return false;
  const obj = objects[0]!;
  if (['id','contentId','postId','discussId'].some(key => Object.prototype.hasOwnProperty.call(obj,key) && obj[key] !== match[1])) return false;
  const titleFields = ['title','subject'].filter(key => Object.prototype.hasOwnProperty.call(obj,key));
  if (!titleFields.length || !titleFields.every(key => obj[key] === null || obj[key] === '')) return false;
  const bodies = ['content','contentHtml','postContent','description'].filter(key => Object.prototype.hasOwnProperty.call(obj,key));
  // Only exact plain-text corroboration is implemented. An HTML payload or a
  // different semantic representation stays unknown until independently proven.
  return bodies.length > 0 && bodies.every(key => typeof obj[key] === 'string' && normalized(obj[key] as string) === visibleBody);
}

export function extractNowcoder(document: Document, url: URL, now: Clock) {
  const accessPageCode = explicitAccessPageCode(document);
  if (accessPageCode) {
    throw new ExtractionError(accessPageCode, accessPageCode === 'RATE_LIMITED'
      ? '牛客访问过于频繁，请稍后人工确认再重试'
      : '牛客拒绝访问，请先在浏览器人工确认后重试');
  }
  if (CAPTCHA_SELECTORS.some(selector => [...document.querySelectorAll(selector)].some(element => !isHidden(element)))
    || VERIFICATION_TITLE.test(document.title.trim())) {
    throw new ExtractionError('CAPTCHA_REQUIRED', '牛客要求完成验证码，请先在浏览器人工处理后重试');
  }
  const embedded = embeddedNowcoderPost(document, url);
  const primary = firstWithin(document, CONTENT_SELECTORS, true);
  const content = primary ? withGallery(document, primary) : embedded?.content ?? scoredFallback(document);
  const title =
    elementText(firstWithin(document, TITLE_SELECTORS, true)) ||
    embedded?.title ||
    elementText(document.querySelector('title'));

  const explicitLoginPage = /^(?:登[录陆]|Login|Sign\s*in)(?:\s*[-_|｜]\s*牛客(?:网)?)?$/iu.test(document.title.trim());
  if (hasVisibleLoginBlock(document) || (explicitLoginPage && (!content || visibleText(content).length < 40))) {
    throw new ExtractionError('AUTH_REQUIRED', '牛客网当前显示可见的登录访问阻挡；请在正常页面恢复访问后重试');
  }

  // Genuine feed bodies can be a single short question. Keep the length gate for generic fallbacks.
  const preciseText = primary ? visibleText(primary).trim() : '';
  const preciseShortBody = primary?.matches('.feed-content-text, .nc-slate-editor-content, .post-topic-des, .nc-post-content, .js-post-content')
    && preciseText.length >= 2 && !/^(?:正在加载|加载中|loading)[\s.。…]*$/iu.test(preciseText);
  if (!content || !title || (!preciseShortBody && visibleText(content).length < 40)) {
    throw new ExtractionError(
      'UNSUPPORTED_LAYOUT',
      '请在牛客网打开一篇面经或讨论的详情页后重试',
    );
  }

  const time = firstWithin(document, TIME_SELECTORS);
  const author = elementText(firstWithin(document, AUTHOR_SELECTORS)) || embedded?.author || '';
  const publishedAt = nowcoderPublishedAt(
    elementText(time),
    time?.getAttribute('datetime') ?? null,
    now(),
  ) ?? embedded?.createdAt;
  const contentAccess = contentAccessOf(document, content, primary);
  const canonicalUrl = canonicalizeUrl(url).href;
  const feed = /^https:\/\/www\.nowcoder\.com\/feed\/main\/detail\/[a-z0-9]+$/iu.test(canonicalUrl);
  const norm = (value: string) => value.replace(/[\s\u200b-\u200d\ufeff]+/gu, '').normalize('NFKC');
  const noTitle = feed && !embedded?.title && hasUntitledFeedEvidence(document, canonicalUrl, primary, node => !isHidden(node), norm);
  const titleMetadata = noTitle ? { nowcoderTitleKind: 'absent', nowcoderTitleProof: 'matched-feed-state-v1' }
    : feed && !(() => { const heading=firstWithin(document,TITLE_SELECTORS,true); return heading && visibleText(heading); })() ? { nowcoderTitleKind: 'unknown' } : {};
  // An embedded title used for legacy display is not proof of a rendered
  // independent heading. A feed without that heading stays review-blocked
  // unless the stronger matched empty-title contract applies.
  return buildDocument({
    source: 'nowcoder',
    kind: 'post',
    title,
    content,
    url,
    now,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(contentAccess !== 'full' ? { truncated: true } : {}),
    sourceMetadata: { contentAccess, ...titleMetadata },
  });
}
