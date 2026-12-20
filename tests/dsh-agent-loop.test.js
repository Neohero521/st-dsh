// tests/dsh-agent-loop.test.js — AgentLoop turn/step 状态机集成测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountDsh } from '../src/dsh/index.js';
import { createDemoLlmAdapter } from './helpers/fake-llm.js';
import { AGENT_EVENTS } from '../src/dsh/events.js';

function setup() {
    const ctx = mountDsh(null, { echo: true, loop: { maxSteps: 5 } });
    ctx.llm.registerAdapter('demo', createDemoLlmAdapter());
    return ctx;
}

test('完整 turn：demo 先调 echo，第二步产出最终回复，日志闭合', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('自检');

    assert.equal(result.ok, true);
    assert.match(result.final, /echo/);
    const types = result.session.events.map(e => e.type);
    assert.ok(types.includes('turn/start'));
    assert.ok(types.includes('step/start'));
    assert.ok(types.includes('tool/call'));
    assert.ok(types.includes('tool/result'));
    assert.ok(types.includes('step/end'));
    assert.ok(types.includes('turn/end'));

    const toolResult = result.session.events.find(e => e.type === 'tool/result');
    assert.equal(toolResult.data.isError, false);
    // demo 适配器把最后一条用户消息作为 echo 输入（此处为「自检」）
    assert.match(String(toolResult.data.content), /自检/);
});

test('同一工具调用在 assistant/message、tool/call、tool/result 间共用同一 callId（UI 去重前提）', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    await agent.run('自检');
    const events = agent.session.events;
    const assistant = events.find(e => e.type === 'assistant/message' && Array.isArray(e.data.toolCalls) && e.data.toolCalls.length);
    const toolCall = events.find(e => e.type === 'tool/call');
    const toolResult = events.find(e => e.type === 'tool/result');
    assert.ok(assistant, '应有带 toolCalls 的 assistant/message');
    const assistantCallId = assistant.data.toolCalls[0].callId;
    assert.ok(assistantCallId, 'assistant/message 的 toolCall 应有 callId');
    assert.equal(toolCall.data.callId, assistantCallId, 'tool/call callId 应与 assistant/message 一致');
    assert.equal(toolResult.data.callId, assistantCallId, 'tool/result callId 应与 assistant/message 一致');
});

test('abort 后 turn 以 aborted 闭合', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    agent.abort();
    const result = await agent.run('x');
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    const end = result.session.events.find(e => e.type === 'turn/end');
    assert.equal(end.data.outcome, 'aborted');
});

test('agent/created 事件广播且 agents.list 可查', async () => {
    const ctx = setup();
    let created = null;
    ctx.on(AGENT_EVENTS.AGENT_CREATED, agent => { created = agent; });
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    assert.equal(created, agent);
    assert.equal(ctx.agents.list().length, 1);
});

test('pre-step waterfall 可改写消息', async () => {
    const ctx = setup();
    ctx.on('agent/pre-step', (payload, next) => next({ ...payload, messages: payload.messages.concat([{ role: 'user', content: '注入' }]) }));
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('x');
    assert.equal(result.ok, true);
});

test('turn 正常结束时调用 actionCards.cancelAll 清理挂起动作卡', async () => {
    const ctx = setup();
    assert.ok(ctx.actionCards, 'mountDsh 应挂载 actionCards 服务');
    const reasons = [];
    const orig = ctx.actionCards.cancelAll.bind(ctx.actionCards);
    ctx.actionCards.cancelAll = (reason) => { reasons.push(reason); return orig(reason); };
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    await agent.run('自检');
    assert.ok(reasons.includes('turn-ended'), '正常 turn 结束应结算挂起动作卡');
});

test('turn 中止时也调用 actionCards.cancelAll（避免动作卡悬挂到 5min 超时）', async () => {
    const ctx = setup();
    assert.ok(ctx.actionCards, 'mountDsh 应挂载 actionCards 服务');
    const reasons = [];
    const orig = ctx.actionCards.cancelAll.bind(ctx.actionCards);
    ctx.actionCards.cancelAll = (reason) => { reasons.push(reason); return orig(reason); };
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    agent.abort();
    await agent.run('x');
    assert.ok(reasons.includes('turn-ended'), '中止 turn 也应结算挂起动作卡');
});
