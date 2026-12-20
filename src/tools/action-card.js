// src/tools/action-card.js
// action_card 工具：模型向用户发起一张通用动作卡（确认 / 选择 / 表单 / 进度）。
// 交互工具（risk=low + interactive=true）：approval 管线跳过，避免「先审批再交互」二次打断。
// 与 ask_user_question 的区别：本工具以「动作按钮 + 结构化表单值」为中心，结果回灌 actionId/value/values。

import { defineTool } from '../dsh/tools.js';
import { ACTION_CARD_KINDS, formatActionResultForModel } from '../dsh/action-cards.js';

export const ACTION_CARD_TOOL_NAME = 'action_card';

const ACTION_SCHEMA = {
    type: 'object',
    properties: {
        id: { type: 'string', description: '动作稳定 id（可选，缺省 a_1/a_2）；提交时原样回传' },
        label: { type: 'string', description: '按钮文案（必填）' },
        style: { type: 'string', enum: ['primary', 'danger', 'ghost', 'default'], description: '按钮样式，默认 default；主操作 primary，危险操作 danger' },
        value: { description: '点击后回传的动作值（可选，缺省为 id）' },
        confirm: { type: 'boolean', description: '是否需要二次确认（UI 层预留，默认 false）' },
    },
    required: ['label'],
};

const FIELD_SCHEMA = {
    type: 'object',
    properties: {
        id: { type: 'string', description: '字段稳定 id（可选，缺省 f_1）；提交值按此键回传' },
        label: { type: 'string', description: '字段标签（必填）' },
        type: { type: 'string', enum: ['text', 'textarea', 'number', 'select', 'checkbox'], description: '字段类型，默认 text' },
        required: { type: 'boolean', description: '是否必填，默认 false' },
        placeholder: { type: 'string', description: '占位提示（可选）' },
        default: { description: '默认值（可选；checkbox 为布尔、number 为数字、其余字符串）' },
        options: {
            type: 'array',
            description: 'select 类型的可选项；每项可为字符串或 {label,value}',
            items: { type: 'object' },
        },
        min: { type: 'number', description: 'number 最小值（可选）' },
        max: { type: 'number', description: 'number 最大值（可选）' },
        maxLength: { type: 'number', description: '文本最大长度（可选）' },
    },
    required: ['label'],
};

export function registerActionCardTool(ctx) {
    return ctx.tools.register(defineTool({
        name: ACTION_CARD_TOOL_NAME,
        description: [
            '当你需要用户点击一个明确动作（确认执行 / 选择操作 / 提交表单 / 确认进度）时调用本工具。',
            '卡片支持四种 kind：confirm（阻塞确认，默认给 确认/取消）、choice（多动作按钮）、form（结构化表单字段，默认给 提交）、progress（进度展示 + 取消）。',
            'actions 为动作按钮数组（label/style/value）；fields 为表单字段数组（text/textarea/number/select/checkbox，可 required/default/options）；progress 可选 {current,total,label}。',
            '调用后挂起当前回合等待用户操作，结果以工具结果返回 actionId/value/values；用户跳过/超时/取消时返回 ok:false 与原因，不要就同一动作反复弹窗。',
            '若只是开放式澄清问答（单选/多选/自由文本批量问题），优先使用 ask_user_question。',
        ].join(''),
        risk: 'low',
        interactive: true,
        timeoutMs: 600000,
        parameters: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '卡片标题（必填）' },
                body: { type: 'string', description: '卡片正文 / 背景说明（可选，纯文本，换行保留）' },
                kind: { type: 'string', enum: Object.values(ACTION_CARD_KINDS), description: '卡片形态，默认 choice' },
                actions: { type: 'array', maxItems: 8, items: ACTION_SCHEMA, description: '动作按钮（可选；confirm/form/progress 缺省时自动补默认动作）' },
                fields: { type: 'array', maxItems: 8, items: FIELD_SCHEMA, description: '表单字段（可选）' },
                progress: {
                    type: 'object',
                    description: '进度展示（可选）：{current,total,label}',
                    properties: {
                        current: { type: 'number' },
                        total: { type: 'number' },
                        label: { type: 'string' },
                    },
                },
                dismissible: { type: 'boolean', description: '是否允许用户关闭/跳过，默认 true' },
                timeoutMs: { type: 'number', description: '前台等待毫秒（可选，默认 300000；0 表示不超时）' },
            },
            required: ['title'],
        },
        async execute(args, exec) {
            const svc = ctx.actionCards;
            if (!svc) {
                return { ok: false, code: 'SERVICE_UNAVAILABLE', message: '动作卡服务未挂载（ctx.actionCards 缺失）' };
            }
            const resolution = await svc.ask({
                card: args,
                callId: exec?.callId,
                session: exec?.session,
                agent: exec?.agent,
            });
            return formatActionResultForModel(resolution);
        },
    }));
}
