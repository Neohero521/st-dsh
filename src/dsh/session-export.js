// src/dsh/session-export.js
// 会话导出（对应 dsh session 投影/导出语义的浏览器内精简版，MIT）。
// 纯函数：把 Session 追加事件日志投影成 Markdown / JSON 文本，供 /export 与抽屉导出按钮下载。
// 不依赖 DOM，Node 单测可直接调用；下载动作由 UI 层用 Blob + a[download] 完成。

import { SESSION_EVENTS } from './events.js';

function safeJson(value) {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value ?? {}); } catch { return String(value); }
}

function fmtTime(ts) {
    const n = Number(ts);
    if (!n) return '';
    try { return new Date(n).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; }
}

/** 把单个会话投影成可读 Markdown（用户/助手/工具/任务清单/系统消息）。 */
export function sessionToMarkdown(session) {
    const meta = session?.meta || {};
    const title = meta.title || '未命名会话';
    const lines = [];
    lines.push(`# ${title}`);
    lines.push('');
    lines.push(`- 会话 ID：${session?.id || ''}`);
    lines.push(`- 导出时间：${fmtTime(Date.now())}`);
    if (meta.createdAt) lines.push(`- 创建时间：${fmtTime(meta.createdAt)}`);
    lines.push(`- 事件数：${(session?.events || []).length}`);
    if (meta.forkedFrom) lines.push(`- 分叉自：${meta.forkedFrom}`);
    lines.push('');
    lines.push('---');
    lines.push('');

    for (const e of session?.events || []) {
        const d = e.data || {};
        switch (e.type) {
            case SESSION_EVENTS.USER_MESSAGE:
                lines.push(`## 🧑 用户 · ${fmtTime(e.time)}`);
                lines.push('');
                lines.push(String(d.content ?? ''));
                lines.push('');
                break;
            case SESSION_EVENTS.ASSISTANT_MESSAGE:
                if (d.content && String(d.content).trim()) {
                    lines.push(`## 🤖 助手 · ${fmtTime(e.time)}`);
                    lines.push('');
                    lines.push(String(d.content));
                    lines.push('');
                }
                for (const call of Array.isArray(d.toolCalls) ? d.toolCalls : []) {
                    lines.push(`> 🔧 调用工具 **${call.name || call.id || 'tool'}**：\`${safeJson(call.arguments)}\``);
                }
                break;
            case SESSION_EVENTS.TOOL_CALL:
                lines.push(`> 🔧 工具调用 **${d.name || 'tool'}**：\`${safeJson(d.arguments)}\``);
                break;
            case SESSION_EVENTS.TOOL_RESULT:
                lines.push(`<details><summary>工具结果 ${d.name || ''}${d.isError ? '（错误）' : ''}</summary>`);
                lines.push('');
                lines.push('```json');
                lines.push(safeJson(d.content));
                lines.push('```');
                lines.push('</details>');
                lines.push('');
                break;
            case SESSION_EVENTS.SYSTEM_MESSAGE:
                lines.push(`> ℹ️ ${String(d.content ?? '')}`);
                lines.push('');
                break;
            case SESSION_EVENTS.TODO_WRITE:
                lines.push('### 📋 任务清单');
                for (const t of Array.isArray(d.todos) ? d.todos : []) {
                    const mark = t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]';
                    lines.push(`- ${mark} ${String(t.content ?? '')}`);
                }
                lines.push('');
                break;
            default:
                break;
        }
    }
    return lines.join('\n');
}

/** 会话原始 JSON（Session.toJSON 形态）。 */
export function sessionToJson(session) {
    const data = session?.toJSON
        ? session.toJSON()
        : { id: session?.id, meta: session?.meta || {}, events: session?.events || [] };
    return JSON.stringify(data, null, 2);
}

/** 按格式导出会话文本（md 默认；json 显式指定）。 */
export function exportSessionText(session, format = 'md') {
    return String(format).toLowerCase() === 'json'
        ? sessionToJson(session)
        : sessionToMarkdown(session);
}

/** 生成安全的下载文件名（去除路径/非法字符，截断长度，带会话 id 尾缀防重名）。 */
export function safeSessionFileName(title, id, format = 'md') {
    const ext = String(format).toLowerCase() === 'json' ? 'json' : 'md';
    const base = String(title || 'st-dsh-session')
        .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
        .replace(/^_+|_+$/g, '') || 'st-dsh-session';
    const tail = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(-8);
    return `${base}${tail ? `_${tail}` : ''}.${ext}`;
}
