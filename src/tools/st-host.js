// src/tools/st-host.js
// 酒馆宿主动作工具集（v0.14.0「完美操控」扩展到 24 个工具）。
// 让 dsh agent 在审批管线保护下操控 SillyTavern 四大面：
//   ① 聊天消息：st_chat_list / st_chat_search / st_chat_export / st_message_delete /
//               st_send_message / st_generation_regenerate
//   ② 角色卡/群/世界书/正则：st_character_list / st_character_read / st_character_select /
//               st_group_list / st_group_select / st_world_info / st_regex_list
//   ③ 生成与模型：st_generation_status / st_generation_start / st_generation_abort /
//               st_model_list / st_model_select
//   ④ STscript 与设置/变量：st_slash / st_macro / st_settings_read / st_mvu_read / st_mvu_write /
//               st_get_context
// 风险分级：
//   只读低危（risk=low，默认自动放行）：所有 *_list/*_read/*_search/status/export/macro/context；
//   写/执行高危（risk=high，经 approval 弹卡，默认拒绝无 UI 场景）：删除消息、触发生成、中止、
//               重生成、切角色/群、切模型、写变量、执行斜杠命令、追加消息。
// 安全：宿主缺失返回结构化错误而非抛异常；参数严格校验；所有宿主调用 try/catch；
//       设置读取走白名单脱敏；高危动作的原生确认（如 deleteMessage askConfirmation=false）
//       统一由本扩展 approval 内核把关，不重复弹 ST 原生框。

import { defineTool } from '../dsh/tools.js';
import { getStHost, readStSnapshot, serializeChatTail, truncateChars } from '../dsh/st-context.js';
import {
    projectChatList, searchChat, projectCharacterList, projectCharacterRead,
    projectGroupList, projectRegexList, projectMvuRead, projectGenerationStatus,
    projectModelList, projectSettingsRead,
} from '../dsh/st-host-read.js';

function hostUnavailable() {
    return { ok: false, error: 'ST_HOST_UNAVAILABLE', message: '当前不在 SillyTavern 宿主内或 getContext 不可用，无法操作酒馆。' };
}

function requireString(value, field, max = 4000) {
    const s = String(value ?? '').trim();
    if (!s) throw new Error(`参数 ${field} 必填且为非空字符串`);
    return truncateChars(s, max);
}

/** 注册 ST 宿主工具到 dsh 工具注册表；返回注销函数。 */
export function registerStHostTools(ctx, { getHost = null } = {}) {
    const resolveHost = () => {
        if (typeof getHost === 'function') {
            try { const h = getHost(); if (h) return h; } catch { /* fall through */ }
        }
        return getStHost(null);
    };

    const unregisters = [];

    // 1) 快照（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_get_context',
        description: '读取当前 SillyTavern 酒馆上下文快照：当前角色名、模型、API、聊天消息数、群、世界书列表、在线状态。只读，不修改任何数据。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const snap = readStSnapshot(host);
                return { ok: true, snapshot: snap };
            } catch (err) {
                return { ok: false, error: 'ST_CONTEXT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 2) 宏替换预览（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_macro',
        description: '对一段文本做 SillyTavern 宏替换预览（如 {{char}}、{{user}}、{{time}}），返回替换后的文本。只读，不写入。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '含宏的原始文本' } },
            required: ['text'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const text = requireString(args.text, 'text', 8000);
            if (typeof host.substituteParams !== 'function') {
                return { ok: false, error: 'ST_MACRO_UNAVAILABLE', message: '宿主未暴露 substituteParams。' };
            }
            try {
                const out = host.substituteParams(text, {});
                return { ok: true, input: text, output: String(out ?? '') };
            } catch (err) {
                return { ok: false, error: 'ST_MACRO_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 3) 世界书查询（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_world_info',
        description: '查询酒馆世界书：不传 name 时列出全部世界书名；传 name 时读取该世界书已启用条目摘要。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { name: { type: 'string', description: '世界书名称（可选，缺省列出全部）' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const name = String(args.name ?? '').trim();
                if (!name) {
                    const names = typeof host.getWorldInfoNames === 'function'
                        ? host.getWorldInfoNames()
                        : (Array.isArray(host.world_names) ? host.world_names : []);
                    return { ok: true, mode: 'list', worldBooks: Array.isArray(names) ? names : [] };
                }
                if (typeof host.loadWorldInfo !== 'function') {
                    return { ok: false, error: 'ST_WORLDINFO_UNAVAILABLE', message: '宿主未暴露 loadWorldInfo。' };
                }
                const book = await host.loadWorldInfo(name);
                const entries = book?.entries;
                const list = Array.isArray(entries) ? entries : (entries && typeof entries === 'object' ? Object.values(entries) : []);
                const active = list.filter((e) => e && e.enabled !== false);
                const summary = active.slice(0, 20).map((e) => ({
                    key: e.key || e.keys || '',
                    content: truncateChars(String(e.content ?? ''), 600),
                }));
                return { ok: true, mode: 'read', name, entryCount: active.length, entries: summary };
            } catch (err) {
                return { ok: false, error: 'ST_WORLDINFO_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 4) 聊天导出（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_export',
        description: '导出当前酒馆主聊天最近若干条消息为纯文本（只读，不修改聊天）。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { recent: { type: 'number', description: '最近条数，默认 20，最大 200' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const recent = Math.min(200, Math.max(1, Number(args.recent) || 20));
                const messages = serializeChatTail(host.chat, { recent, maxCharsPerMessage: 2000, substitute: false, host });
                return { ok: true, recent, count: messages.length, text: messages.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n') };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_EXPORT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 5) 执行酒馆斜杠命令（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_slash',
        description: '在 SillyTavern 中执行一条斜杠命令（如 /help、/echo、/send）。会真实触发酒馆动作，属于高危操作，需要用户审批。命令字符串不要带开头的斜杠也可。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: '斜杠命令名（不含 /），如 echo' },
                args: { type: 'string', description: '命令参数（可选）' },
            },
            required: ['command'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const command = requireString(args.command, 'command', 64).replace(/^\/+/, '');
            const argStr = args.args != null ? String(args.args) : '';
            const full = `/${command}${argStr ? ` ${argStr}` : ''}`;
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : (typeof host.executeSlashCommands === 'function' ? host.executeSlashCommands.bind(host) : null);
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommands。' };
            try {
                const result = await runner(full, { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command: full, result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_SLASH_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 6) 向酒馆聊天追加消息（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_send_message',
        description: '向 SillyTavern 当前主聊天追加一条消息（addOneMessage）。会真实写入酒馆聊天记录，属于高危操作，需要用户审批。默认作为助手消息；role=user 时作为用户消息。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: '要写入聊天的消息文本' },
                role: { type: 'string', enum: ['assistant', 'user'], description: '消息角色，默认 assistant' },
            },
            required: ['text'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const text = requireString(args.text, 'text', 8000);
            const role = args.role === 'user' ? 'user' : 'assistant';
            if (typeof host.addOneMessage !== 'function') {
                return { ok: false, error: 'ST_SEND_UNAVAILABLE', message: '宿主未暴露 addOneMessage。' };
            }
            try {
                const message = {
                    mes: text,
                    is_user: role === 'user',
                    name: role === 'user' ? (host.name1 || '用户') : (host.name2 || '助手'),
                };
                const inserted = await host.addOneMessage(message, { scroll: true });
                return { ok: true, role, inserted: inserted === undefined ? true : inserted };
            } catch (err) {
                return { ok: false, error: 'ST_SEND_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ① 聊天消息全操作（只读） ============

    // 7) 聊天消息列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_list',
        description: '列出 SillyTavern 当前主聊天最近的消息（保留真实消息 id，供 st_message_delete 使用）。只读，不修改聊天。参数 limit 控制条数（默认 50，最大 200），includeSystem=true 时包含系统/元消息。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: '返回最近多少条，默认 50，最大 200' },
                includeSystem: { type: 'boolean', description: '是否包含系统消息，默认 false' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectChatList(host.chat, { limit: args.limit, includeSystem: args.includeSystem === true }) };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 8) 聊天消息搜索（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_chat_search',
        description: '在 SillyTavern 当前主聊天中按关键词搜索消息（大小写不敏感），返回命中消息的 id、角色、摘要与命中片段。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '搜索关键词（必填）' },
                limit: { type: 'number', description: '最多返回条数，默认 20，最大 100' },
            },
            required: ['query'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const query = requireString(args.query, 'query', 500);
            try {
                return { ok: true, ...searchChat(host.chat, query, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_CHAT_SEARCH_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ② 角色卡 / 群 / 世界书 / 正则（只读） ============

    // 9) 角色列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_list',
        description: '列出 SillyTavern 全部角色卡（id 为 characters 数组下标，name/avatar/title）。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { limit: { type: 'number', description: '最多返回条数，默认 100，最大 500' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectCharacterList(host.characters, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 10) 角色卡读取（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_read',
        description: '读取指定角色卡的标准化字段（描述/性格/场景/开场白/示例/系统提示）。不传 id 时读取当前激活角色。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { id: { type: 'number', description: '角色在 characters 数组中的下标；缺省为当前角色' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const id = args.id === undefined || args.id === null || args.id === ''
                    ? host.characterId
                    : Number(args.id);
                if (!Number.isInteger(id) || id < 0 || !Array.isArray(host.characters) || !host.characters[id]) {
                    return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: `角色 id ${String(args.id ?? host.characterId)} 不存在。` };
                }
                const read = projectCharacterRead(host.characters[id], { id });
                if (!read) return { ok: false, error: 'ST_CHARACTER_EMPTY', message: '该角色卡为空或缺少名称。' };
                return { ok: true, character: read };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 11) 群聊列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_list',
        description: '列出 SillyTavern 全部群聊（id/name/成员数/当前聊天 chatId/聊天文件数）。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: { limit: { type: 'number', description: '最多返回条数，默认 100，最大 500' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectGroupList(host.groups, { limit: args.limit }) };
            } catch (err) {
                return { ok: false, error: 'ST_GROUP_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 12) 正则脚本列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_regex_list',
        description: '列出 SillyTavern 全局正则与当前角色级正则脚本（名称/是否禁用/作用域）。只读，不返回替换正文。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                const character = Array.isArray(host.characters) ? host.characters[host.characterId] : null;
                return { ok: true, ...projectRegexList({ extensionSettings: host.extensionSettings, character }) };
            } catch (err) {
                return { ok: false, error: 'ST_REGEX_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ④ 变量 / 设置（只读） ============

    // 13) MVU/聊天变量读取（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_mvu_read',
        description: '读取 SillyTavern 变量：scope=local 读当前聊天变量（chat_metadata.variables），scope=global 读全局变量。传 name 读单个值（自动尝试 JSON 还原）；不传 name 列出该作用域全部键与值预览。只读。',
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                scope: { type: 'string', enum: ['local', 'global'], description: '变量作用域，默认 local' },
                name: { type: 'string', description: '变量名；缺省列出全部键' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scope = args.scope === 'global' ? 'global' : 'local';
            const name = args.name != null ? String(args.name).trim() : '';
            try {
                // 优先用宿主权威适配器（含类型转换 / index 支持）
                if (name && host.variables?.[scope] && typeof host.variables[scope].get === 'function') {
                    const value = host.variables[scope].get(name);
                    return { ok: true, scope, name, found: value !== undefined, value, source: 'adapter' };
                }
                const projected = projectMvuRead(
                    { chatMetadata: host.chatMetadata, extensionSettings: host.extensionSettings },
                    { scope, name: name || null },
                );
                return { ok: true, ...projected };
            } catch (err) {
                return { ok: false, error: 'ST_MVU_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 14) 生成状态（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_status',
        description: '读取 SillyTavern 当前生成/连接状态：mainApi、当前模型、在线状态、是否正在流式生成、当前角色/群/聊天 id、消息数。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectGenerationStatus(host) };
            } catch (err) {
                return { ok: false, error: 'ST_GEN_STATUS_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 15) 模型/API 源列表（只读）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_model_list',
        description: '读取 SillyTavern 当前 mainApi、当前模型、chat_completion_source 与已注册的 API 源（CONNECT_API_MAP 键）。具体可用模型清单随后端/连接而异，本工具不编造。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectModelList(host) };
            } catch (err) {
                return { ok: false, error: 'ST_MODEL_LIST_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 16) 设置读取（只读，脱敏白名单）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_settings_read',
        description: '脱敏读取 SillyTavern 关键生成设置（chat/text/power 三组白名单字段，如 temperature、top_p、max_tokens、stream、seed）。api_key/token/secret 等敏感字段永不回传。只读。',
        risk: 'low',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            try {
                return { ok: true, ...projectSettingsRead(host) };
            } catch (err) {
                return { ok: false, error: 'ST_SETTINGS_READ_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ①③ 高危动作：消息删除 / 生成控制 ============

    // 17) 删除消息（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_message_delete',
        description: '删除 SillyTavern 当前聊天中指定 id 的消息（id 来自 st_chat_list/st_chat_search）。调用 ST 原生 deleteMessage，askConfirmation=false（确认由本扩展审批卡把关），deleteToolCalls=true 会连带清理工具调用消息；ST 原生语义会删除该消息及其后到上一条用户消息边界之间的连续消息，不可恢复。高危，需要用户审批。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: { id: { type: 'number', description: '要删除的消息在 chat 数组中的下标（必填）' } },
            required: ['id'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const id = Number(args.id);
            if (!Number.isInteger(id) || id < 0) {
                return { ok: false, error: 'INVALID_ARGS', message: '参数 id 必须是非负整数（消息下标）。' };
            }
            if (typeof host.deleteMessage !== 'function') {
                return { ok: false, error: 'ST_DELETE_UNAVAILABLE', message: '宿主未暴露 deleteMessage。' };
            }
            try {
                // askConfirmation=false：不弹 ST 原生确认；审批由 approval 内核负责。
                await host.deleteMessage(id, undefined, false, true);
                return { ok: true, deletedId: id, executed: true, note: '已调用 ST 原生 deleteMessage；若该 id 不存在则 ST 静默忽略。' };
            } catch (err) {
                return { ok: false, error: 'ST_DELETE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 18) 中止生成（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_abort',
        description: '中止 SillyTavern 当前正在进行的生成（调用 stopGeneration，中断流式请求并 emit GENERATION_STOPPED）。会打断用户当前生成，高危，需要用户审批。',
        risk: 'high',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (typeof host.stopGeneration !== 'function') {
                return { ok: false, error: 'ST_STOP_UNAVAILABLE', message: '宿主未暴露 stopGeneration。' };
            }
            try {
                const stopped = host.stopGeneration();
                return { ok: true, stopped: !!stopped };
            } catch (err) {
                return { ok: false, error: 'ST_STOP_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 19) 触发生成（高危，审批；后台触发不阻塞工具管线）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_start',
        description: '在 SillyTavern 中触发一次真实生成（调用 Generate，type 默认 normal，可选 continue）。会消耗模型额度并在酒馆界面呈现，高危，需要用户审批。工具仅后台触发并立即返回，不等待完整生成结束。',
        risk: 'high',
        timeoutMs: 15000,
        parameters: {
            type: 'object',
            properties: { type: { type: 'string', enum: ['normal', 'continue'], description: '生成类型，默认 normal' } },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (typeof host.generate !== 'function') {
                return { ok: false, error: 'ST_GENERATE_UNAVAILABLE', message: '宿主未暴露 generate。' };
            }
            const type = args.type === 'continue' ? 'continue' : 'normal';
            try {
                // 后台触发：不 await 完整生成（可能长达数十秒），避免工具管线长挂起；错误仅记录。
                Promise.resolve(host.generate(type, {})).catch((err) => {
                    try { console.warn('[st-dsh] st_generation_start 后台生成失败：', err); } catch { /* ignore */ }
                });
                return { ok: true, started: true, type, note: '已在酒馆后台触发生成，结果在酒馆聊天界面呈现。' };
            } catch (err) {
                return { ok: false, error: 'ST_GENERATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 20) 重生成最新回复（高危，审批；走官方 /regenerate）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_generation_regenerate',
        description: '让 SillyTavern 重新生成最新一条助手回复（执行官方 /regenerate 命令，等价于点击重生成）。会消耗模型额度并覆盖/追加回复，高危，需要用户审批。',
        risk: 'high',
        timeoutMs: 60000,
        parameters: { type: 'object', properties: {}, required: [] },
        execute: async () => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : null;
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommandsWithOptions。' };
            try {
                const result = await runner('/regenerate', { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command: '/regenerate', result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_REGENERATE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // ============ v0.14.0 ② 高危动作：切角色 / 切群 / 切模型 ============

    // 21) 切换当前角色（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_character_select',
        description: '切换 SillyTavern 当前激活角色（selectCharacterById）。会清空当前聊天视图并加载该角色聊天，属于重操作，高危，需要用户审批。可用 id（characters 下标）或 name（角色名，精确匹配，忽略大小写）指定。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'number', description: '角色在 characters 数组中的下标' },
                name: { type: 'string', description: '角色名（与 id 二选一）' },
            },
            required: [],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            if (typeof host.selectCharacterById !== 'function') {
                return { ok: false, error: 'ST_CHARACTER_SELECT_UNAVAILABLE', message: '宿主未暴露 selectCharacterById。' };
            }
            let id = args.id === undefined || args.id === null || args.id === '' ? null : Number(args.id);
            let name = '';
            if (id === null && args.name != null && String(args.name).trim()) {
                name = String(args.name).trim();
                const idx = (Array.isArray(host.characters) ? host.characters : [])
                    .findIndex((c) => c && String(c.name ?? c.data?.name ?? '').trim().toLowerCase() === name.toLowerCase());
                if (idx < 0) return { ok: false, error: 'ST_CHARACTER_NOT_FOUND', message: `未找到名为「${name}」的角色。` };
                id = idx;
            }
            if (!Number.isInteger(id) || id < 0 || !Array.isArray(host.characters) || !host.characters[id]) {
                return { ok: false, error: 'INVALID_ARGS', message: '必须提供有效的角色 id 或 name。' };
            }
            try {
                await host.selectCharacterById(id, { switchMenu: false });
                return { ok: true, characterId: id, name: String(host.characters[id]?.name ?? name ?? '') };
            } catch (err) {
                return { ok: false, error: 'ST_CHARACTER_SELECT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 22) 切换当前群聊（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_group_select',
        description: '切换 SillyTavern 当前群聊（openGroupChat）。会清空当前聊天视图并加载该群聊天，高危，需要用户审批。需提供 groupId（来自 st_group_list）；默认打开该群最近一个聊天文件。',
        risk: 'high',
        timeoutMs: 30000,
        parameters: {
            type: 'object',
            properties: { groupId: { type: 'string', description: '群聊 id（必填，来自 st_group_list）' } },
            required: ['groupId'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const groupId = String(args.groupId ?? '').trim();
            if (!groupId) return { ok: false, error: 'INVALID_ARGS', message: '参数 groupId 必填。' };
            if (typeof host.openGroupChat !== 'function') {
                return { ok: false, error: 'ST_GROUP_SELECT_UNAVAILABLE', message: '宿主未暴露 openGroupChat。' };
            }
            const group = (Array.isArray(host.groups) ? host.groups : []).find((g) => g && String(g.id) === groupId);
            if (!group) return { ok: false, error: 'ST_GROUP_NOT_FOUND', message: `未找到群 id「${groupId}」。` };
            const chatId = group.chat_id ?? (Array.isArray(group.chats) ? group.chats[0] : null);
            if (chatId == null) return { ok: false, error: 'ST_GROUP_NO_CHAT', message: `群「${group.name || groupId}」没有可打开的聊天文件。` };
            try {
                await host.openGroupChat(groupId, chatId);
                return { ok: true, groupId, chatId, name: String(group.name ?? '') };
            } catch (err) {
                return { ok: false, error: 'ST_GROUP_SELECT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 23) 切换当前模型（高危，审批；走官方 /model quiet=true）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_model_select',
        description: '在当前 API 源内切换生成模型（执行官方 /model <模型名> quiet=true）。会改变酒馆当前模型设置，高危，需要用户审批。跨 API 源切换需先用 st_slash 执行对应 /mainapi 命令；本工具不负责跨源。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: { model: { type: 'string', description: '目标模型名（必填，如 gpt-4o、claude-3-5-sonnet-latest）' } },
            required: ['model'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const model = requireString(args.model, 'model', 120);
            const runner = typeof host.executeSlashCommandsWithOptions === 'function'
                ? host.executeSlashCommandsWithOptions.bind(host)
                : null;
            if (!runner) return { ok: false, error: 'ST_SLASH_UNAVAILABLE', message: '宿主未暴露 executeSlashCommandsWithOptions。' };
            // 模型名含空格时用双引号包裹，避免斜杠命令参数解析断裂。
            const quoted = /\s/.test(model) ? `"${model.replace(/"/g, '\\"')}"` : model;
            const command = `/model ${quoted} quiet=true`;
            try {
                const result = await runner(command, { handleParserErrors: true, handleExecutionErrors: false });
                return { ok: true, command, model, result: result === undefined ? null : String(result) };
            } catch (err) {
                return { ok: false, error: 'ST_MODEL_SELECT_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    // 24) 写 MVU/聊天变量（高危，审批）
    unregisters.push(ctx.tools.register(defineTool({
        name: 'st_mvu_write',
        description: '写入 SillyTavern 变量：scope=local 写当前聊天变量（variables.local.set，自动保存聊天元数据），scope=global 写全局变量（variables.global.set，随后保存设置）。会真实修改酒馆数据，高危，需要用户审批。可选 index 用于数组/对象路径写入。',
        risk: 'high',
        parameters: {
            type: 'object',
            properties: {
                scope: { type: 'string', enum: ['local', 'global'], description: '变量作用域，默认 local' },
                name: { type: 'string', description: '变量名（必填）' },
                value: { description: '要写入的值（字符串/数字/布尔/对象/数组）' },
                index: { type: 'string', description: '可选数组/对象下标路径' },
            },
            required: ['name', 'value'],
        },
        execute: async (args = {}) => {
            const host = resolveHost();
            if (!host) return hostUnavailable();
            const scope = args.scope === 'global' ? 'global' : 'local';
            const name = requireString(args.name, 'name', 200);
            if (args.value === undefined || args.value === null) {
                return { ok: false, error: 'INVALID_ARGS', message: '参数 value 必填（可为空字符串/0/false，但不能为 null/undefined）。' };
            }
            const setter = host.variables?.[scope]?.set;
            if (typeof setter !== 'function') {
                return { ok: false, error: 'ST_MVU_WRITE_UNAVAILABLE', message: `宿主未暴露 variables.${scope}.set。` };
            }
            try {
                const writeArgs = args.index !== undefined && args.index !== null && String(args.index) !== ''
                    ? { index: args.index }
                    : {};
                await setter.call(host.variables[scope], name, args.value, writeArgs);
                // global 变量落在 extension_settings.variables.global，兜底持久化。
                if (scope === 'global' && typeof host.saveSettingsDebounced === 'function') {
                    try { host.saveSettingsDebounced(); } catch { /* 保存失败不影响写入返回 */ }
                }
                return { ok: true, scope, name, value: args.value, index: writeArgs.index ?? null };
            } catch (err) {
                return { ok: false, error: 'ST_MVU_WRITE_ERROR', message: String(err?.message || err) };
            }
        },
    })));

    return () => { unregisters.forEach((u) => { try { u?.(); } catch { /* ignore */ } }); };
}
