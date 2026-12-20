// tests/dsh-web-tools.test.js — P1-6 通用联网工具（web_fetch / web_search）
// 覆盖：URL 归一、HTML→文本、SearXNG/DuckDuckGo 解析、多 provider 归一、输出组装纯函数；
// mock fetch 下 ST 代理优先/直连回退/失败归一、searxng/tavily/400 无 key、禁用与参数校验、
// configure 钳制、工具层缺服务/缺参、mountDsh 开关与禁用联动。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import {
    WebToolsService, WebToolsError, WEB_TOOLS_ERROR_CODES,
    normalizeWebUrl, decodeHtmlEntities, extractHtmlTitle, htmlToText,
    parseSearxngResults, parseDuckDuckGoResults, normalizeSearchResponse,
    buildFetchOutput, buildSearchOutput,
} from '../src/dsh/web-tools.js';
import { registerWebTools, WEB_FETCH_NAME, WEB_SEARCH_NAME } from '../src/tools/web.js';
import { mountDsh } from '../src/dsh/index.js';

function jsonResponse(obj, status = 200, extra = {}) {
    return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...extra } });
}
function htmlResponse(text, status = 200) {
    return new Response(text, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function mockFetch(handler) {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        let body = {};
        try { body = JSON.parse(init.body || '{}'); } catch { /* 非 JSON */ }
        requests.push({ url, method: init.method || 'GET', body, headers: init.headers || {} });
        return handler(url, init, body, requests);
    };
    return { fetchImpl, requests };
}

function setup({ config = {}, registerTool = true } = {}) {
    const ctx = createContext();
    new ToolsService(ctx);
    const svc = new WebToolsService(ctx, { enabled: true, ...config });
    if (registerTool) registerWebTools(ctx);
    return { ctx, tools: ctx.tools, svc };
}

/* ------------------------------- 纯函数 ------------------------------- */

test('normalizeWebUrl：补协议、保留 http、拒绝空/ftp/无主机', () => {
    assert.equal(normalizeWebUrl('example.com').url, 'https://example.com/');
    assert.equal(normalizeWebUrl('http://example.com/a').protocol, 'http:');
    assert.throws(() => normalizeWebUrl(''), (e) => e.code === WEB_TOOLS_ERROR_CODES.INVALID_ARGS);
    assert.throws(() => normalizeWebUrl('ftp://x.com'), (e) => e.code === WEB_TOOLS_ERROR_CODES.INVALID_ARGS);
    assert.throws(() => normalizeWebUrl('https://example.com has space'), () => true);
});

test('decodeHtmlEntities / extractHtmlTitle', () => {
    assert.equal(decodeHtmlEntities('a&amp;b &lt;c&gt; &#65; &#x42;'), 'a&b <c> A B');
    assert.equal(extractHtmlTitle('<html><head><title>  Hello &amp; World </title></head></html>'), 'Hello & World');
});

test('htmlToText：去脚本样式/标签、实体、块级换行、空白压缩与封顶', () => {
    const html = `<html><head><style>.x{}</style><script>alert(1)</script><title>T</title></head>
      <body><h1>Hi</h1><p>Hello &amp; <b>world</b></p><ul><li>a</li><li>b</li></ul><!-- c --></body></html>`;
    const out = htmlToText(html, { maxChars: 1000 });
    assert.ok(out.text.includes('Hi'));
    assert.ok(out.text.includes('Hello & world'));
    assert.ok(out.text.includes('a') && out.text.includes('b'));
    assert.ok(!/alert\(1\)/.test(out.text));
    assert.ok(!/<[a-z]+>/i.test(out.text));
    assert.equal(out.truncated, false);

    const capped = htmlToText('x'.repeat(500), { maxChars: 100 });
    assert.equal(capped.text.length, 100);
    assert.equal(capped.truncated, true);

    const inputCut = htmlToText('<p>' + 'y'.repeat(300000) + '</p>', { maxInputChars: 1000, maxChars: 100000 });
    assert.equal(inputCut.truncated, true);
});

test('parseSearxngResults：标准 article 结构解析 title/url/snippet', () => {
    const html = `<article class="result result-default">
        <a class="result-header" href="https://example.com/a"><h3>Example A</h3></a>
        <p class="result-content">摘要 A</p></article>
      <article class="result">
        <a class="result-header" href="https://example.com/b"><h3>Example B</h3></a>
        <p class="result-content">摘要 B</p></article>`;
    const sources = parseSearxngResults(html, { limit: 8 });
    assert.equal(sources.length, 2);
    assert.deepEqual(sources[0], { title: 'Example A', url: 'https://example.com/a', snippet: '摘要 A' });
    assert.equal(sources[1].url, 'https://example.com/b');
});

test('parseSearxngResults：无 article 时退化按锚点/段落配对', () => {
    const html = `<a class="result-header" href="https://x.com/1">X1</a><p class="result-content">S1</p>
      <a class="result-header" href="https://x.com/2">X2</a><p class="result-content">S2</p>`;
    const sources = parseSearxngResults(html);
    assert.equal(sources.length, 2);
    assert.equal(sources[0].title, 'X1');
    assert.equal(sources[1].snippet, 'S2');
});

test('parseDuckDuckGoResults：解 uddg 重定向并配对摘要', () => {
    const html = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fx&amp;rut=abc">Title X</a>
      <a class="result__snippet">Snippet X</a>`;
    const sources = parseDuckDuckGoResults(html);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].url, 'https://example.com/x');
    assert.equal(sources[0].title, 'Title X');
    assert.equal(sources[0].snippet, 'Snippet X');
});

test('normalizeSearchResponse：tavily/serper/zai/serpapi 归一、去重与摘要截断', () => {
    const tavily = normalizeSearchResponse('tavily', { answer: 'A', results: [
        { title: 'T', url: 'https://t.com', content: 'C'.repeat(30), published_date: '2026-01-01' },
        { title: 'Dup', url: 'https://t.com', content: 'D' },
    ] }, { limit: 8, summaryChars: 10 });
    assert.equal(tavily.answer, 'A');
    assert.equal(tavily.sources.length, 1);
    assert.equal(tavily.sources[0].publishedAt, '2026-01-01');
    assert.ok(tavily.sources[0].snippet.endsWith('…'));

    const serper = normalizeSearchResponse('serper', { organic: [{ title: 'S', link: 'https://s.com', snippet: 'Sn', date: '2026' }] });
    assert.equal(serper.sources[0].url, 'https://s.com');
    assert.equal(serper.sources[0].publishedAt, '2026');

    const zai = normalizeSearchResponse('zai', { search_result: [{ title: 'Z', url: 'https://z.com', content: 'Zc' }] });
    assert.equal(zai.sources[0].title, 'Z');

    const serpapi = normalizeSearchResponse('serpapi', { organic_results: [{ title: 'P', link: 'https://p.com', snippet: 'Ps' }] });
    assert.equal(serpapi.sources[0].url, 'https://p.com');

    const unknown = normalizeSearchResponse('nope', { results: [] });
    assert.deepEqual(unknown.sources, []);
});

test('buildFetchOutput：头部/不可信声明/截断脚注/封顶', () => {
    const out = buildFetchOutput({ url: 'https://x.com', status: 200, via: 'st-visit', text: 'body' }, { maxChars: 100 });
    assert.match(out, /Fetched https:\/\/x.com \(HTTP 200\)/);
    assert.match(out, /untrusted data/);
    assert.ok(!out.includes('内容已截断'));
    const cut = buildFetchOutput({ url: 'https://x.com', status: 200, text: 'a'.repeat(500) }, { maxChars: 50 });
    assert.match(cut, /内容已截断/);
});

test('buildSearchOutput：answer/Sources/引用提示/无结果', () => {
    const withSources = buildSearchOutput({ query: 'q', sources: [{ title: 'T', url: 'https://t.com', snippet: 'S' }], answer: 'A', truncated: false });
    assert.match(withSources, /Sources:/);
    assert.match(withSources, /\[T\]\(https:\/\/t\.com\)/);
    assert.match(withSources, /markdown 链接引用/);
    assert.match(withSources, /untrusted data/);
    const empty = buildSearchOutput({ sources: [], answer: '' });
    assert.match(empty, /No results found/);
});

/* ------------------------------- Service ------------------------------- */

test('fetchUrl：ST 代理成功（POST /api/search/visit，html 解析，via st-visit）', async () => {
    const { fetchImpl, requests } = mockFetch((url, init, body) => {
        assert.equal(url, '/api/search/visit');
        assert.ok(body.url.startsWith('https://example.com'));
        assert.equal(body.html, true);
        return htmlResponse('<html><head><title>Example</title></head><body><script>bad()</script><h1>Hello</h1><p>World</p></body></html>');
    });
    const { svc } = setup({ config: { fetchImpl } });
    const r = await svc.fetchUrl('example.com');
    assert.equal(r.ok, true);
    assert.equal(r.via, 'st-visit');
    assert.equal(r.status, 200);
    assert.equal(r.title, 'Example');
    assert.ok(r.text.includes('Hello') && r.text.includes('World'));
    assert.ok(!r.text.includes('bad()'));
    assert.equal(requests.length, 1);
});

test('fetchUrl：ST 代理 404 回退浏览器直连成功（via direct）', async () => {
    const { fetchImpl, requests } = mockFetch((url) => {
        if (url === '/api/search/visit') return htmlResponse('nope', 404);
        return htmlResponse('<html><body><p>direct body</p></body></html>');
    });
    const { svc } = setup({ config: { fetchImpl } });
    const r = await svc.fetchUrl('https://example.com');
    assert.equal(r.ok, true);
    assert.equal(r.via, 'direct');
    assert.ok(r.text.includes('direct body'));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, 'https://example.com/');
});

test('fetchUrl：ST 代理 500 且直连抛错 → NETWORK_ERROR', async () => {
    const { fetchImpl } = mockFetch((url) => {
        if (url === '/api/search/visit') return htmlResponse('err', 500);
        throw new Error('CORS blocked');
    });
    const { svc } = setup({ config: { fetchImpl } });
    const r = await svc.fetchUrl('https://example.com');
    assert.equal(r.ok, false);
    assert.equal(r.code, WEB_TOOLS_ERROR_CODES.NETWORK_ERROR);
    assert.match(r.message, /CORS/);
});

test('fetchUrl：总开关/抓取开关关闭抛 DISABLED', async () => {
    const { svc: off } = setup({ config: { enabled: false } });
    await assert.rejects(() => off.fetchUrl('https://x.com'), (e) => e.code === WEB_TOOLS_ERROR_CODES.DISABLED);
    const { svc: fetchOff } = setup({ config: { fetchEnabled: false } });
    await assert.rejects(() => fetchOff.fetchUrl('https://x.com'), (e) => e.code === WEB_TOOLS_ERROR_CODES.DISABLED);
});

test('search：searxng 成功（POST /api/search/searxng 并解析 HTML）', async () => {
    const { fetchImpl, requests } = mockFetch((url, init, body) => {
        assert.equal(url, '/api/search/searxng');
        assert.equal(body.baseUrl, 'https://sx.example');
        assert.equal(body.query, 'SillyTavern');
        return htmlResponse(`<article class="result"><a class="result-header" href="https://a.com"><h3>A</h3></a><p class="result-content">sa</p></article>`);
    });
    const { svc } = setup({ config: { fetchImpl, searchProvider: 'searxng', searxngBaseUrl: 'https://sx.example/' } });
    const r = await svc.search('SillyTavern');
    assert.equal(r.ok, true);
    assert.equal(r.provider, 'searxng');
    assert.equal(r.count, 1);
    assert.equal(r.sources[0].url, 'https://a.com');
    assert.equal(requests[0].method, 'POST');
});

test('search：searxng 缺 baseUrl → NO_PROVIDER 且不发请求', async () => {
    const { fetchImpl, requests } = mockFetch(() => htmlResponse('{}'));
    const { svc } = setup({ config: { fetchImpl, searchProvider: 'searxng', searxngBaseUrl: '' } });
    const r = await svc.search('q');
    assert.equal(r.ok, false);
    assert.equal(r.code, WEB_TOOLS_ERROR_CODES.NO_PROVIDER);
    assert.equal(requests.length, 0);
});

test('search：tavily 成功归一；400 无密钥 → NO_PROVIDER', async () => {
    const okFetch = mockFetch((url) => {
        if (url === '/api/search/tavily') {
            return jsonResponse({ answer: 'ans', results: [{ title: 'T', url: 'https://t.com', content: 'c' }] });
        }
        return jsonResponse({});
    });
    const { svc } = setup({ config: { fetchImpl: okFetch.fetchImpl, searchProvider: 'tavily' } });
    const r = await svc.search('q');
    assert.equal(r.ok, true);
    assert.equal(r.provider, 'tavily');
    assert.equal(r.answer, 'ans');
    assert.equal(r.sources[0].url, 'https://t.com');

    const noKey = mockFetch(() => jsonResponse({ error: 'no key' }, 400));
    const { svc: svc2 } = setup({ config: { fetchImpl: noKey.fetchImpl, searchProvider: 'tavily' } });
    const r2 = await svc2.search('q');
    assert.equal(r2.ok, false);
    assert.equal(r2.code, WEB_TOOLS_ERROR_CODES.NO_PROVIDER);
});

test('search：开关关闭 DISABLED、空 query INVALID_ARGS', async () => {
    const { svc } = setup({ config: { searchEnabled: false } });
    await assert.rejects(() => svc.search('q'), (e) => e.code === WEB_TOOLS_ERROR_CODES.DISABLED);
    const { svc: svc2 } = setup({ config: {} });
    await assert.rejects(() => svc2.search('   '), (e) => e.code === WEB_TOOLS_ERROR_CODES.INVALID_ARGS);
});

test('search：duckduckgo 直连成功解析', async () => {
    const { fetchImpl } = mockFetch((url) => {
        assert.ok(url.startsWith('https://html.duckduckgo.com/html/?q='));
        return htmlResponse(`<a class="result__a" href="https://example.com">DDG</a><a class="result__snippet">snip</a>`);
    });
    const { svc } = setup({ config: { fetchImpl, searchProvider: 'duckduckgo' } });
    const r = await svc.search('q');
    assert.equal(r.ok, true);
    assert.equal(r.provider, 'duckduckgo');
    assert.equal(r.sources[0].url, 'https://example.com');
});

test('configure：白名单合并、数值钳制、非法 provider 拒绝；snapshot 不含敏感字段', () => {
    const { svc } = setup({ config: {} });
    const snap = svc.configure({ fetchMaxChars: 10, searchMaxResults: 99, searchProvider: 'bad', searxngBaseUrl: '  https://sx  ' });
    assert.equal(snap.fetchMaxChars, 500);
    assert.equal(snap.searchMaxResults, 10);
    assert.equal(snap.searchProvider, 'searxng');
    assert.equal(snap.searxngBaseUrl, 'https://sx');
    assert.deepEqual(Object.keys(snap).sort(), [
        'enabled', 'fetchEnabled', 'fetchMaxChars', 'preferStProxy', 'searchEnabled',
        'searchMaxResults', 'searchProvider', 'searchSummaryChars', 'searxngBaseUrl', 'timeoutMs',
    ].sort());
});

/* ------------------------------- 工具层 ------------------------------- */

test('web_fetch 工具：成功返回；缺服务 UNAVAILABLE；缺 url 归一 INVALID_ARGS', async () => {
    const { fetchImpl } = mockFetch(() => htmlResponse('<html><body>ok</body></html>'));
    const { ctx, tools } = setup({ config: { fetchImpl } });
    const tool = tools.get(WEB_FETCH_NAME);
    assert.ok(tool);
    const ok = await tool.execute({ url: 'https://example.com' });
    assert.equal(ok.ok, true);
    assert.equal(ok.via, 'st-visit');

    const noSvcCtx = createContext();
    new ToolsService(noSvcCtx);
    registerWebTools(noSvcCtx);
    const noSvc = await noSvcCtx.tools.get(WEB_FETCH_NAME).execute({ url: 'https://x.com' });
    assert.equal(noSvc.ok, false);
    assert.equal(noSvc.code, WEB_TOOLS_ERROR_CODES.UNAVAILABLE);

    const badArg = await tool.execute({});
    assert.equal(badArg.ok, false);
    assert.equal(badArg.code, WEB_TOOLS_ERROR_CODES.INVALID_ARGS);
});

test('web_search 工具：成功并透传 provider/limit', async () => {
    const { fetchImpl, requests } = mockFetch((url) => {
        if (url === '/api/search/serper') return jsonResponse({ organic: [{ title: 'S', link: 'https://s.com', snippet: 'x' }] });
        return jsonResponse({});
    });
    const { tools } = setup({ config: { fetchImpl } });
    const tool = tools.get(WEB_SEARCH_NAME);
    const r = await tool.execute({ query: 'q', provider: 'serper', limit: 3 });
    assert.equal(r.ok, true);
    assert.equal(r.provider, 'serper');
    assert.equal(requests[0].url, '/api/search/serper');
});

/* ------------------------------- mountDsh ------------------------------- */

test('mountDsh：默认注册两工具；webTool:false 不注册；禁用时工具返回 DISABLED', async () => {
    const ctx = mountDsh(createContext(), { webTool: true, webTools: { enabled: true } });
    assert.ok(ctx.tools.get(WEB_FETCH_NAME));
    assert.ok(ctx.tools.get(WEB_SEARCH_NAME));

    const ctxOff = mountDsh(createContext(), { webTool: false });
    assert.equal(ctxOff.tools.get(WEB_FETCH_NAME), null);
    assert.equal(ctxOff.tools.get(WEB_SEARCH_NAME), null);

    const ctxDisabled = mountDsh(createContext(), { webTools: { enabled: false } });
    const r = await ctxDisabled.tools.get(WEB_FETCH_NAME).execute({ url: 'https://x.com' });
    assert.equal(r.ok, false);
    assert.equal(r.code, WEB_TOOLS_ERROR_CODES.DISABLED);
});
