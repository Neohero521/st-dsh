// tests/dsh-compaction-enhanced.test.js — P0-5 压缩增强
// 覆盖：工具结果头尾裁剪、图片转占位、compaction 锁与崩溃恢复、自动压缩服务、
//       手动优先、summary replace 二次压缩边界、agent-loop 接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createContext } from '../src/dsh/context.js';
import { Session } from '../src/dsh/session.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';
import { compactSession } from '../src/dsh/compact.js';
import {
    pruneToolResultText, pruneSessionToolResults, getPrunedContentMap,
    codePointLength, PRUNE_MARKER,
} from '../src/dsh/tool-result-pruner.js';
import {
    offloadImagesInContent, offloadSessionImages, getOffloadedSeqSet,
    blocksToPlainText, IMAGE_PLACEHOLDER,
} from '../src/dsh/image-offload.js';
import { CompactionService } from '../src/dsh/compaction-service.js';
import { TokenMeterService } from '../src/dsh/token-meter.js';

function setup() {
    const ctx = createContext();
    const meter = new TokenMeterService(ctx, {});
    const compaction = new CompactionService(ctx, { cooldownMs: 0 }); // 测试关闭冷却
    return { ctx, meter, compaction };
}

function buildConversation(turns = 8, toolContent = '') {
    const s = new Session({ id: `c_${Math.random().toString(36).slice(2, 8)}` });
    for (let i = 1; i <= turns; i += 1) {
        s.append(SESSION_EVENTS.USER_MESSAGE, { content: `用户问题 ${i}：请计算 ${i}*${i}` });
        s.append(SESSION_EVENTS.ASSISTANT_MESSAGE, {
            content: `助手回答 ${i}：结果是 ${i * i}`,
            toolCalls: [{ callId: `call_${i}`, name: 'calculator', arguments: { expression: `${i}*${i}` } }],
        });
        s.append(SESSION_EVENTS.TOOL_RESULT, {
            callId: `call_${i}`, name: 'calculator',
            content: toolContent || String(i * i), isError: false,
        });
    }
    return s;
}

// ---------- 工具结果裁剪纯函数 ----------

test('pruneToolResultText：短文本原样返回不裁剪', () => {
    const r = pruneToolResultText('hello', { thresholdChars: 100 });
    assert.equal(r.pruned, false);
    assert.equal(r.text, 'hello');
    assert.equal(r.removedChars, 0);
});

test('pruneToolResultText：超长文本保留头尾并插入中间标记', () => {
    const text = 'A'.repeat(500) + 'MIDDLE' + 'B'.repeat(500);
    const r = pruneToolResultText(text, { thresholdChars: 200, headChars: 50, tailChars: 50 });
    assert.equal(r.pruned, true);
    assert.ok(r.text.includes(PRUNE_MARKER), '应含裁剪标记');
    assert.ok(r.text.startsWith('A'.repeat(50)));
    assert.ok(r.text.endsWith('B'.repeat(50)));
    assert.ok(r.removedChars > 0);
    assert.ok(codePointLength(r.text) <= 200);
});

test('pruneToolResultText：按 Unicode 码点切片，不劈开 emoji 代理对', () => {
    const text = '😀'.repeat(20000);
    const r = pruneToolResultText(text, { thresholdChars: 1000, headChars: 100, tailChars: 100 });
    assert.equal(r.pruned, true);
    // 裁剪结果可被 Array.from 完整遍历且长度受控，无孤立代理（join 后码点完整）
    assert.ok(codePointLength(r.text) <= 1000);
    assert.ok(r.text.includes('😀'));
});

test('pruneToolResultText：极端预算被钳制且裁剪后严格变短', () => {
    const text = 'x'.repeat(5000);
    const r = pruneToolResultText(text, { thresholdChars: 50, headChars: 9999, tailChars: 9999 });
    assert.equal(r.pruned, true);
    assert.ok(codePointLength(r.text) < codePointLength(text));
});

// ---------- 会话级裁剪 + 投影 ----------

test('pruneSessionToolResults：追加裁剪事件、原事件保留、deriveMessages 用裁剪内容', () => {
    const s = new Session({ id: 'p1' });
    const long = 'L'.repeat(30000);
    s.append(SESSION_EVENTS.TOOL_RESULT, { callId: 'c1', name: 'st_big', content: long });
    const originalSeq = s.events[0].seq;

    const out = pruneSessionToolResults(s, { thresholdChars: 100, headChars: 20, tailChars: 10 });
    assert.equal(out.pruned.length, 1);
    assert.equal(out.pruned[0].originalSeq, originalSeq);
    assert.ok(out.charsRemoved > 0);

    // 原事件 content 未被物理改写（追加式审计）
    assert.equal(s.events[0].data.content, long);
    // 追加了 PRUNED 事件
    assert.ok(s.events.some(e => e.type === SESSION_EVENTS.TOOL_RESULT_PRUNED));

    // 投影给模型的 tool 消息使用裁剪文本
    const msgs = s.deriveMessages();
    const toolMsg = msgs.find(m => m.role === 'tool' && m.tool_call_id === 'c1');
    assert.ok(toolMsg);
    assert.ok(toolMsg.content.includes(PRUNE_MARKER));
    assert.ok(toolMsg.content.length < long.length);
});

test('pruneSessionToolResults：同一 callId 幂等，不重复追加', () => {
    const s = new Session({ id: 'p2' });
    s.append(SESSION_EVENTS.TOOL_RESULT, { callId: 'c1', name: 't', content: 'x'.repeat(30000) });
    pruneSessionToolResults(s, { thresholdChars: 100, headChars: 20, tailChars: 10 });
    const countAfterFirst = s.events.filter(e => e.type === SESSION_EVENTS.TOOL_RESULT_PRUNED).length;
    const second = pruneSessionToolResults(s, { thresholdChars: 100, headChars: 20, tailChars: 10 });
    assert.equal(second.pruned.length, 0);
    assert.equal(s.events.filter(e => e.type === SESSION_EVENTS.TOOL_RESULT_PRUNED).length, countAfterFirst);
});

test('pruneSessionToolResults：coveredSeq 之前的旧结果不再裁剪', () => {
    const s = new Session({ id: 'p3' });
    s.append(SESSION_EVENTS.TOOL_RESULT, { callId: 'old', name: 't', content: 'x'.repeat(30000) });
    s.append(SESSION_EVENTS.COMPACTION_SUMMARY, { throughSeq: 1, summary: '旧摘要' });
    s.append(SESSION_EVENTS.TOOL_RESULT, { callId: 'new', name: 't', content: 'y'.repeat(30000) });
    const out = pruneSessionToolResults(s, { thresholdChars: 100, coveredSeq: 1 });
    assert.equal(out.pruned.length, 1);
    assert.equal(out.pruned[0].callId, 'new');
});

// ---------- 图片占位 ----------

test('offloadImagesInContent：数组图片块转占位文本并计数 DFS 序号', () => {
    const content = [
        { type: 'text', text: '前文' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,xxx' } },
        { type: 'image', data: 'yyy' },
    ];
    const r = offloadImagesInContent(content);
    assert.equal(r.offloaded, 2);
    assert.deepEqual(r.indexes, [0, 1]);
    assert.equal(r.content[0].text, '前文');
    assert.equal(r.content[1].type, 'text');
    assert.equal(r.content[1].text, IMAGE_PLACEHOLDER);
    assert.equal(r.content[2].text, IMAGE_PLACEHOLDER);
});

test('offloadImagesInContent：单图片对象与纯字符串', () => {
    const one = offloadImagesInContent({ type: 'image_url', image_url: { url: 'u' } });
    assert.equal(one.offloaded, 1);
    assert.equal(one.content.text, IMAGE_PLACEHOLDER);
    const str = offloadImagesInContent('plain text');
    assert.equal(str.offloaded, 0);
    assert.equal(str.content, 'plain text');
});

test('offloadSessionImages + deriveMessages：追加决策事件并在投影中占位', () => {
    const s = new Session({ id: 'img1' });
    s.append(SESSION_EVENTS.USER_MESSAGE, {
        content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:...' } }],
    });
    const out = offloadSessionImages(s);
    assert.equal(out.offloadedCount, 1);
    assert.ok(s.events.some(e => e.type === SESSION_EVENTS.IMAGE_OFFLOAD));
    assert.ok(getOffloadedSeqSet(s).has(s.events[0].seq));

    const msgs = s.deriveMessages();
    const userMsg = msgs.find(m => m.role === 'user');
    assert.equal(typeof userMsg.content, 'string');
    assert.ok(userMsg.content.includes(IMAGE_PLACEHOLDER));
    assert.ok(!userMsg.content.includes('data:image'));
});

test('offloadSessionImages：seqs 限定只处理指定消息', () => {
    const s = new Session({ id: 'img2' });
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: [{ type: 'image_url', image_url: { url: 'a' } }] });
    const seq1 = s.events[0].seq;
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: [{ type: 'image_url', image_url: { url: 'b' } }] });
    const seq2 = s.events[1].seq;
    const out = offloadSessionImages(s, { seqs: new Set([seq1]) });
    assert.equal(out.targets.length, 1);
    assert.equal(out.targets[0].seq, seq1);
    assert.ok(getOffloadedSeqSet(s).has(seq1));
    assert.ok(!getOffloadedSeqSet(s).has(seq2));
});

// ---------- 压缩锁与崩溃恢复 ----------

test('compactSession：成功路径写 start → summary → end 配对，turn=null 手动', async () => {
    const s = buildConversation(8);
    const result = await compactSession(s, { keepRecent: 2, llm: null });
    assert.equal(result.ok, true);
    const types = s.events.map(e => e.type);
    const iStart = types.indexOf(SESSION_EVENTS.COMPACTION_START);
    const iSummary = types.indexOf(SESSION_EVENTS.COMPACTION_SUMMARY);
    const iEnd = types.lastIndexOf(SESSION_EVENTS.COMPACTION_END);
    assert.ok(iStart >= 0 && iSummary > iStart && iEnd > iSummary);
    const endEv = s.events[iEnd];
    assert.equal(endEv.data.ok, true);
    assert.equal(endEv.data.source, 'manual');
    assert.equal(endEv.data.turn, null);
    assert.equal(s.getOpenCompactionLocks().length, 0);
});

test('compactSession：已有未闭合锁时返回 busy（手动优先/互斥）', async () => {
    const s = buildConversation(8);
    s.append(SESSION_EVENTS.COMPACTION_START, { turn: null, source: 'manual' });
    const result = await compactSession(s, { keepRecent: 2 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'busy');
    assert.equal(result.lockStartSeq, s.events.at(-1).seq);
});

test('compactSession：abort 时闭合 end(aborted) 并原样抛出', async () => {
    const s = buildConversation(8);
    const fakeLlm = { async complete() { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } };
    const signal = { aborted: true };
    await assert.rejects(
        () => compactSession(s, { keepRecent: 2, llm: fakeLlm, signal }),
        /aborted/,
    );
    const ends = s.events.filter(e => e.type === SESSION_EVENTS.COMPACTION_END);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].data.ok, false);
    assert.equal(ends[0].data.error, 'aborted');
    assert.equal(s.getOpenCompactionLocks().length, 0);
});

test('崩溃恢复：遗留 start 无 end 被检测并补闭合，重复恢复幂等', () => {
    const s = new Session({ id: 'lock1' });
    s.append(SESSION_EVENTS.COMPACTION_START, { turn: 3, source: 'auto' });
    assert.equal(s.getOpenCompactionLocks().length, 1);
    const recovered = s.recoverStaleCompactionLocks();
    assert.equal(recovered, 1);
    const end = s.events.at(-1);
    assert.equal(end.type, SESSION_EVENTS.COMPACTION_END);
    assert.equal(end.data.recovered, true);
    assert.equal(end.data.turn, 3);
    assert.equal(s.getOpenCompactionLocks().length, 0);
    assert.equal(s.recoverStaleCompactionLocks(), 0);
});

test('崩溃恢复：Session.fromStored 重建后仍能识别并闭合遗留锁', () => {
    const s = new Session({ id: 'lock2' });
    s.append(SESSION_EVENTS.COMPACTION_START, { turn: null, source: 'manual' });
    const restored = Session.fromStored(s.toJSON());
    assert.equal(restored.getOpenCompactionLocks().length, 1);
    assert.equal(restored.recoverStaleCompactionLocks(), 1);
    assert.equal(restored.getOpenCompactionLocks().length, 0);
});

// ---------- CompactionService 自动/手动 ----------

test('maybeAutoCompact：压力未达阈值不触发、不写锁', async () => {
    const { compaction, meter } = setup();
    meter.measure = () => ({ ratio: 0.1, level: 'ok' });
    const s = buildConversation(8);
    const r = await compaction.maybeAutoCompact(s, { turn: 1 });
    assert.equal(r, null);
    assert.equal(s.events.some(e => e.type === SESSION_EVENTS.COMPACTION_START), false);
});

test('maybeAutoCompact：达阈值且有窗口时自动压缩成功', async () => {
    const { compaction, meter } = setup();
    meter.measure = () => ({ ratio: 0.95, level: 'critical' });
    compaction.config.llm = { async complete() { return { content: '自动摘要' }; } };
    const s = buildConversation(8);
    const r = await compaction.maybeAutoCompact(s, { turn: 2, trigger: 'pressure' });
    assert.ok(r && r.ok);
    assert.equal(r.source, undefined); // compactSession 返回不含 source；事件 data 含
    const start = s.events.find(e => e.type === SESSION_EVENTS.COMPACTION_START);
    assert.equal(start.data.source, 'auto');
    assert.equal(start.data.trigger, 'pressure');
    assert.equal(start.data.turn, 2);
});

test('maybeAutoCompact：手动锁存在时自动让位（手动优先）', async () => {
    const { compaction, meter } = setup();
    meter.measure = () => ({ ratio: 0.99, level: 'critical' });
    const s = buildConversation(8);
    s.append(SESSION_EVENTS.COMPACTION_START, { turn: null, source: 'manual' });
    const r = await compaction.maybeAutoCompact(s, { turn: 1 });
    assert.equal(r, null);
});

test('maybeAutoCompact：无 tokenMeter 服务时不自动触发', async () => {
    const ctx = createContext();
    const compaction = new CompactionService(ctx, { cooldownMs: 0 });
    const s = buildConversation(8);
    const r = await compaction.maybeAutoCompact(s, { turn: 1 });
    assert.equal(r, null);
});

test('compactNow：手动入口跳过压力阈值，只要有窗口即执行', async () => {
    const { compaction } = setup();
    const s = buildConversation(8);
    const r = await compaction.compactNow(s, { keepRecent: 2, llm: null });
    assert.equal(r.ok, true);
    const start = s.events.find(e => e.type === SESSION_EVENTS.COMPACTION_START);
    assert.equal(start.data.source, 'manual');
});

test('CompactionService.configure 热更新开关与阈值', () => {
    const { compaction } = setup();
    compaction.configure({ autoCompact: false, autoCompactRatio: 0.8, pruneToolResults: false });
    assert.equal(compaction.config.autoCompact, false);
    assert.equal(compaction.config.autoCompactRatio, 0.8);
    assert.equal(compaction.config.pruneToolResults, false);
});

test('CompactionService.recoverSession 委托会话锁恢复', () => {
    const { compaction } = setup();
    const s = new Session({ id: 'rec' });
    s.append(SESSION_EVENTS.COMPACTION_START, { turn: null });
    assert.equal(compaction.recoverSession(s), 1);
    assert.equal(s.getOpenCompactionLocks().length, 0);
});

// ---------- 二次压缩 summary replace 边界 ----------

test('二次压缩：新摘要覆盖更晚边界，deriveMessages 只注入最后一条摘要', async () => {
    const s = buildConversation(14);
    const llm = {
        calls: 0,
        async complete() {
            this.calls += 1;
            return { content: this.calls === 1 ? 'FIRST_SUMMARY_MARKER' : 'SECOND_SUMMARY_MARKER' };
        },
    };
    // 首次保留最后 2 轮（4 条消息），第二次在剩余窗口上再压到最后 1 轮（2 条消息）。
    const r1 = await compactSession(s, { keepRecent: 4, llm });
    assert.equal(r1.ok, true);
    const r2 = await compactSession(s, { keepRecent: 2, llm });
    assert.equal(r2.ok, true);
    assert.ok(r2.throughSeq > r1.throughSeq, '第二次覆盖边界应更靠后');

    const msgs = s.deriveMessages();
    const sys = msgs[0];
    assert.equal(sys.role, 'system');
    assert.ok(sys.content.includes('SECOND_SUMMARY_MARKER'));
    assert.ok(!sys.content.includes('FIRST_SUMMARY_MARKER'), '旧摘要应被最后一条覆盖，不重复注入');
});

// ---------- agent-loop 接线静态断言（Node 不加载 DOM） ----------

test('agent-loop：step 组装消息前接入 maybeAutoCompact', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/dsh/agent-loop.js', import.meta.url)), 'utf8');
    assert.match(src, /getService\('compaction'\)\?\.maybeAutoCompact/);
});
