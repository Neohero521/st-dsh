// tests/st-host-v019-settings-commands.test.js
// v0.19.0：设置结构化写回（校验/深合并/敏感与原型防护/原子性）+ 斜杠命令发现投影 + 执行器接线。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeSettingsWriteArgs,
    applySettingsWritePlan,
    resolveSettingsTarget,
    projectSlashCommands,
    SETTINGS_WRITE_NAMESPACES,
} from '../src/dsh/st-host-read.js';

// ---------- 纯函数：参数规范化 ----------

test('settings: 嵌套对象与点路径展开为叶子，数组作为整体叶子', () => {
    const r = normalizeSettingsWriteArgs({
        namespace: 'chat',
        values: { temperature: 0.8, reasoning: { effort: 'high' }, 'outer.inner': true, stop: ['a', 'b'] },
    });
    assert.equal(r.ok, true);
    const paths = r.leaves.map((l) => l.path).sort();
    assert.deepEqual(paths, ['outer.inner', 'reasoning.effort', 'stop', 'temperature']);
    const stop = r.leaves.find((l) => l.path === 'stop');
    assert.deepEqual(stop.value, ['a', 'b']);
});

test('settings: values 支持 JSON 字符串', () => {
    const r = normalizeSettingsWriteArgs({ namespace: 'power', values: '{"streaming":true}' });
    assert.equal(r.ok, true);
    assert.equal(r.leaves[0].path, 'streaming');
    assert.equal(r.leaves[0].value, true);
});

test('settings: 非法命名空间 / extension 缺键 / 非法 JSON / 空对象', () => {
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'nope', values: {} }).error, 'INVALID_SETTINGS_NAMESPACE');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'extension', values: { x: 1 } }).error, 'EXTENSION_KEY_REQUIRED');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'extension', extension: 'a.b', values: { x: 1 } }).error, 'INVALID_EXTENSION_KEY');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: 'not-json{' }).error, 'INVALID_JSON');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: [1] }).error, 'INVALID_ARGS');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: {} }).error, 'EMPTY_UPDATES');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: { a: {} } }).error, 'EMPTY_UPDATES');
});

test('settings: 敏感键拒绝，但 max_tokens 等合法 token 复数设置不误伤', () => {
    for (const key of ['api_key', 'apiKey', 'secret', 'password', 'access_token', 'authorization', 'cookie']) {
        const r = normalizeSettingsWriteArgs({ namespace: 'chat', values: { [key]: 'x' } });
        assert.equal(r.ok, false, `${key} 应被拒绝`);
        assert.equal(r.error, 'SENSITIVE_SETTING_FORBIDDEN');
    }
    const ok = normalizeSettingsWriteArgs({ namespace: 'chat', values: { max_tokens: 2048 } });
    assert.equal(ok.ok, true);
    assert.equal(ok.leaves[0].value, 2048);
});

test('settings: 原型污染路径段拒绝', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
        const r = normalizeSettingsWriteArgs({ namespace: 'power', values: { [key]: { x: 1 } } });
        assert.equal(r.ok, false);
        assert.equal(r.error, 'FORBIDDEN_PATH');
    }
    const dotted = normalizeSettingsWriteArgs({ namespace: 'power', values: { 'a.__proto__.polluted': 1 } });
    assert.equal(dotted.ok, false);
    assert.equal(dotted.error, 'FORBIDDEN_PATH');
});

test('settings: 不可 JSON 持久化的值拒绝（函数/NaN/Infinity/undefined）', () => {
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: { f: () => {} } }).error, 'INVALID_SETTING_VALUE');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: { n: NaN } }).error, 'INVALID_SETTING_VALUE');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: { i: Infinity } }).error, 'INVALID_SETTING_VALUE');
    assert.equal(normalizeSettingsWriteArgs({ namespace: 'chat', values: { u: undefined } }).error, 'INVALID_SETTING_VALUE');
});

test('settings: 重复路径与父子前缀冲突拒绝', () => {
    const dup = normalizeSettingsWriteArgs({ namespace: 'chat', values: { 'a.b': 1, a: { b: 2 } } });
    assert.equal(dup.ok, false);
    assert.equal(dup.error, 'DUPLICATE_SETTING_PATH');

    // 同批把 a 当叶子又写 a.b（a 为标量）
    const conflict = normalizeSettingsWriteArgs({ namespace: 'chat', values: { a: 1, 'a.b': 2 } });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'SETTING_PATH_CONFLICT');
});

test('settings: 超过 200 个叶子拒绝', () => {
    const values = {};
    for (let i = 0; i < 201; i += 1) values[`k${i}`] = i;
    const r = normalizeSettingsWriteArgs({ namespace: 'power', values });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'TOO_MANY_UPDATES');
});

// ---------- 纯函数：应用到目标对象 ----------

test('apply: 深合并保留兄弟键，数组整体替换，点路径自动建中间对象', () => {
    const target = { temperature: 1, reasoning: { effort: 'low', keep: true }, stop: ['x'] };
    const plan = normalizeSettingsWriteArgs({
        namespace: 'chat',
        values: { temperature: 0.7, reasoning: { effort: 'high' }, stop: ['a', 'b'], 'new.deep.value': 3 },
    });
    const res = applySettingsWritePlan(target, plan.leaves);
    assert.equal(res.ok, true);
    assert.equal(target.temperature, 0.7);
    assert.equal(target.reasoning.effort, 'high');
    assert.equal(target.reasoning.keep, true, '未提供的兄弟键必须保留');
    assert.deepEqual(target.stop, ['a', 'b'], '数组整体替换');
    assert.equal(target.new.deep.value, 3);
    assert.equal(res.changed.length, 4);
    const tempChange = res.changed.find((c) => c.path === 'temperature');
    assert.equal(tempChange.before, 1);
    assert.equal(tempChange.after, 0.7);
});

test('apply: 中间键类型冲突时预检失败且零写入（原子性）', () => {
    const target = { a: 1, untouched: 'same' };
    const plan = normalizeSettingsWriteArgs({ namespace: 'chat', values: { 'a.b': 2, untouched: 'changed' } });
    const res = applySettingsWritePlan(target, plan.leaves);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'SETTING_PATH_CONFLICT');
    assert.equal(target.a, 1, '冲突路径不得被破坏');
    assert.equal(target.untouched, 'same', '预检失败时同批其它叶子也不得写入');
});

test('resolveSettingsTarget: 驼峰与旧下划线宿主键、extension 子域', () => {
    const host = {
        oai_settings: { temperature: 1 },
        textgenerationwebui_settings: { seed: 2 },
        power_user: { streaming: true },
        extension_settings: { regex: { scripts: [] } },
    };
    assert.equal(resolveSettingsTarget(host, 'chat').temperature, 1);
    assert.equal(resolveSettingsTarget(host, 'text').seed, 2);
    assert.equal(resolveSettingsTarget(host, 'power').streaming, true);
    assert.deepEqual(resolveSettingsTarget(host, 'extension', 'regex'), { scripts: [] });
    assert.equal(resolveSettingsTarget(host, 'extension', 'missing'), null);
    assert.equal(resolveSettingsTarget(null, 'chat'), null);
    assert.ok(SETTINGS_WRITE_NAMESPACES.extension.childRequired);
});

// ---------- 纯函数：斜杠命令投影 ----------

test('slashCommands: 普通对象容器，别名去重、过滤、参数与枚举投影', () => {
    const parser = {
        commands: {
            echo: {
                name: 'echo', aliases: ['say', 'echo'], helpString: '回显文本', usage: '/echo <text>',
                namedArgumentList: [
                    { name: 'once', isRequired: false, description: '一次', enumList: [{ value: 'true' }, { value: 'false' }] },
                ],
                splitUnnamedArgument: true,
            },
            world: { name: 'world', aliases: ['wi'], helpString: '世界书' },
        },
    };
    const all = projectSlashCommands(parser);
    assert.equal(all.available, true);
    assert.equal(all.total, 2);
    const echo = all.commands.find((c) => c.name === 'echo');
    assert.deepEqual(echo.aliases, ['say'], '重复别名与主名应去除');
    assert.equal(echo.namedArgs[0].name, 'once');
    assert.deepEqual(echo.namedArgs[0].enum, ['true', 'false']);
    assert.deepEqual(echo.positional, { variadic: true, count: null });

    const filtered = projectSlashCommands(parser, { filter: 'wi' });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.commands[0].name, 'world');
});

test('slashCommands: Map 容器与 limit 截断；parser 缺失降级', () => {
    const map = new Map([['a', { name: 'a' }], ['b', { name: 'b' }]]);
    const r = projectSlashCommands({ commands: map }, { limit: 1 });
    assert.equal(r.total, 2);
    assert.equal(r.count, 1);
    assert.equal(r.truncated, true);
    assert.equal(projectSlashCommands(null).available, false);
});

// ---------- 执行器接线 ----------

function makeHost() {
    const save = () => { host._saved += 1; };
    const host = {
        chatCompletionSettings: { temperature: 1, top_p: 0.9, max_tokens: 100, reasoning: { effort: 'low' } },
        textCompletionSettings: {},
        powerUserSettings: { streaming: false },
        extensionSettings: { regex: { scripts: [] }, quickReply: { set: [] } },
        saveSettingsDebounced: save,
        SlashCommandParser: {
            commands: {
                echo: { name: 'echo', aliases: ['say'], helpString: '回显' },
                char: { name: 'char', helpString: '角色管理' },
            },
        },
    };
    host._saved = 0;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}

test('executor st_settings_write: chat 深合并写入并防抖保存，返回 changed 审计', async () => {
    const host = makeHost();
    const registry = setup(host);
    const tool = registry.get('st_settings_write');
    assert.equal(tool.risk, 'high');

    const r = await tool.execute({ namespace: 'chat', values: { temperature: 0.42, reasoning: { effort: 'high' } } });
    assert.equal(r.ok, true);
    assert.equal(r.changedCount, 2);
    assert.equal(r.saved, true);
    assert.equal(host._saved, 1);
    assert.equal(host.chatCompletionSettings.temperature, 0.42);
    assert.equal(host.chatCompletionSettings.reasoning.effort, 'high');
    assert.equal(host.chatCompletionSettings.top_p, 0.9, '未涉及键保留');
});

test('executor st_settings_write: extension 子域写入；未知子域报错且不创建', async () => {
    const host = makeHost();
    const registry = setup(host);
    const ok = await registry.get('st_settings_write').execute({
        namespace: 'extension', extension: 'regex', values: { enabled: true },
    });
    assert.equal(ok.ok, true);
    assert.equal(host.extensionSettings.regex.enabled, true);

    const bad = await registry.get('st_settings_write').execute({
        namespace: 'extension', extension: 'ghost', values: { x: 1 },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'ST_EXTENSION_DOMAIN_NOT_FOUND');
    assert.equal(host.extensionSettings.ghost, undefined, '不得自动创建未知扩展域');
});

test('executor st_settings_write: 敏感键与路径冲突被拒，且不触发保存', async () => {
    const host = makeHost();
    const registry = setup(host);
    const tool = registry.get('st_settings_write');

    const secret = await tool.execute({ namespace: 'chat', values: { api_key: 'leak' } });
    assert.equal(secret.ok, false);
    assert.equal(secret.error, 'SENSITIVE_SETTING_FORBIDDEN');
    assert.equal(host._saved, 0);
    assert.equal(host.chatCompletionSettings.api_key, undefined);

    const conflict = await tool.execute({ namespace: 'chat', values: { 'temperature.x': 1 } });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'SETTING_PATH_CONFLICT');
    assert.equal(host.chatCompletionSettings.temperature, 1);
    assert.equal(host._saved, 0);
});

test('executor st_settings_write: 宿主缺失返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    const r = await registry.get('st_settings_write').execute({ namespace: 'chat', values: { x: 1 } });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('executor st_slash_commands: low 风险、过滤返回；parser 缺失结构化错误', async () => {
    const host = makeHost();
    const registry = setup(host);
    const tool = registry.get('st_slash_commands');
    assert.equal(tool.risk, 'low');

    const r = await tool.execute({ filter: 'echo' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(r.commands[0].name, 'echo');

    const noParserHost = makeHost();
    delete noParserHost.SlashCommandParser;
    const reg2 = setup(noParserHost);
    const missing = await reg2.get('st_slash_commands').execute({});
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'ST_SLASH_PARSER_UNAVAILABLE');
});
