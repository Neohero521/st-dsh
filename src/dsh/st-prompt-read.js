// src/dsh/st-prompt-read.js
// v0.34.0 对话补全预设「提示词管理器」条目级纯函数层。
// 字段与结构对齐 SillyTavern 1.19 public/scripts/PromptManager.js：
//   - serviceSettings（openai 聊天补全即 oai_settings）.prompts：Prompt 条目本体数组；
//   - serviceSettings.prompt_order：[{ character_id, order: [{ identifier, enabled }] }]，
//     openai 聊天补全 strategy='global'、dummyId=100001（见 openai.js setupChatCompletionPromptManager）；
//   - 列表渲染 getPromptsForCharacter 严格按 prompt_order.order 映射 prompts，order 缺失的条目不会显示；
//   - 启用态/排序存于 order 条目（handleToggle 改 orderEntry.enabled，拖拽只重排 order）；
//   - 内置 12 条 system_prompt=true（main/nsfw/dialogueExamples/jailbreak/chatHistory/
//     worldInfoAfter/worldInfoBefore/enhanceDefinitions/charDescription/charPersonality/scenario/
//     personaDescription），官方 isPromptDeletionAllowed = !system_prompt，故内置不可删；
//   - marker 条目（charDescription/chatHistory 等注入占位）默认不可切换，FORCE_TOGGLE 白名单除外；
//   - 重置仅 main/nsfw/jailbreak/enhanceDefinitions 四条，内容来自 configuration.defaultPrompts。
// 本文件不碰 DOM/fetch/PromptManager 实例，便于 Node 单测；工具层负责取 host.oai_settings 与落盘。

export const PROMPT_ROLES = Object.freeze(['system', 'user', 'assistant']);

export const INJECTION_POSITION_RELATIVE = 0;
export const INJECTION_POSITION_ABSOLUTE = 1;

/** openai 聊天补全 global 策略的 dummy character id（openai.js configuration.promptOrder.dummyId）。 */
export const GLOBAL_PROMPT_ORDER_CHARACTER_ID = 100001;

/** ST 1.19 chatCompletionDefaultPrompts 内置 12 条 identifier（全部 system_prompt=true）。 */
export const BUILTIN_PROMPT_IDS = Object.freeze([
    'main',
    'nsfw',
    'dialogueExamples',
    'jailbreak',
    'chatHistory',
    'worldInfoAfter',
    'worldInfoBefore',
    'enhanceDefinitions',
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
]);

/** 官方 isPromptToggleAllowed 中强制允许切换的 marker/system 条目。 */
export const FORCE_TOGGLE_PROMPT_IDS = Object.freeze([
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
    'worldInfoBefore',
    'worldInfoAfter',
    'main',
    'chatHistory',
    'dialogueExamples',
]);

/** 官方 isPromptEditAllowed 中强制允许编辑的来源占位条目。 */
export const FORCE_EDIT_PROMPT_IDS = Object.freeze([
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
    'worldInfoBefore',
    'worldInfoAfter',
]);

/** 官方 handleResetPrompt 支持重置的四条系统提示词。 */
export const RESETTABLE_PROMPT_IDS = Object.freeze(['main', 'nsfw', 'jailbreak', 'enhanceDefinitions']);

/** 官方 promptManagerDefaultPromptOrder（顺序即注入顺序，enabled 为默认开关）。 */
export const DEFAULT_PROMPT_ORDER = Object.freeze([
    { identifier: 'main', enabled: true },
    { identifier: 'worldInfoBefore', enabled: true },
    { identifier: 'personaDescription', enabled: true },
    { identifier: 'charDescription', enabled: true },
    { identifier: 'charPersonality', enabled: true },
    { identifier: 'scenario', enabled: true },
    { identifier: 'enhanceDefinitions', enabled: false },
    { identifier: 'nsfw', enabled: true },
    { identifier: 'worldInfoAfter', enabled: true },
    { identifier: 'dialogueExamples', enabled: true },
    { identifier: 'chatHistory', enabled: true },
    { identifier: 'jailbreak', enabled: true },
]);

/** 重置兜底默认内容（取自 PromptManager.js chatCompletionDefaultPrompts；真机优先用运行时 defaultPrompts）。 */
export const DEFAULT_PROMPT_CONTENT = Object.freeze({
    main: "Write {{char}}'s next reply in a fictional chat between {{charIfNotGroup}} and {{user}}.",
    nsfw: '',
    jailbreak: '',
    enhanceDefinitions: "If you have more knowledge of {{char}}, add to the character's lore and personality to enhance them but keep the Character Sheet's definitions absolute.",
});

const MAX_NAME = 200;
const MAX_CONTENT = 200000;
const MAX_TRIGGER = 32;

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cloneJson(v) {
    return JSON.parse(JSON.stringify(v));
}

function fail(error, message, extra = {}) {
    return { ok: false, error, message, ...extra };
}

function normalizeRole(role) {
    const r = String(role ?? 'system').trim().toLowerCase();
    if (!r) return { ok: true, role: 'system' };
    if (!PROMPT_ROLES.includes(r)) {
        return { ok: false, error: 'PROMPT_ROLE_INVALID', message: `role 仅支持 ${PROMPT_ROLES.join(' / ')}，收到「${role}」。` };
    }
    return { ok: true, role: r };
}

function normalizeNonNegInt(value, field, { defaultValue = 0, max = 100000 } = {}) {
    if (value === undefined || value === null || value === '') return { ok: true, value: defaultValue };
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > max) {
        return { ok: false, error: 'PROMPT_FIELD_INVALID', message: `${field} 必须是 0-${max} 的非负整数，收到「${value}」。` };
    }
    return { ok: true, value: n };
}

function normalizeTrigger(value) {
    if (value === undefined || value === null) return { ok: true, value: [] };
    if (!Array.isArray(value)) return { ok: false, error: 'PROMPT_FIELD_INVALID', message: 'injection_trigger 必须是字符串数组。' };
    const out = [];
    for (const item of value.slice(0, MAX_TRIGGER)) {
        const s = String(item ?? '').trim();
        if (s && !out.includes(s)) out.push(s);
    }
    return { ok: true, value: out };
}

function normalizeBool(value, defaultValue = false) {
    if (value === undefined || value === null) return defaultValue;
    return value === true || value === 'true' || value === 1 || value === '1';
}

/** 定位参数归一：identifier 优先，其次 name，最后 index。 */
export function normalizePromptLocator(args = {}) {
    const identifier = String(args.identifier ?? args.id ?? '').trim();
    const name = String(args.name ?? args.prompt_name ?? '').trim();
    let index = null;
    if (args.index !== undefined && args.index !== null && args.index !== '') {
        const n = Number(args.index);
        if (Number.isInteger(n) && n >= 0) index = n;
    }
    return { identifier: identifier || null, name: name || null, index };
}

/**
 * 在 prompts 数组中定位条目。
 * @returns {{ok:true,index:number,prompt:object}|{ok:false,error:string,message:string,candidates?:string[]}}
 */
export function findPromptIndex(prompts, locator) {
    if (!Array.isArray(prompts)) {
        return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    }
    const { identifier, name, index } = locator || {};

    if (identifier) {
        let idx = prompts.findIndex((p) => isPlainObject(p) && p.identifier === identifier);
        if (idx === -1) {
            const lower = identifier.toLowerCase();
            idx = prompts.findIndex((p) => isPlainObject(p) && String(p.identifier ?? '').toLowerCase() === lower);
        }
        if (idx === -1) {
            return fail('PROMPT_NOT_FOUND', `未找到 identifier 为「${identifier}」的提示词条目。`, {
                candidates: prompts.map((p) => p?.identifier).filter(Boolean).slice(0, 60),
            });
        }
        return { ok: true, index: idx, prompt: prompts[idx] };
    }

    if (name) {
        const wanted = name.toLowerCase();
        const matches = [];
        prompts.forEach((p, i) => {
            if (isPlainObject(p) && String(p.name ?? '').trim().toLowerCase() === wanted) matches.push(i);
        });
        if (matches.length === 0) {
            return fail('PROMPT_NOT_FOUND', `未找到名称为「${name}」的提示词条目。`, {
                candidates: prompts.map((p) => p?.name).filter(Boolean).slice(0, 60),
            });
        }
        if (matches.length > 1) {
            return fail('PROMPT_NAME_AMBIGUOUS', `名称「${name}」匹配到 ${matches.length} 条，请改用 identifier 或 index 精确定位。`, {
                candidates: matches.map((i) => prompts[i]?.identifier),
            });
        }
        return { ok: true, index: matches[0], prompt: prompts[matches[0]] };
    }

    // 注意：index 缺省为 undefined，不能用 `index !== null`——undefined !== null 为 true 会误入本分支，
    // 随后 prompts[undefined] 得到 undefined，projectPromptRead 访问 found.prompt.identifier 即抛 TypeError。
    if (index !== undefined && index !== null) {
        const idx = Number(index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= prompts.length) {
            return fail('PROMPT_INDEX_OUT_OF_RANGE', `index ${index} 非法或越界（共 ${prompts.length} 条，需为 0..${Math.max(prompts.length - 1, 0)} 的整数）。`);
        }
        return { ok: true, index: idx, prompt: prompts[idx] };
    }

    return fail('INVALID_ARGS', '必须提供 identifier / name / index 之一来定位提示词条目。', {
        candidates: prompts.map((p) => p?.identifier).filter(Boolean).slice(0, 60),
    });
}

/** 查找 global 策略的 prompt_order 条目（character_id 匹配，数字/字符串兼容）。 */
export function findGlobalOrderEntry(promptOrder, characterId = GLOBAL_PROMPT_ORDER_CHARACTER_ID) {
    if (!Array.isArray(promptOrder)) return null;
    const idx = promptOrder.findIndex((list) => isPlainObject(list) && String(list.character_id) === String(characterId));
    if (idx === -1) return null;
    const entry = promptOrder[idx];
    return { index: idx, entry, order: Array.isArray(entry.order) ? entry.order : [] };
}

/** 深拷贝 prompt_order 并确保 global 条目存在；返回新数组与条目引用。 */
function ensureGlobalOrder(promptOrder, characterId) {
    const next = Array.isArray(promptOrder) ? cloneJson(promptOrder) : [];
    let found = next.find((list) => isPlainObject(list) && String(list.character_id) === String(characterId));
    if (!found) {
        found = { character_id: characterId, order: [] };
        next.push(found);
    }
    if (!Array.isArray(found.order)) found.order = [];
    return { promptOrder: next, entry: found, order: found.order };
}

function orderEntryFor(order, identifier) {
    return order.find((e) => isPlainObject(e) && e.identifier === identifier) ?? null;
}

/** 列表项投影（不含完整 content，除非 includeContent）。 */
export function projectPromptSummary(prompt, orderEntry, index, { includeContent = false } = {}) {
    const content = String(prompt?.content ?? '');
    const enabled = orderEntry ? orderEntry.enabled === true : prompt?.enabled === true;
    const summary = {
        index,
        identifier: prompt?.identifier ?? null,
        name: prompt?.name ?? '',
        role: prompt?.role ?? 'system',
        enabled,
        inOrder: !!orderEntry,
        system_prompt: prompt?.system_prompt === true,
        marker: prompt?.marker === true,
        position: prompt?.position ?? null,
        injection_position: prompt?.injection_position ?? 0,
        injection_depth: prompt?.injection_depth ?? 0,
        injection_order: prompt?.injection_order ?? 0,
        injection_trigger: Array.isArray(prompt?.injection_trigger) ? prompt.injection_trigger : [],
        forbid_overrides: prompt?.forbid_overrides === true,
        extension: prompt?.extension === true,
        contentLength: content.length,
        contentPreview: content.length > 160 ? `${content.slice(0, 160)}…` : content,
    };
    if (includeContent) summary.content = content;
    return summary;
}

/**
 * 按 prompt_order 顺序投影提示词列表；order 中缺失但 prompts 里存在的条目追加到末尾（inOrder=false）。
 */
export function projectPromptList(prompts, promptOrder, options = {}) {
    const characterId = options.characterId ?? GLOBAL_PROMPT_ORDER_CHARACTER_ID;
    const includeContent = options.includeContent === true;
    const enabledOnly = options.enabledOnly === true;
    if (!Array.isArray(prompts)) {
        return { ok: false, error: 'PROMPT_STORE_INVALID', message: 'oai_settings.prompts 不是数组。' };
    }
    const global = findGlobalOrderEntry(promptOrder, characterId);
    const order = global?.order ?? [];
    const byId = new Map();
    prompts.forEach((p, i) => { if (isPlainObject(p) && p.identifier) byId.set(p.identifier, { prompt: p, index: i }); });

    const out = [];
    const seen = new Set();
    order.forEach((entry) => {
        if (!isPlainObject(entry) || !entry.identifier) return;
        const hit = byId.get(entry.identifier);
        if (!hit) return; // 孤儿 order 引用（prompts 已删）跳过
        seen.add(entry.identifier);
        out.push(projectPromptSummary(hit.prompt, entry, hit.index, { includeContent }));
    });
    prompts.forEach((p, i) => {
        if (!isPlainObject(p) || !p.identifier || seen.has(p.identifier)) return;
        out.push(projectPromptSummary(p, null, i, { includeContent }));
    });

    const filtered = enabledOnly ? out.filter((p) => p.enabled) : out;
    return {
        ok: true,
        characterId,
        count: out.length,
        enabledCount: out.filter((p) => p.enabled).length,
        orderCount: order.length,
        prompts: filtered,
    };
}

/** 读取单条完整提示词（含 order 启用态）。 */
export function projectPromptRead(prompts, promptOrder, locator, options = {}) {
    const characterId = options.characterId ?? GLOBAL_PROMPT_ORDER_CHARACTER_ID;
    const found = findPromptIndex(prompts, locator);
    if (!found.ok) return found;
    const global = findGlobalOrderEntry(promptOrder, characterId);
    const entry = global ? orderEntryFor(global.order, found.prompt.identifier) : null;
    return {
        ok: true,
        characterId,
        index: found.index,
        prompt: cloneJson(found.prompt),
        orderEntry: entry ? cloneJson(entry) : null,
        enabled: entry ? entry.enabled === true : found.prompt.enabled === true,
    };
}

/** 校验新建 identifier：非空、合法字符、不与现有重复。 */
function validateNewIdentifier(identifier, prompts) {
    const id = String(identifier ?? '').trim();
    if (!id) return fail('PROMPT_IDENTIFIER_REQUIRED', '新建提示词必须提供 identifier（或由工具层生成）。');
    if (id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(id)) {
        return fail('PROMPT_IDENTIFIER_INVALID', 'identifier 仅允许 1-128 位字母/数字/下划线/连字符。');
    }
    if (prompts.some((p) => isPlainObject(p) && p.identifier === id)) {
        return fail('PROMPT_IDENTIFIER_DUPLICATE', `identifier「${id}」已存在，请换一个。`);
    }
    return { ok: true, identifier: id };
}

/**
 * 新建提示词条目：写入 prompts 并同步加入 global prompt_order（默认 enabled）。
 * @param {Array} prompts 原 prompts 数组（不被修改）
 * @param {Array} promptOrder 原 prompt_order 数组（不被修改）
 * @param {object} args 字段（name/content/role/enabled/injection 系列字段/forbid_overrides/position/injection_trigger）
 * @param {object} options { characterId, newIdentifier }
 */
export function buildPromptCreatePlan(prompts, promptOrder, args = {}, options = {}) {
    if (!Array.isArray(prompts)) return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    const characterId = options.characterId ?? GLOBAL_PROMPT_ORDER_CHARACTER_ID;

    const name = String(args.name ?? '').trim();
    if (!name) return fail('PROMPT_NAME_REQUIRED', '新建提示词必须提供 name（显示名）。');
    if (name.length > MAX_NAME) return fail('PROMPT_NAME_TOO_LONG', `name 最长 ${MAX_NAME} 字符。`);

    const content = String(args.content ?? '');
    if (content.length > MAX_CONTENT) return fail('PROMPT_CONTENT_TOO_LONG', `content 最长 ${MAX_CONTENT} 字符。`);

    const roleNorm = normalizeRole(args.role);
    if (!roleNorm.ok) return roleNorm;

    const posNorm = normalizeNonNegInt(args.injection_position, 'injection_position', { defaultValue: 0, max: 1 });
    if (!posNorm.ok) return posNorm;
    const depthNorm = normalizeNonNegInt(args.injection_depth, 'injection_depth', { defaultValue: 0 });
    if (!depthNorm.ok) return depthNorm;
    const orderNorm = normalizeNonNegInt(args.injection_order, 'injection_order', { defaultValue: 0 });
    if (!orderNorm.ok) return orderNorm;
    const triggerNorm = normalizeTrigger(args.injection_trigger);
    if (!triggerNorm.ok) return triggerNorm;

    const idNorm = validateNewIdentifier(options.newIdentifier || args.identifier, prompts);
    if (!idNorm.ok) return idNorm;

    const enabled = normalizeBool(args.enabled, true);
    const newPrompt = {
        identifier: idNorm.identifier,
        name,
        role: roleNorm.role,
        content,
        system_prompt: false,
        marker: false,
        enabled,
        position: args.position ?? 0,
        injection_position: posNorm.value,
        injection_depth: depthNorm.value,
        injection_order: orderNorm.value,
        injection_trigger: triggerNorm.value,
        forbid_overrides: normalizeBool(args.forbid_overrides, false),
        extension: false,
    };

    const nextPrompts = cloneJson(prompts);
    nextPrompts.push(newPrompt);

    const { promptOrder: nextOrder, order } = ensureGlobalOrder(promptOrder, characterId);
    order.push({ identifier: idNorm.identifier, enabled });

    return {
        ok: true,
        prompts: nextPrompts,
        promptOrder: nextOrder,
        identifier: idNorm.identifier,
        name,
        enabled,
        characterId,
        orderAdded: true,
    };
}

/** 允许更新的字段白名单（identifier/system_prompt/marker 不可改）。 */
const UPDATE_FIELDS = ['name', 'content', 'role', 'enabled', 'position', 'injection_position',
    'injection_depth', 'injection_order', 'injection_trigger', 'forbid_overrides'];

/**
 * 更新提示词条目（白名单字段），enabled 变更同步 global order 条目。
 */
export function buildPromptUpdatePlan(prompts, promptOrder, args = {}, options = {}) {
    if (!Array.isArray(prompts)) return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    const characterId = options.characterId ?? GLOBAL_PROMPT_ORDER_CHARACTER_ID;
    const locator = normalizePromptLocator(args);
    const found = findPromptIndex(prompts, locator);
    if (!found.ok) return found;

    const nextPrompts = cloneJson(prompts);
    const target = nextPrompts[found.index];
    const changes = [];
    const record = (field, before, after) => {
        if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ field, before, after });
    };

    if (args.new_name !== undefined) {
        const name = String(args.new_name).trim();
        if (!name) return fail('PROMPT_NAME_REQUIRED', 'new_name 不能为空。');
        if (name.length > MAX_NAME) return fail('PROMPT_NAME_TOO_LONG', `new_name 最长 ${MAX_NAME} 字符。`);
        record('name', target.name, name);
        target.name = name;
    }
    if (args.content !== undefined) {
        const content = String(args.content);
        if (content.length > MAX_CONTENT) return fail('PROMPT_CONTENT_TOO_LONG', `content 最长 ${MAX_CONTENT} 字符。`);
        record('content', target.content, content);
        target.content = content;
    }
    if (args.role !== undefined) {
        const roleNorm = normalizeRole(args.role);
        if (!roleNorm.ok) return roleNorm;
        record('role', target.role, roleNorm.role);
        target.role = roleNorm.role;
    }
    if (args.position !== undefined) {
        const pos = Number(args.position);
        if (!Number.isInteger(pos)) return fail('PROMPT_FIELD_INVALID', 'position 必须是整数。');
        record('position', target.position, pos);
        target.position = pos;
    }
    if (args.injection_position !== undefined) {
        const n = normalizeNonNegInt(args.injection_position, 'injection_position', { defaultValue: 0, max: 1 });
        if (!n.ok) return n;
        record('injection_position', target.injection_position, n.value);
        target.injection_position = n.value;
    }
    if (args.injection_depth !== undefined) {
        const n = normalizeNonNegInt(args.injection_depth, 'injection_depth');
        if (!n.ok) return n;
        record('injection_depth', target.injection_depth, n.value);
        target.injection_depth = n.value;
    }
    if (args.injection_order !== undefined) {
        const n = normalizeNonNegInt(args.injection_order, 'injection_order');
        if (!n.ok) return n;
        record('injection_order', target.injection_order, n.value);
        target.injection_order = n.value;
    }
    if (args.injection_trigger !== undefined) {
        const t = normalizeTrigger(args.injection_trigger);
        if (!t.ok) return t;
        record('injection_trigger', target.injection_trigger ?? [], t.value);
        target.injection_trigger = t.value;
    }
    if (args.forbid_overrides !== undefined) {
        const v = normalizeBool(args.forbid_overrides, false);
        record('forbid_overrides', target.forbid_overrides === true, v);
        target.forbid_overrides = v;
    }

    // enabled 同步到 global order（官方启用态存于 order 条目）。
    let nextOrder = cloneJson(promptOrder);
    let orderTouched = false;
    if (args.enabled !== undefined) {
        const enabled = normalizeBool(args.enabled, false);
        const { promptOrder: ensured, order } = ensureGlobalOrder(nextOrder, characterId);
        nextOrder = ensured;
        const entry = orderEntryFor(order, target.identifier);
        if (entry) {
            record('enabled', entry.enabled === true, enabled);
            entry.enabled = enabled;
        } else {
            order.push({ identifier: target.identifier, enabled });
            record('enabled', false, enabled);
        }
        orderTouched = true;
        target.enabled = enabled;
    }

    if (changes.length === 0 && !orderTouched) {
        return { ok: true, noop: true, changedCount: 0, prompts, promptOrder, index: found.index, identifier: target.identifier, changes: [] };
    }

    return {
        ok: true,
        noop: false,
        changedCount: changes.length,
        prompts: nextPrompts,
        promptOrder: nextOrder,
        index: found.index,
        identifier: target.identifier,
        name: target.name,
        changes,
    };
}

/**
 * 启用/禁用切换（带官方 marker 保护）。
 * marker 且不在 FORCE_TOGGLE 白名单的条目禁止切换（对齐 isPromptToggleAllowed）。
 */
export function buildPromptTogglePlan(prompts, promptOrder, args = {}, options = {}) {
    if (!Array.isArray(prompts)) return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    const characterId = options.characterId ?? GLOBAL_PROMPT_ORDER_CHARACTER_ID;
    const locator = normalizePromptLocator(args);
    const found = findPromptIndex(prompts, locator);
    if (!found.ok) return found;
    const prompt = found.prompt;

    if (prompt.marker === true && !FORCE_TOGGLE_PROMPT_IDS.includes(prompt.identifier)) {
        return fail('PROMPT_TOGGLE_FORBIDDEN', `条目「${prompt.name || prompt.identifier}」是 marker 注入占位，酒馆不允许切换启用状态。`);
    }

    let enabled;
    if (args.enabled !== undefined) {
        enabled = normalizeBool(args.enabled, false);
    } else {
        const global = findGlobalOrderEntry(promptOrder, characterId);
        const entry = global ? orderEntryFor(global.order, prompt.identifier) : null;
        const current = entry ? entry.enabled === true : prompt.enabled === true;
        enabled = !current;
    }

    return buildPromptUpdatePlan(prompts, promptOrder, { ...args, enabled }, { characterId });
}

/**
 * 删除提示词条目：system_prompt=true（内置）禁止删除；同时清理所有 prompt_order 中的引用。
 */
export function buildPromptDeletePlan(prompts, promptOrder, args = {}, options = {}) {
    if (!Array.isArray(prompts)) return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    const locator = normalizePromptLocator(args);
    const found = findPromptIndex(prompts, locator);
    if (!found.ok) return found;
    const prompt = found.prompt;

    if (prompt.system_prompt === true) {
        return fail('PROMPT_SYSTEM_PROTECTED', `内置系统提示词「${prompt.name || prompt.identifier}」受保护，不能删除（可禁用或编辑内容）。`);
    }

    const nextPrompts = cloneJson(prompts);
    nextPrompts.splice(found.index, 1);

    const nextOrder = Array.isArray(promptOrder) ? cloneJson(promptOrder) : [];
    let removedReferences = 0;
    for (const list of nextOrder) {
        if (!isPlainObject(list) || !Array.isArray(list.order)) continue;
        const before = list.order.length;
        list.order = list.order.filter((e) => !(isPlainObject(e) && e.identifier === prompt.identifier));
        removedReferences += before - list.order.length;
    }

    return {
        ok: true,
        prompts: nextPrompts,
        promptOrder: nextOrder,
        removed: { identifier: prompt.identifier, name: prompt.name ?? '' },
        removedReferences,
    };
}

/**
 * 重排 global prompt_order（只动 order 数组，不动 prompts 存储顺序；对齐官方拖拽写回）。
 * 支持 args.order（全量 identifier 排列）或 args.move={identifier,to_index|after|before}。
 */
export function buildPromptReorderPlan(prompts, promptOrder, args = {}, options = {}) {
    if (!Array.isArray(prompts)) return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    const characterId = options.characterId ?? GLOBAL_PROMPT_ORDER_CHARACTER_ID;
    const global = findGlobalOrderEntry(promptOrder, characterId);
    if (!global) {
        return fail('PROMPT_ORDER_MISSING', `未找到 character_id=${characterId} 的 global prompt_order；可先创建/启用一条提示词以初始化顺序。`);
    }
    const current = global.order;
    const idOf = (e) => (isPlainObject(e) ? e.identifier : null);
    const currentIds = current.map(idOf).filter(Boolean);

    let nextOrderArray = null;

    if (Array.isArray(args.order)) {
        const wanted = args.order.map((x) => String(x ?? '').trim()).filter(Boolean);
        if (wanted.length !== currentIds.length) {
            return fail('PROMPT_ORDER_INVALID', `order 数组长度 ${wanted.length} 与当前顺序条目数 ${currentIds.length} 不一致；需提供完整排列。`);
        }
        const dup = wanted.filter((id, i) => wanted.indexOf(id) !== i);
        if (dup.length) return fail('PROMPT_ORDER_INVALID', `order 数组存在重复 identifier：${[...new Set(dup)].join(', ')}。`);
        const missing = currentIds.filter((id) => !wanted.includes(id));
        const extra = wanted.filter((id) => !currentIds.includes(id));
        if (missing.length || extra.length) {
            return fail('PROMPT_ORDER_INVALID', `order 集合不一致：缺失 ${missing.join(',') || '无'}；多余 ${extra.join(',') || '无'}。`);
        }
        const map = new Map(current.map((e) => [e.identifier, e]));
        nextOrderArray = wanted.map((id) => cloneJson(map.get(id)));
    } else if (isPlainObject(args.move)) {
        const moveId = String(args.move.identifier ?? args.identifier ?? '').trim();
        if (!moveId) return fail('INVALID_ARGS', 'move 模式必须提供 identifier。');
        const from = currentIds.indexOf(moveId);
        if (from === -1) return fail('PROMPT_NOT_FOUND', `order 中不存在 identifier「${moveId}」。`);
        const arr = cloneJson(current);
        const [moved] = arr.splice(from, 1);

        if (args.move.to_index !== undefined && args.move.to_index !== null && args.move.to_index !== '') {
            const to = Number(args.move.to_index);
            if (!Number.isInteger(to) || to < 0 || to > arr.length) {
                return fail('PROMPT_ORDER_INVALID', `to_index 必须是 0-${arr.length} 的整数。`);
            }
            arr.splice(to, 0, moved);
        } else {
            const anchorId = String(args.move.after ?? args.move.before ?? '').trim();
            if (!anchorId) return fail('INVALID_ARGS', 'move 模式需提供 to_index 或 after/before 锚点。');
            const anchorIdx = arr.findIndex((e) => e.identifier === anchorId);
            if (anchorIdx === -1) return fail('PROMPT_NOT_FOUND', `锚点 identifier「${anchorId}」不在 order 中。`);
            if (args.move.after !== undefined) arr.splice(anchorIdx + 1, 0, moved);
            else arr.splice(anchorIdx, 0, moved);
        }
        nextOrderArray = arr;
    } else {
        return fail('INVALID_ARGS', '必须提供 order（完整 identifier 排列）或 move（{identifier,to_index|after|before}）。');
    }

    const nextPromptOrder = cloneJson(promptOrder);
    const target = nextPromptOrder.find((list) => isPlainObject(list) && String(list.character_id) === String(characterId));
    target.order = nextOrderArray;

    return {
        ok: true,
        promptOrder: nextPromptOrder,
        characterId,
        order: nextOrderArray,
        moved: true,
    };
}

/**
 * 重置内置提示词内容（仅 main/nsfw/jailbreak/enhanceDefinitions）。
 * @param {object} defaultPrompts 运行时 configuration.defaultPrompts（工具层从 promptManager 取）；缺省用内置兜底。
 */
export function buildPromptResetPlan(prompts, args = {}, options = {}) {
    if (!Array.isArray(prompts)) return fail('PROMPT_STORE_INVALID', 'oai_settings.prompts 不是数组。');
    const locator = normalizePromptLocator(args);
    const found = findPromptIndex(prompts, locator);
    if (!found.ok) return found;
    const prompt = found.prompt;

    if (!RESETTABLE_PROMPT_IDS.includes(prompt.identifier)) {
        return fail('PROMPT_RESET_UNSUPPORTED', `条目「${prompt.name || prompt.identifier}」不是可重置的内置系统提示词（仅 main/nsfw/jailbreak/enhanceDefinitions 支持重置）。`);
    }

    const runtimeDefaults = isPlainObject(options.defaultPrompts) ? options.defaultPrompts : {};
    const fallback = DEFAULT_PROMPT_CONTENT[prompt.identifier] ?? '';
    const content = runtimeDefaults[prompt.identifier] !== undefined && runtimeDefaults[prompt.identifier] !== null
        ? String(runtimeDefaults[prompt.identifier])
        : fallback;

    const resetName = {
        main: 'Main Prompt',
        nsfw: 'Nsfw Prompt',
        jailbreak: 'Jailbreak Prompt',
        enhanceDefinitions: 'Enhance Definitions',
    }[prompt.identifier];

    const nextPrompts = cloneJson(prompts);
    const target = nextPrompts[found.index];
    const before = { name: target.name, content: target.content, forbid_overrides: target.forbid_overrides };
    target.name = resetName;
    target.content = content;
    if (prompt.identifier === 'main' || prompt.identifier === 'jailbreak') target.forbid_overrides = false;

    return {
        ok: true,
        prompts: nextPrompts,
        identifier: prompt.identifier,
        reset: { name: resetName, content, forbid_overrides: target.forbid_overrides },
        before,
    };
}
