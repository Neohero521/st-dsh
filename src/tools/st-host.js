// src/tools/st-host.js
// 酒馆宿主动作工具集（v0.29.0 为 73 个工具 = 26 low + 47 high；v0.28.0 为 70 = 25+45；v0.27.0 为 69 = 25+44；v0.26.0 为 62 = 24+38；v0.25.0 为 58 = 23+35；v0.24.0 为 54 = 22+32；v0.23.0 为 52 = 21+31；v0.22.0 为 47 = 20+27；v0.21.0 为 46 = 20+26；v0.20.x 为 41 = 18+23；v0.19.0 为 34 = 16+18；v0.18.x/v0.17.0 为 32 = 15+17）。
// 让 dsh agent 在审批管线保护下操控 SillyTavern 四大面：
//   ① 聊天消息：st_chat_list / st_chat_search / st_chat_export / st_message_delete /
//               st_message_edit / st_chat_rename / st_send_message / st_generation_regenerate /
//               st_swipe_list / st_swipe_goto / st_swipe_delete / st_system_message /
//               st_chat_files / st_chat_open / st_chat_delete
//   ② 角色卡/群/世界书/正则：st_character_list / st_character_read / st_character_select /
//               st_character_write / st_character_create / st_group_list / st_group_select / st_world_info /
//               st_world_entry_list / st_world_info_entry_write / st_world_book_create / st_regex_list
//   ③ 生成与模型：st_generation_status / st_generation_start / st_generation_abort /
//               st_model_list / st_model_select / st_api_source_switch
//   ④ STscript 与设置/变量：st_slash / st_slash_commands / st_macro / st_settings_read /
//               st_settings_write / st_mvu_read / st_mvu_write / st_get_context
//   ⑤ 生成预设（v0.21.0）：st_preset_list / st_preset_read / st_preset_select /
//               st_preset_write / st_preset_delete（走官方 PresetManager，按 apiId 分域）
//   ⑥ 通用逃生舱（v0.22.0）：st_api_request——同源 /api/* 的 GET/POST 透传，
//               路径/方法/body 白名单 + 响应密钥脱敏，统一 high 审批。
//   ⑦ 正则脚本（v0.23.0）：st_regex_script_read/create/update/delete/move，
//               经官方 regex engine 三作用域（全局/角色/预设）持久化。
//   ⑧ 通用变量（v0.24.0）：st_variable_read/write，local(聊天元数据)/global(扩展设置)
//               经 getContext().variables 官方适配器 get/set/add/inc/dec/delete。
//   ⑨ 快速回复 QR（v0.25.0）：st_qr_set_read/create/update/delete，整组经
//               /api/quick-replies/save|delete 原子写，读走 /api/settings/get 的 quickReplyPresets。
//   ⑩ 群聊配置（v0.26.0）：st_group_config_read/create/update/delete，经 /api/groups/all 实时读、
//               /create 建、/edit 先 merge 整覆盖、/delete 删群（连带群聊 jsonl，高危审批）。
//   ⑪ 标签系统（v0.27.0）：st_tag_read/create/update/delete/bind/unbind/prune，纯客户端
//               settings.tags + settings.tag_map（无独立 /api/tags），getContext().tags/tagMap live 直改
//               + saveSettingsDebounced；绑定/解绑优先官方 addTagsToEntity/removeTagFromEntity 模块通道。
//   ⑫ 历史会话导入（v0.28.0）：st_chat_import，multipart POST /api/chats/import（jsonl/五种外部 json），
//               总是新建带时间戳文件不覆盖，dry_run 预览、open 可选切换，高危审批。
//   ⑬ 群聊会话文件（v0.29.0）：st_group_chat_list（low，group.chats + 可选 /group/info）、
//               st_group_chat_import（multipart /api/chats/group/import，可选关联群 chats + open）、
//               st_group_chat_delete（/group/delete + 可选移除群引用，allow_missing 容错）。
// 风险分级：
//   只读低危（risk=low，默认自动放行）：所有 *_list/*_read/*_search/status/export/macro/context；
//   写/执行高危（risk=high，经 approval 弹卡，默认拒绝无 UI 场景）：删除/编辑消息、重命名聊天、
//               触发生成、中止、重生成、切角色/群、切模型/API 源、写角色卡/世界书条目/变量/设置、
//               执行斜杠命令、追加消息。
// 安全：宿主缺失返回结构化错误而非抛异常；参数严格校验；所有宿主调用 try/catch；
//       设置读取走白名单脱敏；高危动作的原生确认（如 deleteMessage askConfirmation=false）
//       统一由本扩展 approval 内核把关，不重复弹 ST 原生框。

import { defineTool } from '../dsh/tools.js';
import { getStHost, readStSnapshot, serializeChatTail, truncateChars } from '../dsh/st-context.js';
import {
    projectChatList, searchChat, projectCharacterList, projectCharacterRead,
    projectGroupList, projectRegexList, projectMvuRead, projectGenerationStatus,
    projectModelList, projectSettingsRead, projectWorldEntryList,
    normalizeCharacterWriteArgs, buildCharUpdateCommand,
    normalizeCharacterCreateArgs, findCharacterMatch,
    normalizeWorldEntryWriteArgs, normalizeWorldBookName, normalizeMessageEditArgs,
    normalizeChatRenameArgs, normalizeApiSourceSwitchArgs,
    isWorldBookKnown, extractCreatedEntryUid, worldBookNameMatches, pickWorldBookList,
    buildCharacterMergeBody, buildCharacterComplexData,
    normalizeSettingsWriteArgs, applySettingsWritePlan, resolveSettingsTarget,
    SETTINGS_WRITE_NAMESPACES, projectSlashCommands,
    projectSwipeList, normalizeSwipeTarget, projectChatFiles,
    normalizeChatOpenArgs, normalizeChatDeleteArgs, normalizeSystemMessageArgs, buildSystemChatMessage,
    isSameChatFile,
} from '../dsh/st-host-read.js';
import {
    normalizePresetApiId, normalizePresetName, findPresetEntry, projectPresetList,
    projectPresetValues, normalizePresetWriteArgs, planPresetMerge, summarizeChanges,
    normalizePresetDeleteArgs, normalizePresetSelectArgs, presetNameEquals,
} from '../dsh/st-preset-read.js';
import {
    projectPromptList, projectPromptRead, buildPromptCreatePlan, buildPromptUpdatePlan,
    buildPromptTogglePlan, buildPromptDeletePlan, buildPromptReorderPlan, buildPromptResetPlan,
    GLOBAL_PROMPT_ORDER_CHARACTER_ID,
} from '../dsh/st-prompt-read.js';
import {
    projectPowerUserList, projectPowerUserRead,
    buildPowerUserSetPlan, applyPowerUserChanges, buildPowerUserResetPlan,
} from '../dsh/st-poweruser-read.js';
import {
    normalizeUiQueryArgs, projectUiQuery,
    buildUiActionPlan, applyUiAction,
    applyCustomCssToDocument,
} from '../dsh/st-ui-dom-read.js';
import { viewText, applyStrReplace, applyInsert, applyCreate } from '../dsh/text-edit.js';
import { normalizeApiRequestArgs, projectApiResponse } from '../dsh/st-api-read.js';
import {
    normalizeAiGenerateArgs, resolveTavernHelper, readCurrentPresetName,
    buildTavernHelperPresetConfig, buildTavernHelperRawConfig,
    buildNativePresetOptions, buildNativeRawOptions, normalizeAiGenerateResult,
} from '../dsh/st-ai-generate-read.js';
import {
    normalizeRegexScope, buildRegexScript, locateRegexScript, projectRegexScripts,
    projectRegexScriptFull, findDuplicateName, REGEX_WRITABLE_FIELDS,
} from '../dsh/st-regex-read.js';
import {
    normalizeVariableScope, normalizeVariableOp, normalizeVariableName, normalizeVariableValue,
    normalizeStep, coerceNumeric, projectVariableList, projectVariableGet,
    resolveVariableStore, resolveVariableApi,
} from '../dsh/st-variable-read.js';
import {
    normalizeQrSetName, buildQrSet, mergeQrEntries,
    projectQrSetList, projectQrSetFull, projectQrSetSummary, locateQrSet,
} from '../dsh/st-qr-read.js';
import {
    normalizeGroupId, normalizeGroupName, normalizeGroupMembers,
    normalizeActivationStrategy, normalizeGenerationMode, normalizeAutoModeDelay,
    buildGroupCreate, mergeGroupUpdate, projectGroupSummary, projectGroupFull, locateGroup,
} from '../dsh/st-group-read.js';
import {
    tagNameKey, findTagIndex, resolveEntityKey,
    buildTagCreate, mergeTagUpdate, planTagDelete, planTagBind, planTagUnbind, planTagPrune,
    countTagUsage, projectTagSummary, projectTagFull, projectTagMapOverview,
} from '../dsh/st-tag-read.js';
import {
    planChatImport, buildImportFormData, projectImportResult, projectImportHttpError,
} from '../dsh/st-chat-import-read.js';
import {
    GROUP_CHAT_LIST_INFO_LIMIT,
    planGroupChatImport, buildGroupChatImportFormData, projectGroupChatImportResult,
    projectGroupChatImportHttpError, projectGroupChatInfo, projectGroupChatList,
    mergeGroupChatIntoGroup, removeGroupChatFromGroup, planGroupChatDelete,
    projectGroupChatDeleteHttpError,
} from '../dsh/st-group-chat-read.js';
import {
    projectPersonaList, projectPersonaRead, findPersona,
    normalizePersonaUpdateArgs, buildPersonaUpdatePlan, buildPersonaSnapshot,
    planPersonaBind, planPersonaUnbind, planPersonaDelete,
    buildPersonaCreatePlan, normalizePersonaGlobalArgs, buildPersonaGlobalPlan,
    buildPersonaBackup, normalizePersonaRestoreBackup, buildPersonaRestorePlan,
    projectPersonaStats, projectPersonaLockStates, buildPersonaDuplicatePlan,
    parsePersonaAvatarInput, buildPersonaAvatarSourceUrls,
} from '../dsh/st-persona-read.js';
import {
    findExtension, resolveExtensionType, isThirdPartyName, projectExtensionList, projectExtensionRead,
    buildEnablePlan, buildDisablePlan, normalizeExtensionInstallArgs, buildInstallRequest,
    projectInstallResult, buildExtensionActionRequest, assertThirdPartyForMutation,
    projectUpdateResult, projectDeleteResult,
} from '../dsh/st-extension-read.js';

function hostUnavailable() {
    return { ok: false, error: 'ST_HOST_UNAVAILABLE', message: '当前不在 SillyTavern 宿主内或 getContext 不可用，无法操作酒馆。' };
}

/**
 * 磁盘实时清单源是否可用：
 *  - 宿主显式注入 host.fetchWorldBooks（单测/定制桥接）；或
 *  - 真机 getContext() 暴露 getRequestHeaders（带 CSRF）且页面有全局 fetch。
 * Node 单测 mock 通常两者皆无，此时不发起相对 URL fetch（Node 无 baseURL 会抛错）。
 */
function diskSourceAvailable(host) {
    if (typeof host.fetchWorldBooks === 'function') return true;
    return typeof host.getRequestHeaders === 'function' && typeof fetch === 'function';
}

/**
 * 抓取磁盘世界书清单（/api/worldinfo/list 直接 readdir worlds 目录，实时权威）。
 * 优先 host.fetchWorldBooks 注入；否则用官方 getRequestHeaders 带 CSRF 发 POST。
 * 失败/不可用返回 null（调用方降级，不硬拦截）。
 */
async function fetchWorldBookList(host) {
    if (typeof host.fetchWorldBooks === 'function') {
        const r = await host.fetchWorldBooks();
        return pickWorldBookList(r);
    }
    if (typeof host.getRequestHeaders !== 'function' || typeof fetch !== 'function') return null;
    let headers = { 'Content-Type': 'application/json' };
    try {
        const h = host.getRequestHeaders();
        if (h && typeof h === 'object') headers = h;
    } catch { /* 用默认头 */ }
    const resp = await fetch('/api/worldinfo/list', {
        method: 'POST',
        headers,
        body: '{}',
        cache: 'no-cache',
    });
    if (!resp || !resp.ok) return null;
    const data = await resp.json();
    return pickWorldBookList(data);
}

/**
 * 校验世界书存在（异步，双源）：
 *  ① 官方 getWorldInfoNames()（world_names 副本，快路径，覆盖绝大多数已注册书）；
 *  ② /api/worldinfo/list 磁盘实时清单（覆盖「saveWorldInfo 立即落盘但 world_names/settings 尚未刷新」
 *     的同会话新建书——ST 1.19 的 saveWorldInfo 只写 cache+文件，不更新模块级 world_names）。
 * 判定：
 *  - 任一权威源命中 → { ok:true, exists:true, source }；
 *  - 权威源明确不含 → { ok:false, exists:false, error:'ST_WORLD_BOOK_NOT_FOUND' }；
 *  - 无任何可用源且 names 为空 → { ok:true, exists:null, uncertain:true }，交 loadWorldInfo 兜底。
 */
async function checkWorldBookExists(host, book) {
    const wanted = String(book ?? '').trim();
    let names = null;
    try {
        if (typeof host.getWorldInfoNames === 'function') names = host.getWorldInfoNames();
        else if (Array.isArray(host.world_names)) names = host.world_names;
    } catch { names = null; }
    const hasNames = Array.isArray(names) && names.length > 0;

    if (hasNames && worldBookNameMatches(names, wanted)) {
        return { ok: true, exists: true, source: 'world_names' };
    }

    let disk = null;
    if (diskSourceAvailable(host)) {
        try { disk = await fetchWorldBookList(host); } catch { disk = null; }
    }
    if (Array.isArray(disk)) {
        if (worldBookNameMatches(disk, wanted)) {
            return { ok: true, exists: true, source: 'disk_list' };
        }
        const registered = hasNames ? names.map((n) => String(n)) : disk.map((n) => String(n));
        return {
            ok: false, exists: false, error: 'ST_WORLD_BOOK_NOT_FOUND',
            message: `未找到世界书「${wanted}」。${registered.length ? `已注册：${registered.join('、')}` : ''}`,
        };
    }

    // 磁盘源不可用：names 非空时沿用 v0.15.1 严格判定（官方清单可信）；names 为空则降级放行。
    if (hasNames) {
        const list = names.map((n) => String(n)).join('、');
        return { ok: false, exists: false, error: 'ST_WORLD_BOOK_NOT_FOUND', message: `未找到世界书「${wanted}」。已注册：${list}` };
    }
    return { ok: true, exists: null, uncertain: true };
}

/**
 * 落盘一本空世界书并尽量刷新宿主清单。
 * 调用方必须先经 checkWorldBookExists 确认不存在（或用户显式授权自动建书），
 * 因为对已存在的书 saveWorldInfo(name,{entries:{}}) 会用空 entries 覆盖全部条目。
 * ST 1.19：saveWorldInfo 写 cache+文件（immediately=true），updateWorldInfoList 刷新下拉/world_names。
 */
async function createEmptyWorldBook(host, name) {
    if (typeof host.saveWorldInfo !== 'function') {
        return { ok: false, error: 'ST_WORLDINFO_UNAVAILABLE', message: '宿主未暴露 saveWorldInfo。' };
    }
    await host.saveWorldInfo(name, { entries: {} }, true);
    try { await host.updateWorldInfoList?.(); } catch { /* 清单刷新失败不影响落盘，磁盘实时源可兜底 */ }
    return { ok: true, name, created: true };
}

/** 从 loadWorldInfo 结果取 entries 对象（兼容数组/对象/空）。 */
function pickWorldEntries(data) {
    if (!data || typeof data !== 'object' || !data.entries) return null;
    return data.entries;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** 取宿主 fetch（ST 上下文通常注入；否则回退全局）。 */
function hostFetch(host) {
    if (typeof host?.fetch === 'function') return host.fetch.bind(host);
    return typeof fetch === 'function' ? fetch : null;
}

// ---- v0.23.0 正则 engine 适配 ----
// getContext() 不直接暴露 regex 模块函数；浏览器内按本文件 URL 相对路径动态加载官方
// regex/engine.js（Node 单测环境该路径不存在，catch 后由 host.regexApi 注入 mock）。
let __regexEngineCache;
async function loadRegexEngine() {
    if (__regexEngineCache) return __regexEngineCache;
    try {
        if (typeof import.meta === 'undefined' || !import.meta.url) return null;
        const url = new URL('../../../../regex/engine.js', import.meta.url);
        __regexEngineCache = await import(url.href);
        return __regexEngineCache;
    } catch {
        return null;
    }
}

/** 优先用注入的 regexApi（测试/接线），否则浏览器动态加载官方 engine。 */
async function resolveRegexApi(host) {
    const injected = host?.regexApi;
    if (injected && typeof injected.getScriptsByType === 'function' && typeof injected.saveScriptsByType === 'function') {
        return injected;
    }
    const eng = await loadRegexEngine();
    if (eng && typeof eng.getScriptsByType === 'function' && typeof eng.saveScriptsByType === 'function') {
        return eng;
    }
    return null;
}

/**
 * 按作用域持久化正则数组。saveScriptsByType 内部已分流：
 * global→extension_settings.regex+防抖；scoped→writeExtensionField；preset→预设扩展字段。
 * 之后补官方 saveRegexScript 里的“允许该作用域脚本”开关（失败仅告警，不影响落盘）。
 */
async function persistRegexArray(host, engine, type, scope, array) {
    await engine.saveScriptsByType(array, type);
    const warnings = [];
    try {
        if (scope === 'scoped' && typeof engine.allowScopedScripts === 'function') {
            const avatar = host?.characters?.[host.characterId]?.avatar || host?.avatar || null;
            if (avatar) await engine.allowScopedScripts(avatar);
        } else if (scope === 'preset' && typeof engine.allowPresetScripts === 'function') {
            let presetName = null;
            try { presetName = host?.getPresetManager?.()?.getSelectedPresetName?.() ?? null; } catch { /* ignore */ }
            await engine.allowPresetScripts(host?.mainApi || '', presetName);
        }
    } catch (e) {
        warnings.push(`allow-scope: ${String(e?.message || e)}`);
    }
    return warnings;
}

/** 对齐官方：仅在存在打开聊天时 reloadCurrentChat 让旧楼层重新过正则；失败不阻断。 */
async function maybeReloadRegexChat(host, reload) {
    if (reload === false) return false;
    try {
        const cid = typeof host?.getCurrentChatId === 'function'
            ? host.getCurrentChatId()
            : (host?.chatId ?? null);
        if (cid && typeof host.reloadCurrentChat === 'function') {
            await host.reloadCurrentChat();
            return true;
        }
    } catch { /* 重载失败不影响已落盘结果 */ }
    return false;
}

function pickRegexFields(args) {
    const out = {};
    for (const k of REGEX_WRITABLE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(args, k)) out[k] = args[k];
    }
    return out;
}

function newRegexId(host) {
    try { if (typeof host?.uuidv4 === 'function') return host.uuidv4(); } catch { /* ignore */ }
    try { if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID(); } catch { /* ignore */ }
    return `rx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 带官方 CSRF/JSON 头的 POST JSON；返回原始 Response（调用方判 ok 并读文本）。 */
async function postJson(host, url, body) {
    const http = hostFetch(host);
    if (!http) return { ok: false, status: 0, text: async () => 'fetch unavailable' };
    let headers = { 'Content-Type': 'application/json' };
    try {
        if (typeof host?.getRequestHeaders === 'function') {
            headers = host.getRequestHeaders() || headers;
        }
    } catch { /* 用默认 JSON 头 */ }
    return http(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body || {}),
        cache: 'no-cache',
    });
}

/**
 * 把已规范化的条目设置写入指定 uid：loadWorldInfo → Object.assign → saveWorldInfo → 刷新编辑器。
 * 这是 ST 官方 /setentryfield 的等价持久化路径，但支持一次多字段、数组、枚举数字与 null 三态，
 * 且不依赖斜杠字符串解析。返回更新后的条目（宿主存储原值）。
 */
async function applyEntrySettings(host, book, uid, settings) {
    if (typeof host.loadWorldInfo !== 'function' || typeof host.saveWorldInfo !== 'function') {
        return { ok: false, error: 'ST_WORLDINFO_UNAVAILABLE', message: '宿主未暴露 loadWorldInfo/saveWorldInfo。' };
    }
    const data = await host.loadWorldInfo(book);
    const entries = pickWorldEntries(data);
    if (!entries) {
        return { ok: false, error: 'ST_WORLD_BOOK_NOT_FOUND', message: `未找到世界书「${book}」。` };
    }
    const key = Object.prototype.hasOwnProperty.call(entries, uid) ? uid : String(uid);
    const entry = entries[key] ?? entries[uid];
    if (!entry || typeof entry !== 'object') {
        return { ok: false, error: 'ST_WORLD_ENTRY_NOT_FOUND', message: `世界书「${book}」中不存在 uid=${uid} 的条目。` };
    }
    Object.assign(entry, settings);
    await host.saveWorldInfo(book, data, true);
    if (typeof host.reloadWorldInfoEditor === 'function') {
        try { host.reloadWorldInfoEditor(book); } catch { /* 编辑器刷新失败不影响落盘 */ }
    }
    return { ok: true, entry };
}

/** 解析写角色时的目标 avatar 文件名：显式 char 查找；缺省用当前角色上下文。 */
function resolveCharacterAvatar(host, char) {
    const characters = Array.isArray(host?.characters) ? host.characters : [];
    if (char) {
        const found = findCharacterMatch(characters, char);
        return found ? { avatar: found.avatar, character: found } : { avatar: null, notFound: true };
    }
    // 缺省当前角色：优先 context 直接给出的 avatar/characterId，其次按当前名匹配。
    if (host?.avatar && typeof host.avatar === 'string') return { avatar: host.avatar };
    const currentName = host?.name ?? host?.characterName ?? host?.currentCharacterName ?? null;
    if (currentName) {
        const found = findCharacterMatch(characters, currentName);
        if (found) return { avatar: found.avatar, character: found };
    }
    const cid = host?.characterId ?? host?.this_chid;
    if (cid !== undefined && cid !== null && characters[Number(cid)]) {
        return { avatar: characters[Number(cid)].avatar, character: characters[Number(cid)] };
    }
    return { avatar: null, notFound: true, currentUnresolved: true };
}

function requireString(value, field, max = 4000) {
    const s = String(value ?? '').trim();
    if (!s) throw new Error(`参数 ${field} 必填且为非空字符串`);
    return truncateChars(s, max);
}

/**
 * 解析官方 PresetManager（v0.21.0）。
 * apiId 传 null/空时由官方 getPresetManager('') 回退当前 main_api；
 * 对应域的管理器未在 DOM 注册（如某类生成源面板未初始化）返回结构化不可用错误。
 */
function resolvePresetManager(host, apiId) {
    if (!host || typeof host.getPresetManager !== 'function') {
        return {
            error: {
                ok: false,
                error: 'ST_PRESET_MANAGER_UNAVAILABLE',
                message: '当前酒馆上下文未暴露 getPresetManager（需要 SillyTavern 1.12+，且在酒馆页面内运行）。',
            },
        };
    }
    let mgr = null;
    try { mgr = host.getPresetManager(apiId || '') || null; }
    catch (e) {
        return {
            error: {
                ok: false,
                error: 'ST_PRESET_MANAGER_ERROR',
                message: `获取预设管理器失败：${String(e?.message || e)}`,
            },
        };
    }
    if (!mgr) {
        return {
            error: {
                ok: false,
                error: 'ST_PRESET_API_UNAVAILABLE',
                message: `当前酒馆没有为 apiId「${apiId || '(当前)'}」注册预设管理器（该生成源可能未启用/面板未初始化）。`,
            },
        };
    }
    return { mgr };
}

/** 注册 ST 宿主工具到 dsh 工具注册表；返回注销函数。 */
export function registerStHostTools(ctx, { getHost = null } = {}) {
    const resolveHost = () => {
        if (typeof getHost === 'function') {
            try { const h = getHost(); if (h) return h; } catch { /* fall through */ }
        }
        return getStHost(null);
    };

    const unregisters = [];

    // 1) 快照（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_get_context',
        description: '读取当前 SillyTavern 酒馆上下文快照：当前角色名、模型、API、聊天消息数、群、世界书列表、在线状态。只读，不修改任何数据。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const snap = readStSnapshot(host);
                return { ok: true, snapshot: snap };
            } catch (err) {
                return { ok: false, error: 'ST_CONTEXT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 2) 宏替换预览（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_macro',
        description: '对一段文本做 SillyTavern 宏替换预览（如 {{char}}、{{user}}、{{time}}），返回替换后的文本。只读，不写入。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '含宏的原始文本' } },
            required: ['text'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const text = requireString(args.text, 'text', 8000);
            if (typeof host.substituteParams !== 'function') {
                return { ok: false, error: 'ST_MACRO_UNAVAILABLE', message: '宿主未暴露 substituteParams。' };
            }
            try {
                const out = host.substituteParams(text, {});
                return { ok: true, input: text, output: String(out ?? '') };
            } catch (err) {
                return { ok: false, error: 'ST_MACRO_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 3) 世界书查询（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_world_info',
        description: '查询酒馆世界书：不传 name 时列出全部世界书名；传 name 时读取该世界书已启用条目摘要。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { name: { type: 'string', description: '世界书名称（可选，缺省列出全部）' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const name = String(args.name ?? '').trim();
                if (!name) {
                    const names = typeof host.getWorldInfoNames === 'function'
                        ? host.getWorldInfoNames()
                        : (Array.isArray(host.world_names) ? host.world_names : []);
                    return { ok: true, mode: 'list', worldBooks: Array.isArray(names) ? names : [] };
                }
                if (typeof host.loadWorldInfo !== 'function') {
                    return { ok: false, error: 'ST_WORLDINFO_UNAVAILABLE', message: '宿主未暴露 loadWorldInfo。' };
                }
                const book = await host.loadWorldInfo(name);
                const entries = book?.entries;
                const list = Array.isArray(entries) ? entries : (entries && typeof entries === 'object' ? Object.values(entries) : []);
                const active = list.filter((e) => e && e.enabled !== false);
                const summary = active.slice(0, 20).map((e) => ({
                    key: e.key || e.keys || '',
                    content: truncateChars(String(e.content ?? ''), 600),
                }));
                return { ok: true, mode: 'read', name, entryCount: active.length, entries: summary };
            } catch (err) {
                return { ok: false, error: 'ST_WORLDINFO_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 4) 聊天导出（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_export',
        description: '导出当前酒馆主聊天最近若干条消息为纯文本（只读，不修改聊天）。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { recent: { type: 'number', description: '最近条数，默认 20，最大 200' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const recent = Math.min(200, Math.max(1, Number(args.recent) || 20));
                const messages = serializeChatTail(host.chat, { recent, maxCharsPerMessage: 2000, substitute: false, host });
                return { ok: true, recent, count: messages.length, text: messages.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n') };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_EXPORT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 5) 执行酒馆斜杠命令（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_slash',
        description: '在 SillyTavern 中执行一条斜杠命令（如 /help、/echo、/send）。会真实触发酒馆动作，属于高危操作，需要用户审批。命令字符串不要带开头的斜杠也可。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: '斜杠命令名（不含 /），如 echo' },
                args: { type: 'string', description: '命令参数（可选）' },
            },
            required: ['command'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const command = requireString(args.command, 'command', 64).replace(/^\/+/, '');
            const argStr = args.args != null ? String(args.args) : '';
            const full = `/${command}${argStr ? ` ${argStr}` : ''}`;
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : (typeof host.executeSlashCommands === 'function' ? host.executeSlashCommands.bind(host) : null);
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommands。' };
            try {
                const result = await runner(full, { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command: full, result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_SLASH_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 6) 向酒馆聊天追加消息（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_send_message',
        description: '向 SillyTavern 当前主聊天末尾追加一条真实楼层消息：先 push 进 host.chat，再 addOneMessage 渲染并 saveChat 落盘。默认 assistant 消息；role=user 时作为用户消息。返回 index（chat 数组 0-based 下标）与 floor（酒馆界面楼层号=index+1），不要把追加消息的楼层报成 0。编辑已有楼层用 st_message_edit（id 来自 st_chat_list）。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: '要写入聊天的消息文本（必填，最长 8000）' },
                role: { type: 'string', enum: ['assistant', 'user'], description: '消息角色，默认 assistant' },
                save: { type: 'boolean', description: '写入后是否 saveChat 持久化，默认 true' },
                scroll: { type: 'boolean', description: '渲染后是否滚动到底部，默认 true' },
            },
            required: ['text'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const text = requireString(args.text, 'text', 8000);
            const role = args.role === 'user' ? 'user' : 'assistant';
            if (!Array.isArray(host.chat)) {
                return { ok: false, error: 'ST_CHAT_UNAVAILABLE', message: '当前没有打开的酒馆聊天，无法写入楼层。请先在酒馆打开角色卡会话。' };
            }
            const isUser = role === 'user';
            const message = {
                mes: text,
                is_user: isUser,
                name: isUser ? (host.name1 || '用户') : (host.name2 || '助手'),
                send_date: new Date(),
                extra: {},
            };
            const index = host.chat.length;
            let rendered = false;
            let renderWarning = null;
            let events = 0;
            const emit = async (key, idx) => {
                const evName = host.eventTypes?.[key];
                if (host.eventSource?.emit && evName) {
                    try { await host.eventSource.emit(evName, idx); events += 1; } catch { /* 事件钩子失败不影响落盘 */ }
                }
            };
            try {
                // ST 原生 addOneMessage 只负责渲染 DOM，chat 数组 push 由调用方负责（与 st_system_message 同一范式）。
                host.chat.push(message);
                await emit('MESSAGE_SENT', index);
                if (typeof host.addOneMessage === 'function') {
                    try {
                        await host.addOneMessage(message, { scroll: args.scroll !== false });
                        rendered = true;
                    } catch (e) {
                        renderWarning = String(e?.message || e);
                    }
                } else if (typeof host.reloadCurrentChat === 'function') {
                    try { await host.reloadCurrentChat(); rendered = true; }
                    catch (e) { renderWarning = String(e?.message || e); }
                }
                await emit('USER_MESSAGE_RENDERED', index);

                let saved = false;
                if (args.save !== false && typeof host.saveChat === 'function') {
                    try {
                        await host.saveChat();
                        saved = true;
                    } catch (e) {
                        return {
                            ok: false,
                            error: 'ST_SEND_SAVE_FAILED',
                            message: `消息已写入并渲染，但 saveChat 失败：${String(e?.message || e)}`,
                            index, floor: index + 1, rendered, events,
                        };
                    }
                }
                return {
                    ok: true,
                    role,
                    index,
                    floor: index + 1,
                    chatLength: host.chat.length,
                    rendered,
                    saved,
                    events,
                    name: message.name,
                    ...(renderWarning ? { renderWarning } : {}),
                };
            } catch (err) {
                return { ok: false, error: 'ST_SEND_ERROR', message: String(err?.message || err), index, floor: index + 1 };
            }
        },
    })));

    // ============ v0.14.0 ① 聊天消息全操作（只读） ============

    // 7) 聊天消息列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_list',
        description: '列出 SillyTavern 当前主聊天最近的消息（messages[].id 即 chat 数组 0-based 下标，可直接传给 st_message_edit/st_message_delete；酒馆界面显示的楼层号 = id + 1）。只读，不修改聊天。参数 limit 控制条数（默认 50，最大 200），includeSystem=true 时包含系统/元消息；默认只返回最近 limit 条，但 id 始终是全局真实下标。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: '返回最近多少条，默认 50，最大 200' },
                includeSystem: { type: 'boolean', description: '是否包含系统消息，默认 false' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectChatList(host.chat, { limit: args.limit, includeSystem: args.includeSystem === true }) };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 8) 聊天消息搜索（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_search',
        description: '在 SillyTavern 当前主聊天中按关键词搜索消息（大小写不敏感），返回命中消息的 id、角色、摘要与命中片段。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '搜索关键词（必填）' },
                limit: { type: 'number', description: '最多返回条数，默认 20，最大 100' },
            },
            required: ['query'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const query = requireString(args.query, 'query', 500);
            try {
                return { ok: true, ...searchChat(host.chat, query, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_SEARCH_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ② 角色卡 / 群 / 世界书 / 正则（只读） ============

    // 9) 角色列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_list',
        description: '列出 SillyTavern 全部角色卡（id 为 characters 数组下标，name/avatar/title）。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { limit: { type: 'number', description: '最多返回条数，默认 100，最大 500' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectCharacterList(host.characters, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 10) 角色卡读取（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_read',
        description: '读取指定角色卡的标准化字段（描述/性格/场景/开场白/示例/系统提示）。不传 id 时读取当前激活角色。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { id: { type: 'number', description: '角色在 characters 数组中的下标；缺省为当前角色' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const id = args.id === undefined || args.id === null || args.id === ''
                    ? host.characterId
                    : Number(args.id);
                if (!Number.isInteger(id) || id < 0 || !Array.isArray(host.characters) || !host.characters[id]) {
                    return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: `角色 id ${String(args.id ?? host.characterId)} 不存在。` };
                }
                const read = projectCharacterRead(host.characters[id], { id });
                if (!read) return { ok: false, error: 'ST_CHARACTER_EMPTY', message: '该角色卡为空或缺少名称。' };
                return { ok: true, character: read };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 11) 群聊列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_list',
        description: '列出 SillyTavern 全部群聊（id/name/成员数/当前聊天 chatId/聊天文件数）。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { limit: { type: 'number', description: '最多返回条数，默认 100，最大 500' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectGroupList(host.groups, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_GROUP_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 12) 正则脚本列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_list',
        description: '列出 SillyTavern 全局正则与当前角色级正则脚本（名称/是否禁用/作用域）。只读，不返回替换正文。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const character = Array.isArray(host.characters) ? host.characters[host.characterId] : null;
                return { ok: true, ...projectRegexList({ extensionSettings: host.extensionSettings, character }) };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ④ 变量 / 设置（只读） ============

    // 13) MVU/聊天变量读取（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_mvu_read',
        description: '读取 SillyTavern 变量：scope=local 读当前聊天变量（chat_metadata.variables），scope=global 读全局变量。传 name 读单个值（自动尝试 JSON 还原）；不传 name 列出该作用域全部键与值预览。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                scope: { type: 'string', enum: ['local', 'global'], description: '变量作用域，默认 local' },
                name: { type: 'string', description: '变量名；缺省列出全部键' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scope = args.scope === 'global' ? 'global' : 'local';
            const name = args.name != null ? String(args.name).trim() : '';
            try {
                // 优先用宿主权威适配器（含类型转换 / index 支持）
                if (name && host.variables?.[scope] && typeof host.variables[scope].get === 'function') {
                    const value = host.variables[scope].get(name);
                    return { ok: true, scope, name, found: value !== undefined, value, source: 'adapter' };
                }
                const projected = projectMvuRead(
                    { chatMetadata: host.chatMetadata, extensionSettings: host.extensionSettings },
                    { scope, name: name || null },
                );
                return { ok: true, ...projected };
            } catch (err) {
                return { ok: false, error: 'ST_MVU_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 14) 生成状态（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_status',
        description: '读取 SillyTavern 当前生成/连接状态：mainApi、当前模型、在线状态、是否正在流式生成、当前角色/群/聊天 id、消息数。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectGenerationStatus(host) };
            } catch (err) {
                return { ok: false, error: 'ST_GEN_STATUS_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 15) 模型/API 源列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_model_list',
        description: '读取 SillyTavern 当前 mainApi、当前模型、chat_completion_source 与已注册的 API 源（CONNECT_API_MAP 键）。具体可用模型清单随后端/连接而异，本工具不编造。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectModelList(host) };
            } catch (err) {
                return { ok: false, error: 'ST_MODEL_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 16) 设置读取（只读，脱敏白名单）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_settings_read',
        description: '脱敏读取 SillyTavern 关键生成设置（chat/text/power 三组白名单字段，如 temperature、top_p、max_tokens、stream、seed）。api_key/token/secret 等敏感字段永不回传。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectSettingsRead(host) };
            } catch (err) {
                return { ok: false, error: 'ST_SETTINGS_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 16b) 斜杠命令发现（只读；v0.19.0）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_slash_commands',
        description: '检索 SillyTavern 已注册的全部斜杠命令（名称、别名、用法、命名/位置参数与枚举），配合 st_slash 执行。不确定有哪些 STscript 能力或参数名时先调用本工具。只读，不执行命令。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                filter: { type: 'string', description: '按名称/别名/帮助文本过滤的关键词（可选），如 world、character、preset' },
                limit: { type: 'number', description: '最多返回条数，默认 100，最大 300' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const parser = host.SlashCommandParser;
                if (!parser) {
                    return { ok: false, error: 'ST_SLASH_PARSER_UNAVAILABLE', message: '宿主未暴露 SlashCommandParser。' };
                }
                return { ok: true, ...projectSlashCommands(parser, { filter: args.filter, limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_SLASH_COMMANDS_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // v0.37 自定义 CSS 实时生效：优先宿主 applyCustomCSS，否则复刻 ST #custom-style 注入
    const applyCustomCssLive = (host, css) => {
        try {
            if (host && typeof host.applyCustomCSS === 'function') {
                host.applyCustomCSS();
                return { applied: true, via: 'host-applyCustomCSS' };
            }
            let doc = null;
            if (host && host.document && typeof host.document.getElementById === 'function') doc = host.document;
            else if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') doc = document;
            if (!doc) return { applied: false, reason: 'NO_DOCUMENT' };
            const r = applyCustomCssToDocument(doc, css);
            if (!r.ok) return { applied: false, reason: r.error, message: r.message };
            try {
                const ta = doc.getElementById('customCSS');
                if (ta && 'value' in ta && ta.value !== css) ta.value = css;
            } catch { /* 文本框显示同步失败不影响样式注入 */ }
            return { applied: true, via: 'dom-custom-style', mode: r.mode, warnings: r.warnings };
        } catch (err) {
            return { applied: false, reason: 'CSS_APPLY_ERROR', message: String(err?.message || err) };
        }
    };

    // 16c) 设置写回（高危审批；v0.19.0）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_settings_write',
        description: '结构化修改 SillyTavern 设置并防抖保存（saveSettingsDebounced）。namespace 选择设置域：chat=聊天补全(oai_settings，如 temperature/top_p/max_tokens/模型相关开关)、text=文本补全、power=用户偏好(power_user)、extension=扩展设置（必须再传 extension 子域键，如 regex/quickReply）。values 为嵌套对象或点路径键值，对象按叶子深合并、数组与标量整体替换（例：{"temperature":0.8,"reasoning":{"effort":"high"}} 或 {"temperature":0.8}）。API 密钥/口令/Cookie/凭证类字段一律拒绝；禁止原型链键；单次最多 200 个叶子。属于真实修改酒馆配置的高危操作，需要用户审批。注意：连接源/密钥/部分需重连或刷新界面的设置，写入后可能还要在酒馆界面手动重连生效。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                namespace: {
                    type: 'string',
                    enum: Object.keys(SETTINGS_WRITE_NAMESPACES),
                    description: '设置域：chat / text / power / extension',
                },
                extension: { type: 'string', description: 'namespace=extension 时必填，extension_settings 下的扩展子域键（如 regex、quickReply、vectors）' },
                values: {
                    type: 'object',
                    description: '要写入的键值（嵌套对象或点路径），如 {"temperature":0.8} 或 {"a.b":true}；数组整体替换',
                },
            },
            required: ['namespace', 'values'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeSettingsWriteArgs(args);
            if (!norm.ok) return norm;

            const target = resolveSettingsTarget(host, norm.namespace, norm.extensionKey);
            if (!target) {
                if (norm.namespace === 'extension') {
                    const root = host.extensionSettings || host.extension_settings;
                    const known = root && typeof root === 'object' ? Object.keys(root).slice(0, 100) : [];
                    return {
                        ok: false,
                        error: 'ST_EXTENSION_DOMAIN_NOT_FOUND',
                        message: `extension_settings.${norm.extensionKey} 不是已存在的扩展设置对象；为避免写错域名不自动创建。现有子域：${known.join('、') || '（无）'}。`,
                    };
                }
                return {
                    ok: false,
                    error: 'ST_SETTINGS_UNAVAILABLE',
                    message: `宿主未暴露 ${SETTINGS_WRITE_NAMESPACES[norm.namespace].label} 对象，无法写入。`,
                };
            }

            try {
                const applied = applySettingsWritePlan(target, norm.leaves);
                if (!applied.ok) return applied;

                let saved = false;
                let saveError = null;
                try {
                    if (typeof host.saveSettingsDebounced === 'function') {
                        host.saveSettingsDebounced();
                        saved = true;
                    } else {
                        saveError = 'saveSettingsDebounced 不可用，设置仅改在内存，刷新前可能未落盘。';
                    }
                } catch (err) {
                    saveError = String(err?.message || err);
                }

                let cssApplied = undefined;
                if (norm.namespace === 'power' && applied.changed.some((c) => c.path === 'custom_css')) {
                    cssApplied = applyCustomCssLive(host, target.custom_css ?? '');
                }

                return {
                    ok: true,
                    namespace: norm.namespace,
                    extension: norm.extensionKey || undefined,
                    changedCount: applied.changed.length,
                    changed: applied.changed,
                    saved,
                    saveError: saveError || undefined,
                    cssApplied,
                    message: `已写入 ${applied.changed.length} 项设置${saved ? '并触发防抖保存' : '（未触发持久化保存）'}。`,
                    note: '连接源/密钥/部分需重连的设置可能要在酒馆界面重连或刷新后完全生效；custom_css 写入后已尝试实时注入 #custom-style。',
                };
            } catch (err) {
                return { ok: false, error: 'ST_SETTINGS_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // v0.39.0 自定义 CSS 行级编辑（对齐 dsh str_replace_editor 语义；需求①）
    const readCurrentCss = (host) => {
        const power = host?.powerUserSettings || host?.power_user || host?.powerUser || null;
        if (power && typeof power.custom_css === 'string') return power.custom_css;
        try {
            const doc = host?.document || (typeof document !== 'undefined' ? document : null);
            const ta = doc?.getElementById?.('customCSS');
            if (ta && typeof ta.value === 'string') return ta.value;
            const style = doc?.getElementById?.('custom-style');
            if (style && typeof style.textContent === 'string') return style.textContent;
        } catch { /* DOM 读取失败则回退空串 */ }
        return '';
    };
    const readCssSource = (host) => {
        const power = host?.powerUserSettings || host?.power_user || host?.powerUser || null;
        if (power && typeof power.custom_css === 'string') return 'power_user.custom_css';
        const doc = host?.document || (typeof document !== 'undefined' ? document : null);
        if (doc?.getElementById?.('customCSS')) return '#customCSS textarea';
        if (doc?.getElementById?.('custom-style')) return '#custom-style';
        return 'empty';
    };

    // 16c-1) CSS 只读视图（low，带行号 / 分段）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_css_view',
        description: '读取酒馆界面「用户设置 → 自定义 CSS」(power_user.custom_css，对应 #customCSS 文本框与 #custom-style 实时注入) 的当前内容，按 1-based 行号返回（cat -n 风格，保留缩进/tab），支持 view_range=[start,end] 分段与 max_chars 截断。只读，不修改任何内容。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                view_range: { type: 'array', items: { type: 'number' }, description: '[起始行, 结束行]，1-based 含端点；缺省返回全文（超长截断）' },
                max_chars: { type: 'number', description: '最大返回字符数，默认 16000' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const css = readCurrentCss(host);
                const r = viewText(css, { viewRange: args.view_range, maxChars: args.max_chars });
                return {
                    ok: true, source: readCssSource(host), totalLines: r.totalLines,
                    startLine: r.startLine, endLine: r.endLine, truncated: r.truncated, css: r.text,
                };
            } catch (err) {
                return { ok: false, error: 'ST_CSS_VIEW_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 16c-2) CSS 行级编辑（high 审批；str_replace/insert/create + 防抖保存 + 实时注入）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_css_edit',
        description: '行级编辑酒馆「自定义 CSS」(power_user.custom_css)，等价于在酒馆 UI 的 #customCSS 文本框中精确修改并自动防抖保存、实时注入 #custom-style。command：str_replace=字面量精确替换（old_str 默认要求唯一，0 处报错、多处需 replace_all=true；new_str 传空串表示删除）；insert=在 0-based 行边界插入（insert_line：0=文件开头，N=第 N 行之后）；create=仅当当前 CSS 为空时创建（拒绝覆盖已有 CSS）。建议先调用 st_css_view 读取并复制精确 old_str（含缩进与换行）。属于真实修改酒馆外观的高危操作，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', enum: ['str_replace', 'insert', 'create'], description: '编辑命令' },
                old_str: { type: 'string', description: 'str_replace：被替换的精确原文（字面量匹配，非正则）' },
                new_str: { type: 'string', description: 'str_replace 替换文本（空串=删除）；create 时作为初始 CSS' },
                text: { type: 'string', description: 'insert 插入的文本（也可用 new_str）' },
                insert_line: { type: 'number', description: 'insert 的 0-based 边界：0=文件开头，N=第 N 行之后；超过总行数钳制到末尾' },
                replace_all: { type: 'boolean', description: 'str_replace 命中多处时是否全部替换；默认 false（要求唯一匹配）' },
            },
            required: ['command'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const command = String(args.command || '');
            const current = readCurrentCss(host);
            let plan;
            try {
                if (command === 'str_replace') {
                    plan = applyStrReplace(current, { oldStr: args.old_str, newStr: args.new_str ?? '', replaceAll: args.replace_all === true });
                } else if (command === 'insert') {
                    plan = applyInsert(current, { insertLine: args.insert_line, text: args.text ?? args.new_str ?? '' });
                } else if (command === 'create') {
                    plan = applyCreate(current, { fileText: args.new_str ?? args.text ?? '' });
                } else {
                    return { ok: false, error: 'ST_CSS_INVALID_COMMAND', message: `command 必须是 str_replace / insert / create，收到：${command}` };
                }
            } catch (err) {
                return { ok: false, error: err.code || 'ST_CSS_EDIT_ERROR', message: err.message || String(err) };
            }
            const nextCss = plan.newContent ?? plan.content;
            const target = resolveSettingsTarget(host, 'power', null);
            if (!target) {
                return { ok: false, error: 'ST_CSS_TARGET_UNAVAILABLE', message: '宿主未暴露 power_user / powerUserSettings，无法写入 custom_css。' };
            }
            try {
                target.custom_css = nextCss;
                let saved = false;
                let saveError = null;
                try {
                    if (typeof host.saveSettingsDebounced === 'function') {
                        host.saveSettingsDebounced();
                        saved = true;
                    } else {
                        saveError = 'saveSettingsDebounced 不可用，CSS 仅改在内存，刷新前可能未落盘。';
                    }
                } catch (err) {
                    saveError = String(err?.message || err);
                }
                const cssApplied = applyCustomCssLive(host, nextCss);
                return {
                    ok: true,
                    command,
                    cssLength: nextCss.length,
                    lines: nextCss.split('\n').length,
                    replacements: plan.replacements,
                    insertedLines: plan.insertedLines,
                    created: plan.created,
                    matchStartLine: plan.matchStartLine,
                    matchEndLine: plan.matchEndLine,
                    diff: plan.diff,
                    saved,
                    saveError: saveError || undefined,
                    cssApplied,
                    message: `CSS 已${command === 'create' ? '创建' : command === 'insert' ? '插入' : '替换'}${cssApplied.applied ? '并实时注入 #custom-style' : '（实时注入未成功，可在酒馆界面确认）'}。`,
                };
            } catch (err) {
                return { ok: false, error: 'ST_CSS_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // v0.39.0 通用文本资产行级编辑（需求④；第一期 asset=prompt 提示词正文，框架预留 regex/角色/世界书）
    const TEXT_EDIT_SUPPORTED_ASSETS = ['prompt'];

    // 16c-3) 文本资产只读视图（low，带行号 / 分段）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_text_view',
        description: '按 1-based 行号只读查看酒馆文本资产当前内容（cat -n 风格，保留缩进/tab，支持 view_range 分段与 max_chars 截断）。当前支持 asset=prompt（对话补全提示词管理器条目的正文 content，用 identifier/name/index 定位，character_id 默认 global=100001）。CSS 请用 st_css_view。只读，不修改。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                asset: { type: 'string', enum: TEXT_EDIT_SUPPORTED_ASSETS, description: '文本资产类型，当前仅 prompt' },
                identifier: { type: 'string', description: 'prompt：条目唯一 identifier（优先）' },
                name: { type: 'string', description: 'prompt：显示名（重名时请改用 identifier）' },
                index: { type: 'integer', description: 'prompt：prompts 数组下标（最后手段）' },
                character_id: { type: 'integer', description: 'prompt_order 的 character_id，默认 global=100001' },
                view_range: { type: 'array', items: { type: 'number' }, description: '[起始行, 结束行]，1-based 含端点' },
                max_chars: { type: 'number', description: '最大返回字符数，默认 16000' },
            },
            required: ['asset'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const asset = String(args.asset || '');
            if (!TEXT_EDIT_SUPPORTED_ASSETS.includes(asset)) {
                return { ok: false, error: 'ST_TEXT_ASSET_UNSUPPORTED', message: `st_text_view 当前仅支持 ${TEXT_EDIT_SUPPORTED_ASSETS.join('/')}；收到「${asset}」。CSS 请用 st_css_view，正则/角色/世界书文本资产将在后续版本接入同一工具。` };
            }
            try {
                const store = readPromptStore(host, args);
                if (store.error) return store.error;
                const read = projectPromptRead(store.prompts, store.promptOrder, args, { characterId: store.characterId });
                if (!read.ok) return read;
                const content = String(read.prompt?.content ?? '');
                const r = viewText(content, { viewRange: args.view_range, maxChars: args.max_chars });
                return {
                    ok: true, asset, identifier: read.prompt?.identifier, name: read.prompt?.name,
                    characterId: store.characterId, totalLines: r.totalLines, startLine: r.startLine,
                    endLine: r.endLine, truncated: r.truncated, text: r.text,
                };
            } catch (err) {
                return { ok: false, error: 'ST_TEXT_VIEW_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 16c-4) 文本资产行级编辑（high 审批；str_replace/insert/create + 官方写通道）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_text_edit',
        description: '对酒馆文本资产做行级/字面量局部编辑（对齐 dsh str_replace_editor，不必整段重写）。当前支持 asset=prompt（对话补全提示词正文 content）。command：str_replace=字面量精确替换（old_str 默认要求唯一，0 处报错、多处需 replace_all=true；new_str 传空串表示删除）；insert=在 0-based 行边界插入（insert_line：0=文件开头，N=第 N 行之后）；create=仅当正文为空时创建（拒绝覆盖已有正文）。定位用 identifier/name/index + character_id；写回走官方提示词更新计划并防抖保存。属于真实修改酒馆配置的高危操作，需要用户审批。CSS 请用 st_css_edit。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                asset: { type: 'string', enum: TEXT_EDIT_SUPPORTED_ASSETS, description: '文本资产类型，当前仅 prompt' },
                command: { type: 'string', enum: ['str_replace', 'insert', 'create'], description: '编辑命令' },
                identifier: { type: 'string', description: 'prompt：条目唯一 identifier（优先）' },
                name: { type: 'string', description: 'prompt：显示名（重名报错）' },
                index: { type: 'integer', description: 'prompt：prompts 数组下标' },
                character_id: { type: 'integer', description: 'prompt_order character_id，默认 global=100001' },
                old_str: { type: 'string', description: 'str_replace：被替换的精确原文（字面量，非正则）' },
                new_str: { type: 'string', description: 'str_replace 替换文本（空串=删除）；create 时作为初始正文' },
                text: { type: 'string', description: 'insert 插入的文本（也可用 new_str）' },
                insert_line: { type: 'number', description: 'insert 的 0-based 边界：0=开头，N=第 N 行之后' },
                replace_all: { type: 'boolean', description: 'str_replace 命中多处时是否全部替换；默认 false' },
            },
            required: ['asset', 'command'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const asset = String(args.asset || '');
            if (!TEXT_EDIT_SUPPORTED_ASSETS.includes(asset)) {
                return { ok: false, error: 'ST_TEXT_ASSET_UNSUPPORTED', message: `st_text_edit 当前仅支持 ${TEXT_EDIT_SUPPORTED_ASSETS.join('/')}；收到「${asset}」。CSS 请用 st_css_edit。` };
            }
            const command = String(args.command || '');
            try {
                const store = readPromptStore(host, args);
                if (store.error) return store.error;
                const read = projectPromptRead(store.prompts, store.promptOrder, args, { characterId: store.characterId });
                if (!read.ok) return read;
                const current = String(read.prompt?.content ?? '');

                let plan;
                if (command === 'str_replace') {
                    plan = applyStrReplace(current, { oldStr: args.old_str, newStr: args.new_str ?? '', replaceAll: args.replace_all === true });
                } else if (command === 'insert') {
                    plan = applyInsert(current, { insertLine: args.insert_line, text: args.text ?? args.new_str ?? '' });
                } else if (command === 'create') {
                    plan = applyCreate(current, { fileText: args.new_str ?? args.text ?? '' });
                } else {
                    return { ok: false, error: 'ST_TEXT_INVALID_COMMAND', message: `command 必须是 str_replace / insert / create，收到：${command}` };
                }
                const nextContent = plan.newContent ?? plan.content;

                // 走官方提示词更新计划（仅 content 字段），保证与 st_prompt_update 同一写通道。
                const upd = buildPromptUpdatePlan(store.prompts, store.promptOrder, { ...args, content: nextContent }, { characterId: store.characterId });
                if (!upd.ok) return upd;
                if (upd.prompts) store.oai.prompts = upd.prompts;
                if (upd.promptOrder) store.oai.prompt_order = upd.promptOrder;
                persistPromptSettings(host);

                return {
                    ok: true, asset, command,
                    identifier: upd.identifier, name: upd.name, characterId: store.characterId,
                    contentLength: nextContent.length, lines: nextContent.split('\n').length,
                    replacements: plan.replacements, insertedLines: plan.insertedLines, created: plan.created,
                    matchStartLine: plan.matchStartLine, matchEndLine: plan.matchEndLine, diff: plan.diff,
                    saved: true, noop: upd.noop === true, changedCount: upd.changedCount,
                    message: `提示词「${upd.name || upd.identifier}」正文已${command === 'create' ? '创建' : command === 'insert' ? '插入' : '替换'}并防抖保存。`,
                };
            } catch (err) {
                return { ok: false, error: err.code || 'ST_TEXT_EDIT_ERROR', message: err.message || String(err) };
            }
        },
    })));

    // ============ v0.14.0 ①③ 高危动作：消息删除 / 生成控制 ============

    // 17) 删除消息（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_message_delete',
        description: '删除 SillyTavern 当前聊天中指定 id 的消息（id 来自 st_chat_list/st_chat_search）。调用 ST 原生 deleteMessage，askConfirmation=false（确认由本扩展审批卡把关），deleteToolCalls=true 会连带清理工具调用消息；ST 原生语义会删除该消息及其后到上一条用户消息边界之间的连续消息，不可恢复。高危，需要用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: { id: { type: 'number', description: '要删除的消息在 chat 数组中的下标（必填）' } },
            required: ['id'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const id = Number(args.id);
            if (!Number.isInteger(id) || id < 0) {
                return { ok: false, error: 'INVALID_ARGS', message: '参数 id 必须是非负整数（消息下标）。' };
            }
            if (typeof host.deleteMessage !== 'function') {
                return { ok: false, error: 'ST_DELETE_UNAVAILABLE', message: '宿主未暴露 deleteMessage。' };
            }
            try {
                // askConfirmation=false：不弹 ST 原生确认；审批由 approval 内核负责。
                await host.deleteMessage(id, undefined, false, true);
                return { ok: true, deletedId: id, executed: true, note: '已调用 ST 原生 deleteMessage；若该 id 不存在则 ST 静默忽略。' };
            } catch (err) {
                return { ok: false, error: 'ST_DELETE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 18) 中止生成（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_abort',
        description: '中止 SillyTavern 当前正在进行的生成（调用 stopGeneration，中断流式请求并 emit GENERATION_STOPPED）。会打断用户当前生成，高危，需要用户审批。',
        risk: 'high',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (typeof host.stopGeneration !== 'function') {
                return { ok: false, error: 'ST_STOP_UNAVAILABLE', message: '宿主未暴露 stopGeneration。' };
            }
            try {
                const stopped = host.stopGeneration();
                return { ok: true, stopped: !!stopped };
            } catch (err) {
                return { ok: false, error: 'ST_STOP_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 19) 触发生成（高危，审批；后台触发不阻塞工具管线）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_start',
        description: '在 SillyTavern 中触发一次真实生成（调用 Generate，type 默认 normal，可选 continue）。会消耗模型额度并在酒馆界面呈现，高危，需要用户审批。工具仅后台触发并立即返回，不等待完整生成结束。',
        risk: 'high',
        timeoutMs: 15000,
        parameters: {
            type: 'object',
            properties: { type: { type: 'string', enum: ['normal', 'continue'], description: '生成类型，默认 normal' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (typeof host.generate !== 'function') {
                return { ok: false, error: 'ST_GENERATE_UNAVAILABLE', message: '宿主未暴露 generate。' };
            }
            const type = args.type === 'continue' ? 'continue' : 'normal';
            try {
                // 后台触发：不 await 完整生成（可能长达数十秒），避免工具管线长挂起；错误仅记录。
                Promise.resolve(host.generate(type, {})).catch((err) => {
                    try { console.warn('[st-dsh] st_generation_start 后台生成失败：', err); } catch { /* ignore */ }
                });
                return { ok: true, started: true, type, note: '已在酒馆后台触发生成，结果在酒馆聊天界面呈现。' };
            } catch (err) {
                return { ok: false, error: 'ST_GENERATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 20) 重生成最新回复（高危，审批；走官方 /regenerate）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_regenerate',
        description: '让 SillyTavern 重新生成最新一条助手回复（执行官方 /regenerate 命令，等价于点击重生成）。会消耗模型额度并覆盖/追加回复，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : null;
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommandsWithOptions。' };
            try {
                const result = await runner('/regenerate', { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command: '/regenerate', result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_REGENERATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 20b) v0.38.0 静默 AI 补全：当前预设开关 + 流式开关（高危，审批；消耗模型额度，不写入聊天）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_ai_generate',
        description: '静默调用酒馆当前模型生成一段文本（不写入聊天记录），用于写卡/试跑/创作补全。两个核心开关：①use_preset（默认 false）：true=走酒馆助手 generate，完整继承当前启用预设的文风/破限/采样/提示词模板（preset_name=in_use），默认 isolate_context=true 用 overrides 抹掉角色卡/人设/世界书/聊天记录，做到「借预设能力但不扮演」；false=generateRaw 纯净模式，只发 system_prompt+user_input，不经过预设。②stream（默认 false）：透传 should_stream 真流式请求，工具仍 await 最终全文一次性返回（面板可订阅流式事件做打字机）。可选 system_prompt（显式系统提示）、guard_prompt（预设模式 depth=0 创作护栏）、max_tokens、return_reasoning。优先使用酒馆助手 JS-Slash-Runner（真机已装）；未安装时降级 ST 原生 generateQuietPrompt/generateRaw（能力受限：quiet 通道强制非流式、预设通道不支持 overrides 隔离）。高危：消耗模型额度，需要用户审批。',
        risk: 'high',
        timeoutMs: 180000,
        parameters: {
            type: 'object',
            properties: {
                user_input: { type: 'string', description: '必填，发送给模型的用户输入（≤8000 字符）' },
                system_prompt: { type: 'string', description: '显式系统提示词（≤8000）。use_preset=false 时作为 ordered_prompts 的 system 消息；use_preset=true 且隔离时作为 chat_history 内的 system 消息' },
                use_preset: { type: 'boolean', description: '是否调用当前启用预设，默认 false。true=generate 完整预设能力；false=generateRaw 纯净隔离' },
                stream: { type: 'boolean', description: '是否流式请求，默认 false；底层 should_stream 透传，工具仍返回最终全文' },
                isolate_context: { type: 'boolean', description: 'use_preset=true 时是否抹掉角色卡/人设/世界书/聊天记录，默认 true（纯净写卡）；false 保留当前上下文' },
                guard_prompt: { type: 'string', description: 'use_preset=true 时注入 depth=0 的 system 护栏（≤2000），例如「以创作编辑身份回应，不要直接角色扮演」' },
                max_tokens: { type: 'number', description: '最大回复 token 数（1-32768）；酒馆助手通道经 custom_api 覆盖，原生通道经 responseLength' },
                return_reasoning: { type: 'boolean', description: '是否在结果中返回思考过程 reasoning，默认 false' },
            },
            required: ['user_input'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();

            const norm = normalizeAiGenerateArgs(args);
            if (!norm.ok) return norm;
            const v = norm.value;

            const tavernHelper = resolveTavernHelper(host, globalThis);
            const hasNativePreset = typeof host.generateQuietPrompt === 'function';
            const hasNativeRaw = typeof host.generateRaw === 'function';
            const channel = tavernHelper
                ? 'tavern-helper'
                : ((hasNativePreset || hasNativeRaw) ? 'st-native' : null);

            if (!channel) {
                return {
                    ok: false,
                    error: 'AI_GEN_UNAVAILABLE',
                    message: '宿主未暴露酒馆助手 generate/generateRaw，也无 ST 原生 generateQuietPrompt/generateRaw，无法执行 AI 补全。',
                };
            }

            const presetName = readCurrentPresetName(host, tavernHelper);
            const warnings = [];
            let raw;
            try {
                if (channel === 'tavern-helper') {
                    if (v.usePreset) {
                        raw = await tavernHelper.generate(buildTavernHelperPresetConfig(v));
                    } else {
                        raw = await tavernHelper.generateRaw(buildTavernHelperRawConfig(v));
                    }
                } else if (v.usePreset) {
                    if (v.stream) {
                        warnings.push('NATIVE_PRESET_NO_STREAM：ST 原生 quiet 预设通道强制非流式，stream=true 已忽略；安装酒馆助手可获真流式。');
                    }
                    if (v.isolateContext !== false) {
                        warnings.push('NATIVE_PRESET_NO_OVERRIDES：原生 generateQuietPrompt 不支持 overrides 隔离角色/聊天，仅 skipWIAN 跳过世界书；彻底隔离请用 use_preset=false 或酒馆助手。');
                    }
                    raw = await host.generateQuietPrompt(buildNativePresetOptions(v));
                } else {
                    if (v.stream) {
                        warnings.push('NATIVE_RAW_NO_STREAM：ST 原生 generateRaw 为 quiet 非流式，stream=true 已忽略。');
                    }
                    raw = await host.generateRaw(buildNativeRawOptions(v));
                }
            } catch (err) {
                return {
                    ok: false,
                    error: 'AI_GEN_ERROR',
                    message: String(err?.message || err),
                    channel,
                    mode: v.usePreset ? 'preset' : 'raw',
                    presetName: presetName || undefined,
                };
            }

            return normalizeAiGenerateResult(raw, {
                channel,
                mode: v.usePreset ? 'preset' : 'raw',
                streamed: v.stream === true && channel === 'tavern-helper',
                presetName,
                warnings,
            });
        },
    })));

    // ============ v0.14.0 ② 高危动作：切角色 / 切群 / 切模型 ============

    // 21) 切换当前角色（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_select',
        description: '切换 SillyTavern 当前激活角色（selectCharacterById）。会清空当前聊天视图并加载该角色聊天，属于重操作，高危，需要用户审批。可用 id（characters 下标）或 name（角色名，精确匹配，忽略大小写）指定。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'number', description: '角色在 characters 数组中的下标' },
                name: { type: 'string', description: '角色名（与 id 二选一）' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (typeof host.selectCharacterById !== 'function') {
                return { ok: false, error: 'ST_CHARACTER_SELECT_UNAVAILABLE', message: '宿主未暴露 selectCharacterById。' };
            }
            let id = args.id === undefined || args.id === null || args.id === '' ? null : Number(args.id);
            let name = '';
            if (id === null && args.name != null && String(args.name).trim()) {
                name = String(args.name).trim();
                const idx = (Array.isArray(host.characters) ? host.characters : [])
                    .findIndex((c) => c && String(c.name ?? c.data?.name ?? '').trim().toLowerCase() === name.toLowerCase());
                if (idx < 0) return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: `未找到名为「${name}」的角色。` };
                id = idx;
            }
            if (!Number.isInteger(id) || id < 0 || !Array.isArray(host.characters) || !host.characters[id]) {
                return { ok: false, error: 'INVALID_ARGS', message: '必须提供有效的角色 id 或 name。' };
            }
            try {
                await host.selectCharacterById(id, { switchMenu: false });
                return { ok: true, characterId: id, name: String(host.characters[id]?.name ?? name ?? '') };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_SELECT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 22) 切换当前群聊（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_select',
        description: '切换 SillyTavern 当前群聊（openGroupChat）。会清空当前聊天视图并加载该群聊天，高危，需要用户审批。需提供 groupId（来自 st_group_list）；默认打开该群最近一个聊天文件。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: { groupId: { type: 'string', description: '群聊 id（必填，来自 st_group_list）' } },
            required: ['groupId'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const groupId = String(args.groupId ?? '').trim();
            if (!groupId) return { ok: false, error: 'INVALID_ARGS', message: '参数 groupId 必填。' };
            if (typeof host.openGroupChat !== 'function') {
                return { ok: false, error: 'ST_GROUP_SELECT_UNAVAILABLE', message: '宿主未暴露 openGroupChat。' };
            }
            const group = (Array.isArray(host.groups) ? host.groups : []).find((g) => g && String(g.id) === groupId);
            if (!group) return { ok: false, error: 'ST_GROUP_NOT_FOUND', message: `未找到群 id「${groupId}」。` };
            const chatId = group.chat_id ?? (Array.isArray(group.chats) ? group.chats[0] : null);
            if (chatId == null) return { ok: false, error: 'ST_GROUP_NO_CHAT', message: `群「${group.name || groupId}」没有可打开的聊天文件。` };
            try {
                await host.openGroupChat(groupId, chatId);
                return { ok: true, groupId, chatId, name: String(group.name ?? '') };
            } catch (err) {
                return { ok: false, error: 'ST_GROUP_SELECT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 23) 切换当前模型（高危，审批；走官方 /model quiet=true）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_model_select',
        description: '在当前 API 源内切换生成模型（执行官方 /model <模型名> quiet=true）。会改变酒馆当前模型设置，高危，需要用户审批。跨 API 源切换需先用 st_slash 执行对应 /mainapi 命令；本工具不负责跨源。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: { model: { type: 'string', description: '目标模型名（必填，如 gpt-4o、claude-3-5-sonnet-latest）' } },
            required: ['model'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const model = requireString(args.model, 'model', 120);
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : null;
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommandsWithOptions。' };
            // 模型名含空格时用双引号包裹，避免斜杠命令参数解析断裂。
            const quoted = /\s/.test(model) ? `"${model.replace(/"/g, '\\"')}"` : model;
            const command = `/model ${quoted} quiet=true`;
            try {
                const result = await runner(command, { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command, model, result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_MODEL_SELECT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 24) 写 MVU/聊天变量（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_mvu_write',
        description: '写入 SillyTavern 变量：scope=local 写当前聊天变量（variables.local.set，自动保存聊天元数据），scope=global 写全局变量（variables.global.set，随后保存设置）。会真实修改酒馆数据，高危，需要用户审批。可选 index 用于数组/对象路径写入。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                scope: { type: 'string', enum: ['local', 'global'], description: '变量作用域，默认 local' },
                name: { type: 'string', description: '变量名（必填）' },
                value: { description: '要写入的值（字符串/数字/布尔/对象/数组）' },
                index: { type: 'string', description: '可选数组/对象下标路径' },
            },
            required: ['name', 'value'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scope = args.scope === 'global' ? 'global' : 'local';
            const name = requireString(args.name, 'name', 200);
            if (args.value === undefined || args.value === null) {
                return { ok: false, error: 'INVALID_ARGS', message: '参数 value 必填（可为空字符串/0/false，但不能为 null/undefined）。' };
            }
            const setter = host.variables?.[scope]?.set;
            if (typeof setter !== 'function') {
                return { ok: false, error: 'ST_MVU_WRITE_UNAVAILABLE', message: `宿主未暴露 variables.${scope}.set。` };
            }
            try {
                const writeArgs = args.index !== undefined && args.index !== null && String(args.index) !== ''
                    ? { index: args.index }
                    : {};
                await setter.call(host.variables[scope], name, args.value, writeArgs);
                // global 变量落在 extension_settings.variables.global，兜底持久化。
                if (scope === 'global' && typeof host.saveSettingsDebounced === 'function') {
                    try { host.saveSettingsDebounced(); } catch { /* 保存失败不影响写入返回 */ }
                }
                return { ok: true, scope, name, value: args.value, index: writeArgs.index ?? null };
            } catch (err) {
                return { ok: false, error: 'ST_MVU_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.15.0 深度结构化写：世界书条目只读列表 ============

    // 25) 世界书条目列表（只读，供条目写工具取 uid）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_world_entry_list',
        description: '列出指定世界书内的条目（uid/主关键词/备注/内容预览/是否禁用/常量）。只读，供 st_world_info_entry_write 的 uid 参数使用。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                book: { type: 'string', description: '世界书名称（必填）' },
                limit: { type: 'number', description: '最多返回条数，默认 200，最大 500' },
            },
            required: ['book'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const book = String(args.book ?? '').trim();
            if (!book) return { ok: false, error: 'INVALID_ARGS', message: '参数 book（世界书名称）必填。' };
            if (typeof host.loadWorldInfo !== 'function') {
                return { ok: false, error: 'ST_WORLDINFO_UNAVAILABLE', message: '宿主未暴露 loadWorldInfo。' };
            }
            const exists = await checkWorldBookExists(host, book);
            if (!exists.ok) return exists;
            try {
                const data = await host.loadWorldInfo(book);
                if (!data || typeof data !== 'object' || !data.entries) {
                    // 数据源全不可用（uncertain）时的兜底：loadWorldInfo 对不存在书可能返回 null
                    return { ok: false, error: 'ST_WORLD_BOOK_NOT_FOUND', message: `未找到世界书「${book}」或其结构缺少 entries。` };
                }
                return { ok: true, book, ...projectWorldEntryList(data, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_WORLD_ENTRY_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.15.0 高危深度写：消息编辑 / 聊天重命名 / 角色卡写 / API 源 / 世界书条目 ============

    // 26) 编辑单条聊天消息（高危，审批；改 chat 数组 + 重渲染 + 持久化）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_message_edit',
        description: '编辑 SillyTavern 当前聊天中指定 id 消息的正文（id 必须来自 st_chat_list 的 messages[].id，即 chat 数组 0-based 下标；酒馆 UI 楼层号 = id + 1，不要把 UI 楼层号直接当 id，需减 1）。直接改写 chat 数组对应消息，调用 updateMessageBlock 重渲染并 saveChat 持久化。仅改正文 mes，不改角色/时间/滑动档；swipe 可选指定滑动档下标。不可恢复，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'number', description: '消息在 chat 数组中的下标（必填）' },
                text: { type: 'string', description: '新的消息正文（必填，非空）' },
                swipe: { type: 'number', description: '可选滑动档下标（默认当前档）' },
            },
            required: ['id', 'text'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeMessageEditArgs(args);
            if (!norm.ok) return norm;
            if (!Array.isArray(host.chat) || !host.chat[norm.id]) {
                return { ok: false, error: 'ST_MESSAGE_NOT_FOUND', message: `消息 id ${norm.id} 不存在。` };
            }
            if (typeof host.updateMessageBlock !== 'function') {
                return { ok: false, error: 'ST_MESSAGE_EDIT_UNAVAILABLE', message: '宿主未暴露 updateMessageBlock。' };
            }
            const message = host.chat[norm.id];
            const previous = String(message.mes ?? '');
            try {
                message.mes = norm.text;
                if (norm.swipe !== null && Array.isArray(message.swipes) && message.swipes[norm.swipe] !== undefined) {
                    message.mes = norm.text; // 主档 mes 始终更新；swipe 档同步写
                    message.swipes[norm.swipe] = norm.text;
                }
                host.updateMessageBlock(norm.id, message, { rerenderMessage: true });
                if (typeof host.saveChat === 'function') {
                    await host.saveChat();
                }
                return { ok: true, editedId: norm.id, previousLength: previous.length, newLength: norm.text.length, saved: true };
            } catch (err) {
                return { ok: false, error: 'ST_MESSAGE_EDIT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 27) 重命名当前聊天文件（高危，审批；走官方 renameChat）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_rename',
        description: '重命名 SillyTavern 当前角色/群聊天文件（调用官方 renameChat，自动带当前角色/群上下文）。oldName 缺省使用当前聊天 id；newName 为新文件名（不含扩展名也可）。会改变聊天文件名，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                newName: { type: 'string', description: '新聊天文件名（必填）' },
                oldName: { type: 'string', description: '旧聊天文件名（可选，缺省当前聊天）' },
            },
            required: ['newName'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeChatRenameArgs(args);
            if (!norm.ok) return norm;
            if (typeof host.renameChat !== 'function') {
                return { ok: false, error: 'ST_CHAT_RENAME_UNAVAILABLE', message: '宿主未暴露 renameChat。' };
            }
            const oldName = norm.oldName || String(host.chatId ?? '');
            if (!oldName) return { ok: false, error: 'ST_CHAT_ID_MISSING', message: '无法确定当前聊天文件名，请显式提供 oldName。' };
            try {
                const result = await host.renameChat(oldName, norm.newName);
                return { ok: true, oldName, newName: norm.newName, result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_RENAME_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 28) 结构化写角色卡字段（高危，审批；官方 POST /api/characters/merge-attributes，V1/V2 双写）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_write',
        description: '结构化更新 SillyTavern 角色卡（官方 /api/characters/merge-attributes 深合并并过 TavernCardValidator）。可改：name 显示名、description 角色描述、personality 性格、scenario 场景、firstMessage 主开场白、alternateGreetings 备用开场白（字符串数组，整体替换；多条必须用数组，字符串视为单条且不按换行拆分）、messageExamples 示例对话、systemPrompt、postHistoryInstructions、creatorNotes、creator、characterVersion、tags（数组或逗号串）、favorite、talkativeness、world 绑定世界书、depthPrompt 深度注入 {prompt,depth,role}。char 传角色名或 avatar 文件名，缺省当前角色。只更新提供的字段；数组（tags/alternateGreetings）为整体替换。开场白 firstMessage/alternateGreetings 按 ST 原生格式处理：真实换行 + 星号 Markdown 动作描写，默认修复双重转义残留（字面反斜杠+n），可用 normalize_newlines/normalize_slash_n 控制。落盘后刷新角色列表，当前聊天需新开聊天才会完全应用新卡设定。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                char: { type: 'string', description: '目标角色名或 avatar 键（.png 可省略）；缺省尝试当前激活角色' },
                name: { type: 'string', description: '显示名（只改卡内名称，不重命名头像文件）' },
                description: { type: 'string', description: '角色描述（人设/背景/外貌，V1 与 data 双写）' },
                personality: { type: 'string', description: '性格' },
                scenario: { type: 'string', description: '场景' },
                firstMessage: { type: 'string', description: '主开场白（first_mes）。ST 原生格式：真实换行（JSON 参数中写作换行转义序列，解析后为换行符），动作/心理描写用 *…* 包裹的 Markdown 斜体；不要写字面斜杠 n 作为换行。写入时默认把误写的字面反斜杠加 n（双重转义残留）归一为真实换行。' },
                normalize_newlines: { type: 'boolean', description: '是否把开场白中误写的字面反斜杠+n（JSON 双重转义残留）归一为真实换行，默认 true；传 false 保持原样。' },
                normalize_slash_n: { type: 'boolean', description: '是否把字面斜杠 n（被当作换行占位）转换为真实换行，默认 false（避免误伤 URL/路径片段）；确认斜杠 n 均为换行时传 true。' },
                alternateGreetings: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '备用开场白数组（data.alternate_greetings，整体替换；传空数组清空）。多条务必用数组。',
                },
                messageExamples: { type: 'string', description: '示例对话（mes_example，使用 <START> 分段）' },
                creatorNotes: { type: 'string', description: '创作者备注' },
                systemPrompt: { type: 'string', description: '系统提示词（data.system_prompt）' },
                postHistoryInstructions: { type: 'string', description: '历史后指令/越狱提示（post_history_instructions）' },
                creator: { type: 'string', description: '创作者署名' },
                characterVersion: { type: 'string', description: '角色版本号' },
                tags: { type: 'array', items: { type: 'string' }, description: '标签数组（也接受逗号分隔字符串），整体替换' },
                favorite: { type: 'boolean', description: '是否收藏' },
                talkativeness: { type: 'number', description: '群聊发言倾向 0.0~1.0' },
                world: { type: 'string', description: '绑定的世界书逻辑名（data.extensions.world，需已存在）' },
                depthPrompt: {
                    type: 'object',
                    description: '深度注入提示 data.extensions.depth_prompt：{prompt 文本, depth 整数深度, role: system/user/assistant}',
                    properties: {
                        prompt: { type: 'string' },
                        depth: { type: 'number' },
                        role: { type: 'string', enum: ['system', 'user', 'assistant'] },
                    },
                },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const built = buildCharacterMergeBody(args);
            if (!built.ok) return built;
            const target = resolveCharacterAvatar(host, args.char);
            if (!target.avatar) {
                return target.currentUnresolved
                    ? { ok: false, error: 'ST_CHARACTER_AVATAR_UNRESOLVED', message: '无法确定当前角色的 avatar 文件名，请显式传入 char（角色名或 avatar）。' }
                    : { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: `未找到角色「${args.char}」。可用 st_character_list 核对名称/avatar。` };
            }
            built.body.avatar = target.avatar;
            try {
                const resp = await postJson(host, '/api/characters/merge-attributes', built.body);
                if (!resp || !resp.ok) {
                    const detail = resp ? await resp.text().catch(() => '') : 'no response';
                    return {
                        ok: false, error: 'ST_CHARACTER_WRITE_ERROR',
                        message: `保存角色失败（HTTP ${resp?.status ?? '?'}）。${String(detail).slice(0, 500)}`,
                    };
                }
                try { await host.getCharacters?.(); } catch { /* 列表刷新失败不影响已落盘 */ }
                return {
                    ok: true, action: 'character_write', avatar: target.avatar,
                    name: target.character?.name ?? args.name ?? null,
                    changed: built.changed,
                    greetingNotes: built.greetingNotes,
                    message: `角色「${target.character?.name ?? target.avatar}」已更新：${built.changed.join('、')}。新聊天生效。`,
                };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 29) 跨 API 源切换（高危，审批；走官方 /api <source> quiet=true）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_api_source_switch',
        description: '切换 SillyTavern 当前 API 源（走官方 /api <source> quiet=true，由 CONNECT_API_MAP 驱动，会联动 main_api 与 chat_completion_source 并尝试连接）。source 必须是已注册源键（如 openai/claude/openrouter/custom/makersuite）。切换后可用 st_model_select 在该源内选模型。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: { source: { type: 'string', description: 'API 源键（必填，来自 st_model_list 的 apiSources）' } },
            required: ['source'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const sources = host.CONNECT_API_MAP && typeof host.CONNECT_API_MAP === 'object' ? Object.keys(host.CONNECT_API_MAP) : [];
            const norm = normalizeApiSourceSwitchArgs(args, sources);
            if (!norm.ok) return norm;
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : null;
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommandsWithOptions。' };
            const command = `/api ${norm.source} quiet=true`;
            try {
                const result = await runner(command, { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command, source: norm.source, result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_API_SOURCE_SWITCH_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 30) 世界书条目新建/更新/删除（高危，审批；create/update 走官方斜杠，delete 走 load→改→save）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_world_info_entry_write',
        description: '结构化写 SillyTavern 世界书条目，支持 ST 1.19 全部常用条目设置。action=create 新建（可同时带任意设置，返回 uid）；action=update 按 uid 批量改字段（可直接平铺 position/depth/constant/keysecondary 等，或用 fields 对象；兼容旧的单字段 field+value）；action=delete 删除。写入走官方 loadWorldInfo→改 entries[uid]→saveWorldInfo→刷新编辑器（create 先用 /createentry 取 uid）。\n字段取值：key/keysecondary 为关键词数组（或逗号串）；selectiveLogic 触发逻辑 and_any(0)/not_all(1)/not_any(2)/and_all(3)；position 插入位置 before_char(0)/after_char(1)/before_an(2)/after_an(3)/at_depth(4)/before_em(5)/after_em(6)/outlet(7)；role 为 at_depth 消息角色 system(0)/user(1)/assistant(2)；probability 0~100 且 useProbability=true 才生效；depth/scanDepth/order/delayUntilRecursion 为整数；caseSensitive/matchWholeWords/useGroupScoring 传 null 表示跟随全局；sticky/cooldown/delay 为整数或 null；另有 excludeRecursion/preventRecursion、matchPersonaDescription/matchCharacterDescription/matchCharacterPersonality/matchCharacterDepthPrompt/matchScenario/matchCreatorNotes 匹配范围开关、group/groupOverride/groupWeight、outletName/automationId/addMemo/vectorized/ignoreBudget。书不存在默认报错；仅 create 且显式 createBookIfMissing=true 才先建书。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                book: { type: 'string', description: '世界书名称（必填，不含 .json）' },
                action: { type: 'string', enum: ['create', 'update', 'delete'], description: '操作类型，默认 update' },
                uid: { type: 'string', description: '条目 uid（update/delete 必填，来自 st_world_entry_list）' },
                // 关键词与正文
                key: { type: 'array', items: { type: 'string' }, description: '主关键词数组（也接受逗号分隔字符串）' },
                keysecondary: { type: 'array', items: { type: 'string' }, description: '次关键词数组（selective 选择性触发时配合 selectiveLogic）' },
                comment: { type: 'string', description: '条目备注名（仅编辑器显示）' },
                content: { type: 'string', description: '条目正文（注入给 AI 的内容）' },
                // 触发
                constant: { type: 'boolean', description: '常量条目（蓝灯）：无视关键词始终注入' },
                selective: { type: 'boolean', description: '是否启用次关键词选择性过滤' },
                selectiveLogic: { type: 'string', description: '次键逻辑：and_any/not_all/not_any/and_all（或 0-3）' },
                disable: { type: 'boolean', description: '是否禁用该条目' },
                addMemo: { type: 'boolean', description: '是否把备注作为注入标题' },
                vectorized: { type: 'boolean', description: '是否参与向量匹配' },
                ignoreBudget: { type: 'boolean', description: '是否忽略上下文预算强制注入' },
                useProbability: { type: 'boolean', description: '是否启用概率触发' },
                probability: { type: 'number', description: '触发概率 0~100（useProbability=true 时生效）' },
                // 位置/深度/顺序
                order: { type: 'number', description: '插入顺序（同位置内排序，默认 100）' },
                position: { type: 'string', description: '插入位置：before_char/after_char/before_an/after_an/at_depth/before_em/after_em/outlet（或 0-7）' },
                depth: { type: 'number', description: 'position=at_depth 时距最新消息的深度' },
                scanDepth: { type: 'number', description: '扫描深度（整数或 null 跟随全局）' },
                role: { type: 'string', description: 'at_depth 注入角色：system/user/assistant（或 0/1/2）' },
                outletName: { type: 'string', description: 'position=outlet 时的出口槽名称' },
                // 递归
                excludeRecursion: { type: 'boolean', description: '排除递归：本条目内容不参与后续关键词扫描' },
                preventRecursion: { type: 'boolean', description: '阻止递归：命中后不再由它触发其他条目' },
                delayUntilRecursion: { type: 'number', description: '延迟到第 N 层递归才允许触发（整数）' },
                // 匹配选项（null=全局）
                caseSensitive: { type: 'boolean', description: '区分大小写；null 跟随全局' },
                matchWholeWords: { type: 'boolean', description: '整词匹配；null 跟随全局' },
                useGroupScoring: { type: 'boolean', description: '启用分组评分；null 跟随全局' },
                // 附加匹配范围
                matchPersonaDescription: { type: 'boolean', description: '关键词也匹配用户人设描述' },
                matchCharacterDescription: { type: 'boolean', description: '关键词也匹配角色描述' },
                matchCharacterPersonality: { type: 'boolean', description: '匹配角色性格' },
                matchCharacterDepthPrompt: { type: 'boolean', description: '匹配角色深度提示' },
                matchScenario: { type: 'boolean', description: '匹配场景' },
                matchCreatorNotes: { type: 'boolean', description: '匹配创作者备注' },
                // 分组
                group: { type: 'string', description: '条目分组名' },
                groupOverride: { type: 'boolean', description: '是否覆盖分组默认设置' },
                groupWeight: { type: 'number', description: '分组评分权重（≥0）' },
                // 定时效果
                sticky: { type: 'number', description: '粘性持续轮数（整数或 null 关闭）' },
                cooldown: { type: 'number', description: '触发后冷却轮数（整数或 null）' },
                delay: { type: 'number', description: '首次触发延迟轮数（整数或 null）' },
                automationId: { type: 'string', description: '关联的自动化 ID' },
                // 批量/旧通道
                fields: { type: 'object', description: '批量设置对象，键为上述任一字段（如 {"position":"at_depth","depth":2,"role":"system"}）；与平铺参数合并' },
                field: { type: 'string', description: '【旧版兼容】单字段更新名，配合 value' },
                value: { description: '【旧版兼容】单字段更新值' },
                createBookIfMissing: { type: 'boolean', description: '仅 action=create：书明确不存在时先建书再写首条（默认 false）。update/delete 不自动建书。' },
            },
            required: ['book'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeWorldEntryWriteArgs(args);
            if (!norm.ok) return norm;
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : null;
            const quote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
            const requireWI = () => {
                if (typeof host.loadWorldInfo !== 'function' || typeof host.saveWorldInfo !== 'function') {
                    return { ok: false, error: 'ST_WORLDINFO_UNAVAILABLE', message: '宿主未暴露 loadWorldInfo/saveWorldInfo。' };
                }
                return { ok: true };
            };
            try {
                // 所有动作先校验书存在（异步双源：world_names + /api/worldinfo/list 磁盘实时清单）。
                // 明确不存在时 create/update/delete 统一拒绝（v0.15.1 语义）；同会话刚落盘但 world_names
                // 滞后的书由磁盘清单源识别，不会被误拒。
                const bookCheck = await checkWorldBookExists(host, norm.book);
                const autoCreateBook = norm.action === 'create' && args?.createBookIfMissing === true;
                let bookCreated = false;
                if (bookCheck.exists === false) {
                    // 明确不存在：默认保持 v0.15.2 拒绝语义；仅 create + 显式 createBookIfMissing=true 时，
                    // 在同一次已审批工具调用内先建空书再写首条（建书意图在审批参数中可见，不偷偷建书）。
                    if (!autoCreateBook) return bookCheck;
                    const nameNorm = normalizeWorldBookName(norm.book);
                    if (!nameNorm.ok) return nameNorm;
                    try {
                        const created = await createEmptyWorldBook(host, norm.book);
                        if (!created.ok) return created;
                        bookCreated = true;
                    } catch (err) {
                        return { ok: false, error: 'ST_WORLD_BOOK_CREATE_ERROR', message: `自动创建世界书「${norm.book}」失败：${String(err?.message || err)}` };
                    }
                } else if (bookCheck.exists === null && autoCreateBook) {
                    // 自动建书要求明确「不存在」；无法确认时绝不 save 空书（可能覆盖既有书），保守中止。
                    return {
                        ok: false, error: 'ST_WORLD_BOOK_EXISTS_UNCERTAIN',
                        message: `无法确认世界书「${norm.book}」是否存在，createBookIfMissing 自动建书保守中止；请先用 st_world_info / st_world_entry_list 核对后重试。`,
                    };
                } else if (!bookCheck.ok) {
                    // 其他明确错误；普通调用在 uncertain 降级时 ok=true/exists=null，放行由 loadWorldInfo 兜底。
                    return bookCheck;
                }

                if (norm.action === 'create') {
                    if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommandsWithOptions。' };
                    const wi = requireWI();
                    if (!wi.ok) return wi;
                    // create 前快照已有 uid，用于 create 后回读比对（不依赖 slash 返回值形态）
                    let beforeEntries = null;
                    try {
                        const beforeData = await host.loadWorldInfo(norm.book);
                        beforeEntries = pickWorldEntries(beforeData);
                    } catch { beforeEntries = null; }
                    const cmd = `/createentry file=${quote(norm.book)}${norm.key ? ` key=${quote(norm.key)}` : ''}${norm.content ? ` ${quote(norm.content)}` : ''}`;
                    const result = await runner(cmd, { handleParserErrors: true, handleExecutionErrors: false });
                    // /createentry 经 executeSlashCommandsWithOptions 可能返回对象而非裸 uid，故回读提取真实 uid
                    let uid = null;
                    for (let i = 0; i < 6 && uid === null; i++) {
                        await sleepMs(250);
                        try {
                            const afterData = await host.loadWorldInfo(norm.book);
                            const afterEntries = pickWorldEntries(afterData);
                            if (afterEntries) {
                                uid = extractCreatedEntryUid(beforeEntries, afterEntries, { key: norm.key });
                            }
                        } catch { /* 重试 */ }
                    }
                    // 若创建时还带了 key/content 之外的结构化设置（位置/深度/概率/次键等），
                    // 回读到 uid 后走与 update 相同的 load→改→save 通道一次性应用。
                    const extraSettingKeys = Object.keys(norm.settings || {})
                        .filter((k) => k !== 'key' && k !== 'content');
                    let appliedSettings = null;
                    let entryProjection = null;
                    let settingsWarning = null;
                    if (extraSettingKeys.length && uid !== null) {
                        const applied = await applyEntrySettings(host, norm.book, uid, norm.settings);
                        if (applied.ok) {
                            appliedSettings = extraSettingKeys;
                            try {
                                entryProjection = projectWorldEntryList({ entries: { [uid]: applied.entry } }).entries[0] || null;
                            } catch { /* 投影仅用于回显 */ }
                        } else {
                            settingsWarning = `条目已创建（uid=${uid}），但附加设置写入失败：${applied.message}`;
                        }
                    } else if (extraSettingKeys.length && uid === null) {
                        settingsWarning = '条目已创建但未能回读 uid，附加设置未写入；请用 st_world_entry_list 查到 uid 后再 update。';
                    }
                    return {
                        ok: true, action: 'create', book: norm.book, command: cmd,
                        bookCreated,
                        uid,
                        uidResolved: uid !== null,
                        appliedSettings,
                        entry: entryProjection,
                        slashResult: result === undefined ? null : String(result),
                        warning: settingsWarning || undefined,
                        message: uid === null ? '条目已创建，但未能回读 uid；请用 st_world_entry_list 查询后再 update/delete。' : undefined,
                    };
                }

                if (norm.action === 'update') {
                    const wi = requireWI();
                    if (!wi.ok) return wi;
                    // 官方等价持久化路径：load→校验 uid→批量 assign（数组/枚举/null 三态已规范化）→save→刷新编辑器。
                    const applied = await applyEntrySettings(host, norm.book, norm.uid, norm.settings);
                    if (!applied.ok) return applied;
                    let entryProjection = null;
                    try {
                        entryProjection = projectWorldEntryList({ entries: { [norm.uid]: applied.entry } }).entries[0] || null;
                    } catch { /* 投影仅用于回显 */ }
                    return {
                        ok: true, action: 'update', book: norm.book, uid: norm.uid,
                        updated: Object.keys(norm.settings),
                        field: norm.field || null,
                        entry: entryProjection,
                        saved: true,
                    };
                }

                // delete：官方无斜杠命令，直接 load→删→save（审批内核已把关，不弹 ST 原生确认）
                const wi = requireWI();
                if (!wi.ok) return wi;
                const data = await host.loadWorldInfo(norm.book);
                const entries = pickWorldEntries(data);
                if (!entries) {
                    return { ok: false, error: 'ST_WORLD_BOOK_NOT_FOUND', message: `未找到世界书「${norm.book}」。` };
                }
                if (!Object.prototype.hasOwnProperty.call(entries, norm.uid)) {
                    return { ok: false, error: 'ST_WORLD_ENTRY_NOT_FOUND', message: `世界书「${norm.book}」中不存在 uid=${norm.uid} 的条目。` };
                }
                delete entries[norm.uid];
                await host.saveWorldInfo(norm.book, data, true);
                if (typeof host.reloadWorldInfoEditor === 'function') {
                    try { host.reloadWorldInfoEditor(norm.book); } catch { /* 编辑器刷新失败不影响落盘 */ }
                }
                return { ok: true, action: 'delete', book: norm.book, uid: norm.uid, saved: true };
            } catch (err) {
                return { ok: false, error: 'ST_WORLD_ENTRY_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 31) 新建角色卡（高危，审批；官方 POST /api/characters/create，头像缺省走服务端默认）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_create',
        description: '在 SillyTavern 新建一张角色卡（官方 /api/characters/create，可一次性写入 name/description/personality/scenario/firstMessage/messageExamples/systemPrompt/postHistoryInstructions/creatorNotes/creator/characterVersion/tags/favorite/talkativeness/world；不传头像时使用系统默认头像）。同名角色已存在时拒绝创建（绝不覆盖，改已有卡请用 st_character_write）。开场白按 ST 原生格式（真实换行 + 星号 Markdown 动作）规范化，默认修复双重转义残留，可用 normalize_newlines/normalize_slash_n 控制。创建后刷新角色列表但不自动切换（切换会清空当前聊天，需要时再调 st_character_select）。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '新角色名（必填）' },
                description: { type: 'string', description: '角色描述' },
                personality: { type: 'string', description: '性格' },
                scenario: { type: 'string', description: '场景' },
                firstMessage: { type: 'string', description: '开场白（first_mes）。ST 原生格式：真实换行（JSON 参数中写作换行转义序列），动作描写用 *…* Markdown 斜体；不要写字面斜杠 n。默认修复双重转义残留，可用 normalize_newlines/normalize_slash_n 控制。' },
                normalize_newlines: { type: 'boolean', description: '是否把字面反斜杠+n（双重转义残留）归一为真实换行，默认 true；传 false 保持原样。' },
                normalize_slash_n: { type: 'boolean', description: '是否把字面斜杠 n 转换为真实换行，默认 false（避免误伤 URL/路径）；确认均为换行时传 true。' },
                messageExamples: { type: 'string', description: '示例对话' },
                creatorNotes: { type: 'string', description: '创作者备注' },
                systemPrompt: { type: 'string', description: '系统提示词' },
                postHistoryInstructions: { type: 'string', description: '历史后指令（越狱提示）' },
                creator: { type: 'string', description: '创作者' },
                characterVersion: { type: 'string', description: '角色版本' },
                tags: { type: 'string', description: '标签，逗号分隔（数组也可）' },
                favorite: { type: 'boolean', description: '是否收藏' },
                talkativeness: { type: 'number', description: '群聊发言倾向 0.0~1.0' },
                world: { type: 'string', description: '绑定的世界书名（需已存在）' },
                alternateGreetings: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '备用开场白数组（多条开场白；数组可靠落盘，推荐）。字符串视为单条。',
                },
                depthPrompt: {
                    type: 'object',
                    description: '深度注入 {prompt, depth, role: system/user/assistant}',
                    properties: {
                        prompt: { type: 'string' },
                        depth: { type: 'number' },
                        role: { type: 'string', enum: ['system', 'user', 'assistant'] },
                    },
                },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeCharacterCreateArgs(args);
            if (!norm.ok) return norm;
            // 重名拒绝：create 端点对同名的落盘/去重行为依赖服务端 getPngName，工具层先保证不覆盖既有卡。
            if (Array.isArray(host.characters)) {
                const existing = findCharacterMatch(host.characters, norm.chName);
                if (existing) {
                    return {
                        ok: false, error: 'ST_CHARACTER_EXISTS',
                        message: `已存在同名角色「${norm.chName}」（avatar=${existing.avatar ?? ''}）。为避免覆盖，新建被拒绝；要修改该卡请用 st_character_write。`,
                    };
                }
            }
            const http = typeof host.fetch === 'function' ? host.fetch.bind(host)
                : (typeof fetch === 'function' ? fetch : null);
            if (!http || typeof FormData === 'undefined') {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '当前宿主环境不支持 FormData/fetch，无法调用角色创建接口。' };
            }
            // multipart 不能手设 Content-Type（缺 boundary）；用官方 getRequestHeaders({omitContentType:true})。
            let headers = {};
            try {
                if (typeof host.getRequestHeaders === 'function') {
                    headers = host.getRequestHeaders({ omitContentType: true }) || {};
                }
            } catch { headers = {}; }
            const form = new FormData();
            form.append('ch_name', norm.chName);
            for (const [key, value] of Object.entries(norm.fields)) form.append(key, String(value));
            try {
                const resp = await http('/api/characters/create', {
                    method: 'POST', headers, body: form, cache: 'no-cache',
                });
                if (!resp || !resp.ok) {
                    const detail = resp ? await resp.text().catch(() => '') : 'no response';
                    return {
                        ok: false, error: 'ST_CHARACTER_CREATE_ERROR',
                        message: `创建角色失败（HTTP ${resp?.status ?? '?'}）。${String(detail).slice(0, 300)}`,
                    };
                }
                const avatar = (await resp.text().catch(() => '')).trim();
                // 备用开场白数组 / depth_prompt 嵌套对象走 merge-attributes 补写
                // （multipart 对同名数组与 JSON 嵌套不可靠；基础文本字段已由 create 双写）。
                let supplemental = null;
                let supplementalError = null;
                const complex = buildCharacterComplexData(args);
                if (complex && complex.ok === false) {
                    supplementalError = complex.message || '复杂字段校验失败';
                } else if (complex && complex.data && avatar) {
                    try {
                        // complex 形如 { data: { alternate_greetings, extensions } }；
                        // merge-attributes 按 V2 卡结构深合并，必须保留 data 包裹层，
                        // 不能展开 complex.data（否则写到卡根的无效 V1 键，HTTP 200 但 V2 读不回）。
                        const mResp = await postJson(host, '/api/characters/merge-attributes', { avatar, data: complex.data });
                        if (!mResp.ok) {
                            supplementalError = `HTTP ${mResp.status} ${(await mResp.text().catch(() => '')).slice(0, 200)}`;
                        } else {
                            supplemental = Object.keys(complex.data);
                        }
                    } catch (err) {
                        supplementalError = String(err?.message || err);
                    }
                }
                // 刷新宿主角色清单（getCharacters 会重建 characters 数组）；失败不影响已落盘的卡。
                try { await host.getCharacters?.(); } catch { /* 列表刷新可由 ST 自行重试 */ }
                return {
                    ok: true, created: true, name: norm.chName, avatar: avatar || null,
                    fields: Object.keys(norm.fields),
                    supplementalMerged: supplemental,
                    greetingNotes: norm.greetingNotes,
                    warning: supplementalError ? `角色已创建，但备用开场白/深度提示补写失败：${supplementalError}` : undefined,
                    message: `角色「${norm.chName}」已创建${avatar ? `（${avatar}）` : ''}；未自动切换，需要切换请调用 st_character_select。`,
                };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_CREATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 32) 新建空世界书（高危，审批；同名/不确定一律不覆盖，明确不存在才落盘）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_world_book_create',
        description: '在 SillyTavern 世界书目录新建一本空世界书（saveWorldInfo 立即落盘并刷新清单），随后可用 st_world_info_entry_write 写条目。同名书已存在时拒绝（用空 entries 保存会覆盖现有全部条目，绝不自动覆盖）；宿主清单与磁盘接口都无法确认不存在时也保守拒绝。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '新世界书名称（逻辑名，不含 .json 与路径分隔符）' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeWorldBookName(args.name ?? args.book);
            if (!norm.ok) return norm;
            const check = await checkWorldBookExists(host, norm.book);
            if (check.exists === true) {
                return {
                    ok: false, error: 'ST_WORLD_BOOK_EXISTS',
                    message: `世界书「${norm.book}」已存在（来源 ${check.source || '清单'}）。为避免空内容覆盖，新建被拒绝；要追加条目请用 st_world_info_entry_write。`,
                };
            }
            if (check.exists === null || check.uncertain) {
                return {
                    ok: false, error: 'ST_WORLD_BOOK_EXISTS_UNCERTAIN',
                    message: `无法确认世界书「${norm.book}」是否存在（宿主清单与磁盘接口均不可用），为避免覆盖已保守中止；请先用 st_world_info 核对或稍后重试。`,
                };
            }
            // check.exists === false：双源明确不存在。
            try {
                const created = await createEmptyWorldBook(host, norm.book);
                if (!created.ok) return created;
                return { ok: true, action: 'create_book', book: norm.book, created: true };
            } catch (err) {
                return { ok: false, error: 'ST_WORLD_BOOK_CREATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.20.0 聊天操控补全：swipe 档位 / 会话文件 / 系统旁白 ============

    /** 取当前会话标识（优先 getCurrentChatId，回退 context.chatId），用于禁止删除当前文件。 */
    const resolveCurrentChatId = async (host) => {
        try {
            if (typeof host.getCurrentChatId === 'function') {
                const id = await host.getCurrentChatId();
                if (id) return String(id);
            }
        } catch { /* 回退 */ }
        return host.chatId != null && host.chatId !== '' ? String(host.chatId) : '';
    };

    // 35) swipe 档位列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_swipe_list',
        description: '列出 SillyTavern 当前聊天里的多回复档位（swipe）。不传 messageId 时只返回拥有多个候选回复的消息；传 messageId 返回指定消息（含当前档位与档位数）。includePreviews=true 时附带每一档的文本短预览。只读，不切换、不生成。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                messageId: { type: 'number', description: '可选，指定消息下标；缺省列出所有多档位消息' },
                includePreviews: { type: 'boolean', description: '是否返回每档文本预览，默认 false（仅当前正文预览）' },
                previewChars: { type: 'number', description: '单条/单档预览截断字符数，默认 200，上限 1000' },
                limit: { type: 'number', description: '列出消息条数上限，默认 100，最大 200' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const result = projectSwipeList(host.chat, args);
                if (result.error) return { ok: false, ...result };
                return { ok: true, ...result };
            } catch (err) {
                return { ok: false, error: 'ST_SWIPE_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 36) 切换到指定 swipe 档位（高危，审批；只在已有档位内切换，不触发新生成）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_swipe_goto',
        description: '把指定消息切换到已有的第 swipe 个回复档位（调用官方 swipe，source=swipe_picker）。只能在 0 到 swipeCount-1 的已有档位间切换，越界会被拒绝且不会触发重新生成；目标即当前档时为空操作。会改变酒馆当前显示与 swipe_id 并防抖保存，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'number', description: '消息下标（必填，来自 st_swipe_list）' },
                swipe: { type: 'number', description: '目标档位下标（必填，0 起，必须是已存在档位）' },
            },
            required: ['id', 'swipe'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeSwipeTarget(args, host.chat);
            if (!norm.ok) return norm;
            if (norm.noop) {
                return { ok: true, changed: false, id: norm.id, currentSwipe: norm.current, swipeCount: norm.count, message: '目标档位就是当前档位，未做改动。' };
            }
            if (!host.swipe || typeof host.swipe.to !== 'function') {
                return { ok: false, error: 'ST_SWIPE_UNAVAILABLE', message: '宿主未暴露 swipe.to，无法切换档位。' };
            }
            try {
                await host.swipe.to(null, norm.direction, {
                    source: 'swipe_picker',
                    forceMesId: norm.id,
                    forceSwipeId: norm.index,
                });
                return {
                    ok: true, changed: true, id: norm.id,
                    fromSwipe: norm.current, toSwipe: norm.index, swipeCount: norm.count,
                };
            } catch (err) {
                return { ok: false, error: 'ST_SWIPE_GOTO_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 37) 删除指定 swipe 档位（高危，审批；保留至少最后一档，删整楼用 st_message_delete）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_swipe_delete',
        description: '删除指定消息的第 swipe 个回复档位（调用官方 deleteMessage(id, swipeIndex)，不弹 ST 原生确认）。该消息必须仍有至少 2 档，最后一档请改用 st_message_delete 删除整条消息。若删除的是当前显示档，酒馆会自动切到相邻档。不可恢复，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'number', description: '消息下标（必填）' },
                swipe: { type: 'number', description: '要删除的档位下标（必填）' },
            },
            required: ['id', 'swipe'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeSwipeTarget(args, host.chat, { requireMultiple: true });
            if (!norm.ok) return norm;
            if (typeof host.deleteMessage !== 'function') {
                return { ok: false, error: 'ST_DELETE_UNAVAILABLE', message: '宿主未暴露 deleteMessage。' };
            }
            try {
                // askConfirmation=false：审批由本扩展审批卡把关；deleteToolCalls=true 保持与删楼一致的工具消息清理。
                await host.deleteMessage(norm.id, norm.index, false, true);
                return {
                    ok: true, id: norm.id, deletedSwipe: norm.index,
                    remainingSwipes: norm.count - 1, wasCurrent: norm.wasCurrent,
                };
            } catch (err) {
                return { ok: false, error: 'ST_SWIPE_DELETE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 38) 历史会话文件列表（只读；POST /api/characters/chats simple）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_files',
        description: '列出某角色在酒馆磁盘上的历史聊天会话文件（file_name 带 .jsonl，file_id 为不带扩展名的会话名，current 标记当前打开的会话）。char 传角色名或 avatar，缺省当前角色。只读，不切换、不修改。',
        risk: 'low',
        timeoutMs: 20000,
        parameters: {
            type: 'object',
            properties: {
                char: { type: 'string', description: '目标角色名或 avatar 文件名；缺省当前激活角色' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const avatarRes = resolveCharacterAvatar(host, args.char);
            if (!avatarRes.avatar) {
                return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: '未能确定目标角色头像（avatar_url），请显式传 char 或先在酒馆选择角色。' };
            }
            try {
                const resp = await postJson(host, '/api/characters/chats', { avatar_url: avatarRes.avatar, simple: true });
                if (!resp || resp.status === 0) {
                    return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '无法请求 /api/characters/chats（fetch 或 CSRF 头不可用）。' };
                }
                if (!resp.ok) {
                    return { ok: false, error: 'ST_CHAT_FILES_HTTP_ERROR', message: `读取会话文件列表失败：HTTP ${resp.status}。` };
                }
                const data = await resp.json().catch(() => null);
                if (data && data.error) {
                    return { ok: false, error: 'ST_CHAT_FILES_ERROR', message: '酒馆返回会话目录读取错误（角色可能还没有聊天目录）。' };
                }
                const currentChatId = await resolveCurrentChatId(host);
                const files = projectChatFiles(data, currentChatId);
                return {
                    ok: true,
                    char: avatarRes.character?.name ?? args.char ?? null,
                    avatar: avatarRes.avatar,
                    currentChatId: currentChatId || null,
                    count: files.length,
                    files,
                };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_FILES_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 39) 打开指定历史会话（高危，审批；openCharacterChat 会清空并重载聊天视图）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_open',
        description: '切换并打开当前角色的指定历史会话文件（调用官方 openCharacterChat，等价于在聊天列表里点选该会话）。file 可传 file_id（不带 .jsonl）或 file_name。会清空当前聊天视图并加载目标会话，未保存的当前内容由酒馆防抖保存；群聊会话暂不支持按文件打开。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 45000,
        parameters: {
            type: 'object',
            properties: {
                file: { type: 'string', description: '目标会话 file_id（推荐，不带扩展名）或 file_name（来自 st_chat_files）' },
            },
            required: ['file'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (host.groupId != null && host.groupId !== '') {
                return { ok: false, error: 'ST_GROUP_CHAT_UNSUPPORTED', message: '当前是群聊；按文件打开群会话暂未接入，请先切换到角色单聊或使用酒馆界面。' };
            }
            const norm = normalizeChatOpenArgs(args);
            if (!norm.ok) return norm;
            if (typeof host.openCharacterChat !== 'function') {
                return { ok: false, error: 'ST_CHAT_OPEN_UNAVAILABLE', message: '宿主未暴露 openCharacterChat。' };
            }
            try {
                await host.openCharacterChat(norm.stem);
                return { ok: true, opened: norm.stem, fileName: norm.file };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_OPEN_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 40) 删除非当前历史会话文件（高危，审批；禁止删除当前打开会话）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_delete',
        description: '删除指定角色的一个历史会话文件（POST /api/chats/delete，不可恢复）。file 可传 file_name 或 file_id；不允许删除当前正在打开的会话（请先 st_chat_open 切到别的会话）。char 缺省当前角色。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                file: { type: 'string', description: '要删除的会话 file_name 或 file_id（来自 st_chat_files）' },
                char: { type: 'string', description: '角色名或 avatar；缺省当前角色' },
            },
            required: ['file'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeChatDeleteArgs(args);
            if (!norm.ok) return norm;

            const currentChatId = await resolveCurrentChatId(host);
            if (currentChatId && isSameChatFile(norm.stem, currentChatId)) {
                return {
                    ok: false,
                    error: 'ST_CHAT_DELETE_CURRENT_FORBIDDEN',
                    message: '不能删除当前正在打开的会话；请先用 st_chat_open 切换到其他会话后再删除。',
                };
            }

            const avatarRes = resolveCharacterAvatar(host, args.char);
            if (!avatarRes.avatar) {
                return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: '未能确定目标角色头像（avatar_url），请显式传 char。' };
            }
            try {
                const resp = await postJson(host, '/api/chats/delete', {
                    avatar_url: avatarRes.avatar,
                    chatfile: norm.chatfile,
                });
                if (!resp || resp.status === 0) {
                    return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '无法请求 /api/chats/delete。' };
                }
                if (resp.status === 400) {
                    return { ok: false, error: 'ST_CHAT_DELETE_BAD_REQUEST', message: '删除被酒馆拒绝：文件名非法、路径越界或文件不存在。' };
                }
                if (!resp.ok) {
                    return { ok: false, error: 'ST_CHAT_DELETE_HTTP_ERROR', message: `删除会话失败：HTTP ${resp.status}。` };
                }
                const data = await resp.json().catch(() => null);
                if (data && data.ok === false) {
                    return { ok: false, error: 'ST_CHAT_DELETE_FAILED', message: '酒馆未能删除该会话文件（可能不存在或被占用）。' };
                }
                return { ok: true, deleted: norm.chatfile, avatar: avatarRes.avatar };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_DELETE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 40-import) 导入历史会话（v0.28.0，multipart POST /api/chats/import；高危审批；总是新建不覆盖）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_import',
        description: '把一段历史会话文本导入到指定角色的聊天目录（POST /api/chats/import，multipart）。支持 ST 原生 jsonl（每行一条消息，首行需含 user_name/name/chat_metadata 头）与外部 json 备份（Kobold Lite/CAI/oobabooga/Agnai/RisuAI）。导入总是新建带时间戳的文件，不覆盖既有会话；服务端不自动打开，open:true 可在导入后切换。char 缺省当前角色，dry_run:true 仅校验预览。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                content: { type: 'string', description: '会话文件全文：jsonl 每行一条消息，或受支持的 json 备份文本（上限约 2MB）' },
                file_name: { type: 'string', description: '原始文件名（可选），用于推断格式，如 backup.jsonl / export.json；默认 imported.jsonl' },
                file_type: { type: 'string', enum: ['jsonl', 'json'], description: '显式指定格式；缺省按 file_name 扩展名，再缺省 jsonl' },
                char: { type: 'string', description: '目标角色名或 avatar；缺省当前角色' },
                character_name: { type: 'string', description: '落盘文件名前缀角色名；缺省目标角色名' },
                user_name: { type: 'string', description: '会话用户名；缺省当前用户' },
                open: { type: 'boolean', description: '导入成功后是否立即打开新会话，默认 false（仅落盘）' },
                dry_run: { type: 'boolean', description: 'true 时只做格式校验与导入计划预览，不发起上传' },
            },
            required: ['content'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (host.groupId != null && host.groupId !== '') {
                return { ok: false, error: 'ST_GROUP_CHAT_UNSUPPORTED', message: '当前是群聊；角色会话导入仅支持单聊角色。群聊会话请改用 st_group_chat_import（multipart /api/chats/group/import，可关联群并打开）。' };
            }
            // 先做不依赖宿主角色的内容/格式校验：参数错误优先，避免被 avatar 解析遮蔽
            // （真机当前角色快照可能缺 avatar，此时空 content/坏格式应先返回精准错误码）。
            const pre = planChatImport(args, {
                avatar: '',
                characterName: host.name2 || host.characterName || '',
                userName: host.name1 || '',
            });
            if (!pre.ok && pre.error !== 'CHAT_IMPORT_AVATAR_REQUIRED') return pre;
            // 内容合法（或仅缺 avatar）后再解析目标角色。
            const avatarRes = resolveCharacterAvatar(host, args.char);
            if (!avatarRes.avatar) {
                return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: '未能确定目标角色头像（avatar_url），请显式传 char 或先在酒馆选中目标角色。' };
            }
            const plan = planChatImport(args, {
                avatar: avatarRes.avatar,
                characterName: avatarRes.character?.name || host.name2 || host.characterName || '',
                userName: host.name1 || '',
            });
            if (!plan.ok) return plan;
            if (args.dry_run === true) {
                return {
                    ok: true, dryRun: true, format: plan.format, fileName: plan.fileName,
                    avatar: plan.avatarUrl, characterName: plan.characterName, userName: plan.userName,
                    byteLength: plan.byteLength, stats: plan.stats, sourceFormat: plan.sourceFormat,
                    sourceLabel: plan.sourceLabel, messageCount: plan.messageCount, warnings: plan.warnings,
                    message: `校验通过（${plan.format}，${plan.byteLength} 字节）；dry_run 未实际上传。`,
                };
            }
            const http = typeof host.fetch === 'function' ? host.fetch.bind(host)
                : (typeof fetch === 'function' ? fetch : null);
            if (!http || typeof FormData === 'undefined' || typeof File === 'undefined') {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '当前宿主环境不支持 FormData/File/fetch，无法调用会话导入接口。' };
            }
            let headers = {};
            try {
                if (typeof host.getRequestHeaders === 'function') {
                    headers = host.getRequestHeaders({ omitContentType: true }) || {};
                }
            } catch { headers = {}; }
            let form;
            try {
                form = buildImportFormData(plan, { FormDataCtor: FormData, FileCtor: File });
            } catch (err) {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: `构造 multipart 表单失败：${String(err?.message || err)}` };
            }
            let resp;
            try {
                resp = await http('/api/chats/import', {
                    method: 'POST', headers, body: form, cache: 'no-cache',
                });
            } catch (err) {
                return { ok: false, error: 'CHAT_IMPORT_HTTP_ERROR', message: String(err?.message || err) };
            }
            if (!resp || resp.status === 0) {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '无法请求 /api/chats/import。' };
            }
            if (!resp.ok) {
                const text = await resp.text().catch(() => '');
                return projectImportHttpError(resp.status, text);
            }
            const data = await resp.json().catch(() => null);
            const result = projectImportResult(data, plan);
            if (!result.ok) return result;
            if (args.open === true) {
                if (typeof host.openCharacterChat !== 'function') {
                    result.warning = '会话已导入，但宿主未暴露 openCharacterChat，未自动打开；可用 st_chat_open 手动打开。';
                } else if (!result.fileIds || !result.fileIds[0]) {
                    result.warning = '会话已导入，但缺少可打开的 file_id。';
                } else {
                    try {
                        await host.openCharacterChat(result.fileIds[0]);
                        result.opened = result.fileIds[0];
                    } catch (err) {
                        result.warning = `会话已导入，但自动打开失败：${String(err?.message || err)}；可用 st_chat_open 手动打开。`;
                    }
                }
            }
            try { await host.getChatFiles?.(); } catch { /* 列表刷新失败不影响已落盘文件 */ }
            return result;
        },
    })));

    // 41) 插入系统旁白/注释消息（高危，审批；写入聊天并持久化）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_system_message',
        description: '在当前聊天末尾插入一条消息：type=narrator（默认，旁白/叙事，作为剧情上下文）、comment（注释）或 generic（通用系统提示）。按 ST 官方 narrator/comment 消息结构写入，即时渲染并 saveChat 持久化。注意这会真实进入聊天记录与后续上下文，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: '旁白/系统消息正文（必填，最长 20000 字符）' },
                type: { type: 'string', enum: ['narrator', 'comment', 'generic'], description: '消息类型，默认 narrator' },
                name: { type: 'string', description: '可选：该消息的显示名；缺省沿用聊天里同类型消息的名字或 ST 默认名。' },
            },
            required: ['text'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeSystemMessageArgs(args);
            if (!norm.ok) return norm;
            if (!Array.isArray(host.chat)) {
                return { ok: false, error: 'ST_CHAT_UNAVAILABLE', message: '当前没有打开的聊天，无法插入系统消息。' };
            }

            // 显示身份：显式 name -> 聊天元数据 -> 同类型历史消息 -> 官方默认名/头像。
            const meta = host.chatMetadata || host.chat_metadata || {};
            const prior = [...host.chat].reverse().find((m) => {
                if (!m || typeof m !== 'object') return false;
                const t = m.extra?.type;
                if (norm.type === 'narrator') return t === 'narrator';
                if (norm.type === 'comment') return t === 'comment';
                return m.is_system && t !== 'narrator' && t !== 'comment';
            });
            const defaultName = norm.type === 'narrator'
                ? (meta.narrator_name || meta.narratorName || 'Narrator')
                : norm.type === 'comment'
                    ? (meta.comment_name || meta.commentName || 'Comment')
                    : (meta.systemUserName || meta.system_user_name || 'System');
            const displayName = (typeof args.name === 'string' && args.name.trim())
                ? args.name.trim()
                : (typeof prior?.name === 'string' && prior.name.trim() ? prior.name : defaultName);
            const forceAvatar = prior?.force_avatar || null;

            const message = buildSystemChatMessage(norm.type, norm.text, { name: displayName, forceAvatar });
            const index = host.chat.length;
            let rendered = false;
            let renderWarning = null;
            let events = 0;
            const emit = async (key, idx) => {
                const evName = host.eventTypes?.[key];
                if (host.eventSource?.emit && evName) {
                    try { await host.eventSource.emit(evName, idx); events += 1; } catch { /* 事件钩子失败不影响落盘 */ }
                }
            };

            try {
                host.chat.push(message);
                await emit('MESSAGE_SENT', index);
                if (typeof host.addOneMessage === 'function') {
                    try { host.addOneMessage(message); rendered = true; }
                    catch (e) { renderWarning = String(e?.message || e); }
                } else if (typeof host.reloadCurrentChat === 'function') {
                    try { await host.reloadCurrentChat(); rendered = true; }
                    catch (e) { renderWarning = String(e?.message || e); }
                }
                await emit('USER_MESSAGE_RENDERED', index);

                let saved = false;
                if (typeof host.saveChat === 'function') {
                    try { await host.saveChat(); saved = true; }
                    catch (e) {
                        return {
                            ok: false,
                            error: 'ST_SYSTEM_MESSAGE_SAVE_FAILED',
                            message: `消息已插入但保存失败：${String(e?.message || e)}`,
                            index, type: norm.type, rendered,
                        };
                    }
                }
                return {
                    ok: true,
                    index,
                    type: norm.type,
                    name: displayName,
                    length: norm.text.length,
                    rendered,
                    events,
                    saved,
                    ...(renderWarning ? { renderWarning } : {}),
                };
            } catch (err) {
                return { ok: false, error: 'ST_SYSTEM_MESSAGE_ERROR', message: String(err?.message || err), index };
            }
        },
    })));

    // ===== v0.21.0 生成预设管理（官方 PresetManager；2 low + 3 high） =====

    // 42) 预设列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_preset_list',
        description: '列出指定生成源（apiId，如 openai 聊天补全 / textgenerationwebui / kobold / novel / context 上下文模板 / instruct 指令模板 / sysprompt 系统提示词 / reasoning 推理模板）下的全部预设名与当前选中项。只读。apiId 省略时使用酒馆当前生成源。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                apiId: {
                    type: 'string',
                    enum: ['openai', 'textgenerationwebui', 'kobold', 'koboldhorde', 'novel', 'context', 'instruct', 'sysprompt', 'reasoning'],
                    description: '预设域；省略=当前主 API。koboldhorde 自动按 kobold 处理。',
                },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const normApi = normalizePresetApiId(args.apiId);
            if (!normApi.ok) return normApi;
            const mr = resolvePresetManager(host, normApi.apiId);
            if (mr.error) return mr.error;
            const mgr = mr.mgr;
            try {
                const list = mgr.getPresetList() || {};
                let selected = '';
                try { selected = mgr.getSelectedPresetName() || ''; } catch { /* 旧版本无此方法 */ }
                const effectiveApi = mgr.apiId || normApi.apiId || null;
                return { ok: true, ...projectPresetList(effectiveApi, list, selected) };
            } catch (err) {
                return { ok: false, error: 'ST_PRESET_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 43) 读取单个预设内容（只读；默认只回键名，fields 指定字段/点路径）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_preset_read',
        description: '读取某个预设的配置。为避免一次返回超大对象，不传 fields 时只返回顶层字段名与数量；传 fields（顶层键或点路径，如 ["temperature","prompts.0.name"]）时返回对应值，缺失路径标记 __missing。name 省略时读当前选中预设。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                apiId: { type: 'string', enum: ['openai', 'textgenerationwebui', 'kobold', 'koboldhorde', 'novel', 'context', 'instruct', 'sysprompt', 'reasoning'], description: '预设域；省略=当前主 API。' },
                name: { type: 'string', description: '预设显示名；省略=当前选中预设。' },
                fields: { type: 'array', items: { type: 'string' }, description: '要读取的顶层键或点路径；省略则只返回键名清单。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const normApi = normalizePresetApiId(args.apiId);
            if (!normApi.ok) return normApi;
            const mr = resolvePresetManager(host, normApi.apiId);
            if (mr.error) return mr.error;
            const mgr = mr.mgr;
            try {
                const list = mgr.getPresetList() || {};
                const effectiveApi = mgr.apiId || normApi.apiId;
                let wanted = args.name;
                if (!String(wanted ?? '').trim()) {
                    try { wanted = mgr.getSelectedPresetName(); } catch { wanted = ''; }
                }
                const found = findPresetEntry(effectiveApi, list, wanted);
                if (!found.ok) return found;
                if (!found.preset || typeof found.preset !== 'object') {
                    return {
                        ok: false,
                        error: 'ST_PRESET_BODY_UNAVAILABLE',
                        message: `预设「${wanted}」的内容未在内存预设列表中就绪，可先 st_preset_select 切换一次再读。`,
                        names: found.names,
                    };
                }
                const fields = Array.isArray(args.fields) ? args.fields.map((f) => String(f)) : null;
                const projected = projectPresetValues(found.preset, fields);
                return {
                    ok: true,
                    apiId: effectiveApi,
                    ...projected,
                    // openai/kobold 等预设体不含内嵌 name，projected.name 为 null 时用解析到的预设名兜底。
                    name: projected.name || String(wanted),
                };
            } catch (err) {
                return { ok: false, error: 'ST_PRESET_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 44) 切换当前预设（高危：改变后续生成参数）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_preset_select',
        description: '把指定生成源的当前预设切换为 name（等价于在预设下拉框选择它，会立即加载该预设的全部生成参数/提示词配置）。高危，需要用户审批；不会修改预设文件本身。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                apiId: { type: 'string', enum: ['openai', 'textgenerationwebui', 'kobold', 'koboldhorde', 'novel', 'context', 'instruct', 'sysprompt', 'reasoning'], description: '预设域；省略=当前主 API。' },
                name: { type: 'string', description: '要切换到的预设名（必填）。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const normApi = normalizePresetApiId(args.apiId);
            if (!normApi.ok) return normApi;
            const normName = normalizePresetSelectArgs(args);
            if (!normName.ok) return normName;
            const mr = resolvePresetManager(host, normApi.apiId);
            if (mr.error) return mr.error;
            const mgr = mr.mgr;
            try {
                const list = mgr.getPresetList() || {};
                const effectiveApi = mgr.apiId || normApi.apiId;
                const found = findPresetEntry(effectiveApi, list, normName.name);
                if (!found.ok) return found;

                // 官方 selectPreset 接收 option value；优先用官方 findPreset 解析。
                let value = found.value ?? found.index;
                try {
                    if (typeof mgr.findPreset === 'function') {
                        const official = mgr.findPreset(normName.name);
                        if (official !== undefined && official !== null) value = official;
                    }
                } catch { /* 用本地解析值 */ }

                if (typeof mgr.selectPreset !== 'function') {
                    return { ok: false, error: 'ST_PRESET_SELECT_UNAVAILABLE', message: '该预设管理器不支持 selectPreset。' };
                }
                await mgr.selectPreset(value);
                let selected = normName.name;
                try { selected = mgr.getSelectedPresetName() || selected; } catch { /* ignore */ }
                return { ok: true, apiId: effectiveApi, selected, value };
            } catch (err) {
                return { ok: false, error: 'ST_PRESET_SELECT_FAILED', message: String(err?.message || err) };
            }
        },
    })));

    // 45) 写入/新建预设字段（高危：深合并落盘）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_preset_write',
        description: '深合并修改并保存一个预设：values 为嵌套对象或点路径键值（数组/标量整体替换，普通对象递归合并），经官方 PresetManager.savePreset 落盘。目标不存在时需显式 createIfMissing=true 且 createFromCurrent=true（以当前生成设置为基底另存）。apply=true 时保存后立即切换到该预设使其生效，否则只改文件、不影响当前会话。高危，需要审批；禁止写入疑似密钥字段与原型路径。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                apiId: { type: 'string', enum: ['openai', 'textgenerationwebui', 'kobold', 'koboldhorde', 'novel', 'context', 'instruct', 'sysprompt', 'reasoning'], description: '预设域；省略=当前主 API。' },
                name: { type: 'string', description: '目标预设名；省略=当前选中预设（新建时必须显式提供）。' },
                values: { type: 'object', description: '要深合并的字段，如 {"temperature":0.8,"top_p":0.9} 或点路径 {"prompts.0.enabled":false}。' },
                createIfMissing: { type: 'boolean', description: '目标不存在时允许新建，默认 false。' },
                createFromCurrent: { type: 'boolean', description: '新建时以当前内存生成设置为基底（等价“另存为”），默认 false。' },
                apply: { type: 'boolean', description: '保存后是否立即切换选中使其生效，默认 false（仅写文件）。' },
            },
            required: ['values'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const normApi = normalizePresetApiId(args.apiId);
            if (!normApi.ok) return normApi;
            const normWrite = normalizePresetWriteArgs(args);
            if (!normWrite.ok) return normWrite;

            const mr = resolvePresetManager(host, normApi.apiId);
            if (mr.error) return mr.error;
            const mgr = mr.mgr;
            const effectiveApi = mgr.apiId || normApi.apiId;

            let target = String(args.name ?? '').trim();
            if (!target) {
                try { target = mgr.getSelectedPresetName() || ''; } catch { target = ''; }
            }
            const normTarget = normalizePresetName(target);
            if (!normTarget.ok) return normTarget;
            if (!normTarget.name) {
                return { ok: false, error: 'INVALID_ARGS', message: '无法确定写入的预设名：当前没有选中预设时必须显式传 name（新建也需提供）。' };
            }
            target = normTarget.name;

            try {
                const list = mgr.getPresetList() || {};
                const found = findPresetEntry(effectiveApi, list, target);
                const exists = found.ok && found.preset && typeof found.preset === 'object';
                let base = null;
                let created = false;

                if (exists) {
                    base = found.preset;
                } else {
                    if (!normWrite.createIfMissing) {
                        return {
                            ok: false,
                            error: 'ST_PRESET_NOT_FOUND',
                            message: `预设「${target}」不存在；如要以当前生成设置另存为新预设，请同时传 createIfMissing=true 与 createFromCurrent=true。`,
                            names: found.names,
                        };
                    }
                    if (!normWrite.createFromCurrent || typeof mgr.getPresetSettings !== 'function') {
                        return {
                            ok: false,
                            error: 'ST_PRESET_CREATE_BASE_UNAVAILABLE',
                            message: '新建预设需要 createFromCurrent=true，且管理器支持 getPresetSettings（以当前设置为基底）。',
                        };
                    }
                    try { base = mgr.getPresetSettings() || {}; }
                    catch (e) {
                        return { ok: false, error: 'ST_PRESET_CREATE_BASE_FAILED', message: String(e?.message || e) };
                    }
                    if (typeof base !== 'object' || Array.isArray(base)) base = {};
                    created = true;
                }

                const plan = planPresetMerge(base, normWrite.leaves);
                if (!plan.ok) return plan;

                // 高级格式域靠 preset.name 标识对象，落盘前强制对齐目标名。
                if (['context', 'instruct', 'sysprompt', 'reasoning'].includes(effectiveApi)) {
                    plan.merged.name = target;
                }

                if (!created && plan.changedCount === 0) {
                    return {
                        ok: true, noop: true, saved: false, applied: false,
                        apiId: effectiveApi, name: target, changedCount: 0,
                        message: '所有字段与现值相同，未触发保存。',
                    };
                }

                if (typeof mgr.savePreset !== 'function') {
                    return { ok: false, error: 'ST_PRESET_SAVE_UNAVAILABLE', message: '该预设管理器不支持 savePreset。' };
                }
                try {
                    await mgr.savePreset(target, plan.merged);
                } catch (e) {
                    return { ok: false, error: 'ST_PRESET_SAVE_FAILED', message: String(e?.message || e), apiId: effectiveApi, name: target };
                }

                let applied = false;
                let selected = null;
                if (normWrite.apply) {
                    try {
                        let value = target;
                        if (typeof mgr.findPreset === 'function') {
                            const v = mgr.findPreset(target);
                            if (v !== undefined && v !== null) value = v;
                        }
                        await mgr.selectPreset(value);
                        applied = true;
                        try { selected = mgr.getSelectedPresetName() || target; } catch { selected = target; }
                    } catch (e) {
                        return {
                            ok: true,
                            saved: true,
                            applied: false,
                            apiId: effectiveApi,
                            name: target,
                            created,
                            changedCount: plan.changedCount,
                            changes: summarizeChanges(plan.changed),
                            selectWarning: `预设已保存，但切换生效失败：${String(e?.message || e)}`,
                        };
                    }
                }

                return {
                    ok: true,
                    saved: true,
                    applied,
                    selected,
                    apiId: effectiveApi,
                    name: target,
                    created,
                    changedCount: plan.changedCount,
                    changes: summarizeChanges(plan.changed),
                };
            } catch (err) {
                return { ok: false, error: 'ST_PRESET_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 46) 删除预设（高危；删当前选中需显式 allowCurrent）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_preset_delete',
        description: '删除指定生成源下的一个预设文件（不可恢复）。若它正是当前选中预设，必须显式传 allowCurrent=true（删除后酒馆会自动改选其他预设）；内置 GUI 占位项禁止删除。高危，需要审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                apiId: { type: 'string', enum: ['openai', 'textgenerationwebui', 'kobold', 'koboldhorde', 'novel', 'context', 'instruct', 'sysprompt', 'reasoning'], description: '预设域；省略=当前主 API。' },
                name: { type: 'string', description: '要删除的预设名（必填，不允许按“当前选中”歧义删除）。' },
                allowCurrent: { type: 'boolean', description: '当目标正是当前选中预设时，必须为 true 才允许删除，默认 false。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const normApi = normalizePresetApiId(args.apiId);
            if (!normApi.ok) return normApi;
            const normDel = normalizePresetDeleteArgs(args);
            if (!normDel.ok) return normDel;
            const mr = resolvePresetManager(host, normApi.apiId);
            if (mr.error) return mr.error;
            const mgr = mr.mgr;
            const effectiveApi = mgr.apiId || normApi.apiId;
            try {
                const list = mgr.getPresetList() || {};
                const found = findPresetEntry(effectiveApi, list, normDel.name);
                if (!found.ok) return found;

                let selected = '';
                try { selected = mgr.getSelectedPresetName() || ''; } catch { selected = ''; }
                if (selected && presetNameEquals(selected, normDel.name) && !normDel.allowCurrent) {
                    return {
                        ok: false,
                        error: 'ST_PRESET_DELETE_CURRENT_FORBIDDEN',
                        message: `「${normDel.name}」是当前选中预设；删除后酒馆会自动改选其他预设。确认要删请传 allowCurrent=true。`,
                        selected,
                    };
                }

                if (typeof mgr.deletePreset !== 'function') {
                    return { ok: false, error: 'ST_PRESET_DELETE_UNAVAILABLE', message: '该预设管理器不支持 deletePreset。' };
                }
                try {
                    await mgr.deletePreset(normDel.name);
                } catch (e) {
                    return { ok: false, error: 'ST_PRESET_DELETE_FAILED', message: String(e?.message || e) };
                }

                // 删除后复查（官方 deletePreset 会 updateList）；仍存在则提示可能被拒。
                let stillExists = false;
                try {
                    const after = mgr.getPresetList() || {};
                    stillExists = findPresetEntry(effectiveApi, after, normDel.name).ok;
                } catch { /* ignore */ }
                if (stillExists) {
                    return { ok: false, error: 'ST_PRESET_DELETE_FAILED', message: `酒馆未删除预设「${normDel.name}」（可能为受保护内置项或删除被取消）。` };
                }
                return { ok: true, deleted: normDel.name, apiId: effectiveApi, wasSelected: selected === normDel.name };
            } catch (err) {
                return { ok: false, error: 'ST_PRESET_DELETE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ===== v0.34.0 对话补全预设「提示词管理器」条目级工具（oai_settings.prompts / prompt_order）=====
    // 对齐 ST 1.19 PromptManager.js：global 策略 character_id=100001；启用态/排序存于 prompt_order；
    // 内置 12 条 system_prompt=true 不可删；marker 条目切换受限；重置仅 main/nsfw/jailbreak/enhanceDefinitions。
    const resolvePromptChat = (host) => {
        if (!host) return null;
        return host.oai_settings || host.chatCompletionSettings || null;
    };
    const resolvePromptCharacterId = (host, args) => {
        const explicit = Number(args?.character_id);
        if (Number.isInteger(explicit) && explicit > 0) return explicit;
        try {
            const dummy = host?.promptManager?.configuration?.promptOrder?.dummyId;
            const n = Number(dummy);
            if (Number.isInteger(n) && n > 0) return n;
        } catch { /* 宿主未暴露 promptManager 时用 global 兜底 */ }
        return GLOBAL_PROMPT_ORDER_CHARACTER_ID;
    };
    const persistPromptSettings = (host) => {
        try { if (typeof host.saveSettingsDebounced === 'function') host.saveSettingsDebounced(); } catch { /* 落盘失败不阻断内存写回 */ }
    };
    const promptStoreError = () => ({ ok: false, error: 'ST_PROMPT_SETTINGS_UNAVAILABLE', message: 'getContext 未暴露 oai_settings/chatCompletionSettings，无法读写对话补全提示词。' });
    const readPromptStore = (host, args) => {
        const oai = resolvePromptChat(host);
        if (!oai) return { error: promptStoreError() };
        const characterId = resolvePromptCharacterId(host, args);
        return {
            oai,
            characterId,
            prompts: Array.isArray(oai.prompts) ? oai.prompts : [],
            promptOrder: Array.isArray(oai.prompt_order) ? oai.prompt_order : [],
        };
    };

    // 48) 提示词管理器条目列表（只读 low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_list',
        description: '列出当前聊天补全预设（oai_settings）提示词管理器中的条目：按 prompt_order 注入顺序返回 identifier、名称、角色、启用态、是否内置/marker、注入位置/深度/顺序、内容长度与预览。只读，不修改任何设置。可选 include_content 返回完整 content、enabled_only 仅看启用条目、character_id 指定角色级顺序（默认 global=100001）。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                include_content: { type: 'boolean', description: '是否返回每条完整 content，默认 false（仅 160 字预览）。' },
                enabled_only: { type: 'boolean', description: '仅返回启用中的条目，默认 false。' },
                character_id: { type: 'integer', description: 'prompt_order 的 character_id；默认 global 策略 100001。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            const r = projectPromptList(store.prompts, store.promptOrder, {
                characterId: store.characterId,
                includeContent: args.include_content === true,
                enabledOnly: args.enabled_only === true,
            });
            if (!r.ok) return r;
            return { ok: true, characterId: r.characterId, count: r.count, enabledCount: r.enabledCount, orderCount: r.orderCount, prompts: r.prompts };
        },
    })));

    // 49) 读取单条提示词完整内容（只读 low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_read',
        description: '读取提示词管理器中单个条目的完整定义（content、role、注入位置/深度/顺序、触发类型、forbid_overrides、启用态与 order 条目）。用 identifier 精确定位，或 name（重名会报错）/index。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                identifier: { type: 'string', description: '条目唯一 identifier（优先）。' },
                name: { type: 'string', description: '条目显示名（重名时请改用 identifier）。' },
                index: { type: 'integer', description: 'prompts 数组下标（最后手段）。' },
                character_id: { type: 'integer', description: 'prompt_order 的 character_id；默认 global=100001。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            return projectPromptRead(store.prompts, store.promptOrder, args, { characterId: store.characterId });
        },
    })));

    // 50) 新建提示词条目（高危 high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_create',
        description: '在对话补全提示词管理器中新建一个自定义条目并加入当前 global 注入顺序（默认启用，可 enabled:false）。写入 oai_settings.prompts 与 prompt_order 并防抖保存。内置 12 条系统提示词不可新建同名 identifier。需用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '条目显示名（必填，≤200 字）。' },
                content: { type: 'string', description: '提示词正文（可含 {{char}}/{{user}} 等宏）。' },
                identifier: { type: 'string', description: '自定义唯一 id（1-128 位字母/数字/_/-）；不传则自动生成。' },
                role: { type: 'string', enum: ['system', 'user', 'assistant'], description: '发送角色，默认 system。' },
                enabled: { type: 'boolean', description: '创建后是否启用，默认 true。' },
                injection_position: { type: 'integer', enum: [0, 1], description: '0=相对位置（默认），1=聊天内注入（ABSOLUTE）。' },
                injection_depth: { type: 'integer', description: '聊天内注入深度（injection_position=1 时生效），默认 0。' },
                injection_order: { type: 'integer', description: '聊天内注入顺序，默认 0。' },
                injection_trigger: { type: 'array', items: { type: 'string' }, description: '触发的生成类型数组（如 normal/swipe/regenerate）。' },
                forbid_overrides: { type: 'boolean', description: '是否禁止角色卡覆盖，默认 false。' },
                position: { type: 'integer', description: '相对注入位置（ST position 字段），默认 0。' },
                character_id: { type: 'integer', description: '目标 prompt_order character_id；默认 global=100001。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            const newIdentifier = args.identifier ? String(args.identifier).trim() : `prompt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const plan = buildPromptCreatePlan(store.prompts, store.promptOrder, args, { characterId: store.characterId, newIdentifier });
            if (!plan.ok) return plan;
            store.oai.prompts = plan.prompts;
            store.oai.prompt_order = plan.promptOrder;
            persistPromptSettings(host);
            return { ok: true, saved: true, persisted: 'saveSettingsDebounced', characterId: plan.characterId, identifier: plan.identifier, name: plan.name, enabled: plan.enabled, orderAdded: plan.orderAdded };
        },
    })));

    // 51) 更新提示词条目（高危 high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_update',
        description: '更新已有提示词条目的白名单字段：name/content/role/enabled/injection_position/injection_depth/injection_order/injection_trigger/forbid_overrides/position。identifier 与 system_prompt/marker 不可改。enabled 变更会同步 global prompt_order 条目。写入并防抖保存。需用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                identifier: { type: 'string', description: '条目唯一 identifier（优先定位）。' },
                name: { type: 'string', description: '定位用显示名（重名报错）；若要改名请同时传 new_name。' },
                index: { type: 'integer', description: 'prompts 数组下标定位。' },
                new_name: { type: 'string', description: '新的显示名（改名时使用，与定位 name 分离）。' },
                content: { type: 'string', description: '新的提示词正文。' },
                role: { type: 'string', enum: ['system', 'user', 'assistant'], description: '发送角色。' },
                enabled: { type: 'boolean', description: '启用/禁用（同步 prompt_order）。' },
                injection_position: { type: 'integer', enum: [0, 1] },
                injection_depth: { type: 'integer' },
                injection_order: { type: 'integer' },
                injection_trigger: { type: 'array', items: { type: 'string' } },
                forbid_overrides: { type: 'boolean' },
                position: { type: 'integer' },
                character_id: { type: 'integer' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            // name 仅用于定位；改名走 new_name（纯函数 update 白名单）。
            const plan = buildPromptUpdatePlan(store.prompts, store.promptOrder, args, { characterId: store.characterId });
            if (!plan.ok) return plan;
            if (plan.prompts) store.oai.prompts = plan.prompts;
            if (plan.promptOrder) store.oai.prompt_order = plan.promptOrder;
            persistPromptSettings(host);
            return {
                ok: true, saved: true, persisted: 'saveSettingsDebounced', characterId: store.characterId,
                identifier: plan.identifier, name: plan.name, noop: plan.noop === true, changedCount: plan.changedCount,
                changes: (plan.changes || []).map((c) => ({ field: c.field, before: truncateChars(JSON.stringify(c.before ?? ''), 200), after: truncateChars(JSON.stringify(c.after ?? ''), 200) })),
            };
        },
    })));

    // 52) 启用/禁用切换（高危 high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_toggle',
        description: '切换提示词条目在当前 global 注入顺序中的启用状态（不传 enabled 则取反）。marker 注入占位条目（如 charDescription/chatHistory 等）按酒馆规则受保护，仅白名单条目可切换。写入 prompt_order 并防抖保存。需用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                identifier: { type: 'string' },
                name: { type: 'string' },
                index: { type: 'integer' },
                enabled: { type: 'boolean', description: '显式设置启用态；不传则取反。' },
                character_id: { type: 'integer' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            const plan = buildPromptTogglePlan(store.prompts, store.promptOrder, args, { characterId: store.characterId });
            if (!plan.ok) return plan;
            if (plan.prompts) store.oai.prompts = plan.prompts;
            if (plan.promptOrder) store.oai.prompt_order = plan.promptOrder;
            persistPromptSettings(host);
            return {
                ok: true, saved: true, persisted: 'saveSettingsDebounced', characterId: store.characterId,
                identifier: plan.identifier, name: plan.name, changedCount: plan.changedCount,
                changes: (plan.changes || []).map((c) => ({ field: c.field, before: truncateChars(JSON.stringify(c.before ?? ''), 200), after: truncateChars(JSON.stringify(c.after ?? ''), 200) })),
            };
        },
    })));

    // 53) 删除自定义提示词条目（高危 high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_delete',
        description: '删除一个自定义提示词条目（system_prompt=false），并清理所有 prompt_order 中的引用。内置 12 条系统提示词（main/nsfw/jailbreak/chatHistory 等）受保护不可删，应改用 st_prompt_toggle 禁用或 st_prompt_update 改内容。删除不可逆，需用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                identifier: { type: 'string' },
                name: { type: 'string' },
                index: { type: 'integer' },
                character_id: { type: 'integer' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            const plan = buildPromptDeletePlan(store.prompts, store.promptOrder, args, { characterId: store.characterId });
            if (!plan.ok) return plan;
            store.oai.prompts = plan.prompts;
            store.oai.prompt_order = plan.promptOrder;
            persistPromptSettings(host);
            return { ok: true, saved: true, persisted: 'saveSettingsDebounced', removed: plan.removed, removedReferences: plan.removedReferences };
        },
    })));

    // 54) 重排提示词注入顺序（高危 high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_reorder',
        description: '调整当前 global prompt_order 的注入顺序（对齐酒馆拖拽排序：只重排 order 数组，不改 prompts 存储）。两种模式：①order 传完整 identifier 排列（必须是现有条目的全量排列，集合一致、无重复）；②move 传 {identifier, to_index} 或 {identifier, after/before 锚点} 做单条移动。写入并防抖保存。需用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                order: { type: 'array', items: { type: 'string' }, description: '完整的 identifier 新顺序（全量排列）。' },
                move: {
                    type: 'object',
                    description: '单条移动：{identifier, to_index} 或 {identifier, after} / {identifier, before}。',
                    properties: {
                        identifier: { type: 'string' },
                        to_index: { type: 'integer' },
                        after: { type: 'string' },
                        before: { type: 'string' },
                    },
                },
                character_id: { type: 'integer' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            const plan = buildPromptReorderPlan(store.prompts, store.promptOrder, args, { characterId: store.characterId });
            if (!plan.ok) return plan;
            store.oai.prompt_order = plan.promptOrder;
            persistPromptSettings(host);
            return { ok: true, saved: true, persisted: 'saveSettingsDebounced', characterId: plan.characterId, order: plan.order, moved: plan.moved };
        },
    })));

    // 55) 重置内置系统提示词内容（高危 high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_prompt_reset',
        description: '把 main/nsfw/jailbreak/enhanceDefinitions 四条内置提示词恢复为酒馆默认内容与名称（main→Main Prompt、nsfw→Nsfw Prompt、jailbreak→Jailbreak Prompt、enhanceDefinitions→Enhance Definitions）。其他条目（含自定义）不支持重置。优先使用运行时 promptManager.configuration.defaultPrompts，缺失时用内置兜底。写入并防抖保存。需用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                identifier: { type: 'string', description: '仅支持 main/nsfw/jailbreak/enhanceDefinitions。' },
                name: { type: 'string' },
                index: { type: 'integer' },
                character_id: { type: 'integer' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const store = readPromptStore(host, args);
            if (store.error) return store.error;
            const defaultPrompts = host?.promptManager?.configuration?.defaultPrompts || {};
            const plan = buildPromptResetPlan(store.prompts, args, { defaultPrompts });
            if (!plan.ok) return plan;
            store.oai.prompts = plan.prompts;
            persistPromptSettings(host);
            return {
                ok: true, saved: true, persisted: 'saveSettingsDebounced', identifier: plan.identifier,
                reset: { name: plan.reset.name, contentLength: plan.reset.content.length, contentPreview: truncateChars(plan.reset.content, 200) },
                before: { name: plan.before.name, contentLength: String(plan.before.content ?? '').length },
            };
        },
    })));

    // ============ v0.35.0 power_user 用户设置结构化读写（schema 校验 + 批量审计） ============
    const resolvePowerUserStore = (host) => {
        if (!host) return null;
        const root = host.powerUserSettings || host.power_user || null;
        return (root && typeof root === 'object' && !Array.isArray(root)) ? root : null;
    };
    const persistPowerUserSettings = (host) => {
        try { if (typeof host.saveSettingsDebounced === 'function') host.saveSettingsDebounced(); } catch { /* 落盘失败不阻断内存写回 */ }
    };
    const powerUserStoreError = () => ({ ok: false, error: 'ST_POWERUSER_SETTINGS_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user，无法读写用户设置。' });
    const auditPowerValue = (value) => {
        if (typeof value === 'string' && value.length > 200) {
            return { __preview: true, length: value.length, preview: `${value.slice(0, 200)}…` };
        }
        return value;
    };
    const auditPowerChanges = (changes) => changes.map((c) => ({
        key: c.key, label: c.label, group: c.group, type: c.type,
        before: auditPowerValue(c.before), after: auditPowerValue(c.after), reload: c.reload,
    }));

    // 56) power_user 用户设置列表（只读 low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_poweruser_list',
        description: '列出 SillyTavern 用户设置（power_user）受支持的结构化字段：按外观主题/聊天消息/生成行为/STscript 自动补全/媒体/提示音/排序分组，返回 key、中文名、类型、当前值、默认值、取值范围/枚举与是否建议刷新。只读，不修改设置。可选 group 只看某组、filter 按 key/中文名过滤、include_values=false 仅看 schema 元数据、grouped=true 按分组嵌套返回。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                group: { type: 'string', description: '分组 id：appearance/chat/behavior/stscript/media/sound/sort' },
                filter: { type: 'string', description: '按字段 key 或中文名子串过滤' },
                include_values: { type: 'boolean', description: '是否带当前值，默认 true' },
                grouped: { type: 'boolean', description: '是否按分组嵌套返回，默认 false（扁平 fields）' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const root = resolvePowerUserStore(host);
            if (!root) return powerUserStoreError();
            try {
                return projectPowerUserList(root, {
                    group: args.group,
                    filter: args.filter,
                    includeValues: args.include_values !== false,
                    grouped: args.grouped === true,
                });
            } catch (err) {
                return { ok: false, error: 'ST_POWERUSER_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 57) power_user 单字段/整组读取（只读 low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_poweruser_read',
        description: '读取单个 power_user 字段（点路径 key，如 font_scale、auto_continue.enabled、stscript.autocomplete.state）或整个分组（group，如 stscript）。返回 schema（类型/范围/枚举/默认值）与当前值。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                key: { type: 'string', description: '字段点路径，如 send_on_enter、stscript.matching' },
                group: { type: 'string', description: '分组 id（与 key 二选一）：appearance/chat/behavior/stscript/media/sound/sort' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const root = resolvePowerUserStore(host);
            if (!root) return powerUserStoreError();
            try {
                return projectPowerUserRead(root, { key: args.key, group: args.group });
            } catch (err) {
                return { ok: false, error: 'ST_POWERUSER_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 58) power_user 批量结构化写（高危审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_poweruser_set',
        description: '结构化批量修改 SillyTavern 用户设置（power_user）并防抖保存（saveSettingsDebounced）。values 为对象，键为受支持字段的点路径（如 {"font_scale":1.1,"send_on_enter":1,"auto_continue.enabled":true,"stscript.autocomplete.state":2}），也支持嵌套对象（{"auto_continue":{"enabled":true}}）。写入前按 schema 全量校验类型/布尔/数字范围/枚举/颜色/字符串长度，任一非法则整批零写入；通过后返回每项 before→after 审计。覆盖外观主题、聊天消息、生成行为、STscript 自动补全、媒体、提示音、排序共 100+ 字段；persona_* 请用 st_persona_*，instruct/context/sysprompt/reasoning 高级模板与 servers 等复杂对象本版不支持（可用 st_settings_write namespace=power 写 schema 外字段）。高危，需用户审批。外观/主题/部分开关写入后可能需刷新页面或在用户设置面板切换才完全生效。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                values: { type: 'object', description: '要写入的字段键值（点路径或嵌套对象），如 {"font_scale":1.1,"send_on_enter":1}' },
            },
            required: ['values'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const root = resolvePowerUserStore(host);
            if (!root) return powerUserStoreError();
            const plan = buildPowerUserSetPlan(root, args.values ?? args.fields ?? args.updates);
            if (!plan.ok) return plan;
            if (plan.noop) {
                return { ok: true, saved: false, noop: true, changedCount: 0, noopCount: plan.noopCount, changes: [], message: '所有目标字段当前值与传入值一致，未写入。' };
            }
            try {
                applyPowerUserChanges(root, plan);
                persistPowerUserSettings(host);
                let cssApplied = undefined;
                if (plan.changes.some((c) => c.key === 'custom_css' && c.changed)) {
                    cssApplied = applyCustomCssLive(host, root.custom_css ?? '');
                }
                return {
                    ok: true, saved: true, persisted: 'saveSettingsDebounced',
                    changedCount: plan.changedCount, noopCount: plan.noopCount,
                    changes: auditPowerChanges(plan.changes.filter((c) => c.changed)),
                    cssApplied,
                    reloadHint: '外观/主题/部分开关可能需要刷新页面或在「用户设置」面板切换后完全生效；custom_css 写入后已尝试实时注入 #custom-style；连接源/密钥类设置不在本工具范围。',
                };
            } catch (err) {
                return { ok: false, error: 'ST_POWERUSER_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 59) power_user 字段重置为默认（高危审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_poweruser_reset',
        description: '把指定 power_user 字段恢复为酒馆静态默认值（keys 数组或单个 key）。仅支持有静态默认值的布尔/数字/枚举/字符串字段；10 个主题色默认值由当前主题动态计算，不支持一键重置（请在主题面板恢复）。写入并防抖保存，高危需审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                keys: { type: 'array', items: { type: 'string' }, description: '要重置的字段 key 数组，如 ["font_scale","send_on_enter"]' },
                key: { type: 'string', description: '单个字段 key（与 keys 二选一）' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const root = resolvePowerUserStore(host);
            if (!root) return powerUserStoreError();
            const keys = Array.isArray(args.keys) ? args.keys : (args.key ? [args.key] : []);
            const plan = buildPowerUserResetPlan(root, keys);
            if (!plan.ok) return plan;
            if (plan.noop) {
                return { ok: true, saved: false, noop: true, changedCount: 0, noopCount: plan.noopCount, changes: [], message: '目标字段已是默认值，未写入。' };
            }
            try {
                applyPowerUserChanges(root, plan);
                persistPowerUserSettings(host);
                let cssApplied = undefined;
                if (plan.changes.some((c) => c.key === 'custom_css' && c.changed)) {
                    cssApplied = applyCustomCssLive(host, root.custom_css ?? '');
                }
                return {
                    ok: true, saved: true, persisted: 'saveSettingsDebounced',
                    changedCount: plan.changedCount, noopCount: plan.noopCount,
                    changes: auditPowerChanges(plan.changes.filter((c) => c.changed)),
                    cssApplied,
                };
            } catch (err) {
                return { ok: false, error: 'ST_POWERUSER_RESET_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.36.0 运行时 UI/DOM 操控（只读查询 + 受控 UI 动作） ============
    const resolveUiDocument = (host) => {
        if (host && host.document && typeof host.document.querySelectorAll === 'function') return host.document;
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') return document;
        return null;
    };

    // 60) 页面 DOM 只读查询（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_ui_query',
        description: '只读查询 SillyTavern 页面 DOM（对应 public/index.html 各设置面板）：按 CSS 选择器读取元素存在性、文本、表单值、勾选/禁用、可见性、位置尺寸、白名单属性或截断 outerHTML。mode=exists/summary/full/text/value/rect/visible/html，可选 root 根选择器与 limit。不执行脚本、不返回 cookie/存储、密码框值脱敏。只读，不修改界面。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: 'CSS 选择器，如 #send_textarea、#left-nav-panel、.drawer' },
                mode: { type: 'string', enum: ['exists', 'summary', 'full', 'text', 'value', 'rect', 'visible', 'html'], description: '投影模式，默认 summary' },
                limit: { type: 'integer', description: '最多返回元素数，默认 20，最大 100' },
                root: { type: 'string', description: '可选根选择器，在其内部查询' },
            },
            required: ['selector'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const doc = resolveUiDocument(host);
            if (!doc) return { ok: false, error: 'UI_DOCUMENT_UNAVAILABLE', message: '当前环境无 document，无法查询页面 DOM。' };
            const norm = normalizeUiQueryArgs(args);
            if (!norm.ok) return norm;
            try {
                return projectUiQuery(doc, norm.value);
            } catch (err) {
                return { ok: false, error: 'ST_UI_QUERY_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 61) 受控 UI 动作（高危审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_ui_action',
        description: '在 SillyTavern 页面执行受控 UI 动作（高危，需审批）：click 点击、set_value 填 input/textarea/select（原生 setter + input/change 事件，兼容 jQuery/ST 监听）、set_checked 勾选 checkbox/radio、select_option 按值或文本选下拉、focus/blur、scroll_into_view、dispatch_event 派发白名单 UI 事件、submit 提交表单。multiple 批量（最多 10 个），逐目标返回 before/after 审计。明确不支持 eval、innerHTML/outerHTML 写、remove、页面跳转、任意属性写（属后续高权限注入层）。建议先用 st_ui_query 精确定位；不要对发送/删除/保存类危险按钮盲目 click。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: '目标 CSS 选择器' },
                action: { type: 'string', enum: ['click', 'set_value', 'set_checked', 'select_option', 'focus', 'blur', 'scroll_into_view', 'dispatch_event', 'submit'], description: '动作类型' },
                value: { type: ['string', 'boolean', 'number'], description: 'set_value 的值（清空传 ""）；set_checked 的布尔；select_option 的 option value/文本' },
                event: { type: 'string', description: 'dispatch_event 事件类型（白名单：click/input/change/submit/keydown/keyup/keypress/focus/blur/mousedown/mouseup/touchstart/touchend/scroll/select）' },
                multiple: { type: 'boolean', description: '是否对所有匹配执行，默认 false（仅第一个）' },
                max_matches: { type: 'integer', description: 'multiple 时上限，默认 10' },
                root: { type: 'string', description: '可选根选择器' },
            },
            required: ['selector', 'action'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const doc = resolveUiDocument(host);
            if (!doc) return { ok: false, error: 'UI_DOCUMENT_UNAVAILABLE', message: '当前环境无 document，无法操作页面 DOM。' };
            const plan = buildUiActionPlan(args);
            if (!plan.ok) return plan;
            try {
                return applyUiAction(doc, plan);
            } catch (err) {
                return { ok: false, error: 'ST_UI_ACTION_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 47) 通用同源 /api 请求逃生舱（高危：每次审批；白名单 + 脱敏 + 截断）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_api_request',
        description: '通用 SillyTavern 官方接口请求（逃生舱）：当专用 st_* 工具未覆盖某个 /api 端点时，用本工具直接调用同源 /api/* 的 GET/POST JSON（自动带官方 CSRF/请求头）。仅限本机酒馆同源 /api 路径，禁止外域、路径穿越与 GET body；响应中的密钥/令牌字段自动掩码、超长响应截断。删除、覆盖保存、导入、用户/密钥/扩展安装等端点不可逆或影响全局，必须在审批卡向用户说明用途（note）。每次调用都需用户审批，无 UI 时默认拒绝。HTTP 非 2xx 返回 ok:false 与状态码/响应体；2xx 时业务是否成功由返回 data 自行判断（透传，不臆测各端点约定）。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP 方法，默认 POST（酒馆多数查询也是 POST）。' },
                path: { type: 'string', description: '同源接口路径，必须以 /api/ 开头，可带 query，例如 /api/characters/all。' },
                body: { type: 'object', description: 'POST 的 JSON 请求体（对象/数组）；GET 不允许 body。' },
                note: { type: 'string', description: '可选：本次调用要做什么、为何需要（展示在审批卡，建议删除/覆盖类操作必填）。' },
            },
            required: ['path'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();

            const norm = normalizeApiRequestArgs(args);
            if (!norm.ok) return norm;

            const http = hostFetch(host);
            if (typeof http !== 'function') {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '当前宿主没有可用的 fetch，无法发起 /api 请求。' };
            }

            let headers = { 'Content-Type': 'application/json' };
            try {
                if (typeof host.getRequestHeaders === 'function') {
                    headers = host.getRequestHeaders() || headers;
                }
            } catch { /* 用默认 JSON 头 */ }

            const init = { method: norm.method, headers, cache: 'no-cache' };
            if (norm.method === 'POST') init.body = norm.bodyJson || '{}';

            const started = Date.now();
            let resp;
            try {
                resp = await http(norm.path, init);
            } catch (err) {
                return {
                    ok: false,
                    error: 'ST_API_REQUEST_ERROR',
                    message: `请求 /api 失败（网络或宿主拦截）：${String(err?.message || err)}`,
                    method: norm.method,
                    path: norm.pathname,
                    durationMs: Date.now() - started,
                };
            }

            const rawText = await resp.text().catch(() => '');
            const projected = projectApiResponse(rawText);
            const durationMs = Date.now() - started;
            const meta = {
                method: norm.method,
                path: norm.pathname,
                query: norm.query || undefined,
                status: resp.status,
                statusText: resp.statusText || '',
                danger: norm.danger,
                likelyReadOnly: norm.likelyReadOnly,
                tags: norm.tags,
                durationMs,
                requestNote: norm.note || undefined,
            };

            if (!resp.ok) {
                return {
                    ok: false,
                    error: 'ST_API_HTTP_ERROR',
                    message: `酒馆端点返回 HTTP ${resp.status} ${resp.statusText || ''}`.trim(),
                    ...meta,
                    ...projected,
                };
            }
            return { ok: true, ...meta, ...projected };
        },
    })));

    // ======================================================================
    // v0.23.0 正则脚本结构化管理（全局 / 角色 / 预设 三作用域）
    // 持久化走官方 regex/engine.js：getScriptsByType + saveScriptsByType；
    // 不调用未导出的 saveRegexScript/deleteRegexScript（其内部耦合 DOM 与弹窗）。
    // ======================================================================

    const regexScopeProp = {
        scope: { type: 'string', enum: ['global', 'scoped', 'preset'], description: '作用域：global=全局（默认），scoped=当前角色卡，preset=当前生成预设。也接受 0/1/2。' },
    };
    const regexTargetProps = {
        id: { type: 'string', description: '正则脚本 id（优先于 name）。' },
        name: { type: 'string', description: '正则脚本名（id 缺省时按精确名称定位；重名会报歧义，需改用 id）。' },
    };
    const regexFieldProps = {
        scriptName: { type: 'string', description: '脚本名称（≤100 字符）。' },
        findRegex: { type: 'string', description: '查找正则表达式原文（不含两侧斜杠与 flags；ST 会自行编译，非法表达式由酒馆在执行时提示）。' },
        replaceString: { type: 'string', description: '替换文本，可用 $1 等捕获组与 {{宏}}。' },
        trimStrings: { type: 'array', items: { type: 'string' }, description: '替换后需要裁剪的字符串列表。' },
        placement: { type: 'array', items: {}, description: '生效位置，可读名或数字：user_input(1)/ai_output(2)/slash_command(3)/world_info(5)/reasoning(6)。至少一个；废弃的 MD_DISPLAY(0) 禁止写入。' },
        disabled: { type: 'boolean', description: '是否停用（启停脚本用这个字段）。' },
        markdownOnly: { type: 'boolean', description: '仅影响 Markdown 显示（不改写实际上下文）。' },
        promptOnly: { type: 'boolean', description: '仅影响发给模型的提示词（显示保持原样）。' },
        runOnEdit: { type: 'boolean', description: '编辑历史消息时是否重新运行。' },
        substituteRegex: { type: 'string', description: '查找框宏替换方式：none(0)/raw(1)/escaped(2)。' },
        minDepth: { type: 'integer', description: '最小楼层深度（相对最新消息），null/空=不限。' },
        maxDepth: { type: 'integer', description: '最大楼层深度，null/空=不限。' },
    };

    // 48) 正则读取（low）：无 id/name 返回该作用域摘要列表；有则返回单条全文。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_script_read',
        description: '读取酒馆正则脚本：指定 scope（global/scoped/preset）与 id 或名称时返回单条完整配置（含查找/替换正文）；不指定 id/name 时返回该作用域列表摘要。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { ...regexScopeProp, ...regexTargetProps },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scopeNorm = normalizeRegexScope(args.scope);
            if (!scopeNorm.ok) return scopeNorm;
            const engine = await resolveRegexApi(host);
            if (!engine) {
                return { ok: false, error: 'ST_REGEX_UNAVAILABLE', message: '无法加载酒馆正则引擎（regex/engine.js），且宿主未注入 regexApi。' };
            }
            try {
                const scripts = await engine.getScriptsByType(scopeNorm.type);
                if (!args.id && !args.name) {
                    return { ok: true, ...projectRegexScripts(scripts, scopeNorm.scope) };
                }
                const loc = locateRegexScript(scripts, { id: args.id, name: args.name });
                if (loc.ambiguous) {
                    return { ok: false, error: 'ST_REGEX_AMBIGUOUS', message: `名称「${args.name}」匹配到多个正则，请改用 id 定位。`, ids: loc.matches };
                }
                if (loc.index < 0) {
                    return { ok: false, error: 'ST_REGEX_NOT_FOUND', message: `未在 ${scopeNorm.scope} 作用域找到该正则脚本。` };
                }
                return { ok: true, script: projectRegexScriptFull(scripts[loc.index], scopeNorm.scope) };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 49) 正则新建（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_script_create',
        description: '在指定作用域新建一条正则脚本并立即持久化（全局/角色/预设）。默认拒绝同作用域重名与空查找表达式、空生效位置；成功后按酒馆行为在有打开聊天时重载当前对话。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                ...regexScopeProp,
                ...regexFieldProps,
                allowEmptyFind: { type: 'boolean', description: '允许 findRegex 为空（默认 false）。' },
                allowEmptyPlacement: { type: 'boolean', description: '允许 placement 为空（默认 false）。' },
                allowDuplicateName: { type: 'boolean', description: '允许与已有脚本同名（默认 false）。' },
                reload: { type: 'boolean', description: '有打开聊天时是否重载当前对话使其立即生效，默认 true。' },
            },
            required: ['scriptName', 'findRegex'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scopeNorm = normalizeRegexScope(args.scope);
            if (!scopeNorm.ok) return scopeNorm;
            const engine = await resolveRegexApi(host);
            if (!engine) return { ok: false, error: 'ST_REGEX_UNAVAILABLE', message: '无法加载酒馆正则引擎。' };
            try {
                const scripts = await engine.getScriptsByType(scopeNorm.type);
                const built = buildRegexScript(pickRegexFields(args), {
                    allowEmptyFind: args.allowEmptyFind === true,
                    allowEmptyPlacement: args.allowEmptyPlacement === true,
                });
                if (!built.ok) return built;
                if (args.allowDuplicateName !== true) {
                    const dup = findDuplicateName(scripts, built.script.scriptName);
                    if (dup) {
                        return { ok: false, error: 'ST_REGEX_NAME_EXISTS', message: `${scopeNorm.scope} 作用域已存在同名正则「${built.script.scriptName}」(id=${dup.id})；如确需重复请传 allowDuplicateName=true。` };
                    }
                }
                const script = built.script;
                script.id = newRegexId(host);
                scripts.push(script);
                const warnings = await persistRegexArray(host, engine, scopeNorm.type, scopeNorm.scope, scripts);
                const chatReloaded = await maybeReloadRegexChat(host, args.reload);
                return {
                    ok: true, created: true, scope: scopeNorm.scope, id: script.id,
                    name: script.scriptName, placement: script.placement, count: scripts.length,
                    chatReloaded, warnings,
                };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_CREATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 50) 正则更新（high，含启停）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_script_update',
        description: '更新已有正则脚本的任意字段（含用 disabled 启停、修改查找/替换/生效位置/深度）。未提供的字段保持不变；按 id 或名称定位。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                ...regexScopeProp,
                ...regexTargetProps,
                ...regexFieldProps,
                allowEmptyFind: { type: 'boolean', description: '允许更新后 findRegex 为空。' },
                allowEmptyPlacement: { type: 'boolean', description: '允许更新后 placement 为空。' },
                allowDuplicateName: { type: 'boolean', description: '允许改成与其他脚本同名。' },
                reload: { type: 'boolean', description: '是否重载当前对话，默认 true。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scopeNorm = normalizeRegexScope(args.scope);
            if (!scopeNorm.ok) return scopeNorm;
            if (!args.id && !args.name) {
                return { ok: false, error: 'ST_REGEX_TARGET_REQUIRED', message: '更新正则必须提供 id 或 name 定位。' };
            }
            const engine = await resolveRegexApi(host);
            if (!engine) return { ok: false, error: 'ST_REGEX_UNAVAILABLE', message: '无法加载酒馆正则引擎。' };
            try {
                const scripts = await engine.getScriptsByType(scopeNorm.type);
                const loc = locateRegexScript(scripts, { id: args.id, name: args.name });
                if (loc.ambiguous) return { ok: false, error: 'ST_REGEX_AMBIGUOUS', message: '名称匹配多个，请改用 id。', ids: loc.matches };
                if (loc.index < 0) return { ok: false, error: 'ST_REGEX_NOT_FOUND', message: '未找到要更新的正则脚本。' };
                const existing = scripts[loc.index];
                const fields = pickRegexFields(args);
                if (Object.keys(fields).length === 0) {
                    return { ok: false, error: 'ST_REGEX_NO_FIELDS', message: '没有提供任何需要更新的字段。' };
                }
                const built = buildRegexScript(fields, {
                    existing,
                    allowEmptyFind: args.allowEmptyFind === true,
                    allowEmptyPlacement: args.allowEmptyPlacement === true,
                });
                if (!built.ok) return built;
                if (args.allowDuplicateName !== true && fields.scriptName !== undefined) {
                    const dup = findDuplicateName(scripts, built.script.scriptName, { excludeId: existing.id });
                    if (dup) {
                        return { ok: false, error: 'ST_REGEX_NAME_EXISTS', message: `已存在同名正则「${built.script.scriptName}」(id=${dup.id})。` };
                    }
                }
                if (built.changes.length === 0) {
                    return { ok: true, updated: false, noop: true, id: existing.id, name: existing.scriptName, message: '提供的值与现状一致，未写入。' };
                }
                scripts[loc.index] = built.script;
                const warnings = await persistRegexArray(host, engine, scopeNorm.type, scopeNorm.scope, scripts);
                const chatReloaded = await maybeReloadRegexChat(host, args.reload);
                return {
                    ok: true, updated: true, scope: scopeNorm.scope, id: existing.id,
                    name: built.script.scriptName, changes: built.changes,
                    chatReloaded, warnings,
                };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_UPDATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 51) 正则删除（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_script_delete',
        description: '删除指定作用域的一条正则脚本（按 id 或名称），立即持久化。高危操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                ...regexScopeProp,
                ...regexTargetProps,
                reload: { type: 'boolean', description: '是否重载当前对话，默认 true。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scopeNorm = normalizeRegexScope(args.scope);
            if (!scopeNorm.ok) return scopeNorm;
            if (!args.id && !args.name) {
                return { ok: false, error: 'ST_REGEX_TARGET_REQUIRED', message: '删除正则必须提供 id 或 name。' };
            }
            const engine = await resolveRegexApi(host);
            if (!engine) return { ok: false, error: 'ST_REGEX_UNAVAILABLE', message: '无法加载酒馆正则引擎。' };
            try {
                const scripts = await engine.getScriptsByType(scopeNorm.type);
                const loc = locateRegexScript(scripts, { id: args.id, name: args.name });
                if (loc.ambiguous) return { ok: false, error: 'ST_REGEX_AMBIGUOUS', message: '名称匹配多个，请改用 id。', ids: loc.matches };
                if (loc.index < 0) return { ok: false, error: 'ST_REGEX_NOT_FOUND', message: '未找到要删除的正则脚本。' };
                const [removed] = scripts.splice(loc.index, 1);
                const warnings = await persistRegexArray(host, engine, scopeNorm.type, scopeNorm.scope, scripts);
                const chatReloaded = await maybeReloadRegexChat(host, args.reload);
                return {
                    ok: true, deleted: true, scope: scopeNorm.scope,
                    id: removed?.id ?? null, name: removed?.scriptName ?? null,
                    remaining: scripts.length, chatReloaded, warnings,
                };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_DELETE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 52) 正则跨作用域移动（high）：保留 id 与全部字段，源删除 + 目标新增。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_script_move',
        description: '把一条正则脚本在 global/scoped/preset 作用域之间移动（保留 id 与全部配置）。按 id 或名称定位，需提供 fromScope 与 toScope。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                fromScope: { type: 'string', enum: ['global', 'scoped', 'preset'], description: '源作用域。' },
                toScope: { type: 'string', enum: ['global', 'scoped', 'preset'], description: '目标作用域。' },
                ...regexTargetProps,
                allowDuplicateName: { type: 'boolean', description: '目标作用域存在同名时仍移动（默认 false）。' },
                reload: { type: 'boolean', description: '是否重载当前对话，默认 true。' },
            },
            required: ['fromScope', 'toScope'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const from = normalizeRegexScope(args.fromScope);
            if (!from.ok) return from;
            const to = normalizeRegexScope(args.toScope);
            if (!to.ok) return to;
            if (!args.id && !args.name) {
                return { ok: false, error: 'ST_REGEX_TARGET_REQUIRED', message: '移动正则必须提供 id 或 name。' };
            }
            if (from.type === to.type) {
                return { ok: true, moved: false, noop: true, message: '源与目标作用域相同，未移动。' };
            }
            const engine = await resolveRegexApi(host);
            if (!engine) return { ok: false, error: 'ST_REGEX_UNAVAILABLE', message: '无法加载酒馆正则引擎。' };
            try {
                const source = await engine.getScriptsByType(from.type);
                const dest = await engine.getScriptsByType(to.type);
                const loc = locateRegexScript(source, { id: args.id, name: args.name });
                if (loc.ambiguous) return { ok: false, error: 'ST_REGEX_AMBIGUOUS', message: '名称匹配多个，请改用 id。', ids: loc.matches };
                if (loc.index < 0) return { ok: false, error: 'ST_REGEX_NOT_FOUND', message: `源作用域 ${from.scope} 未找到该正则。` };
                const script = source[loc.index];
                if (args.allowDuplicateName !== true) {
                    const dup = findDuplicateName(dest, script.scriptName, { excludeId: script.id });
                    if (dup) {
                        return { ok: false, error: 'ST_REGEX_NAME_EXISTS', message: `目标作用域 ${to.scope} 已存在同名正则「${script.scriptName}」。` };
                    }
                }
                source.splice(loc.index, 1);
                dest.push(script);
                const w1 = await persistRegexArray(host, engine, from.type, from.scope, source);
                const w2 = await persistRegexArray(host, engine, to.type, to.scope, dest);
                const chatReloaded = await maybeReloadRegexChat(host, args.reload);
                return {
                    ok: true, moved: true, id: script.id, name: script.scriptName,
                    from: from.scope, to: to.scope,
                    counts: { [from.scope]: source.length, [to.scope]: dest.length },
                    chatReloaded, warnings: [...w1, ...w2],
                };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_MOVE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ======================================================================
    // v0.24.0 通用酒馆变量（local=聊天元数据 / global=扩展设置）
    // 经 getContext().variables.local/global 官方适配器，持久化由官方函数内部防抖完成。
    // ======================================================================

    const variableScopeProp = {
        scope: { type: 'string', enum: ['local', 'global'], description: '作用域：local=当前聊天变量（chat_metadata.variables，默认）；global=全局变量（extension_settings.variables.global）。也接受 chat/extension 别名。' },
    };

    // 53) 变量读取（low）：无 name 列摘要；有 name 读单条全文。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_variable_read',
        description: '读取 SillyTavern 原生通用变量：scope=local（当前聊天，默认）或 global（全局）。提供 name 返回单条值；不提供 name 返回该作用域全部键值摘要。只读，不修改。注意这是 ST 通用变量，不是 MVU 扩展变量。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                ...variableScopeProp,
                name: { type: 'string', description: '变量名；省略则列出该作用域全部变量。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scopeNorm = normalizeVariableScope(args.scope);
            if (!scopeNorm.ok) return scopeNorm;
            try {
                if (args.name !== undefined && args.name !== null && String(args.name).trim() !== '') {
                    const nameNorm = normalizeVariableName(args.name);
                    if (!nameNorm.ok) return nameNorm;
                    const api = resolveVariableApi(host, scopeNorm.scope);
                    if (!api) {
                        return { ok: false, error: 'ST_VARIABLES_UNAVAILABLE', message: `宿主未暴露 variables.${scopeNorm.scope} 适配器。` };
                    }
                    const exists = typeof api.has === 'function' ? !!api.has(nameNorm.name) : true;
                    const value = await api.get(nameNorm.name);
                    return { ok: true, ...projectVariableGet(nameNorm.name, value, scopeNorm.scope, exists) };
                }
                const store = resolveVariableStore(host, scopeNorm.scope);
                if (!store) {
                    return { ok: false, error: 'ST_VARIABLES_UNAVAILABLE', message: `无法访问 ${scopeNorm.scope} 变量存储（${scopeNorm.scope === 'local' ? '当前可能没有打开的聊天' : 'extension_settings.variables.global 缺失'}）。` };
                }
                return { ok: true, ...projectVariableList(store, scopeNorm.scope) };
            } catch (err) {
                return { ok: false, error: 'ST_VARIABLE_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 54) 变量写入（high）：set/add/inc/dec/delete。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_variable_write',
        description: '写入 SillyTavern 原生通用变量（local/global）。op=set（写值，对象/数组自动 JSON 序列化）、add（数值累加，step 默认 1）、inc（+step，默认 1）、dec（-step，默认 1）、delete（删除键）。经官方适配器持久化（local 防抖存聊天元数据，global 防抖存设置）。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                ...variableScopeProp,
                op: { type: 'string', enum: ['set', 'add', 'inc', 'dec', 'delete'], description: '写操作类型。' },
                name: { type: 'string', description: '变量名（≤100 字符，不能用 __proto__/constructor/prototype）。' },
                value: { description: 'set 操作的新值：字符串/数字/布尔/null/对象/数组（对象数组自动 JSON 字符串）。' },
                step: { type: 'number', description: 'add/inc/dec 的步进数值，默认 1；add 允许负数。' },
            },
            required: ['op', 'name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scopeNorm = normalizeVariableScope(args.scope);
            if (!scopeNorm.ok) return scopeNorm;
            const opNorm = normalizeVariableOp(args.op);
            if (!opNorm.ok) return opNorm;
            const nameNorm = normalizeVariableName(args.name);
            if (!nameNorm.ok) return nameNorm;
            const api = resolveVariableApi(host, scopeNorm.scope);
            if (!api) {
                return { ok: false, error: 'ST_VARIABLES_UNAVAILABLE', message: `宿主未暴露 variables.${scopeNorm.scope} 适配器。` };
            }
            try {
                const { op } = opNorm;
                const { name } = nameNorm;

                if (op === 'delete') {
                    await api.del(name);
                    return { ok: true, deleted: true, scope: scopeNorm.scope, name };
                }

                if (op === 'set') {
                    const valNorm = normalizeVariableValue(args.value);
                    if (!valNorm.ok) return valNorm;
                    await api.set(name, valNorm.value);
                    const value = await api.get(name);
                    return { ok: true, op, scope: scopeNorm.scope, name, value };
                }

                // add / inc / dec：数值累加（inc 等价 +step，dec 等价 -step）。
                const stepNorm = normalizeStep(args.step, { allowNegative: op === 'add' });
                if (!stepNorm.ok) return stepNorm;
                const delta = op === 'dec' ? -stepNorm.value : stepNorm.value;
                const current = await api.get(name);
                const base = coerceNumeric(current);
                if (Number.isNaN(base)) {
                    return { ok: false, error: 'ST_VARIABLE_NOT_NUMERIC', message: `变量「${name}」当前值不是数值（${JSON.stringify(current)?.slice(0, 120)}），无法累加；请先用 set 写入数字。` };
                }
                const next = base + delta;
                await api.set(name, next);
                const value = await api.get(name);
                return { ok: true, op, scope: scopeNorm.scope, name, value, previous: base, delta };
            } catch (err) {
                return { ok: false, error: 'ST_VARIABLE_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ======================================================================
    // v0.25.0 快速回复（Quick Reply）整组管理
    // 读：host.qrSets 注入 → 客户端 QuickReplySet.list → /api/settings/get 的 quickReplyPresets
    // 写：host.qrSave/qrDelete 注入 → /api/quick-replies/save|delete（服务端整文件原子写）
    // ======================================================================

    let qrSetModuleCache = null;
    const loadQrSetModule = async () => {
        if (qrSetModuleCache) return qrSetModuleCache;
        try {
            if (typeof import.meta === 'undefined' || !import.meta.url) return null;
            const url = new URL('../../../../quick-reply/src/QuickReplySet.js', import.meta.url);
            qrSetModuleCache = await import(url.href);
            return qrSetModuleCache;
        } catch {
            return null;
        }
    };

    // 服务端权威目录：QR 没有独立读取端点，/api/settings/get 平铺 quickReplyPresets。
    const fetchQrPresets = async (host) => {
        const http = hostFetch(host);
        if (typeof http !== 'function') return null;
        try {
            const headers = { 'Content-Type': 'application/json' };
            if (typeof host.getRequestHeaders === 'function') Object.assign(headers, host.getRequestHeaders() || {});
            const resp = await http('/api/settings/get', { method: 'POST', headers, cache: 'no-cache', body: '{}' });
            if (!resp.ok) return null;
            const data = await resp.json().catch(() => null);
            return data && Array.isArray(data.quickReplyPresets) ? data.quickReplyPresets : null;
        } catch {
            return null;
        }
    };

    const resolveQrSets = async (host) => {
        // 1) 显式注入（宿主定制 / Node 测试）优先级最高。
        if (Array.isArray(host?.qrSets)) return { sets: host.qrSets, source: 'injected' };
        if (typeof host?.qrSets === 'function') {
            try {
                const s = await host.qrSets();
                if (Array.isArray(s)) return { sets: s, source: 'injected' };
            } catch { /* fall through */ }
        }
        // 2) 服务端实时目录（权威）：插件经 /save 写盘后，QR 扩展客户端内存 list
        //    不会因外部 fetch 而刷新，故读列表 / 定位 / 写前重名检查都必须以 settings/get 为准，
        //    避免旧内存快照短路、读不到刚写入的组。
        const presets = await fetchQrPresets(host);
        if (presets) return { sets: presets, source: 'settings' };
        // 3) 客户端内存降级（仅在无 http 通道 / settings/get 不可用时）。
        const mod = await loadQrSetModule();
        if (mod?.QuickReplySet && Array.isArray(mod.QuickReplySet.list) && mod.QuickReplySet.list.length > 0) {
            return { sets: mod.QuickReplySet.list, source: 'client' };
        }
        return { sets: null, source: 'none' };
    };

    const qrPost = async (host, path, bodyObj) => {
        if (path === '/api/quick-replies/save' && typeof host?.qrSave === 'function') {
            const result = await host.qrSave(bodyObj);
            return { ok: true, status: 200, injected: true, result };
        }
        if (path === '/api/quick-replies/delete' && typeof host?.qrDelete === 'function') {
            const result = await host.qrDelete(bodyObj.name);
            return { ok: true, status: 200, injected: true, result };
        }
        const http = hostFetch(host);
        if (typeof http !== 'function') return { ok: false, status: 0, error: 'ST_HTTP_UNAVAILABLE' };
        const headers = { 'Content-Type': 'application/json' };
        if (typeof host.getRequestHeaders === 'function') Object.assign(headers, host.getRequestHeaders() || {});
        let resp;
        try {
            resp = await http(path, { method: 'POST', headers, cache: 'no-cache', body: JSON.stringify(bodyObj) });
        } catch (err) {
            return { ok: false, status: 0, error: 'ST_QR_REQUEST_ERROR', message: String(err?.message || err) };
        }
        const text = await resp.text().catch(() => '');
        return { ok: resp.ok, status: resp.status, text };
    };

    const readBackQrSet = async (host, name) => {
        // 写后优先以服务端实时目录为权威读回源（客户端内存 list 不会因外部 fetch 写文件而刷新）。
        const presets = await fetchQrPresets(host);
        if (presets) {
            const loc = locateQrSet(presets, name);
            if (loc.status === 'found') return loc.set;
        }
        const src = await resolveQrSets(host);
        if (!src.sets) return null;
        const loc = locateQrSet(src.sets, name);
        return loc.status === 'found' ? loc.set : null;
    };

    // 55) QR 组读取（low）：无 name 列摘要；有 name 读全文。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_qr_set_read',
        description: '读取 SillyTavern 快速回复（Quick Reply）整组：不带 name 列出全部 QR 组摘要（组名/条目数/是否直接发送/输入注入/颜色）；带 name 返回该组完整条目（label、title、message、触发时机布尔、上下文菜单 contextList、automationId 等）。只读，不修改。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'QR 组名（= quickreplies 目录下的文件名主干）；省略则列出全部组。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const src = await resolveQrSets(host);
            if (!src.sets) {
                return { ok: false, error: 'ST_QR_UNAVAILABLE', message: '无法访问 QR 组：无注入数据源、QR 扩展未加载且宿主无可用 fetch。' };
            }
            if (args.name === undefined || args.name === null || String(args.name).trim() === '') {
                return { ok: true, source: src.source, count: src.sets.length, sets: projectQrSetList(src.sets) };
            }
            const loc = locateQrSet(src.sets, args.name);
            if (!loc.ok) return loc;
            if (loc.status === 'not_found') return { ok: false, error: 'QR_SET_NOT_FOUND', message: `未找到 QR 组「${loc.name}」。` };
            if (loc.status === 'ambiguous') return { ok: false, error: 'QR_SET_AMBIGUOUS', message: `存在 ${loc.matchCount} 个同名 QR 组，请检查数据源。` };
            return { ok: true, source: src.source, ...projectQrSetFull(loc.set) };
        },
    })));

    // 56) QR 组新建（high）。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_qr_set_create',
        description: '新建一个 SillyTavern 快速回复组（写入 quickreplies/<组名>.json，version=2）。可同时提供 meta（disableSend/placeBeforeInput/injectInput/color/onlyBorderColor）与 entries（QR 条目数组，每条至少 message；可含 label/title/icon/触发时机/contextList/automationId）。组名已存在时默认拒绝，需 overwrite:true 覆盖。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '新 QR 组名（1..100 字符，不能含 \\ / : * ? " < > | 或 ..，不能是 Windows 保留名）。' },
                meta: { type: 'object', description: '组级设置：disableSend/placeBeforeInput/injectInput/onlyBorderColor 布尔，color 字符串（默认 transparent）。' },
                entries: { type: 'array', description: 'QR 条目数组；每条至少 message，可选 id（正整数，缺省自动分配）、label、title、icon、showLabel、preventAutoExecute、isHidden、executeOnStartup/User/Ai/ChatChange/GroupMemberDraft/NewChat/BeforeGeneration、automationId、contextList[{set,isChained}]。' },
                overwrite: { type: 'boolean', description: '同名组已存在时是否覆盖，默认 false。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const nameNorm = normalizeQrSetName(args.name);
            if (!nameNorm.ok) return nameNorm;

            const src = await resolveQrSets(host);
            const existing = src.sets ? locateQrSet(src.sets, nameNorm.name) : { status: 'not_found', set: null };
            if (existing.status === 'ambiguous') {
                return { ok: false, error: 'QR_SET_AMBIGUOUS', message: `存在 ${existing.matchCount} 个同名 QR 组，请先清理数据源。` };
            }
            if (existing.status === 'found' && args.overwrite !== true) {
                return { ok: false, error: 'QR_SET_EXISTS', message: `QR 组「${nameNorm.name}」已存在；如需覆盖请显式 overwrite:true，或改用 st_qr_set_update。` };
            }

            // overwrite 且未给 entries 时保留旧条目，避免误清空。
            let entries = Array.isArray(args.entries) ? args.entries : [];
            if (args.overwrite === true && entries.length === 0 && existing.status === 'found'
                && Array.isArray(existing.set.qrList) && existing.set.qrList.length > 0) {
                entries = existing.set.qrList;
            }

            const built = buildQrSet({
                name: nameNorm.name,
                meta: args.meta && typeof args.meta === 'object' ? args.meta : {},
                entries,
                existing: existing.status === 'found' ? existing.set : null,
            });
            if (!built.ok) return built;

            const saved = await qrPost(host, '/api/quick-replies/save', built.set);
            if (!saved.ok) {
                return { ok: false, error: 'ST_QR_SAVE_ERROR', status: saved.status, message: saved.message || `保存失败 HTTP ${saved.status}：${String(saved.text || '').slice(0, 300)}` };
            }
            const readback = await readBackQrSet(host, nameNorm.name);
            return {
                ok: true, created: true, name: nameNorm.name,
                entryCount: built.set.qrList.length, idIndex: built.set.idIndex,
                readback: readback ? projectQrSetSummary(readback) : null,
            };
        },
    })));

    // 57) QR 组更新（high）：meta 部分覆盖 + 条目 replace/upsert/remove。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_qr_set_update',
        description: '更新已有 SillyTavern 快速回复组：meta 显式字段部分覆盖；entries 配合 entryOp 做条目合并——upsert（默认，按 id 优先、label 兜底匹配，命中更新、未命中追加）、replace（整体替换 qrList）、remove（按 id/label 删除）。不存在时默认报错，createIfMissing:true 可新建。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '目标 QR 组名。' },
                meta: { type: 'object', description: '要覆盖的组级字段（仅传入的键生效）。' },
                entries: { type: 'array', description: '条目数组；upsert/replace 为完整或部分条目，remove 为定位器 [{id} 或 {label}]。' },
                entryOp: { type: 'string', enum: ['upsert', 'replace', 'remove'], description: '条目操作，默认 upsert。' },
                createIfMissing: { type: 'boolean', description: '组不存在时是否新建，默认 false。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const nameNorm = normalizeQrSetName(args.name);
            if (!nameNorm.ok) return nameNorm;

            const src = await resolveQrSets(host);
            if (!src.sets) return { ok: false, error: 'ST_QR_UNAVAILABLE', message: '无法访问 QR 组数据源。' };
            const loc = locateQrSet(src.sets, nameNorm.name);
            if (!loc.ok) return loc;
            if (loc.status === 'ambiguous') return { ok: false, error: 'QR_SET_AMBIGUOUS', message: `存在 ${loc.matchCount} 个同名 QR 组。` };

            const hasMeta = args.meta && typeof args.meta === 'object' && !Array.isArray(args.meta) && Object.keys(args.meta).length > 0;
            const hasEntries = Array.isArray(args.entries);

            if (loc.status === 'not_found') {
                if (args.createIfMissing !== true) {
                    return { ok: false, error: 'QR_SET_NOT_FOUND', message: `QR 组「${nameNorm.name}」不存在；可传 createIfMissing:true 新建。` };
                }
                if (!hasMeta && !hasEntries) return { ok: false, error: 'QR_UPDATE_NOOP', message: '新建时至少提供 meta 或 entries。' };
                const built = buildQrSet({ name: nameNorm.name, meta: hasMeta ? args.meta : {}, entries: hasEntries ? args.entries : [], existing: null });
                if (!built.ok) return built;
                const saved = await qrPost(host, '/api/quick-replies/save', built.set);
                if (!saved.ok) return { ok: false, error: 'ST_QR_SAVE_ERROR', status: saved.status, message: saved.message || `保存失败 HTTP ${saved.status}` };
                const readback = await readBackQrSet(host, nameNorm.name);
                return { ok: true, created: true, name: nameNorm.name, entryCount: built.set.qrList.length, readback: readback ? projectQrSetSummary(readback) : null };
            }

            if (!hasMeta && !hasEntries) {
                return { ok: false, error: 'QR_UPDATE_NOOP', message: '未提供 meta 或 entries，无更新内容。' };
            }

            const existing = loc.set;
            let mergedEntries = Array.isArray(existing.qrList) ? existing.qrList : [];
            let changes = { added: 0, updated: 0, removed: 0 };
            let entryOp = null;
            if (hasEntries) {
                entryOp = ['replace', 'upsert', 'remove'].includes(args.entryOp) ? args.entryOp : 'upsert';
                const merged = mergeQrEntries(existing.qrList || [], args.entries, entryOp);
                if (!merged.ok) return merged;
                mergedEntries = merged.qrList;
                changes = merged.changes;
            }

            const built = buildQrSet({
                name: nameNorm.name,
                meta: hasMeta ? args.meta : {},
                entries: mergedEntries,
                existing,
            });
            if (!built.ok) return built;

            const saved = await qrPost(host, '/api/quick-replies/save', built.set);
            if (!saved.ok) {
                return { ok: false, error: 'ST_QR_SAVE_ERROR', status: saved.status, message: saved.message || `保存失败 HTTP ${saved.status}：${String(saved.text || '').slice(0, 300)}` };
            }
            const readback = await readBackQrSet(host, nameNorm.name);
            return {
                ok: true, updated: true, name: nameNorm.name,
                entryOp, changes, entryCount: built.set.qrList.length,
                readback: readback ? projectQrSetSummary(readback) : null,
            };
        },
    })));

    // 58) QR 组删除（high）。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_qr_set_delete',
        description: '删除一个 SillyTavern 快速回复组（删除 quickreplies/<组名>.json）。组不存在时默认报错，allowMissing:true 可幂等删除。高危不可逆操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '要删除的 QR 组名。' },
                allowMissing: { type: 'boolean', description: '组不存在时是否视为成功（幂等），默认 false。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const nameNorm = normalizeQrSetName(args.name);
            if (!nameNorm.ok) return nameNorm;

            const src = await resolveQrSets(host);
            if (src.sets) {
                const loc = locateQrSet(src.sets, nameNorm.name);
                if (loc.status === 'ambiguous') return { ok: false, error: 'QR_SET_AMBIGUOUS', message: `存在 ${loc.matchCount} 个同名 QR 组。` };
                if (loc.status === 'not_found' && args.allowMissing !== true) {
                    return { ok: false, error: 'QR_SET_NOT_FOUND', message: `QR 组「${nameNorm.name}」不存在；如确认要幂等删除请传 allowMissing:true。` };
                }
            }

            const del = await qrPost(host, '/api/quick-replies/delete', { name: nameNorm.name });
            if (!del.ok) {
                return { ok: false, error: 'ST_QR_DELETE_ERROR', status: del.status, message: del.message || `删除失败 HTTP ${del.status}：${String(del.text || '').slice(0, 300)}` };
            }
            return { ok: true, deleted: true, name: nameNorm.name };
        },
    })));

    // ======================================================================
    // v0.26.0 群聊配置（Group Chat）整组 CRUD
    // 读：host.groups 注入 → POST /api/groups/all 实时 → 客户端 group-chats.js groups 降级
    // 写：host.groupCreate/groupEdit/groupDelete 注入 → /api/groups/create|edit|delete
    // 关键：/edit 整 body 覆盖，必须先 /all 取 existing merge；chats/chat_id 不开放写。
    // ======================================================================

    let groupModuleCache = null;
    const loadGroupChatModule = async (host) => {
        // Node 单测可经 host.groupModule 注入 mock（与 tags/regex 模块注入同构）。
        if (host && host.groupModule) return host.groupModule;
        if (groupModuleCache) return groupModuleCache;
        const candidates = [];
        try {
            if (typeof import.meta !== 'undefined' && import.meta.url) {
                // 浏览器中扩展位于 /scripts/extensions/third-party/st-dsh/src/tools/，
                // 官方模块在 /scripts/group-chats.js：绝对 pathname 最稳，相对五级兜底，旧四级保留兼容。
                candidates.push(new URL('/scripts/group-chats.js', import.meta.url).href);
                candidates.push(new URL('../../../../../group-chats.js', import.meta.url).href);
                candidates.push(new URL('../../../../group-chats.js', import.meta.url).href);
            }
        } catch { /* import.meta.url 不可用 */ }
        for (const href of candidates) {
            try {
                groupModuleCache = await import(href);
                return groupModuleCache;
            } catch { /* 尝试下一候选 */ }
        }
        return null;
    };

    // HTTP 直写盘（/api/groups/edit）后，官方 group-chats.js 模块内存 groups 不会自动刷新；
    // openGroupChat 对 !group.chats.includes(chatId) 静默 return，故打开前先 getGroups() 同步内存。
    const refreshGroupChatMemory = async (host) => {
        const mod = await loadGroupChatModule(host);
        if (mod && typeof mod.getGroups === 'function') {
            try { await mod.getGroups(); return true; } catch { return false; }
        }
        return false;
    };

    const fetchGroupCatalog = async (host) => {
        const http = hostFetch(host);
        if (typeof http !== 'function') return null;
        try {
            const headers = {};
            if (typeof host.getRequestHeaders === 'function') Object.assign(headers, host.getRequestHeaders() || {});
            const resp = await http('/api/groups/all', { method: 'POST', headers, cache: 'no-cache' });
            if (!resp.ok) return null;
            const data = await resp.json().catch(() => null);
            return Array.isArray(data) ? data : null;
        } catch {
            return null;
        }
    };

    const resolveGroupCatalog = async (host) => {
        // 实时 /api/groups/all 优先：插件经 HTTP 直写盘，group-chats.js 的客户端
        // groups 内存数组不会因 /create//edit 自动刷新（与 v0.25 QR 旧内存短路同构），
        // 且 getContext().groups 为空数组时也会立即短路，故必须先取服务端实时目录；
        // fetch 不可用（Node 测试/受限宿主）再降级 host.groups 注入与客户端模块。
        const catalog = await fetchGroupCatalog(host);
        if (Array.isArray(catalog)) return { groups: catalog, source: 'groups-all' };
        if (Array.isArray(host?.groups)) return { groups: host.groups, source: 'injected' };
        if (typeof host?.groups === 'function') {
            try {
                const s = await host.groups();
                if (Array.isArray(s)) return { groups: s, source: 'injected' };
            } catch { /* fall through */ }
        }
        const mod = await loadGroupChatModule(host);
        if (mod && Array.isArray(mod.groups) && mod.groups.length > 0) return { groups: mod.groups, source: 'client' };
        return { groups: null, source: 'none' };
    };

    const groupPost = async (host, path, bodyObj) => {
        if (path === '/api/groups/create' && typeof host?.groupCreate === 'function') {
            const result = await host.groupCreate(bodyObj);
            return { ok: true, status: 200, injected: true, result };
        }
        if (path === '/api/groups/edit' && typeof host?.groupEdit === 'function') {
            const result = await host.groupEdit(bodyObj);
            return { ok: true, status: 200, injected: true, result };
        }
        if (path === '/api/groups/delete' && typeof host?.groupDelete === 'function') {
            const result = await host.groupDelete(bodyObj.id);
            return { ok: true, status: 200, injected: true, result };
        }
        const http = hostFetch(host);
        if (typeof http !== 'function') return { ok: false, status: 0, error: 'ST_HTTP_UNAVAILABLE' };
        const headers = { 'Content-Type': 'application/json' };
        if (typeof host.getRequestHeaders === 'function') Object.assign(headers, host.getRequestHeaders() || {});
        let resp;
        try {
            resp = await http(path, { method: 'POST', headers, cache: 'no-cache', body: JSON.stringify(bodyObj) });
        } catch (err) {
            return { ok: false, status: 0, error: 'ST_GROUP_REQUEST_ERROR', message: String(err?.message || err) };
        }
        const text = await resp.text().catch(() => '');
        let data = null;
        try { data = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        return { ok: resp.ok, status: resp.status, text, data };
    };

    const readBackGroup = async (host, id) => {
        const catalog = await fetchGroupCatalog(host);
        if (catalog) {
            const loc = locateGroup(catalog, id);
            if (loc.status === 'found') return loc.group;
        }
        const src = await resolveGroupCatalog(host);
        if (!src.groups) return null;
        const loc = locateGroup(src.groups, id);
        return loc.status === 'found' ? loc.group : null;
    };

    const groupCharacters = (host) => (Array.isArray(host?.characters) ? host.characters : []);

    const groupLocatorKey = (args) => {
        const key = args.id !== undefined && args.id !== null && String(args.id).trim() !== '' ? args.id : args.name;
        return key === undefined || key === null ? '' : String(key).trim();
    };

    // 59) 群聊配置读取（low）：无 id/name 列摘要；带 id 或 name 读全文。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_config_read',
        description: '读取 SillyTavern 群聊（Group Chat）配置：不带 id/name 列出全部群摘要（id/群名/成员数/激活策略/生成模式/收藏/自动回复/群聊数/头像）；带 id 或 name 返回该群完整配置（members/disabled_members、activation_strategy、generation_mode、auto_mode_delay、join 前后缀、chats、avatar_url 等）。只读，不修改。注意与 st_group_list（运行时群列表）/st_group_select（切换当前群）区分。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '群 id（服务端 Date.now() 数字串）；优先于 name。' },
                name: { type: 'string', description: '群名（id 缺省时按名称精确匹配，重名会返回 ambiguous）。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const src = await resolveGroupCatalog(host);
            if (!src.groups) {
                return { ok: false, error: 'ST_GROUP_UNAVAILABLE', message: '无法访问群聊配置：无注入数据源、group-chats 未加载且宿主无可用 fetch。' };
            }
            const key = groupLocatorKey(args);
            if (!key) {
                const groups = src.groups
                    .map((g) => projectGroupSummary(g))
                    .filter(Boolean)
                    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
                return { ok: true, source: src.source, count: groups.length, groups };
            }
            const loc = locateGroup(src.groups, key);
            if (loc.status === 'not_found') return { ok: false, error: 'GROUP_NOT_FOUND', message: `未找到群「${key}」。` };
            if (loc.status === 'ambiguous') return { ok: false, error: 'GROUP_AMBIGUOUS', message: `存在 ${loc.matches} 个同名群，请改用 id 定位。` };
            return { ok: true, source: src.source, ...projectGroupFull(loc.group, { characters: groupCharacters(host) }) };
        },
    })));

    // 60) 群聊配置新建（high）。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_config_create',
        description: '新建一个 SillyTavern 群聊（POST /api/groups/create，服务端生成 id 与默认 chat_id/chats）。可提供 name、members（角色 avatar 文件名或角色名数组，角色名会按宿主角色表解析为 avatar）、avatar_url、allow_self_responses、activation_strategy（0 自然/1 列表/2 手动/3 池化）、generation_mode（0 轮流/1 追加/2 追加含禁用）、disabled_members、fav、auto_mode_delay（秒 1-3600）、generation_mode_join_prefix/suffix。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '群名（1..100 字符；省略时服务端用 New Group）。' },
                members: { type: 'array', items: { type: 'string' }, description: '成员 avatar 文件名或角色名数组；角色名自动解析为 avatar。' },
                avatar_url: { type: 'string', description: '群头像 URL/相对路径，可空。' },
                allow_self_responses: { type: 'boolean', description: '是否允许群成员自我回复，默认 false。' },
                activation_strategy: { type: 'string', description: '激活策略：NATURAL/LIST/MANUAL/POOLED 或 0/1/2/3，默认 NATURAL。' },
                generation_mode: { type: 'string', description: '生成模式：SWAP/APPEND/APPEND_DISABLED 或 0/1/2，默认 SWAP。' },
                disabled_members: { type: 'array', items: { type: 'string' }, description: '被禁用成员 avatar/角色名数组。' },
                fav: { type: 'boolean', description: '是否收藏，默认 false。' },
                auto_mode_delay: { type: 'number', description: '自动模式延迟秒数（1-3600），默认 5。' },
                generation_mode_join_prefix: { type: 'string', description: 'APPEND 模式成员拼接前缀模板。' },
                generation_mode_join_suffix: { type: 'string', description: 'APPEND 模式成员拼接后缀模板。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const built = buildGroupCreate(args, { characters: groupCharacters(host) });
            if (!built.ok) return built;

            const saved = await groupPost(host, '/api/groups/create', built.group);
            if (!saved.ok) {
                return { ok: false, error: 'ST_GROUP_CREATE_ERROR', status: saved.status, message: saved.message || `创建失败 HTTP ${saved.status}：${String(saved.text || '').slice(0, 300)}` };
            }
            const createdId = saved.data?.id || saved.result?.id || null;
            const readback = createdId ? await readBackGroup(host, createdId) : null;
            return {
                ok: true, created: true, id: createdId, name: built.group.name,
                memberCount: built.group.members.length, disabledCount: built.group.disabled_members.length,
                unresolvedMembers: built.unresolved,
                readback: readback ? projectGroupSummary(readback) : null,
            };
        },
    })));

    // 61) 群聊配置更新（high）：先 /all merge 整覆盖；members/disabled_members 支持 replace/add/remove。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_config_update',
        description: '更新已有 SillyTavern 群聊配置：先读取 /api/groups/all 取全量对象 merge，再整体 POST /api/groups/edit（避免整 body 覆盖丢失 chats/chat_id）。标量字段仅覆盖显式传入项；members/disabled_members 配合 memberOp/disabledOp：replace（默认整体替换）、add（追加去重）、remove（按 avatar/角色名移除）。chats/chat_id 为高危关联键，本工具不开放修改。不存在时默认报错，createIfMissing:true 可新建。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '目标群 id（优先于 name）。' },
                name: { type: 'string', description: '目标群名（id 缺省时按名称定位）。' },
                members: { type: 'array', items: { type: 'string' }, description: '成员数组（avatar/角色名）。' },
                memberOp: { type: 'string', enum: ['replace', 'add', 'remove'], description: 'members 操作，默认 replace。' },
                disabled_members: { type: 'array', items: { type: 'string' }, description: '禁用成员数组。' },
                disabledOp: { type: 'string', enum: ['replace', 'add', 'remove'], description: 'disabled_members 操作，默认 replace。' },
                avatar_url: { type: 'string', description: '群头像 URL/相对路径。' },
                allow_self_responses: { type: 'boolean', description: '允许自我回复。' },
                activation_strategy: { type: 'string', description: 'NATURAL/LIST/MANUAL/POOLED 或 0-3。' },
                generation_mode: { type: 'string', description: 'SWAP/APPEND/APPEND_DISABLED 或 0-2。' },
                fav: { type: 'boolean', description: '收藏。' },
                auto_mode_delay: { type: 'number', description: '自动模式延迟秒数（1-3600）。' },
                generation_mode_join_prefix: { type: 'string', description: '拼接前缀模板。' },
                generation_mode_join_suffix: { type: 'string', description: '拼接后缀模板。' },
                createIfMissing: { type: 'boolean', description: '群不存在时是否新建，默认 false。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const key = groupLocatorKey(args);
            if (!key) return { ok: false, error: 'GROUP_LOCATOR_REQUIRED', message: '请提供 id 或 name 定位目标群。' };

            const src = await resolveGroupCatalog(host);
            if (!src.groups) return { ok: false, error: 'ST_GROUP_UNAVAILABLE', message: '无法访问群聊配置数据源。' };
            const loc = locateGroup(src.groups, key);
            if (loc.status === 'ambiguous') return { ok: false, error: 'GROUP_AMBIGUOUS', message: `存在 ${loc.matches} 个同名群，请改用 id 定位。` };

            if (loc.status === 'not_found') {
                if (args.createIfMissing !== true) {
                    return { ok: false, error: 'GROUP_NOT_FOUND', message: `群「${key}」不存在；可传 createIfMissing:true 新建，或改用 st_group_config_create。` };
                }
                const createArgs = { ...args, name: args.name !== undefined ? args.name : key };
                const built = buildGroupCreate(createArgs, { characters: groupCharacters(host) });
                if (!built.ok) return built;
                const saved = await groupPost(host, '/api/groups/create', built.group);
                if (!saved.ok) return { ok: false, error: 'ST_GROUP_CREATE_ERROR', status: saved.status, message: `新建失败 HTTP ${saved.status}：${String(saved.text || '').slice(0, 300)}` };
                const createdId = saved.data?.id || saved.result?.id || null;
                const readback = createdId ? await readBackGroup(host, createdId) : null;
                return { ok: true, created: true, id: createdId, name: built.group.name, memberCount: built.group.members.length, readback: readback ? projectGroupSummary(readback) : null };
            }

            const patch = {};
            for (const f of ['name', 'members', 'avatar_url', 'allow_self_responses', 'activation_strategy', 'generation_mode', 'disabled_members', 'fav', 'auto_mode_delay', 'generation_mode_join_prefix', 'generation_mode_join_suffix']) {
                if (Object.prototype.hasOwnProperty.call(args, f)) patch[f] = args[f];
            }
            if (Object.keys(patch).length === 0) {
                return { ok: false, error: 'GROUP_UPDATE_NOOP', message: '未提供任何要更新的字段。' };
            }

            const merged = mergeGroupUpdate(loc.group, patch, {
                characters: groupCharacters(host),
                memberOp: ['replace', 'add', 'remove'].includes(args.memberOp) ? args.memberOp : 'replace',
                disabledOp: ['replace', 'add', 'remove'].includes(args.disabledOp) ? args.disabledOp : 'replace',
            });
            if (!merged.ok) return merged;
            if (merged.noop) {
                return { ok: false, error: 'GROUP_UPDATE_NOOP', message: '提供的字段与现值一致，无实际变更，未写入。' };
            }

            const saved = await groupPost(host, '/api/groups/edit', merged.group);
            if (!saved.ok) {
                return { ok: false, error: 'ST_GROUP_EDIT_ERROR', status: saved.status, message: `更新失败 HTTP ${saved.status}：${String(saved.text || '').slice(0, 300)}` };
            }
            const readback = await readBackGroup(host, merged.group.id);
            return {
                ok: true, updated: true, id: merged.group.id, name: merged.group.name,
                changes: merged.changes,
                readback: readback ? projectGroupSummary(readback) : null,
            };
        },
    })));

    // 62) 群聊配置删除（high）：服务端会连带删除 group.chats 对应的群聊 jsonl。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_config_delete',
        description: '删除一个 SillyTavern 群聊（POST /api/groups/delete）。服务端会先遍历 group.chats 删除对应群聊 jsonl 文件，再删除群配置 json，操作不可逆。群不存在时默认报错，allowMissing:true 可幂等返回。高危操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '目标群 id（优先于 name）。' },
                name: { type: 'string', description: '目标群名（id 缺省时按名称定位）。' },
                allowMissing: { type: 'boolean', description: '群不存在时是否视为成功（幂等），默认 false。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const key = groupLocatorKey(args);
            if (!key) return { ok: false, error: 'GROUP_LOCATOR_REQUIRED', message: '请提供 id 或 name 定位目标群。' };

            const src = await resolveGroupCatalog(host);
            if (!src.groups) return { ok: false, error: 'ST_GROUP_UNAVAILABLE', message: '无法访问群聊配置数据源。' };
            const loc = locateGroup(src.groups, key);
            if (loc.status === 'ambiguous') return { ok: false, error: 'GROUP_AMBIGUOUS', message: `存在 ${loc.matches} 个同名群，请改用 id 定位。` };

            if (loc.status === 'not_found') {
                if (args.allowMissing !== true) {
                    return { ok: false, error: 'GROUP_NOT_FOUND', message: `群「${key}」不存在；如确认幂等删除请传 allowMissing:true。` };
                }
                return { ok: true, deleted: true, id: key, missing: true, note: '未找到匹配群，allowMissing 幂等返回，未调用删除端点。' };
            }

            const target = loc.group;
            const idNorm = normalizeGroupId(target.id);
            if (!idNorm.ok) return idNorm;
            const chatCount = Array.isArray(target.chats) ? target.chats.length : 0;

            const saved = await groupPost(host, '/api/groups/delete', { id: idNorm.id });
            if (!saved.ok) {
                return { ok: false, error: 'ST_GROUP_DELETE_ERROR', status: saved.status, message: `删除失败 HTTP ${saved.status}：${String(saved.text || '').slice(0, 300)}` };
            }
            return {
                ok: true, deleted: true, id: idNorm.id, name: target.name ?? '', chatCount,
                warning: chatCount > 0
                    ? `服务端已尝试删除该群关联的 ${chatCount} 个群聊 jsonl 文件，此操作不可逆。`
                    : '该群无关联群聊文件（chats 为空）。',
            };
        },
    })));

    // ======================================================================
    // v0.29.0 群聊会话文件管理（Group Chat Files）
    // 官方事实：/api/chats/group/import（multipart 字段 avatar，服务端 humanizedDateTime 命名，
    //   只落盘 groupChats、不关联群）；/group/get|info|delete（body {id}，groupChats/<id>.jsonl）；
    //   列表无目录端点，权威来源是 group.chats + 逐个 /group/info；openGroupChat 要求已在 group.chats。
    // ======================================================================

    // 62) 群聊会话列表（low）：定位群 → group.chats 投影，可选 with_info 逐个 /group/info。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_chat_list',
        description: '列出某个群聊（Group Chat）在酒馆磁盘上的历史会话文件：来源是群配置的 chats 数组（服务端无目录列举端点），返回每个会话的 id/fileName/current；with_info:true 时逐个请求 /api/chats/group/info 补消息数、末条预览与文件大小。id/name 定位群，缺省用当前选中群。只读，不切换、不修改。',
        risk: 'low',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '群 id（优先于 name）；缺省用当前选中群' },
                name: { type: 'string', description: '群名（id 缺省时按名称精确匹配）' },
                with_info: { type: 'boolean', description: '是否逐个请求 /group/info 补元信息，默认 false（仅列 id，更快）' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            let key = groupLocatorKey(args);
            if (!key) key = String(host.groupId ?? host.selectedGroupId ?? host.selected_group ?? '').trim();
            if (!key) return { ok: false, error: 'GROUP_LOCATOR_REQUIRED', message: '请传 id/name 定位群，或先在酒馆选中一个群。' };
            const src = await resolveGroupCatalog(host);
            if (!src.groups) return { ok: false, error: 'ST_GROUP_UNAVAILABLE', message: '无法访问群聊配置数据源（无 /api/groups/all 且无注入群列表）。' };
            const loc = locateGroup(src.groups, key);
            if (loc.status === 'not_found') return { ok: false, error: 'GROUP_NOT_FOUND', message: `未找到群「${key}」。` };
            if (loc.status === 'ambiguous') return { ok: false, error: 'GROUP_AMBIGUOUS', message: `存在 ${loc.matches} 个同名群，请改用 id 定位。` };
            const target = loc.group;

            let infosById = {};
            let infoErrors = 0;
            if (args.with_info === true && Array.isArray(target.chats) && target.chats.length > 0) {
                const http = hostFetch(host);
                if (typeof http === 'function') {
                    const headers = { 'Content-Type': 'application/json' };
                    if (typeof host.getRequestHeaders === 'function') Object.assign(headers, host.getRequestHeaders() || {});
                    const ids = target.chats.slice(0, GROUP_CHAT_LIST_INFO_LIMIT);
                    const results = await Promise.all(ids.map(async (cid) => {
                        try {
                            const resp = await http('/api/chats/group/info', {
                                method: 'POST', headers, cache: 'no-cache', body: JSON.stringify({ id: String(cid) }),
                            });
                            if (!resp.ok) { infoErrors += 1; return [String(cid), null]; }
                            const data = await resp.json().catch(() => null);
                            return [String(cid), projectGroupChatInfo(data)];
                        } catch {
                            infoErrors += 1;
                            return [String(cid), null];
                        }
                    }));
                    infosById = Object.fromEntries(results);
                }
            }
            const projected = projectGroupChatList(target, infosById);
            if (!projected.ok) return projected;
            return { ...projected, source: src.source, infoErrors };
        },
    })));

    // 63) 群聊会话导入（high）：multipart /api/chats/group/import，可选关联群 chats + 打开。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_chat_import',
        description: '把一段群聊会话 jsonl 导入酒馆群聊目录（POST /api/chats/group/import，multipart 字段 avatar）。服务端按时间戳生成文件名、只落盘到 groupChats 目录且不自动关联群；传 group_id/group 可在导入后把会话 id 追加进该群 chats 并写回 /api/groups/edit（复刻官方 importGroupChat），open:true 可在关联后打开（openGroupChat 要求会话已在群 chats 中）。dry_run:true 仅校验预览。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                content: { type: 'string', description: '群聊 jsonl 会话全文（上限约 2MB；群端点原样落盘，不强制首行头）' },
                file_name: { type: 'string', description: '原始文件名（可选），默认 group-chat.jsonl；服务端实际按时间戳命名' },
                group_id: { type: 'string', description: '导入后关联的群 id（优先）；不传则只落盘、不加入任何群' },
                group: { type: 'string', description: '导入后关联的群名或 id（group_id 缺省时使用）' },
                open: { type: 'boolean', description: '关联成功后是否立即打开该群聊会话，默认 false' },
                dry_run: { type: 'boolean', description: 'true 时只做校验与计划预览，不发起上传' },
            },
            required: ['content'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            // 内容校验前置（不依赖宿主/群解析），参数错误精准返回，避免被后续网络/群解析遮蔽。
            const plan = planGroupChatImport(args);
            if (!plan.ok) return plan;
            if (args.dry_run === true) {
                return {
                    ok: true, dryRun: true, fileName: plan.fileName, byteLength: plan.byteLength, lineCount: plan.lineCount,
                    groupKey: plan.groupKey || null, open: plan.open,
                    message: `校验通过（${plan.byteLength} 字节 / ${plan.lineCount} 行）；dry_run 未上传。群端点按服务端时间戳命名，${plan.groupKey ? '导入后会关联到指定群' : '未指定群，仅落盘到 groupChats 目录'}。`,
                };
            }
            const http = hostFetch(host);
            if (typeof http !== 'function' || typeof FormData === 'undefined' || typeof File === 'undefined') {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '当前宿主环境不支持 FormData/File/fetch，无法调用群聊导入接口。' };
            }
            let headers = {};
            try {
                if (typeof host.getRequestHeaders === 'function') headers = host.getRequestHeaders({ omitContentType: true }) || {};
            } catch { headers = {}; }
            let form;
            try {
                form = buildGroupChatImportFormData(plan, { FormDataCtor: FormData, FileCtor: File });
            } catch (err) {
                return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: `构造 multipart 表单失败：${String(err?.message || err)}` };
            }
            let resp;
            try {
                resp = await http('/api/chats/group/import', { method: 'POST', headers, body: form, cache: 'no-cache' });
            } catch (err) {
                return { ok: false, error: 'GROUP_CHAT_IMPORT_HTTP_ERROR', message: String(err?.message || err) };
            }
            if (!resp || resp.status === 0) return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '无法请求 /api/chats/group/import。' };
            if (!resp.ok) {
                const text = await resp.text().catch(() => '');
                return projectGroupChatImportHttpError(resp.status, text);
            }
            const data = await resp.json().catch(() => null);
            const result = projectGroupChatImportResult(data);
            if (!result.ok) return result;

            // 可选：关联到群（复刻前端 importGroupChat：group.chats.push(chatId) + editGroup 整覆盖）。
            let groupId = null;
            let groupName = null;
            let linked = false;
            if (plan.groupKey) {
                const src = await resolveGroupCatalog(host);
                if (!src.groups) {
                    result.warning = '会话已导入，但无法访问群目录（/api/groups/all），未关联到群；文件已落盘 groupChats。';
                } else {
                    const loc = locateGroup(src.groups, plan.groupKey);
                    if (loc.status === 'not_found') {
                        result.warning = `会话已导入，但未找到群「${plan.groupKey}」，未关联；文件已落盘 groupChats，可稍后用 st_group_chat_list 查看或更新群 chats 关联。`;
                    } else if (loc.status === 'ambiguous') {
                        result.warning = `会话已导入，但群名「${plan.groupKey}」重名（${loc.matches} 个），未关联；请改用 group_id。`;
                    } else {
                        const target = loc.group;
                        const merged = mergeGroupChatIntoGroup(target, result.chatId);
                        groupId = String(target.id);
                        groupName = String(target.name ?? '');
                        if (merged.added) {
                            const saved = await groupPost(host, '/api/groups/edit', { ...target, chats: merged.chats });
                            if (saved.ok) {
                                linked = true;
                            } else {
                                result.warning = `会话已导入，但写回群 chats 失败（HTTP ${saved.status}）：${String(saved.message || saved.text || '').slice(0, 200)}；可手动在群聊列表关联。`;
                            }
                        } else {
                            linked = true; // 会话 id 已在群 chats 中
                        }
                    }
                }
            }
            result.linked = linked;
            result.groupId = groupId;
            result.groupName = groupName;

            // 可选：打开。官方 openGroupChat 要求 chatId 已在【前端内存】group.chats，否则静默 return；
            // 插件经 HTTP 直写盘后内存 groups 不刷新，故先 getGroups() 同步，再打开并读盘校验 chat_id。
            if (plan.open) {
                if (!linked || !groupId) {
                    result.warning = `${result.warning ? `${result.warning} ` : ''}open:true 需要先成功关联到群（openGroupChat 要求会话在 group.chats 中），本次未自动打开。`;
                } else {
                    await refreshGroupChatMemory(host);
                    let openFn = typeof host.openGroupChat === 'function' ? host.openGroupChat : null;
                    if (!openFn) {
                        const mod = await loadGroupChatModule(host);
                        openFn = mod && typeof mod.openGroupChat === 'function' ? mod.openGroupChat : null;
                    }
                    let invoked = false;
                    if (openFn) {
                        try {
                            await openFn(groupId, result.chatId);
                            invoked = true;
                        } catch (err) {
                            result.warning = `自动打开失败：${String(err?.message || err)}`;
                        }
                    } else {
                        result.warning = '会话已导入并关联，但宿主未暴露 openGroupChat，未自动打开。';
                    }
                    if (invoked) {
                        // openGroupChat 无返回值；成功时内部 editGroup 把 group.chat_id 写盘，读盘确认。
                        const afterCatalog = await fetchGroupCatalog(host);
                        const afterLoc = afterCatalog ? locateGroup(afterCatalog, groupId) : null;
                        const currentOnDisk = afterLoc && afterLoc.status === 'found'
                            && String(afterLoc.group.chat_id ?? '') === result.chatId;
                        if (currentOnDisk) {
                            result.opened = result.chatId;
                        } else {
                            result.warning = `${result.warning ? `${result.warning} ` : ''}已调用打开，但群当前 chat_id 未切换（前端内存可能未同步或会话未加载）；可在酒馆群聊列表手动打开该会话。`;
                        }
                    }
                }
            }
            return result;
        },
    })));

    // 64) 群聊会话删除（high）：POST /api/chats/group/delete，可选从群 chats 移除引用。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_chat_delete',
        description: '删除一个群聊会话文件（POST /api/chats/group/delete，body {id}，删 groupChats/<id>.jsonl）。传 group_id/group 时同时从该群 chats 数组移除引用并写回 /api/groups/edit；allow_missing:true 时文件不存在（HTTP 400）视为幂等成功。若删除的是群当前打开会话，不自动切换视图（仅警告）。高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '群聊会话 id 或文件名（可带 .jsonl）' },
                group_id: { type: 'string', description: '所属群 id（可选）；传则同时从群 chats 移除' },
                group: { type: 'string', description: '所属群名或 id（group_id 缺省时使用）' },
                allow_missing: { type: 'boolean', description: '文件不存在时是否视为成功（幂等），默认 false' },
            },
            required: ['id'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = planGroupChatDelete(args);
            if (!norm.ok) return norm;

            // 显式传 group 却定位失败 → 报错，避免文件已删但群引用残留（不传 group 则只删文件）。
            let target = null;
            let groupId = null;
            let groupName = null;
            const groupKey = args.group_id ?? args.group ?? '';
            if (groupKey !== '' && groupKey != null) {
                const src = await resolveGroupCatalog(host);
                if (!src.groups) return { ok: false, error: 'ST_GROUP_UNAVAILABLE', message: '无法访问群聊配置数据源，无法移除群引用。' };
                const loc = locateGroup(src.groups, String(groupKey));
                if (loc.status === 'not_found') return { ok: false, error: 'GROUP_NOT_FOUND', message: `未找到群「${groupKey}」；如仅删除文件可不传 group。` };
                if (loc.status === 'ambiguous') return { ok: false, error: 'GROUP_AMBIGUOUS', message: `存在 ${loc.matches} 个同名群，请改用 group_id。` };
                target = loc.group;
                groupId = String(target.id);
                groupName = String(target.name ?? '');
            }

            const http = hostFetch(host);
            if (typeof http !== 'function') return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '当前宿主不支持 fetch，无法调用群聊删除接口。' };
            const headers = { 'Content-Type': 'application/json' };
            if (typeof host.getRequestHeaders === 'function') Object.assign(headers, host.getRequestHeaders() || {});
            let resp;
            try {
                resp = await http('/api/chats/group/delete', {
                    method: 'POST', headers, cache: 'no-cache', body: JSON.stringify({ id: norm.id }),
                });
            } catch (err) {
                return { ok: false, error: 'GROUP_CHAT_DELETE_HTTP_ERROR', message: String(err?.message || err) };
            }
            if (!resp || resp.status === 0) return { ok: false, error: 'ST_HTTP_UNAVAILABLE', message: '无法请求 /api/chats/group/delete。' };

            let deleted = false;
            let missing = false;
            if (resp.ok) {
                deleted = true; // 服务端成功恒为 {ok:true}；失败走 400/500
            } else {
                const text = await resp.text().catch(() => '');
                const projected = projectGroupChatDeleteHttpError(resp.status, text, { allowMissing: norm.allowMissing, id: norm.id });
                if (!projected.ok) return projected;
                missing = true; // allowMissing 幂等
            }

            let removedFromGroup = false;
            let editWarning = null;
            if (target) {
                const removed = removeGroupChatFromGroup(target, norm.id);
                if (removed.removed) {
                    const saved = await groupPost(host, '/api/groups/edit', { ...target, chats: removed.chats });
                    if (saved.ok) {
                        removedFromGroup = true;
                    } else {
                        editWarning = `文件已删除，但写回群 chats 失败（HTTP ${saved.status}）：${String(saved.message || saved.text || '').slice(0, 200)}；可手动从群聊列表移除该会话。`;
                    }
                }
            }

            const warnings = [];
            if (editWarning) warnings.push(editWarning);
            if (target && String(target.chat_id ?? '') === norm.id) {
                warnings.push('该会话是群当前打开的聊天；已删除文件并移除引用，界面可能需手动切换到其他会话（本工具不自动切换视图）。');
            }
            return {
                ok: true, deleted: deleted || missing, missing, id: norm.id, fileName: norm.fileName,
                removedFromGroup, groupId, groupName,
                warning: warnings.length ? warnings.join(' ') : undefined,
            };
        },
    })));

    // ======================================================================
    // v0.27.0 标签系统（Tags）整组管理
    // 官方事实：无独立 /api/tags 端点；标签定义 settings.tags + 绑定 settings.tag_map，
    // getContext() 暴露 live tags/tagMap/uuidv4/saveSettingsDebounced。
    // 写：create/update/delete/prune 直接改 live 数组/对象后 saveSettingsDebounced；
    //     bind/unbind 优先官方 addTagsToEntity/removeTagFromEntity 模块通道（自动重绘 UI），
    //     Node/受限宿主降级为直接改 tagMap。群 key 绑定前需预初始化（官方 getTagKeyForEntity 限制）。
    // ======================================================================

    let tagModuleCache = null;
    const loadTagsModule = async (host) => {
        if (host && host.tagModule) return host.tagModule; // Node 单测注入 mock 模块
        if (tagModuleCache) return tagModuleCache;
        // 真机宿主模块 public/scripts/tags.js：用 new URL 构造候选 + 变量 import（与 v0.23 regex
        // engine / v0.26 group-chats 一致，避免静态 import 白名单测试把宿主路径误判为越界）。
        // 浏览器中绝对 pathname 候选解析为 <origin>/scripts/tags.js；Node 下不存在则逐个 catch 降级。
        const candidates = [];
        try {
            if (typeof import.meta !== 'undefined' && import.meta.url) {
                candidates.push(new URL('/scripts/tags.js', import.meta.url).href);
                candidates.push(new URL('../../../../../tags.js', import.meta.url).href);
            }
        } catch { /* import.meta.url 不可用 */ }
        for (const href of candidates) {
            try {
                tagModuleCache = await import(href);
                return tagModuleCache;
            } catch { /* 尝试下一候选 */ }
        }
        return null;
    };

    const resolveTagState = async (host) => {
        if (Array.isArray(host?.tags) && host.tagMap && typeof host.tagMap === 'object') {
            return { tags: host.tags, tagMap: host.tagMap, source: 'injected' };
        }
        const mod = await loadTagsModule(host);
        if (mod && Array.isArray(mod.tags) && mod.tag_map && typeof mod.tag_map === 'object') {
            return { tags: mod.tags, tagMap: mod.tag_map, source: 'client' };
        }
        return { tags: null, tagMap: null, source: 'none' };
    };

    const tagSave = (host) => {
        try {
            if (typeof host?.saveSettingsDebounced === 'function') {
                host.saveSettingsDebounced();
                return true;
            }
        } catch { /* 持久化钩子异常不阻断内存写 */ }
        return false;
    };

    const tagUuid = (host) => {
        if (typeof host?.uuidv4 === 'function') {
            try { return host.uuidv4(); } catch { /* fallthrough */ }
        }
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            try { return crypto.randomUUID(); } catch { /* fallthrough */ }
        }
        return 'tag-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    };

    const tagGroups = (host) => (Array.isArray(host?.groups) ? host.groups : []);

    // 群实体解析优先实时 /api/groups/all：模型经 st_group_config_create 新建群后，
    // getContext().groups 是页面加载快照、不会自动刷新（与 v0.26 同因），直接查快照会把新群误判 unknown。
    // Node/受限宿主 fetch 不可用时 fetchGroupCatalog 返回 null，降级 host.groups 注入。
    const tagResolveGroups = async (host) => {
        const live = await fetchGroupCatalog(host);
        if (Array.isArray(live) && live.length) return live;
        return tagGroups(host);
    };

    const tagLocator = (args) => {
        const id = args.tag_id ?? args.tagId ?? args.id;
        const name = args.tag_name ?? args.tagName ?? args.tag ?? args.name;
        return {
            id: id === undefined || id === null ? '' : String(id).trim(),
            name: name === undefined || name === null ? '' : String(name).trim(),
        };
    };

    const tagResolveEntity = async (host, entity) => resolveEntityKey(entity, {
        characters: groupCharacters(host),
        groups: await tagResolveGroups(host),
    });

    const tagBindViaModule = async (host, tag, key) => {
        const mod = await loadTagsModule(host);
        if (mod && typeof mod.addTagsToEntity === 'function') {
            try {
                const result = mod.addTagsToEntity(tag, key);
                return { via: 'module', result: !!result };
            } catch (err) {
                return { via: 'module-error', error: String(err?.message || err) };
            }
        }
        return { via: 'direct' };
    };

    const tagUnbindViaModule = async (host, tag, key) => {
        const mod = await loadTagsModule(host);
        if (mod && typeof mod.removeTagFromEntity === 'function') {
            try {
                const result = mod.removeTagFromEntity(tag, key);
                return { via: 'module', result: !!result };
            } catch (err) {
                return { via: 'module-error', error: String(err?.message || err) };
            }
        }
        return { via: 'direct' };
    };

    // 63) 标签读取（low）：无参列定义；tag_id/tag_name 读单条+引用；entity 读实体已绑标签；include_map 附全量绑定。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_read',
        description: '读取 SillyTavern 标签系统（全局 settings.tags 定义 + settings.tag_map 实体绑定，无独立服务端端点）。不带参数列出全部标签（id/名称/颜色/文件夹类型/排序/隐藏/引用数）；带 tag_id 或 tag_name 返回单个标签及其引用实体；带 entity（角色名/avatar/数字 chid，或群 id/群名）返回该实体已绑定的标签；include_map:true 额外返回完整 tag_map 概览。只读，不修改。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                tag_id: { type: 'string', description: '标签 id（uuid）；优先于 tag_name。' },
                tag_name: { type: 'string', description: '标签名（id 缺省时按名称忽略大小写/重音匹配，重名返回 ambiguous）。' },
                entity: { type: 'string', description: '实体引用：角色名/avatar 文件名/数字 chid，或群 id/群名。返回该实体绑定的标签。' },
                include_map: { type: 'boolean', description: '是否附带完整 tag_map 概览（每个实体 key 的标签名），默认 false。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) {
                return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统：getContext().tags/tagMap 与 /scripts/tags.js 均不可用。' };
            }
            const { tags, tagMap } = state;
            const chars = groupCharacters(host);
            const groups = tagGroups(host);

            if (args.entity !== undefined && args.entity !== null && String(args.entity).trim() !== '') {
                const ent = await tagResolveEntity(host, args.entity);
                if (ent.status === 'unknown') {
                    return { ok: false, error: 'TAG_ENTITY_NOT_FOUND', message: `未找到实体「${ent.label}」（支持角色名/avatar/群 id/群名）。` };
                }
                const ids = Array.isArray(tagMap[ent.key]) ? tagMap[ent.key] : [];
                const tagById = new Map(tags.map((t) => [String(t.id), t]));
                const resolved = ids.map((id) => {
                    const t = tagById.get(String(id));
                    return t ? projectTagSummary(t) : { id: String(id), name: '(已删除标签)', color: '', usageCount: 0 };
                });
                return { ok: true, source: state.source, entity: { key: ent.key, kind: ent.kind, label: ent.label }, count: resolved.length, tags: resolved };
            }

            const loc = tagLocator(args);
            if (loc.id || loc.name) {
                const found = findTagIndex(tags, { id: loc.id, name: loc.name });
                if (found.status === 'not_found') return { ok: false, error: 'TAG_NOT_FOUND', message: '未找到指定标签。' };
                if (found.status === 'ambiguous') return { ok: false, error: 'TAG_AMBIGUOUS', message: `存在 ${found.matches} 个同名标签，请改用 tag_id。` };
                return { ok: true, source: state.source, ...projectTagFull(found.tag, { tagMap, characters: chars, groups }) };
            }

            const list = tags
                .map((t) => projectTagSummary(t, { usageCount: countTagUsage(tagMap, t.id).count }))
                .filter(Boolean)
                .sort((a, b) => (a.sortOrder - b.sortOrder) || String(a.name).localeCompare(String(b.name), 'zh'));
            const assignedEntityCount = Object.keys(tagMap).filter((k) => Array.isArray(tagMap[k]) && tagMap[k].length > 0).length;
            const result = { ok: true, source: state.source, count: list.length, assignedEntityCount, tags: list };
            if (args.include_map === true) {
                result.tagMap = projectTagMapOverview(tagMap, { tags, characters: chars, groups });
            }
            return result;
        },
    })));

    // 64) 标签新建（high）。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_create',
        description: '新建一个 SillyTavern 标签（写入全局 settings.tags，saveSettingsDebounced 持久化）。参数：name（必填，1-64 字符，重名拦截）、color/color2（CSS 颜色，可空）、folder_type（NONE 普通/OPEN 打开文件夹/CLOSED 关闭文件夹，默认 NONE）、filter_state（UNDEFINED/SELECTED/EXCLUDED，默认 UNDEFINED）、sort_order（整数，省略时自动 max+1）、is_hidden_on_character_card（是否在角色卡上隐藏，默认 false）。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '标签名（1-64 字符，忽略大小写/重音查重）。' },
                color: { type: 'string', description: '标签背景色（CSS 颜色，如 #4a90e2 / rgba(...)），可空。' },
                color2: { type: 'string', description: '标签前景色，可空。' },
                folder_type: { type: 'string', enum: ['NONE', 'OPEN', 'CLOSED'], description: '文件夹类型，默认 NONE。' },
                filter_state: { type: 'string', enum: ['UNDEFINED', 'SELECTED', 'EXCLUDED'], description: '筛选三态，默认 UNDEFINED。' },
                sort_order: { type: 'number', description: '排序权重（非负整数）；省略自动取最大+1。' },
                is_hidden_on_character_card: { type: 'boolean', description: '是否在角色卡上隐藏该标签，默认 false。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统。' };
            const built = buildTagCreate(args, { existingTags: state.tags, id: tagUuid(host), now: Date.now() });
            if (!built.ok) return built;
            state.tags.push(built.tag);
            tagSave(host);
            return {
                ok: true, created: true,
                tag: projectTagFull(built.tag, { tagMap: state.tagMap, characters: groupCharacters(host), groups: tagGroups(host) }),
            };
        },
    })));

    // 65) 标签更新（high）：仅覆盖显式字段，改名查重，noop 不落盘。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_update',
        description: '更新已有 SillyTavern 标签定义（settings.tags）。用 tag_id（优先）或 tag_name 定位；仅覆盖显式传入字段：name（改名时查重）、color、color2、folder_type（NONE/OPEN/CLOSED）、filter_state（UNDEFINED/SELECTED/EXCLUDED）、sort_order、is_hidden_on_character_card。id/create_date 不可改；无实际变化返回 noop 不写入。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                tag_id: { type: 'string', description: '目标标签 id（优先于 tag_name）。' },
                tag_name: { type: 'string', description: '目标标签名（id 缺省时按名称定位）。' },
                name: { type: 'string', description: '新标签名。' },
                color: { type: 'string', description: '新背景色。' },
                color2: { type: 'string', description: '新前景色。' },
                folder_type: { type: 'string', enum: ['NONE', 'OPEN', 'CLOSED'], description: '文件夹类型。' },
                filter_state: { type: 'string', enum: ['UNDEFINED', 'SELECTED', 'EXCLUDED'], description: '筛选三态。' },
                sort_order: { type: 'number', description: '排序权重。' },
                is_hidden_on_character_card: { type: 'boolean', description: '是否在角色卡隐藏。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统。' };
            const loc = tagLocator(args);
            if (!loc.id && !loc.name) return { ok: false, error: 'TAG_LOCATOR_REQUIRED', message: '请提供 tag_id 或 tag_name 定位目标标签。' };
            const found = findTagIndex(state.tags, { id: loc.id, name: loc.name });
            if (found.status === 'not_found') return { ok: false, error: 'TAG_NOT_FOUND', message: '未找到目标标签。' };
            if (found.status === 'ambiguous') return { ok: false, error: 'TAG_AMBIGUOUS', message: `存在 ${found.matches} 个同名标签，请改用 tag_id。` };

            const patch = {};
            for (const f of ['name', 'color', 'color2', 'folder_type', 'filter_state', 'sort_order', 'is_hidden_on_character_card']) {
                if (Object.prototype.hasOwnProperty.call(args, f)) patch[f] = args[f];
            }
            if (Object.keys(patch).length === 0) {
                return { ok: false, error: 'TAG_UPDATE_NOOP', message: '未提供任何要更新的字段。' };
            }
            const merged = mergeTagUpdate(found.tag, patch, { existingTags: state.tags });
            if (!merged.ok) return merged;
            if (merged.noop) return { ok: false, error: 'TAG_UPDATE_NOOP', message: '提供的字段与现值一致，无实际变更，未写入。' };

            state.tags[found.index] = merged.tag;
            tagSave(host);
            return {
                ok: true, updated: true, changes: merged.changes,
                tag: projectTagFull(merged.tag, { tagMap: state.tagMap, characters: groupCharacters(host), groups: tagGroups(host) }),
            };
        },
    })));

    // 66) 标签删除（high）：遍历 tag_map 移除引用，可选合并到另一标签，再删定义。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_delete',
        description: '删除一个 SillyTavern 标签（settings.tags），并从所有实体的 tag_map 绑定中移除该标签 id（复刻官方删除语义）。可选 merge_into（目标标签 id 或名称）：移除后把引用合并追加到目标标签（去重）。操作不可逆，高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                tag_id: { type: 'string', description: '目标标签 id（优先于 tag_name）。' },
                tag_name: { type: 'string', description: '目标标签名。' },
                merge_into: { type: 'string', description: '可选合并目标标签 id 或名称；提供后被删标签的引用会替换为该标签。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统。' };
            const loc = tagLocator(args);
            if (!loc.id && !loc.name) return { ok: false, error: 'TAG_LOCATOR_REQUIRED', message: '请提供 tag_id 或 tag_name 定位目标标签。' };

            const plan = planTagDelete(state.tags, state.tagMap, { id: loc.id, name: loc.name, mergeInto: args.merge_into });
            if (!plan.ok) return plan;

            for (const a of plan.affected) state.tagMap[a.key] = a.after;
            const idx = state.tags.findIndex((t) => String(t.id) === plan.target.id);
            if (idx >= 0) state.tags.splice(idx, 1);
            tagSave(host);

            return {
                ok: true, deleted: true, target: plan.target, mergeTarget: plan.mergeTarget,
                affectedKeys: plan.affectedKeys, removedRefCount: plan.removedRefCount,
                warning: plan.affectedKeys > 0
                    ? `已从 ${plan.affectedKeys} 个实体移除该标签引用${plan.mergeTarget ? `，并合并到「${plan.mergeTarget.name}」` : ''}，操作不可逆。`
                    : '该标签未被任何实体引用，仅删除标签定义。',
            };
        },
    })));

    // 67) 标签绑定（high）：角色/群 -> 标签；优先官方模块通道，群 key 预初始化；可自动建标签。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_bind',
        description: '把一个 SillyTavern 标签绑定到实体（角色或群）。entity 支持角色名/avatar 文件名/数字 chid，或群 id/群名；tag 用 tag_id 或 tag_name 定位。标签不存在时默认报错，create_if_missing:true 可先自动创建再绑定。优先走官方 addTagsToEntity 通道（自动刷新标签 UI），受限环境降级直接写 tag_map。重复绑定返回 noop。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                entity: { type: 'string', description: '实体引用：角色名/avatar/数字 chid，或群 id/群名。' },
                tag_id: { type: 'string', description: '标签 id（优先于 tag_name）。' },
                tag_name: { type: 'string', description: '标签名（id 缺省时按名称定位；create_if_missing 时作为新标签名）。' },
                create_if_missing: { type: 'boolean', description: '标签不存在时是否自动创建，默认 false。' },
            },
            required: ['entity'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统。' };
            if (args.entity === undefined || args.entity === null || String(args.entity).trim() === '') {
                return { ok: false, error: 'TAG_ENTITY_REQUIRED', message: '请提供 entity（角色/群引用）。' };
            }
            const ent = await tagResolveEntity(host, args.entity);
            if (ent.status === 'unknown') {
                return { ok: false, error: 'TAG_ENTITY_NOT_FOUND', message: `未找到实体「${ent.label}」。` };
            }

            const loc = tagLocator(args);
            let tagObj = loc.id
                ? state.tags.find((t) => String(t.id) === loc.id)
                : state.tags.find((t) => tagNameKey(t.name) === tagNameKey(loc.name));

            if (!tagObj) {
                if (args.create_if_missing === true && (loc.name || loc.id)) {
                    const newName = loc.name || loc.id;
                    const built = buildTagCreate({ name: newName }, { existingTags: state.tags, id: tagUuid(host), now: Date.now() });
                    if (!built.ok) return built;
                    state.tags.push(built.tag);
                    tagSave(host);
                    tagObj = built.tag;
                } else {
                    return { ok: false, error: 'TAG_NOT_FOUND', message: `标签「${loc.id || loc.name || ''}」不存在；可传 create_if_missing:true 自动创建。` };
                }
            }

            // 官方 getTagKeyForEntity 对未初始化的群 key 返回 undefined，绑定前确保数组存在。
            if (ent.kind === 'group' && !Array.isArray(state.tagMap[ent.key])) state.tagMap[ent.key] = [];

            const via = await tagBindViaModule(host, tagObj, ent.key);
            const entityInfo = { key: ent.key, kind: ent.kind, label: ent.label };
            const tagInfo = { id: tagObj.id, name: tagObj.name };

            if (via.via === 'module') {
                const tagIds = Array.isArray(state.tagMap[ent.key]) ? state.tagMap[ent.key].slice() : [];
                return { ok: true, bound: true, via: 'module', alreadyAssigned: via.result === false, entity: entityInfo, tag: tagInfo, tagIds };
            }

            const plan = planTagBind(state.tagMap, { entityKey: ent.key, tagId: tagObj.id, existingTags: state.tags, createIfMissing: false });
            if (!plan.ok) return plan;
            if (plan.noop) {
                return { ok: true, bound: true, via: 'direct', noop: true, entity: entityInfo, tag: tagInfo, tagIds: plan.after };
            }
            state.tagMap[ent.key] = plan.after;
            tagSave(host);
            return { ok: true, bound: true, via: 'direct', added: plan.added, initialized: plan.initialized, entity: entityInfo, tag: tagInfo, tagIds: plan.after };
        },
    })));

    // 68) 标签解绑（high）：优先官方 removeTagFromEntity，降级直接移除。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_unbind',
        description: '从实体（角色或群）解绑一个 SillyTavern 标签。entity 支持角色名/avatar/数字 chid 或群 id/群名；tag 用 tag_id 或 tag_name 定位（tag_id 显式时即使标签定义已删除也可按 id 移除残留绑定）。优先走官方 removeTagFromEntity 通道，受限环境降级直接写 tag_map；未绑定返回 noop。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                entity: { type: 'string', description: '实体引用：角色名/avatar/数字 chid，或群 id/群名。' },
                tag_id: { type: 'string', description: '标签 id（优先于 tag_name；定义缺失时仍可按 id 清理）。' },
                tag_name: { type: 'string', description: '标签名。' },
            },
            required: ['entity'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统。' };
            if (args.entity === undefined || args.entity === null || String(args.entity).trim() === '') {
                return { ok: false, error: 'TAG_ENTITY_REQUIRED', message: '请提供 entity（角色/群引用）。' };
            }
            const ent = await tagResolveEntity(host, args.entity);
            if (ent.status === 'unknown') {
                return { ok: false, error: 'TAG_ENTITY_NOT_FOUND', message: `未找到实体「${ent.label}」。` };
            }

            const loc = tagLocator(args);
            let tagObj = null;
            if (loc.id) {
                tagObj = state.tags.find((t) => String(t.id) === loc.id) || { id: loc.id, name: loc.id };
            } else if (loc.name) {
                const found = findTagIndex(state.tags, { name: loc.name });
                if (found.status === 'not_found') return { ok: false, error: 'TAG_NOT_FOUND', message: `标签「${loc.name}」不存在。` };
                if (found.status === 'ambiguous') return { ok: false, error: 'TAG_AMBIGUOUS', message: '存在多个同名标签，请改用 tag_id。' };
                tagObj = found.tag;
            } else {
                return { ok: false, error: 'TAG_LOCATOR_REQUIRED', message: '请提供 tag_id 或 tag_name。' };
            }

            const entityInfo = { key: ent.key, kind: ent.kind, label: ent.label };
            const tagInfo = { id: tagObj.id, name: tagObj.name };
            const via = await tagUnbindViaModule(host, tagObj, ent.key);

            if (via.via === 'module') {
                const tagIds = Array.isArray(state.tagMap[ent.key]) ? state.tagMap[ent.key].slice() : [];
                return { ok: true, unbound: true, via: 'module', removed: via.result, entity: entityInfo, tag: tagInfo, tagIds };
            }

            const plan = planTagUnbind(state.tagMap, { entityKey: ent.key, tagId: tagObj.id, existingTags: state.tags });
            if (!plan.ok) return plan;
            if (plan.noop) {
                return { ok: true, unbound: true, via: 'direct', noop: true, removed: false, entity: entityInfo, tag: tagInfo, tagIds: plan.after };
            }
            state.tagMap[ent.key] = plan.after;
            tagSave(host);
            return { ok: true, unbound: true, via: 'direct', removed: true, entity: entityInfo, tag: tagInfo, tagIds: plan.after };
        },
    })));

    // 69) 标签清理 prune（high）：dry_run 默认 true 仅预览；false 才删未引用标签与孤立 tag_map 键。
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_tag_prune',
        description: '清理 SillyTavern 标签系统：删除没有任何实体引用的标签定义，以及 tag_map 中指向已删除角色/群的孤立实体键（复刻官方 Prune 语义）。默认 dry_run:true 只返回将清理项不写入；显式 dry_run:false 才真正删除并保存。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                dry_run: { type: 'boolean', description: 'true（默认）仅预览不写入；false 执行清理。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolveTagState(host);
            if (!state.tags) return { ok: false, error: 'ST_TAG_UNAVAILABLE', message: '无法访问标签系统。' };
            const plan = planTagPrune(state.tags, state.tagMap, { characters: groupCharacters(host), groups: tagGroups(host) });
            if (!plan.ok) return plan;

            if (args.dry_run !== false) {
                return {
                    ok: true, dryRun: true,
                    wouldRemoveTags: plan.unusedTags, wouldRemoveMapKeys: plan.orphanKeys,
                    unusedCount: plan.unusedCount, orphanCount: plan.orphanCount,
                    totalTagCount: plan.totalTagCount, totalMapKeyCount: plan.totalMapKeyCount,
                    note: '预览模式未写入；确认执行请传 dry_run:false（仍需审批）。',
                };
            }

            for (const t of plan.unusedTags) {
                const i = state.tags.findIndex((x) => String(x.id) === t.id);
                if (i >= 0) state.tags.splice(i, 1);
            }
            for (const k of plan.orphanKeys) delete state.tagMap[k];
            tagSave(host);
            return {
                ok: true, pruned: true,
                removedTags: plan.unusedTags, removedMapKeys: plan.orphanKeys,
                removedTagCount: plan.unusedCount, removedMapKeyCount: plan.orphanCount,
            };
        },
    })));

    // ============ v0.31.0 用户设定 Persona 管理（3 low + 6 high） ============
    const personaPowerUser = (host) => host?.powerUserSettings || host?.power_user || null;
    const personaChatMetadata = (host) => host?.chatMetadata || host?.chat_metadata || null;
    const personaSave = (host) => { try { host?.saveSettingsDebounced?.(); return true; } catch { return false; } };
    const personaSaveMetadata = (host) => { try { host?.saveMetadataDebounced?.(); return true; } catch { return false; } };

    let personasModuleCache = null;
    const loadPersonasModule = async (host) => {
        if (host && host.personasModule) return host.personasModule;
        if (personasModuleCache) return personasModuleCache;
        const candidates = [];
        try {
            if (typeof import.meta !== 'undefined' && import.meta.url) {
                candidates.push(new URL('/scripts/personas.js', import.meta.url).href);
                candidates.push(new URL('../../../../../personas.js', import.meta.url).href);
            }
        } catch { /* import.meta.url 不可用 */ }
        for (const href of candidates) {
            try { personasModuleCache = await import(href); return personasModuleCache; } catch { /* 下一候选 */ }
        }
        return null;
    };

    const fetchPersonaAvatars = async (host) => {
        if (typeof host?.fetchPersonaAvatars === 'function') {
            try { const r = await host.fetchPersonaAvatars(); return Array.isArray(r) ? r : null; } catch { return null; }
        }
        if (typeof host?.getRequestHeaders !== 'function' || typeof fetch !== 'function') return null;
        try {
            const resp = await fetch('/api/avatars/get', { method: 'POST', headers: host.getRequestHeaders({ omitContentType: true }) });
            if (!resp.ok) return null;
            const data = await resp.json();
            return Array.isArray(data) ? data : null;
        } catch { return null; }
    };

    const personaCurrentId = (host, pu, cm) => cm?.persona || host?.userAvatar || host?.user_avatar || pu?.default_persona || null;

    const resolvePersonaState = async (host) => {
        const powerUser = personaPowerUser(host);
        const chatMetadata = personaChatMetadata(host);
        const avatars = await fetchPersonaAvatars(host);
        return {
            powerUser,
            chatMetadata,
            avatars,
            characters: Array.isArray(host?.characters) ? host.characters : [],
            groups: Array.isArray(host?.groups) ? host.groups : [],
            currentCharacterAvatar: host?.characters?.[Number(host.this_chid)]?.avatar || null,
            currentGroupId: host?.selected_group || null,
            currentId: personaCurrentId(host, powerUser, chatMetadata),
        };
    };

    const personaLocate = (pu, args) => {
        const loc = findPersona(pu, { id: args.id ?? args.persona_id, name: args.name ?? args.persona_name });
        if (loc.status === 'not_found') return { error: { ok: false, error: 'PERSONA_NOT_FOUND', message: `未找到人设「${args.id || args.name || ''}」。` } };
        if (loc.status === 'ambiguous') return { error: { ok: false, error: 'PERSONA_AMBIGUOUS', message: `存在 ${loc.matches.length} 个同名人设，请改用 id。`, matches: loc.matches } };
        if (loc.status === 'invalid') return { error: { ok: false, error: loc.error, message: loc.message } };
        if (loc.status === 'missing_locator') return { error: { ok: false, error: 'PERSONA_LOCATOR_REQUIRED', message: '请提供 id 或 name 定位目标人设。' } };
        return { id: loc.id };
    };

    // v0.33 头像二进制归一：dataURL / http(s) URL / 纯 base64 -> Blob（Node 22 与浏览器均支持）。
    const personaAvatarBlob = async (input) => {
        const parsed = parsePersonaAvatarInput(input);
        if (!parsed.ok) return parsed;
        try {
            if (parsed.kind === 'dataurl') {
                const resp = await fetch(parsed.dataUrl);
                if (!resp.ok) return { ok: false, error: 'PERSONA_AVATAR_FETCH_FAILED', message: `读取 dataURL 头像失败 HTTP ${resp.status}` };
                return { ok: true, blob: await resp.blob(), mime: parsed.mime };
            }
            if (parsed.kind === 'url') {
                const resp = await fetch(parsed.url);
                if (!resp.ok) return { ok: false, error: 'PERSONA_AVATAR_FETCH_FAILED', message: `下载头像失败 HTTP ${resp.status}` };
                return { ok: true, blob: await resp.blob(), mime: resp.headers.get('content-type') || parsed.mime };
            }
            const bin = atob(parsed.base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            return { ok: true, blob: new Blob([bytes], { type: parsed.mime }), mime: parsed.mime };
        } catch (e) {
            return { ok: false, error: 'PERSONA_AVATAR_BLOB_FAILED', message: String(e?.message || e) };
        }
    };

    // v0.33 multipart 上传头像到 /api/avatars/upload，overwrite_name=avatarId（复刻官方 uploadUserAvatar/uploadPersonaAvatar）。
    const personaUploadAvatar = async (host, avatarId, input) => {
        if (typeof fetch !== 'function' || typeof host?.getRequestHeaders !== 'function') {
            return { ok: false, error: 'ST_PERSONA_HTTP_UNAVAILABLE', message: '宿主无 fetch/请求头，无法上传头像。' };
        }
        const blobResult = await personaAvatarBlob(input);
        if (!blobResult.ok) return blobResult;
        const form = new FormData();
        form.append('avatar', blobResult.blob, 'avatar.png');
        form.append('overwrite_name', avatarId);
        const headers = { ...(host.getRequestHeaders({ omitContentType: true }) || {}) };
        delete headers['Content-Type'];
        delete headers['content-type'];
        let status = 0;
        let raw = '';
        let data = null;
        try {
            const resp = await fetch('/api/avatars/upload', { method: 'POST', headers, body: form });
            status = resp.status;
            raw = await resp.text();
            if (resp.ok) { try { data = JSON.parse(raw); } catch { data = null; } }
        } catch (e) {
            return { ok: false, error: 'PERSONA_AVATAR_UPLOAD_NETWORK_ERROR', message: String(e?.message || e) };
        }
        if (!status || status >= 400) {
            return { ok: false, error: 'PERSONA_AVATAR_UPLOAD_FAILED', message: `头像上传失败 HTTP ${status}`, status, raw: String(raw || '').slice(0, 300) };
        }
        return { ok: true, status, path: data?.path || avatarId, data };
    };

    // 70) 人设列表（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_list',
        description: '列出 SillyTavern 用户设定（Persona）：合并 /api/avatars/get 头像文件与 power_user.personas 元数据，返回 id/名称/标题/描述预览/插入位置/默认/当前/聊天锁/绑定数。只读。include_connections:true 时附带角色/群绑定明细。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                include_connections: { type: 'boolean', description: '是否附带 connections 明细，默认 false。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user，无法访问人设系统。' };
            const result = projectPersonaList(state.avatars, state.powerUser, {
                currentId: state.currentId,
                chatPersona: state.chatMetadata?.persona,
                source: state.avatars ? 'avatars+power_user' : 'power_user',
            });
            if (args.include_connections !== true) {
                result.personas = result.personas.map(({ connections, ...rest }) => rest);
            }
            result.currentId = state.currentId;
            result.defaultPersona = state.powerUser.default_persona || null;
            return result;
        },
    })));

    // 71) 人设详情（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_read',
        description: '读取单个用户设定（Persona）完整元数据：描述/标题/插入位置/深度/角色/绑定世界书/角色与群绑定明细（附名称）/是否默认/当前/聊天锁。用 id 或 name 定位。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（如 笑笑.png），优先于 name。' },
                name: { type: 'string', description: '人设显示名（id 缺省时按名称匹配，重名返回 ambiguous）。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            const read = projectPersonaRead(loc.id, state.powerUser, { currentId: state.currentId, chatPersona: state.chatMetadata?.persona });
            if (!read.ok) return read;
            read.persona.connections = (read.persona.connections || []).map((c) => {
                let label = '';
                if (c.type === 'character') label = state.characters.find((x) => String(x.avatar) === String(c.id))?.name || '';
                else if (c.type === 'group') label = state.groups.find((x) => String(x.id) === String(c.id))?.name || '';
                return { ...c, label };
            });
            read.persona.locks = projectPersonaLockStates(state.powerUser, loc.id, {
                chatPersona: state.chatMetadata?.persona,
                currentCharacterAvatar: state.currentCharacterAvatar,
                currentGroupId: state.currentGroupId,
            });
            return read;
        },
    })));

    // 72) 当前激活人设（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_current',
        description: '读取当前激活的用户设定（Persona）：优先聊天锁 chat_metadata.persona，其次宿主 userAvatar，再次皇冠默认人设；返回完整摘要与注入快照。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const id = state.currentId;
            if (!id) return { ok: true, currentId: null, defaultPersona: state.powerUser.default_persona || null, message: '当前没有激活的人设（可能使用默认 {{user}} 头像）。' };
            const read = projectPersonaRead(id, state.powerUser, { currentId: id, chatPersona: state.chatMetadata?.persona });
            if (!read.ok) return { ok: true, currentId: id, persona: null, warning: read.message, defaultPersona: state.powerUser.default_persona || null };
            return { ok: true, currentId: id, persona: read.persona, defaultPersona: state.powerUser.default_persona || null };
        },
    })));

    // 73) 更新人设元数据（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_update',
        description: '更新指定人设的元数据（power_user.personas 名称 + persona_descriptions 描述/标题/插入位置/深度/角色/绑定世界书）。用 id 或 name 定位；仅覆盖显式传入字段；无变化返回 noop。若更新的是当前激活人设，同步 power_user.persona_description* 注入快照。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名（定位用；若要改名请同时传 new_name）。' },
                new_name: { type: 'string', description: '新的显示名（写入 power_user.personas[id]）。' },
                description: { type: 'string', description: '人设描述（用户设定描述）。' },
                title: { type: 'string', description: '人设标题（仅展示）。' },
                position: { type: 'integer', enum: [0, 1, 2, 3, 4, 9], description: '插入位置：0 提示词管理器/1 角色后(弃用)/2 顶部作者注/3 底部作者注/4 指定深度/9 不插入。' },
                depth: { type: 'integer', description: 'AT_DEPTH 时的深度（0-999）。' },
                role: { type: 'integer', description: '描述角色（0-3）。' },
                lorebook: { type: 'string', description: '绑定的世界书名（空串解除）。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const norm = normalizePersonaUpdateArgs(args);
            if (!norm.ok) return norm;
            const loc = personaLocate(state.powerUser, norm.locator);
            if (loc.error) return loc.error;
            const plan = buildPersonaUpdatePlan(state.powerUser, loc.id, norm.patch);
            if (!plan.ok) return plan;
            if (plan.noop) return { ok: false, error: 'PERSONA_UPDATE_NOOP', message: '提供的字段与现值一致，无实际变更。' };
            if (plan.nextName) state.powerUser.personas[loc.id] = plan.nextName;
            const d = state.powerUser.persona_descriptions[loc.id] || {};
            Object.assign(d, plan.nextDesc);
            state.powerUser.persona_descriptions[loc.id] = d;
            if (state.currentId === loc.id) Object.assign(state.powerUser, buildPersonaSnapshot(d));
            personaSave(host);
            const read = projectPersonaRead(loc.id, state.powerUser, { currentId: state.currentId, chatPersona: state.chatMetadata?.persona });
            return { ok: true, updated: true, changes: plan.changes, persona: read.ok ? read.persona : null, saved: true };
        },
    })));

    // 74) 切换当前人设（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_select',
        description: '切换当前激活人设（等价在用户设定管理中点选）。优先调用官方 /scripts/personas.js 的 setUserAvatar 通道（同步用户名/注入快照/UI）；受限环境降级为写 power_user 注入快照并提示刷新。高危，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            const d = state.powerUser.persona_descriptions[loc.id] || {};
            let via = 'direct';
            let moduleError = null;
            const mod = await loadPersonasModule(host);
            if (mod && typeof mod.setUserAvatar === 'function') {
                try { await mod.setUserAvatar(loc.id, { toastPersonaNameChange: false }); via = 'module'; }
                catch (e) { moduleError = String(e?.message || e); via = 'module-error'; }
            }
            Object.assign(state.powerUser, buildPersonaSnapshot(d));
            personaSave(host);
            const read = projectPersonaRead(loc.id, state.powerUser, { currentId: loc.id, chatPersona: state.chatMetadata?.persona });
            return {
                ok: true, selected: true, via, moduleError, id: loc.id,
                name: state.powerUser.personas[loc.id] || loc.id,
                persona: read.ok ? read.persona : null,
                note: via === 'module' ? '已通过官方人设模块切换。' : '已更新人设注入快照；若面板当前人设未切换，请在「用户设定管理」点选或刷新页面。',
            };
        },
    })));

    // 75) 设置/取消皇冠默认人设（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_set_default',
        description: '设置或取消皇冠默认人设（power_user.default_persona）。传 id/name 设为默认；clear:true 取消默认。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名。' },
                clear: { type: 'boolean', description: 'true 时取消默认人设，默认 false。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            if (args.clear === true) {
                if (state.powerUser.default_persona) {
                    const previous = state.powerUser.default_persona;
                    state.powerUser.default_persona = null;
                    personaSave(host);
                    return { ok: true, cleared: true, previous };
                }
                return { ok: true, noop: true, message: '当前没有默认人设。' };
            }
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            state.powerUser.default_persona = loc.id;
            personaSave(host);
            return { ok: true, defaultSet: true, id: loc.id, name: state.powerUser.personas[loc.id] || loc.id };
        },
    })));

    // 76) 绑定人设到 默认/聊天/角色/群（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_bind',
        description: '把人设绑定到 default（皇冠默认）/chat（当前聊天锁）/character（角色）/group（群）。character/group 写入 persona_descriptions.connections，entity_id 缺省用当前角色/群；未开启「允许每个角色与多个人设绑定」时自动从其他人设移除同一实体绑定（复刻官方互斥）。chat 写 chat_metadata.persona 并保存元数据。高危，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名。' },
                bind_type: { type: 'string', enum: ['default', 'chat', 'character', 'group'], description: '绑定类型。' },
                entity_id: { type: 'string', description: 'character 头像文件名或 group id；缺省用当前打开的角色/群。' },
            },
            required: ['bind_type'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            let entityId = String(args.entity_id ?? '').trim();
            if ((args.bind_type === 'character' || args.bind_type === 'group') && !entityId) {
                entityId = args.bind_type === 'character' ? state.currentCharacterAvatar : state.currentGroupId;
            }
            const plan = planPersonaBind(state.powerUser, loc.id, { bind_type: args.bind_type, entity_id: entityId });
            if (!plan.ok) return plan;
            if (plan.kind === 'default') {
                state.powerUser.default_persona = loc.id;
                personaSave(host);
                return { ok: true, bound: true, kind: 'default', id: loc.id };
            }
            if (plan.kind === 'chat') {
                if (!state.chatMetadata) return { ok: false, error: 'ST_CHAT_METADATA_UNAVAILABLE', message: '无法访问 chat_metadata，不能写聊天锁。' };
                state.chatMetadata.persona = loc.id;
                personaSaveMetadata(host);
                personaSave(host);
                return { ok: true, bound: true, kind: 'chat', id: loc.id };
            }
            const d = state.powerUser.persona_descriptions[loc.id] || {};
            d.connections = plan.connections;
            state.powerUser.persona_descriptions[loc.id] = d;
            personaSave(host);
            return { ok: true, bound: true, kind: 'connection', noop: plan.noop, added: plan.added, removedFromOthers: plan.removedFromOthers, connections: plan.connections };
        },
    })));

    // 77) 解除人设绑定（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_unbind',
        description: '解除人设绑定：default 清皇冠、chat 清聊天锁、character/group 从 connections 移除指定实体（entity_id 缺省当前）。未绑定返回 noop。高危，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名。' },
                bind_type: { type: 'string', enum: ['default', 'chat', 'character', 'group'], description: '解绑类型。' },
                entity_id: { type: 'string', description: 'character 头像文件名或 group id；缺省用当前角色/群。' },
            },
            required: ['bind_type'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            let entityId = String(args.entity_id ?? '').trim();
            if ((args.bind_type === 'character' || args.bind_type === 'group') && !entityId) {
                entityId = args.bind_type === 'character' ? state.currentCharacterAvatar : state.currentGroupId;
            }
            const plan = planPersonaUnbind(state.powerUser, loc.id, {
                bind_type: args.bind_type,
                entity_id: entityId,
                chat_persona: state.chatMetadata?.persona,
            });
            if (!plan.ok) return plan;
            if (plan.kind === 'default') {
                if (plan.clearDefault) { state.powerUser.default_persona = null; personaSave(host); }
                return { ok: true, unbound: true, kind: 'default', noop: plan.noop };
            }
            if (plan.kind === 'chat') {
                if (plan.clearChat && state.chatMetadata) { delete state.chatMetadata.persona; personaSaveMetadata(host); }
                return { ok: true, unbound: true, kind: 'chat', noop: plan.noop };
            }
            const d = state.powerUser.persona_descriptions[loc.id] || {};
            d.connections = plan.connections;
            state.powerUser.persona_descriptions[loc.id] = d;
            personaSave(host);
            return { ok: true, unbound: true, kind: 'connection', noop: plan.noop, removed: plan.removed, connections: plan.connections };
        },
    })));

    // 78) 删除人设（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_delete',
        description: '删除人设：先 POST /api/avatars/delete 删除头像文件，再清 power_user.personas/persona_descriptions；若为默认人设清 default_persona，若为当前聊天锁清 chat_metadata.persona。不可逆，高危，需审批。Node/受限宿主无 fetch 时仅清本地元数据。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            const plan = planPersonaDelete(state.powerUser, loc.id, { chatPersona: state.chatMetadata?.persona });
            if (!plan.ok) return plan;
            let avatarMissing = false;
            if (typeof fetch === 'function' && typeof host?.getRequestHeaders === 'function') {
                let httpDeleted = false;
                let httpError = null;
                try {
                    const resp = await fetch('/api/avatars/delete', {
                        method: 'POST',
                        headers: host.getRequestHeaders(),
                        body: JSON.stringify({ avatar: loc.id }),
                    });
                    if (resp.ok) {
                        httpDeleted = true;
                    } else if (resp.status === 404) {
                        // 头像文件本就不存在：删除目标已达成，幂等继续清理本地元数据。
                        httpDeleted = true;
                        avatarMissing = true;
                    } else {
                        httpError = `HTTP ${resp.status}`;
                    }
                } catch (e) { httpError = String(e?.message || e); }
                if (!httpDeleted) {
                    return { ok: false, error: 'PERSONA_AVATAR_DELETE_FAILED', message: `头像文件删除失败（${httpError}），已保留本地元数据。`, id: loc.id };
                }
            }
            delete state.powerUser.personas[loc.id];
            delete state.powerUser.persona_descriptions[loc.id];
            if (plan.clearDefault) state.powerUser.default_persona = null;
            if (plan.clearChatLock && state.chatMetadata) { delete state.chatMetadata.persona; personaSaveMetadata(host); }
            personaSave(host);
            return { ok: true, deleted: true, id: loc.id, name: plan.name, clearedDefault: plan.clearDefault, clearedChatLock: plan.clearChatLock, avatarMissing };
        },
    })));

    // ============ v0.32.0 扩展程序管理（3 low + 4 high） ============
    const extSettings = (host) => host?.extensionSettings || host?.extension_settings || null;
    const extSave = (host) => { try { host?.saveSettingsDebounced?.(); return true; } catch { return false; } };

    let extensionsModuleCache = null;
    const loadExtensionsModule = async (host) => {
        if (host && host.extensionsModule) return host.extensionsModule;
        if (extensionsModuleCache) return extensionsModuleCache;
        const candidates = [];
        try {
            if (typeof import.meta !== 'undefined' && import.meta.url) {
                candidates.push(new URL('/scripts/extensions.js', import.meta.url).href);
                candidates.push(new URL('../../../../../extensions.js', import.meta.url).href);
            }
        } catch { /* import.meta.url 不可用 */ }
        for (const href of candidates) {
            try { extensionsModuleCache = await import(href); return extensionsModuleCache; } catch { /* 下一候选 */ }
        }
        return null;
    };

    const fetchExtensionsDiscover = async (host) => {
        if (typeof host?.fetchExtensionsDiscover === 'function') {
            try { const r = await host.fetchExtensionsDiscover(); return Array.isArray(r) ? r : null; } catch { return null; }
        }
        if (typeof host?.getRequestHeaders !== 'function' || typeof fetch !== 'function') return null;
        try {
            const resp = await fetch('/api/extensions/discover', { method: 'GET', headers: host.getRequestHeaders() });
            if (!resp.ok) return null;
            const data = await resp.json();
            return Array.isArray(data) ? data : null;
        } catch { return null; }
    };

    // 目录优先级：官方 /scripts/extensions.js 模块（extensionNames + manifest）> GET /api/extensions/discover。
    const resolveExtensionCatalog = async (host) => {
        const disabled = extSettings(host)?.disabledExtensions || [];
        const mod = await loadExtensionsModule(host);
        if (mod && Array.isArray(mod.extensionNames) && mod.extensionNames.length) {
            const manifests = {};
            for (const name of mod.extensionNames) {
                try {
                    const m = typeof mod.getExtensionManifest === 'function' ? mod.getExtensionManifest(name) : null;
                    if (m) manifests[name] = m;
                } catch { /* 单个 manifest 失败不影响列表 */ }
            }
            return { source: 'module', names: mod.extensionNames.slice(), manifests, disabled, mod, discover: null };
        }
        const discover = await fetchExtensionsDiscover(host);
        if (discover) {
            return { source: 'discover', names: discover.map((e) => e.name), manifests: {}, disabled, mod: null, discover };
        }
        return { source: 'none', names: [], manifests: {}, disabled, mod: null, discover: null };
    };

    const extLocate = (catalog, args) => {
        const q = args.id || args.name || args.extension_name;
        const loc = findExtension(catalog.names, q);
        if (loc.status === 'missing_locator') return { error: { ok: false, error: 'EXTENSION_LOCATOR_REQUIRED', message: '请提供 id 或 name 定位扩展（可省略 third-party/ 前缀）。' } };
        if (loc.status === 'not_found') return { error: { ok: false, error: 'EXTENSION_NOT_FOUND', message: `未找到扩展「${q}」。` } };
        if (loc.status === 'ambiguous') return { error: { ok: false, error: 'EXTENSION_AMBIGUOUS', message: `存在 ${loc.matches.length} 个匹配扩展，请使用完整名称。`, matches: loc.matches } };
        return { name: loc.name };
    };

    const extEntryType = (catalog, name) => {
        if (catalog.source === 'discover' && Array.isArray(catalog.discover)) {
            const e = catalog.discover.find((x) => x && x.name === name);
            if (e && typeof e.type === 'string') return e.type;
        }
        return resolveExtensionType(name);
    };

    const fetchExtensionManifest = async (host, name, catalog) => {
        if (catalog?.mod && typeof catalog.mod.getExtensionManifest === 'function') {
            try { const m = catalog.mod.getExtensionManifest(name); if (m) return m; } catch { /* 降级 HTTP */ }
        }
        if (typeof fetch !== 'function') return null;
        try {
            const resp = await fetch(`/scripts/extensions/${name}/manifest.json`);
            if (!resp.ok) return null;
            return await resp.json();
        } catch { return null; }
    };

    // 79) 扩展列表（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_list',
        description: '列出 SillyTavern 已安装扩展（内置 system 与第三方 local/global）：名称/类型/启用状态/显示名/版本/作者/描述。只读。include_manifest:true 附带完整 manifest；include_settings:true 附带该扩展设置子对象（apiKey/token 等敏感键脱敏）。可按 type=system/local/global 过滤。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                include_manifest: { type: 'boolean', description: '是否附带完整 manifest 字段（默认 false，仅摘要）。' },
                include_settings: { type: 'boolean', description: '是否附带扩展设置子对象（敏感键脱敏，默认 false）。' },
                type: { type: 'string', enum: ['system', 'local', 'global'], description: '仅返回指定安装类型。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const catalog = await resolveExtensionCatalog(host);
            if (catalog.source === 'none') return { ok: false, error: 'ST_EXTENSION_UNAVAILABLE', message: '无法访问扩展目录（官方 /scripts/extensions.js 模块与 /api/extensions/discover 均不可用）。' };
            const entries = catalog.source === 'module'
                ? catalog.names.map((n) => ({ name: n, type: resolveExtensionType(n) }))
                : catalog.discover;
            const projected = projectExtensionList(entries, { disabledExtensions: catalog.disabled, manifests: catalog.manifests });
            if (args.type) projected.extensions = projected.extensions.filter((e) => e.type === args.type);
            if (args.include_manifest === true || args.include_settings === true) {
                const es = extSettings(host);
                const detailed = [];
                for (const e of projected.extensions) {
                    let manifest = catalog.manifests[e.name] || null;
                    if (args.include_manifest === true && !manifest) manifest = await fetchExtensionManifest(host, e.name, catalog);
                    const read = projectExtensionRead(e.name, { type: e.type, manifest, extensionSettings: es, disabledExtensions: catalog.disabled });
                    if (args.include_settings !== true) delete read.settings;
                    detailed.push(read);
                }
                projected.extensions = detailed;
            }
            projected.source = catalog.source;
            projected.disabledExtensions = catalog.disabled;
            return { ok: true, ...projected };
        },
    })));

    // 80) 扩展详情（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_read',
        description: '读取单个扩展详情：manifest（显示名/版本/作者/主页/依赖/最低客户端版本）、启用状态、安装类型、脱敏后的扩展设置。用 id 或 name 定位（可省略 third-party/ 前缀）。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '扩展完整名称（优先），如 third-party/st-dsh。' },
                name: { type: 'string', description: '扩展短名或完整名（定位用）。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const catalog = await resolveExtensionCatalog(host);
            if (catalog.source === 'none') return { ok: false, error: 'ST_EXTENSION_UNAVAILABLE', message: '无法访问扩展目录。' };
            const loc = extLocate(catalog, args);
            if (loc.error) return loc.error;
            const type = extEntryType(catalog, loc.name);
            const manifest = catalog.manifests[loc.name] || await fetchExtensionManifest(host, loc.name, catalog);
            const extension = projectExtensionRead(loc.name, { type, manifest, extensionSettings: extSettings(host), disabledExtensions: catalog.disabled });
            return { ok: true, extension, source: catalog.source };
        },
    })));

    // 81) 服务端磁盘扫描（low）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_discover',
        description: '直接请求 GET /api/extensions/discover，返回服务端扫描到的扩展目录（system/local/global 与名称），用于诊断磁盘存在但前端未加载的扩展。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const discover = await fetchExtensionsDiscover(host);
            if (!discover) return { ok: false, error: 'EXTENSION_DISCOVER_UNAVAILABLE', message: '/api/extensions/discover 不可用（需在酒馆宿主内且具备请求头）。' };
            return { ok: true, extensions: discover, count: discover.length };
        },
    })));

    // 82) 启用/禁用扩展（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_set_enabled',
        description: '启用或禁用已安装扩展（等价扩展管理界面点开关）。优先调用官方 /scripts/extensions.js 的 enableExtension/disableExtension（持久化 disabledExtensions，reload 决定是否立即刷新）；模块不可用时降级直接改写 extension_settings.disabledExtensions 并保存。reload 默认 false（仅持久化，刷新页面后生效，避免 Agent 调用时页面中断）；传 reload:true 会立即 location.reload()。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '扩展完整名称（优先）。' },
                name: { type: 'string', description: '扩展短名或完整名（定位用）。' },
                enabled: { type: 'boolean', description: 'true=启用，false=禁用（必传）。' },
                reload: { type: 'boolean', description: '是否立即刷新页面使生效（默认 false，仅保存待刷新）。' },
            },
            required: ['enabled'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (args.enabled !== true && args.enabled !== false) {
                return { ok: false, error: 'EXTENSION_ENABLED_REQUIRED', message: '请显式传 enabled:true（启用）或 enabled:false（禁用）。' };
            }
            const catalog = await resolveExtensionCatalog(host);
            if (catalog.source === 'none') return { ok: false, error: 'ST_EXTENSION_UNAVAILABLE', message: '无法访问扩展目录。' };
            const loc = extLocate(catalog, args);
            if (loc.error) return loc.error;
            const disabled = extSettings(host)?.disabledExtensions || [];
            const plan = args.enabled === true ? buildEnablePlan(disabled, loc.name) : buildDisablePlan(disabled, loc.name);
            if (plan.noop) {
                return { ok: true, changed: false, name: loc.name, enabled: args.enabled, via: 'noop', requiresReload: false, message: args.enabled ? '扩展本就处于启用状态。' : '扩展本就处于禁用状态。' };
            }
            const mod = catalog.mod || await loadExtensionsModule(host);
            let via = 'direct';
            let moduleError = null;
            if (mod) {
                try {
                    if (args.enabled === true && typeof mod.enableExtension === 'function') {
                        await mod.enableExtension(loc.name, args.reload === true);
                        via = 'module';
                    } else if (args.enabled === false && typeof mod.disableExtension === 'function') {
                        await mod.disableExtension(loc.name, args.reload === true);
                        via = 'module';
                    }
                } catch (e) { moduleError = String(e?.message || e); via = 'module-error'; }
            }
            if (via !== 'module') {
                const es = extSettings(host);
                if (!es) return { ok: false, error: 'ST_EXTENSION_UNAVAILABLE', message: 'getContext 未暴露 extensionSettings/extension_settings，且官方扩展模块不可用。' };
                es.disabledExtensions = plan.nextDisabled;
                extSave(host);
            }
            const reload = args.reload === true;
            return {
                ok: true, changed: true, name: loc.name, enabled: args.enabled, via, moduleError,
                reload, requiresReload: !reload,
                note: reload
                    ? '已按官方通道切换并刷新页面。'
                    : (via === 'module' ? '已持久化启用状态；刷新页面后完全生效（或传 reload:true 立即刷新）。' : '已直接改写 disabledExtensions 并保存；刷新页面后生效。'),
            };
        },
    })));

    // 83) 安装扩展（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_install',
        description: '从 Git URL 安装第三方扩展（POST /api/extensions/install，服务端 clone 到用户/全局扩展目录）。global:true 安装到全局目录（需管理员）；branch 指定分支。安装后需刷新页面并在扩展管理中启用。高危写操作（会 clone 远程仓库），需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: '扩展 Git 仓库 URL（http/https，必传）。' },
                global: { type: 'boolean', description: '是否安装到全局扩展目录（默认 false=当前用户目录，需管理员才能 true）。' },
                branch: { type: 'string', description: '可选 Git 分支名（默认仓库默认分支）。' },
            },
            required: ['url'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const norm = normalizeExtensionInstallArgs(args);
            if (!norm.ok) return norm;
            if (typeof fetch !== 'function' || typeof host?.getRequestHeaders !== 'function') {
                return { ok: false, error: 'ST_EXTENSION_HTTP_UNAVAILABLE', message: '宿主无 fetch/请求头，无法安装扩展。' };
            }
            let status = 0;
            let raw = '';
            let data = null;
            try {
                const resp = await fetch('/api/extensions/install', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...(host.getRequestHeaders() || {}) },
                    body: JSON.stringify(buildInstallRequest(norm)),
                });
                status = resp.status;
                raw = await resp.text();
                if (resp.ok) { try { data = JSON.parse(raw); } catch { data = null; } }
            } catch (e) {
                return { ok: false, error: 'EXTENSION_INSTALL_NETWORK_ERROR', message: String(e?.message || e) };
            }
            const result = projectInstallResult(status, data, raw);
            if (result.ok) result.note = '扩展已安装；刷新页面后在扩展管理中启用。';
            return result;
        },
    })));

    // 84) 更新扩展（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_update',
        description: '更新已安装的第三方扩展（POST /api/extensions/update，git pull）。用 id/name 定位；仅支持 local/global 第三方扩展（内置 system 扩展受保护）。返回是否已是最新与新 commit 短哈希；更新后需刷新页面生效。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '扩展完整名称（优先）。' },
                name: { type: 'string', description: '扩展短名或完整名（定位用）。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const catalog = await resolveExtensionCatalog(host);
            if (catalog.source === 'none') return { ok: false, error: 'ST_EXTENSION_UNAVAILABLE', message: '无法访问扩展目录。' };
            const loc = extLocate(catalog, args);
            if (loc.error) return loc.error;
            let type = extEntryType(catalog, loc.name);
            if (catalog.source === 'module' && isThirdPartyName(loc.name)) {
                const disc = await fetchExtensionsDiscover(host);
                if (disc) {
                    const hit = disc.find((x) => x && x.name === loc.name);
                    if (hit && typeof hit.type === 'string') type = hit.type;
                }
            }
            const guard = assertThirdPartyForMutation(loc.name, type);
            if (!guard.ok) return guard;
            if (typeof fetch !== 'function' || typeof host?.getRequestHeaders !== 'function') {
                return { ok: false, error: 'ST_EXTENSION_HTTP_UNAVAILABLE', message: '宿主无 fetch/请求头。' };
            }
            const req = buildExtensionActionRequest(loc.name, guard.type);
            let status = 0;
            let raw = '';
            let data = null;
            try {
                const resp = await fetch('/api/extensions/update', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...(host.getRequestHeaders() || {}) },
                    body: JSON.stringify(req),
                });
                status = resp.status;
                raw = await resp.text();
                if (resp.ok) { try { data = JSON.parse(raw); } catch { data = null; } }
            } catch (e) {
                return { ok: false, error: 'EXTENSION_UPDATE_NETWORK_ERROR', message: String(e?.message || e) };
            }
            return projectUpdateResult(status, data, raw, loc.name);
        },
    })));

    // 85) 删除扩展（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_extension_delete',
        description: '删除已安装的第三方扩展目录（POST /api/extensions/delete，不可逆 rm -rf）。用 id/name 定位；仅支持 local/global 第三方扩展（内置 system 扩展受保护）。删除后需刷新页面。高危不可逆写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '扩展完整名称（优先）。' },
                name: { type: 'string', description: '扩展短名或完整名（定位用）。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const catalog = await resolveExtensionCatalog(host);
            if (catalog.source === 'none') return { ok: false, error: 'ST_EXTENSION_UNAVAILABLE', message: '无法访问扩展目录。' };
            const loc = extLocate(catalog, args);
            if (loc.error) return loc.error;
            let type = extEntryType(catalog, loc.name);
            if (catalog.source === 'module' && isThirdPartyName(loc.name)) {
                const disc = await fetchExtensionsDiscover(host);
                if (disc) {
                    const hit = disc.find((x) => x && x.name === loc.name);
                    if (hit && typeof hit.type === 'string') type = hit.type;
                }
            }
            const guard = assertThirdPartyForMutation(loc.name, type);
            if (!guard.ok) return guard;
            if (typeof fetch !== 'function' || typeof host?.getRequestHeaders !== 'function') {
                return { ok: false, error: 'ST_EXTENSION_HTTP_UNAVAILABLE', message: '宿主无 fetch/请求头。' };
            }
            const req = buildExtensionActionRequest(loc.name, guard.type);
            let status = 0;
            let raw = '';
            try {
                const resp = await fetch('/api/extensions/delete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...(host.getRequestHeaders() || {}) },
                    body: JSON.stringify(req),
                });
                status = resp.status;
                raw = await resp.text();
            } catch (e) {
                return { ok: false, error: 'EXTENSION_DELETE_NETWORK_ERROR', message: String(e?.message || e) };
            }
            return projectDeleteResult(status, raw, loc.name);
        },
    })));

    // ============ v0.33.0 Persona 深度写管理（2 low + 5 high） ============

    // 86) 新建人设（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_create',
        description: '新建用户设定（Persona）：写入 power_user.personas 名称与 persona_descriptions 描述/标题/插入位置/深度/角色/世界书；可选 avatar_data/base64/avatar_url 上传头像（POST /api/avatars/upload），可选 select:true 立即切换。复刻官方 createDummyPersona/initPersona。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '人设显示名（必填）。' },
                description: { type: 'string', description: '人设描述（可选）。' },
                title: { type: 'string', description: '人设标题（仅展示，可选）。' },
                position: { type: 'integer', enum: [0, 1, 2, 3, 4, 9], description: '插入位置：0 提示词管理器/1 角色后(弃用)/2 顶部作者注/3 底部作者注/4 指定深度/9 不插入，默认 0。' },
                depth: { type: 'integer', description: 'AT_DEPTH 深度 0-999，默认 2。' },
                role: { type: 'integer', description: '描述角色 0-3，默认 0。' },
                lorebook: { type: 'string', description: '绑定世界书名，默认空。' },
                avatar_data: { type: 'string', description: 'data:image/...;base64,... 头像（可选）。' },
                base64: { type: 'string', description: '纯 base64 头像（可选）。' },
                avatar_url: { type: 'string', description: 'http(s) 头像 URL（可选）。' },
                select: { type: 'boolean', description: '创建后是否立即切换为当前人设，默认 false。' },
            },
            required: ['name'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const plan = buildPersonaCreatePlan(args);
            if (!plan.ok) return plan;
            const pu = state.powerUser;
            pu.personas[plan.id] = plan.name;
            pu.persona_descriptions[plan.id] = plan.descriptor;
            personaSave(host);
            const avatar = { attempted: false, uploaded: false };
            if (args.avatar_data || args.base64 || args.avatar_url) {
                avatar.attempted = true;
                const up = await personaUploadAvatar(host, plan.id, { avatar_data: args.avatar_data, base64: args.base64, avatar_url: args.avatar_url });
                if (up.ok) { avatar.uploaded = true; avatar.path = up.path; }
                else { avatar.error = up.error; avatar.message = up.message; }
            }
            let selected = false;
            let via = 'none';
            let moduleError = null;
            if (args.select === true) {
                const mod = await loadPersonasModule(host);
                if (mod && typeof mod.setUserAvatar === 'function') {
                    try { await mod.setUserAvatar(plan.id, { toastPersonaNameChange: false }); via = 'module'; selected = true; }
                    catch (e) { moduleError = String(e?.message || e); via = 'module-error'; }
                }
                if (!selected) {
                    Object.assign(pu, buildPersonaSnapshot(plan.descriptor));
                    personaSave(host);
                    selected = true;
                    if (via === 'none') via = 'direct';
                }
            }
            const read = projectPersonaRead(plan.id, pu, { currentId: state.currentId, chatPersona: state.chatMetadata?.persona });
            return { ok: true, created: true, id: plan.id, name: plan.name, avatar, selected, via, moduleError, persona: read.ok ? read.persona : null, saved: true };
        },
    })));

    // 87) 复制人设（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_duplicate',
        description: '复制指定人设：拷贝名称/描述/标题/插入位置/深度/角色/世界书（复刻官方 duplicatePersona，不复制角色/群连接），生成新头像 id；可选 copy_avatar:true 复制头像文件、select:true 立即激活。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '源人设头像 id（优先）。' },
                name: { type: 'string', description: '源人设显示名。' },
                new_name: { type: 'string', description: '副本显示名，默认与源同名。' },
                copy_avatar: { type: 'boolean', description: '是否复制源头像文件，默认 true；失败仅告警不阻塞。' },
                select: { type: 'boolean', description: '复制后是否切换到副本，默认 false。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const plan = buildPersonaDuplicatePlan(state.powerUser, { id: args.id, name: args.name }, { new_name: args.new_name, copy_avatar: args.copy_avatar });
            if (!plan.ok) return plan;
            const pu = state.powerUser;
            pu.personas[plan.newId] = plan.name;
            pu.persona_descriptions[plan.newId] = plan.descriptor;
            personaSave(host);
            const avatar = { attempted: false, uploaded: false };
            if (plan.copyAvatar) {
                avatar.attempted = true;
                let hostAvatar = null;
                try {
                    if (typeof host?.getUserAvatar === 'function') hostAvatar = host.getUserAvatar(plan.sourceId);
                } catch { /* 宿主注入失败则走官方 thumbnail 端点 */ }
                const candidates = buildPersonaAvatarSourceUrls(plan.sourceId, hostAvatar);
                let up = null;
                let usedUrl = null;
                for (const srcUrl of candidates) {
                    up = await personaUploadAvatar(host, plan.newId, { avatar_url: srcUrl });
                    if (up.ok) { usedUrl = srcUrl; break; }
                }
                if (up?.ok) { avatar.uploaded = true; avatar.path = up.path; avatar.sourceUrl = usedUrl; }
                else { avatar.error = up?.error; avatar.message = up?.message; }
            }
            let selected = false;
            let via = 'none';
            let moduleError = null;
            if (args.select === true) {
                const mod = await loadPersonasModule(host);
                if (mod && typeof mod.setUserAvatar === 'function') {
                    try { await mod.setUserAvatar(plan.newId, { toastPersonaNameChange: false }); via = 'module'; selected = true; }
                    catch (e) { moduleError = String(e?.message || e); via = 'module-error'; }
                }
                if (!selected) {
                    Object.assign(pu, buildPersonaSnapshot(plan.descriptor));
                    personaSave(host);
                    selected = true;
                    if (via === 'none') via = 'direct';
                }
            }
            const read = projectPersonaRead(plan.newId, pu, { currentId: state.currentId, chatPersona: state.chatMetadata?.persona });
            return { ok: true, duplicated: true, sourceId: plan.sourceId, newId: plan.newId, name: plan.name, avatar, selected, via, moduleError, persona: read.ok ? read.persona : null, saved: true };
        },
    })));

    // 88) 更换/上传人设头像（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_set_avatar',
        description: '为指定人设上传/更换头像：把 avatar_data(dataURL)/base64/avatar_url 转成 multipart，POST /api/avatars/upload 并以 overwrite_name=id 覆盖。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '人设头像 id（优先）。' },
                name: { type: 'string', description: '人设显示名。' },
                avatar_data: { type: 'string', description: 'data:image/...;base64,...' },
                base64: { type: 'string', description: '纯 base64 图片。' },
                avatar_url: { type: 'string', description: 'http(s) 图片 URL。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const loc = personaLocate(state.powerUser, args);
            if (loc.error) return loc.error;
            const up = await personaUploadAvatar(host, loc.id, { avatar_data: args.avatar_data, base64: args.base64, avatar_url: args.avatar_url });
            if (!up.ok) return up;
            return { ok: true, uploaded: true, id: loc.id, path: up.path, status: up.status };
        },
    })));

    // 89) Persona 全局开关（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_set_global',
        description: '写 Persona 全局设置开关（power_user）：persona_show_notifications 切换通知、persona_allow_multi_connections 允许每角色多绑定、persona_auto_lock 自动绑定到聊天；支持短别名 show_notifications/allow_multi_connections/auto_lock。仅覆盖显式传入字段，无变化返回 noop。高危写操作，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                persona_show_notifications: { type: 'boolean', description: '切换用户设定时显示通知。' },
                persona_allow_multi_connections: { type: 'boolean', description: '允许每个角色与多个用户设定绑定。' },
                persona_auto_lock: { type: 'boolean', description: '自动将选择的用户设定绑定到聊天。' },
                show_notifications: { type: 'boolean', description: 'persona_show_notifications 别名。' },
                allow_multi_connections: { type: 'boolean', description: 'persona_allow_multi_connections 别名。' },
                auto_lock: { type: 'boolean', description: 'persona_auto_lock 别名。' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const norm = normalizePersonaGlobalArgs(args);
            if (!norm.ok) return norm;
            const plan = buildPersonaGlobalPlan(state.powerUser, norm.patch);
            if (!plan.ok) return plan;
            if (plan.noop) return { ok: false, error: 'PERSONA_GLOBAL_NOOP', message: '开关现值与请求一致，无实际变更。', changes: [] };
            Object.assign(state.powerUser, plan.next);
            personaSave(host);
            return {
                ok: true, updated: true, changes: plan.changes,
                globalFlags: {
                    persona_show_notifications: state.powerUser.persona_show_notifications === true,
                    persona_allow_multi_connections: state.powerUser.persona_allow_multi_connections === true,
                    persona_auto_lock: state.powerUser.persona_auto_lock === true,
                },
            };
        },
    })));

    // 90) 导出 Persona 备份（low，只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_backup',
        description: '导出全部用户设定备份（只读）：返回 {personas, persona_descriptions, default_persona}，结构与官方「备份」按钮下载的 personas_YYYYMMDD.json 一致；不触发浏览器下载。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const b = buildPersonaBackup(state.powerUser);
            if (!b.ok) return b;
            return { ok: true, backup: b.backup };
        },
    })));

    // 91) 恢复 Persona 备份（high）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_restore',
        description: '从备份 JSON 合并恢复用户设定（复刻官方恢复：已存在的 persona/description 跳过、description 依赖 persona、default 校验存在）。入参 backup 为对象或 JSON 字符串；upload_missing_avatars 默认 true，对缺头像的新人设尝试上传默认头像（失败仅告警）。高危批量写，需审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                backup: { type: 'object', description: '备份对象（含 personas/persona_descriptions/default_persona）；也接受 JSON 字符串。' },
                upload_missing_avatars: { type: 'boolean', description: '是否为缺头像的新人设尝试上传默认头像，默认 true。' },
            },
            required: ['backup'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            const norm = normalizePersonaRestoreBackup(args.backup);
            if (!norm.ok) return norm;
            const plan = buildPersonaRestorePlan(state.powerUser, norm.data, { avatars: state.avatars });
            if (!plan.ok) return plan;
            Object.assign(state.powerUser.personas, plan.toAddPersonas);
            Object.assign(state.powerUser.persona_descriptions, plan.toAddDescriptions);
            if (plan.setDefault) state.powerUser.default_persona = plan.setDefault;
            const avatarUploads = [];
            if (args.upload_missing_avatars !== false && plan.missingAvatars.length) {
                // ST 1.19 默认头像为 /img/user-default.png；旧版为 /img/default-avatar.png，按候选依次尝试。
                const defaultCandidates = [
                    host?.defaultUserAvatar,
                    host?.default_user_avatar,
                    '/img/user-default.png',
                    '/img/default-avatar.png',
                ].filter((u, i, arr) => typeof u === 'string' && u && arr.indexOf(u) === i);
                for (const id of plan.missingAvatars) {
                    let up = null;
                    for (const defUrl of defaultCandidates) {
                        up = await personaUploadAvatar(host, id, { avatar_url: defUrl });
                        if (up.ok) break;
                    }
                    avatarUploads.push({ id, ok: !!up?.ok, path: up?.path || null, error: up?.error || null });
                }
            }
            personaSave(host);
            return {
                ok: true, restored: true, counts: plan.counts, setDefault: plan.setDefault,
                skippedPersonas: plan.skippedPersonas, skippedDescriptions: plan.skippedDescriptions,
                warnings: plan.warnings, avatarUploads,
            };
        },
    })));

    // 92) Persona 使用统计（low，只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_persona_stats',
        description: '汇总用户设定使用统计（只读）：人设数/有描述数/有标题数/描述总字符与估算 Token/连接数/默认与当前/聊天锁/三个全局开关/插入位置分布。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const state = await resolvePersonaState(host);
            if (!state.powerUser) return { ok: false, error: 'ST_PERSONA_UNAVAILABLE', message: 'getContext 未暴露 powerUserSettings/power_user。' };
            return projectPersonaStats(state.powerUser, state.avatars, { currentId: state.currentId, chatPersona: state.chatMetadata?.persona });
        },
    })));

    return () => { unregisters.forEach((u) => { try { u?.(); } catch { /* ignore */ } }); };
}
