// tests/st-host-v027-tags.test.js
// v0.27.0 标签系统：纯函数归一/定位/构建/合并/删除计划/绑定解绑/prune/投影 +
// st_tag_read/create/update/delete/bind/unbind/prune 执行器（mock 注入 tags/tagMap/save）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    tagNameKey, normalizeTagId, normalizeTagName, normalizeTagColor, normalizeFolderType,
    normalizeFilterState, normalizeSortOrder, findTagIndex, resolveEntityKey,
    buildTagCreate, mergeTagUpdate, planTagDelete, planTagBind, planTagUnbind, planTagPrune,
    countTagUsage, projectTagSummary, projectTagFull, projectTagMapOverview,
} from '../src/dsh/st-tag-read.js';

const CHARACTERS = [
    { name: '爱丽丝', avatar: 'alice.png' },
    { name: '鲍勃', avatar: 'bob.png' },
];
const GROUPS = [
    { id: 'g1', name: '测试群' },
    { id: 'g2', name: '另一群' },
];

const sampleTags = [
    { id: 'tag-a1b2c3d4', name: '剧情', color: '#f00000', color2: '', folder_type: 'NONE', filter_state: 'UNDEFINED', sort_order: 1, create_date: 1000, is_hidden_on_character_card: false },
    { id: 'tag-e5f6g7h8', name: '战斗', color: '', color2: '', folder_type: 'OPEN', filter_state: 'UNDEFINED', sort_order: 2, create_date: 1001, is_hidden_on_character_card: false },
    { id: 'tag-unused-0001', name: '废弃标签', color: '', color2: '', folder_type: 'NONE', filter_state: 'UNDEFINED', sort_order: 3, create_date: 1002, is_hidden_on_character_card: false },
];
const sampleMap = {
    'alice.png': ['tag-a1b2c3d4'],
    'g1': ['tag-e5f6g7h8'],
    'ghost.png': ['tag-unused-0001'],
};

function makeTagHost({ tags = [], tagMap = {}, tagModule = {}, uuid = 'tag-uuid-0001' } = {}) {
    const host = {
        characters: CHARACTERS,
        groups: GROUPS,
        tags: JSON.parse(JSON.stringify(tags)),
        tagMap: JSON.parse(JSON.stringify(tagMap)),
        _saves: 0,
        _uuid: uuid,
        saveSettingsDebounced() { this._saves += 1; },
        uuidv4() { return this._uuid; },
    };
    if (tagModule) host.tagModule = tagModule;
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

// ---------- 纯函数：归一化 ----------

test('tagNameKey：去重音/大小写/空白', () => {
    assert.equal(tagNameKey('  Café '), 'cafe');
    assert.equal(tagNameKey('ÉGAL'), 'egal');
    assert.equal(tagNameKey('剧情'), '剧情');
});

test('normalizeTagId：合法 uuid/非法字符/长度', () => {
    assert.equal(normalizeTagId('tag-a1b2c3d4').id, 'tag-a1b2c3d4');
    assert.equal(normalizeTagId('').ok, false);
    assert.equal(normalizeTagId('a/b').ok, false);
    assert.equal(normalizeTagId('short').ok, false);
});

test('normalizeTagName：中文/空必填/超长/控制字符', () => {
    assert.equal(normalizeTagName(' 剧情 ').name, '剧情');
    assert.equal(normalizeTagName('', { required: false }).name, '');
    assert.equal(normalizeTagName('').ok, false);
    assert.equal(normalizeTagName('a'.repeat(65)).ok, false);
    assert.equal(normalizeTagName('a\nb').ok, false);
});

test('normalizeTagColor：空/合法/超长/控制字符', () => {
    assert.equal(normalizeTagColor('').value, '');
    assert.equal(normalizeTagColor('rgba(255,0,0,0.5)').value, 'rgba(255,0,0,0.5)');
    assert.equal(normalizeTagColor('a'.repeat(33)).ok, false);
    assert.equal(normalizeTagColor('a\x00b').ok, false);
});

test('normalizeFolderType / normalizeFilterState / normalizeSortOrder', () => {
    assert.equal(normalizeFolderType('open').value, 'OPEN');
    assert.equal(normalizeFolderType('').value, 'NONE');
    assert.equal(normalizeFolderType('WEIRD').ok, false);
    assert.equal(normalizeFilterState('selected').value, 'SELECTED');
    assert.equal(normalizeFilterState('').value, 'UNDEFINED');
    assert.equal(normalizeFilterState('X').ok, false);
    assert.equal(normalizeSortOrder(null).value, null);
    assert.equal(normalizeSortOrder(5).value, 5);
    assert.equal(normalizeSortOrder(-1).ok, false);
    assert.equal(normalizeSortOrder(1.5).ok, false);
});

// ---------- 纯函数：定位与实体解析 ----------

test('findTagIndex：id 优先/名称忽略重音/重名 ambiguous/未找到', () => {
    const tags = sampleTags;
    assert.equal(findTagIndex(tags, { id: 'tag-e5f6g7h8' }).tag.name, '战斗');
    assert.equal(findTagIndex(tags, { name: '剧情' }).tag.id, 'tag-a1b2c3d4');
    assert.equal(findTagIndex(tags, { name: ' 剧 情 ' }).status, 'not_found'); // 内部 trim 但不去空格
    const dup = [{ id: 'a1b2c3d4-1', name: 'X' }, { id: 'a1b2c3d4-2', name: 'x' }];
    assert.equal(findTagIndex(dup, { name: 'X' }).status, 'ambiguous');
    assert.equal(findTagIndex(tags, { id: 'nope' }).status, 'not_found');
});

test('resolveEntityKey：角色 avatar/中文名/数字下标', () => {
    assert.equal(resolveEntityKey('alice.png', { characters: CHARACTERS, groups: GROUPS }).key, 'alice.png');
    assert.equal(resolveEntityKey('爱丽丝', { characters: CHARACTERS, groups: GROUPS }).key, 'alice.png');
    assert.equal(resolveEntityKey(0, { characters: CHARACTERS, groups: GROUPS }).key, 'alice.png');
    assert.equal(resolveEntityKey({ name: '鲍勃' }, { characters: CHARACTERS, groups: GROUPS }).key, 'bob.png');
});

test('resolveEntityKey：群 id/群名；未知；角色优先于群', () => {
    assert.equal(resolveEntityKey('g1', { characters: CHARACTERS, groups: GROUPS }).key, 'g1');
    assert.equal(resolveEntityKey('测试群', { characters: CHARACTERS, groups: GROUPS }).key, 'g1');
    assert.equal(resolveEntityKey('不存在', { characters: CHARACTERS, groups: GROUPS }).status, 'unknown');
    const sameName = [
        { name: '同名', avatar: 'same.png' },
    ];
    const sameGroup = [{ id: 'g9', name: '同名' }];
    const r = resolveEntityKey('同名', { characters: sameName, groups: sameGroup });
    assert.equal(r.kind, 'character');
    assert.equal(r.key, 'same.png');
});

// ---------- 纯函数：构建/合并 ----------

test('buildTagCreate：默认值与 sort_order max+1、重名拦截、id 注入', () => {
    const built = buildTagCreate({ name: '新标签' }, { existingTags: sampleTags, id: 'tag-new-0001', now: 1234 });
    assert.equal(built.ok, true);
    assert.equal(built.tag.id, 'tag-new-0001');
    assert.equal(built.tag.sort_order, 4); // max(1,2,3)+1
    assert.equal(built.tag.folder_type, 'NONE');
    assert.equal(built.tag.filter_state, 'UNDEFINED');
    assert.equal(built.tag.create_date, 1234);
    assert.equal(built.tag.is_hidden_on_character_card, false);

    const dup = buildTagCreate({ name: '剧情' }, { existingTags: sampleTags, id: 'x' });
    assert.equal(dup.ok, false);
    assert.equal(dup.error, 'TAG_NAME_DUPLICATE');

    const badFolder = buildTagCreate({ name: 'x', folder_type: 'BAD' }, { existingTags: [], id: 'x' });
    assert.equal(badFolder.ok, false);
});

test('mergeTagUpdate：标量更新/改名查重排除自身/noop/保留 id', () => {
    const existing = sampleTags[0];
    const merged = mergeTagUpdate(existing, { color: '#00ff00', folder_type: 'CLOSED' }, { existingTags: sampleTags });
    assert.equal(merged.ok, true);
    assert.deepEqual(merged.changes.fields.sort(), ['color', 'folder_type']);
    assert.equal(merged.tag.id, existing.id);
    assert.equal(merged.tag.create_date, existing.create_date);

    const noop = mergeTagUpdate(existing, { color: '#f00000' }, { existingTags: sampleTags });
    assert.equal(noop.noop, true);

    const conflict = mergeTagUpdate(existing, { name: '战斗' }, { existingTags: sampleTags });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'TAG_NAME_DUPLICATE');

    const selfRename = mergeTagUpdate(existing, { name: '剧情' }, { existingTags: sampleTags });
    assert.equal(selfRename.noop, true);
});

// ---------- 纯函数：删除/绑定/解绑/prune 计划 ----------

test('planTagDelete：移除引用 + 合并追加去重 + merge self/target 校验', () => {
    const plan = planTagDelete(sampleTags, sampleMap, { id: 'tag-a1b2c3d4', mergeInto: 'tag-e5f6g7h8' });
    assert.equal(plan.ok, true);
    assert.equal(plan.affectedKeys, 1); // alice.png
    assert.equal(plan.affected[0].key, 'alice.png');
    assert.deepEqual(plan.affected[0].after, ['tag-e5f6g7h8']);
    assert.equal(plan.mergeTarget.id, 'tag-e5f6g7h8');

    const self = planTagDelete(sampleTags, sampleMap, { id: 'tag-a1b2c3d4', mergeInto: 'tag-a1b2c3d4' });
    assert.equal(self.ok, false);
    assert.equal(self.error, 'TAG_MERGE_SELF');

    const missing = planTagDelete(sampleTags, sampleMap, { id: 'tag-a1b2c3d4', mergeInto: 'nope' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'TAG_MERGE_TARGET_NOT_FOUND');

    const noRef = planTagDelete(sampleTags, sampleMap, { id: 'tag-unused-0001' });
    assert.equal(noRef.affectedKeys, 1); // ghost.png 引用了它
    assert.equal(plan.removedRefCount, 1); // merge 追加不扣减删除数（真机 D1 回归）
});

test('planTagDelete：removedRefCount 只计被删引用（merge 追加不扣减；目标已存在不重复追加）', () => {
    // 仅 target 一个引用 + merge 追加：旧公式算出 -1，正确应为 1（真机 D1 回归）
    const only = planTagDelete(sampleTags, { k1: ['tag-a1b2c3d4'] }, { id: 'tag-a1b2c3d4', mergeInto: 'tag-e5f6g7h8' });
    assert.equal(only.removedRefCount, 1);
    assert.deepEqual(only.affected[0].after, ['tag-e5f6g7h8']);

    // target 与其他标签共存：删除 1 个、保留其他，merge 追加到末尾
    const mixed = planTagDelete(sampleTags, { k2: ['tag-a1b2c3d4', 'tag-unused-0001'] }, { id: 'tag-a1b2c3d4', mergeInto: 'tag-e5f6g7h8' });
    assert.equal(mixed.removedRefCount, 1);
    assert.deepEqual(mixed.affected[0].after, ['tag-unused-0001', 'tag-e5f6g7h8']);

    // merge 目标已在数组中：不重复 push，removed 仍为 1
    const exists = planTagDelete(sampleTags, { k3: ['tag-a1b2c3d4', 'tag-e5f6g7h8'] }, { id: 'tag-a1b2c3d4', mergeInto: 'tag-e5f6g7h8' });
    assert.equal(exists.removedRefCount, 1);
    assert.deepEqual(exists.affected[0].after, ['tag-e5f6g7h8']);

    // 普通删除（无 merge）：统计被删引用
    const plain = planTagDelete(sampleTags, { k4: ['tag-a1b2c3d4', 'tag-e5f6g7h8'] }, { id: 'tag-a1b2c3d4' });
    assert.equal(plain.removedRefCount, 1);
    assert.deepEqual(plain.affected[0].after, ['tag-e5f6g7h8']);
});

test('planTagBind：新 key 初始化/已存在 noop/追加/缺标签/needsCreate', () => {
    const init = planTagBind({}, { entityKey: 'g2', tagId: 'tag-a1b2c3d4', existingTags: sampleTags });
    assert.equal(init.initialized, true);
    assert.deepEqual(init.after, ['tag-a1b2c3d4']);

    const dup = planTagBind({ 'alice.png': ['tag-a1b2c3d4'] }, { entityKey: 'alice.png', tagId: 'tag-a1b2c3d4', existingTags: sampleTags });
    assert.equal(dup.noop, true);

    const add = planTagBind({ 'alice.png': ['tag-e5f6g7h8'] }, { entityKey: 'alice.png', tagId: 'tag-a1b2c3d4', existingTags: sampleTags });
    assert.deepEqual(add.after, ['tag-e5f6g7h8', 'tag-a1b2c3d4']);

    const missing = planTagBind({}, { entityKey: 'g2', tagName: '不存在', existingTags: sampleTags });
    assert.equal(missing.ok, false);
    const needs = planTagBind({}, { entityKey: 'g2', tagName: '新标签', existingTags: sampleTags, createIfMissing: true });
    assert.equal(needs.needsCreate, true);
});

test('planTagUnbind：移除/noop/tagId 显式缺定义', () => {
    const rm = planTagUnbind(sampleMap, { entityKey: 'alice.png', tagId: 'tag-a1b2c3d4', existingTags: sampleTags });
    assert.equal(rm.removed, true);
    assert.deepEqual(rm.after, []);

    const noop = planTagUnbind(sampleMap, { entityKey: 'alice.png', tagId: 'tag-e5f6g7h8', existingTags: sampleTags });
    assert.equal(noop.noop, true);

    // 标签定义已删但 tag_map 残留 id：显式 tagId 仍可清理
    const stale = planTagUnbind({ 'bob.png': ['tag-deleted-0001'] }, { entityKey: 'bob.png', tagId: 'tag-deleted-0001', existingTags: [] });
    assert.equal(stale.removed, true);
});

test('planTagPrune：未引用标签 + 孤立实体键', () => {
    const plan = planTagPrune(sampleTags, sampleMap, { characters: CHARACTERS, groups: GROUPS });
    // tag-unused-0001 被 ghost.png 引用，故不算 unused；ghost.png 不在实体表 -> orphan
    assert.equal(plan.unusedCount, 0);
    assert.deepEqual(plan.orphanKeys, ['ghost.png']);

    const plan2 = planTagPrune(sampleTags, { 'alice.png': ['tag-a1b2c3d4'], 'g1': ['tag-e5f6g7h8'] }, { characters: CHARACTERS, groups: GROUPS });
    assert.equal(plan2.unusedCount, 1); // tag-unused-0001 无引用
    assert.deepEqual(plan2.unusedTags[0].id, 'tag-unused-0001');
    assert.equal(plan2.orphanCount, 0);
});

test('投影：summary/full/mapOverview', () => {
    const summary = projectTagSummary(sampleTags[0], { usageCount: 1 });
    assert.equal(summary.folderLabel, '普通标签');
    assert.equal(summary.usageCount, 1);
    const full = projectTagFull(sampleTags[0], { tagMap: sampleMap, characters: CHARACTERS, groups: GROUPS });
    assert.equal(full.usageCount, 1);
    assert.equal(full.entities[0].key, 'alice.png');
    const overview = projectTagMapOverview(sampleMap, { tags: sampleTags, characters: CHARACTERS, groups: GROUPS });
    const alice = overview.find((o) => o.key === 'alice.png');
    assert.equal(alice.kind, 'character');
    assert.equal(alice.label, '爱丽丝');
    assert.equal(alice.tags[0].name, '剧情');
});

// ---------- 执行器：read ----------

test('read：无参列表含 usageCount 与 assignedEntityCount', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_read', host, {});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.count, 3);
    assert.equal(r.assignedEntityCount, 3);
    const juqing = r.tags.find((t) => t.name === '剧情');
    assert.equal(juqing.usageCount, 1);
});

test('read：tag_id 全文 + 引用实体', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_read', host, { tag_id: 'tag-a1b2c3d4' });
    assert.equal(r.ok, true);
    assert.equal(r.name, '剧情');
    assert.equal(r.usageCount, 1);
    assert.equal(r.entities[0].label, '爱丽丝');
});

test('read：entity 角色/群/未知', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const char = await exec('st_tag_read', host, { entity: '爱丽丝' });
    assert.equal(char.ok, true);
    assert.equal(char.entity.kind, 'character');
    assert.equal(char.tags[0].name, '剧情');
    const group = await exec('st_tag_read', host, { entity: 'g1' });
    assert.equal(group.entity.kind, 'group');
    assert.equal(group.tags[0].name, '战斗');
    const bad = await exec('st_tag_read', host, { entity: '幽灵' });
    assert.equal(bad.error, 'TAG_ENTITY_NOT_FOUND');
});

test('read：include_map 概览；无数据源报错', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_read', host, { include_map: true });
    assert.equal(r.ok, true);
    assert.equal(r.tagMap.length, 3);
    const none = await exec('st_tag_read', {}, {});
    assert.equal(none.error, 'ST_TAG_UNAVAILABLE');
});

// ---------- 执行器：create/update ----------

test('create：push + save + 默认 sort_order；重名/非法拦截不写', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_create', host, { name: '新标签', color: '#123456', folder_type: 'OPEN' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(host.tags.length, 4);
    assert.equal(host._saves, 1);
    assert.equal(r.tag.sortOrder, 4);
    assert.equal(r.tag.folderType, 'OPEN');

    const dup = await exec('st_tag_create', host, { name: '剧情' });
    assert.equal(dup.ok, false);
    assert.equal(dup.error, 'TAG_NAME_DUPLICATE');
    const bad = await exec('st_tag_create', host, { name: 'x', folder_type: 'BAD' });
    assert.equal(bad.ok, false);
    assert.equal(host.tags.length, 4); // 拦截未写
});

test('update：标量 merge + save；noop；改名冲突；不存在', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_update', host, { tag_id: 'tag-a1b2c3d4', color: '#00ff00', folder_type: 'CLOSED' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(host.tags[0].color, '#00ff00');
    assert.equal(host.tags[0].folder_type, 'CLOSED');
    assert.equal(host._saves, 1);

    const noop = await exec('st_tag_update', host, { tag_id: 'tag-a1b2c3d4', color: '#00ff00' });
    assert.equal(noop.error, 'TAG_UPDATE_NOOP');

    const conflict = await exec('st_tag_update', host, { tag_id: 'tag-a1b2c3d4', name: '战斗' });
    assert.equal(conflict.error, 'TAG_NAME_DUPLICATE');

    const nf = await exec('st_tag_update', host, { tag_id: 'nope', color: '#fff' });
    assert.equal(nf.error, 'TAG_NOT_FOUND');
});

// ---------- 执行器：delete ----------

test('delete：移除引用 + splice + save；merge_into 合并；self 拦截', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_delete', host, { tag_id: 'tag-a1b2c3d4', merge_into: 'tag-e5f6g7h8' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(host.tags.length, 2);
    assert.equal(host.tagMap['alice.png'].includes('tag-e5f6g7h8'), true);
    assert.equal(host.tagMap['alice.png'].includes('tag-a1b2c3d4'), false);
    assert.equal(host._saves, 1);
    assert.equal(r.affectedKeys, 1);
    assert.equal(r.removedRefCount, 1); // merge 替换 1 处引用，删除计数不为负

    const self = await exec('st_tag_delete', host, { tag_id: 'tag-e5f6g7h8', merge_into: 'tag-e5f6g7h8' });
    assert.equal(self.error, 'TAG_MERGE_SELF');
    const nf = await exec('st_tag_delete', host, { tag_id: 'nope' });
    assert.equal(nf.error, 'TAG_NOT_FOUND');
});

// ---------- 执行器：bind/unbind ----------

test('bind direct：角色追加 + save；重复 noop；群 key 预初始化；缺标签报错；自动创建', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_bind', host, { entity: '鲍勃', tag_id: 'tag-a1b2c3d4' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.via, 'direct');
    assert.deepEqual(host.tagMap['bob.png'], ['tag-a1b2c3d4']);
    assert.equal(host._saves, 1);

    const again = await exec('st_tag_bind', host, { entity: 'bob.png', tag_id: 'tag-a1b2c3d4' });
    assert.equal(again.noop, true);

    // 群 g2 原本无 tag_map key，绑定后应预初始化
    const g = await exec('st_tag_bind', host, { entity: 'g2', tag_id: 'tag-e5f6g7h8' });
    assert.equal(g.ok, true);
    assert.deepEqual(host.tagMap['g2'], ['tag-e5f6g7h8']);

    const missing = await exec('st_tag_bind', host, { entity: 'alice.png', tag_name: '不存在' });
    assert.equal(missing.error, 'TAG_NOT_FOUND');

    const auto = await exec('st_tag_bind', host, { entity: 'alice.png', tag_name: '新标签X', create_if_missing: true });
    assert.equal(auto.ok, true, JSON.stringify(auto));
    assert.equal(host.tags.some((t) => t.name === '新标签X'), true);
    assert.equal(host.tagMap['alice.png'].includes(auto.tag.id), true);
});

test('bind module 通道：优先官方 addTagsToEntity', async () => {
    const calls = [];
    const mod = { addTagsToEntity: (tag, key) => { calls.push([tag.id, key]); return true; } };
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap, tagModule: mod });
    const r = await exec('st_tag_bind', host, { entity: 'alice.png', tag_id: 'tag-a1b2c3d4' });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'module');
    assert.deepEqual(calls, [['tag-a1b2c3d4', 'alice.png']]);
});

test('unbind direct：移除 + save；noop；tag_id 显式清理残留', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const r = await exec('st_tag_unbind', host, { entity: 'alice.png', tag_id: 'tag-a1b2c3d4' });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'direct');
    assert.deepEqual(host.tagMap['alice.png'], []);
    assert.equal(host._saves, 1);

    const noop = await exec('st_tag_unbind', host, { entity: 'alice.png', tag_id: 'tag-a1b2c3d4' });
    assert.equal(noop.noop, true);

    const stale = await exec('st_tag_unbind', host, { entity: 'bob.png', tag_id: 'tag-deleted-0001' });
    assert.equal(stale.ok, true);
    assert.equal(stale.removed, false); // 原本无此 key
});

test('unbind module 通道：优先官方 removeTagFromEntity', async () => {
    const calls = [];
    const mod = { removeTagFromEntity: (tag, key) => { calls.push([tag.id, key]); return true; } };
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap, tagModule: mod });
    const r = await exec('st_tag_unbind', host, { entity: 'g1', tag_id: 'tag-e5f6g7h8' });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'module');
    assert.deepEqual(calls, [['tag-e5f6g7h8', 'g1']]);
});

// ---------- 执行器：prune ----------

test('prune：dry_run 默认零写入；dry_run=false 清理 unused + orphan', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: sampleMap });
    const dry = await exec('st_tag_prune', host, {});
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.orphanCount, 1); // ghost.png
    assert.equal(host.tags.length, 3);
    assert.equal(host._saves, 0);

    const run = await exec('st_tag_prune', host, { dry_run: false });
    assert.equal(run.ok, true);
    assert.equal(run.removedMapKeyCount, 1);
    assert.equal(host.tagMap['ghost.png'], undefined);
    assert.equal(host._saves, 1);
});

// ---------- v0.27.1 真机回归：Full 投影驼峰 + 群实时源解析 ----------

test('projectTagFull：补全 filterState/isHiddenOnCharacterCard 驼峰（真机 A1/R2 回归）', () => {
    const tag = {
        id: 'tag-full-0001', name: 'X', folder_type: 'OPEN', filter_state: 'SELECTED',
        sort_order: 7, is_hidden_on_character_card: true, color: '#fff',
    };
    const full = projectTagFull(tag, { tagMap: {}, characters: CHARACTERS, groups: GROUPS });
    assert.equal(full.filterState, 'SELECTED');
    assert.equal(full.folderType, 'OPEN');
    assert.equal(full.sortOrder, 7);
    assert.equal(full.isHiddenOnCharacterCard, true);
    // snake_case 原始持久化字段仍经 ...tag 保留
    assert.equal(full.filter_state, 'SELECTED');
    assert.equal(full.is_hidden_on_character_card, true);
});

test('bind 群：host.groups 快照缺失时经 /api/groups/all 实时解析新建群（真机 B3 回归）', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: {}, tagModule: {} });
    host.groups = []; // 页面加载快照未刷新（st_group_config_create 经 HTTP 直写盘）
    host.getRequestHeaders = () => ({ 'X-CSRF-Token': 't' });
    host.fetch = async (url, opts) => {
        assert.equal(url, '/api/groups/all');
        assert.equal(opts.method, 'POST');
        return { ok: true, json: async () => [{ id: 'newg123', name: '刚建的群' }] };
    };
    const r = await exec('st_tag_bind', host, { entity: 'newg123', tag_id: 'tag-e5f6g7h8' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.entity.kind, 'group');
    assert.equal(r.entity.key, 'newg123');
    assert.deepEqual(host.tagMap['newg123'], ['tag-e5f6g7h8']);
});

test('read entity 群：快照缺失时经 /api/groups/all 实时解析', async () => {
    const host = makeTagHost({ tags: sampleTags, tagMap: { newg123: ['tag-e5f6g7h8'] }, tagModule: {} });
    host.groups = [];
    host.getRequestHeaders = () => ({});
    host.fetch = async () => ({ ok: true, json: async () => [{ id: 'newg123', name: '刚建的群' }] });
    const r = await exec('st_tag_read', host, { entity: 'newg123' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.entity.kind, 'group');
    assert.equal(r.entity.key, 'newg123');
    assert.equal(r.tags[0].id, 'tag-e5f6g7h8');
});
