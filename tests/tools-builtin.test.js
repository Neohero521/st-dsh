// tests/tools-builtin.test.js — calculator / datetime / todo_write 内置工具
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore } from '../src/dsh/session.js';
import { ToolsService } from '../src/dsh/tools.js';
import { TodoService } from '../src/dsh/todo.js';
import { evaluateExpression, describeDateTime } from '../src/tools/builtin.js';
import { registerTodoTool } from '../src/tools/todo.js';
import { registerBuiltinTools } from '../src/tools/builtin.js';

function setup() {
    const ctx = createContext({ name: 'test' });
    ctx.plugin(SessionStore);
    ctx.plugin(ToolsService);
    ctx.plugin(TodoService);
    registerTodoTool(ctx);
    registerBuiltinTools(ctx);
    const session = ctx.sessions.create();
    return { ctx, session };
}

test('calculator：四则/括号/幂/函数/常量', () => {
    assert.equal(evaluateExpression('1+2*3'), 7);
    assert.equal(evaluateExpression('(1+2)*3'), 9);
    assert.equal(evaluateExpression('10/4'), 2.5);
    assert.equal(evaluateExpression('2^3^2'), 512); // 右结合
    assert.equal(evaluateExpression('-5+3'), -2);
    assert.equal(evaluateExpression('sqrt(16)'), 4);
    assert.equal(evaluateExpression('abs(-7)'), 7);
    assert.equal(evaluateExpression('floor(3.9)'), 3);
    assert.equal(evaluateExpression('round(3.5)'), 4);
    assert.ok(Math.abs(evaluateExpression('pi') - Math.PI) < 1e-12);
    assert.equal(evaluateExpression('min(3,1,2)+max(3,1,2)'), 4);
    assert.equal(evaluateExpression('0.1+0.2'), 0.3); // 浮点尾差消除
});

test('calculator：非法输入抛错且不使用 eval', () => {
    assert.throws(() => evaluateExpression(''), /为空/);
    assert.throws(() => evaluateExpression('1/0'), /除数为 0/);
    assert.throws(() => evaluateExpression('foo(1)'), /未知函数/);
    assert.throws(() => evaluateExpression('1 +'), /不完整/);
    assert.throws(() => evaluateExpression('alert(1)'), /未知函数|未知标识符/);
    assert.throws(() => evaluateExpression('1;process.exit()'), /无法识别/);
});

test('datetime：返回结构与固定时间戳', () => {
    const fixed = new Date('2026-12-18T05:00:00.000Z');
    const d = describeDateTime({ timezone: 'UTC', now: fixed });
    assert.equal(d.iso, '2026-12-18T05:00:00.000Z');
    assert.equal(d.timestamp, fixed.getTime());
    assert.match(d.local, /2026/);
    assert.ok(d.weekday.length > 0);
    assert.throws(() => describeDateTime({ timezone: 'Not/AZone' }), /非法时区/);
});

test('todo_write 工具：执行后写入会话清单并返回计数', async () => {
    const { ctx, session } = setup();
    const tool = ctx.tools.get('todo_write');
    assert.ok(tool);
    assert.equal(tool.risk, 'low');
    const result = await tool.execute({
        todos: [
            { content: '规划', status: 'completed' },
            { content: '执行', status: 'in_progress' },
            { content: '汇总', status: 'pending' },
        ],
    }, { session });
    assert.equal(result.ok, true);
    assert.equal(result.counts.pending, 1);
    assert.equal(result.counts.inProgress, 1);
    assert.equal(result.counts.completed, 1);
    assert.equal(ctx.todo.current(session).length, 3);
});

test('todo_write 工具：缺少 session 抛错；非法清单被拒', async () => {
    const { ctx } = setup();
    const tool = ctx.tools.get('todo_write');
    await assert.rejects(() => tool.execute({ todos: [] }, {}), /会话上下文/);
    await assert.rejects(
        () => tool.execute({ todos: [{ content: 'x', status: 'bad' }] }, { session: ctx.sessions.create() }),
        /非法/,
    );
});

test('内置工具已注册且可经 ToolsService.execute 管线调用', async () => {
    const { ctx, session } = setup();
    const results = await ctx.tools.execute([
        { name: 'calculator', arguments: { expression: '6*7' } },
        { name: 'datetime', arguments: { timezone: 'UTC' } },
    ], { session });
    assert.equal(results.length, 2);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].result.result, 42);
    assert.equal(results[1].ok, true);
    assert.ok(results[1].result.iso);
});
