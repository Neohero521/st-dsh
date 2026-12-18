// tests/dsh-session.test.js — Session 追加日志与内存仓库测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { Session, SessionStore } from '../src/dsh/session.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';

test('Session append 递增 seq、带 surfaceOp 并广播 session/event', () => {
    const ctx = createContext();
    const events = [];
    ctx.on(SESSION_EVENTS.SESSION_EVENT, (session, event) => events.push(event));
    const session = new Session('s1', { ctx });
    session.append('user/message', { content: 'hi' });
    session.append('assistant/message', { content: 'hello' });
    assert.equal(session.seq, 2);
    assert.equal(events.length, 2);
    assert.equal(events[0].seq, 1);
    assert.equal(events[0].surfaceOp, 'append');
    assert.equal(events[1].surfaceOp, 'append');
});

test('deriveMessages 把 surface 事件投影为 system/user/assistant/tool 消息', () => {
    const session = new Session('s1');
    session.append('system/message', { content: 'sys' });
    session.append('user/message', { content: 'u' });
    session.append('assistant/message', { content: 'a', toolCalls: [{ name: 'echo' }] });
    session.append('tool/result', { name: 'echo', callId: 'c1', content: '{}' });
    const messages = session.deriveMessages();
    assert.deepEqual(messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);
    assert.equal(messages[2].tool_calls[0].name, 'echo');
    assert.equal(messages[3].tool_call_id, 'c1');
    assert.equal(messages[3].name, 'echo');
});

test('SessionStore create 幂等、get/list/dispose 正常', () => {
    const ctx = createContext();
    const store = new SessionStore(ctx);
    const first = store.create('a');
    assert.equal(store.get('a'), first);
    assert.equal(store.list().length, 1);
    assert.equal(store.create('a'), first);
    store.dispose('a');
    assert.equal(store.get('a'), null);
    assert.equal(store.list().length, 0);
});
