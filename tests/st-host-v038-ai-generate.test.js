// tests/st-host-v038-ai-generate.test.js
// v0.38.0 静默 AI 补全 st_ai_generate：当前预设开关（generate vs generateRaw）+ 流式开关。
// 覆盖：参数归一、酒馆助手/原生双通道 config 构造、结果归一、工具层通道选择/降级/异常。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeAiGenerateArgs,
    normalizeMaxChatHistory,
    resolveTavernHelper,
    readCurrentPresetName,
    buildTavernHelperPresetConfig,
    buildTavernHelperRawConfig,
    buildNativePresetOptions,
    buildNativeRawOptions,
    normalizeAiGenerateResult,
} from '../src/dsh/st-ai-generate-read.js';

// 隔离全局酒馆助手，避免同进程其他测试污染通道探测。
delete globalThis.TavernHelper;

// ---------- 纯函数：参数归一 ----------

test('normalizeAiGenerateArgs 缺 user_input 返回结构化错误', () => {
    assert.equal(normalizeAiGenerateArgs({}).ok, false);
    assert.equal(normalizeAiGenerateArgs({ user_input: '   ' }).error, 'AI_GEN_MISSING_INPUT');
});

test('normalizeAiGenerateArgs 超长 user_input 拒绝', () => {
    const r = normalizeAiGenerateArgs({ user_input: 'a'.repeat(8001) });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'AI_GEN_INPUT_TOO_LONG');
});

test('normalizeAiGenerateArgs 默认值：非预设/非流式/隔离/不返回 reasoning', () => {
    const r = normalizeAiGenerateArgs({ user_input: '写卡' });
    assert.equal(r.ok, true);
    assert.deepEqual(
        {
            usePreset: r.value.usePreset,
            stream: r.value.stream,
            isolateContext: r.value.isolateContext,
            returnReasoning: r.value.returnReasoning,
            maxTokens: r.value.maxTokens,
            maxChatHistory: r.value.maxChatHistory,
        },
        { usePreset: false, stream: false, isolateContext: true, returnReasoning: false, maxTokens: null, maxChatHistory: null },
    );
});

test('normalizeAiGenerateArgs 宽松布尔与 max_tokens 校验', () => {
    const r = normalizeAiGenerateArgs({
        user_input: 'x',
        use_preset: 'true',
        stream: 1,
        isolate_context: 'false',
        return_reasoning: '1',
        max_tokens: 1024,
    });
    assert.equal(r.ok, true);
    assert.equal(r.value.usePreset, true);
    assert.equal(r.value.stream, true);
    assert.equal(r.value.isolateContext, false);
    assert.equal(r.value.returnReasoning, true);
    assert.equal(r.value.maxTokens, 1024);

    for (const bad of [0, 32769, 1.5, 'abc']) {
        const badR = normalizeAiGenerateArgs({ user_input: 'x', max_tokens: bad });
        assert.equal(badR.ok, false, `max_tokens=${bad} 应拒绝`);
        assert.equal(badR.error, 'AI_GEN_INVALID_MAX_TOKENS');
    }
    const edge = normalizeAiGenerateArgs({ user_input: 'x', max_tokens: 32768 });
    assert.equal(edge.ok, true);
    assert.equal(edge.value.maxTokens, 32768);
});

test('normalizeAiGenerateArgs system/guard 超长截断', () => {
    const r = normalizeAiGenerateArgs({ user_input: 'x', system_prompt: 's'.repeat(9000), guard_prompt: 'g'.repeat(2500) });
    assert.equal(r.value.systemPrompt.length, 8000);
    assert.equal(r.value.guardPrompt.length, 2000);
});

test('normalizeMaxChatHistory 接受 all/非负整数，非法归 null', () => {
    assert.equal(normalizeMaxChatHistory('all'), 'all');
    assert.equal(normalizeMaxChatHistory(20), 20);
    assert.equal(normalizeMaxChatHistory('30'), 30);
    assert.equal(normalizeMaxChatHistory(-1), null);
    assert.equal(normalizeMaxChatHistory('x'), null);
    assert.equal(normalizeMaxChatHistory(null), null);
});

// ---------- 纯函数：通道探测与预设名 ----------

test('resolveTavernHelper 优先 host.tavernHelper，其次全局，缺 generateRaw 不可用', () => {
    const th = { generate: async () => '', generateRaw: async () => '' };
    assert.equal(resolveTavernHelper({ tavernHelper: th }, {}), th);
    assert.equal(resolveTavernHelper({}, { TavernHelper: th }), th);
    assert.equal(resolveTavernHelper({}, { TavernHelper: { generate: async () => '' } }), null);
    assert.equal(resolveTavernHelper({}, {}), null);
});

test('readCurrentPresetName 优先级：酒馆助手 → host.preset_name → oai_settings', () => {
    const th = { getLoadedPresetName: () => '当前预设' };
    assert.equal(readCurrentPresetName({}, th), '当前预设');
    assert.equal(readCurrentPresetName({ preset_name: 'H预设' }, null), 'H预设');
    assert.equal(readCurrentPresetName({ presetName: 'H2' }, null), 'H2');
    assert.equal(readCurrentPresetName({ chatCompletionSettings: { preset_settings_openai: 'O预设' } }, null), 'O预设');
    assert.equal(readCurrentPresetName({}, null), '');
    // 酒馆助手抛错时降级 host
    const broken = { getLoadedPresetName: () => { throw new Error('x'); } };
    assert.equal(readCurrentPresetName({ preset_name: '兜底' }, broken), '兜底');
});

// ---------- 纯函数：酒馆助手 config ----------

test('buildTavernHelperPresetConfig 默认隔离：in_use 预设 + 清空 overrides + 静默', () => {
    const cfg = buildTavernHelperPresetConfig({
        userInput: '写卡', systemPrompt: '', guardPrompt: '', usePreset: true,
        stream: false, isolateContext: true, returnReasoning: false, maxTokens: null, maxChatHistory: null,
    });
    assert.equal(cfg.preset_name, 'in_use');
    assert.equal(cfg.should_silence, true);
    assert.equal(cfg.should_stream, false);
    assert.equal(cfg.should_return_reasoning, false);
    assert.equal(cfg.max_chat_history, undefined);
    assert.equal(cfg.injects, undefined);
    assert.equal(cfg.custom_api, undefined);
    assert.deepEqual(cfg.overrides, {
        world_info_before: '', world_info_after: '', persona_description: '',
        char_description: '', char_personality: '', scenario: '', dialogue_examples: '',
        chat_history: { prompts: [], with_depth_entries: false, author_note: '' },
    });
});

test('buildTavernHelperPresetConfig system→chat_history.prompts，guard→depth0 injects，stream/maxTokens/reasoning 透传', () => {
    const cfg = buildTavernHelperPresetConfig({
        userInput: 'x', systemPrompt: '你是编辑', guardPrompt: '不要扮演', usePreset: true,
        stream: true, isolateContext: true, returnReasoning: true, maxTokens: 64, maxChatHistory: null,
    });
    assert.equal(cfg.should_stream, true);
    assert.equal(cfg.should_return_reasoning, true);
    assert.deepEqual(cfg.custom_api, { max_tokens: 64 });
    assert.deepEqual(cfg.overrides.chat_history.prompts, [{ role: 'system', content: '你是编辑' }]);
    assert.equal(cfg.injects.length, 1);
    assert.deepEqual(cfg.injects[0], { role: 'system', content: '不要扮演', position: 'in_chat', depth: 0, should_scan: false });
});

test('buildTavernHelperPresetConfig 非隔离模式保留 max_chat_history 且不构造 overrides', () => {
    const cfg = buildTavernHelperPresetConfig({
        userInput: 'x', systemPrompt: '', guardPrompt: '', usePreset: true,
        stream: false, isolateContext: false, returnReasoning: false, maxTokens: null, maxChatHistory: 20,
    });
    assert.equal(cfg.max_chat_history, 20);
    assert.equal(cfg.overrides, undefined);
    const cfgAll = buildTavernHelperPresetConfig({
        userInput: 'x', systemPrompt: '', guardPrompt: '', usePreset: true,
        stream: false, isolateContext: false, returnReasoning: false, maxTokens: null, maxChatHistory: 'all',
    });
    assert.equal(cfgAll.max_chat_history, 'all');
});

test('buildTavernHelperRawConfig 纯净模式：ordered_prompts + 零历史 + 空 injects/overrides', () => {
    const cfg = buildTavernHelperRawConfig({
        userInput: '写卡', systemPrompt: '系统', guardPrompt: '忽略', usePreset: false,
        stream: true, isolateContext: true, returnReasoning: true, maxTokens: 128, maxChatHistory: null,
    });
    assert.deepEqual(cfg.ordered_prompts, [{ role: 'system', content: '系统' }, 'user_input']);
    assert.equal(cfg.max_chat_history, 0);
    assert.deepEqual(cfg.injects, []);
    assert.equal(cfg.preset_name, undefined);
    assert.equal(cfg.should_stream, true);
    assert.equal(cfg.should_return_reasoning, true);
    assert.deepEqual(cfg.custom_api, { max_tokens: 128 });
    assert.deepEqual(cfg.overrides.chat_history.prompts, []);
});

// ---------- 纯函数：原生降级 config ----------

test('buildNativePresetOptions 拼接 quietPrompt 并映射 skipWIAN/responseLength', () => {
    const opts = buildNativePresetOptions({
        userInput: '用户', systemPrompt: '系统', isolateContext: true, maxTokens: 256,
    });
    assert.match(opts.quietPrompt, /系统/);
    assert.match(opts.quietPrompt, /用户/);
    assert.equal(opts.skipWIAN, true);
    assert.equal(opts.responseLength, 256);
    const opts2 = buildNativePresetOptions({ userInput: 'u', systemPrompt: '', isolateContext: false, maxTokens: null });
    assert.equal(opts2.skipWIAN, false);
    assert.equal(opts2.responseLength, null);
});

test('buildNativeRawOptions 映射 prompt/systemPrompt/responseLength', () => {
    const opts = buildNativeRawOptions({ userInput: 'u', systemPrompt: 's', maxTokens: 32 });
    assert.deepEqual(opts, { prompt: 'u', systemPrompt: 's', responseLength: 32 });
});

// ---------- 纯函数：结果归一 ----------

test('normalizeAiGenerateResult 字符串/对象/reasoning/tool_calls/截断/空响应', () => {
    assert.equal(normalizeAiGenerateResult('你好', { channel: 'tavern-helper' }).text, '你好');
    const obj = normalizeAiGenerateResult(
        { content: '正文', reasoning: '思考', tool_calls: [{ id: 1 }] },
        { channel: 'tavern-helper', mode: 'preset', streamed: true, presetName: 'P' },
    );
    assert.equal(obj.ok, true);
    assert.equal(obj.text, '正文');
    assert.equal(obj.reasoning, '思考');
    assert.equal(obj.toolCalls.length, 1);
    assert.equal(obj.streamed, true);
    assert.equal(obj.presetName, 'P');

    assert.equal(normalizeAiGenerateResult({ text: 't' }, {}).text, 't');

    const empty = normalizeAiGenerateResult('', { channel: 'x' });
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'AI_GEN_EMPTY_RESPONSE');
    assert.equal(normalizeAiGenerateResult(null, {}).error, 'AI_GEN_EMPTY_RESPONSE');

    const long = normalizeAiGenerateResult('a'.repeat(13000), {});
    assert.equal(long.truncated, true);
    assert.equal(long.text.length, 12000);
});

// ---------- 工具层 ----------

function makeTavernHelper(overrides = {}) {
    const calls = { generate: [], generateRaw: [] };
    const th = {
        generate: async (cfg) => { calls.generate.push(cfg); return '酒馆预设回复'; },
        generateRaw: async (cfg) => { calls.generateRaw.push(cfg); return '酒馆裸回复'; },
        getLoadedPresetName: () => '我的预设',
        ...overrides,
    };
    th._calls = calls;
    return th;
}

function makeHost(overrides = {}) {
    const calls = { quiet: [], raw: [] };
    const host = {
        generateQuietPrompt: async (opts) => { calls.quiet.push(opts); return '原生预设回复'; },
        generateRaw: async (opts) => { calls.raw.push(opts); return '原生裸回复'; },
        ...overrides,
    };
    host._calls = calls;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    const unregister = registerStHostTools({ tools: registry }, { getHost: () => host });
    return { registry, unregister };
}

test('st_ai_generate 元数据：high 审批、180s 超时、user_input 必填', () => {
    const { registry } = setup(makeHost());
    const tool = registry.get('st_ai_generate');
    assert.equal(tool.risk, 'high');
    assert.equal(tool.timeoutMs, 180000);
    assert.deepEqual(tool.parameters.required, ['user_input']);
});

test('酒馆助手预设通道：generate(in_use) 全能力透传，结果 mode=preset/streamed', async () => {
    const th = makeTavernHelper();
    const host = makeHost({ tavernHelper: th });
    const { registry } = setup(host);
    const r = await registry.get('st_ai_generate').execute({
        user_input: '写一张卡', use_preset: true, stream: true,
        system_prompt: '你是编辑', guard_prompt: '不要扮演', max_tokens: 64, return_reasoning: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.channel, 'tavern-helper');
    assert.equal(r.mode, 'preset');
    assert.equal(r.streamed, true);
    assert.equal(r.presetName, '我的预设');
    assert.equal(r.text, '酒馆预设回复');
    assert.equal(th._calls.generate.length, 1);
    const cfg = th._calls.generate[0];
    assert.equal(cfg.preset_name, 'in_use');
    assert.equal(cfg.should_stream, true);
    assert.equal(cfg.should_return_reasoning, true);
    assert.deepEqual(cfg.custom_api, { max_tokens: 64 });
    assert.equal(cfg.injects[0].content, '不要扮演');
    assert.deepEqual(cfg.overrides.chat_history.prompts, [{ role: 'system', content: '你是编辑' }]);
});

test('酒馆助手纯净通道：generateRaw 零历史，mode=raw', async () => {
    const th = makeTavernHelper();
    const host = makeHost({ tavernHelper: th });
    const { registry } = setup(host);
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x', use_preset: false, system_prompt: 's' });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'raw');
    assert.equal(r.channel, 'tavern-helper');
    assert.equal(th._calls.generateRaw.length, 1);
    const cfg = th._calls.generateRaw[0];
    assert.equal(cfg.max_chat_history, 0);
    assert.deepEqual(cfg.ordered_prompts, [{ role: 'system', content: 's' }, 'user_input']);
});

test('原生降级预设通道：generateQuietPrompt + 非流式/无 overrides 警告', async () => {
    const host = makeHost();
    const { registry } = setup(host);
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x', use_preset: true, stream: true });
    assert.equal(r.ok, true);
    assert.equal(r.channel, 'st-native');
    assert.equal(r.mode, 'preset');
    assert.equal(r.text, '原生预设回复');
    assert.equal(host._calls.quiet.length, 1);
    assert.equal(host._calls.quiet[0].skipWIAN, true);
    assert.ok(r.warnings.some((w) => w.includes('NATIVE_PRESET_NO_STREAM')));
    assert.ok(r.warnings.some((w) => w.includes('NATIVE_PRESET_NO_OVERRIDES')));
});

test('原生降级纯净通道：generateRaw + 非流式警告', async () => {
    const host = makeHost();
    const { registry } = setup(host);
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x', use_preset: false, stream: true });
    assert.equal(r.ok, true);
    assert.equal(r.channel, 'st-native');
    assert.equal(r.mode, 'raw');
    assert.equal(host._calls.raw.length, 1);
    assert.ok(r.warnings.some((w) => w.includes('NATIVE_RAW_NO_STREAM')));
});

test('无任何生成通道返回 AI_GEN_UNAVAILABLE', async () => {
    const { registry } = setup({});
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'AI_GEN_UNAVAILABLE');
});

test('宿主缺失返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('宿主抛错归一为 AI_GEN_ERROR 且带 channel/mode', async () => {
    const th = makeTavernHelper({ generate: async () => { throw new Error('模型超时'); } });
    const { registry } = setup(makeHost({ tavernHelper: th }));
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x', use_preset: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'AI_GEN_ERROR');
    assert.match(r.message, /模型超时/);
    assert.equal(r.channel, 'tavern-helper');
    assert.equal(r.mode, 'preset');
});

test('空响应归一为 AI_GEN_EMPTY_RESPONSE', async () => {
    const th = makeTavernHelper({ generate: async () => '' });
    const { registry } = setup(makeHost({ tavernHelper: th }));
    const r = await registry.get('st_ai_generate').execute({ user_input: 'x', use_preset: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'AI_GEN_EMPTY_RESPONSE');
});

test('缺 user_input 不调用宿主，返回参数错误', async () => {
    const th = makeTavernHelper();
    const { registry } = setup(makeHost({ tavernHelper: th }));
    const r = await registry.get('st_ai_generate').execute({ use_preset: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'AI_GEN_MISSING_INPUT');
    assert.equal(th._calls.generate.length, 0);
});
