// src/ui.js
// 原生 DOM 面板（不依赖 jQuery）：扩展设置卡片 + 右下角悬浮球 + dsh 风格对话工作台 + 事件日志。
// 所有类名统一 stdsh- 前缀，避免与酒馆原生样式或其他扩展冲突。
// v0.4.0：面板升级为双 tab——「对话」（chat.js 工作台：消息流/输入/审批/会话持久化）
// 与「日志」（内核 session/event 自检流）。保留 buildSettingsCard/buildFab/togglePanel/runSelfTest/initUI 导出。
import { getSettings, saveSettings } from './settings.js';
import { createStLlmAdapter, createDemoLlmAdapter } from './planner.js';
import { SESSION_EVENTS, AGENT_EVENTS } from './dsh/events.js';
import { createChatView } from './ui/chat.js';
import { getStHost } from './dsh/st-context.js';

const VERSION = '0.12.1';

let panelEl = null;
let overlayEl = null;
let fabEl = null;
let logEl = null;
let statusEl = null;
let statsEl = null;
let busy = false;
let currentAgent = null;
let dshCtx = null;
let chatView = null;
let activeTab = 'chat';

function el(tag, className, html) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html != null) node.innerHTML = html;
    return node;
}

function appendLog(type, text) {
    if (!logEl) return;
    const line = el('div', `stdsh-log-line stdsh-log-${type}`);
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const timeNode = el('span', 'stdsh-log-time', time);
    const textNode = el('span', 'stdsh-log-text');
    textNode.textContent = String(text);
    line.append(timeNode, textNode);
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text, kind = 'idle') {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
}

function refreshStats() {
    if (!statsEl || !dshCtx) return;
    const tools = dshCtx.tools ? dshCtx.tools.getAll().length : 0;
    const sessions = dshCtx.sessions ? dshCtx.sessions.list().length : 0;
    statsEl.textContent = `工具 ${tools} · 会话 ${sessions}`;
}

/* ------------------------------ 内核事件 → 日志 ------------------------------ */

function renderSessionEvent(session, event) {
    const d = event.data || {};
    switch (event.type) {
        case SESSION_EVENTS.TURN_START:
            appendLog('info', `▶ turn 开始（agent ${String(d.agentId || '').slice(0, 10)}）`);
            break;
        case SESSION_EVENTS.TURN_END:
            if (d.outcome === 'completed') appendLog('success', '■ turn 完成');
            else if (d.outcome === 'aborted') appendLog('warn', '■ turn 已中止');
            else appendLog('error', `■ turn 异常结束：${d.error || ''}`);
            break;
        case SESSION_EVENTS.STEP_START:
            appendLog('muted', `· step ${d.step} 开始`);
            break;
        case SESSION_EVENTS.STEP_END:
            appendLog('muted', `· step ${d.step} 结束${d.toolCalls ? `（工具调用 ${d.toolCalls}）` : ''}`);
            break;
        case SESSION_EVENTS.USER_MESSAGE:
            appendLog('user', `→ 用户：${d.content}`);
            break;
        case SESSION_EVENTS.ASSISTANT_MESSAGE:
            if (Array.isArray(d.toolCalls) && d.toolCalls.length) {
                appendLog('call', `◦ 助手请求工具：${d.toolCalls.map(c => c.name).join(', ')}`);
            } else if (d.content) {
                appendLog('final', d.content);
            }
            break;
        case SESSION_EVENTS.TOOL_CALL:
            appendLog('call', `→ ${d.name}(${JSON.stringify(d.arguments || {})})`);
            break;
        case SESSION_EVENTS.TOOL_RESULT:
            if (d.isError) appendLog('error', `✗ ${d.name}：${d.content || d.code || '执行失败'}`);
            else appendLog('result', `← ${d.name}：${typeof d.content === 'string' ? d.content : JSON.stringify(d.content)}`);
            break;
        default:
            break;
    }
    refreshStats();
}

/* ------------------------------ 扩展设置卡片 ------------------------------ */

let settingsCardRetries = 0;

export function buildSettingsCard() {
    const host = document.getElementById('extensions_settings');
    // 扩展设置容器可能晚于扩展脚本注入；未就绪时有限重试，避免设置卡片永久缺失。
    if (!host) {
        if (settingsCardRetries < 30) {
            settingsCardRetries += 1;
            setTimeout(buildSettingsCard, 200);
        } else {
            console.warn('[st-dsh] 未找到 #extensions_settings，设置卡片未挂载（悬浮球/面板仍可用）。');
        }
        return;
    }
    if (document.getElementById('stdsh-settings-card')) return;

    const card = el('div', 'stdsh-settings-card');
    card.id = 'stdsh-settings-card';
    card.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>ST DSH · 酒馆内的 dsh</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <p class="stdsh-hint">高保真移植 DeepSeek Harness（dsh）内核：Cordis 风格 Context/Service/Events、Session 追加日志、Tools 防护管线、Agent turn/step 状态机、工具审批与会话持久化。打开面板进入「对话」工作台；不勾「真实生成」时走离线 Demo 适配器。</p>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="enabled"> 启用扩展（构建悬浮球与面板）</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="showFab"> 显示右下角悬浮球</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="useRealGenerate"> 真实生成（用酒馆当前 API 规划，需已配置模型）</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="autoApproveLow"> 低危工具自动放行（中高危弹审批卡片）</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="persistSessions"> 会话持久化（刷新后可恢复历史对话）</label>
                <div class="stdsh-settings-subtitle">酒馆深度桥接 · v0.12</div>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="stInjectContext"> 真实生成时注入酒馆上下文（角色卡 / 世界书 / 最近聊天）</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="stInjectCharacter"> 注入当前角色卡</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="stInjectWorldInfo"> 注入当前激活世界书</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="stSubstituteMacros"> 注入前对聊天文本做宏替换（{{char}} 等）</label>
                <label class="stdsh-row">注入最近聊天条数
                    <input type="number" class="stdsh-num" data-key="stContextRecent" min="0" max="200" step="1">
                </label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="stHostTools"> 注册 st_* 宿主动作工具（只读自动放行；斜杠 / 写消息为高危，弹审批卡）</label>
                <label class="stdsh-row stdsh-row-check"><input type="checkbox" data-key="stBridge"> 订阅酒馆事件并在对话顶部显示状态胶囊（改动后重开面板生效）</label>
                <label class="stdsh-row">最大步数
                    <input type="number" class="stdsh-num" data-key="maxSteps" min="1" max="100" step="1">
                </label>
                <label class="stdsh-row">单次生成上限
                    <input type="number" class="stdsh-num" data-key="maxTokens" min="256" max="65536" step="256">
                </label>
                <div class="stdsh-row">
                    <button type="button" class="stdsh-btn" id="stdsh-open-panel">打开对话工作台</button>
                </div>
            </div>
        </div>`;
    host.appendChild(card);

    syncSettingsCard();
    card.querySelectorAll('input[data-key]').forEach(input => {
        input.addEventListener('change', () => {
            const settings = getSettings();
            const key = input.dataset.key;
            if (input.type === 'checkbox') {
                settings[key] = input.checked;
            } else {
                const num = Number(input.value);
                settings[key] = Number.isFinite(num) ? num : settings[key];
            }
            saveSettings();

            if (key === 'showFab') toggleFab(settings.showFab);
            if (key === 'enabled') {
                if (!settings.enabled) {
                    togglePanel(false);
                    toggleFab(false);
                } else if (settings.showFab) {
                    toggleFab(true);
                }
            }
        });
    });
    card.querySelector('#stdsh-open-panel').addEventListener('click', () => togglePanel(true));
}

export function syncSettingsCard() {
    const card = document.getElementById('stdsh-settings-card');
    if (!card) return;
    const settings = getSettings();
    card.querySelectorAll('input[data-key]').forEach(input => {
        const key = input.dataset.key;
        if (input.type === 'checkbox') {
            input.checked = !!settings[key];
        } else {
            input.value = settings[key];
        }
    });
}

/* ------------------------------ 悬浮球与面板 ------------------------------ */

export function buildFab() {
    if (fabEl) return;
    fabEl = el('button', 'stdsh-fab');
    fabEl.id = 'stdsh-fab';
    fabEl.type = 'button';
    fabEl.title = '打开 ST DSH';
    fabEl.textContent = 'DSH';
    fabEl.addEventListener('click', () => togglePanel());
    document.body.appendChild(fabEl);
}

export function toggleFab(show) {
    if (show) buildFab();
    if (fabEl) fabEl.style.display = show ? '' : 'none';
}

function switchTab(tab) {
    activeTab = tab;
    panelEl?.querySelectorAll('.stdsh-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    const chatPane = panelEl?.querySelector('#stdsh-tab-chat');
    const logPane = panelEl?.querySelector('#stdsh-tab-log');
    if (chatPane) chatPane.classList.toggle('active', tab === 'chat');
    if (logPane) logPane.classList.toggle('active', tab === 'log');
    if (tab === 'chat') {
        // 切回对话时滚动到底部
        const scroll = panelEl?.querySelector('#stdsh-chat-scroll');
        if (scroll) scroll.scrollTop = scroll.scrollHeight;
    }
}

export function buildPanel() {
    if (panelEl) return;

    // 移动端模态遮罩（桌面端由 CSS 隐藏）；点击遮罩关闭面板。
    overlayEl = el('div', 'stdsh-overlay');
    overlayEl.id = 'stdsh-overlay';
    overlayEl.addEventListener('click', () => togglePanel(false));
    document.body.appendChild(overlayEl);

    panelEl = el('div', 'stdsh-panel');
    panelEl.id = 'stdsh-panel';
    panelEl.setAttribute('role', 'dialog');
    panelEl.setAttribute('aria-modal', 'true');
    panelEl.setAttribute('aria-label', 'ST DSH 面板');
    panelEl.innerHTML = `
        <div class="stdsh-panel-header">
            <div class="stdsh-title">ST DSH <span class="stdsh-version">v${VERSION}</span></div>
            <div class="stdsh-header-actions">
                <span class="stdsh-stats" id="stdsh-stats"></span>
                <span class="stdsh-status" data-kind="idle">就绪</span>
                <button type="button" class="stdsh-icon-btn" id="stdsh-close" title="关闭">✕</button>
            </div>
        </div>
        <div class="stdsh-tabs" role="tablist">
            <button type="button" class="stdsh-tab active" data-tab="chat" role="tab">对话</button>
            <button type="button" class="stdsh-tab" data-tab="log" role="tab">事件日志</button>
        </div>
        <div class="stdsh-panel-body">
            <section class="stdsh-tab-pane active" id="stdsh-tab-chat" role="tabpanel"></section>
            <section class="stdsh-tab-pane" id="stdsh-tab-log" role="tabpanel">
                <div class="stdsh-toolbar">
                    <button type="button" class="stdsh-btn primary" id="stdsh-self-test">运行自检</button>
                    <button type="button" class="stdsh-btn" id="stdsh-abort" disabled>中止</button>
                    <button type="button" class="stdsh-btn" id="stdsh-clear-log">清空日志</button>
                </div>
                <div class="stdsh-log" id="stdsh-log"></div>
            </section>
        </div>`;
    document.body.appendChild(panelEl);

    logEl = panelEl.querySelector('#stdsh-log');
    statusEl = panelEl.querySelector('.stdsh-status');
    statsEl = panelEl.querySelector('#stdsh-stats');
    panelEl.querySelector('#stdsh-close').addEventListener('click', () => togglePanel(false));
    panelEl.querySelector('#stdsh-clear-log').addEventListener('click', () => {
        if (logEl) logEl.innerHTML = '';
    });
    panelEl.querySelector('#stdsh-self-test').addEventListener('click', () => runSelfTest(dshCtx));
    panelEl.querySelector('#stdsh-abort').addEventListener('click', () => {
        if (currentAgent) {
            currentAgent.abort();
            appendLog('warn', '已请求中止当前 turn…');
        }
    });
    panelEl.querySelectorAll('.stdsh-tab').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // 挂载对话工作台（懒挂载一次；面板关闭后保留状态）
    const chatHost = panelEl.querySelector('#stdsh-tab-chat');
    if (chatHost && dshCtx && !chatView) {
        chatView = createChatView(dshCtx, {
            onBusyChange: (value) => {
                setStatus(value ? '运行中…' : '就绪', value ? 'busy' : 'idle');
                const abortBtn = panelEl?.querySelector('#stdsh-abort');
                if (abortBtn) abortBtn.disabled = !value;
            },
            onStatsChange: () => refreshStats(),
        });
        chatView.mount(chatHost);
    }
    refreshStats();
}

/** 移动端竖屏/触摸布局：仅在这类设备上启用遮罩与背景滚动锁。 */
function isMobileLayout() {
    try {
        return !!(window.matchMedia && (
            window.matchMedia('(max-width: 600px)').matches ||
            window.matchMedia('(pointer: coarse)').matches
        ));
    } catch {
        return false;
    }
}

export function togglePanel(force) {
    if (!panelEl) buildPanel();
    const open = force === undefined ? !panelEl.classList.contains('open') : !!force;
    panelEl.classList.toggle('open', open);
    if (overlayEl) overlayEl.classList.toggle('open', open);

    if (open) {
        if (isMobileLayout()) document.body.classList.add('stdsh-lock');
        refreshStats();
        switchTab(activeTab);
        appendLog('info', '面板已打开。「对话」页可直接发任务；「事件日志」页可运行自检验证内核闭环。');
    } else {
        document.body.classList.remove('stdsh-lock');
    }
}

/* ------------------------------ 自检 ------------------------------ */

export async function runSelfTest(ctx) {
    if (busy || !ctx) return;
    const settings = getSettings();
    busy = true;
    setStatus('运行中…', 'busy');
    const abortBtn = panelEl?.querySelector('#stdsh-abort');
    if (abortBtn) abortBtn.disabled = false;

    const provider = settings.useRealGenerate ? 'st' : 'demo';
    if (settings.useRealGenerate) {
        const recentRaw = Number(settings.stContextRecent);
        const stContext = {
            enabled: settings.stInjectContext !== false,
            recent: Number.isFinite(recentRaw) && recentRaw >= 0 ? recentRaw : 12,
            injectCharacter: settings.stInjectCharacter !== false,
            injectWorldInfo: settings.stInjectWorldInfo !== false,
            substituteMacros: settings.stSubstituteMacros !== false,
            getHost: () => getStHost(null),
        };
        ctx.llm.registerAdapter('st', createStLlmAdapter({
            maxTokens: Number(settings.maxTokens) || 4096,
            streamDelay: Number(settings.stStreamDelay ?? 12),
            stContext,
        }));
        appendLog('info', '已启用酒馆当前 API 真实规划（generateRaw → ctx.llm.st，含 v0.12 酒馆上下文注入）');
    } else {
        ctx.llm.registerAdapter('demo', createDemoLlmAdapter());
        appendLog('info', '使用离线 Demo 适配器（ctx.llm.demo）验证内核闭环');
    }

    const sessionId = `selftest_${Date.now()}`;
    try {
        const agent = await ctx.agents.create({
            sessionId,
            agentOptions: {
                provider,
                maxTokens: Number(settings.maxTokens) || 4096,
                maxSteps: Number(settings.maxSteps) || 8,
            },
        });
        currentAgent = agent;
        appendLog('info', `Agent 已创建：${agent.id}，会话 ${sessionId}`);

        const result = await agent.run('st-dsh self-test');
        if (result.ok) {
            setStatus('自检通过', 'ok');
            appendLog('success', '自检完成：Session / Tools / AgentLoop 内核工作正常。');
        } else if (result.aborted) {
            setStatus('已中止', 'idle');
        } else {
            setStatus('未通过', 'error');
            appendLog('error', result.error || '自检未完成');
        }
    } catch (err) {
        setStatus('异常', 'error');
        appendLog('error', String(err?.message || err));
    } finally {
        busy = false;
        currentAgent = null;
        if (abortBtn) abortBtn.disabled = true;
        refreshStats();
    }
}

/* ------------------------------ 初始化 ------------------------------ */

export function initUI(ctx) {
    dshCtx = ctx;
    buildSettingsCard();
    const settings = getSettings();
    if (settings.enabled && settings.showFab) {
        buildFab();
    }
    // 全局订阅内核会话事件（面板未打开时 appendLog 会安全跳过）
    ctx.on(SESSION_EVENTS.SESSION_EVENT, (session, event) => renderSessionEvent(session, event));
    ctx.on(AGENT_EVENTS.AGENT_REQUEST_ERROR, ({ error }) => {
        appendLog('error', `agent/request-error：${String(error?.message || error)}`);
    });
    refreshStats();

    // 屏幕旋转/尺寸变化后，若面板已关闭则确保背景滚动锁被移除，避免残留锁死页面滚动。
    window.addEventListener('orientationchange', () => {
        if (!panelEl || !panelEl.classList.contains('open')) {
            document.body.classList.remove('stdsh-lock');
        }
    });
}
