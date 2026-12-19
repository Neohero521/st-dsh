// tests/helpers/fake-llm.js — 测试专用脚本化 LLM 夹具（v0.29.3 从产品离线 Demo 适配器迁移）。
// 仅用于 Node 单测驱动 AgentLoop / 流式 / 意图路由，不属于扩展产品代码；
// 产品运行时恒走 src/planner.js 的 st（酒馆 generateRaw）适配器。
/**
 * 从自然语言中抽取数学表达式（仅支持阿拉伯数字与 + - * / % ^ ( ) . 空格）。
 * 优先取「计算/等于」引导后的算式，否则取最长的含运算符数字片段。
 */
export function extractMathExpression(text) {
    const s = String(text || '');
    const guided = s.match(/(?:计算|算一下|算算|等于|求值|结果是)\s*[:：]?\s*([0-9][0-9\s+\-*/().%^]*[0-9)])/);
    if (guided) return guided[1].trim();
    const candidates = (s.match(/[0-9][0-9\s+\-*/().%^]*/g) || [])
        .map(x => x.trim())
        .filter(x => /[+\-*/%^]/.test(x) && /\d/.test(x));
    candidates.sort((a, b) => b.length - a.length);
    return candidates[0] || '';
}

/**
 * Demo 意图路由：根据最后一条用户消息选择第一步调用的内置工具。
 * 仅用于离线演示，真实环境由模型自行决定 toolCalls。
 */
export function pickDemoTool(text, tools = []) {
    const has = name => tools.some(t => t.name === name);
    const s = String(text || '');
    if (has('datetime') && /(几点|现在.*时间|当前时间|日期|星期|今天.*号|datetime)/i.test(s)) return 'datetime';
    if (has('calculator') && /(计算|算一下|算算|等于|求值|计算器)/.test(s)) return 'calculator';
    if (has('calculator') && extractMathExpression(s)) return 'calculator';
    if (has('todo_write') && /(任务清单|待办|任务列表|步骤|计划|todo|清单)/i.test(s)) return 'todo_write';
    if (has('echo')) return 'echo';
    return null;
}

function demoTodoSnapshot(allDone = false) {
    const items = [
        { content: '理解需求并拆解为可执行步骤', status: allDone ? 'completed' : 'completed' },
        { content: '调用 dsh 内核工具执行任务', status: allDone ? 'completed' : 'in_progress' },
        { content: '汇总工具结果并回复用户', status: allDone ? 'completed' : 'pending' },
    ];
    return items;
}

function countTodoCallsThisTurn(messages) {
    // 只统计最后一条 user 消息（当前 turn）之后的 todo_write 调用，
    // 避免跨 turn 复用 session 时把上一轮的工具调用误算进来。
    let lastUserIdx = -1;
    messages.forEach((m, i) => { if (m.role === 'user') lastUserIdx = i; });
    return messages.slice(lastUserIdx + 1)
        .filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls))
        .reduce((n, m) => n + m.tool_calls.filter(c => c.name === 'todo_write').length, 0);
}

/**
 * 离线 Demo 响应决策（纯函数，complete 与 completeStream 共用）。
 * 按用户意图驱动 echo / calculator / datetime / todo_write 工具，
 * 第一步发起工具调用，后续 step 基于工具结果给出最终回复，
 * 用于在不配置模型的情况下验证完整 turn/step 闭环与 UI 卡片。
 */
export function buildDemoResponse(messages = [], tools = []) {
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    const userText = lastUser?.content ? String(lastUser.content) : '';
    // 关键：用【最后一条消息的角色】判断当前 turn 阶段。
    // 跨 turn 复用同一 session 时，历史里的 tool 消息仍在，不能用 find(last role=tool)，
    // 否则新 turn 第一步会被误判成「工具结果后的第二步」而不再发起工具调用。
    const lastMsg = messages[messages.length - 1];

    // 当前 turn 内刚执行完工具（最后一条是 tool 观察消息）：处理结果并产出下一步/最终回复
    if (lastMsg?.role === 'tool') {
        const lastTool = lastMsg;
        // todo 演示在第一次 todo_write 结果后补一份「全部完成」快照，随后给最终回复
        if (lastTool.name === 'todo_write' && countTodoCallsThisTurn(messages) === 1) {
            return { toolCalls: [{ name: 'todo_write', arguments: { todos: demoTodoSnapshot(true) } }] };
        }
        const toolText = String(lastTool.content || '');
        const prefix = {
            echo: 'echo 工具返回',
            calculator: 'calculator 计算结果',
            datetime: 'datetime 当前时间',
            todo_write: 'todo_write 任务清单已更新',
        }[lastTool.name] || '工具返回';
        return {
            content: `[st-dsh Demo 适配器] dsh 内核 turn/step 闭环正常。${prefix}：${toolText || '（无）'}。`,
        };
    }

    // 新 turn 第一步（最后一条是 user）：按意图选择工具
    const toolName = pickDemoTool(userText, tools);
    if (toolName === 'calculator') {
        const expression = extractMathExpression(userText) || '1+1';
        return { toolCalls: [{ name: 'calculator', arguments: { expression } }] };
    }
    if (toolName === 'datetime') {
        return { toolCalls: [{ name: 'datetime', arguments: {} }] };
    }
    if (toolName === 'todo_write') {
        return { toolCalls: [{ name: 'todo_write', arguments: { todos: demoTodoSnapshot(false) } }] };
    }
    // 兜底 echo：取最后一条用户消息作为输入；自检（无 user 消息）时回退固定文案。
    if (toolName === 'echo') {
        const text = userText.slice(0, 200) || 'st-dsh 内核自检';
        return { toolCalls: [{ name: 'echo', arguments: { text } }] };
    }
    return { content: '[st-dsh Demo 适配器] 未匹配到演示工具，内核闭环正常。' };
}

/**
 * 离线 Demo 适配器（ctx.llm 命名适配器 'demo'）。
 * @param {object} [opts]
 * @param {number} [opts.streamDelay=0] 流式分片间隔 ms；真机 UI 可传 12~16 形成打字机，测试传 0
 */
export function createDemoLlmAdapter({ streamDelay = 0 } = {}) {
    return {
        name: 'demo',
        streamDelay,
        async complete(request = {}) {
            return buildDemoResponse(request.messages || [], request.tools || []);
        },
        /**
         * 流式：把最终文本按 1~2 字符分片 yield { delta, text }；
         * 工具调用响应（无 content）直接 return，不产生文本帧。
         */
        async *completeStream(request = {}) {
            const response = buildDemoResponse(request.messages || [], request.tools || []);
            const content = String(response.content || '');
            if (content) {
                const delay = Number(request.streamDelay ?? streamDelay ?? 0);
                const pieces = content.match(/[\s\S]{1,2}/g) || [content];
                let accumulated = '';
                for (const piece of pieces) {
                    if (request.signal?.aborted) {
                        const err = new Error('Aborted');
                        err.name = 'AbortError';
                        err.code = 'ABORTED';
                        throw err;
                    }
                    accumulated += piece;
                    yield { delta: piece, text: accumulated };
                    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
            return response;
        },
    };
}
