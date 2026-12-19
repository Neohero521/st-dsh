// tests/st-host-v037-css-greeting.test.js
// v0.37.0 用户设置全量写含 CSS 实时生效 + 开场白格式对齐：
//   1) st-ui-dom-read.applyCustomCssToDocument 复刻 ST applyCustomCSS（#custom-style 注入/清空）
//   2) st-host-read.normalizeGreetingText / normalizeAlternateGreetings 开场白换行归一
//   3) buildCharacterMergeBody / normalizeCharacterCreateArgs 接入归一与提示
//   4) 工具层 st_poweruser_set / st_settings_write(power) 写 custom_css 后实时注入
//   5) st_character_write/create 暴露 normalize_newlines / normalize_slash_n 参数
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import { applyCustomCssToDocument, CUSTOM_CSS_STYLE_ID, CUSTOM_CSS_MAX } from '../src/dsh/st-ui-dom-read.js';
import {
    normalizeGreetingText, normalizeAlternateGreetings,
    buildCharacterMergeBody, normalizeCharacterCreateArgs,
} from '../src/dsh/st-host-read.js';

// ---------- 夹具 ----------
function makeFakeDoc() {
    const nodes = new Map();
    const created = [];
    const head = { appendChild(el) { nodes.set(el.id, el); } };
    const doc = {
        head,
        documentElement: { appendChild() {} },
        getElementById(id) { return nodes.has(id) ? nodes.get(id) : null; },
        createElement(tag) {
            const el = { tagName: tag, id: '', attrs: {}, textContent: '' };
            el.setAttribute = (k, v) => { el.attrs[k] = v; if (k === 'id') el.id = v; };
            created.push(el);
            return el;
        },
    };
    return { doc, nodes, created };
}

function makeHost(puOver = {}, doc = null) {
    const powerUserSettings = {
        theme: 'Default (Dark)', custom_css: '', font_scale: 1,
        auto_continue: { enabled: false }, stscript: { autocomplete: { state: 2 } },
        ...puOver,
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

// ================= 1) CSS 实时注入纯函数 =================
test('applyCustomCssToDocument：无 document 时返回不可用而非抛错', () => {
    const r = applyCustomCssToDocument(null, 'body{color:red}');
    assert.equal(r.ok, false);
    assert.equal(r.error, 'UI_DOCUMENT_UNAVAILABLE');
});

test('applyCustomCssToDocument：非字符串 / 超长值被拒绝', () => {
    const { doc } = makeFakeDoc();
    assert.equal(applyCustomCssToDocument(doc, 123).ok, false);
    const tooLong = 'a'.repeat(CUSTOM_CSS_MAX + 1);
    const r = applyCustomCssToDocument(doc, tooLong);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'UI_VALUE_TOO_LONG');
});

test('applyCustomCssToDocument：无 #custom-style 时创建 style 挂到 head 并注入', () => {
    const { doc, nodes, created } = makeFakeDoc();
    const css = 'body{background:#123}';
    const r = applyCustomCssToDocument(doc, css);
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'inject');
    assert.equal(r.styleId, CUSTOM_CSS_STYLE_ID);
    assert.equal(created.length, 1);
    const style = nodes.get(CUSTOM_CSS_STYLE_ID);
    assert.ok(style, '应把 style 节点存入 head');
    assert.equal(style.tagName, 'style');
    assert.equal(style.attrs.type, 'text/css');
    assert.equal(style.textContent, css);
});

test('applyCustomCssToDocument：已有节点时复用，不重复创建', () => {
    const { doc, created } = makeFakeDoc();
    applyCustomCssToDocument(doc, 'a{color:red}');
    const firstCount = created.length;
    const r = applyCustomCssToDocument(doc, 'b{color:blue}');
    assert.equal(r.ok, true);
    assert.equal(created.length, firstCount);
    assert.equal(doc.getElementById(CUSTOM_CSS_STYLE_ID).textContent, 'b{color:blue}');
});

test('applyCustomCssToDocument：空串清空（mode=clear）', () => {
    const { doc } = makeFakeDoc();
    applyCustomCssToDocument(doc, 'a{color:red}');
    const r = applyCustomCssToDocument(doc, '   ');
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'clear');
    assert.equal(doc.getElementById(CUSTOM_CSS_STYLE_ID).textContent, '   ');
});

test('applyCustomCssToDocument：含 @import 时给出警告但不阻断', () => {
    const { doc } = makeFakeDoc();
    const r = applyCustomCssToDocument(doc, '@import url("x.css");');
    assert.equal(r.ok, true);
    assert.ok(r.warnings.length >= 1);
    assert.match(r.warnings[0], /@import/);
});

// ================= 2) 开场白换行归一纯函数 =================
test('normalizeGreetingText：真实换行原样保留', () => {
    const r = normalizeGreetingText('第一行\n第二行');
    assert.equal(r.ok, true);
    assert.equal(r.value, '第一行\n第二行');
    assert.equal(r.converted, 0);
});

test('normalizeGreetingText：字面反斜杠+n（双重转义残留）归一为真实换行', () => {
    const r = normalizeGreetingText('第一行\\n第二行');
    assert.equal(r.value, '第一行\n第二行');
    assert.equal(r.converted, 1);
});

test('normalizeGreetingText：字面 \\r\\n 归一为单个换行', () => {
    const r = normalizeGreetingText('a\\r\\nb');
    assert.equal(r.value, 'a\nb');
    assert.equal(r.converted, 1);
});

test('normalizeGreetingText：normalizeNewlines=false 时保留字面反斜杠 n', () => {
    const r = normalizeGreetingText('a\\nb', { normalizeNewlines: false });
    assert.equal(r.value, 'a\\nb');
    assert.equal(r.converted, 0);
});

test('normalizeGreetingText：字面 /n 默认不转换但提示；显式 normalizeSlashN 才转换', () => {
    const off = normalizeGreetingText('你好/n世界');
    assert.equal(off.value, '你好/n世界');
    assert.equal(off.slashConverted, 0);
    assert.ok(off.notes.some((n) => n.includes('/n')));

    const on = normalizeGreetingText('你好/n世界', { normalizeSlashN: true });
    assert.equal(on.value, '你好\n世界');
    assert.equal(on.slashConverted, 1);
});

test('normalizeGreetingText：URL 路径中的 /n 不被误转（即使开启 normalizeSlashN）', () => {
    const r = normalizeGreetingText('见 https://example.com/n 路径', { normalizeSlashN: true });
    assert.equal(r.value, '见 https://example.com/n 路径');
    assert.equal(r.slashConverted, 0);
});

test('normalizeGreetingText：奇数星号提示未闭合，成对星号不提示', () => {
    const odd = normalizeGreetingText('*动作 描写');
    assert.ok(odd.notes.some((n) => n.includes('*')));
    const even = normalizeGreetingText('*动作* 描写');
    assert.equal(even.notes.length, 0);
});

test('normalizeAlternateGreetings：数组逐项归一，null 表示未提供', () => {
    assert.equal(normalizeAlternateGreetings(null).value, null);
    const r = normalizeAlternateGreetings(['a\\nb', 'c\\nd'], { normalizeNewlines: true });
    assert.deepEqual(r.value, ['a\nb', 'c\nd']);
    assert.equal(r.converted, 2);
});

// ================= 3) 角色写通道接入 =================
test('buildCharacterMergeBody：firstMessage 双重转义归一到 V1/V2 body 并返回提示', () => {
    const built = buildCharacterMergeBody({ name: 'T', firstMessage: '你好\\n*挥手' });
    assert.equal(built.ok, true);
    assert.equal(built.body.data.first_mes, '你好\n*挥手');
    assert.equal(built.body.first_mes, '你好\n*挥手');
    assert.ok(Array.isArray(built.greetingNotes) && built.greetingNotes.length >= 1);
});

test('buildCharacterMergeBody：normalize_newlines=false 时保留字面反斜杠 n', () => {
    const built = buildCharacterMergeBody({ firstMessage: 'a\\nb', normalize_newlines: false });
    assert.equal(built.ok, true);
    assert.equal(built.body.data.first_mes, 'a\\nb');
});

test('buildCharacterMergeBody：alternateGreetings 数组归一到 data.alternate_greetings', () => {
    const built = buildCharacterMergeBody({ alternateGreetings: ['备用一\\n行', '备用二'] });
    assert.equal(built.ok, true);
    assert.deepEqual(built.body.data.alternate_greetings, ['备用一\n行', '备用二']);
});

test('normalizeCharacterCreateArgs：firstMessage 归一并携带 greetingNotes', () => {
    const norm = normalizeCharacterCreateArgs({ name: '新角色', firstMessage: '开场\\n*笑' });
    assert.equal(norm.ok, true);
    assert.equal(norm.fields.first_mes, '开场\n*笑');
    assert.ok(Array.isArray(norm.greetingNotes) && norm.greetingNotes.length >= 1);
});

// ================= 4) 工具层 CSS 实时钩子 =================
test('st_poweruser_set：写 custom_css 后实时注入 #custom-style 并返回 cssApplied', async () => {
    const { doc, nodes } = makeFakeDoc();
    const host = makeHost({}, doc);
    const css = 'body{background:#abc}';
    const r = await exec('st_poweruser_set', host, { values: { custom_css: css } });
    assert.equal(r.ok, true);
    assert.equal(host.powerUserSettings.custom_css, css);
    assert.ok(r.cssApplied, '应返回 cssApplied');
    assert.equal(r.cssApplied.applied, true);
    assert.equal(r.cssApplied.via, 'dom-custom-style');
    assert.equal(nodes.get(CUSTOM_CSS_STYLE_ID).textContent, css);
});

test('st_settings_write(namespace=power)：写 custom_css 后同样实时注入', async () => {
    const { doc, nodes } = makeFakeDoc();
    const host = makeHost({}, doc);
    const css = '#send_textarea{border:2px solid red}';
    const r = await exec('st_settings_write', host, { namespace: 'power', values: { custom_css: css } });
    assert.equal(r.ok, true);
    assert.equal(r.cssApplied.applied, true);
    assert.equal(nodes.get(CUSTOM_CSS_STYLE_ID).textContent, css);
});

test('st_poweruser_set：无 document 时 CSS 注入标记失败但设置仍写入（不阻断）', async () => {
    const host = makeHost({}); // 无 document
    const r = await exec('st_poweruser_set', host, { values: { custom_css: 'a{color:red}' } });
    assert.equal(r.ok, true);
    assert.equal(host.powerUserSettings.custom_css, 'a{color:red}');
    assert.equal(r.cssApplied.applied, false);
    assert.equal(r.cssApplied.reason, 'NO_DOCUMENT');
});

// ================= 5) 工具 schema 参数 =================
test('st_character_write / st_character_create 暴露换行规范化参数', () => {
    const registry = setup(makeHost());
    for (const name of ['st_character_write', 'st_character_create']) {
        const tool = registry.get(name);
        assert.ok(tool, `${name} 已注册`);
        const props = tool.parameters.properties;
        assert.ok(props.normalize_newlines, `${name} 应有 normalize_newlines`);
        assert.ok(props.normalize_slash_n, `${name} 应有 normalize_slash_n`);
    }
});
