// tests/dsh-permission-policy.test.js — 权限模式预设（safe/standard/full）+ 逐会话覆盖 + 审计
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ApprovalService, APPROVAL_DECISIONS } from '../src/dsh/approval.js';
import { APPROVAL_EVENTS, SESSION_EVENTS } from '../src/dsh/events.js';
import {
    PERMISSION_MODES,
    normalizePermissionMode,
    modeToApprovalConfig,
    resolveToolPolicy,
    buildAuditEntry,
} from '../src/dsh/permission-policy.js';

function setup(config = {}) {
    const ctx = createContext();
    const approval = new ApprovalService(ctx, config);
    return { ctx, approval };
}

function fakeSession(id = 's1') {
    const appended = [];
    return {
        id,
        appended,
        append(type, data) { appended.push({ type, data }); },
    };
}

// ---------- 纯函数 ----------

test('normalizePermissionMode 归一化与非法回退', () => {
    assert.equal(normalizePermissionMode('SAFE'), 'safe');
    assert.equal(normalizePermissionMode('Full'), 'full');
    assert.equal(normalizePermissionMode('nope'), 'standard');
    assert.equal(normalizePermissionMode(null, 'safe'), 'safe');
    assert.equal(normalizePermissionMode(undefined, 'weird'), 'standard');
});

test('modeToApprovalConfig 三档映射', () => {
    assert.deepEqual(modeToApprovalConfig('safe'), { autoApproveLow: false, defaultDenyHigh: true });
    assert.deepEqual(modeToApprovalConfig('standard'), { autoApproveLow: true, defaultDenyHigh: true });
    assert.deepEqual(modeToApprovalConfig('full'), { autoApproveLow: true, defaultDenyHigh: true });
});

test('resolveToolPolicy：safe 三风险全 ask', () => {
    for (const risk of ['low', 'medium', 'high']) {
        const p = resolveToolPolicy({ mode: 'safe', risk });
        assert.equal(p.action, 'ask', `safe/${risk} 应 ask`);
        assert.equal(p.audit, false);
        assert.equal(p.effectiveMode, 'safe');
    }
});

test('resolveToolPolicy：standard 低危放行、中高危询问', () => {
    assert.equal(resolveToolPolicy({ mode: 'standard', risk: 'low' }).action, 'allow');
    assert.equal(resolveToolPolicy({ mode: 'standard', risk: 'low' }).audit, false);
    assert.equal(resolveToolPolicy({ mode: 'standard', risk: 'medium' }).action, 'ask');
    assert.equal(resolveToolPolicy({ mode: 'standard', risk: 'high' }).action, 'ask');
});

test('resolveToolPolicy：full 全部放行，中高危标记审计', () => {
    const low = resolveToolPolicy({ mode: 'full', risk: 'low' });
    assert.equal(low.action, 'allow');
    assert.equal(low.audit, false);
    for (const risk of ['medium', 'high']) {
        const p = resolveToolPolicy({ mode: 'full', risk });
        assert.equal(p.action, 'allow', `full/${risk} 应自动放行`);
        assert.equal(p.audit, true, `full/${risk} 应审计`);
        assert.equal(p.reason, 'full-auto-audit');
    }
});

test('resolveToolPolicy：alwaysAllowed 记忆优先', () => {
    const p = resolveToolPolicy({ mode: 'safe', risk: 'high', alwaysAllowed: true });
    assert.equal(p.action, 'allow');
    assert.equal(p.reason, 'always-allowed');
});

test('resolveToolPolicy：会话覆盖优先于全局', () => {
    // 全局 standard，会话覆盖 safe → low 也 ask
    const toSafe = resolveToolPolicy({ mode: 'standard', risk: 'low', sessionMode: 'safe' });
    assert.equal(toSafe.effectiveMode, 'safe');
    assert.equal(toSafe.action, 'ask');
    // 全局 safe，会话覆盖 full → high 自动 + 审计
    const toFull = resolveToolPolicy({ mode: 'safe', risk: 'high', sessionMode: 'full' });
    assert.equal(toFull.effectiveMode, 'full');
    assert.equal(toFull.action, 'allow');
    assert.equal(toFull.audit, true);
    // 无覆盖时回退全局
    assert.equal(resolveToolPolicy({ mode: 'safe', risk: 'low', sessionMode: null }).effectiveMode, 'safe');
});

test('buildAuditEntry 字段归一且参数预览截断', () => {
    const entry = buildAuditEntry({ name: 'fs_write', risk: 'high', mode: 'full', sessionId: 's1', arguments: { a: 1 } });
    assert.match(entry.id, /^aud_/);
    assert.equal(entry.tool, 'fs_write');
    assert.equal(entry.risk, 'high');
    assert.equal(entry.mode, 'full');
    assert.equal(entry.sessionId, 's1');
    assert.equal(entry.decision, 'auto-allowed');
    assert.match(entry.argumentsPreview, /"a":1/);
});

// ---------- ApprovalService 集成 ----------

test('safe 档：低危也进入审批，UI 允许后放行', async () => {
    const { ctx, approval } = setup({ permissionMode: PERMISSION_MODES.SAFE });
    let captured = null;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => { captured = req; });
    const p = approval.request({ name: 'echo', risk: 'low', arguments: {} });
    assert.ok(captured, 'safe 档低危应发出审批请求');
    assert.equal(captured.mode, 'safe');
    assert.equal(approval.resolve(captured.requestId, APPROVAL_DECISIONS.ALLOWED_ONCE), true);
    assert.equal(await p, APPROVAL_DECISIONS.ALLOWED_ONCE);
});

test('standard 档：低危自动放行且不发审批事件', async () => {
    const { ctx, approval } = setup({ permissionMode: PERMISSION_MODES.STANDARD });
    let emitted = false;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, () => { emitted = true; });
    const d = await approval.request({ name: 'echo', risk: 'low', arguments: {} });
    assert.equal(d, APPROVAL_DECISIONS.ALLOWED_ONCE);
    assert.equal(emitted, false);
});

test('full 档：高危自动放行 + 审计事件 + 会话持久化', async () => {
    const { ctx, approval } = setup({ permissionMode: PERMISSION_MODES.FULL });
    const session = fakeSession('s1');
    const audits = [];
    ctx.on(APPROVAL_EVENTS.APPROVAL_AUDIT, (e) => audits.push(e));

    const d = await approval.request({ name: 'fs_write', risk: 'high', session, arguments: { path: '/x' } });
    assert.equal(d, APPROVAL_DECISIONS.ALLOWED_ONCE);
    assert.equal(approval.auditLog.length, 1);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].tool, 'fs_write');
    assert.equal(audits[0].risk, 'high');
    // 审计追加到会话事件（持久化，不进模型历史）
    assert.equal(session.appended.length, 1);
    assert.equal(session.appended[0].type, SESSION_EVENTS.APPROVAL_AUDIT);
    assert.equal(session.appended[0].data.tool, 'fs_write');
});

test('full 档：中危审计、低危不审计', async () => {
    const { approval } = setup({ permissionMode: PERMISSION_MODES.FULL });
    await approval.request({ name: 'st_call', risk: 'medium', arguments: {} });
    await approval.request({ name: 'echo', risk: 'low', arguments: {} });
    assert.equal(approval.auditLog.length, 1);
    assert.equal(approval.auditLog[0].risk, 'medium');
});

test('逐会话覆盖：全局 standard，会话 safe 时低危需审批', async () => {
    const { ctx, approval } = setup({ permissionMode: PERMISSION_MODES.STANDARD });
    approval.setSessionMode('s1', 'safe');
    assert.equal(approval.getSessionMode('s1'), 'safe');
    assert.equal(approval.getSessionMode('s2'), 'standard');

    let captured = null;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => { captured = req; });
    const p = approval.request({ name: 'echo', risk: 'low', session: { id: 's1' } });
    assert.ok(captured, '会话覆盖 safe 应使低危进入审批');
    assert.equal(captured.mode, 'safe');
    approval.resolve(captured.requestId, APPROVAL_DECISIONS.ALLOWED_ONCE);
    assert.equal(await p, APPROVAL_DECISIONS.ALLOWED_ONCE);

    // 清除覆盖后回退全局 standard（低危自动）
    approval.clearSessionMode('s1');
    assert.equal(approval.getSessionMode('s1'), 'standard');
    const d = await approval.request({ name: 'echo', risk: 'low', session: { id: 's1' } });
    assert.equal(d, APPROVAL_DECISIONS.ALLOWED_ONCE);
});

test('configure 切换模式即时生效（standard→safe）', async () => {
    const { ctx, approval } = setup({ permissionMode: PERMISSION_MODES.STANDARD });
    assert.equal(await approval.request({ name: 'echo', risk: 'low' }), APPROVAL_DECISIONS.ALLOWED_ONCE);

    approval.configure({ permissionMode: PERMISSION_MODES.SAFE });
    assert.equal(approval.permissionMode, 'safe');
    let captured = null;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => { captured = req; });
    const p = approval.request({ name: 'echo', risk: 'low' });
    assert.ok(captured, '切换 safe 后低危应进入审批');
    approval.resolve(captured.requestId, APPROVAL_DECISIONS.ALLOWED_ONCE);
    assert.equal(await p, APPROVAL_DECISIONS.ALLOWED_ONCE);
});

test('getAuditLog 支持按会话过滤与 limit', async () => {
    const { approval } = setup({ permissionMode: PERMISSION_MODES.FULL, auditLimit: 50 });
    await approval.request({ name: 'a', risk: 'high', session: fakeSession('s1') });
    await approval.request({ name: 'b', risk: 'high', session: fakeSession('s2') });
    await approval.request({ name: 'c', risk: 'medium', session: fakeSession('s1') });
    assert.equal(approval.getAuditLog().length, 3);
    assert.equal(approval.getAuditLog({ sessionId: 's1' }).length, 2);
    assert.equal(approval.getAuditLog({ limit: 1 }).length, 1);
});

test('旧装配兼容：不传 permissionMode 时 autoApproveLow:false 仍使低危进入审批', async () => {
    const { ctx, approval } = setup({ autoApproveLow: false, defaultDenyHigh: true });
    let captured = null;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, (req) => { captured = req; });
    const p = approval.request({ name: 'echo', risk: 'low' });
    assert.ok(captured);
    approval.resolve(captured.requestId, APPROVAL_DECISIONS.ALLOWED_ONCE);
    assert.equal(await p, APPROVAL_DECISIONS.ALLOWED_ONCE);
});
