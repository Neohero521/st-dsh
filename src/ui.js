// src/ui.js
// 原生 DOM 面板（不依赖 jQuery）：扩展设置卡片 + 右下角悬浮球 + 自检面板。
// 所有类名统一 stdsh- 前缀，避免与酒馆原生样式或其他扩展冲突。
import { getSettings, saveSettings } from './settings.js';
import { registry } from './registry.js';
import { AgentLoop } from './agent-loop.js';
import { createStPlanner } from './planner.js';

let panelEl = null;
let fabEl = null;
let logEl = null;
let statusEl = null;
let busy = false;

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

/* ------------------------------ 扩展设置卡片 ------------------------------ */

export function buildSettingsCard() {
    const host = document.getElementById('extensions_settings');
    if (!host || document.getElementById('stdsh-settings-card')) return;

    const card = el('div', 'stdsh-settings-card');
    card.id = 'stdsh-settings-card';
    card.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>ST DSH · 酒馆内的 dsh</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <p class="stdsh-hint">借鉴 DeepSeek Harness「万物皆插件」架构的酒馆内 Agent：插件/服务/工具注册表 + DSH 风格 AgentLoop + 酒馆 generateRaw 真实规划。不勾「真实生成」时走离线 Demo 自检。</p>
                <label class="stdsh-row"><input type="checkbox" data-key="enabled"> 启用扩展（构建悬浮球与面板）</label>
                <label class="stdsh-row"><input type="checkbox" data-key="showFab"> 显示右下角悬浮球</label>
                <label class="stdsh-row"><input type="checkbox" data-key="useRealGenerate"> 真实生成（用酒馆当前 API 规划，需已配置模型）</label>
                <label class="stdsh-row">最大步数
                    <input type="number" class="stdsh-num" data-key="maxSteps" min="1" max="100" step="1">
                </label>
                <label class="stdsh-row">单次生成上限
                    <input type="number" class="stdsh-num" data-key="maxTokens" min="256" max="65536" step="256">
                </label>
                <div class="stdsh-row">
                    <button type="button" class="stdsh-btn" id="stdsh-open-panel">打开面板 / 自检</button>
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

export function buildPanel() {
    if (panelEl) return;
    panelEl = el('div', 'stdsh-panel');
    panelEl.id = 'stdsh-panel';
    panelEl.innerHTML = `
        <div class="stdsh-panel-header">
            <div class="stdsh-title">ST DSH <span class="stdsh-version">v0.2.0</span></div>
            <div class="stdsh-header-actions">
                <span class="stdsh-status" data-kind="idle">就绪</span>
                <button type="button" class="stdsh-icon-btn" id="stdsh-close" title="关闭">✕</button>
            </div>
        </div>
        <div class="stdsh-panel-body">
            <div class="stdsh-toolbar">
                <button type="button" class="stdsh-btn primary" id="stdsh-self-test">运行自检</button>
                <button type="button" class="stdsh-btn" id="stdsh-clear-log">清空日志</button>
            </div>
            <div class="stdsh-log" id="stdsh-log"></div>
        </div>`;
    document.body.appendChild(panelEl);

    logEl = panelEl.querySelector('#stdsh-log');
    statusEl = panelEl.querySelector('.stdsh-status');
    panelEl.querySelector('#stdsh-close').addEventListener('click', () => togglePanel(false));
    panelEl.querySelector('#stdsh-clear-log').addEventListener('click', () => {
        if (logEl) logEl.innerHTML = '';
    });
    panelEl.querySelector('#stdsh-self-test').addEventListener('click', () => runSelfTest());
}

export function togglePanel(force) {
    if (!panelEl) buildPanel();
    const open = force === undefined ? !panelEl.classList.contains('open') : !!force;
    panelEl.classList.toggle('open', open);
    if (open) {
        appendLog('info', '面板已打开。点击「运行自检」验证注册表与 AgentLoop 链路。');
    }
}

/* ------------------------------ 自检 ------------------------------ */

export async function runSelfTest() {
    if (busy) return;
    const settings = getSettings();
    busy = true;
    setStatus('运行中…', 'busy');

    const controller = new AbortController();
    let generate = null;
    if (settings.useRealGenerate) {
        generate = createStPlanner({ maxTokens: Number(settings.maxTokens) || 4096 });
        appendLog('info', '已启用酒馆当前 API 真实规划（generateRaw）');
    }
    const loop = new AgentLoop({
        registry,
        maxSteps: Number(settings.maxSteps) || 8,
        generate,
        signal: controller.signal,
        onEvent: event => {
            switch (event.type) {
                case 'start':
                    appendLog('info', `开始自检，已注册工具：${event.tools.join(', ') || '（无）'}`);
                    break;
                case 'tool-call':
                    appendLog('call', `→ ${event.name}(${JSON.stringify(event.args)})`);
                    break;
                case 'tool-result':
                    appendLog('result', `← ${event.name}：${typeof event.result === 'string' ? event.result : JSON.stringify(event.result)}`);
                    break;
                case 'tool-error':
                    appendLog('error', `✗ ${event.name}：${event.error}`);
                    break;
                case 'final':
                    appendLog('final', event.content);
                    break;
                case 'limit':
                    appendLog('error', `达到最大步数 ${event.maxSteps}，循环终止`);
                    break;
                case 'abort':
                    appendLog('warn', '循环已中止');
                    break;
                default:
                    break;
            }
        },
    });

    try {
        const result = await loop.run('st-dsh self-test');
        if (result.ok) {
            setStatus('自检通过', 'ok');
            appendLog('success', '自检完成：AgentLoop + 工具注册表工作正常。');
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
    }
}

/* ------------------------------ 初始化 ------------------------------ */

export function initUI() {
    buildSettingsCard();
    const settings = getSettings();
    if (settings.enabled && settings.showFab) {
        buildFab();
    }
}
