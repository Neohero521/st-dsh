// src/dsh/spill-service.js
// 溢出策略服务（ctx.spillStore）：编排「超长工具结果 → 落 IDB → 事件只留预览+locator」。
//
// 与上游 spill-policy 的对应：
//   - 监听 tools/post-execute waterfall，在结果冻结/JSON 清洗前替换字符串结果；
//   - 保存失败 best-effort：保留原始内联结果（return next()），绝不把成功调用变成 isError；
//   - 主存储（IDB）写失败时自动降级到本次会话内存后端，保证当前 turn 仍可 spill_read；
//   - 监听 session/disposed（仅删除会话触发，见 persistence.deleteSession → store.dispose）清理 IDB。
//
// 边界（本轮刻意不做）：
//   - 仅处理 typeof outcome.result === 'string'；对象/数组结果不替换，避免破坏结构化返回，
//     超长对象仍由 tool-result-pruner / 自动压缩兜底；
//   - 不做跨会话引用（session-reference）溢出，留待后续；
//   - 不做保留期定时清扫（浏览器无后台任务），仅在删会话时清理 + 内存降级。

import { TOOL_EVENTS, SESSION_EVENTS } from './events.js';
import {
    resolveSpillConfig,
    shouldSpillText,
    buildSpillReplacement,
    codePointLength,
    redactSecrets,
} from './spill.js';
import { createDefaultSpillStore, MemorySpillStore } from './spill-store.js';

export const SPILL_SERVICE_NAME = 'spillStore';

export class SpillService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = resolveSpillConfig(config);
        this.primary = config.store || createDefaultSpillStore(this.config);
        this.fallback = new MemorySpillStore();
        this._usingFallback = false;
        this.failCount = 0;
        this.lastError = null;
        this._disposers = [];

        ctx.service(SPILL_SERVICE_NAME, this);

        // post-execute waterfall：必须 return next(...) 透传，否则会短路工具结果链。
        this._disposers.push(ctx.on(TOOL_EVENTS.TOOLS_POST_EXECUTE, (payload, next) => this._onPostExecute(payload, next)));

        if (this.config.deleteOnSessionDelete !== false) {
            this._disposers.push(ctx.on(SESSION_EVENTS.SESSION_DISPOSED, (session) => {
                const id = session?.id;
                if (!id) return;
                this.deleteSession(id).catch(() => { /* 清理失败不影响删除主流程 */ });
            }));
        }
    }

    /** 热更新配置（模型弹窗 change 时调用）；宽容规范化，坏值回退默认。 */
    configure(patch = {}) {
        this.config = resolveSpillConfig({ ...this.config, ...patch });
        return this.config;
    }

    /** 存储健康快照（供 UI/事件日志诊断 IDB 可用性与降级状态）。 */
    health() {
        return {
            enabled: this.config.enabled,
            primary: this.primary?.health?.() || null,
            fallbackActive: this._usingFallback,
            failCount: this.failCount,
            lastError: this.lastError,
        };
    }

    /** 保存全文：主后端失败时降级内存（仍返回 ref，调用方无感）。 */
    async saveText(input) {
        try {
            return await this.primary.saveText(input);
        } catch (err) {
            this._usingFallback = true;
            this.failCount += 1;
            this.lastError = String(err?.message || err);
            try { this.ctx.logger?.warn?.('[st-dsh:spill] 主存储写入失败，本次降级内存后端：', this.lastError); } catch { /* ignore */ }
            return await this.fallback.saveText(input);
        }
    }

    /** 读回溢出全文：先主后端，未命中/失败再试降级内存后端；可选脱敏（默认按配置）。 */
    async readText(locator, options = {}) {
        const opts = { ...options };
        if (this.config.redactSecrets && opts.redact !== false) opts.redact = true;
        let lastErr = null;
        // 主后端（生产 IDB；Node/无 IDB 时为 Memory，其 locator 也是 mem://，故不能按前缀硬路由）
        try {
            const rec = await this.primary.readText(locator, opts);
            if (opts.redact) rec.content = redactSecrets(rec.content);
            return rec;
        } catch (err) {
            lastErr = err;
        }
        // 备后端：IDB 写失败时本次 turn 降级到内存，locator 为 mem://
        if (this.fallback && this.fallback !== this.primary) {
            try {
                const rec = await this.fallback.readText(locator, opts);
                if (opts.redact) rec.content = redactSecrets(rec.content);
                return rec;
            } catch (err) {
                lastErr = err;
            }
        }
        throw lastErr || new Error('spill read failed');
    }

    /** 删除某会话在主/备后端的全部溢出产物，返回删除条数。 */
    async deleteSession(sessionId) {
        const results = await Promise.allSettled([
            this.primary.deleteSession?.(sessionId),
            this.fallback.deleteSession?.(sessionId),
        ]);
        return results.reduce((sum, r) => sum + (r.status === 'fulfilled' ? Number(r.value) || 0 : 0), 0);
    }

    /**
     * 纯编排：判断并执行一次溢出。
     * @returns {{spilled:boolean, reason?:string, replacement?:string, ref?:object, charsBefore?:number, bytes?:number, error?:string}}
     */
    async maybeSpillResult({ session, toolName, callId, result } = {}) {
        const cfg = this.config;
        if (!cfg.enabled) return { spilled: false, reason: 'disabled' };
        if (typeof result !== 'string') return { spilled: false, reason: 'non-string' };
        if (!shouldSpillText(result, cfg)) return { spilled: false, reason: 'under-threshold' };

        const sessionId = session?.id || 'default';
        const safeTool = String(toolName || 'tool').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'tool';
        let ref;
        try {
            ref = await this.saveText({
                owner: { sessionId },
                source: { kind: 'tool', toolName: String(toolName || ''), callId: String(callId || ''), label: 'result' },
                suggestedName: `${safeTool}.txt`,
                content: result,
            });
        } catch (err) {
            this.failCount += 1;
            this.lastError = String(err?.message || err);
            return { spilled: false, reason: 'save-failed', error: this.lastError };
        }

        const replacement = buildSpillReplacement(result, ref, cfg);
        return {
            spilled: true,
            replacement,
            ref,
            charsBefore: codePointLength(result),
            bytes: ref.bytes,
        };
    }

    /** tools/post-execute 监听器：替换超长字符串结果，异常一律透传原始 outcome。 */
    async _onPostExecute(payload, next) {
        try {
            const outcome = payload?.outcome;
            if (this.config.enabled && outcome?.ok && typeof outcome.result === 'string') {
                const r = await this.maybeSpillResult({
                    session: payload.session,
                    toolName: payload.call?.name,
                    callId: payload.call?.callId,
                    result: outcome.result,
                });
                if (r.spilled) {
                    const newOutcome = {
                        ...outcome,
                        result: r.replacement,
                        spill: { locator: r.ref.locator, bytes: r.ref.bytes, charsBefore: r.charsBefore },
                    };
                    return next({ ...payload, outcome: newOutcome });
                }
            }
        } catch (err) {
            try { this.ctx.logger?.warn?.('[st-dsh:spill] post-execute 异常（保留原始结果）：', err); } catch { /* ignore */ }
        }
        return next();
    }

    dispose() {
        for (const dispose of this._disposers) {
            try { dispose?.(); } catch { /* ignore */ }
        }
        this._disposers = [];
        try { this.fallback.map?.clear?.(); } catch { /* ignore */ }
    }
}

/** 插件式挂载（与 repeatGuardPlugin 同构）：new SpillService(ctx, config)。 */
export function spillPlugin(ctx, config = {}) {
    const service = new SpillService(ctx, config);
    return () => service.dispose();
}
