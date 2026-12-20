// src/dsh/timeline.js
// 会话事件流 → 结构化轨迹时间线（P1-7，精简对齐 dsh session-inspector 的事件投影思路，MIT）。
// 纯函数、零 DOM 依赖：把追加式 Session 事件分类为 turn/step/message/tool/approval/compaction/
// plan/title/todo/system/error 条目，配对 tool/call 与 tool/result，按 turn 分组、支持过滤与统计。
// UI 层（src/ui/timeline.js）只负责渲染、折叠与回放，不重复实现投影逻辑。

import { SESSION_EVENTS } from './events.js';
import { safeStringify } from './safe-json.js';

export const TIMELINE_KINDS = {
    TURN: 'turn',
    STEP: 'step',
    MESSAGE: 'message',
    TOOL: 'tool',
    APPROVAL: 'approval',
    COMPACTION: 'compaction',
    PLAN: 'plan',
    TITLE: 'title',
    TODO: 'todo',
    SYSTEM: 'system',
    ERROR: 'error',
    OTHER: 'other',
};

/** 过滤 chips（id 对应 kind；'error' 特殊匹配 tone=error）。 */
export const TIMELINE_FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'message', label: '对话' },
    { id: 'tool', label: '工具' },
    { id: 'approval', label: '审批' },
    { id: 'compaction', label: '压缩' },
    { id: 'plan', label: '计划' },
    { id: 'error', label: '错误' },
];

export const TIMELINE_KIND_META = {
    turn: { icon: '▶', label: '轮次' },
    step: { icon: '·', label: '步骤' },
    message: { icon: '💬', label: '消息' },
    tool: { icon: '🔧', label: '工具' },
    approval: { icon: '🛡️', label: '审批' },
    compaction: { icon: '🗜️', label: '压缩' },
    plan: { icon: '📋', label: '计划' },
    title: { icon: '✏️', label: '标题' },
    todo: { icon: '✅', label: '任务' },
    system: { icon: 'ℹ️', label: '系统' },
    error: { icon: '⚠️', label: '错误' },
    other: { icon: '•', label: '其他' },
};

function clip(value, max = 120) {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 把消息 content（string / blocks 数组 / 对象）投影为纯文本。 */
export function contentToPlainText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((block) => {
            if (typeof block === 'string') return block;
            if (block && typeof block === 'object') {
                if (typeof block.text === 'string') return block.text;
                if (typeof block.content === 'string') return block.content;
                if (block.type === 'image') return '[图片]';
                return safeStringify(block);
            }
            return '';
        }).join('\n');
    }
    if (typeof content === 'object') return content.text || safeStringify(content);
    return String(content);
}

function classify(event) {
    const type = String(event?.type || '');
    const d = event?.data || {};
    let kind = TIMELINE_KINDS.OTHER;
    let tone = 'info';

    if (type === SESSION_EVENTS.TURN_START || type === SESSION_EVENTS.TURN_END) {
        kind = TIMELINE_KINDS.TURN;
        if (type === SESSION_EVENTS.TURN_END) {
            if (d.outcome === 'completed') tone = 'success';
            else if (d.outcome === 'aborted') tone = 'warn';
            else tone = 'error';
        }
    } else if (type === SESSION_EVENTS.STEP_START || type === SESSION_EVENTS.STEP_END) {
        kind = TIMELINE_KINDS.STEP;
    } else if (type === SESSION_EVENTS.USER_MESSAGE || type === SESSION_EVENTS.ASSISTANT_MESSAGE) {
        kind = TIMELINE_KINDS.MESSAGE;
        tone = type === SESSION_EVENTS.USER_MESSAGE ? 'user' : 'assistant';
    } else if (type === SESSION_EVENTS.TOOL_CALL || type === SESSION_EVENTS.TOOL_RESULT) {
        kind = TIMELINE_KINDS.TOOL;
        if (type === SESSION_EVENTS.TOOL_RESULT && d.isError) tone = 'error';
        else if (type === SESSION_EVENTS.TOOL_RESULT) tone = 'success';
        else tone = 'running';
    } else if (type === SESSION_EVENTS.APPROVAL_AUDIT) {
        kind = TIMELINE_KINDS.APPROVAL;
        tone = d.decision === 'denied' ? 'error' : 'warn';
    } else if (type === SESSION_EVENTS.COMPACTION_START || type === SESSION_EVENTS.COMPACTION_END || type === SESSION_EVENTS.COMPACTION_SUMMARY) {
        kind = TIMELINE_KINDS.COMPACTION;
        if (type === SESSION_EVENTS.COMPACTION_END) tone = d.ok === false ? 'error' : 'success';
        else if (type === SESSION_EVENTS.COMPACTION_START) tone = 'warn';
    } else if (type === SESSION_EVENTS.PLAN_MODE) {
        kind = TIMELINE_KINDS.PLAN;
        tone = d.active ? 'warn' : 'info';
    } else if (type === SESSION_EVENTS.SESSION_TITLE) {
        kind = TIMELINE_KINDS.TITLE;
    } else if (type === SESSION_EVENTS.TODO_WRITE) {
        kind = TIMELINE_KINDS.TODO;
    } else if (type === SESSION_EVENTS.SYSTEM_MESSAGE || type === SESSION_EVENTS.TOOL_RESULT_PRUNED || type === SESSION_EVENTS.IMAGE_OFFLOAD) {
        kind = TIMELINE_KINDS.SYSTEM;
    }

    if (tone === 'info' && (d.isError || d.ok === false || d.outcome === 'error')) tone = 'error';
    return { kind, tone };
}

function eventTitle(event, kind) {
    const type = String(event?.type || '');
    const d = event?.data || {};
    switch (type) {
        case SESSION_EVENTS.TURN_START: return 'Turn 开始';
        case SESSION_EVENTS.TURN_END:
            if (d.outcome === 'completed') return 'Turn 完成';
            if (d.outcome === 'aborted') return 'Turn 已中止';
            return 'Turn 异常结束';
        case SESSION_EVENTS.STEP_START: return `Step ${d.step ?? '?'} 开始`;
        case SESSION_EVENTS.STEP_END: return `Step ${d.step ?? '?'} 结束`;
        case SESSION_EVENTS.USER_MESSAGE: return '用户消息';
        case SESSION_EVENTS.ASSISTANT_MESSAGE:
            return Array.isArray(d.toolCalls) && d.toolCalls.length
                ? `助手请求工具：${d.toolCalls.map((c) => c?.name || '?').join(', ')}`
                : '助手回复';
        case SESSION_EVENTS.TOOL_CALL: return `调用工具 ${d.name || ''}`.trim();
        case SESSION_EVENTS.TOOL_RESULT: return `工具结果 ${d.name || ''}`.trim();
        case SESSION_EVENTS.APPROVAL_AUDIT: return `审批审计 · ${d.name || ''}`.trim();
        case SESSION_EVENTS.COMPACTION_START: return '上下文压缩开始';
        case SESSION_EVENTS.COMPACTION_END: return d.ok === false ? '上下文压缩失败' : '上下文压缩完成';
        case SESSION_EVENTS.COMPACTION_SUMMARY: return '压缩摘要';
        case SESSION_EVENTS.PLAN_MODE: return d.active ? '计划模式开启' : '计划模式关闭';
        case SESSION_EVENTS.SESSION_TITLE: return `会话标题：${d.title || ''}`;
        case SESSION_EVENTS.TODO_WRITE: return '任务清单更新';
        case SESSION_EVENTS.SYSTEM_MESSAGE: return '系统消息';
        case SESSION_EVENTS.TOOL_RESULT_PRUNED: return `工具结果裁剪 ${d.callId || ''}`.trim();
        case SESSION_EVENTS.IMAGE_OFFLOAD: return '图片转占位文本';
        default: return kind === TIMELINE_KINDS.OTHER ? type || '事件' : TIMELINE_KIND_META[kind]?.label || '事件';
    }
}

function eventSubtitle(event, kind) {
    const d = event?.data || {};
    switch (event?.type) {
        case SESSION_EVENTS.USER_MESSAGE:
        case SESSION_EVENTS.ASSISTANT_MESSAGE:
            return clip(contentToPlainText(d.content), 140);
        case SESSION_EVENTS.TOOL_CALL:
            return clip(safeStringify(d.arguments ?? {}), 140);
        case SESSION_EVENTS.TOOL_RESULT:
            return clip(contentToPlainText(d.content ?? d.code ?? ''), 140);
        case SESSION_EVENTS.APPROVAL_AUDIT:
            return clip([d.decision, d.risk, d.mode].filter(Boolean).join(' · '), 140);
        case SESSION_EVENTS.COMPACTION_SUMMARY:
            return clip(d.summary || '', 140);
        case SESSION_EVENTS.TURN_END:
            return d.outcome === 'completed' ? '' : clip(d.error || '', 140);
        case SESSION_EVENTS.PLAN_MODE:
            return d.active ? '模型将先产出计划再执行' : '';
        case SESSION_EVENTS.SESSION_TITLE:
            return clip(d.source || '', 80);
        default:
            return '';
    }
}

function eventDetail(event, kind) {
    const d = event?.data || {};
    if (event?.type === SESSION_EVENTS.USER_MESSAGE || event?.type === SESSION_EVENTS.ASSISTANT_MESSAGE) {
        return contentToPlainText(d.content);
    }
    if (event?.type === SESSION_EVENTS.TOOL_CALL) {
        return `参数：\n${safeStringify(d.arguments ?? {}, 2)}`;
    }
    if (event?.type === SESSION_EVENTS.TOOL_RESULT) {
        const body = contentToPlainText(d.content ?? '');
        return [
            d.name ? `工具：${d.name}` : '',
            d.callId ? `调用 ID：${d.callId}` : '',
            d.isError ? `状态：错误${d.code ? `（${d.code}）` : ''}` : '状态：成功',
            '',
            body,
        ].filter((line) => line !== '').join('\n');
    }
    if (kind === TIMELINE_KINDS.TODO && Array.isArray(d.todos)) {
        return d.todos.map((t, i) => `${i + 1}. [${t.status || 'pending'}] ${t.content || t.title || ''}`).join('\n');
    }
    try {
        return Object.keys(d).length ? safeStringify(d, 2) : '';
    } catch {
        return String(d);
    }
}

/**
 * 把事件数组投影为时间线条目（按 seq 升序；TOOL_CALL/RESULT 按 callId 配对）。
 * @param {Array<{seq?:number,type:string,data?:object,ts?:number}>} events
 * @param {object} [opts]
 * @returns {Array<object>} entries
 */
export function buildTimeline(events, opts = {}) {
    if (!Array.isArray(events)) return [];
    const sorted = [...events].sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
    const entries = [];
    const pendingTools = new Map();
    let turnIndex = 0;

    for (const event of sorted) {
        if (!event || typeof event.type !== 'string') continue;
        if (event.type === SESSION_EVENTS.TURN_START) turnIndex += 1;
        const { kind, tone } = classify(event);
        const base = {
            seq: Number(event.seq) || 0,
            endSeq: Number(event.seq) || 0,
            kind,
            tone,
            icon: TIMELINE_KIND_META[kind]?.icon || '•',
            title: eventTitle(event, kind),
            subtitle: eventSubtitle(event, kind),
            ts: event.ts || event.timestamp || null,
            turnIndex,
            collapsible: true,
            toolCallId: event.data?.callId || null,
            callEvent: null,
            resultEvent: null,
        };

        if (event.type === SESSION_EVENTS.TOOL_CALL) {
            const entry = {
                ...base,
                id: `tool-${event.data?.callId || event.seq}`,
                status: 'running',
                detail: eventDetail(event, kind),
                callEvent: event,
            };
            pendingTools.set(String(event.data?.callId || event.seq), entry);
            entries.push(entry);
            continue;
        }

        if (event.type === SESSION_EVENTS.TOOL_RESULT) {
            const callId = String(event.data?.callId || '');
            const paired = callId ? pendingTools.get(callId) : null;
            if (paired) {
                paired.resultEvent = event;
                paired.endSeq = Number(event.seq) || paired.seq;
                paired.status = event.data?.isError ? 'error' : 'ok';
                paired.tone = event.data?.isError ? 'error' : 'success';
                paired.subtitle = eventSubtitle(event, kind) || paired.subtitle;
                paired.detail = `${paired.detail}\n\n结果：\n${contentToPlainText(event.data?.content ?? event.data?.code ?? '')}`;
                paired.ts = event.ts || paired.ts;
                pendingTools.delete(callId);
                continue;
            }
            entries.push({
                ...base,
                id: `tool-result-${event.seq}`,
                status: event.data?.isError ? 'error' : 'ok',
                detail: eventDetail(event, kind),
            });
            continue;
        }

        entries.push({
            ...base,
            id: `e-${event.seq ?? entries.length}`,
            status: tone === 'error' ? 'error' : tone === 'success' ? 'ok' : tone === 'warn' ? 'warn' : 'info',
            detail: eventDetail(event, kind),
        });
    }

    return entries.sort((a, b) => a.seq - b.seq);
}

/** 按 turnIndex 把条目分组（turnIndex=0 为首个 Turn 开始前）。 */
export function groupByTurn(entries) {
    const groups = [];
    const map = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
        const key = entry.turnIndex || 0;
        if (!map.has(key)) {
            const group = { turnIndex: key, label: key === 0 ? '开始前' : `第 ${key} 轮`, startSeq: entry.seq, endSeq: entry.endSeq || entry.seq, entries: [] };
            map.set(key, group);
            groups.push(group);
        }
        const group = map.get(key);
        group.entries.push(entry);
        group.endSeq = entry.endSeq || entry.seq;
    }
    return groups;
}

/** 按 kind 白名单与关键词过滤；'error' 特殊匹配 tone=error。 */
export function filterTimeline(entries, { kinds = null, query = '' } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const kindSet = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
    const q = String(query || '').trim().toLowerCase();
    return list.filter((entry) => {
        if (kindSet) {
            if (kindSet.has('error')) {
                if (entry.tone !== 'error' && entry.kind !== TIMELINE_KINDS.ERROR) return false;
            } else if (!kindSet.has(entry.kind)) {
                return false;
            }
        }
        if (q) {
            const haystack = `${entry.title || ''}\n${entry.subtitle || ''}\n${entry.detail || ''}`.toLowerCase();
            if (!haystack.includes(q)) return false;
        }
        return true;
    });
}

/** 轨迹统计（工具条目已配对，turns 按 TURN_START 计数）。 */
export function timelineStats(entries) {
    const stats = { total: 0, turns: 0, steps: 0, messages: 0, tools: 0, approvals: 0, compactions: 0, plans: 0, errors: 0, titles: 0, todos: 0 };
    for (const entry of Array.isArray(entries) ? entries : []) {
        stats.total += 1;
        if (entry.kind === TIMELINE_KINDS.TURN && /开始/.test(entry.title || '')) stats.turns += 1;
        else if (entry.kind === TIMELINE_KINDS.STEP) stats.steps += 1;
        else if (entry.kind === TIMELINE_KINDS.MESSAGE) stats.messages += 1;
        else if (entry.kind === TIMELINE_KINDS.TOOL) stats.tools += 1;
        else if (entry.kind === TIMELINE_KINDS.APPROVAL) stats.approvals += 1;
        else if (entry.kind === TIMELINE_KINDS.COMPACTION) stats.compactions += 1;
        else if (entry.kind === TIMELINE_KINDS.PLAN) stats.plans += 1;
        else if (entry.kind === TIMELINE_KINDS.TITLE) stats.titles += 1;
        else if (entry.kind === TIMELINE_KINDS.TODO) stats.todos += 1;
        if (entry.tone === 'error') stats.errors += 1;
    }
    return stats;
}
