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
            throw new Error('当前酒馆版本未暴露 generateRaw，无法使用真实规划；请确认酒馆为 ST 1.19+ 且已在「API 连接」配置可用模型。');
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
