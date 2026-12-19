// tests/st-host-v033-persona-write.test.js
// v0.33.0 Persona 深度写管理：全局开关 / 备份恢复 / 复制 / 头像上传 / 统计 / 锁状态。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizePersonaGlobalArgs, buildPersonaGlobalPlan,
    buildPersonaBackup, normalizePersonaRestoreBackup, buildPersonaRestorePlan,
    projectPersonaStats, projectPersonaLockStates, buildPersonaDuplicatePlan,
    parsePersonaAvatarInput, buildPersonaCreatePlan, buildPersonaAvatarSourceUrls,
} from '../src/dsh/st-persona-read.js';

// ---------- 宿主 mock ----------
function makePowerUser(over = {}) {
    return {
        personas: { 'a.png': '阿甲', 'b.png': '阿乙' },
        persona_descriptions: {
            'a.png': { description: '甲描述', title: '甲', position: 0, depth: 2, role: 0, lorebook: '', connections: [] },
            'b.png': { description: '乙描述', title: '乙', position: 2, depth: 2, role: 0, lorebook: '', connections: [{ type: 'character', id: 'c1.png' }] },
        },
        default_persona: 'a.png',
        persona_show_notifications: true,
        persona_allow_multi_connections: false,
        persona_auto_lock: false,
        ...over,
    };
}

function makeHost(overrides = {}) {
    const powerUser = overrides.powerUser || makePowerUser(overrides.powerUserOver);
    const chatMetadata = overrides.chatMetadata !== undefined ? overrides.chatMetadata : { persona: null };
    const host = {
        powerUserSettings: powerUser,
        powerUser,
        chatMetadata,
        characters: overrides.characters || [{ name: '角色一', avatar: 'c1.png' }, { name: '角色二', avatar: 'c2.png' }],
        groups: overrides.groups || [{ id: 1, name: '群一' }],
        this_chid: overrides.this_chid !== undefined ? overrides.this_chid : 0,
        selected_group: overrides.selected_group !== undefined ? overrides.selected_group : null,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
        saveMetadataDebounced() { this._metaSaves = (this._metaSaves || 0) + 1; },
        getRequestHeaders() { return { Authorization: 'Bearer t', 'Content-Type': 'application/json' }; },
        fetchPersonaAvatars: overrides.fetchPersonaAvatars || (async () => ['a.png', 'b.png']),
    };
    if (overrides.personasModule) host.personasModule = overrides.personasModule;
    if (overrides.userAvatar !== undefined) host.userAvatar = overrides.userAvatar;
    if (overrides.defaultUserAvatar) host.defaultUserAvatar = overrides.defaultUserAvatar;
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

// ---------- 全局 fetch mock（头像上传 / 头像下载） ----------
let originalFetch;
let uploadCalls;
beforeEach(() => {
    uploadCalls = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/api/avatars/upload')) {
            uploadCalls.push({ url: u, opts });
            return new Response(JSON.stringify({ path: 'uploaded.png' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/api/avatars/get')) {
            return new Response(JSON.stringify(['a.png', 'b.png']), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
    };
});
afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
});

// ================= 纯函数：全局开关 =================
test('normalizePersonaGlobalArgs 接受官方键/别名/布尔归一', () => {
    const r = normalizePersonaGlobalArgs({ persona_show_notifications: true, auto_lock: 'true', allow_multi_connections: 1 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.patch, {
        persona_show_notifications: true,
        persona_auto_lock: true,
        persona_allow_multi_connections: true,
    });
});

test('normalizePersonaGlobalArgs 非法值与空输入', () => {
    assert.equal(normalizePersonaGlobalArgs({ persona_auto_lock: 'maybe' }).ok, false);
    assert.equal(normalizePersonaGlobalArgs({ id: 'x' }).ok, false);
    assert.equal(normalizePersonaGlobalArgs({}).ok, false);
});

test('buildPersonaGlobalPlan 变更/noop', () => {
    const pu = makePowerUser();
    const p1 = buildPersonaGlobalPlan(pu, { persona_auto_lock: true });
    assert.equal(p1.noop, false);
    assert.equal(p1.changes[0].field, 'persona_auto_lock');
    const p2 = buildPersonaGlobalPlan(pu, { persona_show_notifications: true });
    assert.equal(p2.noop, true);
});

// ================= 纯函数：备份 / 恢复 =================
test('buildPersonaBackup 三键结构且深拷贝', () => {
    const pu = makePowerUser();
    const r = buildPersonaBackup(pu);
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.backup).sort(), ['default_persona', 'persona_descriptions', 'personas']);
    r.backup.personas['a.png'] = '被改';
    assert.equal(pu.personas['a.png'], '阿甲');
});

test('buildPersonaBackup 缺元数据报错', () => {
    assert.equal(buildPersonaBackup({ personas: {} }).ok, false);
});

test('normalizePersonaRestoreBackup 对象/JSON/非法', () => {
    assert.equal(normalizePersonaRestoreBackup({ personas: {}, persona_descriptions: {} }).ok, true);
    assert.equal(normalizePersonaRestoreBackup(JSON.stringify({ personas: {}, persona_descriptions: {} })).ok, true);
    assert.equal(normalizePersonaRestoreBackup('{bad').ok, false);
    assert.equal(normalizePersonaRestoreBackup({ personas: {} }).ok, false);
    assert.equal(normalizePersonaRestoreBackup('').ok, false);
});

test('buildPersonaRestorePlan 合并/跳过/依赖/default/缺头像', () => {
    const pu = makePowerUser();
    const backup = {
        personas: { 'a.png': '阿甲', 'c.png': '阿丙', 'd.png': '阿丁' },
        persona_descriptions: {
            'a.png': { description: '已存在跳过' },
            'c.png': { description: '丙描述', position: 0 },
            'ghost.png': { description: '无 persona 跳过' },
        },
        default_persona: 'c.png',
    };
    const plan = buildPersonaRestorePlan(pu, backup, { avatars: ['a.png', 'b.png'] });
    assert.equal(plan.ok, true);
    assert.deepEqual(Object.keys(plan.toAddPersonas).sort(), ['c.png', 'd.png']);
    assert.deepEqual(plan.skippedPersonas, ['a.png']);
    assert.deepEqual(Object.keys(plan.toAddDescriptions), ['c.png']);
    assert.deepEqual(plan.skippedDescriptions, ['a.png']);
    assert.equal(plan.setDefault, 'c.png');
    assert.deepEqual(plan.missingAvatars.sort(), ['c.png', 'd.png']);
    assert.ok(plan.warnings.some((w) => w.includes('ghost')));
    assert.equal(plan.counts.addPersonas, 2);
});

test('buildPersonaRestorePlan default 不存在则跳过', () => {
    const pu = makePowerUser();
    const plan = buildPersonaRestorePlan(pu, { personas: { 'c.png': '丙' }, persona_descriptions: {}, default_persona: 'nope.png' });
    assert.equal(plan.setDefault, null);
    assert.ok(plan.warnings.some((w) => w.includes('默认人设')));
});

// ================= 纯函数：统计 / 锁状态 =================
test('projectPersonaStats 汇总计数/字符/全局/位置', () => {
    const pu = makePowerUser();
    const r = projectPersonaStats(pu, ['a.png', 'b.png'], { currentId: 'a.png', chatPersona: null });
    assert.equal(r.ok, true);
    const s = r.stats;
    assert.equal(s.personaCount, 2);
    assert.equal(s.withDescription, 2);
    assert.equal(s.connectionCount, 1);
    assert.equal(s.defaultPersona, 'a.png');
    assert.equal(s.globalFlags.persona_show_notifications, true);
    assert.equal(s.positionCounts[0], 1);
    assert.equal(s.positionCounts[2], 1);
    assert.equal(s.avatarFileCount, 2);
});

test('projectPersonaLockStates default/chat/character/group', () => {
    const pu = makePowerUser();
    const cur = projectPersonaLockStates(pu, 'a.png', { chatPersona: 'a.png', currentCharacterAvatar: 'c1.png', currentGroupId: null });
    assert.equal(cur.default, true);
    assert.equal(cur.chat, true);
    assert.equal(cur.character, false);
    const b = projectPersonaLockStates(pu, 'b.png', { chatPersona: null, currentCharacterAvatar: 'c1.png', currentGroupId: null });
    assert.equal(b.character, true);
    assert.equal(b.connectionCount, 1);
    const g = projectPersonaLockStates(pu, 'b.png', { currentCharacterAvatar: null, currentGroupId: 1 });
    assert.equal(g.character, false);
});

// ================= 纯函数：复制 / 头像输入 / 创建计划 =================
test('buildPersonaDuplicatePlan 拷贝字段不拷 connections/改名/源缺失/重名', () => {
    const pu = makePowerUser();
    const p = buildPersonaDuplicatePlan(pu, { id: 'b.png' }, { new_name: '阿乙副本' }, 1700000000000);
    assert.equal(p.ok, true);
    assert.equal(p.sourceId, 'b.png');
    assert.equal(p.name, '阿乙副本');
    assert.equal(p.descriptor.description, '乙描述');
    assert.deepEqual(p.descriptor.connections, []);
    assert.equal(p.copyAvatar, true);
    assert.equal(buildPersonaDuplicatePlan(pu, { id: 'nope.png' }, {}).ok, false);
    const pu2 = makePowerUser();
    pu2.personas['c.png'] = '阿甲';
    assert.equal(buildPersonaDuplicatePlan(pu2, { name: '阿甲' }, {}).error, 'PERSONA_AMBIGUOUS');
});

test('buildPersonaDuplicatePlan id 冲突追加后缀', () => {
    const pu = makePowerUser();
    const now = 1700000000000;
    pu.personas[`persona-${now}.png`] = '占用';
    const p = buildPersonaDuplicatePlan(pu, { id: 'a.png' }, { new_name: '阿甲' }, now);
    assert.notEqual(p.newId, `persona-${now}.png`);
    assert.match(p.newId, /persona-\d+-2\.png$/);
});

test('parsePersonaAvatarInput dataURL/base64/url/非法', () => {
    const d = parsePersonaAvatarInput({ avatar_data: 'data:image/png;base64,AAAA' });
    assert.equal(d.ok, true);
    assert.equal(d.kind, 'dataurl');
    assert.equal(d.mime, 'image/png');
    const b = parsePersonaAvatarInput({ base64: 'AAAA' });
    assert.equal(b.ok, true);
    assert.equal(b.kind, 'base64');
    const u = parsePersonaAvatarInput({ avatar_url: 'https://x/a.png' });
    assert.equal(u.ok, true);
    assert.equal(u.kind, 'url');
    assert.equal(parsePersonaAvatarInput({ avatar_url: 'ftp://x' }).ok, false);
    assert.equal(parsePersonaAvatarInput({}).ok, false);
    assert.equal(parsePersonaAvatarInput({ avatar_data: 'not-a-dataurl' }).ok, false);
    assert.equal(parsePersonaAvatarInput({ avatar_data: 'data:text/plain;base64,AA' }).ok, false);
});

test('buildPersonaCreatePlan descriptor 含空 connections', () => {
    const p = buildPersonaCreatePlan({ name: '新' }, 1700000000000);
    assert.equal(p.ok, true);
    assert.deepEqual(p.descriptor.connections, []);
});

// ================= 工具层：注册 / risk =================
test('v0.33 七个工具注册且 risk 正确', () => {
    const registry = setup(makeHost());
    const expected = {
        st_persona_create: 'high',
        st_persona_duplicate: 'high',
        st_persona_set_avatar: 'high',
        st_persona_set_global: 'high',
        st_persona_backup: 'low',
        st_persona_restore: 'high',
        st_persona_stats: 'low',
    };
    for (const [name, risk] of Object.entries(expected)) {
        const tool = registry.get(name);
        assert.ok(tool, `缺少工具 ${name}`);
        assert.equal(tool.risk, risk);
    }
});

// ================= 工具层：create =================
test('st_persona_create 写元数据并上传头像', async () => {
    const host = makeHost();
    const r = await exec('st_persona_create', host, { name: '阿丙', description: '丙描述', avatar_data: 'data:image/png;base64,AAAA' });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal(host.powerUser.personas[r.id], '阿丙');
    assert.equal(host.powerUser.persona_descriptions[r.id].description, '丙描述');
    assert.equal(host._saves, 1);
    assert.equal(r.avatar.uploaded, true);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].opts.body.get('overwrite_name'), r.id);
});

test('st_persona_create 缺 name', async () => {
    const r = await exec('st_persona_create', makeHost(), { description: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PERSONA_NAME_REQUIRED');
});

test('st_persona_create select 走 module 通道', async () => {
    const host = makeHost({ personasModule: { setUserAvatar: async () => {} } });
    const r = await exec('st_persona_create', host, { name: '阿丁', select: true });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'module');
    assert.equal(r.selected, true);
});

test('st_persona_create select 无 module 降级 direct 写快照', async () => {
    const host = makeHost();
    const r = await exec('st_persona_create', host, { name: '阿戊', select: true, description: '戊' });
    assert.equal(r.via, 'direct');
    assert.equal(r.selected, true);
    assert.equal(host.powerUser.persona_description, '戊');
});

test('st_persona_create 头像上传失败不回滚元数据', async () => {
    globalThis.fetch = async () => new Response('err', { status: 500 });
    const host = makeHost();
    const r = await exec('st_persona_create', host, { name: '阿己', base64: 'AA' });
    assert.equal(r.ok, true);
    assert.equal(r.avatar.uploaded, false);
    assert.equal(r.avatar.error, 'PERSONA_AVATAR_UPLOAD_FAILED');
    assert.ok(host.powerUser.personas[r.id]);
});

// ================= 工具层：duplicate =================
test('st_persona_duplicate 拷贝并复制头像', async () => {
    const host = makeHost();
    const r = await exec('st_persona_duplicate', host, { id: 'b.png', new_name: '阿乙副本' });
    assert.equal(r.ok, true);
    assert.equal(r.duplicated, true);
    assert.equal(r.name, '阿乙副本');
    assert.equal(host.powerUser.persona_descriptions[r.newId].description, '乙描述');
    assert.deepEqual(host.powerUser.persona_descriptions[r.newId].connections, []);
    assert.equal(r.avatar.uploaded, true);
});

test('st_persona_duplicate 源不存在', async () => {
    const r = await exec('st_persona_duplicate', makeHost(), { id: 'nope.png' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PERSONA_NOT_FOUND');
});

test('st_persona_duplicate copy_avatar:false 不上传', async () => {
    const host = makeHost();
    const r = await exec('st_persona_duplicate', host, { id: 'a.png', copy_avatar: false });
    assert.equal(r.ok, true);
    assert.equal(r.avatar.attempted, false);
    assert.equal(uploadCalls.length, 0);
});

test('st_persona_duplicate copy_avatar 走官方 thumbnail 端点读取源头像', async () => {
    const host = makeHost();
    const downloadUrls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/api/avatars/upload')) {
            uploadCalls.push({ url: u, opts });
            return new Response(JSON.stringify({ path: 'uploaded.png' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/api/avatars/get')) {
            return new Response(JSON.stringify(['a.png', 'b.png']), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        downloadUrls.push(u);
        return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
    };
    let r;
    try {
        r = await exec('st_persona_duplicate', host, { id: 'b.png', new_name: '阿乙副本' });
    } finally {
        globalThis.fetch = originalFetch;
    }
    assert.equal(r.ok, true);
    assert.equal(r.avatar.uploaded, true);
    assert.ok(String(r.avatar.sourceUrl).includes('/thumbnail?type=persona&file=b.png'), `sourceUrl=${r.avatar.sourceUrl}`);
    assert.ok(downloadUrls.some((u) => u.includes('/thumbnail?type=persona&file=b.png')), `downloads=${downloadUrls.join(',')}`);
});

// ================= 工具层：set_avatar =================
test('st_persona_set_avatar multipart 覆盖且不带 Content-Type', async () => {
    const host = makeHost();
    const r = await exec('st_persona_set_avatar', host, { id: 'a.png', base64: 'AAAA' });
    assert.equal(r.ok, true);
    assert.equal(r.id, 'a.png');
    const call = uploadCalls[0];
    assert.equal(call.url, '/api/avatars/upload');
    assert.ok(call.opts.body instanceof FormData);
    assert.equal(call.opts.body.get('overwrite_name'), 'a.png');
    assert.ok(call.opts.body.get('avatar'));
    assert.equal(call.opts.headers['Content-Type'], undefined);
    assert.equal(call.opts.headers.Authorization, 'Bearer t');
});

test('st_persona_set_avatar 缺定位/缺输入', async () => {
    assert.equal((await exec('st_persona_set_avatar', makeHost(), { base64: 'AA' })).error, 'PERSONA_LOCATOR_REQUIRED');
    assert.equal((await exec('st_persona_set_avatar', makeHost(), { id: 'a.png' })).error, 'PERSONA_AVATAR_REQUIRED');
});

// ================= 工具层：set_global =================
test('st_persona_set_global 写别名并返回变更', async () => {
    const host = makeHost();
    const r = await exec('st_persona_set_global', host, { auto_lock: true, show_notifications: false });
    assert.equal(r.ok, true);
    assert.equal(host.powerUser.persona_auto_lock, true);
    assert.equal(host.powerUser.persona_show_notifications, false);
    assert.equal(r.globalFlags.persona_auto_lock, true);
    assert.equal(host._saves, 1);
});

test('st_persona_set_global noop', async () => {
    const host = makeHost();
    const r = await exec('st_persona_set_global', host, { persona_show_notifications: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PERSONA_GLOBAL_NOOP');
});

test('st_persona_set_global 非法值', async () => {
    const r = await exec('st_persona_set_global', makeHost(), { persona_auto_lock: 'maybe' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PERSONA_GLOBAL_VALUE_INVALID');
});

// ================= 工具层：backup / restore / stats / read locks =================
test('st_persona_backup 只读返回三键', async () => {
    const host = makeHost();
    const r = await exec('st_persona_backup', host, {});
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.backup).sort(), ['default_persona', 'persona_descriptions', 'personas']);
    assert.equal(host._saves || 0, 0);
});

test('st_persona_restore 合并写入并跳过已存在', async () => {
    const host = makeHost();
    const backup = {
        personas: { 'a.png': '阿甲', 'c.png': '阿丙' },
        persona_descriptions: { 'c.png': { description: '丙' } },
        default_persona: 'c.png',
    };
    const r = await exec('st_persona_restore', host, { backup, upload_missing_avatars: false });
    assert.equal(r.ok, true);
    assert.equal(host.powerUser.personas['c.png'], '阿丙');
    assert.equal(host.powerUser.persona_descriptions['c.png'].description, '丙');
    assert.equal(host.powerUser.default_persona, 'c.png');
    assert.deepEqual(r.skippedPersonas, ['a.png']);
    assert.equal(host._saves, 1);
});

test('st_persona_restore 非法备份', async () => {
    const r = await exec('st_persona_restore', makeHost(), { backup: { personas: {} } });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PERSONA_BACKUP_INVALID');
});

test('st_persona_restore 默认上传缺头像', async () => {
    const host = makeHost(); // avatars=['a.png','b.png']
    const backup = { personas: { 'c.png': '阿丙' }, persona_descriptions: {} };
    const r = await exec('st_persona_restore', host, { backup });
    assert.equal(r.ok, true);
    assert.equal(r.counts.addPersonas, 1);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].opts.body.get('overwrite_name'), 'c.png');
});

test('st_persona_delete 头像 404 视为已删除并幂等清元数据', async () => {
    const host = makeHost({ getRequestHeaders: () => ({}) });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    const r = await exec('st_persona_delete', host, { id: 'a.png' });
    globalThis.fetch = originalFetch;
    assert.equal(r.ok, true);
    assert.equal(r.deleted, true);
    assert.equal(r.avatarMissing, true);
    assert.equal(host.powerUser.personas['a.png'], undefined);
    assert.equal(host.powerUser.persona_descriptions['a.png'], undefined);
});

test('st_persona_restore 缺头像优先 /img/user-default.png（ST1.19）', async () => {
    const host = makeHost();
    const downloadUrls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/api/avatars/upload')) {
            return new Response(JSON.stringify({ path: 'uploaded.png' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/api/avatars/get')) {
            return new Response(JSON.stringify(['a.png', 'b.png']), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        downloadUrls.push(u);
        return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
    };
    const backup = { personas: { 'c.png': '阿丙' }, persona_descriptions: {} };
    const r = await exec('st_persona_restore', host, { backup });
    globalThis.fetch = originalFetch;
    assert.equal(r.ok, true);
    assert.ok(downloadUrls.includes('/img/user-default.png'), `应使用 ST1.19 默认头像，实际下载: ${downloadUrls.join(',')}`);
});

test('st_persona_stats 只读汇总', async () => {
    const host = makeHost();
    const r = await exec('st_persona_stats', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.stats.personaCount, 2);
    assert.equal(r.stats.globalFlags.persona_show_notifications, true);
});

test('st_persona_read 附带 locks 状态', async () => {
    const host = makeHost();
    const r = await exec('st_persona_read', host, { id: 'b.png' });
    assert.equal(r.ok, true);
    assert.equal(r.persona.locks.character, true);
});

test('buildPersonaAvatarSourceUrls 宿主优先 + ST thumbnail 兜底 + 过滤内部标识', () => {
    assert.deepEqual(buildPersonaAvatarSourceUrls('b.png'), ['/thumbnail?type=persona&file=b.png']);
    assert.deepEqual(buildPersonaAvatarSourceUrls('b.png', 'https://cdn.example.com/b.png'),
        ['https://cdn.example.com/b.png', '/thumbnail?type=persona&file=b.png']);
    assert.deepEqual(buildPersonaAvatarSourceUrls('b.png', '/user/avatars/b.png'),
        ['/user/avatars/b.png', '/thumbnail?type=persona&file=b.png']);
    // ST 内部相对标识 User Avatars/ 非 HTTP/同源路径，被过滤并回退 thumbnail
    assert.deepEqual(buildPersonaAvatarSourceUrls('b.png', 'User Avatars/b.png'),
        ['/thumbnail?type=persona&file=b.png']);
    // 与 thumbnail 相同的宿主值去重
    assert.deepEqual(buildPersonaAvatarSourceUrls('b.png', '/thumbnail?type=persona&file=b.png'),
        ['/thumbnail?type=persona&file=b.png']);
});
