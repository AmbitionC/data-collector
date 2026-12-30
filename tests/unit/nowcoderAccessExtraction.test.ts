import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { extractNowcoder } from '../../packages/extension/src/extractors/nowcoder.js';

const URL_VALUE = new URL('https://www.nowcoder.com/discuss/83001');
const NOW = () => '2026-10-13T00:00:00.000Z';
const BODY = '<article class="nc-post-content"><h1>Agent 面经</h1><p>面试官让设计验证码系统，讨论限流、缓存和失败重试，然后继续问 Agent 工具调用和 RAG 召回。</p></article>';

it('captures a short discussion from the precise feed body while rejecting a short generic article fallback', () => {
  const precise = new JSDOM('<h1>项目求助</h1><div class="feed-content-text">我的项目讲不清楚，求建议。</div>').window.document;
  expect(extractNowcoder(precise, URL_VALUE, NOW).text).toBe('我的项目讲不清楚，求建议。');
  const generic = new JSDOM('<h1>项目求助</h1><article>我的项目讲不清楚，求建议。</article>').window.document;
  expect(() => extractNowcoder(generic, URL_VALUE, NOW)).toThrowError(expect.objectContaining({code:'UNSUPPORTED_LAYOUT'}));
});

describe('Nowcoder visible access challenges', () => {
  it.each([
    '<div class="captcha-modal">请完成验证码验证</div>',
    '<div class="geetest_panel">请拖动滑块完成验证</div>',
    '<title>安全验证 - 牛客网</title>',
  ])('stops extraction on a visible captcha challenge: %s', html => {
    const document = new JSDOM(html + BODY).window.document;
    expect(() => extractNowcoder(document, URL_VALUE, NOW)).toThrowError(
      expect.objectContaining({ code: 'CAPTCHA_REQUIRED' }),
    );
  });

  it('keeps interview text about captchas and ignores challenge widgets hidden by ancestors', () => {
    const document = new JSDOM('<div style="display:none"><div class="captcha-modal">请完成验证</div></div>' + BODY).window.document;
    expect(extractNowcoder(document, URL_VALUE, NOW).text).toContain('设计验证码系统');
  });

  it('ignores a hidden login dialog and still extracts a readable post', () => {
    const document = new JSDOM('<div hidden><div class="nc-login-modal">请登录</div></div>' + BODY).window.document;
    expect(extractNowcoder(document, URL_VALUE, NOW).text).toContain('RAG');
  });
});


describe('Nowcoder detail access error pages', () => {
  it.each([
    ['<title>429 Too Many Requests</title><h1>Too Many Requests</h1>', 'RATE_LIMITED'],
    ['<title>HTTP ERROR 429</title>', 'RATE_LIMITED'],
    ['<main><h1>Too Many Requests</h1></main>', 'RATE_LIMITED'],
    ['<title>403 Forbidden</title><h1>Forbidden</h1>', 'AUTH_REQUIRED'],
    ['<title>Access denied</title>', 'AUTH_REQUIRED'],
    ['<main><h1>Access Denied</h1></main>', 'AUTH_REQUIRED'],
  ])('returns a durable stop code for the explicit error page %s', (html, code) => {
    const document = new JSDOM(html).window.document;
    expect(() => extractNowcoder(document, URL_VALUE, NOW)).toThrowError(
      expect.objectContaining({ code }),
    );
  });

  it('keeps a technical post that discusses 429 and 403 and uses an error phrase as a content heading', () => {
    const document = new JSDOM('<title>Agent 技术面经 - 牛客网</title><article class="nc-post-content"><h1>429 Too Many Requests</h1><p>面试官追问限流方案、HTTP 429 Too Many Requests、403 Access Denied 和验证码系统，我解释了请求限流和鉴权失败的处理，再分析 RAG 工具调用流程。</p></article>').window.document;
    expect(extractNowcoder(document, URL_VALUE, NOW).text).toContain('403 Access Denied');
  });

  it('ignores hidden top-level access-error headings while preserving a readable post', () => {
    const document = new JSDOM('<main hidden><h1>Too Many Requests</h1><h2>Access Denied</h2></main>' + BODY).window.document;
    expect(extractNowcoder(document, URL_VALUE, NOW).text).toContain('RAG');
  });
});


it('stops an explicit login-only page without classifying a still-loading post as logout', () => {
  const document = new JSDOM('<title>登录 - 牛客网</title><form action="/login"><input type="password"><button>登录</button></form>').window.document;
  expect(() => extractNowcoder(document, URL_VALUE, NOW)).toThrowError(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
});

it.each(['stable','ambiguous','outside','hidden'])('captures only unique visible main-post profile identity (%s)',mode=>{
 const link='<a href="/users/12345" class="user-nickname"><span class="name-text">外部作者</span></a>';
 const other='<a href="/users/98765" class="user-nickname"><span class="name-text">外部作者</span></a>';
 const html='<div class="discuss-main"><h1>真实面试问题</h1>'+(mode==='outside'?'':mode==='hidden'?'<div hidden>'+link+'</div>':link)+(mode==='ambiguous'?other:'')+'<div class="feed-content-text">面试中提到如何判断系统性能瓶颈，随后讨论数据库与缓存并发问题，如何处理比较好？</div><div class="comment-list">'+other+'</div></div>'+(mode==='outside'?link:'');
 const doc=extractNowcoder(new JSDOM(html).window.document,URL_VALUE,NOW);
 expect(doc.sourceMetadata?.authorUid).toBe(mode==='stable'?'12345':undefined);
});

it.each(['stable','ambiguous','hidden','other-main','comment-only','js-comment-only','two-headers'])('extracts only the real adjacent main author header (%s)',mode=>{
 const link='<a href="/users/12345">外部作者</a>',other='<a href="/users/98765">外部作者</a>';
 const header=(links:string)=>'<section class="main-user-top"><header class="content-user-info"><div class="user-info-container"><div class="user-nickname">'+links+'</div></div></header></section>';
 const original=['comment-only','js-comment-only'].includes(mode)?'':header(mode==='hidden'?'<div hidden>'+link+'</div>':link+(mode==='ambiguous'?other:''));
 const source='<section class="main-content-container"><div>'+original+(mode==='two-headers'?header(other):'')+'</div><div><section class="post-content-box"><h1>真实面试问题</h1><div class="nc-slate-editor-content">面试中提到如何判断系统性能瓶颈，随后讨论数据库与缓存并发问题，如何处理比较好？</div></section></div><div class="'+(mode==='js-comment-only'?'js-comment-container':'comment-list')+'">'+header(other)+'</div></section>'+(mode==='other-main'?'<section class="main-content-container">'+header(other)+'</section>':'');
 const d=extractNowcoder(new JSDOM(source).window.document,URL_VALUE,NOW);
 expect(d.sourceMetadata?.authorUid).toBe(['stable','other-main'].includes(mode)?'12345':undefined);
});

it.each(['stable','duplicate-nickname-same-id','ambiguous','hidden','other-main','comment-only','recommend-only','two-headers','two-bodies','wrong-host','name-mismatch','matching-avatar','conflicting-avatar'])('extracts only the real feed main-header identity (%s)',mode=>{
 const link='<a href="/users/12345">外部作者</a>',other='<a href="/users/98765">外部作者</a>';
 const avatar=mode==='matching-avatar'?'<a class="user-header-container" href="/users/12345"></a>':mode==='conflicting-avatar'?'<a class="user-header-container" href="/users/54321"></a>':'';
 const header=(links:string)=>'<section class="main-user-top"><header class="content-user-info">'+avatar+'<div class="user-info-container"><div class="user-nickname">'+links+'</div></div></header></section>';
 const actual=mode==='hidden'?'<div hidden>'+link+'</div>':mode==='wrong-host'?'<a href="https://example.org/users/12345">外部作者</a>':mode==='name-mismatch'?'<a href="/users/12345">另一个作者</a>':link+(mode==='ambiguous'?other:mode==='duplicate-nickname-same-id'?'<a href="/users/12345"></a>':'');
 const body='<section><div class="feed-content-text">面试中提到如何判断系统性能瓶颈，随后讨论数据库与缓存并发问题，如何处理比较好？</div></section>';
 const source='<section class="main-content-container"><div>'+(['comment-only','recommend-only'].includes(mode)?'':header(actual))+(mode==='two-headers'?header(other):'')+'</div><div><h1>真实面试问题</h1>'+body+(mode==='two-bodies'?body:'')+'</div><div class="'+(mode==='recommend-only'?'recommend-list':'comment-list')+'">'+header(other)+'</div></section>'+(mode==='other-main'?'<section class="main-content-container">'+header(other)+'</section>':'')+(mode==='name-mismatch'?'<div class="name-text">外部作者</div>':'');
 const d=extractNowcoder(new JSDOM(source).window.document,new URL('https://www.nowcoder.com/feed/main/detail/abc123'),NOW);
 expect(d.sourceMetadata?.authorUid).toBe(['stable','duplicate-nickname-same-id','other-main','matching-avatar'].includes(mode)?'12345':undefined);
});
