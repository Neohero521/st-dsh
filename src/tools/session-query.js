// src/tools/session-query.js
// P1-5 会话结构化查询工具（均为 low 只读）：跨会话搜索、读取指定会话消息、生成跨会话引用文本。
// 模型可借此检索历史会话并把相关内容纳入当前上下文；不提供删除/修改会话的写操作（写操作走既有会话工具/UI）。

import { defineTool } from '../dsh/tools.js';
import { SESSION_QUERY_ERROR_CODES } from '../dsh/session-query.js';

export const SESSION_SEARCH_NAME = 'session_search';
export const SESSION_READ_NAME = 'session_read';
export const SESSION_REFERENCE_NAME = 'session_reference';

function getService(ctx) {
    return ctx.getService?.('sessionQuery') || null;
}

export function registerSessionQueryTools(ctx) {
    const disposers = [];

    disposers.push(ctx.tools.register(defineTool({
        name: SESSION_SEARCH_NAME,
        description: [
            '在当前插件管理的历史会话中按关键词检索消息（CJK 子串匹配）。',
            '可传 session_id 限定单个会话；不传则跨全部会话搜索，返回每个命中会话的标题与消息片段。',
            '只读，不修改任何会话。',
        ].join(''),
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '检索关键词（必填）' },
                session_id: { type: 'string', description: '可选：限定单个会话 id' },
                limit: { type: 'integer', description: '最多返回会话数/片段数，默认 10' },
            },
            required: ['query'],
        },
        async execute(args) {
            const svc = getService(ctx);
            if (!svc) return { ok: false, code: SESSION_QUERY_ERROR_CODES.UNAVAILABLE, error: 'ctx.sessionQuery 服务未挂载' };
            const query = String(args?.query ?? '').trim();
            if (!query) return { ok: false, code: SESSION_QUERY_ERROR_CODES.INVALID_ARGS, error: 'query 不能为空' };
            const limit = Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : 10;
            if (args.session_id) {
                const session = svc.readSession(String(args.session_id), { limit });
                if (!session) return { ok: false, code: SESSION_QUERY_ERROR_CODES.NOT_FOUND, error: `会话 ${args.session_id} 不存在` };
                const hits = [];
                // 单会话检索：复用 searchSessions 的片段投影
                const found = svc.searchSessions(query, { limit: 1, perSession: limit });
                const one = found.find((s) => s.sessionId === String(args.session_id));
                return { ok: true, query, session_id: args.session_id, title: session.title, matches: one?.matches || [] };
            }
            const sessions = svc.searchSessions(query, { limit });
            return { ok: true, query, sessions };
        },
    })));

    disposers.push(ctx.tools.register(defineTool({
        name: SESSION_READ_NAME,
        description: [
            '读取指定历史会话的结构化消息（role/content），支持按角色过滤与条数限制。',
            '默认返回最近 30 条 user/assistant/system 消息；include_tool=true 时包含工具结果。只读。',
        ].join(''),
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                session_id: { type: 'string', description: '会话 id（必填）' },
                limit: { type: 'integer', description: '返回最近消息条数，默认 30' },
                role: { type: 'string', enum: ['user', 'assistant', 'system', 'tool'], description: '可选：仅返回该角色消息' },
                include_tool: { type: 'boolean', description: '是否包含 tool 角色消息，默认 false' },
            },
            required: ['session_id'],
        },
        async execute(args) {
            const svc = getService(ctx);
            if (!svc) return { ok: false, code: SESSION_QUERY_ERROR_CODES.UNAVAILABLE, error: 'ctx.sessionQuery 服务未挂载' };
            const id = String(args?.session_id ?? '').trim();
            if (!id) return { ok: false, code: SESSION_QUERY_ERROR_CODES.INVALID_ARGS, error: 'session_id 不能为空' };
            const session = svc.readSession(id, {
                limit: Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : 30,
                roles: args.role ? [args.role] : null,
                includeTool: !!args.include_tool,
            });
            if (!session) return { ok: false, code: SESSION_QUERY_ERROR_CODES.NOT_FOUND, error: `会话 ${id} 不存在` };
            return { ok: true, session };
        },
    })));

    disposers.push(ctx.tools.register(defineTool({
        name: SESSION_REFERENCE_NAME,
        description: [
            '把指定历史会话整理成可直接作为上下文引用的文本块（summary 最近对话 / messages 结构化消息 / search 命中片段）。',
            '返回的 text 可在后续回答中参考；只读，不修改会话。',
        ].join(''),
        risk: 'low',
        parameters: {
            type: 'object',
            properties: {
                session_id: { type: 'string', description: '会话 id（必填）' },
                mode: { type: 'string', enum: ['summary', 'messages', 'search'], description: '引用模式，默认 summary' },
                query: { type: 'string', description: 'mode=search 时的检索关键词' },
                limit: { type: 'integer', description: '消息/片段条数上限' },
                max_chars: { type: 'integer', description: '引用文本字符上限，默认 6000' },
            },
            required: ['session_id'],
        },
        async execute(args) {
            const svc = getService(ctx);
            if (!svc) return { ok: false, code: SESSION_QUERY_ERROR_CODES.UNAVAILABLE, error: 'ctx.sessionQuery 服务未挂载' };
            const id = String(args?.session_id ?? '').trim();
            if (!id) return { ok: false, code: SESSION_QUERY_ERROR_CODES.INVALID_ARGS, error: 'session_id 不能为空' };
            try {
                const ref = svc.referenceSession(id, {
                    mode: args.mode,
                    query: args.query,
                    limit: Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : undefined,
                    maxChars: Number.isInteger(args?.max_chars) && args.max_chars > 0 ? args.max_chars : undefined,
                });
                return ref;
            } catch (err) {
                return { ok: false, code: err?.code || SESSION_QUERY_ERROR_CODES.NOT_FOUND, error: String(err?.message || err) };
            }
        },
    })));

    return () => disposers.forEach((d) => { try { d(); } catch { /* ignore */ } });
}
