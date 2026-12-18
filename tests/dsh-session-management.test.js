// tests/dsh-session-management.test.js
// v0.8.0 多会话管理：重命名 / 置顶 / 归档 / 分叉 / 搜索 / 导出 / 排序 / 空会话过滤。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore, Session } from '../src/dsh/session.js';
import { PersistenceService, MemoryStorage } from '../src/dsh/persistence.js';
import { exportSessionText, safeSessionFileName } from '../src/dsh/session-export.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';

function setup(config = {}) {
    const ctx = createContext();
    const sessions = new SessionStore(ctx);
    const backend = new MemoryStorage();
    const persistence = new PersistenceService(ctx, { backend, debounceMs: 0, ...config });
    return { ctx, sessions, backend, persistence };
}

function makeSession(persistence, sessions, id, userText, assistantText) {
    const s = sessions.create(id);
    if (userText) s.append(SESSION_EVENTS.USER_MESSAGE, { content: userText });
    if (assistantText) s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: assistantText });
    persistence.saveSession(s);
    return s;
}

test('renameSession 写手动标题，后续 saveSession 不被首条消息派生覆盖', () => {
    const { sessions, persistence } = setup();
    const s = makeSession(persistence, sessions, 's1', '原始标题消息');
    assert.equal(persistence.getSummary('s1').title, '原始标题消息');

    const updated = persistence.renameSession('s1', '我的自定义标题');
    assert.equal(updated.title, '我的自定义标题');
    assert.equal(updated.manualTitle, true);

    // 模拟后续事件触发自动保存
    s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '新回复' });
    persistence.saveSession(s);
    assert.equal(persistence.getSummary('s1').title, '我的自定义标题');
    assert.equal(s.meta.title, '我的自定义标题');
});

test('renameSession 拒绝空标题与不存在的会话', () => {
    const { persistence } = setup();
    assert.equal(persistence.renameSession('nope', 'x'), null);
    const { sessions } = setup();
    makeSession(persistence, sessions, 's1', 'a');
    assert.equal(persistence.renameSession('s1', '   '), null);
});

test('置顶优先排序；归档默认隐藏、includeArchived 可查', () => {
    const { sessions, persistence } = setup();
    makeSession(persistence, sessions, 'sA', '会话 A');
    makeSession(persistence, sessions, 'sB', '会话 B');
    makeSession(persistence, sessions, 'sC', '会话 C');

    assert.equal(persistence.setPinned('sC', true), true);
    let list = persistence.listStored();
    assert.equal(list[0].id, 'sC', '置顶会话应排在最前');

    assert.equal(persistence.setArchived('sB', true), true);
    list = persistence.listStored();
    assert.deepEqual(list.map(x => x.id), ['sC', 'sA'], '归档会话默认排除，置顶仍优先');

    const withArchived = persistence.listStored({ includeArchived: true });
    assert.ok(withArchived.some(x => x.id === 'sB'));

    persistence.setArchived('sB', false);
    assert.ok(persistence.listStored().some(x => x.id === 'sB'));
});

test('latestStored 按更新时间取最近，不受置顶影响', () => {
    const { sessions, persistence } = setup();
    const oldPinned = makeSession(persistence, sessions, 'sOld', '旧会话');
    const fresh = makeSession(persistence, sessions, 'sNew', '新会话');
    // 让 sOld 置顶但更新时间更旧
    persistence.setPinned('sOld', true);
    persistence._index.find(x => x.id === 'sOld').updatedAt = 1000;
    persistence._index.find(x => x.id === 'sNew').updatedAt = 9000;
    persistence._writeIndex();

    assert.equal(persistence.latestStored().id, 'sNew');
    assert.equal(persistence.listStored()[0].id, 'sOld', '列表排序仍以置顶优先');
});

test('forkSession 深拷贝事件、新 id、记录 forkedFrom，且与源会话隔离', () => {
    const { sessions, persistence, backend } = setup();
    const source = makeSession(persistence, sessions, 's1', '源问题', '源回答');
    const fork = persistence.forkSession('s1');
    assert.ok(fork);
    assert.notEqual(fork.id, 's1');
    assert.equal(fork.events.length, source.events.length);
    assert.equal(fork.meta.forkedFrom, 's1');
    assert.match(fork.meta.title, /副本$/);

    // 修改分叉事件不影响源
    fork.events[0].data.content = '被修改';
    assert.equal(source.events[0].data.content, '源问题');
    assert.ok(backend.get(`st-dsh:session:${fork.id}`), '分叉会话应已持久化');

    // 自定义标题
    const fork2 = persistence.forkSession('s1', '我的分叉');
    assert.equal(fork2.meta.title, '我的分叉');
    assert.equal(fork2.meta.manualTitle, true);
});

test('searchStored 匹配标题/预览，并深度匹配助手消息内容', () => {
    const { sessions, persistence } = setup();
    makeSession(persistence, sessions, 's1', '计算器 6*7');
    makeSession(persistence, sessions, 's2', '今天天气如何');
    makeSession(persistence, sessions, 's3', '你好', '这里有 secret-keyword-xyz 内容');

    assert.deepEqual(persistence.searchStored('计算器').map(x => x.id), ['s1']);
    assert.deepEqual(persistence.searchStored('天气').map(x => x.id), ['s2']);
    assert.deepEqual(persistence.searchStored('secret-keyword-xyz').map(x => x.id), ['s3']);
    assert.equal(persistence.searchStored('不存在的关键词').length, 0);
    // 空查询返回默认列表
    assert.equal(persistence.searchStored('').length, 3);
});

test('空会话标记 empty 并被默认列表过滤，includeEmpty 可查', () => {
    const { sessions, persistence } = setup();
    const empty = sessions.create('sEmpty');
    persistence.saveSession(empty);
    assert.equal(persistence.getSummary('sEmpty').empty, true);
    assert.equal(persistence.listStored().some(x => x.id === 'sEmpty'), false);
    assert.ok(persistence.listStored({ includeEmpty: true }).some(x => x.id === 'sEmpty'));
});

test('exportSessionText 生成 Markdown/JSON，safeSessionFileName 清洗非法字符', () => {
    const ctx = createContext();
    const s = new Session('s1', { ctx, meta: { title: '我的会话' } });
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: '你好' });
    s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '世界' });

    const md = exportSessionText(s, 'md');
    assert.match(md, /# 我的会话/);
    assert.match(md, /你好/);
    assert.match(md, /世界/);

    const json = exportSessionText(s, 'json');
    const parsed = JSON.parse(json);
    assert.equal(parsed.id, 's1');
    assert.equal(parsed.events.length, 2);

    assert.equal(safeSessionFileName('a/b:c*d?', 's1', 'md'), 'a_b_c_d_s1.md');
    assert.match(safeSessionFileName('标题', 'abcdef123456', 'json'), /^标题_[a-z0-9]{8}\.json$/);
});

test('listStored() 无参旧调用兼容：返回数组且默认排除归档/空', () => {
    const { sessions, persistence } = setup();
    makeSession(persistence, sessions, 's1', '有消息');
    persistence.setArchived('s1', true);
    const result = persistence.listStored();
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 0);
});
