// tests/st-host-v036-ui-dom.test.js
// v0.36.0 运行时 UI/DOM 操控工具：
//   纯函数层 st-ui-dom-read.js（查询参数规范化/投影、动作 plan/apply、审计）
//   + 工具层 st_host.js 注册 st_ui_query(low) / st_ui_action(high)。
// Node 无真实 DOM，使用极简 fake document/element 注入，不依赖 jsdom。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    UI_QUERY_MODES, UI_ACTION_TYPES, UI_EVENT_WHITELIST,
    normalizeUiQueryArgs, projectUiQuery,
    buildUiActionPlan, applyUiAction,
} from '../src/dsh/st-ui-dom-read.js';

// ---------- fake DOM 夹具 ----------
function makeEl(tag, props = {}) {
    const el = {
        tagName: String(tag).toUpperCase(),
        id: props.id || '',
        name: props.name || '',
        type: props.type || '',
        className: props.className || '',
        textContent: props.textContent || '',
        outerHTML: props.outerHTML || '',
        value: props.value ?? '',
        checked: props.checked ?? false,
        disabled: props.disabled ?? false,
        style: props.style || {},
        children: props.children || [],
        options: props.options || [],
        attrs: props.attrs || {},
        rect: props.rect || { x: 0, y: 0, top: 0, left: 0, width: 0, height: 0 },
        _dispatched: [],
        _clicked: 0,
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
        getBoundingClientRect() { return this.rect; },
        getClientRects() { return (this.rect.width || this.rect.height) ? [{}] : []; },
        get offsetWidth() { return this.rect.width || 0; },
        get offsetHeight() { return this.rect.height || 0; },
        click() { this._clicked += 1; },
        focus() { this._focused = true; },
        blur() { this._blurred = true; },
        scrollIntoView() { this._scrolled = true; },
        dispatchEvent(ev) { this._dispatched.push(ev.type); return true; },
        closest() { return props.closest || null; },
        requestSubmit() { this._submitted = true; },
        submit() { this._submitted = true; },
        querySelectorAll() { return []; },
    };
    return el;
}

function makeDoc(selectorMap = {}, opts = {}) {
    return {
        defaultView: {
            getComputedStyle: () => opts.computedStyle || { display: '', visibility: '', opacity: '' },
        },
        querySelector(sel) {
            if (opts.rootEl && opts.rootSel === sel) return opts.rootEl;
            return selectorMap[sel]?.[0] || null;
        },
        querySelectorAll(sel) { return selectorMap[sel] || []; },
    };
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}

async function execTool(tool, host, args = {}) {
    return setup(host).get(tool).execute(args);
}

// ================= 常量契约 =================
test('常量：查询模式/动作/事件白名单完整且无 eval 类高危动作', () => {
    assert.deepEqual(UI_QUERY_MODES, ['exists', 'summary', 'full', 'text', 'value', 'rect', 'visible', 'html']);
    for (const forbidden of ['eval', 'execute_script', 'remove', 'set_html', 'innerHTML', 'outerHTML', 'location', 'set_attribute']) {
        assert.ok(!UI_ACTION_TYPES.includes(forbidden), `动作白名单不应包含 ${forbidden}`);
    }
    assert.ok(UI_ACTION_TYPES.includes('click'));
    assert.ok(UI_ACTION_TYPES.includes('set_value'));
    assert.ok(UI_EVENT_WHITELIST.includes('change'));
    assert.ok(!UI_EVENT_WHITELIST.includes('message'));
});

// ================= 查询参数规范化 =================
test('normalizeUiQueryArgs：默认值与合法输入', () => {
    const r = normalizeUiQueryArgs({ selector: '#send_textarea' });
    assert.equal(r.ok, true);
    assert.equal(r.value.selector, '#send_textarea');
    assert.equal(r.value.mode, 'summary');
    assert.equal(r.value.limit, 20);
    assert.equal(r.value.root, null);

    const r2 = normalizeUiQueryArgs({ selector: '  .drawer  ', mode: 'full', limit: 5, root: '#left-nav-panel' });
    assert.equal(r2.value.selector, '.drawer');
    assert.equal(r2.value.mode, 'full');
    assert.equal(r2.value.limit, 5);
    assert.equal(r2.value.root, '#left-nav-panel');
});

test('normalizeUiQueryArgs：缺选择器/非法 mode/limit/root 均结构化拒绝', () => {
    assert.equal(normalizeUiQueryArgs({}).error, 'UI_MISSING_SELECTOR');
    assert.equal(normalizeUiQueryArgs({ selector: '   ' }).error, 'UI_MISSING_SELECTOR');
    assert.equal(normalizeUiQueryArgs({ selector: '#x', mode: 'nope' }).error, 'UI_INVALID_MODE');
    assert.equal(normalizeUiQueryArgs({ selector: '#x', limit: 0 }).error, 'UI_INVALID_LIMIT');
    assert.equal(normalizeUiQueryArgs({ selector: '#x', limit: 101 }).error, 'UI_INVALID_LIMIT');
    assert.equal(normalizeUiQueryArgs({ selector: '#x', limit: 1.5 }).error, 'UI_INVALID_LIMIT');
    assert.equal(normalizeUiQueryArgs({ selector: '#x', root: '' }).ok, true);
    assert.equal(normalizeUiQueryArgs({ selector: '#x', root: 'a'.repeat(201) }).error, 'UI_SELECTOR_TOO_LONG');
    assert.equal(normalizeUiQueryArgs({ selector: 'a'.repeat(201) }).error, 'UI_SELECTOR_TOO_LONG');
});

// ================= 查询投影 =================
test('projectUiQuery：summary 投影文本/值/可见性，密码脱敏', () => {
    const ta = makeEl('textarea', { id: 'send_textarea', value: '你好', rect: { width: 300, height: 80 } });
    const pw = makeEl('input', { id: 'pw', type: 'password', value: 'secret123', rect: { width: 100, height: 20 } });
    const doc = makeDoc({ '#send_textarea': [ta], '#pw': [pw] });

    const r = projectUiQuery(doc, normalizeUiQueryArgs({ selector: '#send_textarea' }).value);
    assert.equal(r.ok, true);
    assert.equal(r.total, 1);
    assert.equal(r.elements[0].id, 'send_textarea');
    assert.equal(r.elements[0].value, '你好');
    assert.equal(r.elements[0].visible, true);

    const rp = projectUiQuery(doc, normalizeUiQueryArgs({ selector: '#pw', mode: 'value' }).value);
    assert.equal(rp.elements[0].value, '***');
});

test('projectUiQuery：隐藏元素 visible=false；text/html 截断；exists 仅 1 条', () => {
    const hidden = makeEl('div', { id: 'h', rect: { width: 100, height: 100 } });
    const docHidden = makeDoc({ '#h': [hidden] }, { computedStyle: { display: 'none', visibility: 'visible', opacity: '1' } });
    const rh = projectUiQuery(docHidden, normalizeUiQueryArgs({ selector: '#h', mode: 'visible' }).value);
    assert.equal(rh.elements[0].visible, false);

    const longText = makeEl('div', { textContent: 'x'.repeat(800) });
    const docText = makeDoc({ '.long': [longText] });
    const rt = projectUiQuery(docText, normalizeUiQueryArgs({ selector: '.long', mode: 'text' }).value);
    assert.ok(rt.elements[0].text.endsWith('…'));
    assert.ok(rt.elements[0].text.length <= 501);

    const htmlEl = makeEl('div', { outerHTML: '<div>' + 'y'.repeat(2000) + '</div>' });
    const docHtml = makeDoc({ '.h': [htmlEl] });
    const rh2 = projectUiQuery(docHtml, normalizeUiQueryArgs({ selector: '.h', mode: 'html' }).value);
    assert.equal(rh2.elements[0].htmlTruncated, true);

    const many = [makeEl('a', { id: '1' }), makeEl('a', { id: '2' }), makeEl('a', { id: '3' })];
    const docMany = makeDoc({ 'a': many });
    const re = projectUiQuery(docMany, normalizeUiQueryArgs({ selector: 'a', mode: 'exists' }).value);
    assert.equal(re.total, 3);
    assert.equal(re.returned, 1);
});

test('projectUiQuery：full 模式含 rect/attrs/childCount；root 作用域', () => {
    const el = makeEl('button', {
        id: 'b', type: 'button', attrs: { 'aria-label': '发送', 'data-key': 'send' },
        rect: { x: 10, y: 20, width: 44, height: 44 }, children: [{}, {}],
    });
    const doc = makeDoc({ '#b': [el] });
    const r = projectUiQuery(doc, normalizeUiQueryArgs({ selector: '#b', mode: 'full' }).value);
    assert.equal(r.elements[0].rect.width, 44);
    assert.equal(r.elements[0].attrs['aria-label'], '发送');
    assert.equal(r.elements[0].childCount, 2);

    const rootEl = makeEl('div', { id: 'root' });
    rootEl.querySelectorAll = () => [makeEl('span', { id: 'inner' })];
    const docRoot = makeDoc({}, { rootEl, rootSel: '#root' });
    const rr = projectUiQuery(docRoot, normalizeUiQueryArgs({ selector: 'span', root: '#root' }).value);
    assert.equal(rr.ok, true);
    assert.equal(rr.elements[0].id, 'inner');
});

test('projectUiQuery：root 未找到 / 选择器语法错误 / 无 document', () => {
    const doc = makeDoc({});
    const r1 = projectUiQuery(doc, normalizeUiQueryArgs({ selector: 'a', root: '#missing' }).value);
    assert.equal(r1.error, 'UI_ROOT_NOT_FOUND');

    const badDoc = { querySelectorAll() { throw new Error('SyntaxError'); }, querySelector() { return null; } };
    const r2 = projectUiQuery(badDoc, normalizeUiQueryArgs({ selector: 'a[' }).value);
    assert.equal(r2.error, 'UI_INVALID_SELECTOR');

    const r3 = projectUiQuery(null, normalizeUiQueryArgs({ selector: 'a' }).value);
    assert.equal(r3.error, 'UI_DOCUMENT_UNAVAILABLE');
});

// ================= 动作 plan 校验 =================
test('buildUiActionPlan：合法动作生成 summary', () => {
    const click = buildUiActionPlan({ selector: '#b', action: 'click' });
    assert.equal(click.ok, true);
    assert.equal(click.action, 'click');
    assert.match(click.summary, /点击/);

    const setv = buildUiActionPlan({ selector: '#t', action: 'set_value', value: 'hi' });
    assert.equal(setv.value, 'hi');
    assert.match(setv.summary, /设置/);

    const chk = buildUiActionPlan({ selector: '#c', action: 'set_checked', value: true });
    assert.equal(chk.value, true);

    const sel = buildUiActionPlan({ selector: '#s', action: 'select_option', value: 'opt1' });
    assert.equal(sel.value, 'opt1');

    const ev = buildUiActionPlan({ selector: '#x', action: 'dispatch_event', event: 'keydown' });
    assert.equal(ev.eventType, 'keydown');

    const multi = buildUiActionPlan({ selector: '.item', action: 'click', multiple: true, max_matches: 5 });
    assert.equal(multi.multiple, true);
    assert.equal(multi.maxMatches, 5);
});

test('buildUiActionPlan：非法参数全部结构化拒绝', () => {
    assert.equal(buildUiActionPlan({ action: 'click' }).error, 'UI_MISSING_SELECTOR');
    assert.equal(buildUiActionPlan({ selector: '#x' }).error, 'UI_INVALID_ACTION');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'eval' }).error, 'UI_INVALID_ACTION');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'set_value' }).error, 'UI_MISSING_VALUE');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'set_value', value: { a: 1 } }).error, 'UI_MISSING_VALUE');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'set_checked', value: 'yes' }).error, 'UI_INVALID_VALUE');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'select_option' }).error, 'UI_MISSING_VALUE');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'dispatch_event', event: 'alert' }).error, 'UI_INVALID_EVENT');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'click', multiple: 'yes' }).error, 'UI_INVALID_MULTIPLE');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'click', max_matches: 11 }).error, 'UI_INVALID_MAX_MATCHES');
    assert.equal(buildUiActionPlan({ selector: '#x', action: 'set_value', value: 'x'.repeat(2001) }).error, 'UI_VALUE_TOO_LONG');
});

// ================= 动作执行 =================
test('applyUiAction：click 调用 el.click 并产出 before/after', () => {
    const btn = makeEl('button', { id: 'b' });
    const doc = makeDoc({ '#b': [btn] });
    const plan = buildUiActionPlan({ selector: '#b', action: 'click' });
    const r = applyUiAction(doc, plan);
    assert.equal(r.ok, true);
    assert.equal(r.acted, 1);
    assert.equal(btn._clicked, 1);
    assert.equal(r.results[0].before.id, 'b');
    assert.equal(r.results[0].after.id, 'b');
});

test('applyUiAction：set_value 用原生赋值并派发 input/change', () => {
    const ta = makeEl('textarea', { id: 't', value: 'old' });
    const doc = makeDoc({ '#t': [ta] });
    const plan = buildUiActionPlan({ selector: '#t', action: 'set_value', value: 'new' });
    const r = applyUiAction(doc, plan);
    assert.equal(r.ok, true);
    assert.equal(ta.value, 'new');
    assert.deepEqual(ta._dispatched, ['input', 'change']);
    assert.equal(r.results[0].before.value, 'old');
    assert.equal(r.results[0].after.value, 'new');
});

test('applyUiAction：set_checked 变化时派发 change；相同值不重复派发', () => {
    const cb = makeEl('input', { id: 'c', type: 'checkbox', checked: false });
    const doc = makeDoc({ '#c': [cb] });
    const plan = buildUiActionPlan({ selector: '#c', action: 'set_checked', value: true });
    const r = applyUiAction(doc, plan);
    assert.equal(cb.checked, true);
    assert.deepEqual(cb._dispatched, ['change']);

    const plan2 = buildUiActionPlan({ selector: '#c', action: 'set_checked', value: true });
    const r2 = applyUiAction(doc, plan2);
    assert.equal(r2.acted, 1);
    assert.equal(cb._dispatched.length, 1); // 未变化，不再派发
});

test('applyUiAction：select_option 按 value/文本命中；未命中报错', () => {
    const sel = makeEl('select', {
        id: 's',
        options: [
            { value: 'a', textContent: 'Alpha' },
            { value: 'b', textContent: 'Beta' },
        ],
    });
    const doc = makeDoc({ '#s': [sel] });
    const plan = buildUiActionPlan({ selector: '#s', action: 'select_option', value: 'Beta' });
    const r = applyUiAction(doc, plan);
    assert.equal(r.ok, true);
    assert.equal(sel.value, 'b');
    assert.deepEqual(sel._dispatched, ['input', 'change']);

    const planMiss = buildUiActionPlan({ selector: '#s', action: 'select_option', value: 'nope' });
    const rMiss = applyUiAction(doc, planMiss);
    assert.equal(rMiss.ok, false);
    assert.equal(rMiss.error, 'UI_ACTION_FAILED');
    assert.equal(rMiss.results[0].error, 'UI_OPTION_NOT_FOUND');
});

test('applyUiAction：dispatch_event / submit / focus / scroll', () => {
    const x = makeEl('div', { id: 'x' });
    const doc = makeDoc({ '#x': [x] });
    const ev = applyUiAction(doc, buildUiActionPlan({ selector: '#x', action: 'dispatch_event', event: 'keydown' }));
    assert.equal(ev.ok, true);
    assert.deepEqual(x._dispatched, ['keydown']);

    const form = makeEl('form', { id: 'f' });
    const docF = makeDoc({ '#f': [form] });
    const sub = applyUiAction(docF, buildUiActionPlan({ selector: '#f', action: 'submit' }));
    assert.equal(sub.ok, true);
    assert.equal(form._submitted, true);

    const inp = makeEl('input', { id: 'i' });
    const docI = makeDoc({ '#i': [inp] });
    const foc = applyUiAction(docI, buildUiActionPlan({ selector: '#i', action: 'focus' }));
    assert.equal(foc.ok, true);
    assert.equal(inp._focused, true);

    const sc = applyUiAction(docI, buildUiActionPlan({ selector: '#i', action: 'scroll_into_view' }));
    assert.equal(sc.ok, true);
    assert.equal(inp._scrolled, true);
});

test('applyUiAction：无匹配 / multiple 截断 / 类型不符 / 无 doc', () => {
    const doc = makeDoc({});
    const r0 = applyUiAction(doc, buildUiActionPlan({ selector: '.nope', action: 'click' }));
    assert.equal(r0.error, 'UI_NO_MATCH');

    const many = Array.from({ length: 12 }, (_, i) => makeEl('button', { id: `b${i}` }));
    const docMany = makeDoc({ '.item': many });
    const rm = applyUiAction(docMany, buildUiActionPlan({ selector: '.item', action: 'click', multiple: true, max_matches: 10 }));
    assert.equal(rm.matched, 12);
    assert.equal(rm.acted, 10);
    assert.equal(rm.truncated, true);

    const cb = makeEl('input', { id: 'c', type: 'checkbox' });
    const docCb = makeDoc({ '#c': [cb] });
    const rType = applyUiAction(docCb, buildUiActionPlan({ selector: '#c', action: 'set_value', value: 'x' }));
    assert.equal(rType.ok, false);
    assert.equal(rType.results[0].error, 'UI_NOT_CHECKABLE');

    const rNoDoc = applyUiAction(null, buildUiActionPlan({ selector: '#x', action: 'click' }));
    assert.equal(rNoDoc.error, 'UI_DOCUMENT_UNAVAILABLE');
});

// ================= 工具层注册与执行 =================
test('工具注册：st_ui_query=low / st_ui_action=high，参数契约齐全', () => {
    const registry = setup({ document: makeDoc({}) });
    const q = registry.get('st_ui_query');
    const a = registry.get('st_ui_action');
    assert.ok(q && a);
    assert.equal(q.risk, 'low');
    assert.equal(a.risk, 'high');
    assert.deepEqual(q.parameters.required, ['selector']);
    assert.deepEqual(a.parameters.required, ['selector', 'action']);
});

test('工具 execute：query 与 action 经宿主 document 跑通；无 document 拒绝', async () => {
    const ta = makeEl('textarea', { id: 'send_textarea', value: '' });
    const host = { document: makeDoc({ '#send_textarea': [ta] }) };
    const q = await execTool('st_ui_query', host, { selector: '#send_textarea', mode: 'value' });
    assert.equal(q.ok, true);
    assert.equal(q.elements[0].id, 'send_textarea');

    const a = await execTool('st_ui_action', host, { selector: '#send_textarea', action: 'set_value', value: '草稿' });
    assert.equal(a.ok, true);
    assert.equal(ta.value, '草稿');

    const noDoc = await execTool('st_ui_query', {}, { selector: '#x' });
    assert.equal(noDoc.ok, false);
    assert.equal(noDoc.error, 'UI_DOCUMENT_UNAVAILABLE');

    const badArgs = await execTool('st_ui_action', host, { selector: '#x' });
    assert.equal(badArgs.ok, false);
    assert.equal(badArgs.error, 'UI_INVALID_ACTION');
});
