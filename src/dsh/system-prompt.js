// src/dsh/system-prompt.js
// 系统提示段装配（对应 packages/core/system-prompt，MIT 的精简移植）。
// 插件通过 ctx.systemPrompt.section({ name, text, order }) 注册可逆段；
// assemble(tools) 按 order 排序拼接，并追加工具 schema 段。

import { buildToolSystemPrompt } from '../tool-protocol.js';

export class SystemPromptService {
    constructor(ctx) {
        this.ctx = ctx;
        this.sections = new Map();
        ctx.service('systemPrompt', this);
    }

    /** 注册一个提示段；返回注销函数。order 越小越靠前，默认 100。 */
    section({ name, text, order = 100 }) {
        if (!name) throw new Error('systemPrompt.section: name 必填');
        const section = { name, text: String(text ?? ''), order };
        this.sections.set(name, section);
        return () => this.sections.delete(name);
    }

    remove(name) {
        this.sections.delete(name);
    }

    list() {
        return [...this.sections.values()].sort((a, b) => a.order - b.order);
    }

    /** 组装最终系统提示；tools 为 ctx.tools.getAll() 的结果。 */
    assemble(tools = []) {
        const parts = this.list().map(section => section.text).filter(Boolean);
        if (Array.isArray(tools) && tools.length) {
            const toolSchemas = tools.map(tool => tool.projectSchema ? tool.projectSchema() : tool);
            const toolBlock = buildToolSystemPrompt(toolSchemas);
            if (toolBlock) parts.push(toolBlock);
        }
        return parts.join('\n\n');
    }
}
