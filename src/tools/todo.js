// src/tools/todo.js
// todo_write 内置工具（对应 dsh packages/todo/tool-todo，MIT 精简移植）。
// 模型用它把多步任务规划成清单；每次传入【完整列表】整体替换，last-write-wins。
// 低风险（risk=low），默认自动放行，不打断对话；UI 面板订阅 todo/write 实时渲染。

import { defineTool } from '../dsh/tools.js';

export const TODO_WRITE_TOOL_NAME = 'todo_write';

/**
 * 注册 todo_write 工具到 ctx.tools。
 * @param {import('../dsh/context.js').Context} ctx
 * @returns {() => void} 注销函数
 */
export function registerTodoTool(ctx) {
    const tool = defineTool({
        name: TODO_WRITE_TOOL_NAME,
        description: [
            '创建或更新当前任务清单。每次调用都必须传入【完整的最新清单】，整体替换旧清单。',
            '适用于多步、可拆解的任务：先规划 pending 项，执行中把当前项标为 in_progress，完成后标为 completed。',
            '每个任务只有 content（简短祈使句）与 status（pending/in_progress/completed）；同一时刻最多一个 in_progress。',
        ].join(''),
        risk: 'low',
        timeoutMs: 5000,
        parameters: {
            type: 'object',
            properties: {
                todos: {
                    type: 'array',
                    description: '完整任务列表，替换此前的全部条目。',
                    items: {
                        type: 'object',
                        properties: {
                            content: { type: 'string', description: '任务内容（简短祈使句，非空、不重复）' },
                            status: {
                                type: 'string',
                                enum: ['pending', 'in_progress', 'completed'],
                                description: 'pending=未开始；in_progress=进行中；completed=已完成',
                            },
                        },
                        required: ['content', 'status'],
                    },
                },
            },
            required: ['todos'],
        },
        async execute(args, execCtx) {
            const todoSvc = ctx.getService?.('todo');
            if (!todoSvc) throw new Error('todo 服务未挂载');
            const session = execCtx?.session;
            if (!session) throw new Error('todo_write 需要会话上下文（execCtx.session 缺失）');
            const { todos, counts } = todoSvc.write(session, args.todos);
            return {
                ok: true,
                message: `任务清单已更新：共 ${todos.length} 项（待办 ${counts.pending} / 进行中 ${counts.inProgress} / 完成 ${counts.completed}）`,
                counts,
                todos,
            };
        },
    });
    return ctx.tools.register(tool);
}
