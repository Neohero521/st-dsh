// src/tools/ask-user.js
// ask_user_question 工具：模型主动向用户发起结构化澄清（对应 dsh tool-ask-user 的浏览器精简版）。
// 交互工具（risk=low + interactive=true）：approval 管线跳过，避免「先审批再提问」二次打断。

import { defineTool } from '../dsh/tools.js';
import { QUESTION_INTENTS, formatAnswersForModel } from '../dsh/user-questions.js';

export const ASK_USER_TOOL_NAME = 'ask_user_question';

const QUESTION_SCHEMA = {
    type: 'object',
    properties: {
        id: { type: 'string', description: '问题稳定 id（可选，缺省 q_1/q_2）；批量问题时用于答案路由' },
        question: { type: 'string', description: '向用户提出的问题正文（必填）' },
        header: { type: 'string', description: '卡片小标题（可选，如「方案选择」）' },
        detail: { type: 'string', description: '补充说明 / 背景（可选）' },
        multiSelect: { type: 'boolean', description: '是否允许多选，默认 false（单选）' },
        options: {
            type: 'array',
            description: '可选项；每项可为字符串或 {label,description}。不提供则为纯开放文本题。',
            items: {
                type: 'object',
                properties: {
                    label: { type: 'string', description: '选项文本' },
                    description: { type: 'string', description: '选项补充说明（可选）' },
                },
                required: ['label'],
            },
        },
    },
    required: ['question'],
};

export function registerAskUserTool(ctx) {
    return ctx.tools.register(defineTool({
        name: ASK_USER_TOOL_NAME,
        description: [
            '当你需要用户在多个选项中做选择、确认关键方案、或补充必要的自由文本信息时调用本工具。',
            '一次可提出 1-8 个问题；每题可给 options（单选/多选）或留空作为开放问答。',
            'intent=plan-review 用于提交完整计划请求批准；intent=approval 用于阻塞式确认；默认 general。',
            '调用后会挂起当前回合等待用户作答，答案以工具结果返回；用户跳过/超时/取消时返回 ok:false 与原因，不要就同一问题反复追问。',
        ].join(''),
        risk: 'low',
        // 交互类工具：approval 前置管线据此跳过，避免重复弹审批卡。
        interactive: true,
        timeoutMs: 600000,
        parameters: {
            type: 'object',
            properties: {
                intent: {
                    type: 'string',
                    enum: Object.values(QUESTION_INTENTS),
                    description: '提问呈现意图，默认 general',
                },
                questions: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 8,
                    items: QUESTION_SCHEMA,
                    description: '问题列表（必填）',
                },
            },
            required: ['questions'],
        },
        async execute(args, exec) {
            const svc = ctx.questions;
            if (!svc) {
                return { ok: false, code: 'SERVICE_UNAVAILABLE', message: '澄清提问服务未挂载（ctx.questions 缺失）' };
            }
            const resolution = await svc.ask({
                questions: args.questions,
                intent: args.intent,
                callId: exec?.callId,
                session: exec?.session,
                agent: exec?.agent,
            });
            // resolution 已含归一化 questions 与 kind/answers，直接格式化回灌模型。
            return formatAnswersForModel(resolution);
        },
    }));
}
