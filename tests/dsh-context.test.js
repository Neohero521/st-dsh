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

test('waterfall 多监听器链：前序显式替换后，末位无参 next() 不得回退初始 payload', async () => {
    // 真机回归（v0.56 CDP W9a/W9c）：repeatGuard 先向 agent/pre-step 注入 messages，
    // 后注册的 GoalService 在无 session 时调无参 next()，旧实现会回退初始 payload 丢掉注入。
    const ctx = createContext();
    ctx.on('agent/pre-step', (p, next) => next({
        ...p,
        messages: [...(p.messages || []), { role: 'user', __stdshGuard: 'repeat-tool-reminder' }],
    }));
    ctx.on('agent/pre-step', (p, next) => next()); // 末位监听器不修改、无参透传
    const out = await ctx.waterfall('agent/pre-step', { messages: [{ role: 'system', content: 'sys' }] }, async p => p);
    assert.equal(out.messages.length, 2);
    assert.equal(out.messages[1].__stdshGuard, 'repeat-tool-reminder');

    // 显式替换在链中逐跳传递，中间无参 next() 不丢值
    const ctx2 = createContext();
    ctx2.on('e', (p, next) => next({ ...p, a: 1 }));
    ctx2.on('e', (p, next) => next());
    ctx2.on('e', (p, next) => next({ ...p, b: 2 }));
    const out2 = await ctx2.waterfall('e', { a: 0 }, async p => p);
    assert.deepEqual(out2, { a: 1, b: 2 });

    // 单监听器无参 next() 透传初始载荷
    const ctx3 = createContext();
    ctx3.on('e', (p, next) => next());
    const out3 = await ctx3.waterfall('e', { x: 1 }, async p => p);
    assert.deepEqual(out3, { x: 1 });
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
