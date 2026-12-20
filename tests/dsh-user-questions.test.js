// tests/dsh-user-questions.test.js — 通用澄清提问服务 / 纯函数 / ask_user_question 工具管线
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import { ApprovalService } from '../src/dsh/approval.js';
import {
    UserQuestionsService,
    QUESTION_INTENTS,
    QUESTION_RESOLVE_KINDS,
    normalizeQuestion,
    validateQuestions,
    normalizeAnswers,
    projectUserQuestions,
    buildQuestionRequest,
    isQuestionTimedOut,
    formatAnswersForModel,
} from '../src/dsh/user-questions.js';
import { registerAskUserTool, ASK_USER_TOOL_NAME } from '../src/tools/ask-user.js';
import { USER_QUESTIONS_EVENTS, APPROVAL_EVENTS } from '../src/dsh/events.js';

function setup(config = {}) {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const questions = new UserQuestionsService(ctx, config);
    return { ctx, tools, questions };
}

/* ------------------------------- 纯函数：归一/校验 ------------------------------- */

test('normalizeQuestion 缺省 id、字符串选项、intent 非法回退', () => {
    const q = normalizeQuestion({ question: ' 选哪个？ ', options: ['A', { label: 'B', description: '第二项' }], intent: 'weird' }, 0);
    assert.equal(q.id, 'q_1');
    assert.equal(q.question, '选哪个？');
    assert.equal(q.options.length, 2);
    assert.equal(q.options[0].label, 'A');
    assert.equal(q.options[1].description, '第二项');
    assert.equal(q.intent, QUESTION_INTENTS.GENERAL);
    assert.equal(q.multiSelect, false);
});

test('normalizeQuestion 支持 multi_select 别名与 plan-review 意图', () => {
    const q = normalizeQuestion({ question: '计划？', multi_select: true, intent: 'plan-review' }, 2);
    assert.equal(q.id, 'q_3');
    assert.equal(q.multiSelect, true);
    assert.equal(q.intent, QUESTION_INTENTS.PLAN_REVIEW);
});

test('normalizeQuestion 缺少 question 抛错', () => {
    assert.throws(() => normalizeQuestion({ options: ['A'] }, 0), /question/);
});

test('validateQuestions 空数组 / 重复 id / 超量', () => {
    assert.equal(validateQuestions([]).ok, false);
    const dup = validateQuestions([{ id: 'x', question: 'a' }, { id: 'x', question: 'b' }]);
    assert.equal(dup.ok, false);
    assert.match(dup.errors.join(';'), /重复/);
    const tooMany = validateQuestions(Array.from({ length: 9 }, (_, i) => ({ question: `q${i}` })));
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.errors.join(';'), /最多/);
    const ok = validateQuestions([{ question: 'a' }, { question: 'b', options: ['x'] }]);
    assert.equal(ok.ok, true);
    assert.equal(ok.questions.length, 2);
});

/* ------------------------------- 纯函数：答案归一 ------------------------------- */

test('normalizeAnswers 多选保留合法项、过滤非法、去重保序、custom trim', () => {
    const qs = validateQuestions([{ id: 'q1', question: '选', multiSelect: true, options: ['A', 'B'] }]).questions;
    const { answers } = normalizeAnswers(qs, { q1: { selected: ['B', 'A', 'X', 'A'], custom: ' 补充 ' } });
    assert.deepEqual(answers[0].selected, ['B', 'A']);
    assert.equal(answers[0].custom, '补充');
});

test('normalizeAnswers 单选只保留第一个合法选项', () => {
    const qs = validateQuestions([{ id: 'q1', question: '选', options: ['A', 'B'] }]).questions;
    const { answers } = normalizeAnswers(qs, { q1: { selected: ['B', 'A'] } });
    assert.deepEqual(answers[0].selected, ['B']);
});

test('normalizeAnswers 支持数组与简写 id->label，未答题补空', () => {
    const qs = validateQuestions([{ id: 'q1', question: 'a', options: ['A'] }, { id: 'q2', question: 'b' }]).questions;
    const { answers } = normalizeAnswers(qs, [{ id: 'q1', selected: ['A'] }]);
    assert.equal(answers.length, 2);
    assert.deepEqual(answers[0].selected, ['A']);
    assert.deepEqual(answers[1].selected, []);
    const shorthand = normalizeAnswers(qs, { q1: 'A' });
    assert.deepEqual(shorthand.answers[0].selected, ['A']);
});

/* ------------------------------- 纯函数：请求/超时/投影/格式化 ------------------------------- */

test('buildQuestionRequest 生成唯一 requestId 与超时；非法抛错', () => {
    const r1 = buildQuestionRequest({ questions: [{ question: 'a' }], timeoutMs: 1000, now: 1000 });
    const r2 = buildQuestionRequest({ questions: [{ question: 'a' }], timeoutMs: 1000, now: 1000 });
    assert.notEqual(r1.requestId, r2.requestId);
    assert.equal(r1.timeoutMs, 1000);
    assert.throws(() => buildQuestionRequest({ questions: [] }), /非空/);
});

test('isQuestionTimedOut 边界', () => {
    const req = { createdAt: 1000, timeoutMs: 500 };
    assert.equal(isQuestionTimedOut(req, 1499), false);
    assert.equal(isQuestionTimedOut(req, 1500), true);
    assert.equal(isQuestionTimedOut({ createdAt: 1, timeoutMs: 0 }, 9999), false);
});

test('projectUserQuestions 折叠 active/settled', () => {
    const events = [
        { type: 'user-questions/request', data: { requestId: 'r1', questions: [] } },
        { type: 'user-questions/resolved', data: { requestId: 'r1', kind: 'answered' } },
        { type: 'user-questions/request', data: { requestId: 'r2' } },
        { type: 'user-questions/cancelled', data: { requestId: 'r3' } },
    ];
    const proj = projectUserQuestions(events);
    assert.equal(proj.active.length, 1);
    assert.equal(proj.active[0].requestId, 'r2');
    assert.equal(proj.settled.length, 2);
    assert.equal(proj.settled[1].resolution.kind, 'cancelled');
});

test('formatAnswersForModel 各结算种类', () => {
    const answered = formatAnswersForModel({
        kind: 'answered',
        questions: [{ id: 'q1', question: '选哪个' }],
        answers: [{ id: 'q1', selected: ['A'], custom: '' }],
    });
    assert.equal(answered.ok, true);
    assert.match(answered.summary, /选哪个.*A/);

    for (const kind of ['skipped', 'timed-out', 'cancelled', 'unavailable']) {
        const r = formatAnswersForModel({ kind, questions: [], answers: [] });
        assert.equal(r.ok, false);
        assert.equal(r.code, kind);
    }
});

/* ------------------------------- 服务：挂起/结算/兜底/超时 ------------------------------- */

test('无 UI 监听器时 ask 安全返回 unavailable（不挂起）', async () => {
    const { questions } = setup();
    const r = await questions.ask({ questions: [{ question: 'q?', options: ['a'] }] });
    assert.equal(r.kind, QUESTION_RESOLVE_KINDS.UNAVAILABLE);
    assert.equal(questions.pending.size, 0);
});

test('有 UI 监听器时 emit request，resolve 回灌归一化答案', async () => {
    const { ctx, questions } = setup();
    let captured = null;
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, (req) => { captured = req; });
    const p = questions.ask({ questions: [{ id: 'q1', question: '选', options: ['A', 'B'], multiSelect: true }] });
    assert.ok(captured, '应发出 user-questions/request');
    assert.equal(captured.questions[0].id, 'q1');
    assert.equal(questions.resolve(captured.requestId, { q1: { selected: ['B', 'A', 'X'], custom: ' 补充 ' } }), true);
    const r = await p;
    assert.equal(r.kind, 'answered');
    assert.deepEqual(r.answers[0].selected, ['B', 'A']);
    assert.equal(r.answers[0].custom, '补充');
});

test('skip 结算 skipped；cancelAll 清理全部挂起', async () => {
    const { ctx, questions } = setup();
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, () => { /* 模拟 UI 挂监听但不操作 */ });
    const p1 = questions.ask({ questions: [{ question: 'a' }] });
    const p2 = questions.ask({ questions: [{ question: 'b' }] });
    await Promise.resolve();
    assert.equal(questions.pending.size, 2);
    assert.equal(questions.skip('not-exist'), false);
    questions.cancelAll('stop');
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.kind, 'cancelled');
    assert.equal(r2.kind, 'cancelled');
    assert.equal(questions.pending.size, 0);
});

test('超时后结算 timed-out', async () => {
    const { ctx, questions } = setup({ defaultTimeoutMs: 20 });
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, () => { });
    const r = await questions.ask({ questions: [{ question: 'q' }] });
    assert.equal(r.kind, 'timed-out');
});

test('非法问题参数返回 invalid 且不挂起', async () => {
    const { questions } = setup();
    const r = await questions.ask({ questions: [] });
    assert.equal(r.kind, 'invalid');
    assert.equal(questions.pending.size, 0);
});

/* ------------------------------- 工具管线端到端 ------------------------------- */

test('ask_user_question 工具经服务返回答案（tools.execute 端到端）', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const questions = new UserQuestionsService(ctx);
    registerAskUserTool(ctx);
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, (req) => {
        questions.resolve(req.requestId, { q1: { selected: ['A'] } });
    });
    const out = await tools.execute(
        [{ name: ASK_USER_TOOL_NAME, arguments: { questions: [{ id: 'q1', question: '选', options: ['A', 'B'] }] } }],
        { session: { id: 's1' } },
    );
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.ok, true);
    assert.match(out[0].result.summary, /A/);
});

test('interactive 工具不被 approval 管线二次审批', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    new ApprovalService(ctx, { autoApproveLow: false });
    const questions = new UserQuestionsService(ctx);
    registerAskUserTool(ctx);
    let approvalRequests = 0;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, () => { approvalRequests += 1; });
    ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, (req) => {
        questions.resolve(req.requestId, { q1: { selected: ['A'] } });
    });
    const out = await tools.execute([{ name: ASK_USER_TOOL_NAME, arguments: { questions: [{ question: 'q', options: ['A'] }] } }]);
    assert.equal(approvalRequests, 0);
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.ok, true);
});

test('ctx.questions 缺失时工具返回 SERVICE_UNAVAILABLE（不抛错）', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    registerAskUserTool(ctx); // 不挂载 UserQuestionsService
    const out = await tools.execute([{ name: ASK_USER_TOOL_NAME, arguments: { questions: [{ question: 'q' }] } }]);
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.ok, false);
    assert.equal(out[0].result.code, 'SERVICE_UNAVAILABLE');
});

test('工具元数据：low 风险 + interactive + 必填 questions', () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    registerAskUserTool(ctx);
    const t = tools.get(ASK_USER_TOOL_NAME);
    assert.ok(t);
    assert.equal(t.risk, 'low');
    assert.equal(t.interactive, true);
    assert.ok(t.parameters.required.includes('questions'));
    assert.equal(t.timeoutMs >= 60000, true);
});
