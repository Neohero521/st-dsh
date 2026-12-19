// src/dsh/st-ui-dom-read.js
// v0.36.0 运行时 UI/DOM 操控纯函数层（浏览器 ESM，Node 单测经注入 doc 测试）。
// 设计原则：
//   ① st_ui_query 只读：querySelectorAll 投影，不执行脚本、不返回 cookie/localStorage，
//      密码框值脱敏，文本/HTML/属性统一截断，选择器长度与结果数受限。
//   ② st_ui_action 高危：动作白名单（click/填值/勾选/下拉/聚焦/滚动/受控事件/提交），
//      纯函数 buildUiActionPlan 先校验，applyUiAction 在浏览器 document 上执行并产出
//      before/after 审计；明确不提供 eval / innerHTML 写 / remove / 跳转 / 任意属性写
//      （这些归后续「注入/高权限」层，需独立开关 + 每次审批 + 审计）。
// 本文件不引用任何浏览器全局（document/window/HTMLInputElement 均在函数内防御性访问），
// 以便 Node 22 单测用极简 fake document 验证全部 plan/投影/执行逻辑。

export const UI_QUERY_MODES = ['exists', 'summary', 'full', 'text', 'value', 'rect', 'visible', 'html'];

export const UI_ACTION_TYPES = [
    'click', 'set_value', 'set_checked', 'select_option',
    'focus', 'blur', 'scroll_into_view', 'dispatch_event', 'submit',
];

// 仅允许面向 UI 交互的事件类型；不接受任意 detail/函数，避免变成 eval 通道。
export const UI_EVENT_WHITELIST = [
    'click', 'input', 'change', 'submit', 'keydown', 'keyup', 'keypress',
    'focus', 'blur', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'scroll', 'select',
];

export const UI_SELECTOR_MAX = 200;
export const UI_VALUE_MAX = 2000;
export const UI_OPTION_MAX = 200;
export const UI_MAX_MATCHES = 10;
export const UI_QUERY_LIMIT_MAX = 100;
export const UI_TEXT_LIMIT = 500;
export const UI_HTML_LIMIT = 1500;
export const UI_ATTR_VALUE_LIMIT = 200;

// 只读投影允许的属性白名单（不含 href/src 等可能携带令牌/内网地址的导航属性）。
export const UI_ATTR_WHITELIST = [
    'id', 'name', 'type', 'role', 'value', 'checked', 'disabled', 'readonly',
    'placeholder', 'title', 'aria-label', 'data-key', 'data-i18n',
];

const MOUSE_EVENTS = new Set(['click', 'mousedown', 'mouseup']);

function fail(error, message) {
    return { ok: false, error, message };
}

function asTrimmedString(value) {
    return value === null || value === undefined ? '' : String(value).trim();
}

/** 校验 CSS 选择器（非空、长度受限）；语法合法性在 querySelector 执行时由浏览器判定。 */
function validateSelector(selector, field = 'selector') {
    const s = asTrimmedString(selector);
    if (!s) return fail('UI_MISSING_SELECTOR', `缺少 ${field}：请提供 CSS 选择器（如 #send_textarea、.drawer）。`);
    if (s.length > UI_SELECTOR_MAX) {
        return fail('UI_SELECTOR_TOO_LONG', `${field} 长度超过 ${UI_SELECTOR_MAX} 字符（实际 ${s.length}）。`);
    }
    return { ok: true, value: s };
}

function truncate(value, limit) {
    const s = String(value ?? '');
    return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

// ============================ 只读查询 ============================

/** 规范化 st_ui_query 参数；返回 {ok,value} 或 {ok:false,error,message}。 */
export function normalizeUiQueryArgs(args = {}) {
    if (!args || typeof args !== 'object') return fail('UI_INVALID_ARGS', '参数必须是对象。');

    const sel = validateSelector(args.selector);
    if (!sel.ok) return sel;

    const mode = args.mode === undefined || args.mode === null ? 'summary' : String(args.mode);
    if (!UI_QUERY_MODES.includes(mode)) {
        return fail('UI_INVALID_MODE', `mode 必须是：${UI_QUERY_MODES.join(' / ')}（实际 ${mode}）。`);
    }

    let limit = 20;
    if (args.limit !== undefined && args.limit !== null) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > UI_QUERY_LIMIT_MAX) {
            return fail('UI_INVALID_LIMIT', `limit 必须是 1..${UI_QUERY_LIMIT_MAX} 的整数。`);
        }
        limit = args.limit;
    }

    let root = null;
    if (args.root !== undefined && args.root !== null && String(args.root).trim() !== '') {
        const r = validateSelector(args.root, 'root');
        if (!r.ok) return r;
        root = r.value;
    }

    return {
        ok: true,
        value: { selector: sel.value, mode, limit, root },
    };
}

function readFormValue(el) {
    const tag = (el.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return undefined;
    const type = (el.type || '').toLowerCase();
    if (type === 'password') return '***';
    return truncate(el.value ?? '', UI_ATTR_VALUE_LIMIT);
}

function isElementVisible(el, doc) {
    if (!el) return false;
    try {
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (rect && (rect.width > 0 || rect.height > 0)) {
            let style = null;
            try { style = doc?.defaultView?.getComputedStyle?.(el) || null; } catch { style = null; }
            style = style || el.style || {};
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
            return true;
        }
        if ((el.offsetWidth || el.offsetHeight) && el.style?.display !== 'none') return true;
    } catch { /* 退化到不可见 */ }
    return false;
}

function readRect(el) {
    try {
        const r = el.getBoundingClientRect();
        const round = (n) => Math.round(Number(n) || 0);
        return { x: round(r.x), y: round(r.y), top: round(r.top), left: round(r.left), width: round(r.width), height: round(r.height) };
    } catch {
        return null;
    }
}

function readAttrs(el) {
    const out = {};
    for (const name of UI_ATTR_WHITELIST) {
        try {
            const v = el.getAttribute?.(name);
            if (v !== null && v !== undefined) out[name] = truncate(v, UI_ATTR_VALUE_LIMIT);
        } catch { /* 忽略不可读属性 */ }
    }
    return out;
}

function readText(el) {
    return truncate((el.textContent || '').replace(/\s+/g, ' ').trim(), UI_TEXT_LIMIT);
}

function projectElement(el, mode, doc) {
    const tag = (el.tagName || '').toLowerCase() || null;
    const base = {
        tag,
        id: el.id || null,
        className: typeof el.className === 'string' ? truncate(el.className, 200) : (el.className?.baseVal || null),
    };

    if (mode === 'exists') return base;

    if (mode === 'html') {
        const html = typeof el.outerHTML === 'string' ? el.outerHTML : '';
        return {
            ...base,
            html: truncate(html, UI_HTML_LIMIT),
            htmlTruncated: html.length > UI_HTML_LIMIT,
        };
    }

    if (mode === 'rect') return { ...base, rect: readRect(el) };
    if (mode === 'visible') return { ...base, visible: isElementVisible(el, doc) };
    if (mode === 'text') return { ...base, text: readText(el) };
    if (mode === 'value') {
        return {
            ...base,
            name: el.name || null,
            type: (el.type || '').toLowerCase() || null,
            value: readFormValue(el),
            checked: typeof el.checked === 'boolean' ? el.checked : undefined,
        };
    }

    // summary / full
    const out = {
        ...base,
        name: el.name || null,
        type: (el.type || '').toLowerCase() || null,
        text: readText(el),
        value: readFormValue(el),
        checked: typeof el.checked === 'boolean' ? el.checked : undefined,
        disabled: !!el.disabled,
        visible: isElementVisible(el, doc),
    };
    if (mode === 'full') {
        out.rect = readRect(el);
        out.attrs = readAttrs(el);
        out.childCount = typeof el.children?.length === 'number' ? el.children.length : undefined;
    }
    return out;
}

/**
 * 在注入的 document 上执行只读查询。
 * @param {Document} doc 浏览器 document（Node 测试注入 fake）
 * @param {object} norm normalizeUiQueryArgs 的 value
 */
export function projectUiQuery(doc, norm) {
    if (!doc || typeof doc.querySelectorAll !== 'function') {
        return fail('UI_DOCUMENT_UNAVAILABLE', '当前环境无 document，无法查询页面 DOM。');
    }
    if (!norm || !norm.selector) return fail('UI_INVALID_ARGS', '缺少规范化查询参数。');

    let scope = doc;
    if (norm.root) {
        let rootEl = null;
        try { rootEl = doc.querySelector(norm.root); } catch (err) {
            return fail('UI_INVALID_SELECTOR', `root 选择器语法错误：${String(err?.message || err)}`);
        }
        if (!rootEl) return fail('UI_ROOT_NOT_FOUND', `root 选择器未匹配到元素：${norm.root}`);
        scope = rootEl;
    }

    let list;
    try {
        list = scope.querySelectorAll(norm.selector);
    } catch (err) {
        return fail('UI_INVALID_SELECTOR', `选择器语法错误：${String(err?.message || err)}`);
    }

    const total = list.length;
    const cap = norm.mode === 'exists' ? 1 : norm.limit;
    const nodes = Array.from(list).slice(0, cap);
    const elements = nodes.map((el) => projectElement(el, norm.mode, doc));

    return {
        ok: true,
        mode: norm.mode,
        selector: norm.selector,
        root: norm.root || null,
        total,
        returned: elements.length,
        truncated: total > elements.length,
        elements,
    };
}

// ============================ 受控写动作 ============================

function humanSummary(plan) {
    const sel = plan.selector;
    switch (plan.action) {
        case 'click': return `点击 ${sel}`;
        case 'set_value': return `设置 ${sel} 的值为 ${truncate(plan.value, 80)}`;
        case 'set_checked': return `${plan.value ? '勾选' : '取消勾选'} ${sel}`;
        case 'select_option': return `在 ${sel} 中选择选项 ${truncate(plan.value, 80)}`;
        case 'focus': return `聚焦 ${sel}`;
        case 'blur': return `取消聚焦 ${sel}`;
        case 'scroll_into_view': return `滚动到 ${sel}`;
        case 'dispatch_event': return `向 ${sel} 派发 ${plan.eventType} 事件`;
        case 'submit': return `提交 ${sel} 所在表单`;
        default: return `${plan.action} ${sel}`;
    }
}

/** 校验 UI 动作参数并生成执行计划（不触碰 DOM）。 */
export function buildUiActionPlan(args = {}) {
    if (!args || typeof args !== 'object') return fail('UI_INVALID_ARGS', '参数必须是对象。');

    const sel = validateSelector(args.selector);
    if (!sel.ok) return sel;

    const action = asTrimmedString(args.action);
    if (!UI_ACTION_TYPES.includes(action)) {
        return fail('UI_INVALID_ACTION', `action 必须是：${UI_ACTION_TYPES.join(' / ')}（实际 ${action || '空'}）。`);
    }

    let root = null;
    if (args.root !== undefined && args.root !== null && String(args.root).trim() !== '') {
        const r = validateSelector(args.root, 'root');
        if (!r.ok) return r;
        root = r.value;
    }

    let multiple = false;
    if (args.multiple !== undefined && args.multiple !== null) {
        if (typeof args.multiple !== 'boolean') return fail('UI_INVALID_MULTIPLE', 'multiple 必须是布尔值。');
        multiple = args.multiple;
    }

    let maxMatches = UI_MAX_MATCHES;
    if (args.max_matches !== undefined && args.max_matches !== null) {
        if (typeof args.max_matches !== 'number' || !Number.isInteger(args.max_matches) || args.max_matches < 1 || args.max_matches > UI_MAX_MATCHES) {
            return fail('UI_INVALID_MAX_MATCHES', `max_matches 必须是 1..${UI_MAX_MATCHES} 的整数。`);
        }
        maxMatches = args.max_matches;
    }

    let value;
    let eventType = 'click';

    if (action === 'set_value') {
        if (args.value === undefined || args.value === null || typeof args.value === 'object') {
            return fail('UI_MISSING_VALUE', 'set_value 需要字符串/数字/布尔 value（清空输入框传空字符串 ""）。');
        }
        value = String(args.value);
        if (value.length > UI_VALUE_MAX) return fail('UI_VALUE_TOO_LONG', `value 长度超过 ${UI_VALUE_MAX} 字符。`);
    } else if (action === 'set_checked') {
        value = args.value === undefined || args.value === null ? true : args.value;
        if (typeof value !== 'boolean') return fail('UI_INVALID_VALUE', 'set_checked 的 value 必须是布尔值。');
    } else if (action === 'select_option') {
        if (args.value === undefined || args.value === null || String(args.value).trim() === '') {
            return fail('UI_MISSING_VALUE', 'select_option 需要 option 的 value 或可见文本。');
        }
        value = String(args.value);
        if (value.length > UI_OPTION_MAX) return fail('UI_VALUE_TOO_LONG', `选项值长度超过 ${UI_OPTION_MAX} 字符。`);
    } else if (action === 'dispatch_event') {
        eventType = asTrimmedString(args.event) || 'click';
        if (!UI_EVENT_WHITELIST.includes(eventType)) {
            return fail('UI_INVALID_EVENT', `event 必须是：${UI_EVENT_WHITELIST.join(' / ')}（实际 ${eventType}）。`);
        }
    }

    const plan = {
        ok: true,
        action,
        selector: sel.value,
        root,
        multiple,
        maxMatches,
        value,
        eventType,
    };
    plan.summary = humanSummary(plan);
    return plan;
}

function snapshotElement(el) {
    if (!el) return null;
    return {
        tag: (el.tagName || '').toLowerCase() || null,
        id: el.id || null,
        name: el.name || null,
        type: (el.type || '').toLowerCase() || null,
        value: readFormValue(el),
        checked: typeof el.checked === 'boolean' ? el.checked : undefined,
        disabled: !!el.disabled,
    };
}

function setNativeValue(el, value) {
    try {
        let proto = null;
        if (el.tagName === 'TEXTAREA' && typeof HTMLTextAreaElement !== 'undefined') proto = HTMLTextAreaElement.prototype;
        else if (el.tagName === 'SELECT' && typeof HTMLSelectElement !== 'undefined') proto = HTMLSelectElement.prototype;
        else if (typeof HTMLInputElement !== 'undefined') proto = HTMLInputElement.prototype;
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        if (desc && typeof desc.set === 'function') desc.set.call(el, value);
        else el.value = value;
    } catch {
        el.value = value;
    }
}

function setNativeChecked(el, checked) {
    try {
        if (typeof HTMLInputElement !== 'undefined') {
            const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
            if (desc && typeof desc.set === 'function') { desc.set.call(el, checked); return; }
        }
    } catch { /* 回退直接赋值 */ }
    el.checked = checked;
}

function dispatchUiEvent(el, type, doc) {
    let ev;
    if (MOUSE_EVENTS.has(type) && typeof MouseEvent !== 'undefined') {
        ev = new MouseEvent(type, { bubbles: true, cancelable: true, view: doc?.defaultView || undefined });
    } else if (typeof Event !== 'undefined') {
        ev = new Event(type, { bubbles: true, cancelable: true });
    } else {
        ev = { type, bubbles: true, cancelable: true };
    }
    el.dispatchEvent(ev);
}

function executeAction(el, plan, doc) {
    const tag = (el.tagName || '').toUpperCase();
    switch (plan.action) {
        case 'click':
            if (typeof el.click !== 'function') throw new Error('目标元素不可点击（无 click 方法）');
            el.click();
            return;
        case 'focus':
            el.focus?.();
            return;
        case 'blur':
            el.blur?.();
            return;
        case 'scroll_into_view':
            try { el.scrollIntoView?.({ block: 'center', inline: 'center' }); }
            catch { el.scrollIntoView?.(); }
            return;
        case 'submit': {
            if (tag === 'FORM') {
                if (typeof el.requestSubmit === 'function') el.requestSubmit();
                else if (typeof el.submit === 'function') el.submit();
                else throw new Error('UI_NOT_SUBMITTABLE');
                return;
            }
            const form = typeof el.closest === 'function' ? el.closest('form') : null;
            if (form) {
                if (typeof form.requestSubmit === 'function') form.requestSubmit();
                else form.submit?.();
                return;
            }
            if ((el.type || '').toLowerCase() === 'submit') { el.click(); return; }
            throw new Error('UI_NOT_SUBMITTABLE');
        }
        case 'set_value': {
            if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') throw new Error('UI_NOT_FORM_CONTROL');
            if (tag === 'INPUT' && ['checkbox', 'radio'].includes((el.type || '').toLowerCase())) throw new Error('UI_NOT_CHECKABLE');
            setNativeValue(el, plan.value);
            dispatchUiEvent(el, 'input', doc);
            dispatchUiEvent(el, 'change', doc);
            return;
        }
        case 'set_checked': {
            if (tag !== 'INPUT' || !['checkbox', 'radio'].includes((el.type || '').toLowerCase())) throw new Error('UI_NOT_CHECKABLE');
            const before = !!el.checked;
            setNativeChecked(el, plan.value);
            if (before !== plan.value) dispatchUiEvent(el, 'change', doc);
            return;
        }
        case 'select_option': {
            if (tag !== 'SELECT') throw new Error('UI_NOT_FORM_CONTROL');
            const options = Array.from(el.options || []);
            const match = options.find((o) => o.value === plan.value)
                || options.find((o) => (o.textContent || '').trim() === plan.value);
            if (!match) throw new Error('UI_OPTION_NOT_FOUND');
            setNativeValue(el, match.value);
            dispatchUiEvent(el, 'input', doc);
            dispatchUiEvent(el, 'change', doc);
            return;
        }
        case 'dispatch_event':
            dispatchUiEvent(el, plan.eventType, doc);
            return;
        default:
            throw new Error(`UI_INVALID_ACTION: ${plan.action}`);
    }
}

/**
 * 在注入 document 上执行已校验的 UI 动作计划，逐目标产出 before/after 审计。
 * @param {Document} doc
 * @param {object} plan buildUiActionPlan 的返回值
 */
export function applyUiAction(doc, plan) {
    if (!doc || typeof doc.querySelectorAll !== 'function') {
        return fail('UI_DOCUMENT_UNAVAILABLE', '当前环境无 document，无法操作页面 DOM。');
    }
    if (!plan || !plan.ok || !plan.selector) return fail('UI_INVALID_ARGS', '缺少有效动作计划。');

    let scope = doc;
    if (plan.root) {
        let rootEl = null;
        try { rootEl = doc.querySelector(plan.root); } catch (err) {
            return fail('UI_INVALID_SELECTOR', `root 选择器语法错误：${String(err?.message || err)}`);
        }
        if (!rootEl) return fail('UI_ROOT_NOT_FOUND', `root 选择器未匹配到元素：${plan.root}`);
        scope = rootEl;
    }

    let list;
    try {
        list = scope.querySelectorAll(plan.selector);
    } catch (err) {
        return fail('UI_INVALID_SELECTOR', `选择器语法错误：${String(err?.message || err)}`);
    }

    const total = list.length;
    if (total === 0) return fail('UI_NO_MATCH', `选择器未匹配到任何元素：${plan.selector}`);

    const targets = plan.multiple ? Array.from(list).slice(0, plan.maxMatches) : [list[0]];
    const truncated = plan.multiple && total > plan.maxMatches;
    const results = [];

    targets.forEach((el, index) => {
        const before = snapshotElement(el);
        try {
            executeAction(el, plan, doc);
            const after = snapshotElement(el);
            results.push({ index, ok: true, before, after });
        } catch (err) {
            results.push({ index, ok: false, error: String(err?.message || err), before });
        }
    });

    const acted = results.filter((r) => r.ok).length;
    const failed = results.length - acted;
    if (acted === 0) {
        return {
            ok: false, error: 'UI_ACTION_FAILED', action: plan.action, selector: plan.selector,
            matched: total, acted: 0, failed: results.length, results,
        };
    }
    return {
        ok: true, action: plan.action, selector: plan.selector, root: plan.root || null,
        matched: total, acted, failed, truncated, results,
    };
}

// ============ v0.37.0 自定义 CSS 实时注入（复刻 ST power-user.js applyCustomCSS） ============

export const CUSTOM_CSS_STYLE_ID = 'custom-style';
export const CUSTOM_CSS_MAX = 100000;

/**
 * 把 CSS 文本写入页面 <style id="custom-style">：非空即注入样式表，空串即清空。
 * 对应 ST 原生 applyCustomCSS（power-user.js L1147）：ST 用 style.innerHTML 赋值，
 * 这里用 style.textContent（<style> 元素内容即 CSS 文本，且不经过 HTML 解析，避免 </style> 截断）。
 * 纯 DOM 操作，doc 可注入便于 Node 单测；仅写 ST 原生的 #custom-style 节点，不触碰其他 DOM。
 * @param {Document} doc
 * @param {string} css
 * @returns {{ok:true,styleId:string,mode:'inject'|'clear',length:number,warnings:string[]} |
 *           {ok:false,error:string,message:string}}
 */
export function applyCustomCssToDocument(doc, css) {
    if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') {
        return {
            ok: false,
            error: 'UI_DOCUMENT_UNAVAILABLE',
            message: '当前环境无可用 document，无法实时注入 CSS（设置已落盘，刷新页面后由 ST 自动应用）。',
        };
    }
    if (typeof css !== 'string') {
        return { ok: false, error: 'UI_INVALID_VALUE', message: 'custom_css 必须是字符串。' };
    }
    if (css.length > CUSTOM_CSS_MAX) {
        return {
            ok: false,
            error: 'UI_VALUE_TOO_LONG',
            message: `CSS 长度不能超过 ${CUSTOM_CSS_MAX} 字符（当前 ${css.length}）。`,
        };
    }

    const warnings = [];
    if (css.includes('@import')) {
        warnings.push('CSS 含 @import 外部样式；ST 原生主题导入会对此弹确认，插件不拦截，但外部资源可能加载失败或产生网络请求。');
    }

    let style = doc.getElementById(CUSTOM_CSS_STYLE_ID);
    if (!style) {
        style = doc.createElement('style');
        style.setAttribute('type', 'text/css');
        style.setAttribute('id', CUSTOM_CSS_STYLE_ID);
        const head = doc.head
            || (typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('head')[0] : null)
            || doc.documentElement;
        if (!head || typeof head.appendChild !== 'function') {
            return { ok: false, error: 'UI_DOCUMENT_UNAVAILABLE', message: '无法找到 head 容器挂载样式表。' };
        }
        head.appendChild(style);
    }
    style.textContent = css;

    return {
        ok: true,
        styleId: CUSTOM_CSS_STYLE_ID,
        mode: css.trim() ? 'inject' : 'clear',
        length: css.length,
        warnings,
    };
}
