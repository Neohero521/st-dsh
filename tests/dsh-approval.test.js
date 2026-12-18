// tests/dsh-approval.test.js — 工具审批服务与 tools 管线衔接测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService, defineTool, TOOL_ERROR_CODES } from '../src/dsh/tools.js';
import { ApprovalService, APPROVAL_DECISIONS } from '../src/dsh/approval.js';
import { APPROVAL_EVENTS } from '../src/dsh/events.js';

function setup(approvalConfig = {}) {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const approval = new ApprovalService(ctx, approvalConfig);
    return { ctx, tools, approval };
}

test('低危工具在 autoApproveLow 下自动放行（不挂起）', async () => {
    const { approval } = setup({ autoApproveLow: true });
    const d = await approval.request({ name: 'echo', risk: 'low', arguments: {} });
    assert.equal(d, APPROVAL_DECISIONS.ALLOWED_ONCE);
});

test('关闭自动放行后，低危也进入待审批；resolve 允许一次', async () => {
    const { approval } = setup({ autoApproveLow: false });
    const p = approval.request({ name: 'echo', risk: 'low', arguments: { text: 'hi' } });
    // 无 UI 监听器时会被安全兜底为 unavailable；这里显式注册一个监听器模拟 UI
    // （重新发起，先挂监听）
    const ctx2 = createContext();
    const appr2 = new ApprovalService(ctx2, { autoApproveLow: false });
    let captured = null;
    ctx2.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => { captured = req; });
    const p2 = appr2.request({ name: 'echo', risk: 'low', arguments: {} });
    assert.ok(captured, '应发出 approval/request 事件');
    assert.equal(captured.risk, 'low');
    assert.equal(appr2.resolve(captured.requestId, APPROVAL_DECISIONS.ALLOWED_ONCE), true);
    assert.equal(await p2, APPROVAL_DECISIONS.ALLOWED_ONCE);
    // 第一次无监听的请求被兜底为 unavailable（不影响后续）
    assert.equal(await p, APPROVAL_DECISIONS.UNAVAILABLE);
});

test('allowed-always 记住工具，后续直接放行；resetAlways 清除', async () => {
    const ctx = createContext();
    const approval = new ApprovalService(ctx, { autoApproveLow: false });
    let req;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (r) => { req = r; });
    const p1 = approval.request({ name: 'fs_write', risk: 'high', arguments: {} });
    approval.resolve(req.requestId, APPROVAL_DECISIONS.ALLOWED_ALWAYS);
    assert.equal(await p1, APPROVAL_DECISIONS.ALLOWED_ALWAYS);
    assert.ok(approval.alwaysAllow.has('fs_write'));
    const d2 = await approval.request({ name: 'fs_write', risk: 'high', arguments: {} });
    assert.equal(d2, APPROVAL_DECISIONS.ALLOWED_ALWAYS);
    approval.resetAlways();
    assert.equal(approval.alwaysAllow.size, 0);
});

test('rejected 决策被 tools 管线转为 TOOL_DENIED', async () => {
    const { ctx, tools, approval } = setup({ autoApproveLow: false });
    tools.register(defineTool({
        name: 'danger', risk: 'high',
        execute: async () => ({ ok: true }),
    }));
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => {
        approval.resolve(req.requestId, APPROVAL_DECISIONS.REJECTED);
    });
    const out = await tools.execute([{ name: 'danger', arguments: {} }]);
    assert.equal(out[0].ok, false);
    assert.equal(out[0].code, TOOL_ERROR_CODES.TOOL_DENIED);
    assert.match(out[0].error, /拒绝/);
});

test('审批允许后工具正常执行（pre-execute 放行）', async () => {
    const { ctx, tools, approval } = setup({ autoApproveLow: false });
    tools.register(defineTool({
        name: 'danger', risk: 'high',
        execute: async (args) => ({ ran: true, x: args.x }),
    }));
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => {
        approval.resolve(req.requestId, APPROVAL_DECISIONS.ALLOWED_ONCE);
    });
    const out = await tools.execute([{ name: 'danger', arguments: { x: 1 } }]);
    assert.equal(out[0].ok, true);
    assert.deepEqual(out[0].result, { ran: true, x: 1 });
});

test('cancelAll 把挂起审批置为 cancelled', async () => {
    const ctx = createContext();
    const approval = new ApprovalService(ctx, { autoApproveLow: false });
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, () => { /* 不 resolve，模拟挂起 */ });
    const p = approval.request({ name: 'danger', risk: 'high', arguments: {} });
    approval.cancelAll();
    assert.equal(await p, APPROVAL_DECISIONS.CANCELLED);
    assert.equal(approval.pending.size, 0);
});

test('无 UI 且 defaultDenyHigh 时中高危返回 unavailable（安全默认）', async () => {
    const { approval } = setup({ autoApproveLow: false, defaultDenyHigh: true });
    const d = await approval.request({ name: 'danger', risk: 'high', arguments: {} });
    assert.equal(d, APPROVAL_DECISIONS.UNAVAILABLE);
});
