// src/tools/st-host.js
// 酒馆宿主动作工具集（v0.12.0「深度桥接」）。
// 让 dsh agent 在审批管线保护下操控 SillyTavern：
//   只读低危（risk=low，默认自动放行）：
//     st_get_context  当前酒馆快照（角色/模型/聊天数/世界书/群）
//     st_macro        宏替换预览（{{char}}/{{user}} 等，不写任何数据）
//     st_world_info   列出世界书 / 读取某本条目（只读）
//     st_chat_export   导出当前酒馆聊天尾部为文本（只读）
//   写/执行高危（risk=high，经 approval 弹卡，默认拒绝无 UI 场景）：
//     st_slash          执行酒馆斜杠命令（triggerSlash 等价 executeSlashCommandsWithOptions）
//     st_send_message   向酒馆主聊天追加一条消息（addOneMessage）
// 安全：宿主缺失返回结构化错误而非抛异常；参数严格校验；所有宿主调用 try/catch。

import { defineTool } from '../dsh/tools.js';
import { getStHost, readStSnapshot, serializeChatTail, truncateChars } from '../dsh/st-context.js';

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

    return () => { unregisters.forEach((u) => { try { u?.(); } catch { /* ignore */ } }); };
}
