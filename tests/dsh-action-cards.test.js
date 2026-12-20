// tests/dsh-action-cards.test.js — P1-8 通用动作卡
// 覆盖：卡片归一/校验、动作与字段归一、提交校验、结果格式化、事件投影、服务挂起/结算/超时/进度、工具管线端到端。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import { ApprovalService } from '../src/dsh/approval.js';
import {
    ActionCardsService,
    ACTION_CARD_KINDS,
    ACTION_CARD_RESOLVE_KINDS,
    validateActionCard,
    normalizeAction,
    normalizeField,
    buildActionCardRequest,
    normalizeCardSubmission,
    formatActionResultForModel,
    projectActionCards,
} from '../src/dsh/action-cards.js';
import { registerActionCardTool, ACTION_CARD_TOOL_NAME } from '../src/tools/action-card.js';
import { ACTION_CARDS_EVENTS, APPROVAL_EVENTS } from '../src/dsh/events.js';

function setup(config = {}) {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const cards = new ActionCardsService(ctx, config);
    return { ctx, tools, cards };
}

/* ------------------------------- 纯函数：归一/校验 ------------------------------- */

test('validateActionCard：缺 title 失败；confirm 自动补 确认/取消', () => {
    assert.equal(validateActionCard({ kind: 'confirm' }).ok, false);
    const { ok, card } = validateActionCard({ title: '删除？', kind: 'confirm' });
    assert.equal(ok, true);
    assert.equal(card.kind, 'confirm');
    assert.deepEqual(card.actions.map((a) => a.id), ['confirm', 'cancel']);
    assert.equal(card.actions[0].style, 'primary');
    assert.equal(card.actions[1].style, 'ghost');
    assert.equal(card.dismissible, true);
});

test('validateActionCard：form 有字段时自动补 submit；choice 无动作无字段报错', () => {
    const form = validateActionCard({ title: '填表', kind: 'form', fields: [{ label: '姓名' }] });
    assert.equal(form.ok, true);
    assert.deepEqual(form.card.actions.map((a) => a.id), ['submit']);

    const empty = validateActionCard({ title: '空', kind: 'choice' });
    assert.equal(empty.ok, false);
    assert.match(empty.errors.join(';'), /actions|fields/);
});

test('validateActionCard：动作/字段 id 重复、select 缺 options、progress clamp', () => {
    const dupAction = validateActionCard({ title: 't', actions: [{ id: 'x', label: 'A' }, { id: 'x', label: 'B' }] });
    assert.equal(dupAction.ok, false);
    assert.match(dupAction.errors.join(';'), /动作 id 重复/);

    const dupField = validateActionCard({ title: 't', fields: [{ id: 'x', label: 'A' }, { id: 'x', label: 'B' }] });
    assert.equal(dupField.ok, false);
    assert.match(dupField.errors.join(';'), /字段 id 重复/);

    const badSelect = validateActionCard({ title: 't', fields: [{ label: '选', type: 'select' }] });
    assert.equal(badSelect.ok, false);
    assert.match(badSelect.errors.join(';'), /options/);

    const prog = validateActionCard({ title: 't', kind: 'progress', progress: { current: 9, total: 3, label: 'p' } });
    assert.equal(prog.ok, true);
    assert.equal(prog.card.progress.current, 3);
    assert.equal(prog.card.progress.total, 3);
});

test('normalizeAction：字符串简写、对象样式白名单、缺省 id/value', () => {
    const a = normalizeAction('  确认 ', 0);
    assert.equal(a.id, 'a_1');
    assert.equal(a.label, '确认');
    assert.equal(a.value, '确认');
    assert.equal(a.style, 'default');

    const b = normalizeAction({ label: '危险', style: 'weird', value: 42 }, 2);
    assert.equal(b.id, '危险'); // 缺省 id 取 label
    assert.equal(b.style, 'default');
    assert.equal(b.value, 42);
});

test('normalizeField：类型/select options/default/number 边界', () => {
    const f = normalizeField({ id: 'f1', label: '数量', type: 'number', default: '3', min: 0, max: 10 }, 0);
    assert.equal(f.type, 'number');
    assert.equal(f.default, 3);
    assert.equal(f.min, 0);
    assert.equal(f.max, 10);

    const s = normalizeField({ label: '等级', type: 'select', options: ['低', { label: '高', value: 'H' }] }, 1);
    assert.equal(s.options.length, 2);
    assert.deepEqual(s.options[0], { label: '低', value: '低' });
    assert.equal(s.options[1].value, 'H');

    const c = normalizeField({ label: '同意', type: 'checkbox', default: true }, 2);
    assert.equal(c.default, true);
});

test('buildActionCardRequest：唯一 requestId、timeout 优先级、非法抛错', () => {
    const r1 = buildActionCardRequest({ card: { title: 't', actions: [{ label: 'A' }] }, timeoutMs: 1000, now: 1000 });
    const r2 = buildActionCardRequest({ card: { title: 't', actions: [{ label: 'A' }] }, timeoutMs: 1000, now: 1000 });
    assert.notEqual(r1.requestId, r2.requestId);
    assert.equal(r1.timeoutMs, 1000);
    assert.equal(r1.title, 't');
    assert.throws(() => buildActionCardRequest({ card: { title: '' } }), /title/);

    const r3 = buildActionCardRequest({ card: { title: 't', actions: [{ label: 'A' }], timeoutMs: 500 }, timeoutMs: 200 });
    assert.equal(r3.timeoutMs, 200); // 显式参数优先
});

/* ------------------------------- 纯函数：提交归一/格式化/投影 ------------------------------- */

test('normalizeCardSubmission：动作 + 多类型字段值归一', () => {
    const card = validateActionCard({
        title: '表单',
        kind: 'form',
        fields: [
            { id: 'name', label: '姓名', type: 'text', required: true },
            { id: 'qty', label: '数量', type: 'number', min: 0 },
            { id: 'level', label: '等级', type: 'select', options: ['低', { label: '高', value: 'H' }] },
            { id: 'ok', label: '同意', type: 'checkbox' },
        ],
    }).card;
    const sub = normalizeCardSubmission(card, {
        actionId: 'submit',
        actionValue: 'submit',
        values: { name: '  张三 ', qty: '2', level: 'H', ok: true },
    });
    assert.equal(sub.ok, true);
    assert.equal(sub.actionId, 'submit');
    assert.equal(sub.values.name, '张三');
    assert.equal(sub.values.qty, 2);
    assert.equal(sub.values.level, 'H');
    assert.equal(sub.values.ok, true);
});

test('normalizeCardSubmission：未知动作 / 必填缺失 / 数字非法 / 非法选项', () => {
    const card = validateActionCard({
        title: 't', kind: 'form',
        fields: [{ id: 'name', label: '姓名', type: 'text', required: true }],
    }).card;
    assert.equal(normalizeCardSubmission(card, { actionId: 'nope', values: {} }).ok, false);
    const missing = normalizeCardSubmission(card, { actionId: 'submit', values: { name: '  ' } });
    assert.equal(missing.ok, false);
    assert.match(missing.errors.join(';'), /必填/);

    const numCard = validateActionCard({ title: 't', fields: [{ id: 'n', label: 'N', type: 'number', min: 1, max: 3 }] }).card;
    assert.equal(normalizeCardSubmission(numCard, { actionId: 'submit', values: { n: 'abc' } }).ok, false);
    assert.equal(normalizeCardSubmission(numCard, { actionId: 'submit', values: { n: '9' } }).ok, false);
    assert.equal(normalizeCardSubmission(numCard, { actionId: 'submit', values: { n: '2' } }).ok, true);

    const selCard = validateActionCard({ title: 't', fields: [{ id: 's', label: 'S', type: 'select', options: ['A'] }] }).card;
    assert.equal(normalizeCardSubmission(selCard, { actionId: 'submit', values: { s: 'X' } }).ok, false);
});

test('normalizeCardSubmission：缺省值填充（checkbox false / 字段 default）', () => {
    const card = validateActionCard({
        title: 't', kind: 'form',
        fields: [
            { id: 'ok', label: 'OK', type: 'checkbox' },
            { id: 'note', label: '备注', type: 'text', default: '默认' },
        ],
    }).card;
    const sub = normalizeCardSubmission(card, { actionId: 'submit', values: {} });
    assert.equal(sub.ok, true);
    assert.equal(sub.values.ok, false);
    assert.equal(sub.values.note, '默认');
});

test('formatActionResultForModel：answered 摘要含动作与字段；非 answered 各 kind', () => {
    const resolution = {
        kind: 'answered',
        actionId: 'confirm',
        actionValue: true,
        actions: [{ id: 'confirm', label: '确认删除' }],
        fields: [{ id: 'name', label: '姓名', type: 'text' }],
        values: { name: '张三' },
    };
    const r = formatActionResultForModel(resolution);
    assert.equal(r.ok, true);
    assert.equal(r.code, 'answered');
    assert.equal(r.actionId, 'confirm');
    assert.match(r.summary, /确认删除/);
    assert.match(r.summary, /姓名 => 张三/);

    for (const kind of ['skipped', 'timed-out', 'cancelled', 'unavailable', 'invalid']) {
        const out = formatActionResultForModel({ kind, actions: [], fields: [], values: {} });
        assert.equal(out.ok, false);
        assert.equal(out.code, kind);
    }
});

test('projectActionCards：折叠 active/settled', () => {
    const events = [
        { type: 'action-cards/request', data: { requestId: 'r1' } },
        { type: 'action-cards/resolved', data: { requestId: 'r1', kind: 'answered' } },
        { type: 'action-cards/request', data: { requestId: 'r2' } },
        { type: 'action-cards/cancelled', data: { requestId: 'r3' } },
    ];
    const proj = projectActionCards(events);
    assert.equal(proj.active.length, 1);
    assert.equal(proj.active[0].requestId, 'r2');
    assert.equal(proj.settled.length, 2);
    assert.equal(proj.settled[1].resolution.kind, 'cancelled');
});

/* ------------------------------- 服务：挂起/结算/校验/超时/进度 ------------------------------- */

test('无 UI 监听器时 ask 安全返回 unavailable（不挂起）', async () => {
    const { cards } = setup();
    const r = await cards.ask({ card: { title: 't', actions: [{ label: 'A' }] } });
    assert.equal(r.kind, ACTION_CARD_RESOLVE_KINDS.UNAVAILABLE);
    assert.equal(cards.pending.size, 0);
});

test('有 UI 监听器时 emit request，submit 成功回灌', async () => {
    const { ctx, cards } = setup();
    let captured = null;
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, (req) => { captured = req; });
    const p = cards.ask({ card: { title: '确认', kind: 'confirm' } });
    assert.ok(captured);
    assert.equal(captured.actions[0].id, 'confirm');
    const ok = cards.submit(captured.requestId, { actionId: 'confirm', actionValue: true, values: {} });
    assert.equal(ok.ok, true);
    const r = await p;
    assert.equal(r.kind, 'answered');
    assert.equal(r.actionId, 'confirm');
    assert.equal(r.actionValue, true);
});

test('submit 校验失败不结算，可修正后再次提交', async () => {
    const { ctx, cards } = setup();
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, (req) => {
        const bad = cards.submit(req.requestId, { actionId: 'submit', values: { name: '' } });
        assert.equal(bad.ok, false);
        assert.equal(cards.pending.size, 1);
        cards.submit(req.requestId, { actionId: 'submit', values: { name: '李四' } });
    });
    const p = cards.ask({ card: { title: 't', kind: 'form', fields: [{ id: 'name', label: '姓名', required: true }] } });
    const r = await p;
    assert.equal(r.kind, 'answered');
    assert.equal(r.values.name, '李四');
});

test('skip / cancelAll 清理挂起', async () => {
    const { ctx, cards } = setup();
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, () => { });
    const p1 = cards.ask({ card: { title: 'a', actions: [{ label: 'A' }] } });
    const p2 = cards.ask({ card: { title: 'b', actions: [{ label: 'B' }] } });
    await Promise.resolve();
    assert.equal(cards.pending.size, 2);
    assert.equal(cards.skip('not-exist'), false);
    cards.cancelAll('stop');
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.kind, 'cancelled');
    assert.equal(r2.kind, 'cancelled');
    assert.equal(cards.pending.size, 0);
});

test('超时后结算 timed-out', async () => {
    const { ctx, cards } = setup({ defaultTimeoutMs: 20 });
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, () => { });
    const r = await cards.ask({ card: { title: 't', actions: [{ label: 'A' }] } });
    assert.equal(r.kind, 'timed-out');
});

test('非法卡片参数返回 invalid 且不挂起', async () => {
    const { cards } = setup();
    const r = await cards.ask({ card: { title: '' } });
    assert.equal(r.kind, 'invalid');
    assert.equal(cards.pending.size, 0);
});

test('updateProgress 更新并 emit 但不结算；未知 id 返回 false', async () => {
    const { ctx, cards } = setup();
    let updated = null;
    ctx.on(ACTION_CARDS_EVENTS.CARD_UPDATED, (p) => { updated = p; });
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, (req) => {
        const ok = cards.updateProgress(req.requestId, { current: 1, total: 4, label: '进行中' });
        assert.equal(ok, true);
        assert.equal(cards.pending.size, 1); // 未结算
    });
    const p = cards.ask({ card: { title: '进度', kind: 'progress' } });
    assert.ok(updated);
    assert.equal(updated.progress.current, 1);
    assert.equal(updated.progress.total, 4);
    assert.equal(cards.updateProgress('nope', { current: 1, total: 2 }), false);
    cards.cancelAll();
    await p;
});

/* ------------------------------- 工具管线端到端 ------------------------------- */

test('action_card 工具经服务返回动作结果（tools.execute 端到端）', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const cards = new ActionCardsService(ctx);
    registerActionCardTool(ctx);
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, (req) => {
        cards.submit(req.requestId, { actionId: 'confirm', actionValue: true, values: {} });
    });
    const out = await tools.execute(
        [{ name: ACTION_CARD_TOOL_NAME, arguments: { title: '确认删除？', kind: 'confirm' } }],
        { session: { id: 's1' } },
    );
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.ok, true);
    assert.equal(out[0].result.code, 'answered');
    assert.match(out[0].result.summary, /确认/);
});

test('interactive 工具不被 approval 管线二次审批', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    new ApprovalService(ctx, { autoApproveLow: false });
    const cards = new ActionCardsService(ctx);
    registerActionCardTool(ctx);
    let approvalRequests = 0;
    ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, () => { approvalRequests += 1; });
    ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, (req) => {
        cards.submit(req.requestId, { actionId: 'confirm', values: {} });
    });
    const out = await tools.execute([{ name: ACTION_CARD_TOOL_NAME, arguments: { title: 't', kind: 'confirm' } }]);
    assert.equal(approvalRequests, 0);
    assert.equal(out[0].result.ok, true);
});

test('ctx.actionCards 缺失时工具返回 SERVICE_UNAVAILABLE（不抛错）', async () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    registerActionCardTool(ctx); // 不挂载 ActionCardsService
    const out = await tools.execute([{ name: ACTION_CARD_TOOL_NAME, arguments: { title: 't' } }]);
    assert.equal(out[0].ok, true);
    assert.equal(out[0].result.ok, false);
    assert.equal(out[0].result.code, 'SERVICE_UNAVAILABLE');
});

test('工具元数据：low 风险 + interactive + 必填 title + 长超时', () => {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    registerActionCardTool(ctx);
    const t = tools.get(ACTION_CARD_TOOL_NAME);
    assert.ok(t);
    assert.equal(t.risk, 'low');
    assert.equal(t.interactive, true);
    assert.ok(t.parameters.required.includes('title'));
    assert.equal(t.timeoutMs >= 60000, true);
});
