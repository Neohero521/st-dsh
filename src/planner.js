// src/planner.js
// 酒馆当前 API 真实规划器：通过 generateRaw 调用酒馆「API 连接」里配置的模型，
// 把 AgentLoop 的消息历史 + 工具表组织成系统提示词，再用 tool-protocol 解析工具调用。
// 不静态依赖 script.js：不同 SillyTavern 版本目录布局有差异，运行时动态 import 并逐个候选路径尝试
// （写法对齐 st-agent 的 getGenerateRaw）。

import { parseToolCalls, stripToolMarkup, buildToolSystemPrompt } from './tool-protocol.js';
import { buildStInjection } from './dsh/st-context.js';

let cachedGenerateRaw;

/**
 * 运行时获取酒馆 getContext（不静态 import 宿主模块）。
 * 这样本模块在 Node 单测（无酒馆宿主）下也能被 import；浏览器内则优先走全局出口。
 */
function getHostContext() {
    try {
        if (typeof window !== 'undefined') {
            if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
                return window.SillyTavern.getContext();
            }
            if (typeof window.getContext === 'function') {
                return window.getContext();
            }
        }
        if (typeof globalThis !== 'undefined' && typeof globalThis.getContext === 'function') {
            return globalThis.getContext();
        }
    } catch {
        /* 宿主未就绪 */
    }
    return null;
}

/** 懒加载酒馆 generateRaw；找不到时缓存 null，避免每次循环重复 import。 */
export async function getGenerateRaw() {
    if (cachedGenerateRaw !== undefined) return cachedGenerateRaw;

    // 1) ST 1.19+：getContext() 返回的上下文对象直接暴露 generateRaw（见 public/scripts/st-context.js）。
    const ctx = getHostContext();
    if (ctx && typeof ctx.generateRaw === 'function') {
        cachedGenerateRaw = ctx.generateRaw.bind(ctx);
        return cachedGenerateRaw;
    }

    // 2) 动态 import 宿主模块兜底。本文件位于 public/scripts/extensions/third-party/st-dsh/src/，
    //    上四级到 public/scripts/；st-context.js / extensions.js 为新版，script.js 为旧版布局。
    const candidates = [
        '../../../../st-context.js',
        '../../../../extensions.js',
        '../../../../script.js',
        '../../../../../script.js',
        '../../../script.js',
    ];
    for (const spec of candidates) {
        try {
            const mod = await import(spec);
            if (typeof mod.generateRaw === 'function') {
                cachedGenerateRaw = mod.generateRaw;
                return cachedGenerateRaw;
            }
        } catch {
            /* 尝试下一个候选路径 */
        }
    }
    cachedGenerateRaw = null;
    return null;
}

/**
 * 把 AgentLoop 消息映射成 generateRaw 接受的 prompt 数组。
 * tool 角色在裸 generateRaw 里没有原生支持，转成带前缀的 user 观察消息；system 由规划器统一注入。
 */
export function serializeMessages(messages) {
    return messages
        .map(m => {
            if (m.role === 'tool') {
                return { role: 'user', content: `[工具结果 ${m.name || ''}]\n${String(m.content ?? '')}` };
            }
            if (m.role === 'system') return null;
            return {
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: String(m.content ?? ''),
            };
        })
        .filter(Boolean);
}

function serializeHistoryText(messages) {
    const lines = messages.map(m => {
        if (m.role === 'tool') return `### 工具结果 ${m.name || ''}\n${m.content}`;
        return `${m.role === 'assistant' ? '### 助手\n' : '### 用户\n'}${m.content}`;
    });
    return lines.join('\n\n') + '\n\n### 助手\n';
}

/**
 * 创建一个可注入 AgentLoop 的规划函数。
 * @param {Object} opts
 * @param {number} [opts.maxTokens=4096] 单次生成上限
 * @param {string} [opts.extraSystemPrompt] 追加系统提示词
 * @param {object} [opts.stContext] 酒馆宿主上下文注入配置（v0.12.0）：{enabled,recent,injectCharacter,injectWorldInfo,substituteMacros,getHost}
 * @returns {(messages: Array, tools: Array, signal?: AbortSignal) => Promise<{toolCalls?: Array, content?: string}>}
 */
export function createStPlanner({ maxTokens = 4096, extraSystemPrompt = '', stContext = null } = {}) {
    return async function plan(messages, tools = [], signal) {
        const generateRaw = await getGenerateRaw();
        if (!generateRaw) {
            throw new Error('当前酒馆版本未暴露 generateRaw，无法使用真实规划；请确认酒馆版本，或在设置里关闭真实生成、使用 Demo 模式。');
        }

        // v0.12.0：把当前酒馆角色卡 / 激活世界书 / 最近聊天 / 宏注入系统提示（只读，失败降级为空）。
        let stContextAddition = '';
        if (stContext && stContext.enabled !== false) {
            try {
                const host = typeof stContext.getHost === 'function' ? stContext.getHost() : null;
                const injection = await buildStInjection(host, stContext);
                stContextAddition = injection.systemPromptAddition || '';
            } catch {
                stContextAddition = '';
            }
        }

        const systemPrompt = [buildToolSystemPrompt(tools), stContextAddition, extraSystemPrompt].filter(Boolean).join('\n\n');
        const prompt = serializeMessages(messages);
        const responseLength = Math.max(256, Number(maxTokens) || 4096);

        let reply;
        try {
            // 优先按 chat 消息数组传，保留角色结构
            reply = await generateRaw({ prompt, systemPrompt, responseLength });
        } catch (firstError) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            try {
                // 兼容只吃字符串的旧版本
                reply = await generateRaw({
                    prompt: serializeHistoryText(messages),
                    systemPrompt,
                    responseLength,
                });
            } catch (secondError) {
                throw new Error(`酒馆当前 API 调用失败：${secondError?.message || firstError?.message || '未知错误'}。请检查「API 连接」页的模型与密钥。`);
            }
        }

        const text = typeof reply === 'string' ? reply : (reply?.content || '');
        const calls = parseToolCalls(text);
        if (calls.length > 0) {
            return {
                toolCalls: calls.map(c => ({ name: c.name, arguments: c.args || {} })),
            };
        }
        return { content: stripToolMarkup(text) };
    };
}

/**
 * 酒馆 generateRaw 适配器（ctx.llm 命名适配器 'st'）。
 * complete 入参由 AgentLoop 组装：{ messages, tools, signal, maxTokens }。
 *
 * 流式说明（v0.10.0）：ST 1.19 的 generateRaw/generateRawData 走 quiet 非流式请求
 * （openai 用 sendOpenAIRequest('quiet')、其余 fetch().json()），签名不暴露 onStream，
 * 因此这里在拿到完整响应后按小块平滑 yield，驱动 UI 打字机；工具调用响应（无 content）
 * 直接 return，不产生文本帧。若未来宿主给 generateRaw 增加 onStream，可在此无缝替换为真网络流。
 */
export function createStLlmAdapter({ maxTokens = 4096, extraSystemPrompt = '', streamChunkSize = 3, streamDelay = 12, stContext = null } = {}) {
    const plan = createStPlanner({ maxTokens, extraSystemPrompt, stContext });
    const chunkSize = Math.max(1, Number(streamChunkSize) || 3);
    const delay = Math.max(0, Number(streamDelay) || 0);
    return {
        name: 'st',
        async complete(request = {}) {
            return await plan(request.messages || [], request.tools || [], request.signal);
        },
        /**
         * 流式：先一次性取得最终响应，再把 content 按 chunkSize 字符切片 yield { delta, text }。
         * 工具调用响应（toolCalls 非空、content 为空）不切片，直接 return 最终响应。
         */
        async *completeStream(request = {}) {
            const response = await plan(request.messages || [], request.tools || [], request.signal);
            const content = String(response.content || '');
            if (content) {
                let accumulated = '';
                for (let i = 0; i < content.length; i += chunkSize) {
                    if (request.signal?.aborted) {
                        const err = new Error('Aborted');
                        err.name = 'AbortError';
                        err.code = 'ABORTED';
                        throw err;
                    }
                    const piece = content.slice(i, i + chunkSize);
                    accumulated += piece;
                    yield { delta: piece, text: accumulated };
                    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
            return response;
        },
    };
}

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
