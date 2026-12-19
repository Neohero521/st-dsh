// tests/st-host-v034-prompt-manager.test.js
// v0.34.0 对话补全预设「提示词管理器」条目级工具：
//   纯函数层 st-prompt-read.js（列表投影/定位/增改/启停/删/排序/重置/保护规则）
//   + 工具层 st_host.js 注册与 host.oai_settings 写回、saveSettingsDebounced 持久化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    projectPromptList, projectPromptRead, buildPromptCreatePlan, buildPromptUpdatePlan,
    buildPromptTogglePlan, buildPromptDeletePlan, buildPromptReorderPlan, buildPromptResetPlan,
    GLOBAL_PROMPT_ORDER_CHARACTER_ID,
} from '../src/dsh/st-prompt-read.js';

// ---------- 夹具 ----------
function makePrompts() {
    return [
        { identifier: 'main', name: 'Main Prompt', role: 'system', content: 'MAIN_CONTENT', system_prompt: true, marker: false, enabled: true, injection_position: 0 },
        { identifier: 'chatHistory', name: 'Chat History', role: 'system', content: '', system_prompt: true, marker: true, enabled: true, injection_position: 0 },
        { identifier: 'mycustom', name: '我的条目', role: 'system', content: 'CUSTOM_CONTENT', system_prompt: false, marker: false, enabled: false, injection_position: 0 },
    ];
}
function makeOrder() {
    return [
        { character_id: 100001, order: [
            { identifier: 'main', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'mycustom', enabled: false },
        ] },
    ];
}
function makeOai(over = {}) {
    return { prompts: makePrompts(), prompt_order: makeOrder(), ...over };
}
function makeHost(oaiOver = {}) {
    const oai = makeOai(oaiOver);
    return {
        oai_settings: oai,
        chatCompletionSettings: oai,
        saveSettingsDebounced() { this._saves = (this._saves || 0) + 1; },
        promptManager: {
            configuration: {
                promptOrder: { dummyId: 100001 },
                defaultPrompts: { main: 'DEFAULT_MAIN', nsfw: '', jailbreak: '', enhanceDefinitions: 'DEFAULT_ENH' },
            },
        },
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

// ================= 纯函数：列表投影 =================
test('projectPromptList 按 order 顺序投影并统计启用数', () => {
    const r = projectPromptList(makePrompts(), makeOrder());
    assert.equal(r.ok, true);
    assert.equal(r.characterId, 100001);
    assert.equal(r.count, 3);
    assert.equal(r.enabledCount, 2);
    assert.deepEqual(r.prompts.map((p) => p.identifier), ['main', 'chatHistory', 'mycustom']);
    assert.equal(r.prompts[0].enabled, true);
    assert.equal(r.prompts[2].enabled, false);
    assert.equal(r.prompts[0].content, undefined); // 默认不含全文
    assert.match(r.prompts[0].contentPreview, /MAIN_CONTENT/);
});

test('projectPromptList include_content 返回全文，enabled_only 过滤', () => {
    const full = projectPromptList(makePrompts(), makeOrder(), { includeContent: true });
    assert.equal(full.prompts[0].content, 'MAIN_CONTENT');
    const only = projectPromptList(makePrompts(), makeOrder(), { enabledOnly: true });
    assert.deepEqual(only.prompts.map((p) => p.identifier), ['main', 'chatHistory']);
});

test('projectPromptList 追加 order 缺失的 prompts、跳过孤儿 order 引用', () => {
    const prompts = [...makePrompts(), { identifier: 'extra', name: '额外', role: 'system', content: 'E', system_prompt: false }];
    const order = [{ character_id: 100001, order: [
        { identifier: 'main', enabled: true },
        { identifier: 'chatHistory', enabled: true },
        { identifier: 'mycustom', enabled: false },
        { identifier: 'ghost', enabled: true }, // prompts 中不存在
    ] }];
    const r = projectPromptList(prompts, order);
    assert.deepEqual(r.prompts.map((p) => p.identifier), ['main', 'chatHistory', 'mycustom', 'extra']);
    assert.equal(r.prompts[3].inOrder, false);
});

test('projectPromptRead 按 identifier 返回完整条目与 order 启用态', () => {
    const r = projectPromptRead(makePrompts(), makeOrder(), { identifier: 'mycustom' });
    assert.equal(r.ok, true);
    assert.equal(r.prompt.content, 'CUSTOM_CONTENT');
    assert.equal(r.enabled, false);
    assert.equal(r.orderEntry.enabled, false);
});

test('projectPromptRead 找不到返回 PROMPT_NOT_FOUND', () => {
    const r = projectPromptRead(makePrompts(), makeOrder(), { identifier: 'nope' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PROMPT_NOT_FOUND');
});

// ================= 纯函数：新建 =================
test('buildPromptCreatePlan 新建自定义条目并加入 global order（默认启用）', () => {
    const prompts = makePrompts();
    const order = makeOrder();
    const r = buildPromptCreatePlan(prompts, order, { name: '新提示', content: 'HELLO', role: 'user' }, { newIdentifier: 'p1' });
    assert.equal(r.ok, true);
    assert.equal(r.prompts.length, 4);
    assert.equal(r.prompts[3].identifier, 'p1');
    assert.equal(r.prompts[3].system_prompt, false);
    assert.equal(r.prompts[3].role, 'user');
    assert.equal(r.prompts[3].enabled, true);
    assert.equal(r.promptOrder[0].order.length, 4);
    assert.deepEqual(r.promptOrder[0].order[3], { identifier: 'p1', enabled: true });
    // 不 mutate 输入
    assert.equal(prompts.length, 3);
    assert.equal(order[0].order.length, 3);
});

test('buildPromptCreatePlan enabled:false 时 order 条目禁用；缺 name/非法 role/重复 id 报错', () => {
    const base = { prompts: makePrompts(), promptOrder: makeOrder() };
    const off = buildPromptCreatePlan(base.prompts, base.promptOrder, { name: 'X', enabled: false }, { newIdentifier: 'p2' });
    assert.equal(off.promptOrder[0].order[3].enabled, false);

    assert.equal(buildPromptCreatePlan(base.prompts, base.promptOrder, { content: '无名字' }, { newIdentifier: 'p3' }).error, 'PROMPT_NAME_REQUIRED');
    assert.equal(buildPromptCreatePlan(base.prompts, base.promptOrder, { name: 'X', role: 'assistant2' }, { newIdentifier: 'p4' }).error, 'PROMPT_ROLE_INVALID');
    assert.equal(buildPromptCreatePlan(base.prompts, base.promptOrder, { name: 'X' }, { newIdentifier: 'main' }).error, 'PROMPT_IDENTIFIER_DUPLICATE');
    assert.equal(buildPromptCreatePlan(base.prompts, base.promptOrder, { name: 'X' }, { newIdentifier: 'bad id!' }).error, 'PROMPT_IDENTIFIER_INVALID');
});

test('buildPromptCreatePlan 无 global order 时自动创建 character_id 条目', () => {
    const r = buildPromptCreatePlan(makePrompts(), [], { name: 'X' }, { newIdentifier: 'p9', characterId: 100001 });
    assert.equal(r.ok, true);
    assert.equal(r.promptOrder.length, 1);
    assert.equal(r.promptOrder[0].character_id, 100001);
    assert.equal(r.promptOrder[0].order.length, 1);
});

// ================= 纯函数：更新 =================
test('buildPromptUpdatePlan 改 content/new_name/role 并记录 changes', () => {
    const r = buildPromptUpdatePlan(makePrompts(), makeOrder(), { identifier: 'mycustom', new_name: '新名字', content: 'NEW', role: 'assistant' });
    assert.equal(r.ok, true);
    assert.equal(r.changedCount, 3);
    const fields = r.changes.map((c) => c.field);
    assert.deepEqual(fields, ['name', 'content', 'role']);
    assert.equal(r.prompts[2].name, '新名字');
    assert.equal(r.prompts[2].content, 'NEW');
    assert.equal(r.prompts[2].role, 'assistant');
});

test('buildPromptUpdatePlan enabled 同步 order 条目；order 缺失时补条目', () => {
    const r = buildPromptUpdatePlan(makePrompts(), makeOrder(), { identifier: 'mycustom', enabled: true });
    assert.equal(r.promptOrder[0].order[2].enabled, true);
    assert.equal(r.prompts[2].enabled, true);

    // 孤儿 prompt（order 无）启用时补 order
    const prompts = [...makePrompts(), { identifier: 'orphan', name: '孤儿', system_prompt: false, enabled: false }];
    const r2 = buildPromptUpdatePlan(prompts, makeOrder(), { identifier: 'orphan', enabled: true });
    assert.equal(r2.promptOrder[0].order.some((e) => e.identifier === 'orphan' && e.enabled === true), true);
});

test('buildPromptUpdatePlan 非法 injection_position 报错；无变更 noop', () => {
    const bad = buildPromptUpdatePlan(makePrompts(), makeOrder(), { identifier: 'main', injection_position: 5 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'PROMPT_FIELD_INVALID');
    const noop = buildPromptUpdatePlan(makePrompts(), makeOrder(), { identifier: 'main', content: 'MAIN_CONTENT' });
    assert.equal(noop.ok, true);
    assert.equal(noop.noop, true);
    assert.equal(noop.changedCount, 0);
});

test('buildPromptUpdatePlan name 定位与 new_name 改名分离，空 new_name 报错', () => {
    const r = buildPromptUpdatePlan(makePrompts(), makeOrder(), { name: '我的条目', new_name: '改名后' });
    assert.equal(r.ok, true);
    assert.equal(r.prompts[2].name, '改名后');
    const empty = buildPromptUpdatePlan(makePrompts(), makeOrder(), { identifier: 'mycustom', new_name: '   ' });
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'PROMPT_NAME_REQUIRED');
});

// ================= 纯函数：启停 =================
test('buildPromptTogglePlan 取反白名单条目；marker 非白名单受保护', () => {
    const off = buildPromptTogglePlan(makePrompts(), makeOrder(), { identifier: 'main' });
    assert.equal(off.ok, true);
    assert.equal(off.promptOrder[0].order[0].enabled, false);

    const on = buildPromptTogglePlan(makePrompts(), makeOrder(), { identifier: 'main', enabled: true });
    assert.equal(on.promptOrder[0].order[0].enabled, true);

    // chatHistory 是 marker 但在 FORCE_TOGGLE 白名单，允许
    const ch = buildPromptTogglePlan(makePrompts(), makeOrder(), { identifier: 'chatHistory' });
    assert.equal(ch.ok, true);

    const prompts = [...makePrompts(), { identifier: 'customMarker', name: 'M', marker: true, system_prompt: false }];
    const order = [...makeOrder(), { character_id: 100001, order: [...makeOrder()[0].order, { identifier: 'customMarker', enabled: true }] }];
    const blocked = buildPromptTogglePlan(prompts, order, { identifier: 'customMarker' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'PROMPT_TOGGLE_FORBIDDEN');
});

// ================= 纯函数：删除 =================
test('buildPromptDeletePlan 删除自定义条目并清理所有 order 引用', () => {
    const prompts = makePrompts();
    const order = [
        ...makeOrder(),
        { character_id: 2, order: [{ identifier: 'mycustom', enabled: true }, { identifier: 'main', enabled: true }] },
    ];
    const r = buildPromptDeletePlan(prompts, order, { identifier: 'mycustom' });
    assert.equal(r.ok, true);
    assert.equal(r.prompts.length, 2);
    assert.equal(r.removed.identifier, 'mycustom');
    assert.equal(r.removedReferences, 2); // global + character 2
    assert.equal(r.promptOrder[0].order.some((e) => e.identifier === 'mycustom'), false);
    assert.equal(r.promptOrder[1].order.some((e) => e.identifier === 'mycustom'), false);
    assert.equal(prompts.length, 3); // 不 mutate
});

test('buildPromptDeletePlan 内置 system_prompt 条目受保护', () => {
    const r = buildPromptDeletePlan(makePrompts(), makeOrder(), { identifier: 'main' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'PROMPT_SYSTEM_PROTECTED');
});

// ================= 纯函数：排序 =================
test('buildPromptReorderPlan 全量排列只重排 order 并保留 enabled', () => {
    const r = buildPromptReorderPlan(makePrompts(), makeOrder(), { order: ['mycustom', 'chatHistory', 'main'] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.order.map((e) => e.identifier), ['mycustom', 'chatHistory', 'main']);
    assert.deepEqual(r.order.map((e) => e.enabled), [false, true, true]);
    assert.equal(r.promptOrder[0].order.length, 3);
});

test('buildPromptReorderPlan 长度/集合/重复非法时报错', () => {
    const o = makeOrder();
    assert.equal(buildPromptReorderPlan(makePrompts(), o, { order: ['main', 'chatHistory'] }).error, 'PROMPT_ORDER_INVALID');
    assert.equal(buildPromptReorderPlan(makePrompts(), o, { order: ['main', 'main', 'chatHistory'] }).error, 'PROMPT_ORDER_INVALID');
    assert.equal(buildPromptReorderPlan(makePrompts(), o, { order: ['main', 'chatHistory', 'ghost'] }).error, 'PROMPT_ORDER_INVALID');
});

test('buildPromptReorderPlan move to_index / after 锚点', () => {
    const toIndex = buildPromptReorderPlan(makePrompts(), makeOrder(), { move: { identifier: 'main', to_index: 2 } });
    assert.deepEqual(toIndex.order.map((e) => e.identifier), ['chatHistory', 'mycustom', 'main']);

    const after = buildPromptReorderPlan(makePrompts(), makeOrder(), { move: { identifier: 'main', after: 'mycustom' } });
    assert.deepEqual(after.order.map((e) => e.identifier), ['chatHistory', 'mycustom', 'main']);

    const missing = buildPromptReorderPlan(makePrompts(), [], { move: { identifier: 'main', to_index: 0 } });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'PROMPT_ORDER_MISSING');
});

// ================= 纯函数：重置 =================
test('buildPromptResetPlan 重置 main 用运行时 defaultPrompts 并恢复名称', () => {
    const r = buildPromptResetPlan(makePrompts(), { identifier: 'main' }, { defaultPrompts: { main: 'DEFAULT_MAIN' } });
    assert.equal(r.ok, true);
    assert.equal(r.reset.name, 'Main Prompt');
    assert.equal(r.reset.content, 'DEFAULT_MAIN');
    assert.equal(r.reset.forbid_overrides, false);
    assert.equal(r.prompts[0].content, 'DEFAULT_MAIN');
});

test('buildPromptResetPlan 自定义条目不支持；缺运行时默认用内置兜底', () => {
    const unsupported = buildPromptResetPlan(makePrompts(), { identifier: 'mycustom' });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.error, 'PROMPT_RESET_UNSUPPORTED');

    const fallback = buildPromptResetPlan(makePrompts(), { identifier: 'main' });
    assert.equal(fallback.ok, true);
    assert.match(fallback.reset.content, /Write/);
});

// ================= 工具层 execute =================
test('st_prompt_list 走 host.oai_settings 并按 order 返回', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_list', host);
    assert.equal(r.ok, true);
    assert.equal(r.count, 3);
    assert.equal(r.prompts[0].identifier, 'main');
    assert.equal(r.prompts[2].enabled, false);
});

test('st_prompt_read 返回完整条目', async () => {
    const r = await exec('st_prompt_read', makeHost(), { identifier: 'main' });
    assert.equal(r.ok, true);
    assert.equal(r.prompt.content, 'MAIN_CONTENT');
    assert.equal(r.enabled, true);
});

test('st_prompt_create 写回 oai_settings、加入 order 并触发防抖保存', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_create', host, { name: '工具新建', content: 'X', role: 'system' });
    assert.equal(r.ok, true);
    assert.equal(r.saved, true);
    assert.equal(r.persisted, 'saveSettingsDebounced');
    assert.equal(host.oai_settings.prompts.length, 4);
    assert.equal(host.oai_settings.prompt_order[0].order.length, 4);
    assert.equal(host._saves, 1);
    assert.match(r.identifier, /^prompt-/);
});

test('st_prompt_update 写回 content/new_name 并保存', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_update', host, { identifier: 'mycustom', new_name: '改名', content: 'NEW' });
    assert.equal(r.ok, true);
    assert.equal(r.changedCount, 2);
    assert.equal(host.oai_settings.prompts[2].name, '改名');
    assert.equal(host.oai_settings.prompts[2].content, 'NEW');
    assert.equal(host._saves, 1);
});

test('st_prompt_toggle 禁用 main 并写回 order', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_toggle', host, { identifier: 'main', enabled: false });
    assert.equal(r.ok, true);
    assert.equal(host.oai_settings.prompt_order[0].order[0].enabled, false);
    assert.equal(host._saves, 1);
});

test('st_prompt_delete 删除自定义条目并清理 order', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_delete', host, { identifier: 'mycustom' });
    assert.equal(r.ok, true);
    assert.equal(host.oai_settings.prompts.length, 2);
    assert.equal(host.oai_settings.prompt_order[0].order.some((e) => e.identifier === 'mycustom'), false);
    assert.equal(host._saves, 1);
});

test('st_prompt_reorder 写回新顺序', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_reorder', host, { order: ['mycustom', 'chatHistory', 'main'] });
    assert.equal(r.ok, true);
    assert.deepEqual(host.oai_settings.prompt_order[0].order.map((e) => e.identifier), ['mycustom', 'chatHistory', 'main']);
    assert.equal(host._saves, 1);
});

test('st_prompt_reset 用运行时 defaultPrompts 覆盖 main 并保存', async () => {
    const host = makeHost();
    const r = await exec('st_prompt_reset', host, { identifier: 'main' });
    assert.equal(r.ok, true);
    assert.equal(r.reset.name, 'Main Prompt');
    assert.equal(host.oai_settings.prompts[0].content, 'DEFAULT_MAIN');
    assert.equal(host._saves, 1);
});

test('prompt 工具宿主缺失返回 ST_HOST_UNAVAILABLE；oai 缺失返回 ST_PROMPT_SETTINGS_UNAVAILABLE', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    for (const name of ['st_prompt_list', 'st_prompt_create']) {
        const r = await registry.get(name).execute({ name: 'X' });
        assert.equal(r.ok, false);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE');
    }

    const noOai = { saveSettingsDebounced() {} };
    const r = await exec('st_prompt_list', noOai);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_PROMPT_SETTINGS_UNAVAILABLE');
});

test('prompt 工具 risk 分组：list/read 为 low，写工具为 high', () => {
    const registry = setup(makeHost());
    assert.equal(registry.get('st_prompt_list').risk, 'low');
    assert.equal(registry.get('st_prompt_read').risk, 'low');
    for (const n of ['st_prompt_create', 'st_prompt_update', 'st_prompt_toggle', 'st_prompt_delete', 'st_prompt_reorder', 'st_prompt_reset']) {
        assert.equal(registry.get(n).risk, 'high', `${n} 应为 high`);
    }
});

test('GLOBAL_PROMPT_ORDER_CHARACTER_ID 常量为 openai global dummyId 100001', () => {
    assert.equal(GLOBAL_PROMPT_ORDER_CHARACTER_ID, 100001);
});
