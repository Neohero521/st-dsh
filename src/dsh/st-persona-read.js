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
