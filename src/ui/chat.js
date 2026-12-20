// src/ui/chat.js
// dsh 风格对话工作台（原生 DOM，无 jQuery 依赖）。
// 职责：会话栏（新建/切换/删除）、消息流（用户/助手/工具卡片/审批卡片/系统）、
// 底部输入框与发送/中止、订阅内核 session/event 与 approval/request 实时渲染。
// 所有类名 stdsh- 前缀；移动端由 style.css 的 bottom-sheet 规则适配。

import { SESSION_EVENTS, APPROVAL_EVENTS, USER_QUESTIONS_EVENTS, ACTION_CARDS_EVENTS, TODO_EVENTS, AGENT_EVENTS, STREAM_PHASE } from '../dsh/events.js';
import { getSettings, saveSettings } from '../settings.js';
import { createStLlmAdapter, createSessionTitleGenerator } from '../planner.js';
import { escapeHtml, formatMessageText, reduceSessionEvents, deriveTitle, summarizeToolArgs, riskLabel, reduceTodos } from './chat-model.js';
import { renderMarkdown } from './markdown.js';
import { extractIntentCard, intentCardSummary } from '../dsh/intent-card.js';
import { PERMISSION_MODE_META, normalizePermissionMode } from '../dsh/permission-policy.js';
import { extractUsageFromResponse } from '../dsh/token-meter.js';
import { safeStringify } from '../dsh/safe-json.js';
import { openToolPluginManager } from './tool-plugins.js';
import { openMcpServerManager } from './mcp-servers.js';
import { openWebToolsManager } from './web-tools.js';
import { openTimelineModal } from './timeline.js';
import { openGoalModal } from './goal-card.js';
import { createCommandRegistry, matchCommands, matchCommandParams, commandArgHint, parseCommand } from './commands.js';
import { exportSessionText, safeSessionFileName } from '../dsh/session-export.js';
import { compactSession } from '../dsh/compact.js';
import { createInputHistory } from './input-history.js';
import { createSendQueue } from '../dsh/queue.js';
import { createFeedbackStore, FEEDBACK_CATEGORIES, feedbackCategoryLabel } from '../dsh/feedback.js';
import { createDraftStore } from './draft-store.js';
import { createStBridge } from './st-bridge.js';
import { registerStHostTools } from '../tools/st-host.js';
import { getStHost, readStSnapshot, serializeChatTail, truncateChars } from '../dsh/st-context.js';
import { appendMessageToStChat } from '../dsh/st-chat-write.js';
import { planStChatSync } from '../dsh/st-chat-sync.js';
import {
    loadMentionSources, filterMentionSources, detectMentionToken,
    insertMentionToken, mentionMarkerFor, buildMentionInjection, resolveMentions,
    normalizeSessionSources,
} from './mentions.js';
import { getHeroPreset, renderHeroChipsHtml } from './hero-presets.js';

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
    let newSessionBtn = null;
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
    // requestId -> 澄清提问卡片 DOM
    const questionCardEls = new Map();
    // requestId -> 通用动作卡 DOM（P1-8）
    const actionCardEls = new Map();
    // 斜杠命令注册表（mount 时创建，依赖当前视图句柄）
    let commandRegistry = null;
    // 流式打字机临时气泡（瞬态，END/持久 assistant/message/切换会话时清理）
    let streamingEl = null;
    let streamingTextEl = null;
    // v0.12.0 酒馆深度桥接：事件桥接器 + 状态胶囊/popover + ST 工具注销函数
    let stBridge = null;
    let stBarEl = null, stPillEl = null, stLabelEl = null, stDotEl = null;
    let stPopEl = null, stPopBodyEl = null, stMacroInputEl = null, stMacroOutEl = null;
    let stHostToolsUnregister = null;
    let stPopOpen = false;
    let streamingAccum = '';
    // v0.8.0 多会话管理：抽屉 / 搜索 / 重命名模态
    let sessionDrawerEl = null;
    let sessionListEl = null;
    let sessionSearchEl = null;
    let sessionShowArchivedEl = null;
    let sessionCountEl = null;
    let sessionDrawerBtn = null;
    let renameModalEl = null;
    let renameInputEl = null;
    let renameTargetId = null;
    let drawerQuery = '';
    let drawerShowArchived = false;
    let searchTimer = null;
    // 模型与生成设置弹窗（恒走酒馆真实 st 模型）
    let modelModalEl = null;
    let modelMaxTokensEl = null;
    let modelCurrentNameEl = null;
    let modelUsePresetEl = null;
    let modelTavernHelperEl = null;
    let modelStreamEl = null;
    let modelIntentEl = null;
    let modelAutoTitleEl = null;
    let modelAutoSyncEl = null;
    let modelAutoSyncSkipEl = null;
    let modelAutoSyncStripEl = null;
    let modelAutoSyncSubEl = null;
    let modelAutoSyncWarnEl = null;
    let modelSpillEl = null;
    let modelSpillMaxCharsEl = null;
    let modelSpillReadMaxEl = null;
    let modelSpillDeleteEl = null;
    let modelSpillRedactEl = null;
    let modelSpillSubEl = null;
    let modelRepeatGuardEl = null;
    let modelRepeatThresholdsEl = null;
    let modelPermCurrentEl = null;
    let modelPermSessionOnlyEl = null;
    let modelPermWarnEl = null;
    let modelPermAuditToggleEl = null;
    let modelPermAuditEl = null;
    let modelPermAuditCountEl = null;
    let tokenMeterEl = null;
    let tokenMeterFillEl = null;
    let tokenMeterTextEl = null;
    let tokenMeterDetailEl = null;
    let tokenMeterUsedEl = null;
    let tokenMeterWindowEl = null;
    let tokenMeterRemainingEl = null;
    let tokenMeterSourceEl = null;
    let tokenMeterAdviceEl = null;
    let tokenMeterWindowInputEl = null;
    let tokenMeterToggleEl = null;
    let tokenMeterRefreshTimer = null;
    let compactAutoEl = null;
    let compactRatioEl = null;
    let compactPruneEl = null;
    let compactImageEl = null;
    let compactNowEl = null;
    let planBannerEl = null;
    let planBannerExitEl = null;
    let modelPlanEl = null;
    let modelSubagentEl = null;
    let modelSkillsEl = null;
    let renderHistoryTimer = null;
    let modelComposerBtn = null;

    // v0.10.0 @ 引用弹层
    let mentionPopupEl = null;
    let mentionToolBtn = null;
    let mentionItems = [];
    let mentionActiveIndex = 0;
    let mentionState = null;
    let mentionSources = [];
    let mentionSourcesLoaded = false;
    let mentionReqId = 0;
    // v0.10.0 输入历史（↑/↓）与程序化设值抑制
    let inputHistory = null;
    let suppressHistoryEdit = false;
    let sendLock = false;
    // v0.11.0 发送队列（生成中再发入队，当前 turn 结束自动续跑）
    let sendQueue = null;
    let queueDockEl = null;
    let queueListEl = null;
    let queueCountEl = null;
    let queueDrainScheduled = false;
    // v0.11.0 助手消息反馈（赞/踩 + 分类弹窗 + 持久化）
    let feedbackStore = null;
    let feedbackModalEl = null;
    let feedbackTargetSeq = null;
    let feedbackTargetRating = null;
    let feedbackTargetContent = '';
    let feedbackCategory = '';
    let feedbackDetailEl = null;
    let feedbackCategoryEl = null;
    // v0.11.0 作曲家草稿（按会话持久化）
    let draftStore = null;
    let draftSaveTimer = null;

    /* ------------------------------ 渲染：消息流 ------------------------------ */

    // 消息级操作线性图标（对齐 dsh MessageIconActions：复制/编辑/重生成/删除）
    const MSG_ICONS = {
        copy: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
        edit: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
        regenerate: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>',
        trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
        like: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H7V10l4.34-7.24A1.93 1.93 0 0 1 15 2.88z"/></svg>',
        likeFill: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H7V10l4.34-7.24A1.93 1.93 0 0 1 15 2.88z"/></svg>',
        dislike: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H17v12l-4.34 7.24A1.93 1.93 0 0 1 9 18.12z"/></svg>',
        dislikeFill: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H17v12l-4.34 7.24A1.93 1.93 0 0 1 9 18.12z"/></svg>',
        queue: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
        close: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
        send: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>',
    };

    function msgActionButton(action, label, icon) {
        return `<button type="button" class="stdsh-msg-action" data-msg-action="${action}" title="${label}" aria-label="${label}">${icon}</button>`;
    }

    function scrollToBottom(smooth = true) {
        if (!scrollEl) return;
        scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    }

    function appendMessage(item) {
        if (!scrollEl) return;
        if (emptyHint) { emptyHint.style.display = 'none'; }

        if (item.kind === 'user') {
            const node = h('div', 'stdsh-msg stdsh-msg-user');
            node.dataset.msgKind = 'user';
            if (item.seq != null) node.dataset.seq = String(item.seq);
            node.dataset.content = String(item.content ?? '');
            node.innerHTML = `<div class="stdsh-bubble">${formatMessageText(item.content)}</div>
                <div class="stdsh-msg-actions stdsh-msg-actions-user">
                    ${msgActionButton('copy', '复制', MSG_ICONS.copy)}
                    ${msgActionButton('edit', '编辑并重新发送', MSG_ICONS.edit)}
                    ${msgActionButton('delete', '删除这条消息', MSG_ICONS.trash)}
                </div>`;
            scrollEl.appendChild(node);
        } else if (item.kind === 'assistant') {
            scrollEl.appendChild(buildAssistantNode(item.content, item.seq));
        } else if (item.kind === 'system') {
            const node = h('div', `stdsh-msg stdsh-msg-system stdsh-tone-${item.tone || 'info'}`);
            node.textContent = item.content;
            scrollEl.appendChild(node);
        } else if (item.kind === 'tool') {
            upsertToolCard(item);
        } else if (item.kind === 'compaction') {
            scrollEl.appendChild(buildCompactionNode(item));
        }
        scrollToBottom();
    }

    /** /compact 压缩摘要卡片（对齐官方 CompactionItem：标题 + 压缩条数 + 可展开摘要）。 */
    function buildCompactionNode(item) {
        const node = h('div', 'stdsh-msg stdsh-msg-compaction');
        node.dataset.msgKind = 'compaction';
        if (item.seq != null) node.dataset.seq = String(item.seq);
        const head = h('button', 'stdsh-compaction-head');
        head.type = 'button';
        head.setAttribute('aria-expanded', 'false');
        head.innerHTML =
            `<span class="stdsh-compaction-icon" aria-hidden="true">🗜️</span>` +
            `<span class="stdsh-compaction-title">历史已压缩</span>` +
            `<span class="stdsh-compaction-meta">${Number(item.compressedCount) || 0} 条事件 · ${escapeHtml(item.model || 'heuristic')}</span>` +
            `<span class="stdsh-compaction-chevron" aria-hidden="true">▸</span>`;
        const body = h('div', 'stdsh-compaction-body');
        body.hidden = true;
        body.textContent = item.summary || '';
        head.addEventListener('click', () => {
            const open = !body.hidden;
            body.hidden = open;
            head.setAttribute('aria-expanded', String(!open));
            head.classList.toggle('is-open', !open);
        });
        node.append(head, body);
        return node;
    }

    /** v0.39.2 意图先行思考卡：折叠展示【意图分析】【执行计划】，交互对齐压缩摘要卡。 */
    function buildIntentCardNode(card) {
        const wrap = h('div', 'stdsh-intent-card');
        const head = h('button', 'stdsh-intent-head');
        head.type = 'button';
        head.setAttribute('aria-expanded', 'false');
        const summary = intentCardSummary(card);
        head.innerHTML =
            '<span class="stdsh-intent-icon" aria-hidden="true">🧠</span>' +
            '<span class="stdsh-intent-title">意图与执行计划</span>' +
            (summary ? `<span class="stdsh-intent-summary">${escapeHtml(summary)}</span>` : '') +
            '<span class="stdsh-intent-chevron" aria-hidden="true">▸</span>';
        const body = h('div', 'stdsh-intent-body');
        body.hidden = true;
        if (card.intent) {
            const sec = h('div', 'stdsh-intent-section');
            sec.innerHTML =
                '<div class="stdsh-intent-label">意图分析</div>' +
                `<div class="stdsh-intent-md">${renderMarkdown(card.intent)}</div>`;
            body.appendChild(sec);
        }
        if (card.plan) {
            const sec = h('div', 'stdsh-intent-section');
            sec.innerHTML =
                '<div class="stdsh-intent-label">执行计划</div>' +
                `<div class="stdsh-intent-md">${renderMarkdown(card.plan)}</div>`;
            body.appendChild(sec);
        }
        head.addEventListener('click', () => {
            const open = !body.hidden;
            body.hidden = open;
            head.setAttribute('aria-expanded', String(!open));
            head.classList.toggle('is-open', !open);
        });
        wrap.append(head, body);
        return wrap;
    }

    /** 助手正式气泡：安全 Markdown 渲染 + 复制/重新生成/删除操作行（对齐 dsh 助手消息操作）。 */
    function buildAssistantNode(content, seq) {
        const node = h('div', 'stdsh-msg stdsh-msg-assistant');
        node.dataset.msgKind = 'assistant';
        if (seq != null) node.dataset.seq = String(seq);
        node.dataset.content = String(content ?? '');
        const bubble = h('div', 'stdsh-bubble stdsh-md-bubble');
        const intentCard = extractIntentCard(content);
        if (intentCard.found) {
            // v0.39.2 意图先行：【意图分析/执行计划】折叠为思考卡，其余正文正常渲染。
            bubble.appendChild(buildIntentCardNode(intentCard));
            if (intentCard.rest && intentCard.rest.trim()) {
                const rest = h('div', 'stdsh-intent-rest');
                rest.innerHTML = renderMarkdown(intentCard.rest);
                bubble.appendChild(rest);
            }
        } else {
            bubble.innerHTML = renderMarkdown(content);
        }
        node.appendChild(bubble);
        const actions = h('div', 'stdsh-msg-actions');
        const copyBtn = h('button', 'stdsh-msg-action', MSG_ICONS.copy);
        copyBtn.type = 'button';
        copyBtn.dataset.msgAction = 'copy';
        copyBtn.title = '复制回复内容';
        copyBtn.setAttribute('aria-label', '复制回复内容');
        copyBtn.addEventListener('click', () => copyText(content, copyBtn));
        actions.appendChild(copyBtn);
        if (seq != null) {
            // v0.11.0 赞/踩反馈（对齐 dsh MessageFeedbackActions：填充态 + aria-pressed + 可取消）
            const existing = feedbackStore?.get?.(currentSessionId, Number(seq));
            const likeBtn = h('button', 'stdsh-msg-action stdsh-feedback-btn', MSG_ICONS.like);
            likeBtn.type = 'button';
            likeBtn.dataset.msgAction = 'feedback';
            likeBtn.dataset.rating = 'positive';
            likeBtn.title = existing?.rating === 'positive' ? '取消「好的回答」标记' : '好的回答';
            likeBtn.setAttribute('aria-label', '好的回答');
            likeBtn.setAttribute('aria-pressed', String(existing?.rating === 'positive'));
            if (existing?.rating === 'positive') { likeBtn.classList.add('is-active'); likeBtn.innerHTML = MSG_ICONS.likeFill; }
            const dislikeBtn = h('button', 'stdsh-msg-action stdsh-feedback-btn', MSG_ICONS.dislike);
            dislikeBtn.type = 'button';
            dislikeBtn.dataset.msgAction = 'feedback';
            dislikeBtn.dataset.rating = 'negative';
            dislikeBtn.title = existing?.rating === 'negative' ? '取消「有问题的回答」标记' : '有问题的回答';
            dislikeBtn.setAttribute('aria-label', '有问题的回答');
            dislikeBtn.setAttribute('aria-pressed', String(existing?.rating === 'negative'));
            if (existing?.rating === 'negative') { dislikeBtn.classList.add('is-active'); dislikeBtn.innerHTML = MSG_ICONS.dislikeFill; }
            actions.appendChild(likeBtn);
            actions.appendChild(dislikeBtn);

            const regenBtn = h('button', 'stdsh-msg-action', MSG_ICONS.regenerate);
            regenBtn.type = 'button';
            regenBtn.dataset.msgAction = 'regenerate';
            regenBtn.title = '重新生成';
            regenBtn.setAttribute('aria-label', '重新生成');
            actions.appendChild(regenBtn);
            const delBtn = h('button', 'stdsh-msg-action', MSG_ICONS.trash);
            delBtn.type = 'button';
            delBtn.dataset.msgAction = 'delete';
            delBtn.title = '删除这条消息';
            delBtn.setAttribute('aria-label', '删除这条消息');
            actions.appendChild(delBtn);
        }
        node.appendChild(actions);
        return node;
    }

    async function copyText(text, btn) {
        const feedback = () => {
            if (!btn) return;
            // 图标按钮内含 SVG，必须保存/恢复 innerHTML（textContent 会清空图标）
            if (btn.dataset.copiedHtml == null) btn.dataset.copiedHtml = btn.innerHTML;
            btn.classList.add('is-copied');
            btn.innerHTML = '<span class="stdsh-msg-copied-label">已复制</span>';
            setTimeout(() => {
                btn.innerHTML = btn.dataset.copiedHtml || '';
                btn.classList.remove('is-copied');
            }, 1200);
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

    /** Hero 空状态：品牌标识 + 标题 + 酒馆实战快捷指令（点击填入 composer，不自动发送）。 */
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
            <div class="stdsh-hero-sub">酒馆内的 DeepSeek Harness 内核 · 角色卡 · 世界书 · 会话导入 · 流式工具调用</div>
            <div class="stdsh-hero-chips">${renderHeroChipsHtml()}</div>
            <div class="stdsh-hero-tools" id="stdsh-hero-tools" role="group" aria-label="常用功能">
                <button type="button" class="stdsh-hero-tool" data-hero-tool="plugins"><span class="stdsh-hero-tool-icon" aria-hidden="true">🧩</span><span>工具插件</span></button>
                <button type="button" class="stdsh-hero-tool" data-hero-tool="mcp"><span class="stdsh-hero-tool-icon" aria-hidden="true">🔌</span><span>MCP</span></button>
                <button type="button" class="stdsh-hero-tool" data-hero-tool="web"><span class="stdsh-hero-tool-icon" aria-hidden="true">🌐</span><span>联网</span></button>
                <button type="button" class="stdsh-hero-tool" data-hero-tool="timeline"><span class="stdsh-hero-tool-icon" aria-hidden="true">🕒</span><span>轨迹</span></button>
                <button type="button" class="stdsh-hero-tool" data-hero-tool="goal"><span class="stdsh-hero-tool-icon" aria-hidden="true">🎯</span><span>目标</span></button>
                <button type="button" class="stdsh-hero-tool" data-hero-tool="sessions"><span class="stdsh-hero-tool-icon" aria-hidden="true">📋</span><span>会话</span></button>
            </div>`;
        hero.querySelectorAll('.stdsh-hero-chip').forEach((btn) => {
            btn.addEventListener('click', () => {
                const preset = getHeroPreset(btn.dataset.heroId);
                if (preset) fillPreset(preset.prompt);
            });
        });
        // v0.57.0 主界面功能入口前置：首屏直达工具插件 / MCP / 联网 / 轨迹 / 目标 / 会话，
        // 复用模型弹窗底部同一批 open* 管理器，避免功能藏在深层弹窗里（移动端尤其明显）。
        hero.querySelectorAll('.stdsh-hero-tool').forEach((btn) => {
            btn.addEventListener('click', () => {
                const kind = btn.dataset.heroTool;
                try {
                    if (kind === 'plugins') openToolPluginManager(ctx, { getSettings, saveSettings });
                    else if (kind === 'mcp') openMcpServerManager(ctx, { getSettings, saveSettings });
                    else if (kind === 'web') openWebToolsManager(ctx, { getSettings, saveSettings });
                    else if (kind === 'timeline') openTimelineModal(ctx, { getSettings, saveSettings, getCurrentSessionId: () => currentSessionId });
                    else if (kind === 'goal') openGoalModal(ctx, { getSettings, saveSettings, getCurrentSessionId: () => currentSessionId });
                    else if (kind === 'sessions') openSessionDrawer();
                } catch (err) {
                    console.error('[st-dsh] Hero 功能入口打开失败：', err);
                }
            });
        });
        emptyHint = hero;
        return hero;
    }

    /** 把 Hero 快捷指令填入 composer 并聚焦（不自动发送），光标置尾并触发自适应/草稿。 */
    function fillPreset(text) {
        if (!inputEl || !text) return;
        inputEl.value = text;
        inputEl.focus();
        const len = inputEl.value.length;
        try { inputEl.setSelectionRange(len, len); } catch { /* 个别环境不支持选区 */ }
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        const card = inputEl.closest('.stdsh-composer-card');
        const flashTarget = card || inputEl;
        flashTarget.classList.remove('stdsh-composer-flash');
        void flashTarget.offsetWidth; // 强制重排以重启动画
        flashTarget.classList.add('stdsh-composer-flash');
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
        if (card.result != null) resultEl.textContent = typeof card.result === 'string' ? card.result : safeStringify(card.result, 2);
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
            if (resultEl) resultEl.textContent = typeof patch.result === 'string' ? patch.result : safeStringify(patch.result, 2);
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

    /* ------------------------------ 澄清提问卡片（ask_user_question） ------------------------------ */

    const QUESTION_INTENT_META = {
        general: { title: '向你确认', badge: '澄清', cls: 'stdsh-q-badge-general' },
        'plan-review': { title: '计划审批', badge: '待批准', cls: 'stdsh-q-badge-plan' },
        approval: { title: '需要确认', badge: '确认', cls: 'stdsh-q-badge-approval' },
    };

    function markQuestionDone(node, label) {
        node.classList.add('stdsh-question-resolved');
        node.querySelectorAll('button,input').forEach((el) => { el.disabled = true; });
        const actions = node.querySelector('.stdsh-q-actions');
        if (actions) actions.innerHTML = `<span class="stdsh-q-done">${escapeHtml(label)}</span>`;
    }

    function renderQuestionCard(req) {
        if (!scrollEl) return;
        if (questionCardEls.has(req.requestId)) return;
        const meta = QUESTION_INTENT_META[req.intent] || QUESTION_INTENT_META.general;
        const node = h('div', 'stdsh-question');
        node.dataset.requestId = req.requestId;
        node.innerHTML = `
            <div class="stdsh-q-head">
                <span class="stdsh-q-title">💬 ${escapeHtml(meta.title)}</span>
                <span class="stdsh-q-badge ${meta.cls}">${escapeHtml(meta.badge)}</span>
            </div>
            <div class="stdsh-q-body"></div>
            <div class="stdsh-q-actions">
                <button type="button" class="stdsh-btn primary" data-q-action="submit">提交答案</button>
                <button type="button" class="stdsh-btn" data-q-action="skip">跳过</button>
                <button type="button" class="stdsh-btn stdsh-btn-danger" data-q-action="cancel">取消</button>
            </div>`;

        const body = node.querySelector('.stdsh-q-body');
        // qid -> Set<label>，记录多选/单选选中态
        const selected = new Map();
        for (const q of req.questions || []) {
            const item = h('div', 'stdsh-q-item');
            item.dataset.qid = q.id;
            let html = '';
            if (q.header) html += `<div class="stdsh-q-header">${escapeHtml(q.header)}</div>`;
            html += `<div class="stdsh-q-text">${escapeHtml(q.question)}</div>`;
            if (q.detail) html += `<div class="stdsh-q-detail">${escapeHtml(q.detail)}</div>`;
            if (Array.isArray(q.options) && q.options.length) {
                html += `<div class="stdsh-q-options" data-multi="${q.multiSelect ? '1' : '0'}">`;
                for (const opt of q.options) {
                    html += `
                        <button type="button" class="stdsh-q-option" data-label="${escapeHtml(opt.label)}" aria-pressed="false">
                            <span class="stdsh-q-mark">${q.multiSelect ? '☐' : '○'}</span>
                            <span class="stdsh-q-option-label">${escapeHtml(opt.label)}</span>
                            ${opt.description ? `<span class="stdsh-q-option-desc">${escapeHtml(opt.description)}</span>` : ''}
                        </button>`;
                }
                html += `</div>`;
            }
            html += `<input class="stdsh-q-custom" type="text" maxlength="4000" placeholder="其他自由输入（可选）" />`;
            item.innerHTML = html;
            body.appendChild(item);
            selected.set(q.id, new Set());
        }
        node._selected = selected;

        // 选项点击：多选 toggle，单选互斥
        node.querySelectorAll('.stdsh-q-option').forEach((btn) => {
            btn.addEventListener('click', () => {
                const item = btn.closest('.stdsh-q-item');
                const qid = item.dataset.qid;
                const multi = item.querySelector('.stdsh-q-options')?.dataset.multi === '1';
                const set = selected.get(qid);
                const label = btn.dataset.label;
                if (!set) return;
                if (multi) {
                    if (set.has(label)) {
                        set.delete(label);
                        btn.classList.remove('selected');
                        btn.setAttribute('aria-pressed', 'false');
                    } else {
                        set.add(label);
                        btn.classList.add('selected');
                        btn.setAttribute('aria-pressed', 'true');
                    }
                } else {
                    set.clear();
                    item.querySelectorAll('.stdsh-q-option').forEach((b) => {
                        b.classList.remove('selected');
                        b.setAttribute('aria-pressed', 'false');
                    });
                    set.add(label);
                    btn.classList.add('selected');
                    btn.setAttribute('aria-pressed', 'true');
                }
            });
        });

        // 提交 / 跳过 / 取消
        node.querySelectorAll('button[data-q-action]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.qAction;
                node.dataset.localResolved = '1';
                if (action === 'submit') {
                    const answers = {};
                    // DOM 顺序与 questions 顺序一致；按 item 取 qid 与自由输入，避免 qid 特殊字符的选择器转义。
                    node.querySelectorAll('.stdsh-q-item').forEach((item) => {
                        const qid = item.dataset.qid;
                        const set = selected.get(qid) || new Set();
                        const input = item.querySelector('.stdsh-q-custom');
                        answers[qid] = { selected: [...set], custom: input ? input.value : '' };
                    });
                    ctx.questions?.resolve(req.requestId, answers);
                    markQuestionDone(node, '已提交答案');
                } else if (action === 'skip') {
                    ctx.questions?.skip(req.requestId);
                    markQuestionDone(node, '已跳过');
                } else if (action === 'cancel') {
                    ctx.questions?.cancel(req.requestId);
                    markQuestionDone(node, '已取消');
                }
            });
        });

        questionCardEls.set(req.requestId, node);
        scrollEl.appendChild(node);
        scrollToBottom();
    }

    function removeQuestionCard(requestId) {
        const node = questionCardEls.get(requestId);
        if (node) { node.remove(); questionCardEls.delete(requestId); }
    }

    /* ------------------------------ 通用动作卡（action_card，P1-8） ------------------------------ */

    const ACTION_KIND_META = {
        confirm: { title: '需要确认', badge: '确认', cls: 'stdsh-ac-badge-confirm' },
        choice: { title: '请选择操作', badge: '动作', cls: 'stdsh-ac-badge-choice' },
        form: { title: '填写表单', badge: '表单', cls: 'stdsh-ac-badge-form' },
        progress: { title: '执行进度', badge: '进度', cls: 'stdsh-ac-badge-progress' },
    };

    function markActionDone(node, label) {
        node.classList.add('stdsh-action-resolved');
        node.querySelectorAll('button,input,textarea,select').forEach((el) => { el.disabled = true; });
        const actions = node.querySelector('.stdsh-ac-actions');
        if (actions) actions.innerHTML = `<span class="stdsh-ac-done">${escapeHtml(label)}</span>`;
    }

    function renderActionCard(req) {
        if (!scrollEl) return;
        if (actionCardEls.has(req.requestId)) return;
        const meta = ACTION_KIND_META[req.kind] || ACTION_KIND_META.choice;
        const node = h('div', 'stdsh-action-card');
        node.dataset.requestId = req.requestId;
        const actionMap = new Map((req.actions || []).map((a) => [a.id, a]));

        const progressHtml = req.progress ? `
            <div class="stdsh-ac-progress">
                <div class="stdsh-ac-progress-bar"><div class="stdsh-ac-progress-fill" style="width:${Math.round((req.progress.current / req.progress.total) * 100)}%"></div></div>
                <div class="stdsh-ac-progress-label">${escapeHtml(req.progress.label || `${req.progress.current}/${req.progress.total}`)}</div>
            </div>` : '';

        const fieldsHtml = (req.fields || []).map((f) => {
            const reqStar = f.required ? '<span class="stdsh-ac-req">*</span>' : '';
            const label = `<label class="stdsh-ac-field-label">${reqStar}${escapeHtml(f.label)}</label>`;
            let control = '';
            if (f.type === 'textarea') {
                control = `<textarea class="stdsh-ac-input" data-field="${escapeHtml(f.id)}" rows="2" maxlength="${f.maxLength || ''}" placeholder="${escapeHtml(f.placeholder || '')}">${f.default !== undefined ? escapeHtml(String(f.default)) : ''}</textarea>`;
            } else if (f.type === 'select') {
                const opts = (f.options || []).map((o) => `<option value="${escapeHtml(String(o.value))}"${f.default !== undefined && String(f.default) === String(o.value) ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
                control = `<select class="stdsh-ac-input" data-field="${escapeHtml(f.id)}"><option value="">请选择…</option>${opts}</select>`;
            } else if (f.type === 'checkbox') {
                const checked = f.default === true ? ' checked' : '';
                control = `<label class="stdsh-ac-check"><input type="checkbox" data-field="${escapeHtml(f.id)}"${checked}/><span>${escapeHtml(f.placeholder || f.label)}</span></label>`;
            } else {
                const type = f.type === 'number' ? 'number' : 'text';
                const min = f.min !== undefined ? ` min="${f.min}"` : '';
                const max = f.max !== undefined ? ` max="${f.max}"` : '';
                const valAttr = f.default !== undefined ? ` value="${escapeHtml(String(f.default))}"` : '';
                control = `<input class="stdsh-ac-input" type="${type}" data-field="${escapeHtml(f.id)}"${valAttr}${min}${max} maxlength="${f.maxLength || ''}" placeholder="${escapeHtml(f.placeholder || '')}"/>`;
            }
            return `<div class="stdsh-ac-field">${label}${control}</div>`;
        }).join('');

        const actionsHtml = (req.actions || []).map((a) => {
            const cls = a.style === 'primary' ? 'primary' : a.style === 'danger' ? 'stdsh-btn-danger' : a.style === 'ghost' ? 'stdsh-btn-ghost' : '';
            return `<button type="button" class="stdsh-btn ${cls}" data-ac-action="${escapeHtml(a.id)}">${escapeHtml(a.label)}</button>`;
        }).join('');

        node.innerHTML = `
            <div class="stdsh-ac-head">
                <span class="stdsh-ac-title">🧩 ${escapeHtml(req.title)}</span>
                <span class="stdsh-ac-badge ${meta.cls}">${escapeHtml(meta.badge)}</span>
            </div>
            ${req.body ? `<div class="stdsh-ac-body">${escapeHtml(req.body)}</div>` : ''}
            ${progressHtml}
            ${fieldsHtml ? `<div class="stdsh-ac-fields">${fieldsHtml}</div>` : ''}
            <div class="stdsh-ac-error" hidden></div>
            <div class="stdsh-ac-actions">${actionsHtml}
                ${req.dismissible !== false ? '<button type="button" class="stdsh-btn stdsh-btn-ghost" data-ac-skip="1">跳过</button>' : ''}
            </div>`;

        const errorEl = node.querySelector('.stdsh-ac-error');
        const showError = (msg) => { if (!errorEl) return; errorEl.hidden = false; errorEl.textContent = msg; };

        const collectValues = () => {
            const values = {};
            node.querySelectorAll('[data-field]').forEach((el) => {
                const id = el.dataset.field;
                if (el.type === 'checkbox') values[id] = el.checked;
                else if (el.type === 'number') values[id] = el.value === '' ? '' : Number(el.value);
                else values[id] = el.value;
            });
            return values;
        };

        node.querySelectorAll('button[data-ac-action]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const actionId = btn.dataset.acAction;
                const action = actionMap.get(actionId);
                const actionValue = action ? action.value : actionId;
                const values = collectValues();
                // 先乐观标记本地结算：submit 成功时服务会同步 emit resolved，
                // onActionResolved 据此保留卡片；校验失败（不 emit、不结算）则回滚标记以便重试。
                node.dataset.localResolved = '1';
                const res = ctx.actionCards?.submit(req.requestId, { actionId, actionValue, values });
                if (res && res.ok === false) {
                    delete node.dataset.localResolved;
                    showError((res.errors || []).join('；'));
                    return;
                }
                markActionDone(node, `已选择：${btn.textContent.trim()}`);
            });
        });
        node.querySelector('button[data-ac-skip]')?.addEventListener('click', () => {
            node.dataset.localResolved = '1';
            ctx.actionCards?.skip(req.requestId);
            markActionDone(node, '已跳过');
        });

        actionCardEls.set(req.requestId, node);
        scrollEl.appendChild(node);
        scrollToBottom();
    }

    function removeActionCard(requestId) {
        const node = actionCardEls.get(requestId);
        if (node) { node.remove(); actionCardEls.delete(requestId); }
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
        // 命令名候选为空时：优先参数枚举（如 /approve o → on/off），否则退回 usage 提示
        if (matches.length === 0) {
            const param = matchCommandParams(query, catalog);
            if (param && param.candidates.length) {
                cmdItems = param.candidates.map((c) => ({
                    __param: true,
                    value: c.value,
                    label: c.label,
                    description: c.description,
                    rawName: param.rawName,
                    committedArgs: param.committedArgs,
                }));
                cmdPopupEl.hidden = false;
                cmdPopupEl.style.display = '';
                cmdPopupEl.innerHTML = '';
                param.candidates.forEach((c, i) => {
                    const item = h('button', `stdsh-cmd-item${i === 0 ? ' active' : ''}`);
                    item.type = 'button';
                    item.dataset.index = String(i);
                    item.innerHTML = `<span class="stdsh-cmd-name">${escapeHtml(c.value)}</span><span class="stdsh-cmd-param-tag">参数</span><span class="stdsh-cmd-desc">${escapeHtml(c.label || c.description || '')}</span>`;
                    item.addEventListener('mousedown', (e) => {
                        e.preventDefault();
                        applyCommandSelection(cmdItems[i]);
                    });
                    cmdPopupEl.appendChild(item);
                });
                return;
            }
            const hint = commandArgHint(query, catalog);
            if (!hint) { hideCommandPopup(); return; }
            cmdItems = [];
            cmdPopupEl.hidden = false;
            cmdPopupEl.style.display = '';
            cmdPopupEl.innerHTML = '';
            const hintItem = h('div', 'stdsh-cmd-hint');
            hintItem.innerHTML =
                `<span class="stdsh-cmd-hint-usage">${escapeHtml(hint.usage)}</span>` +
                `<span class="stdsh-cmd-hint-desc">${escapeHtml(hint.command.description || '')}</span>`;
            cmdPopupEl.appendChild(hintItem);
            return;
        }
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
        if (cmd.__param) {
            // 参数候选：保留 /命令名 与已完成参数，替换当前 token 为候选值并补尾空格
            const committed = Array.isArray(cmd.committedArgs) ? cmd.committedArgs.join(' ') : '';
            inputEl.value = `/${cmd.rawName} ${committed}${committed ? ' ' : ''}${cmd.value} `;
        } else {
            inputEl.value = `/${cmd.name} `;
        }
        hideCommandPopup();
        inputEl.focus();
        // 光标移到末尾
        const len = inputEl.value.length;
        inputEl.setSelectionRange(len, len);
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    /* ------------------------------ @ 引用弹层 ------------------------------ */

    async function ensureMentionSources() {
        if (mentionSourcesLoaded) return mentionSources;
        try {
            const base = loadMentionSources();
            let sessions = [];
            try {
                sessions = normalizeSessionSources(ctx.sessionQuery?.listSessions?.({ limit: 20 }) || []);
            } catch {
                sessions = [];
            }
            mentionSources = [...base, ...sessions];
        } catch {
            mentionSources = [];
        }
        mentionSourcesLoaded = true;
        return mentionSources;
    }

    function hideMentionPopup() {
        mentionReqId += 1;
        if (mentionPopupEl) {
            mentionPopupEl.hidden = true;
            mentionPopupEl.style.display = 'none';
        }
        mentionItems = [];
        mentionActiveIndex = 0;
        mentionState = null;
    }

    async function showMentionPopup(token) {
        if (!mentionPopupEl || !inputEl) return;
        const reqId = ++mentionReqId;
        mentionState = token;
        const sources = await ensureMentionSources();
        if (reqId !== mentionReqId) return; // 已有更新的输入/关闭动作
        const matches = filterMentionSources(sources, token.query);
        mentionItems = matches;
        mentionActiveIndex = 0;
        if (!matches.length) {
            hideMentionPopup();
            return;
        }
        mentionPopupEl.hidden = false;
        mentionPopupEl.style.display = '';
        mentionPopupEl.innerHTML = '';
        let lastKind = '';
        matches.forEach((s, i) => {
            if (s.kind !== lastKind) {
                const groupLabel = s.kind === 'character' ? '角色卡' : s.kind === 'worldbook' ? '世界书' : '历史会话';
                const group = h('div', 'stdsh-mention-group', groupLabel);
                mentionPopupEl.appendChild(group);
                lastKind = s.kind;
            }
            const item = h('button', `stdsh-mention-item${i === 0 ? ' active' : ''}`);
            item.type = 'button';
            item.dataset.index = String(i);
            item.innerHTML = `<span class="stdsh-mention-name">${escapeHtml(s.name)}</span><span class="stdsh-mention-sub">${escapeHtml(s.subtitle || '')}</span>`;
            item.addEventListener('mousedown', (e) => {
                e.preventDefault();
                applyMentionSelection(s);
            });
            mentionPopupEl.appendChild(item);
        });
    }

    function moveMentionSelection(delta) {
        if (!mentionItems.length) return;
        mentionActiveIndex = (mentionActiveIndex + delta + mentionItems.length) % mentionItems.length;
        mentionPopupEl?.querySelectorAll('.stdsh-mention-item').forEach((el, i) => {
            el.classList.toggle('active', i === mentionActiveIndex);
            if (i === mentionActiveIndex) el.scrollIntoView({ block: 'nearest' });
        });
    }

    function applyMentionSelection(source) {
        if (!inputEl || !mentionState || !source) return;
        const marker = mentionMarkerFor(source);
        const { text, caret } = insertMentionToken(inputEl.value, mentionState, marker);
        inputEl.value = text;
        hideMentionPopup();
        inputEl.focus();
        inputEl.setSelectionRange(caret, caret);
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    /**
     * ↑/↓ 输入历史回溯。仅在光标位于末尾、无修饰键、非 IME、非生成中时生效。
     * @returns {boolean} 是否已消费按键（false 时调用方放行浏览器默认行为）
     */
    function handleHistoryKey(e) {
        if (!inputHistory || busy) return false;
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false;
        if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return false;
        const pos = inputEl.selectionStart ?? inputEl.value.length;
        if (pos !== inputEl.value.length) return false; // 光标不在末尾时不拦截
        const direction = e.key === 'ArrowUp' ? 'older' : 'newer';
        const recalled = inputHistory.recall(direction, inputEl.value);
        if (recalled == null) return false; // 已到边界，放行默认
        e.preventDefault();
        suppressHistoryEdit = true; // 程序化设值，不触发 noteEdit 退出浏览
        inputEl.value = recalled;
        const len = recalled.length;
        inputEl.setSelectionRange(len, len);
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
    }

    function renderHistory(session) {
        if (!scrollEl || !session) return;
        scrollEl.innerHTML = '';
        toolCardEls.clear();
        approvalCardEls.clear();
        questionCardEls.clear();
        actionCardEls.clear();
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

    /* ------------------------------ 会话栏 + 多会话抽屉（v0.8.0） ------------------------------ */

    const SESSION_ICONS = {
        pin: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14l-1.5-7.5a2 2 0 0 0-2-1.5H8.5a2 2 0 0 0-2 1.5L5 17z"/></svg>',
        pinFill: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14l-1.5-7.5a2 2 0 0 0-2-1.5H8.5a2 2 0 0 0-2 1.5L5 17z"/></svg>',
        archive: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><line x1="10" y1="12" x2="14" y2="12"/></svg>',
        unarchive: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M12 12v6"/><path d="m9 15 3-3 3 3"/></svg>',
        edit: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
        fork: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M6 8.5v3a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-3"/><path d="M12 13.5v2"/></svg>',
        download: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
        trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    };

    function relativeTime(ts) {
        const diff = Date.now() - Number(ts || 0);
        if (diff < 0) return '刚刚';
        if (diff < 60000) return '刚刚';
        if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
        if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
        if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
        try { return new Date(ts).toLocaleDateString('zh-CN'); } catch { return ''; }
    }

    function downloadTextFile(filename, text, format) {
        try {
            const mime = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
            const blob = new Blob([text], { type: mime });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1000);
        } catch (err) {
            appendMessage({ kind: 'system', tone: 'error', content: `导出下载失败：${String(err?.message || err)}` });
        }
    }

    function refreshSessionList() {
        if (!ctx.persistence) return;
        // 先把当前内存会话强制落盘，保证标题/预览/计数即时一致（幂等）。
        const cur = currentSessionId ? ctx.sessions?.get?.(currentSessionId) : null;
        if (cur) { try { ctx.persistence.saveSession(cur); } catch { /* 落盘失败不阻断 UI */ } }
        const stored = ctx.persistence.listStored();
        if (sessionTitleEl) {
            const summary = ctx.persistence.getSummary?.(currentSessionId);
            const mem = currentSessionId ? ctx.sessions?.get?.(currentSessionId) : null;
            sessionTitleEl.textContent = summary?.title || mem?.meta?.title || '新会话';
        }
        if (sessionCountEl) sessionCountEl.textContent = String(stored.length);
        if (sessionDrawerEl && !sessionDrawerEl.hidden) renderSessionDrawer();
        try { onStatsChange?.(); } catch { /* 统计回调失败不影响对话 */ }
    }

    async function switchSession(sessionId) {
        if (!sessionId || sessionId === currentSessionId) return;
        await abortCurrentAgent();
        let session = ctx.sessions?.get(sessionId);
        if (!session && ctx.persistence) session = ctx.persistence.loadSession(sessionId);
        if (!session) return;
        currentSessionId = sessionId;
        hideCommandPopup();
        hideMentionPopup();
        inputHistory?.reset();
        // v0.11.0 切换会话：反馈仓库/队列/草稿切到新会话槽位
        feedbackStore?.setActive(sessionId);
        sendQueue?.setActive(sessionId);
        renderHistory(session);
        restoreDraftForSession(sessionId);
        renderQueueDock();
        refreshSessionList(sessionId);
        setBusy(false);
        closeSessionDrawer();
        refreshTokenMeter();
        // 切换到从持久化重建的会话时，闭合崩溃遗留的压缩锁（start 无 end）。
        try { ctx.compaction?.recoverSession?.(session); } catch { /* 锁恢复失败不阻断切换 */ }
        refreshCompactSettings();
        refreshPlanModeUI();
    }

    function newSession() {
        abortCurrentAgent();
        hideCommandPopup();
        hideMentionPopup();
        inputHistory?.reset();
        const session = ctx.sessions?.create();
        currentSessionId = session.id;
        feedbackStore?.setActive(session.id);
        sendQueue?.setActive(session.id);
        if (scrollEl) {
            scrollEl.innerHTML = '';
            scrollEl.appendChild(ensureEmptyHint());
        }
        toolCardEls.clear();
        approvalCardEls.clear();
        questionCardEls.clear();
        actionCardEls.clear();
        restoreDraftForSession(session.id);
        renderQueueDock();
        refreshSessionList(currentSessionId);
        refreshTokenMeter();
        refreshPlanModeUI();
        inputEl?.focus();
    }

    async function deleteCurrentSession() {
        if (!currentSessionId) return;
        await deleteSessionById(currentSessionId);
    }

    async function deleteSessionById(id) {
        if (!id) return;
        const summary = ctx.persistence?.getSummary?.(id);
        const label = summary?.title || '该会话';
        const ok = window.confirm?.(`确定删除会话「${label}」及其本地记录吗？此操作不可恢复。`);
        if (!ok) return;
        if (id === currentSessionId) await abortCurrentAgent();
        if (ctx.persistence) ctx.persistence.deleteSession(id);
        // v0.11.0 同步清理该会话的草稿/队列/反馈本地数据
        draftStore?.dropSession(id);
        sendQueue?.dropSession(id, { removeStorage: true });
        feedbackStore?.clear(id);
        if (id === currentSessionId) {
            currentSessionId = null;
            newSession();
        }
        refreshSessionList();
        renderSessionDrawer();
    }

    /* ------------------------------ 会话抽屉 ------------------------------ */

    function openSessionDrawer(query = '') {
        drawerQuery = query || '';
        if (sessionSearchEl) sessionSearchEl.value = drawerQuery;
        renderSessionDrawer();
        sessionDrawerEl?.removeAttribute('hidden');
        sessionDrawerEl?.classList.add('open');
        setTimeout(() => { try { sessionSearchEl?.focus(); } catch { /* ignore */ } }, 60);
    }

    function closeSessionDrawer() {
        sessionDrawerEl?.setAttribute('hidden', '');
        sessionDrawerEl?.classList.remove('open');
    }

    function sessionActionButton(action, label, icon) {
        return `<button type="button" class="stdsh-session-action" data-action="${action}" title="${label}" aria-label="${label}">${icon}</button>`;
    }

    function sessionRowHtml(s) {
        const active = s.id === currentSessionId;
        const title = s.title || '新会话';
        const meta = `${relativeTime(s.updatedAt)} · ${s.messageCount || 0} 条${s.preview ? ` · ${escapeHtml(s.preview)}` : ''}`;
        let actions = '';
        if (!s.transient) {
            actions = `<span class="stdsh-session-row-actions">
                ${sessionActionButton('pin', s.pinned ? '取消置顶' : '置顶', s.pinned ? SESSION_ICONS.pinFill : SESSION_ICONS.pin)}
                ${sessionActionButton('archive', s.archived ? '取消归档' : '归档', s.archived ? SESSION_ICONS.unarchive : SESSION_ICONS.archive)}
                ${sessionActionButton('rename', '重命名', SESSION_ICONS.edit)}
                ${sessionActionButton('fork', '分叉副本', SESSION_ICONS.fork)}
                ${sessionActionButton('export', '导出 Markdown', SESSION_ICONS.download)}
                ${sessionActionButton('delete', '删除', SESSION_ICONS.trash)}
            </span>`;
        }
        return `<div class="stdsh-session-row${active ? ' active' : ''}${s.pinned ? ' is-pinned' : ''}${s.archived ? ' is-archived' : ''}${s.transient ? ' is-transient' : ''}" data-id="${escapeHtml(s.id)}">
            <button type="button" class="stdsh-session-row-main" data-action="switch" data-id="${escapeHtml(s.id)}">
                <span class="stdsh-session-row-title">${s.pinned ? SESSION_ICONS.pinFill : ''}${escapeHtml(title)}${s.titleSource === 'llm' ? '<span class="stdsh-session-row-ai" title="AI 自动标题">✨</span>' : ''}</span>
                <span class="stdsh-session-row-meta">${escapeHtml(meta)}</span>
            </button>
            ${actions}
        </div>`;
    }

    function sessionGroupHtml(label, rows) {
        if (!rows.length) return '';
        return `<div class="stdsh-session-group"><div class="stdsh-session-group-label">${label}</div>${rows.map(sessionRowHtml).join('')}</div>`;
    }

    function renderSessionDrawer() {
        if (!sessionListEl || !ctx.persistence) return;
        const query = drawerQuery.trim();
        const items = query
            ? ctx.persistence.searchStored(query, { includeArchived: drawerShowArchived })
            : ctx.persistence.listStored({ includeArchived: drawerShowArchived });
        // 当前内存中尚未落盘的空白会话：置顶显示为临时行（不可管理，发送首条消息后落盘）。
        const currentMem = currentSessionId ? ctx.sessions?.get?.(currentSessionId) : null;
        const transient = (currentMem && !(currentMem.events || []).length && !items.some(i => i.id === currentSessionId))
            ? [{ id: currentSessionId, title: '新会话', updatedAt: Date.now(), messageCount: 0, pinned: false, archived: false, preview: '', transient: true }]
            : [];
        const all = [...transient, ...items];
        if (!all.length) {
            sessionListEl.innerHTML = `<div class="stdsh-drawer-empty">${query ? `没有匹配「${escapeHtml(query)}」的会话` : '暂无会话，点击下方「新建会话」开始'}</div>`;
            return;
        }
        const pinned = all.filter(s => s.pinned && !s.archived);
        const recent = all.filter(s => !s.pinned && !s.archived);
        const archived = all.filter(s => s.archived);
        sessionListEl.innerHTML =
            sessionGroupHtml('置顶', pinned) +
            sessionGroupHtml('最近', recent) +
            sessionGroupHtml('已归档', archived);
    }

    async function handleDrawerAction(action, id) {
        if (!id) return;
        switch (action) {
            case 'switch':
                await switchSession(id);
                closeSessionDrawer();
                break;
            case 'pin': {
                const summary = ctx.persistence?.getSummary?.(id);
                ctx.persistence?.setPinned?.(id, !summary?.pinned);
                refreshSessionList();
                renderSessionDrawer();
                break;
            }
            case 'archive':
                await archiveSessionById(id);
                break;
            case 'rename':
                openRenameModal(id);
                break;
            case 'fork': {
                const fork = ctx.persistence?.forkSession?.(id);
                if (fork) {
                    await switchSession(fork.id);
                    closeSessionDrawer();
                    appendMessage({ kind: 'system', tone: 'info', content: `已分叉为新会话「${fork.meta?.title || '副本'}」。` });
                }
                break;
            }
            case 'export':
                exportSessionById(id);
                break;
            case 'delete':
                await deleteSessionById(id);
                break;
            default:
                break;
        }
    }

    async function archiveSessionById(id) {
        const summary = ctx.persistence?.getSummary?.(id);
        if (summary?.archived) {
            ctx.persistence?.setArchived?.(id, false);
            refreshSessionList();
            renderSessionDrawer();
            return;
        }
        if (id === currentSessionId) {
            await setArchiveCurrent(true);
            return;
        }
        ctx.persistence?.setArchived?.(id, true);
        refreshSessionList();
        renderSessionDrawer();
    }

    function exportSessionById(id) {
        const session = ctx.sessions?.get?.(id) || ctx.persistence?.loadSession?.(id);
        if (!session) {
            appendMessage({ kind: 'system', tone: 'error', content: '导出失败：找不到会话数据。' });
            return;
        }
        const text = exportSessionText(session, 'md');
        downloadTextFile(safeSessionFileName(session.meta?.title, session.id, 'md'), text, 'md');
        appendMessage({ kind: 'system', tone: 'info', content: `已导出会话「${session.meta?.title || id}」为 Markdown 文件。` });
    }

    /* ------------------------------ 重命名模态 ------------------------------ */

    function openRenameModal(sessionId) {
        const id = sessionId || currentSessionId;
        if (!id) {
            appendMessage({ kind: 'system', tone: 'warn', content: '当前没有可重命名的会话。' });
            return;
        }
        let title = ctx.persistence?.getSummary?.(id)?.title || '';
        if (!title) title = ctx.sessions?.get?.(id)?.meta?.title || '';
        renameTargetId = id;
        if (renameInputEl) renameInputEl.value = title;
        renameModalEl?.removeAttribute('hidden');
        setTimeout(() => { try { renameInputEl?.focus(); renameInputEl?.select(); } catch { /* ignore */ } }, 40);
    }

    function closeRenameModal() {
        renameModalEl?.setAttribute('hidden', '');
        renameTargetId = null;
    }

    function confirmRename() {
        const title = String(renameInputEl?.value || '').trim();
        if (!title) { try { renameInputEl?.focus(); } catch { /* ignore */ } return; }
        const id = renameTargetId;
        if (!id) { closeRenameModal(); return; }
        const updated = ctx.persistence?.renameSession?.(id, title);
        if (updated) {
            if (id === currentSessionId && sessionTitleEl) sessionTitleEl.textContent = title;
            refreshSessionList();
            renderSessionDrawer();
            appendMessage({ kind: 'system', tone: 'info', content: `已重命名为「${title}」。` });
        }
        closeRenameModal();
    }

    /* ------------------------------ 命令注入的会话操作 ------------------------------ */

    function renameCurrent(title) {
        if (!currentSessionId) return { ok: false, message: '当前没有会话。' };
        const next = String(title || '').trim();
        if (!next) return { ok: false, message: '标题不能为空。' };
        const updated = ctx.persistence?.renameSession?.(currentSessionId, next);
        if (!updated) return { ok: false, message: '重命名失败：会话尚未保存。' };
        if (sessionTitleEl) sessionTitleEl.textContent = next;
        refreshSessionList();
        renderSessionDrawer();
        return { ok: true, message: `已重命名为「${next}」。` };
    }

    function setPinCurrent(pinned) {
        if (!currentSessionId) return { ok: false, message: '当前没有会话。' };
        const cur = ctx.sessions?.get?.(currentSessionId);
        if (cur && ctx.persistence) { try { ctx.persistence.saveSession(cur); } catch { /* ignore */ } }
        const ok = ctx.persistence?.setPinned?.(currentSessionId, pinned);
        if (!ok) return { ok: false, message: '会话尚未保存，无法置顶。' };
        refreshSessionList();
        renderSessionDrawer();
        return { ok: true, message: pinned ? '已置顶当前会话。' : '已取消置顶。' };
    }

    async function setArchiveCurrent(archived) {
        if (!currentSessionId) return { ok: false, message: '当前没有会话。' };
        const cur = ctx.sessions?.get?.(currentSessionId);
        if (cur && ctx.persistence) { try { ctx.persistence.saveSession(cur); } catch { /* ignore */ } }
        if (archived) {
            const ok = window.confirm?.('归档当前会话？运行中的任务会被中止，会话将从默认列表隐藏（可在「显示归档」中找回）。');
            if (!ok) return { ok: false, message: '已取消归档。' };
            await abortCurrentAgent();
        }
        ctx.persistence?.setArchived?.(currentSessionId, archived);
        if (archived) {
            const next = ctx.persistence?.latestStored?.();
            if (next) await switchSession(next.id);
            else { currentSessionId = null; newSession(); }
        }
        refreshSessionList();
        renderSessionDrawer();
        return { ok: true, message: archived ? '已归档当前会话。' : '已取消归档。' };
    }

    async function forkCurrent(title = '') {
        if (!currentSessionId) return { ok: false, message: '当前没有会话。' };
        const cur = ctx.sessions?.get?.(currentSessionId);
        if (cur && ctx.persistence) { try { ctx.persistence.saveSession(cur); } catch { /* ignore */ } }
        const fork = ctx.persistence?.forkSession?.(currentSessionId, title);
        if (!fork) return { ok: false, message: '分叉失败：找不到源会话。' };
        await switchSession(fork.id);
        closeSessionDrawer();
        return { ok: true, message: `已分叉为新会话「${fork.meta?.title || '副本'}」。` };
    }

    function exportCurrent(format = 'md') {
        if (!currentSessionId) return { ok: false, message: '当前没有会话。' };
        const session = ctx.sessions?.get?.(currentSessionId) || ctx.persistence?.loadSession?.(currentSessionId);
        if (!session) return { ok: false, message: '找不到会话数据。' };
        const fmt = String(format).toLowerCase() === 'json' ? 'json' : 'md';
        const text = exportSessionText(session, fmt);
        const filename = safeSessionFileName(session.meta?.title, session.id, fmt);
        downloadTextFile(filename, text, fmt);
        return { ok: true, message: `已导出 ${fmt.toUpperCase()} 文件：${filename}` };
    }

    function searchSessions(query) {
        openSessionDrawer(query || '');
        return { ok: true };
    }

    /* ------------------------------ 生成后端 / 模型选择器（v0.9.0） ------------------------------ */

    /** 安全获取酒馆 getContext 宿主（浏览器内），失败返回 null。 */
    function readStHost() {
        try {
            return (typeof window !== 'undefined'
                && (window.SillyTavern?.getContext?.() || window.getContext?.())) || null;
        } catch {
            return null;
        }
    }

    /** 尝试读取酒馆当前 API 模型名（优先官方 getChatCompletionModel，不同版本字段位置有差异，读不到返回空串）。 */
    function readCurrentStModel() {
        try {
            const host = readStHost();
            let m = null;
            if (host && typeof host.getChatCompletionModel === 'function') {
                m = host.getChatCompletionModel();
            } else if (host) {
                m = host.model ?? host.chatMetadata?.model ?? host.currentModel ?? null;
            }
            if (m && typeof m === 'object') return String(m.name || m.id || m.model || '');
            return m ? String(m) : '';
        } catch {
            return '';
        }
    }

    /** 读取当前选中的对话补全预设名（官方 getPresetManager），读不到返回空串。 */
    function readCurrentStPresetName() {
        try {
            const host = readStHost();
            const pm = host && typeof host.getPresetManager === 'function' ? host.getPresetManager() : null;
            const name = pm && typeof pm.getSelectedPresetName === 'function' ? pm.getSelectedPresetName() : '';
            return name ? String(name) : '';
        } catch {
            return '';
        }
    }

    function updateModelComposerButton() {
        if (!modelComposerBtn) return;
        modelComposerBtn.innerHTML =
            '<span class="stdsh-model-pill">st</span>' +
            '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
        modelComposerBtn.title = '酒馆真实模型 st（点击查看模型与生成设置）';
    }

    /* ------------------------------ v0.44.0 上下文用量计量 ------------------------------ */
    function formatTokenCount(n) {
        const v = Math.max(0, Math.round(Number(n) || 0));
        if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
        if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`;
        return String(v);
    }

    /** best-effort 从 ST 宿主读取当前模型上下文窗口（ST 1.19 多路径，失败返回 null）。 */
    function readStContextWindow() {
        try {
            const st = window.SillyTavern || {};
            const ctx = (typeof st.getContext === 'function' ? st.getContext() : null) || window.getContext?.() || null;
            const candidates = [
                ctx?.getMaxContext?.(),
                ctx?.oai_settings?.max_context,
                ctx?.chatCompletionSettings?.max_context,
            ];
            for (const c of candidates) {
                const n = Number(c);
                if (Number.isFinite(n) && n >= 1024) return Math.round(n);
            }
            const oai = window.oai_settings;
            if (oai && Number.isFinite(Number(oai.max_context)) && Number(oai.max_context) >= 1024) {
                return Math.round(Number(oai.max_context));
            }
        } catch { /* 宿主不可用返回 null */ }
        return null;
    }

    /** best-effort 从 ST 当前聊天最后一条助手消息读取 provider usage。 */
    function readStLastUsage() {
        try {
            const st = window.SillyTavern || {};
            const ctx = (typeof st.getContext === 'function' ? st.getContext() : null) || window.getContext?.() || null;
            const chat = ctx?.chat || window.chat || [];
            for (let i = chat.length - 1; i >= 0; i--) {
                const m = chat[i];
                if (!m || m.is_user) continue;
                const u = m.usage || m.extra?.usage || m.extra?.tokenUsage;
                const parsed = extractUsageFromResponse(u);
                if (parsed) return parsed;
            }
        } catch { /* 忽略 */ }
        return null;
    }

    function refreshTokenMeter() {
        if (!tokenMeterEl) return;
        const settings = getSettings();
        if (settings.tokenMeterEnabled === false || !currentSessionId || !ctx.tokenMeter) {
            tokenMeterEl.hidden = true;
            return;
        }
        tokenMeterEl.hidden = false;
        const session = ctx.sessions?.get?.(currentSessionId);
        const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];

        // 窗口优先级：用户手动设置 > ST 实时读取 > 服务默认保守值（标估算）。
        const manualWindow = Number(settings.tokenContextWindow) > 0 ? Number(settings.tokenContextWindow) : null;
        if (manualWindow) {
            ctx.tokenMeter.recordContextWindow(currentSessionId, manualWindow, { source: 'manual' });
        } else {
            const stWindow = readStContextWindow();
            if (stWindow) ctx.tokenMeter.recordContextWindow(currentSessionId, stWindow, { source: 'st' });
        }

        // turn 结束后 best-effort 锚定 ST 消息上的 provider usage；拿不到则服务回退估算。
        const stUsage = readStLastUsage();
        if (stUsage) {
            ctx.tokenMeter.recordUsage(currentSessionId, stUsage, { session, model: readCurrentStModel?.() || null });
        }

        const pressure = ctx.tokenMeter.measure(currentSessionId, messages, { contextWindow: manualWindow || undefined });
        const pct = Math.max(0, Math.min(100, pressure.ratio * 100));
        if (tokenMeterFillEl) {
            tokenMeterFillEl.style.width = `${pct.toFixed(1)}%`;
            tokenMeterFillEl.classList.toggle('is-warn', pressure.level === 'warn');
            tokenMeterFillEl.classList.toggle('is-critical', pressure.level === 'critical');
        }
        if (tokenMeterTextEl) tokenMeterTextEl.textContent = `${formatTokenCount(pressure.usedTokens)}/${formatTokenCount(pressure.contextWindow)}`;
        if (tokenMeterUsedEl) tokenMeterUsedEl.textContent = `${formatTokenCount(pressure.usedTokens)} tokens`;
        if (tokenMeterWindowEl) tokenMeterWindowEl.textContent = `${formatTokenCount(pressure.contextWindow)}${pressure.windowEstimated ? '（估算）' : ''}`;
        if (tokenMeterRemainingEl) tokenMeterRemainingEl.textContent = `${formatTokenCount(pressure.remaining)} tokens`;
        if (tokenMeterSourceEl) tokenMeterSourceEl.textContent = pressure.source === 'usage' ? 'Provider 实测' : '本地估算';
        if (tokenMeterAdviceEl) {
            if (pressure.level === 'critical') {
                tokenMeterAdviceEl.textContent = '⚠ 上下文已接近窗口上限，建议立即 /compact 压缩历史，否则可能截断或报错。';
                tokenMeterAdviceEl.className = 'stdsh-token-meter-advice is-critical';
            } else if (pressure.level === 'warn') {
                tokenMeterAdviceEl.textContent = '上下文占用较高，可在合适时机执行 /compact 压缩。';
                tokenMeterAdviceEl.className = 'stdsh-token-meter-advice is-warn';
            } else {
                tokenMeterAdviceEl.textContent = '上下文余量充足。';
                tokenMeterAdviceEl.className = 'stdsh-token-meter-advice';
            }
        }
        if (tokenMeterWindowInputEl && document.activeElement !== tokenMeterWindowInputEl) {
            tokenMeterWindowInputEl.value = manualWindow || '';
        }
    }

    function scheduleTokenMeterRefresh() {
        if (tokenMeterRefreshTimer) clearTimeout(tokenMeterRefreshTimer);
        tokenMeterRefreshTimer = setTimeout(() => { tokenMeterRefreshTimer = null; refreshTokenMeter(); }, 300);
    }

    function refreshCompactSettings() {
        const s = getSettings();
        if (compactAutoEl) compactAutoEl.checked = s.autoCompact !== false;
        if (compactRatioEl) compactRatioEl.value = String(Number(s.autoCompactRatio) || 0.9);
        if (compactPruneEl) compactPruneEl.checked = s.compactPruneToolResults !== false;
        if (compactImageEl) compactImageEl.checked = s.compactImageOffload !== false;
    }

    /**
     * 刷新计划模式 UI：横幅显隐 + 模型弹窗勾选。
     * 权威状态是当前会话的 plan/mode 持久事件（session.getPlanMode）；无事件即关闭。
     * settings.planMode 仅记录最近一次切换偏好（默认 false），不自动应用到新会话，
     * 以保证 UI 勾选与 agent-loop 注入的 plan:policy 段始终一致（避免幽灵激活）。
     */
    function refreshPlanModeUI() {
        const session = currentSession();
        const active = !!(session && typeof session.getPlanMode === 'function' && session.getPlanMode().active === true);
        if (planBannerEl) planBannerEl.hidden = !active;
        if (modelPlanEl) modelPlanEl.checked = active;
        return active;
    }

    /** 切换当前会话计划模式并持久化（写 plan/mode 事件 + settings 偏好），随后刷新 UI。 */
    function setPlanModeActive(active, source = 'user') {
        const session = currentSession();
        if (!session) {
            appendMessage({ kind: 'system', tone: 'warn', content: '当前没有会话，无法切换计划模式。' });
            return false;
        }
        try {
            ctx.planMode?.setActive?.(session, active, { source });
        } catch (err) {
            appendMessage({ kind: 'system', tone: 'error', content: `切换计划模式失败：${String(err?.message || err)}` });
            return false;
        }
        const s = getSettings();
        s.planMode = active;
        saveSettings();
        refreshPlanModeUI();
        appendMessage({
            kind: 'system',
            tone: active ? 'info' : 'info',
            content: active
                ? '📋 已进入计划模式：模型将只做规划与只读勘察，提交计划经你批准后才会执行。'
                : '已退出计划模式，恢复正常执行。',
        });
        return true;
    }

    /** /plan 命令入口：无参切换；off 关闭；其余文本开启并作为用户消息提交。 */
    async function planCommand(rawArgs) {
        const text = String(rawArgs || '').trim();
        if (!text) {
            const session = currentSession();
            const active = session && typeof session.getPlanMode === 'function'
                ? session.getPlanMode().active === true
                : getSettings().planMode === true;
            setPlanModeActive(!active, 'slash');
            return { ok: true };
        }
        if (text.toLowerCase() === 'off') {
            setPlanModeActive(false, 'slash-off');
            return { ok: true };
        }
        // /plan <消息>：先激活，再把文本作为本轮用户消息提交（复用主发送链路）。
        setPlanModeActive(true, 'slash-message');
        await runUserTurn(text);
        return { ok: true };
    }

    /** 自动压缩在 turn 中落盘后防抖全量重绘（插入压缩卡片），避免高频重建。 */
    function scheduleRenderHistory() {
        if (renderHistoryTimer) clearTimeout(renderHistoryTimer);
        renderHistoryTimer = setTimeout(() => {
            renderHistoryTimer = null;
            const session = currentSession();
            if (session) { try { renderHistory(session); } catch { /* 重绘失败不阻断 */ } }
        }, 250);
    }

    function openModelPicker() {
        if (!modelModalEl) return;
        const settings = getSettings();
        if (modelMaxTokensEl) modelMaxTokensEl.value = String(Number(settings.maxTokens) || 4096);
        if (modelCurrentNameEl) {
            const model = readCurrentStModel();
            const preset = readCurrentStPresetName();
            const parts = [model ? `模型：${model}` : '模型：由酒馆「API 连接」当前模型决定'];
            if (preset) parts.push(`预设：${preset}`);
            modelCurrentNameEl.textContent = parts.join('　·　');
        }
        if (modelUsePresetEl) modelUsePresetEl.checked = settings.chatUsePreset !== false;
        if (modelTavernHelperEl) modelTavernHelperEl.checked = settings.chatUseTavernHelper === true;
        if (modelStreamEl) modelStreamEl.checked = settings.chatStream === true;
        if (modelIntentEl) modelIntentEl.checked = settings.chatIntentFirst !== false;
        if (modelAutoTitleEl) modelAutoTitleEl.checked = settings.chatAutoTitle !== false;
        if (modelAutoSyncEl) modelAutoSyncEl.checked = settings.stAutoSyncToChat === true;
        if (modelAutoSyncSkipEl) modelAutoSyncSkipEl.checked = settings.stAutoSyncSkipManual !== false;
        if (modelAutoSyncStripEl) modelAutoSyncStripEl.checked = settings.stAutoSyncStripIntent !== false;
        refreshAutoSyncUI();
        if (modelSpillEl) modelSpillEl.checked = settings.spillEnabled !== false;
        if (modelSpillMaxCharsEl) modelSpillMaxCharsEl.value = String(Number(settings.spillMaxInlineChars) || 12000);
        if (modelSpillReadMaxEl) modelSpillReadMaxEl.value = String(Number(settings.spillReadMaxChars) || 20000);
        if (modelSpillDeleteEl) modelSpillDeleteEl.checked = settings.spillDeleteOnSessionDelete !== false;
        if (modelSpillRedactEl) modelSpillRedactEl.checked = settings.spillRedactSecrets === true;
        refreshSpillUI();
        if (modelRepeatGuardEl) modelRepeatGuardEl.checked = settings.repeatGuardEnabled !== false;
        if (modelRepeatThresholdsEl) {
            modelRepeatThresholdsEl.value = Array.isArray(settings.repeatGuardThresholds) && settings.repeatGuardThresholds.length
                ? settings.repeatGuardThresholds.join(',') : '3,5,8';
            modelRepeatThresholdsEl.disabled = settings.repeatGuardEnabled === false;
        }
        if (modelPlanEl) modelPlanEl.checked = refreshPlanModeUI();
        if (modelSubagentEl) modelSubagentEl.checked = settings.subagentEnabled !== false;
        if (modelSkillsEl) modelSkillsEl.checked = settings.skillsEnabled !== false;
        refreshPermissionPicker();
        updateTavernHelperEnabled();
        modelModalEl.removeAttribute('hidden');
        setTimeout(() => { try { modelMaxTokensEl?.focus?.(); } catch { /* ignore */ } }, 40);
    }

    function closeModelPicker() {
        modelModalEl?.setAttribute('hidden', '');
    }

    /** v0.58.0 楼层自动同步：主开关联动子选项禁用态与高危警示。 */
    function refreshAutoSyncUI() {
        const on = !!modelAutoSyncEl?.checked;
        if (modelAutoSyncSubEl) {
            modelAutoSyncSubEl.classList.toggle('is-disabled', !on);
            modelAutoSyncSubEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.disabled = !on; });
        }
        if (modelAutoSyncWarnEl) modelAutoSyncWarnEl.hidden = !on;
    }

    /** v0.59.0 大结果溢出：主开关联动子选项（数值输入 + 复选）禁用态。 */
    function refreshSpillUI() {
        const on = !!modelSpillEl?.checked;
        if (modelSpillSubEl) {
            modelSpillSubEl.classList.toggle('is-disabled', !on);
            modelSpillSubEl.querySelectorAll('input').forEach((inp) => { inp.disabled = !on; });
        }
    }

    /** 当前弹窗 seg 选中的权限模式（兜底全局设置）。 */
    function currentSelectedPermMode() {
        const active = modelModalEl?.querySelector('.stdsh-perm-opt[aria-checked="true"]');
        return normalizePermissionMode(active?.dataset?.perm, getSettings().permissionMode || 'standard');
    }

    /** 刷新权限模式弹窗：seg 选中态、当前模式文案、full 警示、会话覆盖勾选、审计计数。 */
    function refreshPermissionPicker() {
        if (!modelModalEl) return;
        const settings = getSettings();
        const globalMode = normalizePermissionMode(settings.permissionMode, 'standard');
        const overridden = !!(currentSessionId && ctx.approval?.isSessionOverridden?.(currentSessionId));
        const sessionMode = overridden ? ctx.approval.getSessionMode(currentSessionId) : null;
        const activeMode = overridden ? sessionMode : globalMode;

        modelModalEl.querySelectorAll('.stdsh-perm-opt').forEach((btn) => {
            const on = btn.dataset.perm === activeMode;
            btn.classList.toggle('is-active', on);
            btn.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        if (modelPermCurrentEl) {
            const meta = PERMISSION_MODE_META[activeMode];
            modelPermCurrentEl.textContent = `${meta?.label || activeMode}${overridden ? ' · 本会话覆盖' : ''}`;
            modelPermCurrentEl.classList.toggle('is-danger', activeMode === 'full');
        }
        if (modelPermSessionOnlyEl) modelPermSessionOnlyEl.checked = overridden;
        if (modelPermWarnEl) modelPermWarnEl.hidden = activeMode !== 'full';
        if (modelPermAuditCountEl) {
            const n = ctx.approval?.getAuditLog?.({ limit: 50 }).length || 0;
            modelPermAuditCountEl.textContent = n ? `内存最近 ${n} 条（完整记录随会话持久化）` : '';
        }
        if (modelPermAuditEl && !modelPermAuditEl.hidden) renderPermissionAudit();
    }

    /** 应用权限模式：勾选「仅当前会话」走会话覆盖，否则写全局并即时生效。 */
    function applyPermissionMode(mode) {
        const normalized = normalizePermissionMode(mode, 'standard');
        const sessionOnly = !!modelPermSessionOnlyEl?.checked && !!currentSessionId;
        if (sessionOnly) {
            ctx.approval?.setSessionMode?.(currentSessionId, normalized);
        } else {
            if (currentSessionId) ctx.approval?.clearSessionMode?.(currentSessionId);
            const s = getSettings();
            s.permissionMode = normalized;
            saveSettings();
            ctx.approval?.configure?.({ permissionMode: normalized });
            registerStAdapter();
        }
        refreshPermissionPicker();
    }

    /** 渲染审计列表（内存最近 30 条；完整记录在会话事件中持久化）。 */
    function renderPermissionAudit() {
        if (!modelPermAuditEl) return;
        const rows = ctx.approval?.getAuditLog?.({ limit: 30 }) || [];
        if (!rows.length) {
            modelPermAuditEl.innerHTML = '<div class="stdsh-perm-audit-empty">暂无审计记录。仅「全自动」档放行中高危工具时会写入审计（随会话持久化）。</div>';
            return;
        }
        modelPermAuditEl.innerHTML = rows.map((e) => {
            const t = new Date(e.time).toLocaleTimeString('zh-CN', { hour12: false });
            const riskCls = e.risk === 'high' ? 'stdsh-perm-audit-risk-high' : e.risk === 'medium' ? 'stdsh-perm-audit-risk-medium' : '';
            return `<div class="stdsh-perm-audit-row">
                <span class="stdsh-perm-audit-time">${escapeHtml(t)}</span>
                <span class="stdsh-perm-audit-risk ${riskCls}">${escapeHtml(e.risk)}</span>
                <span class="stdsh-perm-audit-tool">${escapeHtml(e.tool)}</span>
                <span class="stdsh-perm-audit-mode">${escapeHtml(e.mode)}</span>
                <code class="stdsh-perm-audit-args">${escapeHtml(e.argumentsPreview || '')}</code>
            </div>`;
        }).join('');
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
        questionCardEls.clear();
        actionCardEls.clear();
        renderTodoPanel(session);
        try { ctx.persistence?.saveSession?.(session); } catch { /* 持久化可选 */ }
    }

    /* ------------------------------ 发送与运行 ------------------------------ */

    function setBusy(value) {
        busy = value;
        // 发送键在生成中也保持可见可点：点击走 send() 的 busy 分支加入发送队列（对齐 dsh QueueDock），
        // 仅切换为「排队」视觉与提示；停止键并存，便于中断当前生成。
        // 注意：不能在 busy 时把 sendBtn 设为 disabled/hidden——disabled 按钮的 .click() 不派发事件，
        // 真实移动端用户将无法点按钮入队（v0.11.0 真机 CDP 回归抓到）。
        if (sendBtn) {
            sendBtn.disabled = false;
            sendBtn.hidden = false;
            sendBtn.classList.toggle('is-queue', value);
            sendBtn.title = value ? '加入发送队列（当前生成结束后自动发送）' : '发送';
            sendBtn.setAttribute('aria-label', value ? '加入发送队列' : '发送');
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

    /** v0.40.0 酒馆助手增强开关仅在「读取当前预设」开启时可用；关闭预设时连带取消勾选。 */
    function updateTavernHelperEnabled() {
        if (!modelTavernHelperEl) return;
        const presetOn = modelUsePresetEl ? modelUsePresetEl.checked : true;
        modelTavernHelperEl.disabled = !presetOn;
        if (!presetOn) modelTavernHelperEl.checked = false;
    }

    /**
     * v0.40.1 按当前设置注册/重注册 st 适配器：
     * chatUsePreset=ST 原生完整预设管线 generateQuietPrompt（真正套用当前预设 Prompt Manager，无需酒馆助手）；
     * chatUseTavernHelper=酒馆助手增强通道（可选，需 JS-Slash-Runner，真流式/结构化隔离）；chatStream=流式总开关。
     * 重注册对已创建 agent 立即生效（AgentLoop 每步按 provider 从 llm.adapters 取适配器）。
     */
    function registerStAdapter() {
        const settings = getSettings();
        const recentRaw = Number(settings.stContextRecent);
        const stContext = {
            enabled: settings.stInjectContext !== false,
            recent: Number.isFinite(recentRaw) && recentRaw >= 0 ? recentRaw : 12,
            injectCharacter: settings.stInjectCharacter !== false,
            injectWorldInfo: settings.stInjectWorldInfo !== false,
            substituteMacros: settings.stSubstituteMacros !== false,
            getHost: getStHostSafe,
        };
        ctx.llm.registerAdapter('st', createStLlmAdapter({
            maxTokens: Number(settings.maxTokens) || 4096,
            streamDelay: Number(settings.stStreamDelay ?? 12),
            usePreset: settings.chatUsePreset !== false,
            useTavernHelper: settings.chatUseTavernHelper === true,
            stream: settings.chatStream === true,
            intentProtocol: settings.chatIntentFirst !== false,
            stContext,
        }));
        // v0.42.0 会话自动标题：复用同一套当前通道设置（三态 resolveChatChannel），
        // 标题生成器强制非流式/无工具/小 token，避免污染主对话。
        try {
            ctx.titles?.configure?.({
                enabled: settings.chatAutoTitle !== false,
                generate: createSessionTitleGenerator({
                    usePreset: settings.chatUsePreset !== false,
                    useTavernHelper: settings.chatUseTavernHelper === true,
                    presetName: 'in_use',
                }),
            });
        } catch { /* 标题服务不可用时不影响对话主链路 */ }
    }

    async function ensureAgent(sessionId) {
        if (currentAgent && currentAgent.session?.id === sessionId) return currentAgent;
        registerStAdapter();
        // v0.38.2 修复：registerStAdapter 内的 settings 是其函数局部变量，
        // 此处 agentOptions 仍需读取 maxTokens/maxSteps，必须在本作用域重新取 settings，
        // 否则发送首条消息即 ReferenceError: settings is not defined（CDP 真机抓到）。
        const settings = getSettings();
        const agent = await ctx.agents.create({
            sessionId,
            agentOptions: {
                provider: 'st',
                maxTokens: Number(settings.maxTokens) || 4096,
                maxSteps: Number(settings.maxSteps) || 8,
            },
        });
        currentAgent = agent;
        return agent;
    }

    async function send() {
        const text = (inputEl?.value || '').trim();
        if (!text) return;

        // 生成中：普通消息进入发送队列（对齐 dsh QueueDock），不再静默丢弃；
        // 斜杠命令不排队（命令需即时执行，且多为控制类）。
        // 注意：此分支必须在 sendLock 重入检查之前——turn 进行期间 sendLock 恒为 true，
        // 若先判 sendLock 会把 busy 时的入队/命令全部挡掉（v0.11.0 真机回归抓到的 bug）。
        if (busy) {
            if (text.startsWith('/') && commandRegistry) {
                const parsed = parseCommand(text);
                if (parsed) {
                    const result = commandRegistry.execute(text);
                    inputHistory?.push(text);
                    inputEl.value = '';
                    clearDraftForSession();
                    hideCommandPopup();
                    hideMentionPopup();
                    if (result.unknown) {
                        appendMessage({ kind: 'system', tone: 'warn', content: `未知命令 /${result.name}，输入 /help 查看可用命令。` });
                    }
                    return;
                }
            }
            const { blocks } = await resolveMentions(text, mentionSources, null, { sessionQuery: ctx.sessionQuery });
            const item = sendQueue?.enqueue(text, { mentionBlocks: blocks, sessionId: currentSessionId });
            if (item) {
                inputHistory?.push(text);
                inputEl.value = '';
                clearDraftForSession();
                hideCommandPopup();
                hideMentionPopup();
                renderQueueDock();
                appendMessage({ kind: 'system', tone: 'info', content: `已加入发送队列（第 ${sendQueue.size(currentSessionId)} 条），当前生成结束后自动发送。` });
            }
            return;
        }

        // 非 busy：sendLock 仅保护「resolveMentions 异步解析期间」的重复点击重入
        if (sendLock) return;

        // 斜杠命令：在发送给 LLM 前拦截，由命令注册表执行（不进入 agent turn）
        if (text.startsWith('/') && commandRegistry) {
            const parsed = parseCommand(text);
            if (parsed) {
                const result = commandRegistry.execute(text);
                inputHistory?.push(text);
                inputEl.value = '';
                clearDraftForSession();
                hideCommandPopup();
                hideMentionPopup();
                if (result.unknown) {
                    appendMessage({ kind: 'system', tone: 'warn', content: `未知命令 /${result.name}，输入 /help 查看可用命令。` });
                }
                return;
            }
        }

        // 普通消息：先解析 @ 引用（世界书可能异步加载），再进入 agent turn
        sendLock = true;
        try {
            const { blocks } = await resolveMentions(text, mentionSources, null, { sessionQuery: ctx.sessionQuery });
            inputHistory?.push(text);
            inputEl.value = '';
            clearDraftForSession();
            hideCommandPopup();
            hideMentionPopup();
            await runUserTurn(text, { mentionBlocks: blocks });
        } finally {
            sendLock = false;
        }
    }

    /**
     * 运行一个用户 turn（send 与「编辑后重发」共用）。
     * @param {string|null} text 用户文本；appendUser=false（重新生成）时可为 null
     * @param {{appendUser?:boolean}} [opts] appendUser=false 时不重复追加 user 事件（重生成）
     */
    async function runUserTurn(text, { appendUser = true, mentionBlocks = null } = {}) {
        if (busy) return;
        if (appendUser && !String(text ?? '').trim()) return;
        if (!currentSessionId) {
            const s = ctx.sessions?.create();
            currentSessionId = s.id;
        }
        const turnSessionId = currentSessionId;
        setBusy(true);
        try {
            const agent = await ensureAgent(currentSessionId);
            // @ 引用资料：作为 system 事件注入本轮上下文（仅新发送；编辑重发/重生成不重复注入）
            if (appendUser && Array.isArray(mentionBlocks) && mentionBlocks.length) {
                const session = currentSession();
                const injection = buildMentionInjection(mentionBlocks);
                if (session && injection) {
                    session.append(SESSION_EVENTS.SYSTEM_MESSAGE, { content: injection, kind: 'mention' });
                    persistCurrentSession();
                }
            }
            const result = await agent.run(appendUser ? text : null, { appendUser });
            if (result?.aborted) {
                // 中止提示由 TURN_END 事件渲染
            } else if (!result?.ok) {
                appendMessage({ kind: 'system', tone: 'error', content: result?.error || '运行失败' });
            } else {
                // v0.58.0 楼层自动同步：开关开启时把本轮最终助手回复 best-effort 写入当前 ST 聊天。
                try { await maybeAutoSyncToStChat(result); } catch { /* 同步失败不阻断 turn */ }
            }
        } catch (err) {
            appendMessage({ kind: 'system', tone: 'error', content: String(err?.message || err) });
        } finally {
            currentAgent = null;
            setBusy(false);
            refreshSessionList(currentSessionId);
            // v0.42.0 本轮为新发送（非重生成）时，异步调度 AI 自动标题；
            // 手动锁定 / 已生成 / 失败回退均由 SessionTitleService 内部守卫，不 await、不阻塞队列续跑。
            if (appendUser && turnSessionId) {
                try { void ctx.titles?.schedule?.(turnSessionId, { userText: text }); } catch { /* 标题调度失败不阻断 */ }
            }
            try { refreshTokenMeter(); } catch { /* 用量条刷新失败不阻断 */ }
            // 当前 turn 结束：若队列有待发消息，自动续跑下一条（对齐 dsh inbox next-turn）
            if (sendQueue && sendQueue.size(currentSessionId) > 0) scheduleQueueDrain();
        }
    }

    /* ------------------------------ 消息级操作（编辑/重生成/删除） ------------------------------ */

    function currentSession() {
        return currentSessionId ? ctx.sessions?.get?.(currentSessionId) : null;
    }

    function persistCurrentSession() {
        const session = currentSession();
        if (session && ctx.persistence) {
            try { ctx.persistence.saveSession(session); } catch { /* 落盘失败不阻断 UI */ }
        }
    }

    /**
     * v0.58.0 楼层自动同步（B2）：开关开启时，把本轮助手最终回复追加到当前打开的 ST 聊天。
     * 直接复用 st_send_message 同一写入内核（push→addOneMessage→saveChat），但由用户设置开关显式授权，
     * 不走逐条审批；best-effort，失败只在面板提示，不阻断 turn。防重复 / 剥离思考区由 planStChatSync 决策。
     */
    async function maybeAutoSyncToStChat(result) {
        const settings = getSettings();
        if (!settings.stAutoSyncToChat) return;
        const host = getStHostSafe();
        const hasChat = !!host && Array.isArray(host.chat);
        const plan = planStChatSync({ settings, result, hasHost: !!host, hasChat });
        if (!plan.should) {
            if (plan.reason === 'no-chat') {
                appendMessage({ kind: 'system', tone: 'warn', content: '自动同步到酒馆：当前没有打开的角色聊天，已跳过（请先在酒馆打开目标会话）。' });
            }
            return;
        }
        try {
            const res = await appendMessageToStChat(host, { text: plan.text, role: 'assistant', save: true, scroll: true });
            if (res?.ok) {
                appendMessage({ kind: 'system', tone: 'info', content: `已自动同步到酒馆聊天第 ${res.floor} 楼（共 ${res.chatLength} 条）。` });
            } else {
                appendMessage({ kind: 'system', tone: 'warn', content: `自动同步到酒馆失败：${res?.message || res?.error || '未知错误'}` });
            }
        } catch (err) {
            appendMessage({ kind: 'system', tone: 'warn', content: `自动同步到酒馆异常：${String(err?.message || err)}` });
        }
    }

    /** /compact：真实摘要压缩当前会话（追加 compaction/summary 事件，投影时过滤旧事件）。 */
    async function compactCurrent() {
        const session = currentSession();
        if (!session) {
            appendMessage({ kind: 'system', tone: 'warn', content: '当前没有会话，无法压缩。' });
            return { ok: true };
        }
        if (busy) {
            appendMessage({ kind: 'system', tone: 'warn', content: '请先停止当前生成，再压缩历史。' });
            return { ok: true };
        }
        const settings = getSettings();
        appendMessage({ kind: 'system', tone: 'info', content: '正在压缩历史对话…' });
        try {
            const result = await compactSession(session, {
                llm: ctx.llm,
                provider: 'st',
                keepRecent: Number(settings.compactKeepRecent) || 6,
                source: 'manual',
                pruneToolResults: settings.compactPruneToolResults !== false,
                toolResultMaxChars: Number(settings.compactToolResultMaxChars) || 12000,
                imageOffload: settings.compactImageOffload !== false,
            });
            if (!result.ok) {
                if (result.reason === 'nothing-to-compact') {
                    appendMessage({ kind: 'system', tone: 'info', content: '上下文尚短（保留窗口内），暂无需压缩。' });
                } else {
                    appendMessage({ kind: 'system', tone: 'warn', content: '压缩失败：当前会话不可用。' });
                }
                return { ok: true };
            }
            persistCurrentSession();
            renderHistory(session);
            refreshSessionList(currentSessionId);
            appendMessage({
                kind: 'system', tone: 'info',
                content: `已压缩 ${result.compressedCount} 条历史事件（${result.usedLlm ? 'LLM 摘要' : '启发式摘要（模型不可用兜底）'}），摘要已注入后续上下文。`,
            });
        } catch (err) {
            appendMessage({ kind: 'system', tone: 'error', content: `压缩失败：${String(err?.message || err)}` });
        }
        return { ok: true };
    }

    /* ------------------------------ v0.11.0 助手消息反馈 ------------------------------ */

    function feedbackButtonFor(seq, rating) {
        if (!scrollEl || seq == null) return null;
        const node = scrollEl.querySelector(`.stdsh-msg-assistant[data-seq="${Number(seq)}"]`);
        return node?.querySelector(`button[data-msg-action="feedback"][data-rating="${rating}"]`) || null;
    }

    function syncFeedbackButtons(seq) {
        const rec = feedbackStore?.get?.(currentSessionId, Number(seq));
        for (const rating of ['positive', 'negative']) {
            const btn = feedbackButtonFor(seq, rating);
            if (!btn) continue;
            const active = rec?.rating === rating;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
            btn.innerHTML = active
                ? (rating === 'positive' ? MSG_ICONS.likeFill : MSG_ICONS.dislikeFill)
                : (rating === 'positive' ? MSG_ICONS.like : MSG_ICONS.dislike);
            btn.title = active
                ? (rating === 'positive' ? '取消「好的回答」标记' : '取消「有问题的回答」标记')
                : (rating === 'positive' ? '好的回答' : '有问题的回答');
        }
    }

    function openFeedbackModal(seq, rating, content) {
        if (!feedbackModalEl) return;
        feedbackTargetSeq = Number(seq);
        feedbackTargetRating = rating;
        feedbackTargetContent = String(content || '').slice(0, 4000);
        const existing = feedbackStore?.get?.(currentSessionId, feedbackTargetSeq);
        feedbackCategory = existing?.category || '';
        if (feedbackDetailEl) feedbackDetailEl.value = existing?.detail || '';
        if (feedbackCategoryEl) {
            feedbackCategoryEl.querySelectorAll('.stdsh-feedback-cat').forEach((chip) => {
                chip.classList.toggle('is-active', chip.dataset.cat === feedbackCategory);
                chip.setAttribute('aria-pressed', String(chip.dataset.cat === feedbackCategory));
            });
        }
        const titleEl = feedbackModalEl.querySelector('.stdsh-feedback-title');
        if (titleEl) titleEl.textContent = rating === 'positive' ? '这条回答好在哪里？（可选）' : '提交反馈';
        feedbackModalEl.removeAttribute('hidden');
        setTimeout(() => { try { feedbackDetailEl?.focus(); } catch { /* ignore */ } }, 50);
    }

    function closeFeedbackModal() {
        feedbackModalEl?.setAttribute('hidden', '');
        feedbackTargetSeq = null;
        feedbackTargetRating = null;
        feedbackTargetContent = '';
        feedbackCategory = '';
    }

    function submitFeedback() {
        if (feedbackTargetSeq == null || !feedbackTargetRating) { closeFeedbackModal(); return; }
        const result = feedbackStore?.submit?.(currentSessionId, feedbackTargetSeq, {
            rating: feedbackTargetRating,
            category: feedbackCategory,
            detail: feedbackDetailEl?.value || '',
            content: feedbackTargetContent,
        });
        if (result?.ok) {
            syncFeedbackButtons(feedbackTargetSeq);
            appendMessage({ kind: 'system', tone: 'info', content: '感谢你的反馈，已保存在本地。' });
        } else {
            appendMessage({ kind: 'system', tone: 'warn', content: '反馈保存失败：当前会话尚未就绪。' });
        }
        closeFeedbackModal();
    }

    function handleFeedbackClick(seq, rating, content, btn) {
        if (!feedbackStore || !currentSessionId) {
            appendMessage({ kind: 'system', tone: 'warn', content: '当前会话尚未保存，无法记录反馈。' });
            return;
        }
        const existing = feedbackStore.get(currentSessionId, seq);
        // 再次点击同一评级：取消（对齐官方 retract）
        if (existing?.rating === rating) {
            feedbackStore.retract(currentSessionId, seq);
            syncFeedbackButtons(seq);
            return;
        }
        // 未反馈或切换评级：打开弹窗（切换时预填旧详情/分类）
        openFeedbackModal(seq, rating, content);
    }

    /* ------------------------------ v0.11.0 发送队列 QueueDock ------------------------------ */

    function renderQueueDock() {
        if (!queueDockEl || !sendQueue) return;
        const items = sendQueue.list(currentSessionId);
        if (!items.length) {
            queueDockEl.hidden = true;
            queueDockEl.classList.remove('is-open');
            return;
        }
        queueDockEl.hidden = false;
        if (queueCountEl) queueCountEl.textContent = String(items.length);
        if (queueListEl) {
            queueListEl.innerHTML = items.map((it, idx) => `
                <div class="stdsh-queue-item" data-qid="${escapeHtml(it.id)}">
                    <span class="stdsh-queue-index">${idx + 1}</span>
                    <span class="stdsh-queue-text" title="${escapeHtml(it.text)}">${escapeHtml(it.text)}</span>
                    <span class="stdsh-queue-actions">
                        <button type="button" class="stdsh-queue-btn" data-qaction="front" title="立即发送" aria-label="立即发送">${MSG_ICONS.send}</button>
                        <button type="button" class="stdsh-queue-btn" data-qaction="remove" title="移出队列" aria-label="移出队列">${MSG_ICONS.close}</button>
                    </span>
                </div>`).join('');
        }
    }

    function scheduleQueueDrain() {
        if (queueDrainScheduled) return;
        queueDrainScheduled = true;
        // 等当前 turn 的 finally 把 busy 置 false 后再续跑，避免 runUserTurn 的 busy 守卫直接 return
        setTimeout(() => {
            queueDrainScheduled = false;
            drainQueue();
        }, 120);
    }

    async function drainQueue() {
        if (busy || sendLock) return;
        const item = sendQueue?.peek(currentSessionId);
        if (!item) { renderQueueDock(); return; }
        // 取出队首并立即渲染，避免重复消费
        const taken = sendQueue.take(currentSessionId);
        renderQueueDock();
        if (!taken) return;
        inputHistory?.push(taken.text);
        await runUserTurn(taken.text, { mentionBlocks: taken.mentionBlocks || null });
        // 若队列还有，runUserTurn finally 会触发 scheduleQueueDrain；此处兜底
        if (sendQueue.size(currentSessionId) > 0) scheduleQueueDrain();
    }

    async function handleQueueAction(action, qid) {
        if (!sendQueue || !qid) return;
        if (action === 'remove') {
            sendQueue.remove(qid, { sessionId: currentSessionId });
            renderQueueDock();
        } else if (action === 'front') {
            if (busy) {
                sendQueue.moveToFront(qid, { sessionId: currentSessionId });
                renderQueueDock();
                appendMessage({ kind: 'system', tone: 'info', content: '已移到队首，将在当前生成结束后优先发送。' });
            } else {
                sendQueue.moveToFront(qid, { sessionId: currentSessionId });
                renderQueueDock();
                drainQueue();
            }
        }
    }

    function clearQueueCurrent() {
        if (!sendQueue) return 0;
        const n = sendQueue.clear({ sessionId: currentSessionId });
        renderQueueDock();
        return n;
    }

    /* ------------------------------ v0.11.0 作曲家草稿 ------------------------------ */

    function restoreDraftForSession(sessionId) {
        if (!draftStore || !inputEl) return;
        draftStore.setActive(sessionId);
        const draft = draftStore.load(sessionId);
        inputEl.value = draft;
        // 恢复草稿后自适应高度（autoGrowInput 是 mount 内局部函数，这里内联等价逻辑）
        try {
            inputEl.style.height = 'auto';
            inputEl.style.height = `${Math.min(inputEl.scrollHeight, 120)}px`;
        } catch { /* ignore */ }
    }

    function persistDraftNow() {
        if (!draftStore || !inputEl || !currentSessionId) return;
        draftStore.save(currentSessionId, inputEl.value);
    }

    function clearDraftForSession(sessionId) {
        if (!draftStore) return;
        draftStore.clear(sessionId || currentSessionId);
    }

    /** 进入用户消息内联编辑态（气泡替换为 textarea + 保存/取消）。 */
    function startEditUserMessage(seq, originalText) {
        if (busy) {
            appendMessage({ kind: 'system', tone: 'warn', content: '请先停止当前生成，再编辑消息。' });
            return;
        }
        const node = scrollEl?.querySelector(`.stdsh-msg-user[data-seq="${Number(seq)}"]`);
        if (!node || node.querySelector('.stdsh-msg-edit')) return;
        const bubble = node.querySelector('.stdsh-bubble');
        if (!bubble) return;
        const edit = h('div', 'stdsh-msg-edit');
        const ta = document.createElement('textarea');
        ta.className = 'stdsh-msg-edit-input';
        ta.rows = 3;
        ta.value = String(originalText ?? '');
        ta.setAttribute('aria-label', '编辑消息');
        const actions = h('div', 'stdsh-msg-edit-actions');
        const cancelBtn = h('button', 'stdsh-btn', '取消');
        cancelBtn.type = 'button';
        cancelBtn.dataset.editAction = 'cancel';
        const saveBtn = h('button', 'stdsh-btn primary', '保存并发送');
        saveBtn.type = 'button';
        saveBtn.dataset.editAction = 'save';
        actions.append(cancelBtn, saveBtn);
        edit.append(ta, actions);
        bubble.style.display = 'none';
        node.insertBefore(edit, node.querySelector('.stdsh-msg-actions'));
        setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);

        let composing = false;
        ta.addEventListener('compositionstart', () => { composing = true; });
        ta.addEventListener('compositionend', () => { composing = false; });
        ta.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !composing && !e.isComposing) {
                e.preventDefault();
                saveBtn.click();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelBtn.click();
            }
        });
        cancelBtn.addEventListener('click', () => {
            // 取消：重渲染当前会话，恢复原始气泡
            const session = currentSession();
            if (session) renderHistory(session);
        });
        saveBtn.addEventListener('click', async () => {
            const next = ta.value.trim();
            if (!next) { ta.focus(); return; }
            await resendUserMessage(Number(seq), next);
        });
    }

    /** 编辑用户消息后重发：截断旧 user 及其后事件，再以新文本跑 turn。 */
    async function resendUserMessage(seq, text) {
        if (busy) return;
        const session = currentSession();
        if (!session) return;
        session.truncateFromSeq(Number(seq), { includeAnchor: false });
        persistCurrentSession();
        renderHistory(session);
        await runUserTurn(text);
    }

    /** 重新生成助手回复：保留触发它的 user 消息，删除其后的 assistant/tool 事件后重跑。 */
    async function regenerateAssistant(seq) {
        if (busy) {
            appendMessage({ kind: 'system', tone: 'warn', content: '请先停止当前生成，再重新生成。' });
            return;
        }
        const session = currentSession();
        if (!session) return;
        const userSeq = session.lastUserSeqBefore(Number(seq));
        if (userSeq == null) {
            appendMessage({ kind: 'system', tone: 'warn', content: '找不到对应的用户消息，无法重新生成。' });
            return;
        }
        const ok = window.confirm?.('将删除该回复及其后的对话，并基于上一条用户消息重新生成。继续？');
        if (!ok) return;
        session.truncateFromSeq(userSeq, { includeAnchor: true });
        persistCurrentSession();
        renderHistory(session);
        await runUserTurn(null, { appendUser: false });
    }

    /** 删除单条消息（物理移除事件并重渲染）。 */
    async function deleteMessage(seq) {
        if (busy) {
            appendMessage({ kind: 'system', tone: 'warn', content: '生成进行中，请先停止后再删除消息。' });
            return;
        }
        const session = currentSession();
        if (!session) return;
        const ok = window.confirm?.('确定删除这条消息吗？此操作不可恢复。');
        if (!ok) return;
        if (session.removeEvent(Number(seq))) {
            persistCurrentSession();
            renderHistory(session);
            refreshSessionList(currentSessionId);
        }
    }

    /** 命令用：重新生成最后一条助手消息。 */
    function regenerateLast() {
        const session = currentSession();
        if (!session) return { ok: false, message: '当前没有会话。' };
        let lastAssistantSeq = null;
        for (const e of session.events) {
            if (e.type === SESSION_EVENTS.ASSISTANT_MESSAGE && String(e.data?.content || '').trim()) lastAssistantSeq = e.seq;
        }
        if (lastAssistantSeq == null) return { ok: false, message: '当前没有可重新生成的助手回复。' };
        regenerateAssistant(lastAssistantSeq);
        return { ok: true, message: '正在重新生成…' };
    }

    /** 命令用：编辑最后一条用户消息（进入内联编辑态）。 */
    function editLastUser() {
        const session = currentSession();
        if (!session) return { ok: false, message: '当前没有会话。' };
        let lastUser = null;
        for (const e of session.events) {
            if (e.type === SESSION_EVENTS.USER_MESSAGE) lastUser = e;
        }
        if (!lastUser) return { ok: false, message: '当前没有可编辑的用户消息。' };
        startEditUserMessage(lastUser.seq, String(lastUser.data?.content ?? ''));
        return { ok: true, message: '已进入编辑态。' };
    }

    /* ------------------------------ 事件订阅 ------------------------------ */

    function bindEvents() {
        const onSessionEvent = (session, event) => {
            // 只渲染当前会话；其他会话（如自检）不进对话流
            if (currentSessionId && session?.id !== currentSessionId) return;
            const d = event.data || {};
            switch (event.type) {
                case SESSION_EVENTS.USER_MESSAGE:
                    // 必须透传数字 seq：消息操作（编辑/删除）委托依赖节点 data-seq 定位事件
                    appendMessage({ kind: 'user', id: `u_${event.seq}`, seq: event.seq, content: String(d.content ?? '') });
                    break;
                case SESSION_EVENTS.ASSISTANT_MESSAGE: {
                    // 持久消息到达：移除打字机临时气泡，由正式气泡接管（内容一致，无跳变）
                    finishStreaming();
                    if (d.content && String(d.content).trim()) {
                        appendMessage({ kind: 'assistant', id: `a_${event.seq}`, seq: event.seq, content: String(d.content) });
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
                case SESSION_EVENTS.COMPACTION_END:
                    // 自动压缩在 turn 中完成：提示 + 防抖重绘压缩卡片 + 刷新用量条/会话列表。
                    if (d.ok && d.source === 'auto') {
                        appendMessage({
                            kind: 'system', tone: 'info',
                            content: `上下文超阈值，已自动压缩 ${Number(d.compressedCount) || 0} 条历史事件`
                                + `${d.prunedCharsRemoved ? `，裁剪工具结果约 ${d.prunedCharsRemoved} 字符` : ''}`
                                + `${d.offloadedImages ? `，图片转占位 ${d.offloadedImages} 张` : ''}。`,
                        });
                        scheduleRenderHistory();
                        refreshSessionList(currentSessionId);
                    }
                    break;
                case SESSION_EVENTS.PLAN_MODE:
                    // 计划模式开关实时变化（/plan、模型弹窗、exit_plan_mode 批准退出）：刷新横幅与勾选。
                    refreshPlanModeUI();
                    break;
                default:
                    break;
            }
            scheduleTokenMeterRefresh();
        };
        const onApprovalRequest = (req) => renderApprovalCard(req);
        const onApprovalResolved = ({ requestId }) => {
            const node = approvalCardEls.get(requestId);
            // 用户在卡片上点击决策时，点击回调已把卡片更新为「已允许/已拒绝」并保留；
            // 仅外部取消（如 turn 中止 cancelAll）才移除卡片。
            if (node && node.dataset.localResolved === '1') return;
            removeApprovalCard(requestId);
        };

        const onQuestionRequest = (req) => renderQuestionCard(req);
        const onQuestionResolved = ({ requestId } = {}) => {
            const node = questionCardEls.get(requestId);
            // 本地点击提交/跳过/取消时已把卡片更新为结果并保留；仅外部取消/超时/无 UI 才移除。
            if (node && node.dataset.localResolved === '1') return;
            removeQuestionCard(requestId);
        };

        const onActionRequest = (req) => renderActionCard(req);
        const onActionResolved = ({ requestId } = {}) => {
            const node = actionCardEls.get(requestId);
            // 本地点击动作/跳过时已更新卡片并保留；仅外部取消/超时/无 UI 才移除。
            if (node && node.dataset.localResolved === '1') return;
            removeActionCard(requestId);
        };

        const onTodoChanged = ({ session } = {}) => {
            if (currentSessionId && session?.id !== currentSessionId) return;
            const cur = ctx.sessions?.get?.(currentSessionId) || session;
            renderTodoPanel(cur);
        };
        // 消息级操作委托（复制/编辑/重生成/删除）
        scrollEl?.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-msg-action]');
            if (!btn || !scrollEl.contains(btn)) return;
            const msgNode = btn.closest('.stdsh-msg');
            const seq = msgNode?.dataset?.seq;
            const action = btn.dataset.msgAction;
            if (action === 'copy') {
                const text = msgNode?.dataset?.content ?? '';
                copyText(text, btn);
            } else if (action === 'edit') {
                if (seq != null) startEditUserMessage(Number(seq), msgNode?.dataset?.content ?? '');
            } else if (action === 'regenerate') {
                if (seq != null) regenerateAssistant(Number(seq));
            } else if (action === 'delete') {
                if (seq != null) deleteMessage(Number(seq));
            } else if (action === 'feedback') {
                if (seq != null) handleFeedbackClick(Number(seq), btn.dataset.rating, msgNode?.dataset?.content ?? '', btn);
            }
        });

        ctx.on(SESSION_EVENTS.SESSION_EVENT, onSessionEvent);
        ctx.on(APPROVAL_EVENTS.APPROVAL_REQUEST, onApprovalRequest);
        ctx.on(APPROVAL_EVENTS.APPROVAL_RESOLVED, onApprovalResolved);
        ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, onQuestionRequest);
        ctx.on(USER_QUESTIONS_EVENTS.QUESTIONS_RESOLVED, onQuestionResolved);
        ctx.on(ACTION_CARDS_EVENTS.CARD_REQUEST, onActionRequest);
        ctx.on(ACTION_CARDS_EVENTS.CARD_RESOLVED, onActionResolved);
        ctx.on(TODO_EVENTS.TODO_CHANGED, onTodoChanged);
        ctx.on(AGENT_EVENTS.AGENT_STREAM, onStreamEvent);
        const onSessionTitle = () => { try { refreshSessionList(currentSessionId); } catch { /* 标题刷新失败不阻断 */ } };
        ctx.on(SESSION_EVENTS.SESSION_TITLE, onSessionTitle);
        unsubscribers.push(() => ctx.off(SESSION_EVENTS.SESSION_EVENT, onSessionEvent));
        unsubscribers.push(() => ctx.off(APPROVAL_EVENTS.APPROVAL_REQUEST, onApprovalRequest));
        unsubscribers.push(() => ctx.off(APPROVAL_EVENTS.APPROVAL_RESOLVED, onApprovalResolved));
        unsubscribers.push(() => ctx.off(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, onQuestionRequest));
        unsubscribers.push(() => ctx.off(USER_QUESTIONS_EVENTS.QUESTIONS_RESOLVED, onQuestionResolved));
        unsubscribers.push(() => ctx.off(ACTION_CARDS_EVENTS.CARD_REQUEST, onActionRequest));
        unsubscribers.push(() => ctx.off(ACTION_CARDS_EVENTS.CARD_RESOLVED, onActionResolved));
        unsubscribers.push(() => ctx.off(TODO_EVENTS.TODO_CHANGED, onTodoChanged));
        unsubscribers.push(() => ctx.off(AGENT_EVENTS.AGENT_STREAM, onStreamEvent));
        unsubscribers.push(() => ctx.off(SESSION_EVENTS.SESSION_TITLE, onSessionTitle));
    }

    /* ------------------------------ 挂载 ------------------------------ */

    function mount(container) {
        root = h('div', 'stdsh-chat');
        root.innerHTML = `
            <div class="stdsh-session-bar">
                <button type="button" class="stdsh-icon-btn stdsh-session-drawer-btn" id="stdsh-session-drawer-btn" title="会话列表" aria-label="打开会话列表">
                    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
                    <span class="stdsh-session-count" id="stdsh-session-count">0</span>
                </button>
                <button type="button" class="stdsh-session-current" id="stdsh-session-current" title="点击重命名当前会话">
                    <span class="stdsh-session-title" id="stdsh-session-title">新会话</span>
                    <svg class="stdsh-session-title-edit" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                </button>
                <button type="button" class="stdsh-icon-btn" id="stdsh-new-session" title="新建会话" aria-label="新建会话">＋</button>
            </div>
            <div class="stdsh-st-bar" id="stdsh-st-bar" hidden>
                <button type="button" class="stdsh-st-pill" id="stdsh-st-pill" title="查看酒馆宿主状态" aria-haspopup="true" aria-expanded="false">
                    <span class="stdsh-st-dot" id="stdsh-st-dot" data-state="off"></span>
                    <span class="stdsh-st-label" id="stdsh-st-label">酒馆未连接</span>
                    <svg class="stdsh-st-caret" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
                </button>
                <div class="stdsh-st-popover" id="stdsh-st-popover" hidden role="dialog" aria-label="酒馆宿主状态">
                    <div class="stdsh-st-pop-head">
                        <span class="stdsh-st-pop-title">酒馆宿主状态</span>
                        <button type="button" class="stdsh-icon-btn" id="stdsh-st-pop-close" title="关闭" aria-label="关闭">✕</button>
                    </div>
                    <div class="stdsh-st-pop-body" id="stdsh-st-pop-body"></div>
                    <div class="stdsh-st-macro">
                        <input type="text" class="stdsh-st-macro-input" id="stdsh-st-macro-input" placeholder="宏预览，如 {{char}} 你好" aria-label="宏预览输入">
                        <button type="button" class="stdsh-btn" id="stdsh-st-macro-run">替换</button>
                    </div>
                    <div class="stdsh-st-macro-out" id="stdsh-st-macro-out" hidden></div>
                    <div class="stdsh-st-pop-actions">
                        <button type="button" class="stdsh-btn" id="stdsh-st-refresh">刷新状态</button>
                        <button type="button" class="stdsh-btn" id="stdsh-st-export">导出当前聊天</button>
                    </div>
                </div>
            </div>
            <div class="stdsh-token-meter" id="stdsh-token-meter" hidden>
                <button type="button" class="stdsh-token-meter-head" id="stdsh-token-meter-toggle" aria-expanded="false" title="查看上下文用量">
                    <span class="stdsh-token-meter-label">上下文</span>
                    <span class="stdsh-token-meter-track"><span class="stdsh-token-meter-fill" id="stdsh-token-meter-fill"></span></span>
                    <span class="stdsh-token-meter-text" id="stdsh-token-meter-text">–</span>
                </button>
                <div class="stdsh-token-meter-detail" id="stdsh-token-meter-detail" hidden>
                    <div class="stdsh-token-meter-grid">
                        <div class="stdsh-token-meter-cell"><span>已用</span><b id="stdsh-token-meter-used">–</b></div>
                        <div class="stdsh-token-meter-cell"><span>窗口</span><b id="stdsh-token-meter-window">–</b></div>
                        <div class="stdsh-token-meter-cell"><span>剩余</span><b id="stdsh-token-meter-remaining">–</b></div>
                        <div class="stdsh-token-meter-cell"><span>来源</span><b id="stdsh-token-meter-source">–</b></div>
                    </div>
                    <div class="stdsh-token-meter-advice" id="stdsh-token-meter-advice"></div>
                    <label class="stdsh-token-meter-window-edit">模型上下文窗口（0=自动读取 / 未知按 32k 估算）
                        <input type="number" id="stdsh-token-meter-window-input" min="0" step="1024" inputmode="numeric" placeholder="自动">
                    </label>
                    <div class="stdsh-compact-controls">
                        <label class="stdsh-compact-check"><input type="checkbox" id="stdsh-compact-auto"> 超阈值自动压缩</label>
                        <label class="stdsh-compact-check">触发阈值
                            <select id="stdsh-compact-ratio">
                                <option value="0.8">80%</option>
                                <option value="0.85">85%</option>
                                <option value="0.9" selected>90%</option>
                                <option value="0.95">95%</option>
                            </select>
                        </label>
                        <label class="stdsh-compact-check"><input type="checkbox" id="stdsh-compact-prune"> 裁剪长工具结果</label>
                        <label class="stdsh-compact-check"><input type="checkbox" id="stdsh-compact-image"> 图片转占位</label>
                        <button type="button" class="stdsh-compact-now" id="stdsh-compact-now">立即压缩</button>
                    </div>
                </div>
            </div>
            <div class="stdsh-plan-banner" id="stdsh-plan-banner" hidden>
                <span class="stdsh-plan-banner-icon">📋</span>
                <span class="stdsh-plan-banner-text">计划模式进行中 · 模型仅规划与只读勘察，提交计划经你批准后才会执行</span>
                <button type="button" class="stdsh-plan-banner-exit" id="stdsh-plan-banner-exit">退出计划模式</button>
            </div>
            <div class="stdsh-chat-scroll" id="stdsh-chat-scroll" aria-live="polite"></div>
            <div class="stdsh-session-drawer-mask" id="stdsh-session-drawer-mask" hidden></div>
            <aside class="stdsh-session-drawer" id="stdsh-session-drawer" role="dialog" aria-label="会话管理" hidden>
                <div class="stdsh-drawer-head">
                    <span class="stdsh-drawer-title">会话</span>
                    <button type="button" class="stdsh-icon-btn" id="stdsh-drawer-close" title="关闭" aria-label="关闭会话列表">✕</button>
                </div>
                <div class="stdsh-drawer-search">
                    <svg class="stdsh-drawer-search-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                    <input type="search" class="stdsh-drawer-search-input" id="stdsh-session-search" placeholder="搜索标题或内容…" aria-label="搜索会话">
                    <label class="stdsh-drawer-archived-toggle">
                        <input type="checkbox" id="stdsh-session-show-archived"> 归档
                    </label>
                </div>
                <div class="stdsh-drawer-new">
                    <button type="button" class="stdsh-btn primary stdsh-drawer-new-btn" id="stdsh-drawer-new">＋ 新建会话</button>
                </div>
                <div class="stdsh-session-list" id="stdsh-session-list"></div>
            </aside>
            <div class="stdsh-modal-mask" id="stdsh-rename-modal" hidden>
                <div class="stdsh-modal" role="dialog" aria-modal="true" aria-label="重命名会话">
                    <div class="stdsh-modal-title">重命名会话</div>
                    <input type="text" class="stdsh-modal-input" id="stdsh-rename-input" maxlength="80" placeholder="输入新标题" aria-label="会话新标题">
                    <div class="stdsh-modal-actions">
                        <button type="button" class="stdsh-btn" id="stdsh-rename-cancel">取消</button>
                        <button type="button" class="stdsh-btn primary" id="stdsh-rename-confirm">保存</button>
                    </div>
                </div>
            </div>
            <div class="stdsh-modal-mask" id="stdsh-model-modal" hidden>
                <div class="stdsh-model-sheet" role="dialog" aria-modal="true" aria-label="模型与生成设置">
                    <div class="stdsh-model-head">
                        <span class="stdsh-model-title">模型与生成设置</span>
                        <button type="button" class="stdsh-icon-btn" id="stdsh-model-close" title="关闭" aria-label="关闭模型设置">✕</button>
                    </div>
                    <div class="stdsh-model-field" id="stdsh-model-st-field">
                        <label class="stdsh-model-field-label">当前酒馆模型
                            <span class="stdsh-model-current" id="stdsh-model-current-name">读取中…</span>
                        </label>
                        <label class="stdsh-model-field-label">单次生成上限 maxTokens
                            <input type="number" class="stdsh-model-input" id="stdsh-model-maxtokens" min="256" max="65536" step="256" inputmode="numeric">
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-usepreset">
                            <span>读取当前预设（原生完整管线：应用当前预设的提示词模板 / 采样 / 角色 / 世界书，无需酒馆助手；请求层非流式）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-tavern-helper">
                            <span>酒馆助手增强通道（可选：需安装 JS-Slash-Runner；真流式 + 结构化隔离，失败可关闭回退原生完整管线）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-stream">
                            <span>流式输出（酒馆助手通道为真请求流；原生完整 / 纯净通道请求层非流式，此开关仅控制本地逐字动画）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-intent">
                            <span>意图先行（回复前先输出「意图分析 / 执行计划」，并在对话中折叠为思考卡）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-autotitle">
                            <span>AI 自动标题（首条消息后经当前通道生成 ≤20 字会话标题；手动重命名后锁定，生成失败自动回退首条消息摘要）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-plan">
                            <span>计划模式（仅规划与只读勘察，模型提交完整计划经你批准后才执行；激活后输入框上方显示横幅，也可用 /plan 切换）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-subagent">
                            <span>子代理委派（允许模型用 subagent 工具派生独立上下文的子代理并行处理子任务；子代理权限固定，需审批的写操作自动拒绝）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-skills">
                            <span>技能系统（模型可经 skill 工具按名加载酒馆创作规范与 ST DSH 工作流技能；目录渐进披露，关闭后不注入技能目录）</span>
                        </label>
                        <label class="stdsh-model-check">
                            <input type="checkbox" id="stdsh-model-repeat-guard">
                            <span>重复调用护栏（模型用完全相同参数连续重复调用同一工具时，下一步注入温和 / 详细提醒；只提醒不阻断，默认阈值 3,5,8）</span>
                        </label>
                        <div class="stdsh-model-field" id="stdsh-repeat-threshold-field">
                            <label class="stdsh-model-field-label">重复提醒阈值（逗号分隔整数，≥2，如 3,5,8；首档温和、后续详细）
                                <input type="text" class="stdsh-model-input" id="stdsh-model-repeat-thresholds" inputmode="numeric" placeholder="3,5,8" autocomplete="off">
                            </label>
                        </div>
                        <div class="stdsh-model-field stdsh-autosync-field" id="stdsh-autosync-field">
                            <label class="stdsh-model-check">
                                <input type="checkbox" id="stdsh-model-autosync">
                                <span>自动同步到酒馆楼层（每轮助手最终回复自动追加到当前打开的酒馆聊天，等同自动执行 st_send_message；<b>高危写操作，默认关闭</b>。仅写当前聊天、只写助手回复，失败不影响对话）</span>
                            </label>
                            <div class="stdsh-autosync-sub" id="stdsh-autosync-subfield">
                                <label class="stdsh-model-check">
                                    <input type="checkbox" id="stdsh-model-autosync-skipmanual">
                                    <span>本轮已主动调用 st_send_message 成功时不重复写入（防止重复楼层）</span>
                                </label>
                                <label class="stdsh-model-check">
                                    <input type="checkbox" id="stdsh-model-autosync-stripintent">
                                    <span>写入前剥离「意图分析 / 执行计划」思考区，只同步最终正文</span>
                                </label>
                            </div>
                            <div class="stdsh-perm-warn" id="stdsh-autosync-warn" hidden>⚠ 开启后，助手每轮回复都会自动追加为当前酒馆聊天的新楼层并保存，无需逐条审批。请确认当前打开的是目标角色聊天；可随时关闭。</div>
                        </div>
                        <div class="stdsh-model-field stdsh-spill-field" id="stdsh-spill-field">
                            <label class="stdsh-model-check">
                                <input type="checkbox" id="stdsh-model-spill">
                                <span>大工具结果溢出到本地存储（超长工具输出自动存入浏览器 IndexedDB，会话只保留首尾预览与 locator，防止 localStorage 被撑爆；模型可用 spill_read 读回全文）</span>
                            </label>
                            <div class="stdsh-spill-sub" id="stdsh-spill-subfield">
                                <label class="stdsh-model-field-label">触发阈值（字符，超过即溢出）
                                    <input type="number" class="stdsh-model-input" id="stdsh-model-spill-maxchars" min="1000" max="200000" step="500" inputmode="numeric">
                                </label>
                                <label class="stdsh-model-field-label">spill_read 单次读回上限（字符）
                                    <input type="number" class="stdsh-model-input" id="stdsh-model-spill-readmax" min="1000" max="200000" step="500" inputmode="numeric">
                                </label>
                                <label class="stdsh-model-check">
                                    <input type="checkbox" id="stdsh-model-spill-delete">
                                    <span>删除会话时一并清理其本地溢出内容</span>
                                </label>
                                <label class="stdsh-model-check">
                                    <input type="checkbox" id="stdsh-model-spill-redact">
                                    <span>spill_read 读回时对明显密钥（sk- / Bearer / api_key 等）脱敏</span>
                                </label>
                            </div>
                        </div>
                        <div class="stdsh-model-field stdsh-perm-field">
                            <label class="stdsh-model-field-label">工具权限模式
                                <span class="stdsh-perm-current" id="stdsh-perm-current">标准</span>
                            </label>
                            <div class="stdsh-perm-seg" role="radiogroup" aria-label="工具权限模式">
                                <button type="button" class="stdsh-perm-opt" data-perm="safe" role="radio" aria-checked="false">
                                    <span class="stdsh-perm-opt-label">保守</span>
                                    <span class="stdsh-perm-opt-desc">低危也确认</span>
                                </button>
                                <button type="button" class="stdsh-perm-opt" data-perm="standard" role="radio" aria-checked="false">
                                    <span class="stdsh-perm-opt-label">标准</span>
                                    <span class="stdsh-perm-opt-desc">低危自动·高危确认</span>
                                </button>
                                <button type="button" class="stdsh-perm-opt stdsh-perm-opt-danger" data-perm="full" role="radio" aria-checked="false">
                                    <span class="stdsh-perm-opt-label">全自动</span>
                                    <span class="stdsh-perm-opt-desc">全部自动·高危审计</span>
                                </button>
                            </div>
                            <label class="stdsh-model-check">
                                <input type="checkbox" id="stdsh-perm-session-only">
                                <span>仅对当前会话覆盖（不改变全局默认；取消勾选即恢复全局模式）</span>
                            </label>
                            <div class="stdsh-perm-warn" id="stdsh-perm-warn" hidden>⚠ 全自动模式：模型可不经确认执行高危工具（写文件 / 执行命令 / 改设置等）。本扩展运行在酒馆页面内，<b>没有操作系统级沙箱</b>；审计仅记录、不拦截，风险由你承担。</div>
                            <div class="stdsh-perm-audit-head">
                                <button type="button" class="stdsh-btn stdsh-perm-audit-toggle" id="stdsh-perm-audit-toggle">查看最近审计</button>
                                <span class="stdsh-perm-audit-count" id="stdsh-perm-audit-count"></span>
                            </div>
                            <div class="stdsh-perm-audit" id="stdsh-perm-audit" hidden></div>
                        </div>
                        <p class="stdsh-hint">默认「读取当前预设」走 ST 原生完整预设管线 generateQuietPrompt（真正套用当前预设的提示词模板 / 采样 / 角色 / 世界书，不依赖酒馆助手，请求层非流式）；关闭它则走纯净 generateRaw（只发插件协议与历史，不套预设模板）。勾选「酒馆助手增强通道」且已装 JS-Slash-Runner 时改用酒馆助手 generate（真流式 / 结构化隔离）。若提示 reasoning_content / 模型退役 / Gone，请在酒馆「API 连接」更换模型。</p>
                    </div>
                    <div class="stdsh-model-actions">
                        <button type="button" class="stdsh-btn" id="stdsh-model-plugins" title="管理第三方工具插件（安装 / 热重载 / 启停 / 卸载）">🧩 工具插件</button>
                        <button type="button" class="stdsh-btn" id="stdsh-model-mcp" title="管理 MCP 服务器（Streamable HTTP 连接 / 工具桥接）">🔌 MCP 服务器</button>
                        <button type="button" class="stdsh-btn" id="stdsh-model-web" title="联网工具设置（网页抓取 / 网络搜索，ST 代理优先）">🌐 联网</button>
                        <button type="button" class="stdsh-btn" id="stdsh-model-timeline" title="轨迹时间线（会话事件折叠 / 过滤 / 回放）">🕒 轨迹</button>
                        <button type="button" class="stdsh-btn" id="stdsh-model-goal" title="长期目标（跨 turn 目标状态机 / 轮次预算 / 暂停继续完成）">🎯 目标</button>
                        <button type="button" class="stdsh-btn primary" id="stdsh-model-done">完成</button>
                    </div>
                </div>
            </div>
            <div class="stdsh-todo-panel" id="stdsh-todo-panel" hidden>
                <div class="stdsh-todo-head">
                    <span class="stdsh-todo-title">📋 任务清单</span>
                    <span class="stdsh-todo-progress" id="stdsh-todo-progress"></span>
                    <button type="button" class="stdsh-todo-clear" id="stdsh-todo-clear" title="清空清单">清空</button>
                </div>
                <div class="stdsh-todo-bar"><span class="stdsh-todo-bar-fill" id="stdsh-todo-bar-fill"></span></div>
                <div class="stdsh-todo-list" id="stdsh-todo-list"></div>
            </div>
            <div class="stdsh-modal-mask" id="stdsh-feedback-modal" hidden>
                <div class="stdsh-feedback-sheet" role="dialog" aria-modal="true" aria-label="提交反馈">
                    <div class="stdsh-feedback-head">
                        <span class="stdsh-feedback-title">提交反馈</span>
                        <button type="button" class="stdsh-icon-btn" id="stdsh-feedback-close" title="关闭" aria-label="关闭反馈">✕</button>
                    </div>
                    <div class="stdsh-feedback-cats" id="stdsh-feedback-cats">
                        ${FEEDBACK_CATEGORIES.map((c) => `<button type="button" class="stdsh-feedback-cat" data-cat="${c.id}" aria-pressed="false">${c.label}</button>`).join('')}
                    </div>
                    <textarea class="stdsh-feedback-detail" id="stdsh-feedback-detail" rows="4" maxlength="2000" placeholder="补充具体问题或建议（可选）。反馈仅保存在本浏览器本地。" aria-label="反馈详情"></textarea>
                    <div class="stdsh-feedback-actions">
                        <button type="button" class="stdsh-btn" id="stdsh-feedback-cancel">取消</button>
                        <button type="button" class="stdsh-btn primary" id="stdsh-feedback-submit">提交反馈</button>
                    </div>
                </div>
            </div>
            <div class="stdsh-queue-dock" id="stdsh-queue-dock" hidden>
                <div class="stdsh-queue-head">
                    <span class="stdsh-queue-title">${MSG_ICONS.queue} 发送队列 <span class="stdsh-queue-count" id="stdsh-queue-count">0</span></span>
                    <button type="button" class="stdsh-queue-clear" id="stdsh-queue-clear" title="清空队列">清空</button>
                </div>
                <div class="stdsh-queue-list" id="stdsh-queue-list"></div>
            </div>
            <div class="stdsh-composer">
                <div class="stdsh-cmd-popup" id="stdsh-cmd-popup" hidden></div>
                <div class="stdsh-mention-popup" id="stdsh-mention-popup" hidden></div>
                <div class="stdsh-composer-card">
                    <textarea id="stdsh-chat-input" class="stdsh-chat-input" rows="1"
                        placeholder="发消息…  Enter 发送 / Shift+Enter 换行" aria-label="对话输入"></textarea>
                    <div class="stdsh-composer-row">
                        <div class="stdsh-composer-tools">
                            <button type="button" class="stdsh-composer-tool" id="stdsh-chat-command" title="斜杠命令" aria-label="斜杠命令">/</button>
                            <button type="button" class="stdsh-composer-tool" id="stdsh-chat-mention" title="引用角色卡 / 世界书（@）" aria-label="引用角色卡或世界书">@</button>
                            <button type="button" class="stdsh-composer-tool stdsh-composer-model" id="stdsh-chat-model" title="模型与生成设置" aria-label="模型与生成设置">
                                <span class="stdsh-model-pill">st</span>
                                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
                            </button>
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
        newSessionBtn = root.querySelector('#stdsh-new-session');
        sessionTitleEl = root.querySelector('#stdsh-session-title');
        sessionDrawerEl = root.querySelector('#stdsh-session-drawer');
        sessionListEl = root.querySelector('#stdsh-session-list');
        sessionSearchEl = root.querySelector('#stdsh-session-search');
        sessionShowArchivedEl = root.querySelector('#stdsh-session-show-archived');
        sessionCountEl = root.querySelector('#stdsh-session-count');
        sessionDrawerBtn = root.querySelector('#stdsh-session-drawer-btn');
        stBarEl = root.querySelector('#stdsh-st-bar');
        stPillEl = root.querySelector('#stdsh-st-pill');
        stLabelEl = root.querySelector('#stdsh-st-label');
        stDotEl = root.querySelector('#stdsh-st-dot');
        stPopEl = root.querySelector('#stdsh-st-popover');
        stPopBodyEl = root.querySelector('#stdsh-st-pop-body');
        stMacroInputEl = root.querySelector('#stdsh-st-macro-input');
        stMacroOutEl = root.querySelector('#stdsh-st-macro-out');
        renameModalEl = root.querySelector('#stdsh-rename-modal');
        renameInputEl = root.querySelector('#stdsh-rename-input');
        modelModalEl = root.querySelector('#stdsh-model-modal');
        modelMaxTokensEl = root.querySelector('#stdsh-model-maxtokens');
        modelCurrentNameEl = root.querySelector('#stdsh-model-current-name');
        modelUsePresetEl = root.querySelector('#stdsh-model-usepreset');
        modelTavernHelperEl = root.querySelector('#stdsh-model-tavern-helper');
        modelStreamEl = root.querySelector('#stdsh-model-stream');
        modelIntentEl = root.querySelector('#stdsh-model-intent');
        modelAutoTitleEl = root.querySelector('#stdsh-model-autotitle');
        modelAutoSyncEl = root.querySelector('#stdsh-model-autosync');
        modelAutoSyncSkipEl = root.querySelector('#stdsh-model-autosync-skipmanual');
        modelAutoSyncStripEl = root.querySelector('#stdsh-model-autosync-stripintent');
        modelAutoSyncSubEl = root.querySelector('#stdsh-autosync-subfield');
        modelAutoSyncWarnEl = root.querySelector('#stdsh-autosync-warn');
        modelSpillEl = root.querySelector('#stdsh-model-spill');
        modelSpillMaxCharsEl = root.querySelector('#stdsh-model-spill-maxchars');
        modelSpillReadMaxEl = root.querySelector('#stdsh-model-spill-readmax');
        modelSpillDeleteEl = root.querySelector('#stdsh-model-spill-delete');
        modelSpillRedactEl = root.querySelector('#stdsh-model-spill-redact');
        modelSpillSubEl = root.querySelector('#stdsh-spill-subfield');
        modelRepeatGuardEl = root.querySelector('#stdsh-model-repeat-guard');
        modelRepeatThresholdsEl = root.querySelector('#stdsh-model-repeat-thresholds');
        modelPermCurrentEl = root.querySelector('#stdsh-perm-current');
        modelPermSessionOnlyEl = root.querySelector('#stdsh-perm-session-only');
        modelPermWarnEl = root.querySelector('#stdsh-perm-warn');
        modelPermAuditToggleEl = root.querySelector('#stdsh-perm-audit-toggle');
        modelPermAuditEl = root.querySelector('#stdsh-perm-audit');
        modelPermAuditCountEl = root.querySelector('#stdsh-perm-audit-count');
        tokenMeterEl = root.querySelector('#stdsh-token-meter');
        tokenMeterFillEl = root.querySelector('#stdsh-token-meter-fill');
        tokenMeterTextEl = root.querySelector('#stdsh-token-meter-text');
        tokenMeterDetailEl = root.querySelector('#stdsh-token-meter-detail');
        tokenMeterUsedEl = root.querySelector('#stdsh-token-meter-used');
        tokenMeterWindowEl = root.querySelector('#stdsh-token-meter-window');
        tokenMeterRemainingEl = root.querySelector('#stdsh-token-meter-remaining');
        tokenMeterSourceEl = root.querySelector('#stdsh-token-meter-source');
        tokenMeterAdviceEl = root.querySelector('#stdsh-token-meter-advice');
        tokenMeterWindowInputEl = root.querySelector('#stdsh-token-meter-window-input');
        tokenMeterToggleEl = root.querySelector('#stdsh-token-meter-toggle');
        compactAutoEl = root.querySelector('#stdsh-compact-auto');
        compactRatioEl = root.querySelector('#stdsh-compact-ratio');
        compactPruneEl = root.querySelector('#stdsh-compact-prune');
        compactImageEl = root.querySelector('#stdsh-compact-image');
        compactNowEl = root.querySelector('#stdsh-compact-now');
        planBannerEl = root.querySelector('#stdsh-plan-banner');
        planBannerExitEl = root.querySelector('#stdsh-plan-banner-exit');
        modelPlanEl = root.querySelector('#stdsh-model-plan');
        modelSubagentEl = root.querySelector('#stdsh-model-subagent');
        modelSkillsEl = root.querySelector('#stdsh-model-skills');
        modelComposerBtn = root.querySelector('#stdsh-chat-model');
        todoPanelEl = root.querySelector('#stdsh-todo-panel');
        todoListEl = root.querySelector('#stdsh-todo-list');
        todoProgressEl = root.querySelector('#stdsh-todo-progress');
        cmdPopupEl = root.querySelector('#stdsh-cmd-popup');
        mentionPopupEl = root.querySelector('#stdsh-mention-popup');
        mentionToolBtn = root.querySelector('#stdsh-chat-mention');
        queueDockEl = root.querySelector('#stdsh-queue-dock');
        queueListEl = root.querySelector('#stdsh-queue-list');
        queueCountEl = root.querySelector('#stdsh-queue-count');
        feedbackModalEl = root.querySelector('#stdsh-feedback-modal');
        feedbackCategoryEl = root.querySelector('#stdsh-feedback-cats');
        feedbackDetailEl = root.querySelector('#stdsh-feedback-detail');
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
        mentionToolBtn?.addEventListener('click', () => {
            if (!inputEl) return;
            const cur = inputEl.value;
            const needSpace = cur && !/\s$/.test(cur) ? ' ' : '';
            inputEl.value = `${cur}${needSpace}@`;
            inputEl.focus();
            const len = inputEl.value.length;
            inputEl.setSelectionRange(len, len);
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        });

        // v0.10.0 输入历史（↑/↓ 回溯，localStorage 持久化；隐私模式降级为内存）
        try {
            const ls = typeof localStorage !== 'undefined' ? localStorage : null;
            inputHistory = createInputHistory({
                max: 50,
                storageKey: 'st-dsh:input-history',
                storage: ls ? { get: (k) => ls.getItem(k), set: (k, v) => ls.setItem(k, v) } : null,
            });
        } catch {
            inputHistory = createInputHistory({ max: 50 });
        }

        // v0.11.0 发送队列 / 消息反馈 / 草稿（均带 localStorage 持久化，隐私模式降级内存）
        try {
            const ls = typeof localStorage !== 'undefined' ? localStorage : null;
            const storage = ls ? { get: (k) => ls.getItem(k), set: (k, v) => ls.setItem(k, v), remove: (k) => ls.removeItem(k) } : null;
            sendQueue = createSendQueue({ storage });
            feedbackStore = createFeedbackStore({ storage });
            draftStore = createDraftStore({ storage });
        } catch {
            sendQueue = createSendQueue();
            feedbackStore = createFeedbackStore();
            draftStore = createDraftStore();
        }

        // 斜杠命令注册表（副作用通过闭包注入）
        commandRegistry = createCommandRegistry({
            ctx,
            chatView: {
                get currentSessionId() { return currentSessionId; },
                newSession,
                abortCurrentAgent,
                clearCurrentSession,
                openSessions: () => openSessionDrawer(),
                searchSessions,
                openRenameModal: () => openRenameModal(currentSessionId),
                renameCurrent,
                setPinCurrent,
                setArchiveCurrent,
                forkCurrent,
                exportCurrent,
                openModelPicker,
                regenerateLast,
                editLastUser,
                compactCurrent,
                planCommand,
                showQueue: () => {
                    renderQueueDock();
                    const n = sendQueue?.size(currentSessionId) || 0;
                    if (!n) appendMessage({ kind: 'system', tone: 'info', content: '发送队列为空。生成中发送的消息会先进入队列，当前回复结束后自动发送。' });
                    else appendMessage({ kind: 'system', tone: 'info', content: `当前有 ${n} 条待发消息，见输入框上方队列条；可删除或立即发送。` });
                    return { ok: true };
                },
                clearQueueCurrent,
                // v0.12.0 酒馆深度桥接：命令注册表持有的是本内联适配对象（非 createChatView 最终 return），
                // 必须在此显式转发；否则 /st status|context|macro|slash|send 经 chatView.* 取到 undefined，
                // 表现为命令已执行但回写「酒馆状态不可用：未知」（真机 CDP 回归抓到）。
                stStatus,
                stContextPreview,
                stExportChat: exportStChat,
                stMacroPreview,
                callStTool,
                refreshStBridge: () => stBridge?.refresh(),
            },
            getSettings,
            saveSettings,
            appendSystem: (text, tone) => appendMessage({ kind: 'system', tone: tone || 'info', content: text }),
            refreshTodo: () => {
                const cur = ctx.sessions?.get?.(currentSessionId);
                if (cur) renderTodoPanel(cur);
            },
            refreshGoal: () => { /* v0.56 目标模态订阅 goal/changed 自刷新；预留对话顶部目标条 */ },
        });

        scrollEl.appendChild(ensureEmptyHint());

        sendBtn.addEventListener('click', send);
        abortBtn.addEventListener('click', abortCurrentAgent);
        newSessionBtn.addEventListener('click', newSession);

        // v0.11.0 发送队列 Dock：删除 / 立即发送 / 清空
        queueListEl?.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-qaction]');
            if (!btn) return;
            const item = btn.closest('.stdsh-queue-item');
            handleQueueAction(btn.dataset.qaction, item?.dataset.qid);
        });
        root.querySelector('#stdsh-queue-clear')?.addEventListener('click', () => {
            const n = clearQueueCurrent();
            if (n > 0) appendMessage({ kind: 'system', tone: 'info', content: `已清空 ${n} 条待发消息。` });
        });

        // v0.11.0 反馈弹窗：分类选择 / 提交 / 取消 / 遮罩关闭 / Esc
        feedbackCategoryEl?.addEventListener('click', (e) => {
            const chip = e.target.closest('.stdsh-feedback-cat');
            if (!chip) return;
            feedbackCategory = chip.dataset.cat || '';
            feedbackCategoryEl.querySelectorAll('.stdsh-feedback-cat').forEach((c) => {
                const active = c === chip;
                c.classList.toggle('is-active', active);
                c.setAttribute('aria-pressed', String(active));
            });
        });
        root.querySelector('#stdsh-feedback-submit')?.addEventListener('click', submitFeedback);
        root.querySelector('#stdsh-feedback-cancel')?.addEventListener('click', closeFeedbackModal);
        root.querySelector('#stdsh-feedback-close')?.addEventListener('click', closeFeedbackModal);
        feedbackModalEl?.addEventListener('click', (e) => { if (e.target === feedbackModalEl) closeFeedbackModal(); });
        feedbackModalEl?.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); closeFeedbackModal(); }
        });

        // v0.8.0 会话抽屉
        sessionDrawerBtn?.addEventListener('click', () => openSessionDrawer());
        root.querySelector('#stdsh-drawer-close')?.addEventListener('click', closeSessionDrawer);
        root.querySelector('#stdsh-session-drawer-mask')?.addEventListener('click', closeSessionDrawer);
        root.querySelector('#stdsh-drawer-new')?.addEventListener('click', () => { newSession(); closeSessionDrawer(); });
        root.querySelector('#stdsh-session-current')?.addEventListener('click', () => openRenameModal(currentSessionId));
        sessionSearchEl?.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => { drawerQuery = sessionSearchEl.value; renderSessionDrawer(); }, 150);
        });
        sessionShowArchivedEl?.addEventListener('change', () => {
            drawerShowArchived = !!sessionShowArchivedEl.checked;
            renderSessionDrawer();
        });
        sessionListEl?.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-action]');
            if (!btn) return;
            const row = btn.closest('.stdsh-session-row');
            const id = row?.dataset.id || btn.dataset.id;
            handleDrawerAction(btn.dataset.action, id);
        });

        // 重命名模态
        const renameCancelBtn = root.querySelector('#stdsh-rename-cancel');
        const renameConfirmBtn = root.querySelector('#stdsh-rename-confirm');
        renameCancelBtn?.addEventListener('click', closeRenameModal);
        renameConfirmBtn?.addEventListener('click', confirmRename);
        renameModalEl?.addEventListener('click', (e) => { if (e.target === renameModalEl) closeRenameModal(); });
        let renameComposing = false;
        renameInputEl?.addEventListener('compositionstart', () => { renameComposing = true; });
        renameInputEl?.addEventListener('compositionend', () => { renameComposing = false; });
        renameInputEl?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !renameComposing && !e.isComposing) { e.preventDefault(); confirmRename(); }
            else if (e.key === 'Escape') { e.preventDefault(); closeRenameModal(); }
        });

        // 模型与生成设置弹窗（恒 st）
        modelComposerBtn?.addEventListener('click', () => openModelPicker());
        root.querySelector('#stdsh-model-close')?.addEventListener('click', closeModelPicker);
        root.querySelector('#stdsh-model-done')?.addEventListener('click', closeModelPicker);
        root.querySelector('#stdsh-model-plugins')?.addEventListener('click', () => {
            try { openToolPluginManager(ctx, { getSettings, saveSettings }); }
            catch (err) { console.error('[st-dsh] 工具插件管理打开失败：', err); }
        });
        root.querySelector('#stdsh-model-mcp')?.addEventListener('click', () => {
            try { openMcpServerManager(ctx, { getSettings, saveSettings }); }
            catch (err) { console.error('[st-dsh] MCP 管理打开失败：', err); }
        });
        root.querySelector('#stdsh-model-web')?.addEventListener('click', () => {
            try { openWebToolsManager(ctx, { getSettings, saveSettings }); }
            catch (err) { console.error('[st-dsh] 联网设置打开失败：', err); }
        });
        root.querySelector('#stdsh-model-timeline')?.addEventListener('click', () => {
            try { openTimelineModal(ctx, { getSettings, saveSettings, getCurrentSessionId: () => currentSessionId }); }
            catch (err) { console.error('[st-dsh] 轨迹时间线打开失败：', err); }
        });
        root.querySelector('#stdsh-model-goal')?.addEventListener('click', () => {
            try { openGoalModal(ctx, { getSettings, saveSettings, getCurrentSessionId: () => currentSessionId }); }
            catch (err) { console.error('[st-dsh] 长期目标打开失败：', err); }
        });
        modelModalEl?.addEventListener('click', (e) => { if (e.target === modelModalEl) closeModelPicker(); });
        root.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if (modelModalEl && !modelModalEl.hidden) { e.preventDefault(); closeModelPicker(); return; }
            // 会话抽屉是 panel 内 aside（非 body 级模态），其 Escape 监听挂在 root；修复抽屉打开时 Esc 不关闭。
            if (sessionDrawerEl && !sessionDrawerEl.hidden) { e.preventDefault(); closeSessionDrawer(); }
        });
        modelMaxTokensEl?.addEventListener('change', () => {
            const n = Number(modelMaxTokensEl.value);
            if (!Number.isFinite(n) || n < 256) return;
            const s = getSettings();
            s.maxTokens = n;
            saveSettings();
            registerStAdapter();
        });
        modelUsePresetEl?.addEventListener('change', () => {
            const s = getSettings();
            s.chatUsePreset = modelUsePresetEl.checked;
            saveSettings();
            updateTavernHelperEnabled();
            registerStAdapter();
        });
        modelTavernHelperEl?.addEventListener('change', () => {
            const s = getSettings();
            s.chatUseTavernHelper = modelTavernHelperEl.checked;
            saveSettings();
            registerStAdapter();
        });
        modelStreamEl?.addEventListener('change', () => {
            const s = getSettings();
            s.chatStream = modelStreamEl.checked;
            saveSettings();
            registerStAdapter();
        });
        modelIntentEl?.addEventListener('change', () => {
            const s = getSettings();
            s.chatIntentFirst = modelIntentEl.checked;
            saveSettings();
            registerStAdapter();
        });
        modelAutoTitleEl?.addEventListener('change', () => {
            const s = getSettings();
            s.chatAutoTitle = modelAutoTitleEl.checked;
            saveSettings();
            registerStAdapter();
        });
        modelAutoSyncEl?.addEventListener('change', () => {
            const s = getSettings();
            s.stAutoSyncToChat = modelAutoSyncEl.checked;
            saveSettings();
            refreshAutoSyncUI();
        });
        modelAutoSyncSkipEl?.addEventListener('change', () => {
            const s = getSettings();
            s.stAutoSyncSkipManual = modelAutoSyncSkipEl.checked;
            saveSettings();
        });
        modelAutoSyncStripEl?.addEventListener('change', () => {
            const s = getSettings();
            s.stAutoSyncStripIntent = modelAutoSyncStripEl.checked;
            saveSettings();
        });
        modelSpillEl?.addEventListener('change', () => {
            const s = getSettings();
            s.spillEnabled = modelSpillEl.checked;
            saveSettings();
            refreshSpillUI();
            ctx.spillStore?.configure?.({ enabled: s.spillEnabled });
        });
        modelSpillMaxCharsEl?.addEventListener('change', () => {
            const s = getSettings();
            const n = parseInt(modelSpillMaxCharsEl.value, 10);
            s.spillMaxInlineChars = Number.isInteger(n) && n >= 1000 ? n : 12000;
            modelSpillMaxCharsEl.value = String(s.spillMaxInlineChars);
            saveSettings();
            ctx.spillStore?.configure?.({ maxInlineChars: s.spillMaxInlineChars });
        });
        modelSpillReadMaxEl?.addEventListener('change', () => {
            const s = getSettings();
            const n = parseInt(modelSpillReadMaxEl.value, 10);
            s.spillReadMaxChars = Number.isInteger(n) && n >= 1000 ? n : 20000;
            modelSpillReadMaxEl.value = String(s.spillReadMaxChars);
            saveSettings();
            ctx.spillStore?.configure?.({ readMaxChars: s.spillReadMaxChars });
        });
        modelSpillDeleteEl?.addEventListener('change', () => {
            const s = getSettings();
            s.spillDeleteOnSessionDelete = modelSpillDeleteEl.checked;
            saveSettings();
            ctx.spillStore?.configure?.({ deleteOnSessionDelete: s.spillDeleteOnSessionDelete });
        });
        modelSpillRedactEl?.addEventListener('change', () => {
            const s = getSettings();
            s.spillRedactSecrets = modelSpillRedactEl.checked;
            saveSettings();
            ctx.spillStore?.configure?.({ redactSecrets: s.spillRedactSecrets });
        });
        modelRepeatGuardEl?.addEventListener('change', () => {
            const s = getSettings();
            s.repeatGuardEnabled = modelRepeatGuardEl.checked;
            saveSettings();
            if (modelRepeatThresholdsEl) modelRepeatThresholdsEl.disabled = !modelRepeatGuardEl.checked;
            ctx.repeatGuard?.configure?.({ enabled: s.repeatGuardEnabled });
        });
        modelRepeatThresholdsEl?.addEventListener('change', () => {
            const parsed = String(modelRepeatThresholdsEl.value || '')
                .split(/[,，\s]+/)
                .map(x => parseInt(x, 10))
                .filter(n => Number.isInteger(n) && n >= 2);
            const thresholds = parsed.length ? [...new Set(parsed)].sort((a, b) => a - b) : [3, 5, 8];
            const s = getSettings();
            s.repeatGuardThresholds = thresholds;
            modelRepeatThresholdsEl.value = thresholds.join(',');
            saveSettings();
            ctx.repeatGuard?.configure?.({ thresholds });
        });
        modelModalEl?.querySelector('.stdsh-perm-seg')?.addEventListener('click', (e) => {
            const btn = e.target.closest?.('[data-perm]');
            if (!btn) return;
            applyPermissionMode(btn.dataset.perm);
        });
        modelPermSessionOnlyEl?.addEventListener('change', () => {
            const globalMode = normalizePermissionMode(getSettings().permissionMode, 'standard');
            if (modelPermSessionOnlyEl.checked) {
                // 建立覆盖条目（初始取当前 seg 模式），随后点 seg 即只改本会话。
                const mode = currentSelectedPermMode();
                if (currentSessionId) ctx.approval?.setSessionMode?.(currentSessionId, mode);
            } else {
                if (currentSessionId) ctx.approval?.clearSessionMode?.(currentSessionId);
                ctx.approval?.configure?.({ permissionMode: globalMode });
            }
            refreshPermissionPicker();
        });
        modelPermAuditToggleEl?.addEventListener('click', () => {
            if (!modelPermAuditEl) return;
            const willOpen = modelPermAuditEl.hidden;
            modelPermAuditEl.hidden = !willOpen;
            if (willOpen) renderPermissionAudit();
        });
        tokenMeterToggleEl?.addEventListener('click', () => {
            if (!tokenMeterDetailEl) return;
            const willOpen = tokenMeterDetailEl.hidden;
            tokenMeterDetailEl.hidden = !willOpen;
            tokenMeterToggleEl?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
            if (willOpen) refreshTokenMeter();
        });
        tokenMeterWindowInputEl?.addEventListener('change', () => {
            const n = Number(tokenMeterWindowInputEl.value);
            const s = getSettings();
            s.tokenContextWindow = Number.isFinite(n) && n >= 1024 ? Math.round(n) : 0;
            saveSettings();
            refreshTokenMeter();
        });
        compactAutoEl?.addEventListener('change', () => {
            const s = getSettings();
            s.autoCompact = !!compactAutoEl.checked;
            saveSettings();
            ctx.compaction?.configure?.({ autoCompact: s.autoCompact });
        });
        compactRatioEl?.addEventListener('change', () => {
            const s = getSettings();
            s.autoCompactRatio = Number(compactRatioEl.value) || 0.9;
            saveSettings();
            ctx.compaction?.configure?.({ autoCompactRatio: s.autoCompactRatio });
        });
        compactPruneEl?.addEventListener('change', () => {
            const s = getSettings();
            s.compactPruneToolResults = !!compactPruneEl.checked;
            saveSettings();
            ctx.compaction?.configure?.({ pruneToolResults: s.compactPruneToolResults });
        });
        compactImageEl?.addEventListener('change', () => {
            const s = getSettings();
            s.compactImageOffload = !!compactImageEl.checked;
            saveSettings();
            ctx.compaction?.configure?.({ imageOffload: s.compactImageOffload });
        });
        compactNowEl?.addEventListener('click', () => { void compactCurrent(); });
        planBannerExitEl?.addEventListener('click', () => { setPlanModeActive(false, 'banner-exit'); });
        modelPlanEl?.addEventListener('change', () => { setPlanModeActive(!!modelPlanEl.checked, 'model-picker'); });
        modelSubagentEl?.addEventListener('change', () => {
            const s = getSettings();
            s.subagentEnabled = !!modelSubagentEl.checked;
            saveSettings();
            try { ctx.subagents?.configure?.({ enabled: s.subagentEnabled }); } catch { /* 服务未挂载时仅持久化 */ }
        });
        modelSkillsEl?.addEventListener('change', () => {
            const s = getSettings();
            s.skillsEnabled = !!modelSkillsEl.checked;
            saveSettings();
            try { ctx.skills?.configure?.({ enabled: s.skillsEnabled }); } catch { /* 服务未挂载时仅持久化 */ }
        });
        refreshCompactSettings();
        refreshPlanModeUI();
        try { refreshTokenMeter(); } catch { /* 初始刷新失败不阻断 */ }

        inputEl.addEventListener('keydown', (e) => {
            // 1) @ 引用弹层导航最高优先
            const mentionVisible = mentionPopupEl && !mentionPopupEl.hidden && mentionItems.length > 0;
            if (mentionVisible && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                e.preventDefault();
                moveMentionSelection(e.key === 'ArrowDown' ? 1 : -1);
                return;
            }
            if (mentionVisible && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                e.preventDefault();
                applyMentionSelection(mentionItems[mentionActiveIndex]);
                return;
            }
            if (mentionVisible && e.key === 'Escape') {
                e.preventDefault();
                hideMentionPopup();
                return;
            }
            // 2) 斜杠命令补全浮层导航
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
            // 3) 命令/引用弹层均关闭时，↑/↓ 回溯输入历史（光标在末尾、无修饰键、非 IME、非生成中）
            if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !popupVisible && !mentionVisible) {
                if (handleHistoryKey(e)) return;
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
            // v0.11.0 草稿按会话防抖持久化（程序化设值也保存，保证切换/刷新可恢复）
            clearTimeout(draftSaveTimer);
            draftSaveTimer = setTimeout(() => persistDraftNow(), 250);
            // 程序化回溯设值不视为用户编辑；真实键入则退出历史浏览态
            if (suppressHistoryEdit) {
                suppressHistoryEdit = false;
            } else {
                inputHistory?.noteEdit();
            }
            const value = inputEl.value;
            const caret = inputEl.selectionStart ?? value.length;
            // @ 引用触发（光标前的 @token）
            const mentionToken = detectMentionToken(value, caret);
            if (mentionToken) {
                showMentionPopup(mentionToken);
            } else {
                hideMentionPopup();
            }
            if (value.startsWith('/')) {
                // 命令名阶段显示候选；参数阶段由 showCommandPopup 内部给枚举/usage 提示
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
        bindStBarEvents();
        refreshSessionList();
        updateModelComposerButton();
        // v0.12.0：酒馆事件桥接 + st_* 宿主动作工具（幂等，受设置开关控制）
        startStBridge();
        registerStHostToolsOnce();

        // 首次打开：优先恢复最近活跃会话（不受置顶影响），否则新建空白会话
        const latest = ctx.persistence?.latestStored?.() || (ctx.persistence?.listStored?.() || [])[0];
        if (latest) {
            switchSession(latest.id);
        } else {
            newSession();
        }
        return root;
    }

    // ============ v0.12.0 酒馆深度桥接：状态胶囊 / popover / 宿主动作 ============
    function getStHostSafe() {
        try { return getStHost(null); } catch { return null; }
    }

    function renderStState(state) {
        if (!stBarEl) return;
        const settings = getSettings();
        if (settings.stBridge === false) { stBarEl.hidden = true; return; }
        stBarEl.hidden = false;
        const available = !!state?.available;
        const generating = !!state?.generating;
        stDotEl?.setAttribute('data-state', generating ? 'busy' : (available ? 'on' : 'off'));
        if (stLabelEl) {
            if (!available) stLabelEl.textContent = '酒馆未连接';
            else if (generating) stLabelEl.textContent = `酒馆生成中${state.characterName ? ' · ' + state.characterName : ''}`;
            else stLabelEl.textContent = state.characterName
                ? `${state.characterName} · ${state.chatLength || 0} 条`
                : `酒馆已连接 · ${state.chatLength || 0} 条`;
        }
        // 生成中 STREAM_TOKEN 高频触发：胶囊照常更新，但 popover 不逐 token 重建 DOM；
        // 生成结束（streaming=false）的 refresh 会重绘一次。
        if (stPopOpen && !state.streaming) renderStPopover();
    }

    function renderStPopover() {
        if (!stPopBodyEl) return;
        const host = getStHostSafe();
        if (!host) {
            stPopBodyEl.innerHTML = '<div class="stdsh-st-empty">未检测到 SillyTavern 宿主。请确认本扩展在酒馆内打开，且酒馆已完成初始化。</div>';
            return;
        }
        let snap = null;
        try { snap = readStSnapshot(host); } catch { snap = null; }
        if (!snap || snap.available === false) {
            stPopBodyEl.innerHTML = '<div class="stdsh-st-empty">酒馆上下文暂不可用（getContext 未就绪），稍后点「刷新状态」重试。</div>';
            return;
        }
        const rows = [
            ['当前角色', snap.characterName || '—'],
            ['角色卡 ID', snap.characterId != null ? String(snap.characterId) : '—'],
            ['生成模型', snap.model || '—'],
            ['API 类型', snap.mainApi || '—'],
            ['聊天消息', String(snap.chatLength ?? 0)],
            ['当前聊天 ID', snap.chatId != null ? String(snap.chatId) : '—'],
            ['群聊', snap.groupId ? `是（${snap.groupName || snap.groupId}）` : '否'],
            ['激活世界书', (snap.activeWorldBooks || []).length ? snap.activeWorldBooks.join('、') : '—'],
            ['全部世界书', (snap.worldNames || []).length ? snap.worldNames.join('、') : '—'],
            ['在线状态', snap.onlineStatus || '—'],
        ];
        stPopBodyEl.innerHTML = rows.map(([k, v]) =>
            `<div class="stdsh-st-row"><span class="stdsh-st-k">${escapeHtml(k)}</span><span class="stdsh-st-v" title="${escapeHtml(String(v))}">${escapeHtml(String(v))}</span></div>`
        ).join('');
    }

    function toggleStPopover(force) {
        stPopOpen = typeof force === 'boolean' ? force : !stPopOpen;
        if (!stPopEl) return;
        stPopEl.hidden = !stPopOpen;
        stPillEl?.setAttribute('aria-expanded', String(stPopOpen));
        if (stPopOpen) {
            renderStPopover();
            if (stMacroOutEl) { stMacroOutEl.hidden = true; stMacroOutEl.textContent = ''; }
        }
    }

    function closeStPopover() {
        if (!stPopOpen) return;
        stPopOpen = false;
        if (stPopEl) stPopEl.hidden = true;
        stPillEl?.setAttribute('aria-expanded', 'false');
    }

    async function previewStMacro() {
        const host = getStHostSafe();
        const text = (stMacroInputEl?.value || '').trim();
        if (!host) { appendMessage({ kind: 'system', tone: 'warn', content: '酒馆宿主不可用，无法做宏预览。' }); return; }
        if (!text) return;
        try {
            const out = typeof host.substituteParams === 'function' ? host.substituteParams(text, {}) : text;
            if (stMacroOutEl) {
                stMacroOutEl.hidden = false;
                stMacroOutEl.textContent = String(out ?? '');
            }
        } catch (err) {
            if (stMacroOutEl) { stMacroOutEl.hidden = false; stMacroOutEl.textContent = `宏替换失败：${err?.message || err}`; }
        }
    }

    function exportStChat(recent = 20) {
        const host = getStHostSafe();
        if (!host) { appendMessage({ kind: 'system', tone: 'warn', content: '酒馆宿主不可用，无法导出酒馆聊天。' }); return { ok: false, error: 'ST_HOST_UNAVAILABLE' }; }
        let messages = [];
        try {
            messages = serializeChatTail(host.chat, { recent: Number(recent) || 20, maxCharsPerMessage: 2000, substitute: false, host });
        } catch (err) {
            return { ok: false, error: 'ST_CHAT_EXPORT_ERROR', message: String(err?.message || err) };
        }
        if (!messages.length) { appendMessage({ kind: 'system', tone: 'warn', content: '当前酒馆聊天没有可导出的消息。' }); return { ok: false, error: 'EMPTY' }; }
        const text = messages.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`).join('\n\n');
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const filename = `st-chat-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
        downloadTextFile(filename, text, 'txt');
        appendMessage({ kind: 'system', tone: 'info', content: `已导出酒馆最近 ${messages.length} 条消息（${filename}）。` });
        return { ok: true, count: messages.length, filename };
    }

    function startStBridge() {
        const settings = getSettings();
        if (settings.stBridge === false || stBridge) return;
        stBridge = createStBridge({ getHost: getStHostSafe, onState: (s) => renderStState(s) });
        stBridge.start();
    }

    function stopStBridge() {
        try { stBridge?.stop(); } catch { /* ignore */ }
        stBridge = null;
    }

    function registerStHostToolsOnce() {
        const settings = getSettings();
        if (settings.stHostTools === false || stHostToolsUnregister) return;
        try {
            stHostToolsUnregister = registerStHostTools(ctx, { getHost: getStHostSafe });
        } catch (err) {
            console.warn('[st-dsh] ST 宿主动作工具注册失败：', err);
        }
    }

    function bindStBarEvents() {
        stPillEl?.addEventListener('click', (e) => { e.stopPropagation(); toggleStPopover(); });
        stPopEl?.addEventListener('click', (e) => e.stopPropagation());
        root.querySelector('#stdsh-st-pop-close')?.addEventListener('click', () => closeStPopover());
        root.querySelector('#stdsh-st-refresh')?.addEventListener('click', () => { stBridge?.refresh(); renderStPopover(); });
        root.querySelector('#stdsh-st-export')?.addEventListener('click', () => exportStChat(20));
        root.querySelector('#stdsh-st-macro-run')?.addEventListener('click', () => previewStMacro());
        stMacroInputEl?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); previewStMacro(); }
        });
        const onDocClick = (e) => {
            if (stPopOpen && stPopEl && !stPopEl.contains(e.target) && !stPillEl?.contains(e.target)) closeStPopover();
        };
        document.addEventListener('click', onDocClick);
        unsubscribers.push(() => document.removeEventListener('click', onDocClick));
    }

    // 供 /st 命令组调用：直接执行已注册的 st_* 工具（命令行显式触发即视为确认；高危写操作由命令层二次确认）
    async function callStTool(name, args = {}) {
        const tool = ctx.tools?.get?.(name);
        if (!tool) return { ok: false, error: 'TOOL_NOT_REGISTERED', message: `工具 ${name} 未注册（检查设置 stHostTools 是否开启）` };
        try { return await tool.execute(args); }
        catch (err) { return { ok: false, error: 'ST_TOOL_ERROR', message: String(err?.message || err) }; }
    }

    function stStatus() {
        const host = getStHostSafe();
        if (!host) return { ok: false, error: 'ST_HOST_UNAVAILABLE', message: '酒馆宿主不可用（请在酒馆内打开扩展）' };
        try {
            return { ok: true, snapshot: readStSnapshot(host), bridge: stBridge?.getState?.() || null };
        } catch (err) {
            return { ok: false, error: 'ST_STATUS_ERROR', message: String(err?.message || err) };
        }
    }

    function stContextPreview(recent = 12) {
        const host = getStHostSafe();
        if (!host) return { ok: false, error: 'ST_HOST_UNAVAILABLE' };
        try {
            const messages = serializeChatTail(host.chat, { recent: Number(recent) || 12, maxCharsPerMessage: 1200, substitute: true, host });
            return { ok: true, count: messages.length, messages };
        } catch (err) {
            return { ok: false, error: 'ST_CONTEXT_ERROR', message: String(err?.message || err) };
        }
    }

    async function stMacroPreview(text) {
        const host = getStHostSafe();
        if (!host) return { ok: false, error: 'ST_HOST_UNAVAILABLE' };
        const input = String(text ?? '').trim();
        if (!input) return { ok: false, error: 'EMPTY', message: '宏文本为空' };
        try {
            const output = typeof host.substituteParams === 'function' ? host.substituteParams(input, {}) : input;
            return { ok: true, input, output: String(output ?? '') };
        } catch (err) {
            return { ok: false, error: 'ST_MACRO_ERROR', message: String(err?.message || err) };
        }
    }

    function dispose() {
        unsubscribers.forEach(fn => { try { fn(); } catch { /* ignore */ } });
        unsubscribers = [];
        clearTimeout(draftSaveTimer);
        try { draftStore?.flush?.(); } catch { /* ignore */ }
        // v0.58.0：扩展卸载时把防抖窗口内的会话立即落盘，避免最后一轮丢失。
        try { ctx.persistence?.flushAll?.(); } catch { /* ignore */ }
        stopStBridge();
        try { stHostToolsUnregister?.(); } catch { /* ignore */ }
        stHostToolsUnregister = null;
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
        openSessionDrawer,
        closeSessionDrawer,
        renameCurrent,
        setPinCurrent,
        setArchiveCurrent,
        forkCurrent,
        exportCurrent,
        searchSessions,
        openModelPicker,
        closeModelPicker,
        regenerateLast,
        editLastUser,
        resendUserMessage,
        regenerateAssistant,
        deleteMessage,
        compactCurrent,
        clearQueueCurrent,
        renderQueueDock,
        get currentSessionId() { return currentSessionId; },
        get busy() { return busy; },
        get queueSize() { return sendQueue?.size(currentSessionId) || 0; },
        get feedbackStore() { return feedbackStore; },
        get draftStore() { return draftStore; },
        // v0.12.0 酒馆深度桥接（供 /st 命令组与外部调用）
        stStatus,
        stContextPreview,
        stExportChat: exportStChat,
        stMacroPreview,
        callStTool,
        refreshStBridge: () => stBridge?.refresh(),
    };
}
