// src/ui/ai-generate-form.js
// v0.38.0 AI 补全面板表单 → st_ai_generate 工具参数的零依赖纯函数（Node 可测）。
// DOM 视图在 ./ai-generate.js；本文件不 import settings/markdown，便于单测。

export const AI_GEN_MAX_TOKENS_MIN = 1;
export const AI_GEN_MAX_TOKENS_MAX = 32768;

function cleanText(value, max) {
    const s = String(value ?? '').trim();
    if (!s) return '';
    return s.length > max ? s.slice(0, max) : s;
}

/** 宽松布尔：true/1/'true'/'1' → true；其余 false。 */
function asBool(value) {
    return value === true || value === 1 || value === 'true' || value === '1';
}

/** 隔离默认开：仅当显式 false/0/'false'/'0' 时关闭（undefined 视为开）。 */
function asIsolate(value) {
    return !(value === false || value === 0 || value === 'false' || value === '0');
}

/**
 * 把面板表单原始值归一为 st_ai_generate 工具参数。
 * @param {object} form { userInput, systemPrompt, guardPrompt, usePreset, stream,
 *                        isolateContext, returnReasoning, maxTokens }
 * @returns {object} 可直接传给工具 execute 的参数（user_input 原样 trim，缺省由工具层校验）
 */
export function buildAiGenerateArgsFromForm(form = {}) {
    const args = {
        user_input: cleanText(form.userInput, 8000),
        use_preset: asBool(form.usePreset),
        stream: asBool(form.stream),
        isolate_context: asIsolate(form.isolateContext),
        return_reasoning: asBool(form.returnReasoning),
    };

    const systemPrompt = cleanText(form.systemPrompt, 8000);
    if (systemPrompt) args.system_prompt = systemPrompt;
    const guardPrompt = cleanText(form.guardPrompt, 2000);
    if (guardPrompt) args.guard_prompt = guardPrompt;

    // max_tokens：空/0/非法 → 省略（不覆盖，沿用预设/模型上限）；合法整数 → 透传。
    const rawMax = form.maxTokens;
    if (rawMax !== '' && rawMax !== null && rawMax !== undefined) {
        const n = Number(rawMax);
        if (Number.isInteger(n) && n >= AI_GEN_MAX_TOKENS_MIN && n <= AI_GEN_MAX_TOKENS_MAX) {
            args.max_tokens = n;
        }
    }
    return args;
}

/**
 * 从工具结果挑出面板展示所需的可序列化摘要（成功/失败统一）。
 * @param {any} r st_ai_generate 工具返回
 * @returns {{ok:boolean, error?:string, message?:string, channel?:string, mode?:string,
 *           streamed?:boolean, presetName?:string, text?:string, reasoning?:string,
 *           warnings?:string[], truncated?:boolean}}
 */
export function summarizeAiGenerateResult(r) {
    if (!r || typeof r !== 'object') {
        return { ok: false, error: 'AI_GEN_NO_RESULT', message: '工具未返回结果。' };
    }
    const out = { ok: r.ok === true };
    if (r.ok) {
        out.text = typeof r.text === 'string' ? r.text : '';
        if (r.reasoning) out.reasoning = String(r.reasoning);
        out.channel = r.channel;
        out.mode = r.mode;
        out.streamed = r.streamed === true;
        if (r.presetName) out.presetName = r.presetName;
        if (r.truncated) out.truncated = true;
        if (Array.isArray(r.warnings) && r.warnings.length) out.warnings = r.warnings.map(String);
    } else {
        out.error = r.error || 'AI_GEN_FAILED';
        out.message = r.message || r.error || '生成失败。';
        if (r.channel) out.channel = r.channel;
        if (r.mode) out.mode = r.mode;
        if (r.presetName) out.presetName = r.presetName;
    }
    return out;
}
