// src/ui/chat-model.js
// 对话工作台的纯函数视图模型（无 DOM 依赖，便于 Node 单测）。
// 把 dsh Session 追加事件投影成聊天消息流：user / assistant / tool / system，
// 工具调用按 callId 聚合成卡片，审批请求单独成卡。

import { SESSION_EVENTS } from '../dsh/events.js';
import { safeStringify } from '../dsh/safe-json.js';

/** HTML 转义，防止模型/工具输出注入。 */
export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 轻量消息文本格式化：转义 HTML → 代码块 → 行内代码 → 换行。
 * 不引入 Markdown 依赖；覆盖对话最常见的代码/换行展示。
 */
export function formatMessageText(text) {
    let html = escapeHtml(text);
    // 围栏代码块 ```lang ... ```
    html = html.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_m, lang, code) =>
        `<pre class="stdsh-codeblock"><code>${code.replace(/\n$/, '')}</code></pre>`);
    // 行内代码 `code`
    html = html.replace(/`([^`\n]+)`/g, '<code class="stdsh-inline-code">$1</code>');
    // 换行（代码块外的 \n 转 <br>；pre 内的换行保留）
    html = html.replace(/\n/g, '<br>');
    return html;
}

/** 从会话事件提取标题（首条用户消息，截断 24 字）。 */
export function deriveTitle(events, fallback = '新会话') {
    for (const e of events || []) {
        if (e.type === SESSION_EVENTS.USER_MESSAGE) {
            const text = String(e.data?.content ?? '').replace(/\s+/g, ' ').trim();
            if (text) return text.length > 24 ? `${text.slice(0, 24)}…` : text;
        }
    }
    return fallback;
}

/**
 * 把 Session.events 归约成聊天视图条目。
 * 工具调用：ASSISTANT_MESSAGE 里的 toolCalls 先建 pending 卡片，
 * TOOL_CALL 补参数，TOOL_RESULT 按 callId 回填结果/状态。
 * @param {Array} events
 * @returns {Array<{kind:string, id:string, [key:string]:any}>}
 */
export function reduceSessionEvents(events) {
    const items = [];
    const toolIndex = new Map(); // callId -> item

    const ensureToolCard = (call) => {
        const cid = call.callId || call.id;
        if (toolIndex.has(cid)) return toolIndex.get(cid);
        const card = {
            kind: 'tool',
            id: `tool_${cid}`,
            callId: cid,
            name: call.name || 'tool',
            arguments: call.arguments || {},
            status: 'running',
            result: null,
            isError: false,
            code: null,
        };
        toolIndex.set(cid, card);
        items.push(card);
        return card;
    };

    for (const event of events || []) {
        const d = event.data || {};
        switch (event.type) {
            case SESSION_EVENTS.USER_MESSAGE:
                items.push({ kind: 'user', id: `u_${event.seq}`, seq: event.seq, content: String(d.content ?? '') });
                break;
            case SESSION_EVENTS.ASSISTANT_MESSAGE: {
                const toolCalls = Array.isArray(d.toolCalls) ? d.toolCalls : [];
                if (d.content && String(d.content).trim()) {
                    items.push({ kind: 'assistant', id: `a_${event.seq}`, seq: event.seq, content: String(d.content) });
                }
                for (const call of toolCalls) ensureToolCard(call);
                break;
            }
            case SESSION_EVENTS.TOOL_CALL:
                ensureToolCard({ callId: d.callId, name: d.name, arguments: d.arguments });
                break;
            case SESSION_EVENTS.TOOL_RESULT: {
                const card = toolIndex.get(d.callId);
                if (card) {
                    card.status = d.isError ? 'error' : 'done';
                    card.result = d.content ?? '';
                    card.isError = !!d.isError;
                    card.code = d.code || null;
                } else {
                    // 没有前置调用事件（如恢复的旧日志）也补一张结果卡
                    items.push({
                        kind: 'tool', id: `tool_${d.callId || event.seq}`, callId: d.callId,
                        name: d.name || 'tool', arguments: {}, status: d.isError ? 'error' : 'done',
                        result: d.content ?? '', isError: !!d.isError, code: d.code || null,
                    });
                }
                break;
            }
            case SESSION_EVENTS.COMPACTION_SUMMARY:
                items.push({
                    kind: 'compaction',
                    id: `compact_${event.seq}`,
                    seq: event.seq,
                    summary: String(d.summary ?? ''),
                    throughSeq: d.throughSeq || 0,
                    compressedCount: d.compressedCount || 0,
                    model: d.model || '',
                });
                break;
            case SESSION_EVENTS.TURN_END:
                if (d.outcome === 'error' || d.outcome === 'aborted') {
                    items.push({
                        kind: 'system',
                        id: `sys_${event.seq}`,
                        content: d.outcome === 'aborted' ? '■ 已中止' : `■ turn 异常结束：${d.error || ''}`,
                        tone: d.outcome === 'aborted' ? 'warn' : 'error',
                    });
                }
                break;
            default:
                break;
        }
    }
    return items;
}

/** 工具参数摘要（卡片折叠态展示）。 */
export function summarizeToolArgs(args) {
    try {
        const text = safeStringify(args ?? {});
        return text.length > 80 ? `${text.slice(0, 80)}…` : text;
    } catch {
        return String(args);
    }
}

/**
 * 从会话事件回放当前任务清单（最后一条 todo/write 整体快照，last-wins）。
 * @returns {{todos:Array<{content:string,status:string}>, counts:object}|null}
 */
export function reduceTodos(events) {
    let latest = null;
    for (const e of events || []) {
        if (e.type === SESSION_EVENTS.TODO_WRITE && Array.isArray(e.data?.todos)) {
            latest = e.data.todos;
        }
    }
    if (!latest) return null;
    const todos = latest.map(t => ({ content: String(t.content ?? ''), status: String(t.status || 'pending') }));
    const counts = {
        pending: todos.filter(t => t.status === 'pending').length,
        inProgress: todos.filter(t => t.status === 'in_progress').length,
        completed: todos.filter(t => t.status === 'completed').length,
    };
    return { todos, counts };
}

/** 审批风险等级的中文标签与样式类。 */
export function riskLabel(risk) {
    if (risk === 'high') return { text: '高风险', cls: 'stdsh-risk-high' };
    if (risk === 'medium') return { text: '中风险', cls: 'stdsh-risk-medium' };
    return { text: '低风险', cls: 'stdsh-risk-low' };
}
