// tests/dsh-todo.test.js — TodoService 语义（对齐 dsh todo/write：极简三态、整体替换、事件回放）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore, Session } from '../src/dsh/session.js';
import { TodoService, normalizeTodos, replayTodos } from '../src/dsh/todo.js';
import { SESSION_EVENTS, TODO_EVENTS } from '../src/dsh/events.js';

function setup() {
    const ctx = createContext({ name: 'test' });
    ctx.plugin(SessionStore);
    ctx.plugin(TodoService);
    const session = ctx.sessions.create();
    return { ctx, todo: ctx.todo, session };
}

test('normalizeTodos：合法三态 + 计数', () => {
    const { todos, counts } = normalizeTodos([
        { content: '第一步', status: 'pending' },
        { content: '第二步', status: 'in_progress' },
        { content: '第三步', status: 'completed' },
    ]);
    assert.equal(todos.length, 3);
    assert.deepEqual(counts, { pending: 1, inProgress: 1, completed: 1 });
});

test('normalizeTodos：空 content / 重复 / 非法状态 / 多个 in_progress 均拒绝', () => {
    assert.throws(() => normalizeTodos([{ content: '  ', status: 'pending' }]), /非空/);
    assert.throws(() => normalizeTodos([
        { content: 'a', status: 'pending' }, { content: 'a', status: 'completed' },
    ]), /重复/);
    assert.throws(() => normalizeTodos([{ content: 'a', status: 'bogus' }]), /非法/);
    assert.throws(() => normalizeTodos([
        { content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' },
    ]), /in_progress/);
    // 允许并行时不报错
    const { todos } = normalizeTodos([
        { content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' },
    ], { allowParallelInProgress: true });
    assert.equal(todos.length, 2);
});

test('write 整体替换并追加 todo/write 事件，current 回放最后快照', () => {
    const { todo, session } = setup();
    todo.write(session, [
        { content: '任务A', status: 'pending' },
        { content: '任务B', status: 'pending' },
    ]);
    assert.equal(replayTodos(session).length, 2);
    // 第二次整体替换为 1 项（last-write-wins）
    todo.write(session, [{ content: '任务C', status: 'completed' }]);
    const current = todo.current(session);
    assert.equal(current.length, 1);
    assert.equal(current[0].content, '任务C');
    const writes = session.events.filter(e => e.type === SESSION_EVENTS.TODO_WRITE);
    assert.equal(writes.length, 2);
    // todo/write 不进模型历史（不在 deriveMessages 白名单）
    const msgs = session.deriveMessages();
    assert.ok(!msgs.some(m => JSON.stringify(m).includes('任务A')));
});

test('write 广播 todo/changed 实时事件', () => {
    const { ctx, todo, session } = setup();
    let received = null;
    ctx.on(TODO_EVENTS.TODO_CHANGED, (payload) => { received = payload; });
    todo.write(session, [{ content: 'x', status: 'pending' }]);
    assert.ok(received);
    assert.equal(received.session, session);
    assert.equal(received.todos.length, 1);
});

test('setStatus 按索引更新并整体回写；越界抛错', () => {
    const { todo, session } = setup();
    todo.write(session, [
        { content: 'a', status: 'pending' },
        { content: 'b', status: 'pending' },
    ]);
    todo.setStatus(session, 0, 'completed');
    const cur = todo.current(session);
    assert.equal(cur[0].status, 'completed');
    assert.equal(cur[1].status, 'pending');
    assert.throws(() => todo.setStatus(session, 9, 'completed'), /越界/);
});

test('clear 写入空快照', () => {
    const { todo, session } = setup();
    todo.write(session, [{ content: 'a', status: 'pending' }]);
    todo.clear(session);
    assert.deepEqual(todo.current(session), []);
});

test('持久化往返：todo/write 随 session JSON 恢复后可回放', () => {
    const { todo, session } = setup();
    todo.write(session, [{ content: '持久任务', status: 'in_progress' }]);
    const json = JSON.parse(JSON.stringify(session.toJSON()));
    const restored = Session.fromStored(json);
    assert.equal(replayTodos(restored)[0].content, '持久任务');
    assert.equal(replayTodos(restored)[0].status, 'in_progress');
});
