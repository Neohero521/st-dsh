import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginRegistry } from '../src/registry.js';

test('registerTool 校验 execute 并支持查询/注销', () => {
    const registry = new PluginRegistry();
    assert.throws(() => registry.registerTool({ name: 'x' }), /execute/);
    assert.throws(() => registry.registerTool({ execute: () => {} }), /name/);

    registry.registerTool({ name: 'echo', execute: async args => args });
    assert.equal(registry.getTool('echo').name, 'echo');
    assert.equal(registry.listTools().length, 1);
    assert.equal(registry.unregisterTool('echo'), true);
    assert.equal(registry.getTool('echo'), null);
});

test('插件生命周期 start / stop 按序触发', async () => {
    const registry = new PluginRegistry();
    const order = [];
    registry.registerPlugin({
        name: 'p',
        apply() { order.push('apply'); },
        onReady() { order.push('ready'); },
        onDispose() { order.push('dispose'); },
    });
    assert.deepEqual(order, ['apply']);
    await registry.start();
    assert.deepEqual(order, ['apply', 'ready']);
    await registry.stop();
    assert.deepEqual(order, ['apply', 'ready', 'dispose']);
});

test('重复注册同名插件先卸载旧实例', () => {
    const registry = new PluginRegistry();
    let disposed = 0;
    registry.registerPlugin({ name: 'p', onDispose: () => { disposed += 1; } });
    registry.registerPlugin({ name: 'p', apply() {} });
    assert.equal(disposed, 1);
    assert.equal(registry.plugins.size, 1);
});

test('服务注册/获取与事件总线', () => {
    const registry = new PluginRegistry();
    registry.registerService('svc', { ok: 1 });
    assert.deepEqual(registry.getService('svc'), { ok: 1 });

    let got = null;
    registry.on('tool:register', name => { got = name; });
    registry.registerTool({ name: 't', execute: () => {} });
    assert.equal(got, 't');
});
