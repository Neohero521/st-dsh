// src/dsh/tools.js
// 工具注册表 + 执行管线（对应 packages/core/tools，MIT）。
// 执行顺序（与上游一致）：
//   tools/pre-execute (waterfall, allow/deny/ask)
//     → 同步 guards（单调拒绝）
//       → 参数校验
//         → tools/execute (waterfall 环绕，默认真正执行，含超时/AbortSignal)
//           → tools/post-execute (waterfall，可检查/替换结果)
//             → tools/result (emit，只观察)
// 结构化错误码对齐上游：UNKNOWN_TOOL / TOOL_DENIED / TOOL_TIMEOUT / ABORTED / TOOL_ERROR / INVALID_ARGS。

import { TOOL_EVENTS } from './events.js';
import { sanitizeForJson, safeStringify } from './safe-json.js';

export const TOOL_ERROR_CODES = {
    UNKNOWN_TOOL: 'UNKNOWN_TOOL',
    TOOL_DENIED: 'TOOL_DENIED',
    TOOL_TIMEOUT: 'TOOL_TIMEOUT',
    ABORTED: 'ABORTED',
    TOOL_ERROR: 'TOOL_ERROR',
    INVALID_ARGS: 'INVALID_ARGS',
};

/** 定义一个工具；补全默认字段并校验最小契约。 */
export function defineTool(def) {
    if (!def || typeof def !== 'object') throw new Error('defineTool: 定义必须是对象');
    if (!def.name || typeof def.name !== 'string') throw new Error('defineTool: name 必填且为字符串');
    if (typeof def.execute !== 'function') throw new Error(`defineTool(${def.name}): execute 必须是函数`);
    const tool = {
        description: '',
        parameters: { type: 'object', properties: {}, required: [] },
        risk: 'low',
        timeoutMs: 30000,
        guidance: '',
        host: 'browser',
        ...def,
    };
    tool.projectSchema = function projectSchema() {
        return {
            name: this.name,
            description: this.description || '',
            parameters: this.parameters || { type: 'object', properties: {} },
        };
    };
    return tool;
}

/** 工具注册表：register / get / getAll / include（对应 ToolRegistry）。 */
export class ToolRegistry {
    constructor(ctx, { root = false } = {}) {
        this.ctx = ctx;
        this.root = root;
        this.entries = new Map();
        this.includes = [];
    }

    register(tool) {
        const definition = tool && tool.projectSchema ? tool : defineTool(tool);
        this.entries.set(definition.name, definition);
        this.ctx?.emit(TOOL_EVENTS.TOOLS_CHANGE, { name: definition.name });
        return () => {
            this.entries.delete(definition.name);
            this.ctx?.emit(TOOL_EVENTS.TOOLS_CHANGE, { name: definition.name, removed: true });
        };
    }

    /** 按名注销（第三方插件热重载/卸载兜底）；返回是否曾存在。 */
    unregister(name) {
        const existed = this.entries.delete(name);
        if (existed) this.ctx?.emit(TOOL_EVENTS.TOOLS_CHANGE, { name, removed: true });
        return existed;
    }

    get(name) {
        if (this.entries.has(name)) return this.entries.get(name);
        for (const included of this.includes) {
            const found = included.get?.(name);
            if (found) return found;
        }
        return null;
    }

    getAll() {
        const merged = new Map();
        for (const included of this.includes) {
            for (const tool of included.getAll?.() || []) merged.set(tool.name, tool);
        }
        for (const [name, tool] of this.entries) merged.set(name, tool);
        return [...merged.values()];
    }

    include(registry) {
        this.includes.push(registry);
        return () => {
            const i = this.includes.indexOf(registry);
            if (i >= 0) this.includes.splice(i, 1);
        };
    }
}

function withTimeout(promise, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(Object.assign(new Error('Aborted'), { code: TOOL_ERROR_CODES.ABORTED }));
            return;
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(Object.assign(new Error(`工具执行超时（${timeoutMs}ms）`), { code: TOOL_ERROR_CODES.TOOL_TIMEOUT }));
        }, timeoutMs);
        const onAbort = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(Object.assign(new Error('工具执行被中止'), { code: TOOL_ERROR_CODES.ABORTED }));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        promise.then(
            value => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); resolve(value); } },
            err => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); reject(err); } },
        );
    });
}

function classifyError(err, signal) {
    if (signal?.aborted || err?.name === 'AbortError' || err?.code === TOOL_ERROR_CODES.ABORTED) {
        return TOOL_ERROR_CODES.ABORTED;
    }
    if (err?.code === TOOL_ERROR_CODES.TOOL_TIMEOUT) return TOOL_ERROR_CODES.TOOL_TIMEOUT;
    return TOOL_ERROR_CODES.TOOL_ERROR;
}

/** ctx.tools 服务：注册表 + 执行管线 + 守卫。 */
export class ToolsService {
    constructor(ctx) {
        this.ctx = ctx;
        this.registry = new ToolRegistry(ctx);
        this.guards = [];
        this._mask = null;
        ctx.service('tools', this);
    }

    register(tool) {
        return this.registry.register(tool);
    }

    unregister(name) {
        return this.registry.unregister(name);
    }

    get(name) {
        return this.registry.get(name);
    }

    getAll() {
        return this.registry.getAll();
    }

    include(registry) {
        return this.registry.include(registry);
    }

    setRoot(registry) {
        this.registry = registry;
        this.ctx.emit(TOOL_EVENTS.TOOLS_CHANGE, { root: true });
    }

    /** 单调同步守卫：返回非空字符串即拒绝原因。 */
    guard(fn) {
        this.guards.push(fn);
        return () => {
            const i = this.guards.indexOf(fn);
            if (i >= 0) this.guards.splice(i, 1);
        };
    }

    /** 极简 restrict 掩码：filter(tool) => boolean，false 时拒绝。 */
    restrict(filter) {
        this._mask = filter;
        return () => { this._mask = null; };
    }

    /**
     * 执行一批工具调用（顺序执行，便于浏览器扩展确定性测试；maxParallelToolCalls 预留）。
     * @param {Array<{name:string, arguments:object, callId?:string}>} calls
     * @param {object} execCtx { agent, session, signal, maxParallelToolCalls }
     */
    async execute(calls, execCtx = {}) {
        const results = [];
        for (const raw of calls || []) {
            const call = {
                name: String(raw.name || ''),
                arguments: raw.arguments && typeof raw.arguments === 'object' ? raw.arguments : {},
                callId: raw.callId || `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            };
            const definition = this.get(call.name);
            const base = { call, definition, agent: execCtx.agent, session: execCtx.session, signal: execCtx.signal };

            // 1) pre-execute 环绕决策（allow/deny/ask）
            let decision;
            try {
                decision = await this.ctx.waterfall(TOOL_EVENTS.TOOLS_PRE_EXECUTE, base, async payload => payload);
            } catch (err) {
                decision = { deny: String(err?.message || err) };
            }

            // 2) 同步 guards
            if (!decision?.deny && definition) {
                for (const guard of this.guards) {
                    let reason;
                    try { reason = guard(base); } catch { reason = 'guard 异常'; }
                    if (reason) { decision = { deny: String(reason) }; break; }
                }
            }

            // 3) restrict 掩码
            if (!decision?.deny && this._mask && definition) {
                let allowed = true;
                try { allowed = this._mask(definition); } catch { allowed = false; }
                if (!allowed) decision = { deny: `工具 ${call.name} 被 restrict 策略禁用` };
            }

            if (decision?.deny) {
                const outcome = { callId: call.callId, name: call.name, ok: false, code: TOOL_ERROR_CODES.TOOL_DENIED, error: decision.deny };
                this.ctx.emit(TOOL_EVENTS.TOOLS_RESULT, { ...base, ...outcome });
                results.push(outcome);
                continue;
            }

            if (!definition) {
                const outcome = { callId: call.callId, name: call.name, ok: false, code: TOOL_ERROR_CODES.UNKNOWN_TOOL, error: `未知工具：${call.name}` };
                this.ctx.emit(TOOL_EVENTS.TOOLS_RESULT, { ...base, ...outcome });
                results.push(outcome);
                continue;
            }

            // 4) 参数必填校验（轻量 JSON Schema 子集）
            const required = definition.parameters?.required || [];
            const missing = required.filter(key => call.arguments[key] === undefined || call.arguments[key] === null);
            if (missing.length) {
                const outcome = { callId: call.callId, name: call.name, ok: false, code: TOOL_ERROR_CODES.INVALID_ARGS, error: `缺少必填参数：${missing.join(', ')}` };
                this.ctx.emit(TOOL_EVENTS.TOOLS_RESULT, { ...base, ...outcome });
                results.push(outcome);
                continue;
            }

            // 5) execute 环绕（默认真正执行，含超时/中止）
            let outcome;
            try {
                const exec = {
                    callId: call.callId,
                    name: call.name,
                    arguments: call.arguments,
                    signal: execCtx.signal,
                    agent: execCtx.agent,
                    session: execCtx.session,
                    definition,
                };
                const run = async () => withTimeout(
                    Promise.resolve(definition.execute(call.arguments, exec)),
                    definition.timeoutMs,
                    execCtx.signal,
                );
                const wrapped = await this.ctx.waterfall(
                    TOOL_EVENTS.TOOLS_EXECUTE,
                    { ...base, exec, run },
                    async payload => payload.run(),
                );
                outcome = { callId: call.callId, name: call.name, ok: true, result: wrapped };
            } catch (err) {
                outcome = { ok: false, code: classifyError(err, execCtx.signal), error: String(err?.message || err) };
            }

            // 6) post-execute 环绕（可检查/替换结果）。
            //    必须把 waterfall 最终 outcome 写回局部变量：SpillService 等监听器会经
            //    next({...payload, outcome:newOutcome}) 替换结果；若丢弃返回值，替换不会进入
            //    6.5 JSON 清洗 / TOOLS_RESULT 事件 / results（v0.59.0 修复，此前替换被静默丢弃）。
            try {
                outcome = await this.ctx.waterfall(TOOL_EVENTS.TOOLS_POST_EXECUTE, { ...base, outcome }, async payload => payload.outcome);
            } catch (err) {
                outcome = { ok: false, code: TOOL_ERROR_CODES.TOOL_ERROR, error: `post-execute 失败：${String(err?.message || err)}` };
            }

            // 6.5) 出口 JSON 安全清洗：工具结果可能混入 window/DOM/宿主对象或循环引用
            //      （真机崩溃：Converting circular structure to JSON ... constructor 'Window'），
            //      统一深清洗为纯 JSON 数据，避免 agent-loop / token-meter / persistence 序列化抛错。
            if (outcome.ok && outcome.result !== undefined) {
                try {
                    const { value: clean, issues } = sanitizeForJson(outcome.result);
                    outcome.result = clean;
                    if (issues.length) {
                        const detail = issues.slice(0, 5)
                            .map((i) => `${i.path}:${i.kind}${i.detail ? `(${i.detail})` : ''}`)
                            .join('; ');
                        console.warn(`[st-dsh] 工具 ${call.name} 返回值含不可 JSON 序列化内容，已安全清洗：${detail}`);
                    }
                } catch (err) {
                    outcome.result = { __sanitize_error__: String(err?.message || err) };
                }
            }
            if (!outcome.ok && outcome.error !== undefined && typeof outcome.error !== 'string') {
                outcome.error = safeStringify(outcome.error);
            }

            // 7) result 只观察
            this.ctx.emit(TOOL_EVENTS.TOOLS_RESULT, { ...base, ...outcome });
            results.push({ callId: call.callId, name: call.name, ...outcome });
        }
        return results;
    }
}
