// src/dsh/session.js
// Session 追加式事件日志 + 内存 SessionStore（dsh 无持久化后端时的默认形态）。
// 语义参考 packages/core/session 与 packages/core/session-store（MIT）：
//   - 每个事件 { type, seq, time, data }，seq 单调递增；
//   - session/event 广播给观察者；
//   - deriveMessages() 把模型可见事件投影成聊天消息（model-visible means logged）。

import { SESSION_EVENTS } from './events.js';
import { safeStringify } from './safe-json.js';
import { getPrunedContentMap } from './tool-result-pruner.js';
import { getOffloadedSeqSet, offloadImagesInContent, blocksToPlainText } from './image-offload.js';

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

    /** 按 seq 查找事件下标。 */
    findEventIndexBySeq(seq) {
        return this.events.findIndex(e => e.seq === seq);
    }

    /**
     * 删除单条事件（消息级删除）。不回退 seq 计数器，保证后续 append 单调递增、事件 id 不复用。
     * @param {number} seq
     * @returns {boolean} 是否删除成功
     */
    removeEvent(seq) {
        const idx = this.findEventIndexBySeq(seq);
        if (idx === -1) return false;
        this.events.splice(idx, 1);
        return true;
    }

    /**
     * 截断事件日志：删除锚点 seq 及其之后（或保留锚点、删除其后）的事件。
     * 用于编辑重发（删旧 user 及后续）与重新生成（保留 user、删其后 assistant/tool）。
     * 不回退 seq 计数器（追加式日志语义，避免 seq 复用）。
     * @param {number} seq 锚点事件 seq
     * @param {{includeAnchor?:boolean}} [opts] includeAnchor=true 保留锚点本身（仅删其后）；false 删除锚点及之后
     * @returns {number} 被删除的事件数
     */
    truncateFromSeq(seq, { includeAnchor = false } = {}) {
        const idx = this.findEventIndexBySeq(seq);
        if (idx === -1) return 0;
        const cut = includeAnchor ? idx + 1 : idx;
        const removed = this.events.splice(cut);
        return removed.length;
    }

    /**
     * 找到指定事件之前最后一条 user 消息的 seq（重新生成时定位触发该回复的用户消息）。
     * @param {number} beforeSeq
     * @returns {number|null}
     */
    lastUserSeqBefore(beforeSeq) {
        let found = null;
        for (const e of this.events) {
            if (e.seq >= beforeSeq) break;
            if (e.type === SESSION_EVENTS.USER_MESSAGE) found = e.seq;
        }
        return found;
    }

    /**
     * 计算可压缩的旧 surface 事件窗口（不修改日志）。
     * 保留最近 keepRecent 条 USER/ASSISTANT 消息（及其间的工具结果）；窗口之前的事件可被摘要覆盖。
     * 已被上一条 compaction/summary 覆盖的事件不再纳入。
     * @param {{keepRecent?:number}} [opts]
     * @returns {{throughSeq:number, oldEvents:Array, recentEvents:Array, compressedCount:number}|null}
     */
    planCompaction({ keepRecent = 6 } = {}) {
        const lastCompact = [...this.events].reverse()
            .find(e => e.type === SESSION_EVENTS.COMPACTION_SUMMARY);
        const coveredSeq = lastCompact?.data?.throughSeq || 0;
        const eligible = this.events.filter(e =>
            e.seq > coveredSeq && SURFACE_TYPES.has(e.type));
        const msgPositions = [];
        eligible.forEach((e, i) => {
            if (e.type === SESSION_EVENTS.USER_MESSAGE || e.type === SESSION_EVENTS.ASSISTANT_MESSAGE) {
                msgPositions.push(i);
            }
        });
        const keep = Math.max(0, Number(keepRecent) || 6);
        const keepStart = msgPositions.length > keep
            ? msgPositions[msgPositions.length - keep]
            : 0;
        const oldEvents = eligible.slice(0, keepStart);
        if (!oldEvents.length) return null;
        return {
            throughSeq: oldEvents[oldEvents.length - 1].seq,
            coveredSeq,
            oldEvents,
            recentEvents: eligible.slice(keepStart),
            compressedCount: oldEvents.length,
        };
    }

    /** 追加一条压缩摘要事件（追加式日志，不物理删除旧事件，保留审计/导出）。 */
    appendCompaction({ throughSeq, summary, compressedCount = 0, model = '', keepRecent = 6 } = {}) {
        return this.append(SESSION_EVENTS.COMPACTION_SUMMARY, {
            throughSeq: Number(throughSeq) || 0,
            summary: String(summary || ''),
            compressedCount: Number(compressedCount) || 0,
            model: String(model || ''),
            keepRecent: Number(keepRecent) || 6,
        });
    }

    /**
     * 返回当前未闭合的 compaction/start 锁（start 之后无匹配 end）。
     * 运行时用于互斥（手动/自动压缩不并发）；进程重启后从持久化重建的会话，
     * 所有未闭合 start 都视为崩溃遗留，应由 recoverStaleCompactionLocks 闭合。
     * @returns {Array<object>} 未闭合的 start 事件（按日志顺序）
     */
    getOpenCompactionLocks() {
        const stack = [];
        for (const e of this.events) {
            if (e.type === SESSION_EVENTS.COMPACTION_START) {
                stack.push(e);
            } else if (e.type === SESSION_EVENTS.COMPACTION_END) {
                const turn = e.data?.turn ?? null;
                let idx = -1;
                for (let i = stack.length - 1; i >= 0; i -= 1) {
                    if ((stack[i].data?.turn ?? null) === turn) { idx = i; break; }
                }
                if (idx >= 0) stack.splice(idx, 1);
                else if (stack.length) stack.pop();
            }
        }
        return stack;
    }

    /**
     * 崩溃恢复：把遗留的未闭合 start 全部补一条 compaction/end(ok:false,recovered) 释放锁。
     * 仅应在从持久化重建会话（loadSession/switchSession）后调用；运行时真锁不要自动闭合。
     * @returns {number} 闭合的遗留锁数量
     */
    recoverStaleCompactionLocks() {
        const open = this.getOpenCompactionLocks();
        let recovered = 0;
        for (const start of open) {
            this.append(SESSION_EVENTS.COMPACTION_END, {
                turn: start.data?.turn ?? null,
                ok: false,
                error: 'stale-lock-recovered',
                recovered: true,
                recoveredAt: Date.now(),
                source: start.data?.source || null,
            });
            recovered += 1;
        }
        return recovered;
    }

    /**
     * 读取计划模式当前状态（plan/mode 事件整值替换，最后一条为准；无事件默认关闭）。
     * 与上游一致：plan/mode 仅日志、不进 model transcript，恢复 / fork / 压缩后从事件日志回放。
     * @returns {{active:boolean, seq:number|null, at:number|null, source:string|null}}
     */
    getPlanMode() {
        for (let i = this.events.length - 1; i >= 0; i -= 1) {
            const e = this.events[i];
            if (e.type === SESSION_EVENTS.PLAN_MODE) {
                return {
                    active: e.data?.active === true,
                    seq: e.seq,
                    at: e.time,
                    source: e.data?.source || null,
                };
            }
        }
        return { active: false, seq: null, at: null, source: null };
    }

    /**
     * 写入计划模式开关（追加 log-only plan/mode 事件，整值替换、可持久化回放）。
     * @param {boolean} active
     * @param {object} [meta] { source, reason }
     * @returns {object} 追加的事件
     */
    setPlanMode(active, meta = {}) {
        return this.append(SESSION_EVENTS.PLAN_MODE, {
            active: active === true,
            source: meta.source || 'user',
            reason: meta.reason || null,
            at: Date.now(),
        });
    }

    /**
     * 从日志投影模型历史。
     * 支持 system/user/assistant/tool 四种角色；assistant 可带 toolCalls。
     * 存在 compaction/summary 时：摘要作为 system 消息置于最前，seq<=throughSeq 的旧事件跳过（已被摘要覆盖）。
     */
    deriveMessages() {
        const lastCompact = [...this.events].reverse()
            .find(e => e.type === SESSION_EVENTS.COMPACTION_SUMMARY);
        const coveredSeq = lastCompact?.data?.throughSeq || 0;
        const messages = [];
        // 工具结果裁剪映射（callId → 最新裁剪文本）与图片 offload 的消息 seq 集合。
        const prunedMap = getPrunedContentMap(this);
        const offloadedSeqs = getOffloadedSeqSet(this);
        if (lastCompact && String(lastCompact.data?.summary || '').trim()) {
            messages.push({
                role: 'system',
                content: `【历史对话摘要（/compact 自动生成）】\n${String(lastCompact.data.summary)}`,
            });
        }
        for (const event of this.events) {
            if (event.type === SESSION_EVENTS.COMPACTION_SUMMARY) continue;
            if (lastCompact && event.seq <= coveredSeq) continue;
            const d = event.data || {};
            switch (event.type) {
                case SESSION_EVENTS.SYSTEM_MESSAGE:
                    if (d.content) messages.push({ role: 'system', content: String(d.content) });
                    break;
                case SESSION_EVENTS.USER_MESSAGE: {
                    let userContent = d.content ?? '';
                    if (offloadedSeqs.has(event.seq) && Array.isArray(userContent)) {
                        userContent = blocksToPlainText(offloadImagesInContent(userContent).content);
                    } else if (typeof userContent !== 'string') {
                        userContent = String(userContent);
                    }
                    messages.push({ role: 'user', content: userContent });
                    break;
                }
                case SESSION_EVENTS.ASSISTANT_MESSAGE: {
                    let assistantContent = d.content ?? '';
                    if (offloadedSeqs.has(event.seq) && Array.isArray(assistantContent)) {
                        assistantContent = blocksToPlainText(offloadImagesInContent(assistantContent).content);
                    } else if (typeof assistantContent !== 'string') {
                        assistantContent = String(assistantContent);
                    }
                    messages.push({
                        role: 'assistant',
                        content: assistantContent,
                        ...(Array.isArray(d.toolCalls) && d.toolCalls.length ? { tool_calls: d.toolCalls } : {}),
                    });
                    break;
                }
                case SESSION_EVENTS.TOOL_RESULT: {
                    const pruned = prunedMap.get(d.callId);
                    const toolContent = pruned
                        ? pruned.content
                        : (typeof d.content === 'string' ? d.content : safeStringify(d.content ?? ''));
                    messages.push({
                        role: 'tool',
                        name: d.name,
                        tool_call_id: d.callId,
                        content: toolContent,
                    });
                    break;
                }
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
