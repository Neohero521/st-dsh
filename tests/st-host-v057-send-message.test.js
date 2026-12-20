// tests/st-host-v057-send-message.test.js
// v0.57.0 楼层写入修复：st_send_message 完整 push→addOneMessage→saveChat→返回 index/floor，
// 根治“AI 报全是 0 楼 / 消息没真正写进酒馆角色卡聊天”。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';

function makeHost(overrides = {}) {
    const calls = { rendered: [], saveChat: 0, events: [], reload: 0 };
    const host = {
        name1: '用户',
        name2: '艾拉',
        chatId: 'current-chat',
        chat: [
            { is_user: false, name: '艾拉', mes: '开场白', send_date: new Date() },
            { is_user: true, name: '用户', mes: '你好', send_date: new Date() },
        ],
        eventTypes: { MESSAGE_SENT: 'message_sent', USER_MESSAGE_RENDERED: 'user_message_rendered' },
        eventSource: { emit: async (name, idx) => { calls.events.push({ name, idx }); } },
        addOneMessage: async (m) => { calls.rendered.push(m); },
        saveChat: async () => { calls.saveChat += 1; },
        reloadCurrentChat: async () => { calls.reload += 1; },
        ...overrides,
    };
    host._calls = calls;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}

test('st_send_message assistant 追加：push+渲染+保存，返回真实 index/floor，不重复 push', async () => {
    const host = makeHost();
    const before = host.chat.length; // 2
    const r = await setup(host).get('st_send_message').execute({ text: '你好呀' });
    assert.equal(r.ok, true);
    assert.equal(r.role, 'assistant');
    assert.equal(r.index, before); // 2（chat 数组 0-based 下标）
    assert.equal(r.floor, before + 1); // 3（酒馆 UI 楼层号）
    assert.equal(r.chatLength, before + 1);
    assert.equal(r.rendered, true);
    assert.equal(r.saved, true);
    assert.equal(r.name, '艾拉');
    assert.equal(host.chat.length, before + 1, '只 push 一次，不得重复');
    const msg = host.chat[before];
    assert.equal(msg.mes, '你好呀');
    assert.equal(msg.is_user, false);
    assert.equal(msg.name, '艾拉');
    assert.ok(msg.send_date);
    assert.equal(host._calls.rendered[0], msg);
    assert.equal(host._calls.saveChat, 1);
    assert.ok(host._calls.events.some((e) => e.name === 'message_sent' && e.idx === before));
    assert.ok(host._calls.events.some((e) => e.name === 'user_message_rendered' && e.idx === before));
});

test('st_send_message role=user 写为用户消息并使用 name1', async () => {
    const host = makeHost();
    const r = await setup(host).get('st_send_message').execute({ text: '我是用户', role: 'user' });
    assert.equal(r.ok, true);
    assert.equal(r.role, 'user');
    assert.equal(r.floor, 3);
    const msg = host.chat[host.chat.length - 1];
    assert.equal(msg.is_user, true);
    assert.equal(msg.name, '用户');
});

test('st_send_message 无打开聊天返回 ST_CHAT_UNAVAILABLE，不渲染不保存', async () => {
    const host = makeHost({ chat: null });
    const r = await setup(host).get('st_send_message').execute({ text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CHAT_UNAVAILABLE');
    assert.equal(host._calls.rendered.length, 0);
    assert.equal(host._calls.saveChat, 0);
});

test('st_send_message 无 addOneMessage 时回退 reloadCurrentChat 渲染', async () => {
    const host = makeHost({ addOneMessage: undefined });
    const r = await setup(host).get('st_send_message').execute({ text: 'x' });
    assert.equal(r.ok, true);
    assert.equal(r.rendered, true);
    assert.equal(host._calls.reload, 1);
    assert.equal(host._calls.saveChat, 1);
});

test('st_send_message saveChat 失败返回 ST_SEND_SAVE_FAILED 且消息已 push', async () => {
    const host = makeHost({ saveChat: async () => { throw new Error('disk full'); } });
    const before = host.chat.length;
    const r = await setup(host).get('st_send_message').execute({ text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_SEND_SAVE_FAILED');
    assert.equal(r.index, before);
    assert.equal(r.floor, before + 1);
    assert.equal(host.chat.length, before + 1, '已 push 的消息保留');
});

test('st_send_message save=false 不调用 saveChat，saved=false', async () => {
    const host = makeHost();
    const r = await setup(host).get('st_send_message').execute({ text: 'x', save: false });
    assert.equal(r.ok, true);
    assert.equal(r.saved, false);
    assert.equal(host._calls.saveChat, 0);
});

test('st_send_message addOneMessage 抛错时渲染降级为 warning，仍 push+save', async () => {
    const host = makeHost({ addOneMessage: async () => { throw new Error('render boom'); } });
    const r = await setup(host).get('st_send_message').execute({ text: 'x' });
    assert.equal(r.ok, true);
    assert.equal(r.rendered, false);
    assert.match(String(r.renderWarning), /render boom/);
    assert.equal(host._calls.saveChat, 1);
    assert.equal(host.chat.length, 3);
});

test('宿主缺失时 st_send_message 返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    const r = await registry.get('st_send_message').execute({ text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});
