import type { NowcoderConversationSnapshot, NowcoderOperationAction, NowcoderOperationDiagnostics, NowcoderOperationResult, NowcoderPageStage } from '@data-collector/shared';

/** Serialized by chrome.scripting: all runtime helpers must remain inside this function. */
export async function runNowcoderOperationPage(input: NowcoderOperationAction | string, executionId?: string, deadlineAt = Date.now() + 60_000): Promise<NowcoderOperationResult> {
  // The worker validates before serialization. JSON text preserves nullable fields
  // that the browser can omit from nested scripting object arguments.
  const action: NowcoderOperationAction = typeof input === 'string' ? JSON.parse(input) : input;
  const diagnostics: NowcoderOperationDiagnostics = { pageStartedAt: new Date().toISOString() };
  let clicked = false;
  let deadlineExceeded = false;
  let pageStage: NowcoderPageStage = 'read_context';
  const checkpoint = (stage: NowcoderPageStage) => {
    pageStage = stage;
    // chrome.scripting uses our extension's isolated world. The site cannot read
    // this slot; a subsequent isolated read can recover it if execution rejects.
    if (executionId) (globalThis as unknown as Record<string, unknown>).__dataCollectorNowcoderProgress = {
      executionId, actionKind: action.kind, url: action.url, pageStage, diagnostics: { ...diagnostics },
    };
  };
  const assertDeadline = () => {
    if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt) {
      deadlineExceeded = true;
      throw new Error('本次页面操作已到截止点，禁止继续点击发送');
    }
  };
  const pause = async (ms: number) => {
    assertDeadline();
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, Math.max(0, deadlineAt - Date.now()))));
    assertDeadline();
  };
  const receiptChange = (ms: number) => new Promise<void>(resolve => {
    // DOM updates can be delivered while a hidden tab's chained timers are
    // throttled. Keep a bounded fallback for changes without a DOM mutation.
    const observer = new MutationObserver(() => finish());
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['href', 'class', 'style', 'hidden', 'aria-hidden'] });
    timer = setTimeout(finish, ms);
  });
  const normalized = (value: string) => value.replace(/[\s\u200b-\u200d\ufeff]+/gu, '').normalize('NFKC');
  const text = (node: Element | null) => ((node as HTMLElement | null)?.innerText ?? node?.textContent ?? '').trim();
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
  const attention = (code: string, message: string): Extract<NowcoderOperationResult, { kind: 'attention' }> => {
    checkpoint(pageStage);
    return { kind: 'attention', code, message, submission: clicked ? 'uncertain' : 'not_attempted', diagnostics };
  };
  const visible = (node: Element) => {
    if (node.closest('[hidden],[aria-hidden="true"],.tw-hidden')) return false;
    for (let parent: Element | null = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const canonical = (value: string) => { const u = new URL(value, location.href); return `${u.origin}${u.pathname.replace(/\/$/u, '')}`; };
  const challenge = () => {
    if (diagnostics.verificationObservedAt || [...document.querySelectorAll('.captcha-modal,.nc-captcha-modal,.captcha-container,#captcha,.geetest_panel,.geetest_widget,.yidun_panel,.verify-dialog')].some(visible)
      || /^(安全验证|人机验证|访问验证|Access Verification|Security Verification)/iu.test(document.title)) {
      diagnostics.verificationObservedAt ??= new Date().toISOString();
      return attention('VERIFICATION_REQUIRED', '牛客要求验证，请在保留的页面完成验证');
    }
    if ([...document.querySelectorAll('.login-modal,.nc-login-modal,[class*="login-container"],form[action*="login"]')].some(visible)) return attention('LOGIN_REQUIRED', '牛客登录已失效，请在保留的页面登录');
    const accountRestriction = /(?:您的|你的|当前)账号(?:已被|被|已|因.{0,30})?(?:禁言|封禁|限制发言|禁止发言|禁止发帖|禁止评论)/u;
    if (accountRestriction.test(document.title)
      || [...document.querySelectorAll('[role="alert"],[role="alertdialog"],.el-message,.ant-message-notice,.nc-toast')].some(node => visible(node) && accountRestriction.test(node.textContent ?? ''))) {
      return attention('ACCOUNT_RESTRICTED', '牛客明确提示当前账号被限制发言，暂停发布');
    }
    if (/^(403|429|Forbidden|Access Denied|请求过于频繁|访问被拒绝)/iu.test(document.title)) return attention('ACCESS_RESTRICTED', '牛客限制了当前访问，操作已停止');
    return undefined;
  };
  const images = (root: Element | null, limit: number) => [...new Set([...root?.querySelectorAll<HTMLImageElement>('img') ?? []]
    .map(img => [img.currentSrc, img.src, img.getAttribute('data-src'), img.getAttribute('data-original')].find(src => src && /^https:\/\//u.test(src)))
    .filter((src): src is string => Boolean(src)))].slice(0, limit);
  const permalink = (node: Element) => [...node.querySelectorAll<HTMLAnchorElement>('a[href*="/discuss/comment/"]')]
    .find(a => a.closest('.subcomment-box,.comment-box') === node && /^https:\/\/www\.nowcoder\.com\/discuss\/comment\/\d+$/u.test(canonical(a.getAttribute('href')!)));
  const readComments = (): NowcoderConversationSnapshot['comments'] => {
    const output: NowcoderConversationSnapshot['comments'] = [];
    const postAuthor = document.querySelector<HTMLAnchorElement>('.user-nickname a[href*="/users/"]')?.getAttribute('href');
    for (const node of document.querySelectorAll('.comment-box,.subcomment-box')) {
      if (!visible(node)) continue;
      const link = permalink(node); if (!link) continue;
      const own = (selector: string) => [...node.querySelectorAll(selector)].filter(item => item.closest('.subcomment-box,.comment-box') === node);
      const body = own('.comment-content-box')[0];
      if (!body) continue;
      const content = body.querySelector('.vue-ellipsis-js-content') ?? body;
      const parent = node.parentElement?.closest('.comment-box');
      const parentLink = parent ? permalink(parent) : undefined;
      const likeLabel = text(own('.comment-action-item')[0] ?? null).replace(/\s+/gu, '');
      const likeMatch = likeLabel.match(/^(?:点赞)?(\d+)(?:赞)?$/u);
      const authorScope = node.classList.contains('subcomment-box')
        ? node.parentElement?.querySelector(':scope > .sub-content-user-info')
        : node.querySelector('.content-user-info');
      const authorLink = authorScope?.querySelector<HTMLAnchorElement>('a[href*="/users/"]')?.getAttribute('href');
      output.push({ url: canonical(link.getAttribute('href')!), parentUrl: parentLink ? canonical(parentLink.getAttribute('href')!) : null,
        text: text(content).slice(0, 5000), images: images(content, 12),
        isAuthor: Boolean(postAuthor && authorLink ? canonical(authorLink) === canonical(postAuthor)
          : own('.author-tag,.is-author').some(item => /楼主/u.test(text(item)))),
        likes: likeMatch ? Number(likeMatch[1]) : null });
    }
    return output;
  };
  const fingerprint = (comments: NowcoderConversationSnapshot['comments']) => JSON.stringify(comments.map(c => [c.url, c.parentUrl, normalized(c.text), c.images, c.isAuthor]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  // Wait for semantic fingerprints, excluding likes/counters inside action controls.
  const settle = async (probe: () => string, minimumMs: number, maximumMs: number, changedFrom?: string, ready: () => boolean = () => true): Promise<boolean> => {
    const start = Date.now(); let previous = probe(), stableAt = start;
    while (Date.now() - start < maximumMs) {
      const blocked = challenge(); if (blocked) return false;
      await pause(100);
      const current = probe(); if (current !== previous) { stableAt = Date.now(); previous = current; }
      if (Date.now() - start >= minimumMs && Date.now() - stableAt >= 400 && (changedFrom === undefined || current !== changedFrom) && ready()) return true;
    }
    return false;
  };
  try {
    checkpoint('read_context');
    if (canonical(location.href) !== action.url) return attention('SOURCE_MISMATCH', '当前页不是指定原帖，未进行操作');
    let blocked = challenge(); if (blocked) return blocked;
    assertDeadline();
    if (action.kind === 'publish' && action.expected.post.titleKind === 'absent') return attention('POST_REVIEW_REQUIRED','无独立标题动态仅开放只读审阅，未点击发送');
    const bodySelector = '.feed-content-text,.nc-slate-editor-content,.post-topic-des,.nc-post-content';
    const titleSelector = 'h1,.post-title,.discuss-title';
    const fields = () => {
      const body = document.querySelector(bodySelector), heading = document.querySelector(titleSelector);
      const title = heading && visible(heading) ? text(heading) : '';
      const absent = !title && hasUntitledFeedEvidence(document, action.url, body, visible, normalized);
      return {body, title, absent};
    };
    let { body, title, absent } = fields();
    for (let i = 0; i < 40; i++) {
      ({body,title,absent} = fields());
      if (body && text(body) && (title || absent) && document.querySelector('.comment-title')) break;
      blocked = challenge(); if (blocked) return blocked;
      await pause(250);
    }
    if (!body || !text(body)) return attention('POST_NOT_READY', '正文未完整加载，未进行操作');
    if (!title && !absent) return attention('POST_TITLE_UNCONFIRMED', '无法确认独立标题或无标题类型，未进行操作');
    if (text(body).length > 24_000 || title.length > 500) return attention('CONTEXT_LIMIT', '原帖超过有界读取范围，未截断冒充全文');
    const initialLoading = () => {
      const list = document.querySelector('.comment-list');
      return Boolean(list && [list, ...list.querySelectorAll('.loading,.is-loading,.el-loading-mask,[role="progressbar"],[aria-busy="true"]')]
        .some(node => visible(node) && (node.getAttribute('aria-busy') === 'true' || node.matches('.loading,.is-loading,.el-loading-mask,[role="progressbar"]'))));
    };
    const readTotal = () => {
      const match = text(document.querySelector('.comment-title')).match(/\d+/u);
      if (match) return Number(match[0]);
      // A missing counter is unknown. Only the thread's visible, explicit empty
      // state can establish zero; stale cards, pagination and loading cannot.
      const list = document.querySelector('.comment-list');
      if (!list || initialLoading() || list.querySelector('.comment-box,.subcomment-box') || document.querySelector('.el-pagination')) return null;
      return [...list.querySelectorAll('div,p,span')].some(node => node.childElementCount === 0 && visible(node) && text(node) === '暂无评论，快来抢首评~') ? 0 : null;
    };
    const readiness = () => { const f=fields(); return JSON.stringify([f.title,f.absent,text(f.body),text(document.querySelector('.comment-title')),readTotal(),fingerprint(readComments()),initialLoading()]); };
    const startedUntitled=absent;
    const contextReady = () => { const f=fields(); return !initialLoading() && Boolean(f.body && text(f.body) && (startedUntitled ? f.absent : f.title || f.absent)); };
    const initialTotal = readTotal();
    if (!await settle(readiness, absent ? 2000 : initialTotal === null ? 2000 : initialTotal === 0 ? 1000 : 500, 5000, undefined, contextReady)) {
      blocked = challenge(); if (blocked) return blocked;
      return attention('CONTEXT_NOT_STABLE', '原帖或评论仍在变化，未读取稳定语境，请稍后重试');
    }
    ({body,title,absent}=fields());
    if (!body || !text(body)) return attention('POST_NOT_READY', '正文仍未就绪');
    if (!title && !absent) return attention('POST_TITLE_UNCONFIRMED', '无法确认独立标题或无标题类型，未进行操作');
    if (text(body).length > 24_000 || title.length > 500) return attention('CONTEXT_LIMIT', '原帖超过有界读取范围，未截断冒充全文');
    let total = readTotal();
    const gallery = document.querySelector('.feed-img,.feed-content-imgs');
    const galleryHasSlots = Boolean(gallery?.querySelector('.el-image,img'));
    if (gallery && galleryHasSlots && !images(gallery, 30).length) {
      gallery.scrollIntoView?.({ block: 'center' });
      const deadline = Date.now() + 2000;
      while (!images(gallery, 30).length && Date.now() < deadline) { blocked = challenge(); if (blocked) return blocked; await pause(100); }
    }
    const post: NowcoderConversationSnapshot['post'] = { title: absent ? '无独立标题的动态' : title.slice(0, 500), ...(absent ? {titleKind:'absent' as const,titleProof:'matched-feed-state-v1' as const}:{}), body: text(body).slice(0, 24_000), images: [...new Set([...images(body, 30), ...images(document.querySelector('.feed-img,.feed-content-imgs'), 30)])].slice(0, 30) };
    const comments = new Map<string, NowcoderConversationSnapshot['comments'][number]>();
    const maxPages = action.kind === 'context' ? action.maxPages : action.expected.coverage.pagesRead;
    let pagesRead = 0, hasMore = false, textIncomplete = false;
    const limitations: string[] = [];
    if (gallery && galleryHasSlots && !images(gallery, 30).length) limitations.push('原帖配图尚未加载；需单独查看，不能据此判断没有配图');
    for (let page = 0; page < maxPages; page++) {
      if (page === 0 && (total ?? 0) > 0) {
        for (let i = 0; i < 20 && readComments().length === 0; i++) { blocked = challenge(); if (blocked) return blocked; await pause(250); }
      }
      const childScopes = new Set<Element>();
      const loading = (scope: Element) => [scope, ...scope.querySelectorAll('[aria-busy="true"],.loading,.is-loading,.el-loading-mask,[role="progressbar"],.subcomment-more')]
        .some(node => visible(node) && (node.getAttribute('aria-busy') === 'true' || node.matches('.loading,.is-loading,.el-loading-mask,[role="progressbar"]')
          || (node.matches('.subcomment-more') && /^(?:正在加载|加载中|loading)[\s.。…]*$/iu.test(text(node)))));
      const expanded = new Set<Element>();
      for (let i = 0; i < 6; i++) {
        const more = [...document.querySelectorAll<HTMLElement>('.subcomment-more')].find(node => visible(node) && !/收起/u.test(text(node)) && !expanded.has(node));
        if (!more) break;
        const owner = more.closest('.comment-box'), scope = owner ?? more.parentElement ?? document.body;
        childScopes.add(scope);
        const ownerLink = owner ? permalink(owner) : undefined;
        const ownerUrl = ownerLink ? canonical(ownerLink.getAttribute('href')!) : undefined;
        const beforeUrls = new Set(readComments().map(comment => comment.url));
        const controls = () => [...scope.querySelectorAll('.subcomment-more')].filter(visible);
        const priorControls = new Set(controls());
        const expansion = () => JSON.stringify([fingerprint(readComments()), readTotal(), controls().map(node => [text(node), node.getAttribute('aria-expanded'), node.getAttribute('aria-busy')]), loading(scope)]);
        const ready = () => !loading(scope) && (readComments().some(comment => !beforeUrls.has(comment.url) && (!ownerUrl || comment.parentUrl === ownerUrl))
          || controls().some(node => (node === more || !priorControls.has(node)) && node.getAttribute('aria-busy') === 'false' && (node.getAttribute('aria-expanded') === 'true' || /收起/u.test(text(node)))));
        const before = expansion(); expanded.add(more); more.click();
        if (!await settle(expansion, 400, 3000, before, ready)) { blocked = challenge(); if (blocked) return blocked; textIncomplete = true; limitations.push('子回复展开仍在加载或未观察到真实内容/明确完成状态'); }
      }
      const ellipses = [...document.querySelectorAll<HTMLElement>('.comment-box .vue-ellipsis-js-suffix,.subcomment-box .vue-ellipsis-js-suffix')].filter(visible);
      for (const suffix of ellipses.slice(0, 20)) {
        if (!/展开/u.test(text(suffix))) continue;
        const control = suffix.querySelector<HTMLElement>('span'); const before = fingerprint(readComments()); control?.click();
        if (control && !await settle(() => fingerprint(readComments()), 400, 2000, before)) { blocked = challenge(); if (blocked) return blocked; textIncomplete = true; }
      }
      if (ellipses.some(node => visible(node) && /展开/u.test(text(node)))) textIncomplete = true;
      // Expansion can replace its control and update the total after the first render.
      // Stabilize live comments + current total together, never reuse the pre-expansion count.
      const pageReady = () => [...childScopes].every(scope => !loading(scope));
      if (!await settle(() => JSON.stringify([fingerprint(readComments()), readTotal(), pageReady()]), 400, 3000, undefined, pageReady)) {
        blocked = challenge(); if (blocked) return blocked;
        textIncomplete = true; limitations.push('评论或总数在展开后尚未稳定');
      }
      total = readTotal();
      for (const comment of readComments()) {
        if (comment.text.length >= 5000) textIncomplete = true;
        if (comments.size < 200) comments.set(comment.url, comment);
      }
      pagesRead++;
      const next = document.querySelector<HTMLButtonElement>('.el-pagination .btn-next');
      const nextEnabled = Boolean(next && !next.disabled && next.getAttribute('aria-disabled') !== 'true' && !next.classList.contains('disabled'));
      const moreChildren = [...document.querySelectorAll('.subcomment-more')].some(node => visible(node) && !/收起/u.test(text(node)));
      hasMore = nextEnabled || moreChildren || !pageReady() || (total !== null && comments.size < total);
      if (!nextEnabled || page + 1 >= maxPages || comments.size >= 200) break;
      const before = fingerprint(readComments()); next!.click();
      let changed = false;
      for (let i = 0; i < 20; i++) { await pause(200); blocked = challenge(); if (blocked) return blocked; if (fingerprint(readComments()) !== before) { changed = true; break; } }
      if (!changed || !await settle(() => fingerprint(readComments()), 400, 2000)) { blocked = challenge(); if (blocked) return blocked; limitations.push('下一页未完成加载'); textIncomplete = true; break; }
    }
    if (post.images.length) limitations.push('图片仅返回引用，需单独查看后才能判断图片内容');
    if (textIncomplete) limitations.push('部分长评论仍未展开或达到文本截断上限');
    if (hasMore) limitations.push('达到有界读取范围，仍有未读评论或子回复');
    if (total === null) limitations.push('页面未提供可确认的评论总数');
    const snapshot: NowcoderConversationSnapshot = { sourceUrl: action.url, readAt: new Date().toISOString(), post, comments: [...comments.values()],
      coverage: { total, observed: comments.size, pagesRead, hasMore, complete: !hasMore && !textIncomplete && total !== null && comments.size === total, limitations } };
    if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 1_400_000) return attention('CONTEXT_LIMIT', '评论上下文超过私有载荷上限，请缩小读取范围');
    blocked = challenge(); if (blocked) return blocked;
    if (canonical(location.href) !== action.url) return attention('SOURCE_MISMATCH', '页面已离开指定原帖，未继续操作');
    // Do not allow a late title or changed body/identity to turn a read-only
    // titleless capture into an apparently valid review of another source.
    if (absent) {
      const last=fields();
      if (!last.absent || normalized(text(last.body))!==normalized(post.body)) return attention('POST_TITLE_UNCONFIRMED','无标题证据或正文已变化，未进行操作');
    }
    if (action.kind === 'context') return { kind: 'context', snapshot, diagnostics };
    if (absent || action.expected.post.titleKind === 'absent') return attention('POST_REVIEW_REQUIRED','无独立标题动态仅开放只读审阅，未点击发送');
    checkpoint('compare_context');
    if (normalized(post.title) !== normalized(action.expected.post.title) || normalized(post.body) !== normalized(action.expected.post.body)
      || JSON.stringify(post.images) !== JSON.stringify(action.expected.post.images)
      || fingerprint(snapshot.comments) !== fingerprint(action.expected.comments) || total !== action.expected.coverage.total) {
      const fields: Array<'title' | 'body' | 'images' | 'comments' | 'total'> = [];
      if (normalized(post.title) !== normalized(action.expected.post.title)) fields.push('title');
      if (normalized(post.body) !== normalized(action.expected.post.body)) fields.push('body');
      if (JSON.stringify(post.images) !== JSON.stringify(action.expected.post.images)) fields.push('images');
      if (fingerprint(snapshot.comments) !== fingerprint(action.expected.comments)) fields.push('comments');
      if (total !== action.expected.coverage.total) fields.push('total');
      const oldComments = new Map(action.expected.comments.map(c => [c.url, c])), newComments = new Map(snapshot.comments.map(c => [c.url, c]));
      const added = [...newComments.keys()].filter(url => !oldComments.has(url)), removed = [...oldComments.keys()].filter(url => !newComments.has(url));
      const changed = [...newComments.keys()].filter(url => oldComments.has(url) && fingerprint([oldComments.get(url)!]) !== fingerprint([newComments.get(url)!]));
      return { kind: 'attention', code: 'CONTEXT_CHANGED', message: '原帖或评论已有变化，请重新读取和审阅草稿', submission: 'not_attempted', diagnostics,
        contextChanges: { fields, comments: { added: added.slice(0, 30), removed: removed.slice(0, 30), changed: changed.slice(0, 30), truncated: [added, removed, changed].some(a => a.length > 30) }, total: { before: action.expected.coverage.total, after: total } } };
    }
    if (snapshot.comments.some(comment => normalized(comment.text) === normalized(action.text))) return attention('DUPLICATE_TEXT', '已有相同评论，未再次发送');
    assertDeadline();
    checkpoint('find_composer');
    const editor = document.querySelector<HTMLElement>('#nc-e-textarea-1[contenteditable="true"]');
    if (!editor || !visible(editor)) return attention('COMPOSER_UNAVAILABLE', '未找到可用的主评论编辑器，请确认登录状态');
    if (text(editor)) return attention('EXISTING_DRAFT', '编辑器已有内容，未覆盖或发送');
    let scope: Element | null = editor.parentElement, button: HTMLElement | undefined;
    for (let i = 0; i < 6 && scope && scope !== document.body; i++, scope = scope.parentElement) {
      const candidates = [...scope.querySelectorAll<HTMLElement>('button,[role="button"],.nc-button')].filter(node => text(node) === '评论' && visible(node));
      if (candidates.length === 1) { button = candidates[0]; break; }
      if (candidates.length > 1) break;
    }
    if (!button || !scope) return attention('COMPOSER_UNAVAILABLE', '无法唯一确认主评论提交按钮');
    if ([...scope.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].some(input => input.checked && /同时转发/u.test(text(input.closest('label') ?? input.parentElement)))) return attention('FORWARDING_ENABLED', '同时转发已开启，未发送');
    checkpoint('write_editor');
    editor.focus();
    // Slate handles beforeinput by cancelling the browser edit and updating its own model.
    // execCommand alone can change its zero-width DOM leaf while leaving that model empty.
    const selection = window.getSelection(), range = document.createRange();
    const leaf = editor.querySelector('[data-slate-zero-width]') ?? editor.querySelector('[data-slate-leaf]');
    const point = leaf?.firstChild;
    if (point?.nodeType === Node.TEXT_NODE) range.setStart(point, point.textContent?.length ?? 0);
    else range.selectNodeContents(editor);
    range.collapse(false);
    selection?.removeAllRanges(); selection?.addRange(range);
    const targetRanges = typeof StaticRange === 'function' ? [new StaticRange(range)] : [];
    const beforeInput = new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, inputType: 'insertText', data: action.text, targetRanges });
    const browserEdit = editor.dispatchEvent(beforeInput);
    if (browserEdit && !document.execCommand('insertText', false, action.text)) return attention('COMPOSER_REJECTED', '编辑器未接受文本输入，未点击发送');
    const ready = () => normalized(text(editor)) === normalized(action.text) && button!.getAttribute('aria-disabled') !== 'true'
      && !(button as HTMLButtonElement).disabled && !button!.classList.contains('disabled') && !button!.classList.contains('is-disabled');
    const deadline = Date.now() + 3000;
    while (!ready() && Date.now() < deadline) await pause(100);
    diagnostics.beforeSubmitAt = new Date().toISOString();
    checkpoint('before_submit');
    blocked = challenge(); if (blocked) return blocked;
    if (!ready()) return attention('COMPOSER_REJECTED', '编辑器未接受草稿，未点击发送');
    if (canonical(location.href) !== action.url) return attention('SOURCE_MISMATCH', '输入期间页面离开原帖，未点击发送');
    if (!editor.isConnected || !button.isConnected) return attention('COMPOSER_UNAVAILABLE', '输入期间编辑器已被替换，未点击发送');
    if ([...scope.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].some(input => input.checked && /同时转发/u.test(text(input.closest('label') ?? input.parentElement)))) return attention('FORWARDING_ENABLED', '输入期间同时转发被开启，未点击发送');
    const before = new Set(snapshot.comments.map(comment => comment.url));
    // No await between this fence and the only click. A script that resumes
    // after its worker has stopped waiting cannot publish late.
    assertDeadline();
    clicked = true; diagnostics.submitClickedAt = new Date().toISOString(); checkpoint('click_submit'); button.click();
    checkpoint('wait_receipt');
    const receiptDeadlineAt = Math.min(deadlineAt, Date.now() + 12_000);
    for (;;) {
      if (canonical(location.href) !== action.url) return attention('SOURCE_MISMATCH', '点击后页面离开原帖，发送结果待核验');
      blocked = challenge(); if (blocked) return blocked;
      const observed = readComments().find(comment => !before.has(comment.url) && normalized(comment.text) === normalized(action.text));
      if (observed) {
        const observedAt = new Date().toISOString(); diagnostics.receiptObservedAt = observedAt; checkpoint('wait_receipt');
        return { kind: 'published', receipt: { sourceUrl: action.url, url: observed.url, text: action.text, observedAt }, diagnostics };
      }
      if (Date.now() >= receiptDeadlineAt) break;
      await receiptChange(Math.min(200, receiptDeadlineAt - Date.now()));
    }
    return attention('RECEIPT_NOT_OBSERVED', '已点击一次，但未观察到新评论链接；请核验，禁止自动重发');
  } catch (error) {
    const blocked = challenge(); if (blocked) return blocked;
    const field = (key: string, fallback: string, max: number) => {
      try { const value = error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined; return (typeof value === 'string' && value ? value : fallback).slice(0, max); }
      catch { return fallback; }
    };
    return { ...attention(deadlineExceeded ? 'OPERATION_DEADLINE_EXCEEDED' : 'PAGE_OPERATION_FAILED', clicked ? '发送结果不确定，请核验，禁止自动重发' : deadlineExceeded ? '页面操作已到截止点，未点击发送' : '页面操作失败，未点击发送'),
      failure: { stage: 'page_operation', pageStage, occurredAt: new Date().toISOString(), ...(executionId ? { executionId } : {}),
        clickState: clicked ? 'invoked' : 'not_attempted',
        error: { name: field('name', 'Error', 120), message: field('message', typeof error === 'string' ? error.slice(0, 1000) || 'Unknown failure' : 'Unknown failure', 1000),
          ...(field('stack', '', 4000) ? { stack: field('stack', '', 4000) } : {}) } } };
  }
}

/** Also serialized by chrome.scripting, in the same extension isolated world. */
export function readNowcoderOperationProgress(executionId: string): unknown {
  const progress = (globalThis as unknown as Record<string, unknown>).__dataCollectorNowcoderProgress;
  return progress && typeof progress === 'object' && (progress as { executionId?: string }).executionId === executionId ? progress : undefined;
}
