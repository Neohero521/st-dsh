// tests/st-host-v023-regex.test.js
// v0.23.0 正则脚本结构化管理：纯函数归一/校验 + 三作用域执行器（mock 官方 engine）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeRegexScope, normalizePlacement, normalizeDepth, buildRegexScript,
    locateRegexScript, findDuplicateName, projectRegexScripts,
    REGEX_SCOPE_TO_TYPE,
} from '../src/dsh/st-regex-read.js';

// ---------- mock 官方 regex engine ----------

function makeRegexApi(initial = {}) {
    const store = {
        0: structuredClone(initial.global || []),
        1: structuredClone(initial.scoped || []),
        2: structuredClone(initial.preset || []),
    };
    const saves = [];
    const allows = [];
    const engine = {
        SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
        getScriptsByType(type) { return store[type]; },
        async saveScriptsByType(scripts, type) {
            store[type] = scripts;
            saves.push({ type, scripts: structuredClone(scripts) });
        },
        async allowScopedScripts(avatar) { allows.push(['scoped', avatar]); },
        async allowPresetScripts(api, name) { allows.push(['preset', api, name]); },
    };
    return { engine, store, saves, allows };
}

function makeHost({ engine, chatId = null, characterId = 0, avatar = 'char.png', mainApi = 'openai', presetName = 'Default' } = {}) {
    const reloads = [];
    const host = {
        regexApi: engine,
        characterId,
        avatar,
        mainApi,
        characters: [{ avatar }],
        getCurrentChatId: () => chatId,
        reloadCurrentChat: async () => { reloads.push(1); },
        getPresetManager: () => ({ getSelectedPresetName: () => presetName }),
        uuidv4: () => `uuid-${Math.random().toString(36).slice(2, 8)}`,
    };
    host._reloads = reloads;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}

async function exec(tool, host, args) {
    return setup(host).get(tool).execute(args);
}

const baseFields = {
    scriptName: '清洗星号',
    findRegex: '\\*+',
    replaceString: '',
    placement: ['ai_output'],
};

// ---------- 纯函数：归一 ----------

test('scope 归一：默认 global、别名与数字、非法值', () => {
    assert.deepEqual(normalizeRegexScope(undefined), { ok: true, scope: 'global', type: 0 });
    assert.equal(normalizeRegexScope('character').scope, 'scoped');
    assert.equal(normalizeRegexScope('CHAR').type, 1);
    assert.equal(normalizeRegexScope(2).scope, 'preset');
    assert.equal(normalizeRegexScope('1').type, 1);
    assert.equal(normalizeRegexScope('weird').ok, false);
    assert.equal(normalizeRegexScope(9).ok, false);
    assert.equal(REGEX_SCOPE_TO_TYPE.scoped, 1);
});

test('placement 归一：可读名/数字/去重，拒绝废弃 0 与未知', () => {
    assert.deepEqual(normalizePlacement(['AI Output', 'user_input', 2]).value, [2, 1]);
    assert.deepEqual(normalizePlacement('world_info').value, [5]);
    assert.equal(normalizePlacement([0]).ok, false);
    assert.equal(normalizePlacement(['nope']).ok, false);
    assert.deepEqual(normalizePlacement([]).value, []);
});

test('depth 归一：空/-1 为 null，负数/小数拒绝，min>max 拒绝', () => {
    assert.equal(normalizeDepth('').value, null);
    assert.equal(normalizeDepth(-1).value, null);
    assert.equal(normalizeDepth(3).value, 3);
    assert.equal(normalizeDepth(-2).ok, false);
    assert.equal(normalizeDepth(1.5).ok, false);
    const bad = buildRegexScript({ ...baseFields, minDepth: 9, maxDepth: 2 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'REGEX_DEPTH_RANGE');
});

// ---------- 纯函数：build ----------

test('create 补全官方默认字段', () => {
    const r = buildRegexScript(baseFields);
    assert.equal(r.ok, true);
    const s = r.script;
    assert.equal(s.scriptName, '清洗星号');
    assert.deepEqual(s.placement, [2]);
    assert.equal(s.disabled, false);
    assert.equal(s.markdownOnly, false);
    assert.equal(s.promptOnly, false);
    assert.equal(s.runOnEdit, false);
    assert.equal(s.substituteRegex, 0);
    assert.equal(s.minDepth, null);
    assert.equal(s.maxDepth, null);
    assert.deepEqual(s.trimStrings, []);
});

test('create 校验：名称/查找/生效位置护栏', () => {
    assert.equal(buildRegexScript({ ...baseFields, scriptName: '  ' }).ok, false);
    assert.equal(buildRegexScript({ ...baseFields, findRegex: '' }).error, 'REGEX_FIELD_INVALID');
    const emptyFind = buildRegexScript({ ...baseFields, findRegex: '' }, { allowEmptyFind: true });
    assert.equal(emptyFind.ok, true);
    const noPlace = buildRegexScript({ ...baseFields, placement: [] });
    assert.equal(noPlace.ok, false);
    const allowPlace = buildRegexScript({ ...baseFields, placement: [] }, { allowEmptyPlacement: true });
    assert.equal(allowPlace.ok, true);
});

test('update 仅覆盖显式字段、记录 changes 且保留 id', () => {
    const existing = {
        id: 'rx-1', scriptName: '旧名', findRegex: 'a', replaceString: 'b',
        trimStrings: [], placement: [2], disabled: false, markdownOnly: false,
        promptOnly: false, runOnEdit: false, substituteRegex: 0, minDepth: null, maxDepth: null,
    };
    const r = buildRegexScript({ disabled: true, replaceString: 'c' }, { existing });
    assert.equal(r.ok, true);
    assert.equal(r.script.id, 'rx-1');
    assert.equal(r.script.disabled, true);
    assert.equal(r.script.replaceString, 'c');
    assert.equal(r.script.findRegex, 'a'); // 未提供保持
    const fields = r.changes.map((c) => c.field).sort();
    assert.deepEqual(fields, ['disabled', 'replaceString']);
    // 无变化
    const same = buildRegexScript({ disabled: true }, { existing: r.script });
    assert.equal(same.changes.length, 0);
});

test('locate：id 优先、名称唯一/歧义/未找到', () => {
    const list = [
        { id: 'a', scriptName: 'X' },
        { id: 'b', scriptName: 'Y' },
        { id: 'c', scriptName: 'Y' },
    ];
    assert.equal(locateRegexScript(list, { id: 'b' }).index, 1);
    assert.equal(locateRegexScript(list, { name: 'X' }).index, 0);
    assert.equal(locateRegexScript(list, { name: 'Y' }).ambiguous, true);
    assert.equal(locateRegexScript(list, { name: 'Z' }).index, -1);
});

test('findDuplicateName 排除自身 id', () => {
    const list = [{ id: 'a', scriptName: 'X' }, { id: 'b', scriptName: 'Y' }];
    assert.ok(findDuplicateName(list, 'X'));
    assert.equal(findDuplicateName(list, 'x'), null); // 大小写敏感
    assert.ok(findDuplicateName(list, 'Y', { excludeId: 'a' }));
    assert.equal(findDuplicateName(list, 'Y', { excludeId: 'b' }), null);
});

test('projectRegexScripts 输出可读 placement 与预览', () => {
    const p = projectRegexScripts([{ id: '1', scriptName: 'n', placement: [1, 2], findRegex: 'x' }], 'global');
    assert.equal(p.count, 1);
    assert.deepEqual(p.scripts[0].placementNames, ['user_input', 'ai_output']);
});

// ---------- 执行器：read ----------

test('read：无目标返回摘要列表；id 返回全文', async () => {
    const { engine } = makeRegexApi({ global: [{ id: 'r1', scriptName: 'A', findRegex: 'f', replaceString: 'R', placement: [2] }] });
    const host = makeHost({ engine });
    const list = await exec('st_regex_script_read', host, { scope: 'global' });
    assert.equal(list.ok, true);
    assert.equal(list.count, 1);
    assert.equal(list.scripts[0].name, 'A');
    assert.equal(list.scripts[0].replaceString, undefined); // 摘要不含正文

    const one = await exec('st_regex_script_read', host, { id: 'r1' });
    assert.equal(one.ok, true);
    assert.equal(one.script.replaceString, 'R');
    assert.deepEqual(one.script.placementNames, ['ai_output']);

    const byName = await exec('st_regex_script_read', host, { name: 'A' });
    assert.equal(byName.script.id, 'r1');

    const missing = await exec('st_regex_script_read', host, { name: 'nope' });
    assert.equal(missing.error, 'ST_REGEX_NOT_FOUND');
});

test('read：重名歧义与 engine 不可用', async () => {
    const { engine } = makeRegexApi({ scoped: [{ id: 'a', scriptName: 'D' }, { id: 'b', scriptName: 'D' }] });
    const amb = await exec('st_regex_script_read', makeHost({ engine }), { scope: 'scoped', name: 'D' });
    assert.equal(amb.error, 'ST_REGEX_AMBIGUOUS');
    assert.deepEqual(amb.ids, ['a', 'b']);

    const noEngine = await exec('st_regex_script_read', makeHost({ engine: null }), {});
    assert.equal(noEngine.error, 'ST_REGEX_UNAVAILABLE');
});

// ---------- 执行器：create ----------

test('create global：生成 id、push、以 type=0 保存，不触发 allow 作用域', async () => {
    const { engine, saves, allows, store } = makeRegexApi();
    const host = makeHost({ engine });
    const r = await exec('st_regex_script_create', host, { scope: 'global', ...baseFields });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.match(r.id, /^uuid-/);
    assert.equal(r.count, 1);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].type, 0);
    assert.equal(store[0][0].scriptName, '清洗星号');
    assert.equal(allows.length, 0);
});

test('create：默认拒绝重名且不保存；allowDuplicateName 可绕过', async () => {
    const { engine, saves } = makeRegexApi({ global: [{ id: 'x', scriptName: '清洗星号', placement: [2] }] });
    const host = makeHost({ engine });
    const dup = await exec('st_regex_script_create', host, { ...baseFields });
    assert.equal(dup.error, 'ST_REGEX_NAME_EXISTS');
    assert.equal(saves.length, 0);

    const ok = await exec('st_regex_script_create', host, { ...baseFields, allowDuplicateName: true });
    assert.equal(ok.ok, true);
    assert.equal(saves.length, 1);
});

test('create scoped 触发 allowScopedScripts(avatar)；preset 触发 allowPresetScripts', async () => {
    const scoped = makeRegexApi();
    const h1 = makeHost({ engine: scoped.engine, avatar: 'a.png' });
    const r1 = await exec('st_regex_script_create', h1, { scope: 'scoped', ...baseFields });
    assert.equal(r1.ok, true);
    assert.equal(scoped.saves[0].type, 1);
    assert.deepEqual(scoped.allows[0], ['scoped', 'a.png']);

    const preset = makeRegexApi();
    const h2 = makeHost({ engine: preset.engine, mainApi: 'textgenerationwebui', presetName: 'MyPreset' });
    const r2 = await exec('st_regex_script_create', h2, { scope: 'preset', ...baseFields });
    assert.equal(r2.ok, true);
    assert.equal(preset.saves[0].type, 2);
    assert.deepEqual(preset.allows[0], ['preset', 'textgenerationwebui', 'MyPreset']);
});

test('create：字段校验失败不保存', async () => {
    const { engine, saves } = makeRegexApi();
    const r = await exec('st_regex_script_create', makeHost({ engine }), { scriptName: 'x', findRegex: '', placement: [2] });
    assert.equal(r.ok, false);
    assert.equal(saves.length, 0);
});

// ---------- 执行器：update ----------

test('update：启停与替换正文，记录 changes 并保存', async () => {
    const { engine, saves } = makeRegexApi({
        global: [{ id: 'r1', scriptName: 'A', findRegex: 'f', replaceString: '', placement: [2], disabled: false }],
    });
    const host = makeHost({ engine });
    const r = await exec('st_regex_script_update', host, { id: 'r1', disabled: true, replaceString: 'X' });
    assert.equal(r.ok, true);
    assert.equal(r.updated, true);
    const fields = r.changes.map((c) => c.field).sort();
    assert.deepEqual(fields, ['disabled', 'replaceString']);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].scripts[0].disabled, true);
    assert.equal(saves[0].scripts[0].id, 'r1');
});

test('update：无变化 noop 不保存；缺定位/无字段报错', async () => {
    const { engine, saves } = makeRegexApi({ global: [{ id: 'r1', scriptName: 'A', placement: [2], disabled: true }] });
    const host = makeHost({ engine });
    const noop = await exec('st_regex_script_update', host, { id: 'r1', disabled: true });
    assert.equal(noop.ok, true);
    assert.equal(noop.noop, true);
    assert.equal(saves.length, 0);

    const noTarget = await exec('st_regex_script_update', host, { disabled: false });
    assert.equal(noTarget.error, 'ST_REGEX_TARGET_REQUIRED');
    const noFields = await exec('st_regex_script_update', host, { id: 'r1' });
    assert.equal(noFields.error, 'ST_REGEX_NO_FIELDS');
});

test('update：改成其他脚本的名字被拒（排除自身）', async () => {
    const { engine, saves } = makeRegexApi({
        global: [
            { id: 'a', scriptName: 'A', placement: [2] },
            { id: 'b', scriptName: 'B', placement: [2] },
        ],
    });
    const r = await exec('st_regex_script_update', makeHost({ engine }), { id: 'a', scriptName: 'B' });
    assert.equal(r.error, 'ST_REGEX_NAME_EXISTS');
    assert.equal(saves.length, 0);
});

// ---------- 执行器：delete ----------

test('delete：按 id 删除并保存，返回剩余数；未找到报错', async () => {
    const { engine, saves, store } = makeRegexApi({
        global: [{ id: 'a', scriptName: 'A', placement: [2] }, { id: 'b', scriptName: 'B', placement: [2] }],
    });
    const host = makeHost({ engine });
    const r = await exec('st_regex_script_delete', host, { name: 'A' });
    assert.equal(r.ok, true);
    assert.equal(r.deleted, true);
    assert.equal(r.id, 'a');
    assert.equal(r.remaining, 1);
    assert.equal(saves.length, 1);
    assert.deepEqual(store[0].map((s) => s.id), ['b']);

    const missing = await exec('st_regex_script_delete', host, { id: 'a' });
    assert.equal(missing.error, 'ST_REGEX_NOT_FOUND');
});

// ---------- 执行器：move ----------

test('move：global→preset 保留 id/字段，两域分别保存', async () => {
    const { engine, saves, store } = makeRegexApi({
        global: [{ id: 'm1', scriptName: '搬我', findRegex: 'f', replaceString: 'r', placement: [2] }],
    });
    const host = makeHost({ engine });
    const r = await exec('st_regex_script_move', host, { id: 'm1', fromScope: 'global', toScope: 'preset' });
    assert.equal(r.ok, true);
    assert.equal(r.moved, true);
    assert.equal(r.from, 'global');
    assert.equal(r.to, 'preset');
    assert.deepEqual(r.counts, { global: 0, preset: 1 });
    assert.equal(saves.length, 2);
    assert.equal(saves[0].type, 0);
    assert.equal(saves[1].type, 2);
    assert.equal(store[0].length, 0);
    assert.equal(store[2][0].id, 'm1');
    assert.equal(store[2][0].replaceString, 'r');
});

test('move：同域 noop；目标重名拦截且不改动；源缺失报错', async () => {
    const same = makeRegexApi({ global: [{ id: 'a', scriptName: 'A' }] });
    const r0 = await exec('st_regex_script_move', makeHost({ engine: same.engine }),
        { id: 'a', fromScope: 'global', toScope: 'global' });
    assert.equal(r0.noop, true);
    assert.equal(same.saves.length, 0);

    const dup = makeRegexApi({
        global: [{ id: 'a', scriptName: 'A' }],
        preset: [{ id: 'p', scriptName: 'A' }],
    });
    const r1 = await exec('st_regex_script_move', makeHost({ engine: dup.engine }),
        { id: 'a', fromScope: 'global', toScope: 'preset' });
    assert.equal(r1.error, 'ST_REGEX_NAME_EXISTS');
    assert.equal(dup.saves.length, 0);

    const miss = await exec('st_regex_script_move', makeHost({ engine: same.engine }),
        { id: 'zzz', fromScope: 'global', toScope: 'scoped' });
    assert.equal(miss.error, 'ST_REGEX_NOT_FOUND');
});

// ---------- 聊天重载 ----------

test('写操作：有打开聊天默认 reloadCurrentChat；无聊天或 reload=false 不调', async () => {
    const withChat = makeRegexApi();
    const h1 = makeHost({ engine: withChat.engine, chatId: 'chat.jsonl' });
    const r1 = await exec('st_regex_script_create', h1, baseFields);
    assert.equal(r1.chatReloaded, true);
    assert.equal(h1._reloads.length, 1);

    const noChat = makeRegexApi();
    const h2 = makeHost({ engine: noChat.engine, chatId: null });
    const r2 = await exec('st_regex_script_create', h2, baseFields);
    assert.equal(r2.chatReloaded, false);
    assert.equal(h2._reloads.length, 0);

    const skipped = makeRegexApi();
    const h3 = makeHost({ engine: skipped.engine, chatId: 'chat.jsonl' });
    const created = await exec('st_regex_script_create', h3, { ...baseFields, reload: false });
    assert.equal(created.ok, true);
    const del = await exec('st_regex_script_delete', h3, { id: created.id, reload: false });
    assert.equal(del.ok, true);
    assert.equal(del.chatReloaded, false);
    assert.equal(h3._reloads.length, 0);
});
