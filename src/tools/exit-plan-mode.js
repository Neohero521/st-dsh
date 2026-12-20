// src/tools/exit-plan-mode.js
// exit_plan_mode 工具（精简对齐 dsh packages/plan/plan-mode 的退出评审工具，MIT）。
//
// 仅在计划模式激活时可用：模型把完整 Markdown 计划（必须以 # 标题开头）经 P0-1 澄清提问
// 通道（ctx.questions，intent=plan-review）呈交用户审批，三分支：
//   1. 批准（Approve）：写 plan/mode{active:false}，返回 approved:true，下一 step 起退出计划模式执行；
//   2. 继续规划（Keep planning）：以 PLAN_REVISION_REQUESTED 失败返回，用户反馈随工具结果回灌，模型修订后再提交；
//   3. 放弃（Abandon）：返回 approved:false + stopTurn:true，agent-loop 结束当前轮，计划模式保持激活。
// 评审期间用户跳过 / 超时 / 取消 / 无 UI：返回 PLAN_REVIEW_INTERRUPTED，不静默退出计划模式。
//
// 交互工具（risk=low + interactive=true）：approval 前置管线跳过，避免「先审批再提问」二次打断。

import { defineTool } from '../dsh/tools.js';
import { QUESTION_INTENTS, QUESTION_RESOLVE_KINDS } from '../dsh/user-questions.js';
import { validatePlanMarkdown } from '../dsh/plan-mode.js';

export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode';

/** 评审问题 id（与上游 REVIEW_ID 对齐，答案按此路由）。 */
export const PLAN_REVIEW_QUESTION_ID = 'plan-review';

export const PLAN_APPROVE_LABEL = '批准并退出计划模式';
export const PLAN_REVISE_LABEL = '继续规划（提出修改意见）';
export const PLAN_ABANDON_LABEL = '放弃计划（保持计划模式）';

const REVIEW_OPTIONS = [
    { label: PLAN_APPROVE_LABEL, description: '退出计划模式，从下一步开始按计划执行' },
    { label: PLAN_REVISE_LABEL, description: '保持计划模式；在下方输入修改意见，模型据此修订后重新提交' },
    { label: PLAN_ABANDON_LABEL, description: '保持计划模式并结束本轮，等待下一条指令' },
];

/**
 * 从提问结算答案中解析三分支决策（纯函数，便于单测）。
 * @param {object} resolution ctx.questions.ask 的结算 payload
 * @returns {{decision:'approve'|'revise'|'abandon'|'interrupted', feedback:string}}
 */
export function resolvePlanReviewDecision(resolution) {
    if (!resolution || resolution.kind !== QUESTION_RESOLVE_KINDS.ANSWERED) {
        return { decision: 'interrupted', feedback: '' };
    }
    const answer = (resolution.answers || []).find(a => a.id === PLAN_REVIEW_QUESTION_ID);
    const selected = Array.isArray(answer?.selected) ? answer.selected : [];
    const feedback = String(answer?.custom || '').trim();
    if (selected.includes(PLAN_APPROVE_LABEL)) return { decision: 'approve', feedback };
    if (selected.includes(PLAN_REVISE_LABEL)) return { decision: 'revise', feedback };
    if (selected.includes(PLAN_ABANDON_LABEL)) return { decision: 'abandon', feedback };
    // 未点选项但填了自由文本：视为修订意见；完全无选择则视为放弃。
    if (feedback) return { decision: 'revise', feedback };
    return { decision: 'abandon', feedback };
}

export function registerExitPlanModeTool(ctx) {
    return ctx.tools.register(defineTool({
        name: EXIT_PLAN_MODE_TOOL_NAME,
        description: [
            '仅在计划模式中使用：提交一份完整的 Markdown 实施计划供用户审批。',
            '计划必须以 # 一级标题开头，包含目标、分步动作、工具与风险、验证方式。',
            '用户可批准（退出计划模式并从下一步执行）、要求继续规划（反馈随工具结果返回，修订后再次调用）、或放弃（保持计划模式并结束本轮）。',
            '不要在计划模式未激活时调用本工具；计划被要求修订时不要重复提交同一份计划。',
        ].join(''),
        risk: 'low',
        interactive: true,
        timeoutMs: 600000,
        parameters: {
            type: 'object',
            properties: {
                plan: {
                    type: 'string',
                    description: '完整 Markdown 计划，必须以 # 标题开头（如 # 实施计划）',
                },
            },
            required: ['plan'],
        },
        async execute(args, exec) {
            const session = exec?.session;
            const planMode = ctx.planMode;

            if (!session || typeof session.getPlanMode !== 'function') {
                return { ok: false, code: 'PLAN_MODE_UNAVAILABLE', message: '计划模式服务未挂载或缺少会话上下文。' };
            }
            if (!planMode) {
                return { ok: false, code: 'PLAN_MODE_UNAVAILABLE', message: '计划模式服务（ctx.planMode）未挂载。' };
            }
            // 严格事件态：从未进入计划模式（无 plan/mode 事件）时拒绝，对齐上游 PLAN_NOT_ACTIVE。
            if (session.getPlanMode().active !== true) {
                return { ok: false, code: 'PLAN_NOT_ACTIVE', message: '当前不在计划模式，exit_plan_mode 仅可在计划模式激活时调用。' };
            }

            const validated = validatePlanMarkdown(args?.plan);
            if (!validated.ok) {
                return {
                    ok: false,
                    code: 'PLAN_INVALID',
                    message: validated.reason === 'missing-heading'
                        ? '计划必须以 # 标题开头（完整 Markdown 计划，首行形如「# 实施计划」）。'
                        : '计划内容为空，请先撰写完整计划。',
                };
            }

            const questions = ctx.questions;
            if (!questions) {
                return { ok: false, code: 'PLAN_REVIEW_UNAVAILABLE', message: '澄清提问服务（ctx.questions）未挂载，无法呈交计划评审。' };
            }

            let resolution;
            try {
                resolution = await questions.ask({
                    intent: QUESTION_INTENTS.PLAN_REVIEW,
                    callId: exec?.callId,
                    session,
                    agent: exec?.agent,
                    questions: [{
                        id: PLAN_REVIEW_QUESTION_ID,
                        question: '请审阅以下实施计划，并选择处理方式：',
                        header: '计划审批',
                        detail: validated.text.slice(0, 4000),
                        options: REVIEW_OPTIONS,
                    }],
                });
            } catch (err) {
                return { ok: false, code: 'PLAN_REVIEW_ERROR', message: `计划评审交互失败：${String(err?.message || err)}` };
            }

            const { decision, feedback } = resolvePlanReviewDecision(resolution);

            if (decision === 'approve') {
                planMode.setActive(session, false, { source: 'exit-approved', reason: 'user-approved' });
                return {
                    ok: true,
                    approved: true,
                    code: 'PLAN_APPROVED',
                    message: '计划已获批准，已退出计划模式；请从下一步开始按计划执行。',
                };
            }

            if (decision === 'revise') {
                return {
                    ok: false,
                    approved: false,
                    code: 'PLAN_REVISION_REQUESTED',
                    message: feedback
                        ? `用户要求修订计划，反馈：${feedback}\n请吸收反馈修订计划，并重新调用 exit_plan_mode 提交完整计划。`
                        : '用户选择继续规划但未填写具体修改意见；请主动询问关键分歧或自行完善计划后重新提交。',
                };
            }

            if (decision === 'abandon') {
                // stopTurn 由 agent-loop 识别：结束当前轮，计划模式保持激活，等待用户下一条消息。
                return {
                    ok: true,
                    approved: false,
                    stopTurn: true,
                    code: 'PLAN_ABANDONED',
                    message: '用户放弃了本次计划评审；计划模式保持激活，本轮结束，等待用户下一步指令。',
                };
            }

            // interrupted：skip / timeout / cancelled / unavailable / invalid，不静默退出。
            return {
                ok: false,
                approved: false,
                code: 'PLAN_REVIEW_INTERRUPTED',
                message: `计划评审未完成（${resolution?.kind || 'unknown'}），计划模式保持激活；请在用户重新发起评审后再提交。`,
            };
        },
    }));
}
