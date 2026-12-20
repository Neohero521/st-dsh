// tests/spill-service.test.js — 溢出策略服务（v0.59.0）
// 覆盖：post-execute waterfall 替换/透传、开关与阈值热更新、保存失败 best-effort、
// readText 路由与脱敏、会话清理、SESSION_DISPOSED 自动清理、health、dispose 解绑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SpillService } from '../src/dsh/spill-service.js';
import { MemorySpillStore } from '../src/dsh/spill-store.js';
import { TOOL_EVENTS, SESSION_EVENTS } from '../src/dsh/events.js';

function setupService(config = {}) {
    const ctx = createContext();
    const store = new MemorySpillStore();
    const svc = new SpillService(ctx, { store, ...config });
    const session = { id: 's1' };
    const firePost = async (name, outcome = { ok: true, result: '' }) =>
        ctx.waterfall(
            TOOL_EVENTS.TOOLS_POST_EXECUTE,
            { agent: {}, session, call: { name, callId: `c-${name}` }, outcome },
            async (p) => p.outcome,
        );
    return { ctx, svc, store, session, firePost };
}

const LONG = 'A'.repeat(20000);

test('服务：超长字符串结果在 post-execute 被替换为预览+locator，原文可经 store 读回', async () => {
    const { svc, store, firePost } = setupService();
    const out = await firePost('web_fetch', { ok: true, result: LONG });
    assert.equal(out.ok, true);
    assert.ok(typeof out.result === 'string');
    assert.ok(out.result.includes('mem://s1/'));
    assert.ok(out.result.includes('spill_read'));
    assert.ok(out.result.includes('完整'));
    assert.ok(out.spill && out.spill.locator.startsWith('mem://s1/'));
    assert.equal(out.spill.charsBefore, 20000);
    // 原文确实落进了主存储
    const rec = await store.readText(out.spill.locator);
    assert.equal(rec.content, LONG);
    // 替换后显著变短
    assert.ok(Array.from(out.result).length < 6000);
    assert.equal(svc.health().enabled, true);
    assert.equal(svc.health().primary.backend, 'memory');
});

test('服务：短结果原样透传，不挂 spill 元数据', async () => {
    const { firePost } = setupService();
    const out = await firePost('web_search', { ok: true, result: 'short result' });
    assert.equal(out.result, 'short result');
    assert.equal(out.spill, undefined);
});

test('服务：对象/数组结果不替换（避免破坏结构化返回）', async () => {
    const { firePost } = setupService();
    const obj = { ok: true, result: { huge: 'x'.repeat(99999) } };
    const out = await firePost('mcp__srv__list', obj);
    assert.equal(out.result, obj.result);
    assert.equal(out.spill, undefined);
});

test('服务：outcome.ok=false 不处理', async () => {
    const { firePost } = setupService();
    const out = await firePost('web_fetch', { ok: false, result: LONG, error: 'boom' });
    assert.equal(out.result, LONG);
    assert.equal(out.spill, undefined);
});

test('服务：enabled=false 时超长结果原样透传', async () => {
    const { svc, firePost } = setupService({ enabled: true });
    svc.configure({ enabled: false });
    const out = await firePost('web_fetch', { ok: true, result: LONG });
    assert.equal(out.result, LONG);
    assert.equal(out.spill, undefined);
});

test('服务：configure 热更新阈值即时生效', async () => {
    const { svc, firePost } = setupService({ maxInlineChars: 12000 });
    // 100 字符低于默认阈值不溢出
    let out = await firePost('web_fetch', { ok: true, result: 'x'.repeat(100) });
    assert.equal(out.spill, undefined);
    svc.configure({ maxInlineChars: 1000 });
    out = await firePost('web_fetch', { ok: true, result: 'x'.repeat(2000) });
    assert.ok(out.spill);
    assert.ok(out.result.includes('mem://'));
});

test('服务：maybeSpillResult 在保存彻底失败时返回 save-failed 且不抛', async () => {
    const { svc } = setupService();
    svc.saveText = async () => { throw new Error('disk full'); };
    const r = await svc.maybeSpillResult({ session: { id: 's1' }, toolName: 'web_fetch', callId: 'c1', result: LONG });
    assert.equal(r.spilled, false);
    assert.equal(r.reason, 'save-failed');
    assert.match(r.error, /disk full/);
});

test('服务：post-execute 监听器内部异常被兜底，仍透传原始 outcome（绝不冒泡成 TOOL_ERROR）', async () => {
    const { svc, firePost } = setupService();
    svc.maybeSpillResult = async () => { throw new Error('unexpected'); };
    const out = await firePost('web_fetch', { ok: true, result: LONG });
    assert.equal(out.result, LONG);
    assert.equal(out.spill, undefined);
});

test('服务：readText 按 locator 路由；redactSecrets 配置控制脱敏', async () => {
    const { svc, store } = setupService({ redactSecrets: false });
    const ref = await store.saveText({ owner: { sessionId: 's1' }, content: 'token=abc123def456ghi789' });
    const raw = await svc.readText(ref.locator);
    assert.equal(raw.content, 'token=abc123def456ghi789');
    svc.configure({ redactSecrets: true });
    const masked = await svc.readText(ref.locator);
    assert.ok(masked.content.includes('[REDACTED]'));
    // 显式 redact:false 可在开启配置时关闭本次脱敏
    const forced = await svc.readText(ref.locator, { redact: false });
    assert.equal(forced.content, 'token=abc123def456ghi789');
});

test('服务：deleteSession 清理主/备后端，返回条数', async () => {
    const { svc, store } = setupService();
    await store.saveText({ owner: { sessionId: 's1' }, content: 'a' });
    await store.saveText({ owner: { sessionId: 's2' }, content: 'b' });
    const n = await svc.deleteSession('s1');
    assert.equal(n, 1);
    await assert.rejects(() => store.readText('mem://s1/missing'), () => true);
    // s2 仍在
    const s2 = [...store.map.values()].find((r) => r.sessionId === 's2');
    assert.ok(s2);
});

test('服务：SESSION_DISPOSED（删会话）自动清理该会话溢出产物', async () => {
    const { ctx, store } = setupService();
    const ref = await store.saveText({ owner: { sessionId: 's1' }, content: 'to-delete' });
    ctx.emit(SESSION_EVENTS.SESSION_DISPOSED, { id: 's1' });
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(() => store.readText(ref.locator), (e) => e.code === 'SPILL_NOT_FOUND');
});

test('服务：dispose 解绑 post-execute 监听器，之后不再替换', async () => {
    const { svc, firePost } = setupService();
    svc.dispose();
    assert.equal(svc._disposers.length, 0);
    const out = await firePost('web_fetch', { ok: true, result: LONG });
    assert.equal(out.result, LONG);
    assert.equal(out.spill, undefined);
});

test('服务：主存储失败自动降级内存后端，当前 turn 仍可 spill_read', async () => {
    const ctx = createContext();
    const failing = {
        health: () => ({ backend: 'indexeddb', available: true }),
        saveText: async () => { throw new Error('idb write denied'); },
        readText: async () => { throw new Error('idb read denied'); },
        deleteSession: async () => 0,
    };
    const svc = new SpillService(ctx, { store: failing });
    const out = await ctx.waterfall(
        TOOL_EVENTS.TOOLS_POST_EXECUTE,
        { session: { id: 's1' }, call: { name: 'web_fetch', callId: 'c1' }, outcome: { ok: true, result: LONG } },
        async (p) => p.outcome,
    );
    assert.ok(out.spill);
    assert.ok(out.result.includes('mem://'));
    assert.equal(svc.health().fallbackActive, true);
    assert.ok(svc.health().failCount >= 1);
    const rec = await svc.readText(out.spill.locator);
    assert.equal(rec.content, LONG);
});
