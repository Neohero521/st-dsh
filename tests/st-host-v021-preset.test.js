// tests/st-host-v021-preset.test.js
// v0.21.0 预设管理：apiId/名称归一、两种 preset_names 结构查找、读取投影、
// 写入深合并/防护、删除保护，以及 st_preset_list/read/select/write/delete 执行器
// （mock 官方 PresetManager，验证 savePreset/selectPreset/deletePreset 调用与落盘语义）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    PRESET_API_IDS,
    normalizePresetApiId, normalizePresetName, normalizePresetNames,
    findPresetEntry, projectPresetList, projectPresetValues,
    normalizePresetWriteArgs, planPresetMerge, summarizeChanges,
    normalizePresetDeleteArgs, normalizePresetSelectArgs, presetNameEquals,
} from '../src/dsh/st-preset-read.js';

// ---------- 纯函数：归一 ----------

test('normalizePresetApiId 空值回退当前、horde 别名、非法拒绝', () => {
    assert.deepEqual(normalizePresetApiId(''), { ok: true, apiId: null });
    assert.deepEqual(normalizePresetApiId('  '), { ok: true, apiId: null });
    assert.equal(normalizePresetApiId('KoboldHorde').apiId, 'kobold');
    assert.equal(normalizePresetApiId('OPENAI').apiId, 'openai');
    const bad = normalizePresetApiId('skynet');
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'INVALID_PRESET_API');
    assert.ok(PRESET_API_IDS.includes('reasoning'));
});

test('normalizePresetName 拒绝空/路径分隔/穿越/NUL', () => {
    assert.equal(normalizePresetName('').ok, false);
    assert.equal(normalizePresetName('../x').error, 'INVALID_PRESET_NAME');
    assert.equal(normalizePresetName('a/b').error, 'INVALID_PRESET_NAME');
    assert.equal(normalizePresetName('a\\b').error, 'INVALID_PRESET_NAME');
    assert.equal(normalizePresetName('..').error, 'INVALID_PRESET_NAME');
    assert.equal(normalizePresetName('a\u0000b').error, 'INVALID_PRESET_NAME');
    assert.equal(normalizePresetName('  我的预设 ').name, '我的预设');
    assert.equal(normalizePresetName('', { required: false }).name, null);
});

test('normalizePresetNames 兼容对象映射与名称数组', () => {
    const map = normalizePresetNames('openai', { 严谨: 0, 创意: '1' });
    assert.equal(map.length, 2);
    assert.deepEqual(map.find((e) => e.name === '创意'), { name: '创意', index: 1, value: '1' });

    const arr = normalizePresetNames('context', ['默认', '长篇']);
    assert.deepEqual(arr[1], { name: '长篇', index: 1, value: 1 });

    assert.deepEqual(normalizePresetNames('x', null), []);
});

// ---------- 查找 / 投影 ----------

test('findPresetEntry：openai 映射结构按 value 下标取预设体', () => {
    const list = {
        presets: [{ temperature: 0.3 }, { temperature: 0.9 }],
        preset_names: { 严谨: 0, 创意: 1 },
    };
    const hit = findPresetEntry('openai', list, '创意');
    assert.equal(hit.ok, true);
    assert.equal(hit.index, 1);
    assert.equal(hit.preset.temperature, 0.9);

    const miss = findPresetEntry('openai', list, '不存在');
    assert.equal(miss.ok, false);
    assert.equal(miss.error, 'ST_PRESET_NOT_FOUND');
    assert.deepEqual(miss.names, ['严谨', '创意']);
});

test('findPresetEntry：高级格式按 preset.name 匹配，不依赖 names 下标', () => {
    const list = {
        presets: [
            { name: '默认', template: 'A' },
            { name: '小说', template: 'B' },
        ],
        preset_names: ['默认', '小说'],
    };
    const hit = findPresetEntry('instruct', list, '小说');
    assert.equal(hit.ok, true);
    assert.equal(hit.index, 1);
    assert.equal(hit.preset.template, 'B');
});

test('findPresetEntry：旧版名称数组 + presets 数组也能命中', () => {
    const list = { presets: [{ temp: 1 }, { temp: 2 }], preset_names: ['a', 'b'] };
    assert.equal(findPresetEntry('kobold', list, 'b').preset.temp, 2);
});

test('projectPresetList 只回名称与选中态', () => {
    const out = projectPresetList('openai', { preset_names: { a: 0, b: 1 } }, 'b');
    assert.equal(out.count, 2);
    assert.equal(out.selected, 'b');
    assert.deepEqual(out.presets, [
        { name: 'a', selected: false },
        { name: 'b', selected: true },
    ]);
});

test('projectPresetValues 省略 fields 只回键名；点路径取值；缺失标记', () => {
    const p = { temperature: 0.7, prompts: [{ name: 'main', enabled: true }] };
    const keysOnly = projectPresetValues(p);
    assert.deepEqual(keysOnly.keys, ['temperature', 'prompts']);
    assert.equal(keysOnly.values, undefined);

    const picked = projectPresetValues(p, ['temperature', 'prompts.0.name', 'nope.x']);
    assert.equal(picked.values.temperature, 0.7);
    assert.equal(picked.values['prompts.0.name'], 'main');
    assert.deepEqual(picked.values['nope.x'], { __missing: true });
});

// ---------- 写入归一 / 深合并 ----------

test('normalizePresetWriteArgs 展开嵌套对象与点路径键', () => {
    const r = normalizePresetWriteArgs({ values: { temperature: 0.8, 'gen.top_p': 0.95 } });
    assert.equal(r.ok, true);
    const paths = r.leaves.map((l) => [l.path.join('.'), l.value]);
    assert.deepEqual(paths, [['temperature', 0.8], ['gen.top_p', 0.95]]);
    assert.equal(r.apply, false);
    assert.equal(r.createIfMissing, false);
});

test('normalizePresetWriteArgs 拒绝非对象/空/原型链/疑似密钥', () => {
    assert.equal(normalizePresetWriteArgs({ values: null }).ok, false);
    assert.equal(normalizePresetWriteArgs({ values: {} }).error, 'INVALID_ARGS');

    const proto = normalizePresetWriteArgs({ values: JSON.parse('{"__proto__":{"x":1}}') });
    assert.equal(proto.ok, false);
    assert.equal(proto.error, 'FORBIDDEN_PATH');

    const secret = normalizePresetWriteArgs({ values: { api_key: 'sk-x' } });
    assert.equal(secret.ok, false);
    assert.equal(secret.error, 'SENSITIVE_PRESET_FIELD_FORBIDDEN');

    const token = normalizePresetWriteArgs({ values: { providers: { access_token: 't' } } });
    assert.equal(token.error, 'SENSITIVE_PRESET_FIELD_FORBIDDEN');
});

test('normalizePresetWriteArgs 限制叶子数量', () => {
    const values = {};
    for (let i = 0; i < 205; i += 1) values[`k${i}`] = i;
    assert.equal(normalizePresetWriteArgs({ values }).error, 'TOO_MANY_FIELDS');
});

test('planPresetMerge 深合并、数组整体替换、点路径、零变化、不改原对象', () => {
    const base = { temperature: 0.7, gen: { top_p: 1, freq: 0 }, tags: ['a'] };
    const leaves = normalizePresetWriteArgs({
        values: { temperature: 0.9, 'gen.top_p': 0.8, tags: ['b', 'c'] },
    }).leaves;
    const plan = planPresetMerge(base, leaves);
    assert.equal(plan.ok, true);
    assert.equal(plan.changedCount, 3);
    assert.deepEqual(plan.merged, {
        temperature: 0.9, gen: { top_p: 0.8, freq: 0 }, tags: ['b', 'c'],
    });
    // 原对象未被修改
    assert.equal(base.temperature, 0.7);
    assert.deepEqual(base.tags, ['a']);

    const same = planPresetMerge(base, normalizePresetWriteArgs({ values: { temperature: 0.7 } }).leaves);
    assert.equal(same.changedCount, 0);
    assert.deepEqual(same.changed, []);
});

test('planPresetMerge 支持数组下标路径改元素字段，越界/非法下标拒绝', () => {
    const base = { prompts: [{ name: 'a', enabled: true }, { name: 'b', enabled: true }] };
    const leaves = normalizePresetWriteArgs({ values: { 'prompts.1.enabled': false } }).leaves;
    const plan = planPresetMerge(base, leaves);
    assert.equal(plan.ok, true);
    assert.equal(plan.merged.prompts[1].enabled, false);
    assert.equal(plan.merged.prompts[0].enabled, true);

    const oob = planPresetMerge(base, normalizePresetWriteArgs({ values: { 'prompts.9.enabled': false } }).leaves);
    assert.equal(oob.ok, false);
    assert.equal(oob.error, 'PRESET_PATH_CONFLICT');

    const badKey = planPresetMerge(base, normalizePresetWriteArgs({ values: { 'prompts.x.enabled': false } }).leaves);
    assert.equal(badKey.ok, false);
});

test('planPresetMerge 中段为标量/数组时路径冲突且不写入', () => {
    const base = { gen: 0.8 };
    const leaves = normalizePresetWriteArgs({ values: { 'gen.top_p': 1 } }).leaves;
    const r = planPresetMerge(base, leaves);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PRESET_PATH_CONFLICT');
    assert.equal(r.conflictPath, 'gen');
});

test('summarizeChanges 截断大值', () => {
    const out = summarizeChanges([{ path: 'x', before: 'a'.repeat(500), after: 'b'.repeat(500) }], 30, 50);
    assert.equal(out[0].path, 'x');
    assert.ok(out[0].after.endsWith('…'));
    assert.ok(out[0].after.length <= 51);
});

// ---------- 删除/选择归一 ----------

test('normalizePresetDeleteArgs 必须显式名、禁 GUI、透传 allowCurrent', () => {
    assert.equal(normalizePresetDeleteArgs({}).error, 'INVALID_ARGS');
    assert.equal(normalizePresetDeleteArgs({ name: 'gui' }).error, 'ST_PRESET_GUI_FORBIDDEN');
    const ok = normalizePresetDeleteArgs({ name: '我的', allowCurrent: true });
    assert.equal(ok.name, '我的');
    assert.equal(ok.allowCurrent, true);
    assert.equal(normalizePresetDeleteArgs({ name: 'x' }).allowCurrent, false);
});

test('normalizePresetSelectArgs 要求名称；presetNameEquals 忽略大小写', () => {
    assert.equal(normalizePresetSelectArgs({}).ok, false);
    assert.equal(normalizePresetSelectArgs({ name: 'a' }).name, 'a');
    assert.equal(presetNameEquals('OpenAI', 'openai'), true);
});

// ---------- 执行器 mock ----------

/**
 * 构造 mock 官方 PresetManager。
 * defs: [[name, body], ...]（openai/kobold/novel 形态：body 不含 name）。
 */
function makeManager(apiId = 'openai', defs = [['严谨', { temperature: 0.3 }], ['创意', { temperature: 0.9 }]]) {
    const advanced = ['context', 'instruct', 'sysprompt', 'reasoning'].includes(apiId);
    const keyed = advanced || apiId === 'textgenerationwebui';
    const presets = defs.map(([n, body]) => (advanced ? { name: n, ...body } : { ...body }));
    let preset_names = keyed
        ? defs.map(([n]) => n)
        : Object.fromEntries(defs.map(([n], i) => [n, i]));
    let selected = defs[0]?.[0] ?? '';
    const calls = { select: [], save: [], delete: [] };

    return {
        apiId,
        calls,
        getPresetList: () => ({ presets, preset_names, settings: {} }),
        getSelectedPresetName: () => selected,
        findPreset(name) {
            if (keyed) return presets.findIndex((p) => p.name === name);
            return Object.prototype.hasOwnProperty.call(preset_names, name) ? preset_names[name] : undefined;
        },
        async selectPreset(value) {
            calls.select.push(value);
            if (keyed) {
                if (presets[value]) selected = presets[value].name;
            } else {
                const found = Object.keys(preset_names).find((k) => String(preset_names[k]) === String(value));
                if (found) selected = found;
            }
        },
        async savePreset(name, settings) {
            calls.save.push({ name, settings: JSON.parse(JSON.stringify(settings)) });
            if (keyed) {
                const i = presets.findIndex((p) => p.name === name);
                if (i >= 0) presets[i] = settings;
                else { presets.push(settings); preset_names.push(name); }
            } else {
                const idx = preset_names[name];
                if (Number.isInteger(idx)) presets[idx] = settings;
                else {
                    const ni = presets.length;
                    presets.push(settings);
                    preset_names = { ...preset_names, [name]: ni };
                }
            }
        },
        async deletePreset(name) {
            calls.delete.push(name);
            if (keyed) {
                const i = presets.findIndex((p) => p.name === name);
                if (i >= 0) { presets.splice(i, 1); preset_names.splice(i, 1); }
            } else {
                const idx = preset_names[name];
                delete preset_names[name];
                if (Number.isInteger(idx)) presets[idx] = null;
            }
            if (selected === name) {
                selected = keyed ? (presets.find(Boolean)?.name ?? '') : (Object.keys(preset_names)[0] ?? '');
            }
        },
        getPresetSettings: () => ({ temperature: 0.5, stream: true }),
    };
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
function hostWith(mgr, apiId) {
    return { getPresetManager: (id) => (id === '__none__' ? null : mgr || null), _apiId: apiId };
}

test('st_preset_list 返回名称/选中态并回退管理器实际 apiId', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_list').execute({});
    assert.equal(r.ok, true);
    assert.equal(r.apiId, 'openai');
    assert.equal(r.count, 2);
    assert.equal(r.selected, '严谨');
    assert.equal(r.presets[1].name, '创意');
});

test('st_preset_manager 缺失/未注册返回结构化错误', async () => {
    const noFn = setup({});
    const r1 = await noFn.get('st_preset_list').execute({});
    assert.equal(r1.error, 'ST_PRESET_MANAGER_UNAVAILABLE');

    const mgr = makeManager();
    const reg = setup({ getPresetManager: () => null });
    const r2 = await reg.get('st_preset_list').execute({ apiId: 'context' });
    assert.equal(r2.error, 'ST_PRESET_API_UNAVAILABLE');
});

test('st_preset_read 默认读当前，fields 投影；未找到报错', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));
    const def = await reg.get('st_preset_read').execute({});
    assert.equal(def.ok, true);
    assert.equal(def.name, '严谨'); // openai 预设体无内嵌 name，回退当前选中名（不能被投影的 null 覆盖）
    assert.deepEqual(def.keys, ['temperature']);

    const picked = await reg.get('st_preset_read').execute({ name: '创意', fields: ['temperature'] });
    assert.equal(picked.name, '创意');
    assert.equal(picked.values.temperature, 0.9);

    const miss = await reg.get('st_preset_read').execute({ name: '幽灵' });
    assert.equal(miss.error, 'ST_PRESET_NOT_FOUND');
});

test('st_preset_read 高级格式域优先用预设体内嵌 name', async () => {
    const mgr = makeManager('instruct', [['默认', { template: 'A' }]]);
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_read').execute({ fields: ['template'] });
    assert.equal(r.ok, true);
    assert.equal(r.name, '默认');
    assert.equal(r.values.template, 'A');
});

test('st_preset_select 调官方 selectPreset 并回传选中名', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_select').execute({ name: '创意' });
    assert.equal(r.ok, true);
    assert.equal(r.selected, '创意');
    assert.equal(mgr.calls.select.length, 1);
});

test('st_preset_write 深合并已有预设并 savePreset，默认不切换', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_write').execute({
        name: '严谨',
        values: { temperature: 0.42, top_p: 0.8 },
    });
    assert.equal(r.ok, true);
    assert.equal(r.created, false);
    assert.equal(r.changedCount, 2);
    assert.equal(r.saved, true);
    assert.equal(r.applied, false);
    assert.equal(mgr.calls.save.length, 1);
    const saved = mgr.calls.save[0];
    assert.equal(saved.name, '严谨');
    assert.equal(saved.settings.temperature, 0.42);
    assert.equal(saved.settings.top_p, 0.8);
    assert.equal(mgr.calls.select.length, 0);
});

test('st_preset_write 值未变化时 noop，不调 save', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_write').execute({ name: '严谨', values: { temperature: 0.3 } });
    assert.equal(r.ok, true);
    assert.equal(r.noop, true);
    assert.equal(mgr.calls.save.length, 0);
});

test('st_preset_write 不存在默认拒绝；createFromCurrent 新建；apply 切换', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));

    const denied = await reg.get('st_preset_write').execute({ name: '新预设', values: { temperature: 1 } });
    assert.equal(denied.error, 'ST_PRESET_NOT_FOUND');
    assert.equal(mgr.calls.save.length, 0);

    const created = await reg.get('st_preset_write').execute({
        name: '我的副本',
        values: { temperature: 0.66 },
        createIfMissing: true,
        createFromCurrent: true,
        apply: true,
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(created.applied, true);
    assert.equal(mgr.calls.save.length, 1);
    // 基底来自 getPresetSettings（stream:true 保留）
    assert.equal(mgr.calls.save[0].settings.stream, true);
    assert.equal(mgr.calls.save[0].settings.temperature, 0.66);
    assert.equal(mgr.getSelectedPresetName(), '我的副本');
});

test('st_preset_write 高级格式新建强制 settings.name 对齐', async () => {
    const mgr = makeManager('instruct', [['默认', { template: 'A' }]]);
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_write').execute({
        apiId: 'instruct',
        name: '新指令',
        values: { template: 'B' },
        createIfMissing: true,
        createFromCurrent: true,
    });
    assert.equal(r.ok, true);
    assert.equal(mgr.calls.save[0].settings.name, '新指令');
});

test('st_preset_write 敏感字段在调用 save 前被拦截', async () => {
    const mgr = makeManager('openai');
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_write').execute({ name: '严谨', values: { api_key: 'x' } });
    assert.equal(r.error, 'SENSITIVE_PRESET_FIELD_FORBIDDEN');
    assert.equal(mgr.calls.save.length, 0);
});

test('st_preset_delete 当前选中需 allowCurrent；非当前直接删；删除后复查', async () => {
    const mgr = makeManager('openai', [['严谨', { t: 1 }], ['创意', { t: 2 }]]);
    const reg = setup(hostWith(mgr));

    const blocked = await reg.get('st_preset_delete').execute({ name: '严谨' });
    assert.equal(blocked.error, 'ST_PRESET_DELETE_CURRENT_FORBIDDEN');
    assert.equal(mgr.calls.delete.length, 0);

    const allowed = await reg.get('st_preset_delete').execute({ name: '严谨', allowCurrent: true });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.wasSelected, true);
    assert.equal(mgr.calls.delete[0], '严谨');

    const miss = await reg.get('st_preset_delete').execute({ name: '严谨' });
    assert.equal(miss.error, 'ST_PRESET_NOT_FOUND');

    // 删除当前项后管理器自动改选了「创意」，故删它同样需要 allowCurrent。
    const blocked2 = await reg.get('st_preset_delete').execute({ name: '创意' });
    assert.equal(blocked2.error, 'ST_PRESET_DELETE_CURRENT_FORBIDDEN');
    const other = await reg.get('st_preset_delete').execute({ name: '创意', allowCurrent: true });
    assert.equal(other.ok, true);
});

test('st_preset_delete 拒绝内置 gui 名', async () => {
    const mgr = makeManager();
    const reg = setup(hostWith(mgr));
    const r = await reg.get('st_preset_delete').execute({ name: 'gui', allowCurrent: true });
    assert.equal(r.error, 'ST_PRESET_GUI_FORBIDDEN');
});
