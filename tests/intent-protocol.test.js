// tests/intent-protocol.test.js
// v0.39.0 意图先行协议：纯函数默认开启/可关；planner 预设与原生通道都注入 systemPrompt。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntentProtocolSection, INTENT_PROTOCOL_TEXT } from '../src/dsh/intent-protocol.js';
import { createStPlanner } from '../src/planner.js';

test('意图协议默认开启，包含意图分析/执行计划/工具约束；enabled=false 为空', () => {
    const s = buildIntentProtocolSection();
    assert.equal(s, INTENT_PROTOCOL_TEXT);
    assert.match(s, /意图分析/);
    assert.match(s, /执行计划/);
    assert.match(s, /工具/);
    assert.equal(buildIntentProtocolSection({ enabled: false }), '');
});

test('planner 原生通道把意图协议注入 systemPrompt；intentProtocol=false 时不注入', async () => {
    let captured = null;
    const generateRaw = async ({ systemPrompt }) => {
        captured = systemPrompt;
        return { content: 'OK' };
    };

    const planOn = createStPlanner({ generateRaw, usePreset: false, intentProtocol: true });
    await planOn([{ role: 'user', content: '帮我改一下 CSS' }], [], undefined);
    assert.ok(captured, 'generateRaw 应被调用');
    assert.match(captured, /意图分析/);
    assert.match(captured, /执行计划/);

    captured = null;
    const planOff = createStPlanner({ generateRaw, usePreset: false, intentProtocol: false });
    await planOff([{ role: 'user', content: 'hi' }], [], undefined);
    assert.ok(captured);
    assert.doesNotMatch(captured, /意图分析/);
});

test('planner 默认（不传 intentProtocol）也开启意图协议', async () => {
    let captured = null;
    const generateRaw = async ({ systemPrompt }) => { captured = systemPrompt; return { content: 'OK' }; };
    const plan = createStPlanner({ generateRaw, usePreset: false });
    await plan([{ role: 'user', content: '你好' }], [], undefined);
    assert.match(captured, /意图分析/);
});
