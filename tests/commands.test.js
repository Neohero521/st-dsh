// tests/commands.test.js — 斜杠命令解析/补全/注册表
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, matchCommands, matchCommandParams, commandArgHint, createCommandRegistry } from '../src/ui/commands.js';
import { parseStCallArgs } from '../src/dsh/st-host-read.js';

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
        openModelPickerCalls: 0,
        setProviderCalls: [],
        regenerateCalls: 0,
        editCalls: 0,
        compactCalls: 0,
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
        openModelPicker() { this.openModelPickerCalls += 1; },
        // 模拟真实 chatView.setProvider 的副作用（写 settings + 系统反馈）
        setProvider(p) {
            this.setProviderCalls.push(p);
            settings.useRealGenerate = p === 'st';
            systems.push({ text: `生成后端已切换为「${p === 'st' ? '酒馆真实模型（st）' : '离线 Demo'}」`, tone: 'info' });
            return { ok: true };
        },
        regenerateLast() { this.regenerateCalls += 1; return { ok: true, message: '正在重新生成…' }; },
        editLastUser() { this.editCalls += 1; return { ok: true, message: '已进入编辑态。' }; },
        compactCurrent() { this.compactCalls += 1; return { ok: true }; },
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
    // /model 带参委托 chatView.setProvider，由视图层写 settings 并反馈
    assert.deepEqual(deps.chatView.setProviderCalls, ['st']);
    assert.equal(deps.settings.useRealGenerate, true);
    assert.match(deps.systems.at(-1).text, /真实模型/);
});

test('v0.9.0 /model 无参打开选择器；/regenerate、/edit 委托视图', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    reg.execute('/model');
    assert.equal(deps.chatView.openModelPickerCalls, 1);
    assert.match(deps.systems.at(-1).text, /生成后端/);
    reg.execute('/regenerate');
    assert.equal(deps.chatView.regenerateCalls, 1);
    reg.execute('/edit');
    assert.equal(deps.chatView.editCalls, 1);
});

test('commandArgHint：参数阶段返回 usage 提示，命令名阶段返回 null', () => {
    const cmds = [
        { name: 'model', aliases: ['模型'], description: '切换后端', usage: '/model [demo|st]' },
        { name: 'export', aliases: [], description: '导出', usage: '/export [md|json]' },
        { name: 'help', aliases: [], description: '帮助', usage: '/help' },
    ];
    const h1 = commandArgHint('/model ', cmds);
    assert.equal(h1.command.name, 'model');
    assert.equal(h1.usage, '/model [demo|st]');
    assert.equal(h1.entered, '');
    const h2 = commandArgHint('/export json', cmds);
    assert.equal(h2.usage, '/export [md|json]');
    assert.equal(h2.entered, 'json');
    assert.equal(commandArgHint('/mod', cmds), null); // 仍在命令名阶段
    assert.equal(commandArgHint('/help', cmds), null); // 无空格 → 命令名阶段，返回 null
    assert.equal(commandArgHint('hello', cmds), null);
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

test('v0.10.0 matchCommandParams：参数阶段枚举候选（前缀过滤、尾空格、已完成参数）', () => {
    const cmds = [
        { name: 'model', aliases: ['模型'], params: [{ name: 'provider', values: ['demo', 'st'], labels: { demo: '离线', st: '真实' } }] },
        { name: 'approve', params: [{ name: 'mode', values: ['on', 'off'] }] },
        { name: 'export', params: [{ name: 'format', values: ['md', 'json'] }] },
        { name: 'rename', params: [] }, // 自由文本，无枚举
    ];
    // 命令名阶段（无空格）返回 null
    assert.equal(matchCommandParams('/mod', cmds), null);
    // /model d → 第一个参数 token=d，前缀匹配 demo
    const m1 = matchCommandParams('/model d', cmds);
    assert.equal(m1.command.name, 'model');
    assert.equal(m1.paramIndex, 0);
    assert.equal(m1.token, 'd');
    assert.deepEqual(m1.candidates.map(c => c.value), ['demo']);
    assert.equal(m1.candidates[0].label, '离线');
    // /model 尾空格 → 空 token，列出全部
    const m2 = matchCommandParams('/model ', cmds);
    assert.equal(m2.paramIndex, 0);
    assert.equal(m2.token, '');
    assert.deepEqual(m2.candidates.map(c => c.value), ['demo', 'st']);
    // /approve o → on/off（两者都以 o 开头）；/approve of → off
    assert.deepEqual(matchCommandParams('/approve o', cmds).candidates.map(c => c.value), ['on', 'off']);
    assert.deepEqual(matchCommandParams('/approve of', cmds).candidates.map(c => c.value), ['off']);
    // /export j → json
    assert.deepEqual(matchCommandParams('/export j', cmds).candidates.map(c => c.value), ['json']);
    // 已完整输入且唯一匹配时不弹层（避免打扰）
    assert.equal(matchCommandParams('/model demo', cmds), null);
    // 无 params 的自由文本命令返回 null
    assert.equal(matchCommandParams('/rename 新标题', cmds), null);
    // 超出参数个数（/model demo 尾空格进入第二参数）返回 null
    assert.equal(matchCommandParams('/model demo ', cmds), null);
    // 非斜杠文本返回 null
    assert.equal(matchCommandParams('model d', cmds), null);
});

test('v0.10.0 /compact 委托 chatView.compactCurrent', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    const r = reg.execute('/compact');
    assert.equal(r.handled, true);
    assert.equal(deps.chatView.compactCalls, 1);
    // 中文别名同样委托
    reg.execute('/压缩');
    assert.equal(deps.chatView.compactCalls, 2);
});

test('v0.10.0 命令注册表为枚举命令声明 params', () => {
    const deps = makeDeps();
    const reg = createCommandRegistry(deps);
    const catalog = reg.list();
    const byName = Object.fromEntries(catalog.map(c => [c.name, c]));
    assert.ok(byName.model.params?.some(p => p.values.includes('demo') && p.values.includes('st')));
    assert.ok(byName.approve.params?.some(p => p.values.includes('on') && p.values.includes('off')));
    assert.ok(byName.export.params?.some(p => p.values.includes('md') && p.values.includes('json')));
    assert.ok(byName.todo.params?.some(p => p.values.includes('clear')));
    // /compact 不再是占位，而是委托视图
    assert.equal(typeof byName.compact.run, 'function');
});

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test('v0.12.0 /st status|tools|macro 经 chatView 桥接方法回写系统消息', async () => {
    const deps = makeDeps();
    deps.chatView.stStatus = async () => ({
        ok: true,
        snapshot: { available: true, characterName: '艾拉', characterId: 7, model: 'gpt-x', mainApi: 'openai', chatLength: 3, chatId: 'c1', activeWorldBooks: ['世界观'] },
        bridge: { available: true, generating: false, eventCount: 2 },
    });
    deps.chatView.stMacroPreview = async (text) => ({ ok: true, input: text, output: '艾拉 你好' });
    deps.ctx.tools.getAll = () => [
        { name: 'st_get_context', risk: 'low', description: '读取上下文' },
        { name: 'st_slash', risk: 'high', description: '执行酒馆命令' },
    ];
    const reg = createCommandRegistry(deps);

    reg.execute('/st status');
    await tick();
    assert.match(deps.systems.at(-1).text, /酒馆宿主：已连接/);
    assert.match(deps.systems.at(-1).text, /艾拉/);
    assert.match(deps.systems.at(-1).text, /世界观/);

    reg.execute('/st tools');
    await tick();
    assert.match(deps.systems.at(-1).text, /st_slash/);
    assert.match(deps.systems.at(-1).text, /st_get_context/);

    reg.execute('/st macro {{char}} 你好');
    await tick();
    assert.match(deps.systems.at(-1).text, /宏预览/);
    assert.match(deps.systems.at(-1).text, /艾拉 你好/);
});

test('v0.12.0 /st slash 高危子命令经 callStTool 转发（命令层显式触发即确认）', async () => {
    const deps = makeDeps();
    const calls = [];
    deps.chatView.callStTool = async (name, args) => { calls.push([name, args]); return { ok: true, result: 'echo-ok' }; };
    const reg = createCommandRegistry(deps);
    reg.execute('/st slash echo hi');
    await tick();
    assert.deepEqual(calls, [['st_slash', { command: 'echo', args: 'hi' }]]);
    assert.match(deps.systems.at(-1).text, /已执行/);
    assert.match(deps.systems.at(-1).text, /echo-ok/);
});

test('v0.12.0 /st status 在 chatView.stStatus 缺失时明确提示接口未就绪（而非“未知”）', async () => {
    const deps = makeDeps(); // 故意不提供 stStatus，模拟接线漏转发
    const reg = createCommandRegistry(deps);
    reg.execute('/st status');
    await tick();
    assert.match(deps.systems.at(-1).text, /接口未就绪/);
});

/* ---------------- v0.15.2 /st call 参数解析（JSON + key=value） ---------------- */

test('parseStCallArgs：空参 / JSON 对象 / key=value 类型推断 / 非法形态', () => {
    assert.deepEqual(parseStCallArgs(''), { ok: true, args: {} });
    assert.deepEqual(parseStCallArgs('{"limit":10}').args, { limit: 10 });
    assert.deepEqual(parseStCallArgs('{"book":"x"}').args, { book: 'x' });

    const kv = parseStCallArgs('book=__cdp_no_such_book__ limit=5 flag=true');
    assert.equal(kv.ok, true);
    assert.deepEqual(kv.args, { book: '__cdp_no_such_book__', limit: 5, flag: true });

    const quoted = parseStCallArgs('key="剑,武器" disabled=false');
    assert.equal(quoted.ok, true);
    assert.deepEqual(quoted.args, { key: '剑,武器', disabled: false });

    const arr = parseStCallArgs('[1,2]');
    assert.equal(arr.ok, false);
    const bad = parseStCallArgs('bogus-token');
    assert.equal(bad.ok, false);
});

test('v0.15.2 /st call 同时支持 JSON 与 key=value，失败回写带错误码（N5b 回归）', async () => {
    const deps = makeDeps();
    const calls = [];
    deps.chatView.callStTool = async (name, args) => {
        calls.push([name, args]);
        if (name === 'st_world_entry_list') {
            return { ok: false, error: 'ST_WORLD_BOOK_NOT_FOUND', message: '未找到世界书「__cdp_no_such_book__」' };
        }
        return { ok: true, result: 'ok' };
    };
    deps.ctx.tools = {
        get: (n) => ({ name: n, risk: 'low' }),
        getAll: () => [{ name: 'st_world_entry_list', risk: 'low' }],
    };
    const reg = createCommandRegistry(deps);

    reg.execute('/st call st_chat_list {"limit":10}');
    await tick();
    assert.deepEqual(calls[0], ['st_chat_list', { limit: 10 }]);

    reg.execute('/st call st_world_entry_list book=__cdp_no_such_book__ limit=5');
    await tick();
    assert.deepEqual(calls[1], ['st_world_entry_list', { book: '__cdp_no_such_book__', limit: 5 }]);
    assert.match(deps.systems.at(-1).text, /ST_WORLD_BOOK_NOT_FOUND/);

    // 非法参数不调用工具
    const before = calls.length;
    reg.execute('/st call st_chat_list bogus');
    await tick();
    assert.equal(calls.length, before);
    assert.match(deps.systems.at(-1).text, /参数解析失败/);
});

test('v0.15.2 /st call high 工具在 confirm 取消时不执行', async () => {
    const deps = makeDeps();
    const calls = [];
    deps.chatView.callStTool = async (n, a) => { calls.push([n, a]); return { ok: true }; };
    deps.ctx.tools = { get: () => ({ name: 'st_slash', risk: 'high' }), getAll: () => [] };

    const originalConfirm = globalThis.window?.confirm;
    if (typeof globalThis !== 'undefined') {
        globalThis.window = globalThis.window || {};
        globalThis.window.confirm = () => false;
    }
    const reg = createCommandRegistry(deps);
    reg.execute('/st call st_slash command=echo');
    await tick();
    assert.equal(calls.length, 0);
    assert.match(deps.systems.at(-1).text, /已取消/);

    if (originalConfirm === undefined && globalThis.window) delete globalThis.window.confirm;
});
