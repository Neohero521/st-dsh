// tests/dsh-plan-mode.test.js — P0-6 计划模式闭环
// 覆盖：计划 Markdown 校验、plan/mode 持久事件回放、PlanModeService 策略段、
// exit_plan_mode 工具审批三分支（批准 / 修订 / 放弃）与异常中断、/plan 命令、agent-loop 接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import { UserQuestionsService } from '../src/dsh/user-questions.js';
import { PlanModeService, PLAN_POLICY_ORDER, PLAN_POLICY_TEXT, validatePlanMarkdown } from '../src/dsh/plan-mode.js';
import { SystemPromptService } from '../src/dsh/system-prompt.js';
import { Session } from '../src/dsh/session.js';
import { SESSION_EVENTS, USER_QUESTIONS_EVENTS } from '../src/dsh/events.js';
import {
    registerExitPlanModeTool,
    EXIT_PLAN_MODE_TOOL_NAME,
    PLAN_APPROVE_LABEL,
    PLAN_REVISE_LABEL,
    PLAN_ABANDON_LABEL,
    resolvePlanReviewDecision,
} from '../src/tools/exit-plan-mode.js';
import { createCommandRegistry } from '../src/ui/commands.js';

function setup({ questions = true, planMode = true, systemPrompt = true } = {}) {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const q = questions ? new UserQuestionsService(ctx) : null;
    const pm = planMode ? new PlanModeService(ctx) : null;
    const sp = systemPrompt ? new SystemPromptService(ctx) : null;
    registerExitPlanModeTool(ctx);
    const session = new Session('sess_plan_test', { ctx });
    return { ctx, tools, questions: q, planMode: pm, systemPrompt: sp, session };
}

function mockReview(ctx, questions, answer) {
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, (req) => {
        questions.resolve(req.requestId, { 'plan-review': answer });
    });
}

/* ------------------------------- 纯函数：计划校验 ------------------------------- */

test('validatePlanMarkdown 空 / 空白拒绝', () => {
    assert.equal(validatePlanMarkdown('').ok, false);
    assert.equal(validatePlanMarkdown('   \n\t ').reason, 'empty');
});

test('validatePlanMarkdown 无 Markdown 标题拒绝（missing-heading）', () => {
    const r = validatePlanMarkdown('这是一段普通计划文本，没有标题。');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'missing-heading');
});

test('validatePlanMarkdown 要求 # 后有空白（#标题 不合法）', () => {
    assert.equal(validatePlanMarkdown('#标题').ok, false);
    assert.equal(validatePlanMarkdown('# 标题').ok, true);
    assert.equal(validatePlanMarkdown('## 二级标题').ok, true);
    assert.equal(validatePlanMarkdown('###### 六级标题').ok, true);
});

test('validatePlanMarkdown 标题前允许空行 / 空白，返回 trim 后文本', () => {
    const r = validatePlanMarkdown('\n\n  # 实施计划\n1. 步骤');
    assert.equal(r.ok, true);
    assert.match(r.text, /^# 实施计划/);
});

/* ------------------------------- plan/mode 持久事件 ------------------------------- */

test('新会话默认未激活；setPlanMode 追加事件且 getPlanMode 读取', () => {
    const { session } = setup();
    assert.equal(session.getPlanMode().active, false);
    assert.equal(session.getPlanMode().seq, null);
    const ev = session.setPlanMode(true, { source: 'user' });
    assert.equal(ev.type, SESSION_EVENTS.PLAN_MODE);
    assert.equal(ev.data.active, true);
    assert.equal(session.getPlanMode().active, true);
    assert.equal(session.getPlanMode().source, 'user');
});

test('plan/mode 整值替换：最后一条为准（true→false）', () => {
    const { session } = setup();
    session.setPlanMode(true);
    session.setPlanMode(false, { source: 'exit-approved' });
    const state = session.getPlanMode();
    assert.equal(state.active, false);
    assert.equal(state.source, 'exit-approved');
    assert.equal(session.events.filter(e => e.type === SESSION_EVENTS.PLAN_MODE).length, 2);
});

test('plan/mode 是 log-only：不进入 deriveMessages 模型历史', () => {
    const { session } = setup();
    session.setPlanMode(true);
    session.setPlanMode(false);
    assert.equal(session.deriveMessages().length, 0);
});

test('plan/mode 可从持久化事件日志回放（恢复 / fork 语义）', () => {
    const { session } = setup();
    session.setPlanMode(true);
    session.setPlanMode(false);
    const restored = new Session('sess_plan_test');
    restored.events = JSON.parse(JSON.stringify(session.events));
    restored.seq = session.seq;
    assert.equal(restored.getPlanMode().active, false);
    // 只有激活事件的日志回放为 true
    const s2 = new Session('s2');
    s2.setPlanMode(true);
    const restored2 = new Session('s2');
    restored2.events = JSON.parse(JSON.stringify(s2.events));
    restored2.seq = s2.seq;
    assert.equal(restored2.getPlanMode().active, true);
});

/* ------------------------------- PlanModeService ------------------------------- */

test('PlanModeService 注册 ctx.planMode，getState 精简视图 pending 恒 false', () => {
    const { ctx, planMode, session } = setup();
    assert.ok(ctx.getService('planMode'));
    assert.deepEqual(planMode.getState(session), { active: false, pending: false });
    planMode.setActive(session, true);
    assert.deepEqual(planMode.getState(session), { active: true, pending: false });
});

test('setActive/toggle 切换并写事件；重复同态幂等不追加', () => {
    const { planMode, session } = setup();
    assert.equal(planMode.isActive(session), false);
    planMode.setActive(session, true);
    assert.equal(planMode.isActive(session), true);
    const countAfterOn = session.events.length;
    planMode.setActive(session, true); // 幂等
    assert.equal(session.events.length, countAfterOn);
    planMode.toggle(session);
    assert.equal(planMode.isActive(session), false);
});

test('enabled=false 时 setActive 不写事件', () => {
    const ctx = createContext();
    const pm = new PlanModeService(ctx, { enabled: false });
    const session = new Session('s', { ctx });
    assert.equal(pm.setActive(session, true), null);
    assert.equal(session.getPlanMode().active, false);
});

test('applyPolicy 激活时注册 plan:policy 段 order=50，关闭时移除', () => {
    const { planMode, systemPrompt, session } = setup();
    session.setPlanMode(true);
    planMode.applyPolicy(session);
    const section = systemPrompt.list().find(s => s.name === 'plan:policy');
    assert.ok(section);
    assert.equal(section.order, PLAN_POLICY_ORDER);
    assert.match(section.text, /计划模式已激活/);
    // assemble 输出包含策略文本
    assert.match(systemPrompt.assemble([]), /exit_plan_mode/);
    session.setPlanMode(false);
    planMode.applyPolicy(session);
    assert.equal(systemPrompt.list().find(s => s.name === 'plan:policy'), undefined);
});

test('configure 支持自定义 policyText', () => {
    const ctx = createContext();
    const pm = new PlanModeService(ctx);
    pm.configure({ policyText: '自定义计划指引 XYZ' });
    const session = new Session('s', { ctx });
    session.setPlanMode(true);
    pm.applyPolicy(session);
    const sp = ctx.getService('systemPrompt');
    // 未挂 SystemPromptService 时 applyPolicy 安全返回 false
    assert.equal(pm.applyPolicy(session), false);
    const sp2 = new SystemPromptService(ctx);
    pm.applyPolicy(session);
    assert.match(sp2.assemble([]), /自定义计划指引 XYZ/);
    assert.ok(PLAN_POLICY_TEXT.length > 50);
});

/* ------------------------------- exit_plan_mode 工具 ------------------------------- */

test('工具元数据：low 风险 + interactive + 必填 plan + 长超时', () => {
    const { ctx } = setup();
    const t = ctx.tools.get(EXIT_PLAN_MODE_TOOL_NAME);
    assert.ok(t);
    assert.equal(t.risk, 'low');
    assert.equal(t.interactive, true);
    assert.ok(t.parameters.required.includes('plan'));
    assert.equal(t.timeoutMs >= 60000, true);
});

test('非计划模式调用返回 PLAN_NOT_ACTIVE', async () => {
    const { tools, session } = setup();
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 计划' } }],
        { session },
    );
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.code, 'PLAN_NOT_ACTIVE');
});

test('计划缺标题 / 为空返回 PLAN_INVALID', async () => {
    const { tools, session } = setup();
    session.setPlanMode(true);
    const bad = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '没有标题的计划' } }],
        { session },
    );
    assert.equal(bad[0].result.code, 'PLAN_INVALID');
    const empty = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '   ' } }],
        { session },
    );
    assert.equal(empty[0].result.code, 'PLAN_INVALID');
});

test('批准分支：返回 approved 并退出计划模式（写 plan/mode false）', async () => {
    const { ctx, tools, questions, session } = setup();
    session.setPlanMode(true);
    mockReview(ctx, questions, { selected: [PLAN_APPROVE_LABEL], custom: '' });
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 实施计划\n1. 步骤一' } }],
        { session },
    );
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.ok, true);
    assert.equal(out[0].result.approved, true);
    assert.equal(out[0].result.code, 'PLAN_APPROVED');
    assert.equal(session.getPlanMode().active, false);
});

test('修订分支：PLAN_REVISION_REQUESTED 带反馈，计划模式保持激活', async () => {
    const { ctx, tools, questions, session } = setup();
    session.setPlanMode(true);
    mockReview(ctx, questions, { selected: [PLAN_REVISE_LABEL], custom: '把步骤二拆成两步' });
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 实施计划\n1. 步骤一' } }],
        { session },
    );
    assert.equal(out[0].result.ok, false);
    assert.equal(out[0].result.code, 'PLAN_REVISION_REQUESTED');
    assert.match(out[0].result.message, /把步骤二拆成两步/);
    assert.equal(session.getPlanMode().active, true);
});

test('放弃分支：approved:false + stopTurn:true，计划模式保持激活', async () => {
    const { ctx, tools, questions, session } = setup();
    session.setPlanMode(true);
    mockReview(ctx, questions, { selected: [PLAN_ABANDON_LABEL], custom: '' });
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 实施计划' } }],
        { session },
    );
    assert.equal(out[0].result.ok, true);
    assert.equal(out[0].result.approved, false);
    assert.equal(out[0].result.stopTurn, true);
    assert.equal(out[0].result.code, 'PLAN_ABANDONED');
    assert.equal(session.getPlanMode().active, true);
});

test('未点选项但填了自由文本视为修订；完全无选择视为放弃', async () => {
    const { ctx, tools, questions, session } = setup();
    session.setPlanMode(true);
    // 单一监听器 + 可变答案：同一用例内连续两次评审，第二次切换为「无选择无文本」。
    let answer = { selected: [], custom: '补充意见' };
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, (req) => {
        questions.resolve(req.requestId, { 'plan-review': answer });
    });
    const revise = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 计划' } }],
        { session },
    );
    assert.equal(revise[0].result.code, 'PLAN_REVISION_REQUESTED');

    // 第二次评审：无选择无文本 → 放弃
    answer = { selected: [], custom: '' };
    const abandon = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 计划' } }],
        { session },
    );
    assert.equal(abandon[0].result.code, 'PLAN_ABANDONED');
    assert.equal(abandon[0].result.stopTurn, true);
});

test('评审被取消 / 超时返回 PLAN_REVIEW_INTERRUPTED，不静默退出', async () => {
    const { ctx, tools, questions, session } = setup();
    session.setPlanMode(true);
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, (req) => {
        questions.cancel(req.requestId, 'user-cancel');
    });
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 计划' } }],
        { session },
    );
    assert.equal(out[0].result.ok, false);
    assert.equal(out[0].result.code, 'PLAN_REVIEW_INTERRUPTED');
    assert.equal(session.getPlanMode().active, true);
});

test('ctx.questions 缺失返回 PLAN_REVIEW_UNAVAILABLE（不抛错）', async () => {
    const { tools, session } = setup({ questions: false });
    session.setPlanMode(true);
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 计划' } }],
        { session },
    );
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.code, 'PLAN_REVIEW_UNAVAILABLE');
});

test('ctx.planMode 缺失返回 PLAN_MODE_UNAVAILABLE', async () => {
    const { tools, questions, session } = setup({ planMode: false });
    // 无 PlanModeService，但 session 已激活；工具先检查 ctx.planMode
    session.setPlanMode(true);
    const out = await tools.execute(
        [{ name: EXIT_PLAN_MODE_TOOL_NAME, arguments: { plan: '# 计划' } }],
        { session },
    );
    assert.equal(out[0].result.code, 'PLAN_MODE_UNAVAILABLE');
    assert.ok(questions);
});

test('resolvePlanReviewDecision 纯函数分支', () => {
    assert.equal(resolvePlanReviewDecision({ kind: 'answered', answers: [{ id: 'plan-review', selected: [PLAN_APPROVE_LABEL] }] }).decision, 'approve');
    const rev = resolvePlanReviewDecision({ kind: 'answered', answers: [{ id: 'plan-review', selected: [PLAN_REVISE_LABEL], custom: '改' }] });
    assert.equal(rev.decision, 'revise');
    assert.equal(rev.feedback, '改');
    assert.equal(resolvePlanReviewDecision({ kind: 'answered', answers: [{ id: 'plan-review', selected: [PLAN_ABANDON_LABEL] }] }).decision, 'abandon');
    assert.equal(resolvePlanReviewDecision({ kind: 'cancelled' }).decision, 'interrupted');
    assert.equal(resolvePlanReviewDecision(null).decision, 'interrupted');
});

/* ------------------------------- /plan 命令 ------------------------------- */

test('/plan 命令已注册（含中文别名）并把参数转发给 chatView.planCommand', () => {
    const calls = [];
    const registry = createCommandRegistry({
        ctx: createContext(),
        chatView: { planCommand: (args) => { calls.push(args); return { ok: true }; } },
        getSettings: () => ({}),
        saveSettings: () => {},
        appendSystem: () => {},
    });
    assert.ok(registry.get('plan'));
    assert.ok(registry.get('计划模式'));
    assert.ok(registry.get('计划'));
    assert.equal(registry.execute('/plan off').handled, true);
    assert.equal(calls[0], 'off');
    registry.execute('/plan');
    assert.equal(calls[1], '');
    registry.execute('/plan 帮我先做方案');
    assert.equal(calls[2], '帮我先做方案');
});

/* ------------------------------- agent-loop 接线静态断言 ------------------------------- */

test('agent-loop 每步注入 plan:policy 并识别 stopTurn', () => {
    const src = fs.readFileSync(new URL('../src/dsh/agent-loop.js', import.meta.url), 'utf8');
    assert.match(src, /planMode\?\.applyPolicy/);
    assert.match(src, /stopAfterTools/);
    assert.match(src, /result\.result\.stopTurn/);
});
