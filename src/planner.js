// src/planner.js
// 酒馆当前 API 真实规划器：通过 generateRaw 调用酒馆「API 连接」里配置的模型，
// 把 AgentLoop 的消息历史 + 工具表组织成系统提示词，再用 tool-protocol 解析工具调用。
// 不静态依赖 script.js：不同 SillyTavern 版本目录布局有差异，运行时动态 import 并逐个候选路径尝试
// （写法对齐 st-agent 的 getGenerateRaw）。

import { parseToolCalls, stripToolMarkup, buildToolSystemPrompt } from './tool-protocol.js';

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
 * @returns {(messages: Array, tools: Array, signal?: AbortSignal) => Promise<{toolCalls?: Array, content?: string}>}
 */
export function createStPlanner({ maxTokens = 4096, extraSystemPrompt = '' } = {}) {
    return async function plan(messages, tools = [], signal) {
        const generateRaw = await getGenerateRaw();
        if (!generateRaw) {
            throw new Error('当前酒馆版本未暴露 generateRaw，无法使用真实规划；请确认酒馆版本，或在设置里关闭真实生成、使用 Demo 模式。');
        }

        const systemPrompt = [buildToolSystemPrompt(tools), extraSystemPrompt].filter(Boolean).join('\n\n');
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
 */
export function createStLlmAdapter({ maxTokens = 4096, extraSystemPrompt = '' } = {}) {
    const plan = createStPlanner({ maxTokens, extraSystemPrompt });
    return {
        name: 'st',
        async complete(request = {}) {
            return await plan(request.messages || [], request.tools || [], request.signal);
        },
    };
}

/**
 * 离线 Demo 适配器（ctx.llm 命名适配器 'demo'）：
 * 第一步若存在 echo 工具则发起一次工具调用，第二步基于工具结果给出最终回复，
 * 用于在不配置模型的情况下验证完整 turn/step 闭环。
 */
export function createDemoLlmAdapter() {
    return {
        name: 'demo',
        async complete({ messages = [], tools = [] } = {}) {
            const hasEcho = tools.some(t => t.name === 'echo');
            const lastTool = [...messages].reverse().find(m => m.role === 'tool');
            if (!lastTool && hasEcho) {
                // 取最后一条用户消息作为 echo 输入；自检（无 user 消息）时回退固定文案。
                const lastUser = [...messages].reverse().find(m => m.role === 'user');
                const text = lastUser?.content ? String(lastUser.content).slice(0, 200) : 'st-dsh 内核自检';
                return {
                    toolCalls: [{ name: 'echo', arguments: { text } }],
                };
            }
            const echoText = lastTool ? String(lastTool.content || '') : '';
            return {
                content: `[st-dsh Demo 适配器] dsh 内核 turn/step 闭环正常。echo 工具返回：${echoText || '（无）'}。`,
            };
        },
    };
}
