// tests/st-host-v022-api-request.test.js
// v0.22.0 通用同源 /api 请求逃生舱：纯函数护栏 + st_api_request 执行器。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeApiPath, normalizeApiMethod, normalizeApiBody, classifyApiEndpoint,
    normalizeApiRequestArgs, redactJson, projectApiResponse,
    API_RESPONSE_MAX_CHARS,
} from '../src/dsh/st-api-read.js';

function jsonResponse(body, { status = 200, statusText = 'OK' } = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        text: async () => text,
    };
}

function makeHost({ response, fetchImpl, headers } = {}) {
    const calls = { fetch: [] };
    const http = fetchImpl || (async (url, init) => {
        calls.fetch.push({ url, init });
        return response || jsonResponse({ ok: true });
    });
    const host = {
        fetch: (...a) => http(...a),
        getRequestHeaders: () => headers || { 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' },
    };
    host._calls = calls;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}

async function callDirect(host, args) {
    const registry = setup(host);
    return registry.get('st_api_request').execute(args);
}

// ---------- 路径护栏 ----------

test('路径：合法同源 /api 与 query 通过', () => {
    assert.equal(normalizeApiPath('/api/characters/all').ok, true);
    const q = normalizeApiPath('/api/chats/get?id=1&name=a%20b');
    assert.equal(q.ok, true);
    assert.equal(q.pathname, '/api/chats/get');
    assert.equal(q.query, '?id=1&name=a%20b');
});

test('路径：拒绝空、非 /api、绝对 URL、协议相对、反斜杠、穿越、fragment、超长', () => {
    const bad = [
        '', '   ', '/', '/api', '/api/', '/health', 'https://evil.example/api/x',
        'http://localhost:8000/api/x', '//evil.example/api/x', '/api/../etc/passwd',
        '/api/characters/..%2f..%2fsettings', '/api\\characters', '/api/x#frag',
        '/api/' + 'a'.repeat(2100),
    ];
    for (const p of bad) {
        const r = normalizeApiPath(p);
        assert.equal(r.ok, false, `应拒绝路径：${JSON.stringify(p)}`);
        assert.ok(r.error, '需返回错误码');
    }
});

test('路径：query 内允许出现 URL 形态参数值（只校验 pathname）', () => {
    const r = normalizeApiPath('/api/extensions/proxy?target=https%3A%2F%2Fexample.com');
    assert.equal(r.ok, true);
});

// ---------- 方法 / body ----------

test('方法：默认 POST、大小写归一；PUT/DELETE 等拒绝', () => {
    assert.deepEqual(normalizeApiMethod(undefined), { ok: true, method: 'POST' });
    assert.equal(normalizeApiMethod('get').method, 'GET');
    for (const m of ['PUT', 'DELETE', 'PATCH', 'HEAD']) {
        assert.equal(normalizeApiMethod(m).ok, false, `${m} 应拒绝`);
    }
});

test('body：GET 不允许非空 body；POST 必须 JSON 对象/数组；拒绝原型键/函数/循环/超大', () => {
    assert.equal(normalizeApiBody('GET', undefined).ok, true);
    assert.equal(normalizeApiBody('GET', { a: 1 }).ok, false);
    assert.equal(normalizeApiBody('POST', 'str').ok, false);
    assert.equal(normalizeApiBody('POST', 42).ok, false);
    assert.equal(normalizeApiBody('POST', { a: 1 }).ok, true);
    assert.equal(normalizeApiBody('POST', [1, 2]).ok, true);

    const proto = JSON.parse('{"__proto__":{"x":1}}');
    assert.equal(normalizeApiBody('POST', proto).error, 'FORBIDDEN_PATH');

    const cyclic = {}; cyclic.self = cyclic;
    assert.equal(normalizeApiBody('POST', cyclic).ok, false);
    assert.equal(normalizeApiBody('POST', { fn: () => {} }).ok, false);
    assert.equal(normalizeApiBody('POST', { big: 'x'.repeat(1_000_001) }).ok, false);
});

// ---------- 危险分级 ----------

test('分级：删除/密钥/设置全量保存标记；查询端点标记 likely-read', () => {
    assert.equal(classifyApiEndpoint('POST', '/api/characters/delete').danger, 'destructive');
    assert.ok(classifyApiEndpoint('POST', '/api/characters/delete').tags.includes('destructive'));
    assert.equal(classifyApiEndpoint('POST', '/api/secrets/write').danger, 'sensitive');
    assert.equal(classifyApiEndpoint('POST', '/api/settings/save').danger, 'sensitive');
    const list = classifyApiEndpoint('POST', '/api/characters/all');
    assert.equal(list.likelyReadOnly, true);
    assert.equal(list.danger, 'normal');
});

test('入参总校验：note 截断到 500，默认值齐全', () => {
    const r = normalizeApiRequestArgs({ path: '/api/x/get', note: 'n'.repeat(600) });
    assert.equal(r.ok, true);
    assert.equal(r.method, 'POST');
    assert.equal(r.note.length, 500);
    assert.equal(r.bodyJson, '{}');
});

// ---------- 脱敏 / 截断 ----------

test('脱敏：凭证复合键递归掩码；世界书 key 数组与 max_tokens 等业务字段保留', () => {
    const out = redactJson({
        api_key: 'sk-xxx',
        nested: { authorization: 'Bearer y', access_token: 't', name: '保留' },
        entries: [{ key: ['关键词1', '关键词2'], content: '正文' }],
        max_tokens: 4096,
        temperature: 0.7,
        list: [{ password: 'p' }, { ok: 1 }],
    });
    assert.equal(out.api_key, '***REDACTED***');
    assert.equal(out.nested.authorization, '***REDACTED***');
    assert.equal(out.nested.access_token, '***REDACTED***');
    assert.equal(out.nested.name, '保留');
    assert.deepEqual(out.entries[0].key, ['关键词1', '关键词2']);
    assert.equal(out.max_tokens, 4096);
    assert.equal(out.temperature, 0.7);
    assert.equal(out.list[0].password, '***REDACTED***');
    assert.equal(out.list[1].ok, 1);
});

test('响应投影：JSON 解析脱敏；非 JSON 走文本；超长截断', () => {
    const j = projectApiResponse(JSON.stringify({ data: 1, api_key: 'k' }));
    assert.equal(j.format, 'json');
    assert.equal(j.data.data, 1);
    assert.equal(j.data.api_key, '***REDACTED***');

    const t = projectApiResponse('plain text');
    assert.equal(t.format, 'text');
    assert.equal(t.text, 'plain text');

    const huge = projectApiResponse(JSON.stringify({ blob: 'x'.repeat(API_RESPONSE_MAX_CHARS + 100) }));
    assert.equal(huge.truncated, true);
    assert.equal(huge.format, 'json-truncated');
    assert.ok(huge.text.includes('[响应已截断]'));
});

// ---------- 执行器 ----------

test('执行器：GET 不带 body 且带官方头，返回结构化 JSON', async () => {
    const host = makeHost({ response: jsonResponse({ count: 2 }) });
    const r = await callDirect(host, { method: 'GET', path: '/api/characters/all' });
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.equal(r.data.count, 2);
    assert.equal(r.method, 'GET');
    assert.equal(r.path, '/api/characters/all');
    const call = host._calls.fetch[0];
    assert.equal(call.url, '/api/characters/all');
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.body, undefined);
    assert.equal(call.init.headers['X-CSRF-Token'], 'tok');
});

test('执行器：POST 序列化 body 并透传 note/分级', async () => {
    const host = makeHost({ response: jsonResponse({ ok: true }) });
    const r = await callDirect(host, {
        path: '/api/characters/delete',
        body: { avatar_url: 'a.png' },
        note: '删除临时角色',
    });
    assert.equal(r.ok, true);
    assert.equal(r.danger, 'destructive');
    assert.equal(r.requestNote, '删除临时角色');
    const init = host._calls.fetch[0].init;
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { avatar_url: 'a.png' });
});

test('执行器：HTTP 500 返回 ok:false + ST_API_HTTP_ERROR 与错误体', async () => {
    const host = makeHost({ response: jsonResponse({ error: 'boom' }, { status: 500, statusText: 'Internal' }) });
    const r = await callDirect(host, { path: '/api/x/save', body: {} });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_API_HTTP_ERROR');
    assert.equal(r.status, 500);
    assert.equal(r.data.error, 'boom');
});

test('执行器：非法路径/方法/body 不发起 fetch', async () => {
    const host = makeHost();
    const r1 = await callDirect(host, { path: 'https://evil.example/x' });
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'API_PATH_OUT_OF_SCOPE');
    const r2 = await callDirect(host, { path: '/api/x', method: 'DELETE' });
    assert.equal(r2.error, 'API_METHOD_NOT_ALLOWED');
    const r3 = await callDirect(host, { method: 'GET', path: '/api/x', body: { a: 1 } });
    assert.equal(r3.error, 'API_GET_WITH_BODY');
    assert.equal(host._calls.fetch.length, 0);
});

test('执行器：无 fetch / 网络 reject 分别结构化降级', async () => {
    const registry = new ToolRegistry();
    const savedFetch = globalThis.fetch;
    globalThis.fetch = undefined;
    try {
        registerStHostTools({ tools: registry }, { getHost: () => ({ getRequestHeaders: () => ({}) }) });
        const noFetch = await registry.get('st_api_request').execute({ path: '/api/x/all' });
        assert.equal(noFetch.ok, false);
        assert.equal(noFetch.error, 'ST_HTTP_UNAVAILABLE');
    } finally {
        globalThis.fetch = savedFetch;
    }

    const host = makeHost({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    const net = await callDirect(host, { path: '/api/x/all' });
    assert.equal(net.ok, false);
    assert.equal(net.error, 'ST_API_REQUEST_ERROR');
});

test('执行器：成功响应中的密钥同样被掩码', async () => {
    const host = makeHost({ response: jsonResponse({ api_key: 'leak', settings: { token: 't' } }) });
    const r = await callDirect(host, { path: '/api/settings/get', body: {} });
    assert.equal(r.ok, true);
    assert.equal(r.data.api_key, '***REDACTED***');
    assert.equal(r.data.settings.token, '***REDACTED***');
});

test('执行器：工具注册为 high 风险（强制审批）', async () => {
    const registry = setup(makeHost());
    const tool = registry.get('st_api_request');
    assert.equal(tool.risk, 'high');
    assert.match(tool.description, /审批/);
});
