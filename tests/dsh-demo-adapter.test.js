// tests/dsh-demo-adapter.test.js — 离线 Demo 适配器意图路由与多步闭环
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountDsh } from '../src/dsh/index.js';
import { createDemoLlmAdapter, pickDemoTool, extractMathExpression } from '../src/planner.js';

function setup() {
    const ctx = mountDsh(null, { echo: true, loop: { maxSteps: 8 } });
    ctx.llm.registerAdapter('demo', createDemoLlmAdapter());
    return ctx;
}

test('extractMathExpression 抽取算式', () => {
    assert.equal(extractMathExpression('帮我计算 12*(3+4) 等于多少'), '12*(3+4)');
    assert.equal(extractMathExpression('算一下 6*7'), '6*7');
    assert.equal(extractMathExpression('1+1'), '1+1');
    assert.equal(extractMathExpression('你好'), '');
});

test('pickDemoTool 按意图路由', () => {
    const tools = [{ name: 'echo' }, { name: 'calculator' }, { name: 'datetime' }, { name: 'todo_write' }];
    assert.equal(pickDemoTool('现在几点了', tools), 'datetime');
    assert.equal(pickDemoTool('今天日期', tools), 'datetime');
    assert.equal(pickDemoTool('计算 2+2', tools), 'calculator');
    assert.equal(pickDemoTool('12*3 等于多少', tools), 'calculator');
    assert.equal(pickDemoTool('帮我列个任务清单', tools), 'todo_write');
    assert.equal(pickDemoTool('规划一下步骤', tools), 'todo_write');
    assert.equal(pickDemoTool('自检', tools), 'echo');
});

test('demo 跑 calculator 多步闭环并产出工具结果', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('帮我计算 6*7');
    assert.equal(result.ok, true);
    const calls = result.session.events.filter(e => e.type === 'tool/call');
    assert.equal(calls[0].data.name, 'calculator');
    const toolResult = result.session.events.find(e => e.type === 'tool/result');
    assert.equal(toolResult.data.isError, false);
    assert.match(toolResult.data.content, /42/);
    assert.match(result.final, /calculator/);
});

test('demo 跑 datetime 闭环', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('现在几点');
    assert.equal(result.ok, true);
    assert.equal(result.session.events.find(e => e.type === 'tool/call').data.name, 'datetime');
});

test('demo 跑 todo_write：两次写入后最终回复，清单全部完成', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('帮我做个任务清单');
    assert.equal(result.ok, true);
    const todoWrites = result.session.events.filter(e => e.type === 'todo/write');
    assert.equal(todoWrites.length, 2); // 初始快照 + 全部完成快照
    const last = todoWrites.at(-1).data.todos;
    assert.ok(last.every(t => t.status === 'completed'));
    assert.match(result.final, /todo_write/);
});

test('demo 兜底 echo 保持自检闭环', async () => {
    const ctx = setup();
    const agent = await ctx.agents.create({ agentOptions: { provider: 'demo' } });
    const result = await agent.run('自检');
    assert.equal(result.ok, true);
    assert.match(result.final, /echo/);
    assert.match(result.session.events.find(e => e.type === 'tool/result').data.content, /自检/);
});
