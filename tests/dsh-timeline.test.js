// tests/dsh-timeline.test.js — P1-7 轨迹时间线纯函数
// 覆盖：事件分类、tool call/result 配对、turn 分组、过滤（kind/error/query）、统计、排序、content 投影。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_EVENTS } from '../src/dsh/events.js';
import {
    buildTimeline, groupByTurn, filterTimeline, timelineStats,
    contentToPlainText, TIMELINE_KINDS,
} from '../src/dsh/timeline.js';

const ev = (seq, type, data = {}, ts = 1000 + seq) => ({ seq, type, data, ts });

test('buildTimeline：空/非数组返回 []', () => {
    assert.deepEqual(buildTimeline([]), []);
    assert.deepEqual(buildTimeline(null), []);
    assert.deepEqual(buildTimeline('nope'), []);
});

test('contentToPlainText：字符串/blocks/对象', () => {
    assert.equal(contentToPlainText('hello'), 'hello');
    assert.equal(contentToPlainText([{ type: 'text', text: 'a' }, { type: 'image' }]), 'a\n[图片]');
    assert.equal(contentToPlainText({ text: 'obj' }), 'obj');
    assert.equal(contentToPlainText(null), '');
});

test('buildTimeline：user/assistant 消息条目与 blocks 投影', () => {
    const events = [
        ev(1, SESSION_EVENTS.USER_MESSAGE, { content: [{ type: 'text', text: '你好' }] }),
        ev(2, SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '回复' }),
    ];
    const entries = buildTimeline(events);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].kind, TIMELINE_KINDS.MESSAGE);
    assert.equal(entries[0].tone, 'user');
    assert.equal(entries[0].detail, '你好');
    assert.equal(entries[1].tone, 'assistant');
    assert.equal(entries[1].detail, '回复');
});

test('buildTimeline：TOOL_CALL 与 TOOL_RESULT 按 callId 配对合并', () => {
    const events = [
        ev(3, SESSION_EVENTS.TOOL_CALL, { name: 'echo', arguments: { x: 1 }, callId: 'c1' }),
        ev(4, SESSION_EVENTS.TOOL_RESULT, { name: 'echo', callId: 'c1', content: 'ok-result', isError: false }),
    ];
    const entries = buildTimeline(events);
    assert.equal(entries.length, 1);
    const tool = entries[0];
    assert.equal(tool.kind, TIMELINE_KINDS.TOOL);
    assert.equal(tool.status, 'ok');
    assert.equal(tool.endSeq, 4);
    assert.match(tool.detail, /参数/);
    assert.match(tool.detail, /"x": 1/);
    assert.match(tool.detail, /ok-result/);
    assert.equal(tool.callEvent.seq, 3);
    assert.equal(tool.resultEvent.seq, 4);
});

test('buildTimeline：无配对 TOOL_RESULT 独立成条；isError 标 error', () => {
    const events = [
        ev(9, SESSION_EVENTS.TOOL_RESULT, { name: 'bad', callId: 'c9', content: 'boom', isError: true, code: 'X' }),
    ];
    const entries = buildTimeline(events);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].tone, 'error');
    assert.equal(entries[0].status, 'error');
    assert.match(entries[0].detail, /boom/);
});

test('buildTimeline：turnIndex 随 TURN_START 递增，turn end 色调', () => {
    const events = [
        ev(0, SESSION_EVENTS.SYSTEM_MESSAGE, { content: 'sys' }),
        ev(1, SESSION_EVENTS.TURN_START, { agentId: 'a' }),
        ev(2, SESSION_EVENTS.USER_MESSAGE, { content: 'q' }),
        ev(3, SESSION_EVENTS.TURN_END, { outcome: 'completed' }),
        ev(4, SESSION_EVENTS.TURN_START, { agentId: 'a' }),
        ev(5, SESSION_EVENTS.TURN_END, { outcome: 'error', error: '500' }),
    ];
    const entries = buildTimeline(events);
    const bySeq = Object.fromEntries(entries.map((e) => [e.seq, e]));
    assert.equal(bySeq[0].turnIndex, 0);
    assert.equal(bySeq[2].turnIndex, 1);
    assert.equal(bySeq[3].tone, 'success');
    assert.equal(bySeq[5].turnIndex, 2);
    assert.equal(bySeq[5].tone, 'error');
    assert.equal(bySeq[5].subtitle, '500');
});

test('buildTimeline：审批/压缩/计划/标题/任务分类与摘要', () => {
    const events = [
        ev(10, SESSION_EVENTS.APPROVAL_AUDIT, { name: 'st_x', risk: 'high', mode: 'standard', decision: 'auto-allowed' }),
        ev(11, SESSION_EVENTS.COMPACTION_START, {}),
        ev(12, SESSION_EVENTS.COMPACTION_END, { ok: true }),
        ev(13, SESSION_EVENTS.COMPACTION_SUMMARY, { summary: '历史摘要' }),
        ev(14, SESSION_EVENTS.PLAN_MODE, { active: true }),
        ev(15, SESSION_EVENTS.SESSION_TITLE, { title: '新标题', source: 'auto' }),
        ev(16, SESSION_EVENTS.TODO_WRITE, { todos: [{ content: '任务一', status: 'done' }] }),
    ];
    const entries = buildTimeline(events);
    const byKind = Object.fromEntries(entries.map((e) => [e.kind + e.seq, e]));
    const approval = entries.find((e) => e.kind === TIMELINE_KINDS.APPROVAL);
    assert.match(approval.subtitle, /auto-allowed/);
    assert.match(approval.subtitle, /high/);
    assert.equal(entries.filter((e) => e.kind === TIMELINE_KINDS.COMPACTION).length, 3);
    const plan = entries.find((e) => e.kind === TIMELINE_KINDS.PLAN);
    assert.equal(plan.title, '计划模式开启');
    assert.equal(plan.tone, 'warn');
    const title = entries.find((e) => e.kind === TIMELINE_KINDS.TITLE);
    assert.match(title.title, /新标题/);
    const todo = entries.find((e) => e.kind === TIMELINE_KINDS.TODO);
    assert.match(todo.detail, /任务一/);
    assert.ok(byKind);
});

test('groupByTurn：0 组「开始前」与「第 N 轮」分组', () => {
    const events = [
        ev(0, SESSION_EVENTS.SYSTEM_MESSAGE, { content: 's' }),
        ev(1, SESSION_EVENTS.TURN_START, {}),
        ev(2, SESSION_EVENTS.USER_MESSAGE, { content: 'q' }),
        ev(3, SESSION_EVENTS.TURN_END, { outcome: 'completed' }),
    ];
    const groups = groupByTurn(buildTimeline(events));
    assert.equal(groups.length, 2);
    assert.equal(groups[0].label, '开始前');
    assert.equal(groups[0].entries.length, 1);
    assert.equal(groups[1].label, '第 1 轮');
    assert.equal(groups[1].entries.length, 3);
    assert.equal(groups[1].startSeq, 1);
    assert.equal(groups[1].endSeq, 3);
});

test('filterTimeline：按 kind、error 特殊匹配、关键词', () => {
    const entries = buildTimeline([
        ev(1, SESSION_EVENTS.USER_MESSAGE, { content: 'hello world' }),
        ev(2, SESSION_EVENTS.TOOL_CALL, { name: 'echo', arguments: { x: 1 }, callId: 'c1' }),
        ev(3, SESSION_EVENTS.TOOL_RESULT, { name: 'echo', callId: 'c1', content: 'ok', isError: true }),
        ev(4, SESSION_EVENTS.APPROVAL_AUDIT, { name: 'st_x', decision: 'auto-allowed' }),
    ]);
    assert.equal(filterTimeline(entries, { kinds: ['message'] }).length, 1);
    assert.equal(filterTimeline(entries, { kinds: ['tool'] }).length, 1); // 配对后 1 条
    const errors = filterTimeline(entries, { kinds: ['error'] });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].tone, 'error');
    const q = filterTimeline(entries, { query: 'hello' });
    assert.equal(q.length, 1);
    const q2 = filterTimeline(entries, { query: 'echo' });
    assert.equal(q2.length, 1); // 工具条目 title/detail 含 echo
    assert.equal(filterTimeline(entries, { query: '不存在的词' }).length, 0);
});

test('timelineStats：计数正确（工具配对后计 1）', () => {
    const entries = buildTimeline([
        ev(1, SESSION_EVENTS.TURN_START, {}),
        ev(2, SESSION_EVENTS.USER_MESSAGE, { content: 'q' }),
        ev(3, SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'a' }),
        ev(4, SESSION_EVENTS.TOOL_CALL, { name: 't', arguments: {}, callId: 'c' }),
        ev(5, SESSION_EVENTS.TOOL_RESULT, { name: 't', callId: 'c', content: 'r' }),
        ev(6, SESSION_EVENTS.APPROVAL_AUDIT, { name: 't', decision: 'auto-allowed' }),
        ev(7, SESSION_EVENTS.COMPACTION_START, {}),
        ev(8, SESSION_EVENTS.PLAN_MODE, { active: true }),
        ev(9, SESSION_EVENTS.TURN_END, { outcome: 'completed' }),
    ]);
    const st = timelineStats(entries);
    assert.equal(st.turns, 1);
    assert.equal(st.messages, 2);
    assert.equal(st.tools, 1);
    assert.equal(st.approvals, 1);
    assert.equal(st.compactions, 1);
    assert.equal(st.plans, 1);
    assert.equal(st.total, entries.length);
});

test('buildTimeline：乱序输入按 seq 升序', () => {
    const entries = buildTimeline([
        ev(3, SESSION_EVENTS.USER_MESSAGE, { content: 'c' }),
        ev(1, SESSION_EVENTS.USER_MESSAGE, { content: 'a' }),
        ev(2, SESSION_EVENTS.USER_MESSAGE, { content: 'b' }),
    ]);
    assert.deepEqual(entries.map((e) => e.seq), [1, 2, 3]);
});
