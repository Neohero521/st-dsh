// tests/dsh-session-query.test.js — P1-5 会话结构化查询 + 跨会话引用
// 覆盖：摘要归一/消息投影/片段检索/引用文本/排序纯函数；Service 内存+持久化合并、深度搜索、引用；
// session_search/read/reference 只读工具与缺服务/缺参/不存在；mountDsh 接线开关。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import { SessionStore } from '../src/dsh/session.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';
import {
    SessionQueryService, SessionQueryError, SESSION_QUERY_ERROR_CODES,
    normalizeSessionSummary, sessionMessages, searchSessionMessages,
    buildSessionReferenceText, rankSessionSummaries,
} from '../src/dsh/session-query.js';
import { registerSessionQueryTools, SESSION_SEARCH_NAME, SESSION_READ_NAME, SESSION_REFERENCE_NAME } from '../src/tools/session-query.js';
import { mountDsh } from '../src/dsh/index.js';

function setup({ config = {}, registerTool = true, withStore = true } = {}) {
    const ctx = createContext();
    new ToolsService(ctx);
    if (withStore) new SessionStore(ctx);
    const sessionQuery = new SessionQueryService(ctx, { enabled: true, ...config });
    if (registerTool) registerSessionQueryTools(ctx);
    return { ctx, tools: ctx.tools, sessions: ctx.sessions, sessionQuery };
}

function seedSession(store, id, title, messages = []) {
    const s = store.create(id, { title });
    for (const m of messages) {
        const type = m.role === 'user' ? SESSION_EVENTS.USER_MESSAGE
            : m.role === 'assistant' ? SESSION_EVENTS.ASSISTANT_MESSAGE
                : m.role === 'tool' ? SESSION_EVENTS.TOOL_RESULT
                    : SESSION_EVENTS.SYSTEM_MESSAGE;
        s.append(type, {
            content: m.content,
            ...(m.role === 'tool' ? { name: m.name || 'tool', callId: m.callId || `c_${Math.random().toString(36).slice(2)}` } : {}),
        });
    }
    return s;
}

/* ------------------------------- 纯函数 ------------------------------- */

test('normalizeSessionSummary：Session 实例与索引摘要两种形态', () => {
    const session = { id: 's1', meta: { title: '标题', updatedAt: 100, pinned: true }, events: [{ type: 'x' }] };
    const a = normalizeSessionSummary(session);
    assert.equal(a.id, 's1');
    assert.equal(a.title, '标题');
    assert.equal(a.pinned, true);
    assert.equal(a.messageCount, 1);
    const b = normalizeSessionSummary({ id: 's2', title: '索引', preview: 'pv', archived: true });
    assert.equal(b.archived, true);
    assert.equal(b.preview, 'pv');
    assert.equal(normalizeSessionSummary(null), null);
});

test('sessionMessages：角色过滤、includeTool、limit 最近 N、截断', () => {
    const { sessions } = setup();
    const s = seedSession(sessions, 's1', 't', [
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'tool', content: 'tool1' },
        { role: 'user', content: 'u2' },
    ]);
    const all = sessionMessages(s, { limit: 10, includeTool: true });
    assert.deepEqual(all.map((m) => m.role), ['user', 'assistant', 'tool', 'user']);
    const noTool = sessionMessages(s, { limit: 10 });
    assert.ok(!noTool.some((m) => m.role === 'tool'));
    const onlyUser = sessionMessages(s, { roles: ['user'] });
    assert.deepEqual(onlyUser.map((m) => m.content), ['u1', 'u2']);
    const lastTwo = sessionMessages(s, { limit: 2, includeTool: true });
    assert.equal(lastTwo.length, 2);
    const clipped = sessionMessages(s, { maxCharsPerMessage: 1 });
    assert.ok(clipped[0].content.endsWith('…'));
});

test('searchSessionMessages：命中片段与无命中', () => {
    const { sessions } = setup();
    const s = seedSession(sessions, 's1', 't', [
        { role: 'user', content: '请解释量子纠缠的基本概念' },
        { role: 'assistant', content: '量子纠缠是一种物理现象' },
    ]);
    const hits = searchSessionMessages(s, '量子');
    assert.equal(hits.length, 2);
    assert.match(hits[0].snippet, /量子纠缠/);
    assert.equal(searchSessionMessages(s, '不存在的词xyz').length, 0);
    assert.equal(searchSessionMessages(s, '').length, 0);
});

test('buildSessionReferenceText：summary/messages/search 三模式与封顶', () => {
    const { sessions } = setup();
    const s = seedSession(sessions, 's1', '旧会话', [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好，有什么可以帮你' },
        { role: 'tool', content: '工具噪声' },
    ]);
    const summary = buildSessionReferenceText(s, { mode: 'summary' });
    assert.match(summary.text, /历史会话引用：旧会话/);
    assert.match(summary.text, /\[user\] 你好/);
    assert.ok(!summary.text.includes('工具噪声')); // summary 不含 tool
    const messages = buildSessionReferenceText(s, { mode: 'messages', includeTool: true });
    assert.ok(messages.text.includes('工具噪声'));
    const search = buildSessionReferenceText(s, { mode: 'search', query: '你好' });
    assert.match(search.text, /你好/);
    const none = buildSessionReferenceText(s, { mode: 'search', query: 'zzz' });
    assert.match(none.text, /未在该会话中检索到/);
    const capped = buildSessionReferenceText(s, { mode: 'messages', maxChars: 20 });
    assert.equal(capped.truncated, true);
});

test('rankSessionSummaries：无查询置顶+时间，查询标题命中优先', () => {
    const items = [
        { id: 'a', title: '普通', updatedAt: 100 },
        { id: 'b', title: '普通', updatedAt: 300, pinned: true },
        { id: 'c', title: '量子笔记', updatedAt: 50 },
    ];
    const sorted = rankSessionSummaries(items, '');
    assert.equal(sorted[0].id, 'b'); // 置顶优先
    const searched = rankSessionSummaries(items, '量子');
    assert.equal(searched[0].id, 'c'); // 标题命中加权
});

/* ------------------------------- Service ------------------------------- */

test('listSessions：内存会话列出、归档/空过滤、limit', () => {
    const { sessionQuery, sessions } = setup();
    seedSession(sessions, 's1', '会话一', [{ role: 'user', content: 'hi' }]);
    seedSession(sessions, 's2', '会话二', [{ role: 'user', content: 'hi' }]);
    sessions.create('s3', { title: '空会话' });
    sessions.create('s4', { title: '归档', archived: true });
    assert.equal(sessionQuery.listSessions({ limit: 10 }).length, 2); // 排除空与归档
    assert.equal(sessionQuery.listSessions({ includeEmpty: true, includeArchived: true }).length, 4);
    assert.equal(sessionQuery.listSessions({ limit: 1 }).length, 1);
});

test('listSessions：合并持久化索引与内存会话（去重）', () => {
    const { ctx, sessionQuery, sessions } = setup();
    seedSession(sessions, 's1', '内存标题', [{ role: 'user', content: 'hi' }]);
    ctx.service('persistence', {
        listStored: () => [
            { id: 'p1', title: '持久会话', preview: 'pv', updatedAt: 2000, pinned: false, archived: false, empty: false },
            { id: 's1', title: '索引旧标题', preview: 'old', updatedAt: 1000, pinned: false, archived: false, empty: false },
        ],
        getSummary: (id) => null,
        loadSession: () => null,
    });
    const list = sessionQuery.listSessions({ includeEmpty: true });
    const ids = list.map((s) => s.id);
    assert.ok(ids.includes('p1'));
    assert.ok(ids.includes('s1'));
    assert.equal(list.filter((s) => s.id === 's1').length, 1); // 去重
});

test('getSession：内存优先，回退 persistence.loadSession', () => {
    const { ctx, sessionQuery, sessions } = setup();
    const mem = seedSession(sessions, 's1', '内存', [{ role: 'user', content: 'x' }]);
    assert.equal(sessionQuery.getSession('s1'), mem);
    const fake = { id: 'p2', meta: { title: '持久' }, events: [] };
    ctx.service('persistence', { listStored: () => [], getSummary: () => null, loadSession: (id) => (id === 'p2' ? fake : null) });
    assert.equal(sessionQuery.getSession('p2'), fake);
    assert.equal(sessionQuery.getSession('nope'), null);
});

test('readSession：返回结构化消息', () => {
    const { sessionQuery, sessions } = setup();
    seedSession(sessions, 's1', 't', [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }]);
    const r = sessionQuery.readSession('s1', { limit: 10 });
    assert.equal(r.title, 't');
    assert.equal(r.messages.length, 2);
    assert.equal(sessionQuery.readSession('missing'), null);
});

test('searchSessions：无持久化时全量候选深度匹配消息内容', () => {
    const { sessionQuery, sessions } = setup();
    seedSession(sessions, 's1', '笔记A', [{ role: 'user', content: '讨论量子纠缠' }]);
    seedSession(sessions, 's2', '笔记B', [{ role: 'user', content: '今天天气不错' }]);
    const hits = sessionQuery.searchSessions('量子纠缠');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].sessionId, 's1');
    assert.match(hits[0].matches[0].snippet, /量子纠缠/);
    assert.deepEqual(sessionQuery.searchSessions(''), []);
});

test('referenceSession：成功生成引用文本，不存在抛 NOT_FOUND', () => {
    const { sessionQuery, sessions } = setup();
    seedSession(sessions, 's1', '旧会话', [{ role: 'user', content: '记住这个' }]);
    const ref = sessionQuery.referenceSession('s1', { mode: 'summary' });
    assert.equal(ref.ok, true);
    assert.equal(ref.mode, 'summary');
    assert.match(ref.text, /旧会话/);
    assert.throws(() => sessionQuery.referenceSession('missing'), (e) => e.code === SESSION_QUERY_ERROR_CODES.NOT_FOUND);
});

/* ------------------------------- 工具 ------------------------------- */

test('session_search 工具：跨会话/单会话/缺参/缺服务', async () => {
    const { tools, sessions } = setup();
    seedSession(sessions, 's1', 'A', [{ role: 'user', content: '量子纠缠' }]);
    seedSession(sessions, 's2', 'B', [{ role: 'user', content: '无关内容' }]);
    const search = tools.get(SESSION_SEARCH_NAME);
    const ok = await search.execute({ query: '量子' }, {});
    assert.equal(ok.ok, true);
    assert.equal(ok.sessions.length, 1);
    const one = await search.execute({ query: '量子', session_id: 's1' }, {});
    assert.equal(one.ok, true);
    assert.equal(one.session_id, 's1');
    const bad = await search.execute({ query: '' }, {});
    assert.equal(bad.ok, false);
    assert.equal(bad.code, SESSION_QUERY_ERROR_CODES.INVALID_ARGS);

    // 缺服务
    const ctx2 = createContext();
    new ToolsService(ctx2);
    registerSessionQueryTools(ctx2);
    const noSvc = await ctx2.tools.get(SESSION_SEARCH_NAME).execute({ query: 'x' }, {});
    assert.equal(noSvc.ok, false);
    assert.equal(noSvc.code, SESSION_QUERY_ERROR_CODES.UNAVAILABLE);
});

test('session_read 工具：成功/缺 id/不存在', async () => {
    const { tools, sessions } = setup();
    seedSession(sessions, 's1', 't', [{ role: 'user', content: 'q' }]);
    const read = tools.get(SESSION_READ_NAME);
    const ok = await read.execute({ session_id: 's1' }, {});
    assert.equal(ok.ok, true);
    assert.equal(ok.session.messages.length, 1);
    const noId = await read.execute({}, {});
    assert.equal(noId.ok, false);
    const missing = await read.execute({ session_id: 'x' }, {});
    assert.equal(missing.ok, false);
    assert.equal(missing.code, SESSION_QUERY_ERROR_CODES.NOT_FOUND);
});

test('session_reference 工具：成功/不存在返回业务失败', async () => {
    const { tools, sessions } = setup();
    seedSession(sessions, 's1', 't', [{ role: 'user', content: 'q' }]);
    const ref = tools.get(SESSION_REFERENCE_NAME);
    const ok = await ref.execute({ session_id: 's1', mode: 'summary' }, {});
    assert.equal(ok.ok, true);
    assert.match(ok.text, /t/);
    const missing = await ref.execute({ session_id: 'x' }, {});
    assert.equal(missing.ok, false);
    assert.equal(missing.code, SESSION_QUERY_ERROR_CODES.NOT_FOUND);
});

test('mountDsh 接线：sessionQueryTool 开关控制三个只读工具', () => {
    const on = mountDsh(createContext(), { sessionQuery: { enabled: false }, sessionQueryTool: true });
    assert.ok(on.tools.get(SESSION_SEARCH_NAME));
    assert.ok(on.tools.get(SESSION_READ_NAME));
    assert.ok(on.tools.get(SESSION_REFERENCE_NAME));
    const off = mountDsh(createContext(), { sessionQuery: { enabled: false }, sessionQueryTool: false });
    assert.equal(off.tools.get(SESSION_SEARCH_NAME), null);
    assert.equal(off.tools.get(SESSION_READ_NAME), null);
    assert.equal(off.tools.get(SESSION_REFERENCE_NAME), null);
});
