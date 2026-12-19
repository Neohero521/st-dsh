// tests/st-host-v039-css-edit.test.js
// v0.39.0 需求①：酒馆 UI 自定义 CSS 的行级编辑（st_css_view / st_css_edit）。
//   - view 只读带行号/分段；edit 走 text-edit 引擎（唯一/0/多匹配/insert/create）；
//   - 写 power_user.custom_css + saveSettingsDebounced + 实时注入 #custom-style；
//   - 失败不写、不保存；无 document 时写入仍成功但注入标记失败（不阻断）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import { CUSTOM_CSS_STYLE_ID } from '../src/dsh/st-ui-dom-read.js';

function makeFakeDoc() {
    const nodes = new Map();
    const head = { appendChild(el) { nodes.set(el.id, el); } };
    const doc = {
        head,
        documentElement: { appendChild() {} },
        getElementById(id) { return nodes.has(id) ? nodes.get(id) : null; },
        createElement(tag) {
            const el = { tagName: tag, id: '', attrs: {}, textContent: '' };
            el.setAttribute = (k, v) => { el.attrs[k] = v; if (k === 'id') el.id = v; };
            return el;
        },
    };
    return { doc, nodes };
}

function makeHost(puOver = {}, doc = null) {
    const powerUserSettings = {
        theme: 'Default (Dark)', custom_css: '', font_scale: 1, ...puOver,
    };
    return {
        powerUserSettings,
        power_user: powerUserSettings,
        document: doc || undefined,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
    };
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args = {}) {
    return setup(host).get(tool).execute(args);
}

test('st_css_view：空 CSS 返回 0 行；非空带 1-based 行号；view_range 分段', async () => {
    const empty = await exec('st_css_view', makeHost());
    assert.equal(empty.ok, true);
    assert.equal(empty.totalLines, 0);
    assert.equal(empty.css, '');

    const host = makeHost({ custom_css: 'a{color:red}\nb{color:blue}' });
    const full = await exec('st_css_view', host);
    assert.equal(full.totalLines, 2);
    assert.match(full.css, /1\|a\{color:red\}/);
    assert.match(full.css, /2\|b\{color:blue\}/);
    assert.equal(full.source, 'power_user.custom_css');

    const range = await exec('st_css_view', host, { view_range: [2, 2] });
    assert.equal(range.startLine, 2);
    assert.match(range.css, /2\|b\{color:blue\}/);
    assert.doesNotMatch(range.css, /1\|a/);
});

test('st_css_edit str_replace：唯一命中→写 power、保存、实时注入、返回 diff', async () => {
    const { doc, nodes } = makeFakeDoc();
    const host = makeHost({ custom_css: 'body{color:red}' }, doc);
    const r = await exec('st_css_edit', host, { command: 'str_replace', old_str: 'red', new_str: 'blue' });
    assert.equal(r.ok, true);
    assert.equal(host.powerUserSettings.custom_css, 'body{color:blue}');
    assert.equal(host._saves, 1);
    assert.equal(r.saved, true);
    assert.equal(r.cssApplied.applied, true);
    assert.equal(r.cssApplied.via, 'dom-custom-style');
    assert.equal(nodes.get(CUSTOM_CSS_STYLE_ID).textContent, 'body{color:blue}');
    assert.match(r.diff, /- red/);
    assert.match(r.diff, /\+ blue/);
    assert.equal(r.replacements, 1);
});

test('st_css_edit str_replace：0 匹配返回 NOT_FOUND 且不写不保存', async () => {
    const host = makeHost({ custom_css: 'body{color:red}' });
    const r = await exec('st_css_edit', host, { command: 'str_replace', old_str: 'zzz', new_str: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'TEXT_EDIT_NOT_FOUND');
    assert.equal(host.powerUserSettings.custom_css, 'body{color:red}');
    assert.equal(host._saves, undefined);
});

test('st_css_edit str_replace：多匹配默认 AMBIGUOUS；replace_all=true 全替换', async () => {
    const host = makeHost({ custom_css: 'a a a' });
    const ambiguous = await exec('st_css_edit', host, { command: 'str_replace', old_str: 'a', new_str: 'b' });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.error, 'TEXT_EDIT_AMBIGUOUS');
    assert.equal(host.powerUserSettings.custom_css, 'a a a');

    const all = await exec('st_css_edit', host, { command: 'str_replace', old_str: 'a', new_str: 'b', replace_all: true });
    assert.equal(all.ok, true);
    assert.equal(host.powerUserSettings.custom_css, 'b b b');
    assert.equal(all.replacements, 3);
});

test('st_css_edit insert：0-based 边界插入并实时注入', async () => {
    const { doc } = makeFakeDoc();
    const host = makeHost({ custom_css: 'a\nb' }, doc);
    const r = await exec('st_css_edit', host, { command: 'insert', insert_line: 1, text: 'X' });
    assert.equal(r.ok, true);
    assert.equal(host.powerUserSettings.custom_css, 'a\nX\nb');
    assert.equal(r.insertedLines, 1);
    assert.equal(r.cssApplied.applied, true);
});

test('st_css_edit create：空 CSS 创建；非空拒绝覆盖', async () => {
    const host = makeHost({ custom_css: '' });
    const created = await exec('st_css_edit', host, { command: 'create', new_str: 'body{}' });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(host.powerUserSettings.custom_css, 'body{}');

    const again = await exec('st_css_edit', host, { command: 'create', new_str: 'other{}' });
    assert.equal(again.ok, false);
    assert.equal(again.error, 'TEXT_EDIT_ALREADY_EXISTS');
    assert.equal(host.powerUserSettings.custom_css, 'body{}');
});

test('st_css_edit：无 document 时写入成功但注入标记失败（不阻断保存）', async () => {
    const host = makeHost({ custom_css: 'a{color:red}' }); // 无 doc
    const r = await exec('st_css_edit', host, { command: 'str_replace', old_str: 'red', new_str: 'blue' });
    assert.equal(r.ok, true);
    assert.equal(host.powerUserSettings.custom_css, 'a{color:blue}');
    assert.equal(r.cssApplied.applied, false);
    assert.equal(r.cssApplied.reason, 'NO_DOCUMENT');
});

test('st_css_edit：非法 command 返回 ST_CSS_INVALID_COMMAND', async () => {
    const r = await exec('st_css_edit', makeHost(), { command: 'frobnicate' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_CSS_INVALID_COMMAND');
});

test('工具注册：st_css_view=low、st_css_edit=high 且参数齐全', () => {
    const registry = setup(makeHost());
    const view = registry.get('st_css_view');
    const edit = registry.get('st_css_edit');
    assert.ok(view && edit, '两个工具均已注册');
    assert.equal(view.risk, 'low');
    assert.equal(edit.risk, 'high');
    for (const k of ['command', 'old_str', 'new_str', 'text', 'insert_line', 'replace_all']) {
        assert.ok(edit.parameters.properties[k], `st_css_edit 应有参数 ${k}`);
    }
    assert.deepEqual(edit.parameters.properties.command.enum, ['str_replace', 'insert', 'create']);
});
