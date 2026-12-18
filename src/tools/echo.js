// src/tools/echo.js
// 骨架自带的演示工具：验证「注册表 -> AgentLoop -> 工具执行」链路，不触碰酒馆数据与网络。
import { registry as defaultRegistry } from '../registry.js';

/**
 * 注册 echo 工具。
 * @param {import('../registry.js').PluginRegistry} [target] 可注入测试用注册表，默认全局单例。
 */
export function registerEchoTool(target = defaultRegistry) {
    target.registerTool({
        name: 'echo',
        description: '原样返回输入文本，用于 st-dsh 骨架自检。',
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
    });
}
