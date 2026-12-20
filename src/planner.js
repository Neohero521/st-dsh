// src/planner.js
// 酒馆当前 API 真实规划器：
//  - usePreset=false（默认纯净）：通过 generateRaw 调用酒馆「API 连接」里配置的模型，
//    把 AgentLoop 的消息历史 + 工具表组织成系统提示词，再用 tool-protocol 解析工具调用。
//  - usePreset=true（v0.40.1 修正）：默认走 ST 原生完整预设通道 generateQuietPrompt（Generate('quiet')），
//    经当前预设 Prompt Manager 组装提示词模板 / 采样 / 角色 / 世界书，真正「使用当前预设」，不依赖酒馆助手；
//    agent 多轮历史与工具协议文本化为 quietPrompt；请求层非流式、不写入酒馆聊天。
//    （v0.40.0 曾误用 generateRaw：它绕过 Prompt Manager 仅继承 oai_settings 采样，勾选预设却不套模板，已修正。）
//  - usePreset=false：纯净 generateRaw 通道，仅插件 systemPrompt + 多轮消息，绕过预设模板。
//  - usePreset=true 且 useTavernHelper=true（v0.38.1 增强通道）：优先走酒馆助手 JS-Slash-Runner 的
//    generate(preset_name='in_use')，完整继承预设文风 / 破限 / 采样 / 提示词模板，工具协议作为 depth=0
//    inject 注入，agent 多轮历史进 overrides.chat_history；助手缺失时回退原生完整通道并带 warning；
//    助手存在但调用失败时不静默降级（避免「以为走了预设其实没有」），直接抛带排查建议的错误。
// 不静态依赖 script.js：不同 SillyTavern 版本目录布局有差异，运行时动态 import 并逐个候选路径尝试
// （写法对齐 st-agent 的 getGenerateRaw）。

import { parseToolCalls, stripToolMarkup, buildToolSystemPrompt } from './tool-protocol.js';
import { buildStInjection } from './dsh/st-context.js';
import { resolveTavernHelper, buildChatPresetConfig, describeUpstreamGenError, resolveChatChannel, readCurrentPresetName, serializeMessagesToQuietPrompt } from './dsh/st-ai-generate-read.js';
import { buildIntentProtocolSection } from './dsh/intent-protocol.js';
import { buildTitlePrompt } from './dsh/session-title.js';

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

let cachedGenerateQuietPrompt;

/**
 * 懒加载酒馆 generateQuietPrompt（ST 原生完整预设管线 Generate('quiet')）。
 * 与 getGenerateRaw 相同的宿主解析顺序；找不到时缓存 null。
 */
export async function getGenerateQuietPrompt() {
    if (cachedGenerateQuietPrompt !== undefined) return cachedGenerateQuietPrompt;

    const ctx = getHostContext();
    if (ctx && typeof ctx.generateQuietPrompt === 'function') {
        cachedGenerateQuietPrompt = ctx.generateQuietPrompt.bind(ctx);
        return cachedGenerateQuietPrompt;
    }

    const candidates = [
        '../../../../st-context.js',
        '../../../../script.js',
        '../../../../../script.js',
        '../../../script.js',
    ];
    for (const spec of candidates) {
        try {
            const mod = await import(spec);
            if (typeof mod.generateQuietPrompt === 'function') {
                cachedGenerateQuietPrompt = mod.generateQuietPrompt;
                return cachedGenerateQuietPrompt;
            }
        } catch {
            /* 尝试下一个候选路径 */
        }
    }
    cachedGenerateQuietPrompt = null;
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

/** 从酒馆助手/原生返回值取正文。 */
function extractReplyText(reply) {
    if (typeof reply === 'string') return reply;
    if (reply && typeof reply === 'object') {
        return String(reply.content ?? reply.text ?? reply.result ?? '');
    }
    return '';
}

/**
 * 创建一个可注入 AgentLoop 的规划函数。
 * @param {Object} opts
 * @param {number} [opts.maxTokens=4096] 单次生成上限
 * @param {string} [opts.extraSystemPrompt] 追加系统提示词
 * @param {object} [opts.stContext] 酒馆宿主上下文注入配置（v0.12.0）：{enabled,recent,injectCharacter,injectWorldInfo,substituteMacros,getHost}
 * @param {boolean} [opts.usePreset=false] v0.38.1：true=酒馆助手 generate 当前预设；false=ST generateRaw
 * @param {boolean} [opts.stream=false] v0.38.1：预设通道透传 should_stream（请求层流式）
 * @param {string} [opts.presetName='in_use'] 预设名，默认当前启用预设
 * @param {object} [opts.tavernHelper] 注入酒馆助手（单测）；缺省运行时探测 window.TavernHelper
 * @param {Function} [opts.generateRaw] 注入原生 generateRaw（单测）；缺省运行时懒加载
 * @returns {(messages: Array, tools: Array, signal?: AbortSignal) => Promise<{toolCalls?: Array, content?: string, meta?: object}>}
 */
export function createStPlanner({
    maxTokens = 4096,
    extraSystemPrompt = '',
    stContext = null,
    usePreset = false,
    useTavernHelper = false,
    stream = false,
    presetName = 'in_use',
    tavernHelper = null,
    generateRaw = null,
    generateQuietPrompt = null,
    intentProtocol = true,
} = {}) {
    return async function plan(messages, tools = [], signal) {
        const responseLength = Math.max(256, Number(maxTokens) || 4096);
        const toolSystemPrompt = buildToolSystemPrompt(tools);

        // v0.40.0 通道选择（三态，详见 resolveChatChannel）：
        //  - 仅当显式开启「酒馆助手增强通道」(useTavernHelper) 且助手可用时才探测 / 走酒馆助手；
        //  - usePreset=true 但未启用增强（或助手缺失）→ ST 原生预设通道 generateRaw（继承当前 oai_settings）；
        //  - usePreset=false → 纯净 generateRaw。
        let th = null;
        const helperWanted = usePreset === true && useTavernHelper === true;
        if (helperWanted) {
            th = tavernHelper || resolveTavernHelper({ tavernHelper: null }, globalThis);
        }
        const channel = resolveChatChannel({
            usePreset: usePreset === true,
            useTavernHelper: useTavernHelper === true,
            hasHelper: !!th,
        });
        const helperPreset = channel === 'tavern-helper';
        // v0.40.1：native-preset 走 generateQuietPrompt 完整预设管线，ST 自行组装角色/世界书/预设提示，
        // 同样跳过插件重复注入；仅 raw 纯净通道（generateRaw 绕过 PM）需要 v0.12.0 只读上下文补全。
        const useQuietPreset = channel === 'native-preset';

        // 酒馆助手 / 原生完整预设通道由 ST 预设管线全权接管角色 / 世界书 / 聊天，跳过 stContext 重复注入；
        // 仅 raw 纯净通道保留 v0.12.0 的只读上下文注入以补全角色 / 世界书。
        let stContextAddition = '';
        if (!helperPreset && !useQuietPreset && stContext && stContext.enabled !== false) {
            try {
                const host = typeof stContext.getHost === 'function' ? stContext.getHost() : null;
                const injection = await buildStInjection(host, stContext);
                stContextAddition = injection.systemPromptAddition || '';
            } catch {
                stContextAddition = '';
            }
        }

        const intentSection = buildIntentProtocolSection({ enabled: intentProtocol !== false });
        const systemPrompt = [intentSection, toolSystemPrompt, stContextAddition, extraSystemPrompt]
            .filter(Boolean)
            .join('\n\n');

        // ---------- 预设通道：酒馆助手 generate(preset_name='in_use') ----------
        if (helperPreset) {
            const cfg = buildChatPresetConfig({
                messages,
                systemPrompt,
                maxTokens: responseLength,
                stream: stream === true,
                presetName,
            });

            let reply;
            try {
                reply = await th.generate(cfg);
            } catch (err) {
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                // 不静默降级到 generateRaw：否则用户会误以为走了预设。错误带上游排查建议。
                const wrapped = new Error(`预设通道（酒馆助手 generate）调用失败：${describeUpstreamGenError(err)}`);
                wrapped.code = 'ST_PRESET_GEN_FAILED';
                wrapped.cause = err;
                throw wrapped;
            }
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

            const text = extractReplyText(reply);
            const calls = parseToolCalls(text);
            const meta = {
                channel: 'tavern-helper-preset',
                mode: 'preset',
                streamed: stream === true,
                presetName: presetName || 'in_use',
            };
            if (calls.length > 0) {
                return {
                    toolCalls: calls.map(c => ({ name: c.name, arguments: c.args || {} })),
                    meta,
                };
            }
            return { content: stripToolMarkup(text), meta };
        }

        // ---------- 原生完整预设通道：generateQuietPrompt（Generate('quiet')，v0.40.1） ----------
        // usePreset=true 且未启用酒馆助手增强时走此通道：真正应用当前预设的 Prompt Manager
        // （提示词模板 / 采样 / 角色 / 世界书 / 扩展提示）。generateRaw 绕过 PM，仅继承 oai_settings 采样，
        // 不能作为「读取当前预设」的实现，故 v0.40.1 起 native-preset 改走 generateQuietPrompt。
        const warnings = [];
        if (helperWanted && !th) {
            warnings.push('TAVERN_HELPER_UNAVAILABLE：已开启「酒馆助手增强通道」但未检测到 JS-Slash-Runner，已改用 ST 原生完整预设通道（generateQuietPrompt）；安装并启用酒馆助手后可获得真流式与结构化隔离。');
        }

        // best-effort 读取当前预设名 / 模型，写入 meta 便于 UI / 日志核对「确实走了当前预设」。
        let nativePresetName = '';
        let nativeModel = '';
        if (channel === 'native-preset') {
            try {
                const host = getHostContext();
                nativePresetName = readCurrentPresetName(host, null) || '';
                let model = null;
                if (host && typeof host.getChatCompletionModel === 'function') {
                    model = host.getChatCompletionModel();
                } else if (host) {
                    model = host.model ?? host.currentModel ?? null;
                }
                if (model && typeof model === 'object') model = model.name || model.id || model.model || '';
                nativeModel = String(model || '');
            } catch { /* 预设名 / 模型读取失败不影响生成 */ }
        }

        if (channel === 'native-preset') {
            const quietFn = generateQuietPrompt || await getGenerateQuietPrompt();
            if (!quietFn) {
                throw new Error('当前酒馆未暴露 generateQuietPrompt（需 SillyTavern 1.12+ 且在酒馆页面内运行），无法使用原生完整预设通道；可关闭「读取当前预设」改用纯净通道，或启用酒馆助手增强。');
            }

            // agent 多轮 + 工具协议文本化为单个 quietPrompt（ST quiet 管线只接受字符串）。
            const quietPrompt = serializeMessagesToQuietPrompt(messages, systemPrompt);

            let quietReply;
            try {
                quietReply = await quietFn({
                    quietPrompt,
                    skipWIAN: false,
                    responseLength,
                    removeReasoning: true,
                });
            } catch (err) {
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                // 不静默降级到 generateRaw：否则用户会误以为走了预设。
                const wrapped = new Error(`预设通道（ST 原生 generateQuietPrompt 完整预设管线）调用失败：${describeUpstreamGenError(err)}`);
                wrapped.code = 'ST_NATIVE_PRESET_GEN_FAILED';
                wrapped.cause = err;
                throw wrapped;
            }
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

            const quietText = extractReplyText(quietReply);
            const quietCalls = parseToolCalls(quietText);
            const quietMeta = {
                channel: 'st-native-quiet-preset',
                mode: 'quiet-preset',
                streamed: false,
                presetName: nativePresetName,
                model: nativeModel,
                warnings,
            };
            if (quietCalls.length > 0) {
                return {
                    toolCalls: quietCalls.map(c => ({ name: c.name, arguments: c.args || {} })),
                    meta: quietMeta,
                };
            }
            return { content: stripToolMarkup(quietText), meta: quietMeta };
        }

        // ---------- 纯净通道：generateRaw（usePreset=false，绕过预设模板） ----------
        const generateRawFn = generateRaw || await getGenerateRaw();
        if (!generateRawFn) {
            throw new Error('当前酒馆版本未暴露 generateRaw，无法使用真实规划；请确认酒馆为 ST 1.19+ 且已在「API 连接」配置可用模型。');
        }

        const prompt = serializeMessages(messages);

        let reply;
        try {
            // 优先按 chat 消息数组传，保留角色结构
            reply = await generateRawFn({ prompt, systemPrompt, responseLength });
        } catch (firstError) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            try {
                // 兼容只吃字符串的旧版本
                reply = await generateRawFn({
                    prompt: serializeHistoryText(messages),
                    systemPrompt,
                    responseLength,
                });
            } catch (secondError) {
                throw new Error(`酒馆当前 API 调用失败：${secondError?.message || firstError?.message || '未知错误'}。请检查「API 连接」页的模型与密钥。`);
            }
        }

        const text = extractReplyText(reply);
        const calls = parseToolCalls(text);
        const meta = {
            channel: 'st-native-raw',
            mode: 'raw',
            streamed: false,
            presetName: '',
            warnings,
        };
        if (calls.length > 0) {
            return {
                toolCalls: calls.map(c => ({ name: c.name, arguments: c.args || {} })),
                meta,
            };
        }
        return { content: stripToolMarkup(text), meta };
    };
}

/**
 * 酒馆 generateRaw 适配器（ctx.llm 命名适配器 'st'）。
 * complete 入参由 AgentLoop 组装：{ messages, tools, signal, maxTokens }。
 *
 * 流式说明（v0.38.1 更新）：
 *  - stream=true 且预设通道：请求层 should_stream=true（酒馆助手底层真流式，函数仍 await 全文），
 *    completeStream 再按 chunkSize 平滑 yield 驱动 UI 打字机；
 *  - stream=false：请求层非流式（预设通道 should_stream=false；原生 generateRaw 恒 quiet 非流式），
 *    completeStream 一次性 yield 完整正文，UI 直接渲染，不做逐字动画；
 *  - 工具调用响应（无 content）直接 return，不产生文本帧。
 */
export function createStLlmAdapter({
    maxTokens = 4096,
    extraSystemPrompt = '',
    streamChunkSize = 3,
    streamDelay = 12,
    stContext = null,
    usePreset = false,
    useTavernHelper = false,
    stream = false,
    presetName = 'in_use',
    tavernHelper = null,
    generateRaw = null,
    generateQuietPrompt = null,
    intentProtocol = true,
} = {}) {
    const plan = createStPlanner({
        maxTokens,
        extraSystemPrompt,
        stContext,
        usePreset,
        useTavernHelper,
        stream,
        presetName,
        tavernHelper,
        generateRaw,
        generateQuietPrompt,
        intentProtocol,
    });
    const chunkSize = Math.max(1, Number(streamChunkSize) || 3);
    const delay = Math.max(0, Number(streamDelay) || 0);
    return {
        name: 'st',
        async complete(request = {}) {
            return await plan(request.messages || [], request.tools || [], request.signal);
        },
        /**
         * 流式：先一次性取得最终响应，再按 stream 开关决定切片或一次性吐出。
         * 工具调用响应（toolCalls 非空、content 为空）不切片，直接 return 最终响应。
         */
        async *completeStream(request = {}) {
            const response = await plan(request.messages || [], request.tools || [], request.signal);
            const content = String(response.content || '');
            if (content) {
                if (stream === true) {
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
                } else {
                    // 非流式：一次性把完整正文交给 llm.stream 的 onChunk，UI 直接渲染。
                    yield { delta: content, text: content };
                }
            }
            return response;
        },
    };
}

/**
 * v0.42.0 会话自动标题生成器工厂。
 * 复用 createStPlanner 的三态通道（resolveChatChannel：tavern-helper / native-preset / raw），
 * 但以极简单轮 prompt、无工具、关闭意图协议与 stContext 注入、强制非流式、小 maxTokens 调用，
 * 避免标题生成污染主对话协议。返回的 generate({userText, signal}) 只回正文字符串。
 *
 * @param {object} [options]
 * @param {boolean} [options.usePreset=true] 读取当前预设（native-preset=generateQuietPrompt 完整管线）
 * @param {boolean} [options.useTavernHelper=false] 酒馆助手增强通道
 * @param {string} [options.presetName='in_use']
 * @param {number} [options.maxTokens=128]
 * @param {object} [options.tavernHelper] 注入酒馆助手（单测）
 * @param {Function} [options.generateRaw] 注入原生 generateRaw（单测）
 * @param {Function} [options.generateQuietPrompt] 注入原生 generateQuietPrompt（单测）
 * @returns {(opts:{userText?:string, signal?:AbortSignal}) => Promise<string>}
 */
export function createSessionTitleGenerator(options = {}) {
    const plan = createStPlanner({
        maxTokens: Number(options.maxTokens) || 128,
        usePreset: options.usePreset !== false,
        useTavernHelper: options.useTavernHelper === true,
        stream: false,
        intentProtocol: false,
        stContext: null,
        presetName: options.presetName || 'in_use',
        tavernHelper: options.tavernHelper || null,
        generateRaw: options.generateRaw || null,
        generateQuietPrompt: options.generateQuietPrompt || null,
    });
    return async function generateSessionTitle({ userText = '', signal } = {}) {
        const prompt = buildTitlePrompt(userText);
        const response = await plan([{ role: 'user', content: prompt }], [], signal);
        return String(response?.content || '');
    };
}
