// tests/st-host-v032-extensions.test.js
// v0.32.0 扩展程序管理：纯函数层 + st_extension_* 工具注册/执行。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeExtensionName, extensionNameKey, isThirdPartyName, extensionFolderName,
    resolveExtensionType, findExtension, maskExtensionSettings, pickExtensionSettings,
    projectExtensionSummary, projectExtensionList, projectExtensionRead,
    buildEnablePlan, buildDisablePlan, normalizeExtensionInstallArgs, buildInstallRequest,
    projectInstallResult, buildExtensionActionRequest, assertThirdPartyForMutation,
    projectUpdateResult, projectDeleteResult,
} from '../src/dsh/st-extension-read.js';

// ---------- 宿主 mock ----------
function makeHost(overrides = {}) {
    const extensionSettings = overrides.extensionSettings !== undefined ? overrides.extensionSettings : {
        apiUrl: 'http://example',
        apiKey: 'secret-key',
        autoConnect: false,
        notifyUpdates: false,
        disabledExtensions: ['regex'],
        'third-party/st-dsh': { enabled: true, apiKey: 'ext-secret', note: 'keep-me' },
    };
    const host = {
        extensionSettings,
        extension_settings: extensionSettings,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
        getRequestHeaders: overrides.getRequestHeaders || (() => ({ 'X-CSRF-Token': 'test-token' })),
    };
    if (overrides.extensionsModule) host.extensionsModule = overrides.extensionsModule;
    return host;
}

function makeExtModule(overrides = {}) {
    const names = overrides.names || ['third-party/st-dsh', 'regex'];
    const manifests = overrides.manifests || {
        'third-party/st-dsh': { display_name: 'DSH', version: '0.32.0', author: 'Neo', description: 'dsh extension' },
        regex: { display_name: 'Regex', version: '1.0.0' },
    };
    return {
        extensionNames: names,
        getExtensionManifest: (n) => manifests[n] || null,
        enableExtension: overrides.enableExtension || (async () => {}),
        disableExtension: overrides.disableExtension || (async () => {}),
    };
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args = {}) {
    return setup(host).get(tool).execute(args);
}

let origFetch;
beforeEach(() => { origFetch = globalThis.fetch; });
afterEach(() => { globalThis.fetch = origFetch; });
function mockFetch(handler) {
    globalThis.fetch = async (url, init) => handler(String(url), init);
}
function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
        async json() { return body; },
    };
}

const EXTENSION_TOOLS = [
    'st_extension_list', 'st_extension_read', 'st_extension_discover',
    'st_extension_set_enabled', 'st_extension_install', 'st_extension_update', 'st_extension_delete',
];

// ---------- 纯函数：名称 ----------
test('normalizeExtensionName 接受短名/带前缀名，拒绝穿越与非法字符', () => {
    assert.equal(normalizeExtensionName('st-dsh').ok, true);
    assert.equal(normalizeExtensionName('third-party/st-dsh').ok, true);
    assert.equal(normalizeExtensionName('a.b_c-1').ok, true);
    assert.equal(normalizeExtensionName('').ok, false);
    assert.equal(normalizeExtensionName('../x').ok, false);
    assert.equal(normalizeExtensionName('a\\b').ok, false);
    assert.equal(normalizeExtensionName('a//b').ok, false);
    assert.equal(normalizeExtensionName('a\u0000b').ok, false);
    assert.equal(normalizeExtensionName('bad name!').ok, false);
});

test('extensionNameKey 去重音小写；third-party 判定与短名提取', () => {
    assert.equal(extensionNameKey('  Third-Party/Élise '), 'third-party/elise');
    assert.equal(isThirdPartyName('third-party/st-dsh'), true);
    assert.equal(isThirdPartyName('regex'), false);
    assert.equal(extensionFolderName('third-party/st-dsh'), 'st-dsh');
    assert.equal(extensionFolderName('regex'), 'regex');
});

test('resolveExtensionType 显式类型优先，否则按前缀推断', () => {
    assert.equal(resolveExtensionType('third-party/x', 'global'), 'global');
    assert.equal(resolveExtensionType('third-party/x'), 'local');
    assert.equal(resolveExtensionType('regex'), 'system');
});

test('findExtension 支持精确/短名前缀/重音/歧义/缺失', () => {
    const cands = ['third-party/st-dsh', 'regex'];
    assert.equal(findExtension(cands, 'st-dsh').name, 'third-party/st-dsh');
    assert.equal(findExtension(cands, 'third-party/st-dsh').matchType, 'exact');
    assert.equal(findExtension(cands, 'ST-DSH').name, 'third-party/st-dsh');
    assert.equal(findExtension(cands, 'nope').status, 'not_found');
    assert.equal(findExtension(cands, '').status, 'missing_locator');
    const amb = findExtension(['a', 'third-party/a'], 'a');
    assert.equal(amb.status, 'ambiguous');
});

// ---------- 纯函数：设置脱敏与投影 ----------
test('maskExtensionSettings 递归脱敏敏感键，保留普通键', () => {
    const out = maskExtensionSettings({ apiKey: 'k', token: 't', note: 'keep', nested: { secret: 's', ok: 1 } });
    assert.equal(out.apiKey, '***');
    assert.equal(out.token, '***');
    assert.equal(out.note, 'keep');
    assert.equal(out.nested.secret, '***');
    assert.equal(out.nested.ok, 1);
});

test('pickExtensionSettings 兼容规范名与短名键', () => {
    const es = { 'third-party/st-dsh': { a: 1 }, 'st-dsh': { b: 2 } };
    assert.deepEqual(pickExtensionSettings(es, 'third-party/st-dsh'), { a: 1 });
    assert.deepEqual(pickExtensionSettings(es, 'st-dsh'), { b: 2 });
    assert.equal(pickExtensionSettings(es, 'nope'), null);
});

test('projectExtensionSummary 合并 disabled/manifest/类型', () => {
    const s = projectExtensionSummary({ type: 'local', name: 'third-party/st-dsh' }, {
        disabledExtensions: ['regex'],
        manifests: { 'third-party/st-dsh': { display_name: 'DSH', version: '0.32.0', author: 'Neo' } },
    });
    assert.equal(s.name, 'third-party/st-dsh');
    assert.equal(s.type, 'local');
    assert.equal(s.thirdParty, true);
    assert.equal(s.enabled, true);
    assert.equal(s.displayName, 'DSH');
    assert.equal(s.version, '0.32.0');
    const off = projectExtensionSummary('regex', { disabledExtensions: ['regex'], manifests: {} });
    assert.equal(off.enabled, false);
    assert.equal(off.type, 'system');
});

test('projectExtensionList 第三方优先排序并统计启用/禁用', () => {
    const r = projectExtensionList(
        [{ type: 'system', name: 'regex' }, { type: 'local', name: 'third-party/zeta' }, { type: 'global', name: 'third-party/alpha' }],
        { disabledExtensions: ['regex'], manifests: {} },
    );
    assert.equal(r.count, 3);
    assert.equal(r.enabledCount, 2);
    assert.equal(r.disabledCount, 1);
    assert.equal(r.extensions[0].name, 'third-party/alpha');
    assert.equal(r.extensions[1].name, 'third-party/zeta');
    assert.equal(r.extensions[2].name, 'regex');
});

test('projectExtensionRead 含 manifest 白名单与脱敏设置', () => {
    const r = projectExtensionRead('third-party/st-dsh', {
        type: 'local',
        manifest: { display_name: 'DSH', version: '1', author: 'a', evil: 'drop' },
        extensionSettings: { 'third-party/st-dsh': { apiKey: 'k', note: 'n' } },
        disabledExtensions: [],
    });
    assert.equal(r.manifest.display_name, 'DSH');
    assert.equal(r.manifest.evil, undefined);
    assert.equal(r.settings.apiKey, '***');
    assert.equal(r.settings.note, 'n');
    assert.equal(r.settingsPresent, true);
});

// ---------- 纯函数：启停计划 ----------
test('buildEnablePlan 移除禁用项，已启用为 noop', () => {
    const p = buildEnablePlan(['third-party/st-dsh', 'regex'], 'third-party/st-dsh');
    assert.equal(p.ok, true);
    assert.deepEqual(p.nextDisabled, ['regex']);
    assert.equal(p.removed, 1);
    assert.equal(p.noop, false);
    const noop = buildEnablePlan(['regex'], 'third-party/st-dsh');
    assert.equal(noop.noop, true);
});

test('buildDisablePlan 追加去重，已禁用为 noop', () => {
    const p = buildDisablePlan(['regex'], 'third-party/st-dsh');
    assert.deepEqual(p.nextDisabled, ['regex', 'third-party/st-dsh']);
    assert.equal(p.added, 1);
    assert.equal(p.noop, false);
    const noop = buildDisablePlan(['third-party/st-dsh'], 'third-party/st-dsh');
    assert.equal(noop.noop, true);
    assert.deepEqual(noop.nextDisabled, ['third-party/st-dsh']);
});

// ---------- 纯函数：安装 ----------
test('normalizeExtensionInstallArgs 校验 URL/分支/global', () => {
    const ok = normalizeExtensionInstallArgs({ url: 'https://github.com/x/y.git', global: true, branch: 'main' });
    assert.equal(ok.ok, true);
    assert.equal(ok.url, 'https://github.com/x/y.git');
    assert.equal(ok.global, true);
    assert.equal(ok.branch, 'main');
    assert.equal(normalizeExtensionInstallArgs({ url: 'ftp://x/y' }).ok, false);
    assert.equal(normalizeExtensionInstallArgs({ url: 'not-a-url' }).ok, false);
    assert.equal(normalizeExtensionInstallArgs({ url: 'https://x/y', branch: '../bad' }).ok, false);
    assert.equal(normalizeExtensionInstallArgs({ url: '' }).error, 'EXTENSION_URL_REQUIRED');
});

test('buildInstallRequest 输出服务端契约体', () => {
    const req = buildInstallRequest({ url: 'https://x/y.git', global: false, branch: '' });
    assert.deepEqual(req, { url: 'https://x/y.git', global: false, branch: '' });
});

test('projectInstallResult 成功投影与 403/409/400/500 错误码', () => {
    const ok = projectInstallResult(200, { display_name: 'X', version: '1', author: 'a', folderName: 'x', extensionPath: '/p/x' }, '');
    assert.equal(ok.ok, true);
    assert.equal(ok.installed, true);
    assert.equal(ok.folderName, 'x');
    assert.equal(projectInstallResult(409, null, 'Directory already exists').error, 'EXTENSION_ALREADY_EXISTS');
    assert.equal(projectInstallResult(403, null, 'Forbidden').error, 'EXTENSION_INSTALL_FORBIDDEN');
    assert.equal(projectInstallResult(400, null, 'bad url').error, 'EXTENSION_INSTALL_BAD_REQUEST');
    assert.equal(projectInstallResult(500, null, 'err').error, 'EXTENSION_INSTALL_SERVER_ERROR');
});

// ---------- 纯函数：更新/删除请求与结果 ----------
test('buildExtensionActionRequest 转短名并按类型定 global', () => {
    assert.deepEqual(buildExtensionActionRequest('third-party/st-dsh', 'local'), { extensionName: 'st-dsh', global: false });
    assert.deepEqual(buildExtensionActionRequest('third-party/st-dsh', 'global'), { extensionName: 'st-dsh', global: true });
    assert.deepEqual(buildExtensionActionRequest('st-dsh', 'global'), { extensionName: 'st-dsh', global: true });
});

test('assertThirdPartyForMutation 保护 system 扩展', () => {
    assert.equal(assertThirdPartyForMutation('regex', 'system').ok, false);
    assert.equal(assertThirdPartyForMutation('third-party/x', 'local').ok, true);
    assert.equal(assertThirdPartyForMutation('third-party/x', 'global').type, 'global');
});

test('projectUpdateResult 区分最新/已更新与 404/403', () => {
    const up = projectUpdateResult(200, { isUpToDate: false, shortCommitHash: 'abc1234', extensionPath: '/p', remoteUrl: 'u' }, '', 'third-party/x');
    assert.equal(up.ok, true);
    assert.equal(up.updated, true);
    assert.equal(up.shortCommitHash, 'abc1234');
    const latest = projectUpdateResult(200, { isUpToDate: true, shortCommitHash: 'deadbee' }, '', 'x');
    assert.equal(latest.isUpToDate, true);
    assert.equal(projectUpdateResult(404, null, 'no dir', 'x').error, 'EXTENSION_NOT_FOUND_ON_DISK');
    assert.equal(projectUpdateResult(403, null, 'forbidden', 'x').error, 'EXTENSION_GLOBAL_FORBIDDEN');
});

test('projectDeleteResult 成功为纯文本，失败映射错误码', () => {
    const ok = projectDeleteResult(200, 'Extension has been deleted at /p', 'third-party/x');
    assert.equal(ok.ok, true);
    assert.equal(ok.deleted, true);
    assert.equal(ok.message.includes('deleted'), true);
    assert.equal(projectDeleteResult(404, 'missing', 'x').error, 'EXTENSION_NOT_FOUND_ON_DISK');
});

// ---------- 工具层：list/read/discover ----------
test('st_extension_list module 通道：计数/排序/启用状态', async () => {
    const host = makeHost({ extensionsModule: makeExtModule() });
    const r = await exec('st_extension_list', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.source, 'module');
    assert.equal(r.count, 2);
    assert.equal(r.enabledCount, 1);
    assert.equal(r.disabledCount, 1);
    assert.equal(r.extensions[0].name, 'third-party/st-dsh');
    assert.equal(r.extensions[0].enabled, true);
    assert.equal(r.extensions[1].name, 'regex');
    assert.equal(r.extensions[1].enabled, false);
});

test('st_extension_list discover 降级通道', async () => {
    mockFetch(async (url) => {
        assert.equal(url, '/api/extensions/discover');
        return jsonResponse(200, [{ type: 'system', name: 'regex' }, { type: 'local', name: 'third-party/st-dsh' }]);
    });
    const host = makeHost();
    const r = await exec('st_extension_list', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.source, 'discover');
    assert.equal(r.count, 2);
});

test('st_extension_list include_settings 脱敏', async () => {
    const host = makeHost({ extensionsModule: makeExtModule() });
    const r = await exec('st_extension_list', host, { include_settings: true });
    assert.equal(r.ok, true);
    const dsh = r.extensions.find((e) => e.name === 'third-party/st-dsh');
    assert.equal(dsh.settings.apiKey, '***');
    assert.equal(dsh.settings.note, 'keep-me');
});

test('st_extension_list 无目录返回 ST_EXTENSION_UNAVAILABLE', async () => {
    mockFetch(async () => jsonResponse(500, 'err'));
    const host = makeHost({ getRequestHeaders: () => ({}) });
    const r = await exec('st_extension_list', host, {});
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_EXTENSION_UNAVAILABLE');
});

test('st_extension_read 按短名读详情并脱敏', async () => {
    const host = makeHost({ extensionsModule: makeExtModule() });
    const r = await exec('st_extension_read', host, { name: 'st-dsh' });
    assert.equal(r.ok, true);
    assert.equal(r.extension.name, 'third-party/st-dsh');
    assert.equal(r.extension.displayName, 'DSH');
    assert.equal(r.extension.enabled, true);
    assert.equal(r.extension.settings.apiKey, '***');
});

test('st_extension_read 未找到/缺定位', async () => {
    const host = makeHost({ extensionsModule: makeExtModule() });
    assert.equal((await exec('st_extension_read', host, { name: 'nope' })).error, 'EXTENSION_NOT_FOUND');
    assert.equal((await exec('st_extension_read', host, {})).error, 'EXTENSION_LOCATOR_REQUIRED');
});

test('st_extension_discover 直连服务端扫描', async () => {
    mockFetch(async (url) => {
        assert.equal(url, '/api/extensions/discover');
        return jsonResponse(200, [{ type: 'global', name: 'third-party/g' }]);
    });
    const host = makeHost();
    const r = await exec('st_extension_discover', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(r.extensions[0].name, 'third-party/g');
});

// ---------- 工具层：set_enabled ----------
test('st_extension_set_enabled 启用走官方模块并透传 reload', async () => {
    let called = null;
    const mod = makeExtModule({ enableExtension: async (name, reload) => { called = { name, reload }; } });
    const host = makeHost({ extensionsModule: mod, extensionSettings: { disabledExtensions: ['third-party/st-dsh', 'regex'] } });
    const r = await exec('st_extension_set_enabled', host, { id: 'st-dsh', enabled: true, reload: true });
    assert.equal(r.ok, true);
    assert.equal(r.changed, true);
    assert.equal(r.via, 'module');
    assert.equal(called.name, 'third-party/st-dsh');
    assert.equal(called.reload, true);
});

test('st_extension_set_enabled 禁用走官方模块（reload=false）', async () => {
    let called = null;
    const mod = makeExtModule({ disableExtension: async (name, reload) => { called = { name, reload }; } });
    const host = makeHost({ extensionsModule: mod });
    const r = await exec('st_extension_set_enabled', host, { name: 'st-dsh', enabled: false });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'module');
    assert.equal(called.name, 'third-party/st-dsh');
    assert.equal(called.reload, false);
});

test('st_extension_set_enabled 模块不可用降级直写 disabledExtensions', async () => {
    mockFetch(async () => jsonResponse(200, [{ type: 'local', name: 'third-party/st-dsh' }]));
    const host = makeHost({ extensionSettings: { disabledExtensions: ['third-party/st-dsh'] } });
    const r = await exec('st_extension_set_enabled', host, { id: 'st-dsh', enabled: true });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'direct');
    assert.deepEqual(host.extensionSettings.disabledExtensions, []);
    assert.equal(host._saves, 1);
});

test('st_extension_set_enabled 已启用再启用为 noop，缺 enabled 报错', async () => {
    const host = makeHost({ extensionsModule: makeExtModule() });
    const noop = await exec('st_extension_set_enabled', host, { id: 'st-dsh', enabled: true });
    assert.equal(noop.ok, true);
    assert.equal(noop.changed, false);
    assert.equal(noop.via, 'noop');
    const bad = await exec('st_extension_set_enabled', host, { id: 'st-dsh' });
    assert.equal(bad.error, 'EXTENSION_ENABLED_REQUIRED');
});

// ---------- 工具层：install/update/delete ----------
test('st_extension_install 成功请求体与结果投影', async () => {
    const calls = [];
    mockFetch(async (url, init) => {
        calls.push({ url, init });
        return jsonResponse(200, { display_name: 'X', version: '1.0', author: 'a', folderName: 'x', extensionPath: '/p/x' });
    });
    const host = makeHost();
    const r = await exec('st_extension_install', host, { url: 'https://github.com/a/x.git', branch: 'main' });
    assert.equal(r.ok, true);
    assert.equal(r.folderName, 'x');
    assert.equal(calls[0].url, '/api/extensions/install');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { url: 'https://github.com/a/x.git', global: false, branch: 'main' });
    assert.ok(calls[0].init.headers['X-CSRF-Token']);
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
});

test('st_extension_install 非法 URL 不发请求，409 投影错误', async () => {
    let fetched = false;
    mockFetch(async () => { fetched = true; return jsonResponse(200, {}); });
    const host = makeHost();
    const bad = await exec('st_extension_install', host, { url: 'ftp://x/y' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'EXTENSION_URL_PROTOCOL');
    assert.equal(fetched, false);
    // 409 目录已存在
    mockFetch(async () => jsonResponse(409, 'Directory already exists at /p/x'));
    const conflict = await exec('st_extension_install', host, { url: 'https://x/y.git' });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'EXTENSION_ALREADY_EXISTS');
    assert.equal(conflict.status, 409);
});

test('st_extension_update 第三方短名请求 + 最新/更新投影（module 源经 discover 校正 local）', async () => {
    const calls = [];
    mockFetch(async (url, init) => {
        calls.push({ url, init });
        if (url === '/api/extensions/discover') {
            return jsonResponse(200, [{ type: 'local', name: 'third-party/st-dsh' }]);
        }
        return jsonResponse(200, { isUpToDate: false, shortCommitHash: 'abc1234', extensionPath: '/p', remoteUrl: 'u' });
    });
    const host = makeHost({ extensionsModule: makeExtModule() });
    const r = await exec('st_extension_update', host, { name: 'st-dsh' });
    assert.equal(r.ok, true);
    assert.equal(r.shortCommitHash, 'abc1234');
    const up = calls.find((c) => c.url === '/api/extensions/update');
    assert.ok(up, '应发起 update 请求');
    assert.deepEqual(JSON.parse(up.init.body), { extensionName: 'st-dsh', global: false });
    assert.equal(up.init.headers['Content-Type'], 'application/json');
});

test('st_extension_update module 源经 discover 校正 global 类型', async () => {
    const calls = [];
    mockFetch(async (url, init) => {
        calls.push({ url, init });
        if (url === '/api/extensions/discover') {
            return jsonResponse(200, [{ type: 'global', name: 'third-party/st-dsh' }]);
        }
        return jsonResponse(200, { isUpToDate: true, shortCommitHash: 'deadbee' });
    });
    const host = makeHost({ extensionsModule: makeExtModule() });
    const r = await exec('st_extension_update', host, { name: 'st-dsh' });
    assert.equal(r.ok, true);
    assert.equal(r.isUpToDate, true);
    const up = calls.find((c) => c.url === '/api/extensions/update');
    assert.deepEqual(JSON.parse(up.init.body), { extensionName: 'st-dsh', global: true });
});

test('st_extension_update/delete 保护 system 扩展且不发请求', async () => {
    let fetched = false;
    mockFetch(async () => { fetched = true; return jsonResponse(200, {}); });
    const host = makeHost({ extensionsModule: makeExtModule() });
    const up = await exec('st_extension_update', host, { name: 'regex' });
    assert.equal(up.ok, false);
    assert.equal(up.error, 'EXTENSION_SYSTEM_PROTECTED');
    const del = await exec('st_extension_delete', host, { name: 'regex' });
    assert.equal(del.ok, false);
    assert.equal(del.error, 'EXTENSION_SYSTEM_PROTECTED');
    assert.equal(fetched, false);
});

test('st_extension_delete 成功请求短名并投影纯文本（module 源经 discover 校正 local）', async () => {
    const calls = [];
    mockFetch(async (url, init) => {
        calls.push({ url, init });
        if (url === '/api/extensions/discover') {
            return jsonResponse(200, [{ type: 'local', name: 'third-party/st-dsh' }]);
        }
        return jsonResponse(200, 'Extension has been deleted at /p/st-dsh');
    });
    const host = makeHost({ extensionsModule: makeExtModule() });
    const r = await exec('st_extension_delete', host, { id: 'third-party/st-dsh' });
    assert.equal(r.ok, true);
    assert.equal(r.deleted, true);
    const del = calls.find((c) => c.url === '/api/extensions/delete');
    assert.ok(del, '应发起 delete 请求');
    assert.deepEqual(JSON.parse(del.init.body), { extensionName: 'st-dsh', global: false });
    assert.equal(del.init.headers['Content-Type'], 'application/json');
});

test('宿主缺失返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    const r = await registry.get('st_extension_list').execute({});
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
});

test('7 个 st_extension_* 工具均已注册且 risk 正确', async () => {
    const host = makeHost({ extensionsModule: makeExtModule() });
    const registry = setup(host);
    const all = registry.getAll().filter((t) => String(t.name).startsWith('st_extension_'));
    assert.equal(all.length, 7);
    for (const name of EXTENSION_TOOLS) assert.ok(registry.get(name), `missing ${name}`);
    const low = ['st_extension_list', 'st_extension_read', 'st_extension_discover'];
    const high = ['st_extension_set_enabled', 'st_extension_install', 'st_extension_update', 'st_extension_delete'];
    for (const n of low) assert.equal(registry.get(n).risk, 'low', n);
    for (const n of high) assert.equal(registry.get(n).risk, 'high', n);
});
