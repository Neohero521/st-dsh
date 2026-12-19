// src/dsh/st-persona-read.js
// v0.31.0 用户设定（Persona）管理纯函数层。
// 数据模型依据 SillyTavern 1.19 public/scripts/personas.js 源码核实：
//   power_user.personas = { [avatarId]: displayName }
//   power_user.persona_descriptions = { [avatarId]: {
//       description, title, position, depth, role, lorebook,
//       connections: [{ type: 'character' | 'group', id, locked? }]
//   } }
//   power_user.default_persona = avatarId | null   （皇冠默认人设）
//   chat_metadata.persona = avatarId               （聊天锁，随聊天元数据持久化）
//   头像文件：POST /api/avatars/get -> string[]；POST /api/avatars/delete { avatar }
// 本模块不碰 DOM / fetch，便于 Node 单测；宿主接线在 src/tools/st-host.js。

export const PERSONA_POSITIONS = Object.freeze({
    IN_PROMPT: 0, // 在故事字符串/提示词管理器中
    AFTER_CHAR: 1, // 角色之后（官方已弃用，保留兼容）
    TOP_AN: 2, // 顶部作者注
    BOTTOM_AN: 3, // 底部作者注
    AT_DEPTH: 4, // 指定深度
    NONE: 9, // 不插入
});

export const PERSONA_POSITION_VALUES = new Set(Object.values(PERSONA_POSITIONS));

export const PERSONA_CONNECTION_TYPES = Object.freeze(['character', 'group']);

export const PERSONA_DEFAULT_DEPTH = 2;
export const PERSONA_DEFAULT_ROLE = 0;
export const PERSONA_MAX_NAME = 64;
export const PERSONA_MAX_TITLE = 128;
export const PERSONA_MAX_DESC = 20000;
export const PERSONA_MAX_LOREBOOK = 128;

const POSITION_LABELS = {
    0: '在故事字符串/提示词管理器中',
    1: '角色之后（已弃用）',
    2: '顶部作者注',
    3: '底部作者注',
    4: '指定深度',
    9: '不插入',
};

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function truncate(s, n) {
    const str = String(s ?? '');
    return str.length > n ? `${str.slice(0, n)}…` : str;
}

/** 归一化 persona 头像 id（avatar 文件名）；拒绝路径穿越/控制字符。 */
export function normalizePersonaId(value) {
    if (value === undefined || value === null) return { ok: false, error: 'PERSONA_ID_REQUIRED', message: '缺少 persona id。' };
    const id = String(value).trim();
    if (!id) return { ok: false, error: 'PERSONA_ID_REQUIRED', message: 'persona id 为空。' };
    if (id.length > 128) return { ok: false, error: 'PERSONA_ID_TOO_LONG', message: 'persona id 过长（≤128）。' };
    if (id.includes('/') || id.includes('\\') || id.includes('..') || /[\u0000-\u001f]/.test(id)) {
        return { ok: false, error: 'PERSONA_ID_INVALID', message: 'persona id 含非法路径字符。' };
    }
    return { ok: true, id };
}

/** 名称归一化键：去重音、小写、去首尾空白（中文原样保留）。 */
export function personaNameKey(name) {
    return String(name ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

export function personaPositionLabel(position) {
    return POSITION_LABELS[Number(position)] || `未知位置(${position})`;
}

/** 把单个 persona 投影为可序列化摘要（list/read 共用）。 */
export function projectPersonaSummary(id, powerUser, opts = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const d = isPlainObject(descs[id]) ? descs[id] : {};
    const name = typeof personas[id] === 'string' && personas[id].trim() ? personas[id] : String(id);
    const connections = Array.isArray(d.connections)
        ? d.connections
            .filter((c) => isPlainObject(c) && (c.type === 'character' || c.type === 'group') && c.id !== undefined && c.id !== null)
            .map((c) => ({ type: c.type, id: String(c.id), locked: !!c.locked }))
        : [];
    const position = Number.isInteger(d.position) ? d.position : PERSONA_POSITIONS.IN_PROMPT;
    return {
        id: String(id),
        name,
        title: typeof d.title === 'string' ? d.title : '',
        description: typeof d.description === 'string' ? d.description : '',
        descriptionPreview: truncate(d.description || '', 160),
        position,
        positionLabel: personaPositionLabel(position),
        depth: Number.isInteger(d.depth) ? d.depth : PERSONA_DEFAULT_DEPTH,
        role: Number.isInteger(d.role) ? d.role : PERSONA_DEFAULT_ROLE,
        lorebook: typeof d.lorebook === 'string' ? d.lorebook : '',
        connections,
        connectionCount: connections.length,
        isDefault: pu.default_persona === id,
        isCurrent: opts.currentId === id,
        isChatLocked: opts.chatPersona === id,
        hasDescription: !!(typeof d.description === 'string' && d.description.trim()),
        hasMetadata: !!descs[id],
    };
}

/**
 * 合并 /api/avatars/get 的头像 id 列表与 power_user.personas 元数据键，去重排序。
 * 头像文件可能先于元数据存在（或反之），故取并集。
 */
export function projectPersonaList(avatarIds, powerUser, opts = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const ids = new Set();
    if (Array.isArray(avatarIds)) {
        for (const raw of avatarIds) {
            const n = normalizePersonaId(raw);
            if (n.ok) ids.add(n.id);
        }
    }
    if (isPlainObject(pu.personas)) {
        for (const k of Object.keys(pu.personas)) {
            const n = normalizePersonaId(k);
            if (n.ok) ids.add(n.id);
        }
    }
    const personas = [...ids]
        .map((id) => projectPersonaSummary(id, pu, opts))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
    return {
        ok: true,
        count: personas.length,
        personas,
        source: opts.source || (Array.isArray(avatarIds) ? 'avatars+power_user' : 'power_user'),
    };
}

/** 读取单个 persona 完整投影；不存在返回结构化错误。 */
export function projectPersonaRead(id, powerUser, opts = {}) {
    const n = normalizePersonaId(id);
    if (!n.ok) return n;
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    if (!(n.id in personas) && !(n.id in descs)) {
        return { ok: false, error: 'PERSONA_NOT_FOUND', message: `未找到人设「${n.id}」。` };
    }
    const summary = projectPersonaSummary(n.id, pu, opts);
    const d = descs[n.id] || {};
    return {
        ok: true,
        persona: {
            ...summary,
            description: summary.description,
            snapshot: {
                persona_description: typeof pu.persona_description === 'string' ? pu.persona_description : '',
                persona_description_position: Number.isInteger(pu.persona_description_position) ? pu.persona_description_position : PERSONA_POSITIONS.IN_PROMPT,
                persona_description_depth: Number.isInteger(pu.persona_description_depth) ? pu.persona_description_depth : PERSONA_DEFAULT_DEPTH,
                persona_description_role: Number.isInteger(pu.persona_description_role) ? pu.persona_description_role : PERSONA_DEFAULT_ROLE,
                persona_description_lorebook: typeof pu.persona_description_lorebook === 'string' ? pu.persona_description_lorebook : '',
            },
        },
    };
}

/** 按 id（优先）或显示名定位 persona；重名返回 ambiguous。 */
export function findPersona(powerUser, locator = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const idRaw = locator.id ?? locator.persona_id ?? locator.personaId;
    if (idRaw !== undefined && idRaw !== null && String(idRaw).trim() !== '') {
        const n = normalizePersonaId(idRaw);
        if (!n.ok) return { status: 'invalid', error: n.error, message: n.message };
        if (n.id in personas || n.id in descs) return { status: 'found', id: n.id };
        return { status: 'not_found', id: n.id };
    }
    const name = String(locator.name ?? locator.persona_name ?? '').trim();
    if (!name) return { status: 'missing_locator' };
    const key = personaNameKey(name);
    const matches = [];
    for (const id of Object.keys(personas)) {
        if (personaNameKey(personas[id] || id) === key || personaNameKey(id) === key) matches.push(id);
    }
    if (matches.length === 0) return { status: 'not_found', name };
    if (matches.length > 1) return { status: 'ambiguous', name, matches };
    return { status: 'found', id: matches[0] };
}

/** 把位置入参（数字或枚举名）归一为数字；非法返回 null。 */
function normalizePosition(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number' && PERSONA_POSITION_VALUES.has(value)) return value;
    if (typeof value === 'string') {
        const upper = value.trim().toUpperCase();
        if (Object.prototype.hasOwnProperty.call(PERSONA_POSITIONS, upper)) return PERSONA_POSITIONS[upper];
        const asNum = Number(value);
        if (Number.isInteger(asNum) && PERSONA_POSITION_VALUES.has(asNum)) return asNum;
    }
    return null;
}

/** 校验并归一化 st_persona_update 的入参；只保留显式提供且合法的字段。 */
export function normalizePersonaUpdateArgs(args = {}) {
    const locator = {
        id: args.id ?? args.persona_id ?? args.personaId ?? null,
        name: args.name ?? args.persona_name ?? args.personaName ?? null,
    };
    if ((!locator.id || !String(locator.id).trim()) && (!locator.name || !String(locator.name).trim())) {
        return { ok: false, error: 'PERSONA_LOCATOR_REQUIRED', message: '请提供 id 或 name 定位目标人设。' };
    }
    const patch = {};
    // 改名显式走 new_name/display_name；args.name 仅用于定位，避免与目标新名冲突。
    const newNameRaw = args.new_name ?? args.display_name;
    if (newNameRaw !== undefined && newNameRaw !== null) {
        const name = String(newNameRaw).trim();
        if (!name) return { ok: false, error: 'PERSONA_NAME_EMPTY', message: '人设名称不能为空。' };
        if (name.length > PERSONA_MAX_NAME) return { ok: false, error: 'PERSONA_NAME_TOO_LONG', message: `人设名称 ≤${PERSONA_MAX_NAME} 字符。` };
        if (/[\u0000-\u001f]/.test(name)) return { ok: false, error: 'PERSONA_NAME_INVALID', message: '人设名称含控制字符。' };
        patch.name = name;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'description') && args.description !== undefined && args.description !== null) {
        const description = String(args.description);
        if (description.length > PERSONA_MAX_DESC) return { ok: false, error: 'PERSONA_DESC_TOO_LONG', message: `人设描述 ≤${PERSONA_MAX_DESC} 字符。` };
        patch.description = description;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'title') && args.title !== undefined && args.title !== null) {
        const title = String(args.title).trim();
        if (title.length > PERSONA_MAX_TITLE) return { ok: false, error: 'PERSONA_TITLE_TOO_LONG', message: `人设标题 ≤${PERSONA_MAX_TITLE} 字符。` };
        patch.title = title;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'position') && args.position !== undefined && args.position !== null && args.position !== '') {
        const pos = normalizePosition(args.position);
        if (pos === null) return { ok: false, error: 'PERSONA_POSITION_INVALID', message: `非法插入位置：${args.position}。可选 ${Object.keys(PERSONA_POSITIONS).join('/')}。` };
        patch.position = pos;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'depth') && args.depth !== undefined && args.depth !== null && args.depth !== '') {
        const depth = Number(args.depth);
        if (!Number.isInteger(depth) || depth < 0 || depth > 999) return { ok: false, error: 'PERSONA_DEPTH_INVALID', message: 'depth 需为 0-999 的整数。' };
        patch.depth = depth;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'role') && args.role !== undefined && args.role !== null && args.role !== '') {
        const role = Number(args.role);
        if (!Number.isInteger(role) || role < 0 || role > 3) return { ok: false, error: 'PERSONA_ROLE_INVALID', message: 'role 需为 0-3 的整数。' };
        patch.role = role;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'lorebook') && args.lorebook !== undefined && args.lorebook !== null) {
        const lorebook = String(args.lorebook).trim();
        if (lorebook.length > PERSONA_MAX_LOREBOOK) return { ok: false, error: 'PERSONA_LOREBOOK_TOO_LONG', message: `世界书名 ≤${PERSONA_MAX_LOREBOOK} 字符。` };
        patch.lorebook = lorebook;
    }
    if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'PERSONA_UPDATE_NOOP', message: '未提供任何要更新的字段。' };
    }
    return { ok: true, locator, patch };
}

/** 对比现值生成变更计划；无实际变化返回 noop。 */
export function buildPersonaUpdatePlan(powerUser, id, patch) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    if (!(id in personas) && !(id in descs)) {
        return { ok: false, error: 'PERSONA_NOT_FOUND', message: `未找到人设「${id}」。` };
    }
    const currentName = typeof personas[id] === 'string' ? personas[id] : id;
    const currentDesc = isPlainObject(descs[id]) ? descs[id] : {};
    const changes = [];
    const nextDesc = { ...currentDesc };

    if (Object.prototype.hasOwnProperty.call(patch, 'name') && patch.name !== currentName) {
        changes.push({ field: 'name', from: currentName, to: patch.name });
    }
    const fieldMap = {
        description: 'description',
        title: 'title',
        position: 'position',
        depth: 'depth',
        role: 'role',
        lorebook: 'lorebook',
    };
    for (const [patchKey, descKey] of Object.entries(fieldMap)) {
        if (!Object.prototype.hasOwnProperty.call(patch, patchKey)) continue;
        const from = currentDesc[descKey];
        const to = patch[patchKey];
        const normFrom = (patchKey === 'position' || patchKey === 'depth' || patchKey === 'role')
            ? (Number.isInteger(from) ? from : (patchKey === 'position' ? PERSONA_POSITIONS.IN_PROMPT : PERSONA_DEFAULT_DEPTH))
            : (from ?? '');
        if (normFrom !== to) {
            changes.push({ field: patchKey, from: normFrom, to });
            nextDesc[descKey] = to;
        }
    }
    if (changes.length === 0) return { ok: true, noop: true, changes: [] };
    return {
        ok: true,
        noop: false,
        changes,
        nextName: Object.prototype.hasOwnProperty.call(patch, 'name') ? patch.name : currentName,
        nextDesc,
    };
}

/** 从 descriptor 生成当前人设注入快照（复刻官方 selectCurrentPersona 的快照拷贝）。 */
export function buildPersonaSnapshot(descriptor) {
    const d = isPlainObject(descriptor) ? descriptor : {};
    return {
        persona_description: typeof d.description === 'string' ? d.description : '',
        persona_description_position: Number.isInteger(d.position) ? d.position : PERSONA_POSITIONS.IN_PROMPT,
        persona_description_depth: Number.isInteger(d.depth) ? d.depth : PERSONA_DEFAULT_DEPTH,
        persona_description_role: Number.isInteger(d.role) ? d.role : PERSONA_DEFAULT_ROLE,
        persona_description_lorebook: typeof d.lorebook === 'string' ? d.lorebook : '',
    };
}

/**
 * 绑定计划。bindType：
 *  - default：皇冠默认人设（写 power_user.default_persona）
 *  - chat：当前聊天锁（写 chat_metadata.persona）
 *  - character/group：写入 persona_descriptions[id].connections（角色/群绑定），
 *    当 persona_allow_multi_connections 非 true 时，复刻官方互斥：从其他人设移除同一实体绑定。
 */
export function planPersonaBind(powerUser, id, args = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const bindType = String(args.bind_type ?? args.bindType ?? '').trim();
    if (!['default', 'chat', 'character', 'group'].includes(bindType)) {
        return { ok: false, error: 'PERSONA_BIND_TYPE_INVALID', message: 'bind_type 必须是 default/chat/character/group。' };
    }
    if (bindType === 'default') {
        return { ok: true, kind: 'default', setDefault: id };
    }
    if (bindType === 'chat') {
        return { ok: true, kind: 'chat', setChatPersona: id };
    }
    const entityId = String(args.entity_id ?? args.entityId ?? '').trim();
    if (!entityId) {
        return { ok: false, error: 'PERSONA_ENTITY_REQUIRED', message: 'character/group 绑定需要 entity_id（角色 avatar 文件名或群 id）。' };
    }
    const type = bindType; // 'character' | 'group'
    const current = isPlainObject(descs[id]) ? descs[id] : {};
    const connections = Array.isArray(current.connections) ? current.connections.map((c) => ({ ...c })) : [];
    const exists = connections.some((c) => c.type === type && String(c.id) === entityId);
    if (exists) {
        return { ok: true, kind: 'connection', noop: true, connections, added: null, removedFromOthers: [] };
    }
    connections.push({ type, id: entityId, locked: false });

    const removedFromOthers = [];
    const allowMulti = pu.persona_allow_multi_connections === true;
    if (!allowMulti && isPlainObject(pu.persona_descriptions)) {
        for (const [otherId, otherDesc] of Object.entries(pu.persona_descriptions)) {
            if (otherId === id || !isPlainObject(otherDesc) || !Array.isArray(otherDesc.connections)) continue;
            const before = otherDesc.connections.length;
            const kept = otherDesc.connections.filter((c) => !(c.type === type && String(c.id) === entityId));
            if (kept.length !== before) {
                removedFromOthers.push({ personaId: otherId, personaName: pu.personas?.[otherId] || otherId });
                otherDesc.connections = kept; // 直接改对象引用，工具层随后 saveSettingsDebounced
            }
        }
    }
    return { ok: true, kind: 'connection', noop: false, connections, added: { type, id: entityId }, removedFromOthers, allowMulti };
}

/** 解绑计划：default/chat 清标记；character/group 从 connections 移除。 */
export function planPersonaUnbind(powerUser, id, args = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const bindType = String(args.bind_type ?? args.bindType ?? '').trim();
    if (!['default', 'chat', 'character', 'group'].includes(bindType)) {
        return { ok: false, error: 'PERSONA_BIND_TYPE_INVALID', message: 'bind_type 必须是 default/chat/character/group。' };
    }
    if (bindType === 'default') {
        if (pu.default_persona !== id) return { ok: true, kind: 'default', noop: true, clearDefault: false };
        return { ok: true, kind: 'default', noop: false, clearDefault: true };
    }
    if (bindType === 'chat') {
        const chatPersona = args.chat_persona ?? args.chatPersona;
        if (chatPersona !== id) return { ok: true, kind: 'chat', noop: true, clearChat: false };
        return { ok: true, kind: 'chat', noop: false, clearChat: true };
    }
    const entityId = String(args.entity_id ?? args.entityId ?? '').trim();
    if (!entityId) return { ok: false, error: 'PERSONA_ENTITY_REQUIRED', message: 'character/group 解绑需要 entity_id。' };
    const current = isPlainObject(descs[id]) ? descs[id] : {};
    const connections = Array.isArray(current.connections) ? current.connections : [];
    const after = connections.filter((c) => !(c.type === bindType && String(c.id) === entityId));
    const removed = after.length !== connections.length;
    return { ok: true, kind: 'connection', noop: !removed, connections: after, removed };
}

/** 删除计划：HTTP 删头像文件 + 清 power_user 元数据 + default/聊天锁清理。 */
export function planPersonaDelete(powerUser, id, opts = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    if (!(id in personas) && !(id in descs)) {
        return { ok: false, error: 'PERSONA_NOT_FOUND', message: `未找到人设「${id}」。` };
    }
    return {
        ok: true,
        id,
        name: typeof personas[id] === 'string' ? personas[id] : id,
        clearDefault: pu.default_persona === id,
        clearChatLock: opts.chatPersona === id,
        deleteAvatar: { avatar: id },
    };
}

/** 生成新建 persona 的头像 id（复刻官方 createDummyPersona 的时间戳+ASCII 名思路，全非 ASCII 时用 persona- 前缀）。 */
export function buildPersonaCreateId(name, now = Date.now()) {
    const ascii = String(name ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 40);
    return ascii ? `${now}-${ascii}.png` : `persona-${now}.png`;
}

/** 新建 persona 元数据计划（头像文件上传由工具层经 /api/avatars/upload 完成）。 */
export function buildPersonaCreatePlan(args = {}, { now = Date.now() } = {}) {
    const name = String(args.name ?? '').trim();
    if (!name) return { ok: false, error: 'PERSONA_NAME_REQUIRED', message: '新建人设需要 name。' };
    if (name.length > PERSONA_MAX_NAME) return { ok: false, error: 'PERSONA_NAME_TOO_LONG', message: `人设名称 ≤${PERSONA_MAX_NAME} 字符。` };
    const description = String(args.description ?? '');
    if (description.length > PERSONA_MAX_DESC) return { ok: false, error: 'PERSONA_DESC_TOO_LONG', message: `人设描述 ≤${PERSONA_MAX_DESC} 字符。` };
    const title = String(args.title ?? '').trim();
    if (title.length > PERSONA_MAX_TITLE) return { ok: false, error: 'PERSONA_TITLE_TOO_LONG', message: `人设标题 ≤${PERSONA_MAX_TITLE} 字符。` };
    let position = PERSONA_POSITIONS.IN_PROMPT;
    if (args.position !== undefined && args.position !== null && args.position !== '') {
        const pos = normalizePosition(args.position);
        if (pos === null) return { ok: false, error: 'PERSONA_POSITION_INVALID', message: `非法插入位置：${args.position}。` };
        position = pos;
    }
    const depth = args.depth === undefined || args.depth === null || args.depth === '' ? PERSONA_DEFAULT_DEPTH : Number(args.depth);
    if (!Number.isInteger(depth) || depth < 0 || depth > 999) return { ok: false, error: 'PERSONA_DEPTH_INVALID', message: 'depth 需为 0-999 的整数。' };
    const role = args.role === undefined || args.role === null || args.role === '' ? PERSONA_DEFAULT_ROLE : Number(args.role);
    if (!Number.isInteger(role) || role < 0 || role > 3) return { ok: false, error: 'PERSONA_ROLE_INVALID', message: 'role 需为 0-3 的整数。' };
    const lorebook = String(args.lorebook ?? '').trim();
    if (lorebook.length > PERSONA_MAX_LOREBOOK) return { ok: false, error: 'PERSONA_LOREBOOK_TOO_LONG', message: `世界书名 ≤${PERSONA_MAX_LOREBOOK} 字符。` };
    const id = buildPersonaCreateId(name, now);
    return {
        ok: true,
        id,
        name,
        descriptor: { description, title, position, depth, role, lorebook, connections: [] },
    };
}

// ============ v0.33.0 Persona 深度写管理（全局开关 / 备份恢复 / 复制 / 头像输入 / 统计 / 锁状态） ============

/** 三个全局开关（官方 power_user 字段；UI 由模板/通用设置绑定，工具直接写同名字段并保存）。 */
export const PERSONA_GLOBAL_FLAGS = Object.freeze({
    persona_show_notifications: { label: '切换用户设定时显示通知' },
    persona_allow_multi_connections: { label: '允许每个角色与多个用户设定绑定' },
    persona_auto_lock: { label: '自动将选择的用户设定绑定到聊天' },
});

const PERSONA_GLOBAL_ALIASES = Object.freeze({
    show_notifications: 'persona_show_notifications',
    notifications: 'persona_show_notifications',
    allow_multi_connections: 'persona_allow_multi_connections',
    multi_connections: 'persona_allow_multi_connections',
    auto_lock: 'persona_auto_lock',
});

function normalizeBoolFlag(value) {
    if (typeof value === 'boolean') return value;
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number') {
        if (value === 1) return true;
        if (value === 0) return false;
        return null;
    }
    const s = String(value).trim().toLowerCase();
    if (['true', '1', 'yes', 'on', '是', '开'].includes(s)) return true;
    if (['false', '0', 'no', 'off', '否', '关'].includes(s)) return false;
    return null;
}

/** 归一化 st_persona_set_global 入参：仅接受三个白名单开关（含短别名），值必须可解析为布尔。 */
export function normalizePersonaGlobalArgs(args = {}) {
    const patch = {};
    for (const [rawKey, rawValue] of Object.entries(args || {})) {
        const key = PERSONA_GLOBAL_FLAGS[rawKey] ? rawKey : PERSONA_GLOBAL_ALIASES[rawKey];
        if (!key) continue; // 忽略无关字段（如 id/name）
        const bool = normalizeBoolFlag(rawValue);
        if (bool === null) {
            return { ok: false, error: 'PERSONA_GLOBAL_VALUE_INVALID', message: `开关「${key}」的值必须是布尔（true/false）。`, field: key, value: rawValue };
        }
        patch[key] = bool;
    }
    if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'PERSONA_GLOBAL_NOOP', message: '未提供任何可识别的全局开关（persona_show_notifications / persona_allow_multi_connections / persona_auto_lock）。' };
    }
    return { ok: true, patch };
}

/** 对比现值生成全局开关变更计划；无变化返回 noop。 */
export function buildPersonaGlobalPlan(powerUser, patch) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const changes = [];
    for (const [key, next] of Object.entries(patch)) {
        const from = pu[key] === true;
        if (from !== next) changes.push({ field: key, label: PERSONA_GLOBAL_FLAGS[key]?.label || key, from, to: next });
    }
    if (changes.length === 0) return { ok: true, noop: true, changes: [] };
    return { ok: true, noop: false, changes, next: { ...patch } };
}

/** 生成 Persona 备份对象（复刻官方 onBackupPersonas 的三键结构）。 */
export function buildPersonaBackup(powerUser) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    if (!isPlainObject(pu.personas) || !isPlainObject(pu.persona_descriptions)) {
        return { ok: false, error: 'PERSONA_BACKUP_UNAVAILABLE', message: 'power_user 缺少 personas/persona_descriptions，无法备份。' };
    }
    return {
        ok: true,
        backup: {
            personas: { ...pu.personas },
            persona_descriptions: JSON.parse(JSON.stringify(pu.persona_descriptions)),
            default_persona: typeof pu.default_persona === 'string' ? pu.default_persona : null,
        },
    };
}

/** 校验并解析备份输入（对象或 JSON 字符串）。 */
export function normalizePersonaRestoreBackup(input) {
    let data = input;
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return { ok: false, error: 'PERSONA_BACKUP_EMPTY', message: '备份内容为空。' };
        try { data = JSON.parse(trimmed); }
        catch (e) { return { ok: false, error: 'PERSONA_BACKUP_INVALID_JSON', message: `备份不是合法 JSON：${String(e?.message || e)}` }; }
    }
    if (!isPlainObject(data) || !isPlainObject(data.personas) || !isPlainObject(data.persona_descriptions)) {
        return { ok: false, error: 'PERSONA_BACKUP_INVALID', message: '备份格式无效：必须包含 personas 与 persona_descriptions 对象。' };
    }
    return { ok: true, data };
}

/**
 * 恢复合并计划（复刻官方 onPersonasRestoreInput：已存在跳过、description 依赖 persona、default 校验存在）。
 * 纯函数不改 powerUser；工具层按 toAdd* 执行写入。
 */
export function buildPersonaRestorePlan(powerUser, backup, opts = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const currentPersonas = isPlainObject(pu.personas) ? pu.personas : {};
    const currentDescs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const avatars = Array.isArray(opts.avatars) ? opts.avatars.map(String) : null;

    const toAddPersonas = {};
    const skippedPersonas = [];
    const warnings = [];
    for (const [key, value] of Object.entries(backup.personas)) {
        if (key in currentPersonas) { skippedPersonas.push(key); continue; }
        if (typeof value !== 'string' || !value.trim()) { warnings.push(`人设「${key}」名称非法，已跳过`); continue; }
        toAddPersonas[key] = value;
    }

    const mergedPersonas = { ...currentPersonas, ...toAddPersonas };
    const toAddDescriptions = {};
    const skippedDescriptions = [];
    for (const [key, value] of Object.entries(backup.persona_descriptions)) {
        if (key in currentDescs) { skippedDescriptions.push(key); continue; }
        if (!isPlainObject(value)) { warnings.push(`人设描述「${key}」结构非法，已跳过`); continue; }
        if (!(key in mergedPersonas)) { warnings.push(`人设「${key}」不存在，其描述已跳过`); continue; }
        toAddDescriptions[key] = JSON.parse(JSON.stringify(value));
    }

    let setDefault = null;
    if (typeof backup.default_persona === 'string' && backup.default_persona) {
        if (backup.default_persona in mergedPersonas) setDefault = backup.default_persona;
        else warnings.push(`默认人设「${backup.default_persona}」不存在，已跳过`);
    }

    const missingAvatars = avatars
        ? Object.keys(toAddPersonas).filter((id) => !avatars.includes(id))
        : [];
    if (missingAvatars.length) warnings.push(`${missingAvatars.length} 个人设缺少头像文件，将尝试上传默认头像`);

    return {
        ok: true,
        toAddPersonas,
        toAddDescriptions,
        skippedPersonas,
        skippedDescriptions,
        setDefault,
        missingAvatars,
        warnings,
        counts: {
            addPersonas: Object.keys(toAddPersonas).length,
            addDescriptions: Object.keys(toAddDescriptions).length,
            skipPersonas: skippedPersonas.length,
            skipDescriptions: skippedDescriptions.length,
        },
    };
}

/** 人设使用统计（只读汇总，对应面板「使用统计」的可机读版本）。 */
export function projectPersonaStats(powerUser, avatars, opts = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const ids = new Set([...Object.keys(personas), ...Object.keys(descs)]);
    let withDescription = 0;
    let withTitle = 0;
    let totalDescChars = 0;
    let connectionCount = 0;
    const positionCounts = {};
    for (const id of ids) {
        const d = isPlainObject(descs[id]) ? descs[id] : {};
        const desc = typeof d.description === 'string' ? d.description : '';
        if (desc.trim()) { withDescription += 1; totalDescChars += desc.length; }
        if (typeof d.title === 'string' && d.title.trim()) withTitle += 1;
        if (Array.isArray(d.connections)) connectionCount += d.connections.length;
        const pos = Number.isInteger(d.position) ? d.position : PERSONA_POSITIONS.IN_PROMPT;
        positionCounts[pos] = (positionCounts[pos] || 0) + 1;
    }
    return {
        ok: true,
        stats: {
            personaCount: ids.size,
            avatarFileCount: Array.isArray(avatars) ? avatars.length : null,
            withDescription,
            withTitle,
            totalDescriptionChars: totalDescChars,
            estimatedDescriptionTokens: Math.ceil(totalDescChars / 4),
            connectionCount,
            defaultPersona: typeof pu.default_persona === 'string' ? pu.default_persona : null,
            currentId: opts.currentId || null,
            chatPersona: opts.chatPersona || null,
            globalFlags: {
                persona_show_notifications: pu.persona_show_notifications === true,
                persona_allow_multi_connections: pu.persona_allow_multi_connections === true,
                persona_auto_lock: pu.persona_auto_lock === true,
            },
            positionCounts,
        },
    };
}

/** 读取单个人设的锁状态（对齐官方 getPersonaStates：default/chat/character）。 */
export function projectPersonaLockStates(powerUser, id, opts = {}) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const d = isPlainObject(descs[id]) ? descs[id] : {};
    const connections = Array.isArray(d.connections) ? d.connections : [];
    const currentChar = opts.currentCharacterAvatar || null;
    const currentGroup = opts.currentGroupId || null;
    const character = connections.some((c) => isPlainObject(c)
        && ((!currentGroup && c.type === 'character' && String(c.id) === String(currentChar))
            || (currentGroup && c.type === 'group' && String(c.id) === String(currentGroup))));
    return {
        default: pu.default_persona === id,
        chat: opts.chatPersona === id,
        character,
        connectionCount: connections.length,
        hasConnections: connections.length > 0,
    };
}

/** 复制人设计划（复刻官方 duplicatePersona：拷贝描述字段但不拷贝 connections，可改名）。 */
export function buildPersonaDuplicatePlan(powerUser, sourceLocator, args = {}, now = Date.now()) {
    const pu = isPlainObject(powerUser) ? powerUser : {};
    const loc = findPersona(pu, { id: sourceLocator?.id ?? sourceLocator?.persona_id, name: sourceLocator?.name ?? sourceLocator?.persona_name });
    if (loc.status === 'not_found') return { ok: false, error: 'PERSONA_NOT_FOUND', message: '未找到要复制的源人设。' };
    if (loc.status === 'ambiguous') return { ok: false, error: 'PERSONA_AMBIGUOUS', message: `存在 ${loc.matches.length} 个同名人设，请改用 id。`, matches: loc.matches };
    if (loc.status === 'invalid') return { ok: false, error: loc.error, message: loc.message };
    const sourceId = loc.id;
    const personas = isPlainObject(pu.personas) ? pu.personas : {};
    const descs = isPlainObject(pu.persona_descriptions) ? pu.persona_descriptions : {};
    const sourceName = typeof personas[sourceId] === 'string' ? personas[sourceId] : sourceId;

    let newName = args.new_name ?? args.display_name;
    if (newName === undefined || newName === null || String(newName).trim() === '') newName = sourceName;
    newName = String(newName).trim();
    if (newName.length > PERSONA_MAX_NAME) return { ok: false, error: 'PERSONA_NAME_TOO_LONG', message: `人设名称 ≤${PERSONA_MAX_NAME} 字符。` };
    if (/[\u0000-\u001f]/.test(newName)) return { ok: false, error: 'PERSONA_NAME_INVALID', message: '人设名称含控制字符。' };

    const baseId = buildPersonaCreateId(newName, now);
    let newId = baseId;
    let suffix = 2;
    while ((newId in personas) || (newId in descs)) {
        newId = baseId.replace(/\.png$/i, `-${suffix}.png`);
        suffix += 1;
        if (suffix > 1000) return { ok: false, error: 'PERSONA_DUPLICATE_ID_EXISTS', message: '无法生成唯一的新人设 id。' };
    }

    const src = isPlainObject(descs[sourceId]) ? descs[sourceId] : {};
    const descriptor = {
        description: typeof src.description === 'string' ? src.description : '',
        position: Number.isInteger(src.position) ? src.position : PERSONA_POSITIONS.IN_PROMPT,
        depth: Number.isInteger(src.depth) ? src.depth : PERSONA_DEFAULT_DEPTH,
        role: Number.isInteger(src.role) ? src.role : PERSONA_DEFAULT_ROLE,
        lorebook: typeof src.lorebook === 'string' ? src.lorebook : '',
        title: typeof src.title === 'string' ? src.title : '',
        connections: [], // 官方 duplicatePersona 不复制 connections
    };
    return { ok: true, sourceId, sourceName, newId, name: newName, descriptor, copyAvatar: args.copy_avatar !== false };
}

/** 归一化头像输入（dataURL / 纯 base64 / http(s) URL），不做二进制转换（工具层负责 Blob/File）。 */
export function parsePersonaAvatarInput(input = {}) {
    const dataUrl = input.avatar_data ?? input.data_url ?? input.dataUrl;
    const base64 = input.base64;
    const url = input.avatar_url ?? input.url;
    const MAX_B64 = 12 * 1024 * 1024;
    if (dataUrl !== undefined && dataUrl !== null && String(dataUrl).trim() !== '') {
        const s = String(dataUrl).trim();
        const m = /^data:([\w.+-]+\/[\w.+-]+)?(;base64)?,(.*)$/s.exec(s);
        if (!m) return { ok: false, error: 'PERSONA_AVATAR_INVALID', message: 'avatar_data 必须是 data:<mime>;base64,... 形式。' };
        const mime = m[1] || 'image/png';
        const b64 = m[3] || '';
        if (!/^image\//.test(mime)) return { ok: false, error: 'PERSONA_AVATAR_MIME_INVALID', message: `仅支持图片 dataURL，收到 ${mime}。` };
        if (b64.length > MAX_B64) return { ok: false, error: 'PERSONA_AVATAR_TOO_LARGE', message: '头像 base64 过大（≤12MB）。' };
        return { ok: true, kind: 'dataurl', dataUrl: s, mime, base64: b64 };
    }
    if (base64 !== undefined && base64 !== null && String(base64).trim() !== '') {
        let s = String(base64).trim();
        let mime = 'image/png';
        const m = /^data:([\w.+-]+\/[\w.+-]+);base64,(.*)$/s.exec(s);
        if (m) { mime = m[1]; s = m[2]; }
        if (!/^[A-Za-z0-9+/=\s]+$/.test(s)) return { ok: false, error: 'PERSONA_AVATAR_INVALID', message: 'base64 含非法字符。' };
        if (s.length > MAX_B64) return { ok: false, error: 'PERSONA_AVATAR_TOO_LARGE', message: '头像 base64 过大（≤12MB）。' };
        return { ok: true, kind: 'base64', base64: s, mime };
    }
    if (url !== undefined && url !== null && String(url).trim() !== '') {
        const u = String(url).trim();
        const isHttp = /^https?:\/\//i.test(u);
        const isSameOriginPath = u.startsWith('/') && !u.startsWith('//');
        if (!isHttp && !isSameOriginPath) return { ok: false, error: 'PERSONA_AVATAR_URL_INVALID', message: 'avatar_url 必须是 http(s) 地址或同源绝对路径（/...）。' };
        return { ok: true, kind: 'url', url: u };
    }
    return { ok: false, error: 'PERSONA_AVATAR_REQUIRED', message: '请提供 avatar_data / base64 / avatar_url 之一。' };
}

/**
 * 构造「复制人设时读取源头像」的候选 URL（按优先级、去重）。
 * ST 1.19 头像文件位于 data/default-user/avatars，浏览器可读端点为
 * `GET /thumbnail/?type=persona&file=<id>`（publicRouter，缩略图缺失时回退原图）；
 * 而 `User Avatars/<id>`（USER_AVATAR_PATH）只是前端内部相对标识，并非 HTTP 静态路径，直接 fetch 会 404。
 * @param {string} sourceId 源人设头像 id（文件名）
 * @param {string} [hostUserAvatar] 宿主 getUserAvatar 注入值（仅采纳 http(s)/同源绝对路径）
 * @returns {string[]} 候选 URL 列表
 */
export function buildPersonaAvatarSourceUrls(sourceId, hostUserAvatar) {
    const candidates = [];
    const push = (u) => {
        if (typeof u !== 'string') return;
        const t = u.trim();
        if (!t) return;
        const isHttp = /^https?:\/\//i.test(t);
        const isSameOrigin = t.startsWith('/') && !t.startsWith('//');
        if ((isHttp || isSameOrigin) && !candidates.includes(t)) candidates.push(t);
    };
    push(hostUserAvatar);
    push(`/thumbnail?type=persona&file=${encodeURIComponent(String(sourceId ?? ''))}`);
    return candidates;
}
