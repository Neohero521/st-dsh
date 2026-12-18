import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseToolCalls,
    stripToolMarkup,
    repairJson,
    buildToolSystemPrompt,
} from '../src/tool-protocol.js';
import { serializeMessages } from '../src/planner.js';

test('XML 调用：双引号 name + JSON 参数', () => {
    const text = '<tool_call name="echo">{"text":"hi"}</tool_call>';
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'echo');
    assert.deepEqual(calls[0].args, { text: 'hi' });
});

test('XML 调用：裸 name 属性', () => {
    const text = '<tool_call name=echo>{"text":"x"}</tool_call>';
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'echo');
    assert.equal(calls[0].args.text, 'x');
});

test('XML 调用：name 写在 JSON 体内', () => {
    const text = '<tool_call>{"name":"echo","arguments":{"text":"a"}}</tool_call>';
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'echo');
    assert.deepEqual(calls[0].args, { text: 'a' });
});

test('```json 代码块调用', () => {
    const text = '好的，我来调用：\n```json\n{"name":"echo","arguments":{"text":"b"}}\n```';
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'echo');
    assert.equal(calls[0].args.text, 'b');
});

test('纯自然语言回复不产生调用', () => {
    assert.deepEqual(parseToolCalls('你好，我是 ST DSH 助手。'), []);
});

test('repairJson 修复字符串内裸换行', () => {
    const fixed = repairJson('{"text":"line1\nline2"}');
    assert.deepEqual(JSON.parse(fixed), { text: 'line1\nline2' });
});

test('stripToolMarkup 剥掉调用标签保留正文', () => {
    const text = '结果如下<tool_call name="echo">{"text":"x"}</tool_call>结束';
    const out = stripToolMarkup(text);
    assert.match(out, /结果如下/);
    assert.match(out, /结束/);
    assert.doesNotMatch(out, /tool_call/);
});

test('buildToolSystemPrompt 包含工具名与协议说明', () => {
    const prompt = buildToolSystemPrompt([
        { name: 'echo', description: '回显文本', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
    ]);
    assert.match(prompt, /echo/);
    assert.match(prompt, /tool_call/);
    assert.match(prompt, /JSON/);
});

test('serializeMessages：tool 角色转 user 观察，system 丢弃', () => {
    const messages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'tool', name: 'echo', content: '{"echo":"x"}' },
        { role: 'assistant', content: 'ok' },
    ];
    const out = serializeMessages(messages);
    assert.equal(out.length, 3);
    assert.equal(out[0].role, 'user');
    assert.equal(out[0].content, 'hi');
    assert.equal(out[1].role, 'user');
    assert.match(out[1].content, /\[工具结果 echo\]/);
    assert.equal(out[2].role, 'assistant');
    assert.equal(out[2].content, 'ok');
});
