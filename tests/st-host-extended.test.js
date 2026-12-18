// tests/st-host-extended.test.js
// v0.14.0 酒馆宿主「完美操控」扩展：只读投影纯函数 + 新增 st_* 工具注册/风险/宿主适配/高危动作。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    projectChatList, searchChat, projectCharacterList, projectCharacterRead,
    projectGroupList, projectRegexList, projectMvuRead, projectGenerationStatus,
    projectModelList, projectSettingsRead, SETTING_WHITELIST,
} from '../src/dsh/st-host-read.js';

/* ---------------- 纯函数投影 ---------------- */

test('projectChatList 过滤系统/空消息、保留原始 id、limit 取尾部', () => {
    const chat = [
        { is_user: true, name: '我', mes: '第一条' },
        { is_user: false, name: '艾拉', mes: '第二条' },
        { is_system: true, mes: '系统' },
        { is_user: true, mes: '   ' },
        { is_user: false, name: '艾拉', mes: '第三条' },
    ];
    const r = projectChatList(chat, { limit: 2 });
    assert.equal(r.total, 3);
    assert.equal(r.count, 2);
    assert.deepEqual(r.messages.map((m) => m.id), [1, 4]);
    assert.equal(r.messages[0].role, 'assistant');
    assert.equal(r.messages[1].preview, '第三条');
    const all = projectChatList(chat, { includeSystem: true, limit: 10 });
    assert.equal(all.count, 4); // 系统 + 3 条非空（空消息仍跳过）
});

test('searchChat 大小写不敏感命中并给片段，空 query 返回空', () => {
    const chat = [
        { is_user: true, mes: 'Hello World' },
        { is_user: false, mes: '你好世界' },
        { is_user: false, mes: 'hello again' },
    ];
    const r = searchChat(chat, 'HELLO');
    assert.equal(r.count, 2);
    assert.equal(r.matches[0].id, 0);
    assert.match(r.matches[0].snippet, /Hello World/);
    assert.equal(searchChat(chat, '').count, 0);
    assert.equal(searchChat(null, 'x').count, 0);
});

test('projectCharacterList 跳过空槽与无名角色', () => {
    const chars = [
        { name: '艾拉', avatar: 'a.png' },
        null,
        { data: { name: '零' } },
        { name: '' },
    ];
    const r = projectCharacterList(chars);
    assert.equal(r.count, 2);
    assert.deepEqual(r.characters.map((c) => c.id), [0, 2]);
    assert.equal(r.characters[1].name, '零');
});

test('projectCharacterRead 复用字段抽取并生成 card', () => {
    const c = { name: '艾拉', description: 'desc', first_mes: 'hi', data: { personality: '温柔' } };
    const r = projectCharacterRead(c, { id: 3 });
    assert.equal(r.id, 3);
    assert.equal(r.name, '艾拉');
    assert.equal(r.personality, '温柔');
    assert.match(r.card, /当前角色：艾拉/);
    assert.equal(projectCharacterRead(null), null);
});

test('projectGroupList 投影成员数与 chatId', () => {
    const groups = [
        { id: 'g1', name: '群A', members: ['a', 'b'], chat_id: 'c1.json', chats: ['c1.json', 'c2.json'] },
        { id: 'g2', name: '群B', members: [] },
    ];
    const r = projectGroupList(groups);
    assert.equal(r.count, 2);
    assert.equal(r.groups[0].memberCount, 2);
    assert.equal(r.groups[0].chatId, 'c1.json');
    assert.equal(r.groups[0].chatCount, 2);
});

test('projectRegexList 合并全局与角色级', () => {
    const r = projectRegexList({
        extensionSettings: { regex: [{ scriptName: '全局正则', disabled: false }, { name: 'G2', disabled: true }] },
        character: { data: { extensions: { regex_scripts: [{ scriptName: '角色正则' }] } } },
    });
    assert.equal(r.total, 3);
    assert.equal(r.global.length, 2);
    assert.equal(r.character[0].scope, 'character');
    assert.equal(r.global[1].disabled, true);
    assert.equal(projectRegexList({}).total, 0);
});

test('projectMvuRead local/global 列键、单值与 JSON 还原', () => {
    const host = {
        chatMetadata: { variables: { hp: 100, tag: '{"a":1}', plain: 'x' } },
        extensionSettings: { variables: { global: { g: 'v' } } },
    };
    const list = projectMvuRead(host, { scope: 'local' });
    assert.equal(list.count, 3);
    assert.equal(list.variables.hp, 100);
    const one = projectMvuRead(host, { scope: 'local', name: 'tag' });
    assert.deepEqual(one.value, { a: 1 });
    assert.equal(one.found, true);
    const missing = projectMvuRead(host, { scope: 'local', name: 'nope' });
    assert.equal(missing.found, false);
    const g = projectMvuRead(host, { scope: 'global' });
    assert.equal(g.variables.g, 'v');
});

test('projectGenerationStatus 与 projectModelList 防御缺失', () => {
    const host = {
        mainApi: 'openai', onlineStatus: 'connected', characterId: 0, groupId: null,
        chatId: 'c1', chat: [1, 2], streamingProcessor: {},
        getChatCompletionModel: () => 'gpt-4o',
        CONNECT_API_MAP: { openai: {}, claude: {} },
        chatCompletionSettings: { chat_completion_source: 'openai' },
    };
    const s = projectGenerationStatus(host);
    assert.equal(s.model, 'gpt-4o');
    assert.equal(s.streaming, true);
    assert.equal(s.generating, true);
    assert.equal(s.messageCount, 2);
    const m = projectModelList(host);
    assert.equal(m.currentModel, 'gpt-4o');
    assert.deepEqual(m.apiSources, ['openai', 'claude']);
    assert.equal(projectGenerationStatus(null).available, false);
    assert.equal(projectModelList(null).available, false);
});

test('projectSettingsRead 白名单脱敏且不回传密钥', () => {
    const host = {
        chatCompletionSettings: { temperature: 0.7, top_p: 0.9, api_key: 'sk-secret', stream: true },
        textCompletionSettings: { temp: 0.5, secret_token: 't' },
        powerUserSettings: { auto_continue: true, weird: 'x' },
    };
    const r = projectSettingsRead(host);
    assert.equal(r.chat.temperature, 0.7);
    assert.equal(r.chat.top_p, 0.9);
    assert.equal(r.chat.stream, true);
    assert.equal('api_key' in r.chat, false);
    assert.equal(r.text.temp, 0.5);
    assert.equal('secret_token' in r.text, false);
    assert.equal(r.power.auto_continue, true);
    assert.equal('weird' in r.power, false);
    assert.ok(SETTING_WHITELIST.chat.includes('temperature'));
});

/* ---------------- 工具注册与宿主适配 ---------------- */

function makeExtendedHost(overrides = {}) {
    const calls = {
        deleteMessage: [], stop: [], generate: [], selectChar: [], openGroup: [],
        slash: [], varSet: [],
    };
    const host = {
        characters: [
            { name: '艾拉', description: 'd', data: { extensions: { regex_scripts: [] } } },
            { name: '零' },
        ],
        characterId: 0,
        groups: [{ id: 'g1', name: '群A', members: ['a'], chat_id: 'c1.json', chats: ['c1.json'] }],
        chat: [
            { is_user: true, name: '我', mes: '你好' },
            { is_user: false, name: '艾拉', mes: '嗨' },
        ],
        name1: '我', name2: '艾拉', mainApi: 'openai', onlineStatus: 'connected',
        chatId: 'c1.json', chatMetadata: { variables: { hp: 10 } },
        extensionSettings: { regex: [], variables: { global: { g: 1 } } },
        chatCompletionSettings: { temperature: 0.7, chat_completion_source: 'openai' },
        textCompletionSettings: {}, powerUserSettings: {},
        CONNECT_API_MAP: { openai: {} },
        getWorldInfoNames: () => ['书A'],
        loadWorldInfo: async () => ({ entries: [] }),
        substituteParams: (t) => t,
        getChatCompletionModel: () => 'gpt-4o',
        getCurrentChatId: () => 'c1.json',
        executeSlashCommandsWithOptions: async (cmd) => { calls.slash.push(cmd); return 'ok'; },
        addOneMessage: async () => true,
        deleteMessage: async (id, sd, ask, dt) => { calls.deleteMessage.push({ id, ask, dt }); },
        stopGeneration: () => { calls.stop.push(1); return true; },
        generate: async (type) => { calls.generate.push(type); },
        selectCharacterById: async (id, opts) => { calls.selectChar.push({ id, opts }); },
        openGroupChat: async (gid, cid) => { calls.openGroup.push({ gid, cid }); },
        saveSettingsDebounced: () => { calls.saveSettings = true; },
        variables: {
            local: { get: (n) => host.chatMetadata.variables[n], set: async (n, v, a) => { calls.varSet.push({ scope: 'local', n, v, a }); } },
            global: { get: (n) => host.extensionSettings.variables.global[n], set: async (n, v, a) => { calls.varSet.push({ scope: 'global', n, v, a }); } },
        },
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

test('新增只读工具真实调用宿主并返回 ok', async () => {
    const host = makeExtendedHost();
    const { registry } = setup(host);
    const chatList = await registry.get('st_chat_list').execute({ limit: 1 });
    assert.equal(chatList.ok, true);
    assert.equal(chatList.count, 1);
    const search = await registry.get('st_chat_search').execute({ query: '嗨' });
    assert.equal(search.count, 1);
    const chars = await registry.get('st_character_list').execute({});
    assert.equal(chars.count, 2);
    const read = await registry.get('st_character_read').execute({ id: 0 });
    assert.equal(read.character.name, '艾拉');
    const groups = await registry.get('st_group_list').execute({});
    assert.equal(groups.groups[0].id, 'g1');
    const regex = await registry.get('st_regex_list').execute({});
    assert.equal(regex.total, 0);
    const mv = await registry.get('st_mvu_read').execute({ scope: 'local' });
    assert.equal(mv.variables.hp, 10);
    const mvOne = await registry.get('st_mvu_read').execute({ scope: 'local', name: 'hp' });
    assert.equal(mvOne.value, 10);
    const gen = await registry.get('st_generation_status').execute({});
    assert.equal(gen.model, 'gpt-4o');
    const models = await registry.get('st_model_list').execute({});
    assert.equal(models.currentModel, 'gpt-4o');
    const settings = await registry.get('st_settings_read').execute({});
    assert.equal(settings.chat.temperature, 0.7);
});

test('st_character_read 非法 id 返回结构化错误', async () => {
    const { registry } = setup(makeExtendedHost());
    const r = await registry.get('st_character_read').execute({ id: 99 });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CHARACTER_NOT_FOUND');
});

test('高危动作：删除/中止/后台生成/重生成/切角色/切群/切模型/写变量', async () => {
    const host = makeExtendedHost();
    const { registry } = setup(host);

    const del = await registry.get('st_message_delete').execute({ id: 3 });
    assert.equal(del.ok, true);
    assert.deepEqual(host._calls.deleteMessage[0], { id: 3, ask: false, dt: true });

    const stop = await registry.get('st_generation_abort').execute({});
    assert.equal(stop.stopped, true);
    assert.equal(host._calls.stop.length, 1);

    const start = await registry.get('st_generation_start').execute({ type: 'normal' });
    assert.equal(start.started, true);
    // 后台 generate 不被 await；给微任务一个机会触发
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(host._calls.generate, ['normal']);

    const regen = await registry.get('st_generation_regenerate').execute({});
    assert.equal(regen.ok, true);
    assert.equal(host._calls.slash[0], '/regenerate');

    const selChar = await registry.get('st_character_select').execute({ name: '零' });
    assert.equal(selChar.ok, true);
    assert.deepEqual(host._calls.selectChar[0], { id: 1, opts: { switchMenu: false } });

    const selGroup = await registry.get('st_group_select').execute({ groupId: 'g1' });
    assert.equal(selGroup.ok, true);
    assert.deepEqual(host._calls.openGroup[0], { gid: 'g1', cid: 'c1.json' });

    const model = await registry.get('st_model_select').execute({ model: 'gpt-4o' });
    assert.equal(model.ok, true);
    assert.equal(host._calls.slash.at(-1), '/model gpt-4o quiet=true');

    const mvWrite = await registry.get('st_mvu_write').execute({ scope: 'global', name: 'g', value: 42 });
    assert.equal(mvWrite.ok, true);
    assert.equal(host._calls.varSet[0].scope, 'global');
    assert.equal(host._calls.varSet[0].v, 42);
    assert.equal(host._calls.saveSettings, true);
});

test('高危动作参数校验与宿主缺失降级', async () => {
    const host = makeExtendedHost();
    const { registry } = setup(host);
    const badDel = await registry.get('st_message_delete').execute({ id: -1 });
    assert.equal(badDel.ok, false);
    assert.equal(badDel.error, 'INVALID_ARGS');
    const badGroup = await registry.get('st_group_select').execute({});
    assert.equal(badGroup.ok, false);
    const badMvu = await registry.get('st_mvu_write').execute({ scope: 'local', name: 'x' });
    assert.equal(badMvu.ok, false); // 缺 value

    const empty = new ToolRegistry();
    registerStHostTools({ tools: empty }, { getHost: () => null });
    for (const name of ['st_chat_list', 'st_character_list', 'st_generation_status', 'st_settings_read',
        'st_message_delete', 'st_generation_abort', 'st_character_select', 'st_mvu_write']) {
        const r = await empty.get(name).execute({ id: 1, groupId: 'g1', name: 'x', value: 1, model: 'm' });
        assert.equal(r.ok, false, `${name} 应 ok:false`);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE', `${name} 应 ST_HOST_UNAVAILABLE`);
    }
});

test('st_character_select 找不到 name / st_group_select 找不到 group', async () => {
    const host = makeExtendedHost();
    const { registry } = setup(host);
    const c = await registry.get('st_character_select').execute({ name: '不存在' });
    assert.equal(c.ok, false);
    assert.equal(c.error, 'ST_CHARACTER_NOT_FOUND');
    const g = await registry.get('st_group_select').execute({ groupId: 'nope' });
    assert.equal(g.ok, false);
    assert.equal(g.error, 'ST_GROUP_NOT_FOUND');
});
