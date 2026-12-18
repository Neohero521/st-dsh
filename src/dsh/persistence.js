// src/dsh/persistence.js
// 会话持久化（对应 dsh session-store 由独立插件订阅 session/event 落盘的语义，MIT 精简版）。
//
// 设计：
//   - StorageBackend：localStorage（浏览器）/ MemoryStorage（Node 测试）可替换；
//   - PersistenceService 注册为 ctx.persistence，订阅 session/event 增量保存会话 JSON；
//   - 维护会话索引 st-dsh:index（id/title/时间/消息数），供 UI 会话列表渲染；
//   - loadSession() 用 Session.fromStored 重建并放回内存 SessionStore，实现刷新后恢复。
// 纯浏览器 ESM：Node 下无 localStorage 时自动降级到内存后端，不抛异常。

import { SESSION_EVENTS } from './events.js';
import { Session } from './session.js';

export const STORAGE_PREFIX = 'st-dsh:';
const INDEX_KEY = `${STORAGE_PREFIX}index`;
const SESSION_KEY = (id) => `${STORAGE_PREFIX}session:${id}`;

/** 内存后端（测试 / 无 localStorage 环境）。 */
export class MemoryStorage {
    constructor() { this.map = new Map(); }
    get(key) { return this.map.has(key) ? this.map.get(key) : null; }
    set(key, value) { this.map.set(key, String(value)); }
    remove(key) { this.map.delete(key); }
    keys() { return [...this.map.keys()]; }
}

/** 浏览器 localStorage 后端；容量超限/隐私模式下静默降级为内存，不影响主流程。 */
export class LocalStorageBackend {
    constructor(prefix = STORAGE_PREFIX) {
        this.prefix = prefix;
        this.fallback = new MemoryStorage();
        this.available = false;
        try {
            if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
                const probe = `${prefix}__probe__`;
                globalThis.localStorage.setItem(probe, '1');
                globalThis.localStorage.removeItem(probe);
                this.available = true;
            }
        } catch {
            this.available = false;
        }
    }
    get(key) {
        if (!this.available) return this.fallback.get(key);
        try { return globalThis.localStorage.getItem(key); } catch { return this.fallback.get(key); }
    }
    set(key, value) {
        if (!this.available) { this.fallback.set(key, value); return; }
        try { globalThis.localStorage.setItem(key, String(value)); }
        catch { this.fallback.set(key, value); } // QuotaExceeded / 隐私模式
    }
    remove(key) {
        if (!this.available) { this.fallback.remove(key); return; }
        try { globalThis.localStorage.removeItem(key); } catch { this.fallback.remove(key); }
    }
    keys() {
        if (!this.available) return this.fallback.keys();
        try {
            const out = [];
            for (let i = 0; i < globalThis.localStorage.length; i += 1) {
                const k = globalThis.localStorage.key(i);
                if (k && k.startsWith(this.prefix)) out.push(k);
            }
            return out;
        } catch { return this.fallback.keys(); }
    }
}

/** 从会话事件里提取标题：第一条用户消息前 24 字。 */
export function summarizeTitle(session, fallback = '新会话') {
    const events = session?.events || [];
    for (const e of events) {
        if (e.type === SESSION_EVENTS.USER_MESSAGE) {
            const text = String(e.data?.content ?? '').replace(/\s+/g, ' ').trim();
            if (text) return text.length > 24 ? `${text.slice(0, 24)}…` : text;
        }
    }
    return session?.meta?.title || fallback;
}

/**
 * 持久化服务。
 * 配置：
 *   backend   自定义存储后端（默认 LocalStorageBackend，Node 下自动内存）
 *   enabled   是否订阅事件自动保存（默认 true）
 *   debounceMs 同一会话连续事件的保存防抖（默认 250ms，0 表示立即）
 */
export class PersistenceService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.backend = config.backend || this._createDefaultBackend();
        this.enabled = config.enabled !== false;
        // 注意：0 表示立即保存，不能用 `|| 250`（会把 0 吞成默认值）。
        this.debounceMs = config.debounceMs === undefined || config.debounceMs === null
            ? 250
            : Math.max(0, Number(config.debounceMs) || 0);
        this._timers = new Map();
        this._index = this._readIndex();
        ctx.service('persistence', this);

        if (this.enabled) {
            ctx.on(SESSION_EVENTS.SESSION_EVENT, (session) => this.scheduleSave(session));
        }
    }

    _createDefaultBackend() {
        try {
            if (typeof globalThis !== 'undefined' && globalThis.localStorage) return new LocalStorageBackend();
        } catch { /* 落到内存 */ }
        return new MemoryStorage();
    }

    _readIndex() {
        try {
            const raw = this.backend.get(INDEX_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr : [];
        } catch { return []; }
    }

    _writeIndex() {
        try { this.backend.set(INDEX_KEY, JSON.stringify(this._index)); } catch { /* 容量/序列化失败不阻断 */ }
    }

    /** 列出已持久化会话摘要（按更新时间倒序）。 */
    listStored() {
        return [...this._index].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    /** 立即保存一个会话（写会话 JSON + 更新索引）。 */
    saveSession(session) {
        if (!session?.id) return false;
        try {
            const data = session.toJSON ? session.toJSON() : { id: session.id, meta: session.meta || {}, events: session.events || [] };
            this.backend.set(SESSION_KEY(session.id), JSON.stringify(data));
            const title = summarizeTitle(session);
            const now = Date.now();
            const existing = this._index.find(item => item.id === session.id);
            const summary = {
                id: session.id,
                title,
                createdAt: session.meta?.createdAt || existing?.createdAt || now,
                updatedAt: now,
                messageCount: (session.events || []).length,
            };
            if (existing) Object.assign(existing, summary);
            else this._index.push(summary);
            this._writeIndex();
            return true;
        } catch (err) {
            this.ctx.logger?.error?.('保存会话失败：', err);
            return false;
        }
    }

    /** 防抖保存（高频 turn/step 事件合并写盘）。 */
    scheduleSave(session) {
        if (!session?.id) return;
        if (this.debounceMs <= 0) { this.saveSession(session); return; }
        const old = this._timers.get(session.id);
        if (old) clearTimeout(old);
        const timer = setTimeout(() => {
            this._timers.delete(session.id);
            this.saveSession(session);
        }, this.debounceMs);
        this._timers.set(session.id, timer);
    }

    /** 读取并重建会话，放回内存 SessionStore；返回 Session 或 null。 */
    loadSession(id) {
        const raw = this.backend.get(SESSION_KEY(id));
        if (!raw) return null;
        try {
            const data = JSON.parse(raw);
            const session = Session.fromStored(data, this.ctx);
            const store = this.ctx.getService?.('sessions');
            if (store) {
                const existing = store.get(id);
                if (existing) {
                    existing.events = session.events;
                    existing.seq = session.seq;
                    existing.meta = { ...existing.meta, ...session.meta };
                } else {
                    store.sessions.set(id, session);
                    this.ctx.emit(SESSION_EVENTS.SESSION_CREATED, session);
                }
            }
            return session;
        } catch (err) {
            this.ctx.logger?.error?.(`恢复会话 ${id} 失败：`, err);
            return null;
        }
    }

    /** 删除持久化会话并同步内存仓库。 */
    deleteSession(id) {
        this.backend.remove(SESSION_KEY(id));
        this._index = this._index.filter(item => item.id !== id);
        this._writeIndex();
        const store = this.ctx.getService?.('sessions');
        if (store?.get?.(id)) store.dispose(id);
        return true;
    }

    /** 启动时把所有已存会话恢复进内存（可选；UI 通常按需 loadSession）。 */
    restoreAll() {
        const restored = [];
        for (const item of this._index) {
            const s = this.loadSession(item.id);
            if (s) restored.push(s);
        }
        return restored;
    }

    /** 清空全部持久化会话（危险操作，UI 需二次确认）。 */
    clearAll() {
        for (const item of [...this._index]) this.backend.remove(SESSION_KEY(item.id));
        this._index = [];
        this._writeIndex();
    }
}

/** 插件挂载函数。 */
export function persistencePlugin(ctx, config) {
    return new PersistenceService(ctx, config);
}
