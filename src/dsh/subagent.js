// src/dsh/subagent.js
// in-process 子代理委派（P1-1，精简对齐 deepseek-harness packages/subagent 的
// spawn-in-process + tool-subagent 语义，MIT 浏览器 ESM 移植）。
//
// 本仓为「单 Context、会话即 Agent 作用域」的精简形态：
//   子代理 = 独立 Session（隔离上下文，事件不进父会话 deriveMessages）+ 独立 AgentHandle，
//   共享同一 ctx 的 tools / llm / approval / services；spawn 同步 await 子 agent 跑完，
//   把 final 文本与步骤数投影为父工具结果；spawnMany 用 Promise.all 真正并行。
//
// 与上游的差异（刻意精简，不照搬 1600 行 manager）：
//   - 不做后台异步激活 / 完成通知 / send_message / control 工具（P1-1 聚焦 spawn + 并行 + 汇总）；
//   - 子代理权限固定：非 full 模式下子 agent 内需审批的工具在 approval 层自动拒绝（见 approval.js）；
//   - 子会话 meta.ephemeral=true，persistence 不落盘，避免污染会话列表。

import { SESSION_EVENTS, SUBAGENT_EVENTS } from './events.js';
import { createSessionId } from './session.js';

export const SUBAGENT_ERROR_CODES = {
    DISABLED: 'SUBAGENT_DISABLED',
    NO_PARENT: 'SUBAGENT_NO_PARENT',
    DEPTH_EXCEEDED: 'SUBAGENT_DEPTH_EXCEEDED',
    CONCURRENCY_LIMIT: 'SUBAGENT_CONCURRENCY_LIMIT',
    INVALID_TASK: 'SUBAGENT_INVALID_TASK',
    UNAVAILABLE: 'SUBAGENT_UNAVAILABLE',
    TIMEOUT: 'SUBAGENT_TIMEOUT',
    FAILED: 'SUBAGENT_FAILED',
};

export const DEFAULT_MAX_DEPTH = 1;
export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_MAX_STEPS = 8;
export const DEFAULT_TIMEOUT_MS = 600000;
export const MAX_NAME_LEN = 32;
export const MAX_TASK_CHARS = 20000;

/**
 * 委派上下文指引：作为子会话内的 system 消息注入（作用域严格限定在子 session，
 * 不写全局 systemPrompt 服务，避免并行子代理互相覆盖全局 section）。
 * 对齐上游 SUBAGENT_DELEGATION_CONTEXT 的「权限固定、不升级、限制写进回复」语义。
 */
export const SUBAGENT_DELEGATION_CONTEXT = [
    '你是被委派的子代理（subagent）：你的权限范围在启动时已固定，无法在本会话内扩大。',
    '需要审批的操作会被自动拒绝；若任务确需超出当前权限，不要反复重试被拒操作，',
    '请在最终回复中明确说明该限制与所需权限，由委派你的父代理决定后续处理。',
    '你在独立上下文中工作，只向委派你的父代理返回结果（最终答复），不要把中间步骤当作最终结论。',
].join('\n');

/** 读取 agent 的委派深度（根 agent 为 0；非法值按 0 处理）。 */
export function delegationDepthOf(agent) {
    const d = Number(agent?.agentOptions?.subagentDepth);
    return Number.isSafeInteger(d) && d >= 0 ? d : 0;
}

/**
 * 计算子代理深度并强制上限（对齐上游 resolveChildDepth）。
 * @param {number} parentDepth 父 agent 深度
 * @param {number} maxDepth 绝对上限（0 表示禁止委派）
 * @returns {number} 子代理深度
 * @throws {{code:string,attemptedDepth?:number,maxDepth?:number}} 超限时抛出 DEPTH_EXCEEDED
 */
export function resolveChildDepth(parentDepth, maxDepth) {
    const childDepth = parentDepth + 1;
    if (!Number.isSafeInteger(childDepth)) {
        const err = new Error('子代理深度超出安全整数范围');
        err.code = 'INVALID_DEPTH';
        throw err;
    }
    if (Number.isFinite(maxDepth) && childDepth > maxDepth) {
        const err = new Error(`子代理委派深度 ${childDepth} 超过上限 ${maxDepth}`);
        err.code = 'DEPTH_EXCEEDED';
        err.attemptedDepth = childDepth;
        err.maxDepth = maxDepth;
        throw err;
    }
    return childDepth;
}

/**
 * 解析子代理 AgentOptions：继承父 provider/model/maxTokens/maxSteps，
 * 显式 overrides 覆盖，盖 subagentDepth 与 delegated 标记（对齐上游 resolveChildAgentOptions）。
 */
export function resolveChildAgentOptions(parent, overrides = {}, childDepth = 1) {
    const po = parent?.agentOptions || {};
    const resolved = {
        provider: overrides.provider || po.provider || 'st',
        subagentDepth: childDepth,
        delegated: true,
    };
    const model = overrides.model || po.model;
    if (model) resolved.model = String(model);
    const maxTokens = Number(overrides.maxTokens) || Number(po.maxTokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) resolved.maxTokens = maxTokens;
    const maxSteps = Number(overrides.maxSteps) || Number(po.maxSteps);
    if (Number.isFinite(maxSteps) && maxSteps > 0) resolved.maxSteps = maxSteps;
    const allowlist = Array.isArray(overrides.toolAllowlist) ? overrides.toolAllowlist : overrides.tools;
    if (Array.isArray(allowlist) && allowlist.length) {
        resolved.toolAllowlist = allowlist.map(String);
    }
    return resolved;
}

/** 构造子会话持久化/内存元数据（血缘 + 临时标记 + 深度，对齐上游 childSessionMeta）。 */
export function buildChildSessionMeta(parent, childDepth, opts = {}) {
    return {
        origin: 'subagent',
        ephemeral: true,
        parentSessionId: opts.parentSessionId || parent?.session?.id || null,
        parentAgentId: parent?.id || null,
        delegationDepth: childDepth,
        label: String(opts.label || '').slice(0, 80),
        childName: opts.name || null,
        createdAt: Date.now(),
    };
}

/** 规范化子代理短名：小写字母/数字/连字符，字母开头，≤32 字符；缺省 agent-N。 */
export function normalizeSubagentName(name, counter = 1) {
    let n = String(name || '').trim().toLowerCase();
    n = n.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_NAME_LEN);
    if (!n) n = `agent-${counter}`;
    if (!/^[a-z]/.test(n)) n = `agent-${n}`.slice(0, MAX_NAME_LEN);
    return n;
}

/** 校验并归一化委派任务输入（task 与 prompt 别名兼容；description 缺省取任务首段）。 */
export function normalizeSubagentTask(args = {}) {
    const task = String(args.task ?? args.prompt ?? '').trim();
    if (!task) {
        return { ok: false, code: SUBAGENT_ERROR_CODES.INVALID_TASK, error: '缺少必填参数 task（完整、自包含的子任务描述）' };
    }
    if (task.length > MAX_TASK_CHARS) {
        return { ok: false, code: SUBAGENT_ERROR_CODES.INVALID_TASK, error: `子任务描述过长（上限 ${MAX_TASK_CHARS} 字符）` };
    }
    const description = String(args.description || args.label || '').trim().slice(0, 80)
        || task.replace(/\s+/g, ' ').slice(0, 40);
    return { ok: true, task, description };
}

/** 把 agent.run 结果投影为可 JSON 序列化的父工具结果（剔除 agent/session 实例）。 */
export function projectChildResult(runResult = {}, meta = {}) {
    const out = {
        ok: runResult.ok !== false,
        childId: meta.childId || null,
        childName: meta.childName || null,
        sessionId: meta.sessionId || null,
        final: String(runResult.final || ''),
        steps: Array.isArray(runResult.steps) ? runResult.steps.length : 0,
        aborted: !!runResult.aborted,
    };
    if (runResult.error) out.error = String(runResult.error);
    return out;
}

/**
 * 子代理服务（ctx.subagents）。注册为单例；spawn 同步执行并返回结构化结果。
 * config: { enabled, maxDepth, maxConcurrent, defaultMaxSteps, timeoutMs }
 */
export class SubagentService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            maxDepth: Number.isFinite(Number(config.maxDepth)) ? Number(config.maxDepth) : DEFAULT_MAX_DEPTH,
            maxConcurrent: Number.isFinite(Number(config.maxConcurrent)) ? Math.max(1, Number(config.maxConcurrent)) : DEFAULT_MAX_CONCURRENT,
            defaultMaxSteps: Number.isFinite(Number(config.defaultMaxSteps)) ? Number(config.defaultMaxSteps) : DEFAULT_MAX_STEPS,
            timeoutMs: Number.isFinite(Number(config.timeoutMs)) ? Number(config.timeoutMs) : DEFAULT_TIMEOUT_MS,
        };
        /** @type {Map<string,{childId:string,childName:string,sessionId:string,status:string,startedAt:number,agentId?:string}>} */
        this.active = new Map();
        this.counter = 0;
        ctx.service('subagents', this);
    }

    configure(patch = {}) {
        if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
        if (Number.isFinite(Number(patch.maxDepth))) this.config.maxDepth = Number(patch.maxDepth);
        if (Number.isFinite(Number(patch.maxConcurrent))) this.config.maxConcurrent = Math.max(1, Number(patch.maxConcurrent));
        if (Number.isFinite(Number(patch.defaultMaxSteps))) this.config.defaultMaxSteps = Number(patch.defaultMaxSteps);
        if (Number.isFinite(Number(patch.timeoutMs))) this.config.timeoutMs = Number(patch.timeoutMs);
        return this.getState();
    }

    isEnabled() {
        return this.config.enabled;
    }

    resolveMaxDepth() {
        return this.config.maxDepth;
    }

    getState() {
        return {
            enabled: this.config.enabled,
            maxDepth: this.config.maxDepth,
            maxConcurrent: this.config.maxConcurrent,
            defaultMaxSteps: this.config.defaultMaxSteps,
            timeoutMs: this.config.timeoutMs,
            active: this.active.size,
        };
    }

    listActive() {
        return [...this.active.values()];
    }

    /**
     * 派生并运行一个子代理。
     * @param {object} options
     * @param {object} options.parent 父 AgentHandle（exec.agent，必填）
     * @param {string} options.task 自包含子任务
     * @param {string} [options.description] 短标签
     * @param {string} [options.name] 子代理短名
     * @param {string} [options.systemPrompt] 子代理专属系统提示（子会话 system 消息）
     * @param {string} [options.provider] / [options.model] / [options.maxTokens] / [options.maxSteps]
     * @param {string[]} [options.tools] 工具名白名单
     * @param {number} [options.timeoutMs]
     * @param {AbortSignal} [options.signal] 父 turn 中止信号（联动 abort 子代理）
     * @returns {Promise<object>} 结构化结果（ok/childId/final/steps/error/code）
     */
    async spawn(options = {}) {
        const parent = options.parent;
        if (!this.config.enabled) {
            return { ok: false, code: SUBAGENT_ERROR_CODES.DISABLED, error: '子代理功能已在设置中关闭（subagentEnabled=false）' };
        }
        if (!parent) {
            return { ok: false, code: SUBAGENT_ERROR_CODES.NO_PARENT, error: 'subagent 工具必须由调用中的 Agent 发起（缺少 exec.agent）' };
        }

        // 1) 深度预算（默认 1 层；maxDepth=0 禁止委派）
        const parentDepth = delegationDepthOf(parent);
        let childDepth;
        try {
            childDepth = resolveChildDepth(parentDepth, this.config.maxDepth);
        } catch (err) {
            return { ok: false, code: SUBAGENT_ERROR_CODES.DEPTH_EXCEEDED, error: String(err?.message || err) };
        }

        // 2) 任务校验
        const normalized = normalizeSubagentTask(options);
        if (!normalized.ok) return normalized;

        // 3) 并发槽位同步预留（async 入口到首个 await 前无竞态，Promise.all 并行安全）
        if (this.active.size >= this.config.maxConcurrent) {
            return { ok: false, code: SUBAGENT_ERROR_CODES.CONCURRENCY_LIMIT, error: `并行子代理已达上限 ${this.config.maxConcurrent}，请等待部分完成后再委派` };
        }
        this.counter += 1;
        const childName = normalizeSubagentName(options.name, this.counter);
        const childId = `sub_${Date.now().toString(36)}_${this.counter.toString(36)}`;
        const childSessionId = createSessionId();
        const slot = { childId, childName, sessionId: childSessionId, status: 'starting', startedAt: Date.now() };
        this.active.set(childId, slot);

        const sessions = this.ctx.getService('sessions');
        const agents = this.ctx.getService('agents');
        if (!sessions || !agents) {
            this.active.delete(childId);
            return { ok: false, code: SUBAGENT_ERROR_CODES.UNAVAILABLE, error: 'sessions/agents 服务未挂载，无法创建子代理' };
        }

        let childAgent = null;
        let childSession = null;
        let timer = null;
        try {
            // 4) 独立子会话（隔离上下文 + 血缘 meta + ephemeral 不持久化）
            childSession = sessions.create(childSessionId, buildChildSessionMeta(parent, childDepth, {
                label: normalized.description,
                name: childName,
            }));
            childSession.append(SESSION_EVENTS.SYSTEM_MESSAGE, { content: SUBAGENT_DELEGATION_CONTEXT });
            if (String(options.systemPrompt || '').trim()) {
                childSession.append(SESSION_EVENTS.SYSTEM_MESSAGE, { content: String(options.systemPrompt).trim() });
            }

            // 5) 子 Agent 选项（继承父路由 + 深度/委派标记 + 工具白名单）
            const childOptions = resolveChildAgentOptions(parent, {
                provider: options.provider,
                model: options.model,
                maxTokens: options.maxTokens,
                maxSteps: options.maxSteps,
                toolAllowlist: options.tools,
            }, childDepth);
            if (!Number.isFinite(Number(childOptions.maxSteps))) {
                childOptions.maxSteps = this.config.defaultMaxSteps;
            }

            childAgent = await agents.create({ sessionId: childSessionId, agentOptions: childOptions });
            slot.agentId = childAgent.id;

            // 6) 父 turn 中止联动
            const parentSignal = options.signal;
            const onParentAbort = () => { try { childAgent?.abort(); } catch { /* ignore */ } };
            if (parentSignal?.addEventListener) parentSignal.addEventListener('abort', onParentAbort, { once: true });

            // 7) 超时保护（abort 子 agent，runAgent 会以 aborted 收尾）
            const timeoutMs = Math.min(Number(options.timeoutMs) || this.config.timeoutMs, 600000);
            const runPromise = childAgent.run(normalized.task, { appendUser: true });
            let timeoutFired = false;
            const timeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    timeoutFired = true;
                    try { childAgent.abort(); } catch { /* ignore */ }
                    const err = new Error(`子代理执行超时（${timeoutMs}ms）`);
                    err.code = SUBAGENT_ERROR_CODES.TIMEOUT;
                    reject(err);
                }, timeoutMs);
            });

            let runResult;
            try {
                runResult = await Promise.race([runPromise, timeoutPromise]);
            } catch (err) {
                if (err?.code === SUBAGENT_ERROR_CODES.TIMEOUT || timeoutFired) {
                    return {
                        ok: false, code: SUBAGENT_ERROR_CODES.TIMEOUT,
                        childId, childName, sessionId: childSessionId,
                        error: String(err?.message || err),
                    };
                }
                throw err;
            } finally {
                if (timer) clearTimeout(timer);
                if (parentSignal?.removeEventListener) parentSignal.removeEventListener('abort', onParentAbort);
            }

            slot.status = runResult?.ok ? 'done' : 'failed';
            this.ctx.emit(SUBAGENT_EVENTS.SUBAGENT_END, {
                childId, childName, parentSessionId: parent.session?.id || null,
                ok: runResult?.ok !== false, steps: Array.isArray(runResult?.steps) ? runResult.steps.length : 0,
            });
            return projectChildResult(runResult, { childId, childName, sessionId: childSessionId });
        } catch (err) {
            slot.status = 'error';
            this.ctx.emit(SUBAGENT_EVENTS.SUBAGENT_END, { childId, childName, ok: false, error: String(err?.message || err) });
            return {
                ok: false, code: SUBAGENT_ERROR_CODES.FAILED,
                childId, childName, sessionId: childSessionId,
                error: String(err?.message || err),
            };
        } finally {
            this.active.delete(childId);
            try { childAgent?.dispose?.(); } catch { /* ignore */ }
        }
    }

    /**
     * 批量并行派生（Promise.all 真正并发，受 maxConcurrent 与各自深度约束）。
     * @param {object} options { parent, tasks:Array<object>, signal, ...defaults }
     */
    async spawnMany(options = {}) {
        const tasks = Array.isArray(options.tasks) ? options.tasks : [];
        if (!tasks.length) {
            return { ok: false, code: SUBAGENT_ERROR_CODES.INVALID_TASK, error: 'tasks 必须是非空数组' };
        }
        const results = await Promise.all(tasks.map((task) => {
            const t = task && typeof task === 'object' ? task : { task: String(task) };
            return this.spawn({ ...options, ...t, tasks: undefined });
        }));
        return { ok: results.every((r) => r.ok), parallel: true, count: results.length, results };
    }
}

/** 插件挂载函数（供 ctx.plugin(SubagentService, config)）。 */
export function subagentPlugin(ctx, config) {
    return new SubagentService(ctx, config);
}
