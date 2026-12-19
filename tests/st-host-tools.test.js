// tests/st-host-tools.test.js
// v0.12.0 酒馆宿主动作工具集：注册/风险等级/只读工具/高危写工具/宿主缺失降级/注销。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';

function makeHost(overrides = {}) {
    const calls = { slash: [], send: [] };
    const host = {
        characters: [{ name: '艾拉', description: 'd' }],
        characterId: 0,
        chat: [
            { is_user: true, name: '我', mes: '你好' },
            { is_user: false, name: '艾拉', mes: '嗨' },
        ],
        name1: '我',
        name2: '艾拉',
        mainApi: 'openai',
        getWorldInfoNames: () => ['书A'],
        loadWorldInfo: async (name) => ({ entries: [{ enabled: true, key: 'k', content: `内容-${name}` }] }),
        substituteParams: (t) => String(t).replaceAll('{{char}}', '艾拉'),
        executeSlashCommandsWithOptions: async (cmd, opts) => { calls.slash.push({ cmd, opts }); return 'ok'; },
        addOneMessage: async (mes, opts) => { calls.send.push({ mes, opts }); return true; },
        ...overrides,
    };
    host._calls = calls;
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    const unregister = registerStHostTools({ tools: registry }, { getHost: () => host });
    return { registry, unregister };
}

test('注册 115 个 st_* 工具（v0.39.0 st_text_view/st_text_edit 通用文本资产行级编辑、st_css_view/st_css_edit 行级 CSS 编辑；v0.38.0 静默 AI 补全 st_ai_generate 预设/流式开关；v0.36.0 运行时 UI/DOM 操控 st_ui_query/action；v0.35.0 power_user 用户设置结构化读写；v0.34.0 对话补全提示词条目；v0.33.0 Persona 深度写；v0.32.0 扩展程序管理；v0.31.0 Persona 用户设定；v0.29.0 群聊会话文件；v0.28.0 历史会话导入；v0.27.0 标签系统；v0.26.0 群聊配置；v0.25.0 快速回复 QR；v0.24.0 通用变量；v0.23.0 正则脚本；v0.22.0 通用 /api 逃生舱；v0.21.0 预设；v0.20.0 swipe/会话/旁白），只读 low、写/命令 high', () => {
    const { registry } = setup(makeHost());
    const names = registry.getAll().map((t) => t.name).sort();
    assert.equal(names.length, 115);
    // v0.12 原有 6 个
    for (const n of ['st_chat_export', 'st_get_context', 'st_macro', 'st_send_message', 'st_slash', 'st_world_info']) {
        assert.ok(names.includes(n), `缺少原有工具 ${n}`);
    }
    // v0.14.0 新增 18 个
    for (const n of [
        'st_chat_list', 'st_chat_search', 'st_character_list', 'st_character_read',
        'st_group_list', 'st_regex_list', 'st_mvu_read', 'st_generation_status',
        'st_model_list', 'st_settings_read',
        'st_message_delete', 'st_generation_abort', 'st_generation_start',
        'st_generation_regenerate', 'st_character_select', 'st_group_select',
        'st_model_select', 'st_mvu_write',
    ]) {
        assert.ok(names.includes(n), `缺少 v0.14.0 工具 ${n}`);
    }
    // v0.15.0 新增 7 个（1 只读 + 6 高危）
    for (const n of [
        'st_world_entry_list',
        'st_message_edit', 'st_chat_rename', 'st_character_write',
        'st_api_source_switch', 'st_world_info_entry_write',
    ]) {
        assert.ok(names.includes(n), `缺少 v0.15.0 工具 ${n}`);
    }
    // v0.17.0 新增 2 个高危创建工具
    for (const n of ['st_character_create', 'st_world_book_create']) {
        assert.ok(names.includes(n), `缺少 v0.17.0 工具 ${n}`);
    }
    // v0.19.0 新增 1 只读命令发现 + 1 高危设置写回
    for (const n of ['st_slash_commands', 'st_settings_write']) {
        assert.ok(names.includes(n), `缺少 v0.19.0 工具 ${n}`);
    }
    // v0.20.0 新增 2 只读 + 5 高危（swipe/会话文件/旁白）
    for (const n of ['st_swipe_list', 'st_chat_files',
        'st_swipe_goto', 'st_swipe_delete', 'st_chat_open', 'st_chat_delete', 'st_system_message']) {
        assert.ok(names.includes(n), `缺少 v0.20.0 工具 ${n}`);
    }
    // v0.21.0 新增 2 只读 + 3 高危（预设管理）
    for (const n of ['st_preset_list', 'st_preset_read',
        'st_preset_select', 'st_preset_write', 'st_preset_delete']) {
        assert.ok(names.includes(n), `缺少 v0.21.0 工具 ${n}`);
    }
    // v0.22.0 新增 1 高危通用逃生舱
    assert.ok(names.includes('st_api_request'), '缺少 v0.22.0 工具 st_api_request');
    // v0.23.0 新增 1 只读 + 4 高危（正则脚本管理）
    for (const n of ['st_regex_script_read', 'st_regex_script_create',
        'st_regex_script_update', 'st_regex_script_delete', 'st_regex_script_move']) {
        assert.ok(names.includes(n), `缺少 v0.23.0 工具 ${n}`);
    }
    // v0.24.0 新增 1 只读 + 1 高危（通用变量）
    for (const n of ['st_variable_read', 'st_variable_write']) {
        assert.ok(names.includes(n), `缺少 v0.24.0 工具 ${n}`);
    }
    // v0.25.0 新增 1 只读 + 3 高危（快速回复 QR）
    for (const n of ['st_qr_set_read', 'st_qr_set_create', 'st_qr_set_update', 'st_qr_set_delete']) {
        assert.ok(names.includes(n), `缺少 v0.25.0 工具 ${n}`);
    }
    // v0.26.0 新增 1 只读 + 3 高危（群聊配置 CRUD）
    for (const n of ['st_group_config_read', 'st_group_config_create', 'st_group_config_update', 'st_group_config_delete']) {
        assert.ok(names.includes(n), `缺少 v0.26.0 工具 ${n}`);
    }
    // v0.27.0 新增 1 只读 + 6 高危（标签系统：定义 CRUD + 绑定/解绑 + prune）
    for (const n of ['st_tag_read', 'st_tag_create', 'st_tag_update', 'st_tag_delete', 'st_tag_bind', 'st_tag_unbind', 'st_tag_prune']) {
        assert.ok(names.includes(n), `缺少 v0.27.0 工具 ${n}`);
    }
    // v0.28.0 新增 1 高危（历史会话 multipart 导入）
    assert.ok(names.includes('st_chat_import'), '缺少 v0.28.0 工具 st_chat_import');
    // v0.29.0 新增 1 只读 + 2 高危（群聊会话文件列表/导入/删除）
    for (const n of ['st_group_chat_list', 'st_group_chat_import', 'st_group_chat_delete']) {
        assert.ok(names.includes(n), `缺少 v0.29.0 工具 ${n}`);
    }
    // v0.31.0 新增 3 只读 + 6 高危（用户设定 Persona 管理）
    for (const n of ['st_persona_list', 'st_persona_read', 'st_persona_current',
        'st_persona_update', 'st_persona_select', 'st_persona_set_default',
        'st_persona_bind', 'st_persona_unbind', 'st_persona_delete']) {
        assert.ok(names.includes(n), `缺少 v0.31.0 工具 ${n}`);
    }
    // v0.32.0 新增 3 只读 + 4 高危（扩展程序管理）
    for (const n of ['st_extension_list', 'st_extension_read', 'st_extension_discover',
        'st_extension_set_enabled', 'st_extension_install', 'st_extension_update', 'st_extension_delete']) {
        assert.ok(names.includes(n), `缺少 v0.32.0 工具 ${n}`);
    }
    // v0.33.0 新增 2 只读 + 5 高危（Persona 深度写：创建/复制/头像/全局开关/备份恢复/统计）
    for (const n of ['st_persona_backup', 'st_persona_stats',
        'st_persona_create', 'st_persona_duplicate', 'st_persona_set_avatar',
        'st_persona_set_global', 'st_persona_restore']) {
        assert.ok(names.includes(n), `缺少 v0.33.0 工具 ${n}`);
    }
    // v0.34.0 新增 2 只读 + 6 高危（对话补全提示词管理器条目级：列表/读取/增改/启停/删/排序/重置）
    for (const n of ['st_prompt_list', 'st_prompt_read',
        'st_prompt_create', 'st_prompt_update', 'st_prompt_toggle',
        'st_prompt_delete', 'st_prompt_reorder', 'st_prompt_reset']) {
        assert.ok(names.includes(n), `缺少 v0.34.0 工具 ${n}`);
    }
    // v0.35.0 新增 2 只读 + 2 高危（power_user 用户设置结构化读写：列表/读取/批量写/重置）
    for (const n of ['st_poweruser_list', 'st_poweruser_read',
        'st_poweruser_set', 'st_poweruser_reset']) {
        assert.ok(names.includes(n), `缺少 v0.35.0 工具 ${n}`);
    }
    // v0.36.0 新增 1 只读 + 1 高危（运行时 UI/DOM 操控：查询投影 + 受控 UI 动作）
    for (const n of ['st_ui_query', 'st_ui_action']) {
        assert.ok(names.includes(n), `缺少 v0.36.0 工具 ${n}`);
    }
    // v0.38.0 新增 1 高危（静默 AI 补全：当前预设开关 + 流式开关）
    assert.ok(names.includes('st_ai_generate'), '缺少 v0.38.0 工具 st_ai_generate');
    const risk = Object.fromEntries(registry.getAll().map((t) => [t.name, t.risk]));
    // 只读 low（41）
    for (const n of ['st_get_context', 'st_macro', 'st_world_info', 'st_chat_export',
        'st_chat_list', 'st_chat_search', 'st_character_list', 'st_character_read',
        'st_group_list', 'st_regex_list', 'st_mvu_read', 'st_generation_status',
        'st_model_list', 'st_settings_read', 'st_world_entry_list', 'st_slash_commands',
        'st_swipe_list', 'st_chat_files', 'st_preset_list', 'st_preset_read',
        'st_regex_script_read', 'st_variable_read', 'st_qr_set_read', 'st_group_config_read',
        'st_tag_read', 'st_group_chat_list',
        'st_persona_list', 'st_persona_read', 'st_persona_current',
        'st_extension_list', 'st_extension_read', 'st_extension_discover',
        'st_persona_backup', 'st_persona_stats',
        'st_prompt_list', 'st_prompt_read',
        'st_poweruser_list', 'st_poweruser_read', 'st_ui_query', 'st_css_view', 'st_text_view']) {
        assert.equal(risk[n], 'low', `${n} 应为 low`);
    }
    // 高危 high（74）
    for (const n of ['st_slash', 'st_send_message', 'st_message_delete', 'st_generation_abort',
        'st_generation_start', 'st_generation_regenerate', 'st_character_select',
        'st_group_select', 'st_model_select', 'st_mvu_write',
        'st_message_edit', 'st_chat_rename', 'st_character_write',
        'st_api_source_switch', 'st_world_info_entry_write',
        'st_character_create', 'st_world_book_create', 'st_settings_write',
        'st_swipe_goto', 'st_swipe_delete', 'st_chat_open', 'st_chat_delete', 'st_system_message',
        'st_preset_select', 'st_preset_write', 'st_preset_delete', 'st_api_request',
        'st_regex_script_create', 'st_regex_script_update', 'st_regex_script_delete',
        'st_regex_script_move', 'st_variable_write',
        'st_qr_set_create', 'st_qr_set_update', 'st_qr_set_delete',
        'st_group_config_create', 'st_group_config_update', 'st_group_config_delete',
        'st_tag_create', 'st_tag_update', 'st_tag_delete', 'st_tag_bind', 'st_tag_unbind', 'st_tag_prune',
        'st_chat_import', 'st_group_chat_import', 'st_group_chat_delete',
        'st_persona_update', 'st_persona_select', 'st_persona_set_default',
        'st_persona_bind', 'st_persona_unbind', 'st_persona_delete',
        'st_extension_set_enabled', 'st_extension_install', 'st_extension_update', 'st_extension_delete',
        'st_persona_create', 'st_persona_duplicate', 'st_persona_set_avatar',
        'st_persona_set_global', 'st_persona_restore',
        'st_prompt_create', 'st_prompt_update', 'st_prompt_toggle',
        'st_prompt_delete', 'st_prompt_reorder', 'st_prompt_reset',
        'st_poweruser_set', 'st_poweruser_reset', 'st_ui_action', 'st_ai_generate', 'st_css_edit', 'st_text_edit']) {
        assert.equal(risk[n], 'high', `${n} 应为 high`);
    }
});

test('st_get_context 返回宿主快照', async () => {
    const host = makeHost();
    const { registry } = setup(host);
    const r = await registry.get('st_get_context').execute({});
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.characterName, '艾拉');
    assert.equal(r.snapshot.chatLength, 2);
});

test('st_macro 只读替换宏', async () => {
    const { registry } = setup(makeHost());
    const r = await registry.get('st_macro').execute({ text: '{{char}} 你好' });
    assert.equal(r.ok, true);
    assert.equal(r.output, '艾拉 你好');
});

test('st_world_info 无 name 列书单，有 name 读条目摘要', async () => {
    const host = makeHost();
    const { registry } = setup(host);
    const list = await registry.get('st_world_info').execute({});
    assert.equal(list.ok, true);
    assert.equal(list.mode, 'list');
    assert.deepEqual(list.worldBooks, ['书A']);
    const read = await registry.get('st_world_info').execute({ name: '书A' });
    assert.equal(read.ok, true);
    assert.equal(read.mode, 'read');
    assert.equal(read.entryCount, 1);
    assert.match(read.entries[0].content, /内容-书A/);
});

test('st_chat_export 导出尾部聊天文本', async () => {
    const { registry } = setup(makeHost());
    const r = await registry.get('st_chat_export').execute({ recent: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.match(r.text, /艾拉：嗨/);
});

test('st_slash 高危：去斜杠、拼参数、调用宿主执行器', async () => {
    const host = makeHost();
    const { registry } = setup(host);
    const r = await registry.get('st_slash').execute({ command: '/echo', args: 'hello world' });
    assert.equal(r.ok, true);
    assert.equal(r.command, '/echo hello world');
    assert.equal(host._calls.slash.length, 1);
    assert.equal(host._calls.slash[0].cmd, '/echo hello world');
    assert.equal(typeof host._calls.slash[0].opts, 'object');
});

test('st_slash 缺 command 抛参数校验错误', async () => {
    const { registry } = setup(makeHost());
    await assert.rejects(() => registry.get('st_slash').execute({}), /command/);
});

test('st_send_message 高危：默认助手消息并调用 addOneMessage', async () => {
    const host = makeHost();
    const { registry } = setup(host);
    const r = await registry.get('st_send_message').execute({ text: '写入酒馆' });
    assert.equal(r.ok, true);
    assert.equal(r.role, 'assistant');
    assert.equal(host._calls.send.length, 1);
    assert.equal(host._calls.send[0].mes.mes, '写入酒馆');
    assert.equal(host._calls.send[0].mes.is_user, false);
    assert.equal(host._calls.send[0].mes.name, '艾拉');
    assert.equal(host._calls.send[0].opts.scroll, true);
    const user = await registry.get('st_send_message').execute({ text: '用户说', role: 'user' });
    assert.equal(user.role, 'user');
    assert.equal(host._calls.send[1].mes.is_user, true);
});

test('宿主缺失时各工具返回结构化错误而非抛异常', async () => {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => null });
    for (const name of ['st_get_context', 'st_macro', 'st_world_info', 'st_chat_export', 'st_slash', 'st_send_message',
        'st_preset_list', 'st_preset_read', 'st_preset_select', 'st_preset_write', 'st_preset_delete',
        'st_api_request',
        'st_regex_script_read', 'st_regex_script_create', 'st_regex_script_update',
        'st_regex_script_delete', 'st_regex_script_move',
        'st_variable_read', 'st_variable_write',
        'st_qr_set_read', 'st_qr_set_create', 'st_qr_set_update', 'st_qr_set_delete',
        'st_group_config_read', 'st_group_config_create', 'st_group_config_update', 'st_group_config_delete',
        'st_tag_read', 'st_tag_create', 'st_tag_update', 'st_tag_delete', 'st_tag_bind', 'st_tag_unbind', 'st_tag_prune',
        'st_chat_import', 'st_group_chat_list', 'st_group_chat_import', 'st_group_chat_delete',
        'st_persona_list', 'st_persona_read', 'st_persona_current',
        'st_persona_update', 'st_persona_select', 'st_persona_set_default',
        'st_persona_bind', 'st_persona_unbind', 'st_persona_delete',
        'st_extension_list', 'st_extension_read', 'st_extension_discover',
        'st_extension_set_enabled', 'st_extension_install', 'st_extension_update', 'st_extension_delete',
        'st_persona_backup', 'st_persona_stats',
        'st_persona_create', 'st_persona_duplicate', 'st_persona_set_avatar',
        'st_persona_set_global', 'st_persona_restore',
        'st_prompt_list', 'st_prompt_read', 'st_prompt_create', 'st_prompt_update',
        'st_prompt_toggle', 'st_prompt_delete', 'st_prompt_reorder', 'st_prompt_reset',
        'st_poweruser_list', 'st_poweruser_read', 'st_poweruser_set', 'st_poweruser_reset',
        'st_ui_query', 'st_ui_action', 'st_ai_generate', 'st_css_view', 'st_css_edit', 'st_text_view', 'st_text_edit']) {
        const r = await registry.get(name).execute({ text: 'x', command: 'echo', name: '书', values: { a: 1 }, path: '/api/x', scope: 'global', scriptName: 'r', findRegex: 'a', fromScope: 'global', toScope: 'preset', op: 'set', value: 1, meta: {}, entries: [], entryOp: 'upsert', overwrite: false, createIfMissing: false, allowMissing: false });
        assert.equal(r.ok, false, `${name} 应 ok:false`);
        assert.equal(r.error, 'ST_HOST_UNAVAILABLE', `${name} 应返回 ST_HOST_UNAVAILABLE`);
    }
});

test('unregister 注销全部工具', () => {
    const registry = new ToolRegistry();
    const unregister = registerStHostTools({ tools: registry }, { getHost: () => makeHost() });
    assert.equal(registry.getAll().length, 115);
    unregister();
    assert.equal(registry.getAll().length, 0);
});
