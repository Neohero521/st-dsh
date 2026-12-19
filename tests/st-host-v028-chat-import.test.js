// tests/st-host-v028-chat-import.test.js
// v0.28.0 历史会话导入：文件名/格式归一、jsonl 首行校验、json 外部格式识别、
// 导入计划、multipart 表单构造、响应投影、HTTP 错误归一，以及 st_chat_import 执行器
// （mock host.fetch 捕获 FormData 字段、dry_run、open、拒绝路径、群聊边界、无宿主/无 avatar）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeImportFileName, detectImportFormat,
    validateJsonlChat, summarizeJsonl, detectJsonSourceFormat, validateJsonChat,
    planChatImport, buildImportFormData, projectImportResult, projectImportHttpError,
} from '../src/dsh/st-chat-import-read.js';

const JSONL = [
    JSON.stringify({ user_name: 'User', character_name: '爱丽丝', chat_metadata: { imported: true } }),
    JSON.stringify({ name: 'User', is_user: true, mes: '你好，爱丽丝。' }),
    JSON.stringify({ name: '爱丽丝', is_user: false, mes: '你好呀，旅行者。' }),
    JSON.stringify({ name: '爱丽丝', is_system: true, mes: '旁白' }),
].join('\n');

function makeHost(overrides = {}) {
    const calls = [];
    const host = {
        characters: [{ name: '爱丽丝', avatar: 'alice.png' }],
        avatar: 'alice.png',
        name1: 'User',
        name2: '爱丽丝',
        groupId: null,
        openCharacterChat: async (stem) => { calls.push(['open', stem]); return true; },
        getChatFiles: async () => [],
        getRequestHeaders: (opts) => ({ 'X-CSRF-Token': 'tok', ...(opts?.omitContentType ? {} : { 'Content-Type': 'application/json' }) }),
        fetch: async (url, init) => {
            calls.push(['fetch', url, init]);
            const captured = {};
            const body = init?.body;
            if (body && typeof body.get === 'function') {
                for (const key of ['file_type', 'avatar_url', 'user_name', 'character_name']) captured[key] = body.get(key);
                const file = body.get('avatar');
                captured.fileName = file?.name;
                captured.fileType = file?.type;
                captured.fileContent = file ? await file.text() : null;
            }
            host._lastForm = captured;
            if (typeof host._mockResponse === 'function') return host._mockResponse(url, init, captured);
            return {
                ok: true, status: 200,
                json: async () => ({ res: true, fileNames: ['爱丽丝 - 2026-12-19 00-00-00 imported.jsonl'] }),
                text: async () => '{}',
            };
        },
        _calls: calls,
        _lastForm: null,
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

// ---------- 纯函数：文件名与格式 ----------

test('normalizeImportFileName：basename 化/防穿越/补扩展名/限长', () => {
    assert.equal(normalizeImportFileName('C:\\fakepath\\a.jsonl').name, 'a.jsonl');
    assert.equal(normalizeImportFileName('../evil.json').name, 'evil.json');
    assert.equal(normalizeImportFileName('backup').name, 'backup.jsonl');
    assert.equal(normalizeImportFileName('backup.json').ext, 'json');
    assert.equal(normalizeImportFileName('').name, 'imported.jsonl');
    const long = normalizeImportFileName(`${'a'.repeat(130)}.jsonl`);
    assert.ok(long.name.length <= 120, `超长文件名应被截断，实际 ${long.name.length}`);
    assert.ok(long.name.endsWith('.jsonl'));
});

test('detectImportFormat：显式优先、非法回退扩展名、默认 jsonl', () => {
    assert.equal(detectImportFormat('x.jsonl', 'json'), 'json');
    assert.equal(detectImportFormat('x.jsonl', 'bogus'), 'jsonl');
    assert.equal(detectImportFormat('x.json'), 'json');
    assert.equal(detectImportFormat('x'), 'jsonl');
});

// ---------- 纯函数：jsonl 校验 ----------

test('validateJsonlChat：三种合法头字段', () => {
    assert.equal(validateJsonlChat(JSONL).ok, true);
    assert.equal(validateJsonlChat(JSON.stringify({ name: '爱丽丝' })).ok, true);
    assert.equal(validateJsonlChat(JSON.stringify({ chat_metadata: {} })).ok, true);
});

test('validateJsonlChat：空首行/非 JSON/缺头字段均拒绝', () => {
    assert.equal(validateJsonlChat('').error, 'CHAT_IMPORT_JSONL_HEADER_INVALID');
    assert.equal(validateJsonlChat('not-json\n{}').error, 'CHAT_IMPORT_JSONL_HEADER_INVALID');
    assert.equal(validateJsonlChat(JSON.stringify({ foo: 1 })).error, 'CHAT_IMPORT_JSONL_HEADER_MISSING');
});

test('summarizeJsonl：消息分类与坏行收集（不阻断）', () => {
    const withBad = `${JSONL}\n${'{'}bad json`;
    const s = summarizeJsonl(withBad, 'User');
    assert.equal(s.messageLines, 3);
    assert.equal(s.userMessages, 1);
    assert.equal(s.assistantMessages, 1);
    assert.equal(s.systemMessages, 1);
    assert.deepEqual(s.badLines, [5]);
});

// ---------- 纯函数：json 外部格式 ----------

test('detectJsonSourceFormat：五种官方外部格式识别顺序', () => {
    assert.equal(detectJsonSourceFormat({ savedsettings: {} }).key, 'koboldlite');
    assert.equal(detectJsonSourceFormat({ histories: [] }).key, 'cai');
    assert.equal(detectJsonSourceFormat({ data_visible: [] }).key, 'ooba');
    assert.equal(detectJsonSourceFormat({ messages: [] }).key, 'agnai');
    assert.equal(detectJsonSourceFormat({ type: 'risuChat' }).key, 'risu');
    assert.equal(detectJsonSourceFormat({ foo: 1 }), null);
    assert.equal(detectJsonSourceFormat([]), null);
});

test('validateJsonChat：未知格式/非法 JSON 拒绝，合法 Agnai 通过', () => {
    assert.equal(validateJsonChat('{bad').error, 'CHAT_IMPORT_JSON_PARSE');
    assert.equal(validateJsonChat(JSON.stringify({ foo: 1 })).error, 'CHAT_IMPORT_FORMAT_UNSUPPORTED');
    const ok = validateJsonChat(JSON.stringify({ messages: [{ role: 'user' }] }));
    assert.equal(ok.ok, true);
    assert.equal(ok.sourceFormat, 'agnai');
    assert.equal(ok.messageCount, 1);
});

// ---------- 纯函数：导入计划 ----------

test('planChatImport：空内容/超大/缺 avatar 拒绝', () => {
    assert.equal(planChatImport({ content: '' }, { avatar: 'a.png' }).error, 'CHAT_IMPORT_CONTENT_EMPTY');
    assert.equal(planChatImport({ content: 'x'.repeat(2_000_001) }, { avatar: 'a.png' }).error, 'CHAT_IMPORT_TOO_LARGE');
    assert.equal(planChatImport({ content: JSONL }, { avatar: '' }).error, 'CHAT_IMPORT_AVATAR_REQUIRED');
});

test('planChatImport：jsonl 成功计划与默认名/字段', () => {
    const plan = planChatImport({ content: JSONL, file_name: 'b.jsonl' }, { avatar: 'alice.png', characterName: '爱丽丝', userName: 'User' });
    assert.equal(plan.ok, true);
    assert.equal(plan.format, 'jsonl');
    assert.equal(plan.avatarUrl, 'alice.png');
    assert.equal(plan.fields.file_type, 'jsonl');
    assert.equal(plan.fields.avatar_url, 'alice.png');
    assert.equal(plan.file.name, 'b.jsonl');
    assert.ok(plan.byteLength > 0);
    assert.equal(plan.stats.messageLines, 3);
});

test('planChatImport：json 备份计划与名字清洗/默认值', () => {
    const json = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] });
    const plan = planChatImport({ content: json, file_type: 'json', character_name: 'a/b\\c' }, { avatar: 'alice.png' });
    assert.equal(plan.ok, true);
    assert.equal(plan.format, 'json');
    assert.equal(plan.sourceFormat, 'agnai');
    assert.equal(plan.fields.file_type, 'json');
    assert.equal(plan.characterName, 'a_b_c');
    assert.equal(plan.userName, 'User'); // ctx 缺省 → 内置默认
});

// ---------- 纯函数：FormData 与响应投影 ----------

test('buildImportFormData：字段顺序与文件元信息', () => {
    const plan = planChatImport({ content: JSONL, file_name: 'b.jsonl' }, { avatar: 'alice.png', characterName: '爱丽丝', userName: 'User' });
    class MockForm {
        constructor() { this.entries = {}; }
        append(k, v) { this.entries[k] = v; }
    }
    class MockFile {
        constructor(parts, name, opts) { this.parts = parts; this.name = name; this.type = opts.type; }
    }
    const form = buildImportFormData(plan, { FormDataCtor: MockForm, FileCtor: MockFile });
    assert.equal(form.entries.file_type, 'jsonl');
    assert.equal(form.entries.avatar_url, 'alice.png');
    assert.equal(form.entries.user_name, 'User');
    assert.equal(form.entries.character_name, '爱丽丝');
    assert.equal(form.entries.avatar.name, 'b.jsonl');
    assert.equal(form.entries.avatar.type, 'application/x-ndjson');
    assert.deepEqual(form.entries.avatar.parts, [JSONL]);
});

test('projectImportResult：成功投影 fileIds，error/空列表/空响应拒绝', () => {
    const plan = { format: 'jsonl', avatarUrl: 'alice.png', characterName: '爱丽丝' };
    const ok = projectImportResult({ res: true, fileNames: ['A - t imported.jsonl', 'B.jsonl'] }, plan);
    assert.equal(ok.ok, true);
    assert.equal(ok.count, 2);
    assert.deepEqual(ok.fileIds, ['A - t imported', 'B']);
    assert.equal(projectImportResult({ error: true }, plan).error, 'CHAT_IMPORT_REJECTED');
    assert.equal(projectImportResult({ fileNames: [] }, plan).error, 'CHAT_IMPORT_EMPTY_RESULT');
    assert.equal(projectImportResult(null, plan).error, 'CHAT_IMPORT_EMPTY_RESULT');
});

test('projectImportHttpError：状态码归一', () => {
    assert.equal(projectImportHttpError(400, 'x').error, 'CHAT_IMPORT_BAD_REQUEST');
    assert.equal(projectImportHttpError(401).error, 'CHAT_IMPORT_UNAUTHORIZED');
    assert.equal(projectImportHttpError(404).error, 'CHAT_IMPORT_NOT_FOUND');
    assert.equal(projectImportHttpError(500).error, 'CHAT_IMPORT_SERVER_ERROR');
    assert.equal(projectImportHttpError(418).error, 'CHAT_IMPORT_HTTP_ERROR');
});

// ---------- 执行器 ----------

test('st_chat_import：无宿主 → ST_HOST_UNAVAILABLE', async () => {
    const r = await exec('st_chat_import', null, { content: JSONL });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('st_chat_import：群聊边界 → ST_GROUP_CHAT_UNSUPPORTED 且不发请求', async () => {
    const host = makeHost({ groupId: 'g1' });
    const r = await exec('st_chat_import', host, { content: JSONL });
    assert.equal(r.error, 'ST_GROUP_CHAT_UNSUPPORTED');
    assert.equal(host._calls.length, 0);
});

test('st_chat_import：无 avatar → ST_CHARACTER_NOT_FOUND', async () => {
    const host = makeHost({ avatar: null, characters: [] });
    const r = await exec('st_chat_import', host, { content: JSONL });
    assert.equal(r.error, 'ST_CHARACTER_NOT_FOUND');
    assert.equal(host._calls.length, 0);
});

test('st_chat_import：dry_run 只预览不发请求', async () => {
    const host = makeHost();
    const r = await exec('st_chat_import', host, { content: JSONL, dry_run: true });
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    assert.equal(r.format, 'jsonl');
    assert.equal(host._calls.length, 0);
});

test('st_chat_import：成功 jsonl 导入，multipart 字段与返回投影正确', async () => {
    const host = makeHost();
    const r = await exec('st_chat_import', host, { content: JSONL, file_name: 'b.jsonl' });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.imported, true);
    assert.equal(r.count, 1);
    assert.equal(r.fileIds[0], '爱丽丝 - 2026-12-19 00-00-00 imported');
    const fetchCall = host._calls.find((c) => c[0] === 'fetch');
    assert.ok(fetchCall, '应发起 fetch');
    assert.equal(fetchCall[1], '/api/chats/import');
    assert.equal(fetchCall[2].method, 'POST');
    assert.equal(fetchCall[2].headers['X-CSRF-Token'], 'tok');
    assert.equal(host._lastForm.file_type, 'jsonl');
    assert.equal(host._lastForm.avatar_url, 'alice.png');
    assert.equal(host._lastForm.character_name, '爱丽丝');
    assert.equal(host._lastForm.fileName, 'b.jsonl');
    assert.equal(host._lastForm.fileContent, JSONL);
});

test('st_chat_import：open:true 导入后调用 openCharacterChat', async () => {
    const host = makeHost();
    const r = await exec('st_chat_import', host, { content: JSONL, open: true });
    assert.equal(r.ok, true);
    assert.equal(r.opened, '爱丽丝 - 2026-12-19 00-00-00 imported');
    assert.ok(host._calls.some((c) => c[0] === 'open' && c[1] === r.opened));
});

test('st_chat_import：open:true 但宿主无 openCharacterChat → 成功但带 warning', async () => {
    const host = makeHost({ openCharacterChat: undefined });
    const r = await exec('st_chat_import', host, { content: JSONL, open: true });
    assert.equal(r.ok, true);
    assert.ok(/openCharacterChat/.test(r.warning || ''));
});

test('st_chat_import：服务端 {error:true} → CHAT_IMPORT_REJECTED', async () => {
    const host = makeHost({
        _mockResponse: () => ({ ok: true, status: 200, json: async () => ({ error: true }), text: async () => '{"error":true}' }),
    });
    const r = await exec('st_chat_import', host, { content: JSONL });
    assert.equal(r.error, 'CHAT_IMPORT_REJECTED');
});

test('st_chat_import：HTTP 400 → CHAT_IMPORT_BAD_REQUEST', async () => {
    const host = makeHost({
        _mockResponse: () => ({ ok: false, status: 400, json: async () => null, text: async () => 'bad' }),
    });
    const r = await exec('st_chat_import', host, { content: JSONL });
    assert.equal(r.error, 'CHAT_IMPORT_BAD_REQUEST');
});

test('st_chat_import：无 fetch/FormData → ST_HTTP_UNAVAILABLE', async () => {
    const savedFetch = globalThis.fetch;
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    Object.defineProperty(globalThis, 'fetch', { value: undefined, configurable: true, writable: true });
    try {
        const host = makeHost({ fetch: undefined });
        const r = await exec('st_chat_import', host, { content: JSONL });
        assert.equal(r.error, 'ST_HTTP_UNAVAILABLE');
    } finally {
        if (desc) Object.defineProperty(globalThis, 'fetch', desc);
        else delete globalThis.fetch;
    }
});

test('st_chat_import：空内容/超大在发请求前被拦截', async () => {
    const host = makeHost();
    const r1 = await exec('st_chat_import', host, { content: '' });
    assert.equal(r1.error, 'CHAT_IMPORT_CONTENT_EMPTY');
    const r2 = await exec('st_chat_import', host, { content: 'x'.repeat(2_000_001) });
    assert.equal(r2.error, 'CHAT_IMPORT_TOO_LARGE');
    assert.equal(host._calls.length, 0);
});

test('st_chat_import：json 备份走 file_type=json', async () => {
    const host = makeHost();
    const json = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] });
    const r = await exec('st_chat_import', host, { content: json, file_type: 'json' });
    assert.equal(r.ok, true, r.message);
    assert.equal(host._lastForm.file_type, 'json');
    assert.equal(host._lastForm.fileType, 'application/json');
});

test('st_chat_import：内容/格式校验优先于 avatar 解析（无 avatar + 空 content → CONTENT_EMPTY）', async () => {
    const host = makeHost({ avatar: null, characters: [] });
    const r = await exec('st_chat_import', host, { content: '' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'CHAT_IMPORT_CONTENT_EMPTY');
    assert.equal(host._calls.length, 0);
});

test('planChatImport：{{user}} 宏占位用户名/角色名回退内置默认', () => {
    const plan = planChatImport(
        { content: JSONL, user_name: '{{user}}', character_name: '{{char}}' },
        { avatar: 'a.png', userName: '{{user}}', characterName: '{{char}}' },
    );
    assert.equal(plan.ok, true);
    assert.equal(plan.userName, 'User');
    assert.equal(plan.characterName, 'Character');
});
