// src/dsh/st-chat-import-read.js
// v0.28.0 历史会话导入（multipart POST /api/chats/import）结构化纯函数层。
// 官方事实（ST 1.19，src/endpoints/chats.js:771-870 + public/scripts/chat-backups.js:98-114）：
//  - 端点 POST /api/chats/import，multer 单文件字段名 avatar（前端 formData.set('avatar', file)）；
//    表单字段：file_type('jsonl'|'json')、avatar(文件)、avatar_url(目标角色 avatar，可带 .png，服务端 replace)、
//    user_name、character_name（服务端 sanitize；character_name 同时用作落盘文件名前缀）。
//  - 服务端先过 validateAvatarUrlMiddleware 与 isPathUnderParent(chats/<avatar 去 .png>) 防路径穿越；
//    jsonl：首行 JSON 必须含 user_name / name / chat_metadata 之一（chats.js:839），否则返回 {error:true}；
//      经 flattenChubChat 后写入 `<characterName> - <humanizedDateTime> imported.jsonl`（总是新建，不覆盖既有会话）。
//    json：识别外部备份格式 savedsettings(Kobold Lite) / histories(CAI Tools) / data_visible(oobabooga) /
//      messages(Agnai) / type==='risuChat'(RisuAI)，转换为 jsonl 后同样落盘；未知格式 {error:true}。
//  - 成功响应 { res:true, fileNames:string[] }；失败为 HTTP 400 或 HTTP 200 但 body {error:true}。
//  - 导入后服务端【不自动打开】；前端 chat-backups 仅 displayPastChats(fileNames) 刷新列表。
//    本工具 open:true 时由执行器另调 host.openCharacterChat(fileId)。
// 安全：内容大小上限、上传文件名 basename 化、avatar 只来自宿主角色清单（不接受任意路径）；执行器走 high 审批。
// 本层只做校验、计划与响应投影，不触碰宿主状态、不发起请求。

export const CHAT_IMPORT_FORMATS = ['jsonl', 'json'];

// 模型经工具参数传入会话全文，2MB 足以覆盖常见小/中会话；超大文件应走酒馆界面文件选择。
export const CHAT_IMPORT_MAX_BYTES = 2_000_000;
export const CHAT_IMPORT_MAX_NAME = 120;
export const CHAT_IMPORT_MAX_CHAR_NAME = 80;
export const CHAT_IMPORT_MAX_USER_NAME = 80;

// 复刻 chats.js:839 的首行头字段判定（三选一）。
export const CHAT_IMPORT_JSONL_HEADER_KEYS = ['user_name', 'name', 'chat_metadata'];

// 复刻 chats.js:800-809 的外部 json 备份格式识别顺序（savedsettings 优先）。
// key 为对外稳定逻辑名；match 为官方判定字段（risu 特殊：type === 'risuChat'）。
export const CHAT_IMPORT_JSON_SOURCE_FORMATS = [
    { key: 'koboldlite', match: 'savedsettings', label: 'Kobold Lite' },
    { key: 'cai', match: 'histories', label: 'CAI Tools' },
    { key: 'ooba', match: 'data_visible', label: 'oobabooga' },
    { key: 'agnai', match: 'messages', label: 'Agnai' },
    { key: 'risu', match: 'type', label: 'RisuAI' },
];

function fail(error, message) {
    return { ok: false, error, message };
}

function cleanName(value, max) {
    // 去路径分隔、控制字符与首尾空白；服务端还会 sanitize，这里仅做客户端预览/表单清洗。
    return String(value ?? '')
        .replace(/[\\/\x00-\x1f\x7f]/g, '_')
        .replace(/\.\.+/g, '_')
        .trim()
        .slice(0, max);
}

/** ST 宏占位符（如 {{user}}）不是真实用户名/角色名，视为空以回退内置默认。 */
function isMacroPlaceholder(value) {
    return /^\s*\{\{[\s\S]*\}\}\s*$/.test(String(value ?? ''));
}

function cleanDisplayName(value, max) {
    const cleaned = cleanName(value, max);
    return cleaned && !isMacroPlaceholder(cleaned) ? cleaned : '';
}

/**
 * 规范化上传文件名：只保留 basename、去控制字符/穿越序列、限长；无扩展名时补 .jsonl。
 * @param {string} name 原始文件名（可能含路径）
 * @returns {{name:string, ext:string}}
 */
export function normalizeImportFileName(name) {
    let base = String(name ?? '')
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/[\x00-\x1f\x7f]/g, '_')
        .replace(/\.\.+/g, '_')
        .trim();
    if (!base || base === '.' || base === '..') base = 'imported.jsonl';
    if (base.length > CHAT_IMPORT_MAX_NAME) {
        const dot = base.lastIndexOf('.');
        if (dot > 0 && base.length - dot <= 10) {
            base = base.slice(0, CHAT_IMPORT_MAX_NAME - (base.length - dot)) + base.slice(dot);
        } else {
            base = base.slice(0, CHAT_IMPORT_MAX_NAME);
        }
    }
    const lower = base.toLowerCase();
    let ext = '';
    if (lower.endsWith('.jsonl')) ext = 'jsonl';
    else if (lower.endsWith('.json')) ext = 'json';
    if (!ext) {
        base = `${base}.jsonl`;
        ext = 'jsonl';
    }
    return { name: base, ext };
}

/** 显式 file_type 归一；非法返回 null。 */
export function normalizeImportFormat(explicit) {
    const v = String(explicit ?? '').trim().toLowerCase();
    if (!v) return null;
    return CHAT_IMPORT_FORMATS.includes(v) ? v : null;
}

/**
 * 决定导入格式：显式参数优先，其次文件名扩展名，最后默认 jsonl（与前端仅支持 jsonl 一致，
 * 但本工具额外接受 json 外部备份）。
 */
export function detectImportFormat(fileName, explicit) {
    const forced = normalizeImportFormat(explicit);
    if (forced) return forced;
    const { ext } = normalizeImportFileName(fileName);
    if (ext === 'json') return 'json';
    return 'jsonl';
}

function byteLength(content) {
    try {
        return new TextEncoder().encode(String(content)).length;
    } catch {
        return String(content).length;
    }
}

/**
 * 宽松统计 jsonl 消息行（仅用于预览，不阻断导入：服务端 jsonl 分支原样复制文件，不解析后续行）。
 * @returns {{totalLines:number, parsedLines:number, messageLines:number, userMessages:number,
 *   assistantMessages:number, systemMessages:number, badLines:number[], header:object|null}}
 */
export function summarizeJsonl(content, userName = '') {
    const lines = String(content).split(/\r?\n/);
    const stats = {
        totalLines: lines.length,
        parsedLines: 0,
        messageLines: 0,
        userMessages: 0,
        assistantMessages: 0,
        systemMessages: 0,
        badLines: [],
        header: null,
    };
    for (let i = 0; i < lines.length; i += 1) {
        const raw = lines[i];
        if (!raw.trim()) continue;
        let obj = null;
        try {
            obj = JSON.parse(raw);
            stats.parsedLines += 1;
        } catch {
            if (i > 0) stats.badLines.push(i + 1); // 首行头单独严格校验，这里只统计后续行
            continue;
        }
        if (i === 0) {
            stats.header = obj;
            continue;
        }
        if (!obj || typeof obj !== 'object') continue;
        const mes = typeof obj.mes === 'string' ? obj.mes : '';
        if (!mes.trim()) continue;
        stats.messageLines += 1;
        if (obj.is_system === true) {
            stats.systemMessages += 1;
        } else if (obj.is_user === true || (userName && obj.name === userName)) {
            stats.userMessages += 1;
        } else {
            stats.assistantMessages += 1;
        }
    }
    return stats;
}

/**
 * 严格校验 jsonl 会话内容（对齐 chats.js:833-842）。
 * 首行必须是可解析 JSON 对象，且含 user_name / name / chat_metadata 之一。
 */
export function validateJsonlChat(content, userName = '') {
    const text = String(content ?? '');
    const firstLine = text.split(/\r?\n/)[0] ?? '';
    if (!firstLine.trim()) {
        return fail('CHAT_IMPORT_JSONL_HEADER_INVALID', 'jsonl 首行必须是会话头 JSON（含 user_name/name/chat_metadata），当前首行为空。');
    }
    let header = null;
    try {
        header = JSON.parse(firstLine);
    } catch (err) {
        return fail('CHAT_IMPORT_JSONL_HEADER_INVALID', `jsonl 首行不是合法 JSON：${String(err?.message || err).slice(0, 160)}`);
    }
    if (!header || typeof header !== 'object' || Array.isArray(header)) {
        return fail('CHAT_IMPORT_JSONL_HEADER_INVALID', 'jsonl 首行必须是 JSON 对象。');
    }
    const hasHeaderKey = CHAT_IMPORT_JSONL_HEADER_KEYS.some((k) => header[k] !== undefined);
    if (!hasHeaderKey) {
        return fail('CHAT_IMPORT_JSONL_HEADER_MISSING', 'jsonl 首行缺少 user_name / name / chat_metadata 任一字段，酒馆会拒绝导入。');
    }
    const stats = summarizeJsonl(text, userName);
    const warnings = [];
    if (stats.badLines.length) {
        warnings.push(`第 ${stats.badLines.slice(0, 10).join('、')} 行不是合法 JSON（酒馆 jsonl 导入原样落盘，仅提示，不阻断）。`);
    }
    if (stats.messageLines === 0) {
        warnings.push('未在后续行检测到非空 mes 消息，导入后可能是空会话。');
    }
    return { ok: true, format: 'jsonl', header, stats, warnings };
}

/** 识别外部 json 备份格式（对齐 chats.js:800-809）；无法识别返回 null。 */
export function detectJsonSourceFormat(jsonData) {
    if (!jsonData || typeof jsonData !== 'object' || Array.isArray(jsonData)) return null;
    if (jsonData.savedsettings !== undefined) return CHAT_IMPORT_JSON_SOURCE_FORMATS[0];
    if (Array.isArray(jsonData.histories)) return CHAT_IMPORT_JSON_SOURCE_FORMATS[1];
    if (Array.isArray(jsonData.data_visible)) return CHAT_IMPORT_JSON_SOURCE_FORMATS[2];
    if (Array.isArray(jsonData.messages)) return CHAT_IMPORT_JSON_SOURCE_FORMATS[3];
    if (jsonData.type === 'risuChat') return CHAT_IMPORT_JSON_SOURCE_FORMATS[4];
    return null;
}

/** 校验 json 外部备份：必须可解析且命中五种已知格式之一。 */
export function validateJsonChat(content) {
    const text = String(content ?? '');
    let jsonData = null;
    try {
        jsonData = JSON.parse(text);
    } catch (err) {
        return fail('CHAT_IMPORT_JSON_PARSE', `json 备份不是合法 JSON：${String(err?.message || err).slice(0, 160)}`);
    }
    const source = detectJsonSourceFormat(jsonData);
    if (!source) {
        return fail('CHAT_IMPORT_FORMAT_UNSUPPORTED', '未识别的 json 备份格式：仅支持 Kobold Lite / CAI Tools / oobabooga / Agnai / RisuAI，或改用 ST 原生 jsonl。');
    }
    const messageCount = Array.isArray(jsonData.messages)
        ? jsonData.messages.length
        : Array.isArray(jsonData.histories)
            ? jsonData.histories.length
            : null;
    return { ok: true, format: 'json', sourceFormat: source.key, sourceLabel: source.label, messageCount };
}

/**
 * 综合校验并构造导入计划（不发请求）。
 * @param {object} args 工具参数
 * @param {object} ctx 执行器解析的宿主上下文 { avatar, characterName, userName }
 * @returns {object} 成功 plan（ok:true）或 fail 对象
 */
export function planChatImport(args = {}, ctx = {}) {
    const content = args.content;
    if (typeof content !== 'string' || !content.trim()) {
        return fail('CHAT_IMPORT_CONTENT_EMPTY', 'content 必填且为非空字符串：请提供 ST jsonl 会话全文或受支持的 json 备份。');
    }
    const bytes = byteLength(content);
    if (bytes > CHAT_IMPORT_MAX_BYTES) {
        return fail('CHAT_IMPORT_TOO_LARGE', `会话内容 ${bytes} 字节超过上限 ${CHAT_IMPORT_MAX_BYTES}（约 2MB）；超大会话请在酒馆界面用文件导入。`);
    }

    const fileInfo = normalizeImportFileName(args.file_name);
    const format = detectImportFormat(args.file_name, args.file_type);

    const userName = cleanDisplayName(args.user_name, CHAT_IMPORT_MAX_USER_NAME)
        || cleanDisplayName(ctx.userName, CHAT_IMPORT_MAX_USER_NAME)
        || 'User';
    const characterName = cleanDisplayName(args.character_name, CHAT_IMPORT_MAX_CHAR_NAME)
        || cleanDisplayName(ctx.characterName, CHAT_IMPORT_MAX_CHAR_NAME)
        || 'Character';

    const validated = format === 'json'
        ? validateJsonChat(content)
        : validateJsonlChat(content, userName);
    if (!validated.ok) return validated;

    const avatarUrl = typeof ctx.avatar === 'string' && ctx.avatar.trim() ? ctx.avatar.trim() : '';
    if (!avatarUrl) {
        return fail('CHAT_IMPORT_AVATAR_REQUIRED', '未能确定目标角色 avatar（avatar_url），请显式传 char 或先在酒馆选中目标角色。');
    }

    const mime = format === 'json' ? 'application/json' : 'application/x-ndjson';
    const fields = {
        file_type: format,
        avatar_url: avatarUrl,
        user_name: userName,
        character_name: characterName,
    };
    return {
        ok: true,
        format,
        fileName: fileInfo.name,
        avatarUrl,
        characterName,
        userName,
        byteLength: bytes,
        stats: validated.stats || null,
        sourceFormat: validated.sourceFormat || null,
        sourceLabel: validated.sourceLabel || null,
        messageCount: validated.messageCount ?? null,
        warnings: validated.warnings || [],
        fields,
        file: { name: fileInfo.name, content, mime },
    };
}

/**
 * 用全局 FormData/File 组装 multipart（字段顺序对齐官方 chat-backups.js）。
 * 纯函数层不直接依赖全局，便于单测注入 mock。
 */
export function buildImportFormData(plan, deps = {}) {
    const FormDataCtor = deps.FormDataCtor || (typeof FormData !== 'undefined' ? FormData : null);
    const FileCtor = deps.FileCtor || (typeof File !== 'undefined' ? File : null);
    if (!FormDataCtor) throw new Error('当前环境不支持 FormData');
    if (!FileCtor) throw new Error('当前环境不支持 File');
    const form = new FormDataCtor();
    form.append('file_type', plan.fields.file_type);
    form.append('avatar', new FileCtor([plan.file.content], plan.file.name, { type: plan.file.mime }));
    form.append('avatar_url', plan.fields.avatar_url);
    form.append('user_name', plan.fields.user_name);
    form.append('character_name', plan.fields.character_name);
    return form;
}

/** 把服务端成功响应 {res:true,fileNames:[]} 投影为工具结果。 */
export function projectImportResult(data, plan) {
    if (!data || typeof data !== 'object') {
        return fail('CHAT_IMPORT_EMPTY_RESULT', '酒馆返回了空响应，未能确认导入结果。');
    }
    if (data.error === true) {
        return fail('CHAT_IMPORT_REJECTED', '酒馆拒绝了导入（格式不符、avatar 路径非法或目录越界）；请检查 content 格式与目标角色。');
    }
    if (!Array.isArray(data.fileNames) || data.fileNames.length === 0) {
        return fail('CHAT_IMPORT_EMPTY_RESULT', '酒馆未返回导入后的文件名列表。');
    }
    const fileNames = data.fileNames.map((n) => String(n));
    const fileIds = fileNames.map((n) => n.replace(/\.jsonl$/i, ''));
    return {
        ok: true,
        imported: true,
        format: plan.format,
        avatar: plan.avatarUrl,
        characterName: plan.characterName,
        fileNames,
        fileIds,
        count: fileNames.length,
        opened: false,
        warnings: plan.warnings || [],
        message: `已导入 ${fileNames.length} 个会话文件：${fileNames.join('、')}（未自动打开；需要切换可传 open:true 或调用 st_chat_open）。`,
    };
}

/** HTTP 非 2xx 错误归一。 */
export function projectImportHttpError(status, text = '') {
    const detail = String(text || '').slice(0, 300);
    if (status === 400) return fail('CHAT_IMPORT_BAD_REQUEST', `酒馆拒绝请求（HTTP 400）：${detail || '字段缺失、文件格式错误或路径越界'}`);
    if (status === 401 || status === 403) return fail('CHAT_IMPORT_UNAUTHORIZED', `未授权（HTTP ${status}）：CSRF 失效或未登录。${detail}`);
    if (status === 404) return fail('CHAT_IMPORT_NOT_FOUND', `导入端点不存在（HTTP 404），当前酒馆版本可能不支持 /api/chats/import。`);
    if (status >= 500) return fail('CHAT_IMPORT_SERVER_ERROR', `酒馆服务端错误（HTTP ${status}）：${detail}`);
    return fail('CHAT_IMPORT_HTTP_ERROR', `导入失败（HTTP ${status}）：${detail}`);
}
