// tests/dsh-goal.test.js — v0.56.0 长期目标子系统
// 覆盖：纯函数校验 / 事件溯源 fold（CAS、阶段转换、round 归属、墓碑、严格解码）/
//       GoalService 生命周期与事件 / pre-step 瞬态注入 / goal_get·goal 工具路由 /
//       持久化往返 / mountDsh 接线 / /goal 命令解析与渲染。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore, Session } from '../src/dsh/session.js';
import { ToolsService } from '../src/dsh/tools.js';
import {
    GoalService, GoalError, GOAL_ERROR_CODES, foldGoal, parseGoalCommand, renderGoalCommandResult,
    normalizeGoalConfig, resolveObjective, resolveBlockReason, resolveMaxGoalRounds,
    buildGoalContextNotice, goalValueForTool,
} from '../src/dsh/goal.js';
import { registerGoalTools } from '../src/tools/goal.js';
import { mountDsh } from '../src/dsh/index.js';
import { SESSION_EVENTS, GOAL_EVENTS, AGENT_EVENTS } from '../src/dsh/events.js';

function setup(config = {}) {
    const ctx = createContext({ name: 'test-goal' });
    ctx.plugin(SessionStore);
    ctx.plugin(GoalService, config);
    const session = ctx.sessions.create();
    return { ctx, goal: ctx.goals, session };
}

function setupTools(config = {}) {
    const ctx = createContext({ name: 'test-goal-tools' });
    ctx.plugin(SessionStore);
    ctx.plugin(ToolsService);
    ctx.plugin(GoalService, config);
    registerGoalTools(ctx);
    const session = ctx.sessions.create();
    return { ctx, goal: ctx.goals, session };
}

/* ---------------- 纯函数校验 ---------------- */

test('resolveObjective / resolveMaxGoalRounds / resolveBlockReason 规范化与拒绝', () => {
    assert.equal(resolveObjective('  推进目标  '), '推进目标');
    assert.throws(() => resolveObjective('   '), /非空/);
    assert.equal(resolveMaxGoalRounds(12), 12);
    assert.equal(resolveMaxGoalRounds(undefined, 64), 64);
    assert.throws(() => resolveMaxGoalRounds(0), /正安全整数/);
    assert.throws(() => resolveMaxGoalRounds(1.5), /正安全整数/);
    const reason = resolveBlockReason({ code: 'missing-api-key', message: '  缺密钥  ' });
    assert.equal(reason.code, 'missing-api-key');
    assert.equal(reason.message, '缺密钥');
});

test('resolveBlockReason 拒绝非法 code / 空 message；message 自动 trim 归一', () => {
    assert.throws(() => resolveBlockReason({ code: 'Bad_Code', message: 'x' }), /lower-kebab-case/);
    assert.throws(() => resolveBlockReason({ code: 'ok', message: '   ' }), /非空/);
    assert.throws(() => resolveBlockReason('not-object'), /lower-kebab-case/);
    const reason = resolveBlockReason({ code: 'ok', message: ' 带空格 ' });
    assert.equal(reason.message, '带空格');
});

test('normalizeGoalConfig 坏值回退默认', () => {
    const cfg = normalizeGoalConfig({ defaultMaxRounds: -1, blockedAfterRounds: 'x', injectContext: false });
    assert.equal(cfg.defaultMaxRounds, 256);
    assert.equal(cfg.blockedAfterRounds, 0);
    assert.equal(cfg.injectContext, false);
    assert.equal(cfg.enabled, true);
});

/* ---------------- 服务生命周期 ---------------- */

test('create → get：建立 active 目标并 arm，revision=1', () => {
    const { goal, session } = setup();
    const view = goal.create(session, { objective: '完成移植', maxGoalRounds: 10 });
    assert.equal(view.phase, 'active');
    assert.equal(view.revision, 1);
    assert.equal(view.roundsStarted, 0);
    assert.equal(view.maxGoalRounds, 10);
    assert.equal(view.activation, 'armed');
    assert.equal(goal.get(session).objective, '完成移植');
});

test('create 拒绝重复未完成目标；complete 后允许新建', () => {
    const { goal, session } = setup();
    const a = goal.create(session, { objective: 'A' });
    assert.throws(() => goal.create(session, { objective: 'B' }), /已处于 active/);
    goal.complete(session, { id: a.id, revision: a.revision });
    const b = goal.create(session, { objective: 'B' });
    assert.equal(b.phase, 'active');
    assert.notEqual(b.id, a.id);
});

test('edit 局部更新 objective/轮次，不改 phase；无字段拒绝', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: '旧目标', maxGoalRounds: 5 });
    const next = goal.edit(session, { id: v.id, revision: v.revision }, { objective: '新目标', maxGoalRounds: 20 });
    assert.equal(next.revision, 2);
    assert.equal(next.objective, '新目标');
    assert.equal(next.maxGoalRounds, 20);
    assert.equal(next.phase, 'active');
    assert.throws(() => goal.edit(session, { id: v.id, revision: 2 }, {}), /需要提供/);
});

test('CAS：陈旧 revision 返回 STALE_REVISION', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: 'X' });
    assert.throws(
        () => goal.pause(session, { id: v.id, revision: 99 }),
        (e) => e instanceof GoalError && e.code === GOAL_ERROR_CODES.STALE_REVISION,
    );
});

test('pause/resume/complete/block/clear 状态机与 activation 边沿', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: 'Y', maxGoalRounds: 3 });
    // active → pause
    const p = goal.pause(session, { id: v.id, revision: v.revision });
    assert.equal(p.phase, 'paused');
    assert.equal(p.activation, 'disarmed');
    // paused 不能再 pause
    assert.throws(() => goal.pause(session, { id: v.id, revision: p.revision }), /不能从 paused/);
    // resume → active armed
    const r = goal.resume(session, { id: v.id, revision: p.revision });
    assert.equal(r.phase, 'active');
    assert.equal(r.activation, 'armed');
    // active+armed 重复 resume 拒绝
    assert.throws(() => goal.resume(session, { id: v.id, revision: r.revision }), /已处于 active/);
    // block（active）带原因
    const b = goal.block(session, { id: r.id, revision: r.revision }, { code: 'missing-key', message: '缺 API 密钥' });
    assert.equal(b.phase, 'blocked');
    assert.equal(b.blockedReason.code, 'missing-key');
    assert.equal(b.activation, 'disarmed');
    // blocked → resume
    const r2 = goal.resume(session, { id: b.id, revision: b.revision });
    assert.equal(r2.phase, 'active');
    // complete
    const c = goal.complete(session, { id: r2.id, revision: r2.revision });
    assert.equal(c.phase, 'complete');
    assert.equal(c.activation, 'disarmed');
    // complete 不能 pause
    assert.throws(() => goal.pause(session, { id: c.id, revision: c.revision }), /不能从 complete/);
    // 重新 create 后 clear 墓碑
    const v2 = goal.create(session, { objective: 'Z' });
    const tomb = goal.clear(session, { id: v2.id, revision: v2.revision });
    assert.equal(tomb.revision, v2.revision + 1);
    assert.equal(goal.get(session), undefined);
    // clear 无当前目标拒绝
    assert.throws(() => goal.clear(session, { id: v2.id, revision: tomb.revision }), /没有目标/);
});

test('resume 轮次预算耗尽拒绝（需先 edit 提高上限）', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: '预算', maxGoalRounds: 1 });
    // 模拟一轮已用（fold 回放 goal 归属 user/message）
    session.append(SESSION_EVENTS.USER_MESSAGE, { source: { kind: 'goal', goalId: v.id, revision: v.revision, round: 1 } });
    const paused = goal.pause(session, { id: v.id, revision: v.revision });
    assert.throws(() => goal.resume(session, { id: v.id, revision: paused.revision }), /耗尽/);
    const edited = goal.edit(session, { id: v.id, revision: paused.revision }, { maxGoalRounds: 5 });
    const resumed = goal.resume(session, { id: v.id, revision: edited.revision });
    assert.equal(resumed.phase, 'active');
});

test('block 仅 active 且需要合法原因', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: 'B' });
    goal.pause(session, { id: v.id, revision: v.revision });
    assert.throws(() => goal.block(session, { id: v.id, revision: 2 }, { code: 'x', message: 'y' }), /只有 active/);
    // 非法 code 在 active 目标上拒绝
    const s2 = setup();
    const v2 = s2.goal.create(s2.session, { objective: 'B2' });
    assert.throws(() => s2.goal.block(s2.session, { id: v2.id, revision: v2.revision }, { code: 'Bad', message: 'y' }), /lower-kebab-case/);
});

test('emit goal/changed 实时事件（含 session 与 operation）', () => {
    const { ctx, goal, session } = setup();
    const events = [];
    ctx.on(GOAL_EVENTS.GOAL_CHANGED, (p) => events.push(p));
    const v = goal.create(session, { objective: 'E' });
    goal.pause(session, { id: v.id, revision: v.revision });
    assert.equal(events.length, 2);
    assert.equal(events[0].change.operation, 'create');
    assert.equal(events[0].session, session);
    assert.equal(events[1].change.operation, 'pause');
    assert.equal(events[1].change.ref.revision, 2);
});

test('configure 热更新配置', () => {
    const { goal } = setup({ defaultMaxRounds: 8 });
    assert.equal(goal.config.defaultMaxRounds, 8);
    goal.configure({ defaultMaxRounds: 32, injectContext: false });
    assert.equal(goal.config.defaultMaxRounds, 32);
    assert.equal(goal.config.injectContext, false);
});

/* ---------------- 事件溯源 fold / 持久化 ---------------- */

test('goal/change 随 session JSON 持久化并回放；不进模型历史', () => {
    const { goal, session } = setup();
    goal.create(session, { objective: '持久目标' });
    const json = JSON.parse(JSON.stringify(session.toJSON()));
    const restored = Session.fromStored(json);
    const view = goal.get(restored);
    assert.equal(view.objective, '持久目标');
    assert.equal(view.phase, 'active');
    // log-only：goal/change 不在 deriveMessages 白名单
    const msgs = session.deriveMessages();
    assert.ok(!msgs.some((m) => JSON.stringify(m).includes('持久目标')));
});

test('foldGoal 严格回放 clear 墓碑与多操作', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: 'F' });
    goal.edit(session, { id: v.id, revision: 1 }, { objective: 'F2' });
    goal.complete(session, { id: v.id, revision: 2 });
    const fold = foldGoal(session.events);
    assert.equal(fold.goal.phase, 'complete');
    assert.equal(fold.goal.objective, 'F2');
    assert.equal(fold.goal.revision, 3);
    // 清除后 fold 无 goal
    const v2 = goal.create(session, { objective: 'F3' });
    goal.clear(session, { id: v2.id, revision: v2.revision });
    const fold2 = foldGoal(session.events);
    assert.equal(fold2.goal, undefined);
    assert.equal(fold2.lastRef.revision, v2.revision + 1);
});

test('foldGoal 拒绝非法 goal 归属 round（缺口 / 超上限 / 错 revision）', () => {
    const { goal, session } = setup();
    const v = goal.create(session, { objective: 'R', maxGoalRounds: 1 });
    // 缺口：直接 round=2
    session.append(SESSION_EVENTS.USER_MESSAGE, { source: { kind: 'goal', goalId: v.id, revision: 1, round: 2 } });
    assert.throws(() => foldGoal(session.events), /下一个获准轮次/);
    // 合法 round=1 后超上限 round=2
    const s2 = setup();
    const v2 = s2.goal.create(s2.session, { objective: 'R2', maxGoalRounds: 1 });
    s2.session.append(SESSION_EVENTS.USER_MESSAGE, { source: { kind: 'goal', goalId: v2.id, revision: 1, round: 1 } });
    s2.session.append(SESSION_EVENTS.USER_MESSAGE, { source: { kind: 'goal', goalId: v2.id, revision: 1, round: 2 } });
    assert.throws(() => foldGoal(s2.session.events), /下一个获准轮次/);
    // 错误 revision
    const s3 = setup();
    const v3 = s3.goal.create(s3.session, { objective: 'R3' });
    s3.session.append(SESSION_EVENTS.USER_MESSAGE, { source: { kind: 'goal', goalId: v3.id, revision: 99, round: 1 } });
    assert.throws(() => foldGoal(s3.session.events), /下一个获准轮次/);
});

test('decodeGoalChange 拒绝未知版本与畸形字段', () => {
    assert.throws(() => foldGoal([{ type: SESSION_EVENTS.GOAL_CHANGE, seq: 1, data: { kind: 'goal/change', version: 99 } }]), /版本/);
    assert.throws(() => foldGoal([{ type: SESSION_EVENTS.GOAL_CHANGE, seq: 1, data: { kind: 'goal/change', version: 1, operation: 'create' } }]), /恰好含/);
});

/* ---------------- pre-step 上下文注入 ---------------- */

async function runPreStep(ctx, payload) {
    return ctx.waterfall(AGENT_EVENTS.AGENT_PRE_STEP, payload, async (p) => p);
}

test('pre-step：active 目标在 step=1 注入瞬态上下文，step=2 不重复', async () => {
    const { ctx, goal, session } = setup();
    goal.create(session, { objective: '注入目标' });
    const base = { agent: { session }, messages: [{ role: 'user', content: 'hi' }] };
    const out1 = await runPreStep(ctx, { ...base, step: 1 });
    assert.equal(out1.messages.length, 2);
    assert.equal(out1.messages[1].__stdshGuard, 'goal-context');
    assert.ok(out1.messages[1].content.includes('注入目标'));
    const out2 = await runPreStep(ctx, { ...base, step: 2 });
    assert.equal(out2.messages.length, 1);
});

test('pre-step：无目标 / injectContext=false / enabled=false 均不注入', async () => {
    const { ctx, session } = setup();
    const out = await runPreStep(ctx, { agent: { session }, step: 1, messages: [] });
    assert.equal(out.messages.length, 0);

    const a = setup({ injectContext: false });
    a.goal.create(a.session, { objective: 'X' });
    const outA = await runPreStep(a.ctx, { agent: { session: a.session }, step: 1, messages: [] });
    assert.equal(outA.messages.length, 0);

    const b = setup({ enabled: false });
    b.goal.create(b.session, { objective: 'Y' });
    const outB = await runPreStep(b.ctx, { agent: { session: b.session }, step: 1, messages: [] });
    assert.equal(outB.messages.length, 0);
});

test('pre-step：paused/complete 不注入；dispose 后移除监听', async () => {
    const { ctx, goal, session } = setup();
    const v = goal.create(session, { objective: 'P' });
    goal.pause(session, { id: v.id, revision: v.revision });
    const out = await runPreStep(ctx, { agent: { session }, step: 1, messages: [] });
    assert.equal(out.messages.length, 0);

    const { ctx: ctx2, goal: goal2, session: s2 } = setup();
    const v2 = goal2.create(s2, { objective: 'D' });
    goal2.dispose();
    const out2 = await runPreStep(ctx2, { agent: { session: s2 }, step: 1, messages: [] });
    assert.equal(out2.messages.length, 0);
    assert.ok(v2.id);
});

/* ---------------- 工具路由 ---------------- */

test('goal_get 只读：空目标返回 {goal:null}；create 后可读', async () => {
    const { ctx, session } = setupTools();
    const get = ctx.tools.get('goal_get');
    assert.equal(get.risk, 'low');
    const empty = await get.execute({ action: 'get' }, { session });
    assert.equal(empty.ok, true);
    assert.equal(empty.goal, null);
    const write = ctx.tools.get('goal');
    assert.equal(write.risk, 'high');
    const created = await write.execute({ action: 'create', objective: '工具目标' }, { session });
    assert.equal(created.ok, true);
    assert.equal(created.goal.phase, 'active');
    const after = await get.execute({}, { session });
    assert.equal(after.goal.objective, '工具目标');
});

test('goal 写工具：pause 路由 + CAS 错误结构化返回', async () => {
    const { ctx, session } = setupTools();
    const write = ctx.tools.get('goal');
    const created = await write.execute({ action: 'create', objective: 'P' }, { session });
    const paused = await write.execute(
        { action: 'pause', goal_id: created.goal.id, revision: created.goal.revision }, { session });
    assert.equal(paused.ok, true);
    assert.equal(paused.goal.phase, 'paused');
    const stale = await write.execute(
        { action: 'pause', goal_id: created.goal.id, revision: 1 }, { session });
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'GOAL_STALE_REVISION');
});

test('goal 工具：block 阈值拦截（配置>0 且轮次不足），归零后放行', async () => {
    const { ctx, goal, session } = setupTools({ blockedAfterRounds: 3 });
    const write = ctx.tools.get('goal');
    const created = await write.execute({ action: 'create', objective: 'B' }, { session });
    const blocked = await write.execute({
        action: 'block', goal_id: created.goal.id, revision: created.goal.revision,
        blocked_reason: { code: 'missing-key', message: '缺密钥' },
    }, { session });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'GOAL_TOOL_BLOCK_THRESHOLD');
    assert.equal(goal.get(session).phase, 'active');
    goal.configure({ blockedAfterRounds: 0 });
    const ok = await write.execute({
        action: 'block', goal_id: created.goal.id, revision: created.goal.revision,
        blocked_reason: { code: 'missing-key', message: '缺密钥' },
    }, { session });
    assert.equal(ok.ok, true);
    assert.equal(ok.goal.phase, 'blocked');
    assert.equal(ok.goal.blockedReason.code, 'missing-key');
});

test('goal 工具：缺 session / 未知 action 安全返回', async () => {
    const { ctx } = setupTools();
    const write = ctx.tools.get('goal');
    const noSession = await write.execute({ action: 'create', objective: 'X' }, {});
    assert.equal(noSession.ok, false);
    assert.equal(noSession.error, 'GOAL_SESSION_MISSING');
    const { session } = setupTools();
    const bad = await write.execute({ action: 'frobnicate' }, { session });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'GOAL_INVALID_ACTION');
});

/* ---------------- mountDsh 接线 ---------------- */

test('mountDsh 默认注册 goal_get/goal；goalTool:false 时仅不注册工具', () => {
    const ctx = mountDsh(createContext({ name: 'm1' }));
    assert.ok(ctx.goals);
    assert.ok(ctx.tools.get('goal'));
    assert.ok(ctx.tools.get('goal_get'));
    assert.equal(ctx.tools.get('goal').risk, 'high');
    assert.equal(ctx.tools.get('goal_get').risk, 'low');

    const ctx2 = mountDsh(createContext({ name: 'm2' }), { goalTool: false });
    assert.ok(ctx2.goals);
    assert.equal(ctx2.tools.get('goal'), null);
    assert.equal(ctx2.tools.get('goal_get'), null);
});

/* ---------------- 命令解析 / 渲染 ---------------- */

test('parseGoalCommand 语法覆盖', () => {
    assert.deepEqual(parseGoalCommand(''), { kind: 'show' });
    assert.equal(parseGoalCommand('做个目标').kind, 'create');
    assert.equal(parseGoalCommand('做个目标').objective, '做个目标');
    assert.deepEqual(parseGoalCommand('edit 新描述'), { kind: 'edit', objective: '新描述' });
    assert.equal(parseGoalCommand('edit').kind, 'invalid-edit');
    assert.equal(parseGoalCommand('pause').kind, 'pause');
    assert.equal(parseGoalCommand('resume').kind, 'resume');
    assert.equal(parseGoalCommand('complete').kind, 'complete');
    assert.equal(parseGoalCommand('clear').kind, 'clear');
    // editxxx 不被误判为 edit 命令
    assert.equal(parseGoalCommand('editxxx').kind, 'create');
});

test('renderGoalCommandResult 含状态/目标/轮次/命令；无目标给用法', () => {
    const view = {
        id: 'g1', revision: 2, objective: '命令目标', phase: 'active',
        roundsStarted: 3, maxGoalRounds: 10, activation: 'armed',
    };
    const text = renderGoalCommandResult('🎯 当前目标', view);
    assert.ok(text.includes('命令目标'));
    assert.ok(text.includes('进行中'));
    assert.ok(text.includes('3/10'));
    assert.ok(text.includes('/goal'));
    const empty = renderGoalCommandResult('🎯 当前目标', undefined);
    assert.ok(empty.includes('没有设定长期目标'));
});

test('buildGoalContextNotice 与 goalValueForTool 投影', () => {
    const view = { id: 'g', revision: 1, objective: '上下文目标', phase: 'active', roundsStarted: 0, maxGoalRounds: 8, activation: 'armed' };
    const notice = buildGoalContextNotice(view);
    assert.ok(notice.includes('<goal_context>'));
    assert.ok(notice.includes('上下文目标'));
    const value = goalValueForTool(view);
    assert.equal(value.goal.id, 'g');
    assert.equal(value.goal.phase, 'active');
    assert.equal(value.activation, 'armed');
    assert.deepEqual(goalValueForTool(undefined), { goal: null });
});
