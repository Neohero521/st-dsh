// tests/intent-card.test.js
// v0.39.2 意图先行思考卡：纯函数从 assistant 文本切出【意图分析】【执行计划】，
// 覆盖工具调用前、纯最终回答、流式未闭合、markdown/CRLF 容错与异常顺序。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractIntentCard, intentCardSummary } from '../src/dsh/intent-card.js';

test('普通消息（无意图标记）返回 found=false 且 rest 为原文', () => {
    const text = '你好，今天天气不错。';
    const r = extractIntentCard(text);
    assert.equal(r.found, false);
    assert.equal(r.rest, text);
    assert.equal(r.intent, '');
    assert.equal(r.plan, '');
});

test('空值 / 非字符串安全返回', () => {
    assert.equal(extractIntentCard('').found, false);
    assert.equal(extractIntentCard(null).found, false);
    assert.equal(extractIntentCard(undefined).found, false);
    assert.equal(extractIntentCard(123).found, false);
});

test('标准协议 + 工具调用：切出意图/计划，hasToolCall=true，rest 不含思考标记', () => {
    const text = [
        '1. 【意图分析】用户要改酒馆 CSS，需先读取当前 custom_css。',
        '2. 【执行计划】先调用 st_css_view 读取，再用 st_css_edit 精确插入。',
        '<tool_call name="st_css_view">{"asset":"css"}</tool_call>',
    ].join('\n');
    const r = extractIntentCard(text);
    assert.equal(r.found, true);
    assert.equal(r.hasToolCall, true);
    assert.equal(r.partial, false);
    assert.match(r.intent, /用户要改酒馆 CSS/);
    assert.match(r.plan, /st_css_view/);
    assert.doesNotMatch(r.rest, /【意图分析】/);
    assert.doesNotMatch(r.rest, /【执行计划】/);
    assert.match(r.rest, /<tool_call/); // 工具标签保留，交由工具卡 / markdown 兜底处理
});

test('无工具纯回答：计划后首个空行之后为最终答案，rest 只保留答案', () => {
    const text = [
        '【意图分析】这是简单问候，无需工具。',
        '【执行计划】直接礼貌回复。',
        '',
        '你好！有什么可以帮你？',
    ].join('\n');
    const r = extractIntentCard(text);
    assert.equal(r.found, true);
    assert.equal(r.hasToolCall, false);
    assert.match(r.intent, /简单问候/);
    assert.match(r.plan, /直接礼貌回复/);
    assert.equal(r.rest, '你好！有什么可以帮你？');
});

test('计划标题与列表之间的空行不误判为计划结束，列表项完整保留', () => {
    const text = [
        '【意图分析】需要多步操作。',
        '【执行计划】',
        '',
        '- 第一步：读取',
        '- 第二步：编辑',
        '',
        '最终答案。',
    ].join('\n');
    const r = extractIntentCard(text);
    assert.equal(r.found, true);
    assert.match(r.plan, /第一步：读取/);
    assert.match(r.plan, /第二步：编辑/);
    assert.equal(r.rest, '最终答案。');
});

test('markdown 加粗 / 序号 / CRLF 换行容错', () => {
    const text = '**1. 【意图分析】** 用户想调整主题色。\r\n**2. 【执行计划】** 读取 CSS 后插入变量。\r\n';
    const r = extractIntentCard(text);
    assert.equal(r.found, true);
    assert.equal(r.intent, '用户想调整主题色。');
    assert.equal(r.plan, '读取 CSS 后插入变量。');
});

test('流式未闭合（只有意图分析、尚无执行计划）：partial=true 且不抛错', () => {
    const text = '【意图分析】用户正在输入，思考尚未结束';
    const r = extractIntentCard(text);
    assert.equal(r.found, true);
    assert.equal(r.partial, true);
    assert.equal(r.plan, '');
    assert.match(r.intent, /思考尚未结束/);
});

test('正文仅出现“意图分析”四字但无括号标记：不提取', () => {
    const r = extractIntentCard('我们来分析意图分析这个概念。');
    assert.equal(r.found, false);
});

test('工具调用出现在意图标记之前（异常顺序）：不提取，避免误切', () => {
    const text = '<tool_call name="x">{"a":1}</tool_call>\n【意图分析】后置的思考';
    const r = extractIntentCard(text);
    assert.equal(r.found, false);
});

test('思考块移除后 rest 不含任何意图/计划标记', () => {
    const text = '【意图分析】a\n【执行计划】b\n\n正文结论';
    const r = extractIntentCard(text);
    assert.equal(r.found, true);
    assert.doesNotMatch(r.rest, /意图分析/);
    assert.doesNotMatch(r.rest, /执行计划/);
    assert.match(r.rest, /正文结论/);
});

test('空标记（有标题无内容）返回 found=false', () => {
    const r = extractIntentCard('【意图分析】\n【执行计划】\n');
    assert.equal(r.found, false);
});

test('intentCardSummary 取首行并去除列表前缀，超长截断', () => {
    const card = { intent: '- 第一步：读取当前 CSS\n- 第二步：编辑', plan: '' };
    assert.equal(intentCardSummary(card), '第一步：读取当前 CSS');
    const long = { intent: '字'.repeat(80), plan: '' };
    const s = intentCardSummary(long);
    assert.equal(s.length, 49); // 48 字 + 省略号
    assert.ok(s.endsWith('…'));
    assert.equal(intentCardSummary({ intent: '', plan: '' }), '');
});
