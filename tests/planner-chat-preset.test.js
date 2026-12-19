// tests/planner-chat-preset.test.js
// v0.38.1 对话工作台主链路：预设通道（酒馆助手 generate in_use）+ 流式/非流式开关。
// 覆盖：buildChatPresetConfig 纯函数、上游错误引导、createStPlanner 通道选择/降级/不静默降级、
//       createStLlmAdapter.completeStream 的一次性 vs 切片 vs 工具调用不产帧。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildChatPresetConfig, describeUpstreamGenError } from '../src/dsh/st-ai-generate-read.js';
import { createStPlanner, createStLlmAdapter } from '../src/planner.js';

// 隔离全局酒馆助手，避免同进程其他测试污染通道探测。
delete globalThis.TavernHelper;

// ---------- buildChatPresetConfig ----------

test('buildChatPresetConfig：最后 user 作 user_input，其余进 chat_history，工具协议进 injects', () => {
    const messages = [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '嗨' },
        { role: 'user', content: '继续' },
    ];
    const cfg = buildChatPresetConfig({ messages, systemPrompt: 'TOOL-SYS', maxTokens: 1024, stream: true });

    assert.equal(cfg.user_input, '继续');
    assert.equal(cfg.preset_name, 'in_use');
    assert.equal(cfg.should_stream, true);
    assert.equal(cfg.should_silence, true);
    assert.equal(cfg.should_return_reasoning, false);
    assert.equal(cfg.custom_api.max_tokens, 1024);

    assert.equal(cfg.injects.length, 1);
    assert.equal(cfg.injects[0].content, 'TOOL-SYS');
    assert.equal(cfg.injects[0].position, 'in_chat');
    assert.equal(cfg.injects[0].depth, 0);

    const hist = cfg.overrides.chat_history.prompts;
    assert.deepEqual(hist.map(m => m.content), ['你好', '嗨']);
    assert.equal(hist.some(m => m.content === '继续'), false);

    // 保留预设完整能力：不覆盖角色/世界书/人设字段（让预设与 ST 当前值生效）。
    assert.equal(cfg.overrides.char_description, undefined);
    assert.equal(cfg.overrides.world_info_before, undefined);
    assert.equal(cfg.overrides.persona_description, undefined);
});

test('buildChatPresetConfig：tool 消息转 user 观察、system 丢弃、无 systemPrompt 时无 injects', () => {
    const messages = [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: '查天气' },
        { role: 'tool', name: 'weather', content: '晴' },
    ];
    const cfg = buildChatPresetConfig({ messages, stream: false });

    assert.equal(cfg.user_input, '查天气');
    const hist = cfg.overrides.chat_history.prompts;
    assert.equal(hist.length, 1); // tool 一条；system 丢弃，最后 user 排除
    assert.equal(hist[0].role, 'user');
    assert.match(hist[0].content, /\[工具结果 weather\]/);
    assert.equal(cfg.injects, undefined);
    assert.equal(cfg.should_stream, false);
    assert.equal(cfg.custom_api, undefined);
});

test('buildChatPresetConfig：显式 userInput 优先，presetName 可覆盖，非法 maxTokens 不写 custom_api', () => {
    const cfg = buildChatPresetConfig({
        messages: [{ role: 'user', content: '旧' }],
        userInput: '新输入',
        presetName: '我的预设',
        maxTokens: 0,
    });
    assert.equal(cfg.user_input, '新输入');
    assert.equal(cfg.preset_name, '我的预设');
    assert.equal(cfg.custom_api, undefined);
});

// ---------- describeUpstreamGenError ----------

test('describeUpstreamGenError：识别模型退役 / Gone / 401 / 网络并给中文建议', () => {
    assert.match(
        describeUpstreamGenError(new Error('HTTP 410 model_retired: gemini-3-flash-preview is no longer available')),
        /模型已被上游退役/,
    );
    assert.match(describeUpstreamGenError('Gone'), /Gone\/410/);
    assert.match(describeUpstreamGenError(new Error('401 Unauthorized')), /鉴权失败/);
    assert.match(describeUpstreamGenError('Failed to fetch'), /网络\/超时/);
    // 普通错误原样返回，不硬加建议。
    assert.equal(describeUpstreamGenError('普通错误'), '普通错误');
});

// ---------- createStPlanner 通道选择 ----------

test('createStPlanner usePreset=true：调用注入的 TavernHelper.generate，解析正文与 meta', async () => {
    let captured = null;
    const th = { generate: async (cfg) => { captured = cfg; return '预设回复'; } };
    const plan = createStPlanner({ usePreset: true, useTavernHelper: true, stream: true, maxTokens: 512, tavernHelper: th });

    const res = await plan([{ role: 'user', content: 'hi' }], [{ name: 'echo' }], undefined);

    assert.equal(res.content, '预设回复');
    assert.equal(res.meta.channel, 'tavern-helper-preset');
    assert.equal(res.meta.mode, 'preset');
    assert.equal(res.meta.streamed, true);
    assert.equal(captured.preset_name, 'in_use');
    assert.equal(captured.should_stream, true);
    assert.ok(captured.injects.some(i => String(i.content).includes('echo')));
});

test('createStPlanner usePreset=true：TH 返回对象时取 content', async () => {
    const th = { generate: async () => ({ content: '对象正文' }) };
    const plan = createStPlanner({ usePreset: true, useTavernHelper: true, tavernHelper: th });
    const res = await plan([{ role: 'user', content: 'hi' }], []);
    assert.equal(res.content, '对象正文');
});

test('createStPlanner usePreset=true 且 TH 抛 410：不静默降级，抛 ST_PRESET_GEN_FAILED 且带排查建议', async () => {
    let rawCalled = false;
    const th = { generate: async () => { throw new Error('HTTP 410 model_retired'); } };
    const plan = createStPlanner({
        usePreset: true,
        useTavernHelper: true,
        tavernHelper: th,
        generateRaw: async () => { rawCalled = true; return 'raw'; },
    });

    await assert.rejects(
        () => plan([{ role: 'user', content: 'hi' }], []),
        (e) => e.code === 'ST_PRESET_GEN_FAILED' && /模型已被上游退役/.test(e.message),
    );
    assert.equal(rawCalled, false);
});

test('createStPlanner usePreset=true 默认走 ST 原生完整预设通道 generateQuietPrompt（不依赖酒馆助手），meta=st-native-quiet-preset', async () => {
    let captured = null;
    let thCalled = false;
    let rawCalled = false;
    const th = { generate: async () => { thCalled = true; return 'x'; } };
    const quiet = async (req) => { captured = req; return '原生预设回复'; };
    const raw = async () => { rawCalled = true; return 'raw'; };
    const plan = createStPlanner({ usePreset: true, tavernHelper: th, generateQuietPrompt: quiet, generateRaw: raw });

    const res = await plan([{ role: 'user', content: 'hi' }], [{ name: 'echo' }]);
    assert.equal(res.content, '原生预设回复');
    assert.equal(res.meta.channel, 'st-native-quiet-preset');
    assert.equal(res.meta.mode, 'quiet-preset');
    assert.equal(res.meta.streamed, false);
    assert.equal(thCalled, false);
    assert.equal(rawCalled, false);
    assert.ok(captured, '应调用 generateQuietPrompt');
    assert.equal(typeof captured.quietPrompt, 'string');
    assert.ok(captured.quietPrompt.includes('hi'), 'quietPrompt 应包含本轮用户消息');
    assert.ok(captured.quietPrompt.includes('系统指令'), 'quietPrompt 应包含工具协议系统指令');
    assert.equal(captured.skipWIAN, false);
    assert.equal(captured.removeReasoning, true);
    assert.equal(res.meta.warnings.length, 0);
});

test('createStPlanner 显式开启酒馆助手增强但助手缺失：回退 ST 原生完整预设通道并带 TAVERN_HELPER_UNAVAILABLE', async () => {
    let quietCalled = false;
    const quiet = async () => { quietCalled = true; return '回退原生'; };
    const plan = createStPlanner({ usePreset: true, useTavernHelper: true, generateQuietPrompt: quiet });

    const res = await plan([{ role: 'user', content: 'hi' }], []);
    assert.equal(res.content, '回退原生');
    assert.equal(res.meta.channel, 'st-native-quiet-preset');
    assert.equal(quietCalled, true);
    assert.ok(res.meta.warnings.some(w => w.includes('TAVERN_HELPER_UNAVAILABLE')));
});

test('createStPlanner 原生完整预设通道 generateQuietPrompt 失败：抛 ST_NATIVE_PRESET_GEN_FAILED 且不降级 generateRaw', async () => {
    let rawCalled = false;
    const quiet = async () => { throw new Error('HTTP 500 reasoning_content missing'); };
    const raw = async () => { rawCalled = true; return 'raw'; };
    const plan = createStPlanner({ usePreset: true, generateQuietPrompt: quiet, generateRaw: raw });

    await assert.rejects(
        () => plan([{ role: 'user', content: 'hi' }], []),
        (e) => e.code === 'ST_NATIVE_PRESET_GEN_FAILED' && /reasoning_content/.test(e.message),
    );
    assert.equal(rawCalled, false);
});

test('createStPlanner usePreset=false：走 generateRaw，不调用 TH', async () => {
    let thCalled = false;
    const th = { generate: async () => { thCalled = true; return 'x'; } };
    let captured = null;
    const raw = async (req) => { captured = req; return '原生回复'; };
    const plan = createStPlanner({ usePreset: false, tavernHelper: th, generateRaw: raw });

    const res = await plan([{ role: 'user', content: 'hi' }], []);
    assert.equal(res.content, '原生回复');
    assert.equal(res.meta.channel, 'st-native-raw');
    assert.equal(thCalled, false);
    assert.equal(captured.responseLength, 4096);
});

// ---------- createStLlmAdapter.completeStream ----------

async function collect(gen) {
    const chunks = [];
    let final = null;
    while (true) {
        const next = await gen.next();
        if (next.done) { final = next.value; break; }
        chunks.push(next.value);
    }
    return { chunks, final };
}

test('completeStream stream=false：一次性 yield 完整正文（非流式 UI）', async () => {
    const adapter = createStLlmAdapter({
        stream: false,
        streamDelay: 0,
        generateRaw: async () => 'ABCDE',
    });
    const { chunks, final } = await collect(adapter.completeStream({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
    }));
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].delta, 'ABCDE');
    assert.equal(chunks[0].text, 'ABCDE');
    assert.equal(final.content, 'ABCDE');
});

test('completeStream stream=true：按 chunkSize 切片，累积等于全文', async () => {
    const adapter = createStLlmAdapter({
        stream: true,
        streamChunkSize: 2,
        streamDelay: 0,
        generateRaw: async () => 'ABCDE',
    });
    const { chunks, final } = await collect(adapter.completeStream({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
    }));
    assert.ok(chunks.length > 1);
    assert.equal(chunks.map(c => c.delta).join(''), 'ABCDE');
    assert.equal(chunks[chunks.length - 1].text, 'ABCDE');
    assert.equal(final.content, 'ABCDE');
});

test('completeStream 工具调用响应（无 content）不 yield 文本帧，直接返回 toolCalls', async () => {
    const dsml = '<tool_call name="echo">{"text":"hi"}</tool_call>';
    const adapter = createStLlmAdapter({
        stream: true,
        streamChunkSize: 2,
        streamDelay: 0,
        generateRaw: async () => dsml,
    });
    const { chunks, final } = await collect(adapter.completeStream({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'echo' }],
    }));
    assert.equal(chunks.length, 0);
    assert.ok(Array.isArray(final.toolCalls) && final.toolCalls.length === 1);
    assert.equal(final.toolCalls[0].name, 'echo');
});
