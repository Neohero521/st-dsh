// tests/spill-read-tool.test.js — spill_read 低危只读工具 + tools.execute 端到端溢出回归（v0.59.0）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { mountDsh } from '../src/dsh/index.js';
import { defineTool } from '../src/dsh/tools.js';
import { registerSpillReadTool, SPILL_READ_NAME } from '../src/tools/spill-read.js';
import { MemorySpillStore } from '../src/dsh/spill-store.js';

function mountWithMemory() {
    const ctx = createContext();
    const root = mountDsh(ctx, { spill: { store: new MemorySpillStore() }, spillTool: true });
    return { ctx, root };
}

test('mountDsh：默认注册 spill_read 工具与 spillStore 服务', () => {
    const { root } = mountWithMemory();
    assert.ok(root.getService('spillStore'));
    const def = root.tools.get(SPILL_READ_NAME);
    assert.ok(def);
    assert.equal(def.risk, 'low');
    assert.ok(def.parameters.required.includes('locator'));
});

test('端到端：超长工具结果经 post-execute 溢出，spill_read 可按 locator 读回并截断', async () => {
    const { root } = mountWithMemory();
    root.tools.register(defineTool({
        name: 'echo_long',
        description: '测试用：返回超长字符串',
        risk: 'low',
        parameters: { type: 'object', properties: {} },
        async execute() { return 'A'.repeat(20000); },
    }));

    const results = await root.tools.execute(
        [{ name: 'echo_long', arguments: {} }],
        { session: { id: 's1' } },
    );
    assert.equal(results.length, 1);
    const out = results[0];
    assert.equal(out.ok, true);
    // 关键回归：post-execute 的替换必须写回 outcome（修复前这里仍是 20000 个 A）
    assert.ok(typeof out.result === 'string');
    assert.ok(out.result.includes('mem://s1/'));
    assert.ok(out.result.includes('spill_read'));
    assert.ok(out.spill && out.spill.locator);

    const m = /((?:idb|mem):\/\/[A-Za-z0-9_./-]+)/.exec(out.result);
    assert.ok(m, '替换文本中应能提取 locator');
    const locator = m[1];

    const readResults = await root.tools.execute(
        [{ name: SPILL_READ_NAME, arguments: { locator, max_chars: 100 } }],
        { session: { id: 's1' } },
    );
    const read = readResults[0].result;
    assert.equal(read.ok, true);
    assert.equal(read.locator, locator);
    assert.equal(read.truncated, true);
    assert.ok(read.content.includes('已按 max_chars=100 截断'));
    assert.ok(Array.from(read.content).length < 400);
});

test('spill_read：正常读回短文本', async () => {
    const { root } = mountWithMemory();
    const ref = await root.spillStore.saveText({ owner: { sessionId: 's1' }, content: 'hello spill' });
    const results = await root.tools.execute(
        [{ name: SPILL_READ_NAME, arguments: { locator: ref.locator } }],
        { session: { id: 's1' } },
    );
    const read = results[0].result;
    assert.equal(read.ok, true);
    assert.equal(read.content, 'hello spill');
    assert.equal(read.truncated, false);
});

test('spill_read：非法 locator 返回 SPILL_INVALID_LOCATOR（不抛异常）', async () => {
    const { root } = mountWithMemory();
    const results = await root.tools.execute(
        [{ name: SPILL_READ_NAME, arguments: { locator: 'not-a-locator' } }],
        { session: { id: 's1' } },
    );
    const read = results[0].result;
    assert.equal(read.ok, false);
    assert.equal(read.code, 'SPILL_INVALID_LOCATOR');
});

test('spill_read：max_chars 超过硬上限时钳制到 readMaxChars', async () => {
    const { root } = mountWithMemory();
    const ref = await root.spillStore.saveText({ owner: { sessionId: 's1' }, content: '字'.repeat(30000) });
    const results = await root.tools.execute(
        [{ name: SPILL_READ_NAME, arguments: { locator: ref.locator, max_chars: 999999 } }],
        { session: { id: 's1' } },
    );
    const read = results[0].result;
    assert.equal(read.ok, true);
    assert.equal(read.truncated, true);
    // 硬上限默认 20000 码点，加上截断提示也不应接近 30000
    assert.ok(Array.from(read.content).length < 21000);
});

test('spill_read：spillStore 服务缺失时返回 SPILL_UNAVAILABLE', async () => {
    let captured = null;
    const fakeCtx = {
        tools: { register: (def) => { captured = def; return () => {}; } },
        getService: () => null,
    };
    registerSpillReadTool(fakeCtx);
    assert.ok(captured);
    const r = await captured.execute({ locator: 'mem://s1/x' }, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, 'SPILL_UNAVAILABLE');
});

test('spill_read：注销 disposer 可安全调用', () => {
    const { root } = mountWithMemory();
    const def = root.tools.get(SPILL_READ_NAME);
    assert.ok(def);
    // 重复注册/注销不抛（registerSpillReadTool 返回统一 disposer，mountDsh 已持有）
    const dispose = registerSpillReadTool(root);
    assert.equal(typeof dispose, 'function');
    assert.doesNotThrow(() => dispose());
});
