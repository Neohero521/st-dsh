// src/tools/tool-plugin.js
// 第三方工具插件只读列表工具（P1-3）。
// 安全边界：模型只能查看已装插件状态，不能安装/重载/卸载任意代码插件（这些动作仅由用户在 UI 显式操作）。

import { defineTool } from '../dsh/tools.js';
import { TOOL_PLUGIN_ERROR_CODES } from '../dsh/tool-plugins.js';

export const TOOL_PLUGIN_LIST_NAME = 'tool_plugin_list';

export function registerToolPluginTool(ctx) {
    const tool = defineTool({
        name: TOOL_PLUGIN_LIST_NAME,
        description: [
            '列出已安装的第三方工具插件及其加载状态（id/名称/版本/启用态/已注册工具名/最近错误）。',
            '本工具只读；安装、重载、启用、卸载插件属于任意代码加载，只能由用户在面板「工具插件管理」中显式操作，',
            '模型不得自行安装或加载插件源码。插件注册的 high 风险工具仍会经过审批管线。',
        ].join(''),
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {},
            required: [],
        },
        async execute() {
            const svc = ctx.getService?.('toolPlugins');
            if (!svc) {
                return { ok: false, code: TOOL_PLUGIN_ERROR_CODES.UNAVAILABLE, error: 'ctx.toolPlugins 服务未挂载' };
            }
            return { ok: true, plugins: svc.list() };
        },
    });
    return ctx.tools.register(tool);
}
