// tests/st-host-v024-variables.test.js
// v0.24.0 通用酒馆变量：纯函数归一/投影 + st_variable_read/write 执行器（mock 官方适配器）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeVariableScope, normalizeVariableOp, normalizeVariableName, normalizeVariableValue,
    normalizeStep, coerceNumeric, projectVariableList, projectVariableGet,
    resolveVariableStore, resolveVariableApi,
} from '../src/dsh/st-variable-read.js';

function makeVarHost({ global = {}, local = {} } = {}) {
    const stores = { local, global };
    const api = {};
    for (const sc of ['local', 'global']) {
        const store = stores[sc];
        api[sc] = {
            get: (n) => (Object.prototype.hasOwnProperty.call(store, n) ? store[n] : ''),
            set: (n, v) => { store[n] = v; return v; },
            del: (n) => { delete store[n]; },
            add: (n, v) => { store[n] = (Number(store[n]) || 0) + v; return store[n]; },
            inc: (n) => { store[n] = (Number(store[n]) || 0) + 1; },
            dec: (n) => { store[n] = (Number(store[n]) || 0) - 1; },
            has: (n) => Object.prototype.hasOwnProperty.call(store, n),
        };
    }
    return {
        variables: api,
        chatMetadata: { variables: stores.local },
        extensionSettings: { variables: { global: stores.global } },
        _stores: stores,
    };
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args) {
    return setup(host).get(tool).execute(args);
}

// ---------- 纯函数 ----------

test('scope 归一：默认 local、别名、global、非法', () => {
    assert.equal(normalizeVariableScope(undefined).scope, 'local');
    assert.equal(normalizeVariableScope('chat').scope, 'local');
    assert.equal(normalizeVariableScope('chat_metadata').scope, 'local');
    assert.equal(normalizeVariableScope('global').scope, 'global');
    assert.equal(normalizeVariableScope('extension').scope, 'global');
    assert.equal(normalizeVariableScope('weird').ok, false);
});

test('op 归一', () => {
    for (const op of ['set', 'add', 'inc', 'dec', 'delete']) {
        assert.equal(normalizeVariableOp(op).op, op);
    }
    assert.equal(normalizeVariableOp('nope').ok, false);
});

test('name 校验：空/超长/原型键/控制符', () => {
    assert.equal(normalizeVariableName('  ').ok, false);
    assert.equal(normalizeVariableName('a'.repeat(101)).ok, false);
    assert.equal(normalizeVariableName('__proto__').ok, false);
    assert.equal(normalizeVariableName('constructor').ok, false);
    assert.equal(normalizeVariableName('a\nb').ok, false);
    assert.equal(normalizeVariableName('我的变量_1').name, '我的变量_1');
});

test('value 规范化：标量原样，对象/数组 JSON，拒绝危险类型', () => {
    assert.equal(normalizeVariableValue('x').value, 'x');
    assert.equal(normalizeVariableValue(42).value, 42);
    assert.equal(normalizeVariableValue(true).value, true);
    assert.equal(normalizeVariableValue(null).value, null);
    assert.equal(normalizeVariableValue({ a: 1 }).value, JSON.stringify({ a: 1 }));
    assert.equal(normalizeVariableValue([1, 2]).value, '[1,2]');
    assert.equal(normalizeVariableValue(NaN).ok, false);
    assert.equal(normalizeVariableValue(1n).ok, false);
    assert.equal(normalizeVariableValue(() => {}).ok, false);
    const circular = {}; circular.self = circular;
    assert.equal(normalizeVariableValue(circular).ok, false);
    assert.equal(normalizeVariableValue({ __proto__: { x: 1 } }).ok, false);
});

test('step 归一与数值 coerce', () => {
    assert.equal(normalizeStep(undefined).value, 1);
    assert.equal(normalizeStep('3').value, 3);
    assert.equal(normalizeStep(NaN).ok, false);
    assert.equal(coerceNumeric('12'), 12);
    assert.equal(coerceNumeric(true), 1);
    assert.equal(coerceNumeric(''), 0);
    assert.equal(Number.isNaN(coerceNumeric('abc')), true);
});

test('list 投影：排序、预览、跳过原型键', () => {
    const p = projectVariableList({ b: 2, a: 'x', __proto__: { z: 1 }, obj: { k: 1 } }, 'global');
    assert.equal(p.count, 3);
    assert.deepEqual(Object.keys(p.variables), ['a', 'b', 'obj']);
    assert.equal(p.variables.a, 'x');
    assert.match(p.variables.obj, /^\[json:object\(1\)\]/);
});

test('store/api 解析', () => {
    const host = makeVarHost({ global: { g: 1 }, local: { l: 2 } });
    assert.equal(resolveVariableStore(host, 'global').g, 1);
    assert.equal(resolveVariableStore(host, 'local').l, 2);
    assert.ok(resolveVariableApi(host, 'global'));
    assert.equal(resolveVariableApi({}, 'global'), null);
});

// ---------- 执行器：read ----------

test('read：global 列表摘要', async () => {
    const host = makeVarHost({ global: { a: '1', b: 'hello' } });
    const r = await exec('st_variable_read', host, { scope: 'global' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 2);
    assert.equal(r.variables.a, '1');
});

test('read：local 列表走 chatMetadata', async () => {
    const host = makeVarHost({ local: { x: 1 } });
    const r = await exec('st_variable_read', host, { scope: 'local' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(r.variables.x, 1);
});

test('read：单条返回完整值与 exists；不存在 exists=false', async () => {
    const host = makeVarHost({ global: { g: 'v' } });
    const hit = await exec('st_variable_read', host, { scope: 'global', name: 'g' });
    assert.equal(hit.ok, true);
    assert.equal(hit.exists, true);
    assert.equal(hit.value, 'v');
    const miss = await exec('st_variable_read', host, { scope: 'global', name: 'nope' });
    assert.equal(miss.exists, false);
    assert.equal(miss.value, '');
});

test('read：非法 scope 与适配器缺失', async () => {
    const bad = await exec('st_variable_read', makeVarHost(), { scope: 'weird' });
    assert.equal(bad.error, 'VARIABLE_SCOPE_INVALID');
    const noApi = await exec('st_variable_read', { extensionSettings: { variables: { global: {} } } }, { scope: 'global', name: 'x' });
    assert.equal(noApi.error, 'ST_VARIABLES_UNAVAILABLE');
});

// ---------- 执行器：write ----------

test('write set：global 写对象自动 JSON 并读回', async () => {
    const host = makeVarHost();
    const r = await exec('st_variable_write', host, { scope: 'global', op: 'set', name: 'cfg', value: { theme: 'dark', n: 3 } });
    assert.equal(r.ok, true);
    assert.equal(r.value, JSON.stringify({ theme: 'dark', n: 3 }));
    assert.equal(host._stores.global.cfg, r.value);
});

test('write set：local 写标量', async () => {
    const host = makeVarHost();
    const r = await exec('st_variable_write', host, { scope: 'local', op: 'set', name: 'flag', value: true });
    assert.equal(r.ok, true);
    assert.equal(r.value, true);
    assert.equal(host._stores.local.flag, true);
});

test('write add/inc/dec：数值累加与步进', async () => {
    const host = makeVarHost({ global: { counter: 10 } });
    const add = await exec('st_variable_write', host, { scope: 'global', op: 'add', name: 'counter', step: 5 });
    assert.equal(add.value, 15);
    const inc = await exec('st_variable_write', host, { scope: 'global', op: 'inc', name: 'counter' });
    assert.equal(inc.value, 16);
    const dec = await exec('st_variable_write', host, { scope: 'global', op: 'dec', name: 'counter', step: 3 });
    assert.equal(dec.value, 13);
});

test('write add：不存在的数值键按 0 起算', async () => {
    const host = makeVarHost();
    const r = await exec('st_variable_write', host, { scope: 'global', op: 'add', name: 'n', step: 2 });
    assert.equal(r.value, 2);
});

test('write add：非数值当前值拒绝且不写入', async () => {
    const host = makeVarHost({ global: { g: 'abc' } });
    const r = await exec('st_variable_write', host, { scope: 'global', op: 'add', name: 'g', step: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_VARIABLE_NOT_NUMERIC');
    assert.equal(host._stores.global.g, 'abc');
});

test('write delete：删除键', async () => {
    const host = makeVarHost({ global: { g: 1 } });
    const r = await exec('st_variable_write', host, { scope: 'global', op: 'delete', name: 'g' });
    assert.equal(r.ok, true);
    assert.equal(r.deleted, true);
    assert.equal(host.variables.global.has('g'), false);
});

test('write：缺 name/op、非法 op、set 缺 value、原型键', async () => {
    const host = makeVarHost();
    assert.equal((await exec('st_variable_write', host, { op: 'set' })).error, 'VARIABLE_NAME_REQUIRED');
    assert.equal((await exec('st_variable_write', host, { name: 'x', op: 'nope' })).error, 'VARIABLE_OP_INVALID');
    assert.equal((await exec('st_variable_write', host, { name: 'x', op: 'set' })).error, 'VARIABLE_VALUE_REQUIRED');
    assert.equal((await exec('st_variable_write', host, { name: '__proto__', op: 'set', value: 1 })).error, 'VARIABLE_NAME_INVALID');
    assert.equal((await exec('st_variable_write', host, { scope: 'global', op: 'dec', name: 'x', step: -2 })).error, 'VARIABLE_STEP_INVALID');
});

test('write：适配器缺失返回结构化错误', async () => {
    const r = await exec('st_variable_write', {}, { scope: 'global', op: 'set', name: 'x', value: 1 });
    assert.equal(r.error, 'ST_VARIABLES_UNAVAILABLE');
});
