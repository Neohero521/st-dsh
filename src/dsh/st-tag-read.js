// src/dsh/st-tag-read.js
// v0.27.0 标签系统（Tags）结构化读写纯函数层。
// 官方事实（ST 1.19，public/scripts/tags.js + public/scripts/filters.js + st-context.js）：
//  - 标签系统【没有独立服务端 /api/tags 端点】：标签定义存 settings.tags（Tag[]），
//    实体绑定存 settings.tag_map（实体 key -> tagId[]），变更后 saveSettingsDebounced() 落盘。
//  - getContext() 直接暴露 live 的 tags 与 tagMap（st-context.js:218-219）、uuidv4、
//    saveSettingsDebounced；addTagsToEntity/removeTagFromEntity/getTagKeyForEntity 由 tags.js
//    内联 export，可经 /scripts/tags.js 动态 import 调用（Node 测试用 host.tagModule 注入）。
//  - Tag 结构（tags.js:324-338 / newTag:1147）：
//      { id: uuidv4(), name, folder_type:'NONE'|'OPEN'|'CLOSED', filter_state:'UNDEFINED'|
//        'SELECTED'|'EXCLUDED', sort_order:int, color:'', color2:'', create_date:number,
//        is_hidden_on_character_card:boolean }
//  - 实体 key 规则（getTagKeyForEntity:691）：角色 -> character.avatar（文件名）；
//    群 -> group.id（Date.now 数字串）；群 key 仅在 tag_map 已存在时才被官方函数返回，
//    故绑定群标签前需先确保 tag_map[group.id] 为数组。
//  - 绑定 addTagsToEntity(tag, entityId)（:782）/解绑 removeTagFromEntity(tag, entityId)（:821）
//    内部走 addTagToMap/removeTagFromMap + printCharactersDebounced + saveSettingsDebounced。
//  - 删除标签 onTagDeleteClick（:2117）：遍历 tag_map 移除该 id，可选 mergeTagId 追加合并，
//    再 tags.splice 删定义，printCharactersDebounced + saveSettingsDebounced。
//  - 清理 prune（onTagsPruneClick:1945）：无任何 tag_map 引用的标签删定义；tag_map 中 key
//    不在 [characters.avatar, groups.id] 的整键删除（孤立实体引用）。
// 安全：标签定义与 tag_map 均为全局 settings 写，delete/prune 属高危批量操作，执行器走审批；
//       本纯函数层只做校验与计划，不触碰宿主状态。

export const TAG_FOLDER_TYPES = {
    OPEN: 'OPEN',
    CLOSED: 'CLOSED',
    NONE: 'NONE',
};

export const TAG_FOLDER_DEFAULT_TYPE = 'NONE';

export const TAG_FILTER_STATES = {
    UNDEFINED: 'UNDEFINED',
    SELECTED: 'SELECTED',
    EXCLUDED: 'EXCLUDED',
};

export const TAG_FILTER_STATE_DEFAULT = 'UNDEFINED';

// 标签定义允许工具写的字段（id/create_date 由系统生成，不开放写）。
export const TAG_WRITABLE_FIELDS = [
    'name',
    'color',
    'color2',
    'folder_type',
    'sort_order',
    'is_hidden_on_character_card',
    'filter_state',
];

const TAG_NAME_MAX = 64;
const TAG_COLOR_MAX = 32;
const TAG_ID_MIN = 8;
const TAG_ID_MAX = 64;
const TAG_SORT_MAX = 100000;

function fail(error, message) {
    return { ok: false, error, message };
}

function asBool(value, dflt) {
    if (value === true || value === 1 || value === 'true') return true;
    if (value === false || value === 0 || value === 'false') return false;
    return dflt;
}

/** 复刻官方 equalsIgnoreCaseAndAccents 的比较键：去重音 + 小写 + 去首尾空白。 */
export function tagNameKey(name) {
    return String(name ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

/** 标签 id：官方为 uuidv4（36 字符）；统一字符串化并防路径/注入字符。 */
export function normalizeTagId(value) {
    if (value === undefined || value === null) return fail('TAG_ID_REQUIRED', '缺少标签 id。');
    const id = String(value).trim();
    if (!id) return fail('TAG_ID_REQUIRED', '标签 id 不能为空。');
    if (id.length < TAG_ID_MIN || id.length > TAG_ID_MAX) {
        return fail('TAG_ID_INVALID', `标签 id 长度需在 ${TAG_ID_MIN}-${TAG_ID_MAX} 字符之间。`);
    }
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
        return fail('TAG_ID_INVALID', '标签 id 只能包含字母、数字、下划线与连字符。');
    }
    return { ok: true, id };
}

/** 标签名：1..64 字符，拒控制字符（允许中文/空格/标点）。 */
export function normalizeTagName(value, { required = true } = {}) {
    if (value === undefined || value === null || value === '') {
        if (required) return fail('TAG_NAME_REQUIRED', '缺少标签名 name。');
        return { ok: true, name: '' };
    }
    if (typeof value !== 'string') return fail('TAG_NAME_INVALID', '标签名必须是字符串。');
    const name = value.trim();
    if (!name) {
        if (required) return fail('TAG_NAME_REQUIRED', '标签名不能为空。');
        return { ok: true, name: '' };
    }
    if (name.length > TAG_NAME_MAX) return fail('TAG_NAME_TOO_LONG', `标签名最长 ${TAG_NAME_MAX} 字符，当前 ${name.length}。`);
    if (/[\x00-\x1f\x7f]/.test(name)) return fail('TAG_NAME_INVALID', '标签名不能包含控制字符。');
    return { ok: true, name };
}

/** 标签颜色：允许空串与任意 CSS 颜色字符串（hex/rgb/rgba/hsl/命名色），仅限长与控制字符。 */
export function normalizeTagColor(value, fieldLabel = 'color') {
    if (value === undefined || value === null) return { ok: true, value: '' };
    if (typeof value !== 'string') return fail('TAG_COLOR_INVALID', `${fieldLabel} 必须是字符串。`);
    const color = value.trim();
    if (color.length > TAG_COLOR_MAX) return fail('TAG_COLOR_TOO_LONG', `${fieldLabel} 最长 ${TAG_COLOR_MAX} 字符。`);
    if (/[\x00-\x1f\x7f]/.test(color)) return fail('TAG_COLOR_INVALID', `${fieldLabel} 含控制字符。`);
    return { ok: true, value: color };
}

/** 文件夹类型：OPEN/CLOSED/NONE（大小写不敏感），空值默认 NONE。 */
export function normalizeFolderType(value) {
    if (value === undefined || value === null || value === '') return { ok: true, value: TAG_FOLDER_DEFAULT_TYPE };
    if (typeof value !== 'string') return fail('TAG_FIELD_INVALID', 'folder_type 必须是 OPEN/CLOSED/NONE。');
    const key = value.trim().toUpperCase();
    if (Object.prototype.hasOwnProperty.call(TAG_FOLDER_TYPES, key)) return { ok: true, value: key };
    return fail('TAG_FIELD_INVALID', 'folder_type 必须是 OPEN/CLOSED/NONE。');
}

/** 筛选三态：UNDEFINED/SELECTED/EXCLUDED，空值默认 UNDEFINED。 */
export function normalizeFilterState(value) {
    if (value === undefined || value === null || value === '') return { ok: true, value: TAG_FILTER_STATE_DEFAULT };
    if (typeof value !== 'string') return fail('TAG_FIELD_INVALID', 'filter_state 必须是 UNDEFINED/SELECTED/EXCLUDED。');
    const key = value.trim().toUpperCase();
    if (Object.prototype.hasOwnProperty.call(TAG_FILTER_STATES, key)) return { ok: true, value: key };
    return fail('TAG_FIELD_INVALID', 'filter_state 必须是 UNDEFINED/SELECTED/EXCLUDED。');
}

/** 排序权重：非负整数；未提供返回 null（由 buildTagCreate 按 max+1 填充）。 */
export function normalizeSortOrder(value) {
    if (value === undefined || value === null || value === '') return { ok: true, value: null };
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return fail('TAG_FIELD_INVALID', 'sort_order 必须是整数。');
    if (n < 0 || n > TAG_SORT_MAX) return fail('TAG_FIELD_INVALID', `sort_order 需在 0-${TAG_SORT_MAX} 之间。`);
    return { ok: true, value: n };
}

/**
 * 定位标签定义：id 精确优先；否则按 name（忽略大小写/重音）匹配；多同名返回 ambiguous。
 * @returns {{status:'found'|'not_found'|'ambiguous', index?:number, tag?:object, matches:number}}
 */
export function findTagIndex(tags, { id = null, name = null } = {}) {
    const list = Array.isArray(tags) ? tags : [];
    const idKey = id === undefined || id === null ? '' : String(id).trim();
    if (idKey) {
        const idx = list.findIndex((t) => t && String(t.id) === idKey);
        if (idx >= 0) return { status: 'found', index: idx, tag: list[idx], matches: 1 };
    }
    const nameKey = name === undefined || name === null ? '' : tagNameKey(name);
    if (nameKey) {
        const matches = [];
        list.forEach((t, i) => { if (t && tagNameKey(t.name) === nameKey) matches.push(i); });
        if (matches.length === 1) return { status: 'found', index: matches[0], tag: list[matches[0]], matches: 1 };
        if (matches.length > 1) return { status: 'ambiguous', matches: matches.length };
    }
    return { status: 'not_found', matches: 0 };
}

/**
 * 把任意实体引用解析为稳定的 tag_map key（角色 avatar / 群 group id）。
 * 复刻官方 searchCharByName（findChar 角色优先，再 groups.find）+ getTagKeyForEntity 的 key 规则，
 * 但不依赖 tag_map 是否已初始化（群 key 的预初始化由执行器 bind 负责）。
 * @param {string|number|object} entity 角色名/avatar/数字 chid，或群 id/群名，或 {name,avatar,id} 对象
 * @param {{characters?:Array, groups?:Array}} ctx
 * @returns {{status:'character'|'group'|'unknown', key:string|null, kind:string|null, label:string}}
 */
export function resolveEntityKey(entity, { characters = [], groups = [] } = {}) {
    const chars = Array.isArray(characters) ? characters : [];
    const grps = Array.isArray(groups) ? groups : [];

    let rawName = '';
    let rawAvatar = '';
    let rawId = '';
    let token = '';
    if (entity && typeof entity === 'object') {
        rawName = typeof entity.name === 'string' ? entity.name.trim() : '';
        rawAvatar = typeof entity.avatar === 'string' ? entity.avatar.trim() : '';
        rawId = entity.id !== undefined && entity.id !== null ? String(entity.id).trim() : '';
    } else if (entity !== undefined && entity !== null) {
        token = String(entity).trim();
    }

    const nameMatches = (a, b) => tagNameKey(a) === tagNameKey(b) && tagNameKey(a) !== '';

    // 1) 角色：对象 avatar 精确 / 字符串 avatar 精确 / 数字下标 / 名称（忽略大小写重音）。
    let character = null;
    if (rawAvatar) character = chars.find((c) => c && c.avatar === rawAvatar) || null;
    if (!character && token) {
        character = chars.find((c) => c && c.avatar === token) || null;
        if (!character && /^\d+$/.test(token)) {
            const idx = Number(token);
            if (Number.isInteger(idx) && idx >= 0 && idx < chars.length) character = chars[idx];
        }
        if (!character) character = chars.find((c) => c && nameMatches(c.name, token)) || null;
    }
    if (!character && rawName) character = chars.find((c) => c && nameMatches(c.name, rawName)) || null;
    if (character) {
        return { status: 'character', key: String(character.avatar), kind: 'character', label: character.name || String(character.avatar) };
    }

    // 2) 群：对象 id / 字符串 id 精确 / 名称（忽略大小写重音）。
    let group = null;
    if (rawId) group = grps.find((g) => g && String(g.id) === rawId) || null;
    if (!group && token) {
        group = grps.find((g) => g && String(g.id) === token) || null;
        if (!group) group = grps.find((g) => g && nameMatches(g.name, token)) || null;
    }
    if (!group && rawName) group = grps.find((g) => g && nameMatches(g.name, rawName)) || null;
    if (group) {
        return { status: 'group', key: String(group.id), kind: 'group', label: group.name || String(group.id) };
    }

    return { status: 'unknown', key: null, kind: null, label: rawName || rawAvatar || rawId || token || String(entity ?? '') };
}

/**
 * 构造新标签定义（对齐 newTag 默认值；id 与时间戳由执行器注入，便于测试）。
 * @param {object} input 工具参数
 * @param {{existingTags?:Array, id:string, now?:number}} ctx
 */
export function buildTagCreate(input = {}, { existingTags = [], id, now = Date.now() } = {}) {
    const nameNorm = normalizeTagName(input.name, { required: true });
    if (!nameNorm.ok) return nameNorm;

    const dup = findTagIndex(existingTags, { name: nameNorm.name });
    if (dup.status === 'found' || dup.status === 'ambiguous') {
        return fail('TAG_NAME_DUPLICATE', `已存在同名标签「${nameNorm.name}」${dup.status === 'ambiguous' ? '（且有多个同名）' : ''}，请改用 st_tag_update 或换名。`);
    }

    const color = normalizeTagColor(input.color, 'color');
    if (!color.ok) return color;
    const color2 = normalizeTagColor(input.color2, 'color2');
    if (!color2.ok) return color2;
    const folder = normalizeFolderType(input.folder_type);
    if (!folder.ok) return folder;
    const filterState = normalizeFilterState(input.filter_state);
    if (!filterState.ok) return filterState;
    const sortNorm = normalizeSortOrder(input.sort_order);
    if (!sortNorm.ok) return sortNorm;

    let sortOrder = sortNorm.value;
    if (sortOrder === null) {
        sortOrder = Math.max(0, ...existingTags.map((t) => Number(t?.sort_order) || 0)) + 1;
    }

    const tag = {
        id: String(id || ''),
        name: nameNorm.name,
        folder_type: folder.value,
        filter_state: filterState.value,
        sort_order: sortOrder,
        color: color.value,
        color2: color2.value,
        create_date: now,
        is_hidden_on_character_card: asBool(input.is_hidden_on_character_card, false),
    };
    if (!tag.id) return fail('TAG_ID_REQUIRED', '执行器未提供标签 id。');
    return { ok: true, tag };
}

/**
 * 基于 existing 标签对象做部分更新合并（仅覆盖显式提供的可写字段；id/create_date 保留）。
 * @param {object} existing 现有标签定义
 * @param {object} patch 工具参数
 * @param {{existingTags?:Array}} ctx
 */
export function mergeTagUpdate(existing, patch = {}, { existingTags = [] } = {}) {
    if (!existing || typeof existing !== 'object') return fail('TAG_NOT_FOUND', '缺少待更新的标签对象。');
    const idNorm = normalizeTagId(existing.id);
    if (!idNorm.ok) return idNorm;

    const base = { ...existing };
    const changes = { fields: [] };

    const applyScalar = (field, normalized) => {
        if (!Object.prototype.hasOwnProperty.call(patch, field)) return;
        const next = normalized.value;
        if (String(base[field] ?? '') === String(next ?? '')) return;
        base[field] = next;
        changes.fields.push(field);
    };

    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
        const n = normalizeTagName(patch.name, { required: true });
        if (!n.ok) return n;
        const dup = findTagIndex(existingTags, { name: n.name });
        if ((dup.status === 'found' && dup.tag.id !== idNorm.id) || dup.status === 'ambiguous') {
            return fail('TAG_NAME_DUPLICATE', `标签名「${n.name}」已被其他标签占用。`);
        }
        // normalizeTagName 返回 { name }（与其余 normalize* 的 { value } 不同），适配 applyScalar。
        applyScalar('name', { value: n.name });
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'color')) {
        const n = normalizeTagColor(patch.color, 'color');
        if (!n.ok) return n;
        applyScalar('color', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'color2')) {
        const n = normalizeTagColor(patch.color2, 'color2');
        if (!n.ok) return n;
        applyScalar('color2', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'folder_type')) {
        const n = normalizeFolderType(patch.folder_type);
        if (!n.ok) return n;
        applyScalar('folder_type', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'filter_state')) {
        const n = normalizeFilterState(patch.filter_state);
        if (!n.ok) return n;
        applyScalar('filter_state', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'sort_order')) {
        const n = normalizeSortOrder(patch.sort_order);
        if (!n.ok) return n;
        if (n.value !== null) applyScalar('sort_order', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'is_hidden_on_character_card')) {
        const next = asBool(patch.is_hidden_on_character_card, !!base.is_hidden_on_character_card);
        if (!!base.is_hidden_on_character_card !== next) {
            base.is_hidden_on_character_card = next;
            changes.fields.push('is_hidden_on_character_card');
        }
    }

    const noop = changes.fields.length === 0;
    return { ok: true, tag: base, changes, noop };
}

/**
 * 删除标签计划（复刻 onTagDeleteClick 的 tag_map 遍历 + 可选合并）。
 * 纯函数：只计算 affected，不修改传入 tagMap；执行器按 affected[].after 写回。
 * @param {Array} tags 标签定义数组
 * @param {object} tagMap 实体 key -> tagId[]
 * @param {{id?:string, name?:string, mergeInto?:string}} opts
 */
export function planTagDelete(tags, tagMap, { id = null, name = null, mergeInto = null } = {}) {
    const list = Array.isArray(tags) ? tags : [];
    const target = findTagIndex(list, { id, name });
    if (target.status === 'not_found') return fail('TAG_NOT_FOUND', '未找到要删除的标签。');
    if (target.status === 'ambiguous') return fail('TAG_AMBIGUOUS', `存在 ${target.matches} 个同名标签，请改用 tag_id 定位。`);

    let mergeTarget = null;
    if (mergeInto !== undefined && mergeInto !== null && String(mergeInto).trim() !== '') {
        const m = findTagIndex(list, { id: mergeInto, name: mergeInto });
        if (m.status === 'not_found') return fail('TAG_MERGE_TARGET_NOT_FOUND', `合并目标「${mergeInto}」不存在。`);
        if (m.status === 'ambiguous') return fail('TAG_AMBIGUOUS', '合并目标存在多个同名标签，请改用其 tag_id。');
        if (m.tag.id === target.tag.id) return fail('TAG_MERGE_SELF', '合并目标不能是被删除标签自身。');
        mergeTarget = { id: m.tag.id, name: m.tag.name };
    }

    const map = tagMap && typeof tagMap === 'object' ? tagMap : {};
    const affected = [];
    let removedRefCount = 0;
    for (const key of Object.keys(map)) {
        const arr = map[key];
        if (!Array.isArray(arr) || !arr.includes(target.tag.id)) continue;
        const before = arr.slice();
        const after = arr.filter((x) => x !== target.tag.id);
        let added = [];
        if (mergeTarget && !after.includes(mergeTarget.id)) {
            after.push(mergeTarget.id);
            added = [mergeTarget.id];
        }
        // removedRefCount 只统计被删除的 target 引用次数；merge 追加的 mergeTarget 是独立新增动作，
        // 不能从删除数里扣减（旧公式 before-after-added 在「仅 target 引用 + merge 追加」时会算出 -1，真机 D1 回归）。
        removedRefCount += before.filter((x) => x === target.tag.id).length;
        affected.push({ key, removed: [target.tag.id], added, before, after });
    }

    return {
        ok: true,
        target: { id: target.tag.id, name: target.tag.name },
        mergeTarget,
        affected,
        affectedKeys: affected.length,
        removedRefCount,
    };
}

/**
 * 绑定标签计划（去重；新 key 初始化为单元素数组）。
 * 标签定义缺失且 createIfMissing 时返回 needsCreate，由执行器先建后绑。
 */
export function planTagBind(tagMap, { entityKey, tagId = null, tagName = null, existingTags = [], createIfMissing = false } = {}) {
    if (!entityKey || typeof entityKey !== 'string') return fail('TAG_ENTITY_KEY_REQUIRED', '缺少解析后的实体 key。');
    const located = findTagIndex(existingTags, { id: tagId, name: tagName });
    if (located.status === 'not_found') {
        if (createIfMissing === true && tagName) {
            return { ok: true, needsCreate: true, entityKey, tagName: String(tagName).trim() };
        }
        return fail('TAG_NOT_FOUND', `标签「${tagId || tagName || ''}」不存在；可传 create_if_missing:true 自动创建。`);
    }
    if (located.status === 'ambiguous') return fail('TAG_AMBIGUOUS', '存在多个同名标签，请改用 tag_id。');
    const resolvedTagId = located.tag.id;

    const map = tagMap && typeof tagMap === 'object' ? tagMap : {};
    const current = Array.isArray(map[entityKey]) ? map[entityKey] : null;
    if (!current) {
        return { ok: true, key: entityKey, tagId: resolvedTagId, added: true, noop: false, initialized: true, after: [resolvedTagId] };
    }
    if (current.includes(resolvedTagId)) {
        return { ok: true, key: entityKey, tagId: resolvedTagId, added: false, noop: true, initialized: false, after: current.slice() };
    }
    const after = [...current, resolvedTagId];
    return { ok: true, key: entityKey, tagId: resolvedTagId, added: true, noop: false, initialized: false, after };
}

/** 解绑标签计划（tag_id 显式时即使标签定义已删也允许按 id 移除）。 */
export function planTagUnbind(tagMap, { entityKey, tagId = null, tagName = null, existingTags = [] } = {}) {
    if (!entityKey || typeof entityKey !== 'string') return fail('TAG_ENTITY_KEY_REQUIRED', '缺少解析后的实体 key。');
    let resolvedTagId = tagId === undefined || tagId === null ? '' : String(tagId).trim();
    if (!resolvedTagId) {
        const located = findTagIndex(existingTags, { name: tagName });
        if (located.status === 'not_found') return fail('TAG_NOT_FOUND', `标签「${tagName || ''}」不存在。`);
        if (located.status === 'ambiguous') return fail('TAG_AMBIGUOUS', '存在多个同名标签，请改用 tag_id。');
        resolvedTagId = located.tag.id;
    }
    if (!resolvedTagId) return fail('TAG_ID_REQUIRED', '请提供 tag_id 或 tag_name。');

    const map = tagMap && typeof tagMap === 'object' ? tagMap : {};
    const current = Array.isArray(map[entityKey]) ? map[entityKey] : null;
    if (!current || !current.includes(resolvedTagId)) {
        return { ok: true, key: entityKey, tagId: resolvedTagId, removed: false, noop: true, after: current ? current.slice() : [] };
    }
    const after = current.filter((x) => x !== resolvedTagId);
    return { ok: true, key: entityKey, tagId: resolvedTagId, removed: true, noop: false, after };
}

/**
 * Prune 计划（复刻 onTagsPruneClick）：
 *  - unusedTags：标签定义中未被任何 tag_map 引用者；
 *  - orphanKeys：tag_map 中 key 不在 [characters.avatar, groups.id] 者。
 * 纯函数，dry_run 预览与实际执行共用同一计划。
 */
export function planTagPrune(tags, tagMap, { characters = [], groups = [] } = {}) {
    const list = Array.isArray(tags) ? tags : [];
    const map = tagMap && typeof tagMap === 'object' ? tagMap : {};
    const entityKeys = new Set([
        ...(Array.isArray(characters) ? characters.map((c) => String(c?.avatar ?? '')).filter(Boolean) : []),
        ...(Array.isArray(groups) ? groups.map((g) => String(g?.id ?? '')).filter(Boolean) : []),
    ]);
    const usedTagIds = new Set();
    for (const arr of Object.values(map)) {
        if (Array.isArray(arr)) for (const id of arr) if (typeof id === 'string') usedTagIds.add(id);
    }
    const unusedTags = list
        .filter((t) => t && !usedTagIds.has(t.id))
        .map((t) => ({ id: t.id, name: t.name }));
    const orphanKeys = Object.keys(map).filter((k) => !entityKeys.has(k));
    return {
        ok: true,
        unusedTags,
        unusedCount: unusedTags.length,
        orphanKeys,
        orphanCount: orphanKeys.length,
        totalTagCount: list.length,
        totalMapKeyCount: Object.keys(map).length,
    };
}

/** 统计某标签在 tag_map 中的引用次数与实体 key 列表。 */
export function countTagUsage(tagMap, tagId) {
    const map = tagMap && typeof tagMap === 'object' ? tagMap : {};
    const keys = [];
    let count = 0;
    for (const key of Object.keys(map)) {
        if (Array.isArray(map[key]) && map[key].includes(tagId)) {
            keys.push(key);
            count += 1;
        }
    }
    return { count, keys };
}

/** 标签摘要投影（不含完整字段，usageCount 可选）。 */
export function projectTagSummary(tag, { usageCount = 0 } = {}) {
    if (!tag || typeof tag !== 'object') return null;
    const folder = String(tag.folder_type ?? TAG_FOLDER_DEFAULT_TYPE).toUpperCase();
    return {
        id: String(tag.id ?? ''),
        name: tag.name ?? '',
        color: tag.color ?? '',
        color2: tag.color2 ?? '',
        folderType: folder,
        folderLabel: { OPEN: '打开文件夹', CLOSED: '关闭文件夹', NONE: '普通标签' }[folder] || folder,
        sortOrder: Number(tag.sort_order ?? 0),
        createDate: Number(tag.create_date ?? 0),
        isHiddenOnCharacterCard: !!tag.is_hidden_on_character_card,
        filterState: String(tag.filter_state ?? TAG_FILTER_STATE_DEFAULT),
        usageCount: Number(usageCount ?? 0),
    };
}

/** 标签全文投影（保留持久化字段，附加引用实体）。 */
export function projectTagFull(tag, { tagMap = null, characters = [], groups = [] } = {}) {
    if (!tag || typeof tag !== 'object') return null;
    const usage = tagMap ? countTagUsage(tagMap, tag.id) : { count: 0, keys: [] };
    const entities = usage.keys.map((key) => {
        const resolved = resolveEntityKey(key, { characters, groups });
        return { key, kind: resolved.kind, label: resolved.label, status: resolved.status };
    });
    return {
        ...tag,
        folderType: String(tag.folder_type ?? TAG_FOLDER_DEFAULT_TYPE).toUpperCase(),
        filterState: String(tag.filter_state ?? TAG_FILTER_STATE_DEFAULT).toUpperCase(),
        sortOrder: Number(tag.sort_order ?? 0),
        isHiddenOnCharacterCard: !!tag.is_hidden_on_character_card,
        usageCount: usage.count,
        entities,
    };
}

/** tag_map 概览：每个实体 key 解析为标签摘要与实体名。 */
export function projectTagMapOverview(tagMap, { tags = [], characters = [], groups = [] } = {}) {
    const map = tagMap && typeof tagMap === 'object' ? tagMap : {};
    const tagById = new Map((Array.isArray(tags) ? tags : []).map((t) => [String(t.id), t]));
    return Object.keys(map).map((key) => {
        const resolved = resolveEntityKey(key, { characters, groups });
        const ids = Array.isArray(map[key]) ? map[key] : [];
        return {
            key,
            kind: resolved.kind,
            label: resolved.label,
            status: resolved.status,
            tags: ids.map((id) => {
                const t = tagById.get(String(id));
                return t ? { id: String(t.id), name: t.name, color: t.color ?? '' } : { id: String(id), name: '(已删除标签)', color: '' };
            }),
        };
    });
}
