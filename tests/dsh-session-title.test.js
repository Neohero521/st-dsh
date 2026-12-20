// tests/dsh-session-title.test.js — 会话自动标题：纯函数 + SessionTitleService + 持久化来源 + 通道复用
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore } from '../src/dsh/session.js';
import { PersistenceService, MemoryStorage } from '../src/dsh/persistence.js';
import {
    SessionTitleService,
    TITLE_SOURCES,
    normalizeTitle,
    buildTitlePrompt,
    pickFirstUserText,
    shouldAutoTitle,
} from '../src/dsh/session-title.js';
import { createSessionTitleGenerator } from '../src/planner.js';
import { SESSION_EVENTS } from '../src/dsh/events.js';

function setup(config = {}) {
    const ctx = createContext();
    const sessions = new SessionStore(ctx);
    const backend = new MemoryStorage();
    const persistence = new PersistenceService(ctx, { backend, debounceMs: 0 });
    const titles = new SessionTitleService(ctx, config);
    return { ctx, sessions, persistence, titles, backend };
}

function userSession(sessions, id, text = '帮我写一个爬虫脚本') {
    const s = sessions.create(id);
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: text });
    return s;
}

/* ------------------------------- 纯函数 ------------------------------- */

test('normalizeTitle 去 markdown/前缀/引号/换行/结尾句读', () => {
    assert.equal(normalizeTitle('  **标题：**  写爬虫。\n'), '写爬虫');
    assert.equal(normalizeTitle('「我的会话」'), '我的会话');
    assert.equal(normalizeTitle('Title:  季度复盘！'), '季度复盘');
    assert.equal(normalizeTitle('`代码` 任务'), '代码 任务');
});

test('normalizeTitle 超长按字符截断并补省略号，总长度 ≤ maxChars', () => {
    const long = '中'.repeat(30);
    const out = normalizeTitle(long, { maxChars: 20 });
    assert.ok(Array.from(out).length <= 20, `长度应 ≤20，实际 ${Array.from(out).length}`);
    assert.ok(out.endsWith('…'));
    assert.equal(Array.from(out).length, 20);
});

test('normalizeTitle 空串/纯标点/ null 返回 null', () => {
    assert.equal(normalizeTitle('   '), null);
    assert.equal(normalizeTitle('。！？'), null);
    assert.equal(normalizeTitle(null), null);
    assert.equal(normalizeTitle(undefined), null);
});

test('buildTitlePrompt 含用户文本与字数约束', () => {
    const p = buildTitlePrompt('  帮我做个数据看板  ', { maxChars: 18 });
    assert.match(p, /数据看板/);
    assert.match(p, /18/);
    assert.match(p, /只输出标题/);
});

test('pickFirstUserText 优先显式 fallback，否则取首条 user 事件', () => {
    const { sessions } = setup();
    const s = userSession(sessions, 's1', '事件里的首条消息');
    assert.equal(pickFirstUserText(s, '显式传入'), '显式传入');
    assert.equal(pickFirstUserText(s), '事件里的首条消息');
    assert.equal(pickFirstUserText(new SessionLike()), '');
});

function SessionLike() { return { events: [] }; }

test('shouldAutoTitle 各守卫分支', () => {
    assert.equal(shouldAutoTitle({ session: { meta: {} }, enabled: true, hasGenerator: true }).ok, true);
    assert.equal(shouldAutoTitle({ session: { meta: {} }, enabled: false }).reason, 'disabled');
    assert.equal(shouldAutoTitle({ session: null }).reason, 'no-session');
    assert.equal(shouldAutoTitle({ session: { meta: { manualTitle: true } } }).reason, 'manual-locked');
    assert.equal(shouldAutoTitle({ session: { meta: { titleGenerated: true } } }).reason, 'already-generated');
    assert.equal(shouldAutoTitle({ session: { meta: { titleSource: 'llm' } } }).reason, 'already-generated');
    assert.equal(shouldAutoTitle({ session: { meta: {} }, hasGenerator: false }).reason, 'no-generator');
});

/* ------------------------------- 服务编排 ------------------------------- */

test('schedule 成功：写 meta、追加 session/title 事件、持久化索引保留 LLM 标题', async () => {
    const { sessions, persistence, titles } = setup();
    const s = userSession(sessions, 's1');
    titles.configure({ generate: async () => '爬虫脚本' });

    const res = await titles.schedule('s1');
    assert.equal(res.ok, true);
    assert.equal(res.source, TITLE_SOURCES.LLM);
    assert.equal(res.title, '爬虫脚本');
    assert.equal(s.meta.title, '爬虫脚本');
    assert.equal(s.meta.titleSource, 'llm');
    assert.equal(s.meta.titleGenerated, true);
    assert.ok(s.events.some(e => e.type === SESSION_EVENTS.SESSION_TITLE));
    const summary = persistence.getSummary('s1');
    assert.equal(summary.title, '爬虫脚本');
    assert.equal(summary.titleSource, 'llm');
    assert.equal(summary.titleGenerated, true);
});

test('schedule 生成失败：不写 LLM meta，回退派生标题且不抛错', async () => {
    const { sessions, persistence, titles } = setup();
    const s = userSession(sessions, 's2', '失败回退的首条消息');
    titles.configure({ generate: async () => { throw new Error('upstream 500'); } });

    const res = await titles.schedule('s2');
    assert.equal(res.ok, false);
    assert.equal(res.source, TITLE_SOURCES.DERIVED);
    assert.match(res.reason, /generate-failed/);
    assert.notEqual(s.meta.titleSource, 'llm');
    assert.equal(persistence.getSummary('s2').title, '失败回退的首条消息');
});

test('schedule 空标题：回退派生', async () => {
    const { sessions, titles } = setup();
    const s = userSession(sessions, 's3');
    titles.configure({ generate: async () => '。！？' });
    const res = await titles.schedule('s3');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'empty-title');
    assert.notEqual(s.meta.titleSource, 'llm');
});

test('manualTitle 锁定：不调用生成器', async () => {
    const { sessions, titles } = setup();
    const s = sessions.create('s4', { manualTitle: true, title: '手动标题' });
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: 'x' });
    let calls = 0;
    titles.configure({ generate: async () => { calls += 1; return '不应使用'; } });

    const res = await titles.schedule('s4');
    assert.equal(res.reason, 'manual-locked');
    assert.equal(calls, 0);
    assert.equal(s.meta.title, '手动标题');
});

test('已生成 LLM 标题：不重复调度', async () => {
    const { sessions, titles } = setup();
    const s = sessions.create('s5', { titleGenerated: true, titleSource: 'llm', title: '已有标题' });
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: 'x' });
    let calls = 0;
    titles.configure({ generate: async () => { calls += 1; return 'y'; } });
    const res = await titles.schedule('s5');
    assert.equal(res.reason, 'already-generated');
    assert.equal(calls, 0);
});

test('disabled / 无生成器 / 无用户消息 均安全跳过', async () => {
    // disabled
    {
        const { sessions, titles } = setup();
        userSession(sessions, 's6');
        titles.configure({ enabled: false, generate: async () => 'x' });
        assert.equal((await titles.schedule('s6')).reason, 'disabled');
    }
    // 无生成器（同一 ctx 内有会话，但 service 未注入 generate）
    {
        const { sessions, titles } = setup();
        userSession(sessions, 's7');
        assert.equal((await titles.schedule('s7')).reason, 'no-generator');
    }
    // 无用户消息（会话存在但无 USER_MESSAGE 事件，也未显式传 userText）
    {
        const { sessions, titles } = setup();
        sessions.create('s8');
        titles.configure({ generate: async () => 'x' });
        assert.equal((await titles.schedule('s8')).reason, 'no-user-message');
    }
});

test('同会话并发调度去重：generate 只调用一次', async () => {
    const { sessions, titles } = setup();
    userSession(sessions, 's9');
    let calls = 0;
    let resolveGen;
    titles.configure({
        generate: () => new Promise((resolve) => {
            calls += 1;
            resolveGen = resolve;
        }),
    });
    const p1 = titles.schedule('s9');
    const p2 = titles.schedule('s9');
    assert.equal(p1, p2);
    resolveGen('去重标题');
    const res = await p1;
    assert.equal(res.ok, true);
    assert.equal(calls, 1);
});

test('cancel 中止进行中的标题生成', async () => {
    const { sessions, titles } = setup();
    userSession(sessions, 's10');
    titles.configure({
        generate: ({ signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            });
        }),
    });
    const p = titles.schedule('s10');
    titles.cancel('s10');
    const res = await p;
    assert.equal(res.reason, 'cancelled');
});

/* ------------------------------- 持久化来源 ------------------------------- */

test('saveSession 非手动但 meta.titleSource=llm 时保留 AI 标题，不被派生覆盖', () => {
    const { sessions, persistence } = setup();
    const s = sessions.create('p1');
    s.append(SESSION_EVENTS.USER_MESSAGE, { content: '这是一条很长的首条用户消息，用于验证派生标题本应被截断但 AI 标题优先' });
    s.meta.title = 'AI 精炼标题';
    s.meta.titleSource = 'llm';
    s.meta.titleGenerated = true;
    persistence.saveSession(s);
    const summary = persistence.getSummary('p1');
    assert.equal(summary.title, 'AI 精炼标题');
    assert.equal(summary.titleSource, 'llm');
});

test('renameSession 置 manual 来源并锁定', () => {
    const { sessions, persistence } = setup();
    const s = userSession(sessions, 'p2', '原始消息');
    persistence.saveSession(s);
    const updated = persistence.renameSession('p2', '手动改名');
    assert.equal(updated.manualTitle, true);
    assert.equal(updated.titleSource, 'manual');
    assert.equal(updated.titleGenerated, true);
    assert.equal(persistence.getSummary('p2').title, '手动改名');
});

test('forkSession 继承 titleSource/titleGenerated，副本显式 manual 锁定', () => {
    const { sessions, persistence } = setup();
    const s = userSession(sessions, 'p3', '需要分叉的会话');
    s.meta.title = 'AI 标题';
    s.meta.titleSource = 'llm';
    s.meta.titleGenerated = true;
    persistence.saveSession(s);
    const fork = persistence.forkSession('p3');
    assert.ok(fork);
    assert.equal(fork.meta.titleSource, 'llm');
    assert.equal(fork.meta.titleGenerated, true);
    assert.equal(fork.meta.manualTitle, true);
    assert.ok(fork.meta.title.endsWith('副本'));
});

/* ------------------------------- 通道复用（resolveChatChannel） ------------------------------- */

test('createSessionTitleGenerator 纯净通道走注入的 generateRaw', async () => {
    const { sessions } = setup();
    let calledWith = null;
    const gen = createSessionTitleGenerator({
        usePreset: false,
        generateRaw: async (args) => {
            calledWith = args;
            return '  爬虫脚本标题  ';
        },
    });
    const out = await gen({ userText: '帮我写爬虫' });
    // planner raw 分支经 stripToolMarkup 清洗，首尾空白被去除
    assert.equal(out, '爬虫脚本标题');
    assert.ok(calledWith, '应调用 generateRaw');
    assert.match(JSON.stringify(calledWith.prompt || calledWith), /标题/);
});

test('createSessionTitleGenerator 预设通道走注入的 generateQuietPrompt', async () => {
    let quietCalled = false;
    const gen = createSessionTitleGenerator({
        usePreset: true,
        useTavernHelper: false,
        generateQuietPrompt: async ({ quietPrompt }) => {
            quietCalled = true;
            assert.match(quietPrompt, /标题/);
            return '预设通道标题';
        },
    });
    const out = await gen({ userText: '做个看板' });
    assert.equal(out, '预设通道标题');
    assert.equal(quietCalled, true);
});
