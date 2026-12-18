// tests/dsh-tools.test.js — Tools 注册表与防护管线测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService, defineTool, TOOL_ERROR_CODES } from '../src/dsh/tools.js';

function setup() {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    return { ctx, tools };
}

test('defineTool 校验最小契约并补全默认值', () => {
    assert.throws(() => defineTool({}), /name/);
    assert.throws(() => defineTool({ name: 'x' }), /execute/);
    const tool = defineTool({ name: 'x', execute: async () => 1 });
    assert.equal(tool.risk, 'low');
    assert.equal(tool.timeoutMs, 30000);
    assert.equal(tool.projectSchema().name, 'x');
});

test('register/get/getAll 与注销函数', () => {
    const { tools } = setup();
    const off = tools.register({ name: 'echo', execute: async () => ({ ok: true }) });
    assert.ok(tools.get('echo'));
    assert.equal(tools.getAll().length, 1);
    off();
    assert.equal(tools.get('echo'), null);
});

test('execute 成功返回结果并发出 tools/result', async () => {
    const { ctx, tools } = setup();
    tools.register(defineTool({
        name: 'echo',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        execute: async args => ({ echo: args.text }),
    }));
    const results = [];
    ctx.on('tools/result', payload => results.push(payload));
    const out = await tools.execute([{ name: 'echo', arguments: { text: 'hi' } }]);
    assert.equal(out[0].ok, true);
    assert.deepEqual(out[0].result, { echo: 'hi' });
    assert.equal(results.length, 1);
    assert.equal(results[0].name, 'echo');
});

test('未知工具返回 UNKNOWN_TOOL', async () => {
    const { tools } = setup();
    const out = await tools.execute([{ name: 'nope', arguments: {} }]);
    assert.equal(out[0].ok, false);
    assert.equal(out[0].code, TOOL_ERROR_CODES.UNKNOWN_TOOL);
});

test('pre-execute waterfall 短路拒绝 → TOOL_DENIED', async () => {
    const { ctx, tools } = setup();
    tools.register({ name: 'echo', execute: async () => 1 });
    ctx.on('tools/pre-execute', (payload, next) => {
        if (payload.call.name === 'echo') return { deny: '策略拒绝' };
        return next();
    });
    const out = await tools.execute([{ name: 'echo', arguments: {} }]);
    assert.equal(out[0].code, TOOL_ERROR_CODES.TOOL_DENIED);
});

test('同步 guard 单调拒绝', async () => {
    const { tools } = setup();
    tools.register({ name: 'echo', execute: async () => 1 });
    tools.guard(() => 'guard 拒绝');
    const out = await tools.execute([{ name: 'echo', arguments: {} }]);
    assert.equal(out[0].code, TOOL_ERROR_CODES.TOOL_DENIED);
});

test('缺少必填参数 → INVALID_ARGS', async () => {
    const { tools } = setup();
    tools.register(defineTool({ name: 'echo', parameters: { required: ['text'] }, execute: async () => 1 }));
    const out = await tools.execute([{ name: 'echo', arguments: {} }]);
    assert.equal(out[0].code, TOOL_ERROR_CODES.INVALID_ARGS);
});

test('已中止信号 → ABORTED', async () => {
    const { tools } = setup();
    tools.register({ name: 'echo', execute: async () => { await new Promise(() => {}); } });
    const controller = new AbortController();
    controller.abort();
    const out = await tools.execute([{ name: 'echo', arguments: {} }], { signal: controller.signal });
    assert.equal(out[0].code, TOOL_ERROR_CODES.ABORTED);
});
