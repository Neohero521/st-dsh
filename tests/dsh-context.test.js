// tests/dsh-context.test.js — Cordis 风格容器语义测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';

test('service 注册并挂到 ctx.<key>，getService 可取回', () => {
    const ctx = createContext();
    const svc = { hello: () => 'world' };
    ctx.service('demo', svc);
    assert.equal(ctx.demo, svc);
    assert.equal(ctx.getService('demo'), svc);
});

test('emit 按注册顺序同步分发', () => {
    const ctx = createContext();
    const order = [];
    ctx.on('e', () => order.push(1));
    ctx.on('e', () => order.push(2));
    ctx.emit('e');
    assert.deepEqual(order, [1, 2]);
});

test('on 返回取消函数，off 后不再触发', () => {
    const ctx = createContext();
    let n = 0;
    const off = ctx.on('e', () => { n += 1; });
    ctx.emit('e');
    off();
    ctx.emit('e');
    assert.equal(n, 1);
});

test('serial 按顺序 await 并返回最后一个结果', async () => {
    const ctx = createContext();
    ctx.on('e', async () => 1);
    ctx.on('e', async () => 2);
    assert.equal(await ctx.serial('e'), 2);
});

test('waterfall 环绕中间件：next 委托传递，不调 next 即短路', async () => {
    const ctx = createContext();
    ctx.on('e', (p, next) => next({ ...p, a: 1 }));
    ctx.on('e', (p, next) => next({ ...p, b: 2 }));
    const out = await ctx.waterfall('e', { a: 0 }, async p => p);
    assert.deepEqual(out, { a: 1, b: 2 });

    const ctx2 = createContext();
    ctx2.on('e', () => ({ short: true }));
    const out2 = await ctx2.waterfall('e', {}, async () => ({ terminal: true }));
    assert.deepEqual(out2, { short: true });
});

test('bail 第一个非空返回值决定结果', async () => {
    const ctx = createContext();
    ctx.on('e', () => null);
    ctx.on('e', () => 'hit');
    ctx.on('e', () => 'later');
    assert.equal(await ctx.bail('e'), 'hit');
});

test('plugin 函数挂载，dispose 时逆序清理 effect 与插件', () => {
    const ctx = createContext();
    const cleaned = [];
    ctx.plugin(c => {
        c.effect(() => () => cleaned.push('effect'));
        return () => cleaned.push('plugin');
    });
    ctx.dispose();
    assert.deepEqual(cleaned, ['plugin', 'effect']);
});

test('plugin 对象支持 apply 与 dispose', () => {
    const ctx = createContext();
    let disposed = false;
    ctx.plugin({
        name: 'demo-plugin',
        apply(c) { c.service('demoSvc', { ok: true }); },
        dispose() { disposed = true; },
    });
    assert.equal(ctx.demoSvc.ok, true);
    ctx.dispose();
    assert.equal(disposed, true);
});
