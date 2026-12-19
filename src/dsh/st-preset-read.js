// src/dsh/st-preset-read.js
// v0.21.0 预设管理纯函数层：不碰 DOM/fetch/PresetManager 实例，便于单测。
// 字段与结构对齐 SillyTavern 1.19 public/scripts/preset-manager.js：
//   - getPresetList(apiId) 对不同源返回 { presets, preset_names, settings }；
//   - openai/kobold/novel 的 preset_names 是 { 名称: optionValue } 映射（旧版也可能是数组）；
//   - textgenerationwebui 与 context/instruct/sysprompt/reasoning 高级格式是名称数组，
//     且 presets 为带 name 字段的对象数组（isKeyedApi / isAdvancedFormatting）。

/** getPresetList switch 实际支持的全部 apiId（koboldhorde 是 kobold 的别名）。 */
export const PRESET_API_IDS = Object.freeze([
    'openai',
    'textgenerationwebui',
    'kobold',
    'koboldhorde',
    'novel',
    'context',
    'instruct',
    'sysprompt',
    'reasoning',
]);

/** 高级格式预设：名称数组 + 对象数组，按 preset.name 匹配。 */
const ADVANCED_API_IDS = new Set(['context', 'instruct', 'sysprompt', 'reasoning']);

const MAX_LEAVES = 200;
const MAX_NAME = 200;

const SENSITIVE_KEY_RE = /(^|[_-])(api[_-]?key|secret|password|passwd|cookie|credential|authorization|private[_-]?key|access[_-]?token|refresh[_-]?token)([_-]|$)/i;

function clampText(value, max) {
    const s = String(value ?? '');
    return s.length > max ? s.slice(0, max) : s;
}

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 合法数组下标（非负整数且在 length 内由调用方结合长度判断）。 */
function arrayIndex(key) {
    if (typeof key !== 'string' && typeof key !== 'number') return null;
    const s = String(key);
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0) return null;
    return n;
}

/** 普通对象或数组（可继续沿路径下行的容器）。 */
function isContainer(v) {
    return isPlainObject(v) || Array.isArray(v);
}

/** 归一 apiId：去空白/小写、koboldhorde→kobold；空值交给宿主当前 main_api（返回 null）。 */
export function normalizePresetApiId(apiId) {
    const raw = String(apiId ?? '').trim().toLowerCase();
    if (!raw) return { ok: true, apiId: null };
    if (raw === 'koboldhorde') return { ok: true, apiId: 'kobold' };
    if (!PRESET_API_IDS.includes(raw)) {
        return {
            ok: false,
            error: 'INVALID_PRESET_API',
            message: `不支持的预设域 apiId「${raw}」。可选：${PRESET_API_IDS.join(' / ')}。`,
        };
    }
    return { ok: true, apiId: raw };
}

/** 归一预设名：拒绝空、路径分隔/穿越/NUL，避免后端按文件名落盘时穿越。 */
export function normalizePresetName(name, { required = true } = {}) {
    const s = String(name ?? '').trim();
    if (!s) {
        if (required) return { ok: false, error: 'INVALID_ARGS', message: '预设名称必填。' };
        return { ok: true, name: null };
    }
    if (s.length > MAX_NAME) {
        return { ok: false, error: 'INVALID_PRESET_NAME', message: `预设名最长 ${MAX_NAME} 字符。` };
    }
    if (s === '.' || s === '..' || /[\\/\u0000]/.test(s)) {
        return { ok: false, error: 'INVALID_PRESET_NAME', message: '预设名不能包含路径分隔符、NUL 或为 . / ..。' };
    }
    return { ok: true, name: s };
}

/**
 * 把 preset_names 归一为 [{name, index, value}]。
 * 兼容：对象映射 {name:value}、名称数组、以及空值。
 */
export function normalizePresetNames(apiId, presetNames) {
    const out = [];
    if (Array.isArray(presetNames)) {
        presetNames.forEach((n, i) => {
            if (n === undefined || n === null || n === '') return;
            out.push({ name: String(n), index: i, value: i });
        });
        return out;
    }
    if (isPlainObject(presetNames)) {
        for (const [name, value] of Object.entries(presetNames)) {
            if (!name) continue;
            const num = Number(value);
            out.push({
                name: String(name),
                index: Number.isInteger(num) ? num : null,
                value,
            });
        }
    }
    return out;
}

/**
 * 在 getPresetList() 结果中查找指定预设。
 * @returns {{ok:true,index:(number|null),value:*,preset:object|undefined,names:string[]} |
 *           {ok:false,error:string,message:string,names:string[]}}
 */
export function findPresetEntry(apiId, list, name) {
    const presetNames = list?.preset_names;
    const presets = Array.isArray(list?.presets) ? list.presets : [];
    const entries = normalizePresetNames(apiId, presetNames);
    const names = entries.map((e) => e.name);

    const wanted = String(name ?? '').trim();
    if (!wanted) {
        return { ok: false, error: 'INVALID_ARGS', message: '预设名称必填。', names };
    }

    // 高级格式 / 对象数组：优先按 preset.name 匹配（最权威，不依赖 names 下标）。
    if (ADVANCED_API_IDS.has(apiId) || presets.some((p) => isPlainObject(p) && typeof p.name === 'string')) {
        const idx = presets.findIndex((p) => isPlainObject(p) && p.name === wanted);
        if (idx !== -1) {
            const meta = entries.find((e) => e.name === wanted);
            return {
                ok: true,
                index: idx,
                value: meta?.value ?? idx,
                preset: presets[idx],
                names,
            };
        }
    }

    const meta = entries.find((e) => e.name === wanted);
    if (meta) {
        const preset = (meta.index !== null && presets[meta.index] !== undefined)
            ? presets[meta.index]
            : undefined;
        return { ok: true, index: meta.index, value: meta.value, preset, names };
    }

    // 兜底：presets 数组对象按 name 命中（names 结构异常时）。
    const idxByName = presets.findIndex((p) => isPlainObject(p) && p.name === wanted);
    if (idxByName !== -1) {
        return { ok: true, index: idxByName, value: idxByName, preset: presets[idxByName], names };
    }

    return {
        ok: false,
        error: 'ST_PRESET_NOT_FOUND',
        message: `未找到预设「${wanted}」。可用：${names.slice(0, 60).join('、') || '(空)'}`,
        names,
    };
}

/** 列表投影：只回名称与选中态，不回庞大的预设体。 */
export function projectPresetList(apiId, list, selectedName) {
    const entries = normalizePresetNames(apiId, list?.preset_names);
    const selected = String(selectedName ?? '');
    const presets = entries.map((e) => ({
        name: e.name,
        selected: selected ? e.name === selected : false,
    }));
    return {
        apiId: apiId || null,
        selected: selected || null,
        count: presets.length,
        presets,
    };
}

function getPath(obj, path) {
    let cur = obj;
    for (const key of path) {
        if (cur === null || cur === undefined) return { exists: false, value: undefined };
        if (Array.isArray(cur)) {
            const idx = arrayIndex(key);
            if (idx === null || idx >= cur.length) return { exists: false, value: undefined };
            cur = cur[idx];
        } else if (isPlainObject(cur)) {
            if (!Object.prototype.hasOwnProperty.call(cur, key)) return { exists: false, value: undefined };
            cur = cur[key];
        } else {
            return { exists: false, value: undefined };
        }
    }
    return { exists: true, value: cur };
}

/**
 * 读取投影：
 *  - fields 省略：只回顶层键名/数量（避免一次吐出几十 KB 预设）；
 *  - fields 为键或点路径数组：回 values 映射，缺失路径标 missing。
 */
export function projectPresetValues(preset, fields) {
    if (!isPlainObject(preset)) {
        return { name: null, keyCount: 0, keys: [], values: {} };
    }
    const keys = Object.keys(preset);
    if (!Array.isArray(fields) || fields.length === 0) {
        return { name: typeof preset.name === 'string' ? preset.name : null, keyCount: keys.length, keys };
    }
    const values = {};
    for (const f of fields.slice(0, MAX_LEAVES)) {
        const path = String(f).split('.').map((s) => s.trim()).filter(Boolean);
        if (path.length === 0) continue;
        const got = getPath(preset, path);
        const key = path.join('.');
        values[key] = got.exists ? got.value : { __missing: true };
    }
    return { name: typeof preset.name === 'string' ? preset.name : null, keyCount: keys.length, keys, values };
}

/** 递归把嵌套 values 展开为点路径叶子；键本身含点时按点路径拆分。 */
function expandLeaves(input, prefix, leaves, depth = 0) {
    if (depth > 12) {
        throw new Error('PRESET_PATH_TOO_DEEP');
    }
    if (Array.isArray(input) || !isPlainObject(input)) {
        leaves.push({ path: prefix.slice(), value: input });
        return;
    }
    for (const [rawKey, val] of Object.entries(input)) {
        if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') {
            const err = new Error('FORBIDDEN_PATH');
            err.code = 'FORBIDDEN_PATH';
            throw err;
        }
        const segments = String(rawKey).split('.').map((s) => s.trim()).filter(Boolean);
        const next = prefix.concat(segments);
        if (isPlainObject(val)) expandLeaves(val, next, leaves, depth + 1);
        else leaves.push({ path: next, value: val });
    }
}

function assertJsonValue(value) {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
        const err = new Error('VALUE_NOT_JSON_COMPATIBLE');
        err.code = 'INVALID_ARGS';
        throw err;
    }
    if (typeof value === 'number' && (!Number.isFinite(value))) {
        const err = new Error('VALUE_NOT_JSON_COMPATIBLE');
        err.code = 'INVALID_ARGS';
        throw err;
    }
    if (isPlainObject(value)) {
        for (const v of Object.values(value)) assertJsonValue(v);
    } else if (Array.isArray(value)) {
        value.forEach(assertJsonValue);
    }
}

function stableEqual(a, b) {
    if (a === b) return true;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/**
 * 校验并展开写入参数。
 * @returns {{ok:true, leaves:{path:string[],value:*}[], createIfMissing:boolean,
 *            createFromCurrent:boolean, apply:boolean}|错误}
 */
export function normalizePresetWriteArgs(args = {}) {
    const values = args.values ?? args.fields ?? args.changes ?? null;
    if (!isPlainObject(values)) {
        return { ok: false, error: 'INVALID_ARGS', message: 'values 必须是对象（嵌套字段或点路径键值）。' };
    }
    let leaves = [];
    try {
        expandLeaves(values, [], leaves);
    } catch (e) {
        if (e.code === 'FORBIDDEN_PATH') {
            return { ok: false, error: 'FORBIDDEN_PATH', message: '禁止写入原型链路径（__proto__/constructor/prototype）。' };
        }
        return { ok: false, error: 'INVALID_ARGS', message: 'values 结构过深或非法。' };
    }
    if (leaves.length === 0) {
        return { ok: false, error: 'INVALID_ARGS', message: 'values 至少包含一个要写入的字段。' };
    }
    if (leaves.length > MAX_LEAVES) {
        return { ok: false, error: 'TOO_MANY_FIELDS', message: `单次最多写入 ${MAX_LEAVES} 个叶子字段。` };
    }
    for (const leaf of leaves) {
        const pathStr = leaf.path.join('.');
        if (leaf.path.some((seg) => SENSITIVE_KEY_RE.test(seg))) {
            return {
                ok: false,
                error: 'SENSITIVE_PRESET_FIELD_FORBIDDEN',
                message: `预设不允许写入疑似密钥/凭证字段「${pathStr}」（密钥保存在 secrets，不随预设落盘）。`,
            };
        }
        try { assertJsonValue(leaf.value); }
        catch {
            return { ok: false, error: 'INVALID_ARGS', message: `字段「${pathStr}」的值不是可 JSON 序列化的标量/数组/对象。` };
        }
    }
    return {
        ok: true,
        leaves,
        createIfMissing: args.createIfMissing === true,
        createFromCurrent: args.createFromCurrent === true,
        apply: args.apply === true,
    };
}

/**
 * 把叶子变更深合并进目标预设的深拷贝。
 * 语义与 ST deepMerge 一致但更严格：普通对象递归合并，数组与标量整体替换；
 * 写入路径中段若为数组/标量（无法挂键）则报路径冲突，且预检阶段零写入。
 * @returns {{ok:true,merged:object,changed:Array<{path:string,before:*,after:*}>,changedCount:number}
 *           |{ok:false,error:string,message:string,conflictPath?:string}}
 */
export function planPresetMerge(preset, leaves) {
    if (!isPlainObject(preset)) {
        return { ok: false, error: 'ST_PRESET_INVALID', message: '目标预设不是对象，无法合并字段。' };
    }
    const merged = JSON.parse(JSON.stringify(preset));

    const conflict = (leaf, detail, nodePath) => ({
        ok: false,
        error: 'PRESET_PATH_CONFLICT',
        message: `路径「${leaf.path.join('.')}」无法写入：${detail}。数组/标量节点不能继续挂字段，数组下标必须是已存在的合法索引；如需整体替换请直接写该节点。`,
        conflictPath: nodePath || leaf.path.join('.'),
    });

    // 预检：除最后一段外，路径必须能沿既有容器下行；缺失段允许（应用时新建对象链）。
    for (const leaf of leaves) {
        let cur = merged;
        for (let i = 0; i < leaf.path.length - 1; i += 1) {
            const key = leaf.path[i];
            const nodePath = leaf.path.slice(0, i + 1).join('.');
            if (Array.isArray(cur)) {
                const idx = arrayIndex(key);
                if (idx === null || idx >= cur.length) return conflict(leaf, `数组下标「${key}」非法或越界`, nodePath);
                const node = cur[idx];
                if (node === undefined || node === null) break; // 应用时新建对象链
                if (!isContainer(node)) return conflict(leaf, `「${key}」是标量`, nodePath);
                cur = node;
            } else if (isPlainObject(cur)) {
                const node = cur[key];
                if (node === undefined || node === null) break; // 应用时新建对象链
                if (!isContainer(node)) return conflict(leaf, `「${key}」是数组或标量`, nodePath);
                cur = node;
            } else {
                return conflict(leaf, '中段不是对象/数组', nodePath);
            }
        }
    }

    const changed = [];
    for (const leaf of leaves) {
        let cur = merged;
        for (let i = 0; i < leaf.path.length - 1; i += 1) {
            const key = leaf.path[i];
            if (Array.isArray(cur)) {
                const idx = arrayIndex(key);
                if (idx === null || idx >= cur.length) return conflict(leaf, `数组下标「${key}」非法或越界`);
                if (!isContainer(cur[idx])) cur[idx] = {};
                cur = cur[idx];
            } else {
                if (!isContainer(cur[key])) cur[key] = {};
                cur = cur[key];
            }
        }
        const lastKey = leaf.path[leaf.path.length - 1];
        if (Array.isArray(cur)) {
            const idx = arrayIndex(lastKey);
            if (idx === null || idx >= cur.length) return conflict(leaf, `数组下标「${lastKey}」非法或越界（不自动追加稀疏元素）`);
            const before = cur[idx];
            if (!stableEqual(before, leaf.value)) changed.push({ path: leaf.path.join('.'), before, after: leaf.value });
            cur[idx] = leaf.value;
        } else {
            const before = cur[lastKey];
            if (!stableEqual(before, leaf.value)) changed.push({ path: leaf.path.join('.'), before, after: leaf.value });
            cur[lastKey] = leaf.value;
        }
    }

    return { ok: true, merged, changed, changedCount: changed.length };
}

/** 删除参数校验：必须显式给名，且不能是 ST 的 GUI 占位预设。 */
export function normalizePresetDeleteArgs(args = {}) {
    const name = normalizePresetName(args.name);
    if (!name.ok) return name;
    if (!name.name) return { ok: false, error: 'INVALID_ARGS', message: '删除预设必须显式提供 name（不允许按“当前选中”歧义删除）。' };
    if (name.name.toLowerCase() === 'gui') {
        return { ok: false, error: 'ST_PRESET_GUI_FORBIDDEN', message: 'GUI 是酒馆内置占位项，不能删除。' };
    }
    return { ok: true, name: name.name, allowCurrent: args.allowCurrent === true };
}

/** 选择参数校验。 */
export function normalizePresetSelectArgs(args = {}) {
    const name = normalizePresetName(args.name);
    if (!name.ok) return name;
    if (!name.name) return { ok: false, error: 'INVALID_ARGS', message: '选择预设必须提供 name。' };
    return { ok: true, name: name.name };
}

/** 执行器审计输出截断：before/after 可能很大（如提示词数组），限制回传体积。 */
export function summarizeChanges(changed, maxItems = 30, valueChars = 240) {
    return changed.slice(0, maxItems).map((c) => ({
        path: c.path,
        before: truncateJson(c.before, valueChars),
        after: truncateJson(c.after, valueChars),
    }));
}

function truncateJson(v, max) {
    let s;
    try { s = JSON.stringify(v); } catch { s = String(v); }
    if (s === undefined) s = String(v);
    return s.length > max ? s.slice(0, max) + '…' : s;
}

// 供潜在复用：名称匹配（精确优先，忽略大小写/重音的宽松匹配由宿主侧决定，这里仅小写比较）。
export function presetNameEquals(a, b) {
    return String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
}

export { clampText };
