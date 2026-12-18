// tests/st-bridge.test.js
// v0.12.0 酒馆事件桥接：纯状态归约 + 浏览器侧订阅/解绑/快照合并。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createInitialStState,
    reduceStBridgeEvent,
    snapshotToBridgeState,
    createStBridge,
    ST_BRIDGE_EVENTS,
} from '../src/ui/st-bridge.js';

function makeEventSource() {
    const listeners = new Map();
    return {
        listeners,
        on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
        },
        removeListener(event, fn) {
            listeners.get(event)?.delete(fn);
        },
        emit(event, data) {
            for (const fn of listeners.get(event) || []) fn(data);
        },
        count(event) { return listeners.get(event)?.size || 0; },
    };
}

function makeHost(eventSource, overrides = {}) {
    return {
        eventSource,
        eventTypes: {
            APP_READY: 'app_ready',
            APP_INITIALIZED: 'app_initialized',
            CHAT_CHANGED: 'chat_id_changed',
            MESSAGE_SENT: 'message_sent',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_DELETED: 'message_deleted',
            GENERATION_STARTED: 'generation_started',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            STREAM_TOKEN_RECEIVED: 'stream_token_received',
        },
        characters: [{ name: '艾拉' }],
        characterId: 0,
        chat: [{ mes: 'a' }, { mes: 'b' }],
        mainApi: 'openai',
        getCurrentChatId: () => 'c1',
        getChatCompletionModel: () => 'm1',
        getWorldInfoNames: () => [],
        ...overrides,
    };
}

test('reduceStBridgeEvent 维护生成/流式状态与事件计数', () => {
    let s = createInitialStState();
    s = reduceStBridgeEvent(s, ST_BRIDGE_EVENTS.GENERATION_STARTED);
    assert.equal(s.generating, true);
    assert.equal(s.streaming, false);
    assert.equal(s.eventCount, 1);
    assert.equal(s.lastEvent, 'generation_started');

    s = reduceStBridgeEvent(s, ST_BRIDGE_EVENTS.STREAM_TOKEN);
    assert.equal(s.streaming, true);
    assert.equal(s.generating, true);

    s = reduceStBridgeEvent(s, ST_BRIDGE_EVENTS.GENERATION_ENDED);
    assert.equal(s.generating, false);
    assert.equal(s.streaming, false);

    s = reduceStBridgeEvent(s, ST_BRIDGE_EVENTS.GENERATION_STARTED);
    s = reduceStBridgeEvent(s, ST_BRIDGE_EVENTS.GENERATION_STOPPED);
    assert.equal(s.generating, false);
});

test('reduceStBridgeEvent 聊天/消息事件标记 needsRefresh', () => {
    const s = reduceStBridgeEvent(createInitialStState(), ST_BRIDGE_EVENTS.CHAT_CHANGED);
    assert.equal(s.needsRefresh, true);
    const s2 = reduceStBridgeEvent(createInitialStState(), ST_BRIDGE_EVENTS.MESSAGE_RECEIVED);
    assert.equal(s2.needsRefresh, true);
});

test('snapshotToBridgeState 合并快照并保留生成态', () => {
    const prev = { ...createInitialStState(), generating: true };
    const merged = snapshotToBridgeState({
        available: true, characterName: '艾拉', model: 'm', mainApi: 'openai', chatLength: 9, chatId: 'c9',
    }, prev);
    assert.equal(merged.available, true);
    assert.equal(merged.characterName, '艾拉');
    assert.equal(merged.chatLength, 9);
    assert.equal(merged.generating, true); // 不被快照覆盖
    const down = snapshotToBridgeState({ available: false }, merged);
    assert.equal(down.available, false);
});

test('createStBridge 无宿主时 start 安全降级为不可用', () => {
    const states = [];
    const bridge = createStBridge({ getHost: () => null, onState: (s) => states.push(s) });
    const s = bridge.start();
    assert.equal(s.available, false);
    assert.equal(states.length >= 1, true);
    bridge.stop(); // 未 start 也不抛
});

test('createStBridge start 订阅全部关键事件、refresh 合并快照，事件驱动 onState', () => {
    const es = makeEventSource();
    const host = makeHost(es);
    const states = [];
    const events = [];
    const bridge = createStBridge({
        getHost: () => host,
        onState: (s) => states.push(s),
        onEvent: (type) => events.push(type),
    });
    const s = bridge.start();
    assert.equal(s.available, true);
    assert.equal(s.characterName, '艾拉');
    assert.equal(s.chatLength, 2);
    assert.equal(s.model, 'm1');
    // 11 个事件全部订阅
    for (const key of Object.keys(host.eventTypes)) {
        assert.equal(es.count(host.eventTypes[key]), 1, `应订阅 ${key}`);
    }
    // 生成开始 → generating=true 并回调
    es.emit(ST_BRIDGE_EVENTS.GENERATION_STARTED);
    assert.equal(bridge.getState().generating, true);
    assert.ok(events.includes(ST_BRIDGE_EVENTS.GENERATION_STARTED));
    // 聊天切换 → 触发 refresh（host.chat 长度变化反映到状态）
    host.chat.push({ mes: 'c' });
    es.emit(ST_BRIDGE_EVENTS.CHAT_CHANGED);
    assert.equal(bridge.getState().chatLength, 3);
    // stop 解绑全部监听（ST EventEmitter 无 .off，必须 removeListener）
    bridge.stop();
    for (const key of Object.keys(host.eventTypes)) {
        assert.equal(es.count(host.eventTypes[key]), 0, `stop 后应解绑 ${key}`);
    }
    // stop 后再 emit 不影响状态
    const before = bridge.getState().eventCount;
    es.emit(ST_BRIDGE_EVENTS.GENERATION_STARTED);
    assert.equal(bridge.getState().eventCount, before);
});

test('createStBridge 宿主 eventSource 缺失时不抛、标记不可用', () => {
    const host = makeHost(null);
    const bridge = createStBridge({ getHost: () => host });
    const s = bridge.start();
    assert.equal(s.available, false);
    assert.doesNotThrow(() => bridge.stop());
});

test('createStBridge refresh 可手动重拉快照', () => {
    const es = makeEventSource();
    const host = makeHost(es);
    const bridge = createStBridge({ getHost: () => host });
    bridge.start();
    host.chat.push({ mes: 'x' });
    const s = bridge.refresh();
    assert.equal(s.chatLength, 3);
});
