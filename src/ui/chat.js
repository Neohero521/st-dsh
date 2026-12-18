// src/ui/chat.js
// dsh 风格对话工作台（原生 DOM，无 jQuery 依赖）。
// 职责：会话栏（新建/切换/删除）、消息流（用户/助手/工具卡片/审批卡片/系统）、
// 底部输入框与发送/中止、订阅内核 session/event 与 approval/request 实时渲染。
// 所有类名 stdsh- 前缀；移动端由 style.css 的 bottom-sheet 规则适配。

import { SESSION_EVENTS, APPROVAL_EVENTS, TODO_EVENTS, AGENT_EVENTS, STREAM_PHASE } from '../dsh/events.js';
import { getSettings, saveSettings } from '../settings.js';
import { createStLlmAdapter, createDemoLlmAdapter } from '../planner.js';
import { escapeHtml, formatMessageText, reduceSessionEvents, deriveTitle, summarizeToolArgs, riskLabel, reduceTodos } from './chat-model.js';
import { renderMarkdown } from './markdown.js';
import { createCommandRegistry, matchCommands, parseCommand } from './commands.js';

function h(tag, className, html) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html != null) node.innerHTML = html;
    return node;
}

export function createChatView(ctx, { onBusyChange, onStatsChange } = {}) {
    let root = null;
    let scrollEl = null;
    let inputEl = null;
    let sendBtn = null;
    let abortBtn = null;
    let sessionSelect = null;
    let newSessionBtn = null;
    let deleteSessionBtn = null;
    let sessionTitleEl = null;
    let emptyHint = null;
    let todoPanelEl = null;
    let todoListEl = null;
    let todoProgressEl = null;
    let todoBarFillEl = null;
    let cmdPopupEl = null;
    let cmdItems = [];
    let cmdActiveIndex = 0;

    let currentSessionId = null;
    let currentAgent = null;
    let busy = false;
    let unsubscribers = [];
    // callId -> 工具卡片 DOM，用于增量更新
    const toolCardEls = new Map();
    // requestId -> 审批卡片 DOM
    const approvalCardEls = new Map();
    // 斜杠命令注册表（mount 时创建，依赖当前视图句柄）
    let commandRegistry = null;
    // 流式打字机临时气泡（瞬态，END/持久 assistant/message/切换会话时清理）
    let streamingEl = null;
    let streamingTextEl = null;
    let streamingAccum = '';

    /* ------------------------------ 渲染：消息流 ------------------------------ */

    function scrollToBottom(smooth = true) {
        if (!scrollEl) return;
        scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    }

    function appendMessage(item) {
        if (!scrollEl) return;
        if (emptyHint) { emptyHint.style.display = 'none'; }

        if (item.kind === 'user') {
            const node = h('div', 'stdsh-msg stdsh-msg-user');
            node.innerHTML = `<div class="stdsh-bubble">${formatMessageText(item.content)}</div>`;
            scrollEl.appendChild(node);
        } else if (item.kind === 'assistant') {
            scrollEl.appendChild(buildAssistantNode(item.content));
        } else if (item.kind === 'system') {
            const node = h('div', `stdsh-msg stdsh-msg-system stdsh-tone-${item.tone || 'info'}`);
            node.textContent = item.content;
            scrollEl.appendChild(node);
        } else if (item.kind === 'tool') {
            upsertToolCard(item);
        }
        scrollToBottom();
    }

    /** 助手正式气泡：安全 Markdown 渲染 + 复制操作行（对齐 dsh 助手消息操作）。 */
    function buildAssistantNode(content) {
        const node = h('div', 'stdsh-msg stdsh-msg-assistant');
        const bubble = h('div', 'stdsh-bubble stdsh-md-bubble');
        bubble.innerHTML = renderMarkdown(content);
        node.appendChild(bubble);
        const actions = h('div', 'stdsh-msg-actions');
        const copyBtn = h('button', 'stdsh-msg-copy', '复制');
        copyBtn.type = 'button';
        copyBtn.title = '复制回复内容';
        copyBtn.setAttribute('aria-label', '复制回复内容');
        copyBtn.addEventListener('click', () => copyText(content, copyBtn));
        actions.appendChild(copyBtn);
        node.appendChild(actions);
        return node;
    }

    async function copyText(text, btn) {
        const feedback = () => {
            if (!btn) return;
            const old = btn.textContent;
            btn.textContent = '已复制';
            btn.classList.add('is-copied');
            setTimeout(() => { btn.textContent = old; btn.classList.remove('is-copied'); }, 1200);
        };
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                feedback();
                return;
            }
            throw new Error('clipboard unavailable');
        } catch {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
                feedback();
            } catch { /* 复制失败静默，不影响对话 */ }
        }
    }

    /** dsh 风格空状态 Hero：品牌标识 + 标题 + 示例快捷指令（点击直接发送）。 */
    function ensureEmptyHint() {
        if (emptyHint && emptyHint.isConnected) return emptyHint;
        const hero = h('div', 'stdsh-chat-empty stdsh-hero');
        hero.innerHTML = `
            <div class="stdsh-hero-logo" aria-hidden="true">
                <svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M6 26c0-7 7-12 16-12 6 0 11 2.4 14 6.2 2.2-.6 4.6-.4 6.6.7-1.4 1.2-2.4 2.7-3 4.4 1.6.5 3 1.4 4.1 2.6-2.6 1.4-5.6 2.1-8.6 1.9-2.6 2.6-6.2 4.2-10.1 4.2C14.6 34 6 30.4 6 26Z" fill="currentColor" opacity=".92"/>
                    <circle cx="20" cy="24" r="2.1" fill="#0b1020"/>
                    <path d="M30 33c-1 2.4-3.4 4-6.2 4" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
                </svg>
            </div>
            <div class="stdsh-hero-title">ST DSH</div>
            <div class="stdsh-hero-sub">酒馆内的 DeepSeek Harness 内核 · 规划 · 工具调用 · 任务清单 · 流式输出</div>
            <div class="stdsh-hero-chips">
                <button type="button" class="stdsh-hero-chip" data-preset="你好，简单介绍一下你能做什么">👋 打个招呼</button>
                <button type="button" class="stdsh-hero-chip" data-preset="calculator 计算 6*7 并给出结果">🧮 计算 6×7</button>
                <button type="button" class="stdsh-hero-chip" data-preset="帮我列一个三步任务清单：调研、实现、验证">📋 列任务清单</button>
            </div>`;
        hero.querySelectorAll('.stdsh-hero-chip').forEach((btn) => {
            btn.addEventListener('click', () => sendPreset(btn.dataset.preset || ''));
        });
        emptyHint = hero;
        return hero;
    }

    function sendPreset(text) {
        if (busy || !inputEl || !text) return;
        inputEl.value = text;
        inputEl.focus();
        send();
    }

    /* ------------------------------ 流式打字机（瞬态帧） ------------------------------ */

    function ensureStreamingEl() {
        if (streamingEl || !scrollEl) return streamingEl;
        const node = h('div', 'stdsh-msg stdsh-msg-assistant stdsh-streaming');
        node.innerHTML = '<div class="stdsh-bubble"><span class="stdsh-stream-text"></span><span class="stdsh-stream-cursor" aria-hidden="true"></span></div>';
        scrollEl.appendChild(node);
        streamingEl = node;
        streamingTextEl = node.querySelector('.stdsh-stream-text');
        if (emptyHint) emptyHint.style.display = 'none';
        scrollToBottom(false);
        return node;
    }

    function finishStreaming() {
        if (streamingEl) {
            streamingEl.remove();
            streamingEl = null;
            streamingTextEl = null;
        }
        streamingAccum = '';
    }

    function onStreamEvent(payload = {}) {
        // 只渲染当前会话的流
        if (currentSessionId && payload.agent?.session?.id && payload.agent.session.id !== currentSessionId) return;
        if (payload.phase === STREAM_PHASE.START) {
            streamingAccum = '';
            return;
        }
        if (payload.phase === STREAM_PHASE.CHUNK) {
            streamingAccum = typeof payload.text === 'string' && payload.text
                ? payload.text
                : streamingAccum + (payload.delta || '');
            if (!streamingAccum) return;
            ensureStreamingEl();
            if (streamingTextEl) streamingTextEl.textContent = streamingAccum;
            scrollToBottom(false);
            return;
        }
        if (payload.phase === STREAM_PHASE.END) {
            // 持久 assistant/message 事件会紧随其后渲染正式气泡；这里先移除临时气泡避免重复
            finishStreaming();
        }
    }

    /**
     * 按 callId 幂等 upsert 工具卡：ASSISTANT_MESSAGE.toolCalls 与随后的 TOOL_CALL
     * 事件描述的是同一次调用，只允许一张卡；已存在时补全参数/名称，不重复插入。
     */
    function upsertToolCard(card) {
        if (!scrollEl || !card.callId) return;
        const existing = toolCardEls.get(card.callId);
        if (existing) {
            // 补全可能缺失的参数/名称（TOOL_CALL 通常带完整 arguments）
            if (card.arguments && Object.keys(card.arguments).length) {
                const argsEl = existing.querySelector('.stdsh-tool-args');
                if (argsEl) argsEl.textContent = summarizeToolArgs(card.arguments);
            }
            if (card.name) {
                const nameEl = existing.querySelector('.stdsh-tool-name');
                if (nameEl && !nameEl.textContent) nameEl.textContent = card.name;
            }
            if (card.status && card.status !== 'running') updateToolCard(card.callId, { status: card.status, result: card.result });
            return;
        }
        const node = renderToolCard(card);
        scrollEl.appendChild(node);
    }

    function renderToolCard(card) {
        const node = h('div', `stdsh-tool-card stdsh-tool-${card.status}`);
        node.dataset.callId = card.callId;
        const statusText = card.status === 'running' ? '执行中…' : card.status === 'done' ? '完成' : '失败';
        node.innerHTML = `
            <button type="button" class="stdsh-tool-head" aria-expanded="false">
                <span class="stdsh-tool-icon">${card.status === 'running' ? '⏳' : card.status === 'done' ? '✓' : '✗'}</span>
                <span class="stdsh-tool-name">${escapeHtml(card.name)}</span>
                <span class="stdsh-tool-status">${statusText}</span>
                <span class="stdsh-tool-chevron">▸</span>
            </button>
            <div class="stdsh-tool-body" hidden>
                <div class="stdsh-tool-args">${escapeHtml(summarizeToolArgs(card.arguments))}</div>
                <pre class="stdsh-tool-result"></pre>
            </div>`;
        const head = node.querySelector('.stdsh-tool-head');
        const body = node.querySelector('.stdsh-tool-body');
        head.addEventListener('click', () => {
            const open = body.hasAttribute('hidden');
            if (open) body.removeAttribute('hidden'); else body.setAttribute('hidden', '');
            head.setAttribute('aria-expanded', String(open));
        });
        const resultEl = node.querySelector('.stdsh-tool-result');
        if (card.result != null) resultEl.textContent = typeof card.result === 'string' ? card.result : JSON.stringify(card.result, null, 2);
        toolCardEls.set(card.callId, node);
        return node;
    }

    function updateToolCard(callId, patch) {
        const node = toolCardEls.get(callId);
        if (!node) return;
        if (patch.status) {
            node.classList.remove('stdsh-tool-running', 'stdsh-tool-done', 'stdsh-tool-error');
            node.classList.add(`stdsh-tool-${patch.status}`);
            const statusEl = node.querySelector('.stdsh-tool-status');
            if (statusEl) statusEl.textContent = patch.status === 'running' ? '执行中…' : patch.status === 'done' ? '完成' : '失败';
            const icon = node.querySelector('.stdsh-tool-icon');
            if (icon) icon.textContent = patch.status === 'running' ? '⏳' : patch.status === 'done' ? '✓' : '✗';
        }
        if (patch.result != null) {
            const resultEl = node.querySelector('.stdsh-tool-result');
            if (resultEl) resultEl.textContent = typeof patch.result === 'string' ? patch.result : JSON.stringify(patch.result, null, 2);
        }
    }

    function renderApprovalCard(req) {
        if (!scrollEl) return;
        if (approvalCardEls.has(req.requestId)) return;
        const risk = riskLabel(req.risk);
        const node = h('div', 'stdsh-approval');
        node.dataset.requestId = req.requestId;
        node.innerHTML = `
            <div class="stdsh-approval-head">
                <span class="stdsh-approval-title">⚠ 工具执行审批</span>
                <span class="stdsh-approval-risk ${risk.cls}">${risk.text}</span>
            </div>
            <div class="stdsh-approval-tool">${escapeHtml(req.name)}</div>
            <pre class="stdsh-approval-args">${escapeHtml(summarizeToolArgs(req.arguments))}</pre>
            <div class="stdsh-approval-actions">
                <button type="button" class="stdsh-btn primary" data-decision="allowed-once">允许一次</button>
                <button type="button" class="stdsh-btn" data-decision="allowed-always">始终允许</button>
                <button type="button" class="stdsh-btn stdsh-btn-danger" data-decision="rejected">拒绝</button>
            </div>`;
        node.querySelectorAll('button[data-decision]').forEach(btn => {
            btn.addEventListener('click', () => {
                const decision = btn.dataset.decision;
                // 先打本地标记：resolve 会同步广播 APPROVAL_RESOLVED，
                // 事件处理器据此保留卡片（显示决策结果），而不是立即移除。
                node.dataset.localResolved = '1';
                ctx.approval?.resolve(req.requestId, decision);
                node.classList.add('stdsh-approval-resolved');
                node.querySelectorAll('button').forEach(b => { b.disabled = true; });
                const label = decision === 'rejected' ? '已拒绝' : decision === 'allowed-always' ? '已始终允许' : '已允许一次';
                const actions = node.querySelector('.stdsh-approval-actions');
                if (actions) actions.innerHTML = `<span class="stdsh-approval-done">${label}</span>`;
            });
        });
        approvalCardEls.set(req.requestId, node);
        scrollEl.appendChild(node);
        scrollToBottom();
    }

    function removeApprovalCard(requestId) {
        const node = approvalCardEls.get(requestId);
        if (node) { node.remove(); approvalCardEls.delete(requestId); }
    }

    /* ------------------------------ Todo 任务面板 ------------------------------ */

    function renderTodoPanel(session) {
        if (!todoPanelEl || !todoListEl) return;
        const snapshot = session ? reduceTodos(session.events) : null;
        if (!snapshot || snapshot.todos.length === 0) {
            // 与命令浮层一致：CSS 有 .stdsh-todo-panel[hidden]{display:none}，必须显式切 hidden
            todoPanelEl.hidden = true;
            todoPanelEl.style.display = 'none';
            todoListEl.innerHTML = '';
            return;
        }
        todoPanelEl.hidden = false;
        todoPanelEl.style.display = '';
        const { todos, counts } = snapshot;
        const pct = todos.length ? Math.round((counts.completed / todos.length) * 100) : 0;
        if (todoProgressEl) {
            todoProgressEl.textContent = `${counts.completed}/${todos.length} 完成 · ${pct}%`;
        }
        if (todoBarFillEl) todoBarFillEl.style.width = `${pct}%`;
        todoListEl.innerHTML = '';
        todos.forEach((todo, index) => {
            const row = h('div', `stdsh-todo-item stdsh-todo-${todo.status}`);
            const check = h('button', 'stdsh-todo-check', todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? '◐' : '');
            check.type = 'button';
            check.setAttribute('aria-label', `切换任务状态：${todo.content}`);
            check.addEventListener('click', () => {
                const cur = ctx.sessions?.get?.(currentSessionId);
                if (!cur || !ctx.todo) return;
                const next = todo.status === 'completed' ? 'pending' : 'completed';
                try {
                    ctx.todo.setStatus(cur, index, next);
                    renderTodoPanel(cur);
                } catch (err) {
                    appendMessage({ kind: 'system', tone: 'error', content: String(err?.message || err) });
                }
            });
            const text = h('span', 'stdsh-todo-text', escapeHtml(todo.content));
            const badge = h('span', `stdsh-todo-badge stdsh-todo-badge-${todo.status}`,
                todo.status === 'completed' ? '已完成' : todo.status === 'in_progress' ? '进行中' : '待办');
            row.appendChild(check);
            row.appendChild(text);
            row.appendChild(badge);
            todoListEl.appendChild(row);
        });
    }

    /* ------------------------------ 斜杠命令补全 ------------------------------ */

    function hideCommandPopup() {
        if (cmdPopupEl) { cmdPopupEl.hidden = true; cmdPopupEl.style.display = 'none'; }
        cmdItems = [];
        cmdActiveIndex = 0;
    }

    function showCommandPopup(query) {
        if (!cmdPopupEl || !commandRegistry) return;
        const catalog = commandRegistry.list();
        const matches = matchCommands(query, catalog);
        cmdItems = matches;
        cmdActiveIndex = 0;
        if (matches.length === 0) { hideCommandPopup(); return; }
        // 必须移除 hidden 属性：模板自带 hidden，仅清内联 display 无法覆盖 UA 的 [hidden]{display:none}
        cmdPopupEl.hidden = false;
        cmdPopupEl.style.display = '';
        cmdPopupEl.innerHTML = '';
        matches.forEach((cmd, i) => {
            const item = h('button', `stdsh-cmd-item${i === 0 ? ' active' : ''}`);
            item.type = 'button';
            item.dataset.index = String(i);
            const alias = cmd.aliases && cmd.aliases.length ? `<span class="stdsh-cmd-alias">${cmd.aliases.map(escapeHtml).join(' / ')}</span>` : '';
            item.innerHTML = `<span class="stdsh-cmd-name">/${escapeHtml(cmd.name)}</span>${alias}<span class="stdsh-cmd-desc">${escapeHtml(cmd.description || '')}</span>`;
            item.addEventListener('mousedown', (e) => {
                e.preventDefault(); // 防止 textarea 失焦
                applyCommandSelection(cmd);
            });
            cmdPopupEl.appendChild(item);
        });
    }

    function moveCommandSelection(delta) {
        if (!cmdItems.length) return;
        cmdActiveIndex = (cmdActiveIndex + delta + cmdItems.length) % cmdItems.length;
        cmdPopupEl?.querySelectorAll('.stdsh-cmd-item').forEach((el, i) => {
            el.classList.toggle('active', i === cmdActiveIndex);
            if (i === cmdActiveIndex) el.scrollIntoView({ block: 'nearest' });
        });
    }

    function applyCommandSelection(cmd) {
        if (!inputEl || !cmd) return;
        inputEl.value = `/${cmd.name} `;
        hideCommandPopup();
        inputEl.focus();
        // 光标移到末尾
        const len = inputEl.value.length;
        inputEl.setSelectionRange(len, len);
    }

    function renderHistory(session) {
        if (!scrollEl || !session) return;
        scrollEl.innerHTML = '';
        toolCardEls.clear();
        approvalCardEls.clear();
        // 切换/重渲染会话：瞬态打字机气泡随旧 DOM 一起丢弃，重置引用
        streamingEl = null;
        streamingTextEl = null;
        streamingAccum = '';
        const items = reduceSessionEvents(session.events);
        if (items.length === 0) {
            scrollEl.appendChild(ensureEmptyHint());
        } else {
            for (const item of items) appendMessage(item);
        }
        renderTodoPanel(session);
    }

    /* ------------------------------ 会话栏 ------------------------------ */

    function refreshSessionList(selectId) {
        if (!sessionSelect || !ctx.persistence) return;
        const stored = ctx.persistence.listStored();
        const current = currentSessionId;
        sessionSelect.innerHTML = '';
        if (stored.length === 0) {
            const opt = h('option', '', '（暂无历史会话）');
            opt.value = '';
            sessionSelect.appendChild(opt);
        } else {
            for (const s of stored) {
                const opt = h('option', '', `${s.title || '新会话'} · ${new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false })}`);
                opt.value = s.id;
                if (s.id === (selectId || current)) opt.selected = true;
                sessionSelect.appendChild(opt);
            }
        }
        if (sessionTitleEl) {
            const cur = stored.find(s => s.id === current);
            sessionTitleEl.textContent = cur ? cur.title : '新会话';
        }
        if (deleteSessionBtn) deleteSessionBtn.disabled = !current;
        // 会话列表/当前会话变化后通知外层刷新顶部统计（异步 loadSession 回填内存 store 后也会走到这里）
        try { onStatsChange?.(); } catch { /* 统计回调失败不影响对话 */ }
    }

    async function switchSession(sessionId) {
        if (!sessionId || sessionId === currentSessionId) return;
        await abortCurrentAgent();
        let session = ctx.sessions?.get(sessionId);
        if (!session && ctx.persistence) session = ctx.persistence.loadSession(sessionId);
        if (!session) return;
        currentSessionId = sessionId;
        renderHistory(session);
        refreshSessionList(sessionId);
        setBusy(false);
    }

    function newSession() {
        abortCurrentAgent();
        const session = ctx.sessions?.create();
        currentSessionId = session.id;
        if (scrollEl) {
            scrollEl.innerHTML = '';
            scrollEl.appendChild(ensureEmptyHint());
        }
        toolCardEls.clear();
        approvalCardEls.clear();
        refreshSessionList(currentSessionId);
        inputEl?.focus();
    }

    async function deleteCurrentSession() {
        if (!currentSessionId) return;
        const ok = window.confirm?.('确定删除当前会话及其本地记录吗？此操作不可恢复。');
        if (!ok) return;
        await abortCurrentAgent();
        if (ctx.persistence) ctx.persistence.deleteSession(currentSessionId);
        currentSessionId = null;
        newSession();
        refreshSessionList();
    }

    /** 清空当前会话事件（保留会话 id 与持久化索引），供 /clear 命令调用。 */
    function clearCurrentSession() {
        const session = ctx.sessions?.get?.(currentSessionId);
        if (!session) return;
        abortCurrentAgent();
        session.events = [];
        session.seq = 0;
        if (scrollEl) {
            scrollEl.innerHTML = '';
            scrollEl.appendChild(ensureEmptyHint());
        }
        toolCardEls.clear();
        approvalCardEls.clear();
        renderTodoPanel(session);
        try { ctx.persistence?.saveSession?.(session); } catch { /* 持久化可选 */ }
    }

    /* ------------------------------ 发送与运行 ------------------------------ */

    function setBusy(value) {
        busy = value;
        // 空闲：显示圆形发送键；运行中：隐藏发送、显示圆形停止键（对齐 dsh composer 尾区）
        if (sendBtn) {
            sendBtn.disabled = value;
            sendBtn.hidden = value;
        }
        if (abortBtn) {
            abortBtn.disabled = !value;
            abortBtn.hidden = !value;
        }
        if (inputEl) inputEl.disabled = false;
        onBusyChange?.(value);
    }

    async function abortCurrentAgent() {
        if (currentAgent) {
            try { currentAgent.abort(); } catch { /* ignore */ }
            currentAgent = null;
        }
        finishStreaming();
        setBusy(false);
    }

    async function ensureAgent(sessionId) {
        if (currentAgent && currentAgent.session?.id === sessionId) return currentAgent;
        const settings = getSettings();
        const provider = settings.useRealGenerate ? 'st' : 'demo';
        if (settings.useRealGenerate) {
            ctx.llm.registerAdapter('st', createStLlmAdapter({ maxTokens: Number(settings.maxTokens) || 4096 }));
        } else {
            // 真机 demo 流式分片带 14ms 间隔，形成可见打字机；单测/内核默认 0 延迟
            ctx.llm.registerAdapter('demo', createDemoLlmAdapter({ streamDelay: 14 }));
        }
        const agent = await ctx.agents.create({
            sessionId,
            agentOptions: {
                provider,
                maxTokens: Number(settings.maxTokens) || 4096,
                maxSteps: Number(settings.maxSteps) || 8,
            },
        });
        currentAgent = agent;
        return agent;
    }

    async function send() {
        const text = (inputEl?.value || '').trim();
        if (!text || busy) return;

        // 斜杠命令：在发送给 LLM 前拦截，由命令注册表执行（不进入 agent turn）
        if (text.startsWith('/') && commandRegistry) {
            const parsed = parseCommand(text);
            if (parsed) {
                const result = commandRegistry.execute(text);
                inputEl.value = '';
                hideCommandPopup();
                if (result.unknown) {
                    appendMessage({ kind: 'system', tone: 'warn', content: `未知命令 /${result.name}，输入 /help 查看可用命令。` });
                }
                return;
            }
        }

        if (!currentSessionId) {
            const s = ctx.sessions?.create();
            currentSessionId = s.id;
        }
        inputEl.value = '';
        hideCommandPopup();
        setBusy(true);
        try {
            const agent = await ensureAgent(currentSessionId);
            const result = await agent.run(text);
            if (result?.aborted) {
                // 中止提示由 TURN_END 事件渲染
            } else if (!result?.ok) {
                appendMessage({ kind: 'system', tone: 'error', content: result?.error || '运行失败' });
            }
        } catch (err) {
            appendMessage({ kind: 'system', tone: 'error', content: String(err?.message || err) });
        } finally {
            currentAgent = null;
            setBusy(false);
            refreshSessionList(currentSessionId);
        }
    }

    /* ------------------------------ 事件订阅 ------------------------------ */

    function bindEvents() {
        const onSessionEvent = (session, event) => {
            // 只渲染当前会话；其他会话（如自检）不进对话流
            if (currentSessionId && session?.id !== currentSessionId) return;
            const d = event.data || {};
            switch (event.type) {
                case SESSION_EVENTS.USER_MESSAGE:
                    appendMessage({ kind: 'user', id: `u_${event.seq}`, content: String(d.content ?? '') });
                    break;
                case SESSION_EVENTS.ASSISTANT_MESSAGE: {
                    // 持久消息到达：移除打字机临时气泡，由正式气泡接管（内容一致，无跳变）
                    finishStreaming();
                    if (d.content && String(d.content).trim()) {
                        appendMessage({ kind: 'assistant', id: `a_${event.seq}`, content: String(d.content) });
                    }
                    for (const call of Array.isArray(d.toolCalls) ? d.toolCalls : []) {
                        upsertToolCard({ callId: call.callId, name: call.name, arguments: call.arguments || {}, status: 'running', result: null, isError: false });
                    }
                    break;
                }
                case SESSION_EVENTS.TOOL_CALL:
                    upsertToolCard({ callId: d.callId, name: d.name, arguments: d.arguments || {}, status: 'running', result: null, isError: false });
                    break;
                case SESSION_EVENTS.TOOL_RESULT:
                    updateToolCard(d.callId, { status: d.isError ? 'error' : 'done', result: d.content ?? '' });
                    break;
                case SESSION_EVENTS.TODO_WRITE:
                    renderTodoPanel(session);
                    break;
                case SESSION_EVENTS.TURN_END:
                    finishStreaming();
                    if (d.outcome === 'aborted') appendMessage({ kind: 'system', tone: 'warn', content: '■ 已中止' });
                    else if (d.outcome === 'error') appendMessage({ kind: 'system', tone: 'error', content: `■ turn 异常结束：${d.error || ''}` });
                    refreshSessionList(currentSessionId);
                    break;
                default:
                    break;
            }
        };
        const onApprovalRequest = (req) => renderApprovalCard(req);
        const onApprovalResolved = ({ requestId }) => {
            const node = approvalCardEls.get(requestId);
            // 用户在卡片上点击决策时，点击回调已把卡片更新为「已允许/已拒绝」并保留；
            // 仅外部取消（如 turn 中止 cancelAll）才移除卡片。
            if (node && node.dataset.localResolved === '1') return;
            removeApprovalCard(requestId);
        };

        const onTodoChanged = ({ session } = {}) => {
            if (currentSessionId && session?.id !== currentSessionId) return;
            const cur = ctx.sessions?.get?.(currentSessionId) || session;
            renderTodoPanel(cur);
        };
        ctx.on(SESSION_EVENTS.SESSION_EVENT, onSessionEvent);
        ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, onApprovalRequest);
        ctx.on(APPROVAL_EVENTS.APPROVAL_RESOLVED, onApprovalResolved);
        ctx.on(TODO_EVENTS.TODO_CHANGED, onTodoChanged);
        ctx.on(AGENT_EVENTS.AGENT_STREAM, onStreamEvent);
        unsubscribers.push(() => ctx.off(SESSION_EVENTS.SESSION_EVENT, onSessionEvent));
        unsubscribers.push(() => ctx.off(APPROVAL_EVENTS.APPROVAL_REQUEST, onApprovalRequest));
        unsubscribers.push(() => ctx.off(APPROVAL_EVENTS.APPROVAL_RESOLVED, onApprovalResolved));
        unsubscribers.push(() => ctx.off(TODO_EVENTS.TODO_CHANGED, onTodoChanged));
        unsubscribers.push(() => ctx.off(AGENT_EVENTS.AGENT_STREAM, onStreamEvent));
    }

    /* ------------------------------ 挂载 ------------------------------ */

    function mount(container) {
        root = h('div', 'stdsh-chat');
        root.innerHTML = `
            <div class="stdsh-session-bar">
                <select class="stdsh-session-select" id="stdsh-session-select" aria-label="历史会话"></select>
                <button type="button" class="stdsh-icon-btn" id="stdsh-new-session" title="新建会话">＋</button>
                <button type="button" class="stdsh-icon-btn" id="stdsh-delete-session" title="删除当前会话">🗑</button>
                <span class="stdsh-session-title" id="stdsh-session-title"></span>
            </div>
            <div class="stdsh-chat-scroll" id="stdsh-chat-scroll" aria-live="polite"></div>
            <div class="stdsh-todo-panel" id="stdsh-todo-panel" hidden>
                <div class="stdsh-todo-head">
                    <span class="stdsh-todo-title">📋 任务清单</span>
                    <span class="stdsh-todo-progress" id="stdsh-todo-progress"></span>
                    <button type="button" class="stdsh-todo-clear" id="stdsh-todo-clear" title="清空清单">清空</button>
                </div>
                <div class="stdsh-todo-bar"><span class="stdsh-todo-bar-fill" id="stdsh-todo-bar-fill"></span></div>
                <div class="stdsh-todo-list" id="stdsh-todo-list"></div>
            </div>
            <div class="stdsh-composer">
                <div class="stdsh-cmd-popup" id="stdsh-cmd-popup" hidden></div>
                <div class="stdsh-composer-card">
                    <textarea id="stdsh-chat-input" class="stdsh-chat-input" rows="1"
                        placeholder="发消息…  Enter 发送 / Shift+Enter 换行" aria-label="对话输入"></textarea>
                    <div class="stdsh-composer-row">
                        <div class="stdsh-composer-tools">
                            <button type="button" class="stdsh-composer-tool" id="stdsh-chat-command" title="斜杠命令" aria-label="斜杠命令">/</button>
                            <button type="button" class="stdsh-composer-tool" id="stdsh-chat-tools" title="查看可用工具" aria-label="查看可用工具">
                                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-2.4 2.6-2.6z"/></svg>
                            </button>
                        </div>
                        <div class="stdsh-composer-actions">
                            <button type="button" class="stdsh-btn stdsh-composer-stop" id="stdsh-chat-abort" title="停止生成" aria-label="停止生成" hidden disabled>■</button>
                            <button type="button" class="stdsh-btn primary stdsh-composer-send" id="stdsh-chat-send" title="发送" aria-label="发送">
                                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
                            </button>
                        </div>
                    </div>
                </div>
            </div>`;
        container.appendChild(root);

        scrollEl = root.querySelector('#stdsh-chat-scroll');
        inputEl = root.querySelector('#stdsh-chat-input');
        sendBtn = root.querySelector('#stdsh-chat-send');
        abortBtn = root.querySelector('#stdsh-chat-abort');
        sessionSelect = root.querySelector('#stdsh-session-select');
        newSessionBtn = root.querySelector('#stdsh-new-session');
        deleteSessionBtn = root.querySelector('#stdsh-delete-session');
        sessionTitleEl = root.querySelector('#stdsh-session-title');
        todoPanelEl = root.querySelector('#stdsh-todo-panel');
        todoListEl = root.querySelector('#stdsh-todo-list');
        todoProgressEl = root.querySelector('#stdsh-todo-progress');
        cmdPopupEl = root.querySelector('#stdsh-cmd-popup');
        const todoClearBtn = root.querySelector('#stdsh-todo-clear');
        todoBarFillEl = root.querySelector('#stdsh-todo-bar-fill');
        todoClearBtn?.addEventListener('click', () => {
            const cur = ctx.sessions?.get?.(currentSessionId);
            if (cur && ctx.todo) { ctx.todo.clear(cur); renderTodoPanel(cur); }
        });
        const commandToolBtn = root.querySelector('#stdsh-chat-command');
        const toolsToolBtn = root.querySelector('#stdsh-chat-tools');
        commandToolBtn?.addEventListener('click', () => {
            if (!inputEl) return;
            inputEl.value = '/';
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            inputEl.focus();
            const len = inputEl.value.length;
            inputEl.setSelectionRange(len, len);
        });
        toolsToolBtn?.addEventListener('click', () => {
            if (!busy) commandRegistry?.execute('/tools');
        });

        // 斜杠命令注册表（副作用通过闭包注入）
        commandRegistry = createCommandRegistry({
            ctx,
            chatView: {
                get currentSessionId() { return currentSessionId; },
                newSession,
                abortCurrentAgent,
                clearCurrentSession,
            },
            getSettings,
            saveSettings,
            appendSystem: (text, tone) => appendMessage({ kind: 'system', tone: tone || 'info', content: text }),
            refreshTodo: () => {
                const cur = ctx.sessions?.get?.(currentSessionId);
                if (cur) renderTodoPanel(cur);
            },
        });

        scrollEl.appendChild(ensureEmptyHint());

        sendBtn.addEventListener('click', send);
        abortBtn.addEventListener('click', abortCurrentAgent);
        newSessionBtn.addEventListener('click', newSession);
        deleteSessionBtn.addEventListener('click', deleteCurrentSession);
        sessionSelect.addEventListener('change', () => switchSession(sessionSelect.value));
        inputEl.addEventListener('keydown', (e) => {
            // 命令补全浮层导航优先
            const popupVisible = cmdPopupEl && !cmdPopupEl.hidden && cmdItems.length > 0;
            if (popupVisible && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                e.preventDefault();
                moveCommandSelection(e.key === 'ArrowDown' ? 1 : -1);
                return;
            }
            if (popupVisible && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                e.preventDefault();
                applyCommandSelection(cmdItems[cmdActiveIndex]);
                return;
            }
            if (e.key === 'Escape' && popupVisible) {
                e.preventDefault();
                hideCommandPopup();
                return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                send();
            }
        });
        // 自适应高度（placeholder 换行 / 多行输入都能撑开，避免初始高度不足被裁切）
        const autoGrowInput = () => {
            if (!inputEl) return;
            inputEl.style.height = 'auto';
            inputEl.style.height = `${Math.min(inputEl.scrollHeight, 120)}px`;
        };
        inputEl.addEventListener('input', () => {
            autoGrowInput();
            const value = inputEl.value;
            if (value.startsWith('/') && !/\s/.test(value.slice(1))) {
                showCommandPopup(value);
            } else {
                hideCommandPopup();
            }
        });
        inputEl.addEventListener('blur', () => {
            // 延迟隐藏，给 mousedown 选中留时间（mousedown 已 preventDefault，实际不会失焦，这里兜底）
            setTimeout(() => { if (cmdPopupEl && !cmdPopupEl.matches(':hover')) hideCommandPopup(); }, 150);
        });

        // 移动端窄屏使用更短 placeholder，避免两行被裁；挂载后先自适应一次高度
        try {
            if (window.matchMedia && window.matchMedia('(max-width: 600px)').matches) {
                inputEl.placeholder = '发消息…  Enter 发送';
            }
        } catch { /* matchMedia 不可用时沿用默认文案 */ }
        autoGrowInput();

        bindEvents();
        refreshSessionList();

        // 首次打开：优先恢复最近会话，否则新建空白会话
        const stored = ctx.persistence?.listStored?.() || [];
        if (stored.length > 0) {
            switchSession(stored[0].id);
        } else {
            newSession();
        }
        return root;
    }

    function dispose() {
        unsubscribers.forEach(fn => { try { fn(); } catch { /* ignore */ } });
        unsubscribers = [];
        abortCurrentAgent();
        root?.remove();
        root = null;
    }

    return {
        mount,
        dispose,
        send,
        newSession,
        switchSession,
        clearCurrentSession,
        abortCurrentAgent,
        get currentSessionId() { return currentSessionId; },
        get busy() { return busy; },
    };
}
