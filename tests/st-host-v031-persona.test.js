// tests/st-host-v031-persona.test.js
// v0.31.0 用户设定（Persona）管理：纯函数层 + st_persona_* 工具注册/执行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    PERSONA_POSITIONS,
    normalizePersonaId,
    personaNameKey,
    projectPersonaList,
    projectPersonaRead,
    findPersona,
    normalizePersonaUpdateArgs,
    buildPersonaUpdatePlan,
    buildPersonaSnapshot,
    planPersonaBind,
    planPersonaUnbind,
    planPersonaDelete,
    buildPersonaCreateId,
    buildPersonaCreatePlan,
} from '../src/dsh/st-persona-read.js';

// ---------- 宿主 mock ----------
function makeHost(overrides = {}) {
    const powerUser = overrides.powerUser || {
        personas: { 'a.png': '阿甲', 'b.png': '阿乙' },
        persona_descriptions: {
            'a.png': { description: '甲的描述', title: '甲标题', position: 0, depth: 2, role: 0, lorebook: '', connections: [] },
            'b.png': { description: '乙的描述', title: '乙标题', position: 2, depth: 2, role: 0, lorebook: '', connections: [{ type: 'character', id: 'c1.png' }] },
        },
        default_persona: 'a.png',
        persona_allow_multi_connections: false,
        persona_description: '旧注入快照',
        persona_description_position: 0,
        persona_description_depth: 2,
        persona_description_role: 0,
        persona_description_lorebook: '',
    };
    const chatMetadata = overrides.chatMetadata !== undefined ? overrides.chatMetadata : { persona: null };
    const host = {
        powerUserSettings: powerUser,
        powerUser,
        chatMetadata,
        characters: overrides.characters || [{ name: '角色一', avatar: 'c1.png' }, { name: '角色二', avatar: 'c2.png' }],
        groups: overrides.groups || [{ id: 1, name: '群一' }],
        this_chid: overrides.this_chid !== undefined ? overrides.this_chid : 0,
        selected_group: overrides.selected_group !== undefined ? overrides.selected_group : 1,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
        saveMetadataDebounced() { this._metaSaves = (this._metaSaves || 0) + 1; },
    };
    if (overrides.fetchPersonaAvatars) host.fetchPersonaAvatars = overrides.fetchPersonaAvatars;
    if (overrides.personasModule) host.personasModule = overrides.personasModule;
    if (overrides.getRequestHeaders) host.getRequestHeaders = overrides.getRequestHeaders;
    if (overrides.userAvatar !== undefined) host.userAvatar = overrides.userAvatar;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args = {}) {
    return setup(host).get(tool).execute(args);
}

const PERSONA_TOOLS = [
    'st_persona_list', 'st_persona_read', 'st_persona_current',
    'st_persona_update', 'st_persona_select', 'st_persona_set_default',
    'st_persona_bind', 'st_persona_unbind', 'st_persona_delete',
];

// ---------- 纯函数：id / 名称 ----------
test('normalizePersonaId 接受合法头像 id 并拒绝路径穿越', () => {
    assert.equal(normalizePersonaId('笑笑.png').ok, true);
    assert.equal(normalizePersonaId('a-b_c 1.png').ok, true);
    assert.equal(normalizePersonaId('').ok, false);
    assert.equal(normalizePersonaId('../etc/passwd').ok, false);
    assert.equal(normalizePersonaId('a/b.png').ok, false);
    assert.equal(normalizePersonaId('a\\b.png').ok, false);
    assert.equal(normalizePersonaId('a\u0000b.png').ok, false);
});

test('personaNameKey 去重音、小写、trim，中文保留', () => {
    assert.equal(personaNameKey('  Élise  '), 'elise');
    assert.equal(personaNameKey('阿甲'), '阿甲');
});

// ---------- 纯函数：列表 / 详情 / 定位 ----------
test('projectPersonaList 合并头像文件与元数据键，标记默认/当前/聊天锁', () => {
    const pu = {
        personas: { 'a.png': '阿甲' },
        persona_descriptions: { 'a.png': { description: 'x', position: 0 } },
        default_persona: 'a.png',
    };
    const r = projectPersonaList(['a.png', 'orphan.png'], pu, { currentId: 'orphan.png', chatPersona: 'a.png' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 2);
    assert.deepEqual(r.personas.map((p) => p.id).sort(), ['a.png', 'orphan.png']);
    const a = r.personas.find((p) => p.id === 'a.png');
    assert.equal(a.isDefault, true);
    assert.equal(a.isChatLocked, true);
    const o = r.personas.find((p) => p.id === 'orphan.png');
    assert.equal(o.isCurrent, true);
    assert.equal(o.hasMetadata, false);
    assert.equal(o.name, 'orphan.png'); // 无显示名时回退 id
});

test('projectPersonaRead 返回完整投影，不存在返回 PERSONA_NOT_FOUND', () => {
    const pu = { personas: { 'a.png': '阿甲' }, persona_descriptions: { 'a.png': { description: 'd', position: 4, depth: 3, role: 1, lorebook: '书' } } };
    const r = projectPersonaRead('a.png', pu, { currentId: 'a.png' });
    assert.equal(r.ok, true);
    assert.equal(r.persona.position, 4);
    assert.equal(r.persona.positionLabel, '指定深度');
    assert.equal(r.persona.depth, 3);
    assert.equal(r.persona.lorebook, '书');
    assert.equal(r.persona.isCurrent, true);
    assert.equal(projectPersonaRead('nope.png', pu).ok, false);
});

test('findPersona 支持 id、显示名、重名 ambiguous、缺失', () => {
    const pu = { personas: { 'a.png': '阿甲', 'b.png': '阿甲' }, persona_descriptions: {} };
    assert.equal(findPersona(pu, { id: 'a.png' }).id, 'a.png');
    assert.equal(findPersona(pu, { name: '阿甲' }).status, 'ambiguous');
    assert.equal(findPersona(pu, { name: '不存在' }).status, 'not_found');
    assert.equal(findPersona(pu, {}).status, 'missing_locator');
    const pu2 = { personas: { 'a.png': '阿甲' }, persona_descriptions: {} };
    assert.equal(findPersona(pu2, { name: '阿甲' }).id, 'a.png');
});

// ---------- 纯函数：更新 ----------
test('normalizePersonaUpdateArgs 只保留合法 patch，改名走 new_name', () => {
    const r = normalizePersonaUpdateArgs({ id: 'a.png', new_name: '新名', description: 'd', position: 'TOP_AN', depth: 5, role: 2, lorebook: '书' });
    assert.equal(r.ok, true);
    assert.equal(r.locator.id, 'a.png');
    assert.equal(r.patch.name, '新名');
    assert.equal(r.patch.description, 'd');
    assert.equal(r.patch.position, PERSONA_POSITIONS.TOP_AN);
    assert.equal(r.patch.depth, 5);
    assert.equal(r.patch.role, 2);
    assert.equal(r.patch.lorebook, '书');
    assert.equal(normalizePersonaUpdateArgs({ id: 'a.png' }).ok, false); // 无字段
    assert.equal(normalizePersonaUpdateArgs({ id: 'a.png', position: 99 }).ok, false);
    assert.equal(normalizePersonaUpdateArgs({ id: 'a.png', depth: -1 }).ok, false);
    assert.equal(normalizePersonaUpdateArgs({ id: 'a.png', role: 9 }).ok, false);
    const byName = normalizePersonaUpdateArgs({ name: '阿甲', new_name: '阿甲改' });
    assert.equal(byName.ok, true);
    assert.equal(byName.locator.name, '阿甲'); // name 仅定位
    assert.equal(byName.patch.name, '阿甲改');
});

test('buildPersonaUpdatePlan 生成变更、识别 noop、改名', () => {
    const pu = {
        personas: { 'a.png': '阿甲' },
        persona_descriptions: { 'a.png': { description: '旧', position: 0, depth: 2, role: 0, lorebook: '' } },
    };
    const plan = buildPersonaUpdatePlan(pu, 'a.png', { name: '阿甲改', description: '新' });
    assert.equal(plan.ok, true);
    assert.equal(plan.noop, false);
    assert.equal(plan.nextName, '阿甲改');
    assert.ok(plan.changes.some((c) => c.field === 'name'));
    assert.ok(plan.changes.some((c) => c.field === 'description'));
    const noop = buildPersonaUpdatePlan(pu, 'a.png', { description: '旧' });
    assert.equal(noop.noop, true);
    assert.equal(buildPersonaUpdatePlan(pu, 'missing.png', { description: 'x' }).ok, false);
});

test('buildPersonaSnapshot 复刻当前注入快照，缺省给默认值', () => {
    const snap = buildPersonaSnapshot({ description: 'd', position: 4, depth: 7, role: 1, lorebook: '书' });
    assert.deepEqual(snap, { persona_description: 'd', persona_description_position: 4, persona_description_depth: 7, persona_description_role: 1, persona_description_lorebook: '书' });
    const def = buildPersonaSnapshot({});
    assert.equal(def.persona_description_position, PERSONA_POSITIONS.IN_PROMPT);
    assert.equal(def.persona_description_depth, 2);
});

// ---------- 纯函数：绑定 / 解绑 / 删除 ----------
test('planPersonaBind default/chat 与 connection 新增、去重', () => {
    const pu = { persona_allow_multi_connections: false, persona_descriptions: { 'a.png': { connections: [] } } };
    assert.equal(planPersonaBind(pu, 'a.png', { bind_type: 'default' }).setDefault, 'a.png');
    assert.equal(planPersonaBind(pu, 'a.png', { bind_type: 'chat' }).setChatPersona, 'a.png');
    const add = planPersonaBind(pu, 'a.png', { bind_type: 'character', entity_id: 'c1.png' });
    assert.equal(add.kind, 'connection');
    assert.equal(add.added.id, 'c1.png');
    assert.equal(add.connections.length, 1);
    pu.persona_descriptions['a.png'].connections = add.connections; // 模拟工具层写回后再次调用
    const dup = planPersonaBind(pu, 'a.png', { bind_type: 'character', entity_id: 'c1.png' });
    assert.equal(dup.noop, true);
    assert.equal(planPersonaBind(pu, 'a.png', { bind_type: 'weird' }).ok, false);
    assert.equal(planPersonaBind(pu, 'a.png', { bind_type: 'group' }).ok, false); // 缺 entity
});

test('planPersonaBind 互斥：未开多绑时从其他人设移除同一实体', () => {
    const pu = {
        persona_allow_multi_connections: false,
        personas: { 'a.png': '阿甲', 'b.png': '阿乙' },
        persona_descriptions: {
            'a.png': { connections: [] },
            'b.png': { connections: [{ type: 'character', id: 'c1.png' }] },
        },
    };
    const plan = planPersonaBind(pu, 'a.png', { bind_type: 'character', entity_id: 'c1.png' });
    assert.equal(plan.removedFromOthers.length, 1);
    assert.equal(plan.removedFromOthers[0].personaId, 'b.png');
    assert.equal(pu.persona_descriptions['b.png'].connections.length, 0); // 直接 mutate
    const pu2 = { persona_allow_multi_connections: true, persona_descriptions: { 'a.png': { connections: [] }, 'b.png': { connections: [{ type: 'character', id: 'c1.png' }] } } };
    const plan2 = planPersonaBind(pu2, 'a.png', { bind_type: 'character', entity_id: 'c1.png' });
    assert.equal(plan2.removedFromOthers.length, 0);
    assert.equal(pu2.persona_descriptions['b.png'].connections.length, 1);
});

test('planPersonaUnbind default/chat/connection 与 noop', () => {
    const pu = { default_persona: 'a.png', persona_descriptions: { 'a.png': { connections: [{ type: 'group', id: '1' }] } } };
    assert.equal(planPersonaUnbind(pu, 'a.png', { bind_type: 'default' }).clearDefault, true);
    assert.equal(planPersonaUnbind(pu, 'a.png', { bind_type: 'default' }).clearDefault, true);
    const chat = planPersonaUnbind(pu, 'a.png', { bind_type: 'chat', chat_persona: 'a.png' });
    assert.equal(chat.clearChat, true);
    const conn = planPersonaUnbind(pu, 'a.png', { bind_type: 'group', entity_id: '1' });
    assert.equal(conn.removed, true);
    assert.equal(conn.connections.length, 0);
    const noop = planPersonaUnbind(pu, 'a.png', { bind_type: 'group', entity_id: '9' });
    assert.equal(noop.noop, true);
});

test('planPersonaDelete 标记默认/聊天锁清理，不存在报错', () => {
    const pu = { default_persona: 'a.png', personas: { 'a.png': '阿甲' }, persona_descriptions: { 'a.png': {} } };
    const plan = planPersonaDelete(pu, 'a.png', { chatPersona: 'a.png' });
    assert.equal(plan.ok, true);
    assert.equal(plan.clearDefault, true);
    assert.equal(plan.clearChatLock, true);
    assert.equal(plan.deleteAvatar.avatar, 'a.png');
    assert.equal(planPersonaDelete(pu, 'nope.png').ok, false);
});

// ---------- 纯函数：新建 ----------
test('buildPersonaCreateId ASCII 名保留、全非 ASCII 用 persona- 前缀', () => {
    assert.equal(buildPersonaCreateId('Alice', 1700000000000), '1700000000000-Alice.png');
    assert.equal(buildPersonaCreateId('笑笑', 1700000000000), 'persona-1700000000000.png');
    assert.equal(buildPersonaCreateId('阿Alice', 1700000000000), '1700000000000-Alice.png');
});

test('buildPersonaCreatePlan 生成 descriptor 并校验', () => {
    const r = buildPersonaCreatePlan({ name: '新人人设', description: 'd', position: 'TOP_AN', depth: 3, role: 1 }, { now: 1700000000000 });
    assert.equal(r.ok, true);
    assert.equal(r.id, 'persona-1700000000000.png');
    assert.equal(r.descriptor.position, 2);
    assert.equal(r.descriptor.depth, 3);
    assert.deepEqual(r.descriptor.connections, []);
    assert.equal(buildPersonaCreatePlan({}).ok, false);
    assert.equal(buildPersonaCreatePlan({ name: 'x', position: 'BAD' }).ok, false);
});

// ---------- 工具注册 ----------
test('9 个 st_persona_* 工具全部注册且 risk 正确', () => {
    const registry = setup(makeHost());
    for (const name of PERSONA_TOOLS) assert.ok(registry.get(name), `缺少 ${name}`);
    assert.equal(registry.get('st_persona_list').risk, 'low');
    assert.equal(registry.get('st_persona_read').risk, 'low');
    assert.equal(registry.get('st_persona_current').risk, 'low');
    for (const name of ['st_persona_update', 'st_persona_select', 'st_persona_set_default', 'st_persona_bind', 'st_persona_unbind', 'st_persona_delete']) {
        assert.equal(registry.get(name).risk, 'high', `${name} 应为 high`);
    }
});

// ---------- 工具执行：只读 ----------
test('st_persona_list 合并列表、默认精简 connections、include_connections 带明细', async () => {
    const host = makeHost({ fetchPersonaAvatars: async () => ['a.png', 'b.png', 'orphan.png'] });
    const r = await exec('st_persona_list', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.count, 3);
    assert.equal(r.currentId, 'a.png'); // default 兜底
    assert.equal(r.defaultPersona, 'a.png');
    assert.ok(r.personas.every((p) => p.connections === undefined));
    const full = await exec('st_persona_list', host, { include_connections: true });
    const b = full.personas.find((p) => p.id === 'b.png');
    assert.equal(b.connectionCount, 1);
    assert.equal(b.connections[0].id, 'c1.png');
});

test('st_persona_read 按 name 定位并附角色/群 label', async () => {
    const host = makeHost();
    const r = await exec('st_persona_read', host, { name: '阿乙' });
    assert.equal(r.ok, true);
    assert.equal(r.persona.id, 'b.png');
    assert.equal(r.persona.connections[0].label, '角色一');
    const amb = await exec('st_persona_read', makeHost({ powerUser: { personas: { 'a.png': '同', 'b.png': '同' }, persona_descriptions: {} } }), { name: '同' });
    assert.equal(amb.ok, false);
    assert.equal(amb.error, 'PERSONA_AMBIGUOUS');
});

test('st_persona_current 聊天锁优先，无激活返回 null', async () => {
    const host = makeHost({ chatMetadata: { persona: 'b.png' } });
    const r = await exec('st_persona_current', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.currentId, 'b.png');
    const none = await exec('st_persona_current', makeHost({ chatMetadata: { persona: null }, powerUser: { personas: {}, persona_descriptions: {}, default_persona: null } }), {});
    assert.equal(none.currentId, null);
});

// ---------- 工具执行：写 ----------
test('st_persona_update 改名+描述写回，当前人设同步注入快照，noop 报错', async () => {
    const host = makeHost();
    const r = await exec('st_persona_update', host, { id: 'a.png', new_name: '阿甲改', description: '新描述' });
    assert.equal(r.ok, true);
    assert.equal(host.powerUser.personas['a.png'], '阿甲改');
    assert.equal(host.powerUser.persona_descriptions['a.png'].description, '新描述');
    assert.equal(host.powerUser.persona_description, '新描述'); // 当前人设快照同步
    assert.ok(host._saves >= 1);
    const noop = await exec('st_persona_update', host, { id: 'a.png', description: '新描述' });
    assert.equal(noop.ok, false);
    assert.equal(noop.error, 'PERSONA_UPDATE_NOOP');
});

test('st_persona_select 优先官方模块，失败降级写快照', async () => {
    const calls = [];
    const host = makeHost({ personasModule: { setUserAvatar: async (id, opts) => { calls.push({ id, opts }); } } });
    const r = await exec('st_persona_select', host, { id: 'b.png' });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'module');
    assert.equal(calls[0].id, 'b.png');
    assert.equal(calls[0].opts.toastPersonaNameChange, false);
    assert.equal(host.powerUser.persona_description, '乙的描述');

    const host2 = makeHost(); // 无模块注入，Node 下动态 import 失败 -> direct
    const r2 = await exec('st_persona_select', host2, { id: 'b.png' });
    assert.equal(r2.ok, true);
    assert.equal(r2.via, 'direct');
    assert.equal(host2.powerUser.persona_description, '乙的描述');
    assert.ok(/刷新|点选/.test(r2.note));
});

test('st_persona_set_default 设置与清除', async () => {
    const host = makeHost();
    const set = await exec('st_persona_set_default', host, { id: 'b.png' });
    assert.equal(set.ok, true);
    assert.equal(host.powerUser.default_persona, 'b.png');
    const clear = await exec('st_persona_set_default', host, { clear: true });
    assert.equal(clear.cleared, true);
    assert.equal(host.powerUser.default_persona, null);
});

test('st_persona_bind default/chat/character 缺省当前角色并触发互斥', async () => {
    const host = makeHost();
    const def = await exec('st_persona_bind', host, { id: 'b.png', bind_type: 'default' });
    assert.equal(def.kind, 'default');
    assert.equal(host.powerUser.default_persona, 'b.png');

    const chat = await exec('st_persona_bind', host, { id: 'a.png', bind_type: 'chat' });
    assert.equal(chat.kind, 'chat');
    assert.equal(host.chatMetadata.persona, 'a.png');
    assert.ok(host._metaSaves >= 1);

    // a.png 绑定当前角色 c1.png；b.png 原本持有 c1.png，互斥移除
    const conn = await exec('st_persona_bind', host, { id: 'a.png', bind_type: 'character' });
    assert.equal(conn.kind, 'connection');
    assert.equal(conn.added.id, 'c1.png');
    assert.equal(conn.removedFromOthers[0].personaId, 'b.png');
    assert.equal(host.powerUser.persona_descriptions['b.png'].connections.length, 0);
    assert.equal(host.powerUser.persona_descriptions['a.png'].connections[0].id, 'c1.png');

    const group = await exec('st_persona_bind', host, { id: 'a.png', bind_type: 'group' });
    assert.equal(group.connections.some((c) => c.type === 'group' && c.id === '1'), true);
});

test('st_persona_unbind default/chat/connection', async () => {
    const host = makeHost();
    await exec('st_persona_bind', host, { id: 'a.png', bind_type: 'chat' });
    const chat = await exec('st_persona_unbind', host, { id: 'a.png', bind_type: 'chat' });
    assert.equal(chat.unbound, true);
    assert.equal(host.chatMetadata.persona, undefined);
    const conn = await exec('st_persona_unbind', host, { id: 'b.png', bind_type: 'character', entity_id: 'c1.png' });
    assert.equal(conn.removed, true);
    assert.equal(host.powerUser.persona_descriptions['b.png'].connections.length, 0);
    const def = await exec('st_persona_unbind', host, { id: 'a.png', bind_type: 'default' });
    assert.equal(def.noop, false); // 初始 default=a.png，应清除
    assert.equal(host.powerUser.default_persona, null);
});

test('st_persona_delete 无 fetch 清本地元数据并清默认/聊天锁；HTTP 失败保留', async () => {
    const host = makeHost({ chatMetadata: { persona: 'a.png' } });
    const r = await exec('st_persona_delete', host, { id: 'a.png' });
    assert.equal(r.ok, true);
    assert.equal(r.clearedDefault, true);
    assert.equal(r.clearedChatLock, true);
    assert.equal(host.powerUser.personas['a.png'], undefined);
    assert.equal(host.powerUser.persona_descriptions['a.png'], undefined);
    assert.equal(host.powerUser.default_persona, null);
    assert.equal(host.chatMetadata.persona, undefined);

    // HTTP 删除失败：保留元数据
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 500 });
    const host2 = makeHost({ getRequestHeaders: () => ({}) });
    const fail = await exec('st_persona_delete', host2, { id: 'a.png' });
    globalThis.fetch = originalFetch;
    assert.equal(fail.ok, false);
    assert.equal(fail.error, 'PERSONA_AVATAR_DELETE_FAILED');
    assert.ok(host2.powerUser.personas['a.png']);
});
