// tests/st-host-v029-group-chat.test.js
// v0.29.0 群聊会话文件管理：id/文件名归一、内容校验、导入计划/multipart/响应投影、
// 列表投影、群 chats 合并/移除、删除错误归一，以及 st_group_chat_list/import/delete 执行器
// （mock host.fetch 按端点路由 /api/groups/all|edit 与 /api/chats/group/import|info|delete）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeGroupChatId, normalizeGroupChatFileName, validateGroupChatContent,
    planGroupChatImport, buildGroupChatImportFormData, projectGroupChatImportResult,
    projectGroupChatImportHttpError, projectGroupChatInfo, projectGroupChatList,
    mergeGroupChatIntoGroup, removeGroupChatFromGroup, planGroupChatDelete,
    projectGroupChatDeleteHttpError,
} from '../src/dsh/st-group-chat-read.js';

const GROUP_JSONL = [
    JSON.stringify({ name: 'User', is_user: true, mes: '群里大家好' }),
    JSON.stringify({ name: '艾拉', is_user: false, mes: '你好呀' }),
].join('\n');

const GROUPS = [
    { id: 'g1', name: '测试群', chat_id: 'c1', chats: ['c1', 'c2'], members: ['a.png'] },
    { id: 'g2', name: '另一个群', chat_id: null, chats: [] },
];

const jsonResp = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)),
});

function makeHost(overrides = {}) {
    const calls = [];
    const host = {
        groupId: null,
        getRequestHeaders: (opts) => ({ 'X-CSRF-Token': 'tok', ...(opts?.omitContentType ? {} : { 'Content-Type': 'application/json' }) }),
        openGroupChat: async (groupId, chatId) => {
            calls.push(['openGroupChat', groupId, chatId]);
            // 模拟官方 openGroupChat 成功后 editGroup 把 chat_id 写盘（供执行器读盘校验）。
            const target = (host._groups || []).find((x) => String(x.id) === String(groupId));
            if (target) target.chat_id = chatId;
            return true;
        },
        fetch: async (url, init) => {
            calls.push(['fetch', url, init]);
            const body = init?.body;
            if (body && typeof body.get === 'function') {
                const captured = {};
                const file = body.get('avatar');
                captured.fileName = file?.name;
                captured.fileType = file?.type;
                captured.fileContent = file ? await file.text() : null;
                host._lastForm = captured;
            } else if (typeof body === 'string') {
                try { host._lastJsonBody = JSON.parse(body); } catch { host._lastJsonBody = body; }
            }
            if (typeof host._route === 'function') return host._route(url, init, host);
            if (url === '/api/groups/all') return jsonResp(host._groups || GROUPS);
            if (url === '/api/groups/edit') return jsonResp({ ok: true });
            if (url === '/api/chats/group/import') return jsonResp({ res: '2026-12-19@12h00m00s000ms' });
            if (url === '/api/chats/group/info') {
                return jsonResp({ file_id: host._infoId || 'c1', file_name: `${host._infoId || 'c1'}.jsonl`, chat_items: 3, mes: '末条消息', last_mes: 1700000000000, file_size: '1.2 KB' });
            }
            if (url === '/api/chats/group/delete') return jsonResp({ ok: true });
            return jsonResp({ error: 'not found' }, 404);
        },
        _calls: calls,
        _lastForm: null,
        _lastJsonBody: null,
        // 每个 host 独立深拷贝，避免 open mock 写 chat_id 污染共享 GROUPS 影响后续 delete 用例。
        _groups: GROUPS.map((g) => ({ ...g, chats: [...(g.chats || [])] })),
        ...overrides,
    };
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

// ---------- 纯函数：id / 文件名 ----------

test('normalizeGroupChatId：stem/带后缀/basename 防穿越/非法字符/超长', () => {
    assert.equal(normalizeGroupChatId('2026-12-19@11h55m54s058ms').id, '2026-12-19@11h55m54s058ms');
    assert.equal(normalizeGroupChatId('abc.jsonl').id, 'abc');
    assert.equal(normalizeGroupChatId('C:\\fakepath\\a.jsonl').id, 'a');
    assert.equal(normalizeGroupChatId('../evil').id, 'evil'); // basename 剥离 ../ 穿越段
    assert.equal(normalizeGroupChatId('a/b').id, 'b');
    assert.equal(normalizeGroupChatId('a/b!').error, 'GROUP_CHAT_ID_INVALID'); // 末段仍含非法字符
    assert.equal(normalizeGroupChatId('').error, 'GROUP_CHAT_ID_INVALID');
    assert.equal(normalizeGroupChatId('bad id!').error, 'GROUP_CHAT_ID_INVALID');
    const long = normalizeGroupChatId('a'.repeat(200));
    assert.equal(long.ok, true);
    assert.ok(long.id.length <= 128);
});

test('normalizeGroupChatFileName：补 .jsonl/保留/basename/空默认', () => {
    assert.equal(normalizeGroupChatFileName('b.jsonl'), 'b.jsonl');
    assert.equal(normalizeGroupChatFileName('backup'), 'backup.jsonl');
    assert.equal(normalizeGroupChatFileName('../x.jsonl'), 'x.jsonl');
    assert.equal(normalizeGroupChatFileName(''), 'group-chat.jsonl');
    assert.ok(normalizeGroupChatFileName('a'.repeat(200) + '.jsonl').length <= 132);
});

// ---------- 纯函数：内容校验与计划 ----------

test('validateGroupChatContent：非空/超大/不强制 JSON/行数', () => {
    assert.equal(validateGroupChatContent('').error, 'GROUP_CHAT_CONTENT_EMPTY');
    assert.equal(validateGroupChatContent('   ').error, 'GROUP_CHAT_CONTENT_EMPTY');
    assert.equal(validateGroupChatContent('x'.repeat(2_000_001)).error, 'GROUP_CHAT_CONTENT_TOO_LARGE');
    const plain = validateGroupChatContent('随便一段纯文本，群端点原样落盘\n第二行');
    assert.equal(plain.ok, true);
    assert.equal(plain.lineCount, 2);
});

test('planGroupChatImport：成功计划与 groupKey/open 透传', () => {
    const plan = planGroupChatImport({ content: GROUP_JSONL, file_name: 'b.jsonl', group_id: 'g1', open: true });
    assert.equal(plan.ok, true);
    assert.equal(plan.fileName, 'b.jsonl');
    assert.equal(plan.groupKey, 'g1');
    assert.equal(plan.open, true);
    assert.equal(plan.file.mime, 'application/x-ndjson');
    assert.ok(plan.byteLength > 0);
    assert.equal(plan.lineCount, 2);
    assert.equal(planGroupChatImport({ content: '' }).error, 'GROUP_CHAT_CONTENT_EMPTY');
});

test('buildGroupChatImportFormData：仅 avatar 字段且文件元信息正确', () => {
    const plan = planGroupChatImport({ content: GROUP_JSONL, file_name: 'b.jsonl' });
    class MockForm {
        constructor() { this.entries = {}; }
        append(k, v) { this.entries[k] = v; }
    }
    class MockFile {
        constructor(parts, name, opts) { this.parts = parts; this.name = name; this.type = opts.type; }
    }
    const form = buildGroupChatImportFormData(plan, { FormDataCtor: MockForm, FileCtor: MockFile });
    assert.deepEqual(Object.keys(form.entries), ['avatar']);
    assert.equal(form.entries.avatar.name, 'b.jsonl');
    assert.equal(form.entries.avatar.type, 'application/x-ndjson');
    assert.deepEqual(form.entries.avatar.parts, [GROUP_JSONL]);
});

// ---------- 纯函数：响应投影 ----------

test('projectGroupChatImportResult：res 优先/fileNames 兜底/异常拒绝', () => {
    const ok = projectGroupChatImportResult({ res: '2026-12-19@12h00m00s000ms' });
    assert.equal(ok.ok, true);
    assert.equal(ok.chatId, '2026-12-19@12h00m00s000ms');
    assert.equal(ok.fileName, '2026-12-19@12h00m00s000ms.jsonl');
    const fallback = projectGroupChatImportResult({ fileNames: ['abc.jsonl'] });
    assert.equal(fallback.chatId, 'abc');
    assert.equal(projectGroupChatImportResult({ error: true }).error, 'GROUP_CHAT_IMPORT_REJECTED');
    assert.equal(projectGroupChatImportResult({}).error, 'GROUP_CHAT_IMPORT_EMPTY_RESULT');
    assert.equal(projectGroupChatImportResult(null).error, 'GROUP_CHAT_IMPORT_EMPTY_RESULT');
});

test('projectGroupChatImportHttpError：状态码归一', () => {
    assert.equal(projectGroupChatImportHttpError(400).error, 'GROUP_CHAT_IMPORT_BAD_REQUEST');
    assert.equal(projectGroupChatImportHttpError(401).error, 'GROUP_CHAT_IMPORT_UNAUTHORIZED');
    assert.equal(projectGroupChatImportHttpError(404).error, 'GROUP_CHAT_IMPORT_NOT_FOUND');
    assert.equal(projectGroupChatImportHttpError(500).error, 'GROUP_CHAT_IMPORT_SERVER_ERROR');
    assert.equal(projectGroupChatImportHttpError(418).error, 'GROUP_CHAT_IMPORT_HTTP_ERROR');
});

test('projectGroupChatInfo：完整投影/缺 id/null', () => {
    const info = projectGroupChatInfo({ file_id: 'c1', file_name: 'c1.jsonl', chat_items: 4, mes: '末条', last_mes: 1, file_size: '2 KB' });
    assert.equal(info.id, 'c1');
    assert.equal(info.messageCount, 4);
    assert.equal(info.lastMessagePreview, '末条');
    assert.equal(projectGroupChatInfo({ chat_items: 1 }), null);
    assert.equal(projectGroupChatInfo(null), null);
});

test('projectGroupChatList：current 标记与 info 合并/空 chats/无效群', () => {
    const list = projectGroupChatList(GROUPS[0], {
        c1: { id: 'c1', messageCount: 3, lastMessagePreview: 'hi', fileSize: '1 KB' },
    });
    assert.equal(list.ok, true);
    assert.equal(list.groupId, 'g1');
    assert.equal(list.currentChatId, 'c1');
    assert.equal(list.count, 2);
    assert.equal(list.chats[0].current, true);
    assert.equal(list.chats[0].messageCount, 3);
    assert.equal(list.chats[1].current, false);
    const empty = projectGroupChatList(GROUPS[1]);
    assert.equal(empty.count, 0);
    assert.equal(projectGroupChatList(null).error, 'GROUP_CHAT_LIST_NO_GROUP');
});

test('mergeGroupChatIntoGroup：新增去重且不改原对象', () => {
    const g = { chats: ['a'] };
    const added = mergeGroupChatIntoGroup(g, 'b');
    assert.equal(added.added, true);
    assert.deepEqual(added.chats, ['a', 'b']);
    assert.deepEqual(g.chats, ['a']);
    const dup = mergeGroupChatIntoGroup(g, 'a');
    assert.equal(dup.added, false);
    assert.deepEqual(dup.chats, ['a']);
});

test('removeGroupChatFromGroup：移除/不存在/不改原对象', () => {
    const g = { chats: ['a', 'b'] };
    const removed = removeGroupChatFromGroup(g, 'a');
    assert.equal(removed.removed, true);
    assert.deepEqual(removed.chats, ['b']);
    assert.deepEqual(g.chats, ['a', 'b']);
    const none = removeGroupChatFromGroup(g, 'zzz');
    assert.equal(none.removed, false);
});

test('planGroupChatDelete：合法/非法/allow_missing', () => {
    assert.equal(planGroupChatDelete({ id: 'c1.jsonl' }).id, 'c1');
    assert.equal(planGroupChatDelete({ chat_id: 'c2' }).id, 'c2');
    assert.equal(planGroupChatDelete({ id: 'bad!' }).error, 'GROUP_CHAT_ID_INVALID');
    assert.equal(planGroupChatDelete({ id: 'c1', allow_missing: true }).allowMissing, true);
});

test('projectGroupChatDeleteHttpError：400 幂等/严格/其他状态', () => {
    const allow = projectGroupChatDeleteHttpError(400, 'no file', { allowMissing: true, id: 'c1' });
    assert.equal(allow.ok, true);
    assert.equal(allow.missing, true);
    assert.equal(projectGroupChatDeleteHttpError(400, 'x', { allowMissing: false }).error, 'GROUP_CHAT_DELETE_FAILED');
    assert.equal(projectGroupChatDeleteHttpError(404).error, 'GROUP_CHAT_DELETE_NOT_FOUND');
    assert.equal(projectGroupChatDeleteHttpError(500).error, 'GROUP_CHAT_DELETE_SERVER_ERROR');
});

// ---------- 执行器：list ----------

test('st_group_chat_list：无宿主 → ST_HOST_UNAVAILABLE', async () => {
    const r = await exec('st_group_chat_list', null, { id: 'g1' });
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('st_group_chat_list：缺省当前群，仅列 id 不请求 info', async () => {
    const host = makeHost({ groupId: 'g1' });
    const r = await exec('st_group_chat_list', host, {});
    assert.equal(r.ok, true, r.message);
    assert.equal(r.groupId, 'g1');
    assert.equal(r.count, 2);
    assert.equal(r.chats[0].current, true);
    assert.equal(r.infoErrors, 0);
    assert.ok(!host._calls.some((c) => c[1] === '/api/chats/group/info'));
});

test('st_group_chat_list：with_info 逐个合并 /group/info', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_list', host, { id: 'g1', with_info: true });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.chats[0].messageCount, 3);
    assert.equal(r.chats[0].lastMessagePreview, '末条消息');
    assert.equal(r.infoErrors, 0);
    assert.equal(host._calls.filter((c) => c[1] === '/api/chats/group/info').length, 2);
});

test('st_group_chat_list：群不存在/重名/无定位', async () => {
    const host = makeHost();
    const nf = await exec('st_group_chat_list', host, { id: 'nope' });
    assert.equal(nf.error, 'GROUP_NOT_FOUND');
    const amb = makeHost({ _groups: [
        { id: 'g1', name: '同名', chats: [] },
        { id: 'g2', name: '同名', chats: [] },
    ] });
    const ar = await exec('st_group_chat_list', amb, { name: '同名' });
    assert.equal(ar.error, 'GROUP_AMBIGUOUS');
    const noKey = await exec('st_group_chat_list', makeHost({ groupId: null }), {});
    assert.equal(noKey.error, 'GROUP_LOCATOR_REQUIRED');
});

// ---------- 执行器：import ----------

test('st_group_chat_import：无宿主', async () => {
    const r = await exec('st_group_chat_import', null, { content: GROUP_JSONL });
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('st_group_chat_import：dry_run 不发请求', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, dry_run: true });
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    assert.equal(r.lineCount, 2);
    assert.equal(host._calls.length, 0);
});

test('st_group_chat_import：成功 multipart，仅 avatar 字段并投影 chatId', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, file_name: 'b.jsonl' });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.imported, true);
    assert.equal(r.chatId, '2026-12-19@12h00m00s000ms');
    assert.equal(r.fileName, '2026-12-19@12h00m00s000ms.jsonl');
    const call = host._calls.find((c) => c[1] === '/api/chats/group/import');
    assert.ok(call);
    assert.equal(call[2].method, 'POST');
    assert.equal(host._lastForm.fileName, 'b.jsonl');
    assert.equal(host._lastForm.fileType, 'application/x-ndjson');
    assert.equal(host._lastForm.fileContent, GROUP_JSONL);
    assert.equal(r.linked, false);
});

test('st_group_chat_import：带 group_id 关联群 chats 并 /edit 写回', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, group_id: 'g1' });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.linked, true);
    assert.equal(r.groupId, 'g1');
    assert.deepEqual(host._lastJsonBody.chats, ['c1', 'c2', '2026-12-19@12h00m00s000ms']);
    assert.ok(host._calls.some((c) => c[1] === '/api/groups/edit'));
});

test('st_group_chat_import：群不存在时文件成功但带 warning 且不 /edit', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, group_id: 'nope' });
    assert.equal(r.ok, true);
    assert.equal(r.linked, false);
    assert.match(r.warning || '', /未找到群/);
    assert.ok(!host._calls.some((c) => c[1] === '/api/groups/edit'));
});

test('st_group_chat_import：open:true 关联后调用 host.openGroupChat', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, group_id: 'g1', open: true });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.opened, '2026-12-19@12h00m00s000ms');
    assert.ok(host._calls.some((c) => c[0] === 'openGroupChat' && c[1] === 'g1' && c[2] === r.chatId));
});

test('st_group_chat_import：open:true 但未关联群 → warning 不打开', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, open: true });
    assert.equal(r.ok, true);
    assert.match(r.warning || '', /open:true/);
    assert.ok(!host._calls.some((c) => c[0] === 'openGroupChat'));
});

test('st_group_chat_import：open 调用但 chat_id 未写盘（守卫静默 return）→ 不谎报 opened 并 warning', async () => {
    const host = makeHost({
        openGroupChat: async () => true, // 模拟官方 !includes 守卫静默 return，不写 chat_id
        _route: (url) => {
            if (url === '/api/groups/all') return jsonResp(GROUPS); // 固定 chat_id=c1
            if (url === '/api/chats/group/import') return jsonResp({ res: 'chat-open-2' });
            if (url === '/api/groups/edit') return jsonResp({ ok: true });
            return jsonResp({ ok: true });
        },
    });
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, group_id: 'g1', open: true });
    assert.equal(r.ok, true);
    assert.equal(r.linked, true);
    assert.equal(r.opened, undefined);
    assert.match(r.warning || '', /chat_id 未切换/);
});

test('st_group_chat_import：无 host.openGroupChat 时经 groupModule 先 getGroups 刷新再打开', async () => {
    const modCalls = [];
    const host = makeHost({
        openGroupChat: undefined, // 强制走动态模块分支
        groupModule: {
            getGroups: async () => { modCalls.push('getGroups'); return true; },
            openGroupChat: async (groupId, chatId) => {
                modCalls.push(['modOpen', groupId, chatId]);
                const target = (host._groups || []).find((x) => String(x.id) === String(groupId));
                if (target) target.chat_id = chatId;
                return true;
            },
        },
    });
    const r = await exec('st_group_chat_import', host, { content: GROUP_JSONL, group_id: 'g1', open: true });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.opened, '2026-12-19@12h00m00s000ms');
    assert.ok(modCalls.includes('getGroups'));
    assert.ok(modCalls.some((c) => Array.isArray(c) && c[0] === 'modOpen' && c[2] === r.opened));
});

test('st_group_chat_import：服务端 error:true / HTTP 400 拒绝', async () => {
    const h1 = makeHost({ _route: () => jsonResp({ error: true }) });
    const r1 = await exec('st_group_chat_import', h1, { content: GROUP_JSONL });
    assert.equal(r1.error, 'GROUP_CHAT_IMPORT_REJECTED');
    const h2 = makeHost({ _route: () => jsonResp('bad', 400) });
    const r2 = await exec('st_group_chat_import', h2, { content: GROUP_JSONL });
    assert.equal(r2.error, 'GROUP_CHAT_IMPORT_BAD_REQUEST');
});

test('st_group_chat_import：空内容在发请求前拦截', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_import', host, { content: '' });
    assert.equal(r.error, 'GROUP_CHAT_CONTENT_EMPTY');
    assert.equal(host._calls.length, 0);
});

// ---------- 执行器：delete ----------

test('st_group_chat_delete：无宿主', async () => {
    const r = await exec('st_group_chat_delete', null, { id: 'c1' });
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('st_group_chat_delete：成功并从群 chats 移除引用', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_delete', host, { id: 'c2.jsonl', group_id: 'g1' });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.deleted, true);
    assert.equal(r.removedFromGroup, true);
    assert.equal(r.id, 'c2');
    const delCall = host._calls.find((c) => c[1] === '/api/chats/group/delete');
    assert.ok(delCall);
    assert.deepEqual(delCall[2].body && JSON.parse(delCall[2].body), { id: 'c2' });
    assert.deepEqual(host._lastJsonBody.chats, ['c1']);
});

test('st_group_chat_delete：allow_missing 对 HTTP 400 幂等成功', async () => {
    const host = makeHost({ _route: (url) => (url === '/api/chats/group/delete' ? jsonResp('no file', 400) : jsonResp({ ok: true })) });
    const r = await exec('st_group_chat_delete', host, { id: 'ghost', allow_missing: true });
    assert.equal(r.ok, true);
    assert.equal(r.missing, true);
    assert.equal(r.deleted, true);
});

test('st_group_chat_delete：严格模式 HTTP 400 报错', async () => {
    const host = makeHost({ _route: (url) => (url === '/api/chats/group/delete' ? jsonResp('no file', 400) : jsonResp({ ok: true })) });
    const r = await exec('st_group_chat_delete', host, { id: 'ghost' });
    assert.equal(r.error, 'GROUP_CHAT_DELETE_FAILED');
});

test('st_group_chat_delete：传 group 但群不存在 → 先报错且不发删除', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_delete', host, { id: 'c1', group_id: 'nope' });
    assert.equal(r.error, 'GROUP_NOT_FOUND');
    assert.ok(!host._calls.some((c) => c[1] === '/api/chats/group/delete'));
});

test('st_group_chat_delete：删当前打开会话带切换警告', async () => {
    const host = makeHost();
    const r = await exec('st_group_chat_delete', host, { id: 'c1', group_id: 'g1' });
    assert.equal(r.ok, true);
    assert.match(r.warning || '', /当前打开/);
});
