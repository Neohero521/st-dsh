// tests/dsh-persistence.test.js — 会话持久化（内存后端 + 服务 + 恢复）测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore, Session } from '../src/dsh/session.js';
import { PersistenceService, MemoryStorage, summarizeTitle } from '../src/dsh/persistence.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';

function setup(config = {}) {
    const ctx = createContext();
    const sessions = new SessionStore(ctx);
    const backend = new MemoryStorage();
    const persistence = new PersistenceService(ctx, { backend, debounceMs: 0, ...config });
    return { ctx, sessions, backend, persistence };
}

test('MemoryStorage 基本读写删', () => {
    const b = new MemoryStorage();
    b.set('a', '1');
    assert.equal(b.get('a'), '1');
    b.remove('a');
    assert.equal(b.get('a'), null);
});

test('summarizeTitle 取首条用户消息并截断', () => {
    const s = new Session('s1');
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: '  你好 世界  ' });
    assert.equal(summarizeTitle(s), '你好 世界');
    const long = new Session('s2');
    long.append(SESSION_EVENTS.USER_MESSAGE, { content: 'a'.repeat(60) });
    assert.equal(summarizeTitle(long).length, 25); // 24 + 省略号
    assert.equal(summarizeTitle(new Session('s3')), '新会话');
});

test('PersistenceService 订阅 session/event 自动保存并维护索引', () => {
    const { ctx, sessions, persistence, backend } = setup();
    const session = sessions.create('sess_1', { title: '测试会话' });
    session.append(SESSION_EVENTS.USER_MESSAGE, { content: '第一条任务' });
    session.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '收到' });

    const raw = backend.get('st-dsh:session:sess_1');
    assert.ok(raw, '会话 JSON 应已写入后端');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.events.length, 2);
    const index = persistence.listStored();
    assert.equal(index.length, 1);
    assert.equal(index[0].id, 'sess_1');
    assert.equal(index[0].title, '第一条任务');
    assert.equal(index[0].messageCount, 2);
});

test('loadSession 重建并放回内存仓库，可继续 deriveMessages', () => {
    const { ctx, sessions, persistence } = setup();
    const session = sessions.create('sess_2');
    session.append(SESSION_EVENTS.USER_MESSAGE, { content: '持久化恢复' });
    session.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '好的' });

    // 模拟刷新：清空内存仓库
    sessions.dispose('sess_2');
    assert.equal(sessions.get('sess_2'), null);

    const restored = persistence.loadSession('sess_2');
    assert.ok(restored);
    assert.equal(restored.events.length, 2);
    assert.equal(sessions.get('sess_2'), restored);
    const msgs = restored.deriveMessages();
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].content, '持久化恢复');
});

test('deleteSession 同时删除后端数据、索引与内存会话', () => {
    const { sessions, persistence, backend } = setup();
    const session = sessions.create('sess_3');
    session.append(SESSION_EVENTS.USER_MESSAGE, { content: '待删除' });
    assert.ok(backend.get('st-dsh:session:sess_3'));
    persistence.deleteSession('sess_3');
    assert.equal(backend.get('st-dsh:session:sess_3'), null);
    assert.equal(persistence.listStored().length, 0);
    assert.equal(sessions.get('sess_3'), null);
});

test('Session.fromStored 回填 seq 且不重复广播', () => {
    const ctx = createContext();
    const events = [];
    ctx.on(SESSION_EVENTS.SESSION_EVENT, () => events.push(1));
    const restored = Session.fromStored({
        id: 'sess_4',
        meta: { title: 'x' },
        events: [
            { type: 'user/message', seq: 1, time: 1, data: { content: 'a' } },
            { type: 'assistant/message', seq: 2, time: 2, data: { content: 'b' } },
        ],
    }, ctx);
    assert.equal(restored.seq, 2);
    assert.equal(restored.events.length, 2);
    assert.equal(events.length, 0, '恢复不应触发 append 广播');
});

test('debounceMs>0 时合并连续事件为一次写盘', async () => {
    const { sessions, persistence, backend } = setup({ debounceMs: 30 });
    const session = sessions.create('sess_5');
    session.append(SESSION_EVENTS.USER_MESSAGE, { content: 'a' });
    session.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'b' });
    assert.equal(backend.get('st-dsh:session:sess_5'), null, '防抖窗口内尚未写盘');
    await new Promise(r => setTimeout(r, 60));
    assert.ok(backend.get('st-dsh:session:sess_5'));
});
