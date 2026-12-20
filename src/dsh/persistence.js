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
import { Session, createSessionId } from './session.js';
import { safeStringify, safeJsonClone } from './safe-json.js';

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

/**
 * 浏览器 localStorage 后端；容量超限/隐私模式下降级为内存，不影响主流程。
 * 与旧实现的差异（v0.58.0 健壮性修复）：
 *   - 运行时 QuotaExceeded 不再「静默」：置 degraded 标志、累计 failCount、首次 console.warn，
 *     并通过 health() 暴露给 UI/测试，避免「以为已落盘、刷新全丢」；
 *   - degraded 后新写直接进内存兜底（不再每轮抛异常），但 get 仍先读 localStorage 旧数据、
 *     再读内存兜底，remove 同时清两处，keys 合并两处，保证降级期间读写删语义一致。
 */
export class LocalStorageBackend {
    constructor(prefix = STORAGE_PREFIX) {
        this.prefix = prefix;
        this.fallback = new MemoryStorage();
        this.available = false;
        this.degraded = false;   // 运行时写入失败（配额/隐私）后进入内存降级
        this.failCount = 0;
        this.lastError = null;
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
    /** 存储健康快照（UI 可据此提示「本地存储已满，当前仅内存保存」）。 */
    health() {
        return {
            backend: this.available && !this.degraded ? 'localStorage' : 'memory',
            available: this.available,
            degraded: !!this.degraded,
            failCount: this.failCount,
            lastError: this.lastError,
        };
    }
    get(key) {
        if (!this.available) return this.fallback.get(key);
        try {
            const v = globalThis.localStorage.getItem(key);
            if (v != null) return v; // localStorage 旧数据优先
        } catch { /* 读取异常落到内存兜底 */ }
        return this.fallback.get(key);
    }
    set(key, value) {
        if (!this.available || this.degraded) { this.fallback.set(key, value); return; }
        try {
            globalThis.localStorage.setItem(key, String(value));
        } catch (e) {
            // QuotaExceededError / 隐私模式 / 安全策略：降级到内存并显式上报（仅首次 warn）。
            this.degraded = true;
            this.failCount += 1;
            this.lastError = String(e?.name || e?.message || e);
            if (this.failCount === 1) {
                try { console.warn('[st-dsh] localStorage 写入失败（容量超限或隐私模式），本次起降级为内存保存，刷新后可能丢失：', this.lastError); } catch { /* ignore */ }
            }
            this.fallback.set(key, value);
        }
    }
    remove(key) {
        if (this.available && !this.degraded) {
            try { globalThis.localStorage.removeItem(key); } catch { /* ignore */ }
        }
        this.fallback.remove(key); // 降级期间写入的内存副本也要清
    }
    keys() {
        const out = new Set();
        if (this.available) {
            try {
                for (let i = 0; i < globalThis.localStorage.length; i += 1) {
                    const k = globalThis.localStorage.key(i);
                    if (k && k.startsWith(this.prefix)) out.add(k);
                }
            } catch { /* 落到内存键 */ }
        }
        for (const k of this.fallback.keys()) {
            if (k.startsWith(this.prefix)) out.add(k);
        }
        return [...out];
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

/** 提取列表副标题预览：最后一条用户消息前 80 字（无则空串）。 */
export function extractPreview(session) {
    let last = '';
    for (const e of session?.events || []) {
        if (e.type === SESSION_EVENTS.USER_MESSAGE) {
            const text = String(e.data?.content ?? '').replace(/\s+/g, ' ').trim();
            if (text) last = text;
        }
    }
    return last.length > 80 ? `${last.slice(0, 80)}…` : last;
}

/** 索引摘要的默认字段（旧索引缺字段时补齐，避免 UI 读到 undefined）。 */
function normalizeSummary(item) {
    return {
        pinned: false,
        archived: false,
        manualTitle: false,
        titleSource: 'derived', // derived（首条消息截断）/ llm（模型自动生成）/ manual（用户重命名锁定）
        titleGenerated: false,
        preview: '',
        empty: false,
        ...item,
    };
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
        /** 防抖窗口内待写的会话引用，供 flushAll 立即落盘（删除/关页时不丢最后一轮）。 */
        this._pendingSessions = new Map();
        this._index = this._readIndex();
        this._lifecycleBound = false;
        this._onVisibility = null;
        this._onPageHide = null;
        this._onBeforeUnload = null;
        ctx.service('persistence', this);

        if (this.enabled) {
            ctx.on(SESSION_EVENTS.SESSION_EVENT, (session) => this.scheduleSave(session));
            this._bindLifecycle();
        }
    }

    /** 存储健康快照（代理后端，供 UI/事件日志提示配额降级）。 */
    storageHealth() {
        try { return this.backend?.health?.() || { backend: 'unknown', available: false, degraded: false }; }
        catch { return { backend: 'unknown', available: false, degraded: false }; }
    }

    /**
     * 绑定页面隐藏/关闭生命周期：防抖窗口（默认 250ms）内关页会丢最后一轮，
     * visibilitychange(hidden)/pagehide/beforeunload 时同步 flushAll（localStorage 为同步写）。
     * Node 测试环境无 document/window，安全跳过。
     */
    _bindLifecycle() {
        if (this._lifecycleBound) return;
        const g = typeof globalThis !== 'undefined' ? globalThis : null;
        if (!g) return;
        this._onVisibility = () => {
            try { if (g.document?.visibilityState === 'hidden') this.flushAll(); } catch { /* ignore */ }
        };
        this._onPageHide = () => { try { this.flushAll(); } catch { /* ignore */ } };
        this._onBeforeUnload = () => { try { this.flushAll(); } catch { /* ignore */ } };
        try { g.document?.addEventListener?.('visibilitychange', this._onVisibility); } catch { /* ignore */ }
        try { g.addEventListener?.('pagehide', this._onPageHide); } catch { /* ignore */ }
        try { g.addEventListener?.('beforeunload', this._onBeforeUnload); } catch { /* ignore */ }
        this._lifecycleBound = true;
    }

    /** 解绑生命周期并 flush（扩展 dispose / 测试清理用）。 */
    dispose() {
        try { this.flushAll(); } catch { /* ignore */ }
        if (!this._lifecycleBound) return;
        const g = typeof globalThis !== 'undefined' ? globalThis : null;
        try { g?.document?.removeEventListener?.('visibilitychange', this._onVisibility); } catch { /* ignore */ }
        try { g?.removeEventListener?.('pagehide', this._onPageHide); } catch { /* ignore */ }
        try { g?.removeEventListener?.('beforeunload', this._onBeforeUnload); } catch { /* ignore */ }
        this._lifecycleBound = false;
    }

    /**
     * 立即把所有防抖窗口内的会话落盘（同步）。返回成功写入的会话数。
     * 用于页面隐藏/关闭、扩展 dispose、删除前兜底。
     */
    flushAll() {
        let flushed = 0;
        for (const [id, timer] of [...this._timers]) {
            clearTimeout(timer);
            this._timers.delete(id);
            const session = this._pendingSessions.get(id);
            this._pendingSessions.delete(id);
            if (session) {
                try { if (this.saveSession(session)) flushed += 1; } catch { /* 单个失败不阻断其余 */ }
            }
        }
        return flushed;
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

    /**
     * 列出已持久化会话摘要。
     * @param {object} [options]
     * @param {boolean} [options.includeArchived=false] 是否包含已归档会话（默认排除）
     * @param {boolean} [options.includeEmpty=false] 是否包含尚无消息的空会话（默认排除）
     * @param {string} [options.query] 标题/预览关键字（不做事件深度搜索，深度搜索用 searchStored）
     * @returns {Array} 置顶优先，组内按更新时间倒序
     */
    listStored(options = {}) {
        const { includeArchived = false, includeEmpty = false, query = null } = options;
        let arr = this._index.map(normalizeSummary);
        if (!includeArchived) arr = arr.filter(item => !item.archived);
        if (!includeEmpty) arr = arr.filter(item => !item.empty);
        if (query) {
            const q = String(query).trim().toLowerCase();
            if (q) {
                arr = arr.filter(item =>
                    String(item.title || '').toLowerCase().includes(q) ||
                    String(item.preview || '').toLowerCase().includes(q));
            }
        }
        return arr.sort((a, b) => {
            if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
            return (b.updatedAt || 0) - (a.updatedAt || 0);
        });
    }

    /** 启动恢复用：最近活跃的非归档非空会话（不受置顶影响）。 */
    latestStored() {
        const candidates = this._index
            .map(normalizeSummary)
            .filter(item => !item.archived && !item.empty);
        candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        return candidates[0] || null;
    }

    /** 取单条会话索引摘要。 */
    getSummary(id) {
        const item = this._index.find(x => x.id === id);
        return item ? normalizeSummary(item) : null;
    }

    /**
     * 搜索会话：先匹配索引 title/preview，未命中再加载会话 JSON 做事件内容深度匹配。
     * @param {string} query
     * @param {object} [options] 透传 listStored 的过滤项
     */
    searchStored(query, options = {}) {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return this.listStored(options);
        const base = this.listStored({ ...options, query: null });
        const hit = new Set();
        for (const item of base) {
            if (String(item.title || '').toLowerCase().includes(q) ||
                String(item.preview || '').toLowerCase().includes(q)) {
                hit.add(item.id);
            }
        }
        for (const item of base) {
            if (hit.has(item.id)) continue;
            const session = this.loadSession(item.id);
            if (!session) continue;
            const blob = (session.events || [])
                .map(e => {
                    const d = e.data || {};
                    return [d.content, d.name, safeStringify(d.arguments || {}), safeStringify(d.result ?? '')]
                        .join(' ');
                })
                .join('\n')
                .toLowerCase();
            if (blob.includes(q)) hit.add(item.id);
        }
        return base.filter(item => hit.has(item.id));
    }

    /** 重命名会话：写索引 + 同步会话 JSON 的 meta.title，标记 manualTitle 防止被首条消息派生覆盖。 */
    renameSession(id, title) {
        const next = String(title ?? '').trim();
        if (!id || !next) return null;
        const summary = this._index.find(item => item.id === id);
        if (!summary) return null;
        summary.title = next;
        summary.manualTitle = true;
        summary.titleSource = 'manual';
        summary.titleGenerated = true;
        summary.updatedAt = Date.now();
        this._writeIndex();
        const session = this.ctx.getService?.('sessions')?.get?.(id) || this.loadSession(id);
        if (session) {
            session.meta = {
                ...(session.meta || {}),
                title: next,
                manualTitle: true,
                titleSource: 'manual',
                titleGenerated: true,
            };
            this.saveSession(session);
        }
        return normalizeSummary(summary);
    }

    /** 置顶/取消置顶（索引层状态，不改动会话事件）。 */
    setPinned(id, pinned) {
        const summary = this._index.find(item => item.id === id);
        if (!summary) return false;
        summary.pinned = !!pinned;
        summary.updatedAt = Date.now();
        this._writeIndex();
        return true;
    }

    /** 归档/取消归档（归档默认从列表隐藏；运行中的 turn 由 UI 层先中止）。 */
    setArchived(id, archived) {
        const summary = this._index.find(item => item.id === id);
        if (!summary) return false;
        summary.archived = !!archived;
        summary.updatedAt = Date.now();
        this._writeIndex();
        return true;
    }

    /**
     * 分叉会话：深拷贝原会话事件到一个新 Session（新 id、meta.forkedFrom），
     * 不复制运行态 agent；返回新会话实例。
     */
    forkSession(id, title = '') {
        const source = this.ctx.getService?.('sessions')?.get?.(id) || this.loadSession(id);
        if (!source) return null;
        const newId = createSessionId();
        const clonedEvents = (source.events || []).map(e => ({
            ...e,
            data: e.data ? safeJsonClone(e.data) : {},
        }));
        const explicitTitle = !!String(title || '').trim();
        const fork = new Session(newId, {
            ctx: this.ctx,
            meta: {
                ...(source.meta || {}),
                // fork 生成的标题（含「副本」后缀）视为显式标题，避免被首条消息派生覆盖。
                title: explicitTitle ? String(title).trim() : `${source.meta?.title || '新会话'} 副本`,
                manualTitle: true,
                forkedFrom: id,
                createdAt: Date.now(),
            },
        });
        fork.events = clonedEvents;
        fork.seq = clonedEvents.reduce((max, e) => Math.max(max, Number(e?.seq) || 0), 0);
        this.ctx.getService?.('sessions')?.sessions?.set?.(newId, fork);
        this.ctx.emit?.(SESSION_EVENTS.SESSION_CREATED, fork);
        this.saveSession(fork);
        return fork;
    }

    /** 立即保存一个会话（写会话 JSON + 更新索引）。 */
    saveSession(session) {
        if (!session?.id) return false;
        // 子代理临时会话（ephemeral）仅在内存中隔离运行，不落盘、不进会话列表。
        if (session?.meta?.ephemeral) return false;
        try {
            const data = session.toJSON ? session.toJSON() : { id: session.id, meta: session.meta || {}, events: session.events || [] };
            this.backend.set(SESSION_KEY(session.id), safeStringify(data));
            const now = Date.now();
            const existing = this._index.find(item => item.id === session.id);
            // 标题来源优先级：手动重命名（manualTitle 锁定）> LLM 自动标题（meta.titleSource=llm）> 首条用户消息派生。
            const manualTitle = !!(session.meta?.manualTitle || existing?.manualTitle);
            const llmTitle = !manualTitle && session.meta?.titleSource === 'llm' && !!session.meta?.title;
            const title = manualTitle
                ? (session.meta?.title || existing?.title || summarizeTitle(session))
                : llmTitle
                    ? String(session.meta.title)
                    : summarizeTitle(session);
            if (session.meta) session.meta.title = title;
            const titleSource = manualTitle
                ? 'manual'
                : (llmTitle ? 'llm' : (session.meta?.titleSource || existing?.titleSource || 'derived'));
            const summary = {
                id: session.id,
                title,
                createdAt: session.meta?.createdAt || existing?.createdAt || now,
                updatedAt: now,
                messageCount: (session.events || []).length,
                pinned: !!(existing?.pinned || session.meta?.pinned),
                archived: !!(existing?.archived || session.meta?.archived),
                manualTitle,
                titleSource,
                titleGenerated: !!(session.meta?.titleGenerated || existing?.titleGenerated),
                preview: extractPreview(session),
                empty: (session.events || []).length === 0,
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
        if (this.debounceMs <= 0) { this._pendingSessions.delete(session.id); this.saveSession(session); return; }
        this._pendingSessions.set(session.id, session);
        const old = this._timers.get(session.id);
        if (old) clearTimeout(old);
        const timer = setTimeout(() => {
            this._timers.delete(session.id);
            this._pendingSessions.delete(session.id);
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
        // 先取消该会话待触发的防抖写盘：否则删除后 pending timer 仍会 saveSession，把已删会话重新写回（删除复活）。
        const pendingTimer = this._timers.get(id);
        if (pendingTimer) clearTimeout(pendingTimer);
        this._timers.delete(id);
        this._pendingSessions.delete(id);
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
        // 取消全部待写防抖 timer，避免清空后被 pending save 重新写回。
        for (const timer of this._timers.values()) clearTimeout(timer);
        this._timers.clear();
        this._pendingSessions.clear();
        for (const item of [...this._index]) this.backend.remove(SESSION_KEY(item.id));
        this._index = [];
        this._writeIndex();
    }
}

/** 插件挂载函数。 */
export function persistencePlugin(ctx, config) {
    return new PersistenceService(ctx, config);
}
