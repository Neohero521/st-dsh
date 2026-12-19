// src/dsh/st-variable-read.js
// v0.24.0 通用酒馆变量（ST variables.js）纯函数层。
// 对照 ST 1.19 public/scripts/variables.js 与 st-context.js:258 暴露的
// host.variables.local / global（get/set/del/add/inc/dec/has，直接绑定官方函数）：
//   local  -> chat_metadata.variables（当前聊天元数据，set 后 saveMetadataDebounced）
//   global -> extension_settings.variables.global（全局扩展设置，set 后 saveSettingsDebounced）
// 注意：st_mvu_* 是 MVU 扩展的另一套变量；本层是 ST 原生通用变量，互不相同。

export const VARIABLE_SCOPES = Object.freeze({ local: 'local', global: 'global' });
const SCOPE_ALIASES = {
    local: 'local', chat: 'local', chat_metadata: 'local', current: 'local',
    global: 'global', extension: 'global', settings: 'global', g: 'global',
};

export const VARIABLE_WRITE_OPS = Object.freeze(['set', 'add', 'inc', 'dec', 'delete']);

const NAME_MAX = 100;
const STRING_MAX = 20000;
const LIST_PREVIEW_MAX = 120;
const GET_PREVIEW_MAX = 20000;

/** 作用域归一：默认 local（对齐 ST /setvar 默认当前聊天）。 */
export function normalizeVariableScope(input) {
    if (input === undefined || input === null || input === '') {
        return { ok: true, scope: 'local' };
    }
    const key = String(input).trim().toLowerCase().replace(/[\s-]+/g, '_');
    const scope = SCOPE_ALIASES[key];
    if (!scope) {
        return { ok: false, error: 'VARIABLE_SCOPE_INVALID', message: `未知变量作用域「${input}」，可选 local(当前聊天) / global(全局)。` };
    }
    return { ok: true, scope };
}

/** 写操作归一。 */
export function normalizeVariableOp(input) {
    const op = String(input ?? '').trim().toLowerCase();
    if (!VARIABLE_WRITE_OPS.includes(op)) {
        return { ok: false, error: 'VARIABLE_OP_INVALID', message: `未知写操作「${input}」，可选 ${VARIABLE_WRITE_OPS.join('/')}。` };
    }
    return { ok: true, op };
}

/** 变量名：非空、长度、拒绝原型键与控制字符。 */
export function normalizeVariableName(input) {
    if (input === undefined || input === null) {
        return { ok: false, error: 'VARIABLE_NAME_REQUIRED', message: '必须提供变量名 name。' };
    }
    const name = String(input).trim();
    if (name.length === 0) {
        return { ok: false, error: 'VARIABLE_NAME_REQUIRED', message: '变量名不能为空。' };
    }
    if (name.length > NAME_MAX) {
        return { ok: false, error: 'VARIABLE_NAME_INVALID', message: `变量名最长 ${NAME_MAX} 字符（当前 ${name.length}）。` };
    }
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        return { ok: false, error: 'VARIABLE_NAME_INVALID', message: '变量名不能使用原型保留键。' };
    }
    // 拒绝控制字符（含换行/制表），避免污染存储键。
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) {
        return { ok: false, error: 'VARIABLE_NAME_INVALID', message: '变量名不能包含控制字符。' };
    }
    return { ok: true, name };
}

function isPlainObject(v) {
    if (v === null || typeof v !== 'object') return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

/**
 * 规范化写入值：
 * - string/number/boolean/null 原样（number 须有限）；
 * - 普通对象/数组 JSON.stringify（ST 全局变量按字符串存储，避免 [object Object]）；
 * - 拒绝 function/symbol/bigint/循环/非普通原型对象/原型键。
 */
export function normalizeVariableValue(value) {
    if (value === undefined) {
        return { ok: false, error: 'VARIABLE_VALUE_REQUIRED', message: 'set 操作必须提供 value。' };
    }
    if (value === null) return { ok: true, value: null };
    const t = typeof value;
    if (t === 'string') {
        if (value.length > STRING_MAX) {
            return { ok: false, error: 'VARIABLE_VALUE_TOO_LONG', message: `字符串值最长 ${STRING_MAX} 字符（当前 ${value.length}）。` };
        }
        return { ok: true, value };
    }
    if (t === 'number') {
        if (!Number.isFinite(value)) return { ok: false, error: 'VARIABLE_VALUE_INVALID', message: '数值必须有限。' };
        return { ok: true, value };
    }
    if (t === 'boolean') return { ok: true, value };
    if (t === 'bigint') return { ok: false, error: 'VARIABLE_VALUE_INVALID', message: '不支持 BigInt。' };
    if (t === 'function' || t === 'symbol') {
        return { ok: false, error: 'VARIABLE_VALUE_INVALID', message: `不支持 ${t} 类型值。` };
    }
    if (Array.isArray(value) || isPlainObject(value)) {
        try {
            const seen = new WeakSet();
            const json = JSON.stringify(value, (k, v) => {
                if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
                    throw new Error('prototype key');
                }
                if (typeof v === 'object' && v !== null) {
                    if (seen.has(v)) throw new Error('circular');
                    seen.add(v);
                }
                if (typeof v === 'bigint') throw new Error('bigint');
                return v;
            });
            if (json.length > STRING_MAX) {
                return { ok: false, error: 'VARIABLE_VALUE_TOO_LONG', message: `序列化后超过 ${STRING_MAX} 字符。` };
            }
            return { ok: true, value: json };
        } catch (e) {
            return { ok: false, error: 'VARIABLE_VALUE_INVALID', message: `对象/数组无法序列化：${String(e?.message || e)}` };
        }
    }
    return { ok: false, error: 'VARIABLE_VALUE_INVALID', message: `不支持的值类型 ${t}。` };
}

/** 数值步进（add/inc/dec）：默认 1，允许负数（add）。 */
export function normalizeStep(step, { allowNegative = true } = {}) {
    if (step === undefined || step === null || step === '') return { ok: true, value: 1 };
    const n = Number(step);
    if (!Number.isFinite(n)) return { ok: false, error: 'VARIABLE_STEP_INVALID', message: 'step 必须是有限数值。' };
    if (!allowNegative && n < 0) return { ok: false, error: 'VARIABLE_STEP_INVALID', message: '步进不能为负。' };
    return { ok: true, value: n };
}

/** 判断当前存储值是否可做数值累加（数字或纯数字字符串；不存在按 0）。 */
export function coerceNumeric(current) {
    if (current === undefined || current === null || current === '') return 0;
    if (typeof current === 'number') return Number.isFinite(current) ? current : NaN;
    if (typeof current === 'boolean') return current ? 1 : 0;
    if (typeof current === 'string' && current.trim() !== '' && Number.isFinite(Number(current))) {
        return Number(current);
    }
    return NaN;
}

function previewValue(value, max) {
    if (value === undefined) return null;
    if (typeof value === 'string') {
        // 尝试识别 JSON 字符串，给出类型提示但不展开全文。
        const trimmed = value.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try {
                const parsed = JSON.parse(trimmed);
                const kind = Array.isArray(parsed) ? 'array' : 'object';
                const size = Array.isArray(parsed) ? parsed.length : Object.keys(parsed).length;
                return `[json:${kind}(${size})] ${value.slice(0, max)}${value.length > max ? '…' : ''}`;
            } catch { /* 普通字符串 */ }
        }
        return value.length > max ? `${value.slice(0, max)}…` : value;
    }
    if (typeof value === 'object') {
        try {
            const json = JSON.stringify(value);
            const kind = Array.isArray(value) ? 'array' : 'object';
            const size = Array.isArray(value) ? value.length : Object.keys(value).length;
            return `[json:${kind}(${size})] ${json.slice(0, max)}${json.length > max ? '…' : ''}`;
        } catch { return String(value); }
    }
    return value;
}

/** 列表投影：store 为 name->value 的普通对象。 */
export function projectVariableList(store, scope) {
    const variables = {};
    let count = 0;
    if (store && typeof store === 'object') {
        for (const name of Object.keys(store).sort()) {
            if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
            count += 1;
            variables[name] = previewValue(store[name], LIST_PREVIEW_MAX);
        }
    }
    return { scope, count, variables };
}

/** 单条读取投影（完整值，超长截断保护）。 */
export function projectVariableGet(name, value, scope, exists) {
    return {
        scope,
        name,
        exists: !!exists,
        value: previewValue(value, GET_PREVIEW_MAX),
        truncated: typeof value === 'string' && value.length > GET_PREVIEW_MAX,
    };
}

/** 从 host 取某作用域的原始存储对象（用于 list）。 */
export function resolveVariableStore(host, scope) {
    if (scope === 'local') {
        return host?.chatMetadata?.variables ?? host?.chat_metadata?.variables ?? null;
    }
    return host?.extensionSettings?.variables?.global ?? null;
}

/** 从 host 取官方变量适配器。 */
export function resolveVariableApi(host, scope) {
    const api = host?.variables?.[scope];
    if (api && typeof api.get === 'function' && typeof api.set === 'function') return api;
    return null;
}
