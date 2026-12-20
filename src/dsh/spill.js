// src/dsh/spill.js
// 大工具结果溢出策略纯函数（精简对齐 deepseek-harness packages/spill/spill-policy，MIT）。
//
// 上游语义（docs/subsystems/spill.zh.md）：
//   - SpillStore.saveText 只负责原样持久化全文并返回不透明 locator / bytes / retrievalHint；
//   - spill-policy 负责把超阈值结果替换为「按序保留的首尾 + 溢出地址」，保存失败 best-effort
//     保留原始内联结果，绝不把一次成功的工具调用变成 isError；
//   - locator 是面向模型的不透明句柄，消费方用 retrievalHint 渲染，不假定具体检索机制。
//
// 浏览器适配（st-dsh 差异）：
//   - 无 Node fs，存储后端为 IndexedDB（见 spill-store.js），locator 渲染为 idb://<session>/<uuid>-<name>；
//   - 浏览器无 read/grep 文件工具，额外提供 spill_read 低危只读工具按 locator 读回全文；
//   - 阈值/切片统一按 Unicode 码点（Array.from），不劈开代理对（emoji/生僻字）；
//   - 本模块零 DOM / 零 IDB 依赖，可在 Node 下完整单测。

export const DEFAULT_SPILL_CONFIG = Object.freeze({
    enabled: true,            // 总开关：超长字符串工具结果落本地溢出存储
    maxInlineChars: 12000,    // 超过该码点数的字符串结果触发溢出（与 compactToolResultMaxChars 对齐）
    headChars: 3000,          // 替换预览保留的头部码点数
    tailChars: 1200,          // 替换预览保留的尾部码点数（footer locator 落在尾部，须小于此值）
    readMaxChars: 20000,      // spill_read 单次读回硬上限（码点），防止把超大结果一次性灌回上下文
    redactSecrets: false,     // 读回/落盘前是否对明显密钥模式脱敏（默认关：本地同源存储，模型需读回原文）
    deleteOnSessionDelete: true, // 删除会话时一并清理其 IDB 溢出产物
});

/** 替换预览中间段的固定标记（中文，便于模型与用户识别）。 */
export const SPILL_MARKER = '\n\n[…完整结果已溢出到本地存储，中间内容省略；调用 spill_read 并传入下方 locator 可读回全文…]\n\n';

/** IDB 后端给模型的检索指引（与 spill-store.js 的 IDB_RETRIEVAL_HINT 保持一致语义）。 */
export const DEFAULT_RETRIEVAL_HINT = '调用 spill_read 工具并传入该 locator 读回完整内容；可用 max_chars 限制返回长度。';

/** Unicode 码点长度（不按 UTF-16 单元计数）。 */
export function codePointLength(text) {
    return Array.from(String(text ?? '')).length;
}

/** UTF-8 字节数（TextEncoder 可用时精确，否则按 CJK 近似 3 字节/码点）。 */
export function estimateBytes(text) {
    const s = String(text ?? '');
    try {
        if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
    } catch { /* 落到近似 */ }
    return codePointLength(s) * 3;
}

/**
 * 把调用方建议名清洗为单个安全路径段（仅作命名提示，绝不是真实路径）。
 * 去除目录分隔、路径穿越、空白与非法字符，合并连续点/下划线，截断长度。
 */
export function sanitizeName(name, fallback = 'result.txt') {
    let base = String(name ?? '').split(/[\\/]/).pop() || '';
    base = base.replace(/[^A-Za-z0-9._-]+/g, '_');
    base = base.replace(/\.{2,}/g, '.').replace(/_{2,}/g, '_');
    base = base.replace(/^[._-]+|[._-]+$/g, '');
    if (!base) base = fallback;
    if (base.length > 80) base = base.slice(0, 80);
    return base;
}

/** 会话命名空间清洗：IDB key 虽非文件路径，仍去掉分隔/特殊字符以便模型可读。 */
export function sanitizeSessionId(sessionId) {
    const s = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64);
    return s || 'default';
}

/** 构造面向模型的不透明 locator（后端前缀 + 会话命名空间 + 随机/唯一 id + 安全文件名）。 */
export function buildLocator({ backend = 'idb', sessionId = 'default', id, safeName }) {
    const sid = sanitizeSessionId(sessionId);
    const name = sanitizeName(safeName);
    const uid = String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'x';
    return `${backend}://${sid}/${uid}-${name}`;
}

/** 解析 locator 为 {backend,sessionId,key}；非法返回 null（不抛异常，供工具层归一错误）。 */
export function parseLocator(locator) {
    const m = /^(idb|mem):\/\/([^/\s]+)\/(.+)$/.exec(String(locator || '').trim());
    if (!m) return null;
    return { backend: m[1], sessionId: m[2], key: m[3] };
}

function clampInt(value, fallback, min, max) {
    const n = Number(value);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** 合并默认配置并宽容钳制（浏览器配置来自用户 settings，坏值不应拖垮启动）。 */
export function resolveSpillConfig(input = {}) {
    const enabled = input.enabled !== false;
    const maxInlineChars = clampInt(input.maxInlineChars, DEFAULT_SPILL_CONFIG.maxInlineChars, 1000, 200000);
    let headChars = clampInt(input.headChars, DEFAULT_SPILL_CONFIG.headChars, 0, 50000);
    let tailChars = clampInt(input.tailChars, DEFAULT_SPILL_CONFIG.tailChars, 0, 50000);
    // 保证 head + tail + 标记/页脚严格短于阈值，避免替换后仍超阈值被反复处理。
    if (headChars + tailChars >= maxInlineChars) {
        const budget = Math.max(0, maxInlineChars - 400);
        headChars = Math.floor(budget / 2);
        tailChars = budget - headChars;
    }
    const readMaxChars = clampInt(input.readMaxChars, DEFAULT_SPILL_CONFIG.readMaxChars, 1000, 200000);
    return {
        enabled,
        maxInlineChars,
        headChars,
        tailChars,
        readMaxChars,
        redactSecrets: input.redactSecrets === true,
        deleteOnSessionDelete: input.deleteOnSessionDelete !== false,
    };
}

/** 是否应对该文本执行溢出（开关开、字符串、超阈值）。 */
export function shouldSpillText(text, config = DEFAULT_SPILL_CONFIG) {
    const cfg = config || DEFAULT_SPILL_CONFIG;
    if (cfg.enabled === false) return false;
    if (typeof text !== 'string') return false;
    return codePointLength(text) > Number(cfg.maxInlineChars || DEFAULT_SPILL_CONFIG.maxInlineChars);
}

/** 生成溢出页脚说明（含 locator、字节数与检索指引），对齐上游 formatSpillNotice 的信息要素。 */
export function buildSpillNotice({ locator, bytes, retrievalHint, charsBefore }) {
    const b = Number.isInteger(bytes) && bytes >= 0 ? bytes : estimateBytes('');
    const c = Number.isInteger(charsBefore) && charsBefore >= 0 ? charsBefore : 0;
    const sizePart = c > 0 ? `完整 ${b} 字节 / ${c} 字符` : `完整 ${b} 字节`;
    const hint = String(retrievalHint || DEFAULT_RETRIEVAL_HINT);
    return `（工具结果过长，已将${sizePart}溢出保存到本地存储：${locator}。${hint}）`;
}

/**
 * 用首尾预览 + 中间标记 + 溢出页脚构造替换文本。
 * 仅在原文超阈值时调用；head/tail 按码点切片，不劈开代理对。
 */
export function buildSpillReplacement(text, ref, config = DEFAULT_SPILL_CONFIG) {
    const original = String(text ?? '');
    const cfg = config || DEFAULT_SPILL_CONFIG;
    const points = Array.from(original);
    const head = cfg.headChars > 0 ? points.slice(0, cfg.headChars).join('') : '';
    const tail = cfg.tailChars > 0 ? points.slice(Math.max(0, points.length - cfg.tailChars)).join('') : '';
    const notice = buildSpillNotice({
        locator: ref?.locator,
        bytes: ref?.bytes,
        retrievalHint: ref?.retrievalHint,
        charsBefore: points.length,
    });
    const parts = [];
    if (head) parts.push(head);
    if (head && tail) parts.push(SPILL_MARKER);
    if (tail) parts.push(tail);
    parts.push(`\n\n${notice}`);
    return parts.join('');
}

/**
 * 轻量密钥脱敏（可选，默认关闭）。覆盖常见高置信模式：
 * 云厂商/通用 sk- key、Bearer token、api_key/secret/token/password 赋值。
 * 仅用于 spill_read 读回展示，不改变已落盘原文（落盘由本地同源 IDB 隔离）。
 */
export function redactSecrets(text) {
    let out = String(text ?? '');
    out = out.replace(/\b(sk|ghp|gho|xox[baprs])-[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]');
    out = out.replace(/\bBearer\s+[A-Za-z0-9._\-]{16,}/gi, 'Bearer [REDACTED_TOKEN]');
    out = out.replace(
        /\b(api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*['"]?[A-Za-z0-9._\-]{8,}['"]?/gi,
        (m, key) => `${key}=[REDACTED]`,
    );
    return out;
}
