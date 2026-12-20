// tests/st-chat-write.test.js — 楼层写入共享内核（st_send_message 工具与楼层自动同步共用）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendMessageToStChat } from '../src/dsh/st-chat-write.js';

function makeHost(overrides = {}) {
    const chat = overrides.chat !== undefined
        ? overrides.chat
        : [{ mes: '开场白', is_user: false }, { mes: '你好', is_user: true }];
    const host = {
        chat,
        name1: '用户',
        name2: '助手',
        eventTypes: { MESSAGE_SENT: 'message_sent', USER_MESSAGE_RENDERED: 'user_message_rendered' },
        eventSource: { emit: async () => { host._emits += 1; } },
        addOneMessage: async (msg, opts) => { host._rendered = { msg, opts }; },
        saveChat: async () => { host._saved = true; },
        ...overrides,
    };
    host._emits = 0;
    return host;
}

test('正常 assistant 追加：push + 渲染 + 事件 + saveChat，返回正确楼层号', async () => {
    const host = makeHost();
    const res = await appendMessageToStChat(host, { text: '你好呀', role: 'assistant' });
    assert.equal(res.ok, true);
    assert.equal(res.index, 2);
    assert.equal(res.floor, 3);
    assert.equal(res.chatLength, 3);
    assert.equal(res.rendered, true);
    assert.equal(res.saved, true);
    assert.equal(res.events, 2);
    assert.equal(host.chat.length, 3);
    assert.equal(host.chat[2].mes, '你好呀');
    assert.equal(host.chat[2].is_user, false);
    assert.equal(host.chat[2].name, '助手');
    assert.equal(host._rendered.msg.mes, '你好呀');
    assert.equal(host._rendered.opts.scroll, true);
    assert.equal(host._saved, true);
});

test('role=user 时消息标记为用户并使用 name1', async () => {
    const host = makeHost();
    const res = await appendMessageToStChat(host, { text: '我是用户', role: 'user' });
    assert.equal(res.ok, true);
    assert.equal(host.chat[2].is_user, true);
    assert.equal(host.chat[2].name, '用户');
});

test('无宿主返回 ST_HOST_UNAVAILABLE', async () => {
    const res = await appendMessageToStChat(null, { text: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ST_HOST_UNAVAILABLE');
});

test('宿主无 chat 数组返回 ST_CHAT_UNAVAILABLE', async () => {
    const res = await appendMessageToStChat({}, { text: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ST_CHAT_UNAVAILABLE');
});

test('空文本返回 ST_SEND_EMPTY 且不 push', async () => {
    const host = makeHost();
    const res = await appendMessageToStChat(host, { text: '   ' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ST_SEND_EMPTY');
    assert.equal(host.chat.length, 2);
});

test('save=false 不调用 saveChat，saved=false', async () => {
    const host = makeHost();
    const res = await appendMessageToStChat(host, { text: 'x', save: false });
    assert.equal(res.ok, true);
    assert.equal(res.saved, false);
    assert.equal(host._saved, undefined);
});

test('addOneMessage 抛错时仍 push 并 saveChat，rendered=false 且带 renderWarning', async () => {
    const host = makeHost({ addOneMessage: async () => { throw new Error('render boom'); } });
    const res = await appendMessageToStChat(host, { text: 'x' });
    assert.equal(res.ok, true);
    assert.equal(res.rendered, false);
    assert.match(String(res.renderWarning), /render boom/);
    assert.equal(host.chat.length, 3);
    assert.equal(host._saved, true);
});

test('saveChat 抛错返回 ST_SEND_SAVE_FAILED，但消息已 push 且楼层号可用', async () => {
    const host = makeHost({ saveChat: async () => { throw new Error('save boom'); } });
    const res = await appendMessageToStChat(host, { text: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ST_SEND_SAVE_FAILED');
    assert.equal(res.index, 2);
    assert.equal(res.floor, 3);
    assert.equal(host.chat.length, 3);
});

test('无 addOneMessage 时回退 reloadCurrentChat 渲染', async () => {
    const host = makeHost({ addOneMessage: undefined, reloadCurrentChat: async () => { host._reloaded = true; } });
    const res = await appendMessageToStChat(host, { text: 'x' });
    assert.equal(res.ok, true);
    assert.equal(res.rendered, true);
    assert.equal(host._reloaded, true);
});

test('scroll=false 透传给渲染选项', async () => {
    const host = makeHost();
    await appendMessageToStChat(host, { text: 'x', scroll: false });
    assert.equal(host._rendered.opts.scroll, false);
});
