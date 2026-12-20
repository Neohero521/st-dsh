// src/dsh/approval.js
// 工具审批服务（对应 dsh approval.request 的浏览器精简语义，MIT 语义参考）。
//
// 决策结果：
//   allowed-once    本次放行（不记住）
//   allowed-always  放行并记住该工具（本会话内不再询问）
//   rejected        用户拒绝（工具管线返回 TOOL_DENIED）
//   cancelled       审批被中止/取消（如 turn 中止）
//   unavailable     没有可用审批界面/处理器（安全默认：中高危拒绝，低危按 autoApproveLow 自动放行）
//
// 与 tools 管线的衔接：本服务作为插件挂载时，在 tools/pre-execute waterfall 中
// 对中高危工具调用 approval.request；UI 监听 approval/request 事件渲染卡片，
// 用户点击后调用 ctx.approval.resolve(requestId, decision)。

import { TOOL_EVENTS, APPROVAL_EVENTS } from './events.js';

export const APPROVAL_DECISIONS = {
    ALLOWED_ONCE: 'allowed-once',
    ALLOWED_ALWAYS: 'allowed-always',
    REJECTED: 'rejected',
    CANCELLED: 'cancelled',
    UNAVAILABLE: 'unavailable',
};

const RISK_ORDER = { low: 0, medium: 1, high: 2 };

function normalizeRisk(risk) {
    const r = String(risk || 'low').toLowerCase();
    return RISK_ORDER[r] !== undefined ? r : 'medium';
}

/**
 * 审批服务。注册为 ctx.approval。
 * 配置：
 *   autoApproveLow  boolean  低危工具是否自动放行（默认 true，保证自检与常用工具流畅）
 *   defaultDenyHigh boolean  无 UI 时中高危是否拒绝（默认 true，安全优先）
 */
export class ApprovalService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            autoApproveLow: config.autoApproveLow !== false,
            defaultDenyHigh: config.defaultDenyHigh !== false,
        };
        /** @type {Map<string, {resolve:(d:string)=>void, request:object}>} */
        this.pending = new Map();
        /** 本会话内“始终允许”的工具名集合。 */
        this.alwaysAllow = new Set();
        this.requestCounter = 0;
        ctx.service('approval', this);

        // 接入工具执行管线：pre-execute 阶段做审批决策。
        ctx.on(TOOL_EVENTS.TOOLS_PRE_EXECUTE, async (payload, next) => {
            const tool = payload.definition;
            if (!tool) return next(); // 未知工具交给后续 UNKNOWN_TOOL 分支
            // 交互类工具（如 ask_user_question）本身即向用户提问，不再走工具审批，避免二次打断。
            if (tool.interactive) return next();
            const risk = normalizeRisk(tool.risk);
            const decision = await this.request({
                tool,
                name: tool.name,
                risk,
                arguments: payload.call?.arguments || {},
                callId: payload.call?.callId,
                session: payload.session,
                agent: payload.agent,
            });
            if (decision === APPROVAL_DECISIONS.ALLOWED_ONCE || decision === APPROVAL_DECISIONS.ALLOWED_ALWAYS) {
                return next();
            }
            const reason = decision === APPROVAL_DECISIONS.REJECTED
                ? '用户拒绝执行该工具'
                : decision === APPROVAL_DECISIONS.CANCELLED
                    ? '审批已取消（turn 中止）'
                    : `无可用审批界面，已阻止 ${risk} 风险工具 ${tool.name}`;
            return { deny: reason };
        });
    }

    /** 更新运行时配置（设置变更后调用）。 */
    configure(patch = {}) {
        if (typeof patch.autoApproveLow === 'boolean') this.config.autoApproveLow = patch.autoApproveLow;
        if (typeof patch.defaultDenyHigh === 'boolean') this.config.defaultDenyHigh = patch.defaultDenyHigh;
    }

    /** 清空“始终允许”记忆。 */
    resetAlways() {
        this.alwaysAllow.clear();
    }

    /**
     * 发起一次审批请求。
     * @param {object} req { tool, name, risk, arguments, callId, session, agent }
     * @returns {Promise<string>} 决策结果
     */
    request(req = {}) {
        const name = String(req.name || req.tool?.name || 'unknown');
        const risk = normalizeRisk(req.risk || req.tool?.risk);

        // 1) 已记住“始终允许”
        if (this.alwaysAllow.has(name)) {
            return Promise.resolve(APPROVAL_DECISIONS.ALLOWED_ALWAYS);
        }

        // 2) 低危且开启自动放行
        if (risk === 'low' && this.config.autoApproveLow) {
            return Promise.resolve(APPROVAL_DECISIONS.ALLOWED_ONCE);
        }

        // 3) 中高危（或关闭自动放行的低危）：需要 UI 决策
        const requestId = `apr_${Date.now().toString(36)}_${++this.requestCounter}`;
        const request = {
            requestId,
            name,
            risk,
            arguments: req.arguments || {},
            callId: req.callId || null,
            sessionId: req.session?.id || null,
            agentId: req.agent?.id || null,
            tool: req.tool || null,
            createdAt: Date.now(),
        };

        return new Promise((resolve) => {
            this.pending.set(requestId, { resolve, request });
            this.ctx.emit(APPROVAL_EVENTS.APPROVAL_REQUEST, request);

            // 无 UI 消费者时的安全兜底：若当前没有任何 approval/request 监听器，
            // 立即按 defaultDenyHigh 决定，避免工具管线永久挂起。
            const listeners = this.ctx._listeners?.get?.(APPROVAL_EVENTS.APPROVAL_REQUEST) || [];
            if (listeners.length === 0) {
                this._settle(requestId, this.config.defaultDenyHigh ? APPROVAL_DECISIONS.UNAVAILABLE : APPROVAL_DECISIONS.ALLOWED_ONCE);
            }
        });
    }

    /** UI 按钮回调：提交决策。 */
    resolve(requestId, decision) {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        if (!Object.values(APPROVAL_DECISIONS).includes(decision)) return false;
        if (decision === APPROVAL_DECISIONS.ALLOWED_ALWAYS) {
            this.alwaysAllow.add(entry.request.name);
        }
        this._settle(requestId, decision);
        return true;
    }

    /** 中止所有挂起审批（turn 中止时调用）。 */
    cancelAll(reason) {
        for (const [id, entry] of [...this.pending.entries()]) {
            this._settle(id, APPROVAL_DECISIONS.CANCELLED, { reason });
        }
    }

    _settle(requestId, decision, extra = {}) {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        this.ctx.emit(APPROVAL_EVENTS.APPROVAL_RESOLVED, { requestId, decision, ...entry.request, ...extra });
        entry.resolve(decision);
    }
}

/** 插件挂载函数（供 ctx.plugin(ApprovalService, config)）。 */
export function approvalPlugin(ctx, config) {
    return new ApprovalService(ctx, config);
}
