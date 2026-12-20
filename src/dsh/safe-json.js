// src/dsh/safe-json.js
// 永不抛的 JSON 安全序列化 / 深清洗（浏览器 ESM，Node 单测通用，零依赖）。
//
// 背景：移动端真机出现 turn 异常结束
//   "Converting circular structure to JSON --> starting at object with constructor 'Window'
//    --- property 'window' closes the circle"
// 根因是某个工具结果 / 事件数据混入了 window、DOM 节点、jQuery/ST 宿主对象或循环引用，
// 随后在 agent-loop 工具结果序列化、session 投影、token 计量、轨迹、localStorage 落盘等
// 边界调用 JSON.stringify 时直接抛错，导致整个 turn 失败。
//
// 本模块在不破坏普通 JSON 数据（对象/数组/字符串/数字/布尔/null）的前提下，把不可序列化
// 的宿主值降级为纯数据描述，并检测循环引用，保证 safeStringify 永远返回字符串、safeParse
// 永远不抛。工具出口（tools.js）统一调用 sanitizeForJson，下游所有边界可用 safeStringify 兜底。

const DEFAULT_MAX_DEPTH = 20;
const DEFAULT_MAX_KEYS = 1000;

function isPlainObject(value) {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function constructorName(value) {
    try {
        const name = value?.constructor?.name;
        return typeof name === 'string' && name ? name : '';
    } catch {
        return '';
    }
}

/**
 * 识别强信号宿主对象（跨 realm 尽量用特征而非 instanceof）。
 * 返回 kind 字符串，或 null（普通对象/数组/内置类型由后续分支处理）。
 */
function hostKind(value) {
    if (value === null || typeof value !== 'object') return null;
    const name = constructorName(value);

    // Window 自引用：window.window === window（本次崩溃的闭合点）。
    try {
        if (value.window === value) return 'Window';
        if (name === 'Window' && typeof value.document !== 'undefined') return 'Window';
    } catch { /* 某些宿主 getter 会抛，忽略并继续 */ }

    // DOM Node / Document：nodeType 数字 + nodeName 字符串。
    if (typeof value.nodeType === 'number' && typeof value.nodeName === 'string') {
        return value.nodeType === 9 || name === 'Document' ? 'Document' : 'DOMNode';
    }

    // 常见 Web 宿主 / 流 / 二进制类型。
    if (name === 'Response' || name === 'Request' || name === 'ReadableStream'
        || name === 'WritableStream' || name === 'Blob' || name === 'File'
        || name === 'FormData' || name === 'EventSource' || name === 'WebSocket') {
        return name;
    }

    // 未 await 的 Promise（JSON.stringify 会得到 {}，显式降级更可诊断）。
    if (typeof value.then === 'function' && typeof value.catch === 'function') return 'Promise';

    return null;
}

/**
 * 递归把任意值清洗为 JSON 安全值。
 * @param {*} value 任意输入
 * @param {{maxDepth?:number,maxKeys?:number,rootPath?:string}} [options]
 * @returns {{value:*, issues:Array<{path:string,kind:string,detail:string}>}}
 *   value 为可直接 JSON.stringify 的纯数据；issues 记录被降级/截断的位置（供诊断日志）。
 */
export function sanitizeForJson(value, options = {}) {
    const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : DEFAULT_MAX_DEPTH;
    const maxKeys = Number.isFinite(options.maxKeys) ? options.maxKeys : DEFAULT_MAX_KEYS;
    const rootPath = options.rootPath || '$';
    const issues = [];
    const seen = new WeakSet();

    function note(path, kind, detail) {
        issues.push({ path, kind, detail: String(detail ?? '').slice(0, 160) });
    }

    function walk(input, path, depth) {
        if (input === null) return null;
        const type = typeof input;

        if (type === 'string') return input;
        if (type === 'number') return Number.isFinite(input) ? input : String(input);
        if (type === 'boolean') return input;
        if (type === 'bigint') return `${input.toString()}n`;
        if (type === 'function') {
            note(path, 'function', constructorName(input) || 'anonymous');
            return `[Function: ${constructorName(input) || 'anonymous'}]`;
        }
        if (type === 'symbol') return `[Symbol: ${String(input)}]`;
        if (type === 'undefined') return undefined; // 对象键删除；数组位置转 null

        // 以下均为 object。
        if (depth > maxDepth) {
            note(path, 'depth', `depth > ${maxDepth}`);
            return '[MaxDepth]';
        }

        // 循环引用（当前递归祖先链上已出现）。
        if (seen.has(input)) {
            note(path, 'circular', 'cycle detected');
            return '[Circular]';
        }

        // 内置可序列化类型（在宿主判定之后、普通对象之前）。
        if (input instanceof Date) {
            return Number.isNaN(input.getTime()) ? '[InvalidDate]' : input.toISOString();
        }
        if (input instanceof RegExp) return input.toString();
        if (input instanceof Error) {
            note(path, 'error', input.name || 'Error');
            const out = {
                __error__: true,
                name: input.name || 'Error',
                message: String(input.message || '').slice(0, 4000),
            };
            if (typeof input.stack === 'string') out.stack = input.stack.slice(0, 4000);
            return out;
        }
        if (input instanceof Map) {
            seen.add(input);
            const entries = [];
            let i = 0;
            for (const [k, val] of input) {
                if (i++ >= maxKeys) { note(path, 'map-keys', `> ${maxKeys}`); break; }
                entries.push([walk(k, `${path}.key`, depth + 1), walk(val, `${path}.value`, depth + 1)]);
            }
            seen.delete(input);
            return { __map__: entries };
        }
        if (input instanceof Set) {
            seen.add(input);
            const arr = [];
            let i = 0;
            for (const item of input) {
                if (i++ >= maxKeys) { note(path, 'set-keys', `> ${maxKeys}`); break; }
                arr.push(walk(item, `${path}[]`, depth + 1));
            }
            seen.delete(input);
            return { __set__: arr };
        }
        if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) {
            const len = input.byteLength ?? input.length ?? 0;
            return { __binary__: constructorName(input) || 'ArrayBuffer', length: len };
        }

        // 强信号宿主对象：Window / DOM / Response / Promise 等。
        const host = hostKind(input);
        if (host) {
            note(path, 'host', host);
            if (host === 'Window') return { __host__: 'Window' };
            if (host === 'DOMNode' || host === 'Document') {
                const tag = input.nodeName ? String(input.nodeName).toLowerCase() : null;
                const id = input.id != null ? String(input.id) : null;
                let className = null;
                try {
                    className = typeof input.className === 'string'
                        ? input.className.slice(0, 120)
                        : (input.className?.baseVal || null);
                } catch { className = null; }
                return { __host__: host, tag, id, className };
            }
            return { __host__: host };
        }

        // 数组。
        if (Array.isArray(input)) {
            seen.add(input);
            const out = [];
            for (let i = 0; i < input.length; i += 1) {
                const item = walk(input[i], `${path}[${i}]`, depth + 1);
                out.push(item === undefined ? null : item);
            }
            seen.delete(input);
            return out;
        }

        // 普通对象（含 null 原型）：递归保留自有可枚举键。
        if (isPlainObject(input)) {
            seen.add(input);
            const out = {};
            let i = 0;
            for (const key of Object.keys(input)) {
                if (i++ >= maxKeys) { note(path, 'object-keys', `> ${maxKeys}`); break; }
                let val;
                try {
                    val = walk(input[key], `${path}.${key}`, depth + 1);
                } catch (err) {
                    note(`${path}.${key}`, 'walk-throw', err?.message || String(err));
                    val = '[Unserializable]';
                }
                if (val !== undefined) out[key] = val;
            }
            seen.delete(input);
            return out;
        }

        // 其他类实例（非纯对象、非内置）：优先 String，失败降级构造器名，绝不抛。
        note(path, 'instance', constructorName(input) || 'unknown');
        try {
            const s = String(input);
            return s === '[object Object]' ? `[Object: ${constructorName(input) || 'unknown'}]` : s;
        } catch {
            return `[Object: ${constructorName(input) || 'unknown'}]`;
        }
    }

    let clean;
    try {
        clean = walk(value, rootPath, 0);
    } catch (err) {
        note(rootPath, 'fatal', err?.message || String(err));
        clean = '[Unserializable]';
    }
    return { value: clean, issues };
}

/**
 * 永不抛的 JSON.stringify：先 sanitize 再序列化；任何意外都回退为安全字符串。
 * @param {*} value
 * @param {number} [space] 缩进空格数（对齐 JSON.stringify 第三参的常用形态）
 * @param {object} [options] 透传 sanitizeForJson
 * @returns {string}
 */
export function safeStringify(value, space = 0, options) {
    try {
        const { value: clean } = sanitizeForJson(value, options);
        return JSON.stringify(clean, null, space);
    } catch {
        try {
            return JSON.stringify('[Unserializable]');
        } catch {
            return '"[Unserializable]"';
        }
    }
}

/** 永不抛的 JSON.parse，失败返回 fallback。 */
export function safeParse(text, fallback = null) {
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
}

/** 深拷贝为 JSON 安全纯数据（sanitize + JSON 往返），用于事件 data 克隆等。 */
export function safeJsonClone(value) {
    return safeParse(safeStringify(value), null);
}
