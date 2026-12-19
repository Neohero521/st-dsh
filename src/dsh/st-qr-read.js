// src/dsh/st-qr-read.js
// v0.25.0 快速回复（Quick Reply）整组结构化读写纯函数层。
// 官方事实（ST 1.19）：
//  - 读：POST /api/settings/get 响应平铺 quickReplyPresets（服务端 readAndParseFromDirectory(quickreplies) 实时扫目录）；
//    客户端 QuickReplySet.list 为运行时内存列表（quick-reply/src/QuickReplySet.js）。
//  - 写：POST /api/quick-replies/save，body=整个 set（服务端仅校验 name，原样原子写 <sanitize(name)>.json）；
//    POST /api/quick-replies/delete，body={name}，删文件（不存在也 200）。
//  - set 持久化字段（QuickReplySet.toJSON）：version:2,name,disableSend,placeBeforeInput,
//    injectInput,color,onlyBorderColor,qrList,idIndex；scope 不持久化（运行时配置绑定）。
//  - 条目持久化字段（QuickReply.toJSON）：id,icon,showLabel,label,title,message,contextList,
//    preventAutoExecute,isHidden,executeOnStartup/User/Ai/ChatChange/GroupMemberDraft/NewChat/BeforeGeneration,automationId。

export const QR_SET_VERSION = 2;

// set 级布尔/颜色元数据（白名单，顺序即官方 toJSON 顺序）。
export const QR_SET_META_FIELDS = [
    'disableSend',
    'placeBeforeInput',
    'injectInput',
    'color',
    'onlyBorderColor',
];

export const QR_SET_META_DEFAULTS = {
    disableSend: false,
    placeBeforeInput: false,
    injectInput: false,
    color: 'transparent',
    onlyBorderColor: false,
};

// 条目布尔字段（默认值对齐 QuickReply 类字段初始化）。
export const QR_ENTRY_BOOL_FIELDS = {
    showLabel: false,
    preventAutoExecute: true,
    isHidden: false,
    executeOnStartup: false,
    executeOnUser: false,
    executeOnAi: false,
    executeOnChatChange: false,
    executeOnGroupMemberDraft: false,
    executeOnNewChat: false,
    executeBeforeGeneration: false,
};

export const QR_ENTRY_STRING_FIELDS = ['icon', 'label', 'title', 'message', 'automationId'];

const QR_NAME_MAX = 100;
const QR_LABEL_MAX = 100;
const QR_TITLE_MAX = 200;
const QR_ICON_MAX = 200;
const QR_AUTOMATION_MAX = 100;
const QR_MESSAGE_MAX = 20000;
const QR_COLOR_MAX = 40;

// 与 sanitize-filename 对齐的非法字符（路径分隔/通配/控制符），严格拒绝而非静默替换。
const QR_NAME_FORBIDDEN = /[\\/:*?"<>|\x00-\x1f\x7f]/;
// Windows 保留设备名（带不带扩展名都拒绝，避免服务端写文件异常）。
const QR_WINDOWS_RESERVED = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function fail(error, message) {
    return { ok: false, error, message };
}

function asBool(value, dflt) {
    if (value === true || value === 1 || value === 'true') return true;
    if (value === false || value === 0 || value === 'false') return false;
    return dflt;
}

function asTrimmedString(value, max, fieldLabel) {
    if (typeof value !== 'string') return { ok: false, error: 'QR_ENTRY_FIELD_INVALID', message: `${fieldLabel} 必须是字符串。` };
    const trimmed = value.trim();
    if (trimmed.length > max) return { ok: false, error: 'QR_ENTRY_FIELD_TOO_LONG', message: `${fieldLabel} 最长 ${max} 字符，当前 ${trimmed.length}。` };
    return { ok: true, value: trimmed };
}

/**
 * 校验并归一化 QR set 名（= 文件名主干，服务端会追加 .json 并 sanitize）。
 */
export function normalizeQrSetName(name) {
    if (typeof name !== 'string') return fail('QR_SET_NAME_INVALID', 'QR 组名必须是字符串。');
    const trimmed = name.trim();
    if (!trimmed) return fail('QR_SET_NAME_REQUIRED', '缺少 QR 组名 name。');
    if (trimmed.length > QR_NAME_MAX) return fail('QR_SET_NAME_TOO_LONG', `QR 组名最长 ${QR_NAME_MAX} 字符，当前 ${trimmed.length}。`);
    if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
        return fail('QR_SET_NAME_INVALID', 'QR 组名不能包含 ".."（防止路径穿越）。');
    }
    if (QR_NAME_FORBIDDEN.test(trimmed)) {
        return fail('QR_SET_NAME_INVALID', 'QR 组名不能包含 \\ / : * ? " < > | 或控制字符。');
    }
    if (trimmed.endsWith('.') || trimmed.endsWith(' ')) {
        return fail('QR_SET_NAME_INVALID', 'QR 组名不能以点或空格结尾（Windows 文件名规范）。');
    }
    const stem = trimmed.split('.')[0].toUpperCase();
    if (QR_WINDOWS_RESERVED.has(stem)) {
        return fail('QR_SET_NAME_INVALID', `「${trimmed}」是 Windows 保留设备名，不能用作 QR 组名。`);
    }
    return { ok: true, name: trimmed };
}

/** 归一化颜色（默认 transparent；仅允许安全 CSS 颜色字符，拒绝冒号/分号/花括号等）。 */
export function normalizeQrColor(color) {
    if (color === undefined || color === null || color === '') return { ok: true, value: 'transparent' };
    if (typeof color !== 'string') return fail('QR_COLOR_INVALID', 'color 必须是字符串（如 transparent / #3b82f6 / rgb(...)）。');
    const trimmed = color.trim();
    if (trimmed.length > QR_COLOR_MAX) return fail('QR_COLOR_INVALID', `color 最长 ${QR_COLOR_MAX} 字符。`);
    if (!/^[A-Za-z0-9#%,.()\s-]+$/.test(trimmed)) {
        return fail('QR_COLOR_INVALID', 'color 含非法字符（仅允许字母数字 # % , . ( ) 空格 连字符）。');
    }
    return { ok: true, value: trimmed };
}

/**
 * 归一化单个 QR 条目。
 * @param {object} input 原始条目
 * @param {object} opts
 * @param {number} [opts.nextId] 自动分配的 id
 * @param {object} [opts.base] upsert 合并时的现有条目（部分更新保留未提供字段）
 */
export function normalizeQrEntry(input, { nextId = 1, base = null } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return fail('QR_ENTRY_INVALID', 'QR 条目必须是对象。');
    }

    // id：显式正整数优先，否则自动分配。
    let id;
    if (input.id !== undefined && input.id !== null && input.id !== '') {
        if (!Number.isInteger(input.id) || input.id <= 0) {
            return fail('QR_ENTRY_ID_INVALID', 'QR 条目 id 必须是正整数。');
        }
        id = input.id;
    } else if (base && Number.isInteger(base.id) && base.id > 0) {
        id = base.id;
    } else {
        id = nextId;
    }

    // message 必填（官方 QR 至少要有消息内容；label 可空，渲染回退 title/message）。
    const messageSource = Object.prototype.hasOwnProperty.call(input, 'message') ? input.message : (base?.message ?? '');
    if (typeof messageSource !== 'string' || !messageSource.trim()) {
        return fail('QR_ENTRY_MESSAGE_REQUIRED', `条目「${input.label || id}」缺少非空 message。`);
    }
    if (messageSource.length > QR_MESSAGE_MAX) {
        return fail('QR_ENTRY_FIELD_TOO_LONG', `message 最长 ${QR_MESSAGE_MAX} 字符，当前 ${messageSource.length}。`);
    }

    const entry = { id };

    // 字符串字段（input 显式提供则校验，否则回退 base，再回退默认空串）。
    const stringLimits = {
        icon: QR_ICON_MAX, label: QR_LABEL_MAX, title: QR_TITLE_MAX,
        message: QR_MESSAGE_MAX, automationId: QR_AUTOMATION_MAX,
    };
    for (const field of QR_ENTRY_STRING_FIELDS) {
        const provided = Object.prototype.hasOwnProperty.call(input, field);
        if (provided) {
            if (field === 'message') {
                entry[field] = messageSource; // 已校验，保留内部空白
            } else {
                const r = asTrimmedString(input[field], stringLimits[field], field);
                if (!r.ok) return r;
                entry[field] = r.value;
            }
        } else if (base && Object.prototype.hasOwnProperty.call(base, field)) {
            entry[field] = base[field];
        } else {
            entry[field] = field === 'message' ? messageSource : '';
        }
    }

    // 布尔字段：显式提供归一，否则回退 base，再回退官方默认。
    for (const [field, dflt] of Object.entries(QR_ENTRY_BOOL_FIELDS)) {
        if (Object.prototype.hasOwnProperty.call(input, field)) {
            entry[field] = asBool(input[field], dflt);
        } else if (base && Object.prototype.hasOwnProperty.call(base, field)) {
            entry[field] = asBool(base[field], dflt);
        } else {
            entry[field] = dflt;
        }
    }

    // contextList：[{set:string, isChained:bool}]。
    const ctxSource = Object.prototype.hasOwnProperty.call(input, 'contextList')
        ? input.contextList
        : (base?.contextList ?? []);
    if (!Array.isArray(ctxSource)) {
        return fail('QR_CONTEXT_INVALID', 'contextList 必须是数组。');
    }
    const contextList = [];
    for (const link of ctxSource) {
        if (!link || typeof link !== 'object') {
            return fail('QR_CONTEXT_INVALID', 'contextList 每项必须是 {set,isChained} 对象。');
        }
        const setName = typeof link.set === 'string' ? link.set.trim() : '';
        if (!setName) {
            return fail('QR_CONTEXT_INVALID', 'contextList 每项的 set 必须是非空 QR 组名。');
        }
        if (setName.length > QR_NAME_MAX) {
            return fail('QR_CONTEXT_INVALID', `contextList.set 最长 ${QR_NAME_MAX} 字符。`);
        }
        contextList.push({ set: setName, isChained: asBool(link.isChained, false) });
    }
    entry.contextList = contextList;

    return { ok: true, entry };
}

/** 归一化 set 级元数据（显式字段覆盖 existing，缺省回退官方默认）。 */
export function normalizeQrSetMeta(meta = {}, existing = null) {
    const out = {};
    for (const field of QR_SET_META_FIELDS) {
        const provided = meta && Object.prototype.hasOwnProperty.call(meta, field);
        if (field === 'color') {
            const raw = provided ? meta.color : (existing?.color ?? QR_SET_META_DEFAULTS.color);
            const r = normalizeQrColor(raw);
            if (!r.ok) return r;
            out[field] = r.value;
        } else {
            const dflt = QR_SET_META_DEFAULTS[field];
            out[field] = provided ? asBool(meta[field], dflt) : (existing && typeof existing[field] === 'boolean' ? existing[field] : dflt);
        }
    }
    return { ok: true, meta: out };
}

function maxEntryId(qrList) {
    return (Array.isArray(qrList) ? qrList : []).reduce((m, q) => {
        const id = Number(q?.id);
        return Number.isInteger(id) && id > m ? id : m;
    }, 0);
}

/**
 * 构建可直接 POST /api/quick-replies/save 的完整 set 持久化对象（白名单重建，剔除运行时字段）。
 * @param {object} opts
 * @param {string} opts.name
 * @param {object} [opts.meta]
 * @param {Array} [opts.entries] 已归一或原始条目（会逐条 normalize）
 * @param {object} [opts.existing] 现有 set（update 时作为基底）
 */
export function buildQrSet({ name, meta = {}, entries = [], existing = null } = {}) {
    const nameNorm = normalizeQrSetName(name);
    if (!nameNorm.ok) return nameNorm;

    const metaNorm = normalizeQrSetMeta(meta, existing);
    if (!metaNorm.ok) return metaNorm;

    if (!Array.isArray(entries)) {
        return fail('QR_ENTRIES_INVALID', 'entries 必须是数组。');
    }

    // 先收集显式 id，避免自动分配与显式 id 冲突。
    const explicitIds = new Set();
    for (const e of entries) {
        if (e && Number.isInteger(e.id) && e.id > 0) explicitIds.add(e.id);
    }
    let autoId = maxEntryId(existing?.qrList) + 1;
    const qrList = [];
    for (const raw of entries) {
        let nextId = autoId;
        while (explicitIds.has(nextId)) nextId += 1;
        const r = normalizeQrEntry(raw, { nextId, base: null });
        if (!r.ok) return r;
        qrList.push(r.entry);
        explicitIds.add(r.entry.id);
        autoId = Math.max(autoId, r.entry.id) + 1;
    }

    const idIndex = Math.max(Number(existing?.idIndex) || 0, maxEntryId(qrList), maxEntryId(existing?.qrList)) + 1;

    return {
        ok: true,
        set: {
            version: QR_SET_VERSION,
            name: nameNorm.name,
            ...metaNorm.meta,
            qrList,
            idIndex,
        },
    };
}

/** 按 id（优先）或 label 定位条目下标。 */
function findEntryIndex(qrList, locator) {
    if (!locator || typeof locator !== 'object') return -1;
    if (Number.isInteger(locator.id) && locator.id > 0) {
        const byId = qrList.findIndex((q) => Number(q?.id) === locator.id);
        if (byId >= 0) return byId;
    }
    if (typeof locator.label === 'string' && locator.label.trim()) {
        const label = locator.label.trim();
        return qrList.findIndex((q) => typeof q?.label === 'string' && q.label === label);
    }
    return -1;
}

/**
 * 条目级合并。
 * @param {Array} existingList 现有 qrList
 * @param {Array} incoming 传入条目（upsert/remove 的定位或 replace 的全量）
 * @param {'replace'|'upsert'|'remove'} op
 */
export function mergeQrEntries(existingList, incoming, op = 'upsert') {
    const base = Array.isArray(existingList) ? existingList.filter((q) => q && typeof q === 'object') : [];
    if (!Array.isArray(incoming)) return fail('QR_ENTRIES_INVALID', 'entries 必须是数组。');

    if (op === 'replace') {
        const explicitIds = new Set();
        for (const e of incoming) if (e && Number.isInteger(e.id) && e.id > 0) explicitIds.add(e.id);
        let autoId = 1;
        const qrList = [];
        for (const raw of incoming) {
            let nextId = autoId;
            while (explicitIds.has(nextId)) nextId += 1;
            const r = normalizeQrEntry(raw, { nextId });
            if (!r.ok) return r;
            qrList.push(r.entry);
            explicitIds.add(r.entry.id);
            autoId = Math.max(autoId, r.entry.id) + 1;
        }
        return {
            ok: true, qrList,
            idIndex: maxEntryId(qrList) + 1,
            changes: { added: qrList.length, updated: 0, removed: base.length, replaced: true },
        };
    }

    if (op === 'remove') {
        const qrList = base.map((q) => ({ ...q }));
        const removed = [];
        const missing = [];
        for (const loc of incoming) {
            const idx = findEntryIndex(qrList, loc);
            if (idx >= 0) {
                removed.push(qrList[idx]);
                qrList.splice(idx, 1);
            } else {
                missing.push(loc?.id ?? loc?.label ?? null);
            }
        }
        return {
            ok: true, qrList,
            idIndex: Math.max(maxEntryId(qrList), maxEntryId(base)) + 1,
            changes: { added: 0, updated: 0, removed: removed.length, missing },
        };
    }

    // upsert（默认）：id 优先、label 兜底；命中合并（保留未提供字段），未命中追加。
    const qrList = base.map((q) => ({ ...q }));
    let autoId = maxEntryId(qrList) + 1;
    const changes = { added: 0, updated: 0, removed: 0 };
    for (const raw of incoming) {
        const idx = findEntryIndex(qrList, raw);
        if (idx >= 0) {
            const r = normalizeQrEntry(raw, { nextId: qrList[idx].id, base: qrList[idx] });
            if (!r.ok) return r;
            qrList[idx] = r.entry;
            changes.updated += 1;
        } else {
            let nextId = autoId;
            const used = new Set(qrList.map((q) => Number(q.id)).filter(Number.isInteger));
            while (used.has(nextId)) nextId += 1;
            const r = normalizeQrEntry(raw, { nextId });
            if (!r.ok) return r;
            qrList.push(r.entry);
            used.add(r.entry.id);
            autoId = Math.max(autoId, r.entry.id) + 1;
            changes.added += 1;
        }
    }
    return {
        ok: true, qrList,
        idIndex: Math.max(maxEntryId(qrList), maxEntryId(base)) + 1,
        changes,
    };
}

/** set 列表摘要（不含条目全文）。 */
export function projectQrSetSummary(set) {
    if (!set || typeof set !== 'object') return null;
    return {
        name: String(set.name ?? ''),
        version: set.version ?? QR_SET_VERSION,
        entryCount: Array.isArray(set.qrList) ? set.qrList.length : 0,
        disableSend: !!set.disableSend,
        placeBeforeInput: !!set.placeBeforeInput,
        injectInput: !!set.injectInput,
        color: typeof set.color === 'string' ? set.color : 'transparent',
        onlyBorderColor: !!set.onlyBorderColor,
        idIndex: Number.isInteger(set.idIndex) ? set.idIndex : undefined,
    };
}

export function projectQrSetList(sets) {
    return (Array.isArray(sets) ? sets : [])
        .filter((s) => s && typeof s === 'object' && typeof s.name === 'string' && s.name.trim())
        .map(projectQrSetSummary)
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

function projectQrEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const message = typeof entry.message === 'string' ? entry.message : '';
    const truncated = message.length > QR_MESSAGE_MAX;
    return {
        id: entry.id,
        label: entry.label ?? '',
        title: entry.title ?? '',
        icon: entry.icon ?? '',
        message: truncated ? `${message.slice(0, QR_MESSAGE_MAX)}…` : message,
        messageTruncated: truncated,
        showLabel: !!entry.showLabel,
        preventAutoExecute: entry.preventAutoExecute !== false,
        isHidden: !!entry.isHidden,
        executeOnStartup: !!entry.executeOnStartup,
        executeOnUser: !!entry.executeOnUser,
        executeOnAi: !!entry.executeOnAi,
        executeOnChatChange: !!entry.executeOnChatChange,
        executeOnGroupMemberDraft: !!entry.executeOnGroupMemberDraft,
        executeOnNewChat: !!entry.executeOnNewChat,
        executeBeforeGeneration: !!entry.executeBeforeGeneration,
        automationId: entry.automationId ?? '',
        contextList: Array.isArray(entry.contextList)
            ? entry.contextList.map((c) => ({ set: c?.set ?? '', isChained: !!c?.isChained }))
            : [],
    };
}

/** 单 set 全文投影（条目 message 截断保护）。 */
export function projectQrSetFull(set) {
    const summary = projectQrSetSummary(set);
    if (!summary) return null;
    return {
        ...summary,
        qrList: (Array.isArray(set.qrList) ? set.qrList : []).map(projectQrEntry).filter(Boolean),
    };
}

/** 精确名定位（目录文件名唯一；多源合并可能重复，返回 ambiguous 供执行器决策）。 */
export function locateQrSet(sets, name) {
    const nameNorm = normalizeQrSetName(name);
    if (!nameNorm.ok) return nameNorm;
    const matches = (Array.isArray(sets) ? sets : [])
        .filter((s) => s && typeof s === 'object' && String(s.name ?? '').trim() === nameNorm.name);
    if (matches.length === 0) return { ok: true, status: 'not_found', name: nameNorm.name, set: null };
    if (matches.length === 1) return { ok: true, status: 'found', name: nameNorm.name, set: matches[0] };
    return { ok: true, status: 'ambiguous', name: nameNorm.name, set: matches[0], matchCount: matches.length };
}
