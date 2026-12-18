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

// ===== v0.16.0 DeepSeek DSML 文本协议 =====

// 用户真机截图：ASCII 代理转码 + 空格 + 双竖线变体，外层 calls（V4.1 dialect）。
const DSML_SCREENSHOT = `< | | DSML | | calls>
< | | DSML | | invoke name="todo_write">
< | | DSML | | parameter name="todos" string="false">[{"content":"查看当前酒馆状态与已有角色卡","status":"in_progress"},{"content":"设计并写入一张新角色卡","status":"pending"}]</ | | DSML | | parameter>
</ | | DSML | | invoke>
< | | DSML | | invoke name="st_character_list">
< | | DSML | | parameter name="limit" string="false">50</ | | DSML | | parameter>
</ | | DSML | | invoke>
< | | DSML | | invoke name="st_get_context">
</ | | DSML | | invoke>
</ | | DSML | | calls>`;

test('DSML 截图原文（ASCII 空格双 bar 变体）解析出 3 个调用且参数类型正确', () => {
    const calls = parseToolCalls(DSML_SCREENSHOT);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.name), ['todo_write', 'st_character_list', 'st_get_context']);
    assert.equal(Array.isArray(calls[0].args.todos), true);
    assert.equal(calls[0].args.todos.length, 2);
    assert.equal(calls[0].args.todos[0].content, '查看当前酒馆状态与已有角色卡');
    assert.equal(calls[1].args.limit, 50); // string=false → JSON 数字
    assert.deepEqual(calls[2].args, {});    // 无参 invoke
});

test('DSML 全角单 bar + function_calls（V3.2）+ string=true 原样字符串', () => {
    const text = `<｜DSML｜function_calls>
<｜DSML｜invoke name="get_weather">
<｜DSML｜parameter name="location" string="true">杭州</｜DSML｜parameter>
<｜DSML｜parameter name="date" string="true">2024-01-16</｜DSML｜parameter>
</｜DSML｜invoke>
</｜DSML｜function_calls>`;
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'get_weather');
    assert.equal(calls[0].args.location, '杭州');
    assert.equal(calls[0].args.date, '2024-01-16');
});

test('DSML 全角双 bar + tool_calls（V4）+ string=false JSON 数字', () => {
    const text = `<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="math::add">
<｜｜DSML｜｜parameter name="a" string="false">17</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="b" string="false">25</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`;
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'math::add');
    assert.equal(calls[0].args.a, 17);
    assert.equal(calls[0].args.b, 25);
});

test('DSML 裸 invoke（无外层 calls 包裹）+ JSON 字符串参数解包', () => {
    const text = `<|DSML| invoke name="echo"><|DSML| parameter name="text" string="false">"hi"</|DSML| parameter></|DSML| invoke>`;
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'echo');
    assert.equal(calls[0].args.text, 'hi');
});

test('DSML 未闭合截断仍产出已收集的调用（参数退化字符串，不丢调用）', () => {
    const text = `<|DSML| calls><|DSML| invoke name="todo_write"><|DSML| parameter name="todos" string="false">[{"content":"x"`;
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'todo_write');
    assert.equal(typeof calls[0].args.todos, 'string');
    assert.match(calls[0].args.todos, /content/);
});

test('DSML parameter 支持多行正文（脚本/换行）', () => {
    const text = `<|DSML| calls><|DSML| invoke name="run"><|DSML| parameter name="cmd" string="true">echo a
echo b</|DSML| parameter></|DSML| invoke></|DSML| calls>`;
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'run');
    assert.match(calls[0].args.cmd, /echo a\necho b/);
});

test('DSML 块前后自然语言保留为正文，parseToolCalls 只返回调用', () => {
    const text = `好的，我来查一下。\n${DSML_SCREENSHOT}\n完成后汇报。`;
    const calls = parseToolCalls(text);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].name, 'todo_write');
});

test('stripToolMarkup 剥离完整 DSML 块并保留前后正文', () => {
    const text = `前文${DSML_SCREENSHOT}后文`;
    const out = stripToolMarkup(text);
    assert.match(out, /前文/);
    assert.match(out, /后文/);
    assert.doesNotMatch(out, /DSML/);
    assert.doesNotMatch(out, /invoke/);
    assert.doesNotMatch(out, /parameter/);
});

test('stripToolMarkup 清理孤立未闭合 DSML 标签', () => {
    const out = stripToolMarkup(`前文<|DSML| invoke name="x">后文`);
    assert.match(out, /前文/);
    assert.match(out, /后文/);
    assert.doesNotMatch(out, /DSML/);
    assert.doesNotMatch(out, /invoke/);
});

test('buildToolSystemPrompt 同时声明 tool_call 主协议与 DSML 兼容', () => {
    const prompt = buildToolSystemPrompt([
        { name: 'echo', description: '回显文本', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
    ]);
    assert.match(prompt, /tool_call/);
    assert.match(prompt, /DSML/);
    assert.match(prompt, /string="false"/);
});
