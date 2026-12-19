// tests/ui-ai-generate.test.js
// v0.38.0 AI 补全面板表单纯函数：表单 → st_ai_generate args、工具结果 → 面板摘要。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildAiGenerateArgsFromForm,
    summarizeAiGenerateResult,
} from '../src/ui/ai-generate-form.js';

test('表单→args：默认非预设/非流式/隔离开，空可选字段省略', () => {
    const args = buildAiGenerateArgsFromForm({ userInput: '  写卡  ' });
    assert.equal(args.user_input, '写卡');
    assert.equal(args.use_preset, false);
    assert.equal(args.stream, false);
    assert.equal(args.isolate_context, true);
    assert.equal(args.return_reasoning, false);
    assert.equal(args.system_prompt, undefined);
    assert.equal(args.guard_prompt, undefined);
    assert.equal(args.max_tokens, undefined);
});

test('表单→args：布尔字符串/数字宽松解析，可选文本 trim', () => {
    const args = buildAiGenerateArgsFromForm({
        userInput: 'x',
        usePreset: 'true',
        stream: 1,
        isolateContext: 'false',
        returnReasoning: 'true',
        systemPrompt: '  sys  ',
        guardPrompt: ' g ',
        maxTokens: '1024',
    });
    assert.equal(args.use_preset, true);
    assert.equal(args.stream, true);
    assert.equal(args.isolate_context, false);
    assert.equal(args.return_reasoning, true);
    assert.equal(args.system_prompt, 'sys');
    assert.equal(args.guard_prompt, 'g');
    assert.equal(args.max_tokens, 1024);
});

test('表单→args：max_tokens 空/0/非法/越界省略，合法边界保留', () => {
    for (const bad of ['', 0, '0', 'abc', 32769, -1, 1.5]) {
        const a = buildAiGenerateArgsFromForm({ userInput: 'x', maxTokens: bad });
        assert.equal(a.max_tokens, undefined, `maxTokens=${String(bad)} 应省略`);
    }
    assert.equal(buildAiGenerateArgsFromForm({ userInput: 'x', maxTokens: 1 }).max_tokens, 1);
    assert.equal(buildAiGenerateArgsFromForm({ userInput: 'x', maxTokens: 32768 }).max_tokens, 32768);
});

test('表单→args：超长 system/guard 截断', () => {
    const a = buildAiGenerateArgsFromForm({
        userInput: 'x',
        systemPrompt: 's'.repeat(9000),
        guardPrompt: 'g'.repeat(2500),
    });
    assert.equal(a.system_prompt.length, 8000);
    assert.equal(a.guard_prompt.length, 2000);
});

test('summarize 成功结果挑字段并归一 warnings', () => {
    const s = summarizeAiGenerateResult({
        ok: true, text: '正文', reasoning: '思考', channel: 'tavern-helper', mode: 'preset',
        streamed: true, presetName: 'P', truncated: true, warnings: ['w1'],
    });
    assert.equal(s.ok, true);
    assert.equal(s.text, '正文');
    assert.equal(s.reasoning, '思考');
    assert.equal(s.channel, 'tavern-helper');
    assert.equal(s.mode, 'preset');
    assert.equal(s.streamed, true);
    assert.equal(s.presetName, 'P');
    assert.equal(s.truncated, true);
    assert.deepEqual(s.warnings, ['w1']);
});

test('summarize 失败结果带 error/message/meta，null 兜底', () => {
    const s = summarizeAiGenerateResult({
        ok: false, error: 'AI_GEN_ERROR', message: 'boom', channel: 'st-native', mode: 'raw',
    });
    assert.equal(s.ok, false);
    assert.equal(s.error, 'AI_GEN_ERROR');
    assert.equal(s.message, 'boom');
    assert.equal(s.channel, 'st-native');
    assert.equal(s.mode, 'raw');
    const n = summarizeAiGenerateResult(null);
    assert.equal(n.ok, false);
    assert.equal(n.error, 'AI_GEN_NO_RESULT');
});
