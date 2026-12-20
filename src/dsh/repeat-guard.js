// src/dsh/repeat-guard.js
// 重复工具调用护栏（精简移植 deepseek-ai/deepseek-harness packages/guard/repeat-tool-reminder，MIT）。
//
// 上游语义（packages/guard/repeat-tool-reminder/src/index.ts）：
//   - per-agent 连续重复链（WeakMap<Agent, Chain{key,count}>），key = [工具名, 深键排序后的 canonical 参数]；
//   - post-execute 观察计数：denied / 失败调用同样计数（模型锤被拒调用正是要打断的循环）；
//   - restartCountAfter 成功匹配（如 wait / job 读状态）：删链且本次不计次，优先于 include/exclude；
//   - include/exclude 为工具名 `*` 通配谓词，未命中的调用透明（既不计数也不重置）；
//   - 仅在 count 恰好命中 thresholds（默认 [3,5,8]）时提醒：首档 gentle，后续 detailed（含工具/次数/参数预览）；
//   - 只观察并追加提醒上下文，绝不否决、不改写调用；agent/pre-step 遇真实用户消息重置链。
//
// 浏览器适配（st-dsh 差异）：
//   st-dsh 的 tools/post-execute waterfall 返回值被 ToolsService 丢弃、且没有上游 additionalContexts 消费方，
//   因此 post-execute 观察到提醒后先入队（按 agent），再由 agent/pre-step 把提醒作为【瞬态 messages】前置注入
//   （只存在于本步请求数组，不 append 进 session 持久历史），语义等价上游 additionalContexts 前置。
//   turn 边界（agent-loop 每 turn step===1）重置链与待注入队列，等价上游「pre-step 遇 user 消息重置」。

import { TOOL_EVENTS, AGENT_EVENTS, GUARD_EVENTS } from './events.js';

export const DEFAULT_REPEAT_GUARD_CONFIG = {
    enabled: true,
    thresholds: [3, 5, 8],
    include: [],
    exclude: [],
    restartCountAfter: [],
    argumentsPreviewChars: 500,
};

/** 首档（thresholds[0]，默认 3）温和提醒；文案本地化，语义对齐上游 GENTLE_REMINDER。 */
export const GENTLE_REMINDER =
    '检测到你正在用完全相同的参数重复调用同一个工具。请先仔细分析上一次返回结果：'
    + '若任务尚未完成，请换一种方法或调整参数，而不是原样重复调用。';

/** 后续阈值（默认 5/8）详细提醒：点名工具、连续次数与截断后的 canonical 参数。 */
export function buildDetailedReminder(toolName, count, canonicalArguments) {
    return [
        '检测到重复工具调用：',
        `- 工具：${toolName}`,
        `- 连续次数：${count}`,
        `- 参数：${canonicalArguments}`,
        '这些重复调用没有推进任务。请勿再以完全相同的参数调用该工具；请查看最新结果，'
        + '选择不同的动作或参数，或在已收集足够证据时结束任务。',
    ].join('\n');
}

/** 深键排序（数组保序、对象键字典序），使仅属性顺序不同的参数 canonical 相同。 */
export function sortJsonValue(value) {
    if (Array.isArray(value)) return value.map(sortJsonValue);
    if (value !== null && typeof value === 'object') {
        const record = value;
        const sorted = {};
        for (const key of Object.keys(record).sort()) {
            sorted[key] = sortJsonValue(record[key]);
        }
        return sorted;
    }
    return value;
}

/** 参数 canonical 字符串：深键排序后 JSON.stringify；异常输入（循环引用等）回退 String。 */
export function canonicalize(argumentsValue) {
    try {
        return JSON.stringify(sortJsonValue(argumentsValue));
    } catch {
        return String(argumentsValue);
    }
}

/** 把一个 `*` 通配模式编译为锚定正则（其余正则元字符按字面转义）。 */
export function wildcardToRegExp(pattern) {
    const escaped = String(pattern || '').replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`);
    return new RegExp(`^${escaped.replaceAll('*', '.*')}$`);
}

/**
 * 严格校验 thresholds（对齐上游 fail-loud 契约）：非空、整数 ≥2、无重复，返回升序副本。
 * 供测试与加载期显式校验；浏览器用户配置走 normalizeThresholds 宽容规范化。
 */
export function validateThresholds(values) {
    if (!Array.isArray(values) || values.length === 0) {
        throw new Error('repeat-guard: thresholds 不能为空');
    }
    for (const value of values) {
        if (!Number.isInteger(value) || value < 2) {
            throw new Error(`repeat-guard: 非法阈值 ${value} —— 每个阈值必须是 ≥2 的整数`);
        }
    }
    if (new Set(values).size !== values.length) {
        throw new Error('repeat-guard: thresholds 不能包含重复值');
    }
    return [...values].sort((a, b) => a - b);
}

/** 宽容规范化 thresholds（用户 settings 输入）：非法/空回退默认，过滤、去重、升序。 */
export function normalizeThresholds(values, fallback = DEFAULT_REPEAT_GUARD_CONFIG.thresholds) {
    if (!Array.isArray(values)) return [...fallback];
    const cleaned = values
        .map(v => Number(v))
        .filter(v => Number.isInteger(v) && v >= 2);
    if (cleaned.length === 0) return [...fallback];
    return [...new Set(cleaned)].sort((a, b) => a - b);
}

/** 规范化通配模式列表：非数组/空串剔除，trim。 */
export function normalizePatternList(list) {
    if (!Array.isArray(list)) return [];
    return list.map(item => String(item ?? '').trim()).filter(Boolean);
}

/** 头部截断 canonical 参数用于详细提醒，标注省略字符数；只约束模型可见文本，链 key 始终用完整串。 */
export function previewArguments(canonical, cap) {
    const text = String(canonical || '');
    const limit = Number.isInteger(cap) && cap >= 1 ? cap : 500;
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}… (+${text.length - limit} more chars)`;
}

/** 合并默认配置并宽容规范化（浏览器扩展配置来自用户 settings，坏配置不应拖垮启动）。 */
export function normalizeRepeatGuardConfig(input = {}) {
    const thresholds = normalizeThresholds(input.thresholds, DEFAULT_REPEAT_GUARD_CONFIG.thresholds);
    let previewChars = Number(input.argumentsPreviewChars);
    if (!Number.isInteger(previewChars) || previewChars < 1) previewChars = DEFAULT_REPEAT_GUARD_CONFIG.argumentsPreviewChars;
    return {
        enabled: input.enabled !== false,
        thresholds,
        include: normalizePatternList(input.include),
        exclude: normalizePatternList(input.exclude),
        restartCountAfter: normalizePatternList(input.restartCountAfter),
        argumentsPreviewChars: previewChars,
    };
}

/** 工具名是否参与链：include 非空时需命中其一；exclude 命中即透明。 */
export function isToolTracked(toolName, { includePatterns = [], excludePatterns = [] } = {}) {
    const name = String(toolName || '');
    if (includePatterns.length > 0 && !includePatterns.some(re => re.test(name))) return false;
    return !excludePatterns.some(re => re.test(name));
}

/**
 * 纯状态机：推进某 agent 的连续重复链并返回可能的提醒。
 * @param {{key:string,count:number}|null} chain 上一链
 * @param {{agent:object, name:string, arguments:object, parent?:object}} exec
 * @param {object} runtime { thresholds, thresholdSet, includePatterns, excludePatterns, restartPatterns, argumentsPreviewChars }
 * @returns {{chain:object|null, reminder:object|null, reset:boolean, skipped:boolean}}
 *   reset=true 表示 restart 成功匹配已删链（本次不计）；skipped=true 表示嵌套/透明调用未计数。
 */
export function advanceRepeatChain(chain, exec, runtime) {
    const {
        thresholds,
        thresholdSet,
        includePatterns = [],
        excludePatterns = [],
        restartPatterns = [],
        argumentsPreviewChars = 500,
    } = runtime || {};

    // 嵌套执行（上游 exec.parent !== undefined）不计；st-dsh 子代理为独立 agent 对象，WeakMap 天然隔离。
    if (!exec || !exec.agent || exec.parent !== undefined) {
        return { chain: chain || null, reminder: null, reset: false, skipped: true };
    }

    const isError = exec.result?.isError === true || exec.result?.ok === false;

    // restartCountAfter 优先：成功的 wait/job 读状态调用删链且本次不计（失败调用仍计数）。
    if (!isError && restartPatterns.some(re => re.test(exec.name))) {
        return { chain: null, reminder: null, reset: true, skipped: false };
    }

    // include/exclude 透明：既不计数也不重置。
    if (!isToolTracked(exec.name, { includePatterns, excludePatterns })) {
        return { chain: chain || null, reminder: null, reset: false, skipped: true };
    }

    const canonical = canonicalize(exec.arguments);
    const key = JSON.stringify([exec.name, canonical]);
    const count = chain && chain.key === key ? chain.count + 1 : 1;
    const nextChain = { key, count };

    if (!thresholdSet || !thresholdSet.has(count)) {
        return { chain: nextChain, reminder: null, reset: false, skipped: false };
    }

    const tier = count === thresholds[0] ? 'gentle' : 'detailed';
    const text = tier === 'gentle'
        ? GENTLE_REMINDER
        : buildDetailedReminder(exec.name, count, previewArguments(canonical, argumentsPreviewChars));

    return {
        chain: nextChain,
        reminder: { tool: exec.name, count, tier, text, canonical },
        reset: false,
        skipped: false,
    };
}

/**
 * 重复调用护栏服务（注册为 ctx.repeatGuard）。
 * 构造时挂载 tools/post-execute（观察入队）与 agent/pre-step（瞬态注入 + turn 重置）。
 */
export class RepeatGuardService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = normalizeRepeatGuardConfig(config);
        this._applyPatterns();
        /** @type {WeakMap<object, {key:string,count:number}>} 每 agent 连续重复链 */
        this.chains = new WeakMap();
        /** @type {Map<object, Array<object>>} 每 agent 待在下一 pre-step 注入的提醒队列 */
        this.pending = new Map();
        this._disposers = [];

        ctx.service('repeatGuard', this);

        this._disposers.push(ctx.on(TOOL_EVENTS.TOOLS_POST_EXECUTE, (payload, next) => this._onPostExecute(payload, next)));
        this._disposers.push(ctx.on(AGENT_EVENTS.AGENT_PRE_STEP, (payload, next) => this._onPreStep(payload, next)));
    }

    _applyPatterns() {
        const c = this.config;
        this.thresholdSet = new Set(c.thresholds);
        this.includePatterns = c.include.map(wildcardToRegExp);
        this.excludePatterns = c.exclude.map(wildcardToRegExp);
        this.restartPatterns = c.restartCountAfter.map(wildcardToRegExp);
    }

    /** 热更新配置（设置变更后调用）；宽容规范化，坏值回退默认。 */
    configure(patch = {}) {
        this.config = normalizeRepeatGuardConfig({ ...this.config, ...patch });
        this._applyPatterns();
        return this.config;
    }

    _runtime() {
        return {
            thresholds: this.config.thresholds,
            thresholdSet: this.thresholdSet,
            includePatterns: this.includePatterns,
            excludePatterns: this.excludePatterns,
            restartPatterns: this.restartPatterns,
            argumentsPreviewChars: this.config.argumentsPreviewChars,
        };
    }

    /** 清空某 agent 的链与待注入队列（turn 边界 / 显式重置）。 */
    resetAgent(agent) {
        if (!agent) return;
        this.chains.delete(agent);
        this.pending.delete(agent);
    }

    /** 取出并清空某 agent 的待注入提醒（pre-step 调用）。 */
    drainPending(agent) {
        if (!agent) return [];
        const queue = this.pending.get(agent);
        if (!queue || queue.length === 0) return [];
        this.pending.delete(agent);
        return queue;
    }

    _onPostExecute(payload, next) {
        try {
            if (this.config.enabled && payload?.agent) {
                const exec = {
                    agent: payload.agent,
                    name: payload.call?.name,
                    arguments: payload.call?.arguments,
                    parent: payload.parent,
                    result: payload.outcome,
                };
                const previous = this.chains.get(payload.agent) || null;
                const { chain, reminder, reset } = advanceRepeatChain(previous, exec, this._runtime());
                if (reset) {
                    this.chains.delete(payload.agent);
                } else if (chain) {
                    this.chains.set(payload.agent, chain);
                }
                if (reminder) {
                    const queue = this.pending.get(payload.agent) || [];
                    queue.push(reminder);
                    this.pending.set(payload.agent, queue);
                    this.ctx.emit(GUARD_EVENTS.REPEAT_REMINDER, {
                        agent: payload.agent,
                        session: payload.session || null,
                        tool: reminder.tool,
                        count: reminder.count,
                        tier: reminder.tier,
                        text: reminder.text,
                    });
                }
            }
        } catch (err) {
            this.ctx.logger?.warn?.('[st-dsh:repeatGuard] post-execute 异常：', err);
        }
        // 透传原始 payload（无参 next 保持 waterfall 形态），绝不短路/改写工具结果。
        return next();
    }

    _onPreStep(payload, next) {
        try {
            const agent = payload?.agent;
            if (agent) {
                // turn 边界（每 turn 第一步）重置链与跨 turn 残留队列，等价上游遇真实 user 消息重置。
                if (payload.step === 1) this.resetAgent(agent);

                if (this.config.enabled) {
                    const reminders = this.drainPending(agent);
                    if (reminders.length > 0) {
                        const noticeText = reminders.map(r => r.text).join('\n\n');
                        const injected = {
                            role: 'user',
                            content: noticeText,
                            __stdshGuard: 'repeat-tool-reminder',
                            source: { kind: 'repeat-tool-reminder', form: 'notice' },
                        };
                        const messages = [...(payload.messages || []), injected];
                        return next({ ...payload, messages });
                    }
                }
            }
        } catch (err) {
            this.ctx.logger?.warn?.('[st-dsh:repeatGuard] pre-step 异常：', err);
        }
        return next();
    }

    dispose() {
        for (const dispose of this._disposers) {
            try { dispose(); } catch { /* ignore */ }
        }
        this._disposers = [];
        this.chains = new WeakMap();
        this.pending.clear();
    }
}

/** 插件式挂载（与 approvalPlugin 同构）：new RepeatGuardService(ctx, config)。 */
export function repeatGuardPlugin(ctx, config = {}) {
    const service = new RepeatGuardService(ctx, config);
    return () => service.dispose();
}
