// src/dsh/token-meter.js
// 浏览器精简版上下文 / token 计量（语义参考 dsh packages/llm/token-meter，MIT）。
//
// 与上游完整 token-meter 的差异：不做路由级图片视觉定价与 surface fold 增量，
// 只提供本扩展面板与 P0-5 压缩增强所需的可靠信号：
//   1. 纯函数启发式估算（CJK 感知；图片块 / 工具结果 / 工具调用均计入）；
//   2. ST / provider 真实 usage 锚定优先（recordUsage），无锚点时回退估算；
//   3. 模型上下文窗口由 UI 层 best-effort 注入，未知时用保守默认并显式标 estimated；
//   4. 压力快照（used / window / remaining / ratio / level / shouldCompact）。
//
// 注意：本计量是用户可见的参考值，不是计费或硬门控；provider usage 为最近一次请求的
// prompt 大小（不含输出），估算值为当前投影表层的保守近似。

import { safeStringify } from './safe-json.js';

export const TOKEN_METER_EVENTS = {
    UPDATED: 'token-meter/updated',
};

/** 未知模型窗口时的保守默认（偏安全，更早提示压缩；UI 会标注「估算」）。 */
export const DEFAULT_CONTEXT_WINDOW = 32768;
export const COMPACT_WARN_RATIO = 0.75;
export const COMPACT_CRITICAL_RATIO = 0.9;
/** 无路由视觉定价时，单张图片的固定启发 token。 */
export const DEFAULT_IMAGE_TOKENS = 1200;

const ROLE_OVERHEAD = 4;
const BLOCK_OVERHEAD = 4;
const CJK_RE = /[　-〿぀-ヿ가-힯一-鿿豈-﫿]/g;

function toNonNegInt(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * 文本 token 启发式：CJK 字符约 1 token/字，其余字符约 4 字符/token（向上取整）。
 * 纯函数、无依赖，空串返回 0。
 */
export function estimateTextTokens(text) {
    const s = String(text ?? '');
    if (!s) return 0;
    const cjk = (s.match(CJK_RE) || []).length;
    const other = s.length - cjk;
    return cjk + Math.ceil(other / 4);
}

function estimateBlockTokens(block, opts = {}) {
    if (block == null) return 0;
    if (typeof block === 'string') return estimateTextTokens(block) + BLOCK_OVERHEAD;
    if (typeof block !== 'object') return estimateTextTokens(String(block));

    const type = String(block.type || '');
    if (type === 'text' || type === 'reasoning') {
        return estimateTextTokens(block.text ?? block.content ?? '') + BLOCK_OVERHEAD;
    }
    if (type === 'image' || type === 'image_url') {
        if (Number.isFinite(block.tokens)) return Math.round(block.tokens);
        return (opts.imageTokens || DEFAULT_IMAGE_TOKENS) + BLOCK_OVERHEAD;
    }
    if (type === 'tool_call') {
        const args = typeof block.arguments === 'string'
            ? block.arguments
            : safeStringify(block.arguments ?? {});
        return estimateTextTokens(block.name || '') + estimateTextTokens(args) + BLOCK_OVERHEAD;
    }
    if (type === 'tool_result') {
        return estimateContentTokens(block.content ?? block.text ?? '', opts) + BLOCK_OVERHEAD;
    }
    // 未知块（含 tool_calls 等）保守按 JSON 结构计价。
    return estimateTextTokens(safeStringify(block)) + BLOCK_OVERHEAD;
}

/** 估算一段 content（字符串或 content blocks 数组）。 */
export function estimateContentTokens(content, opts = {}) {
    if (content == null) return 0;
    if (typeof content === 'string') return estimateTextTokens(content);
    if (typeof content === 'number' || typeof content === 'boolean') return estimateTextTokens(String(content));
    if (Array.isArray(content)) {
        let total = 0;
        for (const block of content) total += estimateBlockTokens(block, opts);
        return total;
    }
    if (typeof content === 'object') return estimateTextTokens(safeStringify(content));
    return 0;
}

/** 估算单条模型可见消息（role framing + content + 工具调用参数 + name）。 */
export function estimateMessageTokens(message, opts = {}) {
    if (!message || typeof message !== 'object') return 0;
    let total = ROLE_OVERHEAD;
    total += estimateContentTokens(message.content, opts);
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        total += estimateTextTokens(safeStringify(message.tool_calls));
    }
    if (message.name) total += estimateTextTokens(message.name);
    return total;
}

/** 估算消息数组（Session.deriveMessages() 投影结果）。 */
export function estimateMessagesTokens(messages, opts = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    let total = 0;
    for (const m of messages) total += estimateMessageTokens(m, opts);
    return total;
}

/**
 * 从 ST / provider 响应中 best-effort 提取 usage。
 * 兼容 `{usage:{prompt_tokens,...}}`、`{usage:{input_tokens,output_tokens}}`、
 * 顶层 `{prompt_tokens,completion_tokens}`、`{data:{usage}}`。无法识别返回 null。
 */
export function extractUsageFromResponse(resp) {
    if (!resp || typeof resp !== 'object') return null;
    const u = (resp.usage && typeof resp.usage === 'object')
        ? resp.usage
        : (resp.data && resp.data.usage && typeof resp.data.usage === 'object')
            ? resp.data.usage
            : (resp.prompt_tokens != null || resp.input_tokens != null ? resp : null);
    if (!u) return null;

    const promptTokens = toNonNegInt(u.prompt_tokens ?? u.promptTokens ?? u.input_tokens ?? u.inputTokens);
    const completionTokens = toNonNegInt(u.completion_tokens ?? u.completionTokens ?? u.output_tokens ?? u.outputTokens);
    let totalTokens = toNonNegInt(u.total_tokens ?? u.totalTokens);
    if (totalTokens == null && (promptTokens != null || completionTokens != null)) {
        totalTokens = (promptTokens || 0) + (completionTokens || 0);
    }
    if ((promptTokens == null || promptTokens <= 0) && (totalTokens == null || totalTokens <= 0)) return null;
    return { promptTokens, completionTokens, totalTokens };
}

/** 归一化外部传入的 usage（既支持原始响应，也支持已归一的 {promptTokens,...}）。 */
function normalizeUsageInput(usage) {
    if (!usage || typeof usage !== 'object') return null;
    if (Number.isFinite(usage.promptTokens) || Number.isFinite(usage.totalTokens)) {
        return {
            promptTokens: toNonNegInt(usage.promptTokens),
            completionTokens: toNonNegInt(usage.completionTokens),
            totalTokens: toNonNegInt(usage.totalTokens),
        };
    }
    return extractUsageFromResponse(usage);
}

/** 归一化上下文窗口（正整数），非法返回 null。 */
export function normalizeContextWindow(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n);
}

/**
 * 纯函数：计算上下文压力快照。
 * @param {object} input
 * @param {number} [input.usagePromptTokens] 最近一次 provider 报告的 prompt token
 * @param {number} [input.estimatedTokens] 当前表层启发式估算
 * @param {number} [input.contextWindow] 模型窗口（未知传 null/0）
 * @param {number} [input.warnRatio=0.75]
 * @param {number} [input.criticalRatio=0.9]
 */
export function computePressure({
    usagePromptTokens = null,
    estimatedTokens = 0,
    contextWindow = null,
    warnRatio = COMPACT_WARN_RATIO,
    criticalRatio = COMPACT_CRITICAL_RATIO,
} = {}) {
    const explicitWindow = normalizeContextWindow(contextWindow);
    const window = explicitWindow || DEFAULT_CONTEXT_WINDOW;
    const windowEstimated = !explicitWindow;

    const hasUsage = Number.isFinite(usagePromptTokens) && usagePromptTokens > 0;
    const usedTokens = hasUsage
        ? Math.round(usagePromptTokens)
        : Math.max(0, Math.round(estimatedTokens || 0));
    const source = hasUsage ? 'usage' : 'estimate';

    const ratio = window > 0 ? usedTokens / window : 0;
    const remaining = Math.max(0, window - usedTokens);
    const level = ratio >= criticalRatio ? 'critical' : ratio >= warnRatio ? 'warn' : 'ok';

    return {
        usedTokens,
        estimatedTokens: Math.max(0, Math.round(estimatedTokens || 0)),
        contextWindow: window,
        windowEstimated,
        remaining,
        ratio,
        source,
        level,
        shouldCompact: level !== 'ok',
        warnRatio,
        criticalRatio,
    };
}

/**
 * Token 计量服务，注册为 ctx.tokenMeter。
 * 配置：{ defaultContextWindow, warnRatio, criticalRatio, imageTokens }
 */
export class TokenMeterService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            defaultContextWindow: normalizeContextWindow(config.defaultContextWindow) || DEFAULT_CONTEXT_WINDOW,
            warnRatio: Number.isFinite(config.warnRatio) ? config.warnRatio : COMPACT_WARN_RATIO,
            criticalRatio: Number.isFinite(config.criticalRatio) ? config.criticalRatio : COMPACT_CRITICAL_RATIO,
            imageTokens: Number.isFinite(config.imageTokens) ? config.imageTokens : DEFAULT_IMAGE_TOKENS,
        };
        /** @type {Map<string, object>} sessionId -> 最近 usage 记录 */
        this.usageBySession = new Map();
        /** @type {Map<string, object>} sessionId -> 模型窗口记录 */
        this.windowBySession = new Map();
        /** @type {Map<string, object>} sessionId -> 最近压力快照 */
        this.lastPressureBySession = new Map();
        this.lastUsage = null;
        ctx.service('tokenMeter', this);
    }

    configure(patch = {}) {
        if (normalizeContextWindow(patch.defaultContextWindow)) {
            this.config.defaultContextWindow = normalizeContextWindow(patch.defaultContextWindow);
        }
        if (Number.isFinite(patch.warnRatio)) this.config.warnRatio = patch.warnRatio;
        if (Number.isFinite(patch.criticalRatio)) this.config.criticalRatio = patch.criticalRatio;
        if (Number.isFinite(patch.imageTokens)) this.config.imageTokens = patch.imageTokens;
    }

    /** 记录一次 provider usage（原始响应或已归一对象均可）；返回归一记录或 null。 */
    recordUsage(sessionId, usage, meta = {}) {
        const normalized = normalizeUsageInput(usage);
        if (!normalized) return null;
        const sid = String(sessionId || '');
        const record = {
            ...normalized,
            at: Date.now(),
            model: meta.model || null,
            contextWindow: normalizeContextWindow(meta.contextWindow),
        };
        if (sid) this.usageBySession.set(sid, record);
        this.lastUsage = record;
        if (record.contextWindow) this.recordContextWindow(sid, record.contextWindow, { model: meta.model, source: 'usage' });

        // 可选：写回会话 meta，刷新后仍保留最近 usage（经 persistence 防抖落盘）。
        const session = meta.session || (sid && this.ctx.sessions?.get?.(sid));
        if (session?.meta) {
            try {
                session.meta.tokenUsage = {
                    promptTokens: record.promptTokens,
                    completionTokens: record.completionTokens,
                    totalTokens: record.totalTokens,
                    at: record.at,
                    model: record.model,
                };
            } catch { /* meta 不可写时仅保留内存 */ }
        }
        this.ctx.emit(TOKEN_METER_EVENTS.UPDATED, { sessionId: sid, usage: record });
        return record;
    }

    /** 记录某会话的模型上下文窗口（UI 从 ST 读取或用户手动设置）。 */
    recordContextWindow(sessionId, window, meta = {}) {
        const w = normalizeContextWindow(window);
        if (!w) return null;
        const sid = String(sessionId || '');
        const record = { window: w, at: Date.now(), model: meta.model || null, source: meta.source || 'st' };
        if (sid) this.windowBySession.set(sid, record);
        return w;
    }

    getContextWindow(sessionId) {
        return this.windowBySession.get(String(sessionId || ''))?.window || null;
    }

    /**
     * 计算某会话当前压力快照。
     * @param {string} sessionId
     * @param {Array} [messages] Session.deriveMessages() 投影
     * @param {object} [opts] { contextWindow, warnRatio, criticalRatio }
     */
    measure(sessionId, messages = [], opts = {}) {
        const sid = String(sessionId || '');
        const usage = this.usageBySession.get(sid);
        const estimated = estimateMessagesTokens(messages, { imageTokens: this.config.imageTokens });
        const window = opts.contextWindow
            ?? this.windowBySession.get(sid)?.window
            ?? this.config.defaultContextWindow;

        const pressure = computePressure({
            usagePromptTokens: usage?.promptTokens ?? usage?.totalTokens,
            estimatedTokens: estimated,
            contextWindow: window,
            warnRatio: opts.warnRatio ?? this.config.warnRatio,
            criticalRatio: opts.criticalRatio ?? this.config.criticalRatio,
        });
        pressure.sessionId = sid;
        pressure.usageAt = usage?.at || null;
        pressure.model = usage?.model || this.windowBySession.get(sid)?.model || null;
        this.lastPressureBySession.set(sid, pressure);
        this.ctx.emit(TOKEN_METER_EVENTS.UPDATED, { sessionId: sid, pressure });
        return pressure;
    }

    /** 供 P0-5 压缩增强使用的上下文压力信号。 */
    contextPressure(sessionId, messages, opts) {
        return this.measure(sessionId, messages, opts);
    }

    shouldCompact(sessionId, messages, opts) {
        const p = this.measure(sessionId, messages, opts);
        return {
            should: p.shouldCompact,
            level: p.level,
            ratio: p.ratio,
            remaining: p.remaining,
            contextWindow: p.contextWindow,
            source: p.source,
        };
    }

    getLastPressure(sessionId) {
        return this.lastPressureBySession.get(String(sessionId || '')) || null;
    }
}

/** 插件挂载函数（供 ctx.plugin(TokenMeterService, config)）。 */
export function tokenMeterPlugin(ctx, config) {
    return new TokenMeterService(ctx, config);
}
