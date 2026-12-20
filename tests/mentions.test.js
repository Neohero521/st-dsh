// tests/mentions.test.js — v0.10.0 作曲家 @ 引用（角色卡 / 世界书）纯函数与宿主解析
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeCharacterSources, normalizeWorldBookSources, normalizeSessionSources, combineMentionSources,
    filterMentionSources, detectMentionToken, mentionMarkerFor, insertMentionToken,
    parseMentionMarkers, serializeCharacterSource, normalizeWorldEntries,
    serializeWorldBookSource, buildMentionInjection, resolveMentions,
} from '../src/ui/mentions.js';

test('normalizeCharacterSources：容错映射角色卡字段', () => {
    const out = normalizeCharacterSources([
        { name: '艾莉', description: '侦探', personality: '冷静', scenario: '雨夜', first_mes: '你好' },
        null,
        { name: '二号', firstMes: 'hi' },
    ]);
    assert.equal(out.length, 2);
    assert.equal(out[0].kind, 'character');
    assert.equal(out[0].name, '艾莉');
    assert.equal(out[0].firstMes, '你好');
    assert.equal(out[1].firstMes, 'hi'); // 兼容驼峰
    assert.deepEqual(normalizeCharacterSources(null), []);
});

test('normalizeWorldBookSources：书名列表归一化', () => {
    const out = normalizeWorldBookSources(['世界观', '', null, '魔法体系']);
    assert.deepEqual(out.map(w => w.name), ['世界观', '魔法体系']);
    assert.equal(out[0].kind, 'worldbook');
    assert.deepEqual(normalizeWorldBookSources(undefined), []);
});

test('combineMentionSources：角色卡在前、世界书在后', () => {
    const all = combineMentionSources([{ name: 'A' }], ['W']);
    assert.deepEqual(all.map(s => s.kind), ['character', 'worldbook']);
});

test('filterMentionSources：名称/副标题模糊匹配，角色优先，限量', () => {
    const sources = [
        { kind: 'worldbook', name: '魔法书', subtitle: '世界书' },
        { kind: 'character', name: '艾莉', subtitle: '角色卡' },
        { kind: 'character', name: '艾莎', subtitle: '角色卡' },
    ];
    const r = filterMentionSources(sources, '艾');
    assert.deepEqual(r.map(s => s.name), ['艾莉', '艾莎']); // 角色卡优先且按名排序
    assert.equal(filterMentionSources(sources, '魔法')[0].name, '魔法书');
    assert.equal(filterMentionSources(sources, '', 2).length, 2);
    assert.deepEqual(filterMentionSources(sources, '不存在'), []);
});

test('detectMentionToken：识别光标前 @token，支持中文与空白边界', () => {
    assert.deepEqual(detectMentionToken('你好 @艾', 5), { query: '艾', atIndex: 3, tokenStart: 3, tokenEnd: 5 });
    assert.equal(detectMentionToken('@', 1).query, '');
    assert.equal(detectMentionToken('普通文本', 4), null);
    assert.equal(detectMentionToken('a@b', 3), null); // 紧贴字符（非边界）不触发
    // 光标紧贴 @艾莉 末尾（index 5）；越过空格后 token 已结束，不触发
    const mid = detectMentionToken('请 @艾莉 帮忙', 5);
    assert.equal(mid.query, '艾莉');
    assert.equal(mid.atIndex, 2);
    assert.equal(detectMentionToken('请 @艾莉 帮忙', 6), null);
});

test('mentionMarkerFor：角色与世界书标记区分', () => {
    assert.equal(mentionMarkerFor({ kind: 'character', name: '艾莉' }), '@[艾莉]');
    assert.equal(mentionMarkerFor({ kind: 'worldbook', name: '世界观' }), '@[世界书:世界观]');
    assert.equal(mentionMarkerFor(null), '');
});

test('insertMentionToken：替换 @query 为标记并返回新光标', () => {
    const token = { tokenStart: 3, tokenEnd: 6 };
    const { text, caret } = insertMentionToken('你好 @艾', token, '@[艾莉]');
    assert.equal(text, '你好 @[艾莉] ');
    assert.equal(caret, '你好 @[艾莉] '.length);
});

test('parseMentionMarkers：解析角色与世界书标记', () => {
    const marks = parseMentionMarkers('参考 @[艾莉] 和 @[世界书:魔法体系]');
    assert.equal(marks.length, 2);
    assert.equal(marks[0].kind, 'character');
    assert.equal(marks[0].name, '艾莉');
    assert.equal(marks[1].kind, 'worldbook');
    assert.equal(marks[1].name, '魔法体系');
    assert.deepEqual(parseMentionMarkers('无标记'), []);
});

test('serializeCharacterSource：拼装角色资料块并截断', () => {
    const block = serializeCharacterSource({
        name: '艾莉', description: 'D'.repeat(3000), personality: '冷静', scenario: '雨夜', firstMes: '你好',
    });
    assert.match(block, /【角色卡：艾莉】/);
    assert.match(block, /设定：/);
    assert.match(block, /性格：冷静/);
    assert.match(block, /场景：雨夜/);
    assert.match(block, /首条消息：你好/);
    assert.ok(block.length < 4000);
});

test('normalizeWorldEntries：兼容对象 map 与数组，过滤空内容', () => {
    const fromMap = normalizeWorldEntries({
        uid1: { comment: '条目一', content: '内容一' },
        uid2: { key: ['别名'], content: '内容二' },
        uid3: { comment: '空', content: '   ' },
    });
    assert.equal(fromMap.length, 2);
    assert.equal(fromMap[0].name, '条目一');
    const fromArr = normalizeWorldEntries([{ comment: 'A', content: 'x' }]);
    assert.equal(fromArr[0].name, 'A');
    assert.deepEqual(normalizeWorldEntries(null), []);
});

test('serializeWorldBookSource：拼接世界书条目并封顶', () => {
    const block = serializeWorldBookSource('世界观', {
        e1: { comment: '起源', content: '混沌初开' },
    });
    assert.match(block, /【世界书：世界观】/);
    assert.match(block, /### 起源/);
    assert.match(block, /混沌初开/);
});

test('buildMentionInjection：多引用拼成 system 注入文本', () => {
    assert.equal(buildMentionInjection([]), '');
    const out = buildMentionInjection([
        { kind: 'character', name: '艾莉', content: '【角色卡：艾莉】' },
        { kind: 'worldbook', name: 'W', content: '【世界书：W】' },
    ]);
    assert.match(out, /用户通过 @ 引用/);
    assert.match(out, /引用 1/);
    assert.match(out, /引用 2/);
});

test('resolveMentions：匹配角色并生成块；世界书异步加载条目', async () => {
    const sources = [
        { kind: 'character', name: '艾莉', description: '侦探', personality: '', scenario: '', firstMes: '' },
        { kind: 'worldbook', name: '魔法书' },
    ];
    const host = {
        async loadWorldInfo(name) {
            assert.equal(name, '魔法书');
            return { entries: { e1: { comment: '魔法', content: '火球术' } } };
        },
    };
    const { text, blocks } = await resolveMentions('请参考 @[艾莉] 与 @[世界书:魔法书]', sources, host);
    assert.equal(text, '请参考 @[艾莉] 与 @[世界书:魔法书]');
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].kind, 'character');
    assert.match(blocks[0].content, /【角色卡：艾莉】/);
    assert.equal(blocks[1].kind, 'worldbook');
    assert.match(blocks[1].content, /火球术/);
});

test('resolveMentions：未匹配标记原样保留且不产生块', async () => {
    const { blocks } = await resolveMentions('@[不存在]', [], null);
    assert.deepEqual(blocks, []);
});

test('resolveMentions：世界书加载失败不阻断，跳过该块', async () => {
    const sources = [{ kind: 'worldbook', name: '坏书' }];
    const host = { async loadWorldInfo() { throw new Error('404'); } };
    const { blocks } = await resolveMentions('@[世界书:坏书]', sources, host);
    assert.deepEqual(blocks, []);
});

test('normalizeSessionSources：历史会话源归一', () => {
    const out = normalizeSessionSources([
        { id: 's1', title: '旧会话', preview: 'pv', updatedAt: 123 },
        null,
        { title: '无 id' },
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].kind, 'session');
    assert.equal(out[0].sessionId, 's1');
    assert.equal(out[0].name, '旧会话');
    assert.equal(out[0].subtitle, '历史会话');
    assert.deepEqual(normalizeSessionSources(null), []);
});

test('combineMentionSources：角色/世界书/会话三源顺序', () => {
    const all = combineMentionSources([{ name: 'A' }], ['W'], [{ id: 's1', title: 'S' }]);
    assert.deepEqual(all.map((s) => s.kind), ['character', 'worldbook', 'session']);
});

test('filterMentionSources：会话排在角色/世界书之后', () => {
    const sources = [
        { kind: 'session', name: '会话', subtitle: '历史会话' },
        { kind: 'character', name: '角色', subtitle: '角色卡' },
        { kind: 'worldbook', name: '世界', subtitle: '世界书' },
    ];
    assert.deepEqual(filterMentionSources(sources, '').map((s) => s.kind), ['character', 'worldbook', 'session']);
});

test('mentionMarkerFor / parseMentionMarkers：会话标记', () => {
    assert.equal(mentionMarkerFor({ kind: 'session', name: '旧会话' }), '@[会话:旧会话]');
    const marks = parseMentionMarkers('参考 @[会话:旧会话]');
    assert.equal(marks[0].kind, 'session');
    assert.equal(marks[0].name, '旧会话');
});

test('resolveMentions：会话经 sessionQuery 生成引用块；无服务时跳过', async () => {
    const sources = [{ kind: 'session', name: '旧会话', sessionId: 's1' }];
    const sessionQuery = {
        referenceSession(id, opts) {
            assert.equal(id, 's1');
            assert.equal(opts.mode, 'summary');
            return { ok: true, text: '【历史会话引用：旧会话】\n[user] 记住' };
        },
    };
    const { blocks } = await resolveMentions('@[会话:旧会话]', sources, null, { sessionQuery });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].kind, 'session');
    assert.match(blocks[0].content, /历史会话引用/);

    const none = await resolveMentions('@[会话:旧会话]', sources, null, {});
    assert.deepEqual(none.blocks, []);
});
