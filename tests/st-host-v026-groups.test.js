// tests/st-host-v026-groups.test.js
// v0.26.0 群聊配置：纯函数归一/合并/投影/locate + st_group_config_read/create/update/delete 执行器（mock 注入源与 fetch）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeGroupId, normalizeGroupName, normalizeGroupMembers,
    normalizeActivationStrategy, normalizeGenerationMode, normalizeAutoModeDelay,
    normalizeAvatarUrl, normalizeJoinTemplate, buildGroupCreate, mergeGroupUpdate,
    projectGroupSummary, projectGroupFull, locateGroup,
} from '../src/dsh/st-group-read.js';

const CHARACTERS = [
    { name: '爱丽丝', avatar: 'alice.png' },
    { name: '鲍勃', avatar: 'bob.png' },
];

const sampleGroup = {
    id: '1001',
    name: '测试群',
    members: ['a.png', 'b.png'],
    avatar_url: '',
    allow_self_responses: false,
    activation_strategy: 0,
    generation_mode: 0,
    disabled_members: [],
    fav: true,
    chat_id: 'c1',
    chats: ['c1'],
    auto_mode_delay: 5,
    generation_mode_join_prefix: '',
    generation_mode_join_suffix: '',
    date_added: 123,
    create_date: '2026-01-01T00:00:00.000Z',
    date_last_chat: 0,
    chat_size: 999,
};

function makeGroupHost({ groups = [], useFetch = false } = {}) {
    const store = new Map(groups.map((g) => [String(g.id), JSON.parse(JSON.stringify(g))]));
    const calls = { create: [], edit: [], delete: [], all: 0 };
    const host = {
        getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }),
        characters: CHARACTERS,
        _store: store,
        _calls: calls,
    };
    if (!useFetch) {
        host.groups = async () => Array.from(store.values());
        host.groupCreate = async (body) => {
            const id = String(Date.now()) + Math.floor(Math.random() * 1000);
            const meta = { id, ...body, chat_id: body.chat_id ?? id, chats: body.chats ?? [id] };
            calls.create.push(meta);
            store.set(id, JSON.parse(JSON.stringify(meta)));
            return meta;
        };
        host.groupEdit = async (body) => { calls.edit.push(body); store.set(String(body.id), JSON.parse(JSON.stringify(body))); return { ok: true }; };
        host.groupDelete = async (id) => { calls.delete.push(id); store.delete(String(id)); return { ok: true }; };
    }
    if (useFetch) {
    host.fetch = async (url, init) => {
        if (url === '/api/groups/all') {
            calls.all += 1;
            const arr = Array.from(store.values());
            return { ok: true, status: 200, json: async () => arr, text: async () => JSON.stringify(arr) };
        }
        if (url === '/api/groups/create') {
            const body = JSON.parse(init.body);
            const id = String(Date.now()) + Math.floor(Math.random() * 1000);
            const meta = {
                id, name: body.name ?? 'New Group', members: body.members ?? [], avatar_url: body.avatar_url ?? '',
                allow_self_responses: !!body.allow_self_responses, activation_strategy: body.activation_strategy ?? 0,
                generation_mode: body.generation_mode ?? 0, disabled_members: body.disabled_members ?? [], fav: !!body.fav,
                chat_id: body.chat_id ?? id, chats: body.chats ?? [id], auto_mode_delay: body.auto_mode_delay ?? 5,
                generation_mode_join_prefix: body.generation_mode_join_prefix ?? '', generation_mode_join_suffix: body.generation_mode_join_suffix ?? '',
            };
            calls.create.push(meta);
            store.set(id, JSON.parse(JSON.stringify(meta)));
            return { ok: true, status: 200, json: async () => meta, text: async () => JSON.stringify(meta) };
        }
        if (url === '/api/groups/edit') {
            const body = JSON.parse(init.body);
            calls.edit.push(body);
            store.set(String(body.id), JSON.parse(JSON.stringify(body)));
            const ok = { ok: true };
            return { ok: true, status: 200, json: async () => ok, text: async () => JSON.stringify(ok) };
        }
        if (url === '/api/groups/delete') {
            const body = JSON.parse(init.body);
            calls.delete.push(body.id);
            store.delete(String(body.id));
            const ok = { ok: true };
            return { ok: true, status: 200, json: async () => ok, text: async () => JSON.stringify(ok) };
        }
        return { ok: false, status: 404, text: async () => 'nf' };
    };
    }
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

// ---------- 纯函数 ----------

test('groupId 校验：数字串/合法/空/非法字符/超长', () => {
    assert.equal(normalizeGroupId(1001).id, '1001');
    assert.equal(normalizeGroupId('g_1-2').ok, true);
    assert.equal(normalizeGroupId('').ok, false);
    assert.equal(normalizeGroupId('a/b').ok, false);
    assert.equal(normalizeGroupId('a'.repeat(65)).ok, false);
});

test('groupName 校验：中文/空(可选)/超长/控制字符', () => {
    assert.equal(normalizeGroupName('我的 群').name, '我的 群');
    assert.equal(normalizeGroupName('', { required: false }).name, '');
    assert.equal(normalizeGroupName('').ok, false);
    assert.equal(normalizeGroupName('a'.repeat(101)).ok, false);
    assert.equal(normalizeGroupName('a\nb').ok, false);
});

test('members 归一：去重/对象/角色名解析/未解析保留/限长/非数组', () => {
    const r = normalizeGroupMembers(['爱丽丝', 'alice.png', '鲍勃', 'carol.png', '爱丽丝'], { characters: CHARACTERS });
    assert.deepEqual(r.members, ['alice.png', 'bob.png', 'carol.png']);
    assert.equal(r.resolvedCount, 2);
    const obj = normalizeGroupMembers([{ name: '爱丽丝' }, { avatar: 'x.png' }], { characters: CHARACTERS });
    assert.deepEqual(obj.members, ['alice.png', 'x.png']);
    const unresolved = normalizeGroupMembers(['无名角色'], { characters: CHARACTERS });
    assert.deepEqual(unresolved.unresolved, ['无名角色']);
    assert.equal(normalizeGroupMembers('not-array').ok, false);
    assert.equal(normalizeGroupMembers(Array.from({ length: 201 }, (_, i) => `m${i}.png`)).ok, false);
});

test('枚举归一：activation/generation 数字与名称', () => {
    assert.equal(normalizeActivationStrategy('LIST').value, 1);
    assert.equal(normalizeActivationStrategy('3').value, 3);
    assert.equal(normalizeActivationStrategy(2).value, 2);
    assert.equal(normalizeActivationStrategy(9).ok, false);
    assert.equal(normalizeActivationStrategy('nope').ok, false);
    assert.equal(normalizeGenerationMode('APPEND_DISABLED').value, 2);
    assert.equal(normalizeGenerationMode('0').value, 0);
    assert.equal(normalizeGenerationMode(5).ok, false);
});

test('autoModeDelay：默认/取整/范围', () => {
    assert.equal(normalizeAutoModeDelay(undefined).value, 5);
    assert.equal(normalizeAutoModeDelay(12.4).value, 12);
    assert.equal(normalizeAutoModeDelay(0).ok, false);
    assert.equal(normalizeAutoModeDelay(4000).ok, false);
    assert.equal(normalizeAutoModeDelay('abc').ok, false);
});

test('avatarUrl/joinTemplate 校验', () => {
    assert.equal(normalizeAvatarUrl('/img/g.png').value, '/img/g.png');
    assert.equal(normalizeAvatarUrl('a\x00b').ok, false);
    assert.equal(normalizeJoinTemplate('前缀\n换行', 'p').ok, true);
    assert.equal(normalizeJoinTemplate('a'.repeat(2001), 'p').ok, false);
});

test('buildGroupCreate：服务端白名单默认值 + 成员解析', () => {
    const r = buildGroupCreate({
        name: '新群', members: ['爱丽丝', 'carol.png'], activation_strategy: 'LIST',
        generation_mode: 'APPEND', fav: true, auto_mode_delay: 12,
    }, { characters: CHARACTERS });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(Object.keys(r.group).sort(), [
        'name', 'members', 'avatar_url', 'allow_self_responses', 'activation_strategy',
        'generation_mode', 'disabled_members', 'fav', 'auto_mode_delay',
        'generation_mode_join_prefix', 'generation_mode_join_suffix',
    ].sort());
    assert.equal(r.group.name, '新群');
    assert.deepEqual(r.group.members, ['alice.png', 'carol.png']);
    assert.equal(r.group.activation_strategy, 1);
    assert.equal(r.group.generation_mode, 1);
    assert.equal(r.group.auto_mode_delay, 12);
    assert.equal(r.group.allow_self_responses, false);
    assert.equal(r.group.avatar_url, '');
    assert.equal('id' in r.group, false); // id 由服务端生成
    assert.equal('chats' in r.group, false);
});

test('buildGroupCreate：非法枚举拦截', () => {
    assert.equal(buildGroupCreate({ name: 'x', activation_strategy: 9 }).ok, false);
    assert.equal(buildGroupCreate({ name: 'x', members: 'bad' }).ok, false);
});

test('mergeGroupUpdate：保留 chats/chat_id/未知键，剔除派生 stat，标量部分覆盖', () => {
    const r = mergeGroupUpdate(sampleGroup, { activation_strategy: 'MANUAL', fav: false }, { characters: CHARACTERS });
    assert.equal(r.ok, true);
    assert.equal(r.group.activation_strategy, 2);
    assert.equal(r.group.fav, false);
    assert.equal(r.group.generation_mode, 0); // 未提供保留
    assert.deepEqual(r.group.chats, ['c1']); // 关键：整覆盖不丢群聊关联
    assert.equal(r.group.chat_id, 'c1');
    assert.equal(r.group.chat_size, undefined); // 派生键剔除
    assert.equal(r.group.date_added, undefined);
    assert.equal(r.group.create_date, undefined);
    assert.equal(r.group.date_last_chat, undefined);
    assert.equal(r.group.id, '1001');
    assert.ok(r.changes.fields.includes('activation_strategy'));
    assert.ok(r.changes.fields.includes('fav'));
});

test('mergeGroupUpdate：chats/chat_id 被忽略并记录', () => {
    const r = mergeGroupUpdate(sampleGroup, { chats: ['evil'], chat_id: 'evil' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.group.chats, ['c1']);
    assert.equal(r.group.chat_id, 'c1');
    assert.deepEqual(r.changes.ignored, ['chats', 'chat_id']);
});

test('mergeGroupUpdate：members replace/add/remove 与 disabled add', () => {
    const rep = mergeGroupUpdate(sampleGroup, { members: ['爱丽丝', 'c.png'] }, { characters: CHARACTERS, memberOp: 'replace' });
    assert.deepEqual(rep.group.members, ['alice.png', 'c.png']);
    assert.equal(rep.changes.membersAdded, 2);

    const add = mergeGroupUpdate(sampleGroup, { members: ['bob.png', 'new.png'] }, { characters: CHARACTERS, memberOp: 'add' });
    assert.deepEqual(add.group.members, ['a.png', 'b.png', 'bob.png', 'new.png']);
    assert.equal(add.changes.membersAdded, 2);

    const rem = mergeGroupUpdate(sampleGroup, { members: ['a.png'] }, { memberOp: 'remove' });
    assert.deepEqual(rem.group.members, ['b.png']);
    assert.equal(rem.changes.membersRemoved, 1);

    const dis = mergeGroupUpdate(sampleGroup, { disabled_members: ['b.png'] }, { disabledOp: 'add' });
    assert.deepEqual(dis.group.disabled_members, ['b.png']);
    assert.equal(dis.changes.disabledAdded, 1);
});

test('mergeGroupUpdate：无变化 noop', () => {
    const r = mergeGroupUpdate(sampleGroup, { activation_strategy: 0, fav: true }, { characters: CHARACTERS });
    assert.equal(r.ok, true);
    assert.equal(r.noop, true);
    assert.deepEqual(r.changes.fields, []);
});

test('mergeGroupUpdate：非法枚举/缺 existing 拦截', () => {
    assert.equal(mergeGroupUpdate(sampleGroup, { activation_strategy: 9 }).ok, false);
    assert.equal(mergeGroupUpdate(null, { name: 'x' }).ok, false);
});

test('投影：summary 标签与 full 成员名解析', () => {
    const s = projectGroupSummary(sampleGroup);
    assert.equal(s.id, '1001');
    assert.equal(s.memberCount, 2);
    assert.equal(s.activationLabel, '自然顺序');
    assert.equal(s.generationLabel, '轮流交换（SWAP）');
    assert.equal(s.chatCount, 1);
    const f = projectGroupFull(sampleGroup, { characters: CHARACTERS });
    assert.equal(f.memberNames[0].name, 'a.png'); // 未在角色表，保留 avatar
    const withKnown = projectGroupFull({ ...sampleGroup, members: ['爱丽丝'] }, { characters: CHARACTERS });
    assert.equal(withKnown.memberNames[0].name, '爱丽丝');
});

test('locateGroup：id 优先/name 唯一/重名 ambiguous/未找到', () => {
    const groups = [sampleGroup, { id: '1002', name: '测试群' }];
    assert.equal(locateGroup(groups, '1001').status, 'found');
    assert.equal(locateGroup(groups, '测试群').status, 'ambiguous');
    assert.equal(locateGroup([sampleGroup], '测试群').status, 'found');
    assert.equal(locateGroup([sampleGroup], 'nope').status, 'not_found');
});

// ---------- 执行器 ----------

test('read：注入源列表摘要', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] });
    const r = await exec('st_group_config_read', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.source, 'injected');
    assert.equal(r.count, 1);
    assert.equal(r.groups[0].name, '测试群');
});

test('read：单条全文', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] });
    const r = await exec('st_group_config_read', host, { id: '1001' });
    assert.equal(r.ok, true);
    assert.equal(r.chat_id, 'c1');
    assert.equal(r.activationLabel, '自然顺序');
});

test('read：name 定位与不存在', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] });
    const ok = await exec('st_group_config_read', host, { name: '测试群' });
    assert.equal(ok.ok, true);
    const nf = await exec('st_group_config_read', host, { name: '幽灵群' });
    assert.equal(nf.error, 'GROUP_NOT_FOUND');
});

test('read：无数据源 ST_GROUP_UNAVAILABLE', async () => {
    const r = await exec('st_group_config_read', {}, {});
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_GROUP_UNAVAILABLE');
});

test('create：成功写 payload 并读回', async () => {
    const host = makeGroupHost();
    const r = await exec('st_group_config_create', host, {
        name: '__cdp_v026_g', members: ['爱丽丝', 'carol.png'], activation_strategy: 'LIST', fav: true,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.created, true);
    assert.ok(r.id);
    assert.equal(r.memberCount, 2);
    assert.equal(host._calls.create.length, 1);
    const payload = host._calls.create[0];
    assert.equal(payload.name, '__cdp_v026_g');
    assert.deepEqual(payload.members, ['alice.png', 'carol.png']);
    assert.equal(payload.activation_strategy, 1);
    assert.equal(payload.fav, true);
    assert.ok(r.readback);
});

test('create：非法枚举拦截且不写', async () => {
    const host = makeGroupHost();
    const r = await exec('st_group_config_create', host, { name: 'x', generation_mode: 9 });
    assert.equal(r.ok, false);
    assert.equal(host._calls.create.length, 0);
});

test('update：merge 后 edit body 保留 chats/chat_id，标量更新', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] });
    const r = await exec('st_group_config_update', host, { id: '1001', activation_strategy: 'POOLED', auto_mode_delay: 20 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.changes.fields.includes('activation_strategy'), true);
    assert.equal(host._calls.edit.length, 1);
    const body = host._calls.edit[0];
    assert.deepEqual(body.chats, ['c1']);
    assert.equal(body.chat_id, 'c1');
    assert.equal(body.fav, true); // 未覆盖保留
    assert.equal(body.activation_strategy, 3);
    assert.equal(body.auto_mode_delay, 20);
    assert.equal(body.chat_size, undefined); // 派生键不写回
});

test('update：members add 与 noop', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] });
    const add = await exec('st_group_config_update', host, { id: '1001', members: ['new.png'], memberOp: 'add' });
    assert.equal(add.ok, true);
    assert.deepEqual(host._calls.edit[0].members, ['a.png', 'b.png', 'new.png']);
    const noop = await exec('st_group_config_update', host, { id: '1001', activation_strategy: 0 });
    assert.equal(noop.error, 'GROUP_UPDATE_NOOP');
});

test('update：不存在拦截；createIfMissing 新建', async () => {
    const host = makeGroupHost();
    const nf = await exec('st_group_config_update', host, { id: '9999', fav: true });
    assert.equal(nf.error, 'GROUP_NOT_FOUND');
    const created = await exec('st_group_config_update', host, { id: '9999', name: '新群', members: ['x.png'], createIfMissing: true });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(host._calls.create.length, 1);
});

test('delete：成功；不存在拦截；allowMissing 幂等', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] });
    const ok = await exec('st_group_config_delete', host, { id: '1001' });
    assert.equal(ok.ok, true);
    assert.equal(ok.deleted, true);
    assert.equal(ok.chatCount, 1);
    assert.equal(host._calls.delete[0], '1001');
    const missing = await exec('st_group_config_delete', host, { id: '1001' });
    assert.equal(missing.error, 'GROUP_NOT_FOUND');
    const idem = await exec('st_group_config_delete', host, { id: '1001', allowMissing: true });
    assert.equal(idem.ok, true);
    assert.equal(idem.missing, true);
});

test('fetch 通道（无注入源）：read 走 /all，create/edit/delete 走端点', async () => {
    const host = makeGroupHost({ useFetch: true, groups: [sampleGroup] });
    const read = await exec('st_group_config_read', host, {});
    assert.equal(read.ok, true);
    assert.equal(read.source, 'groups-all');
    assert.equal(host._calls.all, 1);
    const create = await exec('st_group_config_create', host, { name: 'ViaFetch', members: ['m.png'] });
    assert.equal(create.ok, true, JSON.stringify(create));
    assert.equal(host._calls.create.length, 1);
    const edit = await exec('st_group_config_update', host, { id: create.id, fav: true });
    assert.equal(edit.ok, true);
    assert.equal(host._calls.edit.length, 1);
    const del = await exec('st_group_config_delete', host, { id: create.id });
    assert.equal(del.ok, true);
    assert.equal(host._calls.delete[0], create.id);
});

test('read：实时 /all 优先于 host.groups 旧内存（v0.25 QR 旧内存短路回归）', async () => {
    const host = makeGroupHost({ useFetch: true, groups: [sampleGroup] });
    // 模拟真机 getContext().groups 为页面加载快照：HTTP 直写盘后它不含新群，且空数组也会短路
    host.groups = [{ id: 'stale-old', name: '旧内存群' }];
    const r = await exec('st_group_config_read', host, {});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'groups-all');
    assert.ok(r.groups.some((g) => g.id === '1001' && g.name === '测试群'));
    assert.ok(!r.groups.some((g) => g.id === 'stale-old'));
});

test('read：fetch 不可用时降级 host.groups 注入源', async () => {
    const host = makeGroupHost({ groups: [sampleGroup] }); // useFetch=false：无 host.fetch
    const r = await exec('st_group_config_read', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.source, 'injected');
    assert.equal(r.count, 1);
});
