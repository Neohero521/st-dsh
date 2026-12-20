// src/dsh/session-title.js
// 会话自动标题服务（对齐 dsh session-title 子系统的浏览器精简版，MIT）。
//
// 职责：
//   - 首条用户消息后，经当前 ST 通道（resolveChatChannel：tavern-helper / native-preset / raw）
//     异步生成 ≤20 字中文标题；
//   - 手动重命名（manualTitle）锁定后不再调度；已生成 LLM 标题（titleGenerated）不重复生成；
//   - 成功后写 session.meta（title/titleSource=llm/titleGenerated）并追加 session/title 事件，
//     由 PersistenceService 落盘、UI 订阅实时刷新顶部标题与抽屉列表；
//   - 生成失败 / 空标题 / 无生成器时不写 LLM 标题，回退到 PersistenceService 的首条消息派生标题，
//     绝不阻断主对话。
//
// 纯浏览器 ESM：本模块只依赖 events / persistence 的纯函数，不直接碰 DOM 与酒馆宿主；
// 真正的 LLM 调用由装配层（src/planner.js 的 createSessionTitleGenerator）以 generate 注入。

import { SESSION_EVENTS } from './events.js';
import { summarizeTitle } from './persistence.js';

export const TITLE_MAX_CHARS = 20;
export const TITLE_PROMPT_USER_MAX = 2000;

export const TITLE_SOURCES = {
    DERIVED: 'derived', // 首条用户消息截断派生（PersistenceService 默认）
    LLM: 'llm',         // 模型异步生成
    MANUAL: 'manual',   // 用户手动重命名（锁定）
};

/**
 * 归一化模型返回的标题：去 markdown/前缀/包裹引号/换行/结尾句读，截断到 maxChars（超长补省略号）。
 * @param {string|null|undefined} raw
 * @param {{maxChars?:number}} [options]
 * @returns {string|null} 空结果返回 null
 */
export function normalizeTitle(raw, { maxChars = TITLE_MAX_CHARS } = {}) {
    if (raw == null) return null;
    const limit = Math.max(4, Number(maxChars) || TITLE_MAX_CHARS);
    let t = String(raw);
    // 去掉 markdown 标题/强调/代码符号（标题里不应残留 # * ` _）
    t = t.replace(/[#*`_>]/g, '');
    // 去掉常见中文/英文前缀
    t = t.replace(/^\s*(?:标题|会话标题|对话标题|title)\s*[:：]\s*/i, '');
    // 去掉首尾包裹引号（中文弯引号、直角引号、英文引号）
    t = t.trim().replace(/^[「『“"'‘]+|[」』”"'’]+$/g, '').trim();
    // 空白（含换行/tab/多空格）压成单个空格
    t = t.replace(/\s+/g, ' ').trim();
    // 去掉结尾句读（标题一般不带句号/问号/感叹号）
    t = t.replace(/[。！？!?.;；，,、]+$/g, '').trim();
    if (!t) return null;
    const chars = Array.from(t);
    if (chars.length > limit) {
        // 截断到 limit-1 个字符 + 省略号，保证总长度 ≤ limit
        return `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
    }
    return t;
}

/** 构造标题生成提示词（只要求输出标题本身，避免模型输出解释/引号）。 */
export function buildTitlePrompt(userText, { maxChars = TITLE_MAX_CHARS } = {}) {
    const limit = Math.max(4, Number(maxChars) || TITLE_MAX_CHARS);
    const text = String(userText || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, TITLE_PROMPT_USER_MAX);
    return [
        '你是会话标题生成器。请根据用户的第一条消息，生成一个简短、准确的中文会话标题。',
        `要求：不超过 ${limit} 个汉字或字符；只输出标题本身，不要引号、不要句号、不要任何解释或前缀；`,
        '优先概括核心任务/意图，避免使用「你好」「对话」「聊天」等空泛词；若首条消息是问候且无实质任务，可概括为简短主题。',
        `用户首条消息：${text}`,
    ].join('\n');
}

/** 取首条用户消息文本：优先显式传入（发送时 user 事件可能尚未 append），否则从事件日志找。 */
export function pickFirstUserText(session, fallback = '') {
    const fb = String(fallback || '').trim();
    if (fb) return fb;
    for (const e of session?.events || []) {
        if (e.type === SESSION_EVENTS.USER_MESSAGE) {
            const t = String(e.data?.content ?? '').replace(/\s+/g, ' ').trim();
            if (t) return t;
        }
    }
    return '';
}

/**
 * 调度守卫：判断某会话此刻是否应自动生成标题。
 * @returns {{ok:boolean, reason?:string}}
 */
export function shouldAutoTitle({ session, enabled = true, hasGenerator = true } = {}) {
    if (enabled === false) return { ok: false, reason: 'disabled' };
    if (!session) return { ok: false, reason: 'no-session' };
    if (session.meta?.manualTitle === true) return { ok: false, reason: 'manual-locked' };
    if (session.meta?.titleGenerated === true || session.meta?.titleSource === TITLE_SOURCES.LLM) {
        return { ok: false, reason: 'already-generated' };
    }
    if (!hasGenerator) return { ok: false, reason: 'no-generator' };
    return { ok: true };
}

/**
 * 会话标题服务（注册为 ctx.titles）。
 * config: { enabled, maxChars, generate }
 */
export class SessionTitleService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.enabled = config.enabled !== false;
        this.maxChars = Number(config.maxChars) > 0 ? Number(config.maxChars) : TITLE_MAX_CHARS;
        this.generate = typeof config.generate === 'function' ? config.generate : null;
        /** @type {Map<string, Promise>} 同一会话并发调度去重 */
        this._inflight = new Map();
        /** @type {Map<string, AbortController>} 支持切换会话/取消 */
        this._controllers = new Map();
        ctx.service('titles', this);
    }

    /** 装配层在每次按设置重注册适配器时调用，注入最新通道的生成器与开关。 */
    configure({ generate, enabled, maxChars } = {}) {
        if (typeof generate === 'function') this.generate = generate;
        if (enabled !== undefined) this.enabled = enabled !== false;
        if (maxChars !== undefined && Number(maxChars) > 0) this.maxChars = Number(maxChars);
    }

    isEnabled() {
        return this.enabled !== false;
    }

    /**
     * 异步调度某会话的自动标题（不阻塞调用方）。同会话并发调用复用同一 Promise。
     * @param {string} sessionId
     * @param {{userText?:string, signal?:AbortSignal, channel?:string, model?:string}} [opts]
     * @returns {Promise<{ok:boolean, source?:string, title?:string, reason?:string, sessionId?:string}>}
     */
    schedule(sessionId, opts = {}) {
        if (!sessionId) return Promise.resolve({ ok: false, reason: 'no-id' });
        const existing = this._inflight.get(sessionId);
        if (existing) return existing;

        const session = this.ctx.getService?.('sessions')?.get?.(sessionId)
            || this.ctx.getService?.('persistence')?.loadSession?.(sessionId)
            || null;
        const guard = shouldAutoTitle({
            session,
            enabled: this.enabled,
            hasGenerator: !!this.generate,
        });
        if (!guard.ok) return Promise.resolve({ ok: false, reason: guard.reason, sessionId });

        const controller = new AbortController();
        this._controllers.set(sessionId, controller);
        if (opts.signal) {
            if (opts.signal.aborted) controller.abort();
            else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
        }

        const promise = this._run(session, sessionId, { ...opts, signal: controller.signal })
            .finally(() => {
                this._inflight.delete(sessionId);
                this._controllers.delete(sessionId);
            });
        this._inflight.set(sessionId, promise);
        return promise;
    }

    async _run(session, sessionId, opts) {
        const userText = pickFirstUserText(session, opts.userText);
        if (!userText) return { ok: false, reason: 'no-user-message', sessionId };

        let raw = '';
        try {
            raw = await this.generate({ userText, sessionId, signal: opts.signal });
        } catch (err) {
            if (err?.name === 'AbortError' || err?.code === 'ABORTED') {
                return { ok: false, reason: 'cancelled', sessionId };
            }
            return this._fallback(session, sessionId, `generate-failed:${err?.code || err?.message || 'error'}`);
        }

        const title = normalizeTitle(raw, { maxChars: this.maxChars });
        if (!title) return this._fallback(session, sessionId, 'empty-title');

        this.applyTitle(session, title, {
            source: TITLE_SOURCES.LLM,
            channel: opts.channel || '',
            model: opts.model || '',
        });
        return { ok: true, source: TITLE_SOURCES.LLM, title, sessionId };
    }

    /** 生成失败/空标题：不写 LLM meta，仅确保落盘（PersistenceService 会按首条消息派生）。 */
    _fallback(session, sessionId, reason) {
        try { this.ctx.getService?.('persistence')?.saveSession?.(session); } catch { /* 落盘失败不阻断 */ }
        return {
            ok: false,
            source: TITLE_SOURCES.DERIVED,
            reason,
            sessionId,
            fallback: summarizeTitle(session),
        };
    }

    /** 写入 LLM 标题：更新 meta、追加 session/title 事件、立即落盘并广播实时事件。 */
    applyTitle(session, title, meta = {}) {
        if (!session) return null;
        session.meta = {
            ...(session.meta || {}),
            title,
            titleSource: TITLE_SOURCES.LLM,
            titleGenerated: true,
            titleUpdatedAt: Date.now(),
            ...meta,
        };
        const event = session.append(SESSION_EVENTS.SESSION_TITLE, {
            title,
            source: TITLE_SOURCES.LLM,
            ...meta,
        });
        try { this.ctx.getService?.('persistence')?.saveSession?.(session); } catch { /* 落盘失败不阻断 */ }
        this.ctx.emit?.(SESSION_EVENTS.SESSION_TITLE, session, event);
        return event;
    }

    /** 取消某会话进行中的标题生成（切换会话时可选调用）。 */
    cancel(sessionId) {
        const c = this._controllers.get(sessionId);
        if (c) { try { c.abort(); } catch { /* ignore */ } }
    }

    cancelAll() {
        for (const c of this._controllers.values()) {
            try { c.abort(); } catch { /* ignore */ }
        }
    }
}

/** 插件挂载函数。 */
export function sessionTitlePlugin(ctx, config) {
    return new SessionTitleService(ctx, config);
}
