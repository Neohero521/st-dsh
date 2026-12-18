// tests/st-host-create.test.js
// v0.17.0 新建角色卡 / 新建世界书 / 写条目时显式自动建书：纯函数 + 宿主适配 + 审批后执行语义。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeCharacterCreateArgs,
    findCharacterMatch,
    normalizeWorldBookName,
} from '../src/dsh/st-host-read.js';

function setup(host) {
    const registry = new ToolRegistry();
    const unregister = registerStHostTools({ tools: registry }, { getHost: () => host });
    return { registry, unregister };
}

// ---------- 纯函数：角色创建 ----------

test('normalizeCharacterCreateArgs: 仅 name 也允许（建空卡）', () => {
    const r = normalizeCharacterCreateArgs({ name: '  新角色  ' });
    assert.equal(r.ok, true);
    assert.equal(r.chName, '新角色');
    assert.deepEqual(r.fields, {});
});

test('normalizeCharacterCreateArgs: name 必填', () => {
    assert.equal(normalizeCharacterCreateArgs({}).ok, false);
    assert.equal(normalizeCharacterCreateArgs({ name: '   ' }).error, 'INVALID_ARGS');
});

test('normalizeCharacterCreateArgs: 驼峰字段映射为 create 端点 snake_case，tags/fav/数值规范化', () => {
    const r = normalizeCharacterCreateArgs({
        name: '卡',
        description: 'desc',
        firstMessage: '你好',
        messageExamples: '<START>',
        creatorNotes: '备注',
        systemPrompt: 'sys',
        postHistoryInstructions: 'phi',
        characterVersion: '1.2',
        tags: ['a', ' b ', ''],
        favorite: true,
        talkativeness: 0.3,
        world: '书',
    });
    assert.equal(r.ok, true);
    assert.equal(r.fields.description, 'desc');
    assert.equal(r.fields.first_mes, '你好');
    assert.equal(r.fields.mes_example, '<START>');
    assert.equal(r.fields.creator_notes, '备注');
    assert.equal(r.fields.system_prompt, 'sys');
    assert.equal(r.fields.post_history_instructions, 'phi');
    assert.equal(r.fields.character_version, '1.2');
    assert.equal(r.fields.tags, 'a,b');
    assert.equal(r.fields.fav, 'true');
    assert.equal(r.fields.talkativeness, '0.3');
    assert.equal(r.fields.world, '书');
});

test('normalizeCharacterCreateArgs: 非法 talkativeness/favorite 被拒', () => {
    assert.equal(normalizeCharacterCreateArgs({ name: 'x', talkativeness: 3 }).ok, false);
    assert.equal(normalizeCharacterCreateArgs({ name: 'x', favorite: 'yes' }).ok, false);
});

test('findCharacterMatch: 名称/avatar/去扩展名 stem，大小写不敏感', () => {
    const chars = [{ name: '艾拉', avatar: 'Aila.png' }, { name: 'Zero', avatar: 'zero.png' }];
    assert.equal(findCharacterMatch(chars, '艾拉')?.avatar, 'Aila.png');
    assert.equal(findCharacterMatch(chars, 'AILA.PNG')?.name, '艾拉');
    assert.equal(findCharacterMatch(chars, 'zero')?.name, 'Zero');
    assert.equal(findCharacterMatch(chars, 'nobody'), null);
    assert.equal(findCharacterMatch(null, 'x'), null);
});

// ---------- 纯函数：世界书名 ----------

test('normalizeWorldBookName: 合法中文/空格/点通过', () => {
    assert.equal(normalizeWorldBookName('卡入窘境的奇妙日常').book, '卡入窘境的奇妙日常');
    assert.equal(normalizeWorldBookName('Eldoria 1.2').book, 'Eldoria 1.2');
});

test('normalizeWorldBookName: 空/路径分隔/穿越/Windows 非法字符拒绝', () => {
    for (const bad of ['', '   ', 'a/b', 'a\\b', '..', '.', 'a:b', 'q?', 'x|y']) {
        const r = normalizeWorldBookName(bad);
        assert.equal(r.ok, false, `应拒绝书名 ${JSON.stringify(bad)}`);
        assert.equal(r.error, 'INVALID_ARGS');
    }
});

// ---------- 宿主适配：st_character_create ----------

function makeCharacterHost(overrides = {}) {
    const calls = { fetch: [], getCharacters: 0 };
    const host = {
        characters: [{ name: '旧卡', avatar: 'old.png' }],
        getRequestHeaders: (opts) => (opts && opts.omitContentType
            ? { 'X-CSRF': 'token' }
            : { 'Content-Type': 'application/json', 'X-CSRF': 'token' }),
        getCharacters: async () => { calls.getCharacters += 1; },
        fetch: async (url, opts) => {
            calls.fetch.push({ url, opts });
            return { ok: true, status: 200, text: async () => '新卡.png' };
        },
        ...overrides,
    };
    host._calls = calls;
    return host;
}

test('st_character_create: 成功走 multipart /create，字段与 omitContentType 头正确，随后刷新列表', async () => {
    const host = makeCharacterHost();
    const { registry } = setup(host);
    const r = await registry.get('st_character_create').execute({
        name: '新卡', description: 'd', firstMessage: 'hi', tags: ['a', 'b'], favorite: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal(r.avatar, '新卡.png');
    assert.equal(host._calls.fetch.length, 1);
    const [url, opts] = [host._calls.fetch[0].url, host._calls.fetch[0].opts];
    assert.equal(url, '/api/characters/create');
    assert.equal(opts.method, 'POST');
    assert.ok(opts.body instanceof FormData);
    assert.equal(opts.body.get('ch_name'), '新卡');
    assert.equal(opts.body.get('description'), 'd');
    assert.equal(opts.body.get('first_mes'), 'hi');
    assert.equal(opts.body.get('tags'), 'a,b');
    assert.equal(opts.body.get('fav'), 'true');
    // 不得手设 Content-Type（multipart boundary 由浏览器补）
    assert.equal(opts.headers['Content-Type'], undefined);
    assert.equal(opts.headers['X-CSRF'], 'token');
    assert.equal(host._calls.getCharacters, 1);
});

test('st_character_create: 备用开场白/depthPrompt 建后 merge 必须包在 V2 data 内（v0.18.1 真机回归）', async () => {
    const host = makeCharacterHost();
    const { registry } = setup(host);
    const r = await registry.get('st_character_create').execute({
        name: '复杂卡',
        description: 'd',
        alternateGreetings: ['备用一', '备用二'],
        depthPrompt: { prompt: '深度提示', depth: 3, role: 'system' },
    });
    assert.equal(r.ok, true);
    assert.equal(r.avatar, '新卡.png');
    assert.deepEqual(r.supplementalMerged, ['alternate_greetings', 'extensions']);
    assert.equal(r.warning, undefined);
    // 第一次 multipart create，第二次 merge-attributes 补复杂字段
    assert.equal(host._calls.fetch.length, 2);
    const mergeCall = host._calls.fetch.find((c) => c.url === '/api/characters/merge-attributes');
    assert.ok(mergeCall, '应调用 merge-attributes');
    const body = JSON.parse(mergeCall.opts.body);
    assert.equal(body.avatar, '新卡.png');
    assert.ok(body.data, 'merge body 必须保留 V2 data 包裹层');
    assert.deepEqual(body.data.alternate_greetings, ['备用一', '备用二']);
    assert.equal(body.data.extensions.depth_prompt.prompt, '深度提示');
    assert.equal(body.data.extensions.depth_prompt.depth, 3);
    assert.equal(body.data.extensions.depth_prompt.role, 'system');
    // 不得展开写到卡根 V1 无效键（HTTP 200 但 V2 读不回的静默失败）
    assert.equal(body.alternate_greetings, undefined);
    assert.equal(body.extensions, undefined);
});

test('st_character_create: 同名拒绝且不发请求（不覆盖）', async () => {
    const host = makeCharacterHost();
    const { registry } = setup(host);
    const r = await registry.get('st_character_create').execute({ name: '旧卡' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CHARACTER_EXISTS');
    assert.equal(host._calls.fetch.length, 0);
});

test('st_character_create: name 缺失返回 INVALID_ARGS', async () => {
    const host = makeCharacterHost();
    const { registry } = setup(host);
    const r = await registry.get('st_character_create').execute({});
    assert.equal(r.ok, false);
    assert.equal(r.error, 'INVALID_ARGS');
    assert.equal(host._calls.fetch.length, 0);
});

test('st_character_create: 服务端非 2xx 返回 ST_CHARACTER_CREATE_ERROR', async () => {
    const host = makeCharacterHost({
        fetch: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
    });
    const { registry } = setup(host);
    const r = await registry.get('st_character_create').execute({ name: '新卡' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CHARACTER_CREATE_ERROR');
    assert.match(r.message, /500/);
});

test('st_character_create: 宿主缺失返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    const r = await registry.get('st_character_create').execute({ name: 'x' });
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

// ---------- 宿主适配：st_world_book_create ----------

function makeBookHost({ names = [], disk = null, saveError = null, withHeaders = true } = {}) {
    const calls = { save: [], updateList: 0, disk: 0 };
    const host = {
        getWorldInfoNames: () => names,
        saveWorldInfo: async (name, data, immediate) => {
            calls.save.push({ name, data, immediate });
            if (saveError) throw saveError;
            return { ok: true };
        },
        updateWorldInfoList: async () => { calls.updateList += 1; },
        ...(disk !== null ? { fetchWorldBooks: async () => { calls.disk += 1; return disk; } } : {}),
        ...(withHeaders ? { getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } : {}),
    };
    host._calls = calls;
    return host;
}

test('st_world_book_create: 双源明确不存在 → 空 entries 立即落盘并刷新清单', async () => {
    const host = makeBookHost({ names: [], disk: [] });
    const { registry } = setup(host);
    const r = await registry.get('st_world_book_create').execute({ name: '新书' });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal(host._calls.save.length, 1);
    assert.deepEqual(host._calls.save[0], { name: '新书', data: { entries: {} }, immediate: true });
    assert.equal(host._calls.updateList, 1);
});

test('st_world_book_create: 已存在（world_names 命中）拒绝且不保存', async () => {
    const host = makeBookHost({ names: ['已有书'], disk: [] });
    const { registry } = setup(host);
    const r = await registry.get('st_world_book_create').execute({ name: '已有书' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_EXISTS');
    assert.equal(host._calls.save.length, 0);
});

test('st_world_book_create: 磁盘清单命中也判存在', async () => {
    const host = makeBookHost({ names: [], disk: [{ name: '磁盘书' }] });
    const { registry } = setup(host);
    const r = await registry.get('st_world_book_create').execute({ name: '磁盘书' });
    assert.equal(r.error, 'ST_WORLD_BOOK_EXISTS');
    assert.equal(host._calls.save.length, 0);
});

test('st_world_book_create: 无法确认（无任何清单源）保守拒绝，不 save 空书', async () => {
    const host = makeBookHost({ withHeaders: false });
    delete host.getWorldInfoNames;
    const { registry } = setup(host);
    const r = await registry.get('st_world_book_create').execute({ name: '幽灵书' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_EXISTS_UNCERTAIN');
    assert.equal(host._calls.save.length, 0);
});

test('st_world_book_create: 非法书名 INVALID_ARGS', async () => {
    const host = makeBookHost({ names: [], disk: [] });
    const { registry } = setup(host);
    const r = await registry.get('st_world_book_create').execute({ name: '../escape' });
    assert.equal(r.error, 'INVALID_ARGS');
    assert.equal(host._calls.save.length, 0);
});

test('st_world_book_create: saveWorldInfo 抛错返回 ST_WORLD_BOOK_CREATE_ERROR', async () => {
    const host = makeBookHost({ names: [], disk: [], saveError: new Error('disk full') });
    const { registry } = setup(host);
    const r = await registry.get('st_world_book_create').execute({ name: '新书' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_CREATE_ERROR');
    assert.match(r.message, /disk full/);
});

// ---------- entry_write: createBookIfMissing 显式自动建书 ----------

function makeEntryHost({ exists = false, uncertain = false } = {}) {
    const calls = { save: [], slash: [], updateList: 0 };
    let slashCreated = false;
    const host = {
        getWorldInfoNames: () => (exists ? ['自动书'] : []),
        saveWorldInfo: async (name, data, immediate) => {
            calls.save.push({ name, entryCount: data?.entries ? Object.keys(data.entries).length : -1, immediate });
            return { ok: true };
        },
        updateWorldInfoList: async () => { calls.updateList += 1; },
        loadWorldInfo: async () => {
            if (!slashCreated) return { entries: {} };
            return { entries: { 0: { uid: 0, key: 'k', content: 'v' } } };
        },
        executeSlashCommandsWithOptions: async (cmd) => {
            calls.slash.push(cmd);
            if (cmd.startsWith('/createentry')) slashCreated = true;
            return '0';
        },
        ...(uncertain ? {
            // 移除磁盘源与清单，制造 uncertain
            getWorldInfoNames: undefined,
            getRequestHeaders: undefined,
        } : {
            fetchWorldBooks: async () => (exists ? ['自动书'] : []),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        }),
    };
    host._calls = calls;
    return host;
}

test('entry_write: 书不存在且未授权自动建书 → NOT_FOUND，不 save/不执行命令', async () => {
    const host = makeEntryHost();
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({
        book: '自动书', action: 'create', key: 'k', content: 'c',
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_NOT_FOUND');
    assert.equal(host._calls.save.length, 0);
    assert.equal(host._calls.slash.length, 0);
});

test('entry_write: create + createBookIfMissing=true → 先建空书再写条目，返回 bookCreated 与 uid', async () => {
    const host = makeEntryHost();
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({
        book: '自动书', action: 'create', key: 'k', content: 'c', createBookIfMissing: true,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.bookCreated, true);
    assert.equal(String(r.uid), '0');
    // 第一次 save 是建空书（0 条目），且立即落盘
    assert.equal(host._calls.save.length, 1);
    assert.equal(host._calls.save[0].entryCount, 0);
    assert.equal(host._calls.save[0].immediate, true);
    assert.match(host._calls.slash[0], /\/createentry/);
    assert.match(host._calls.slash[0], /file="自动书"/);
});

test('entry_write: update 即使带 createBookIfMissing 也不自动建书', async () => {
    const host = makeEntryHost();
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({
        book: '自动书', action: 'update', uid: '0', field: 'content', value: 'x', createBookIfMissing: true,
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_NOT_FOUND');
    assert.equal(host._calls.save.length, 0);
});

test('entry_write: uncertain 时 createBookIfMissing=true 保守中止，不 save 空书', async () => {
    const host = makeEntryHost({ uncertain: true });
    const { registry } = setup(host);
    const r = await registry.get('st_world_info_entry_write').execute({
        book: '幽灵书', action: 'create', key: 'k', content: 'c', createBookIfMissing: true,
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_WORLD_BOOK_EXISTS_UNCERTAIN');
    assert.equal(host._calls.save.length, 0);
    assert.equal(host._calls.slash.length, 0);
});
