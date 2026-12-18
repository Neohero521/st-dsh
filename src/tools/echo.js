// src/tools/echo.js
// 内置演示工具：验证「ctx.tools 注册 -> AgentLoop -> 工具执行管线」链路，不触碰酒馆数据与网络。
// v0.3.0 起改为注册到 dsh 内核的 ctx.tools（defineTool 契约）。
import { defineTool } from '../dsh/tools.js';

/**
 * 注册 echo 工具到 dsh Context。
 * @param {import('../dsh/context.js').Context} ctx
 * @returns {() => void} 注销函数
 */
export function registerEchoTool(ctx) {
    return ctx.tools.register(defineTool({
        name: 'echo',
        description: '原样返回输入文本，用于 st-dsh 内核自检。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: '要回显的文本' },
            },
            required: ['text'],
        },
        async execute(args) {
            const text = typeof args?.text === 'string' ? args.text : String(args?.text ?? '');
            return { echo: text, at: new Date().toISOString() };
        },
    }));
}
