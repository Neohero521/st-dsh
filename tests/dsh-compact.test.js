// tests/dsh-compact.test.js — v0.10.0 /compact 上下文压缩内核
// 覆盖：窗口选择、启发式摘要、append 压缩事件、deriveMessages 投影过滤、compactSession 编排与 LLM 回退。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/dsh/session.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';
import {
    compactSession, heuristicSummary, serializeEventsForSummary, buildCompactMessages,
} from '../src/dsh/compact.js';
import { reduceSessionEvents } from '../src/ui/chat-model.js';

/** 构造 N 轮 user/assistant（每轮带一个 tool 结果）的会话。 */
function buildConversation(turns = 8) {
    const s = new Session({ id: 'c1' });
    for (let i = 1; i <= turns; i += 1) {
        s.append(SESSION_EVENTS.USER_MESSAGE, { content: `用户问题 ${i}：请计算 ${i}*${i}` });
        s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, {
            content: `助手回答 ${i}：结果是 ${i * i}`,
            toolCalls: [{ id: `call_${i}`, name: 'calculator', arguments: { expression: `${i}*${i}` } }],
        });
        s.append(SESSION_EVENTS.TOOL_RESULT, { callId: `call_${i}`, name: 'calculator', content: String(i * i), isError: false });
    }
    return s;
}

test('planCompaction：保留最近 N 条 USER/ASSISTANT 消息，更早的 surface 事件进入旧窗口', () => {
    const s = buildConversation(8);
    // keepRecent=4 条消息 ≈ 最后 2 轮（每轮 user+assistant 两条，连带 tool 共 6 事件）
    const plan = s.planCompaction({ keepRecent: 4 });
    assert.ok(plan, '8 轮、保留 4 条消息时应可压缩');
    assert.equal(plan.compressedCount, 18); // 前 6 轮 × 3 事件
    assert.equal(plan.oldEvents.length, 18);
    assert.equal(plan.recentEvents.length, 6); // 最后 2 轮 × 3 事件
    assert.equal(plan.throughSeq, plan.oldEvents.at(-1).seq);
    assert.ok(plan.recentEvents.every(e => e.seq > plan.throughSeq));
    // keepRecent=2 条消息：只保留最后一轮的 user/assistant/tool（3 事件）
    const plan2 = s.planCompaction({ keepRecent: 2 });
    assert.equal(plan2.compressedCount, 21);
    assert.equal(plan2.recentEvents.length, 3);
});

test('planCompaction：消息数不超过保留窗口时返回 null（无需压缩）', () => {
    const s = buildConversation(2);
    assert.equal(s.planCompaction({ keepRecent: 6 }), null);
});

test('planCompaction：已被上次摘要覆盖的事件不再纳入', () => {
    const s = buildConversation(8);
    const first = s.planCompaction({ keepRecent: 2 });
    s.appendCompaction({ throughSeq: first.throughSeq, summary: '旧摘要', compressedCount: first.compressedCount });
    // 再次压缩：coveredSeq 之前的事件被排除，剩余可压缩的是 throughSeq 之后、最近窗口之前的部分
    const second = s.planCompaction({ keepRecent: 2 });
    if (second) {
        assert.ok(second.oldEvents.every(e => e.seq > first.throughSeq));
    }
});

test('heuristicSummary：抽取用户诉求、助手要点与工具名', () => {
    const s = buildConversation(3);
    const plan = s.planCompaction({ keepRecent: 1 });
    const text = heuristicSummary(plan.oldEvents);
    assert.match(text, /用户诉求/);
    assert.match(text, /助手/);
    assert.match(text, /calculator/);
});

test('serializeEventsForSummary：按角色序列化且截断长文本', () => {
    const s = new Session({ id: 'c' });
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: 'x'.repeat(3000) });
    const out = serializeEventsForSummary(s.events);
    assert.match(out, /^用户：/);
    assert.ok(out.length < 1300, '单条用户文本应截断到 1200 字');
});

test('buildCompactMessages：指令内联进 user 内容（st 规划器会过滤 system）', () => {
    const s = buildConversation(2);
    const plan = s.planCompaction({ keepRecent: 1 });
    const msgs = buildCompactMessages(plan.oldEvents);
    assert.equal(msgs[0].role, 'system');
    assert.equal(msgs[1].role, 'user');
    assert.match(msgs[1].content, /压缩器/);
    assert.match(msgs[1].content, /待压缩对话/);
});

test('appendCompaction：追加 compaction/summary 事件且不删除旧事件', () => {
    const s = buildConversation(3);
    const before = s.events.length;
    const ev = s.appendCompaction({ throughSeq: 9, summary: '摘要正文', compressedCount: 9, model: 'heuristic' });
    assert.equal(ev.type, SESSION_EVENTS.COMPACTION_SUMMARY);
    assert.equal(ev.data.throughSeq, 9);
    assert.equal(ev.data.summary, '摘要正文');
    assert.equal(s.events.length, before + 1); // 追加式，旧事件保留
});

test('deriveMessages：存在摘要时注入 system 摘要并跳过 throughSeq 及之前事件', () => {
    const s = buildConversation(8);
    const plan = s.planCompaction({ keepRecent: 2 });
    s.appendCompaction({ throughSeq: plan.throughSeq, summary: '【测试摘要】前 6 轮在算乘法', compressedCount: plan.compressedCount });
    const msgs = s.deriveMessages();
    // 第一条应为摘要 system 消息
    assert.equal(msgs[0].role, 'system');
    assert.match(msgs[0].content, /历史对话摘要/);
    assert.match(msgs[0].content, /前 6 轮在算乘法/);
    // 投影出的 user/assistant/tool 全部来自保留窗口（seq > throughSeq）
    const projectedSeqs = s.events
        .filter(e => e.seq > plan.throughSeq && e.type !== SESSION_EVENTS.COMPACTION_SUMMARY)
        .map(e => e.seq);
    assert.equal(msgs.length, projectedSeqs.length + 1); // +摘要 system
    // 不应包含被覆盖的旧用户问题（前 6 轮），保留窗口内的第 8 轮仍在
    assert.ok(!msgs.some(m => String(m.content).includes('用户问题 1：')));
    assert.ok(!msgs.some(m => String(m.content).includes('用户问题 7：')));
    assert.ok(msgs.some(m => String(m.content).includes('用户问题 8：')));
});

test('deriveMessages：无摘要时保持原有投影', () => {
    const s = buildConversation(1);
    const msgs = s.deriveMessages();
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs.length, 3); // user + assistant + tool
});

test('compactSession：未注入 LLM 时走启发式摘要并追加事件', async () => {
    const s = buildConversation(6);
    const result = await compactSession(s, { provider: 'st', keepRecent: 2 });
    assert.equal(result.ok, true);
    assert.equal(result.usedLlm, false);
    assert.match(result.summary, /用户诉求/);
    assert.ok(result.compressedCount > 0);
    const summaryEvents = s.events.filter(e => e.type === SESSION_EVENTS.COMPACTION_SUMMARY);
    const last = summaryEvents.at(-1);
    assert.ok(last, '应追加 compaction/summary');
    assert.equal(last.data.model, 'heuristic');
    // v0.45.0 锁配对：start → summary → end
    assert.ok(s.events.some(e => e.type === SESSION_EVENTS.COMPACTION_START));
    assert.equal(s.events.at(-1).type, SESSION_EVENTS.COMPACTION_END);
});

test('compactSession：无 LLM 时回退启发式', async () => {
    const s = buildConversation(6);
    const result = await compactSession(s, { llm: null, provider: 'st', keepRecent: 2 });
    assert.equal(result.ok, true);
    assert.equal(result.usedLlm, false);
    assert.ok(result.summary.length > 0);
});

test('compactSession：st 后端调用 llm.complete 并采用其摘要', async () => {
    const s = buildConversation(6);
    const calls = [];
    const fakeLlm = {
        async complete(req) {
            calls.push(req);
            return { content: 'LLM 生成的结构化摘要：用户在练习乘法。' };
        },
    };
    const result = await compactSession(s, { llm: fakeLlm, provider: 'st', keepRecent: 2, maxTokens: 512 });
    assert.equal(result.ok, true);
    assert.equal(result.usedLlm, true);
    assert.equal(result.summary, 'LLM 生成的结构化摘要：用户在练习乘法。');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].provider, 'st');
    assert.equal(calls[0].maxTokens, 512);
    assert.ok(Array.isArray(calls[0].messages) && calls[0].messages.length >= 1);
    const summaryEv = [...s.events].reverse().find(e => e.type === SESSION_EVENTS.COMPACTION_SUMMARY);
    assert.ok(summaryEv, '应追加 compaction/summary');
    assert.equal(summaryEv.data.model, 'st');
});

test('compactSession：LLM 抛错时回退启发式且不阻断', async () => {
    const s = buildConversation(6);
    const fakeLlm = { async complete() { throw new Error('network down'); } };
    const result = await compactSession(s, { llm: fakeLlm, provider: 'st', keepRecent: 2 });
    assert.equal(result.ok, true);
    assert.equal(result.usedLlm, false);
    assert.match(result.summary, /用户诉求/);
});

test('compactSession：无可压缩内容返回 nothing-to-compact', async () => {
    const s = buildConversation(1);
    const result = await compactSession(s, { provider: 'st', keepRecent: 6 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'nothing-to-compact');
    assert.equal(s.events.filter(e => e.type === SESSION_EVENTS.COMPACTION_SUMMARY).length, 0);
});

test('compactSession：无 session 返回 no-session', async () => {
    const result = await compactSession(null, {});
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no-session');
});

test('chat-model：reduceSessionEvents 把压缩事件投影为 compaction 卡片', () => {
    const s = buildConversation(3);
    s.appendCompaction({ throughSeq: 5, summary: '摘要 X', compressedCount: 5, model: 'st' });
    const items = reduceSessionEvents(s.events);
    const comp = items.find(i => i.kind === 'compaction');
    assert.ok(comp, '应投影出 compaction 条目');
    assert.equal(comp.summary, '摘要 X');
    assert.equal(comp.throughSeq, 5);
    assert.equal(comp.compressedCount, 5);
    assert.equal(comp.model, 'st');
    assert.match(comp.id, /^compact_/);
});
