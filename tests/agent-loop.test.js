import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginRegistry } from '../src/registry.js';
import { AgentLoop } from '../src/agent-loop.js';
import { registerEchoTool } from '../src/tools/echo.js';

function makeRegistry(withEcho = true) {
    const registry = new PluginRegistry();
    if (withEcho) registerEchoTool(registry);
    return registry;
}

test('demo 规划器：调用 echo 后产出最终回复', async () => {
    const registry = makeRegistry();
    const events = [];
    const loop = new AgentLoop({
        registry,
        maxSteps: 5,
        onEvent: event => events.push(event.type),
    });

    const result = await loop.run('hi');
    assert.equal(result.ok, true);
    assert.match(result.final, /自检/);
    assert.match(result.final, /st-dsh self-test/);
    assert.ok(events.includes('tool-call'));
    assert.ok(events.includes('tool-result'));
    assert.ok(events.includes('final'));
    assert.equal(result.steps.length, 1);
});

test('generate 规划器直接给出最终回复', async () => {
    const registry = makeRegistry(false);
    const loop = new AgentLoop({
        registry,
        generate: async () => ({ content: 'done' }),
    });

    const result = await loop.run('x');
    assert.equal(result.ok, true);
    assert.equal(result.final, 'done');
});

test('未知工具返回错误观察，循环继续直到步数上限', async () => {
    const registry = makeRegistry(false);
    const loop = new AgentLoop({
        registry,
        maxSteps: 3,
        generate: async () => ({ toolCalls: [{ name: 'missing', arguments: {} }] }),
    });

    const result = await loop.run('x');
    assert.equal(result.ok, false);
    assert.match(result.error, /最大步数 3/);
    assert.equal(result.steps.length, 3);
    assert.equal(result.steps[0].ok, false);
    assert.match(result.steps[0].error, /未知工具/);
});

test('AbortSignal 已中止时循环立即返回 aborted', async () => {
    const registry = makeRegistry();
    const controller = new AbortController();
    controller.abort();
    const loop = new AgentLoop({ registry, signal: controller.signal });

    const result = await loop.run('x');
    assert.equal(result.aborted, true);
    assert.equal(result.ok, false);
});

test('工具抛异常被捕获为观察结果，不中断循环', async () => {
    const registry = new PluginRegistry();
    registry.registerTool({
        name: 'boom',
        execute: async () => { throw new Error('boom'); },
    });
    const loop = new AgentLoop({
        registry,
        maxSteps: 2,
        generate: async (messages) => {
            const hasTool = messages.some(m => m.role === 'tool');
            return hasTool ? { content: 'recovered' } : { toolCalls: [{ name: 'boom', arguments: {} }] };
        },
    });

    const result = await loop.run('x');
    assert.equal(result.ok, true);
    assert.equal(result.final, 'recovered');
    assert.equal(result.steps[0].ok, false);
    assert.match(result.steps[0].result.error, /boom/);
});
