// tests/st-host-v035-poweruser.test.js
// v0.35.0 用户设置（power_user）结构化读写工具：
//   纯函数层 st-poweruser-read.js（schema/分组投影/校验/set plan/apply/reset）
//   + 工具层 st_host.js 注册与 host.powerUserSettings 写回、saveSettingsDebounced 持久化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    POWER_USER_GROUPS, POWER_USER_FIELDS, POWER_USER_FIELD_MAP,
    projectPowerUserList, projectPowerUserRead,
    normalizePowerUserUpdates, validatePowerUserValue,
    buildPowerUserSetPlan, applyPowerUserChanges, buildPowerUserResetPlan,
    getPowerUserValue,
} from '../src/dsh/st-poweruser-read.js';

// ---------- 夹具 ----------
function makePowerUser(over = {}) {
    return {
        theme: 'Default (Dark) 1.7.1',
        chat_display: 0, avatar_style: 0, toastr_position: 'toast-top-center',
        chat_width: 50, font_scale: 1, blur_strength: 10, shadow_width: 2,
        main_text_color: '#ffffff', custom_css: '', fast_ui_mode: true,
        send_on_enter: 0, streaming_fps: 30, chat_truncation: 100,
        auto_continue: { enabled: false, allow_chat_completions: false, target_length: 400 },
        auto_swipe: false, quick_continue: false,
        stscript: {
            matching: 'fuzzy',
            autocomplete: {
                state: 2, autoHide: false, style: 'theme',
                font: { scale: 0.8 }, width: { left: 1, right: 1 },
                select: 3, showInAllMacroFields: false,
            },
        },
        media_display: 'list', image_overswipe: 'generate',
        play_message_sound: false, play_sound_unfocused: true,
        sort_field: 'name', sort_order: 'asc', persona_sort_order: 'asc',
        ...over,
    };
}
function makeHost(puOver = {}) {
    const powerUserSettings = makePowerUser(puOver);
    return {
        powerUserSettings,
        power_user: powerUserSettings,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
    };
}
function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args = {}) {
    return setup(host).get(tool).execute(args);
}

// ================= schema 完整性 =================
test('POWER_USER_FIELDS schema 自洽：key 唯一、分组合法、默认值与类型/范围/枚举一致', () => {
    assert.ok(POWER_USER_FIELDS.length >= 100, `字段数应 >=100，实际 ${POWER_USER_FIELDS.length}`);
    const keys = new Set();
    const groupIds = new Set(POWER_USER_GROUPS.map((g) => g.id));
    const types = new Set(['bool', 'number', 'enum', 'string', 'color', 'css']);
    for (const field of POWER_USER_FIELDS) {
        assert.ok(!keys.has(field.key), `重复 key：${field.key}`);
        keys.add(field.key);
        assert.ok(groupIds.has(field.group), `${field.key} 分组非法：${field.group}`);
        assert.ok(types.has(field.type), `${field.key} 类型非法：${field.type}`);
        assert.ok(field.label && field.label.length > 0, `${field.key} 缺 label`);
        if (field.type === 'bool') assert.equal(typeof field.default, 'boolean', `${field.key} bool 默认值`);
        if (field.type === 'number') {
            assert.equal(typeof field.default, 'number', `${field.key} number 默认值`);
            assert.ok(Number.isFinite(field.default));
            if (field.min !== undefined) assert.ok(field.default >= field.min, `${field.key} 默认低于 min`);
            if (field.max !== undefined) assert.ok(field.default <= field.max, `${field.key} 默认高于 max`);
        }
        if (field.type === 'enum') {
            assert.ok(Array.isArray(field.options) && field.options.length > 0, `${field.key} enum 缺 options`);
            assert.ok(field.options.some(([v]) => Object.is(v, field.default)), `${field.key} 默认值不在 options`);
        }
        if (field.type === 'string' || field.type === 'css') assert.equal(typeof field.default, 'string', `${field.key} 字符串默认值`);
        if (field.type === 'color') {
            assert.equal(field.dynamicDefault, true, `${field.key} 颜色应为动态默认`);
            assert.equal(field.default, null);
        }
    }
    assert.equal(POWER_USER_FIELD_MAP['font_scale'].type, 'number');
    assert.equal(POWER_USER_FIELD_MAP['stscript.autocomplete.state'].type, 'enum');
    // 7 个分组都必须至少有 1 个字段（防止排序等字段误归到空组导致 grouped 被过滤）
    for (const g of POWER_USER_GROUPS) {
        const count = POWER_USER_FIELDS.filter((f) => f.group === g.id).length;
        assert.ok(count > 0, `分组 ${g.id} 不应为空`);
    }
    // 排序字段归属 sort 组
    for (const k of ['sort_field', 'sort_order', 'persona_sort_order', 'tag_sort_mode']) {
        assert.equal(POWER_USER_FIELD_MAP[k].group, 'sort', `${k} 应归 sort 组`);
    }
});

// ================= 列表/读取投影 =================
test('projectPowerUserList 默认扁平返回全部字段，group/filter/includeValues/grouped 生效', () => {
    const root = makePowerUser();
    const all = projectPowerUserList(root);
    assert.equal(all.ok, true);
    assert.equal(all.count, POWER_USER_FIELDS.length);
    assert.equal(all.fields[0].value !== undefined, true);

    const st = projectPowerUserList(root, { group: 'stscript' });
    assert.equal(st.count, 9);
    assert.ok(st.fields.every((f) => f.group === 'stscript'));

    const font = projectPowerUserList(root, { filter: 'font' });
    assert.ok(font.count >= 2);
    assert.ok(font.fields.some((f) => f.key === 'font_scale'));
    assert.ok(font.fields.some((f) => f.key === 'stscript.autocomplete.font.scale'));

    const meta = projectPowerUserList(root, { includeValues: false });
    assert.equal(meta.fields[0].value, undefined);

    const grouped = projectPowerUserList(root, { grouped: true });
    assert.equal(grouped.grouped, true);
    assert.ok(grouped.groups.length >= 5);
    assert.ok(grouped.groups.some((g) => g.id === 'appearance' && g.count > 0));

    const badGroup = projectPowerUserList(root, { group: 'nope' });
    assert.equal(badGroup.ok, false);
    assert.equal(badGroup.error, 'POWERUSER_INVALID_GROUP');
});

test('projectPowerUserRead 支持单字段、整组、字符串分组名与未知错误', () => {
    const root = makePowerUser();
    const one = projectPowerUserRead(root, { key: 'font_scale' });
    assert.equal(one.ok, true);
    assert.equal(one.field.key, 'font_scale');
    assert.equal(one.field.value, 1);

    const group = projectPowerUserRead(root, { group: 'stscript' });
    assert.equal(group.ok, true);
    assert.equal(group.fields.length, 9);

    const byString = projectPowerUserRead(root, 'chat');
    assert.equal(byString.ok, true);
    assert.equal(byString.group, 'chat');

    const unknown = projectPowerUserRead(root, { key: 'not_a_field' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, 'POWERUSER_FIELD_UNKNOWN');

    const badGroup = projectPowerUserRead(root, { group: 'nope' });
    assert.equal(badGroup.ok, false);
    assert.equal(badGroup.error, 'POWERUSER_GROUP_UNKNOWN');

    const empty = projectPowerUserRead(root, {});
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'POWERUSER_INVALID_LOCATOR');
});

// ================= 归一化与校验 =================
test('normalizePowerUserUpdates 展开嵌套/点路径，拒绝空对象、非对象与原型链', () => {
    const ok = normalizePowerUserUpdates({
        auto_continue: { enabled: true, target_length: 500 },
        'font_scale': 1.2,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.updates['auto_continue.enabled'], true);
    assert.equal(ok.updates['auto_continue.target_length'], 500);
    assert.equal(ok.updates['font_scale'], 1.2);

    assert.equal(normalizePowerUserUpdates({}).ok, false);
    assert.equal(normalizePowerUserUpdates([]).ok, false);
    assert.equal(normalizePowerUserUpdates('').ok, false);

    const proto = normalizePowerUserUpdates({ '__proto__.polluted': 1 });
    assert.equal(proto.ok, false);
    assert.equal(proto.error, 'POWERUSER_FORBIDDEN_PATH');
});

test('validatePowerUserValue 按类型/范围/枚举/颜色/长度校验', () => {
    const boolField = POWER_USER_FIELD_MAP.fast_ui_mode;
    assert.equal(validatePowerUserValue(boolField, true).ok, true);
    assert.equal(validatePowerUserValue(boolField, 'true').ok, false);

    const fs = POWER_USER_FIELD_MAP.font_scale;
    assert.equal(validatePowerUserValue(fs, 1.2).ok, true);
    assert.equal(validatePowerUserValue(fs, 99).ok, false);
    assert.equal(validatePowerUserValue(fs, 0.1).ok, false);

    const cw = POWER_USER_FIELD_MAP.chat_width;
    assert.equal(validatePowerUserValue(cw, 50.5).ok, false); // integer
    assert.equal(validatePowerUserValue(cw, 60).ok, true);

    const soe = POWER_USER_FIELD_MAP.send_on_enter;
    assert.equal(validatePowerUserValue(soe, 1).ok, true);
    assert.equal(validatePowerUserValue(soe, 9).ok, false);
    assert.equal(validatePowerUserValue(soe, '1').ok, false); // 严格类型

    const color = POWER_USER_FIELD_MAP.main_text_color;
    assert.equal(validatePowerUserValue(color, '#abc').ok, true);
    assert.equal(validatePowerUserValue(color, '#112233').ok, true);
    assert.equal(validatePowerUserValue(color, 'rgb(1,2,3)').ok, true);
    assert.equal(validatePowerUserValue(color, 'red').ok, false);

    const bias = POWER_USER_FIELD_MAP.user_prompt_bias;
    assert.equal(validatePowerUserValue(bias, 'x'.repeat(2001)).ok, false);
    assert.equal(validatePowerUserValue(bias, 'ok').ok, true);
});

// ================= set plan =================
test('buildPowerUserSetPlan 合法批量返回 before/after 审计与 leaves', () => {
    const root = makePowerUser();
    const plan = buildPowerUserSetPlan(root, {
        font_scale: 1.2,
        send_on_enter: 1,
        'auto_continue.enabled': true,
        'stscript.autocomplete.state': 1,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.changedCount, 4);
    assert.equal(plan.leaves.length, 4);
    const fs = plan.changes.find((c) => c.key === 'font_scale');
    assert.equal(fs.before, 1);
    assert.equal(fs.after, 1.2);
    assert.equal(fs.changed, true);
    // plan 阶段不 mutate root
    assert.equal(root.font_scale, 1);
    assert.equal(root.auto_continue.enabled, false);
});

test('buildPowerUserSetPlan 相同值判定 noop 且 leaves 为空', () => {
    const root = makePowerUser();
    const plan = buildPowerUserSetPlan(root, { font_scale: 1, fast_ui_mode: true });
    assert.equal(plan.ok, true);
    assert.equal(plan.noop, true);
    assert.equal(plan.changedCount, 0);
    assert.equal(plan.leaves.length, 0);
});

test('buildPowerUserSetPlan 任一非法整批失败且零副作用', () => {
    const root = makePowerUser();
    const snapshot = JSON.stringify(root);
    const plan = buildPowerUserSetPlan(root, { font_scale: 999, unknown_key: 1, send_on_enter: 1 });
    assert.equal(plan.ok, false);
    assert.equal(plan.error, 'POWERUSER_VALIDATION_FAILED');
    assert.ok(plan.errors.length >= 2);
    assert.equal(JSON.stringify(root), snapshot);
});

test('buildPowerUserSetPlan 未知字段单独报错并提示替代通道', () => {
    const root = makePowerUser();
    const plan = buildPowerUserSetPlan(root, { servers: [] });
    assert.equal(plan.ok, false);
    assert.equal(plan.errors[0].error, 'POWERUSER_FIELD_UNKNOWN');
});

test('applyPowerUserChanges 深写嵌套对象并只写变化项', () => {
    const root = makePowerUser();
    const plan = buildPowerUserSetPlan(root, {
        'auto_continue.enabled': true,
        'stscript.autocomplete.width.left': 2,
    });
    const res = applyPowerUserChanges(root, plan);
    assert.equal(res.applied, 2);
    assert.equal(root.auto_continue.enabled, true);
    assert.equal(root.stscript.autocomplete.width.left, 2);

    const empty = {};
    const plan2 = buildPowerUserSetPlan(empty, { 'stscript.autocomplete.state': 1 });
    applyPowerUserChanges(empty, plan2);
    assert.equal(empty.stscript.autocomplete.state, 1);
});

// ================= reset plan =================
test('buildPowerUserResetPlan 恢复静态默认值', () => {
    const root = makePowerUser({ font_scale: 1.4, send_on_enter: 1 });
    const plan = buildPowerUserResetPlan(root, ['font_scale', 'send_on_enter']);
    assert.equal(plan.ok, true);
    assert.equal(plan.changedCount, 2);
    const fs = plan.changes.find((c) => c.key === 'font_scale');
    assert.equal(fs.after, 1);
    assert.equal(fs.before, 1.4);
    applyPowerUserChanges(root, plan);
    assert.equal(root.font_scale, 1);
    assert.equal(root.send_on_enter, 0);
});

test('buildPowerUserResetPlan 动态主题色拒绝、未知键拒绝、空 keys 报错', () => {
    const root = makePowerUser();
    const color = buildPowerUserResetPlan(root, ['main_text_color']);
    assert.equal(color.ok, false);
    assert.equal(color.errors[0].error, 'POWERUSER_RESET_DYNAMIC');

    const unknown = buildPowerUserResetPlan(root, ['nope']);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.errors[0].error, 'POWERUSER_FIELD_UNKNOWN');

    const empty = buildPowerUserResetPlan(root, []);
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'POWERUSER_INVALID_KEYS');
});

test('buildPowerUserResetPlan 已是默认值时 noop', () => {
    const root = makePowerUser();
    const plan = buildPowerUserResetPlan(root, ['send_on_enter']);
    assert.equal(plan.ok, true);
    assert.equal(plan.noop, true);
    assert.equal(plan.changedCount, 0);
});

// ================= 工具层 =================
test('st_poweruser_list / st_poweruser_read 工具层返回投影', async () => {
    const host = makeHost();
    const list = await exec('st_poweruser_list', host, { group: 'stscript' });
    assert.equal(list.ok, true);
    assert.equal(list.count, 9);

    const read = await exec('st_poweruser_read', host, { key: 'font_scale' });
    assert.equal(read.ok, true);
    assert.equal(read.field.value, 1);
});

test('st_poweruser_set 成功写回并触发 saveSettingsDebounced，返回审计', async () => {
    const host = makeHost();
    const r = await exec('st_poweruser_set', host, { values: { font_scale: 1.3, send_on_enter: 1 } });
    assert.equal(r.ok, true);
    assert.equal(r.saved, true);
    assert.equal(r.changedCount, 2);
    assert.equal(host._saves, 1);
    assert.equal(host.powerUserSettings.font_scale, 1.3);
    assert.equal(host.powerUserSettings.send_on_enter, 1);
    const fs = r.changes.find((c) => c.key === 'font_scale');
    assert.equal(fs.before, 1);
    assert.equal(fs.after, 1.3);
});

test('st_poweruser_set 校验失败不写不保存', async () => {
    const host = makeHost();
    const r = await exec('st_poweruser_set', host, { values: { font_scale: 999 } });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'POWERUSER_VALIDATION_FAILED');
    assert.equal(host._saves, undefined);
    assert.equal(host.powerUserSettings.font_scale, 1);
});

test('st_poweruser_set noop 不保存', async () => {
    const host = makeHost();
    const r = await exec('st_poweruser_set', host, { values: { font_scale: 1 } });
    assert.equal(r.ok, true);
    assert.equal(r.noop, true);
    assert.equal(r.saved, false);
    assert.equal(host._saves, undefined);
});

test('st_poweruser_reset 工具层恢复默认并保存', async () => {
    const host = makeHost({ font_scale: 1.4 });
    const r = await exec('st_poweruser_reset', host, { keys: ['font_scale'] });
    assert.equal(r.ok, true);
    assert.equal(r.changedCount, 1);
    assert.equal(host._saves, 1);
    assert.equal(host.powerUserSettings.font_scale, 1);
});

test('v0.35 四工具在宿主缺失时返回 ST_HOST_UNAVAILABLE，存储缺失返回专用错误', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    for (const name of ['st_poweruser_list', 'st_poweruser_read', 'st_poweruser_set', 'st_poweruser_reset']) {
        const r = await registry.get(name).execute({ values: { font_scale: 1 }, keys: ['font_scale'], key: 'font_scale' });
        assert.equal(r.ok, false, `${name} 应 ok:false`);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE', `${name} 应 ST_HOST_UNAVAILABLE`);
    }

    const emptyHost = {};
    const list = await exec('st_poweruser_list', emptyHost, {});
    assert.equal(list.ok, false);
    assert.equal(list.error, 'ST_POWERUSER_SETTINGS_UNAVAILABLE');
    const set = await exec('st_poweruser_set', emptyHost, { values: { font_scale: 1.2 } });
    assert.equal(set.ok, false);
    assert.equal(set.error, 'ST_POWERUSER_SETTINGS_UNAVAILABLE');
});
