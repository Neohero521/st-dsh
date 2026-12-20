// src/dsh/session-query.js
// 会话结构化查询 + 跨会话引用（P1-5，精简对齐 dsh session 查询/引用语义，MIT）。
// 只读服务 ctx.sessionQuery：统一内存 SessionStore（ctx.sessions）与持久化索引（ctx.persistence），
// 把追加式事件会话投影为结构化消息、跨会话关键词检索，并生成可注入当前轮上下文的引用文本。
// 模型面工具（session_search/session_read/session_reference）均为 low 只读；跨会话 @ 引用在 UI 层经 mentions.js 接入。

import { safeStringify } from './safe-json.js';

export const SESSION_QUERY_ERROR_CODES = {
    DISABLED: 'SESSION_QUERY_DISABLED',
    UNAVAILABLE: 'SESSION_QUERY_UNAVAILABLE',
    NOT_FOUND: 'SESSION_NOT_FOUND',
    INVALID_ARGS: 'SESSION_QUERY_INVALID_ARGS',
};

export class SessionQueryError extends Error {
    constructor(message, code = SESSION_QUERY_ERROR_CODES.INVALID_ARGS) {
        super(message);
        this.name = 'SessionQueryError';
        this.code = code;
    }
}

/** 把 persistence 索引摘要或 Session 实例归一为统一摘要。 */
export function normalizeSessionSummary(input) {
    if (!input || typeof input !== 'object') return null;
    if (input.meta && typeof input.meta === 'object') {
        const m = input.meta;
        return {
            id: input.id,
            title: m.title || '新会话',
            preview: String(m.preview || extractPreviewFromEvents(input.events)),
            createdAt: m.createdAt || null,
            updatedAt: m.updatedAt || m.createdAt || null,
            pinned: !!m.pinned,
            archived: !!m.archived,
            empty: m.empty !== undefined ? !!m.empty : !hasConversationEvents(input.events),
            messageCount: Array.isArray(input.events) ? input.events.length : (m.messageCount ?? null),
            titleSource: m.titleSource || 'derived',
            origin: m.origin || null,
        };
    }
    return {
        id: input.id,
        title: input.title || '新会话',
        preview: String(input.preview || ''),
        createdAt: input.createdAt || null,
        updatedAt: input.updatedAt || null,
        pinned: !!input.pinned,
        archived: !!input.archived,
        empty: !!input.empty,
        messageCount: input.messageCount ?? null,
        titleSource: input.titleSource || 'derived',
        origin: input.origin || null,
    };
}

function clipText(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 会话是否含 user/assistant 对话消息（用于内存 Session 的 empty 推断）。 */
function hasConversationEvents(events) {
    if (!Array.isArray(events)) return false;
    return events.some((e) => {
        const t = String(e?.type || '');
        return (t.includes('user') || t.includes('assistant')) && !t.includes('tool');
    });
}

/** 从会话事件提取最后一条用户消息作为列表预览（内存 Session 无 meta.preview 时兜底）。 */
function extractPreviewFromEvents(events) {
    if (!Array.isArray(events)) return '';
    let last = '';
    for (const e of events) {
        const t = String(e?.type || '');
        if (t.includes('user') && !t.includes('tool')) {
            const c = e?.data?.content;
            const text = typeof c === 'string' ? c : '';
            if (text.trim()) last = text.replace(/\s+/g, ' ').trim();
        }
    }
    return last.length > 80 ? `${last.slice(0, 80)}…` : last;
}

function normalizeRoleSet(roles) {
    if (!roles) return null;
    const arr = Array.isArray(roles) ? roles : String(roles).split(/[,，\s]+/);
    const set = new Set(arr.map((r) => String(r).trim().toLowerCase()).filter(Boolean));
    return set.size ? set : null;
}

/**
 * 把会话投影为结构化消息（优先 deriveMessages，已处理压缩摘要/工具裁剪/图片占位）。
 * @param {object} session Session 实例
 * @param {object} opts {limit=50, roles=null, includeTool=false, maxCharsPerMessage=2000}
 */
export function sessionMessages(session, opts = {}) {
    if (!session) return [];
    const limit = Math.max(1, Number(opts.limit) || 50);
    const roleSet = normalizeRoleSet(opts.roles);
    const includeTool = !!opts.includeTool;
    const maxChars = Number(opts.maxCharsPerMessage) || 2000;
    let raw = [];
    if (typeof session.deriveMessages === 'function') {
        try { raw = session.deriveMessages() || []; } catch { raw = []; }
    }
    if (!raw.length && Array.isArray(session.events)) {
        // 兜底：直接从事件提取（deriveMessages 不可用时）
        for (const e of session.events) {
            const d = e.data || {};
            if (e.type === 'user_message' || e.type === 'user') raw.push({ role: 'user', content: d.content });
            else if (e.type === 'assistant_message' || e.type === 'assistant') raw.push({ role: 'assistant', content: d.content });
            else if (e.type === 'tool_result' || e.type === 'tool') raw.push({ role: 'tool', content: d.content, name: d.name });
            else if (e.type === 'system_message') raw.push({ role: 'system', content: d.content });
        }
    }
    const out = [];
    for (const m of raw) {
        const role = String(m.role || '').toLowerCase();
        if (roleSet && !roleSet.has(role)) continue;
        if (!includeTool && role === 'tool') continue;
        let content = typeof m.content === 'string' ? m.content : safeStringify(m.content ?? '');
        content = clipText(content, maxChars);
        out.push({ role, content, ...(m.name ? { name: m.name } : {}) });
    }
    return out.slice(-limit);
}

/** 跨消息关键词检索（CJK 友好子串匹配），返回命中片段。 */
export function searchSessionMessages(session, query, opts = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q || !session) return [];
    const scanLimit = Math.max(1, Number(opts.scanLimit) || 200);
    const limit = Math.max(1, Number(opts.limit) || 20);
    const messages = sessionMessages(session, { limit: scanLimit, includeTool: true, maxCharsPerMessage: 4000 });
    const hits = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const text = String(m.content || '');
        const idx = text.toLowerCase().indexOf(q);
        if (idx < 0) continue;
        const start = Math.max(0, idx - 60);
        const end = Math.min(text.length, idx + q.length + 80);
        const snippet = `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
        hits.push({ index: i, role: m.role, snippet });
        if (hits.length >= limit) break;
    }
    return hits;
}

/** 生成可注入当前轮上下文的跨会话引用文本。 */
export function buildSessionReferenceText(session, opts = {}) {
    if (!session) return { text: '', messageCount: 0, truncated: false };
    const meta = session.meta || {};
    const title = meta.title || '新会话';
    const mode = ['summary', 'messages', 'search'].includes(opts.mode) ? opts.mode : 'summary';
    const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 6000;
    const head = `【历史会话引用：${title}】(id=${session.id}${meta.updatedAt ? `，更新于 ${new Date(meta.updatedAt).toLocaleString()}` : ''})`;
    let body = '';
    let messageCount = 0;
    let truncated = false;

    if (mode === 'search') {
        const q = String(opts.query || '').trim();
        const hits = q ? searchSessionMessages(session, q, { limit: opts.limit || 12 }) : [];
        messageCount = hits.length;
        if (!hits.length) {
            body = q ? `未在该会话中检索到与「${q}」相关的消息。` : '未提供检索关键词。';
        } else {
            body = hits.map((h, i) => `[${i + 1}] (${h.role}) ${h.snippet}`).join('\n');
        }
    } else if (mode === 'messages') {
        const messages = sessionMessages(session, {
            limit: opts.limit || 30,
            includeTool: !!opts.includeTool,
            maxCharsPerMessage: 1500,
        });
        messageCount = messages.length;
        body = messages.map((m) => `[${m.role}] ${m.content}`).join('\n');
    } else {
        // summary：最近 user/assistant 对话（默认 12 条），不含工具/系统噪声
        const messages = sessionMessages(session, { limit: opts.limit || 12, roles: ['user', 'assistant'], maxCharsPerMessage: 1200 });
        messageCount = messages.length;
        body = messages.map((m) => `[${m.role}] ${m.content}`).join('\n');
    }

    if (body.length > maxChars) {
        body = `${body.slice(0, maxChars)}…\n（引用内容过长已截断）`;
        truncated = true;
    }
    const text = `${head}\n${body}\n（以上为跨会话引用内容，仅作上下文参考，不要原样复述。）`;
    return { text, messageCount, truncated, mode };
}

/** 会话摘要排序：查询时标题命中优先、预览次之；无查询时置顶优先、更新时间倒序。 */
export function rankSessionSummaries(items, query = '') {
    const list = Array.isArray(items) ? items.slice() : [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
        return list.sort((a, b) => (!!b.pinned - !!a.pinned) || (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    const score = (s) => {
        let v = 0;
        if (String(s.title || '').toLowerCase().includes(q)) v += 2;
        if (String(s.preview || '').toLowerCase().includes(q)) v += 1;
        return v;
    };
    return list.sort((a, b) => score(b) - score(a) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

export class SessionQueryService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            defaultLimit: Number(config.defaultLimit) || 30,
            maxReferenceChars: Number(config.maxReferenceChars) || 6000,
            searchLimit: Number(config.searchLimit) || 20,
        };
        ctx.service('sessionQuery', this);
    }

    configure(patch = {}) {
        if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
        if (Number.isFinite(patch.defaultLimit)) this.config.defaultLimit = patch.defaultLimit;
        if (Number.isFinite(patch.maxReferenceChars)) this.config.maxReferenceChars = patch.maxReferenceChars;
        if (Number.isFinite(patch.searchLimit)) this.config.searchLimit = patch.searchLimit;
        return this.config;
    }

    _persistence() { return this.ctx.getService?.('persistence') || null; }
    _sessions() { return this.ctx.getService?.('sessions') || null; }

    /** 合并持久化索引与内存会话，去重后排序/限量。 */
    listSessions(opts = {}) {
        const { query = null, includeArchived = false, includeEmpty = false, limit = 50 } = opts;
        const map = new Map();
        const pers = this._persistence();
        if (pers?.listStored) {
            try {
                for (const item of pers.listStored({ includeArchived, includeEmpty, query: null })) {
                    const s = normalizeSessionSummary(item);
                    if (s?.id) map.set(s.id, s);
                }
            } catch { /* 持久化不可用时仅用内存 */ }
        }
        const store = this._sessions();
        if (store?.list) {
            for (const sess of store.list()) {
                const s = normalizeSessionSummary(sess);
                if (!s?.id) continue;
                const existing = map.get(s.id);
                if (existing) {
                    for (const [k, v] of Object.entries(s)) {
                        if (v !== null && v !== undefined && v !== '') existing[k] = v;
                    }
                } else {
                    map.set(s.id, s);
                }
            }
        }
        let arr = [...map.values()];
        if (!includeArchived) arr = arr.filter((s) => !s.archived);
        if (!includeEmpty) arr = arr.filter((s) => !s.empty);
        arr = query ? rankSessionSummaries(arr, query) : rankSessionSummaries(arr, '');
        return arr.slice(0, Math.max(1, Number(limit) || 50));
    }

    getSession(id) {
        const store = this._sessions();
        if (store?.get?.(id)) return store.get(id);
        const pers = this._persistence();
        if (pers?.loadSession) {
            try { return pers.loadSession(id); } catch { return null; }
        }
        return null;
    }

    readSession(id, opts = {}) {
        const session = this.getSession(id);
        if (!session) return null;
        const messages = sessionMessages(session, {
            limit: opts.limit ?? this.config.defaultLimit,
            roles: opts.roles || null,
            includeTool: !!opts.includeTool,
            maxCharsPerMessage: opts.maxCharsPerMessage || 2000,
        });
        return { id: session.id, title: session.meta?.title || '新会话', messages };
    }

    searchSessions(query, opts = {}) {
        const q = String(query || '').trim();
        if (!q) return [];
        const limit = Math.max(1, Number(opts.limit) || this.config.searchLimit);
        const perSession = Math.max(1, Number(opts.perSession) || 5);
        const pers = this._persistence();
        let candidates = [];
        if (pers?.searchStored) {
            try {
                candidates = pers.searchStored(q, {
                    includeArchived: !!opts.includeArchived,
                    includeEmpty: !!opts.includeEmpty,
                }).slice(0, limit);
            } catch { candidates = []; }
        }
        if (!candidates.length) {
            // 无持久化深度搜索时：取全部候选会话，逐个做消息内容深度匹配（不能只靠标题/预览过滤）
            candidates = this.listSessions({
                includeArchived: opts.includeArchived,
                includeEmpty: opts.includeEmpty,
                limit: 1000,
            });
        }
        const out = [];
        for (const summary of candidates) {
            const session = this.getSession(summary.id);
            if (!session) continue;
            const matches = searchSessionMessages(session, q, { limit: perSession });
            if (matches.length) {
                out.push({ sessionId: summary.id, title: summary.title, updatedAt: summary.updatedAt || null, matches });
            }
        }
        return out;
    }

    referenceSession(id, opts = {}) {
        const session = this.getSession(id);
        if (!session) throw new SessionQueryError(`会话 ${id} 不存在或未加载`, SESSION_QUERY_ERROR_CODES.NOT_FOUND);
        const built = buildSessionReferenceText(session, {
            mode: opts.mode,
            query: opts.query,
            limit: opts.limit,
            maxChars: opts.maxChars ?? this.config.maxReferenceChars,
            includeTool: opts.includeTool,
        });
        return {
            ok: true,
            id,
            title: session.meta?.title || '新会话',
            mode: built.mode,
            text: built.text,
            messageCount: built.messageCount,
            truncated: built.truncated,
        };
    }

    snapshot() {
        return this.listSessions({ limit: 100 });
    }
}

export function sessionQueryPlugin(ctx, config) {
    return new SessionQueryService(ctx, config);
}
