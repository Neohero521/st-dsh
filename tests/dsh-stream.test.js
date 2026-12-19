// tests/dsh-stream.test.js — v0.6.0 流式生成：llm.stream 回退/generator、agent-loop 帧事件、abort
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountDsh } from '../src/dsh/index.js';
import { AGENT_EVENTS, STREAM_PHASE } from '../src/dsh/events.js';
import { createDemoLlmAdapter } from './helpers/fake-llm.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function setup() {
    const ctx = mountDsh(null, { echo: true, loop: { maxSteps: 8 } });
    return ctx;
}

test('llm.stream 回退：无 completeStream 时把 complete 结果分片回调并返回完整响应', async () => {
    const ctx = setup();
    ctx.llm.registerAdapter('demo', {
        name: 'demo',
        async complete() { return { content: 'abcdefghij', toolCalls: [] }; },
    });
    const chunks = [];
    const final = await ctx.llm.stream(
        { provider: 'demo' },
        { onChunk: c => chunks.push(c) },
    );
    assert.equal(final.content, 'abcdefghij');
    assert.ok(chunks.length >= 1, '应至少回调一个 chunk');
    assert.equal(chunks[chunks.length - 1].text, 'abcdefghij', '最后一个 chunk 的 text 为累积全文');
    assert.equal(chunks.reduce((n, c) => n + c.delta.length, 0), 'abcdefghij'.length, 'delta 拼接等于全文');
});

test('llm.stream 优先使用 completeStream async generator，最终 return 值作为响应', async () => {
    const ctx = setup();
    ctx.llm.registerAdapter('demo', {
        name: 'demo',
        async *completeStream() {
            yield { delta: '你' };
            yield { delta: '好' };
            return { content: '你好', toolCalls: [{ name: 'echo', arguments: {} }] };
        },
    });
    const chunks = [];
    const final = await ctx.llm.stream({ provider: 'demo' }, { onChunk: c => chunks.push(c) });
    assert.equal(final.content, '你好');
    assert.equal(final.toolCalls.length, 1);
    assert.deepEqual(chunks.map(c => c.delta), ['你', '好']);
    assert.equal(chunks[1].text, '你好');
});

test('llm.stream 无适配器抛 NO_ADAPTER', async () => {
    const ctx = setup();
    await assert.rejects(() => ctx.llm.stream({ provider: 'missing' }), /NO_ADAPTER/);
});

test('agent-loop 流式：demo turn 发出 start/chunk/end 帧且最终 assistant/message 持久落盘', async () => {
    const ctx = setup();
    ctx.llm.registerAdapter('demo', createDemoLlmAdapter({ streamDelay: 0 }));
    const frames = [];
    ctx.on(AGENT_EVENTS.AGENT_STREAM, p => frames.push(p));

    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('自检');
    assert.equal(result.ok, true);
    const phases = frames.map(f => f.phase);
    assert.ok(phases.includes(STREAM_PHASE.START), '应有 start 帧');
    assert.ok(phases.includes(STREAM_PHASE.CHUNK), '应有 chunk 帧');
    assert.ok(phases.includes(STREAM_PHASE.END), '应有 end 帧');
    // 每个有文本的 step：start 与 chunk 共享 attemptId，chunk 携带累积 text
    const chunk = frames.find(f => f.phase === STREAM_PHASE.CHUNK);
    assert.ok(chunk, '至少一个 chunk');
    assert.ok(typeof chunk.text === 'string' && chunk.text.length > 0, 'chunk.text 为累积文本');
    assert.ok(chunk.attemptId && chunk.step, 'chunk 带 attemptId/step');
    const start = frames.find(f => f.phase === STREAM_PHASE.START && f.attemptId === chunk.attemptId);
    assert.ok(start, '同 attemptId 的 start 帧应存在');

    const assistantMsgs = result.session.events.filter(e => e.type === 'assistant/message');
    assert.ok(assistantMsgs.length >= 1, '应持久化 assistant/message');
    const lastContent = assistantMsgs.at(-1).data.content || '';
    assert.ok(lastContent.includes('echo') || lastContent.length > 0, '最终助手消息非空');
});

test('agent-loop 流式：工具调用 step（无文本）不产生 chunk，但仍落 assistant/message 与工具卡', async () => {
    const ctx = setup();
    ctx.llm.registerAdapter('demo', createDemoLlmAdapter({ streamDelay: 0 }));
    const chunkSteps = [];
    ctx.on(AGENT_EVENTS.AGENT_STREAM, p => { if (p.phase === STREAM_PHASE.CHUNK) chunkSteps.push(p.step); });

    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('帮我计算 6*7');
    assert.equal(result.ok, true);
    // 第一步 calculator 是工具调用（content 空），不应有文本 chunk；第二步结果回复才有
    const toolCallSteps = result.session.events.filter(e => e.type === 'tool/call').map(e => e.data.name);
    assert.ok(toolCallSteps.includes('calculator'));
    assert.ok(chunkSteps.length >= 1, '工具结果后的最终回复 step 应有文本 chunk');
    const toolResult = result.session.events.find(e => e.type === 'tool/result');
    assert.match(toolResult.data.content, /42/);
});

test('agent-loop 流式中途 abort：generator 响应 signal 后 turn 以 aborted 闭合', async () => {
    const ctx = setup();
    ctx.llm.registerAdapter('demo', {
        name: 'demo',
        async *completeStream(request) {
            await new Promise((resolve, reject) => {
                request.signal.addEventListener('abort', () => {
                    const err = new Error('Aborted');
                    err.name = 'AbortError';
                    err.code = 'ABORTED';
                    reject(err);
                });
            });
            yield { delta: '不应到达' };
            return { content: 'x' };
        },
    });
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const runPromise = agent.run('x');
    await sleep(30);
    agent.abort();
    const result = await runPromise;
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    const end = result.session.events.find(e => e.type === 'turn/end');
    assert.equal(end.data.outcome, 'aborted');
});

test('demo completeStream：工具调用 step 不产文本帧；工具结果后的回复按片 yield 并 return 全文', async () => {
    const adapter = createDemoLlmAdapter({ streamDelay: 0 });

    // 第一步：echo 工具调用（无 content），generator 直接 return toolCalls
    const gen1 = adapter.completeStream({
        messages: [{ role: 'user', content: '自检' }],
        tools: [{ name: 'echo' }],
    });
    const deltas1 = [];
    let final1 = null;
    while (true) {
        const n = await gen1.next();
        if (n.done) { final1 = n.value; break; }
        deltas1.push(n.value.delta);
    }
    assert.ok(final1 && Array.isArray(final1.toolCalls));
    assert.equal(final1.toolCalls[0].name, 'echo');
    assert.equal(deltas1.length, 0);

    // 第二步：最后一条是 tool 观察消息，产出文本回复，应分片 yield
    const gen2 = adapter.completeStream({
        messages: [
            { role: 'user', content: '自检' },
            { role: 'assistant', content: '', tool_calls: [{ name: 'echo', arguments: { text: '自检' } }] },
            { role: 'tool', name: 'echo', tool_call_id: 'c1', content: '自检' },
        ],
        tools: [{ name: 'echo' }],
    });
    const deltas2 = [];
    let final2 = null;
    while (true) {
        const n = await gen2.next();
        if (n.done) { final2 = n.value; break; }
        deltas2.push(n.value.delta);
    }
    assert.ok(deltas2.length >= 2, '文本应被分成多片');
    assert.equal(deltas2.join(''), final2.content, '分片拼接等于最终 content');
    assert.match(final2.content, /echo/);
});
