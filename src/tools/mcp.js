// src/tools/mcp.js
// MCP 服务器只读列表工具（P1-4）。模型可查看已配置/连接的 MCP 服务器与工具，
// 但连接/添加/移除属于外部代码与网络接入，仅由用户在面板显式操作（安全边界同第三方插件）。

import { defineTool } from '../dsh/tools.js';
import { MCP_ERROR_CODES } from '../dsh/mcp-client.js';

export const MCP_SERVER_LIST_NAME = 'mcp_server_list';

export function registerMcpTool(ctx) {
    const tool = defineTool({
        name: MCP_SERVER_LIST_NAME,
        description: [
            '列出已配置的 MCP（Model Context Protocol）服务器及其连接状态、已注册工具与最近错误。',
            '本工具只读；添加、连接、断开、移除 MCP 服务器请在面板「MCP 服务器」管理中由用户显式操作。',
            'MCP 工具以 mcp__<服务器>__<工具> 命名注册，默认 high 风险并经过审批管线。',
        ].join(''),
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {},
            required: [],
        },
        async execute() {
            const svc = ctx.getService?.('mcp');
            if (!svc) {
                return { ok: false, code: MCP_ERROR_CODES.UNAVAILABLE, error: 'ctx.mcp 服务未挂载' };
            }
            return { ok: true, servers: svc.list() };
        },
    });
    return ctx.tools.register(tool);
}
