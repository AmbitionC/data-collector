import { access, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, {
  type Browser,
  type Page,
  type Target,
  type WebWorker,
} from 'puppeteer-core';
import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { startBridge, type BridgeHandle } from '../../packages/bridge/src/index.js';
import { TRUSTED_EXTENSION_ID } from '../../packages/shared/src/index.js';
import { APP_VERSION, NOWCODER_ARTICLE_CAPABILITY, stableContentId, type CollectedDocument } from '@data-collector/shared';
import { MarkdownLibrary, listLibrary } from '../../packages/bridge/src/library/index.js';
import { organize } from '../../packages/bridge/src/organize/index.js';
import { NowcoderOperationsStore } from '../../packages/bridge/src/operations/store.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const WORKSPACE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTENSION_PATH = join(WORKSPACE, 'packages', 'extension', 'dist');
const TARGET_URL = 'https://mp.weixin.qq.com/s/uW5gUigjslVY24YmCYhg0g';
const LIST_URL = 'https://wx.zsxq.com/group/48844584441158';
const TOPICS_API = 'https://api.zsxq.com/v2/groups/48844584441158/topics';
let browser: Browser | undefined;
let bridge: BridgeHandle | undefined;
let bridgePort: number | undefined;
const temporaryDirectories = createTemporaryDirectoryTracker();

afterEach(async () => {
  const activeBrowser = browser;
  const activeBridge = bridge;
  browser = undefined;
  bridge = undefined;
  bridgePort = undefined;
  const closeResults = await Promise.allSettled([
    Promise.resolve().then(() => activeBrowser?.close()),
    Promise.resolve().then(() => activeBridge?.close()),
  ]);
  const cleanupResults = await Promise.allSettled([temporaryDirectories.cleanup()]);
  const failures = [...closeResults, ...cleanupResults]
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, 'E2E 资源清理失败');
});

async function sidePanelFor(targetPage: Page): Promise<{ page: Page; worker: WebWorker }> {
  const workerTarget = await browser!.waitForTarget(
    target => target.type() === 'service_worker' && target.url().endsWith('background.js'),
    { timeout: 20_000 },
  );
  const worker = await workerTarget.worker();
  if (!worker) throw new Error('扩展 Service Worker 未启动');
  const extensionId = new URL(workerTarget.url()).host;
  expect(extensionId).toBe(TRUSTED_EXTENSION_ID);
  const sidePanel = await browser!.newPage();
  await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel/index.html`, {
    waitUntil: 'domcontentloaded',
  });
  await targetPage.bringToFront();
  return { page: sidePanel, worker };
}

/** 热帖截图需要真实前台绘制；完成后还原来源页供后续采集识别。 */
async function screenshotHotPanel(page: Page, sourcePage: Page, path: string): Promise<void> {
  try {
    await page.bringToFront();
    // 后台扩展页重绘后可能没有可截图的 compositor frame；等实际前台绘制，不加超时或重试。
    await page.evaluate(() => new Promise<void>(resolveFrame => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
    }));
    expect(await page.evaluate(() => document.visibilityState)).toBe('visible');
    const png = Buffer.from(await page.screenshot({ path, fullPage: true }));
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.readUInt32BE(16)).toBe(390);
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(1100);
  } finally {
    await sourcePage.bringToFront();
  }
}

async function waitForVisiblePanel(page: Page, selector: string, timeout: number): Promise<void> {
  const session = await page.createCDPSession();
  const deadline = Date.now() + timeout;
  try {
    while (Date.now() < deadline) {
      const { root } = await session.send('DOM.getDocument');
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      const { attributes } = await session.send('DOM.getAttributes', { nodeId });
      if (!attributes.includes('hidden')) return;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    }
  } finally {
    await session.detach();
  }
  throw new Error(`等待侧栏状态超时：${selector}`);
}

async function elementText(page: Page, selector: string): Promise<string> {
  const session = await page.createCDPSession();
  try {
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { outerHTML } = await session.send('DOM.getOuterHTML', { nodeId });
    return outerHTML
      .replace(/^<[^>]+>|<\/[^>]+>$/g, '')
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .trim();
  } finally {
    await session.detach();
  }
}

async function captureCurrentFromSidePanel(
  page: Page,
  overrides: { userCategory: string },
): Promise<void> {
  const session = await page.createCDPSession();
  try {
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
      expression: `(() => {
        const category = document.querySelector('#category');
        const capture = document.querySelector('#capture-button');
        // 分类是下拉（跟随同步去向的分类体系），不是自由输入框。
        // 「标签」输入框已经拿掉：内容都没看过，凭空填标签没有意义。
        if (!(category instanceof HTMLSelectElement) ||
            !(capture instanceof HTMLButtonElement)) {
          throw new Error('Side Panel capture controls are missing');
        }
        if (document.querySelector('#tags')) {
          throw new Error('采集屏不该再有标签输入框');
        }
        const wanted = ${JSON.stringify(overrides.userCategory)};
        if (![...category.options].some(option => option.value === wanted)) {
          throw new Error('分类下拉里没有 ' + wanted + '：' +
            [...category.options].map(option => option.value).join('/'));
        }
        category.value = wanted;
        capture.click();
        return true;
      })()`,
      returnByValue: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    if (result.value !== true) throw new Error('Side Panel capture click failed');
  } finally {
    await session.detach();
  }
}

/** 发现 Playwright 预装的 Chromium（容器/CI 常见），避免依赖显式环境变量。 */
function playwrightChromiumCandidates(): string[] {
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!base) return [];
  try {
    return readdirSync(base)
      .filter(name => name.startsWith('chromium-') && !name.includes('headless_shell'))
      .map(name => join(base, name, 'chrome-linux', 'chrome'));
  } catch {
    return [];
  }
}

async function preferredChrome(): Promise<string | undefined> {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    ...playwrightChromiumCandidates(),
    // Chrome 通过受支持的 Extensions CDP 域加载临时扩展；本机 Edge Beta 的
    // 截图通路可能挂起，不能仅因它仍接受 --load-extension 就优先选择它。
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function serveArticleFixture(
  page: Page,
  fixture: string,
  url: string = TARGET_URL,
  /** 额外的接口桩（必须和导航桩同在一个 handler 里，否则两个 handler 会抢同一个请求）。 */
  routes: { match: string; json: unknown }[] = [],
): Promise<void> {
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.isNavigationRequest() && request.url().startsWith(url)) {
      void request.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: fixture });
      return;
    }
    const route = routes.find(candidate => request.url().startsWith(candidate.match));
    if (route) {
      void request.respond({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        // ZSXQ 页面从 wx.zsxq.com 请求 api.zsxq.com；夹具响应也要保留
        // 真实的跨域边界，否则浏览器会在主世界钩子观测前拒绝该响应。
        headers: {
          'access-control-allow-origin': 'https://wx.zsxq.com',
          'access-control-allow-credentials': 'true',
        },
        body: JSON.stringify(route.json),
      });
      return;
    }
    void request.continue();
  });
}

/** 在页面主世界里求值（puppeteer 的 evaluate 跑在隔离世界，看不到页面自己的补丁）。 */
async function evaluateInMainWorld(page: Page, expression: string): Promise<void> {
  const session = await page.createCDPSession();
  try {
    const { exceptionDetails } = await session.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
  } finally {
    await session.detach();
  }
}

/** 轮询扩展页里的一段表达式，直到它返回期望值（Bridge 重启期间会话会短暂失效，逐轮重建）。 */
async function waitForValue(
  page: Page,
  expression: string,
  matches: (value: string) => boolean,
  timeout: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let seen = '';
  while (Date.now() < deadline) {
    const session = await page.createCDPSession();
    try {
      const { result } = await session.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      seen = String(result.value ?? '');
      if (matches(seen)) return;
    } catch {
      // 会话瞬时失效不算失败，下一轮重试。
    } finally {
      await session.detach().catch(() => undefined);
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
  }
  throw new Error(`等待${label}超时，当前为「${seen}」`);
}

async function clickSidePanel(page: Page, selector: string): Promise<void> {
  const session = await page.createCDPSession();
  try {
    const { exceptionDetails } = await session.send('Runtime.evaluate', {
      expression: `(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        if (!(button instanceof HTMLButtonElement)) throw new Error('找不到按钮 ${selector}');
        button.click();
      })()`,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
  } finally {
    await session.detach();
  }
}

/** 起本机 Bridge + 装好扩展的浏览器（两个用例共用同一套真实链路）。 */
async function startStack(commentOwner?: string): Promise<{ libraryRoot: string }> {
  const libraryRoot = await temporaryDirectories.create('data-collector-e2e-');
  const configDir = join(libraryRoot, '.config');
  await mkdir(configDir, { recursive: true });
  if (commentOwner) {
    const routeDir = join(configDir, 'nowcoder-autopilot');
    await mkdir(routeDir, { recursive: true });
    await writeFile(join(routeDir, 'comments.route.json'), JSON.stringify({ browser: 'edge', accountId: commentOwner, since: '2026-01-01T00:00:00.000Z' }));
  }
  // E2E 必须与开发机上恰好存在的内置仓库解耦，否则分类会被本机 life-teachers 配置改写。
  await writeFile(
    join(configDir, 'sinks.json'),
    JSON.stringify({ sinks: { markdown: { type: 'markdown' } }, routes: {} }),
    'utf8',
  );
  bridge = await startBridge({
    // 不能占用用户常驻 Bridge 的 17321；测试使用系统分配的隔离端口。
    port: 0,
    libraryRoot,
    configDir,
    // The test loads dist in an isolated profile; the user's installed archive can be another build.
    // Report the exact fixture build so auto-reload never swaps the worker underneath the test.
    readArtifactBuildId: async () => (await readFile(join(EXTENSION_PATH, 'build-id.txt'), 'utf8')).trim(),
    fetch: async () => {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 1_200));
      return new Response(null, { status: 404 });
    },
  });
  bridgePort = Number(new URL(bridge.url).port);
  const isolatedExtensionPath = await temporaryDirectories.create('data-collector-e2e-extension-');
  await cp(EXTENSION_PATH, isolatedExtensionPath, { recursive: true });
  const backgroundPath = join(isolatedExtensionPath, 'background.js');
  const background = await readFile(backgroundPath, 'utf8');
  if (!background.includes('17321')) throw new Error('构建产物中找不到 Bridge 默认端口');
  await writeFile(backgroundPath, background.replaceAll('17321', String(bridgePort)), 'utf8');
  const executablePath = await preferredChrome();
  if (!executablePath) {
    throw new Error('未找到 Chrome；请设置 PUPPETEER_EXECUTABLE_PATH 后重试');
  }
  const usesExtensionCli = /Microsoft Edge|msedge(?:\.exe)?$/i.test(executablePath);
  browser = await puppeteer.launch({
    headless: true,
    executablePath,
    userDataDir: await temporaryDirectories.create('data-collector-e2e-profile-'),
    // 官方 Chrome 不再接受 --load-extension。显式等待 CDP 加载完成，
    // 避免在扩展注册前开始查找 service worker；Edge 仍使用兼容的 CLI 路径。
    enableExtensions: !usesExtensionCli,
    pipe: !usesExtensionCli,
    waitForInitialPage: usesExtensionCli,
    // 容器/CI 无用户命名空间沙箱，需显式关闭沙箱；本地测试仅加载受信任 fixture。
    args: [
      ...(commentOwner ? ['--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0'] : []),
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      ...(usesExtensionCli
        ? [
          `--disable-extensions-except=${isolatedExtensionPath}`,
          `--load-extension=${isolatedExtensionPath}`,
        ]
        : ['--enable-unsafe-extension-debugging']),
    ],
    // timeout 已经守住「启动卡死」；不要再挂 AbortSignal —— 它会在超时点直接杀掉
    // 浏览器进程，跑得久一点的用例会莫名其妙断在半路（Connection closed）。
    timeout: 20_000,
    protocolTimeout: 20_000,
  });
  if (!usesExtensionCli) {
    expect(await browser.installExtension(isolatedExtensionPath)).toBe(TRUSTED_EXTENSION_ID);
  }
  return { libraryRoot };
}

async function waitForText(
  page: Page,
  selector: string,
  expected: string,
  timeout: number,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let seen = '';
  while (Date.now() < deadline) {
    seen = await elementText(page, selector);
    if (seen === expected) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
  }
  throw new Error(`等待 ${selector} 变为「${expected}」超时，当前为「${seen}」`);
}

describe('built Chrome extension', () => {
  it('automatically restores a displaced collector on its next alarm after the other browser moves to articles', async () => {
    await startStack();
    const source = await browser!.newPage(); const { worker } = await sidePanelFor(source);
    const health = async () => await (await fetch(`${bridge!.url}/health`)).json();
    const waitFor = async (predicate: (h: any) => boolean) => {
      const end = Date.now() + 15_000;
      while (Date.now() < end) { const h = await health(); if (predicate(h)) return h; await new Promise(r => setTimeout(r, 100)); }
      throw new Error('Fixture runtime did not reach expected channel state');
    };
    await waitFor(h => h.extensionConnected && h.primaryBrowser === 'chrome');
    const token = await worker.evaluate(async () => String((await chrome.storage.local.get('bridgeToken')).bridgeToken));
    const sockets: WebSocket[] = [];
    const connect = async (channel: string) => {
      const socket = new WebSocket(`${bridge!.wsUrl}?token=${encodeURIComponent(token)}${channel === 'articles' ? '&channel=articles' : ''}`, { origin: `chrome-extension://${TRUSTED_EXTENSION_ID}` }); sockets.push(socket); await once(socket, 'open');
      socket.send(JSON.stringify({ protocolVersion: 1, type: 'extension.hello', requestId: `fixture-${channel}`, timestamp: new Date().toISOString(), payload: { version: APP_VERSION, browserFamily: 'edge', capabilities: channel === 'articles' ? [NOWCODER_ARTICLE_CAPABILITY] : [] } }));
      return socket;
    };
    try {
      const takeover = await connect('collector');
      await waitFor(h => h.extensionConnected && h.primaryBrowser === 'edge');
      await worker.evaluate(async () => {
        const end = Date.now() + 5000;
        while (Date.now() < end) { if ((await chrome.storage.local.get('bridgeStatus')).bridgeStatus === 'replaced') return; await new Promise(r => setTimeout(r, 50)); }
        throw new Error('Collector did not enter displaced state');
      });
      await connect('articles'); await waitFor(h => h.articleRuntime.connected);
      takeover.close(); await once(takeover, 'close'); await waitFor(h => h.collectorChannelOccupied === false);
      await worker.evaluate(async () => chrome.alarms.create('bridge-reconnect', { when: Date.now() + 250 }));
      const restored = await waitFor(h => h.extensionConnected && h.primaryBrowser === 'chrome');
      expect(restored.articleRuntime).toMatchObject({ connected: true, browserFamily: 'edge' });
      expect(await worker.evaluate(async () => chrome.storage.local.get(['bridgeStatus', 'collectorClaimOnly']))).toMatchObject({ bridgeStatus: 'connected', collectorClaimOnly: true });
    } finally { sockets.forEach(s => s.terminate()); }
  });
  it('publishes a compiled article through the articles role once and observes its full receipt', async () => {
    await startStack();
    const profileUrl = 'https://www.nowcoder.com/users/544222414', editorUrl = 'https://www.nowcoder.com/creation/write/article', postUrl = 'https://www.nowcoder.com/discuss/995551';
    const title = '字节 Agent 全栈一面｜备考题单（整理版）', body = '按不同记录整理的备考题单，非本人面试实录\n\n1. SSE断线后怎么恢复？\n\n先确认事件 ID，重连后从最后收到的事件继续，并防止重复处理。';
    const profileHtml = '<html><head><title>牛客网 - 找工作神器</title></head><body><a href="/profile/544222414/account">账号设置</a><div class="profile-card"><div class="tw-text-3xl"><span>测试创作者</span></div></div><div>发布(0)</div><div>暂无内容</div></body></html>';
    const source = await browser!.newPage(); await serveArticleFixture(source, profileHtml, profileUrl); await source.goto(profileUrl);
    const profiles: Page[] = [];
    for (let i = 0; i < 4; i++) { const p = await browser!.newPage(); await serveArticleFixture(p, profileHtml, profileUrl); await p.goto(profileUrl); profiles.push(p); }
    const editor = await browser!.newPage(); let clicks = 0; const observedParagraphs: string[][] = [];
    editor.on('console', message => { if (message.text() === 'article-fixture-publish-click') clicks++; if (message.text().startsWith('article-fixture-paragraphs:')) observedParagraphs.push(JSON.parse(message.text().slice('article-fixture-paragraphs:'.length))); });
    const detail = `<section class="main-user-top"><div class="user-nickname"><a href="/users/544222414">测试创作者</a></div></section><h1>${title}</h1><div class="feed-content-text" style="white-space:pre-wrap">${body}</div><div class="user-nickname"><a href="/users/1111">推荐卡片</a></div>`;
    // Real article editor is Slate: a cancelled beforeinput updates its paragraph model asynchronously.
    const editorHtml = `<html><body><header><a role="button">发布</a></header><div class="nc-nav-header-profile" hidden><div class="name"><a href="/users/544222414">本人</a></div></div><input maxlength="50" placeholder="标题"><div id="nc-e-textarea-1" contenteditable="true"><p data-slate-node="element"><span data-slate-leaf><span data-slate-zero-width="n">\uFEFF<br></span></span></p></div><button disabled>发布</button><script>const box=document.querySelector('[contenteditable]'),button=document.querySelector('button'),paragraphs=['']; const render=()=>{box.replaceChildren(...paragraphs.map(value=>{const p=document.createElement('p'),leaf=document.createElement('span'),span=document.createElement('span');p.setAttribute('data-slate-node','element');leaf.setAttribute('data-slate-leaf','true');span.setAttribute(value?'data-slate-string':'data-slate-zero-width','true');span.textContent=value||'\uFEFF';leaf.append(span);p.append(leaf);return p;}));button.disabled=!paragraphs.some(Boolean);};box.addEventListener('beforeinput',e=>{if(e.inputType!=='insertText'&&e.inputType!=='insertParagraph')return;e.preventDefault();if(e.inputType==='insertParagraph')paragraphs.push('');else paragraphs[paragraphs.length-1]+=e.data||'';queueMicrotask(render);});button.onclick=()=>{console.log('article-fixture-paragraphs:'+JSON.stringify(paragraphs));console.log('article-fixture-publish-click');history.replaceState(null,'',${JSON.stringify(postUrl)});document.body.innerHTML=${JSON.stringify(detail)};};</script></body></html>`;
    await serveArticleFixture(editor, editorHtml, editorUrl); await editor.goto(editorUrl);
    const { page: panel, worker } = await sidePanelFor(source);
    const savedRole = await panel.evaluate(async () => chrome.runtime.sendMessage({ type: 'connection.role.set', role: 'articles' }));
    expect(savedRole).toMatchObject({ ok: true, value: { role: 'articles' } });
    await worker.evaluate(async ({ profileUrl, editorUrl }) => {
      const all = await chrome.tabs.query({});
      const ownProfiles = all.filter(t => t.url === profileUrl).sort((a, b) => a.id! - b.id!).slice(1).map(t => t.id!);
      const editor = all.find(t => t.url === editorUrl)!.id!;
      chrome.tabs.create = (async input => {
        const id = input.url === profileUrl ? ownProfiles.shift() : input.url === editorUrl ? editor : undefined;
        if (id === undefined || input.active !== false) throw new Error('Unexpected article fixture tab');
        return chrome.tabs.update(id, { active: false });
      }) as typeof chrome.tabs.create;
    }, { profileUrl, editorUrl });
    const token = await worker.evaluate(async () => String((await chrome.storage.local.get('bridgeToken')).bridgeToken));
    const request = async (path: string, method = 'GET', input?: unknown) => {
      const response = await fetch(`${bridge!.url}/v1/nowcoder/articles${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
      const result = await response.json(); expect(response.status, JSON.stringify(result)).toBe(200); return result;
    };
    let runtime = await request('/runtime');
    for (let i = 0; !runtime.connected && i < 40; i++) { await new Promise(r => setTimeout(r, 100)); runtime = await request('/runtime'); }
    expect(runtime.connected).toBe(true);
    const created = await request('', 'POST', { schemaVersion: 1, title, body, browser: runtime.browserFamily, accountId: '544222414', provenance: 'compiled', sourceUrls: [] });
    const id = created.entry.id, preview = await request(`/${id}/preview`, 'POST', {});
    expect(preview.entry.preview.identity.userId).toBe('544222414');
    const input = { revision: preview.entry.revision, contentHash: preview.entry.contentHash, key: 'article-packaged-e2e-key', browser: runtime.browserFamily, accountId: '544222414', send: true };
    const published = await request(`/${id}/publish`, 'POST', input);
    expect(published).toMatchObject({ publication: { state: 'published', evidence: 'observed' }, receipt: { url: postUrl, title, accountId: '544222414' } });
    expect(published.receipt.body.replace(/\s+/gu, ' ').trim()).toBe(body.replace(/\s+/gu, ' ').trim());
    expect(await request(`/${id}/publish`, 'POST', input)).toMatchObject({ publication: { state: 'published' } });
    expect(clicks).toBe(1); expect(observedParagraphs).toEqual([body.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)]); expect(source.isClosed()).toBe(false);
    expect(profiles.every(p => p.isClosed())).toBe(true); expect(editor.isClosed()).toBe(true);
  });
  it.each([
    { loseResult: false, unknownTotal: false, expireBeforeClick: false },
    { loseResult: true, unknownTotal: false, expireBeforeClick: false },
    { loseResult: false, unknownTotal: true, expireBeforeClick: false },
    { loseResult: false, unknownTotal: false, expireBeforeClick: true },
  ])('executes packaged workflow once with result loss=$loseResult, unknown total=$unknownTotal, expired=$expireBeforeClick', async ({ loseResult, unknownTotal, expireBeforeClick }) => {
    const owner = '123456', profileUrl = `https://www.nowcoder.com/users/${owner}`;
    const { libraryRoot } = await startStack(owner);
    const url = 'https://www.nowcoder.com/discuss/123456', sourceId = stableContentId(url);
    const store = new NowcoderOperationsStore(join(libraryRoot, '.config', 'nowcoder-operations'), libraryRoot);
    const fixture = '<html><body><h1>求 Agent 学习方向</h1><div class="feed-content-text">学过 LangGraph，想做一个能用的项目</div><div class="comment-title">全部评论(0)</div><div class="composer"><div id="nc-e-textarea-1" contenteditable="true"><p><br></p></div><button disabled>评论</button></div><script>const editor=document.querySelector("#nc-e-textarea-1"),button=document.querySelector("button");let model="";editor.addEventListener("beforeinput",event=>{if(event.inputType!=="insertText")return;event.preventDefault();model=event.data||"";editor.textContent=model;button.disabled=!model.trim();});button.onclick=()=>{const box=document.createElement("div");box.className="comment-box";const body=document.createElement("div");body.className="comment-content-box";body.textContent=model;const link=document.createElement("a");link.href="/discuss/comment/987654321";link.textContent="刚刚";box.append(body,link);document.body.append(box);editor.innerHTML="<p><br></p>";document.querySelector(".comment-title").textContent="全部评论(1)";};</script></body></html>';
    const pages: Page[] = [];
    for (let i = 0; i < 4; i++) {
      const page = await browser!.newPage();
      await serveArticleFixture(page, unknownTotal ? fixture.replace('全部评论(0)', '全部评论') : fixture, url);
      await page.goto(url, { waitUntil: 'domcontentloaded' }); pages.push(page);
    }
    // The real packaged account probe sees an owner-only profile link in an isolated fixture tab.
    const profileHtml = `<html><head><title>牛客网 - 找工作神器</title></head><body><a href="/profile/${owner}/account">账号设置</a><div class="profile-card"><div class="tw-text-3xl"><span>测试评论者</span></div></div><div>发布(0)</div><div>暂无内容</div></body></html>`;
    const ownerPage = await browser!.newPage();
    await serveArticleFixture(ownerPage, profileHtml, profileUrl); await ownerPage.goto(profileUrl);
    const { worker } = await sidePanelFor(pages[0]!);
    // Only tab creation is substituted: three preloaded fixture pages represent collection,
    // context and publication. The packaged ordinary extractor/job protocol/raw proof,
    // isolated-world page runner/editor, authenticated RPC and owned-tab cleanup remain real.
    await worker.evaluate(async ({ targetUrl, profileUrl, loseResult, expireBeforeClick }) => {
      const matches = (await chrome.tabs.query({ url: targetUrl })).sort((a, b) => a.id! - b.id!);
      const queue = matches.slice(1).map(tab => tab.id!);
      const ownerTab = (await chrome.tabs.query({ url: profileUrl }))[0]!.id!;
      let ownerOpened = false;
      chrome.tabs.create = (async input => {
        if (input.url === profileUrl && input.active === false && !ownerOpened) { ownerOpened = true; return chrome.tabs.update(ownerTab, { active: false }); }
        if (input.url !== targetUrl || input.active !== false || !queue.length) throw new Error('Unexpected E2E owned tab');
        return chrome.tabs.update(queue.shift()!, { active: false });
      }) as typeof chrome.tabs.create;
      if (loseResult || expireBeforeClick) {
        const execute = chrome.scripting.executeScript.bind(chrome.scripting);
        let lost = false;
        chrome.scripting.executeScript = (async input => {
          const firstArg = input.args?.[0];
          const action = typeof firstArg === 'string' && firstArg.startsWith('{') ? JSON.parse(firstArg) : firstArg;
          // Expire only the real serialized publication; the packaged runner,
          // original request/key, page fence and Bridge journal remain intact.
          if (expireBeforeClick && (action as { kind?: string } | undefined)?.kind === 'publish') input.args = [firstArg, input.args?.[1], Date.now() - 1];
          const result = await execute(input);
          if (loseResult && !lost && (action as { kind?: string } | undefined)?.kind === 'publish') { lost = true; throw new Error('E2E injected result lost'); }
          return result;
        }) as typeof chrome.scripting.executeScript;
      }
    }, { targetUrl: url, profileUrl, loseResult, expireBeforeClick });
    let token = '';
    for (let i = 0; i < 50 && !token; i++) {
      token = await worker.evaluate(async () => String((await chrome.storage.local.get('bridgeToken')).bridgeToken ?? ''));
      if (!token) await new Promise(resolveToken => setTimeout(resolveToken, 100));
    }
    const base = '/v1/nowcoder/operations/workflow';
    const request = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${bridge!.url}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json(); expect(response.status, JSON.stringify(result)).toBe(method === 'POST' ? 202 : 200); return result;
    };
    const waitForWorkflow = async (id: string, expectedStatus = 'completed') => {
      const deadline = Date.now() + 25000;
      for (;;) {
        const run = await request('GET', `${base}/${id}`);
        if (!['running', 'queued'].includes(run.status)) { expect(run.status, JSON.stringify(run)).toBe(expectedStatus); return run; }
        if (Date.now() >= deadline) throw new Error(`Fixture workflow did not finish: ${JSON.stringify(run)}`);
        await new Promise(resolvePoll => setTimeout(resolvePoll, 200));
      }
    };
    expect(await store.get(`ops-${sourceId}`)).toBeUndefined();
    expect(await listLibrary(libraryRoot)).toEqual([]);
    const prepareRequest = { schemaVersion: 1, kind: 'prepare', key: 'authorized-e2e-prepare-01', candidates: [{ sourceId, url }], maxPages: 1 };
    const preparing = await request('POST', base, prepareRequest), preparedRun = await waitForWorkflow(preparing.runId);
    const prepared = JSON.parse(await readFile(preparedRun.resultPath, 'utf8'));
    expect(preparedRun.counts).toMatchObject({ succeeded: 1, failed: 0 });
    expect(prepared.items[0].result).toMatchObject({ jobId: expect.any(String), status: 'saved', contentAccess: 'full' });
    expect(prepared.prepared[0]).toMatchObject({ sourceConflict: false, currentPost: { body: '学过 LangGraph，想做一个能用的项目' }, conversation: { coverage: { complete: !unknownTotal, total: unknownTotal ? null : 0 } } });
    const collected = (await listLibrary(libraryRoot)).find(entry => entry.id === sourceId)!;
    const storedSource = JSON.parse(await readFile(join(libraryRoot, dirname(collected.relativePath), 'source.json'), 'utf8'));
    expect(storedSource.document.sourceMetadata).toMatchObject({ operationsCollectionJobId: prepared.items[0].result.jobId, operationsExtractorContentAccess: 'full' });
    expect((await request('POST', base, prepareRequest)).runId).toBe(preparing.runId);
    const publishRequest = { schemaVersion: 1, kind: 'publish', key: 'authorized-e2e-batch-01', send: true, items: [{ key: 'authorized-e2e-comment-01', draft: { ...prepared.prepared[0].draftEnvelope,
      drafts: { primary: '先做个同事能用的文档问答呗', alternative: '拿自己的资料试试', anchor: 'LangGraph', tone: 'practical', notes: '' } } }] };
    const needsAttention = loseResult || expireBeforeClick;
    const publishing = await request('POST', base, publishRequest), publishedRun = await waitForWorkflow(publishing.runId, needsAttention ? 'needs_attention' : 'completed');
    const published = JSON.parse(await readFile(publishedRun.resultPath, 'utf8'));
    expect(publishedRun.counts).toMatchObject({ succeeded: needsAttention ? 0 : 1, failed: needsAttention ? 1 : 0, notExecuted: 0 });
    if (expireBeforeClick) {
      expect(published.items[0].result.publication).toMatchObject({ state: 'rejected', attentionCode: 'OPERATION_DEADLINE_EXCEEDED',
        failure: { stage: 'page_operation', clickState: 'not_attempted' } });
      expect(published.items[0].result.publication.diagnostics).not.toHaveProperty('submitClickedAt');
      expect(await pages[3]!.evaluate(() => document.querySelectorAll('.comment-box').length)).toBe(0);
      expect(await pages[3]!.evaluate(() => document.querySelector('#nc-e-textarea-1')!.textContent)).toBe('');
    } else if (loseResult) {
      expect(published.items[0].result.publication).toMatchObject({ state: 'uncertain', diagnostics: { submitClickedAt: expect.any(String) },
        failure: { stage: 'execute_script', pageStage: 'wait_receipt', clickState: 'invoked', error: { message: 'E2E injected result lost' } } });
      expect(publishedRun.items[0].failure.error).not.toHaveProperty('stack');
    } else expect(published.items[0].result.publication).toMatchObject({ state: 'published', evidence: 'observed', replyUrl: 'https://www.nowcoder.com/discuss/comment/987654321' });
    expect((await request('POST', base, publishRequest)).runId).toBe(publishing.runId);
    const entry = (await store.get(`ops-${sourceId}`))!;
    if (!needsAttention) expect(entry.status).toBe('replied');
    expect(entry.publicationAttempts).toHaveLength(1);
    expect(entry.publicationAttempts![0]!.commentAccount).toMatchObject({ browser: 'edge', accountId: owner });
    expect(ownerPage.isClosed()).toBe(true);
    expect(pages[0]!.isClosed()).toBe(false);
    expect(await pages[0]!.evaluate(() => document.querySelector('.feed-content-text')!.textContent)).toBe('学过 LangGraph，想做一个能用的项目');
    expect(pages.slice(1, 3).every(page => page.isClosed())).toBe(true);
    expect(pages[3]!.isClosed()).toBe(!needsAttention);
    if (loseResult) expect(await pages[3]!.evaluate(() => document.querySelectorAll('.comment-box').length)).toBe(1);
  });
  it('edits private Nowcoder replies through the built panel without publishing', async () => {
    const { libraryRoot } = await startStack();
    const url = 'https://www.nowcoder.com/discuss/123456';
    const document: CollectedDocument = { schemaVersion: 1, source: 'nowcoder', kind: 'post', url, canonicalUrl: url,
      title: '学了LangGraph，下一步做什么？', text: '刚大二，学了Java和LangGraph，下一步做什么项目？',
      html: '<p>刚大二，学了Java和LangGraph，下一步做什么项目？</p>', collectedAt: '2026-10-28T06:00:00.000Z', images: [] };
    await new MarkdownLibrary({ root: libraryRoot }).save(organize(document));
    const store = new NowcoderOperationsStore(join(libraryRoot, '.config', 'nowcoder-operations'), libraryRoot);
    const entry = await store.add(stableContentId(url));
    await store.update(entry.id, { revision: 1, contextHash: entry.contextHash, drafts: {
      primary: '收藏夹先放个假，挑一个小问题做完就行😂', alternative: '不用现在就选终身方向，先把一个小项目做完整。',
      tone: 'light_humor', anchor: '下一步做什么项目', notes: '先接住方向太多的困惑，不引流。',
    } });
    const sourcePage = await browser!.newPage();
    await serveArticleFixture(sourcePage, '<html><head><title>Agent 项目求助</title></head><body><h1>Agent 项目求助</h1><article><p>刚大二，学了Java和LangGraph，下一步做什么项目？</p></article></body></html>', url);
    await sourcePage.goto(url, { waitUntil: 'domcontentloaded' });
    const { page: sidePanel } = await sidePanelFor(sourcePage);
    await sidePanel.setViewport({ width: 390, height: 1100 });
    await waitForVisiblePanel(sidePanel, '#ready-panel', 15_000);
    await clickSidePanel(sidePanel, '#nav-operations');
    await waitForVisiblePanel(sidePanel, '#operations-panel', 10_000);
    await waitForVisiblePanel(sidePanel, '#ops-detail', 10_000);
    await sidePanel.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#ops-primary')?.value.includes('收藏夹'));
    await sidePanel.$eval('#ops-primary', element => {
      const field = element as HTMLTextAreaElement;
      field.value = '先别开第三条战线，做完一个小项目再看自己喜欢哪部分😂';
      field.dispatchEvent(new Event('input'));
    });
    await clickSidePanel(sidePanel, '#ops-save');
    await waitForText(sidePanel, '#ops-status', '草稿已保存到本机。', 10_000);
    const saved = await store.get(entry.id);
    expect(saved?.drafts?.primary).toContain('先别开第三条战线');
    expect(saved?.status).toBe('drafted');
    expect(saved?.replyUrl).toBeUndefined();
    const directory = join(WORKSPACE, 'artifacts', 'screenshots');
    await mkdir(directory, { recursive: true });
    await sidePanel.bringToFront();
    await sidePanel.screenshot({ path: join(directory, 'nowcoder-operations.png'), fullPage: true });
  });
  it('keeps company scheduling disabled and saves selected companies through the real private Bridge', async () => {
    const { libraryRoot } = await startStack();
    const fixture = await readFile(join(WORKSPACE, 'tests', 'fixtures', 'wechat-article.html'), 'utf8');
    const articlePage = await browser!.newPage();
    await serveArticleFixture(articlePage, fixture);
    await articlePage.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    const { page: sidePanel } = await sidePanelFor(articlePage);
    await sidePanel.setViewport({ width: 420, height: 1100 });
    await waitForVisiblePanel(sidePanel, '#ready-panel', 15_000);
    await clickSidePanel(sidePanel, '#nav-plans');
    await waitForVisiblePanel(sidePanel, '#plans-panel', 15_000);
    await waitForText(sidePanel, '#nowcoder-schedule-status', '未启用', 10_000);
    const screenshotDirectory = join(WORKSPACE, 'artifacts', 'screenshots');
    await mkdir(screenshotDirectory, { recursive: true });
    await sidePanel.screenshot({ path: join(screenshotDirectory, 'company-review-schedule-disabled.png'), fullPage: true });
    await sidePanel.evaluate(() => {
      const enabled = document.querySelector<HTMLInputElement>('#nowcoder-schedule-enabled');
      if (!enabled || enabled.checked) throw new Error('Schedule must start disabled');
      for (const input of document.querySelectorAll<HTMLInputElement>('#nowcoder-schedule-companies input')) {
        if (input.dataset.nowcoderCompany !== 'ant' && input.checked) input.click();
      }
    });
    await clickSidePanel(sidePanel, '#nowcoder-schedule-save');
    await waitForText(sidePanel, '#nowcoder-schedule-note', '已保存；下次符合条件时按计划收集。本次不会立即采集。', 10_000);
    const configuration = JSON.parse(await readFile(join(libraryRoot, '.config', 'nowcoder-schedule.json'), 'utf8'));
    expect(configuration.config).toEqual({ enabled: false, companies: ['ant'], reviewOnly: true });
    const plans = JSON.parse(await readFile(join(libraryRoot, '.config', 'collection-plans.json'), 'utf8').catch(() => '{}'));
    expect(plans.batches ?? []).toEqual([]);
    await sidePanel.screenshot({ path: join(screenshotDirectory, 'company-review-schedule-saved.png'), fullPage: true });
  });
  it('previews and saves checked private hot materials through the existing Chrome pipeline', async () => {
    const { libraryRoot } = await startStack();
    const url = 'https://www.nowcoder.com/';
    const fixture = await readFile(join(WORKSPACE, 'tests', 'fixtures', 'nowcoder-hot-list.html'), 'utf8');
    const sourcePage = await browser!.newPage();
    await serveArticleFixture(sourcePage, fixture, url);
    await sourcePage.goto(url, { waitUntil: 'domcontentloaded' });
    const { page: sidePanel } = await sidePanelFor(sourcePage);
    await sidePanel.setViewport({ width: 390, height: 1100 });
    await sidePanel.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await waitForVisiblePanel(sidePanel, '#ready-panel', 15_000);
    await clickSidePanel(sidePanel, '#nav-hot');
    await waitForVisiblePanel(sidePanel, '#hot-panel', 10_000);
    await clickSidePanel(sidePanel, '#hot-read');
    await waitForValue(sidePanel, 'document.querySelectorAll(".hot-card").length', value => value === '2', 15_000, '热帖预览');
    expect(await sidePanel.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('.hot-select')].every(input => !input.checked))).toBe(true);
    await sidePanel.evaluate(() => {
      const selected = document.querySelector<HTMLInputElement>('.hot-select')!;
      selected.checked = true; selected.dispatchEvent(new Event('change'));
      const note = document.querySelector<HTMLTextAreaElement>('.hot-note')!;
      note.value = '围绕等待回复时的节奏管理找选题'; note.dispatchEvent(new Event('input'));
      const tag = document.querySelector<HTMLInputElement>('fieldset input')!;
      tag.checked = true; tag.dispatchEvent(new Event('change'));
    });
    const screenshots = join(WORKSPACE, 'artifacts', 'screenshots');
    await mkdir(screenshots, { recursive: true });
    await screenshotHotPanel(sidePanel, sourcePage, join(screenshots, 'nowcoder-hot-preview.png'));
    await clickSidePanel(sidePanel, '#hot-save');
    await waitForText(sidePanel, '#hot-status', '已保存 1 条，已跳过 0 条，失败 0 条。', 15_000);
    const catalog = JSON.parse(await readFile(join(libraryRoot, '_catalog', 'index.json'), 'utf8')) as { id: string; materialKind: string; relativePath: string }[];
    expect(catalog).toHaveLength(1);
    expect(catalog[0]?.id).toMatch(/^hot-/u);
    expect(catalog[0]?.materialKind).toBe('nowcoder-hot');
    const result = await sidePanel.evaluate(async () => await chrome.runtime.sendMessage({ type: 'hot.export' }));
    expect(result.ok).toBe(true);
    expect(result.value.materials[0].document.operationMaterial.editorial.inspirationNote).toBe('围绕等待回复时的节奏管理找选题');
    expect(result.value.materials[0].document.operationMaterial.editorial.emotionTags).toEqual(['焦虑']);
    expect(result.value.materials[0].document.author).toBeUndefined();
    const checkboxes = await sidePanel.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('.hot-select')].map(input => input.getBoundingClientRect().width));
    expect(checkboxes.every(width => width <= 24)).toBe(true);
    await screenshotHotPanel(sidePanel, sourcePage, join(screenshots, 'nowcoder-hot-saved.png'));
  });

  it('automatically authorizes the side panel and captures the current page into the local library', async () => {
    const { libraryRoot } = await startStack();

    const fixture = await readFile(join(WORKSPACE, 'tests', 'fixtures', 'wechat-article.html'), 'utf8');
    const articlePage = await browser.newPage();
    await serveArticleFixture(articlePage, fixture);
    await articlePage.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });

    const { page: sidePanel } = await sidePanelFor(articlePage);
    // ready-panel 仅在 bridgeStatus=connected 且当前页受支持时渲染，故它可见即代表
    // 扩展已自动授权并识别到目标页（改用侧栏 DOM 判定，规避个别 Chromium 构建里
    // service-worker evaluate 停滞的问题）。
    await waitForVisiblePanel(sidePanel, '#ready-panel', 15_000);
    expect(await elementText(sidePanel, '#page-title')).toContain('一夜之间');

    const screenshotDirectory = join(WORKSPACE, 'artifacts', 'screenshots');
    await mkdir(screenshotDirectory, { recursive: true });
    await sidePanel.screenshot({ path: join(screenshotDirectory, 'sidepanel-ready.png') });
    const openedArticleTargets: string[] = [];
    const recordArticleTarget = (target: Target) => {
      if (target.type() === 'page' && target.url().startsWith(TARGET_URL)) {
        openedArticleTargets.push(target.url());
      }
    };
    browser.on('targetcreated', recordArticleTarget);
    browser.on('targetchanged', recordArticleTarget);
    await captureCurrentFromSidePanel(sidePanel, {
      // 只能选下拉里真实存在的分类——这一条同时校验了「去向 → 分类」的联动确实渲染出来了。
      userCategory: '商业与投资',
    });
    await waitForVisiblePanel(sidePanel, '#collecting-panel', 10_000);
    await sidePanel.screenshot({ path: join(screenshotDirectory, 'sidepanel-collecting.png') });
    await waitForVisiblePanel(sidePanel, '#saved-panel', 15_000);

    const outputPath = await elementText(sidePanel, '#saved-path');
    expect(outputPath).toMatch(/index\.md$/);
    const markdown = await readFile(outputPath, 'utf8');
    expect(markdown).toContain('一夜之间，通胀的玩笑这次开大了');
    expect(markdown).toContain('重远投资观');
    expect(markdown).toContain(TARGET_URL);
    expect(markdown).toContain('category: "商业与投资"');
    // 标签由离线分类器给出，不再由用户在采集前手填。
    expect(markdown).toContain('tags:');
    expect(openedArticleTargets).toEqual([]);
    expect((await browser.pages()).filter(page => page.url().startsWith(TARGET_URL)))
      .toHaveLength(1);
    browser.off('targetcreated', recordArticleTarget);
    browser.off('targetchanged', recordArticleTarget);

    // 本机库确实落盘了这一条（目录索引恰好 1 条）。
    const catalog = JSON.parse(
      await readFile(join(libraryRoot, '_catalog', 'index.json'), 'utf8'),
    ) as unknown[];
    expect(catalog).toHaveLength(1);

    // 改 Bridge 侧的去向配置后，扩展重连即可看到新去向——不需要重装扩展。
    await bridge!.close();
    const inboxRepo = await temporaryDirectories.create('data-collector-e2e-repo-');
    await writeFile(
      join(libraryRoot, '.config', 'sinks.json'),
      JSON.stringify({
        sinks: {
          markdown: { type: 'markdown' },
          'e2e-inbox': {
            type: 'repo-inbox',
            repoPath: inboxRepo,
            label: 'E2E 收件箱',
            categories: ['投资', '认知'],
          },
        },
        // routes 表示「同步去向」：采集一律先落本机库。
        routes: { wechat: ['e2e-inbox'] },
      }),
      'utf8',
    );
    bridge = await startBridge({
      port: bridgePort,
      libraryRoot,
      configDir: join(libraryRoot, '.config'),
      fetch: async () => new Response(null, { status: 404 }),
    });
    // 扩展自己把新去向拉进了缓存。
    await waitForValue(
      sidePanel,
      `chrome.storage.local.get(null)
        .then(v => v.bridgeStatus + '|' + (v.routing?.sinks ?? []).map(sink => sink.id).join(','))`,
      value => value.split('|')[1].split(',').includes('e2e-inbox'),
      70_000,
      '扩展缓存里出现新去向 e2e-inbox',
    );

    // 而且面板真的把它说成「之后要同步到的去向」：换到另一个受支持页面后重新渲染。
    // 采集本身只落本机库，所以这里不该有去向选择器——有的话就是又把投递提前了。
    const listPage = await browser!.newPage();
    await serveArticleFixture(
      listPage,
      await readFile(join(WORKSPACE, 'tests', 'fixtures', 'zsxq-list.html'), 'utf8'),
      LIST_URL,
    );
    await listPage.goto(LIST_URL, { waitUntil: 'domcontentloaded' });
    await listPage.bringToFront();
    await waitForValue(
      sidePanel,
      `(document.querySelector('#route-hint')?.textContent ?? '')
        + '|' + (document.querySelector('#sync-hint')?.textContent ?? '')
        + '|' + (document.querySelector('#destination') ? 'has-select' : 'no-select')`,
      value => value.includes('本机库') && value.endsWith('|no-select'),
      20_000,
      '面板说明「采集只落本机库」且没有去向选择器',
    );
    // CLI/Codex 采集路径（扩展自开后台标签页）的浏览器行为在无头环境无法稳定夹具化：
    // 请求拦截晚于标签页导航，后台标签页拿不到夹具页、内容脚本不注入。其逻辑由
    // tests/unit/cli.test.ts 与 tests/integration/bridge.test.ts 覆盖；此处只夹紧侧栏
    // 「当前页保存」这条主用户路径（自动授权 → 识别 → 保存 → 已保存屏 + 正文落盘）。
  });

  it('batch-saves a zsxq list page into one library entry per post, without reloading it', async () => {
    const { libraryRoot } = await startStack();

    const excludedBody = '明日打新提醒：北交所一只，谨慎申购。';
    const fixture = (await readFile(
      join(WORKSPACE, 'tests', 'fixtures', 'zsxq-list.html'),
      'utf8',
    )).replace(
      '第三条帖子的正文内容，同样足够长以便通过长度校验。',
      excludedBody,
    );
    const listPage = await browser!.newPage();
    // 帖子号不在 DOM 上，只能从应用自己的接口响应里旁观得到。
    // 这里让夹具页真的发一次接口请求，走完整条「主世界捕获 → 隔离世界索引 → 对号」链路。
    await serveArticleFixture(listPage, fixture, LIST_URL, [
      {
        match: TOPICS_API,
        json: {
          // 真实成功响应会显式带 succeeded=true；缺它时正文索引必须
          // fail-closed，不能把错误回显或未知响应当成完整正文证明。
          succeeded: true,
          resp_data: {
            topics: [
              { topic_id: 511111111111111, talk: { text: '第一条帖子的正文内容，足够长以便通过长度校验判断。' } },
              { topic_id: 522222222222222, talk: { text: '第二条帖子的正文内容，同样足够长以便通过长度校验。' } },
              { topic_id: 533333333333333, talk: { text: excludedBody } },
            ],
          },
        },
      },
    ]);
    // 数一下这个页面被导航了几次：只应有我们自己发起的那一次。
    let navigations = 0;
    listPage.on('framenavigated', frame => {
      if (frame === listPage.mainFrame()) navigations += 1;
    });
    await listPage.goto(LIST_URL, { waitUntil: 'domcontentloaded' });
    // 模拟应用自己去拉帖子列表（主世界脚本已在 document_start 就位）。
    // 必须走 CDP 在**主世界**里发：puppeteer 的 page.evaluate 跑在自己的隔离世界，
    // 那里的 fetch 没被打补丁，等于绕过了要测的这条链路。
    await evaluateInMainWorld(listPage, `fetch(${JSON.stringify(TOPICS_API)})`);

    const { page: sidePanel } = await sidePanelFor(listPage);
    await waitForVisiblePanel(sidePanel, '#ready-panel', 15_000);
    // 列表页上「保存这一页」必须变成批量入口，否则整屏帖子会被糊成一篇。
    expect(await elementText(sidePanel, '#capture-button-label')).toBe('批量保存本页帖子');
    await waitForVisiblePanel(sidePanel, '#list-hint', 5_000);

    const screenshotDirectory = join(WORKSPACE, 'artifacts', 'screenshots');
    await mkdir(screenshotDirectory, { recursive: true });
    await sidePanel.screenshot({ path: join(screenshotDirectory, 'sidepanel-list-ready.png') });

    await clickSidePanel(sidePanel, '#capture-button');
    await waitForVisiblePanel(sidePanel, '#batch-panel', 10_000);
    // 入库前要先确认正文连续稳定 24s，采完最后一屏还要滚动并连续观察
    // 24s 证明没有新内容；这两段证明窗口不能被 E2E 自己的等待预算截断。
    await waitForText(sidePanel, '#batch-heading', '本轮批量归档完成', 75_000);
    await sidePanel.screenshot({ path: join(screenshotDirectory, 'sidepanel-batch-done.png') });

    // 三条都有可复核的帖子号；前两条入库，第三条明确命中打新选题而跳过。
    expect(await elementText(sidePanel, '#batch-collected')).toBe('2');
    expect(await elementText(sidePanel, '#batch-skipped')).toBe('1');
    expect(await elementText(sidePanel, '#batch-failed')).toBe('0');

    const catalog = JSON.parse(
      await readFile(join(libraryRoot, '_catalog', 'index.json'), 'utf8'),
    ) as { url: string }[];
    // 各自入库：身份由各自的 /topic/ 地址派生，不会相互覆盖。
    expect(catalog).toHaveLength(2);
    expect(new Set(catalog.map(entry => entry.url))).toEqual(new Set([
      `${LIST_URL}/topic/511111111111111`,
      `${LIST_URL}/topic/522222222222222`,
    ]));
    // 批量不开新标签页：内容已在当前页提取完毕。
    expect((await browser!.pages()).filter(page => page.url().startsWith(LIST_URL)))
      .toHaveLength(1);
    // 而且绝不刷新用户所在的页面——刷新会把知识星球的「精华」分类退回「最新」。
    expect(navigations).toBe(1);

    // 验证阶段用户要肉眼核对采到的内容，页面上一条都不许被藏起来。
    const hidden = await listPage.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.topic-container')]
        .filter(node => node.style.display === 'none').length,
    );
    expect(hidden).toBe(0);

    // 「本轮明细」：逐条列出状态，点一条能滚回页面并高亮。
    await clickSidePanel(sidePanel, '#batch-items-button');
    await waitForVisiblePanel(sidePanel, '#items-panel', 5_000);
    expect(await elementText(sidePanel, '#items-heading')).toContain('本轮看到');
    const statuses = await sidePanel.evaluate(() =>
      [...document.querySelectorAll('#items-list li')].map(row => row.getAttribute('data-status')),
    );
    expect(statuses).toEqual(['saved', 'saved', 'skipped']);

    await sidePanel.evaluate(() =>
      document.querySelector<HTMLButtonElement>('#items-list button')!.click(),
    );
    await waitForValue(
      listPage,
      `document.querySelectorAll('.data-collector-highlight').length`,
      value => value === '1',
      10_000,
      '页面上出现高亮的那一条',
    );
  });

  it('reports an unproductive batch as needing attention, and the screen stays put', async () => {
    await startStack();

    // 一条帖子都没有的列表页：批量必然零产出。这类「结束但没成果」的批次
    // 曾经被显示成「本轮批量归档完成」，而且错误屏会被下一次轮询覆盖掉。
    const listPage = await browser!.newPage();
    await serveArticleFixture(
      listPage,
      '<!doctype html><html><head><title>重远投资观-知识星球</title></head>'
        + '<body><app-root><div class="main-content-container"></div></app-root></body></html>',
      LIST_URL,
    );
    await listPage.goto(LIST_URL, { waitUntil: 'domcontentloaded' });

    const { page: sidePanel } = await sidePanelFor(listPage);
    await waitForVisiblePanel(sidePanel, '#ready-panel', 15_000);
    await clickSidePanel(sidePanel, '#capture-button');

    await waitForValue(
      sidePanel,
      `document.querySelector('#batch-heading').textContent`,
      value => value !== '正在批量归档' && value !== '',
      // 空页也必须经过正文稳定和列表耗尽证明，不能因为没有产出就缩短等待。
      75_000,
      '批量进入终态',
    );

    const heading = await elementText(sidePanel, '#batch-heading');
    // 零产出绝不能用成功语气。
    expect(heading).not.toContain('完成');
    expect(heading).toContain('没有找到');
    expect(await elementText(sidePanel, '#batch-collected')).toBe('0');
    const panelTone = await sidePanel.evaluate(
      () => document.querySelector<HTMLElement>('#batch-panel')?.dataset.tone,
    );
    expect(panelTone).toBe('warn');

    await sidePanel.screenshot({
      path: join(WORKSPACE, 'artifacts', 'screenshots', 'sidepanel-batch-empty.png'),
    });

    // 轮询跑好几轮（默认 700ms 一次），终态不得被悄悄换掉。
    await new Promise(resolveDelay => setTimeout(resolveDelay, 3_500));
    expect(await elementText(sidePanel, '#batch-heading')).toBe(heading);
    expect(await elementText(sidePanel, '#batch-collected')).toBe('0');
  });

  it('面板上的控件尺寸正常——勾选框不能被全局 input 规则撑成大方块', async () => {
    // 真踩过：styles.css 里 `input { width:100%; height:44px }` 是全局的，
    // 新加的「连已入库的一起重采」勾选框直接继承，渲染成一个 100% 宽的巨块。
    // 纯看代码看不出来，必须真渲染一遍量尺寸。
    const executablePath = await preferredChrome();
    if (!executablePath) {
      console.warn('未找到可用的 Chrome/Chromium，跳过这条 UI 尺寸检查');
      return;
    }
    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    await page.goto(`file://${join(EXTENSION_PATH, 'sidepanel', 'index.html')}`);
    await page.evaluate(() => {
      for (const id of ['#ready-panel', '#target-label', '#target', '#refresh-label']) {
        document.querySelector<HTMLElement>(id)!.hidden = false;
      }
    });

    const sizes = await page.evaluate(() => {
      const measure = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      };
      return { checkbox: measure('#refresh'), target: measure('#target') };
    });

    // 勾选框就该是勾选框大小。
    expect(sizes.checkbox.width).toBeLessThanOrEqual(24);
    expect(sizes.checkbox.height).toBeLessThanOrEqual(24);
    // 数字输入框仍然是整行的输入框——别把全局规则一刀切掉。
    expect(sizes.target.width).toBeGreaterThan(200);
    expect(sizes.target.height).toBeGreaterThan(32);
  });
});
