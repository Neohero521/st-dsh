// src/tools/subagent.js
// 模型面委派工具（P1-1，精简对齐 dsh tool-subagent）：主代理通过 `subagent` 工具
// 把自包含子任务派给 in-process 子代理（独立上下文），同步拿到子代理最终结果。
// 支持单任务与 tasks 批量并行；高危工具（standard 下审批，full 自动放行）。

import { defineTool } from '../dsh/tools.js';
import { SUBAGENT_ERROR_CODES } from '../dsh/subagent.js';

export const SUBAGENT_TOOL_NAME = 'subagent';

/** 把模型传入的 snake_case 参数归一为 SubagentService 的 camelCase 选项。 */
function normalizeTaskInput(t = {}) {
    return {
        task: t.task ?? t.prompt,
        description: t.description ?? t.label,
        name: t.name,
        systemPrompt: t.system_prompt ?? t.systemPrompt,
        provider: t.provider,
        model: t.model,
        maxTokens: t.max_tokens ?? t.maxTokens,
        maxSteps: t.max_steps ?? t.maxSteps,
        tools: Array.isArray(t.tools) ? t.tools : undefined,
        timeoutMs: t.timeout_ms ?? t.timeoutMs,
    };
}

export function registerSubagentTool(ctx) {
    const tool = defineTool({
        name: SUBAGENT_TOOL_NAME,
        description: [
            '把一个自包含的独立子任务委派给 in-process 子代理：子代理在独立上下文/会话中工作，',
            '不占用当前对话历史，完成后只把最终结果（final）返回给你，不返回中间步骤。',
            '适合可隔离的聚焦工作：调研、作用域明确的实现、分析、批量并行子任务。',
            '需要把完整背景写进 task（子代理看不到本对话）；批量并行请用 tasks 数组（服务层并发执行）。',
            '子代理权限在委派时固定，需审批的写操作会被自动拒绝，',
            '若子代理报告权限不足，由你（父代理）在当前会话内处理。',
        ].join(''),
        risk: 'high',
        timeoutMs: 600000,
        parameters: {
            type: 'object',
            properties: {
                task: {
                    type: 'string',
                    description: '完整、自包含的子任务描述（子代理看不到当前对话，需包含全部必要背景与验收标准）。与 tasks 二选一。',
                },
                description: {
                    type: 'string',
                    description: '3-5 个词的短标签，用于展示（使用用户当前语言）；缺省取 task 首段。',
                },
                name: {
                    type: 'string',
                    description: '可选短名：小写字母/数字/连字符、字母开头、≤32 字符；缺省自动命名 agent-N。',
                },
                tasks: {
                    type: 'array',
                    description: '批量并行子任务数组；提供时忽略顶层 task。每项含 task（必填）及可选 description/name/system_prompt/model/max_steps/tools/timeout_ms。',
                    items: { type: 'object' },
                },
                system_prompt: {
                    type: 'string',
                    description: '可选：子代理专属系统提示（作为子会话 system 消息注入，仅作用于该子代理）。',
                },
                provider: { type: 'string', description: '可选：子代理 LLM provider，缺省继承父代理路由（st）。' },
                model: { type: 'string', description: '可选：子代理模型 id；需配合 provider，缺省继承父代理当前模型。' },
                max_steps: { type: 'integer', minimum: 1, maximum: 32, description: '子代理最大 agent step 数，缺省继承全局 maxSteps（默认 8）。' },
                tools: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '可选：子代理可用工具名白名单（最小权限）；缺省继承全部工具。',
                },
                timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, description: '单个子代理超时毫秒，默认 600000。' },
            },
            required: [],
        },
        async execute(args = {}, exec = {}) {
            const subagents = ctx.getService?.('subagents');
            if (!subagents) {
                return { ok: false, code: SUBAGENT_ERROR_CODES.UNAVAILABLE, error: 'ctx.subagents 服务未挂载' };
            }
            const parent = exec.agent;
            if (!parent) {
                return { ok: false, code: SUBAGENT_ERROR_CODES.NO_PARENT, error: 'subagent 工具必须由调用中的 Agent 发起（缺少 exec.agent）' };
            }
            const signal = exec.signal;

            // 批量并行
            if (Array.isArray(args.tasks) && args.tasks.length) {
                const tasks = args.tasks.map(normalizeTaskInput);
                return await subagents.spawnMany({ parent, tasks, signal });
            }

            // 单任务
            const input = normalizeTaskInput(args);
            return await subagents.spawn({ parent, signal, ...input });
        },
    });

    return ctx.tools.register(tool);
}
