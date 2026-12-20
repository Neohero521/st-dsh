// src/dsh/permission-policy.js
// 工具权限模式预设（对齐 dsh permission-presets 的浏览器精简语义，MIT）。
//
// 三档：
//   safe     保守：所有工具（含低危）执行前都弹审批卡；无界面时默认拒绝。
//   standard 标准：低危自动放行，中高危弹审批卡（现状默认）。
//   full     全自动：低/中/高危均不弹卡直接执行；中高危调用写入审计日志（仅记录，不拦截）。
//
// 重要安全说明：本扩展是纯浏览器 ESM，运行在 SillyTavern 页面内，**没有操作系统级沙箱**。
// full 档的「自动放行」仅指不弹审批卡，工具仍受 ST 宿主能力与工具自身风险约束；
// 审计只记录不拦截，用户选择 full 即显式承担模型可不经确认调用高危工具（写文件 / 执行命令 / 改设置等）的风险。

import { safeStringify } from './safe-json.js';

export const PERMISSION_MODES = {
    SAFE: 'safe',
    STANDARD: 'standard',
    FULL: 'full',
};

export const PERMISSION_MODE_ORDER = ['safe', 'standard', 'full'];

export const PERMISSION_MODE_META = {
    safe: {
        label: '保守',
        short: '低危也需确认',
        description: '所有工具（含低危）执行前都弹审批卡；无界面时默认拒绝。最安全，但打断最多。',
        autoApproveLow: false,
        defaultDenyHigh: true,
        tone: 'safe',
    },
    standard: {
        label: '标准',
        short: '低危自动 · 中高危确认',
        description: '低危工具自动放行，中高危弹审批卡；无界面时拒绝高危。推荐默认。',
        autoApproveLow: true,
        defaultDenyHigh: true,
        tone: 'standard',
    },
    full: {
        label: '全自动',
        short: '全部自动 · 高危审计',
        description: '低 / 中 / 高危工具均不弹卡直接执行；中高危调用写入审计日志（仅记录，不拦截）。无 OS 沙箱，请谨慎使用。',
        autoApproveLow: true,
        defaultDenyHigh: true,
        tone: 'danger',
    },
};

/** 归一化权限模式，非法值回退 fallback（默认 standard）。 */
export function normalizePermissionMode(value, fallback = 'standard') {
    const v = String(value ?? '').toLowerCase();
    if (PERMISSION_MODE_ORDER.includes(v)) return v;
    return PERMISSION_MODE_ORDER.includes(fallback) ? fallback : 'standard';
}

/** 模式 → 旧 ApprovalService 配置映射（保持 autoApproveLow/defaultDenyHigh 兼容）。 */
export function modeToApprovalConfig(mode) {
    const meta = PERMISSION_MODE_META[normalizePermissionMode(mode)] || PERMISSION_MODE_META.standard;
    return { autoApproveLow: meta.autoApproveLow, defaultDenyHigh: meta.defaultDenyHigh };
}

/**
 * 纯策略决策（三档 × 风险等级矩阵 + 会话覆盖 + 始终允许记忆）。
 * @param {object} input
 * @param {string} [input.mode='standard'] 全局模式
 * @param {string} [input.risk='medium'] 工具风险 low/medium/high
 * @param {string|null} [input.sessionMode=null] 当前会话覆盖模式（优先于全局）
 * @param {boolean} [input.alwaysAllowed=false] 是否命中本会话「始终允许」记忆
 * @returns {{action:'allow'|'ask', audit:boolean, effectiveMode:string, reason:string}}
 */
export function resolveToolPolicy({ mode = 'standard', risk = 'medium', sessionMode = null, alwaysAllowed = false } = {}) {
    const effectiveMode = normalizePermissionMode(sessionMode || mode);
    const r = String(risk || 'medium').toLowerCase();

    if (alwaysAllowed) {
        return { action: 'allow', audit: false, effectiveMode, reason: 'always-allowed' };
    }
    if (effectiveMode === PERMISSION_MODES.SAFE) {
        return { action: 'ask', audit: false, effectiveMode, reason: 'safe-all-ask' };
    }
    if (effectiveMode === PERMISSION_MODES.FULL) {
        // 全自动：中高危自动放行并审计；low 不记审计（避免噪声）。
        const audit = r === 'medium' || r === 'high';
        return { action: 'allow', audit, effectiveMode, reason: audit ? 'full-auto-audit' : 'full-auto' };
    }
    // standard
    if (r === 'low') {
        return { action: 'allow', audit: false, effectiveMode, reason: 'standard-low-auto' };
    }
    return { action: 'ask', audit: false, effectiveMode, reason: 'standard-medium-high-ask' };
}

function summarizeArgs(args) {
    try {
        const s = safeStringify(args ?? {});
        return s.length > 500 ? `${s.slice(0, 500)}…` : s;
    } catch {
        return '';
    }
}

/** 构造一条审计记录（full 档自动放行中高危时写入，随会话事件持久化）。 */
export function buildAuditEntry({ name, risk, mode, sessionId, callId, arguments: args, decision = 'auto-allowed' } = {}) {
    return {
        id: `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        time: Date.now(),
        sessionId: sessionId || null,
        tool: String(name || 'unknown'),
        risk: String(risk || 'medium'),
        mode: normalizePermissionMode(mode),
        decision,
        callId: callId || null,
        argumentsPreview: summarizeArgs(args),
    };
}
