// src/dsh/st-host-read.js
// v0.14.0 酒馆宿主「只读投影」纯函数层。
// 职责：把 SillyTavern getContext() 返回的原始结构（chat / characters / groups /
//       extensionSettings / chatMetadata / oai_settings 等）安全投影为可序列化、可单测的摘要。
// 设计原则：
//   1) 纯函数，不碰 window / 不执行写操作（宿主适配与写动作在 src/tools/st-host.js）；
//   2) 全部可选链 + 防御式类型判断，宿主字段缺失时降级为空集合，绝不抛断 agent turn；
//   3) 设置读取走白名单 + 密钥正则双保险，避免把 api_key / token 回传给模型。

import { truncateChars, pickCharacterFields, serializeCharacterCard } from './st-context.js';

/** 各设置分组允许只读回传的生成参数白名单（字段名以 ST 1.19 实际为准，存在才返回）。 */
export const SETTING_WHITELIST = {
    chat: [
        'chat_completion_source', 'model', 'temperature', 'top_p', 'max_tokens',
        'openai_max_tokens', 'frequency_penalty', 'presence_penalty', 'stream',
        'seed', 'stop', 'max_context', 'send_if_empty',
    ],
    text: [
        'temperature', 'temp', 'top_p', 'max_tokens', 'stream', 'rep_penalty',
        'rep_penalty_range', 'seed', 'stop', 'do_sample',
    ],
    power: [
        'auto_continue', 'send_on_enter', 'streaming', 'instruct_enabled', 'always_force_name2',
    ],
};

/** 命中即视为敏感字段，绝不回传明文（白名单之外的双保险）。 */
const SECRET_KEY_RE = /(api[_-]?key|secret|password|token|authorization|cookie|credential)/i;

function isPlainObject(v) {
    return v && typeof v === 'object' && !Array.isArray(v);
}

/** 投影单条酒馆聊天消息；id 保留原始数组下标（deleteMessage 需要真实 id）。 */
export function projectChatMessage(m, index) {
    const text = String(m?.mes ?? m?.message ?? '');
    const isUser = m?.is_user === true;
    return {
        id: index,
        role: isUser ? 'user' : 'assistant',
        name: typeof m?.name === 'string' && m.name ? m.name : (isUser ? '用户' : '助手'),
        preview: truncateChars(text, 300),
        isSystem: m?.is_system === true || m?.isSystem === true,
        sendDate: m?.send_date ?? null,
    };
}

/** 投影当前聊天最近 N 条（默认 50，最大 200）；默认跳过系统/空消息。 */
export function projectChatList(chat, { limit = 50, includeSystem = false } = {}) {
    const arr = Array.isArray(chat) ? chat : [];
    const out = [];
    arr.forEach((m, i) => {
        if (!m || typeof m !== 'object') return;
        if (!includeSystem && (m.is_system === true || m.isSystem === true)) return;
        const text = String(m.mes ?? m.message ?? '');
        if (!text.trim()) return;
        out.push(projectChatMessage(m, i));
    });
    const n = Math.min(200, Math.max(1, Number(limit) || 50));
    const messages = out.slice(-n);
    return { count: messages.length, total: out.length, messages };
}

/** 在当前聊天内按关键词搜索（大小写不敏感），返回命中消息摘要。 */
export function searchChat(chat, query, { limit = 20 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return { query: '', count: 0, matches: [] };
    const arr = Array.isArray(chat) ? chat : [];
    const matches = [];
    arr.forEach((m, i) => {
        if (!m || typeof m !== 'object') return;
        const text = String(m.mes ?? m.message ?? '');
        if (!text.toLowerCase().includes(q)) return;
        const p = projectChatMessage(m, i);
        // 命中片段上下文：取关键词前后各 60 字
        const idx = text.toLowerCase().indexOf(q);
        const start = Math.max(0, idx - 60);
        const snippet = truncateChars(text.slice(start, idx + q.length + 60), 240);
        matches.push({ ...p, snippet });
    });
    const n = Math.min(100, Math.max(1, Number(limit) || 20));
    return { query: String(query).trim(), count: matches.length, matches: matches.slice(0, n) };
}

/** 投影角色列表（ST characters 为稀疏数组，跳过空槽）。 */
export function projectCharacterList(characters, { limit = 100 } = {}) {
    const arr = Array.isArray(characters) ? characters : [];
    const out = [];
    arr.forEach((c, i) => {
        if (!c || typeof c !== 'object') return;
        const name = String(c.name ?? c.data?.name ?? '').trim();
        if (!name) return;
        out.push({
            id: i,
            name,
            avatar: String(c.avatar ?? ''),
            title: String(c.title ?? c.data?.title ?? ''),
        });
    });
    const n = Math.min(500, Math.max(1, Number(limit) || 100));
    return { count: out.length, characters: out.slice(0, n) };
}

/** 读取单个角色卡的标准化字段 + 可读文本（复用 v0.12 序列化器）。 */
export function projectCharacterRead(character, { id = null } = {}) {
    if (!character || typeof character !== 'object') return null;
    const fields = pickCharacterFields(character);
    if (!fields || !fields.name) return null;
    const card = serializeCharacterCard(character, { maxChars: 6000 });
    return { id, ...fields, card };
}

/** 投影群聊列表。 */
export function projectGroupList(groups, { limit = 100 } = {}) {
    const arr = Array.isArray(groups) ? groups : [];
    const out = [];
    arr.forEach((g) => {
        if (!g || typeof g !== 'object' || g.id == null) return;
        out.push({
            id: g.id,
            name: String(g.name ?? ''),
            memberCount: Array.isArray(g.members) ? g.members.length : 0,
            chatId: g.chat_id ?? null,
            chatCount: Array.isArray(g.chats) ? g.chats.length : 0,
        });
    });
    const n = Math.min(500, Math.max(1, Number(limit) || 100));
    return { count: out.length, groups: out.slice(0, n) };
}

/** 投影正则脚本列表：全局（extension_settings.regex）+ 当前角色级。 */
export function projectRegexList({ extensionSettings = null, character = null } = {}) {
    const globalScripts = Array.isArray(extensionSettings?.regex) ? extensionSettings.regex : [];
    const characterScripts = Array.isArray(character?.data?.extensions?.regex_scripts)
        ? character.data.extensions.regex_scripts
        : (Array.isArray(character?.extensions?.regex_scripts) ? character.extensions.regex_scripts : []);
    const mapScript = (r, scope) => ({
        scope,
        id: r?.id ?? null,
        name: String(r?.scriptName ?? r?.name ?? '(未命名正则)'),
        disabled: r?.disabled === true,
    });
    const global = globalScripts.map((r) => mapScript(r, 'global'));
    const characterScriptsProjected = characterScripts.map((r) => mapScript(r, 'character'));
    return { total: global.length + characterScriptsProjected.length, global, character: characterScriptsProjected };
}

/**
 * 投影 MVU/聊天变量（纯存储读取；工具层在宿主暴露 variables 适配器时优先用适配器）。
 * scope='local' 读 chat_metadata.variables；scope='global' 读 extension_settings.variables.global。
 * 传 name 时返回单值（尝试 JSON 还原），否则返回该作用域键值预览。
 */
export function projectMvuRead({ chatMetadata = null, extensionSettings = null } = {}, { scope = 'local', name = null } = {}) {
    const useGlobal = scope === 'global';
    const store = useGlobal
        ? (isPlainObject(extensionSettings?.variables?.global) ? extensionSettings.variables.global : {})
        : (isPlainObject(chatMetadata?.variables) ? chatMetadata.variables : {});
    const scopeName = useGlobal ? 'global' : 'local';

    if (name != null && String(name).trim()) {
        const key = String(name).trim();
        const found = Object.prototype.hasOwnProperty.call(store, key);
        let value = found ? store[key] : null;
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
                try { value = JSON.parse(trimmed); } catch { /* 保留原字符串 */ }
            }
        }
        return { scope: scopeName, name: key, found, value };
    }

    const variables = {};
    for (const [k, v] of Object.entries(store)) {
        let preview = v;
        if (typeof v === 'string' && v.length > 200) preview = truncateChars(v, 200);
        variables[k] = preview;
    }
    return { scope: scopeName, count: Object.keys(store).length, variables };
}

/** 投影当前生成/连接状态（streamingProcessor 为流式生成的权威信号；bridge 态由工具层可选传入）。 */
export function projectGenerationStatus(host, { bridgeGenerating = false } = {}) {
    if (!host || typeof host !== 'object') return { available: false };
    let model = '';
    try { model = typeof host.getChatCompletionModel === 'function' ? String(host.getChatCompletionModel() || '') : ''; } catch { model = ''; }
    const streaming = !!host.streamingProcessor;
    return {
        available: true,
        mainApi: String(host.mainApi ?? ''),
        model,
        onlineStatus: String(host.onlineStatus ?? ''),
        streaming,
        generating: streaming || bridgeGenerating === true,
        characterId: host.characterId ?? null,
        groupId: host.groupId ?? null,
        chatId: host.chatId ?? null,
        messageCount: Array.isArray(host.chat) ? host.chat.length : 0,
        name1: String(host.name1 ?? ''),
        name2: String(host.name2 ?? ''),
    };
}

/** 投影当前模型/API 源（模型清单随后端而异，只返回当前模型与已注册 API 源，不编造）。 */
export function projectModelList(host) {
    if (!host || typeof host !== 'object') return { available: false };
    let currentModel = '';
    try { currentModel = typeof host.getChatCompletionModel === 'function' ? String(host.getChatCompletionModel() || '') : ''; } catch { currentModel = ''; }
    const sources = host.CONNECT_API_MAP && typeof host.CONNECT_API_MAP === 'object'
        ? Object.keys(host.CONNECT_API_MAP)
        : [];
    return {
        available: true,
        mainApi: String(host.mainApi ?? ''),
        currentModel,
        chatCompletionSource: host.chatCompletionSettings?.chat_completion_source ?? null,
        apiSources: sources,
    };
}

/** 脱敏读取关键生成设置（白名单 + 密钥正则双保险）。 */
export function projectSettingsRead(host) {
    if (!host || typeof host !== 'object') return { available: false };
    const pickGroup = (source, keys) => {
        const out = {};
        if (!isPlainObject(source)) return out;
        for (const key of keys) {
            if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
            if (SECRET_KEY_RE.test(key)) continue;
            let value = source[key];
            if (typeof value === 'string' && SECRET_KEY_RE.test(key)) value = '***';
            if (value !== undefined && value !== null) out[key] = value;
        }
        return out;
    };
    return {
        available: true,
        chat: pickGroup(host.chatCompletionSettings, SETTING_WHITELIST.chat),
        text: pickGroup(host.textCompletionSettings, SETTING_WHITELIST.text),
        power: pickGroup(host.powerUserSettings, SETTING_WHITELIST.power),
    };
}
