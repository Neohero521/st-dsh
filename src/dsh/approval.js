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

import { TOOL_EVENTS, APPROVAL_EVENTS, SESSION_EVENTS } from './events.js';
import {
    normalizePermissionMode,
    modeToApprovalConfig,
    resolveToolPolicy,
    buildAuditEntry,
} from './permission-policy.js';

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
        // 权限模式：显式传入 permissionMode 时以三档映射为权威；否则沿用旧 autoApproveLow/defaultDenyHigh 配置（向后兼容旧装配与 Node 测试）。
        this._modeExplicit = config.permissionMode !== undefined && config.permissionMode !== null;
        this.permissionMode = normalizePermissionMode(config.permissionMode, 'standard');
        if (this._modeExplicit) {
            const mapped = modeToApprovalConfig(this.permissionMode);
            this.config = { autoApproveLow: mapped.autoApproveLow, defaultDenyHigh: mapped.defaultDenyHigh };
        } else {
            this.config = {
                autoApproveLow: config.autoApproveLow !== false,
                defaultDenyHigh: config.defaultDenyHigh !== false,
            };
        }
        /** @type {Map<string, {resolve:(d:string)=>void, request:object}>} */
        this.pending = new Map();
        /** 本会话内“始终允许”的工具名集合。 */
        this.alwaysAllow = new Set();
        /** 逐会话权限覆盖：sessionId -> safe|standard|full（优先于全局 permissionMode）。 */
        this.sessionModes = new Map();
        /** 审计日志（内存最近 auditLimit 条；同时 append 到会话事件持久化）。 */
        this.auditLog = [];
        this.auditLimit = Number.isFinite(config.auditLimit) ? config.auditLimit : 200;
        this.requestCounter = 0;
        ctx.service('approval', this);

        // 接入工具执行管线：pre-execute 阶段做审批决策。
        ctx.on(TOOL_EVENTS.TOOLS_PRE_EXECUTE, async (payload, next) => {
            const tool = payload.definition;
            if (!tool) return next(); // 未知工具交给后续 UNKNOWN_TOOL 分支
            // 交互类工具（如 ask_user_question）本身即向用户提问，不再走工具审批，避免二次打断。
            if (tool.interactive) return next();
            const risk = normalizeRisk(tool.risk);
            // 委派子代理权限固定（对齐 dsh approvalPolicy='never'）：子 agent 内本需审批（ask）的工具
            // 在委派边界直接拒绝，不弹卡打断父 turn；父会话 full 模式下策略本身 action=allow，不受此短路影响。
            if (payload.agent?.agentOptions?.delegated === true) {
                const delegatedMode = this.getSessionMode(payload.session?.id);
                const delegatedPolicy = resolveToolPolicy({ mode: this.permissionMode, risk, sessionMode: delegatedMode });
                let delegatedAction = delegatedPolicy.action;
                if (!this._modeExplicit && risk === 'low') {
                    delegatedAction = this.config.autoApproveLow ? 'allow' : 'ask';
                }
                if (delegatedAction === 'ask') {
                    return {
                        deny: `委派子代理权限固定：工具 ${tool.name}（${risk}）需审批，已在委派边界自动拒绝；请在子任务结果中说明该限制，由父代理决定是否改用其他方式。`,
                    };
                }
            }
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

    /** 更新运行时配置（设置变更后调用）。permissionMode 切换会同步映射 autoApproveLow/defaultDenyHigh。 */
    configure(patch = {}) {
        if (patch.permissionMode !== undefined && patch.permissionMode !== null) {
            this.permissionMode = normalizePermissionMode(patch.permissionMode, this.permissionMode);
            this._modeExplicit = true;
            const mapped = modeToApprovalConfig(this.permissionMode);
            this.config.autoApproveLow = mapped.autoApproveLow;
            this.config.defaultDenyHigh = mapped.defaultDenyHigh;
        }
        if (typeof patch.autoApproveLow === 'boolean') this.config.autoApproveLow = patch.autoApproveLow;
        if (typeof patch.defaultDenyHigh === 'boolean') this.config.defaultDenyHigh = patch.defaultDenyHigh;
        if (Number.isFinite(patch.auditLimit)) this.auditLimit = patch.auditLimit;
    }

    /** 设置某会话的权限模式覆盖（mode 传 null/空清除覆盖，回退全局）。 */
    setSessionMode(sessionId, mode) {
        const id = String(sessionId || '');
        if (!id) return false;
        if (mode === null || mode === undefined || mode === '') {
            return this.sessionModes.delete(id);
        }
        const normalized = normalizePermissionMode(mode, null);
        if (!normalized) return false;
        this.sessionModes.set(id, normalized);
        return true;
    }

    /** 读取某会话的有效权限模式（会话覆盖优先，否则全局）。 */
    getSessionMode(sessionId) {
        const id = String(sessionId || '');
        if (id && this.sessionModes.has(id)) return this.sessionModes.get(id);
        return this.permissionMode;
    }

    /** 清除某会话的权限覆盖。 */
    clearSessionMode(sessionId) {
        return this.sessionModes.delete(String(sessionId || ''));
    }

    /** 某会话是否存在独立权限覆盖条目（即使值与全局相同也算）。 */
    isSessionOverridden(sessionId) {
        return this.sessionModes.has(String(sessionId || ''));
    }

    /** 审计记录查询（默认最近 50 条，可按 sessionId 过滤）。 */
    getAuditLog({ sessionId = null, limit = 50 } = {}) {
        const rows = sessionId ? this.auditLog.filter((e) => e.sessionId === sessionId) : this.auditLog;
        return rows.slice(0, Math.max(0, limit));
    }

    /** 清空“始终允许”记忆。 */
    resetAlways() {
        this.alwaysAllow.clear();
    }

    /** 写入一条审计：内存环形缓冲 + 实时事件 + 追加到会话持久事件（不进模型历史）。 */
    _recordAudit(req, effectiveMode) {
        const entry = buildAuditEntry({
            name: req.name,
            risk: req.risk,
            mode: effectiveMode,
            sessionId: req.session?.id || null,
            callId: req.callId,
            arguments: req.arguments,
            decision: 'auto-allowed',
        });
        this.auditLog.unshift(entry);
        if (this.auditLog.length > this.auditLimit) this.auditLog.length = this.auditLimit;
        this.ctx.emit(APPROVAL_EVENTS.APPROVAL_AUDIT, entry);
        try {
            if (req.session && typeof req.session.append === 'function') {
                req.session.append(SESSION_EVENTS.APPROVAL_AUDIT, entry);
            }
        } catch { /* 会话不可写时仅保留内存审计 */ }
        return entry;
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

        // 2) 权限策略：会话覆盖优先于全局模式；旧装配（未显式传 mode）下 low 仍以 autoApproveLow 为准。
        const effectiveMode = this.getSessionMode(req.session?.id);
        const policy = resolveToolPolicy({ mode: this.permissionMode, risk, sessionMode: effectiveMode });
        let action = policy.action;
        if (!this._modeExplicit && risk === 'low') {
            action = this.config.autoApproveLow ? 'allow' : 'ask';
        }

        // 3) 策略放行：standard 低危 / full 全部；full 中高危额外写审计。
        if (action === 'allow') {
            if (policy.audit) this._recordAudit(req, effectiveMode);
            return Promise.resolve(APPROVAL_DECISIONS.ALLOWED_ONCE);
        }

        // 4) 需要 UI 决策（safe 全量 / standard 中高危 / 关闭自动放行的低危）
        const requestId = `apr_${Date.now().toString(36)}_${++this.requestCounter}`;
        const request = {
            requestId,
            name,
            risk,
            mode: effectiveMode,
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
