// tests/st-host-v018-fields.test.js
// v0.18.0：对齐 ST 1.19 官方 schema 的世界书全字段 + 角色 V2 字段规范化/请求体构造。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    WORLD_ENTRY_SPEC, WORLD_ENTRY_FIELDS, WORLD_LOGIC_VALUES, WORLD_POSITION_VALUES, WORLD_ROLE_VALUES,
    normalizeWorldEntryField, normalizeWorldEntrySettings, normalizeWorldEntryWriteArgs,
    projectWorldEntryList,
    normalizeAlternateGreetings, normalizeDepthPrompt,
    buildCharacterMergeBody, buildCharacterComplexData,
} from '../src/dsh/st-host-read.js';

/* ---------------- 世界书枚举 / 数值 / 三态 ---------------- */

test('WI 枚举：position/logic/role 支持可读名、数字与非法值拒绝', () => {
    assert.equal(normalizeWorldEntryField('position', 'at_depth').value, 4);
    assert.equal(normalizeWorldEntryField('position', 'BEFORE_CHAR').value, 0);
    assert.equal(normalizeWorldEntryField('position', 'em-bottom').value, 6);
    assert.equal(normalizeWorldEntryField('position', 7).value, 7);
    assert.equal(normalizeWorldEntryField('position', '4').value, 4);
    assert.equal(normalizeWorldEntryField('position', 'moon').ok, false);
    assert.equal(normalizeWorldEntryField('position', 99).ok, false);

    assert.equal(normalizeWorldEntryField('selectiveLogic', 'and_all').value, 3);
    assert.equal(normalizeWorldEntryField('selectiveLogic', 'NOT_ANY').value, 2);
    assert.equal(normalizeWorldEntryField('selectiveLogic', 1).value, 1);
    assert.equal(normalizeWorldEntryField('selectiveLogic', 'xor').ok, false);

    assert.equal(normalizeWorldEntryField('role', 'user').value, 1);
    assert.equal(normalizeWorldEntryField('role', 2).value, 2);
    assert.equal(normalizeWorldEntryField('role', 'system').value, 0);
    assert.equal(normalizeWorldEntryField('role', 'mod').ok, false);

    // 映射表与 ST 1.19 源码数值一致
    assert.deepEqual(WORLD_LOGIC_VALUES, { and_any: 0, not_all: 1, not_any: 2, and_all: 3 });
    assert.equal(WORLD_POSITION_VALUES.at_depth, 4);
    assert.equal(WORLD_POSITION_VALUES.outlet, 7);
    assert.deepEqual(WORLD_ROLE_VALUES, { system: 0, user: 1, assistant: 2 });
});

test('WI 三态字段：null/default/空串 → null；普通布尔不接受 null', () => {
    for (const f of ['caseSensitive', 'matchWholeWords', 'useGroupScoring']) {
        assert.equal(normalizeWorldEntryField(f, null).value, null);
        assert.equal(normalizeWorldEntryField(f, 'default').value, null);
        assert.equal(normalizeWorldEntryField(f, '').value, null);
        assert.equal(normalizeWorldEntryField(f, true).value, true);
        assert.equal(normalizeWorldEntryField(f, 'false').value, false);
        assert.equal(normalizeWorldEntryField(f, 'maybe').ok, false);
    }
    // constant 是普通布尔，不是三态
    assert.equal(normalizeWorldEntryField('constant', 'true').value, true);
    assert.equal(normalizeWorldEntryField('constant', null).ok, false);
});

test('WI 定时/深度数值：整数、范围、可空', () => {
    assert.equal(normalizeWorldEntryField('probability', 75).value, 75);
    assert.equal(normalizeWorldEntryField('probability', '12.5').value, 12.5);
    assert.equal(normalizeWorldEntryField('probability', 120).ok, false);
    assert.equal(normalizeWorldEntryField('probability', -1).ok, false);

    assert.equal(normalizeWorldEntryField('depth', 4).value, 4);
    assert.equal(normalizeWorldEntryField('depth', 1.5).ok, false);
    assert.equal(normalizeWorldEntryField('depth', -2).ok, false);

    for (const f of ['sticky', 'cooldown', 'delay', 'scanDepth']) {
        assert.equal(normalizeWorldEntryField(f, 3).value, 3);
        assert.equal(normalizeWorldEntryField(f, null).value, null);
        assert.equal(normalizeWorldEntryField(f, 'global').value, null);
        assert.equal(normalizeWorldEntryField(f, -1).ok, false);
    }

    assert.equal(normalizeWorldEntryField('groupWeight', 2.5).value, 2.5);
    assert.equal(normalizeWorldEntryField('groupWeight', -1).ok, false);
    assert.equal(normalizeWorldEntryField('order', 100).value, 100);
});

test('WI 关键词数组：数组/中英文逗号/清空次键', () => {
    assert.deepEqual(normalizeWorldEntryField('keysecondary', ['a', ' b ']).value, ['a', 'b']);
    assert.deepEqual(normalizeWorldEntryField('keysecondary', 'a，b, c').value, ['a', 'b', 'c']);
    // 次键允许空数组（清除）；主键同样允许数组为空（常量条目可无关键词）
    assert.deepEqual(normalizeWorldEntryField('keysecondary', '').value, []);
    assert.deepEqual(normalizeWorldEntryField('key', []).value, []);
});

test('WI 匹配范围/分组/文本字段类型', () => {
    for (const f of ['matchPersonaDescription', 'matchCharacterDescription', 'matchScenario',
        'matchCreatorNotes', 'excludeRecursion', 'preventRecursion', 'groupOverride', 'useProbability']) {
        assert.equal(normalizeWorldEntryField(f, 'true').value, true, f);
        assert.equal(normalizeWorldEntryField(f, false).value, false, f);
    }
    assert.equal(normalizeWorldEntryField('group', '阵营').value, '阵营');
    assert.equal(normalizeWorldEntryField('outletName', 'slot_a').value, 'slot_a');
    assert.equal(normalizeWorldEntryField('automationId', 'auto-1').value, 'auto-1');
    assert.equal(normalizeWorldEntryField('delayUntilRecursion', 2).value, 2);
});

test('normalizeWorldEntrySettings 批量转换并拒绝未知字段', () => {
    const r = normalizeWorldEntrySettings({
        position: 'at_depth', depth: 3, constant: true, keysecondary: ['剑', '魔法'],
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.settings, { position: 4, depth: 3, constant: true, keysecondary: ['剑', '魔法'] });

    const bad = normalizeWorldEntrySettings({ position: 'weird' });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /position/);

    const unknown = normalizeWorldEntrySettings({ hack: 1 });
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /hack/);

    // undefined 跳过，null 保留（三态清空）
    const skipped = normalizeWorldEntrySettings({ depth: undefined, caseSensitive: null });
    assert.deepEqual(skipped.settings, { caseSensitive: null });
});

test('WORLD_ENTRY_SPEC 覆盖 ST 1.19 权威字段（除刻意暂缓的 characterFilter/triggers）', () => {
    const expected = [
        'key', 'keysecondary', 'comment', 'content', 'constant', 'selective', 'selectiveLogic',
        'order', 'position', 'disable', 'depth', 'role', 'probability', 'useProbability',
        'scanDepth', 'caseSensitive', 'matchWholeWords', 'sticky', 'cooldown', 'delay',
        'excludeRecursion', 'preventRecursion', 'delayUntilRecursion', 'group', 'groupWeight',
        'groupOverride', 'outletName', 'automationId', 'vectorized', 'ignoreBudget',
        'matchCharacterDescription', 'matchScenario',
    ];
    for (const f of expected) assert.ok(WORLD_ENTRY_FIELDS.includes(f), `缺字段 ${f}`);
    // 已从权威定义移除的 UI 临时字段不应再作为可写字段
    assert.ok(!WORLD_ENTRY_FIELDS.includes('displayIndex'));
});

/* ---------------- upsert 参数：批量 / 平铺 / 旧单字段 ---------------- */

test('write args：update 支持 fields 对象与平铺设置，空更新报错', () => {
    const batch = normalizeWorldEntryWriteArgs({
        book: 'B', action: 'update', uid: '3',
        fields: { position: 'at_depth', depth: 2 },
    });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.settings, { position: 4, depth: 2 });

    const flat = normalizeWorldEntryWriteArgs({
        book: 'B', action: 'update', uid: '3', probability: 50, sticky: null,
    });
    assert.equal(flat.ok, true);
    assert.deepEqual(flat.settings, { probability: 50, sticky: null });

    const legacy = normalizeWorldEntryWriteArgs({
        book: 'B', action: 'update', uid: '3', field: 'order', value: '20',
    });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.field, 'order');
    assert.equal(legacy.value, 20);
    assert.deepEqual(legacy.settings, { order: 20 });

    const empty = normalizeWorldEntryWriteArgs({ book: 'B', action: 'update', uid: '3' });
    assert.equal(empty.ok, false);
});

test('write args：create 可带 comment/position 等初始设置，key/content 仍校验', () => {
    const r = normalizeWorldEntryWriteArgs({
        book: 'B', action: 'create', key: '剑', content: '正文',
        comment: '武器条目', position: 'before_char', constant: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.key, '剑');
    assert.equal(r.settings.comment, '武器条目');
    assert.equal(r.settings.position, 0);
    assert.equal(r.settings.constant, true);

    const onlyComment = normalizeWorldEntryWriteArgs({ book: 'B', action: 'create', comment: 'x' });
    assert.equal(onlyComment.ok, false); // 仍要求 key 或 content
});

test('projectWorldEntryList 带出 secondaryKeys 与完整 settings', () => {
    const data = { entries: { 1: {
        uid: 1, key: ['剑'], keysecondary: ['发光', '魔法'], comment: 'c', content: 'x',
        position: 4, depth: 2, role: 1, probability: 80, caseSensitive: null, disable: false,
    } } };
    const r = projectWorldEntryList(data);
    const e = r.entries[0];
    assert.deepEqual(e.secondaryKeys, ['发光', '魔法']);
    assert.equal(e.settings.position, 4);
    assert.equal(e.settings.depth, 2);
    assert.equal(e.settings.role, 1);
    assert.equal(e.settings.probability, 80);
    assert.equal(e.settings.caseSensitive, null);
    // 大字段不进 settings
    assert.equal(e.settings.content, undefined);
    assert.equal(e.settings.key, undefined);
});

/* ---------------- 角色 V2 字段 ---------------- */

test('alternateGreetings：数组多条 / 字符串单条（不按换行拆）/ 空数组清空 / 未提供 null', () => {
    assert.deepEqual(normalizeAlternateGreetings(['a', ' b ', '']).value, ['a', 'b']);
    // 多行字符串视为一条完整开场白
    assert.deepEqual(normalizeAlternateGreetings('第一行\n第二行').value, ['第一行\n第二行']);
    assert.deepEqual(normalizeAlternateGreetings([]).value, []);
    assert.equal(normalizeAlternateGreetings(undefined).value, null);
});

test('depthPrompt：部分字段与枚举/范围校验', () => {
    assert.deepEqual(normalizeDepthPrompt({ depth: 4, role: 'assistant' }).value, { depth: 4, role: 'assistant' });
    assert.equal(normalizeDepthPrompt({ role: 'god' }).ok, false);
    assert.equal(normalizeDepthPrompt({ depth: -1 }).ok, false);
    assert.equal(normalizeDepthPrompt('x').ok, false);
    assert.equal(normalizeDepthPrompt(null).value, null);
});

test('buildCharacterMergeBody：V1/V2 双写 + extensions + 数组整体替换', () => {
    const r = buildCharacterMergeBody({
        name: '艾拉',
        description: '描述', personality: '傲娇', scenario: '城堡',
        firstMessage: '你好', messageExamples: '<START>',
        creatorNotes: '备注', systemPrompt: 'sys', postHistoryInstructions: 'jail',
        creator: 'neo', characterVersion: '1.2',
        tags: ['魔法', '女主'], favorite: true, talkativeness: 0.7, world: '主世界',
        alternateGreetings: ['g1', 'g2'],
        depthPrompt: { prompt: '深度', depth: 2, role: 'user' },
    }, 'ella.png');
    assert.equal(r.ok, true);
    assert.equal(r.body.avatar, 'ella.png');
    // V1
    assert.equal(r.body.name, '艾拉');
    assert.equal(r.body.description, '描述');
    assert.equal(r.body.first_mes, '你好');
    assert.equal(r.body.mes_example, '<START>');
    assert.equal(r.body.creatorcomment, '备注');
    assert.equal(r.body.fav, true);
    assert.equal(r.body.talkativeness, 0.7);
    assert.deepEqual(r.body.tags, ['魔法', '女主']);
    // V2 data
    const d = r.body.data;
    assert.equal(d.name, '艾拉');
    assert.equal(d.description, '描述');
    assert.equal(d.first_mes, '你好');
    assert.equal(d.creator_notes, '备注');
    assert.equal(d.system_prompt, 'sys');
    assert.equal(d.post_history_instructions, 'jail');
    assert.equal(d.creator, 'neo');
    assert.equal(d.character_version, '1.2');
    assert.deepEqual(d.tags, ['魔法', '女主']);
    assert.deepEqual(d.alternate_greetings, ['g1', 'g2']);
    // extensions
    assert.equal(d.extensions.fav, true);
    assert.equal(d.extensions.talkativeness, 0.7);
    assert.equal(d.extensions.world, '主世界');
    assert.deepEqual(d.extensions.depth_prompt, { prompt: '深度', depth: 2, role: 'user' });
    // changed 记录
    for (const k of ['description', 'firstMessage', 'alternateGreetings', 'depthPrompt', 'world']) {
        assert.ok(r.changed.includes(k), k);
    }
});

test('buildCharacterMergeBody：仅部分字段、标签逗号串、非法值与空更新', () => {
    const partial = buildCharacterMergeBody({ firstMessage: '开场白' });
    assert.equal(partial.ok, true);
    assert.equal(partial.body.first_mes, '开场白');
    assert.equal(partial.body.data.first_mes, '开场白');
    assert.equal(partial.body.data.extensions, undefined);

    const tags = buildCharacterMergeBody({ tags: 'a, b ,c' });
    assert.deepEqual(tags.body.data.tags, ['a', 'b', 'c']);

    assert.equal(buildCharacterMergeBody({ favorite: 'maybe' }).ok, false);
    assert.equal(buildCharacterMergeBody({ favorite: 'yes' }).body.fav, true); // 常见布尔词兼容
    assert.equal(buildCharacterMergeBody({ talkativeness: 3 }).ok, false);
    assert.equal(buildCharacterMergeBody({ depthPrompt: { role: 'x' } }).ok, false);
    assert.equal(buildCharacterMergeBody({}).ok, false);
    // 空字符串视为未提供（不轻易清空）
    assert.equal(buildCharacterMergeBody({ description: '   ' }).ok, false);
});

test('buildCharacterComplexData：建卡后补充仅含备用问候/深度提示', () => {
    const c = buildCharacterComplexData({ alternateGreetings: ['a'] });
    assert.deepEqual(c.data.alternate_greetings, ['a']);
    assert.equal(buildCharacterComplexData({ description: '仅文本' }), null);
    const bad = buildCharacterComplexData({ depthPrompt: { depth: -3 } });
    assert.equal(bad.ok, false);
});

test('WI 字段别名：secondaryKeys/keys 归一到 keysecondary/key（批量/平铺/fields/旧单字段）', () => {
    // 批量 settings：输出键必须是 ST 原生名
    const s = normalizeWorldEntrySettings({ secondaryKeys: ['a', 'b'], keys: '主词' });
    assert.deepEqual(s.settings.keysecondary, ['a', 'b']);
    assert.deepEqual(s.settings.key, ['主词']);
    assert.equal(Object.prototype.hasOwnProperty.call(s.settings, 'secondaryKeys'), false);

    // create 平铺（与读投影 secondaryKeys 对称）
    const c = normalizeWorldEntryWriteArgs({
        book: 'b', action: 'create', keys: '主词', secondaryKeys: ['次'], content: 'x',
    });
    assert.equal(c.ok, true);
    assert.equal(c.key, '主词');
    assert.deepEqual(c.settings.keysecondary, ['次']);

    // update fields 对象传别名（此前直接报“不支持字段 secondaryKeys”）
    const u = normalizeWorldEntryWriteArgs({
        book: 'b', action: 'update', uid: '1', fields: { secondaryKeys: [] },
    });
    assert.equal(u.ok, true);
    assert.deepEqual(u.settings.keysecondary, []);

    // 旧 field+value 通道传别名，返回 value 与 settings 均落到原生键
    const u2 = normalizeWorldEntryWriteArgs({
        book: 'b', action: 'update', uid: '1', field: 'secondaryKeys', value: 'x,y',
    });
    assert.equal(u2.ok, true);
    assert.equal(u2.field, 'secondaryKeys');
    assert.deepEqual(u2.value, ['x', 'y']);
    assert.deepEqual(u2.settings.keysecondary, ['x', 'y']);
});
