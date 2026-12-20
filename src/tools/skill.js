// src/tools/skill.js
// 模型面技能加载工具（P1-2，精简对齐 dsh tool-skill）：按精确 name 加载技能完整指令。
// 只读低危（仅把技能正文注入模型上下文，无副作用），自动放行。

import { defineTool } from '../dsh/tools.js';
import { SKILL_ERROR_CODES } from '../dsh/skills.js';

export const SKILL_TOOL_NAME = 'skill';

export function registerSkillTool(ctx) {
    const tool = defineTool({
        name: SKILL_TOOL_NAME,
        description: [
            '加载一个技能（skill）的完整指令正文。当任务明确匹配系统提示「可用技能目录」中的某技能，',
            '或用户直接点名某技能时，先调用本工具（name 为目录中的精确 kebab-case 名称），',
            '再严格按返回的技能正文执行；目录只含简介，不要凭简介臆测技能细节。',
        ].join(''),
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '技能的精确名称（来自可用技能目录，kebab-case）。' },
            },
            required: ['name'],
        },
        async execute(args = {}) {
            const skills = ctx.getService?.('skills');
            if (!skills) {
                return { ok: false, code: SKILL_ERROR_CODES.UNAVAILABLE, error: 'ctx.skills 服务未挂载' };
            }
            const name = String(args.name ?? '').trim();
            if (!name) {
                return { ok: false, code: SKILL_ERROR_CODES.INVALID_NAME, error: '缺少技能 name' };
            }
            try {
                const loaded = skills.load(name);
                return {
                    ok: true,
                    name: loaded.name,
                    provider: loaded.provider,
                    content: loaded.content,
                    rendered: loaded.rendered,
                };
            } catch (err) {
                return {
                    ok: false,
                    code: err?.code || SKILL_ERROR_CODES.NOT_FOUND,
                    error: err?.message || String(err),
                };
            }
        },
    });
    return ctx.tools.register(tool);
}
