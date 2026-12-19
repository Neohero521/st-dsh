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
            if (inputKey === 'firstMessage') {
                const g = normalizeGreetingText(value, {
                    normalizeNewlines: args.normalize_newlines,
                    normalizeSlashN: args.normalize_slash_n,
                });
                if (!g.ok) return g;
                value = g.value;
            }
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
    const greetingNotes = [];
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
            if (inputKey === 'firstMessage') {
                const g = normalizeGreetingText(value, {
                    normalizeNewlines: args.normalize_newlines,
                    normalizeSlashN: args.normalize_slash_n,
                });
                if (!g.ok) return g;
                value = g.value;
                if (g.notes.length) greetingNotes.push(...g.notes);
            }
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
    return { ok: true, chName, fields, greetingNotes: greetingNotes.length ? greetingNotes : undefined };
}

/** 备用开场白/深度提示等复杂字段长度上限。 */
const CHARACTER_GREETING_MAX = 20000;
const CHARACTER_DEPTH_PROMPT_MAX = 20000;

/**
 * v0.37 开场白换行格式对齐 ST 原生。
 * ST 原生 first_mes 是普通字符串：textarea 回车产生真实换行 U+000A（JSON 存储/传输时转义显示为 `\n`），
 * `*动作*` 是 Markdown 斜体（由 message-formatter/showdown 渲染为 <em>）；ST 原生**不使用字面 `/n`（斜杠 n）**。
 * 本函数保守修复 Agent 常见误写：
 *  - 字面反斜杠+n（`\n` 两字符，多为 JSON 双重转义残留，即工具参数里写 `\\n`）→ 真实换行；
 *  - 可选 normalizeSlashN：字面 `/n`（斜杠 n，被当作换行占位）→ 真实换行（默认关，避免误伤 URL/路径如 `C:/n`）。
 * 不改动 `*` 标记与其他文本；已经是真实换行的内容原样保留。
 * @param {string} text
 * @param {{normalizeNewlines?:boolean, normalizeSlashN?:boolean}} [opts]
 * @returns {{ok:true,value:string,converted:number,slashConverted:number,notes:string[]} | {ok:false,error:string,message:string}}
 */
export function normalizeGreetingText(text, opts = {}) {
    if (typeof text !== 'string') {
        return { ok: false, error: 'INVALID_ARGS', message: '开场白必须是字符串。' };
    }
    const normalizeNewlines = opts.normalizeNewlines !== false;
    const normalizeSlashN = opts.normalizeSlashN === true;
    let value = text;
    let converted = 0;
    let slashConverted = 0;
    const notes = [];

    if (normalizeNewlines) {
        // 匹配字面反斜杠+r/n（\r\n）或反斜杠+n（\n），替换为真实换行符。
        value = value.replace(/\\r\\n|\\n/g, () => { converted += 1; return '\n'; });
    }
    if (normalizeSlashN) {
        // 仅在 /n 两侧不是字母数字时转换，降低误伤路径/URL 的概率。
        value = value.replace(/(?<![A-Za-z0-9])\/n(?![A-Za-z0-9])/g, () => { slashConverted += 1; return '\n'; });
    }
    if (!normalizeSlashN && /(?<![A-Za-z0-9])\/n(?![A-Za-z0-9])/.test(value)) {
        notes.push('检测到字面 “/n”（斜杠 n）；ST 原生换行是真实回车（JSON 中写作 \\n）。若 “/n” 确为换行占位，可传 normalize_slash_n=true 自动转换；若为 URL/路径片段请忽略。');
    }
    const starCount = (value.match(/\*/g) || []).length;
    if (starCount % 2 === 1) {
        notes.push('开场白中 “*” 数量为奇数，Markdown 斜体可能未闭合（动作描写请成对使用 *…*）。');
    }
    return { ok: true, value, converted, slashConverted, notes };
}

/**
 * 规范化备用开场白（ST V2 `data.alternate_greetings`，字符串数组）。
 * 开场白本身可多行，故字符串入参视为「单条」而不按逗号/换行拆分；多条必须传数组。
 * @returns {{ok:true, value:string[]|null}} null 表示未提供（不更新）；空数组表示显式清空。
 */
export function normalizeAlternateGreetings(value, opts = {}) {
    if (value === undefined || value === null) return { ok: true, value: null, converted: 0, notes: [] };
    const list = Array.isArray(value) ? value : [value];
    const out = [];
    const notes = [];
    let converted = 0;
    for (const item of list) {
        if (item == null) continue;
        const raw = truncateChars(String(item).trim(), CHARACTER_GREETING_MAX);
        if (!raw) continue;
        const g = normalizeGreetingText(raw, opts);
        if (!g.ok) return g;
        converted += g.converted + g.slashConverted;
        notes.push(...g.notes);
        out.push(g.value);
    }
    return { ok: true, value: out, converted, notes };
}

/** 深度注入提示的角色取值（depth_prompt.role 在卡内以字符串存储，区别于 WI 的数字 role）。 */
export const DEPTH_PROMPT_ROLES = { system: 'system', user: 'user', assistant: 'assistant' };

/**
 * 规范化角色深度提示 `data.extensions.depth_prompt`：{prompt, depth, role}。
 * 任一字段可部分提供（深合并）；depth 为 ≥0 整数，role 为 system/user/assistant。
 * @returns {{ok:true, value:object|null}|{ok:false,error:string,message:string}}
 */
export function normalizeDepthPrompt(value) {
    if (value === undefined || value === null) return { ok: true, value: null };
    if (typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'INVALID_ARGS', message: 'depthPrompt 必须是对象 {prompt, depth, role}。' };
    }
    const out = {};
    if (value.prompt !== undefined && value.prompt !== null) {
        out.prompt = truncateChars(String(value.prompt), CHARACTER_DEPTH_PROMPT_MAX);
    }
    if (value.depth !== undefined && value.depth !== null && value.depth !== '') {
        const n = Number(value.depth);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 1000) {
            return { ok: false, error: 'INVALID_ARGS', message: 'depthPrompt.depth 必须是 0~1000 的整数。' };
        }
        out.depth = n;
    }
    if (value.role !== undefined && value.role !== null && value.role !== '') {
        const key = String(value.role).trim().toLowerCase();
        if (!(key in DEPTH_PROMPT_ROLES)) {
            return { ok: false, error: 'INVALID_ARGS', message: 'depthPrompt.role 必须是 system / user / assistant。' };
        }
        out.role = DEPTH_PROMPT_ROLES[key];
    }
    if (Object.keys(out).length === 0) {
        return { ok: false, error: 'INVALID_ARGS', message: 'depthPrompt 至少提供 prompt/depth/role 之一。' };
    }
    return { ok: true, value: out };
}

/** 角色文本字段：输入驼峰 → V1 顶层键（可空）与 V2 data 键。对齐 charaFormatData（characters.js:579-626）。 */
const CHARACTER_TEXT_BODY_MAP = [
    ['description', 'description', 'description'],
    ['personality', 'personality', 'personality'],
    ['scenario', 'scenario', 'scenario'],
    ['firstMessage', 'first_mes', 'first_mes'],
    ['messageExamples', 'mes_example', 'mes_example'],
    ['creatorNotes', 'creatorcomment', 'creator_notes'],
    ['systemPrompt', null, 'system_prompt'],
    ['postHistoryInstructions', null, 'post_history_instructions'],
    ['creator', null, 'creator'],
    ['characterVersion', null, 'character_version'],
];

function normalizeTagsArray(value) {
    if (Array.isArray(value)) return value.map((t) => String(t).trim()).filter(Boolean);
    return String(value ?? '').split(',').map((t) => t.trim()).filter(Boolean);
}

function normalizeFavoriteBool(value) {
    if (typeof value === 'boolean') return value;
    const s = String(value).trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(s)) return true;
    if (['false', '0', 'off', 'no'].includes(s)) return false;
    return undefined;
}

/**
 * 构造 `/api/characters/merge-attributes` 请求体（ST 自定义 deepMerge：对象深合并、数组整体替换）。
 * 关键：ST 运行时读 V2 `data.*`，仅写 V1 顶层不会更新角色描述/开场白，故文本字段 V1/V2 双写；
 * favorite/talkativeness/world/depthPrompt 落到 `data.extensions`（fav/talkativeness 同时写 V1 顶层）；
 * tags 与 alternate_greetings 为数组整体替换。
 *
 * @param {object} args 工具入参（驼峰字段）
 * @param {string} [avatar] 目标头像文件名（merge 端点按它定位 PNG）
 * @returns {{ok:true, body:object, changed:string[]} | {ok:false,error:string,message:string}}
 */
export function buildCharacterMergeBody(args = {}, avatar = null) {
    const v1 = {};
    const data = {};
    const extensions = {};
    const changed = [];
    const greetingNotes = [];

    // 显示名（不重命名头像文件；avatar 定位不变）。
    if (args.name !== undefined && args.name !== null && String(args.name).trim()) {
        const name = truncateChars(String(args.name).trim(), 100);
        v1.name = name;
        data.name = name;
        changed.push('name');
    }

    for (const [inputKey, v1Key, dataKey] of CHARACTER_TEXT_BODY_MAP) {
        if (args[inputKey] === undefined || args[inputKey] === null) continue;
        let text = truncateChars(String(args[inputKey]).trim(), CHARACTER_TEXT_MAX);
        if (!text) continue; // 空串跳过，避免误清空（清空请在 ST 编辑器操作或用 unset 哨兵）。
        if (inputKey === 'firstMessage') {
            const g = normalizeGreetingText(text, {
                normalizeNewlines: args.normalize_newlines,
                normalizeSlashN: args.normalize_slash_n,
            });
            if (!g.ok) return g;
            text = g.value;
            if (g.notes.length) greetingNotes.push(...g.notes);
        }
        data[dataKey] = text;
        if (v1Key) v1[v1Key] = text;
        changed.push(inputKey);
    }

    if (args.tags !== undefined && args.tags !== null && String(args.tags).trim() !== '') {
        const tags = normalizeTagsArray(args.tags);
        if (tags.length) {
            v1.tags = tags;
            data.tags = tags;
            changed.push('tags');
        }
    }

    if (args.favorite !== undefined && args.favorite !== null && args.favorite !== '') {
        const fav = normalizeFavoriteBool(args.favorite);
        if (fav === undefined) {
            return { ok: false, error: 'INVALID_ARGS', message: 'favorite 必须是布尔值 true/false。' };
        }
        v1.fav = fav;
        extensions.fav = fav;
        changed.push('favorite');
    }

    if (args.talkativeness !== undefined && args.talkativeness !== null && args.talkativeness !== '') {
        const n = Number(args.talkativeness);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
            return { ok: false, error: 'INVALID_ARGS', message: 'talkativeness 必须是 0.0~1.0 的数字。' };
        }
        v1.talkativeness = n;
        extensions.talkativeness = n;
        changed.push('talkativeness');
    }

    if (args.world !== undefined && args.world !== null && String(args.world).trim()) {
        extensions.world = truncateChars(String(args.world).trim(), 100);
        changed.push('world');
    }

    const alt = normalizeAlternateGreetings(args.alternateGreetings, {
        normalizeNewlines: args.normalize_newlines,
        normalizeSlashN: args.normalize_slash_n,
    });
    if (!alt.ok) return alt;
    if (alt.value !== null) {
        data.alternate_greetings = alt.value;
        changed.push('alternateGreetings');
        if (alt.notes && alt.notes.length) greetingNotes.push(...alt.notes);
    }

    const depth = normalizeDepthPrompt(args.depthPrompt);
    if (!depth.ok) return depth;
    if (depth.value) {
        extensions.depth_prompt = depth.value;
        changed.push('depthPrompt');
    }

    if (Object.keys(extensions).length) data.extensions = extensions;

    if (changed.length === 0) {
        return { ok: false, error: 'INVALID_ARGS', message: '至少提供一个要更新的角色字段（description/firstMessage/alternateGreetings/personality 等）。' };
    }

    const body = { ...v1, data };
    if (avatar) body.avatar = avatar;
    return { ok: true, body, changed, greetingNotes: greetingNotes.length ? greetingNotes : undefined };
}

/**
 * 新建角色卡 multipart 成功后，补充 create 表单不可靠承载的复杂字段
 * （备用开场白数组、深度提示）。返回 merge-attributes 的 `data` 片段；无需补充时返回 null。
 */
export function buildCharacterComplexData(args = {}) {
    const data = {};
    const extensions = {};
    const alt = normalizeAlternateGreetings(args.alternateGreetings, {
        normalizeNewlines: args.normalize_newlines,
        normalizeSlashN: args.normalize_slash_n,
    });
    if (!alt.ok) return alt;
    if (alt.value && alt.value.length) data.alternate_greetings = alt.value;
    const depth = normalizeDepthPrompt(args.depthPrompt);
    if (!depth.ok) return depth;
    if (depth.value) extensions.depth_prompt = depth.value;
    if (Object.keys(extensions).length) data.extensions = extensions;
    return Object.keys(data).length ? { data } : null;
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

/**
 * 世界书条目字段类型表（对齐 ST 1.19 `newWorldInfoEntryDefinition`，
 * public/scripts/world-info.js:4082-4125）。条目在存档中是扁平对象，直接赋值即可。
 *
 * 暂不开放：
 *  - characterFilterNames/Tags/Exclude：真实存储在嵌套 `entry.characterFilter`，且名称需解析成
 *    角色文件名 / tag id（见 setEntryFieldCallback 的特殊分支），结构化写成本高，后续版本再做；
 *  - triggers：生成类型白名单数组（GENERATION_TYPE_TRIGGERS），需额外枚举校验。
 */
export const WORLD_ENTRY_SPEC = {
    // 关键词与正文
    key: 'stringArray',
    keysecondary: 'stringArray',
    comment: 'string',
    content: 'longString',
    outletName: 'string',
    automationId: 'string',
    group: 'string',
    // 触发开关
    constant: 'bool',
    selective: 'bool',
    selectiveLogic: 'logic',
    disable: 'bool',
    addMemo: 'bool',
    vectorized: 'bool',
    ignoreBudget: 'bool',
    useProbability: 'bool',
    probability: 'probability',
    // 插入位置 / 顺序 / 深度 / 角色
    order: 'int',
    position: 'position',
    depth: 'nonNegInt',
    scanDepth: 'nullableInt',
    role: 'role',
    // 递归
    excludeRecursion: 'bool',
    preventRecursion: 'bool',
    delayUntilRecursion: 'nonNegInt',
    // 匹配选项（null = 跟随全局设置）
    caseSensitive: 'nullableBool',
    matchWholeWords: 'nullableBool',
    useGroupScoring: 'nullableBool',
    // 匹配范围（附加扫描目标）
    matchPersonaDescription: 'bool',
    matchCharacterDescription: 'bool',
    matchCharacterPersonality: 'bool',
    matchCharacterDepthPrompt: 'bool',
    matchScenario: 'bool',
    matchCreatorNotes: 'bool',
    // 分组
    groupOverride: 'bool',
    groupWeight: 'nonNegNumber',
    // 定时效果（null = 未设置）
    sticky: 'nullableInt',
    cooldown: 'nullableInt',
    delay: 'nullableInt',
};

/** 次关键词触发逻辑（world_info_logic，world-info.js:33-38）。 */
export const WORLD_LOGIC_VALUES = {
    and_any: 0,   // AND_ANY：任一主关键词 + 任一次关键词
    not_all: 1,   // NOT_ALL：未命中全部次关键词
    not_any: 2,   // NOT_ANY：未命中任一次关键词
    and_all: 3,   // AND_ALL：全部次关键词都命中
};

/** 插入位置（world_info_position，world-info.js:855-864）。 */
export const WORLD_POSITION_VALUES = {
    before_char: 0, before: 0, char_before: 0,
    after_char: 1, after: 1, char_after: 1,
    before_an: 2, an_top: 2,
    after_an: 3, an_bottom: 3,
    at_depth: 4, depth: 4,
    before_em: 5, em_top: 5,
    after_em: 6, em_bottom: 6,
    outlet: 7,
};

/** atDepth 插入时的消息角色（extension_prompt_roles）。 */
export const WORLD_ROLE_VALUES = { system: 0, user: 1, assistant: 2 };

/** 可空字段中表示「跟随全局 / 未设置」的输入 token。 */
const NULL_TOKENS = new Set(['', 'null', 'default', 'global', 'inherit', 'unset']);

/** 世界书条目允许结构化写的字段名（由权威类型表生成）。 */
export const WORLD_ENTRY_FIELDS = Object.keys(WORLD_ENTRY_SPEC);

/**
 * 对外友好别名 → ST 原生字段名。
 * 读投影（projectWorldEntryList）输出 keys/secondaryKeys，写入对称兼容这些驼峰名，
 * 避免调用方按读回字段名回写时被静默忽略或判为非法字段。
 */
const WORLD_FIELD_ALIASES = {
    keys: 'key',
    primaryKeys: 'key',
    primaryKeywords: 'key',
    secondaryKeys: 'keysecondary',
    secondaryKey: 'keysecondary',
    secondaryKeywords: 'keysecondary',
};

export function canonicalWorldField(field) {
    const f = String(field ?? '').trim();
    return Object.prototype.hasOwnProperty.call(WORLD_FIELD_ALIASES, f) ? WORLD_FIELD_ALIASES[f] : f;
}

function invalidField(field, message) {
    return { ok: false, error: 'INVALID_ARGS', message: `世界书字段「${field}」${message}` };
}

function normalizeEnumValue(field, value, map, label) {
    const allowedNums = [...new Set(Object.values(map))];
    if (typeof value === 'number' && Number.isInteger(value)) {
        if (allowedNums.includes(value)) return { ok: true, value };
        return invalidField(field, `枚举值必须是 ${allowedNums.join('/')} 之一，或可读名称（${label}）。`);
    }
    const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (raw in map) return { ok: true, value: map[raw] };
    if (/^-?\d+$/.test(raw)) {
        const n = Number(raw);
        if (allowedNums.includes(n)) return { ok: true, value: n };
    }
    return invalidField(field, `取值无法识别：${String(value)}。可用名称：${Object.keys(map).filter((k) => !/^(before|after|depth|user)$/.test(k)).join('、')}（或数字 ${allowedNums.join('/')}）。`);
}

/**
 * 世界书单个字段值规范化（按 WORLD_ENTRY_SPEC 类型转换）。
 * 数组接受数组或逗号（含中文逗号）分隔串；枚举接受可读名或数字；
 * nullable* 字段接受 null / "default" / "global" 等表示跟随全局。
 */
export function normalizeWorldEntryField(field, value) {
    const canonical = canonicalWorldField(field);
    const type = WORLD_ENTRY_SPEC[canonical];
    if (!type) {
        return { ok: false, error: 'INVALID_ARGS', message: `不支持的世界书条目字段「${field}」。允许：${WORLD_ENTRY_FIELDS.join('、')}` };
    }

    // 可空类型：显式 null / 空串 / default 等 → null（跟随全局或清除定时效果）。
    if (type.startsWith('nullable') && (value === null || value === undefined || NULL_TOKENS.has(String(value).trim().toLowerCase()))) {
        return { ok: true, value: null };
    }

    switch (type) {
        case 'stringArray': {
            if (Array.isArray(value)) {
                return { ok: true, value: value.map((v) => String(v ?? '').trim()).filter(Boolean) };
            }
            const arr = String(value ?? '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
            return { ok: true, value: arr };
        }
        case 'bool': {
            if (typeof value === 'boolean') return { ok: true, value };
            const s = String(value).trim().toLowerCase();
            if (['true', '1', 'on', 'yes'].includes(s)) return { ok: true, value: true };
            if (['false', '0', 'off', 'no'].includes(s)) return { ok: true, value: false };
            return invalidField(field, '必须是布尔值 true/false。');
        }
        case 'nullableBool': {
            if (typeof value === 'boolean') return { ok: true, value };
            const s = String(value).trim().toLowerCase();
            if (['true', '1', 'on', 'yes'].includes(s)) return { ok: true, value: true };
            if (['false', '0', 'off', 'no'].includes(s)) return { ok: true, value: false };
            return invalidField(field, '必须是 true/false，或 null/default（跟随全局）。');
        }
        case 'int':
        case 'nonNegInt': {
            const n = Number(value);
            if (!Number.isFinite(n) || !Number.isInteger(n)) return invalidField(field, '必须是整数。');
            if (type === 'nonNegInt' && n < 0) return invalidField(field, '必须是 ≥ 0 的整数。');
            return { ok: true, value: n };
        }
        case 'nullableInt': {
            const n = Number(value);
            if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
                return invalidField(field, '必须是 ≥ 0 的整数，或 null/default（未设置/跟随全局）。');
            }
            return { ok: true, value: n };
        }
        case 'probability': {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > 100) return invalidField(field, '必须是 0~100 的数字（百分比）。');
            return { ok: true, value: n };
        }
        case 'nonNegNumber': {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0) return invalidField(field, '必须是 ≥ 0 的数字。');
            return { ok: true, value: n };
        }
        case 'logic':
            return normalizeEnumValue(field, value, WORLD_LOGIC_VALUES, '触发逻辑');
        case 'position':
            return normalizeEnumValue(field, value, WORLD_POSITION_VALUES, '插入位置');
        case 'role':
            return normalizeEnumValue(field, value, WORLD_ROLE_VALUES, '消息角色');
        case 'longString':
            return { ok: true, value: truncateChars(String(value ?? ''), 100000) };
        case 'string':
        default:
            return { ok: true, value: truncateChars(String(value ?? ''), 20000) };
    }
}

/**
 * 批量规范化世界书条目设置（仅包含 input 中显式提供且值非 undefined 的白名单字段）。
 * @returns {{ok:true, settings:Object} | {ok:false,error:string,message:string}}
 */
export function normalizeWorldEntrySettings(input) {
    const settings = {};
    if (!input || typeof input !== 'object') return { ok: true, settings };
    for (const [field, raw] of Object.entries(input)) {
        if (raw === undefined) continue;
        const canonical = canonicalWorldField(field);
        const result = normalizeWorldEntryField(canonical, raw);
        if (!result.ok) return result;
        settings[canonical] = result.value;
    }
    return { ok: true, settings };
}

/** 不参与条目字段收集的保留参数。 */
const WI_WRITE_RESERVED = new Set([
    'book', 'file', 'action', 'uid', 'field', 'value', 'fields', 'settings', 'createBookIfMissing',
]);

/** 合并平铺字段、fields 对象与 settings 对象（后者优先级更高），返回原始键值映射。 */
function collectEntryFieldInput(args = {}) {
    const merged = {};
    for (const [k, v] of Object.entries(args)) {
        if (WI_WRITE_RESERVED.has(k) || v === undefined) continue;
        const ck = canonicalWorldField(k);
        if (WORLD_ENTRY_SPEC[ck]) merged[ck] = v;
    }
    if (args.fields && typeof args.fields === 'object') Object.assign(merged, args.fields);
    if (args.settings && typeof args.settings === 'object') Object.assign(merged, args.settings);
    return merged;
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
        // key/content 既支持顶层参数，也支持放在 fields/settings 内。
        const input = collectEntryFieldInput(args);
        if (args.key !== undefined && input.key === undefined) input.key = args.key;
        if (args.content !== undefined && input.content === undefined) input.content = args.content;
        const keyRaw = input.key;
        const contentRaw = input.content;
        const keyArr = normalizeWorldEntryField('key', keyRaw ?? []);
        const content = contentRaw == null ? '' : String(contentRaw);
        const keyString = Array.isArray(keyRaw)
            ? keyRaw.map((v) => String(v ?? '').trim()).filter(Boolean).join(',')
            : String(keyRaw ?? '').trim();
        if ((!keyArr.value || keyArr.value.length === 0) && !content.trim()) {
            return { ok: false, error: 'INVALID_ARGS', message: '新建条目至少提供 key 或 content。' };
        }
        const settingsNorm = normalizeWorldEntrySettings(input);
        if (!settingsNorm.ok) return settingsNorm;
        return {
            ok: true, action, book, uid: null,
            key: keyString,
            content: truncateChars(content, 100000),
            settings: settingsNorm.settings,
        };
    }
    if (!uid) return { ok: false, error: 'INVALID_ARGS', message: `${action} 操作必须提供 uid（来自 st_world_info 或 st_world_entry_list）。` };
    if (action === 'delete') return { ok: true, action, book, uid };

    // update：兼容旧的单字段 field+value，也支持 fields/settings/平铺批量。
    const hasSingle = args.field !== undefined && args.field !== null && args.field !== ''
        && args.value !== undefined;
    if (hasSingle) {
        const field = String(args.field).trim();
        const fieldKey = canonicalWorldField(field);
        const norm = normalizeWorldEntryField(fieldKey, args.value);
        if (!norm.ok) return norm;
        // 若同时给了批量对象，合并（单字段先入，批量覆盖）。
        const merged = { [fieldKey]: args.value };
        const batch = collectEntryFieldInput(args);
        Object.assign(merged, batch);
        const all = normalizeWorldEntrySettings(merged);
        if (!all.ok) return all;
        return {
            ok: true, action, book, uid,
            field, value: all.settings[fieldKey],
            settings: all.settings,
        };
    }
    const input = collectEntryFieldInput(args);
    const settingsNorm = normalizeWorldEntrySettings(input);
    if (!settingsNorm.ok) return settingsNorm;
    if (Object.keys(settingsNorm.settings).length === 0) {
        return { ok: false, error: 'INVALID_ARGS', message: 'update 操作必须提供至少一个要更新的字段（field+value、fields 对象，或 position/depth/constant 等平铺参数）。' };
    }
    return { ok: true, action, book, uid, settings: settingsNorm.settings };
}

/** 投影单个世界书条目的高级设置（白名单内、宿主实际存储值；不含正文与关键词大字段）。 */
export function projectWorldEntrySettings(entry) {
    const settings = {};
    for (const field of WORLD_ENTRY_FIELDS) {
        if (field === 'key' || field === 'content' || field === 'comment') continue;
        if (Object.prototype.hasOwnProperty.call(entry, field) && entry[field] !== undefined) {
            settings[field] = entry[field];
        }
    }
    return settings;
}

/** 投影世界书条目列表（供 st_world_entry_list 只读工具）。 */
export function projectWorldEntryList(bookData, { limit = 200 } = {}) {
    if (!bookData || typeof bookData !== 'object' || !bookData.entries) {
        return { count: 0, entries: [] };
    }
    const entriesObj = bookData.entries;
    const list = Array.isArray(entriesObj) ? entriesObj : Object.values(entriesObj);
    const toStringArray = (v) => Array.isArray(v)
        ? v.map((x) => String(x ?? '')).filter(Boolean)
        : (v == null ? [] : String(v).split(/[,，]/).map((s) => s.trim()).filter(Boolean));
    const out = list.filter((e) => e && typeof e === 'object').map((e) => {
        const keys = toStringArray(e.key);
        const secondaryKeys = toStringArray(e.keysecondary);
        return {
            uid: e.uid ?? null,
            // 兼容旧投影：key 为逗号拼接字符串。
            key: keys.join(', '),
            keys,
            secondaryKeys,
            comment: String(e.comment ?? ''),
            contentPreview: truncateChars(String(e.content ?? ''), 200),
            contentLength: String(e.content ?? '').length,
            disabled: e.disable === true,
            constant: e.constant === true,
            selective: e.selective !== false,
            order: e.order ?? null,
            // 完整触发/注入设置（position/depth/role/probability/递归/冷却/分组/匹配范围等）。
            settings: projectWorldEntrySettings(e),
        };
    });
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

// ============ v0.19.0 设置写回（白名单命名空间 + 点路径深合并 + 敏感/原型防护） ============

/**
 * 允许结构化写回的设置命名空间。getContext() 已把 ST 内部对象映射为驼峰键，
 * hostKeys 同时保留旧下划线全局名，方便单测 mock 与旧版宿主。
 * extension 必须额外指定已存在的扩展子域（extension_settings.<key>），不自动造域。
 */
export const SETTINGS_WRITE_NAMESPACES = {
    chat: {
        hostKeys: ['chatCompletionSettings', 'oai_settings'],
        label: '聊天补全设置（Chat Completion / oai_settings）',
    },
    text: {
        hostKeys: ['textCompletionSettings', 'textgenerationwebui_settings'],
        label: '文本补全设置（Text Completion）',
    },
    power: {
        hostKeys: ['powerUserSettings', 'power_user'],
        label: '用户偏好设置（Power User Settings）',
    },
    extension: {
        hostKeys: ['extensionSettings', 'extension_settings'],
        label: '第三方/内置扩展设置（extension_settings）',
        childRequired: true,
    },
};

/** 禁止写入的路径段（原型污染）。 */
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 敏感键判定（按路径段，避免 v0.14 正则把 max_tokens 误判成 token）：
 * 命中密钥/口令/Cookie/凭证，或 access/auth/refresh/id token 类；复数 tokens 不拦。
 */
const SENSITIVE_SEGMENT_RE = /(api[_-]?key|apikey|secret|password|passwd|cookie|credential|authorization|private[_-]?key|(?:access|auth|refresh|id|session)[_-]?tokens?)$/i;

function isSensitiveSegment(segment) {
    return SENSITIVE_SEGMENT_RE.test(String(segment ?? ''));
}

/** 取 host 上第一个存在的命名空间对象。 */
export function resolveSettingsTarget(host, namespace, extensionKey = null) {
    const def = SETTINGS_WRITE_NAMESPACES[namespace];
    if (!def || !host || typeof host !== 'object') return null;
    let root = null;
    for (const key of def.hostKeys) {
        if (isPlainObject(host[key])) { root = host[key]; break; }
    }
    if (!root) return null;
    if (def.childRequired) {
        const child = extensionKey ? root[extensionKey] : undefined;
        return isPlainObject(child) ? child : null;
    }
    return root;
}

/** 值必须可 JSON 持久化：拒绝函数/Symbol/undefined/bigint/NaN/Infinity 与循环外的特殊对象。 */
function isJsonWritableValue(v) {
    if (v === null) return true;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return true;
    if (t === 'number') return Number.isFinite(v);
    if (t === 'function' || t === 'symbol' || t === 'undefined' || t === 'bigint') return false;
    if (Array.isArray(v)) return v.every(isJsonWritableValue);
    if (isPlainObject(v)) return Object.values(v).every(isJsonWritableValue);
    return false;
}

/**
 * 把嵌套更新对象展开为叶子路径。嵌套普通对象递归（深合并）；
 * 数组/null/标量视为整体替换的叶子；键本身允许点路径（"a.b"）。
 */
function expandUpdateLeaves(updates, prefix = [], out = []) {
    for (const [rawKey, value] of Object.entries(updates)) {
        const keySegments = String(rawKey).split('.').map((s) => s.trim()).filter(Boolean);
        const segments = [...prefix, ...keySegments];
        if (isPlainObject(value) && Object.keys(value).length > 0) {
            expandUpdateLeaves(value, segments, out);
        } else {
            // 空对象 {} 无可展开叶子，按「无更新」忽略（避免误整体清空对象）。
            if (isPlainObject(value) && Object.keys(value).length === 0) continue;
            out.push({ segments, value });
        }
    }
    return out;
}

/** 安全克隆旧值用于审计回显；不可序列化时退化为字符串描述。 */
function auditClone(value) {
    if (value === undefined) return undefined;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return String(value);
    }
}

/** 限制审计值体积：字符串/JSON 超长截断并标注原始大小。 */
function previewAuditValue(value, maxChars = 600) {
    if (value === undefined) return undefined;
    let text;
    if (typeof value === 'string') text = value;
    else {
        try { text = JSON.stringify(value); } catch { text = String(value); }
    }
    if (text.length <= maxChars) return value;
    return { __truncated: true, chars: text.length, preview: `${text.slice(0, maxChars)}…` };
}

/**
 * 校验并规划一次设置写入（纯函数，不触碰目标对象）。
 * 先全量校验、再由 applySettingsWritePlan 做路径可达性预检与写入，保证非法请求零副作用。
 *
 * @param {object} args 工具入参
 * @param {string} args.namespace chat|text|power|extension
 * @param {string} [args.extension] namespace=extension 时的扩展子域键
 * @param {object} args.values 嵌套对象或点路径键值（深合并到目标，数组整体替换）
 * @returns {{ok:true,namespace,extensionKey,leaves:Array<{path:string,segments:string[],value:*}>} |
 *           {ok:false,error:string,message:string}}
 */
export function normalizeSettingsWriteArgs(args = {}) {
    const namespace = String(args.namespace ?? '').trim();
    if (!SETTINGS_WRITE_NAMESPACES[namespace]) {
        return {
            ok: false,
            error: 'INVALID_SETTINGS_NAMESPACE',
            message: `未知设置命名空间「${namespace}」。可选：${Object.keys(SETTINGS_WRITE_NAMESPACES).join('、')}。`,
        };
    }

    let extensionKey = null;
    if (SETTINGS_WRITE_NAMESPACES[namespace].childRequired) {
        extensionKey = String(args.extension ?? args.extensionKey ?? args.domain ?? '').trim();
        if (!extensionKey) {
            return {
                ok: false,
                error: 'EXTENSION_KEY_REQUIRED',
                message: '写入 extension 命名空间时必须提供 extension（extension_settings 下的扩展子域键，如 regex、quickReply）。',
            };
        }
        if (FORBIDDEN_PATH_SEGMENTS.has(extensionKey) || /[.\s]/.test(extensionKey) || extensionKey.length > 80) {
            return { ok: false, error: 'INVALID_EXTENSION_KEY', message: `非法扩展子域键「${extensionKey}」。` };
        }
    }

    let updates = args.values ?? args.updates ?? args.settings;
    if (typeof updates === 'string') {
        const text = updates.trim();
        if (!text) return { ok: false, error: 'INVALID_ARGS', message: 'values 不能为空。' };
        try { updates = JSON.parse(text); } catch (err) {
            return { ok: false, error: 'INVALID_JSON', message: `values 不是合法 JSON：${err.message}` };
        }
    }
    if (!isPlainObject(updates)) {
        return { ok: false, error: 'INVALID_ARGS', message: 'values 必须是对象（嵌套键值或点路径键值）。' };
    }

    const leaves = expandUpdateLeaves(updates);
    if (leaves.length === 0) {
        return { ok: false, error: 'EMPTY_UPDATES', message: '没有可写入的设置叶子（空对象或仅含空嵌套对象）。' };
    }
    if (leaves.length > 200) {
        return { ok: false, error: 'TOO_MANY_UPDATES', message: `单次最多写入 200 个叶子设置项，当前 ${leaves.length} 个，请分批。` };
    }

    const pathSet = new Set();
    for (const leaf of leaves) {
        const { segments, value } = leaf;
        if (!segments.length) {
            return { ok: false, error: 'INVALID_SETTING_PATH', message: '存在空设置路径。' };
        }
        for (const seg of segments) {
            if (!seg || typeof seg !== 'string') {
                return { ok: false, error: 'INVALID_SETTING_PATH', message: '设置路径段必须是非空字符串。' };
            }
            if (seg.length > 80 || /[\s]/.test(seg)) {
                return { ok: false, error: 'INVALID_SETTING_PATH', message: `设置路径段「${seg}」过长或含空白。` };
            }
            if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
                return { ok: false, error: 'FORBIDDEN_PATH', message: `禁止写入原型链路径段「${seg}」。` };
            }
            if (isSensitiveSegment(seg)) {
                return {
                    ok: false,
                    error: 'SENSITIVE_SETTING_FORBIDDEN',
                    message: `出于安全考虑，插件不允许通过工具写入敏感字段「${segments.join('.')}」（API 密钥/口令/Cookie/凭证等）；请在酒馆界面或密钥管理中手动配置。`,
                };
            }
        }
        if (!isJsonWritableValue(value)) {
            return {
                ok: false,
                error: 'INVALID_SETTING_VALUE',
                message: `设置「${segments.join('.')}」的值必须是 JSON 兼容的标量/数组/对象（有限数字、字符串、布尔、null），不能是函数、undefined、Symbol 或非有限数字。`,
            };
        }
        const path = segments.join('.');
        if (pathSet.has(path)) {
            return { ok: false, error: 'DUPLICATE_SETTING_PATH', message: `设置路径「${path}」在同一次更新中重复，请合并为一个值。` };
        }
        pathSet.add(path);
    }

    // 前缀冲突：同批中 P 已是叶子（标量/数组），又要写 P.Q 子键。
    for (const path of pathSet) {
        const segs = path.split('.');
        for (let i = 1; i < segs.length; i += 1) {
            const ancestor = segs.slice(0, i).join('.');
            if (pathSet.has(ancestor)) {
                return {
                    ok: false,
                    error: 'SETTING_PATH_CONFLICT',
                    message: `路径冲突：「${ancestor}」被整体赋值，同时又要写入其子键「${path}」；请二选一（整体替换或只写子键）。`,
                };
            }
        }
    }

    return {
        ok: true,
        namespace,
        extensionKey,
        leaves: leaves.map((l) => ({ path: l.segments.join('.'), segments: l.segments, value: l.value })),
    };
}

/**
 * 在真实设置对象上应用写入计划。两遍：先只读下钻确认所有中间节点是对象
 * （缺失节点允许稍后创建），全部通过后再统一赋值，避免中途类型冲突造成部分写入。
 * 数组与标量叶子整体替换；嵌套对象已在规划阶段展开为叶子，因此等价于递归深合并。
 *
 * @returns {{ok:true,changed:Array<{path,before,after}>} | {ok:false,error,message,path?}}
 */
export function applySettingsWritePlan(target, leaves) {
    if (!isPlainObject(target)) {
        return { ok: false, error: 'SETTINGS_TARGET_UNAVAILABLE', message: '目标设置对象不存在或不是普通对象。' };
    }

    // 第一遍：路径可达性预检（不修改 target）。
    for (const leaf of leaves) {
        let cur = target;
        for (let i = 0; i < leaf.segments.length - 1; i += 1) {
            const key = leaf.segments[i];
            const next = cur[key];
            if (next === undefined || next === null) continue; // 写入时会创建 {}
            if (!isPlainObject(next)) {
                const prefix = leaf.segments.slice(0, i + 1).join('.');
                return {
                    ok: false,
                    error: 'SETTING_PATH_CONFLICT',
                    path: leaf.path,
                    message: `无法写入「${leaf.path}」：中间键「${prefix}」当前是 ${Array.isArray(next) ? '数组' : typeof next} 而非对象。若要整体替换它，请直接写「${prefix}」而不是其子键。`,
                };
            }
            cur = next;
        }
    }

    // 第二遍：实际写入。
    const changed = [];
    for (const leaf of leaves) {
        let cur = target;
        for (let i = 0; i < leaf.segments.length - 1; i += 1) {
            const key = leaf.segments[i];
            if (cur[key] === undefined || cur[key] === null || !isPlainObject(cur[key])) {
                cur[key] = {};
            }
            cur = cur[key];
        }
        const lastKey = leaf.segments[leaf.segments.length - 1];
        const before = auditClone(cur[lastKey]);
        cur[lastKey] = leaf.value;
        changed.push({
            path: leaf.path,
            before: previewAuditValue(before),
            after: previewAuditValue(auditClone(leaf.value)),
        });
    }
    return { ok: true, changed };
}

// ============ v0.19.0 斜杠命令发现（SlashCommandParser 投影） ============

/** 把单个参数枚举值（SlashCommandEnumValue 或原始值）投影为字符串。 */
function projectEnumValue(v) {
    if (v && typeof v === 'object') return String(v.value ?? v.name ?? v.label ?? '');
    return String(v);
}

/**
 * 枚举 ST 已注册斜杠命令，供模型在执行 st_slash 前发现命令与参数。
 * 兼容 ST 1.19 的静态 commands 对象、Map、数组等容器形态；按主名去重（别名指向同一命令）。
 *
 * @param {object} parser getContext().SlashCommandParser
 * @param {{filter?:string,limit?:number}} [opts]
 */
export function projectSlashCommands(parser, opts = {}) {
    if (!parser || (typeof parser !== 'object' && typeof parser !== 'function')) {
        return { available: false, total: 0, count: 0, commands: [] };
    }
    const container = parser.commands ?? parser.commandList ?? parser.registry ?? null;
    let raw = [];
    if (container instanceof Map) {
        raw = [...container.values()];
    } else if (Array.isArray(container)) {
        raw = container;
    } else if (isPlainObject(container) || (typeof container === 'function' && isPlainObject(container.commands))) {
        raw = Object.values(container);
    }

    const filter = String(opts.filter ?? opts.query ?? '').trim().toLowerCase();
    const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
    const byName = new Map();

    for (const cmd of raw) {
        if (!cmd || typeof cmd !== 'object') continue;
        const name = String(cmd.name ?? '').trim();
        if (!name || byName.has(name)) continue;

        const aliases = Array.isArray(cmd.aliases)
            ? [...new Set(cmd.aliases.map((a) => String(a)).filter((a) => a && a !== name))]
            : [];
        const help = truncateChars(String(cmd.helpString ?? cmd.help ?? cmd.description ?? ''), 400);
        const usage = truncateChars(String(cmd.usage ?? cmd.usageString ?? ''), 300);

        let namedArgs = [];
        if (Array.isArray(cmd.namedArgumentList)) {
            namedArgs = cmd.namedArgumentList.map((a) => {
                if (!a || typeof a !== 'object') return null;
                const argName = String(a.name ?? '').trim();
                if (!argName) return null;
                const item = {
                    name: argName,
                    required: a.isRequired === true || a.required === true,
                    description: truncateChars(String(a.description ?? a.helpString ?? ''), 160),
                };
                if (a.defaultValue !== undefined && a.defaultValue !== null) item.defaultValue = a.defaultValue;
                if (Array.isArray(a.enumList) && a.enumList.length) {
                    item.enum = a.enumList.map(projectEnumValue).filter(Boolean).slice(0, 30);
                }
                return item;
            }).filter(Boolean);
        }

        let positional = null;
        if (Array.isArray(cmd.unnamedArgumentList) && cmd.unnamedArgumentList.length) {
            positional = cmd.unnamedArgumentList.map((a) => ({
                description: truncateChars(String(a?.description ?? ''), 160),
                required: a?.isRequired === true || a?.required === true,
            }));
        } else if (cmd.splitUnnamedArgument === true) {
            positional = { variadic: true, count: cmd.splitUnnamedArgumentCount ?? null };
        }

        const item = { name, aliases, help, usage, namedArgs };
        if (positional) item.positional = positional;

        if (filter) {
            const haystack = [name, ...aliases, help, usage].join(' ').toLowerCase();
            if (!haystack.includes(filter)) continue;
        }
        byName.set(name, item);
    }

    const sorted = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    const total = sorted.length;
    const commands = sorted.slice(0, limit);
    return {
        available: true,
        filter: filter || null,
        total,
        count: commands.length,
        truncated: total > commands.length,
        commands,
    };
}

// ============ v0.20.0 聊天操控补全：swipe 档位 / 会话文件 / 系统旁白 ============

const SWIPE_PREVIEW_CHARS = 200;
const CHAT_FILE_NAME_MAX = 200;

function messageText(m) {
    return String(m?.mes ?? m?.message ?? '');
}

function baseNamePosix(name) {
    // 会话文件名不允许携带目录；这里仅用于比较时取最后一段，兼容 / 与 \。
    return String(name ?? '').split(/[\\/]/).pop();
}

/** 去掉末尾 .jsonl 扩展名（大小写不敏感）并 trim，得到会话 stem。 */
export function chatFileStem(name) {
    return baseNamePosix(name).trim().replace(/\.jsonl$/i, '');
}

/** 两个会话标识（file_name 或 file_id/stem）是否指向同一聊天文件。 */
export function isSameChatFile(a, b) {
    const sa = chatFileStem(a).toLowerCase();
    const sb = chatFileStem(b).toLowerCase();
    return !!sa && !!sb && sa === sb;
}

/**
 * 校验并归一会话文件名参数。拒绝路径分隔符 / NUL / 父目录段，防止越权读写聊天目录；
 * 后端 sanitize-filename 与 isPathUnderParent 还会再兜底一次。
 * 返回 { ok, file, stem }：file 为去目录后的原始文件名，stem 为去扩展名形式。
 */
export function normalizeChatFileName(name) {
    const raw = String(name ?? '').trim();
    if (!raw) {
        return { ok: false, error: 'INVALID_ARGS', message: '会话文件名（file 或 fileName）必填。' };
    }
    if (raw.length > CHAT_FILE_NAME_MAX) {
        return { ok: false, error: 'INVALID_ARGS', message: `会话文件名过长（上限 ${CHAT_FILE_NAME_MAX} 字符）。` };
    }
    if (raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
        return { ok: false, error: 'INVALID_CHAT_FILE_NAME', message: '会话文件名不能包含路径分隔符或目录，只允许单个聊天文件名。' };
    }
    if (raw === '..' || raw === '.') {
        return { ok: false, error: 'INVALID_CHAT_FILE_NAME', message: '非法会话文件名。' };
    }
    const stem = chatFileStem(raw);
    if (!stem) {
        return { ok: false, error: 'INVALID_CHAT_FILE_NAME', message: '会话文件名去掉 .jsonl 后不能为空。' };
    }
    return { ok: true, file: raw, stem };
}

/**
 * 投影 swipe（多回复档位）信息。
 *  - 不传 messageId：列出所有拥有多个档位的消息（默认跳过系统消息）；
 *  - 传 messageId：只投影该消息（即使只有 1 档），用于切换/删除前核对。
 * includePreviews=true 时回传每一档的短预览（默认仅当前正文预览，避免大 payload）。
 */
export function projectSwipeList(chat, args = {}) {
    const arr = Array.isArray(chat) ? chat : [];
    const includeSystem = args.includeSystem === true;
    const includePreviews = args.includePreviews === true;
    const previewChars = Math.min(1000, Math.max(40, Number(args.previewChars) || SWIPE_PREVIEW_CHARS));

    const summarize = (m, i) => {
        const swipes = Array.isArray(m.swipes) ? m.swipes : null;
        const count = swipes ? swipes.length : 1;
        const rawCurrent = Number(m.swipe_id);
        const current = swipes
            ? (Number.isInteger(rawCurrent) ? Math.min(Math.max(rawCurrent, 0), count - 1) : 0)
            : 0;
        const item = {
            id: i,
            name: typeof m?.name === 'string' && m.name ? m.name : (m?.is_user === true ? '用户' : '助手'),
            isUser: m?.is_user === true,
            isSystem: m?.is_system === true || m?.isSystem === true,
            swipeCount: count,
            currentSwipe: current,
            preview: truncateChars(messageText(m), previewChars),
        };
        if (includePreviews && swipes) {
            item.swipes = swipes.map((text, index) => ({
                index,
                current: index === current,
                preview: truncateChars(String(text ?? ''), previewChars),
            }));
        }
        return item;
    };

    if (args.messageId !== undefined && args.messageId !== null && args.messageId !== '') {
        const id = Number(args.messageId);
        if (!Number.isInteger(id) || id < 0) {
            return { error: 'INVALID_ARGS', message: 'messageId 必须是非负整数（消息下标，来自 st_chat_list/st_swipe_list）。' };
        }
        const m = arr[id];
        if (!m || typeof m !== 'object') {
            return { error: 'ST_MESSAGE_NOT_FOUND', message: `消息 id ${id} 不存在。` };
        }
        return { count: 1, messages: [summarize(m, id)] };
    }

    const out = [];
    arr.forEach((m, i) => {
        if (!m || typeof m !== 'object') return;
        if (!includeSystem && (m.is_system === true || m.isSystem === true)) return;
        // 仅列出真正存在多档位的消息，单档消息没有 swipe 操作意义。
        if (Array.isArray(m.swipes) && m.swipes.length > 1) out.push(summarize(m, i));
    });
    const limit = Math.min(200, Math.max(1, Number(args.limit) || 100));
    return { count: Math.min(out.length, limit), total: out.length, messages: out.slice(-limit) };
}

/**
 * 校验 swipe 切换/删除目标。
 * @param {object} args {id, swipe|index}
 * @param {Array} chat 当前聊天数组
 * @param {{requireMultiple?:boolean}} opts requireMultiple=true（删除）时拒绝只剩一档的消息。
 * @returns 成功 {ok:true,id,index,current,count,wasCurrent,direction,noop}；失败 {ok:false,error,message}
 */
export function normalizeSwipeTarget(args = {}, chat, opts = {}) {
    const arr = Array.isArray(chat) ? chat : null;
    if (!arr) return { ok: false, error: 'ST_CHAT_UNAVAILABLE', message: '当前没有可操作的聊天数据。' };

    const id = Number(args.id ?? args.messageId);
    if (!Number.isInteger(id) || id < 0) {
        return { ok: false, error: 'INVALID_ARGS', message: '参数 id 必须是非负整数（消息下标）。' };
    }
    const message = arr[id];
    if (!message || typeof message !== 'object') {
        return { ok: false, error: 'ST_MESSAGE_NOT_FOUND', message: `消息 id ${id} 不存在。` };
    }
    const swipes = Array.isArray(message.swipes) ? message.swipes : null;
    if (!swipes || swipes.length === 0) {
        return { ok: false, error: 'ST_SWIPE_NOT_AVAILABLE', message: `消息 #${id} 没有可切换/删除的回复档位（swipes）。` };
    }

    const index = Number(args.swipe ?? args.index ?? args.swipeId);
    if (!Number.isInteger(index) || index < 0) {
        return { ok: false, error: 'INVALID_ARGS', message: '参数 swipe（目标档位下标）必须是非负整数。' };
    }
    if (index >= swipes.length) {
        return {
            ok: false,
            error: 'ST_SWIPE_INDEX_OUT_OF_RANGE',
            message: `消息 #${id} 只有 ${swipes.length} 档（下标 0–${swipes.length - 1}），请求的档位 ${index} 越界。`,
        };
    }

    const rawCurrent = Number(message.swipe_id);
    const current = Number.isInteger(rawCurrent)
        ? Math.min(Math.max(rawCurrent, 0), swipes.length - 1)
        : 0;

    if (opts.requireMultiple && swipes.length <= 1) {
        return {
            ok: false,
            error: 'ST_SWIPE_LAST_FORBIDDEN',
            message: `消息 #${id} 只剩最后一档，不能单独删除档位；若要删除整条消息请改用 st_message_delete。`,
        };
    }

    return {
        ok: true,
        id,
        index,
        current,
        count: swipes.length,
        wasCurrent: index === current,
        noop: index === current,
        // ST swipe() 的方向仅决定切换动画；forceSwipeId 存在时不会按方向增减，也不会越界触发生成。
        direction: index < current ? 'left' : 'right',
    };
}

/**
 * 把 /api/characters/chats 的返回归一为会话文件摘要。
 * simple 模式：[{file_name,file_id}]；完整模式可能额外带 message_count 等，存在才透传。
 */
export function projectChatFiles(files, currentChatId = null) {
    const arr = Array.isArray(files) ? files : [];
    const currentStem = currentChatId ? chatFileStem(currentChatId).toLowerCase() : null;
    return arr
        .filter((f) => f && typeof f === 'object' && f.file_name)
        .map((f) => {
            const fileName = String(f.file_name);
            const fileId = String(f.file_id ?? chatFileStem(fileName));
            const item = {
                fileName,
                fileId,
                current: currentStem ? fileId.toLowerCase() === currentStem : false,
            };
            if (Number.isFinite(Number(f.message_count))) item.messageCount = Number(f.message_count);
            if (typeof f.last_mes === 'string' && f.last_mes) item.lastMessagePreview = truncateChars(f.last_mes, 160);
            return item;
        });
}

/** 校验打开会话入参（openCharacterChat 需要不带扩展名的 stem）。 */
export function normalizeChatOpenArgs(args = {}) {
    const norm = normalizeChatFileName(args.file ?? args.fileName ?? args.name ?? args.chat);
    if (!norm.ok) return norm;
    return { ok: true, stem: norm.stem, fileName: norm.file };
}

/** 校验删除会话入参（/api/chats/delete 接受带或不带 .jsonl 的 chatfile）。 */
export function normalizeChatDeleteArgs(args = {}) {
    const norm = normalizeChatFileName(args.file ?? args.fileName ?? args.name ?? args.chat);
    if (!norm.ok) return norm;
    // 优先传磁盘真实文件名（带 .jsonl）；若调用方只给 stem，则交由后端自动补扩展名。
    const chatfile = /\.jsonl$/i.test(norm.file) ? norm.file : norm.stem;
    return { ok: true, chatfile, stem: norm.stem, fileName: norm.file };
}

/** 校验插入系统旁白入参；type 限定为会落盘且语义明确的系统消息模板。 */
export function normalizeSystemMessageArgs(args = {}) {
    const text = String(args.text ?? args.content ?? args.message ?? '').trim();
    if (!text) {
        return { ok: false, error: 'INVALID_ARGS', message: '参数 text（旁白内容）必填且为非空字符串。' };
    }
    const allowed = ['narrator', 'comment', 'generic'];
    const type = String(args.type ?? args.kind ?? 'narrator').trim().toLowerCase();
    if (!allowed.includes(type)) {
        return {
            ok: false,
            error: 'INVALID_SYSTEM_MESSAGE_TYPE',
            message: `type 只支持 ${allowed.join(' / ')}（narrator=旁白叙事，comment=注释，generic=通用系统消息）。`,
        };
    }
    return { ok: true, type, text: truncateChars(text, 20000) };
}

/**
 * 按 ST 1.19 官方 sendNarratorMessage / sendCommentMessage 的落盘结构构造一条系统消息。
 *
 * 关键事实（真机核对 public/scripts/system-messages.js 与 slash-commands.js）：
 * - narrator 并不是 is_system 消息，而是 `is_system:false` + `extra.type:'narrator'`，
 *   渲染/上下文都靠 extra.type 识别；
 * - ST 的 sendSystemMessage(type) 只支持 help/welcome/generic/empty 等在 initSystemMessages
 *   注册过模板的类型，映射表里没有 narrator/comment；对这两类调用会让
 *   getSystemMessageByType 返回 undefined，进而 chat.push(undefined) 后 addOneMessage
 *   抛 “Cannot read properties of undefined (reading 'is_user')”。
 * 因此 narrator/comment/generic 统一由本函数构造，再由工具层走 push→渲染→saveChat。
 *
 * @param {'narrator'|'comment'|'generic'} type
 * @param {string} text 已归一化的正文
 * @param {{name?:string, forceAvatar?:string|null, now?:number, sendDate?:string, genId?:number}} [identity]
 * @returns {object} 可直接 push 进 chat 的消息对象
 */
export function buildSystemChatMessage(type, text, identity = {}) {
    const now = Number.isFinite(identity.now) ? identity.now : Date.now();
    const sendDate = (typeof identity.sendDate === 'string' && identity.sendDate.trim())
        ? identity.sendDate
        : new Date(now).toISOString();
    const name = (typeof identity.name === 'string' && identity.name.trim())
        ? identity.name.trim()
        : 'System';
    const forceAvatar = (typeof identity.forceAvatar === 'string' && identity.forceAvatar.trim())
        ? identity.forceAvatar.trim()
        : null;

    const message = {
        name,
        is_user: false,
        send_date: sendDate,
        mes: String(text ?? ''),
        extra: {
            gen_id: Number.isFinite(identity.genId) ? identity.genId : now,
            api: 'st-dsh',
            model: 'st-dsh',
        },
    };
    if (forceAvatar) message.force_avatar = forceAvatar;

    if (type === 'narrator') {
        // 与官方一致：普通消息身份 + narrator 标记，而非 is_system。
        message.is_system = false;
        message.extra.type = 'narrator';
        message.extra.bias = null;
        message.extra.isSmallSys = false;
    } else if (type === 'comment') {
        message.is_system = true;
        message.extra.type = 'comment';
        message.extra.isSmallSys = false;
    } else {
        message.is_system = true;
        message.extra.type = 'generic';
        message.extra.swipeable = false;
        message.extra.isSmallSys = false;
    }
    return message;
}
