// src/dsh/session.js
// Session 追加式事件日志 + 内存 SessionStore（dsh 无持久化后端时的默认形态）。
// 语义参考 packages/core/session 与 packages/core/session-store（MIT）：
//   - 每个事件 { type, seq, time, data }，seq 单调递增；
//   - session/event 广播给观察者；
//   - deriveMessages() 把模型可见事件投影成聊天消息（model-visible means logged）。

import { SESSION_EVENTS } from './events.js';

let idCounter = 0;
export function createSessionId() {
    idCounter += 1;
    return `sess_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

/** 模型可见的 surface 事件类型（与上游 isSurfaceEligibleType 对齐的精简集合）。 */
const SURFACE_TYPES = new Set([
    SESSION_EVENTS.SYSTEM_MESSAGE,
    SESSION_EVENTS.USER_MESSAGE,
    SESSION_EVENTS.ASSISTANT_MESSAGE,
    SESSION_EVENTS.TOOL_RESULT,
]);

export class Session {
    constructor(id, { ctx = null, meta = {} } = {}) {
        this.id = id;
        this.ctx = ctx;
        this.meta = { createdAt: Date.now(), ...meta };
        this.events = [];
        this.seq = 0;
        this.closed = false;
    }

    /** 追加一条事件并广播 session/event。 */
    append(type, data = {}, options = {}) {
        const event = {
            type,
            seq: ++this.seq,
            time: Date.now(),
            data,
        };
        if (SURFACE_TYPES.has(type) || options.surface) {
            event.surfaceOp = options.surfaceOp || 'append';
        }
        this.events.push(event);
        this.ctx?.emit(SESSION_EVENTS.SESSION_EVENT, this, event);
        return event;
    }

    /**
     * 从日志投影模型历史。
     * 支持 system/user/assistant/tool 四种角色；assistant 可带 toolCalls。
     */
    deriveMessages() {
        const messages = [];
        for (const event of this.events) {
            const d = event.data || {};
            switch (event.type) {
                case SESSION_EVENTS.SYSTEM_MESSAGE:
                    if (d.content) messages.push({ role: 'system', content: String(d.content) });
                    break;
                case SESSION_EVENTS.USER_MESSAGE:
                    messages.push({ role: 'user', content: String(d.content ?? '') });
                    break;
                case SESSION_EVENTS.ASSISTANT_MESSAGE:
                    messages.push({
                        role: 'assistant',
                        content: String(d.content ?? ''),
                        ...(Array.isArray(d.toolCalls) && d.toolCalls.length ? { tool_calls: d.toolCalls } : {}),
                    });
                    break;
                case SESSION_EVENTS.TOOL_RESULT:
                    messages.push({
                        role: 'tool',
                        name: d.name,
                        tool_call_id: d.callId,
                        content: typeof d.content === 'string' ? d.content : JSON.stringify(d.content ?? ''),
                    });
                    break;
                default:
                    break;
            }
        }
        return messages;
    }

    toJSON() {
        return { id: this.id, meta: this.meta, events: this.events };
    }

    /**
     * 从持久化 JSON 重建 Session（不重新 append，避免重复广播/seq 错乱）。
     * @param {{id:string, meta?:object, events?:Array}} data
     * @param {object} [ctx]
     * @returns {Session}
     */
    static fromStored(data, ctx = null) {
        if (!data || typeof data !== 'object') throw new Error('Session.fromStored: 数据必须是对象');
        const session = new Session(data.id, { ctx, meta: data.meta || {} });
        session.events = Array.isArray(data.events) ? data.events.map(e => ({ ...e })) : [];
        session.seq = session.events.reduce((max, e) => Math.max(max, Number(e?.seq) || 0), 0);
        session.closed = false;
        return session;
    }
}

/** 内存会话仓库，注册为 ctx.sessions（对应 dsh-session-store 的无后端形态）。 */
export class SessionStore {
    constructor(ctx) {
        this.ctx = ctx;
        this.sessions = new Map();
        ctx.service('sessions', this);
    }

    create(id, meta = {}) {
        const sessionId = id || createSessionId();
        const existing = this.sessions.get(sessionId);
        if (existing) return existing;
        const session = new Session(sessionId, { ctx: this.ctx, meta });
        this.sessions.set(sessionId, session);
        this.ctx.emit(SESSION_EVENTS.SESSION_CREATED, session);
        return session;
    }

    get(id) {
        return this.sessions.get(id) || null;
    }

    list() {
        return [...this.sessions.values()];
    }

    resume(id) {
        return this.get(id);
    }

    dispose(id) {
        const session = this.sessions.get(id);
        if (!session) return null;
        session.closed = true;
        this.ctx.emit(SESSION_EVENTS.SESSION_DISPOSED, session);
        this.sessions.delete(id);
        return session;
    }
}
