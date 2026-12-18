// tests/commands.test.js — 斜杠命令解析/补全/注册表
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, matchCommands, createCommandRegistry } from '../src/ui/commands.js';

test('parseCommand：名称/参数/别名', () => {
    assert.deepEqual(parseCommand('/help'), { name: 'help', rawName: 'help', args: '', argList: [] });
    const p = parseCommand('/todo clear');
    assert.equal(p.name, 'todo');
    assert.deepEqual(p.argList, ['clear']);
    assert.equal(parseCommand('普通消息'), null);
    assert.equal(parseCommand('/'), null);
    assert.equal(parseCommand('/模型 st').name, '模型'); // 中文别名原样保留，注册表按小写匹配
});

test('matchCommands：仅命令名阶段补全，支持前缀与空查询', () => {
    const cmds = [
        { name: 'help', aliases: ['帮助'], description: 'h' },
        { name: 'todo', aliases: ['任务'], description: 't' },
        { name: 'tools', aliases: [], description: 'tl' },
    ];
    assert.equal(matchCommands('/', cmds).length, 3);
    assert.equal(matchCommands('/to', cmds).map(c => c.name).join(','), 'todo,tools');
    assert.equal(matchCommands('/帮', cmds).map(c => c.name).join(','), 'help');
    assert.equal(matchCommands('/todo ', cmds).length, 0); // 进入参数阶段不弹
    assert.equal(matchCommands('hello', cmds).length, 0);
});

function makeDeps(overrides = {}) {
    const systems = [];
    const settings = { autoApproveLow: true, useRealGenerate: false };
    const chatView = {
        currentSessionId: 's1',
        newSessionCalls: 0,
        abortCalls: 0,
        clearCalls: 0,
        openSessionsCalls: 0,
        renameModalCalls: 0,
        searchCalls: [],
        renameCalls: [],
        pinCalls: [],
        archiveCalls: [],
        forkCalls: [],
        exportCalls: [],
        newSession() { this.newSessionCalls += 1; },
        abortCurrentAgent() { this.abortCalls += 1; },
        clearCurrentSession() { this.clearCalls += 1; },
        openSessions() { this.openSessionsCalls += 1; },
        openRenameModal() { this.renameModalCalls += 1; },
        searchSessions(q) { this.searchCalls.push(q); },
        renameCurrent(t) { this.renameCalls.push(t); return { ok: true, message: 'ok' }; },
        setPinCurrent(v) { this.pinCalls.push(v); return { ok: true }; },
        setArchiveCurrent(v) { this.archiveCalls.push(v); return { ok: true }; },
        forkCurrent(t) { this.forkCalls.push(t); return { ok: true }; },
        exportCurrent(f) { this.exportCalls.push(f); return { ok: true }; },
    };
    const ctx = {
        sessions: { get: () => ({ id: 's1', events: [{ type: 'x' }] }) },
        tools: { getAll: () => [{ name: 'echo', risk: 'low', description: '回显' }] },
        todo: { current: () => [{ content: 'a', status: 'pending' }], clear() {} },
    };
    return {
        systems, settings, chatView, ctx,
        getSettings: () => settings,
        saveSettings: () => { settings.saved = true; },
        appendSystem: (text, tone) => systems.push({ text, tone }),
        refreshTodo: () => { },
        ...overrides,
    };
}

test('注册表：help 列出命令；未知命令返回 unknown', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    const r = reg.execute('/help');
    assert.equal(r.handled, true);
    assert.match(deps.systems[0].text, /\/new/);
    assert.match(deps.systems[0].text, /\/todo/);
    const unknown = reg.execute('/nope');
    assert.equal(unknown.handled, false);
    assert.equal(unknown.unknown, true);
});

test('new/abort 命令调用视图句柄', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    reg.execute('/new');
    assert.equal(deps.chatView.newSessionCalls, 1);
    reg.execute('/中止'); // 中文别名
    assert.equal(deps.chatView.abortCalls, 1);
});

test('approve/model 切换设置并保存', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    reg.execute('/approve off');
    assert.equal(deps.settings.autoApproveLow, false);
    assert.equal(deps.settings.saved, true);
    reg.execute('/model st');
    assert.equal(deps.settings.useRealGenerate, true);
    assert.match(deps.systems.at(-1).text, /真实模型/);
});

test('todo 命令列出清单；/todo clear 调用清空', () => {
    const deps = makeDeps();
    let cleared = false;
    deps.ctx.todo.clear = () => { cleared = true; };
    const reg = createCommandRegistry(deps);
    reg.execute('/todo');
    assert.match(deps.systems.at(-1).text, /a/);
    reg.execute('/todo clear');
    assert.equal(cleared, true);
});

test('tools 命令列出工具与风险', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    reg.execute('/tools');
    assert.match(deps.systems.at(-1).text, /echo/);
    assert.match(deps.systems.at(-1).text, /low/);
});

test('clear 命令在确认取消时不清空', () => {
    const deps = makeDeps();
    const originalConfirm = globalThis.window?.confirm;
    if (typeof globalThis !== 'undefined') {
        globalThis.window = globalThis.window || {};
        globalThis.window.confirm = () => false;
    }
    const reg = createCommandRegistry(deps);
    reg.execute('/clear');
    assert.equal(deps.chatView.clearCalls, 0);
    if (originalConfirm === undefined && globalThis.window) delete globalThis.window.confirm;
});

test('v0.8.0 会话管理命令调用 chatView 对应方法', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    reg.execute('/sessions');
    assert.equal(deps.chatView.openSessionsCalls, 1);
    reg.execute('/search 计算器');
    assert.deepEqual(deps.chatView.searchCalls, ['计算器']);
    reg.execute('/rename 新标题');
    assert.deepEqual(deps.chatView.renameCalls, ['新标题']);
    reg.execute('/rename'); // 无参 → 打开重命名模态
    assert.equal(deps.chatView.renameModalCalls, 1);
    reg.execute('/pin');
    assert.deepEqual(deps.chatView.pinCalls, [true]);
    reg.execute('/unpin');
    assert.deepEqual(deps.chatView.pinCalls, [true, false]);
    reg.execute('/archive');
    assert.deepEqual(deps.chatView.archiveCalls, [true]);
    reg.execute('/unarchive');
    assert.deepEqual(deps.chatView.archiveCalls, [true, false]);
    reg.execute('/fork 副本');
    assert.deepEqual(deps.chatView.forkCalls, ['副本']);
    reg.execute('/export json');
    assert.deepEqual(deps.chatView.exportCalls, ['json']);
    reg.execute('/export'); // 默认 md
    assert.deepEqual(deps.chatView.exportCalls, ['json', 'md']);
});

test('v0.8.0 help 列出会话管理命令', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    reg.execute('/help');
    const text = deps.systems[0].text;
    for (const name of ['/sessions', '/rename', '/pin', '/archive', '/fork', '/export', '/search']) {
        assert.match(text, new RegExp(name.replace('/', '\\/')));
    }
});
