// tests/dsh-token-meter.test.js — token/上下文用量计量（估算 + usage 锚定 + 窗口压力）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import {
    TokenMeterService,
    TOKEN_METER_EVENTS,
    DEFAULT_CONTEXT_WINDOW,
    estimateTextTokens,
    estimateContentTokens,
    estimateMessageTokens,
    estimateMessagesTokens,
    extractUsageFromResponse,
    normalizeContextWindow,
    computePressure,
} from '../src/dsh/token-meter.js';

function setup(config = {}) {
    const ctx = createContext();
    const meter = new TokenMeterService(ctx, config);
    return { ctx, meter };
}

// ---------- 纯函数估算 ----------

test('estimateTextTokens：空串 / 英文 / 中文 / 混合', () => {
    assert.equal(estimateTextTokens(''), 0);
    assert.equal(estimateTextTokens('hello'), 2); // ceil(5/4)
    assert.equal(estimateTextTokens('你好'), 2); // 每 CJK 字 1 token
    assert.equal(estimateTextTokens('你好ab'), 3); // 2 + ceil(2/4)
    assert.equal(estimateTextTokens(null), 0);
});

test('estimateContentTokens：字符串 / 图片块 / 工具结果 / 未知对象', () => {
    assert.ok(estimateContentTokens('abcdefgh') >= 2);
    // 图片块按固定启发计入（默认 1200 + 结构开销）
    const img = estimateContentTokens([{ type: 'image_url', image_url: { url: 'x' } }]);
    assert.ok(img >= 1200, `图片应计入固定视觉 token，实际 ${img}`);
    // 工具结果（嵌套 content）计入
    const tool = estimateContentTokens([{ type: 'tool_result', content: 'x'.repeat(400) }]);
    assert.ok(tool > 100);
    // 未知对象保守 JSON 计价
    assert.ok(estimateContentTokens({ a: 1 }) > 0);
});

test('estimateMessageTokens：role framing 与 tool_calls 计入', () => {
    const base = estimateMessageTokens({ role: 'user', content: 'hi' });
    assert.ok(base >= 4); // role overhead
    const withCalls = estimateMessageTokens({
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'st_x', arguments: JSON.stringify({ a: 1 }) } }],
    });
    assert.ok(withCalls > base);
});

test('estimateMessagesTokens：求和且空数组为 0', () => {
    assert.equal(estimateMessagesTokens([]), 0);
    const msgs = [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: 'hello world' },
    ];
    assert.equal(estimateMessagesTokens(msgs),
        estimateMessageTokens(msgs[0]) + estimateMessageTokens(msgs[1]));
});

// ---------- usage 提取 ----------

test('extractUsageFromResponse：兼容多种形态，无法识别返回 null', () => {
    assert.deepEqual(
        extractUsageFromResponse({ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }),
        { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    );
    const inputOutput = extractUsageFromResponse({ usage: { input_tokens: 50, output_tokens: 10 } });
    assert.equal(inputOutput.promptTokens, 50);
    assert.equal(inputOutput.completionTokens, 10);
    assert.equal(inputOutput.totalTokens, 60); // 缺失 total 时求和
    assert.deepEqual(extractUsageFromResponse({ prompt_tokens: 7 }), { promptTokens: 7, completionTokens: null, totalTokens: 7 });
    assert.equal(extractUsageFromResponse({ data: { usage: { prompt_tokens: 3 } } }).promptTokens, 3);
    assert.equal(extractUsageFromResponse({ content: 'no usage' }), null);
    assert.equal(extractUsageFromResponse(null), null);
});

test('normalizeContextWindow：正整数归一，非法返回 null', () => {
    assert.equal(normalizeContextWindow('128000'), 128000);
    assert.equal(normalizeContextWindow(32768.9), 32769);
    assert.equal(normalizeContextWindow(0), null);
    assert.equal(normalizeContextWindow(-1), null);
    assert.equal(normalizeContextWindow('abc'), null);
});

// ---------- 压力快照纯函数 ----------

test('computePressure：空会话默认窗口、估算来源、不报错', () => {
    const p = computePressure({ estimatedTokens: 0 });
    assert.equal(p.usedTokens, 0);
    assert.equal(p.source, 'estimate');
    assert.equal(p.contextWindow, DEFAULT_CONTEXT_WINDOW);
    assert.equal(p.windowEstimated, true);
    assert.equal(p.ratio, 0);
    assert.equal(p.level, 'ok');
    assert.equal(p.shouldCompact, false);
    assert.equal(p.remaining, DEFAULT_CONTEXT_WINDOW);
});

test('computePressure：usage 锚定优先于估算', () => {
    const p = computePressure({ usagePromptTokens: 1000, estimatedTokens: 99999, contextWindow: 32768 });
    assert.equal(p.source, 'usage');
    assert.equal(p.usedTokens, 1000);
    assert.equal(p.windowEstimated, false);
});

test('computePressure：无 usage 时回退估算', () => {
    const p = computePressure({ estimatedTokens: 5000, contextWindow: 32768 });
    assert.equal(p.source, 'estimate');
    assert.equal(p.usedTokens, 5000);
});

test('computePressure：warn / critical 阈值与 remaining 下限', () => {
    const warn = computePressure({ usagePromptTokens: 8000, contextWindow: 10000 });
    assert.equal(warn.level, 'warn');
    assert.equal(warn.shouldCompact, true);
    assert.ok(Math.abs(warn.ratio - 0.8) < 1e-9);

    const critical = computePressure({ usagePromptTokens: 9500, contextWindow: 10000 });
    assert.equal(critical.level, 'critical');

    const over = computePressure({ usagePromptTokens: 12000, contextWindow: 10000 });
    assert.equal(over.remaining, 0); // 不出现负数
    assert.equal(over.level, 'critical');
});

// ---------- 服务集成 ----------

test('recordUsage：归一、内存、事件、写回 session.meta', () => {
    const { ctx, meter } = setup();
    const events = [];
    ctx.on(TOKEN_METER_EVENTS.UPDATED, (e) => events.push(e));
    const session = { meta: {} };
    const rec = meter.recordUsage('s1', { usage: { prompt_tokens: 1234, completion_tokens: 56 } }, { session, model: 'gemini' });
    assert.equal(rec.promptTokens, 1234);
    assert.equal(rec.totalTokens, 1290);
    assert.equal(meter.usageBySession.get('s1').promptTokens, 1234);
    assert.equal(session.meta.tokenUsage.promptTokens, 1234);
    assert.equal(events.length, 1);
    assert.equal(events[0].sessionId, 's1');
    // 无法识别的 usage 返回 null 且不写
    assert.equal(meter.recordUsage('s1', { content: 'x' }), null);
});

test('recordContextWindow 后 measure 使用记录窗口（非估算）', () => {
    const { meter } = setup();
    meter.recordContextWindow('s1', 128000, { source: 'st' });
    const p = meter.measure('s1', [{ role: 'user', content: 'hi' }]);
    assert.equal(p.contextWindow, 128000);
    assert.equal(p.windowEstimated, false);
});

test('measure：空会话不报错且返回默认窗口压力', () => {
    const { meter } = setup();
    const p = meter.measure('empty', []);
    assert.equal(p.usedTokens, 0);
    assert.equal(p.contextWindow, DEFAULT_CONTEXT_WINDOW);
    assert.equal(p.source, 'estimate');
    assert.equal(p.sessionId, 'empty');
});

test('shouldCompact：小窗口 + 大估算触发压缩信号', () => {
    const { meter } = setup();
    const messages = [{ role: 'user', content: 'x'.repeat(40000) }]; // ~10k tokens
    const sig = meter.shouldCompact('s1', messages, { contextWindow: 10000 });
    assert.equal(sig.should, true);
    assert.ok(sig.level === 'warn' || sig.level === 'critical');
    assert.equal(sig.contextWindow, 10000);
});

test('measure：图片与工具结果经消息投影计入估算', () => {
    const { meter } = setup();
    const messages = [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:...' } }] },
        { role: 'tool', name: 'st_x', content: 'y'.repeat(2000) },
    ];
    const p = meter.measure('s1', messages, { contextWindow: 32768 });
    assert.ok(p.estimatedTokens >= 1200 + 500, `图片+工具结果应计入，实际 ${p.estimatedTokens}`);
    assert.equal(p.source, 'estimate');
});

test('configure：更新默认窗口与阈值', () => {
    const { meter } = setup();
    meter.configure({ defaultContextWindow: 16384, warnRatio: 0.5, criticalRatio: 0.8 });
    assert.equal(meter.config.defaultContextWindow, 16384);
    assert.equal(meter.config.warnRatio, 0.5);
    const p = meter.measure('s', [], {});
    assert.equal(p.contextWindow, 16384);
});
