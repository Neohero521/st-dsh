// src/dsh/plan-mode.js
// 计划模式服务（精简对齐 deepseek-ai/deepseek-harness packages/plan/plan-mode，MIT）。
//
// 与上游一致的核心语义：
//   - 计划模式是「软性指引」：激活期间每步组装系统提示时注入 plan:policy 段（order 50），
//     要求模型先产出完整 Markdown 计划、经 exit_plan_mode 工具呈交用户审批；
//     它不替代沙箱 / 审批（高危工具仍由 approval 管线强制），也不读写审批状态。
//   - 状态以 plan/mode 持久事件为准（log-only、整值替换、可回放、不进 model transcript），
//     最后一条 plan/mode 决定当前会话是否激活；恢复 / fork / 压缩后从事件日志还原。
//   - 本仓为纯浏览器 ESM 单 Context、会话即 Agent 作用域，故把上游 per-agent 的
//     pending / pre-step 延迟提交简化为「立即写事件 + agent-loop 每步组装前 applyPolicy」，
//     语义等价：切换后下一个 step 即生效，turn 进行中也不会污染当前已组装的消息。
//
// 本文件只含纯函数与服务类，不依赖 DOM，可在 Node 单测中直接使用。

/** plan:policy 提示段顺序（对齐上游 PLAN_POLICY order=50，先于默认 100 的工具/通用段）。 */
export const PLAN_POLICY_ORDER = 50;

/** 计划模式激活时注入的模型指引（中文，软约束；硬门禁仍走 approval / 沙箱）。 */
export const PLAN_POLICY_TEXT = [
    '【计划模式已激活】当前处于计划模式，必须遵守以下工作方式：',
    '1. 只做只读勘察、信息检索、方案分析与计划撰写；在用户批准前，不要执行任何会修改酒馆数据 / 文件 / 系统状态的写操作或高危工具（只读工具可正常使用）。',
    '2. 先产出一份完整的 Markdown 实施计划：必须以 # 一级标题开头，包含目标、分步实施动作、将调用的工具与风险、验证 / 回滚方式；不要在计划未获批准前直接动手实施。',
    '3. 计划成熟后调用 exit_plan_mode 工具提交评审。用户有三种处理：',
    '   - 批准：退出计划模式，你从下一步开始按计划执行；',
    '   - 继续规划：用户的修改意见会作为工具结果返回，据此修订计划并再次调用 exit_plan_mode 提交；',
    '   - 放弃：保持计划模式并结束本轮，等待用户下一条指令，不要自行开始执行。',
    '4. 若用户尚未批准，不要调用 exit_plan_mode 之外的执行类工具；计划被驳回时不要重复提交同一份计划，应先吸收反馈。',
].join('\n');

/**
 * 校验计划正文：必须是非空字符串，且首个非空行是 Markdown 标题（任意级别 # 开头）。
 * 对齐上游 firstHeading 契约（/^#{1,6}\s+.+$/）。
 * @param {string} plan
 * @returns {{ok:boolean, reason?:string, text?:string}}
 */
export function validatePlanMarkdown(plan) {
    const text = String(plan ?? '').trim();
    if (!text) return { ok: false, reason: 'empty' };
    const firstLine = text.split(/\r?\n/).find(line => line.trim().length > 0) || '';
    if (!/^#{1,6}\s+\S/.test(firstLine.trim())) {
        return { ok: false, reason: 'missing-heading' };
    }
    return { ok: true, text };
}

/**
 * 计划模式服务。注册为 ctx.planMode。
 * 配置：
 *   enabled        boolean  功能总开关（默认 true；关闭时 setActive 不写事件、applyPolicy 不注入）
 *   defaultActive  boolean  新会话 / 无事件时的初始偏好（默认 false，对齐 settings.planMode 默认关）
 *   policyText     string   自定义 plan:policy 段文本（缺省用内置中文指引）
 */
export class PlanModeService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            defaultActive: config.defaultActive === true,
            policyText: typeof config.policyText === 'string' && config.policyText.trim()
                ? config.policyText
                : PLAN_POLICY_TEXT,
        };
        ctx.service('planMode', this);
    }

    configure(patch = {}) {
        if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
        if (typeof patch.defaultActive === 'boolean') this.config.defaultActive = patch.defaultActive;
        if (typeof patch.policyText === 'string' && patch.policyText.trim()) {
            this.config.policyText = patch.policyText;
        }
        return this.config;
    }

    /** 当前会话是否处于计划模式（以 plan/mode 事件为准；无事件回退 defaultActive 偏好）。 */
    isActive(session) {
        if (!session) return false;
        const state = session.getPlanMode ? session.getPlanMode() : { active: false };
        if (state.seq == null) return this.config.defaultActive;
        return state.active === true;
    }

    /**
     * 切换会话计划模式并追加持久事件。
     * @param {object} session Session 实例
     * @param {boolean} active
     * @param {object} [meta] { source, reason }
     * @returns {object|null} 追加的事件；功能关闭 / 无会话时返回 null
     */
    setActive(session, active, meta = {}) {
        if (!session || typeof session.setPlanMode !== 'function') return null;
        if (!this.config.enabled) return null;
        const next = active === true;
        // 幂等：状态未变不重复写事件（避免 /plan 反复切换产生噪声）。
        const current = session.getPlanMode ? session.getPlanMode() : { active: false };
        if (current.active === next && current.seq != null) return current;
        const event = session.setPlanMode(next, { source: meta.source || 'user', reason: meta.reason || null });
        return event;
    }

    /** 翻转当前会话计划模式。 */
    toggle(session, meta = {}) {
        return this.setActive(session, !this.isActive(session), meta);
    }

    /**
     * 每步组装系统提示前调用：按当前会话状态幂等注册 / 移除 plan:policy 段（order 50）。
     * 段注册是全局 Map，agent-loop 只跑当前会话，故按当前 session 状态切换即可。
     */
    applyPolicy(session) {
        const promptSvc = this.ctx.getService?.('systemPrompt');
        if (!promptSvc) return false;
        if (this.isActive(session)) {
            promptSvc.section({ name: 'plan:policy', order: PLAN_POLICY_ORDER, text: this.config.policyText });
            return true;
        }
        promptSvc.remove('plan:policy');
        return false;
    }

    /**
     * 会话切换 / 从持久化重建时的恢复钩子。plan/mode 本身是追加事件，状态可直接回放，
     * 无需像压缩锁那样补闭合事件；此处仅返回当前激活态，便于 UI 统一调用。
     */
    recoverSession(session) {
        return this.isActive(session) ? 1 : 0;
    }

    /** 精简视图（对齐上游客户端只收 {active,pending}；本仓立即提交，pending 恒 false）。 */
    getState(session) {
        return { active: this.isActive(session), pending: false };
    }
}

/** 插件挂载函数（供 ctx.plugin(PlanModeService, config)）。 */
export function planModePlugin(ctx, config) {
    return new PlanModeService(ctx, config);
}
