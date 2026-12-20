// tests/safe-json.test.js — 安全 JSON 序列化（v0.56.1 修复 turn 因 Window 循环引用崩溃）
// 覆盖：sanitizeForJson 普通数据/循环/Window/DOM/Error/函数/内置类型，
// safeStringify 永不抛、safeParse 回退、safeJsonClone，以及 ToolsService 工具出口清洗集成。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    sanitizeForJson,
    safeStringify,
    safeParse,
    safeJsonClone,
} from '../src/dsh/safe-json.js';
import { createContext } from '../src/dsh/context.js';
import { ToolsService, defineTool } from '../src/dsh/tools.js';

test('普通 JSON 数据原样保留，safeStringify 与 JSON.stringify 一致', () => {
    const data = { a: 1, b: [1, 2, 3], c: null, d: 'x', e: true, f: { g: 'h' } };
    const { value, issues } = sanitizeForJson(data);
    assert.deepEqual(value, data);
    assert.equal(issues.length, 0);
    assert.equal(safeStringify(data), JSON.stringify(data));
});

test('对象自引用循环被降级为 [Circular] 且可序列化', () => {
    const a = { name: 'a' };
    a.self = a;
    const { value, issues } = sanitizeForJson(a);
    assert.equal(value.name, 'a');
    assert.equal(value.self, '[Circular]');
    assert.ok(issues.some((i) => i.kind === 'circular'));
    assert.doesNotThrow(() => JSON.stringify(value));
    assert.ok(JSON.parse(safeStringify(a)));
});

test('嵌套环（a.b.c = a）与数组自引用均被切断', () => {
    const x = { b: { c: null } };
    x.b.c = x;
    const out = sanitizeForJson(x);
    assert.equal(out.value.b.c, '[Circular]');

    const arr = [1, 2];
    arr.push(arr);
    const outArr = sanitizeForJson(arr);
    assert.equal(outArr.value[2], '[Circular]');
    assert.doesNotThrow(() => JSON.stringify(outArr.value));
});

test('Window 自引用（window.window === window）被识别并降级为纯描述', () => {
    function FakeWindow() {
        this.document = { nodeType: 9, nodeName: '#document' };
    }
    const win = new FakeWindow();
    win.window = win; // 闭合环，复刻真机报错 constructor 'Window'
    const { value, issues } = sanitizeForJson(win);
    assert.equal(value.__host__, 'Window');
    assert.ok(issues.some((i) => i.kind === 'host' && i.detail === 'Window'));
    assert.doesNotThrow(() => JSON.stringify(value));
    // 关键：safeStringify 不抛（修复前 JSON.stringify(win) 直接抛 circular）
    const text = safeStringify(win);
    assert.ok(text.includes('Window'));
    assert.doesNotThrow(() => JSON.parse(text));
});

test('DOM 节点经 ownerDocument.defaultView 成环时只输出安全投影', () => {
    const win = { window: null, document: {} };
    win.window = win;
    const dom = {
        nodeType: 1,
        nodeName: 'DIV',
        id: 'send_textarea',
        className: 'stdsh-input',
        ownerDocument: { defaultView: win },
    };
    const { value } = sanitizeForJson(dom);
    assert.equal(value.__host__, 'DOMNode');
    assert.equal(value.tag, 'div');
    assert.equal(value.id, 'send_textarea');
    assert.equal(value.className, 'stdsh-input');
    // 不递归 ownerDocument，因此不会把 window 环带入
    assert.equal(value.ownerDocument, undefined);
    assert.doesNotThrow(() => JSON.stringify(value));
});

test('Error 被显式序列化为 name/message/stack 纯对象', () => {
    const err = new Error('boom');
    const { value } = sanitizeForJson(err);
    assert.equal(value.__error__, true);
    assert.equal(value.name, 'Error');
    assert.equal(value.message, 'boom');
    assert.equal(typeof value.stack, 'string');
    assert.doesNotThrow(() => JSON.stringify(value));
});

test('函数 / Symbol / BigInt 被降级，不污染普通字段', () => {
    const { value } = sanitizeForJson({ fn: () => 1, sym: Symbol('x'), big: 10n, keep: 1 });
    assert.match(value.fn, /^\[Function:/);
    assert.match(value.sym, /^\[Symbol:/);
    assert.equal(value.big, '10n');
    assert.equal(value.keep, 1);
});

test('Date / RegExp / Map / Set / TypedArray 转为可序列化形态', () => {
    assert.equal(sanitizeForJson(new Date('2024-01-01T00:00:00.000Z')).value, '2024-01-01T00:00:00.000Z');
    assert.equal(sanitizeForJson(/abc/).value, '/abc/');

    const mapOut = sanitizeForJson(new Map([['k', { v: 1 }]])).value;
    assert.deepEqual(mapOut, { __map__: [['k', { v: 1 }]] });

    const setOut = sanitizeForJson(new Set([1, 2])).value;
    assert.deepEqual(setOut, { __set__: [1, 2] });

    const binOut = sanitizeForJson(new Uint8Array([1, 2, 3])).value;
    assert.equal(binOut.__binary__, 'Uint8Array');
    assert.equal(binOut.length, 3);
});

test('safeStringify 对任意输入永不抛（含 Proxy 抛错、函数、循环）', () => {
    assert.doesNotThrow(() => safeStringify({}));
    assert.doesNotThrow(() => safeStringify(() => {}));
    assert.doesNotThrow(() => safeStringify(new Proxy({}, { get() { throw new Error('boom'); } })));
    const cyc = {};
    cyc.self = cyc;
    assert.doesNotThrow(() => safeStringify(cyc));
    assert.equal(typeof safeStringify(cyc), 'string');
});

test('safeParse 成功解析、失败回退默认值', () => {
    assert.deepEqual(safeParse('{"a":1}'), { a: 1 });
    assert.equal(safeParse('not-json', 'fb'), 'fb');
    assert.equal(safeParse('not-json'), null);
});

test('safeJsonClone 深拷贝普通数据并切断循环', () => {
    const clone = safeJsonClone({ a: 1, b: { c: 2 } });
    assert.deepEqual(clone, { a: 1, b: { c: 2 } });

    const cyc = { a: 1 };
    cyc.self = cyc;
    const cycClone = safeJsonClone(cyc);
    assert.equal(cycClone.a, 1);
    assert.equal(cycClone.self, '[Circular]');
});

test('ToolsService 出口清洗：工具成功返回 Window 循环对象时结果可序列化且保留 stopTurn', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);

    function FakeWindow() {
        this.document = {};
    }
    const win = new FakeWindow();
    win.window = win;

    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warns.push(args.join(' ')); };
    try {
        tools.register(defineTool({
            name: 'leak_window',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ ok: true, stopTurn: true, host: win, nested: { w: win } }),
        }));

        const out = await tools.execute(
            [{ name: 'leak_window', arguments: {} }],
            { signal: new AbortController().signal },
        );

        assert.equal(out.length, 1);
        assert.equal(out[0].ok, true);
        // 修复前：JSON.stringify(out[0].result) 抛 circular，turn 异常结束。
        const json = JSON.stringify(out[0].result);
        assert.ok(json.includes('__host__'));
        assert.equal(out[0].result.stopTurn, true); // 控制字段保留，agent-loop 停止逻辑不受影响
        assert.equal(out[0].result.host.__host__, 'Window');
        assert.equal(out[0].result.nested.w.__host__, 'Window');
        assert.ok(warns.some((w) => w.includes('leak_window') && w.includes('不可 JSON 序列化')));
    } finally {
        console.warn = origWarn;
    }
});

test('ToolsService 出口清洗不影响普通工具返回值', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    tools.register(defineTool({
        name: 'plain_echo',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        execute: async (args) => ({ echo: args.text, n: 2 }),
    }));
    const out = await tools.execute(
        [{ name: 'plain_echo', arguments: { text: 'hi' } }],
        { signal: new AbortController().signal },
    );
    assert.deepEqual(out[0].result, { echo: 'hi', n: 2 });
});
