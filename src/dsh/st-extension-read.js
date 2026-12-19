// src/dsh/st-extension-read.js
// v0.32.0 扩展程序（Extensions）管理纯函数层。
// 数据模型依据 SillyTavern 1.19 源码核实：
//   public/scripts/extensions.js
//     - extension_settings.disabledExtensions: string[]（存 internal name，third-party 带前缀）
//     - extensionNames: string[]（discover 后过滤掉无 manifest 的项，export let live binding）
//     - findExtension(name)：忽略大小写/重音，匹配 extName===query 或 extName==='third-party/'+query
//     - getExtensionManifest(name)：structuredClone(manifests[name])
//     - enableExtension(name,reload=true)：disabledExtensions 过滤移除 -> saveSettings -> reload
//     - disableExtension(name,reload=true)：disabledExtensions.push(name) -> saveSettings -> reload
//   src/endpoints/extensions.js
//     - GET  /api/extensions/discover -> [{ type:'system'|'local'|'global', name }]
//         system: public/scripts/extensions/<f>（无 third-party 前缀）
//         local : data/default-user/extensions/<f>，name='third-party/<f>'
//         global: public/scripts/extensions/third-party/<f>，name='third-party/<f>'（与 local 同名时 local 优先）
//     - POST /api/extensions/install { url, global, branch } -> { version,author,display_name,extensionPath,folderName }
//     - POST /api/extensions/update  { extensionName, global } -> { shortCommitHash,extensionPath,isUpToDate,remoteUrl }
//     - POST /api/extensions/delete  { extensionName, global } -> 200 纯文本
//   注意：update/delete 服务端 basePath 已是 user/global 扩展根，extensionName 必须是【文件夹短名】
//         （去掉 third-party/ 前缀）；system 扩展不在这两个目录，update/delete 会 404，工具层先拦截。
// 本模块不碰 DOM / fetch，便于 Node 单测；宿主接线在 src/tools/st-host.js。

export const EXTENSION_TYPES = Object.freeze(['system', 'local', 'global']);
export const EXTENSION_THIRD_PARTY_PREFIX = 'third-party/';
export const EXTENSION_NAME_MAX = 128;
export const EXTENSION_URL_MAX = 2048;
export const EXTENSION_BRANCH_MAX = 128;

const SENSITIVE_KEY_RE = /(api[_-]?key|token|secret|password|passwd|credential|auth)/i;

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function truncate(s, n) {
    const str = String(s ?? '');
    return str.length > n ? `${str.slice(0, n)}…` : str;
}

/** 名称归一化键：去重音、小写、去首尾空白（中文原样保留）。复刻官方 equalsIgnoreCaseAndAccents 语义。 */
export function extensionNameKey(name) {
    return String(name ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

/** 校验扩展名（允许 third-party/ 前缀与字母数字 . _ -，拒绝路径穿越/控制字符）。 */
export function normalizeExtensionName(value) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return { ok: false, error: 'EXTENSION_NAME_REQUIRED', message: '缺少扩展名称（id/name）。' };
    }
    const name = String(value).trim();
    if (name.length > EXTENSION_NAME_MAX) {
        return { ok: false, error: 'EXTENSION_NAME_TOO_LONG', message: `扩展名称过长（≤${EXTENSION_NAME_MAX}）。` };
    }
    if (/[\u0000-\u001f]/.test(name) || name.includes('\\') || name.includes('..') || name.includes('//')) {
        return { ok: false, error: 'EXTENSION_NAME_INVALID', message: '扩展名称含非法路径字符。' };
    }
    if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(name)) {
        return { ok: false, error: 'EXTENSION_NAME_INVALID', message: '扩展名称只能包含字母、数字、点、下划线、连字符与单个斜杠。' };
    }
    const segments = name.split('/');
    if (segments.some((seg) => seg === '.' || seg === '')) {
        return { ok: false, error: 'EXTENSION_NAME_INVALID', message: '扩展名称路径段非法。' };
    }
    return { ok: true, name };
}

export function isThirdPartyName(name) {
    return String(name ?? '').startsWith(EXTENSION_THIRD_PARTY_PREFIX);
}

/** 去掉 third-party/ 前缀，得到服务端 update/delete 所需的文件夹短名。 */
export function extensionFolderName(name) {
    const n = String(name ?? '');
    return n.startsWith(EXTENSION_THIRD_PARTY_PREFIX) ? n.slice(EXTENSION_THIRD_PARTY_PREFIX.length) : n;
}

/** 依据 discover 条目或名称推断扩展类型（system 无 third-party 前缀；local/global 需 discover 区分）。 */
export function resolveExtensionType(name, explicitType) {
    if (EXTENSION_TYPES.includes(explicitType)) return explicitType;
    return isThirdPartyName(name) ? 'local' : 'system';
}

function candidateName(c) {
    if (typeof c === 'string') return c;
    if (isPlainObject(c) && typeof c.name === 'string') return c.name;
    return null;
}

/**
 * 在候选名列表中按官方 findExtension 两条规则匹配：
 *   extName === query 或 extName === 'third-party/' + query（忽略大小写/重音）。
 * 返回 { name, matchType } 或 null。
 */
export function matchExtensionCandidate(candidates, query) {
    const qKey = extensionNameKey(query);
    if (!qKey) return null;
    const prefixedKey = `${EXTENSION_THIRD_PARTY_PREFIX}${qKey}`;
    let exact = null;
    let prefixed = null;
    for (const c of Array.isArray(candidates) ? candidates : []) {
        const name = candidateName(c);
        if (!name) continue;
        const key = extensionNameKey(name);
        if (key === qKey && !exact) exact = name;
        if (key === prefixedKey && !prefixed) prefixed = name;
    }
    if (exact) return { name: exact, matchType: 'exact' };
    if (prefixed) return { name: prefixed, matchType: 'prefixed' };
    return null;
}

/** 定位扩展：missing_locator / not_found / ambiguous / found。 */
export function findExtension(candidates, query) {
    if (query === undefined || query === null || String(query).trim() === '') {
        return { status: 'missing_locator' };
    }
    const q = String(query).trim();
    const qKey = extensionNameKey(q);
    const prefixedKey = `${EXTENSION_THIRD_PARTY_PREFIX}${qKey}`;
    const matches = [];
    const seen = new Set();
    for (const c of Array.isArray(candidates) ? candidates : []) {
        const name = candidateName(c);
        if (!name) continue;
        const key = extensionNameKey(name);
        if ((key === qKey || key === prefixedKey) && !seen.has(key)) {
            seen.add(key);
            matches.push(name);
        }
    }
    if (matches.length === 0) return { status: 'not_found', query: q };
    if (matches.length > 1) return { status: 'ambiguous', query: q, matches };
    const matchType = extensionNameKey(matches[0]) === qKey ? 'exact' : 'prefixed';
    return { status: 'found', name: matches[0], matchType };
}

/** 脱敏扩展设置中的敏感键（apiKey/token/secret/password 等），递归一层对象。 */
export function maskExtensionSettings(obj, depth = 2) {
    if (!isPlainObject(obj)) return {};
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
        if (SENSITIVE_KEY_RE.test(key)) {
            out[key] = value === null || value === undefined || value === '' ? value : '***';
        } else if (isPlainObject(value) && depth > 0) {
            out[key] = maskExtensionSettings(value, depth - 1);
        } else {
            out[key] = value;
        }
    }
    return out;
}

/** 从 extension_settings 中取某扩展的设置子对象（兼容规范名与文件夹短名两种键）。 */
export function pickExtensionSettings(extensionSettings, name) {
    const es = isPlainObject(extensionSettings) ? extensionSettings : {};
    const folder = extensionFolderName(name);
    if (isPlainObject(es[name])) return es[name];
    if (folder !== name && isPlainObject(es[folder])) return es[folder];
    return null;
}

const MANIFEST_FIELDS = [
    'display_name', 'name', 'version', 'author', 'description', 'homepage', 'url',
    'requires', 'minClientVersion', 'keywords', 'loading_order',
];

function projectManifest(manifest) {
    if (!isPlainObject(manifest)) return null;
    const out = {};
    for (const field of MANIFEST_FIELDS) {
        if (manifest[field] !== undefined) out[field] = manifest[field];
    }
    if (typeof out.description === 'string') out.descriptionPreview = truncate(out.description, 200);
    return out;
}

/** 把单个扩展投影为可序列化摘要（list/read 共用）。 */
export function projectExtensionSummary(entry, opts = {}) {
    const disabled = new Set(Array.isArray(opts.disabledExtensions) ? opts.disabledExtensions.map(String) : []);
    const manifests = isPlainObject(opts.manifests) ? opts.manifests : {};
    const name = typeof entry === 'string' ? entry : String(entry?.name ?? '');
    const type = resolveExtensionType(name, typeof entry === 'object' ? entry?.type : opts.type);
    const manifest = manifests[name] || (isPlainObject(opts.manifest) ? opts.manifest : null);
    const m = isPlainObject(manifest) ? manifest : {};
    const folder = extensionFolderName(name);
    return {
        name,
        folder,
        type,
        thirdParty: isThirdPartyName(name),
        enabled: !disabled.has(name),
        displayName: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name : (typeof m.name === 'string' ? m.name : folder),
        version: typeof m.version === 'string' ? m.version : '',
        author: typeof m.author === 'string' ? m.author : '',
        description: typeof m.description === 'string' ? truncate(m.description, 200) : '',
        hasManifest: !!manifest,
        minClientVersion: m.minClientVersion ?? null,
        requires: Array.isArray(m.requires) ? m.requires.map(String) : (m.requires ?? null),
    };
}

/** 列表投影：合并 discover 条目 + disabledExtensions + manifests，第三方优先、组内按名排序。 */
export function projectExtensionList(discoverEntries, opts = {}) {
    const entries = Array.isArray(discoverEntries) ? discoverEntries : [];
    const summaries = entries.map((e) => projectExtensionSummary(e, opts));
    summaries.sort((a, b) => {
        if (a.thirdParty !== b.thirdParty) return a.thirdParty ? -1 : 1;
        return extensionNameKey(a.name).localeCompare(extensionNameKey(b.name));
    });
    const enabledCount = summaries.filter((e) => e.enabled).length;
    return {
        extensions: summaries,
        count: summaries.length,
        enabledCount,
        disabledCount: summaries.length - enabledCount,
    };
}

/** 详情投影：摘要 + manifest 白名单 + 脱敏后的扩展设置。 */
export function projectExtensionRead(name, opts = {}) {
    const summary = projectExtensionSummary(name, opts);
    const manifest = projectManifest(opts.manifest || (isPlainObject(opts.manifests) ? opts.manifests[name] : null));
    const rawSettings = pickExtensionSettings(opts.extensionSettings, name);
    return {
        ...summary,
        manifest,
        settings: rawSettings ? maskExtensionSettings(rawSettings) : null,
        settingsPresent: !!rawSettings,
    };
}

/** 启用计划：从 disabledExtensions 移除（官方 enable 按精确名过滤）。 */
export function buildEnablePlan(disabledExtensions, name) {
    const list = Array.isArray(disabledExtensions) ? disabledExtensions.map(String) : [];
    const next = list.filter((x) => x !== name);
    return {
        ok: true,
        action: 'enable',
        name,
        nextDisabled: next,
        removed: list.length - next.length,
        noop: next.length === list.length,
    };
}

/** 禁用计划：向 disabledExtensions 追加（去重，官方 disable 不去重，工具层补去重）。 */
export function buildDisablePlan(disabledExtensions, name) {
    const list = Array.isArray(disabledExtensions) ? disabledExtensions.map(String) : [];
    if (list.includes(name)) {
        return { ok: true, action: 'disable', name, nextDisabled: list, added: 0, noop: true };
    }
    return { ok: true, action: 'disable', name, nextDisabled: [...list, name], added: 1, noop: false };
}

/** 校验安装参数（URL 必须 http/https；global 布尔；branch 可选 git ref）。 */
export function normalizeExtensionInstallArgs(args = {}) {
    const url = String(args.url ?? '').trim();
    if (!url) return { ok: false, error: 'EXTENSION_URL_REQUIRED', message: '请提供扩展 Git 仓库 URL。' };
    if (url.length > EXTENSION_URL_MAX) return { ok: false, error: 'EXTENSION_URL_TOO_LONG', message: 'URL 过长。' };
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return { ok: false, error: 'EXTENSION_URL_INVALID', message: 'URL 格式非法。' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        return { ok: false, error: 'EXTENSION_URL_PROTOCOL', message: '仅支持 http/https 协议的扩展仓库 URL。' };
    }
    const branch = args.branch === undefined || args.branch === null ? '' : String(args.branch).trim();
    if (branch && (!/^[A-Za-z0-9._/-]{1,128}$/.test(branch) || branch.startsWith('-') || branch.includes('..'))) {
        return { ok: false, error: 'EXTENSION_BRANCH_INVALID', message: '分支名非法（仅允许字母数字 . _ / -，且不能含 .. 或开头 -）。' };
    }
    return { ok: true, url: parsed.href, global: args.global === true, branch };
}

/** install 请求体（服务端契约 {url,global,branch}）。 */
export function buildInstallRequest(norm) {
    return { url: norm.url, global: norm.global === true, branch: norm.branch || '' };
}

function installErrorByStatus(status, rawText) {
    const message = truncate(String(rawText ?? '').trim() || `HTTP ${status}`, 300);
    if (status === 403) return { error: 'EXTENSION_INSTALL_FORBIDDEN', message: `无权限安装全局扩展（需管理员）：${message}` };
    if (status === 409) return { error: 'EXTENSION_ALREADY_EXISTS', message: `扩展目录已存在：${message}` };
    if (status === 400) return { error: 'EXTENSION_INSTALL_BAD_REQUEST', message };
    if (status >= 500) return { error: 'EXTENSION_INSTALL_SERVER_ERROR', message };
    return { error: 'EXTENSION_INSTALL_FAILED', message };
}

/** install 响应投影（成功 200 JSON：version/author/display_name/extensionPath/folderName）。 */
export function projectInstallResult(status, data, rawText) {
    if (status >= 200 && status < 300 && isPlainObject(data)) {
        return {
            ok: true,
            installed: true,
            displayName: typeof data.display_name === 'string' ? data.display_name : '',
            version: typeof data.version === 'string' ? data.version : '',
            author: typeof data.author === 'string' ? data.author : '',
            folderName: typeof data.folderName === 'string' ? data.folderName : '',
            extensionPath: typeof data.extensionPath === 'string' ? data.extensionPath : '',
        };
    }
    return { ok: false, ...installErrorByStatus(status, rawText), status };
}

/** update/delete 请求体：服务端按 basePath + 文件夹短名寻址，故传 folder 短名与 global。 */
export function buildExtensionActionRequest(name, type, explicitGlobal) {
    const folder = extensionFolderName(name);
    const global = explicitGlobal === true || (explicitGlobal === undefined && resolveExtensionType(name, type) === 'global');
    return { extensionName: folder, global };
}

/** system 扩展不允许 update/delete（不在 user/global 扩展目录，服务端会 404）。 */
export function assertThirdPartyForMutation(name, type) {
    const resolved = resolveExtensionType(name, type);
    if (resolved === 'system') {
        return { ok: false, error: 'EXTENSION_SYSTEM_PROTECTED', message: '内置系统扩展不支持通过该工具更新/删除，请在酒馆扩展管理界面操作。' };
    }
    return { ok: true, type: resolved };
}

function actionErrorByStatus(status, fallback, rawText) {
    const message = truncate(String(rawText ?? '').trim() || `HTTP ${status}`, 300);
    if (status === 403) return { error: 'EXTENSION_GLOBAL_FORBIDDEN', message: `无权限操作全局扩展（需管理员）：${message}` };
    if (status === 404) return { error: 'EXTENSION_NOT_FOUND_ON_DISK', message: `扩展目录不存在：${message}` };
    if (status === 400) return { error: 'EXTENSION_BAD_REQUEST', message };
    if (status >= 500) return { error: `${fallback}_SERVER_ERROR`, message };
    return { error: fallback, message };
}

/** update 响应投影（成功 {shortCommitHash,extensionPath,isUpToDate,remoteUrl}）。 */
export function projectUpdateResult(status, data, rawText, name) {
    if (status >= 200 && status < 300 && isPlainObject(data)) {
        return {
            ok: true,
            updated: true,
            name,
            isUpToDate: data.isUpToDate === true,
            shortCommitHash: typeof data.shortCommitHash === 'string' ? data.shortCommitHash : '',
            extensionPath: typeof data.extensionPath === 'string' ? data.extensionPath : '',
            remoteUrl: typeof data.remoteUrl === 'string' ? data.remoteUrl : '',
        };
    }
    return { ok: false, ...actionErrorByStatus(status, 'EXTENSION_UPDATE_FAILED', rawText), status, name };
}

/** delete 响应投影（成功 200 纯文本）。 */
export function projectDeleteResult(status, rawText, name) {
    if (status >= 200 && status < 300) {
        return { ok: true, deleted: true, name, message: truncate(String(rawText ?? ''), 300) };
    }
    return { ok: false, ...actionErrorByStatus(status, 'EXTENSION_DELETE_FAILED', rawText), status, name };
}
