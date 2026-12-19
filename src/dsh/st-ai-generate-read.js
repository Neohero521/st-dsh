// src/dsh/st-ai-generate-read.js
// v0.38.0 静默 AI 补全纯函数层：「是否调用当前预设」开关 + 「流式/非流式」开关。
//
// 设计对齐用户提供的酒馆助手（JS-Slash-Runner v4.13.1）脚本「预设读取开关」：
//   - use_preset=true ：走酒馆助手 generate(config)，当前启用预设（preset_name='in_use'）
//                      全权接管文风/破限/采样/提示词模板；默认用 overrides 抹掉角色卡/人设/
//                      世界书/聊天记录（isolate_context=true），实现「借预设能力但不扮演」。
//   - use_preset=false：走酒馆助手 generateRaw(config)，仅发显式 system_prompt + user_input，
//                      ordered_prompts 自定义、max_chat_history=0、清空 injects/overrides，彻底隔离预设。
//   - stream=true     ：透传 should_stream（酒馆助手底层真流式，函数仍 await 最终全文返回；
//                      工具框架一次性返回，流式过程可由面板订阅 STREAM_TOKEN 事件做打字机）。
// 宿主适配（window.TavernHelper / getContext().generateQuietPrompt|generateRaw）在 src/tools/st-host.js；
// 本文件不碰 window/fetch，Node 单测可直接跑。

export const AI_GEN_USER_INPUT_MAX = 8000;
export const AI_GEN_SYSTEM_PROMPT_MAX = 8000;
export const AI_GEN_GUARD_MAX = 2000;
export const AI_GEN_MAX_TOKENS_MIN = 1;
export const AI_GEN_MAX_TOKENS_MAX = 32768;
export const AI_GEN_MAX_CHAT_HISTORY_MAX = 1000;
export const AI_GEN_RESULT_TEXT_MAX = 12000;

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clampText(value, max) {
    const s = String(value ?? '');
    return s.length > max ? s.slice(0, max) : s;
}

/** 宽松布尔归一：true/'true'/1 → true；false/'false'/0 → false；其余用默认值。 */
export function normalizeBool(value, defaultValue = false) {
    if (value === true || value === 1 || value === 'true' || value === '1') return true;
    if (value === false || value === 0 || value === 'false' || value === '0') return false;
    return defaultValue;
}

/** max_chat_history：'all' 或非负整数（上限 1000）；非法/缺省返回 null（不设置）。 */
export function normalizeMaxChatHistory(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value === 'all') return 'all';
    const n = Number(value);
    if (Number.isInteger(n) && n >= 0 && n <= AI_GEN_MAX_CHAT_HISTORY_MAX) return n;
    return null;
}

/**
 * 归一 st_ai_generate 工具参数。
 * @returns {{ok:true,value:object}|{ok:false,error:string,message:string}}
 */
export function normalizeAiGenerateArgs(args = {}) {
    const userInput = String(args.user_input ?? args.userInput ?? '').trim();
    if (!userInput) {
        return { ok: false, error: 'AI_GEN_MISSING_INPUT', message: 'user_input 必填：要发送给模型的用户输入。' };
    }
    if (userInput.length > AI_GEN_USER_INPUT_MAX) {
        return { ok: false, error: 'AI_GEN_INPUT_TOO_LONG', message: `user_input 最长 ${AI_GEN_USER_INPUT_MAX} 字符。` };
    }

    const systemPrompt = clampText(args.system_prompt ?? args.systemPrompt ?? '', AI_GEN_SYSTEM_PROMPT_MAX);
    const guardPrompt = clampText(args.guard_prompt ?? args.guardPrompt ?? '', AI_GEN_GUARD_MAX);

    const usePreset = normalizeBool(args.use_preset ?? args.usePreset, false);
    const stream = normalizeBool(args.stream, false);
    // 预设模式默认隔离角色/世界书/聊天（对齐参考脚本）；raw 模式本就不用预设，该值仅作语义保留。
    const isolateContext = normalizeBool(args.isolate_context ?? args.isolateContext, true);
    const returnReasoning = normalizeBool(args.return_reasoning ?? args.returnReasoning, false);

    let maxTokens = null;
    if (args.max_tokens !== undefined && args.max_tokens !== null && args.max_tokens !== '') {
        const n = Number(args.max_tokens);
        if (!Number.isInteger(n) || n < AI_GEN_MAX_TOKENS_MIN || n > AI_GEN_MAX_TOKENS_MAX) {
            return {
                ok: false,
                error: 'AI_GEN_INVALID_MAX_TOKENS',
                message: `max_tokens 必须是 ${AI_GEN_MAX_TOKENS_MIN}-${AI_GEN_MAX_TOKENS_MAX} 的整数。`,
            };
        }
        maxTokens = n;
    }

    const maxChatHistory = normalizeMaxChatHistory(args.max_chat_history ?? args.maxChatHistory);

    return {
        ok: true,
        value: {
            userInput,
            systemPrompt,
            guardPrompt,
            usePreset,
            stream,
            isolateContext,
            returnReasoning,
            maxTokens,
            maxChatHistory,
        },
    };
}

/**
 * 探测酒馆助手（JS-Slash-Runner）高级通道。
 * 优先 host.tavernHelper（单测注入），其次 globalThis.TavernHelper（真机由扩展挂载）。
 * 必须同时具备 generate 与 generateRaw 才视为可用。
 */
export function resolveTavernHelper(host, globalRef = null) {
    if (isPlainObject(host) && host.tavernHelper
        && typeof host.tavernHelper.generate === 'function'
        && typeof host.tavernHelper.generateRaw === 'function') {
        return host.tavernHelper;
    }
    const g = globalRef || (typeof globalThis !== 'undefined' ? globalThis : null);
    if (g && isPlainObject(g.TavernHelper)
        && typeof g.TavernHelper.generate === 'function'
        && typeof g.TavernHelper.generateRaw === 'function') {
        return g.TavernHelper;
    }
    return null;
}

/** 读取当前启用预设名：优先酒馆助手 getLoadedPresetName，其次 getContext 字段/oai_settings。 */
export function readCurrentPresetName(host, tavernHelper) {
    try {
        if (tavernHelper && typeof tavernHelper.getLoadedPresetName === 'function') {
            const n = tavernHelper.getLoadedPresetName();
            if (n) return String(n);
        }
    } catch { /* 酒馆助手未就绪时降级 */ }
    try {
        if (isPlainObject(host)) {
            if (typeof host.preset_name === 'string' && host.preset_name) return host.preset_name;
            if (typeof host.presetName === 'string' && host.presetName) return host.presetName;
            const oai = host.chatCompletionSettings || host.oai_settings;
            if (isPlainObject(oai) && typeof oai.preset_settings_openai === 'string' && oai.preset_settings_openai) {
                return oai.preset_settings_openai;
            }
        }
    } catch { /* ignore */ }
    return '';
}

/**
 * 构造酒馆助手 generate（use_preset=true）config。
 * 预设全权接管；isolateContext=true 时用 overrides 清空角色/人设/世界书/聊天，
 * systemPrompt 作为 chat_history.prompts 里的显式 system 消息（对齐参考脚本），
 * guardPrompt 作为 depth=0 注入护栏。
 */
export function buildTavernHelperPresetConfig(v) {
    const cfg = {
        user_input: v.userInput,
        should_stream: v.stream === true,
        should_silence: true,
        should_return_reasoning: v.returnReasoning === true,
        preset_name: 'in_use',
    };
    if (v.maxTokens) {
        // 酒馆助手 custom_api 支持在当前 ST 源上覆盖 max_tokens（不传 apiurl/key/model 即沿用当前源）。
        cfg.custom_api = { max_tokens: v.maxTokens };
    }
    if (v.guardPrompt) {
        cfg.injects = [{
            role: 'system',
            content: v.guardPrompt,
            position: 'in_chat',
            depth: 0,
            should_scan: false,
        }];
    }
    if (v.isolateContext !== false) {
        const rolePrompts = v.systemPrompt ? [{ role: 'system', content: v.systemPrompt }] : [];
        cfg.overrides = {
            world_info_before: '',
            world_info_after: '',
            persona_description: '',
            char_description: '',
            char_personality: '',
            scenario: '',
            dialogue_examples: '',
            chat_history: { prompts: rolePrompts, with_depth_entries: false, author_note: '' },
        };
        // overrides.chat_history 已接管历史，不再传 max_chat_history（参考脚本同此处理）。
    } else if (v.maxChatHistory !== null) {
        cfg.max_chat_history = v.maxChatHistory;
    }
    return cfg;
}

/**
 * 构造酒馆助手 generateRaw（use_preset=false）config。
 * 仅显式 system_prompt + 'user_input' 占位，max_chat_history=0、injects=[]、overrides 全空。
 */
export function buildTavernHelperRawConfig(v) {
    const orderedPrompts = [];
    if (v.systemPrompt) orderedPrompts.push({ role: 'system', content: v.systemPrompt });
    orderedPrompts.push('user_input');

    const cfg = {
        user_input: v.userInput,
        should_stream: v.stream === true,
        should_silence: true,
        should_return_reasoning: v.returnReasoning === true,
        ordered_prompts: orderedPrompts,
        max_chat_history: 0,
        injects: [],
        overrides: {
            world_info_before: '',
            world_info_after: '',
            persona_description: '',
            char_description: '',
            char_personality: '',
            scenario: '',
            dialogue_examples: '',
            chat_history: { prompts: [], with_depth_entries: false, author_note: '' },
        },
    };
    if (v.maxTokens) cfg.custom_api = { max_tokens: v.maxTokens };
    return cfg;
}

/**
 * 原生 ST 降级通道（无酒馆助手时）：use_preset=true → generateQuietPrompt（完整预设管线，
 * 但 quiet 强制非流式、不支持 overrides 隔离，仅 skipWIAN 跳世界书）。
 */
export function buildNativePresetOptions(v) {
    const quietPrompt = [v.systemPrompt, v.userInput].filter((s) => s && s.trim()).join('\n\n');
    return {
        quietPrompt,
        skipWIAN: v.isolateContext !== false,
        responseLength: v.maxTokens ?? null,
    };
}

/** 原生 ST 降级通道：use_preset=false → generateRaw（裸补全，恒 quiet 非流式）。 */
export function buildNativeRawOptions(v) {
    return {
        prompt: v.userInput,
        systemPrompt: v.systemPrompt || '',
        responseLength: v.maxTokens ?? null,
    };
}

/**
 * 归一宿主返回值：string 直接取；对象取 content/text/result + reasoning/tool_calls。
 * @param {string|object|null} raw
 * @param {object} meta {channel,mode,streamed,presetName,warnings}
 */
export function normalizeAiGenerateResult(raw, meta = {}) {
    const {
        channel = '',
        mode = 'preset',
        streamed = false,
        presetName = '',
        warnings = [],
    } = meta;

    let text = '';
    let reasoning = '';
    let toolCalls = null;

    if (typeof raw === 'string') {
        text = raw;
    } else if (isPlainObject(raw)) {
        text = String(raw.content ?? raw.text ?? raw.result ?? '');
        if (typeof raw.reasoning === 'string') reasoning = raw.reasoning;
        if (Array.isArray(raw.tool_calls) && raw.tool_calls.length) toolCalls = raw.tool_calls;
    }

    text = text.trim();
    if (!text && !reasoning) {
        return {
            ok: false,
            error: 'AI_GEN_EMPTY_RESPONSE',
            message: '模型返回空正文；可能是破限未生效或最大回复长度被思考耗尽，可增大 max_tokens 或关闭 return_reasoning。',
            channel,
            mode,
            streamed,
            presetName: presetName || undefined,
            warnings: warnings.length ? warnings : undefined,
        };
    }

    const truncated = text.length > AI_GEN_RESULT_TEXT_MAX;
    const finalText = truncated ? text.slice(0, AI_GEN_RESULT_TEXT_MAX) : text;

    return {
        ok: true,
        text: finalText,
        truncated,
        reasoning: reasoning || undefined,
        toolCalls: toolCalls || undefined,
        channel,
        mode,
        streamed,
        presetName: presetName || undefined,
        warnings: warnings.length ? warnings : undefined,
    };
}
