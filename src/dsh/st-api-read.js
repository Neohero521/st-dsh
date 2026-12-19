// src/dsh/st-api-read.js
// v0.22.0 通用同源 /api/* 请求逃生舱的纯函数安全层。
// 不碰 fetch/DOM，便于单测；执行器在 src/tools/st-host.js。
//
// 设计原则（C 批高权限能力的最小危险面）：
//   1. 只允许同源相对路径且必须落在 /api/ 下——禁止绝对 URL/协议相对/路径穿越/反斜杠；
//   2. 方法仅 GET/POST（ST 1.19 后端几乎只用这两个），不开放 PUT/DELETE 等；
//   3. POST body 必须是 JSON 兼容值且 ≤1MB；GET 不允许 body；
//   4. 响应递归掩码疑似密钥（注意只匹配 api_key/access_token 等复合键，
//      绝不匹配单独的 key——那是世界书主关键词字段）；
//   5. 响应/序列化结果截断，避免超大端点（全量聊天/角色导出）撑爆模型上下文；
//   6. 端点危险分级只用于审批提示与结果标记，不改变“统一 high 审批”策略。

export const API_ALLOWED_METHODS = Object.freeze(['GET', 'POST']);
export const API_PATH_MAX = 2048;
export const API_BODY_MAX_CHARS = 1_000_000;
export const API_RESPONSE_MAX_CHARS = 24_000;
const REDACTED = '***REDACTED***';

// 精确“凭证类”路径段；不把裸 key/token/secret 短词作为键名，避免误伤业务字段。
const SENSITIVE_KEY_RE = /(^|[_-])(api[_-]?key|apikey|secret|password|passwd|pwd|cookie|set-cookie|credential|credentials|authorization|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key|client[_-]?secret)([_-]|$)/i;

const DESTRUCTIVE_RE = /(\/(delete|remove|destroy|wipe|purge|reset|clear-all|factory-reset|logout))|\/(characters|chats|groups|worldinfo|presets|quick-replies|regex)\/(delete)/i;
const SENSITIVE_PATH_RE = /^\/api\/(secrets|users|settings\/save|tokens|credentials|extensions\/(install|update|git)|backups|accounts)/i;
const READ_HINT_RE = /(\/(get|list|all|search|status|version|names|metadata|count|info|export|find|query))($|[?/])/i;

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 校验并拆分请求路径。仅校验 `?` 前的 pathname，query 内允许出现 URL 形态的参数值。
 * @returns {{ok:true,path:string,pathname:string,query:string}|{ok:false,error:string,message:string}}
 */
export function normalizeApiPath(input) {
    const raw = String(input ?? '').trim();
    if (!raw) {
        return { ok: false, error: 'INVALID_API_PATH', message: 'path 必填，例如 /api/characters/all。' };
    }
    if (raw.length > API_PATH_MAX) {
        return { ok: false, error: 'API_PATH_TOO_LONG', message: `路径长度不能超过 ${API_PATH_MAX} 字符。` };
    }
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
        return { ok: false, error: 'INVALID_API_PATH', message: '路径不能包含控制字符。' };
    }
    if (raw.includes('#')) {
        return { ok: false, error: 'INVALID_API_PATH', message: '路径不能包含 fragment(#)。' };
    }

    const queryIndex = raw.indexOf('?');
    const pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
    const query = queryIndex === -1 ? '' : raw.slice(queryIndex);

    // 必须是 /api/ 开头的同源相对路径（/api/ 后至少一个字符）。
    if (!pathname.startsWith('/api/') || pathname.length <= '/api/'.length) {
        return {
            ok: false,
            error: 'API_PATH_OUT_OF_SCOPE',
            message: '仅允许同源 /api/ 下的官方端点（相对路径，如 /api/characters/all）；不允许外域、非 /api 路径或绝对 URL。',
        };
    }
    // 协议相对 URL（//host）与反斜杠绕过（\api 或 ..\）。
    if (pathname.startsWith('//') || pathname.includes('\\')) {
        return { ok: false, error: 'API_PATH_OUT_OF_SCOPE', message: '禁止协议相对地址、主机名或反斜杠路径。' };
    }
    // pathname 段中禁止父目录穿越；URL 编码穿越（%2e%2e、%2f、%5c）也拒绝。
    const decoded = (() => { try { return decodeURIComponent(pathname); } catch { return pathname; } })();
    if (/(^|[/\\])\.\.([/\\]|$)/.test(decoded) || /%2e%2e/i.test(pathname) || /%2f|%5c/i.test(pathname)) {
        return { ok: false, error: 'API_PATH_TRAVERSAL', message: '路径禁止目录穿越（.. / 编码斜杠/反斜杠）。' };
    }
    // 禁止在 pathname 段内出现 scheme（如 /api/http://x）。
    if (/^[a-z][a-z0-9+.-]*:/i.test(pathname.slice(1))) {
        return { ok: false, error: 'API_PATH_OUT_OF_SCOPE', message: '路径中不允许出现绝对 URL scheme。' };
    }

    return { ok: true, path: raw, pathname, query };
}

/** 方法归一：默认 POST（ST 大量查询端点也是 POST）；仅 GET/POST。 */
export function normalizeApiMethod(method) {
    const m = String(method ?? 'POST').trim().toUpperCase();
    if (!API_ALLOWED_METHODS.includes(m)) {
        return {
            ok: false,
            error: 'API_METHOD_NOT_ALLOWED',
            message: `通用请求仅支持 ${API_ALLOWED_METHODS.join('/')}，收到「${m}」。其他方法请走专用工具或官方 STscript。`,
        };
    }
    return { ok: true, method: m };
}

function assertJsonValue(value, depth = 0) {
    if (depth > 20) {
        const e = new Error('DEPTH'); e.code = 'API_BODY_INVALID'; throw e;
    }
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
        const e = new Error('TYPE'); e.code = 'API_BODY_INVALID'; throw e;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        const e = new Error('NAN'); e.code = 'API_BODY_INVALID'; throw e;
    }
    if (isPlainObject(value)) {
        for (const [k, v] of Object.entries(value)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
                const e = new Error('PROTO'); e.code = 'FORBIDDEN_PATH'; throw e;
            }
            assertJsonValue(v, depth + 1);
        }
    } else if (Array.isArray(value)) {
        value.forEach((v) => assertJsonValue(v, depth + 1));
    }
}

/**
 * 校验并序列化 body。GET 不允许 body；POST 缺省为 {}。
 * @returns {{ok:true,body:*,bodyJson:string}|错误}
 */
export function normalizeApiBody(method, body) {
    if (method === 'GET') {
        if (body !== undefined && body !== null && !(isPlainObject(body) && Object.keys(body).length === 0)) {
            return { ok: false, error: 'API_GET_WITH_BODY', message: 'GET 请求不能携带 JSON body；查询条件请放到 query string。' };
        }
        return { ok: true, body: undefined, bodyJson: '' };
    }
    const value = body === undefined || body === null ? {} : body;
    if (!isPlainObject(value) && !Array.isArray(value)) {
        return { ok: false, error: 'API_BODY_INVALID', message: 'POST body 必须是 JSON 对象或数组。' };
    }
    try {
        assertJsonValue(value);
    } catch (e) {
        if (e.code === 'FORBIDDEN_PATH') {
            return { ok: false, error: 'FORBIDDEN_PATH', message: 'body 禁止包含原型键（__proto__/constructor/prototype）。' };
        }
        return { ok: false, error: 'API_BODY_INVALID', message: 'body 必须是可 JSON 序列化的值（无函数/Symbol/循环/非有限数）。' };
    }
    let json;
    try { json = JSON.stringify(value); }
    catch { return { ok: false, error: 'API_BODY_INVALID', message: 'body 存在循环引用，无法 JSON 序列化。' }; }
    if (json.length > API_BODY_MAX_CHARS) {
        return { ok: false, error: 'API_BODY_TOO_LARGE', message: `body 序列化后超过 ${API_BODY_MAX_CHARS} 字符上限。` };
    }
    return { ok: true, body: value, bodyJson: json };
}

/** 端点危险分级（仅提示/标记，不改变审批）。 */
export function classifyApiEndpoint(method, pathname) {
    const tags = [];
    let danger = 'normal';
    if (DESTRUCTIVE_RE.test(pathname)) {
        danger = 'destructive';
        tags.push('destructive');
    }
    if (SENSITIVE_PATH_RE.test(pathname)) {
        danger = danger === 'destructive' ? 'destructive' : 'sensitive';
        tags.push('sensitive-area');
    }
    const likelyReadOnly = method === 'GET' || READ_HINT_RE.test(pathname);
    if (likelyReadOnly) tags.push('likely-read');
    return { danger, likelyReadOnly, tags };
}

/**
 * 校验一次通用 API 调用的全部入参。
 * @param {object} args {method,path,body,note}
 */
export function normalizeApiRequestArgs(args = {}) {
    const mp = normalizeApiPath(args.path);
    if (!mp.ok) return mp;
    const mm = normalizeApiMethod(args.method);
    if (!mm.ok) return mm;
    const mb = normalizeApiBody(mm.method, args.body);
    if (!mb.ok) return mb;

    let note = '';
    if (args.note !== undefined && args.note !== null) {
        note = String(args.note).trim().slice(0, 500);
    }

    const cls = classifyApiEndpoint(mm.method, mp.pathname);
    return {
        ok: true,
        method: mm.method,
        path: mp.path,
        pathname: mp.pathname,
        query: mp.query,
        body: mb.body,
        bodyJson: mb.bodyJson,
        note,
        ...cls,
    };
}

/**
 * 递归掩码凭证字段。命中即整体替换（不递归其内部），避免泄露嵌套 token。
 * 带节点预算，防止超大 JSON 长时间遍历。
 */
export function redactJson(value, budget = { nodes: 0, maxNodes: 8000 }) {
    if (budget.nodes > budget.maxNodes) return Array.isArray(value) ? ['…'] : { __truncated: true };
    budget.nodes += 1;

    if (Array.isArray(value)) {
        return value.map((v) => redactJson(v, budget));
    }
    if (isPlainObject(value)) {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (SENSITIVE_KEY_RE.test(k) && v !== null && v !== undefined && v !== '') {
                out[k] = REDACTED;
            } else {
                out[k] = redactJson(v, budget);
            }
        }
        return out;
    }
    return value;
}

function safeStringify(value) {
    try { return JSON.stringify(value); }
    catch { return String(value); }
}

/**
 * 把原始响应文本投影为可回传结果：JSON 解析→脱敏→（必要时）截断；非 JSON 截断文本。
 * @returns {{format:'json'|'json-truncated'|'text', data?:*, text?:string, truncated:boolean, chars:number}}
 */
export function projectApiResponse(rawText) {
    const text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
    let parsed;
    let isJson = false;
    if (text) {
        try { parsed = JSON.parse(text); isJson = true; } catch { isJson = false; }
    }

    if (isJson) {
        const redacted = redactJson(parsed);
        const json = safeStringify(redacted);
        if (json.length <= API_RESPONSE_MAX_CHARS) {
            return { format: 'json', data: redacted, truncated: false, chars: json.length };
        }
        return {
            format: 'json-truncated',
            text: json.slice(0, API_RESPONSE_MAX_CHARS) + '\n…[响应已截断]',
            truncated: true,
            chars: json.length,
        };
    }

    const truncated = text.length > API_RESPONSE_MAX_CHARS;
    return {
        format: 'text',
        text: truncated ? text.slice(0, API_RESPONSE_MAX_CHARS) + '\n…[响应已截断]' : text,
        truncated,
        chars: text.length,
    };
}
