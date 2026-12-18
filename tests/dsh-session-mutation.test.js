// tests/dsh-session-mutation.test.js
// v0.9.0 消息级操作后端：单条删除 / 截断重放 / 定位触发用户消息。
// 这些纯函数支撑前端「编辑重发 / 重新生成 / 单条删除」，且必须保持追加式日志语义（seq 不回退、不复用）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/dsh/session.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';

function buildTurns() {
    const s = new Session('s1');
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: 'u1' });        // seq 1
    s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'a1' });    // seq 2
    s.append('tool/result', { name: 'calc', content: '42' });         // seq 3
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: 'u2' });        // seq 4
    s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'a2' });   // seq 5
    return s;
}

test('removeEvent：删除指定 seq 单条事件，返回 true；不存在返回 false', () => {
    const s = buildTurns();
    assert.equal(s.removeEvent(3), true);
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 4, 5]);
    assert.equal(s.removeEvent(999), false);
    assert.equal(s.events.length, 4);
});

test('removeEvent 不回退 seq 计数器：删除后 append 继续递增且不复用旧 seq', () => {
    const s = buildTurns();
    s.removeEvent(2);
    const next = s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'a3' });
    assert.equal(next.seq, 6); // 原 seq 到 5，下一条应为 6，而非复用 2
    assert.deepEqual(s.events.map((e) => e.seq), [1, 3, 4, 5, 6]);
});

test('truncateFromSeq includeAnchor=false：删除锚点及其后全部事件（编辑重发）', () => {
    const s = buildTurns();
    const removed = s.truncateFromSeq(4, { includeAnchor: false }); // 删 u2/a2
    assert.equal(removed, 2);
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 3]);
    assert.equal(s.events.at(-1).type, 'tool/result');
});

test('truncateFromSeq includeAnchor=true：保留锚点、仅删其后（重新生成）', () => {
    const s = buildTurns();
    const removed = s.truncateFromSeq(1, { includeAnchor: true }); // 保留 u1，删 a1/tool/u2/a2
    assert.equal(removed, 4);
    assert.deepEqual(s.events.map((e) => e.seq), [1]);
    assert.equal(s.events[0].type, SESSION_EVENTS.USER_MESSAGE);
});

test('truncateFromSeq 锚点不存在时返回 0 且不动事件', () => {
    const s = buildTurns();
    assert.equal(s.truncateFromSeq(999), 0);
    assert.equal(s.events.length, 5);
});

test('lastUserSeqBefore：返回指定事件之前最后一条 user 的 seq，不含等于', () => {
    const s = buildTurns();
    assert.equal(s.lastUserSeqBefore(5), 4); // a2 之前最后 user 是 u2(seq4)
    assert.equal(s.lastUserSeqBefore(3), 1); // tool(seq3) 之前最后 user 是 u1(seq1)
    assert.equal(s.lastUserSeqBefore(1), null); // u1 之前无 user
    assert.equal(s.lastUserSeqBefore(999), 4);
});

test('编辑重发场景：截断旧 user 及其后，再追加新 user 与 assistant，seq 单调', () => {
    const s = buildTurns();
    s.truncateFromSeq(4, { includeAnchor: false });
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: 'u2-edited' }); // seq 6
    s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'a2-new' }); // seq 7
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 3, 6, 7]);
    assert.equal(s.events[3].data.content, 'u2-edited');
});

test('重新生成场景：保留触发 user，删除其后 assistant/tool，再以 appendUser=false 重放', () => {
    const s = buildTurns();
    const userSeq = s.lastUserSeqBefore(5);
    assert.equal(userSeq, 4);
    s.truncateFromSeq(userSeq, { includeAnchor: true }); // 保留 u2(seq4)，删 a2(seq5)
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 3, 4]);
    // 重生成不重复追加 user（appendUser=false 由 agent-loop 保证），直接追加新 assistant
    s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: 'a2-regen' }); // seq 6
    assert.equal(s.events.length, 5);
    assert.equal(s.events.at(-1).data.content, 'a2-regen');
});
