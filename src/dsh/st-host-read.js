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

/* ==================== v0.15.0 深度结构化写：纯函数校验/投影层 ==================== */

/**
 * 角色卡可结构化写字段白名单（对齐 ST 1.19 官方 /char-update 的 getCharacterFieldArgs）。
 * 键为扩展工具入参（camelCase），值为最终拼给 /char-update 的命名参数名（ST 同样 camelCase）。
 * 注意：/char-update 内部再映射到角色数据字段（firstMessage→first_mes 等）并 POST /api/characters/merge-attributes。
 */
export const CHARACTER_WRITE_FIELDS = {
    name: 'name',
    description: 'description',
    personality: 'personality',
    scenario: 'scenario',
    firstMessage: 'firstMessage',
    messageExamples: 'messageExamples',
    creatorNotes: 'creatorNotes',
    systemPrompt: 'systemPrompt',
    postHistoryInstructions: 'postHistoryInstructions',
    creator: 'creator',
    characterVersion: 'characterVersion',
    tags: 'tags',
    favorite: 'favorite',
    talkativeness: 'talkativeness',
    world: 'world',
};

/** 角色卡文本类字段最大长度（防止超长参数撑爆斜杠命令/请求体）。 */
const CHARACTER_TEXT_MAX = 20000;

/**
 * 校验并规范化角色卡写参数。
 * @param {object} args 工具入参
 * @returns {{ok:true, char?:string, fields:object} | {ok:false, error:string, message:string}}
 */
export function normalizeCharacterWriteArgs(args = {}) {
    const char = args.char != null ? String(args.char).trim() : '';
    const fields = {};
    for (const [inputKey, cmdKey] of Object.entries(CHARACTER_WRITE_FIELDS)) {
        if (args[inputKey] === undefined || args[inputKey] === null || args[inputKey] === '') continue;
        let value = args[inputKey];
        if (inputKey === 'favorite') {
            if (typeof value === 'boolean') value = value ? 'true' : 'false';
            else value = String(value).trim().toLowerCase();
            if (value !== 'true' && value !== 'false') {
                return { ok: false, error: 'INVALID_ARGS', message: 'favorite 必须是布尔值 true/false。' };
            }
        } else if (inputKey === 'talkativeness') {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > 1) {
                return { ok: false, error: 'INVALID_ARGS', message: 'talkativeness 必须是 0.0~1.0 的数字。' };
            }
            value = String(n);
        } else if (inputKey === 'tags') {
            // 接受数组或逗号分隔字符串，统一成逗号分隔字符串（/char-update 内部再 split）。
            if (Array.isArray(value)) value = value.map((t) => String(t).trim()).filter(Boolean).join(',');
            else value = String(value).trim();
            if (!value) continue;
        } else {
            value = truncateChars(String(value).trim(), CHARACTER_TEXT_MAX);
            if (!value) continue;
        }
        fields[cmdKey] = value;
    }
    if (Object.keys(fields).length === 0) {
        return { ok: false, error: 'INVALID_ARGS', message: '至少提供一个要更新的角色字段（如 description、firstMessage、personality）。' };
    }
    return { ok: true, char: char || undefined, fields };
}

/**
 * 把角色写参数拼成官方 /char-update 命令字符串（命名参数，值做双引号转义）。
 * 纯函数，便于单测；执行器在 st-host.js。
 */
export function buildCharUpdateCommand({ char, fields } = {}) {
    const quote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const parts = [];
    if (char) parts.push(`char=${quote(char)}`);
    for (const [k, v] of Object.entries(fields || {})) {
        parts.push(`${k}=${quote(v)}`);
    }
    return `/char-update ${parts.join(' ')}`.trim();
}

/**
 * 角色创建入参（工具驼峰字段）→ ST /api/characters/create 的 multipart 文本字段（snake_case）。
 * 对齐服务端 charaFormatData（src/endpoints/characters.js）：V1/V2 双写并补默认值，
 * 头像字段可缺省（服务端使用 DEFAULT_AVATAR_PATH），收藏在创建端点叫 fav。
 */
export const CHARACTER_CREATE_FORM_FIELDS = {
    description: 'description',
    personality: 'personality',
    scenario: 'scenario',
    firstMessage: 'first_mes',
    messageExamples: 'mes_example',
    creatorNotes: 'creator_notes',
    systemPrompt: 'system_prompt',
    postHistoryInstructions: 'post_history_instructions',
    creator: 'creator',
    characterVersion: 'character_version',
    tags: 'tags',
    talkativeness: 'talkativeness',
    world: 'world',
};

/**
 * 校验并规范化「新建角色卡」参数。与更新不同：只给 name 也允许（建一张空卡）。
 * @param {object} args
 * @returns {{ok:true, chName:string, fields:Object<string,string>} | {ok:false, error:string, message:string}}
 */
export function normalizeCharacterCreateArgs(args = {}) {
    const chName = args.name != null ? String(args.name).trim() : '';
    if (!chName) {
        return { ok: false, error: 'INVALID_ARGS', message: '参数 name（新角色名）必填且为非空字符串。' };
    }
    if (chName.length > 100) {
        return { ok: false, error: 'INVALID_ARGS', message: '角色名最长 100 个字符。' };
    }
    const fields = {};
    for (const [inputKey, formKey] of Object.entries(CHARACTER_CREATE_FORM_FIELDS)) {
        if (args[inputKey] === undefined || args[inputKey] === null || args[inputKey] === '') continue;
        let value = args[inputKey];
        if (inputKey === 'talkativeness') {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > 1) {
                return { ok: false, error: 'INVALID_ARGS', message: 'talkativeness 必须是 0.0~1.0 的数字。' };
            }
            value = String(n);
        } else if (inputKey === 'tags') {
            // 数组或逗号串统一成逗号字符串（charaFormatData 对字符串再 split）。
            if (Array.isArray(value)) value = value.map((t) => String(t).trim()).filter(Boolean).join(',');
            else value = String(value).trim();
            if (!value) continue;
        } else {
            value = truncateChars(String(value).trim(), CHARACTER_TEXT_MAX);
            if (!value) continue;
        }
        fields[formKey] = value;
    }
    if (args.favorite !== undefined && args.favorite !== null && args.favorite !== '') {
        let fav = args.favorite;
        if (typeof fav === 'boolean') fav = fav ? 'true' : 'false';
        else fav = String(fav).trim().toLowerCase();
        if (fav !== 'true' && fav !== 'false') {
            return { ok: false, error: 'INVALID_ARGS', message: 'favorite 必须是布尔值 true/false。' };
        }
        fields.fav = fav;
    }
    return { ok: true, chName, fields };
}

/**
 * 在宿主 characters 清单中按角色名或 avatar 文件名查找（大小写不敏感；avatar 可带或不带 .png）。
 * @returns {object|null} 命中的角色对象，未命中 null。
 */
export function findCharacterMatch(characters, nameOrAvatar) {
    const wanted = String(nameOrAvatar ?? '').trim().toLowerCase();
    if (!wanted || !Array.isArray(characters)) return null;
    return characters.find((c) => {
        if (!c) return false;
        const name = String(c.name ?? '').trim().toLowerCase();
        const avatar = String(c.avatar ?? '').trim().toLowerCase();
        const avatarStem = avatar.replace(/\.png$/i, '');
        return name === wanted || avatar === wanted || (avatarStem && avatarStem === wanted);
    }) || null;
}

/** 世界书条目允许结构化写的字段（对齐 ST newWorldInfoEntryDefinition 的常用标量/数组字段）。 */
export const WORLD_ENTRY_FIELDS = [
    'key', 'keysecondary', 'comment', 'content', 'constant', 'vectorized', 'selective',
    'selectiveLogic', 'addMemo', 'order', 'position', 'disable', 'ignoreBudget',
    'excludeRecursion', 'preventRecursion', 'displayIndex', 'probability', 'useProbability',
    'depth', 'scanDepth', 'caseSensitive', 'matchWholeWords', 'useGroupScoring', 'automationId',
    'role', 'sticky', 'cooldown', 'delay',
];

/** 世界书条目字段值规范化：数组字段接受数组/逗号串，布尔/数字按类型转换，其余字符串。 */
export function normalizeWorldEntryField(field, value) {
    if (!WORLD_ENTRY_FIELDS.includes(field)) {
        return { ok: false, error: 'INVALID_ARGS', message: `不支持的世界书条目字段「${field}」。允许：${WORLD_ENTRY_FIELDS.join('、')}` };
    }
    const ARRAY_FIELDS = ['key', 'keysecondary'];
    const BOOL_FIELDS = ['constant', 'vectorized', 'selective', 'addMemo', 'disable', 'ignoreBudget',
        'excludeRecursion', 'preventRecursion', 'useProbability', 'caseSensitive', 'matchWholeWords',
        'useGroupScoring', 'sticky'];
    const NUMBER_FIELDS = ['order', 'position', 'displayIndex', 'probability', 'depth', 'scanDepth',
        'role', 'cooldown', 'delay'];
    if (ARRAY_FIELDS.includes(field)) {
        const arr = Array.isArray(value)
            ? value.map((v) => String(v).trim()).filter(Boolean)
            : String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        if (arr.length === 0) return { ok: false, error: 'INVALID_ARGS', message: `字段 ${field} 至少需要一个值。` };
        return { ok: true, value: arr };
    }
    if (BOOL_FIELDS.includes(field)) {
        if (typeof value === 'boolean') return { ok: true, value };
        const s = String(value).trim().toLowerCase();
        if (s === 'true' || s === '1' || s === 'on') return { ok: true, value: true };
        if (s === 'false' || s === '0' || s === 'off') return { ok: true, value: false };
        return { ok: false, error: 'INVALID_ARGS', message: `字段 ${field} 必须是布尔值。` };
    }
    if (NUMBER_FIELDS.includes(field)) {
        const n = Number(value);
        if (!Number.isFinite(n)) return { ok: false, error: 'INVALID_ARGS', message: `字段 ${field} 必须是数字。` };
        return { ok: true, value: n };
    }
    return { ok: true, value: truncateChars(String(value ?? ''), 20000) };
}

/** 校验世界书条目 upsert 入参（action=create/update/delete）。 */
export function normalizeWorldEntryWriteArgs(args = {}) {
    const book = String(args.book ?? args.file ?? '').trim();
    if (!book) return { ok: false, error: 'INVALID_ARGS', message: '参数 book（世界书名称）必填。' };
    const action = String(args.action ?? 'update').toLowerCase();
    if (!['create', 'update', 'delete'].includes(action)) {
        return { ok: false, error: 'INVALID_ARGS', message: 'action 必须是 create / update / delete。' };
    }
    const uid = args.uid === undefined || args.uid === null ? '' : String(args.uid).trim();
    if (action === 'create') {
        const key = args.key != null ? String(args.key).trim() : '';
        const content = args.content != null ? String(args.content) : '';
        if (!key && !content.trim()) {
            return { ok: false, error: 'INVALID_ARGS', message: '新建条目至少提供 key 或 content。' };
        }
        return { ok: true, action, book, uid: null, key, content: truncateChars(content, 20000) };
    }
    if (!uid) return { ok: false, error: 'INVALID_ARGS', message: `${action} 操作必须提供 uid（来自 st_world_info 或 st_world_entry_list）。` };
    if (action === 'delete') return { ok: true, action, book, uid };
    // update
    const field = String(args.field ?? 'content').trim() || 'content';
    if (args.value === undefined || args.value === null) {
        return { ok: false, error: 'INVALID_ARGS', message: 'update 操作必须提供 value（要写入字段的值）。' };
    }
    const norm = normalizeWorldEntryField(field, args.value);
    if (!norm.ok) return norm;
    return { ok: true, action, book, uid, field, value: norm.value };
}

/** 投影世界书条目列表（供 st_world_entry_list 只读工具，uid/key/comment/content 预览/启用态）。 */
export function projectWorldEntryList(bookData, { limit = 200 } = {}) {
    if (!bookData || typeof bookData !== 'object' || !bookData.entries) {
        return { count: 0, entries: [] };
    }
    const entriesObj = bookData.entries;
    const list = Array.isArray(entriesObj) ? entriesObj : Object.values(entriesObj);
    const out = list.filter((e) => e && typeof e === 'object').map((e) => ({
        uid: e.uid ?? null,
        key: Array.isArray(e.key) ? e.key.join(', ') : String(e.key ?? ''),
        comment: String(e.comment ?? ''),
        contentPreview: truncateChars(String(e.content ?? ''), 200),
        disabled: e.disable === true,
        constant: e.constant === true,
        selective: e.selective !== false,
        order: e.order ?? null,
    }));
    const n = Math.min(500, Math.max(1, Number(limit) || 200));
    return { count: out.length, entries: out.slice(0, n) };
}

/**
 * 依据宿主 getWorldInfoNames() 判定世界书是否存在。
 * 返回 true=确定存在；false=确定不存在；null=宿主未提供清单（无法判定，交给 loadWorldInfo 兜底）。
 * 真机 ST 1.19 对不存在的书，/api/worldinfo/get 可能返回 200 + 空 entries，
 * 仅靠 loadWorldInfo 的 entries 无法区分「空书」与「不存在的书」，故必须用官方 world_names 清单。
 */
export function isWorldBookKnown(names, book) {
    if (!Array.isArray(names) || names.length === 0) return null;
    return names.map((n) => String(n)).includes(String(book));
}

/**
 * 书名匹配：trim + 大小写不敏感（Windows 文件系统不区分大小写，ST 重命名也做忽略大小写/重音比较）。
 * 空书名或非数组清单返回 false。
 */
export function worldBookNameMatches(names, book) {
    const wanted = String(book ?? '').trim().toLowerCase();
    if (!wanted || !Array.isArray(names)) return false;
    return names.some((n) => String(n ?? '').trim().toLowerCase() === wanted);
}

/**
 * 世界书逻辑名校验（ST 世界书落盘为 worlds/<name>.json）。
 * 禁止路径分隔符/路径穿越段与 Windows 非法文件名字符；不主动改名字（调用方传逻辑名，不带 .json）。
 * @returns {{ok:true, book:string} | {ok:false, error:string, message:string}}
 */
export function normalizeWorldBookName(name) {
    const book = String(name ?? '').trim();
    if (!book) {
        return { ok: false, error: 'INVALID_ARGS', message: '世界书名称必填且为非空字符串。' };
    }
    if (book.length > 100) {
        return { ok: false, error: 'INVALID_ARGS', message: '世界书名称最长 100 个字符。' };
    }
    if (book === '.' || book === '..' || /[\\/]/.test(book)) {
        return { ok: false, error: 'INVALID_ARGS', message: '世界书名称不能包含 / 或 \\ 路径分隔符，也不能是 . / .. 。' };
    }
    if (/[\x00-\x1f:*?"<>|]/.test(book)) {
        return { ok: false, error: 'INVALID_ARGS', message: '世界书名称包含非法文件名字符（: * ? " < > | 或控制字符）。' };
    }
    return { ok: true, book };
}

/**
 * 从 /api/worldinfo/list 响应提取世界书名称数组。
 * 服务端返回 [{ file_id, name, extensions }]（name 缺省时回退 file_id=文件名去扩展名）；
 * 兼容 { worldBooks: [] } / { data: [] } 包裹与纯字符串数组。无法识别返回 null。
 */
export function pickWorldBookList(data) {
    let arr = null;
    if (Array.isArray(data)) arr = data;
    else if (data && Array.isArray(data.worldBooks)) arr = data.worldBooks;
    else if (data && Array.isArray(data.data)) arr = data.data;
    if (!arr) return null;
    const names = [];
    for (const item of arr) {
        if (typeof item === 'string' && item.trim()) {
            names.push(item.trim());
        } else if (item && typeof item === 'object') {
            const n = item.name ?? item.file_id ?? item.fileId;
            if (typeof n === 'string' && n.trim()) names.push(n.trim());
        }
    }
    return names;
}

/** 去掉键/值首尾成对引号并反转义（key=value 解析用）。 */
function stripQuotedToken(raw) {
    let v = String(raw ?? '').trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
        const quote = v[0];
        const inner = v.slice(1, -1);
        if (quote === '"') {
            try { return JSON.parse(v); } catch { /* 手动反转义 */ }
        }
        return inner.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    }
    return v;
}

/** key=value 分词：尊重双/单引号内空格，支持反斜杠转义；引号本身保留在 token 内。 */
function tokenizeArgString(text) {
    const tokens = [];
    let cur = '';
    let quote = null;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (escaped) { cur += ch; escaped = false; continue; }
        if (ch === '\\' && quote) { cur += ch; escaped = true; continue; }
        if (quote) {
            if (ch === quote) quote = null;
            cur += ch;
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
        if (/\s/.test(ch)) {
            if (cur.trim()) tokens.push(cur);
            cur = '';
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) tokens.push(cur);
    return tokens;
}

/** key=value 的值类型推断：引号字符串 / true|false|null / 数字 / JSON 数组·对象 / 裸字符串。 */
function inferArgValue(raw) {
    const v = String(raw ?? '').trim();
    if (v === '') return '';
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        return stripQuotedToken(v);
    }
    const low = v.toLowerCase();
    if (low === 'true') return true;
    if (low === 'false') return false;
    if (low === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(v)) {
        const n = Number(v);
        if (Number.isFinite(n)) return n;
    }
    if ((v.startsWith('[') && v.endsWith(']')) || (v.startsWith('{') && v.endsWith('}'))) {
        try { return JSON.parse(v); } catch { /* 退化为字符串 */ }
    }
    return v;
}

/**
 * 解析 `/st call <tool> ` 之后的参数串，兼容两种真实手敲形态：
 *  ① JSON 对象：`{"limit":10}`、`{"book":"x"}`（标准 JSON，键可带引号）；
 *  ② STscript 风格 key=value（空格分隔，值可引号/数字/布尔/JSON 数组）：`book=xxx limit=10 tags=a,b`；
 *  ③ 空串 → {}。
 * 返回 { ok:true, args } 或 { ok:false, error }。
 */
export function parseStCallArgs(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return { ok: true, args: {} };

    // ① JSON 对象/数组
    if (text.startsWith('{') || text.startsWith('[')) {
        try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { ok: true, args: parsed };
            }
            return { ok: false, error: '工具参数必须是 JSON 对象（{...}），不能是数组或标量。' };
        } catch {
            // 落到 key=value 宽松解析（例如 {book:x} 无引号键）
        }
    }

    // ② key=value
    const tokens = tokenizeArgString(text);
    const args = {};
    let sawEquals = false;
    for (const tok of tokens) {
        const eq = tok.indexOf('=');
        if (eq <= 0) {
            return { ok: false, error: `无法解析参数「${tok}」：请使用 JSON 对象（{"k":"v"}）或 key=value（k=v）形式。` };
        }
        sawEquals = true;
        const key = String(stripQuotedToken(tok.slice(0, eq))).trim();
        if (!key) return { ok: false, error: `参数「${tok}」缺少键名。` };
        args[key] = inferArgValue(tok.slice(eq + 1));
    }
    if (!sawEquals) {
        try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, args: parsed };
        } catch { /* 落到报错 */ }
        return { ok: false, error: '参数需为 JSON 对象（{"k":"v"}）或 key=value（k=v）形式。' };
    }
    return { ok: true, args };
}

/** 把 entries（uid 键对象或数组）归一为 [{uid, entry}]，uid 统一字符串。 */
function entriesToPairs(entries) {
    if (!entries || typeof entries !== 'object') return [];
    if (Array.isArray(entries)) {
        return entries
            .filter((e) => e && typeof e === 'object')
            .map((e, i) => ({ uid: String(e.uid ?? i), entry: e }));
    }
    return Object.entries(entries)
        .filter(([, e]) => e && typeof e === 'object')
        .map(([uid, entry]) => ({ uid: String(uid), entry }));
}

function entryKeyText(entry) {
    if (Array.isArray(entry.key)) return entry.key.map((k) => String(k)).join(',');
    return String(entry.key ?? entry.keys ?? '');
}

function uidNumeric(uid) {
    const n = Number(uid);
    return Number.isFinite(n) ? n : -Infinity;
}

/**
 * create 后从回读的世界书数据中提取新建条目的真实 uid。
 * 背景：ST /createentry 经 executeSlashCommandsWithOptions 返回的可能是对象而非裸 uid 字符串，
 * 不能 String(result) 当 uid；改为 create 前快照 uid 集合，create 后回读比对。
 * 优先级：① 新增 uid 中 key 匹配者；② 新增 uid 中数值最大者；③ 全量中 key 匹配且 uid 最大者；④ null。
 */
export function extractCreatedEntryUid(beforeEntries, afterEntries, { key = '' } = {}) {
    const before = new Set(entriesToPairs(beforeEntries).map((p) => p.uid));
    const after = entriesToPairs(afterEntries);
    const wanted = String(key ?? '').trim().toLowerCase();
    const keyMatches = (p) => {
        if (!wanted) return false;
        const k = entryKeyText(p.entry).toLowerCase();
        return k.split(/[,，]/).map((s) => s.trim()).some((s) => s && (s === wanted || s.includes(wanted) || wanted.includes(s)));
    };
    const added = after.filter((p) => !before.has(p.uid));
    const addedKey = added.filter(keyMatches).sort((a, b) => uidNumeric(b.uid) - uidNumeric(a.uid));
    if (addedKey.length) return addedKey[0].uid;
    const addedMax = [...added].sort((a, b) => uidNumeric(b.uid) - uidNumeric(a.uid));
    if (addedMax.length) return addedMax[0].uid;
    const allKey = after.filter(keyMatches).sort((a, b) => uidNumeric(b.uid) - uidNumeric(a.uid));
    if (allKey.length) return allKey[0].uid;
    return null;
}

/** 校验聊天消息编辑入参（id 非负整数、text 非空、可选 swipe）。 */
export function normalizeMessageEditArgs(args = {}) {
    const id = Number(args.id);
    if (!Number.isInteger(id) || id < 0) {
        return { ok: false, error: 'INVALID_ARGS', message: '参数 id 必须是非负整数（消息下标，来自 st_chat_list）。' };
    }
    const text = String(args.text ?? '').trim();
    if (!text) return { ok: false, error: 'INVALID_ARGS', message: '参数 text 必填且为非空字符串。' };
    const swipe = args.swipe === undefined || args.swipe === null ? null : Number(args.swipe);
    if (swipe !== null && (!Number.isInteger(swipe) || swipe < 0)) {
        return { ok: false, error: 'INVALID_ARGS', message: '参数 swipe 必须是非负整数（可选，消息滑动档下标）。' };
    }
    return { ok: true, id, text: truncateChars(text, 20000), swipe };
}

/** 校验聊天重命名入参。 */
export function normalizeChatRenameArgs(args = {}) {
    const newName = String(args.newName ?? args.new_name ?? '').trim();
    if (!newName) return { ok: false, error: 'INVALID_ARGS', message: '参数 newName（新聊天文件名）必填。' };
    const oldName = args.oldName != null ? String(args.oldName).trim() : '';
    return { ok: true, oldName: oldName || null, newName: truncateChars(newName, 200) };
}

/** 校验跨 API 源切换入参（source 必须在 CONNECT_API_MAP 键内；host 缺失时由执行器降级）。 */
export function normalizeApiSourceSwitchArgs(args = {}, apiSources = []) {
    const source = String(args.source ?? args.api ?? '').trim().toLowerCase();
    if (!source) return { ok: false, error: 'INVALID_ARGS', message: '参数 source（API 源键，如 openai/claude/openrouter/custom）必填。' };
    const known = Array.isArray(apiSources) ? apiSources.map((s) => String(s).toLowerCase()) : [];
    if (known.length && !known.includes(source)) {
        return { ok: false, error: 'INVALID_ARGS', message: `未知 API 源「${source}」。已注册：${known.join('、')}。` };
    }
    return { ok: true, source };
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
