// tests/dsh-repeat-guard.test.js — 重复工具调用护栏（v0.55.0，精简移植 dsh guard/repeat-tool-reminder）
// 覆盖：纯函数（canonical/wildcard/threshold/preview/tracked/状态机）+ RepeatGuardService
// （post-execute 观察入队、pre-step 瞬态注入、turn 重置、denied/restart/include/exclude、configure/dispose）
// + mountDsh 接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import {
    RepeatGuardService,
    DEFAULT_REPEAT_GUARD_CONFIG,
    canonicalize,
    wildcardToRegExp,
    validateThresholds,
    normalizeThresholds,
    normalizePatternList,
    previewArguments,
    normalizeRepeatGuardConfig,
    isToolTracked,
    advanceRepeatChain,
    buildDetailedReminder,
} from '../src/dsh/repeat-guard.js';
import { TOOL_EVENTS, AGENT_EVENTS, GUARD_EVENTS } from '../src/dsh/events.js';
import { mountDsh } from '../src/dsh/index.js';

/* ------------------------------- 纯函数 ------------------------------- */

test('canonicalize：深键排序，仅属性顺序不同视为相同；数组保序', () => {
    const a = canonicalize({ b: 1, a: { z: 2, y: 3 } });
    const b = canonicalize({ a: { y: 3, z: 2 }, b: 1 });
    assert.equal(a, b);
    assert.equal(canonicalize([1, { x: 1, y: 2 }]), canonicalize([1, { y: 2, x: 1 }]));
    assert.equal(canonicalize({ a: 1 }), '{"a":1}');
});

test('wildcardToRegExp：* 通配且其余正则元字符按字面转义、锚定首尾', () => {
    assert.ok(wildcardToRegExp('web_*').test('web_search'));
    assert.ok(wildcardToRegExp('web_*').test('web_'));
    assert.ok(!wildcardToRegExp('web_*').test('xweb_search'));
    assert.ok(wildcardToRegExp('a.b').test('a.b'));
    assert.ok(!wildcardToRegExp('a.b').test('axb'));
    assert.ok(wildcardToRegExp('mcp__*__list').test('mcp__srv__list'));
});

test('validateThresholds：严格 fail-loud 并升序', () => {
    assert.deepEqual(validateThresholds([8, 3, 5]), [3, 5, 8]);
    assert.throws(() => validateThresholds([]), /不能为空/);
    assert.throws(() => validateThresholds([1]), /≥2/);
    assert.throws(() => validateThresholds([3, 3]), /重复/);
    assert.throws(() => validateThresholds([3, 2.5]), /整数/);
});

test('normalizeThresholds：浏览器用户配置宽容回退、过滤去重升序', () => {
    assert.deepEqual(normalizeThresholds(undefined), [3, 5, 8]);
    assert.deepEqual(normalizeThresholds([]), [3, 5, 8]);
    assert.deepEqual(normalizeThresholds([8, 3, 3, 2, 'x']), [2, 3, 8]);
    assert.deepEqual(normalizeThresholds([1, 1.5]), [3, 5, 8]);
});

test('normalizePatternList：非数组/空串剔除并 trim', () => {
    assert.deepEqual(normalizePatternList([' web_* ', '', '  ', 'echo']), ['web_*', 'echo']);
    assert.deepEqual(normalizePatternList(undefined), []);
});

test('previewArguments：短串原样，长串截断并标注省略字符数', () => {
    assert.equal(previewArguments('abc', 500), 'abc');
    const long = 'x'.repeat(600);
    const out = previewArguments(long, 500);
    assert.ok(out.startsWith('x'.repeat(500)));
    assert.match(out, /\+100 more chars/);
});

test('normalizeRepeatGuardConfig：默认值 + 坏值回退 + enabled 布尔', () => {
    const cfg = normalizeRepeatGuardConfig({});
    assert.equal(cfg.enabled, true);
    assert.deepEqual(cfg.thresholds, [3, 5, 8]);
    assert.equal(cfg.argumentsPreviewChars, 500);
    const bad = normalizeRepeatGuardConfig({ enabled: false, thresholds: [1], argumentsPreviewChars: 0 });
    assert.equal(bad.enabled, false);
    assert.deepEqual(bad.thresholds, [3, 5, 8]);
    assert.equal(bad.argumentsPreviewChars, 500);
});

test('isToolTracked：include 白名单与 exclude 黑名单矩阵', () => {
    const inc = ['web_*'].map(wildcardToRegExp);
    const exc = ['echo'].map(wildcardToRegExp);
    assert.equal(isToolTracked('web_search', { includePatterns: inc }), true);
    assert.equal(isToolTracked('echo', { includePatterns: inc }), false);
    assert.equal(isToolTracked('echo', { excludePatterns: exc }), false);
    assert.equal(isToolTracked('web_search', { excludePatterns: exc }), true);
    assert.equal(isToolTracked('anything', {}), true);
});

test('buildDetailedReminder：含工具名/次数/参数', () => {
    const text = buildDetailedReminder('web_search', 5, '{"q":"x"}');
    assert.match(text, /web_search/);
    assert.match(text, /连续次数：5/);
    assert.match(text, /\{"q":"x"\}/);
});

/* ----------------------------- 状态机纯函数 ----------------------------- */

function runtime(over = {}) {
    const thresholds = over.thresholds || [3, 5, 8];
    return {
        thresholds,
        thresholdSet: new Set(thresholds),
        includePatterns: (over.include || []).map(wildcardToRegExp),
        excludePatterns: (over.exclude || []).map(wildcardToRegExp),
        restartPatterns: (over.restart || []).map(wildcardToRegExp),
        argumentsPreviewChars: over.previewChars || 500,
    };
}
const execOf = (name, args = {}, result = { ok: true }, agent = {}) => ({ agent, name, arguments: args, result });

test('advanceRepeatChain：首次 count=1 不提醒；相同 key 累加，不同 key 重置', () => {
    const rt = runtime();
    let r = advanceRepeatChain(null, execOf('web_search', { q: 'a' }), rt);
    assert.equal(r.chain.count, 1);
    assert.equal(r.reminder, null);
    r = advanceRepeatChain(r.chain, execOf('web_search', { q: 'a' }), rt);
    assert.equal(r.chain.count, 2);
    assert.equal(r.reminder, null);
    r = advanceRepeatChain(r.chain, execOf('web_search', { q: 'b' }), rt);
    assert.equal(r.chain.count, 1);
});

test('advanceRepeatChain：命中首阈值 gentle，后续 detailed', () => {
    const rt = runtime();
    let chain = null;
    for (let i = 1; i <= 3; i += 1) {
        const r = advanceRepeatChain(chain, execOf('web_search', { q: 'a' }), rt);
        chain = r.chain;
        if (i === 3) {
            assert.ok(r.reminder);
            assert.equal(r.reminder.tier, 'gentle');
            assert.equal(r.reminder.count, 3);
        }
    }
    // 继续到 5（4 不提醒，5 detailed）
    for (let i = 4; i <= 5; i += 1) {
        const r = advanceRepeatChain(chain, execOf('web_search', { q: 'a' }), rt);
        chain = r.chain;
        if (i === 5) {
            assert.equal(r.reminder.tier, 'detailed');
            assert.match(r.reminder.text, /连续次数：5/);
        }
    }
});

test('advanceRepeatChain：denied/失败调用同样计数', () => {
    const rt = runtime();
    let chain = null;
    let reminder = null;
    for (let i = 1; i <= 3; i += 1) {
        const r = advanceRepeatChain(chain, execOf('fs_write', { p: 1 }, { ok: false, code: 'TOOL_DENIED' }), rt);
        chain = r.chain;
        if (r.reminder) reminder = r.reminder;
    }
    assert.ok(reminder, '被拒调用连续 3 次也应触发提醒');
    assert.equal(reminder.tool, 'fs_write');
});

test('advanceRepeatChain：restartCountAfter 成功匹配删链且本次不计；失败仍计数', () => {
    const rt = runtime({ restart: ['wait'] });
    let chain = null;
    chain = advanceRepeatChain(chain, execOf('web_search', { q: 'a' }), rt).chain;
    chain = advanceRepeatChain(chain, execOf('web_search', { q: 'a' }), rt).chain; // count2
    const reset = advanceRepeatChain(chain, execOf('wait', { ms: 100 }, { ok: true }), rt);
    assert.equal(reset.reset, true);
    assert.equal(reset.chain, null);
    // 重置后原工具再调一次从 1 开始，不触发
    const after = advanceRepeatChain(null, execOf('web_search', { q: 'a' }), rt);
    assert.equal(after.chain.count, 1);
    assert.equal(after.reminder, null);
    // restart 工具失败时不删链（仍按普通调用计数）
    const fail = advanceRepeatChain(chain, execOf('wait', { ms: 100 }, { ok: false }), rt);
    assert.equal(fail.reset, false);
});

test('advanceRepeatChain：include/exclude 透明（不计数不重置）；嵌套执行跳过', () => {
    const rt = runtime({ include: ['web_*'], exclude: ['echo'] });
    const r1 = advanceRepeatChain(null, execOf('echo', {}), rt);
    assert.equal(r1.skipped, true);
    assert.equal(r1.chain, null);
    const r2 = advanceRepeatChain(null, execOf('calc', {}), rt);
    assert.equal(r2.skipped, true);
    const nested = advanceRepeatChain(null, { agent: {}, name: 'web_search', arguments: {}, parent: {}, result: { ok: true } }, rt);
    assert.equal(nested.skipped, true);
});

test('advanceRepeatChain：自定义首阈值决定 gentle 档', () => {
    const rt = runtime({ thresholds: [2, 4] });
    let chain = null;
    let reminder = null;
    for (let i = 1; i <= 2; i += 1) {
        const r = advanceRepeatChain(chain, execOf('web_search', { q: 'a' }), rt);
        chain = r.chain;
        if (r.reminder) reminder = r.reminder;
    }
    assert.ok(reminder);
    assert.equal(reminder.tier, 'gentle');
    assert.equal(reminder.count, 2);
});

/* ------------------------------- 服务 ------------------------------- */

function setupService(config = {}) {
    const ctx = createContext();
    const guard = new RepeatGuardService(ctx, config);
    const agent = {};
    const session = { id: 's1' };
    const firePost = async (name, args, outcome = { ok: true }) =>
        ctx.waterfall(
            TOOL_EVENTS.TOOLS_POST_EXECUTE,
            { agent, session, call: { name, arguments: args }, outcome },
            async p => p.outcome,
        );
    const runPreStep = async (step, messages = []) =>
        ctx.waterfall(
            AGENT_EVENTS.AGENT_PRE_STEP,
            { agent, step, messages },
            async p => p,
        );
    return { ctx, guard, agent, session, firePost, runPreStep };
}

test('服务：连续 3 次相同调用 emit REPEAT_REMINDER 并入队，pre-step 瞬态注入 messages', async () => {
    const { ctx, firePost, runPreStep } = setupService({ thresholds: [3, 5, 8] });
    const events = [];
    ctx.on(GUARD_EVENTS.REPEAT_REMINDER, e => events.push(e));
    await firePost('web_search', { q: 'x' });
    await firePost('web_search', { q: 'x' });
    await firePost('web_search', { q: 'x' });
    assert.equal(events.length, 1);
    assert.equal(events[0].count, 3);
    assert.equal(events[0].tier, 'gentle');

    const pre = await runPreStep(2, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'u' }]);
    assert.equal(pre.messages.length, 3);
    assert.equal(pre.messages[2].role, 'user');
    assert.equal(pre.messages[2].source.kind, 'repeat-tool-reminder');
    assert.match(pre.messages[2].content, /重复/);
    // 注入是瞬态的：再次 pre-step 队列已清空，不重复注入
    const pre2 = await runPreStep(3, [{ role: 'system', content: 'sys' }]);
    assert.equal(pre2.messages.length, 1);
});

test('服务：step===1 新 turn 重置链（跨 turn 重复不算循环）', async () => {
    const { firePost, runPreStep } = setupService();
    await firePost('web_search', { q: 'x' });
    await firePost('web_search', { q: 'x' }); // count2
    await runPreStep(1, [{ role: 'user', content: '新 turn' }]); // 重置
    await firePost('web_search', { q: 'x' }); // 重置后 count1
    // 未达阈值，无事件（通过 pending 为空间接验证：pre-step 不注入）
    const pre = await runPreStep(2, []);
    assert.equal(pre.messages.length, 0);
});

test('服务：enabled=false 时不计数、不 emit、不注入', async () => {
    const { ctx, firePost, runPreStep } = setupService({ enabled: false });
    let fired = false;
    ctx.on(GUARD_EVENTS.REPEAT_REMINDER, () => { fired = true; });
    for (let i = 0; i < 5; i += 1) await firePost('web_search', { q: 'x' });
    assert.equal(fired, false);
    const pre = await runPreStep(2, []);
    assert.equal(pre.messages.length, 0);
});

test('服务：configure 热更新即时生效', async () => {
    const { guard, firePost, runPreStep } = setupService({ enabled: true });
    guard.configure({ enabled: false });
    assert.equal(guard.config.enabled, false);
    for (let i = 0; i < 4; i += 1) await firePost('web_search', { q: 'x' });
    let pre = await runPreStep(2, []);
    assert.equal(pre.messages.length, 0);
    guard.configure({ enabled: true, thresholds: [2] });
    await firePost('web_search', { q: 'y' });
    await firePost('web_search', { q: 'y' }); // 命中阈值 2
    pre = await runPreStep(2, []);
    assert.equal(pre.messages.length, 1);
});

test('服务：restartCountAfter 成功调用删链（端到端）', async () => {
    const { firePost, runPreStep } = setupService({ restartCountAfter: ['wait'] });
    await firePost('web_search', { q: 'x' });
    await firePost('web_search', { q: 'x' }); // count2
    await firePost('wait', { ms: 10 }, { ok: true }); // 删链
    await firePost('web_search', { q: 'x' }); // count1
    const pre = await runPreStep(2, []);
    assert.equal(pre.messages.length, 0);
});

test('服务：dispose 移除监听器，后续触发不报错', async () => {
    const { ctx, guard, firePost } = setupService();
    guard.dispose();
    assert.equal(ctx._listeners.get(TOOL_EVENTS.TOOLS_POST_EXECUTE)?.length || 0, 0);
    await assert.doesNotReject(firePost('web_search', { q: 'x' }));
});

test('服务：post-execute 异常被隔离，不阻断工具管线透传', async () => {
    const ctx = createContext();
    const guard = new RepeatGuardService(ctx, {});
    // 故意让 agent 为 null 触发内部安全分支（不应抛出）
    const out = await ctx.waterfall(
        TOOL_EVENTS.TOOLS_POST_EXECUTE,
        { agent: null, call: { name: 'x', arguments: {} }, outcome: { ok: true } },
        async p => p.outcome,
    );
    assert.deepEqual(out, { ok: true });
    guard.dispose();
});

/* ----------------------------- mountDsh 接线 ----------------------------- */

test('mountDsh：默认挂载 repeatGuard 服务；enabled:false 时配置关闭', () => {
    const root = mountDsh(createContext(), { repeatGuard: { enabled: true, thresholds: [3, 5, 8] } });
    assert.ok(root.repeatGuard instanceof RepeatGuardService);
    assert.equal(root.repeatGuard.config.enabled, true);
    assert.deepEqual(root.repeatGuard.config.thresholds, [3, 5, 8]);

    const off = mountDsh(createContext(), { repeatGuard: { enabled: false } });
    assert.equal(off.repeatGuard.config.enabled, false);
});

test('DEFAULT_REPEAT_GUARD_CONFIG 与上游默认一致 [3,5,8]', () => {
    assert.deepEqual(DEFAULT_REPEAT_GUARD_CONFIG.thresholds, [3, 5, 8]);
    assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.argumentsPreviewChars, 500);
    assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.enabled, true);
});
