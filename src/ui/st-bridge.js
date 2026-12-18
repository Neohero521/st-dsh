// src/ui/st-bridge.js
// SillyTavern 事件桥接（v0.12.0）。
// 订阅宿主 eventSource 的关键事件（聊天切换 / 消息收发 / 生成起止），
// 维护一份轻量酒馆状态，供面板顶部「酒馆状态」胶囊与事件日志使用。
// 纯函数 reduceStBridgeEvent 便于 Node 单测；浏览器侧 createStBridge 负责订阅/解绑。
// 注意：ST 的 EventEmitter 只有 on/removeListener（无 .off），解绑必须用 removeListener。

import { readStSnapshot } from '../dsh/st-context.js';

/** 桥接关心的事件类型（按 ST 1.19 event_types 实际值，兼容旧字段名）。 */
export const ST_BRIDGE_EVENTS = {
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
    STREAM_TOKEN: 'stream_token_received',
};

/** 初始桥接状态。 */
export function createInitialStState() {
    return {
        available: false,
        generating: false,
        streaming: false,
        chatLength: 0,
        characterName: '',
        model: '',
        mainApi: '',
        chatId: null,
        lastEvent: null,
        lastEventAt: 0,
        eventCount: 0,
    };
}

/**
 * 纯状态归约：根据 ST 事件类型更新桥接状态。
 * @param {object} state 旧状态
 * @param {string} type 事件名（event_types 值）
 * @param {object} [data] 事件载荷（不强制使用）
 * @returns {object} 新状态（不可变更新）
 */
export function reduceStBridgeEvent(state, type, data = {}) {
    const next = { ...(state || createInitialStState()) };
    const now = Date.now();
    next.eventCount = (next.eventCount || 0) + 1;
    next.lastEvent = String(type || 'unknown');
    next.lastEventAt = now;

    switch (type) {
        case ST_BRIDGE_EVENTS.GENERATION_STARTED:
            next.generating = true;
            next.streaming = false;
            break;
        case ST_BRIDGE_EVENTS.GENERATION_ENDED:
        case ST_BRIDGE_EVENTS.GENERATION_STOPPED:
            next.generating = false;
            next.streaming = false;
            break;
        case ST_BRIDGE_EVENTS.STREAM_TOKEN:
            next.streaming = true;
            next.generating = true;
            break;
        case ST_BRIDGE_EVENTS.CHAT_CHANGED:
        case ST_BRIDGE_EVENTS.MESSAGE_SENT:
        case ST_BRIDGE_EVENTS.MESSAGE_RECEIVED:
        case ST_BRIDGE_EVENTS.MESSAGE_EDITED:
        case ST_BRIDGE_EVENTS.MESSAGE_DELETED:
        case ST_BRIDGE_EVENTS.APP_READY:
        case ST_BRIDGE_EVENTS.APP_INITIALIZED:
            // 这些事件后由 refresh() 拉取权威快照；这里仅标记需要刷新。
            next.needsRefresh = true;
            break;
        default:
            break;
    }
    if (data && typeof data === 'object' && typeof data.chatLength === 'number') {
        next.chatLength = data.chatLength;
    }
    return next;
}

/** 从宿主快照合并出 UI 状态。 */
export function snapshotToBridgeState(snapshot, prev = createInitialStState()) {
    if (!snapshot || snapshot.available === false) {
        return { ...prev, available: false };
    }
    return {
        ...prev,
        available: true,
        chatLength: snapshot.chatLength ?? prev.chatLength,
        characterName: snapshot.characterName || prev.characterName,
        model: snapshot.model || prev.model,
        mainApi: snapshot.mainApi || prev.mainApi,
        chatId: snapshot.chatId ?? prev.chatId,
    };
}

/**
 * 创建事件桥接器。
 * @param {object} options
 * @param {Function} options.getHost 返回 ST getContext（可空）
 * @param {Function} [options.onState] 状态变化回调 (state)
 * @param {Function} [options.onEvent] 事件回调 (type, data, state)
 * @param {Function} [options.now] 时间源（测试注入）
 */
export function createStBridge({ getHost, onState = null, onEvent = null, now = () => Date.now() } = {}) {
    let state = createInitialStState();
    let host = null;
    let started = false;
    const handlers = new Map(); // type -> listener

    function emitState() {
        try { onState?.(state); } catch { /* 回调异常不影响桥接 */ }
    }

    function refresh() {
        const h = typeof getHost === 'function' ? getHost() : null;
        host = h;
        if (!h) {
            state = snapshotToBridgeState({ available: false }, state);
            emitState();
            return state;
        }
        try {
            const snap = readStSnapshot(h);
            state = snapshotToBridgeState(snap, state);
        } catch {
            state = { ...state, available: false };
        }
        emitState();
        return state;
    }

    function makeListener(type) {
        return (data) => {
            state = reduceStBridgeEvent(state, type, data);
            if (state.needsRefresh) {
                state.needsRefresh = false;
                refresh();
            } else {
                emitState();
            }
            try { onEvent?.(type, data, state); } catch { /* ignore */ }
        };
    }

    function start() {
        if (started) return state;
        started = true;
        const h = typeof getHost === 'function' ? getHost() : null;
        host = h;
        if (!h || !h.eventSource) {
            // 宿主尚未就绪：不报错，refresh 标记不可用；面板可在 APP_READY 后重试。
            state = snapshotToBridgeState({ available: false }, state);
            emitState();
            return state;
        }
        // ST 1.19 getContext 暴露驼峰 eventTypes；旧版本可能只有 deprecated 小写 event_types。
        const types = h.eventTypes || h.event_types;
        if (!types) {
            state = snapshotToBridgeState({ available: false }, state);
            emitState();
            return state;
        }
        const subscribe = (eventValue, key) => {
            if (!eventValue) return;
            const listener = makeListener(eventValue);
            try {
                h.eventSource.on(eventValue, listener);
                handlers.set(key || eventValue, { event: eventValue, listener });
            } catch { /* 单个事件订阅失败不阻断 */ }
        };
        subscribe(types.APP_READY, 'APP_READY');
        subscribe(types.APP_INITIALIZED, 'APP_INITIALIZED');
        subscribe(types.CHAT_CHANGED, 'CHAT_CHANGED');
        subscribe(types.MESSAGE_SENT, 'MESSAGE_SENT');
        subscribe(types.MESSAGE_RECEIVED, 'MESSAGE_RECEIVED');
        subscribe(types.MESSAGE_EDITED, 'MESSAGE_EDITED');
        subscribe(types.MESSAGE_DELETED, 'MESSAGE_DELETED');
        subscribe(types.GENERATION_STARTED, 'GENERATION_STARTED');
        subscribe(types.GENERATION_ENDED, 'GENERATION_ENDED');
        subscribe(types.GENERATION_STOPPED, 'GENERATION_STOPPED');
        subscribe(types.STREAM_TOKEN_RECEIVED, 'STREAM_TOKEN');
        refresh();
        return state;
    }

    function stop() {
        if (!started) return;
        const h = typeof getHost === 'function' ? getHost() : host;
        for (const { event, listener } of handlers.values()) {
            try { h?.eventSource?.removeListener?.(event, listener); } catch { /* ignore */ }
        }
        handlers.clear();
        started = false;
    }

    function getState() { return state; }

    return { start, stop, refresh, getState };
}
