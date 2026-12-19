// tests/st-host-v039-text-edit-assets.test.js
// v0.39.0 需求④：通用文本资产行级编辑 st_text_view / st_text_edit（第一期 asset=prompt）。
//   - view 带行号/分段；edit 走 text-edit 引擎（唯一/0/多匹配/insert/create）；
//   - 写回 oai_settings.prompts 并防抖保存，复用官方 buildPromptUpdatePlan；
//   - 失败不写；未支持资产明确报错；risk 分级与宿主缺失兜底。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import { findPromptIndex } from '../src/dsh/st-prompt-read.js';

function makeHost(prompts = [], promptOrder = []) {
    const oai = { prompts, prompt_order: promptOrder };
    return {
        oai_settings: oai,
        chatCompletionSettings: oai,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
    };
}
function makePrompt(over = {}) {
    return {
        identifier: 'p1', name: '测试提示词', content: 'line1\nline2',
        role: 'system', enabled: true, system_prompt: false, ...over,
    };
}
function makeOrder() {
    return [{ character_id: 100001, order: [{ identifier: 'p1', enabled: true }] }];
}
function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args = {}) {
    return setup(host).get(tool).execute(args);
}

test('st_text_view(prompt)：带 1-based 行号与定位元数据', async () => {
    const host = makeHost([makePrompt()], makeOrder());
    const r = await exec('st_text_view', host, { asset: 'prompt', identifier: 'p1' });
    assert.equal(r.ok, true);
    assert.equal(r.asset, 'prompt');
    assert.equal(r.identifier, 'p1');
    assert.equal(r.name, '测试提示词');
    assert.equal(r.totalLines, 2);
    assert.match(r.text, /1\|line1/);
    assert.match(r.text, /2\|line2/);

    const range = await exec('st_text_view', host, { asset: 'prompt', identifier: 'p1', view_range: [2, 2] });
    assert.equal(range.startLine, 2);
    assert.match(range.text, /2\|line2/);
    assert.doesNotMatch(range.text, /1\|line1/);
});

test('st_text_edit str_replace：局部替换并经官方计划写回 + 保存 + diff', async () => {
    const host = makeHost([makePrompt()], makeOrder());
    const r = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'str_replace', old_str: 'line2', new_str: 'LINE2',
    });
    assert.equal(r.ok, true);
    assert.equal(host.oai_settings.prompts[0].content, 'line1\nLINE2');
    assert.equal(host._saves, 1);
    assert.equal(r.saved, true);
    assert.equal(r.replacements, 1);
    assert.ok(r.changedCount >= 1);
    assert.match(r.diff, /- line2/);
    assert.match(r.diff, /\+ LINE2/);
});

test('st_text_edit str_replace：0 匹配返回 NOT_FOUND 且不写不保存', async () => {
    const host = makeHost([makePrompt()], makeOrder());
    const r = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'str_replace', old_str: 'nope', new_str: 'x',
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'TEXT_EDIT_NOT_FOUND');
    assert.equal(host.oai_settings.prompts[0].content, 'line1\nline2');
    assert.equal(host._saves, undefined);
});

test('st_text_edit str_replace：多匹配默认 AMBIGUOUS；replace_all 全替换', async () => {
    const host = makeHost([makePrompt({ content: 'a a a' })], makeOrder());
    const ambiguous = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'str_replace', old_str: 'a', new_str: 'b',
    });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.error, 'TEXT_EDIT_AMBIGUOUS');
    assert.equal(host.oai_settings.prompts[0].content, 'a a a');

    const all = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'str_replace', old_str: 'a', new_str: 'b', replace_all: true,
    });
    assert.equal(all.ok, true);
    assert.equal(host.oai_settings.prompts[0].content, 'b b b');
    assert.equal(all.replacements, 3);
});

test('st_text_edit insert：0-based 边界插入', async () => {
    const host = makeHost([makePrompt()], makeOrder());
    const r = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'insert', insert_line: 1, text: 'X',
    });
    assert.equal(r.ok, true);
    assert.equal(host.oai_settings.prompts[0].content, 'line1\nX\nline2');
    assert.equal(r.insertedLines, 1);
});

test('st_text_edit create：空正文创建；非空拒绝覆盖', async () => {
    const host = makeHost([makePrompt({ content: '' })], makeOrder());
    const created = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'create', new_str: 'body',
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(host.oai_settings.prompts[0].content, 'body');

    const again = await exec('st_text_edit', host, {
        asset: 'prompt', identifier: 'p1', command: 'create', new_str: 'other',
    });
    assert.equal(again.ok, false);
    assert.equal(again.error, 'TEXT_EDIT_ALREADY_EXISTS');
    assert.equal(host.oai_settings.prompts[0].content, 'body');
});

test('st_text_view/edit：未支持资产返回 ST_TEXT_ASSET_UNSUPPORTED', async () => {
    const host = makeHost([makePrompt()], makeOrder());
    const v = await exec('st_text_view', host, { asset: 'regex_script' });
    assert.equal(v.ok, false);
    assert.equal(v.error, 'ST_TEXT_ASSET_UNSUPPORTED');
    const e = await exec('st_text_edit', host, { asset: 'regex_script', command: 'str_replace', old_str: 'a', new_str: 'b' });
    assert.equal(e.ok, false);
    assert.equal(e.error, 'ST_TEXT_ASSET_UNSUPPORTED');
});

test('工具注册：st_text_view=low、st_text_edit=high 且参数齐全', () => {
    const registry = setup(makeHost([makePrompt()], makeOrder()));
    const view = registry.get('st_text_view');
    const edit = registry.get('st_text_edit');
    assert.ok(view && edit);
    assert.equal(view.risk, 'low');
    assert.equal(edit.risk, 'high');
    for (const k of ['asset', 'command', 'identifier', 'old_str', 'new_str', 'text', 'insert_line', 'replace_all']) {
        assert.ok(edit.parameters.properties[k], `st_text_edit 应有参数 ${k}`);
    }
    assert.deepEqual(edit.parameters.properties.asset.enum, ['prompt']);
    assert.deepEqual(edit.parameters.properties.command.enum, ['str_replace', 'insert', 'create']);
});

test('宿主缺失：st_text_view/edit 返回 ST_HOST_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    for (const name of ['st_text_view', 'st_text_edit']) {
        const r = await registry.get(name).execute({ asset: 'prompt', command: 'view', identifier: 'p1' });
        assert.equal(r.ok, false);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
    }
});

// v0.39.1 真机回归：无定位符时 findPromptIndex 不得把 undefined 当 index 而抛 TypeError（Windows CDP W4c 暴露）。
test('findPromptIndex：缺省/undefined/null/空串定位均返回 INVALID_ARGS 而非误入 index 分支', () => {
    const prompts = [makePrompt()];
    for (const locator of [{}, { index: undefined }, { index: null }, { identifier: '', name: '' }]) {
        const r = findPromptIndex(prompts, locator);
        assert.equal(r.ok, false);
        assert.equal(r.error, 'INVALID_ARGS');
        assert.ok(Array.isArray(r.candidates) && r.candidates.includes('p1'));
    }
});

test('findPromptIndex：非法/越界 index 返回 OUT_OF_RANGE；字符串数字宽松兼容', () => {
    const prompts = [makePrompt(), makePrompt({ identifier: 'p2' })];
    assert.equal(findPromptIndex(prompts, { index: -1 }).error, 'PROMPT_INDEX_OUT_OF_RANGE');
    assert.equal(findPromptIndex(prompts, { index: 99 }).error, 'PROMPT_INDEX_OUT_OF_RANGE');
    assert.equal(findPromptIndex(prompts, { index: 1.5 }).error, 'PROMPT_INDEX_OUT_OF_RANGE');
    const ok = findPromptIndex(prompts, { index: '1' });
    assert.equal(ok.ok, true);
    assert.equal(ok.index, 1);
    assert.equal(ok.prompt.identifier, 'p2');
});

test('st_text_view/edit(prompt)：无定位符返回 INVALID_ARGS 结构化错误；edit 不写不保存', async () => {
    const host = makeHost([makePrompt()], makeOrder());
    const v = await exec('st_text_view', host, { asset: 'prompt', max_chars: 1000 });
    assert.equal(v.ok, false);
    assert.equal(v.error, 'INVALID_ARGS');
    assert.ok(Array.isArray(v.candidates) && v.candidates.includes('p1'));

    const e = await exec('st_text_edit', host, { asset: 'prompt', command: 'str_replace', old_str: 'line1', new_str: 'X' });
    assert.equal(e.ok, false);
    assert.equal(e.error, 'INVALID_ARGS');
    assert.equal(host.oai_settings.prompts[0].content, 'line1\nline2');
    assert.equal(host._saves, undefined);
});
