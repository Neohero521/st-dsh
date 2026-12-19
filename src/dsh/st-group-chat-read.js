// src/dsh/st-group-chat-read.js
// v0.29.0 群聊会话文件管理结构化纯函数层（POST /api/chats/group/import|get|info|delete）。
// 官方事实（ST 1.19，src/endpoints/chats.js:751-920 + public/scripts/group-chats.js）：
//  - 导入 POST /api/chats/group/import（chats.js:751）：multer 全局中间件 server-main.js:269
//    仅 .single('avatar')，故前端 chat-backups.js:100 也用字段名 avatar；端点内取 request.file，
//    【不读取任何 body 字段】（无 group id / file_type / user_name），把上传文件原样 copy 到
//    groupChats/<humanizedDateTime()>.jsonl，文件名由服务端时间戳生成，成功返回 { res: chatname }
//    （chatname 为不带 .jsonl 的 stem）；异常返回 { error:true }，无文件返回 400。
//  - 服务端【只落盘到 groupChats 目录，不关联任何群】；前端 importGroupChat（group-chats.js:2319）
//    拿到 data.res 后 push 进当前 selected_group.chats 并 editGroup 写回 /api/groups/edit。
//    本插件导入时传 group/group_id 即复刻该关联（先 /api/groups/all 取全量 merge，再 /edit 整覆盖）。
//  - 列表：服务端无 groupChats 目录列举端点；官方 getGroupPastChats（group-chats.js:2162）遍历
//    group.chats 逐个 POST /api/chats/group/info（chats.js:883）。getChatInfo（chats.js:393）返回
//    { match, file_id, file_name, file_size(格式化串), chat_items(消息数), mes(末条文本),
//      last_mes(时间戳/ISO), chat_metadata? }。
//  - 读取单会话 POST /api/chats/group/get（chats.js:872）body {id}，返回消息数组（非数组视为空）。
//  - 删除 POST /api/chats/group/delete（chats.js:900）body {id}，删 groupChats/<sanitize(id)>.jsonl，
//    成功 {ok:true}；文件不存在 tryDeleteFile=false 返回 HTTP 400（非幂等，allow_missing 由插件容错）。
//  - openGroupChat(groupId,chatId)（group-chats.js:2195）要求 group.chats.includes(chatId)，否则直接 return；
//    内部 clearChat → group.chat_id=chatId → editGroup → getGroupChat。故 open 前必须先关联。
// 安全：id 白名单防穿越、内容大小上限、群对象只来自 /api/groups/all 实时目录；执行器走 high 审批。
// 本层只做校验、计划与响应投影，不触碰宿主状态、不发起请求。

export const GROUP_CHAT_IMPORT_MAX_BYTES = 2_000_000;
export const GROUP_CHAT_ID_MAX = 128;
export const GROUP_CHAT_LIST_INFO_LIMIT = 50;

function fail(error, message) {
    return { ok: false, error, message };
}

function byteLength(content) {
    try {
        return new TextEncoder().encode(String(content)).length;
    } catch {
        return String(content).length;
    }
}

/**
 * 规范化群聊会话 id（= 磁盘文件名去 .jsonl 的 stem，也是 /group/get|info|delete 的 body.id）。
 * 只允许字母数字与 @ . _ -（humanizedDateTime 形如 2026-12-19@11h55m54s058ms），去路径/控制符/穿越。
 * @returns {{ok:true,id:string,fileName:string}|{ok:false,error:string,message:string}}
 */
export function normalizeGroupChatId(value) {
    let id = String(value ?? '')
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/\.jsonl$/i, '')
        .trim();
    if (!id || id === '.' || id === '..') {
        return fail('GROUP_CHAT_ID_INVALID', '群聊会话 id 为空：请传会话文件名（可带 .jsonl）或服务端返回的 chatId。');
    }
    if (id.length > GROUP_CHAT_ID_MAX) id = id.slice(0, GROUP_CHAT_ID_MAX);
    if (!/^[A-Za-z0-9@._-]+$/.test(id)) {
        return fail('GROUP_CHAT_ID_INVALID', `群聊会话 id 含非法字符（仅允许字母数字与 @ . _ -）：${id.slice(0, 60)}`);
    }
    return { ok: true, id, fileName: `${id}.jsonl` };
}

/** 规范化上传文件名（服务端群导入忽略上传文件名，但 multer 保留；统一 basename + .jsonl）。 */
export function normalizeGroupChatFileName(name) {
    let base = String(name ?? '')
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/[\x00-\x1f\x7f]/g, '_')
        .replace(/\.\.+/g, '_')
        .trim();
    if (!base || base === '.' || base === '..') base = 'group-chat.jsonl';
    if (base.length > GROUP_CHAT_ID_MAX) {
        const dot = base.lastIndexOf('.');
        if (dot > 0 && base.length - dot <= 10) {
            base = base.slice(0, GROUP_CHAT_ID_MAX - (base.length - dot)) + base.slice(dot);
        } else {
            base = base.slice(0, GROUP_CHAT_ID_MAX);
        }
    }
    if (!/\.jsonl$/i.test(base)) base = `${base}.jsonl`;
    return base;
}

/**
 * 校验群聊会话全文。群端点原样 copy 文件、服务端不解析首行，故这里【不强制 jsonl 头】，
 * 只做非空/大小与行数统计（与角色会话导入 validateJsonlChat 的严格头校验区分）。
 */
export function validateGroupChatContent(content) {
    if (typeof content !== 'string' || !content.trim()) {
        return fail('GROUP_CHAT_CONTENT_EMPTY', 'content 必填且为非空字符串：群聊 jsonl 会话全文。');
    }
    const bytes = byteLength(content);
    if (bytes > GROUP_CHAT_IMPORT_MAX_BYTES) {
        return fail('GROUP_CHAT_CONTENT_TOO_LARGE', `会话内容 ${bytes} 字节超过上限 ${GROUP_CHAT_IMPORT_MAX_BYTES}（约 2MB）；超大会话请在酒馆界面用文件导入。`);
    }
    const lineCount = content.split(/\r?\n/).filter((l) => l.trim()).length;
    return { ok: true, byteLength: bytes, lineCount };
}

/**
 * 综合校验并构造群聊导入计划（不发请求）。group 关联/打开标志仅透传，由执行器解析宿主群目录。
 */
export function planGroupChatImport(args = {}) {
    const checked = validateGroupChatContent(args.content);
    if (!checked.ok) return checked;
    const fileName = normalizeGroupChatFileName(args.file_name);
    return {
        ok: true,
        fileName,
        byteLength: checked.byteLength,
        lineCount: checked.lineCount,
        groupKey: args.group_id ?? args.group ?? args.id ?? '',
        open: args.open === true,
        file: { name: fileName, content: args.content, mime: 'application/x-ndjson' },
    };
}

/**
 * 用全局 FormData/File 组装群导入 multipart。字段名仅 avatar（对齐全局 multer .single('avatar')）；
 * 群端点不读取 file_type/avatar_url/user_name/character_name，故不追加（避免误导）。
 */
export function buildGroupChatImportFormData(plan, deps = {}) {
    const FormDataCtor = deps.FormDataCtor || (typeof FormData !== 'undefined' ? FormData : null);
    const FileCtor = deps.FileCtor || (typeof File !== 'undefined' ? File : null);
    if (!FormDataCtor) throw new Error('当前环境不支持 FormData');
    if (!FileCtor) throw new Error('当前环境不支持 File');
    const form = new FormDataCtor();
    form.append('avatar', new FileCtor([plan.file.content], plan.file.name, { type: plan.file.mime }));
    return form;
}

/** 投影群导入成功响应：服务端 {res:chatname}；兼容前端兜底 fileNames。 */
export function projectGroupChatImportResult(data) {
    if (!data || typeof data !== 'object') {
        return fail('GROUP_CHAT_IMPORT_EMPTY_RESULT', '酒馆返回了空响应，未能确认群聊导入结果。');
    }
    if (data.error === true) {
        return fail('GROUP_CHAT_IMPORT_REJECTED', '酒馆拒绝了群聊导入（未收到文件或服务端异常）。');
    }
    let chatId = null;
    if (typeof data.res === 'string' && data.res.trim()) {
        chatId = data.res.trim();
    } else if (Array.isArray(data.fileNames) && data.fileNames.length > 0) {
        chatId = String(data.fileNames[0]).replace(/\.jsonl$/i, '');
    }
    if (!chatId) {
        return fail('GROUP_CHAT_IMPORT_EMPTY_RESULT', '酒馆未返回导入后的群聊会话 id（res）。');
    }
    return { ok: true, imported: true, chatId, fileName: `${chatId}.jsonl`, count: 1 };
}

/** 群导入 HTTP 非 2xx 错误归一（端点 /api/chats/group/import）。 */
export function projectGroupChatImportHttpError(status, text = '') {
    const detail = String(text || '').slice(0, 300);
    if (status === 400) return fail('GROUP_CHAT_IMPORT_BAD_REQUEST', `酒馆拒绝请求（HTTP 400）：未收到文件或字段缺失。${detail}`);
    if (status === 401 || status === 403) return fail('GROUP_CHAT_IMPORT_UNAUTHORIZED', `未授权（HTTP ${status}）：CSRF 失效或未登录。${detail}`);
    if (status === 404) return fail('GROUP_CHAT_IMPORT_NOT_FOUND', `群导入端点不存在（HTTP 404），当前酒馆版本可能不支持 /api/chats/group/import。`);
    if (status >= 500) return fail('GROUP_CHAT_IMPORT_SERVER_ERROR', `酒馆服务端错误（HTTP ${status}）：${detail}`);
    return fail('GROUP_CHAT_IMPORT_HTTP_ERROR', `群聊导入失败（HTTP ${status}）：${detail}`);
}

/** 宽松投影 /api/chats/group/info 的 getChatInfo 返回（chats.js:413-422）。 */
export function projectGroupChatInfo(info) {
    if (!info || typeof info !== 'object') return null;
    const id = typeof info.file_id === 'string' ? info.file_id
        : (typeof info.id === 'string' ? info.id : null);
    if (!id) return null;
    const out = { id };
    if (typeof info.file_name === 'string' && info.file_name) out.fileName = info.file_name;
    if (Number.isFinite(Number(info.chat_items))) out.messageCount = Number(info.chat_items);
    if (typeof info.mes === 'string' && info.mes.trim()) out.lastMessagePreview = info.mes.slice(0, 160);
    if (info.last_mes !== undefined && info.last_mes !== null) out.lastMessageAt = info.last_mes;
    if (typeof info.file_size === 'string' && info.file_size) out.fileSize = info.file_size;
    return out;
}

/**
 * 把群对象（/api/groups/all 项）的 chats id 数组投影为会话列表；infosById 为可选 /group/info 结果映射。
 * current 标记对齐 group.chat_id。
 */
export function projectGroupChatList(group, infosById = {}) {
    if (!group || typeof group !== 'object') {
        return fail('GROUP_CHAT_LIST_NO_GROUP', '群对象无效。');
    }
    const rawChats = Array.isArray(group.chats) ? group.chats : [];
    const currentId = group.chat_id != null ? String(group.chat_id) : null;
    const chats = rawChats.map((c) => {
        const id = String(c);
        const item = { id, fileName: `${id}.jsonl`, current: currentId ? id === currentId : false };
        const info = infosById[id];
        if (info && typeof info === 'object') {
            if (info.messageCount !== undefined) item.messageCount = info.messageCount;
            if (info.lastMessagePreview) item.lastMessagePreview = info.lastMessagePreview;
            if (info.lastMessageAt !== undefined) item.lastMessageAt = info.lastMessageAt;
            if (info.fileSize) item.fileSize = info.fileSize;
        }
        return item;
    });
    return {
        ok: true,
        groupId: String(group.id ?? ''),
        groupName: String(group.name ?? ''),
        currentChatId: currentId,
        count: chats.length,
        chats,
    };
}

/** 纯函数：把 chatId 去重追加到群 chats（不修改原对象），返回新数组与变更标记。 */
export function mergeGroupChatIntoGroup(existingGroup, chatId) {
    const id = String(chatId);
    const current = Array.isArray(existingGroup?.chats) ? existingGroup.chats.map(String) : [];
    if (current.includes(id)) return { chats: current, added: false, changed: false };
    return { chats: [...current, id], added: true, changed: true };
}

/** 纯函数：从群 chats 移除 chatId（不修改原对象）。 */
export function removeGroupChatFromGroup(existingGroup, chatId) {
    const id = String(chatId);
    const current = Array.isArray(existingGroup?.chats) ? existingGroup.chats.map(String) : [];
    const next = current.filter((c) => c !== id);
    return { chats: next, removed: next.length !== current.length, changed: next.length !== current.length };
}

/** 群聊删除入参归一（id 可带 .jsonl；allow_missing 容错文件不存在的 400）。 */
export function planGroupChatDelete(args = {}) {
    const raw = args.id ?? args.chat_id ?? args.chat ?? args.file;
    const norm = normalizeGroupChatId(raw);
    if (!norm.ok) return norm;
    return { ok: true, id: norm.id, fileName: norm.fileName, allowMissing: args.allow_missing === true };
}

/** 群删除 HTTP 错误归一；400 + allowMissing 视为幂等成功（服务端文件不存在返回 400）。 */
export function projectGroupChatDeleteHttpError(status, text = '', opts = {}) {
    const detail = String(text || '').slice(0, 300);
    if (status === 400 && opts.allowMissing) {
        return { ok: true, deleted: false, missing: true, id: opts.id || null, note: '群聊会话文件不存在（HTTP 400），allow_missing 幂等视为成功。' };
    }
    if (status === 400) return fail('GROUP_CHAT_DELETE_FAILED', `删除失败 HTTP 400：文件可能不存在或 id 非法。${detail}`);
    if (status === 401 || status === 403) return fail('GROUP_CHAT_DELETE_UNAUTHORIZED', `未授权（HTTP ${status}）：CSRF 失效或未登录。${detail}`);
    if (status === 404) return fail('GROUP_CHAT_DELETE_NOT_FOUND', `删除端点不存在（HTTP 404），当前酒馆版本可能不支持 /api/chats/group/delete。`);
    if (status >= 500) return fail('GROUP_CHAT_DELETE_SERVER_ERROR', `酒馆服务端错误（HTTP ${status}）：${detail}`);
    return fail('GROUP_CHAT_DELETE_HTTP_ERROR', `删除失败（HTTP ${status}）：${detail}`);
}
