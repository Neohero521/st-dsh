// tests/st-host-v020-chat-ops.test.js
// v0.20.0 聊天操控补全：swipe 档位投影/校验、会话文件名归一、会话文件投影、
// 系统消息入参，以及 st_swipe_* / st_chat_files / st_chat_open / st_chat_delete /
// st_system_message 工具执行（含审批层之下的参数拦截与 fetch 路由）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    chatFileStem, isSameChatFile, normalizeChatFileName,
    projectSwipeList, normalizeSwipeTarget, projectChatFiles,
    normalizeChatOpenArgs, normalizeChatDeleteArgs, normalizeSystemMessageArgs, buildSystemChatMessage,
} from '../src/dsh/st-host-read.js';

// ---------- 纯函数：会话文件名 ----------

test('chatFileStem 去扩展名/目录/空白，isSameChatFile 大小写不敏感', () => {
    assert.equal(chatFileStem('艾拉 - 2026.jsonl'), '艾拉 - 2026');
    assert.equal(chatFileStem('D:\\chats\\a.JSONL'), 'a');
    assert.equal(chatFileStem('  x.jsonl  '), 'x');
    assert.equal(isSameChatFile('A.jsonl', 'a'), true);
    assert.equal(isSameChatFile('艾拉 - 1.jsonl', '艾拉 - 1'), true);
    assert.equal(isSameChatFile('a.jsonl', 'b.jsonl'), false);
    assert.equal(isSameChatFile('', 'a'), false);
});

test('normalizeChatFileName 拒绝空名/路径分隔符/父目录段', () => {
    assert.equal(normalizeChatFileName('').ok, false);
    assert.equal(normalizeChatFileName('../x.jsonl').error, 'INVALID_CHAT_FILE_NAME');
    assert.equal(normalizeChatFileName('a/b.jsonl').error, 'INVALID_CHAT_FILE_NAME');
    assert.equal(normalizeChatFileName('a\\b.jsonl').error, 'INVALID_CHAT_FILE_NAME');
    assert.equal(normalizeChatFileName('..').error, 'INVALID_CHAT_FILE_NAME');
    const ok = normalizeChatFileName('会话 1.jsonl');
    assert.equal(ok.ok, true);
    assert.equal(ok.stem, '会话 1');
    assert.equal(ok.file, '会话 1.jsonl');
});

// ---------- 纯函数：swipe ----------

function swipeChat() {
    return [
        { is_user: true, name: '我', mes: '在吗' },
        {
            is_user: false, name: '艾拉', mes: '第二档', swipe_id: 1,
            swipes: ['第一档', '第二档', '第三档'],
        },
        { is_user: false, name: '艾拉', mes: '唯一档', swipe_id: 0, swipes: ['唯一档'] },
    ];
}

test('projectSwipeList 默认只列多档位消息，指定 id 返回单条与预览', () => {
    const all = projectSwipeList(swipeChat(), {});
    assert.equal(all.count, 1);
    assert.equal(all.messages[0].id, 1);
    assert.equal(all.messages[0].swipeCount, 3);
    assert.equal(all.messages[0].currentSwipe, 1);
    assert.equal(all.messages[0].swipes, undefined);

    const withPreviews = projectSwipeList(swipeChat(), { messageId: 1, includePreviews: true });
    assert.equal(withPreviews.count, 1);
    assert.equal(withPreviews.messages[0].swipes.length, 3);
    assert.equal(withPreviews.messages[0].swipes[1].current, true);

    const single = projectSwipeList(swipeChat(), { messageId: 2 });
    assert.equal(single.messages[0].swipeCount, 1);

    const bad = projectSwipeList(swipeChat(), { messageId: 99 });
    assert.equal(bad.error, 'ST_MESSAGE_NOT_FOUND');
    const badId = projectSwipeList(swipeChat(), { messageId: -1 });
    assert.equal(badId.error, 'INVALID_ARGS');
});

test('normalizeSwipeTarget 范围/缺档/方向/noop/删最后一档', () => {
    const chat = swipeChat();
    assert.equal(normalizeSwipeTarget({ id: 1, swipe: 5 }, chat).error, 'ST_SWIPE_INDEX_OUT_OF_RANGE');
    assert.equal(normalizeSwipeTarget({ id: 9, swipe: 0 }, chat).error, 'ST_MESSAGE_NOT_FOUND');
    assert.equal(normalizeSwipeTarget({ id: 0, swipe: 0 }, chat).error, 'ST_SWIPE_NOT_AVAILABLE');
    assert.equal(normalizeSwipeTarget({ id: 1 }, chat).error, 'INVALID_ARGS');

    const left = normalizeSwipeTarget({ id: 1, swipe: 0 }, chat);
    assert.equal(left.ok, true);
    assert.equal(left.direction, 'left');
    assert.equal(left.wasCurrent, false);
    assert.equal(left.noop, false);

    const right = normalizeSwipeTarget({ id: 1, swipe: 2 }, chat);
    assert.equal(right.direction, 'right');

    const same = normalizeSwipeTarget({ id: 1, swipe: 1 }, chat);
    assert.equal(same.noop, true);

    const delLast = normalizeSwipeTarget({ id: 2, swipe: 0 }, chat, { requireMultiple: true });
    assert.equal(delLast.error, 'ST_SWIPE_LAST_FORBIDDEN');

    const delOk = normalizeSwipeTarget({ id: 1, swipe: 0 }, chat, { requireMultiple: true });
    assert.equal(delOk.ok, true);
    assert.equal(delOk.wasCurrent, false);
});

// ---------- 纯函数：会话文件投影 / 打开删除参数 / 旁白 ----------

test('projectChatFiles 兼容 simple 与完整结构并标记 current', () => {
    const simple = [{ file_name: 'A.jsonl', file_id: 'A' }, { file_name: 'B.jsonl', file_id: 'B' }];
    const out = projectChatFiles(simple, 'b');
    assert.equal(out.length, 2);
    assert.equal(out[0].fileId, 'A');
    assert.equal(out[0].current, false);
    assert.equal(out[1].current, true);

    const full = projectChatFiles([{ file_name: 'C.jsonl', message_count: 12, last_mes: 'hi' }], null);
    assert.equal(full[0].messageCount, 12);
    assert.match(full[0].lastMessagePreview, /hi/);

    assert.deepEqual(projectChatFiles({ error: true }, 'x'), []);
    assert.deepEqual(projectChatFiles(null, null), []);
});

test('normalizeChatOpenArgs 返回 stem；delete 补 chatfile 扩展名', () => {
    assert.equal(normalizeChatOpenArgs({ file: 'A.jsonl' }).stem, 'A');
    assert.equal(normalizeChatOpenArgs({ fileName: 'B' }).stem, 'B');
    assert.equal(normalizeChatOpenArgs({ file: '../x' }).ok, false);

    assert.equal(normalizeChatDeleteArgs({ file: 'A' }).chatfile, 'A');
    assert.equal(normalizeChatDeleteArgs({ file: 'A.jsonl' }).chatfile, 'A.jsonl');
});

test('normalizeSystemMessageArgs 默认 narrator、拒绝空文本与非法类型', () => {
    const ok = normalizeSystemMessageArgs({ text: '旁白：夜幕降临' });
    assert.equal(ok.ok, true);
    assert.equal(ok.type, 'narrator');
    assert.equal(normalizeSystemMessageArgs({ text: 'x', type: 'comment' }).type, 'comment');
    assert.equal(normalizeSystemMessageArgs({ text: '   ' }).ok, false);
    assert.equal(normalizeSystemMessageArgs({ text: 'x', type: 'user' }).error, 'INVALID_SYSTEM_MESSAGE_TYPE');
});

test('buildSystemChatMessage narrator 为非 is_system + extra.type，comment/generic 为系统消息', () => {
    const n = buildSystemChatMessage('narrator', '天黑了', { name: '旁白', now: 1700000000000 });
    assert.equal(n.is_user, false);
    assert.equal(n.is_system, false, 'narrator 不能标记 is_system（ST 靠 extra.type 识别）');
    assert.equal(n.extra.type, 'narrator');
    assert.equal(n.extra.bias, null);
    assert.equal(n.name, '旁白');
    assert.equal(n.mes, '天黑了');
    assert.equal(n.extra.gen_id, 1700000000000);
    assert.ok(n.send_date);

    const c = buildSystemChatMessage('comment', '注释', { name: 'Comment' });
    assert.equal(c.is_system, true);
    assert.equal(c.extra.type, 'comment');

    const g = buildSystemChatMessage('generic', '通用', {});
    assert.equal(g.is_system, true);
    assert.equal(g.extra.type, 'generic');
    assert.equal(g.extra.swipeable, false);

    const withAvatar = buildSystemChatMessage('narrator', 'x', { forceAvatar: 'sys.png' });
    assert.equal(withAvatar.force_avatar, 'sys.png');
    const noAvatar = buildSystemChatMessage('narrator', 'x', {});
    assert.equal('force_avatar' in noAvatar, false);
});

// ---------- 工具执行 ----------

function makeHost(overrides = {}) {
    const calls = { swipeTo: [], deleteMessage: [], sys: [], saveChat: 0, fetch: [], rendered: [], events: [] };
    const host = {
        characters: [{ name: '艾拉', avatar: 'a.png' }],
        characterId: 0,
        groupId: null,
        chatId: 'current-chat',
        chatMetadata: {},
        chat: swipeChat(),
        getCurrentChatId: async () => 'current-chat',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 't' }),
        eventTypes: { MESSAGE_SENT: 'message_sent', USER_MESSAGE_RENDERED: 'user_message_rendered' },
        eventSource: { emit: async (name, idx) => { calls.events.push({ name, idx }); } },
        addOneMessage: (m) => { calls.rendered.push(m); },
        swipe: {
            to: async (event, direction, opts) => { calls.swipeTo.push({ direction, ...opts }); },
        },
        deleteMessage: async (id, swipeIndex, ask, toolCalls) => {
            calls.deleteMessage.push({ id, swipeIndex, ask, toolCalls });
        },
        // 注意：ST 1.19 对 narrator/comment 调 sendSystemMessage 会失败；工具不应再走它。
        sendSystemMessage: (type, text) => { calls.sys.push({ type, text }); },
        saveChat: async () => { calls.saveChat += 1; },
        openCharacterChat: async (stem) => { calls.opened = stem; },
        fetch: async (url, opts = {}) => {
            calls.fetch.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : null });
            const route = overrides.fetchRoute;
            if (route) return route(url, opts);
            return { ok: true, status: 200, json: async () => ({}) };
        },
        ...overrides,
    };
    host._calls = calls;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}

test('st_swipe_list 工具返回多档位消息', async () => {
    const r = await setup(makeHost()).get('st_swipe_list').execute({});
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(r.messages[0].swipeCount, 3);
});

test('st_swipe_goto 切换方向并以 swipe_picker 源调用，noop 不调用', async () => {
    const host = makeHost();
    const reg = setup(host);
    const r = await reg.get('st_swipe_goto').execute({ id: 1, swipe: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.changed, true);
    assert.equal(r.fromSwipe, 1);
    assert.equal(r.toSwipe, 0);
    assert.equal(host._calls.swipeTo.length, 1);
    assert.equal(host._calls.swipeTo[0].direction, 'left');
    assert.equal(host._calls.swipeTo[0].source, 'swipe_picker');
    assert.equal(host._calls.swipeTo[0].forceMesId, 1);
    assert.equal(host._calls.swipeTo[0].forceSwipeId, 0);

    // mock 不真正改 swipe_id：直接对当前档（初始 1）再请求一次，应判 noop 且不调用宿主。
    const same = await reg.get('st_swipe_goto').execute({ id: 1, swipe: 1 });
    assert.equal(same.changed, false);
    assert.equal(host._calls.swipeTo.length, 1);
});

test('st_swipe_goto 越界/无档位被拦截且不触达宿主', async () => {
    const host = makeHost();
    const reg = setup(host);
    const r = await reg.get('st_swipe_goto').execute({ id: 1, swipe: 9 });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_SWIPE_INDEX_OUT_OF_RANGE');
    assert.equal(host._calls.swipeTo.length, 0);
});

test('st_swipe_delete 多档位调用 deleteMessage，最后一档拒绝', async () => {
    const host = makeHost();
    const reg = setup(host);
    const r = await reg.get('st_swipe_delete').execute({ id: 1, swipe: 2 });
    assert.equal(r.ok, true);
    assert.deepEqual(host._calls.deleteMessage[0], { id: 1, swipeIndex: 2, ask: false, toolCalls: true });

    const last = await reg.get('st_swipe_delete').execute({ id: 2, swipe: 0 });
    assert.equal(last.ok, false);
    assert.equal(last.error, 'ST_SWIPE_LAST_FORBIDDEN');
});

test('st_system_message 按官方 narrator 结构写入/渲染/保存，且不走有缺陷的 sendSystemMessage', async () => {
    const host = makeHost();
    const before = host.chat.length;
    const reg = setup(host);
    const r = await reg.get('st_system_message').execute({ text: '天黑了' });
    assert.equal(r.ok, true);
    assert.equal(r.type, 'narrator');
    assert.equal(r.index, before);
    assert.equal(r.rendered, true);
    assert.equal(r.saved, true);
    assert.equal(host._calls.sys.length, 0, '不得调用 ST 1.19 不支持 narrator 的 sendSystemMessage');

    const msg = host.chat[before];
    assert.equal(msg.mes, '天黑了');
    assert.equal(msg.is_system, false, 'narrator 靠 extra.type 识别，不是 is_system');
    assert.equal(msg.extra.type, 'narrator');
    assert.equal(host._calls.rendered[0], msg);
    assert.ok(host._calls.events.some(e => e.name === 'message_sent' && e.idx === before));
    assert.ok(host._calls.events.some(e => e.name === 'user_message_rendered' && e.idx === before));
    assert.equal(host._calls.saveChat, 1);

    const c = await reg.get('st_system_message').execute({ text: '一句注释', type: 'comment' });
    assert.equal(c.ok, true);
    const cmsg = host.chat[host.chat.length - 1];
    assert.equal(cmsg.extra.type, 'comment');
    assert.equal(cmsg.is_system, true);

    const bad = await reg.get('st_system_message').execute({ text: 'x', type: 'weird' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'INVALID_SYSTEM_MESSAGE_TYPE');
    assert.equal(host._calls.saveChat, 2, '非法类型不得触发保存');
});

test('st_system_message 无打开聊天时返回 ST_CHAT_UNAVAILABLE 且不渲染', async () => {
    const host = makeHost({ chat: null });
    const r = await setup(host).get('st_system_message').execute({ text: '天黑了' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CHAT_UNAVAILABLE');
    assert.equal(host._calls.rendered.length, 0);
    assert.equal(host._calls.saveChat, 0);
});

test('st_chat_files 请求 /api/characters/chats 并投影 current', async () => {
    const host = makeHost({
        fetchRoute: async (url) => {
            if (url === '/api/characters/chats') {
                return { ok: true, status: 200, json: async () => [{ file_name: 'current-chat.jsonl', file_id: 'current-chat' }] };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        },
    });
    const r = await setup(host).get('st_chat_files').execute({});
    assert.equal(r.ok, true);
    assert.equal(r.avatar, 'a.png');
    assert.equal(r.files[0].current, true);
    assert.equal(host._calls.fetch[0].url, '/api/characters/chats');
    assert.deepEqual(host._calls.fetch[0].body, { avatar_url: 'a.png', simple: true });
});

test('st_chat_open 单聊传 stem；群聊拒绝', async () => {
    const host = makeHost();
    const r = await setup(host).get('st_chat_open').execute({ file: '旧会话.jsonl' });
    assert.equal(r.ok, true);
    assert.equal(host._calls.opened, '旧会话');

    const groupHost = makeHost({ groupId: 'g1' });
    const gr = await setup(groupHost).get('st_chat_open').execute({ file: 'x' });
    assert.equal(gr.ok, false);
    assert.equal(gr.error, 'ST_GROUP_CHAT_UNSUPPORTED');
});

test('st_chat_delete 禁止删当前会话；非当前发删除请求', async () => {
    const host = makeHost({
        fetchRoute: async (url) => {
            if (url === '/api/chats/delete') return { ok: true, status: 200, json: async () => ({ ok: true }) };
            return { ok: false, status: 404, json: async () => ({}) };
        },
    });
    const reg = setup(host);

    const forbidden = await reg.get('st_chat_delete').execute({ file: 'current-chat.jsonl' });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error, 'ST_CHAT_DELETE_CURRENT_FORBIDDEN');
    assert.equal(host._calls.fetch.length, 0);

    const ok = await reg.get('st_chat_delete').execute({ file: 'old-chat.jsonl' });
    assert.equal(ok.ok, true);
    assert.equal(host._calls.fetch[0].url, '/api/chats/delete');
    assert.deepEqual(host._calls.fetch[0].body, { avatar_url: 'a.png', chatfile: 'old-chat.jsonl' });
});

test('宿主缺失时 v0.20 工具返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    for (const [name, args] of [
        ['st_swipe_list', {}],
        ['st_swipe_goto', { id: 0, swipe: 0 }],
        ['st_swipe_delete', { id: 0, swipe: 0 }],
        ['st_chat_files', {}],
        ['st_chat_open', { file: 'a' }],
        ['st_chat_delete', { file: 'a' }],
        ['st_system_message', { text: 'x' }],
    ]) {
        const r = await registry.get(name).execute(args);
        assert.equal(r.ok, false, `${name} 应失败`);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE', `${name} 应 ST_HOST_UNAVAILABLE`);
    }
});
