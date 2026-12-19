// src/dsh/st-regex-read.js
// v0.23.0 正则脚本结构化管理的纯函数层（不碰 DOM/fetch/酒馆模块）。
// 对照 ST 1.19 public/scripts/extensions/regex/engine.js 与 char-data.js：
//   SCRIPT_TYPES = { GLOBAL:0, SCOPED:1, PRESET:2 }（注意源码注释“顺序决定优先级”）
//   placement(regex_placement): MD_DISPLAY=0(废弃) / USER_INPUT=1 / AI_OUTPUT=2 /
//                              SLASH_COMMAND=3 / (4 sendAs legacy) / WORLD_INFO=5 / REASONING=6
//   substituteRegex: NONE=0 / RAW=1 / ESCAPED=2
//   RegexScriptData: id, scriptName, findRegex, replaceString, trimStrings[], placement[],
//                    disabled, markdownOnly, promptOnly, runOnEdit, substituteRegex,
//                    minDepth, maxDepth
// 持久化由执行器经 engine.getScriptsByType/saveScriptsByType 完成（三作用域通道不同）。

export const REGEX_SCOPE_TO_TYPE = Object.freeze({ global: 0, scoped: 1, preset: 2 });
export const REGEX_TYPE_TO_SCOPE = Object.freeze({ 0: 'global', 1: 'scoped', 2: 'preset' });

const SCOPE_ALIASES = {
    global: 'global', g: 'global', 0: 'global',
    scoped: 'scoped', character: 'scoped', char: 'scoped', local: 'scoped', 1: 'scoped',
    preset: 'preset', p: 'preset', 2: 'preset',
};

export const REGEX_PLACEMENT = Object.freeze({
    user_input: 1,
    ai_output: 2,
    slash_command: 3,
    world_info: 5,
    reasoning: 6,
});
// 数字 -> 可读名（投影用）；0 为已废弃 MD_DISPLAY，不允许新写入。
export const REGEX_PLACEMENT_NAMES = Object.freeze({
    1: 'user_input', 2: 'ai_output', 3: 'slash_command', 5: 'world_info', 6: 'reasoning',
});

export const REGEX_SUBSTITUTE = Object.freeze({ none: 0, raw: 1, escaped: 2 });
export const REGEX_SUBSTITUTE_NAMES = Object.freeze({ 0: 'none', 1: 'raw', 2: 'escaped' });

const NAME_MAX = 100;
const FIND_MAX = 4000;
const REPLACE_MAX = 40000;
const TRIM_MAX_COUNT = 50;
const TRIM_ITEM_MAX = 1000;
const PREVIEW_MAX = 120;

function isBool(v) { return typeof v === 'boolean'; }

/** 作用域归一：接受 global/scoped/preset、character/char 别名或 0/1/2。 */
export function normalizeRegexScope(input) {
    if (input === undefined || input === null || input === '') {
        return { ok: true, scope: 'global', type: 0 }; // 缺省全局，与旧 st_regex_list 主用途一致
    }
    if (typeof input === 'number' || (typeof input === 'string' && /^\d+$/.test(input.trim()))) {
        const type = Number(input);
        const scope = REGEX_TYPE_TO_SCOPE[type];
        if (!scope) {
            return { ok: false, error: 'REGEX_SCOPE_INVALID', message: `未知正则作用域类型 ${input}（仅 0 全局 / 1 角色 / 2 预设）。` };
        }
        return { ok: true, scope, type };
    }
    const key = String(input).trim().toLowerCase().replace(/[\s-]+/g, '_');
    const scope = SCOPE_ALIASES[key];
    if (!scope) {
        return { ok: false, error: 'REGEX_SCOPE_INVALID', message: `未知正则作用域「${input}」，可选 global/scoped(character)/preset。` };
    }
    return { ok: true, scope, type: REGEX_SCOPE_TO_TYPE[scope] };
}

function normalizeEnumValue(value, map, names, label) {
    if (typeof value === 'number' && Number.isInteger(value)) {
        if (names[value]) return { ok: true, value };
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: `${label} 含非法枚举值 ${value}。` };
    }
    const key = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (/^\d+$/.test(key)) {
        const n = Number(key);
        if (names[n]) return { ok: true, value: n };
    }
    if (Object.prototype.hasOwnProperty.call(map, key)) return { ok: true, value: map[key] };
    return { ok: false, error: 'REGEX_FIELD_INVALID', message: `${label} 含无法识别的值「${value}」。` };
}

/** placement 数组归一：去重、拒绝废弃的 0 与未知值；返回数字数组。 */
export function normalizePlacement(input) {
    if (input === undefined || input === null) return { ok: true, value: undefined };
    const list = Array.isArray(input) ? input : [input];
    if (list.length === 0) return { ok: true, value: [] };
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const r = normalizeEnumValue(item, REGEX_PLACEMENT, REGEX_PLACEMENT_NAMES, 'placement（作用位置）');
        if (!r.ok) return r;
        if (r.value === 0) {
            return { ok: false, error: 'REGEX_FIELD_INVALID', message: 'placement=0（MD_DISPLAY）已废弃，不允许写入；请选择 user_input/ai_output/slash_command/world_info/reasoning。' };
        }
        if (!seen.has(r.value)) { seen.add(r.value); out.push(r.value); }
    }
    return { ok: true, value: out };
}

/** substituteRegex 枚举归一。 */
export function normalizeSubstitute(input) {
    if (input === undefined || input === null) return { ok: true, value: undefined };
    return normalizeEnumValue(input, REGEX_SUBSTITUTE, REGEX_SUBSTITUTE_NAMES, 'substituteRegex');
}

/** 深度：空/null/-1 归一为 null（不限）；否则非负整数；min<=max 交叉校验在 build 末尾。 */
export function normalizeDepth(input) {
    if (input === undefined) return { ok: true, value: undefined };
    if (input === null || input === '' || input === -1) return { ok: true, value: null };
    const n = Number(input);
    if (!Number.isInteger(n) || n < 0) {
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: `深度必须是非负整数或空（不限），收到「${input}」。` };
    }
    return { ok: true, value: n };
}

function normalizeTrimStrings(input) {
    if (input === undefined || input === null) return { ok: true, value: undefined };
    if (!Array.isArray(input)) {
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: 'trimStrings 必须是字符串数组。' };
    }
    if (input.length > TRIM_MAX_COUNT) {
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: `trimStrings 最多 ${TRIM_MAX_COUNT} 项。` };
    }
    const out = [];
    for (const raw of input) {
        const s = String(raw ?? '');
        if (s.length > TRIM_ITEM_MAX) {
            return { ok: false, error: 'REGEX_FIELD_INVALID', message: `单个 trim 字符串超过 ${TRIM_ITEM_MAX} 字符。` };
        }
        out.push(s);
    }
    return { ok: true, value: out };
}

function normalizeBool(input, field) {
    if (input === undefined || input === null) return { ok: true, value: undefined };
    if (isBool(input)) return { ok: true, value: input };
    if (input === 'true' || input === 1 || input === '1') return { ok: true, value: true };
    if (input === 'false' || input === 0 || input === '0') return { ok: true, value: false };
    return { ok: false, error: 'REGEX_FIELD_INVALID', message: `${field} 必须是布尔值。` };
}

function normalizeText(input, field, max, { required = false } = {}) {
    if (input === undefined || input === null) {
        if (required) return { ok: false, error: 'REGEX_FIELD_INVALID', message: `${field} 必填。` };
        return { ok: true, value: undefined };
    }
    const s = String(input);
    if (required && s.trim().length === 0) {
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: `${field} 不能为空。` };
    }
    if (s.length > max) {
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: `${field} 超过 ${max} 字符上限（当前 ${s.length}）。` };
    }
    return { ok: true, value: s };
}

// 允许写入的字段（id 不在内：id 由执行器生成/不可改）。
export const REGEX_WRITABLE_FIELDS = Object.freeze([
    'scriptName', 'findRegex', 'replaceString', 'trimStrings', 'placement',
    'disabled', 'markdownOnly', 'promptOnly', 'runOnEdit',
    'substituteRegex', 'minDepth', 'maxDepth',
]);

function deepEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 由输入构造/合并一条正则脚本。
 * @param {object} input 平铺字段
 * @param {object} opts.existing  更新时传入原脚本（仅覆盖 input 显式提供的键）
 * @param {boolean} opts.allowEmptyFind  允许空 findRegex（官方仅警告，工具默认拦）
 * @param {boolean} opts.allowEmptyPlacement 允许空 placement（官方仅警告，工具默认拦）
 * @returns {{ok:true, script:object, changes:Array}|{ok:false,error,message}}
 */
export function buildRegexScript(input = {}, { existing = null, allowEmptyFind = false, allowEmptyPlacement = false } = {}) {
    const isUpdate = !!existing;
    const base = existing && typeof existing === 'object' ? JSON.parse(JSON.stringify(existing)) : {};
    const changes = [];
    const set = (field, normalized) => {
        if (normalized.value === undefined) return; // 未提供
        const before = base[field];
        const after = normalized.value;
        if (!isUpdate || !deepEqual(before, after)) {
            changes.push({ field, before: before ?? null, after });
        }
        base[field] = after;
    };

    // 文本类
    const name = normalizeText(input.scriptName, 'scriptName', NAME_MAX, { required: !isUpdate });
    if (!name.ok) return name;
    set('scriptName', name);

    const find = normalizeText(input.findRegex, 'findRegex', FIND_MAX, { required: !isUpdate && !allowEmptyFind });
    if (!find.ok) return find;
    if (find.value !== undefined) {
        if (!allowEmptyFind && find.value.trim().length === 0) {
            return { ok: false, error: 'REGEX_FIELD_INVALID', message: 'findRegex 为空；如确需保存不匹配任何内容的脚本，请显式传 allowEmptyFind=true。' };
        }
        set('findRegex', find);
    } else if (!isUpdate) {
        base.findRegex = '';
    }

    const replace = normalizeText(input.replaceString, 'replaceString', REPLACE_MAX);
    if (!replace.ok) return replace;
    set('replaceString', replace);
    if (base.replaceString === undefined) base.replaceString = '';

    // 数组/枚举/布尔/深度
    const trim = normalizeTrimStrings(input.trimStrings);
    if (!trim.ok) return trim;
    set('trimStrings', trim);
    if (!Array.isArray(base.trimStrings)) base.trimStrings = [];

    const placement = normalizePlacement(input.placement);
    if (!placement.ok) return placement;
    set('placement', placement);
    if (!Array.isArray(base.placement)) base.placement = [];

    const sub = normalizeSubstitute(input.substituteRegex);
    if (!sub.ok) return sub;
    set('substituteRegex', sub);
    if (base.substituteRegex === undefined) base.substituteRegex = 0;

    for (const f of ['disabled', 'markdownOnly', 'promptOnly', 'runOnEdit']) {
        const b = normalizeBool(input[f], f);
        if (!b.ok) return b;
        set(f, b);
        if (base[f] === undefined) base[f] = false;
    }

    const minD = normalizeDepth(input.minDepth);
    if (!minD.ok) return minD;
    set('minDepth', minD);
    if (base.minDepth === undefined) base.minDepth = null;

    const maxD = normalizeDepth(input.maxDepth);
    if (!maxD.ok) return maxD;
    set('maxDepth', maxD);
    if (base.maxDepth === undefined) base.maxDepth = null;

    // 交叉校验
    if (base.minDepth !== null && base.maxDepth !== null && base.minDepth > base.maxDepth) {
        return { ok: false, error: 'REGEX_DEPTH_RANGE', message: `minDepth(${base.minDepth}) 不能大于 maxDepth(${base.maxDepth})。` };
    }
    if (!allowEmptyPlacement && Array.isArray(base.placement) && base.placement.length === 0) {
        return { ok: false, error: 'REGEX_FIELD_INVALID', message: 'placement 至少选择一个作用位置（user_input/ai_output/slash_command/world_info/reasoning）；如确需空数组请传 allowEmptyPlacement=true。' };
    }

    // id 不允许被输入覆盖；更新保留原 id。
    if (isUpdate && existing.id) base.id = existing.id;

    return { ok: true, script: base, changes: isUpdate ? changes : [] };
}

/**
 * 按 id 优先、名称兜底定位脚本。
 * @returns {{index:number}|{index:-1}|{ambiguous:true,matches:string[]}}
 */
export function locateRegexScript(scripts, { id = null, name = null } = {}) {
    const list = Array.isArray(scripts) ? scripts : [];
    if (id) {
        const idx = list.findIndex((s) => s && String(s.id) === String(id));
        return { index: idx };
    }
    if (name) {
        const wanted = String(name).trim();
        const matches = [];
        list.forEach((s, i) => {
            if (s && String(s.scriptName ?? '').trim() === wanted) matches.push({ index: i, id: s.id });
        });
        if (matches.length === 1) return { index: matches[0].index };
        if (matches.length > 1) return { ambiguous: true, matches: matches.map((m) => m.id) };
    }
    return { index: -1 };
}

/** 列表摘要投影（不回完整替换正文，避免列表过大）。 */
export function projectRegexScripts(scripts, scope) {
    const list = Array.isArray(scripts) ? scripts : [];
    return {
        scope,
        count: list.length,
        scripts: list.map((s, i) => ({
            index: i,
            id: s?.id ?? null,
            name: s?.scriptName ?? '',
            disabled: s?.disabled === true,
            placement: Array.isArray(s?.placement) ? s.placement : [],
            placementNames: Array.isArray(s?.placement)
                ? s.placement.map((p) => REGEX_PLACEMENT_NAMES[p] ?? String(p))
                : [],
            findPreview: clampPreview(s?.findRegex),
            markdownOnly: s?.markdownOnly === true,
            promptOnly: s?.promptOnly === true,
            runOnEdit: s?.runOnEdit === true,
        })),
    };
}

/** 单条完整投影（读取用于编辑，含 find/replace/trim 全文）。 */
export function projectRegexScriptFull(script, scope) {
    if (!script) return null;
    return {
        scope,
        id: script.id ?? null,
        scriptName: script.scriptName ?? '',
        findRegex: script.findRegex ?? '',
        replaceString: script.replaceString ?? '',
        trimStrings: Array.isArray(script.trimStrings) ? script.trimStrings : [],
        placement: Array.isArray(script.placement) ? script.placement : [],
        placementNames: Array.isArray(script.placement)
            ? script.placement.map((p) => REGEX_PLACEMENT_NAMES[p] ?? String(p))
            : [],
        disabled: script.disabled === true,
        markdownOnly: script.markdownOnly === true,
        promptOnly: script.promptOnly === true,
        runOnEdit: script.runOnEdit === true,
        substituteRegex: script.substituteRegex ?? 0,
        substituteName: REGEX_SUBSTITUTE_NAMES[script.substituteRegex ?? 0] ?? String(script.substituteRegex ?? 0),
        minDepth: script.minDepth ?? null,
        maxDepth: script.maxDepth ?? null,
    };
}

function clampPreview(v) {
    const s = String(v ?? '');
    return s.length > PREVIEW_MAX ? `${s.slice(0, PREVIEW_MAX)}…` : s;
}

/** 同作用域重名检测：返回重名脚本（排除某个 id，用于更新自身）。 */
export function findDuplicateName(scripts, name, { excludeId = null } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return null;
    const list = Array.isArray(scripts) ? scripts : [];
    return list.find((s) => s && String(s.scriptName ?? '').trim() === wanted &&
        (!excludeId || String(s.id) !== String(excludeId))) || null;
}
