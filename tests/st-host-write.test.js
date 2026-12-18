// tests/st-host-write.test.js
// v0.15.0 酒馆宿主「深度结构化写」：纯函数校验/投影 + 新增 st_* 工具注册/高危适配/闭环。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeCharacterWriteArgs, buildCharUpdateCommand,
    normalizeWorldEntryWriteArgs, normalizeWorldEntryField, projectWorldEntryList,
    normalizeMessageEditArgs, normalizeChatRenameArgs, normalizeApiSourceSwitchArgs,
    CHARACTER_WRITE_FIELDS, WORLD_ENTRY_FIELDS,
} from '../src/dsh/st-host-read.js';

/* ---------------- 纯函数：角色卡写 ---------------- */

test('normalizeCharacterWriteArgs 白名单字段、布尔/数字/标签规范化', () => {
    const r = normalizeCharacterWriteArgs({
        description: '  新描述  ', favorite: true, talkativeness: '0.8',
        tags: ['A', ' B ', ''], unknown: 'x',
    });
    assert.equal(r.ok, true);
    assert.equal(r.fields.description, '新描述');
    assert.equal(r.fields.favorite, 'true');
    assert.equal(r.fields.talkativeness, '0.8');
    assert.equal(r.fields.tags, 'A,B'); // 数组标签规范化为逗号分隔字符串（/char-update 内部再 split）
    assert.equal('unknown' in r.fields, false);
    assert.equal(r.char, undefined);
});

test('normalizeCharacterWriteArgs 接受 char 定位与数组标签，空字段报错', () => {
    const r = normalizeCharacterWriteArgs({ char: 'Alice', name: '爱丽丝' });
    assert.equal(r.ok, true);
    assert.equal(r.char, 'Alice');
    assert.equal(r.fields.name, '爱丽丝');
    const empty = normalizeCharacterWriteArgs({});
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'INVALID_ARGS');
    const badFav = normalizeCharacterWriteArgs({ favorite: 'yes' });
    assert.equal(badFav.ok, false);
    const badTalk = normalizeCharacterWriteArgs({ talkativeness: 2 });
    assert.equal(badTalk.ok, false);
});

test('buildCharUpdateCommand 拼官方 /char-update 并转义引号', () => {
    const cmd = buildCharUpdateCommand({
        char: 'A"li', fields: { description: 'he said "hi"', favorite: 'true' },
    });
    assert.match(cmd, /^\/char-update /);
    assert.match(cmd, /char="A\\"li"/);
    assert.match(cmd, /description="he said \\"hi\\""/);
    assert.match(cmd, /favorite="true"/);
});

/* ---------------- 纯函数：世界书条目 ---------------- */

test('normalizeWorldEntryField 数组/布尔/数字/字符串类型转换与白名单', () => {
    assert.deepEqual(normalizeWorldEntryField('key', ['a', 'b']).value, ['a', 'b']);
    assert.deepEqual(normalizeWorldEntryField('key', 'a, b ,c').value, ['a', 'b', 'c']);
    assert.equal(normalizeWorldEntryField('constant', 'true').value, true);
    assert.equal(normalizeWorldEntryField('disable', 0).value, false);
    assert.equal(normalizeWorldEntryField('order', '12').value, 12);
    assert.equal(normalizeWorldEntryField('content', 'x').value, 'x');
    const bad = normalizeWorldEntryField('evilField', 'x');
    assert.equal(bad.ok, false);
    const badBool = normalizeWorldEntryField('constant', 'maybe');
    assert.equal(badBool.ok, false);
});

test('normalizeWorldEntryWriteArgs create/update/delete 分支与必填校验', () => {
    const create = normalizeWorldEntryWriteArgs({ book: '书A', action: 'create', key: '剑', content: '正文' });
    assert.equal(create.ok, true);
    assert.equal(create.action, 'create');
    assert.equal(create.uid, null);

    const upd = normalizeWorldEntryWriteArgs({ book: '书A', action: 'update', uid: '7', field: 'disable', value: true });
    assert.equal(upd.ok, true);
    assert.equal(upd.uid, '7');
    assert.equal(upd.value, true);

    const del = normalizeWorldEntryWriteArgs({ book: '书A', action: 'delete', uid: '7' });
    assert.equal(del.ok, true);
    assert.equal(del.action, 'delete');

    assert.equal(normalizeWorldEntryWriteArgs({ action: 'create', key: 'k' }).ok, false); // 缺 book
    assert.equal(normalizeWorldEntryWriteArgs({ book: '书A', action: 'update', uid: '1' }).ok, false); // 缺 value
    assert.equal(normalizeWorldEntryWriteArgs({ book: '书A', action: 'delete' }).ok, false); // 缺 uid
    assert.equal(normalizeWorldEntryWriteArgs({ book: '书A', action: 'explode' }).ok, false);
    // create 既无 key 也无 content
    assert.equal(normalizeWorldEntryWriteArgs({ book: '书A', action: 'create' }).ok, false);
});

test('projectWorldEntryList 投影 uid/key/预览/禁用态', () => {
    const data = { entries: {
        1: { uid: 1, key: ['剑', '武器'], comment: '备注', content: 'x'.repeat(250), disable: true, constant: false, order: 5 },
        2: { uid: 2, key: '盾', content: '短', constant: true },
    } };
    const r = projectWorldEntryList(data, { limit: 10 });
    assert.equal(r.count, 2);
    assert.equal(r.entries[0].uid, 1);
    assert.equal(r.entries[0].key, '剑, 武器');
    assert.equal(r.entries[0].disabled, true);
    assert.equal(r.entries[1].constant, true);
    assert.equal(projectWorldEntryList(null).count, 0);
});

/* ---------------- 纯函数：消息编辑 / 重命名 / API 源 ---------------- */

test('normalizeMessageEditArgs 校验 id/text/swipe', () => {
    const ok = normalizeMessageEditArgs({ id: '3', text: ' 新正文 ', swipe: '2' });
    assert.equal(ok.ok, true);
    assert.equal(ok.id, 3);
    assert.equal(ok.text, '新正文');
    assert.equal(ok.swipe, 2);
    assert.equal(normalizeMessageEditArgs({ id: -1, text: 'x' }).ok, false);
    assert.equal(normalizeMessageEditArgs({ id: 1, text: '  ' }).ok, false);
    assert.equal(normalizeMessageEditArgs({ id: 1, text: 'x', swipe: -1 }).ok, false);
});

test('normalizeChatRenameArgs 缺省 oldName、newName 必填', () => {
    const r = normalizeChatRenameArgs({ newName: '新聊天' });
    assert.equal(r.ok, true);
    assert.equal(r.oldName, null);
    assert.equal(r.newName, '新聊天');
    assert.equal(normalizeChatRenameArgs({}).ok, false);
});

test('normalizeApiSourceSwitchArgs 枚举校验 CONNECT_API_MAP', () => {
    const ok = normalizeApiSourceSwitchArgs({ source: 'OpenAI' }, ['openai', 'claude']);
    assert.equal(ok.ok, true);
    assert.equal(ok.source, 'openai');
    assert.equal(normalizeApiSourceSwitchArgs({ source: 'nope' }, ['openai']).ok, false);
    // 宿主未提供源清单时不做枚举拦截（执行器仍可尝试）
    assert.equal(normalizeApiSourceSwitchArgs({ source: 'custom' }, []).ok, true);
    assert.equal(normalizeApiSourceSwitchArgs({}).ok, false);
});

/* ---------------- 工具注册与宿主适配 ---------------- */

function makeWriteHost(overrides = {}) {
    const calls = {
        slash: [], updateBlock: [], saveChat: [], rename: [], loadWI: [], saveWI: [],
        reloadEditor: [], http: [],
    };
    const host = {
        characters: [{ name: '艾拉', avatar: 'ella.png' }],
        characterId: 0,
        getCharacters: async () => {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' }),
        fetch: async (url, opts) => {
            calls.http.push({ url, opts });
            return { ok: true, status: 200, text: async () => '' };
        },
        chat: [
            { is_user: true, name: '我', mes: '旧消息' },
            { is_user: false, name: '艾拉', mes: '旧回复', swipes: ['旧回复', '滑动档2'] },
        ],
        chatId: 'old-chat.json',
        CONNECT_API_MAP: { openai: { selected: 'openai' }, claude: { selected: 'openai' } },
        getWorldInfoNames: () => ['书A'],
        executeSlashCommandsWithOptions: async (cmd) => { calls.slash.push(cmd); return 'ok'; },
        updateMessageBlock: (id, msg, opts) => { calls.updateBlock.push({ id, mes: msg.mes, rerender: opts.rerenderMessage }); },
        saveChat: async () => { calls.saveChat.push(1); },
        renameChat: async (oldName, newName) => { calls.rename.push({ oldName, newName }); return newName; },
        loadWorldInfo: async (name) => {
            calls.loadWI.push(name);
            return { entries: {
                7: { uid: 7, key: ['剑'], content: '旧内容', disable: false },
            } };
        },
        saveWorldInfo: async (name, data, immediately) => { calls.saveWI.push({ name, immediately, uid: data.entries[7] ? 7 : null, has7: !!data.entries[7] }); },
        reloadWorldInfoEditor: (name) => { calls.reloadEditor.push(name); },
        ...overrides,
    };
    host._calls = calls;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    const unregister = registerStHostTools({ tools: registry }, { getHost: () => host });
    return { registry, unregister };
}

test('st_world_entry_list 只读：真实 loadWorldInfo 并投影', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);
    const r = await registry.get('st_world_entry_list').execute({ book: '书A' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(r.entries[0].uid, 7);
    assert.equal(host._calls.loadWI[0], '书A');
    const missing = await registry.get('st_world_entry_list').execute({});
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'INVALID_ARGS');
});

test('st_world_entry_list：书不在官方 world_names 清单时返回 ST_WORLD_BOOK_NOT_FOUND（即使 load 返回空 entries）', async () => {
    const host = makeWriteHost({
        getWorldInfoNames: () => ['书A'],
        loadWorldInfo: async () => ({ entries: {} }), // 真机对不存在书可能 200 + 空 entries
    });
    const { registry } = setup(host);
    const r = await registry.get('st_world_entry_list').execute({ book: '不存在的书' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_NOT_FOUND');
    // 清单为空（宿主未提供）时不拦截，交给 loadWorldInfo 兜底
    const host2 = makeWriteHost({ getWorldInfoNames: () => [], loadWorldInfo: async () => ({ entries: {} }) });
    const { registry: reg2 } = setup(host2);
    const r2 = await reg2.get('st_world_entry_list').execute({ book: '书A' });
    assert.equal(r2.ok, true);
    assert.equal(r2.count, 0);
});

test('st_message_edit 高危：改数组+重渲染+saveChat，缺 id/不存在报错', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);
    const r = await registry.get('st_message_edit').execute({ id: 1, text: '新回复' });
    assert.equal(r.ok, true);
    assert.equal(host.chat[1].mes, '新回复');
    assert.deepEqual(host._calls.updateBlock[0], { id: 1, mes: '新回复', rerender: true });
    assert.equal(host._calls.saveChat.length, 1);

    const bad = await registry.get('st_message_edit').execute({ id: 99, text: 'x' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'ST_MESSAGE_NOT_FOUND');
    const invalid = await registry.get('st_message_edit').execute({ id: -1, text: 'x' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, 'INVALID_ARGS');
});

test('st_chat_rename 高危：缺省用当前 chatId，显式 oldName 优先', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);
    const r = await registry.get('st_chat_rename').execute({ newName: '新名字' });
    assert.equal(r.ok, true);
    assert.deepEqual(host._calls.rename[0], { oldName: 'old-chat.json', newName: '新名字' });
    const r2 = await registry.get('st_chat_rename').execute({ oldName: 'a.json', newName: 'b' });
    assert.equal(host._calls.rename[1].oldName, 'a.json');
    const bad = await registry.get('st_chat_rename').execute({});
    assert.equal(bad.ok, false);
});

test('st_character_write：merge-attributes V1/V2 双写、备用开场白数组与 avatar 解析', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);
    const r = await registry.get('st_character_write').execute({
        char: '艾拉', description: '新描述', favorite: true, alternateGreetings: ['备用开场白'],
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.changed, ['description', 'favorite', 'alternateGreetings']);
    const req = host._calls.http.find((x) => String(x.url).includes('/api/characters/merge-attributes'));
    assert.ok(req, '应 POST merge-attributes');
    assert.equal(req.opts.method, 'POST');
    assert.equal(req.opts.headers['X-CSRF-Token'], 'test-token');
    const body = JSON.parse(req.opts.body);
    assert.equal(body.avatar, 'ella.png');
    // V1 顶层与 V2 data 双写
    assert.equal(body.description, '新描述');
    assert.equal(body.data.description, '新描述');
    assert.equal(body.fav, true);
    assert.equal(body.data.extensions.fav, true);
    assert.deepEqual(body.data.alternate_greetings, ['备用开场白']);
    // 不再走 /char-update 斜杠
    assert.equal(host._calls.slash.length, 0);

    const notFound = await registry.get('st_character_write').execute({ char: '不存在', description: 'x' });
    assert.equal(notFound.ok, false);
    assert.equal(notFound.error, 'ST_CHARACTER_NOT_FOUND');
    const noFields = await registry.get('st_character_write').execute({ char: '艾拉' });
    assert.equal(noFields.ok, false);
    assert.equal(noFields.error, 'INVALID_ARGS');
});

test('st_character_write：merge 接口 400（TavernCardValidator）透传错误且不谎报成功', async () => {
    const host = makeWriteHost({
        fetch: async () => ({ ok: false, status: 400, text: async () => 'Validation failed' }),
    });
    const { registry } = setup(host);
    const r = await registry.get('st_character_write').execute({ char: '艾拉', description: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CHARACTER_WRITE_ERROR');
    assert.match(r.message, /400/);
});

test('st_api_source_switch 高危：枚举校验后走 /api quiet', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);
    const r = await registry.get('st_api_source_switch').execute({ source: 'claude' });
    assert.equal(r.ok, true);
    assert.equal(host._calls.slash[0], '/api claude quiet=true');
    const bad = await registry.get('st_api_source_switch').execute({ source: 'nope' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'INVALID_ARGS');
});

test('st_world_info_entry_write：create 走 /createentry；update 批量 load→改→save；delete load→删→save', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);

    const create = await registry.get('st_world_info_entry_write').execute({ book: '书A', action: 'create', key: '剑', content: '剑身发光' });
    assert.equal(create.ok, true);
    assert.match(host._calls.slash[0], /^\/createentry file="书A" key="剑" "剑身发光"$/);

    // update 不再走 /setentryfield，而是 load→Object.assign→save，并回读投影。
    const update = await registry.get('st_world_info_entry_write').execute({
        book: '书A', action: 'update', uid: '7',
        fields: { disable: true, position: 'at_depth', depth: 2, role: 'system', keysecondary: ['发光'] },
    });
    assert.equal(update.ok, true);
    assert.deepEqual(update.updated, ['disable', 'position', 'depth', 'role', 'keysecondary']);
    assert.equal(update.entry.settings.position, 4);
    assert.equal(update.entry.settings.depth, 2);
    assert.equal(update.entry.settings.role, 0);
    assert.deepEqual(update.entry.secondaryKeys, ['发光']);
    assert.equal(host._calls.saveWI[0].immediately, true);
    assert.equal(host._calls.saveWI[0].has7, true);
    assert.equal(host._calls.reloadEditor[0], '书A');
    // create 简单条目无附加设置时不额外 save；update 是第一次 save。
    assert.equal(host._calls.saveWI.length, 1);

    const del = await registry.get('st_world_info_entry_write').execute({ book: '书A', action: 'delete', uid: '7' });
    assert.equal(del.ok, true);
    assert.equal(host._calls.saveWI.length, 2);
    assert.equal(host._calls.saveWI[1].has7, false);
    assert.equal(host._calls.reloadEditor[1], '书A');

    const missing = await registry.get('st_world_info_entry_write').execute({ book: '书A', action: 'delete', uid: '999' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'ST_WORLD_ENTRY_NOT_FOUND');
});

test('st_world_info_entry_write update：旧 field+value 单字段与三态 null 仍可用', async () => {
    const host = makeWriteHost();
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({
        book: '书A', action: 'update', uid: '7', field: 'caseSensitive', value: null,
    });
    assert.equal(r.ok, true);
    assert.equal(r.field, 'caseSensitive');
    assert.equal(r.entry.settings.caseSensitive, null);
});

test('st_world_info_entry_write create：slash 返回对象时回读提取真实 uid（不把对象 String 成 [object Object]）', async () => {
    // 模拟真机：executeSlashCommandsWithOptions 返回对象；loadWorldInfo 首次（create 前）空 entries，之后含新条目 uid=0
    const slashCmds = [];
    let loadCalls = 0;
    const host = makeWriteHost({
        getWorldInfoNames: () => ['书A'],
        executeSlashCommandsWithOptions: async (cmd) => { slashCmds.push(cmd); return { ok: true, result: '0' }; },
        loadWorldInfo: async () => {
            loadCalls += 1;
            if (loadCalls === 1) return { entries: {} };
            return { entries: { 0: { uid: 0, key: ['CDP探针'], content: 'v0150-create' } } };
        },
    });
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({ book: '书A', action: 'create', key: 'CDP探针', content: 'v0150-create' });
    assert.equal(r.ok, true);
    assert.equal(r.uid, '0');
    assert.equal(r.uidResolved, true);
    assert.notEqual(r.uid, '[object Object]');
    assert.match(slashCmds[0], /^\/createentry file="书A" key="CDP探针" "v0150-create"$/);
});

test('st_world_info_entry_write update：uid 不存在时返回 ST_WORLD_ENTRY_NOT_FOUND 且不执行 slash', async () => {
    const host = makeWriteHost({
        getWorldInfoNames: () => ['书A'],
        loadWorldInfo: async () => ({ entries: { 7: { uid: 7, key: ['剑'], content: '旧' } } }),
    });
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({ book: '书A', action: 'update', uid: '999', field: 'content', value: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_ENTRY_NOT_FOUND');
    assert.equal(host._calls.slash.length, 0);
});

test('st_world_info_entry_write：书不在清单时 create/update/delete 均 ST_WORLD_BOOK_NOT_FOUND', async () => {
    const host = makeWriteHost({ getWorldInfoNames: () => ['书A'] });
    const { registry } = setup(host);
    for (const args of [
        { book: '幽灵书', action: 'create', key: 'k', content: 'c' },
        { book: '幽灵书', action: 'update', uid: '1', field: 'content', value: 'v' },
        { book: '幽灵书', action: 'delete', uid: '1' },
    ]) {
        const r = await registry.get('st_world_info_entry_write').execute(args);
        assert.equal(r.ok, false);
        assert.equal(r.error, 'ST_WORLD_BOOK_NOT_FOUND');
    }
    assert.equal(host._calls.slash.length, 0);
    assert.equal(host._calls.saveWI.length, 0);
});

test('v0.15.2 磁盘实时清单救回 world_names 滞后的同会话新建书（N6c 真机回归）', async () => {
    // 真机：N6a 用 saveWorldInfo(immediately) 落盘，但客户端 world_names 尚未刷新；
    // /api/worldinfo/list 直接 readdir 磁盘，应判定存在并正常 list。
    const host = makeWriteHost({
        getWorldInfoNames: () => ['书A'],
        fetchWorldBooks: async () => [{ file_id: '__cdp_v0152_tmp', name: '__cdp_v0152_tmp' }],
        loadWorldInfo: async () => ({ entries: { 0: { uid: 0, key: ['CDP探针'], content: 'x' } } }),
    });
    const { registry } = setup(host);
    const r = await registry.get('st_world_entry_list').execute({ book: '__cdp_v0152_tmp' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
});

test('v0.15.2 磁盘清单明确不含时返回 ST_WORLD_BOOK_NOT_FOUND（N2k 回归）', async () => {
    const host = makeWriteHost({
        getWorldInfoNames: () => ['书A'],
        fetchWorldBooks: async () => [{ file_id: '书A', name: '书A' }],
    });
    const { registry } = setup(host);
    const r = await registry.get('st_world_entry_list').execute({ book: '__cdp_no_such_book__' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_NOT_FOUND');
});

test('v0.15.2 真机宿主走 getRequestHeaders+fetch 磁盘源（无注入 fetchWorldBooks 时）', async () => {
    const host = makeWriteHost({
        getWorldInfoNames: () => ['书A'],
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 't' }),
    });
    // Node 22 全局 fetch 存在但相对 URL 会抛错；这里用全局 fetch 桩验证调用路径与 header 透传
    const originalFetch = globalThis.fetch;
    let captured = null;
    globalThis.fetch = async (url, opts) => {
        captured = { url, opts };
        return { ok: true, json: async () => [{ file_id: '磁盘书', name: '磁盘书' }] };
    };
    try {
        const { registry } = setup(host);
        const r = await registry.get('st_world_entry_list').execute({ book: '磁盘书' });
        assert.equal(r.ok, true);
        assert.equal(captured.url, '/api/worldinfo/list');
        assert.equal(captured.opts.method, 'POST');
        assert.equal(captured.opts.headers['X-CSRF-Token'], 't');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('v0.15.0 新工具宿主缺失统一 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    for (const name of ['st_world_entry_list', 'st_message_edit', 'st_chat_rename',
        'st_character_write', 'st_api_source_switch', 'st_world_info_entry_write']) {
        const r = await registry.get(name).execute({ id: 1, text: 'x', newName: 'n', source: 'openai', book: 'b', uid: '1', field: 'content', value: 'v', description: 'd' });
        assert.equal(r.ok, false, `${name} 应 ok:false`);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE', `${name} 应 ST_HOST_UNAVAILABLE`);
    }
});

test('字段白名单常量完整', () => {
    assert.equal(typeof CHARACTER_WRITE_FIELDS, 'object');
    assert.equal(CHARACTER_WRITE_FIELDS.description, 'description');
    assert.equal(CHARACTER_WRITE_FIELDS.firstMessage, 'firstMessage');
    assert.ok(WORLD_ENTRY_FIELDS.includes('content'));
    assert.ok(WORLD_ENTRY_FIELDS.includes('key'));
});
