// tests/chat-model.test.js — 对话工作台纯函数视图模型测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    escapeHtml, formatMessageText, deriveTitle, reduceSessionEvents, summarizeToolArgs, riskLabel, reduceTodos,
} from '../src/ui/chat-model.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';

test('escapeHtml 转义特殊字符', () => {
    assert.equal(escapeHtml('<b>&"\''), '&lt;b&gt;&amp;&quot;&#39;');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(123), '123');
});

test('formatMessageText 转义并渲染代码块/行内代码/换行', () => {
    const out = formatMessageText('a <b> & `x`\n```js\nconst y=1;\n```');
    assert.match(out, /&lt;b&gt;/);
    assert.match(out, /<code class="stdsh-inline-code">x<\/code>/);
    assert.match(out, /<pre class="stdsh-codeblock"><code>const y=1;<\/code><\/pre>/);
    assert.match(out, /<br>/);
});

test('deriveTitle 取首条用户消息并截断，无消息回退', () => {
    const events = [
        { type: SESSION_EVENTS.ASSISTANT_MESSAGE, data: { content: '先有助手' } },
        { type: SESSION_EVENTS.USER_MESSAGE, data: { content: '  帮我写一个非常非常长的任务描述用来验证截断逻辑是否正确生效哦  ' } },
    ];
    const title = deriveTitle(events);
    assert.equal(title.length, 25); // 24 + …
    assert.equal(deriveTitle([], '默认'), '默认');
});

test('reduceSessionEvents 投影 user/assistant/tool 并按 callId 聚合结果', () => {
    const events = [
        { seq: 1, type: SESSION_EVENTS.USER_MESSAGE, data: { content: '调用工具' } },
        { seq: 2, type: SESSION_EVENTS.ASSISTANT_MESSAGE, data: { content: '好的', toolCalls: [{ callId: 'c1', name: 'echo', arguments: { text: 'hi' } }] } },
        { seq: 3, type: SESSION_EVENTS.TOOL_CALL, data: { callId: 'c1', name: 'echo', arguments: { text: 'hi' } } },
        { seq: 4, type: SESSION_EVENTS.TOOL_RESULT, data: { callId: 'c1', name: 'echo', content: 'hi', isError: false } },
        { seq: 5, type: SESSION_EVENTS.TURN_END, data: { outcome: 'completed' } },
    ];
    const items = reduceSessionEvents(events);
    assert.equal(items[0].kind, 'user');
    assert.equal(items[1].kind, 'assistant');
    // v0.9.0：user/assistant 条目必须带源事件 seq，供消息操作（编辑/重生成/删除）定位
    assert.equal(items[0].seq, 1);
    assert.equal(items[1].seq, 2);
    // ASSISTANT_MESSAGE.toolCalls 与 TOOL_CALL 同 callId 必须聚合为一张卡（真机曾重复渲染）
    const toolCards = items.filter(i => i.kind === 'tool');
    assert.equal(toolCards.length, 1);
    const tool = toolCards[0];
    assert.equal(tool.callId, 'c1');
    assert.equal(tool.status, 'done');
    assert.equal(tool.result, 'hi');
    // completed 不产生 system 条目
    assert.equal(items.some(i => i.kind === 'system'), false);
});

test('reduceSessionEvents 工具失败与中止产生对应状态/系统提示', () => {
    const events = [
        { seq: 1, type: SESSION_EVENTS.TOOL_RESULT, data: { callId: 'c2', name: 'fs', content: 'denied', isError: true, code: 'TOOL_DENIED' } },
        { seq: 2, type: SESSION_EVENTS.TURN_END, data: { outcome: 'aborted' } },
    ];
    const items = reduceSessionEvents(events);
    const tool = items.find(i => i.kind === 'tool');
    assert.equal(tool.status, 'error');
    assert.equal(tool.code, 'TOOL_DENIED');
    const sys = items.find(i => i.kind === 'system');
    assert.equal(sys.tone, 'warn');
    assert.match(sys.content, /中止/);
});

test('reduceSessionEvents 无前置调用的结果也补工具卡', () => {
    const items = reduceSessionEvents([
        { seq: 1, type: SESSION_EVENTS.TOOL_RESULT, data: { callId: 'x', name: 'echo', content: 'ok', isError: false } },
    ]);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'tool');
});

test('summarizeToolArgs 截断长参数', () => {
    assert.equal(summarizeToolArgs({ a: 1 }), '{"a":1}');
    const long = summarizeToolArgs({ x: 'a'.repeat(200) });
    assert.ok(long.length <= 83);
    assert.match(long, /…$/);
});

test('riskLabel 三档中文标签与样式类', () => {
    assert.deepEqual(riskLabel('high'), { text: '高风险', cls: 'stdsh-risk-high' });
    assert.deepEqual(riskLabel('medium'), { text: '中风险', cls: 'stdsh-risk-medium' });
    assert.deepEqual(riskLabel('low'), { text: '低风险', cls: 'stdsh-risk-low' });
    assert.equal(riskLabel(undefined).cls, 'stdsh-risk-low');
});

test('reduceTodos：最后一条 todo/write 整体快照回放并计数', () => {
    const events = [
        { seq: 1, type: SESSION_EVENTS.TODO_WRITE, data: { todos: [{ content: '旧', status: 'pending' }] } },
        { seq: 2, type: SESSION_EVENTS.TODO_WRITE, data: { todos: [
            { content: 'a', status: 'completed' },
            { content: 'b', status: 'in_progress' },
            { content: 'c', status: 'pending' },
        ] } },
    ];
    const snap = reduceTodos(events);
    assert.equal(snap.todos.length, 3);
    assert.deepEqual(snap.counts, { pending: 1, inProgress: 1, completed: 1 });
    assert.equal(reduceTodos([]), null);
    assert.equal(reduceTodos([{ type: SESSION_EVENTS.USER_MESSAGE, data: {} }]), null);
});
