// src/dsh/compaction-service.js
// 压缩能力服务（精简对齐 deepseek-harness packages/compaction 的 ctx.compaction seam，MIT）。
//
// 职责：
//   - maybeAutoCompact：agent-loop 每个 step 组装消息前调用，按 ctx.tokenMeter 压力阈值
//     （默认 ratio>=0.9 critical）决定是否自动压缩；手动压缩进行中自动让位（手动优先）；
//   - compactNow：手动 /compact 入口，跳过压力阈值（只要有可压缩窗口即执行）；
//   - recoverSession：会话从持久化重建后闭合崩溃遗留的 compaction/start 锁。
// 实际压缩编排（锁/裁剪/图片占位/摘要/事件）在 compact.js 的 compactSession。

import { compactSession } from './compact.js';

export const COMPACTION_SERVICE_EVENTS = {
    AUTO_COMPACTED: 'compaction/auto-compacted',
};

export class CompactionService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            autoCompact: config.autoCompact !== false,
            autoCompactRatio: Number(config.autoCompactRatio) > 0 ? Number(config.autoCompactRatio) : 0.9,
            keepRecent: Number(config.keepRecent) > 0 ? Number(config.keepRecent) : 6,
            pruneToolResults: config.pruneToolResults !== false,
            toolResultMaxChars: Number(config.toolResultMaxChars) > 0 ? Number(config.toolResultMaxChars) : 12000,
            imageOffload: config.imageOffload !== false,
            maxTokens: Number(config.maxTokens) > 0 ? Number(config.maxTokens) : 1024,
            cooldownMs: Number(config.cooldownMs) >= 0 ? Number(config.cooldownMs) : 20000,
        };
        this._lastAutoAt = new Map();
        ctx.service('compaction', this);
    }

    /** UI 设置变更后热更新配置（不重建服务）。 */
    configure(patch = {}) {
        if (!patch || typeof patch !== 'object') return;
        if (patch.enabled !== undefined) this.config.enabled = patch.enabled !== false;
        if (patch.autoCompact !== undefined) this.config.autoCompact = patch.autoCompact !== false;
        if (Number(patch.autoCompactRatio) > 0) this.config.autoCompactRatio = Number(patch.autoCompactRatio);
        if (Number(patch.keepRecent) > 0) this.config.keepRecent = Number(patch.keepRecent);
        if (patch.pruneToolResults !== undefined) this.config.pruneToolResults = patch.pruneToolResults !== false;
        if (Number(patch.toolResultMaxChars) > 0) this.config.toolResultMaxChars = Number(patch.toolResultMaxChars);
        if (patch.imageOffload !== undefined) this.config.imageOffload = patch.imageOffload !== false;
        if (Number(patch.maxTokens) > 0) this.config.maxTokens = Number(patch.maxTokens);
    }

    _llm() {
        return this.config.llm || this.ctx.getService?.('llm') || null;
    }

    /**
     * 自动压缩判定与执行（agent-loop step 前调用）。任何不满足条件/失败都返回 null，不阻断 turn。
     * @param {import('./session.js').Session} session
     * @param {{turn?:number, trigger?:string, signal?:AbortSignal}} [opts]
     * @returns {Promise<object|null>}
     */
    async maybeAutoCompact(session, opts = {}) {
        if (!this.config.enabled || !this.config.autoCompact || !session) return null;
        // 手动优先：存在未闭合压缩锁（手动 /compact 或另一次自动）时自动让位。
        if (typeof session.getOpenCompactionLocks === 'function' && session.getOpenCompactionLocks().length > 0) {
            return null;
        }
        const sid = session.id;
        const now = Date.now();
        const last = this._lastAutoAt.get(sid) || 0;
        if (now - last < this.config.cooldownMs) return null;

        // 压力判定：优先 tokenMeter 实测/估算；无计量服务时不自动触发（避免盲压）。
        let pressure = null;
        try {
            const meter = this.ctx.getService?.('tokenMeter');
            if (!meter?.measure) return null;
            const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
            pressure = meter.measure(sid, messages, {});
        } catch {
            return null;
        }
        if (!pressure || pressure.ratio < this.config.autoCompactRatio) return null;

        // 快速确认存在可压缩窗口（compactSession 内还会再判，避免写锁后立即 nothing）。
        const plan = typeof session.planCompaction === 'function'
            ? session.planCompaction({ keepRecent: this.config.keepRecent })
            : null;
        if (!plan || !plan.oldEvents || plan.oldEvents.length === 0) return null;

        try {
            const result = await compactSession(session, {
                source: 'auto',
                trigger: opts.trigger || 'pressure',
                turn: opts.turn ?? null,
                signal: opts.signal,
                llm: this._llm(),
                provider: 'st',
                keepRecent: this.config.keepRecent,
                maxTokens: this.config.maxTokens,
                pruneToolResults: this.config.pruneToolResults,
                toolResultMaxChars: this.config.toolResultMaxChars,
                imageOffload: this.config.imageOffload,
            });
            if (result?.ok) {
                this._lastAutoAt.set(sid, Date.now());
                this.ctx.emit?.(COMPACTION_SERVICE_EVENTS.AUTO_COMPACTED, { sessionId: sid, result });
            }
            return result;
        } catch (err) {
            // 自动压缩失败（含中止）不阻断主 turn。
            this.ctx.logger?.warn?.('自动压缩失败（不阻断 turn）：', err?.message || err);
            return null;
        }
    }

    /**
     * 手动压缩入口（/compact）：跳过压力阈值，只要有可压缩窗口即执行。
     * @param {import('./session.js').Session} session
     * @param {object} [opts]
     */
    async compactNow(session, opts = {}) {
        if (!session) return { ok: false, reason: 'no-session' };
        return compactSession(session, {
            source: 'manual',
            trigger: 'manual',
            turn: null,
            llm: opts.llm || this._llm(),
            provider: opts.provider || 'st',
            keepRecent: Number(opts.keepRecent) > 0 ? Number(opts.keepRecent) : this.config.keepRecent,
            maxTokens: Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : this.config.maxTokens,
            pruneToolResults: opts.pruneToolResults ?? this.config.pruneToolResults,
            toolResultMaxChars: Number(opts.toolResultMaxChars) > 0 ? Number(opts.toolResultMaxChars) : this.config.toolResultMaxChars,
            imageOffload: opts.imageOffload ?? this.config.imageOffload,
            signal: opts.signal,
        });
    }

    /** 会话从持久化重建后闭合崩溃遗留锁，返回闭合数。 */
    recoverSession(session) {
        if (!session || typeof session.recoverStaleCompactionLocks !== 'function') return 0;
        return session.recoverStaleCompactionLocks();
    }
}

export function compactionPlugin(ctx, config) {
    return new CompactionService(ctx, config);
}
