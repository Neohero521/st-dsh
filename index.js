// index.js — st-dsh 入口
// SillyTavern 第三方扩展（纯前端 ESM，零服务端改动）。
// 启动方式对齐 st-agent：原生 DOM ready + 酒馆上下文就绪重试，不依赖全局 jQuery。
try { document.documentElement.dataset.stdshMod = String(Date.now()); } catch (e) { /* 标记失败不影响启动 */ }

import { getContext } from '../../../extensions.js';
import { loadSettings, getSettings } from './src/settings.js';
import { registry } from './src/registry.js';
import { registerEchoTool } from './src/tools/echo.js';
import { AgentLoop } from './src/agent-loop.js';
import { createStPlanner } from './src/planner.js';
import { initUI, togglePanel, runSelfTest } from './src/ui.js';

const VERSION = '0.2.0';

function initialize() {
    loadSettings();

    // 1) 注册骨架自带工具
    registerEchoTool();

    // 2) 注册核心插件（dsh「万物皆插件」心智模型的最小落地）
    registry.registerPlugin({
        name: 'st-dsh-core',
        apply() {
            registry.registerService('agentLoop', AgentLoop);
        },
        onReady() {
            console.log('[st-dsh] core plugin ready, tools =', registry.listTools().map(t => t.name));
        },
    });
    registry.start();

    // 3) 构建设置卡片 / 悬浮球 / 面板
    initUI();

    // 4) 二次开发调试出口（与 st-agent 的 window.STAgent 同风格）
    window.STDSH = {
        version: VERSION,
        registry,
        get settings() { return getSettings(); },
        open: () => togglePanel(true),
        close: () => togglePanel(false),
        selfTest: runSelfTest,
        run: (input, opts = {}) => {
            const { real = false, maxTokens, generate, ...loopOpts } = opts;
            const planner = generate ?? (real ? createStPlanner({ maxTokens }) : undefined);
            return new AgentLoop({ registry, generate: planner, ...loopOpts }).run(input);
        },
    };

    console.log(`[st-dsh] v${VERSION} booted`);
}

let bootAttempts = 0;

function contextReady() {
    try {
        if (typeof getContext !== 'function') return false;
        const ctx = getContext();
        return !!(ctx && typeof ctx === 'object');
    } catch {
        return false;
    }
}

function boot() {
    if (window.__stdshBooted) return;
    try {
        if (!contextReady()) throw new Error('酒馆上下文还没就绪');
        initialize();
        window.__stdshBooted = true;
    } catch (error) {
        bootAttempts += 1;
        if (bootAttempts <= 6) {
            // 400ms / 800ms / 1.2s… 逐次退避，最多 6 次
            setTimeout(boot, 400 * bootAttempts);
        } else {
            console.error('[st-dsh] 初始化失败：', error);
        }
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
    boot();
}

// 极端情况：脚本注入时 body 尚未建好，再排一次 window load，幂等无副作用。
window.addEventListener('load', () => { setTimeout(boot, 0); }, { once: true });
