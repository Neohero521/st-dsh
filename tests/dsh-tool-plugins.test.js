// tests/dsh-tool-plugins.test.js — P1-3 第三方工具插件热重载
// 覆盖：id/元数据/manifest 纯函数、install/load/reload/unload/remove/启停、
// 加载失败半加载兜底、dispose 与工具注销、模型只读安全边界、mountDsh 接线与自动加载。
// Node 环境无 URL.createObjectURL，服务 code 分支回退 data: URL 动态 import。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import { ToolPluginService, ToolPluginError, TOOL_PLUGIN_ERROR_CODES, isPluginId, normalizePluginId, normalizePluginMeta, extractPluginManifest, projectPluginInfo } from '../src/dsh/tool-plugins.js';
import { registerToolPluginTool, TOOL_PLUGIN_LIST_NAME } from '../src/tools/tool-plugin.js';
import { mountDsh } from '../src/dsh/index.js';
import { ALL_EVENTS } from '../src/dsh/events.js';

function setup({ config = {}, registerTool = true } = {}) {
    const ctx = createContext();
    new ToolsService(ctx);
    const toolPlugins = new ToolPluginService(ctx, { enabled: true, autoLoad: false, ...config });
    if (registerTool) registerToolPluginTool(ctx);
    return { ctx, tools: ctx.tools, toolPlugins };
}

function pluginSource({ toolName = 'tp_echo', reply = 'pong', risk = 'low', dispose = false, returnDisposer = false, leakThenThrow = false } = {}) {
    const disposeExport = dispose ? 'export function dispose(){ globalThis.__tpDisposed = true; }' : '';
    const returnStmt = returnDisposer ? 'return () => { globalThis.__tpReturnDispose = true; };' : '';
    const leak = leakThenThrow
        ? 'ctx.tools.register({ name: "tp_leak", risk: "low", description: "leak", parameters: { type: "object", properties: {} }, async execute(){ return { ok:true }; } }); throw new Error("after register");'
        : '';
    return `
export const name = "${toolName}-pack";
export const version = "1.2.3";
export function register(ctx) {
  ctx.tools.register({ name: "${toolName}", risk: "${risk}", description: "test plugin tool", parameters: { type: "object", properties: {} }, async execute() { return { ok: true, reply: "${reply}" }; } });
  ${leak}
  ${returnStmt}
}
${disposeExport}
`;
}

/* ------------------------------- 纯函数 ------------------------------- */

test('isPluginId / normalizePluginId：语法、清洗与非法拒绝', () => {
    assert.equal(isPluginId('my-pack'), true);
    assert.equal(isPluginId('a'), true);
    assert.equal(isPluginId('MyPack'), false);
    assert.equal(isPluginId('a_b'), false);
    assert.equal(isPluginId('-x'), false);
    assert.equal(normalizePluginId('My Pack!'), 'my-pack');
    assert.throws(() => normalizePluginId('!!!'), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.INVALID_ID);
});

test('normalizePluginMeta：code/url 识别、必填、长度、enabled 默认与 installedAt 保留', () => {
    const code = normalizePluginMeta({ id: 'p1', source: 'export default {}' });
    assert.equal(code.sourceType, 'code');
    assert.equal(code.enabled, true);
    assert.equal(code.name, 'p1');
    const url = normalizePluginMeta({ id: 'p2', source: 'https://example.com/p.js' });
    assert.equal(url.sourceType, 'url');
    assert.throws(() => normalizePluginMeta({ id: 'p3', source: '' }), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    assert.throws(() => normalizePluginMeta({ id: 'p4', source: 'ftp://x' }), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    assert.throws(() => normalizePluginMeta({ id: 'p5', source: 'x'.repeat(300000) }), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    const existing = { installedAt: 1000 };
    const kept = normalizePluginMeta({ id: 'p1', source: 'x' }, { existing });
    assert.equal(kept.installedAt, 1000);
    assert.ok(kept.updatedAt >= 1000);
});

test('extractPluginManifest：default/命名导出与缺失 register', () => {
    const def = extractPluginManifest({ default: { name: 'd', version: '9', register() {} } }, 'fb');
    assert.equal(def.name, 'd');
    assert.equal(def.version, '9');
    const named = extractPluginManifest({ name: 'n', install() {} }, 'fb');
    assert.equal(typeof named.register, 'function');
    assert.throws(() => extractPluginManifest({ default: { name: 'x' } }, 'fb'), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.INVALID_MANIFEST);
});

test('projectPluginInfo：合并元数据与运行时状态', () => {
    const info = projectPluginInfo({ id: 'p', name: 'n', version: '1', sourceType: 'code', enabled: true, installedAt: 1, updatedAt: 2 }, { status: 'loaded', toolNames: ['t'], error: null, loadedAt: 3 });
    assert.equal(info.status, 'loaded');
    assert.deepEqual(info.toolNames, ['t']);
    const idle = projectPluginInfo({ id: 'p', name: 'n', version: '1', sourceType: 'code', enabled: true }, null);
    assert.equal(idle.status, 'idle');
});

/* ------------------------------- 生命周期 ------------------------------- */

test('install 代码插件：加载、注册工具并可经管线执行', async () => {
    const env = setup();
    const record = await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ reply: 'hello' }) });
    assert.equal(record.status, 'loaded');
    assert.deepEqual(record.toolNames, ['tp_echo']);
    assert.ok(env.tools.get('tp_echo'));
    const results = await env.tools.execute([{ name: 'tp_echo', arguments: {} }], { agent: {}, signal: new AbortController().signal });
    assert.equal(results[0].ok, true);
    assert.equal(results[0].result.reply, 'hello');
});

test('install 同 id 不 overwrite 抛 ALREADY_EXISTS；overwrite 成功', async () => {
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource() });
    await assert.rejects(() => env.toolPlugins.install({ id: 'tp1', source: pluginSource() }), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.ALREADY_EXISTS);
    const record = await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ reply: 'new' }), overwrite: true });
    assert.equal(record.status, 'loaded');
});

test('reload：新源码生效且旧实例被替换', async () => {
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ reply: 'old' }) });
    const before = await env.tools.execute([{ name: 'tp_echo', arguments: {} }], { agent: {} });
    assert.equal(before[0].result.reply, 'old');
    await env.toolPlugins.reload('tp1'); // 相同 source 也应幂等重载
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ reply: 'new' }), overwrite: true });
    const after = await env.tools.execute([{ name: 'tp_echo', arguments: {} }], { agent: {} });
    assert.equal(after[0].result.reply, 'new');
});

test('unload：注销工具并调用插件 dispose（导出函数）', async () => {
    delete globalThis.__tpDisposed;
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ dispose: true }) });
    assert.ok(env.tools.get('tp_echo'));
    await env.toolPlugins.unload('tp1');
    assert.equal(env.tools.get('tp_echo'), null);
    assert.equal(globalThis.__tpDisposed, true);
    delete globalThis.__tpDisposed;
});

test('unload：register 返回的 disposer 被调用', async () => {
    delete globalThis.__tpReturnDispose;
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ returnDisposer: true }) });
    await env.toolPlugins.unload('tp1');
    assert.equal(globalThis.__tpReturnDispose, true);
    delete globalThis.__tpReturnDispose;
});

test('remove：卸载并从配置删除', async () => {
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource() });
    await env.toolPlugins.remove('tp1');
    assert.equal(env.toolPlugins.get('tp1'), null);
    assert.equal(env.tools.get('tp_echo'), null);
    assert.equal(env.toolPlugins.getPlugins().length, 0);
});

test('setEnabled：禁用卸载、启用重新加载', async () => {
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource() });
    await env.toolPlugins.setEnabled('tp1', false);
    assert.equal(env.tools.get('tp_echo'), null);
    assert.equal(env.toolPlugins.get('tp1').status, 'disabled');
    await env.toolPlugins.setEnabled('tp1', true);
    assert.ok(env.tools.get('tp_echo'));
    assert.equal(env.toolPlugins.get('tp1').status, 'loaded');
});

test('加载失败：status=error 且半加载工具被兜底注销', async () => {
    const env = setup();
    const record = await env.toolPlugins.install({ id: 'tp1', source: pluginSource({ leakThenThrow: true }) });
    assert.equal(record.status, 'error');
    assert.match(record.error, /after register/);
    assert.equal(env.tools.get('tp_leak'), null);
    assert.equal(env.tools.get('tp_echo'), null);
});

test('系统禁用：load 抛 DISABLED；enabled 插件安装后不自动加载', async () => {
    const env = setup();
    env.toolPlugins.configure({ enabled: false });
    await assert.rejects(() => env.toolPlugins.load('tp1'), (e) => e.code === TOOL_PLUGIN_ERROR_CODES.DISABLED);
    const record = await env.toolPlugins.install({ id: 'tp1', source: pluginSource() });
    assert.equal(record.status, 'idle');
});

test('install 发出 tool-plugin/loaded 事件', async () => {
    const env = setup();
    const received = [];
    env.ctx.on(ALL_EVENTS.PLUGIN_LOADED, (p) => received.push(p));
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource() });
    assert.equal(received.length, 1);
    assert.equal(received[0].id, 'tp1');
    assert.deepEqual(received[0].toolNames, ['tp_echo']);
});

/* ------------------------------- 工具层与安全 ------------------------------- */

test('tool_plugin_list：low 只读、无参数、返回插件列表', async () => {
    const env = setup();
    await env.toolPlugins.install({ id: 'tp1', source: pluginSource() });
    const tool = env.tools.get(TOOL_PLUGIN_LIST_NAME);
    assert.ok(tool);
    assert.equal(tool.risk, 'low');
    assert.deepEqual(tool.parameters.required, []);
    const r = await tool.execute({}, {});
    assert.equal(r.ok, true);
    assert.equal(r.plugins.length, 1);
    assert.equal(r.plugins[0].id, 'tp1');
});

test('无 toolPlugins 服务时 tool_plugin_list 返回 UNAVAILABLE', async () => {
    const ctx = createContext();
    new ToolsService(ctx);
    registerToolPluginTool(ctx);
    const r = await ctx.tools.get(TOOL_PLUGIN_LIST_NAME).execute({}, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, TOOL_PLUGIN_ERROR_CODES.UNAVAILABLE);
});

test('安全边界：模型面不存在安装/重载/卸载工具', () => {
    const env = setup();
    const names = env.tools.getAll().map((t) => t.name);
    assert.ok(names.includes(TOOL_PLUGIN_LIST_NAME));
    for (const forbidden of ['tool_plugin_install', 'tool_plugin_reload', 'tool_plugin_remove', 'tool_plugin_unload']) {
        assert.ok(!names.includes(forbidden), `不应向模型暴露 ${forbidden}`);
    }
});

/* ------------------------------- mountDsh 接线 ------------------------------- */

const MINIMAL_OPTS = {
    persistence: { enabled: false },
    echo: false,
    todoTool: false,
    builtinTools: false,
    askUserTool: false,
    exitPlanTool: false,
    subagentTool: false,
    skillTool: false,
};

test('mountDsh：挂载服务 + 只读工具，plugins 自动加载', async () => {
    const root = mountDsh(createContext(), {
        ...MINIMAL_OPTS,
        toolPlugins: { plugins: [{ id: 'mp', name: 'mp', source: pluginSource({ toolName: 'mp_tool' }), enabled: true }] },
    });
    assert.ok(root.toolPlugins);
    assert.ok(root.tools.get(TOOL_PLUGIN_LIST_NAME));
    await root.toolPlugins.whenReady();
    assert.ok(root.tools.get('mp_tool'));
    assert.equal(root.toolPlugins.list()[0].status, 'loaded');
});

test('mountDsh：toolPluginTool=false 时不注册只读工具但服务仍在', () => {
    const root = mountDsh(createContext(), { ...MINIMAL_OPTS, toolPluginTool: false });
    assert.ok(root.toolPlugins);
    assert.ok(!root.tools.get(TOOL_PLUGIN_LIST_NAME));
});
