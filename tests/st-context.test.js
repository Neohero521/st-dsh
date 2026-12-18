// tests/st-context.test.js
// v0.12.0 酒馆只读上下文桥接：纯函数序列化 + 宿主快照 + 高层注入组装。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    truncateChars,
    pickCharacterFields,
    serializeCharacterCard,
    serializeChatTail,
    inferActiveWorldBookNames,
    serializeWorldBooks,
    readStSnapshot,
    buildStInjection,
} from '../src/dsh/st-context.js';

function makeHost(overrides = {}) {
    return {
        characters: [{
            name: '艾拉',
            description: '一个冷静的向导',
            personality: '沉稳',
            scenario: '赛博都市',
            first_mes: '你好，旅行者。',
            mes_example: '<START>\n{{user}}: 嗨\n{{char}}: 你好',
        }],
        characterId: 0,
        chat: [
            { is_user: true, name: '我', mes: '你好呀' },
            { is_user: false, name: '艾拉', mes: '你好，有什么可以帮你？' },
            { is_system: true, mes: '系统消息应被跳过' },
            { is_user: true, mes: '   ' },
        ],
        name1: '我',
        name2: '艾拉',
        chatMetadata: { world_info: '世界观' },
        mainApi: 'openai',
        onlineStatus: 'online',
        maxContext: 8192,
        getWorldInfoNames: () => ['世界观', '角色设定'],
        getCurrentChatId: () => 'chat-1',
        getChatCompletionModel: () => 'gpt-test',
        substituteParams: (text) => String(text).replaceAll('{{char}}', '艾拉').replaceAll('{{user}}', '我'),
        loadWorldInfo: async (name) => ({
            entries: {
                1: { enabled: true, key: 'a', content: `条目-${name}-1` },
                2: { enabled: false, key: 'b', content: '被禁用' },
                3: { enabled: true, keys: ['c'], content: `条目-${name}-3` },
            },
        }),
        ...overrides,
    };
}

test('truncateChars 超长加省略号、空上限返回空串', () => {
    assert.equal(truncateChars('abcdef', 3), 'abc…');
    assert.equal(truncateChars('abc', 10), 'abc');
    assert.equal(truncateChars('abc', 0), '');
    assert.equal(truncateChars(null, 3), '');
});

test('pickCharacterFields 兼容 v1 顶层与 v2 data.* 卡', () => {
    const v1 = pickCharacterFields({ name: 'A', description: 'd', personality: 'p' });
    assert.equal(v1.name, 'A');
    assert.equal(v1.description, 'd');
    const v2 = pickCharacterFields({ name: 'B', data: { description: 'd2', system_prompt: 'sys' } });
    assert.equal(v2.name, 'B');
    assert.equal(v2.description, 'd2');
    assert.equal(v2.systemPrompt, 'sys');
    assert.equal(pickCharacterFields(null), null);
});

test('serializeCharacterCard 组装字段并按上限截断，无名返回空', () => {
    const card = serializeCharacterCard({ name: '艾拉', description: 'desc', personality: 'p' });
    assert.match(card, /【当前角色：艾拉】/);
    assert.match(card, /\[角色描述\]\ndesc/);
    assert.match(card, /\[性格\]\np/);
    assert.equal(serializeCharacterCard({ description: '无名字' }), '');
    const long = serializeCharacterCard({ name: 'X', description: 'a'.repeat(100) }, { maxChars: 20 });
    assert.ok(long.length <= 21); // 20 + 省略号
});

test('serializeChatTail 跳过系统/空消息、按 recent 取尾、标注角色', () => {
    const host = makeHost();
    const all = serializeChatTail(host.chat, { recent: 10 });
    assert.equal(all.length, 2); // 系统与空白被跳过
    assert.equal(all[0].role, 'user');
    assert.match(all[0].content, /^我：你好呀$/);
    assert.equal(all[1].role, 'assistant');
    // 原始 chat 尾部最后一条是空白消息（会被跳过），recent 需覆盖到有效消息
    const tail = serializeChatTail(host.chat, { recent: 3 });
    assert.equal(tail.length, 1);
    assert.match(tail[0].content, /艾拉/);
});

test('serializeChatTail 支持宏替换与单条截断', () => {
    const host = makeHost();
    const out = serializeChatTail([{ is_user: false, name: '艾拉', mes: '{{char}} 说你好' }], { substitute: true, host });
    assert.equal(out[0].content, '艾拉：艾拉 说你好');
    const cut = serializeChatTail([{ is_user: true, mes: 'x'.repeat(500) }], { maxCharsPerMessage: 10 });
    assert.ok(cut[0].content.includes('…'));
    assert.ok(cut[0].content.length <= 16); // 「用户：」前缀 + 10 字 + 省略号
});

test('inferActiveWorldBookNames 汇总 chatMetadata 与角色扩展', () => {
    const host = { chatMetadata: { world_info: '元数据书' } };
    const character = { data: { extensions: { world_info: ['扩展书'] } } };
    const names = inferActiveWorldBookNames(host, character);
    assert.deepEqual(names.sort(), ['元数据书', '扩展书']);
    assert.deepEqual(inferActiveWorldBookNames({}, null), []);
});

test('serializeWorldBooks 读取数组/对象 entries、过滤禁用、单本失败跳过', async () => {
    const host = makeHost();
    const text = await serializeWorldBooks(host, ['世界观', '缺失书']);
    assert.match(text, /【世界书：世界观】/);
    assert.match(text, /条目-世界观-1/);
    assert.match(text, /条目-世界观-3/);
    assert.ok(!text.includes('被禁用'));
    // 缺失书 loadWorldInfo 抛错 → 跳过不阻断
    const host2 = { loadWorldInfo: async () => { throw new Error('boom'); } };
    assert.equal(await serializeWorldBooks(host2, ['x']), '');
    // 无 loadWorldInfo
    assert.equal(await serializeWorldBooks({}, ['x']), '');
});

test('readStSnapshot 输出标准化快照，宿主缺失/异常降级', () => {
    const snap = readStSnapshot(makeHost());
    assert.equal(snap.available, true);
    assert.equal(snap.characterName, '艾拉');
    assert.equal(snap.model, 'gpt-test');
    assert.equal(snap.mainApi, 'openai');
    assert.equal(snap.chatLength, 4);
    assert.equal(snap.chatId, 'chat-1');
    assert.deepEqual(snap.worldNames, ['世界观', '角色设定']);
    assert.equal(readStSnapshot(null).available, false);
    // getWorldInfoNames 抛错不影响其余字段
    const bad = makeHost({ getWorldInfoNames: () => { throw new Error('x'); } });
    const snap2 = readStSnapshot(bad);
    assert.equal(snap2.available, true);
    assert.deepEqual(snap2.worldNames, []);
});

test('buildStInjection 宿主缺失或总开关关闭时返回空注入', async () => {
    const empty = await buildStInjection(null, {});
    assert.equal(empty.systemPromptAddition, '');
    assert.deepEqual(empty.recentMessages, []);
    const off = await buildStInjection(makeHost(), { stInjectContext: false });
    assert.equal(off.systemPromptAddition, '');
});

test('buildStInjection 组装角色卡+世界书+最近聊天，可分项关闭', async () => {
    const host = makeHost();
    const full = await buildStInjection(host, {
        stInjectContext: true,
        stInjectCharacter: true,
        stInjectWorldInfo: true,
        stSubstituteMacros: true,
        stContextRecent: 10,
        stContextMaxChars: 6000,
    });
    assert.match(full.systemPromptAddition, /当前角色：艾拉/);
    assert.match(full.systemPromptAddition, /世界书：世界观/);
    assert.match(full.systemPromptAddition, /酒馆当前聊天最近/);
    assert.ok(full.recentMessages.length >= 1);
    assert.equal(full.snapshot.available, true);

    const noChar = await buildStInjection(host, { stInjectCharacter: false, stInjectWorldInfo: false, stContextRecent: 0 });
    assert.equal(noChar.systemPromptAddition, '');

    const noWb = await buildStInjection(host, { stInjectCharacter: true, stInjectWorldInfo: false, stContextRecent: 0 });
    assert.match(noWb.systemPromptAddition, /当前角色：艾拉/);
    assert.ok(!noWb.systemPromptAddition.includes('【世界书：'), '关闭世界书后不应出现世界书块');
});
