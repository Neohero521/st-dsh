// index.js — st-dsh 入口（纯前端 ESM，酒馆内 dsh 内核；生成恒走酒馆真实模型 st）
// SillyTavern 第三方扩展（纯前端 ESM，零服务端改动）。
// 启动方式对齐 st-agent：原生 DOM ready + 酒馆上下文就绪重试，不依赖全局 jQuery。
try { document.documentElement.dataset.stdshMod = String(Date.now()); } catch (e) { /* 标记失败不影响启动 */ }

import { getContext } from '../../../extensions.js';
import { loadSettings, getSettings } from './src/settings.js';
import { createContext, mountDsh } from './src/dsh/index.js';
import { createStLlmAdapter } from './src/planner.js';
import { initUI, togglePanel, runSelfTest } from './src/ui.js';

const VERSION = '0.60.3';

function initialize() {
    loadSettings();
    const settings = getSettings();

    // 1) 创建根 Context 并挂载 dsh 核心服务（sessions/tools/systemPrompt/llm/agents/agentLoop）
    const dshCtx = createContext({ name: 'st-dsh' });
    mountDsh(dshCtx, {
        loop: { maxSteps: Number(settings.maxSteps) || 8 },
        approval: { permissionMode: settings.permissionMode || 'standard', autoApproveLow: settings.autoApproveLow !== false },
        persistence: { enabled: settings.persistSessions !== false },
        subagents: {
            enabled: settings.subagentEnabled !== false,
            maxDepth: Number(settings.subagentMaxDepth) || 1,
            maxConcurrent: Number(settings.subagentMaxConcurrent) || 4,
            defaultMaxSteps: Number(settings.subagentDefaultMaxSteps) || 8,
            timeoutMs: Number(settings.subagentTimeoutMs) || 600000,
        },
        skills: {
            enabled: settings.skillsEnabled !== false,
            catalogDescriptionMaxLength: Number(settings.skillsCatalogMaxLength) || 500,
            settingsSkills: Array.isArray(settings.skillsCustom) ? settings.skillsCustom : [],
        },
        toolPlugins: {
            enabled: settings.toolPluginsEnabled !== false,
            plugins: Array.isArray(settings.toolPlugins) ? settings.toolPlugins : [],
        },
        mcp: {
            enabled: settings.mcpEnabled !== false,
            servers: Array.isArray(settings.mcpServers) ? settings.mcpServers : [],
        },
        sessionQuery: {
            enabled: settings.sessionQueryEnabled !== false,
            defaultLimit: settings.sessionReferenceLimit || 30,
            maxReferenceChars: settings.sessionReferenceMaxChars || 6000,
        },
        webTools: {
            enabled: settings.webToolsEnabled !== false,
            fetchEnabled: settings.webFetchEnabled !== false,
            searchEnabled: settings.webSearchEnabled !== false,
            searchProvider: settings.webSearchProvider || 'searxng',
            searxngBaseUrl: settings.webSearxngBaseUrl || '',
            fetchMaxChars: Number(settings.webFetchMaxChars) || 12000,
            searchMaxResults: Number(settings.webSearchMaxResults) || 8,
            searchSummaryChars: Number(settings.webSearchSummaryChars) || 600,
        },
        repeatGuard: {
            enabled: settings.repeatGuardEnabled !== false,
            thresholds: Array.isArray(settings.repeatGuardThresholds) ? settings.repeatGuardThresholds : [3, 5, 8],
            include: Array.isArray(settings.repeatGuardInclude) ? settings.repeatGuardInclude : [],
            exclude: Array.isArray(settings.repeatGuardExclude) ? settings.repeatGuardExclude : [],
            restartCountAfter: Array.isArray(settings.repeatGuardRestartAfter) ? settings.repeatGuardRestartAfter : [],
            argumentsPreviewChars: Number(settings.repeatGuardPreviewChars) || 500,
        },
        goal: {
            enabled: settings.goalEnabled !== false,
            defaultMaxRounds: Number(settings.goalDefaultMaxRounds) || 256,
            blockedAfterRounds: Number(settings.goalBlockedAfterRounds) || 0,
            injectContext: settings.goalInjectContext !== false,
        },
        goalTool: settings.goalToolEnabled !== false,
        spill: {
            enabled: settings.spillEnabled !== false,
            maxInlineChars: Number(settings.spillMaxInlineChars) || 12000,
            headChars: Number(settings.spillHeadChars) || 3000,
            tailChars: Number(settings.spillTailChars) || 1200,
            readMaxChars: Number(settings.spillReadMaxChars) || 20000,
            redactSecrets: settings.spillRedactSecrets === true,
            deleteOnSessionDelete: settings.spillDeleteOnSessionDelete !== false,
        },
        spillTool: true,
    });

    // 2) 注册模型适配器：恒走酒馆 generateRaw（真实模型）；运行时 ensureAgent 会带酒馆上下文注入重新注册
    dshCtx.llm.registerAdapter('st', createStLlmAdapter({ maxTokens: Number(settings.maxTokens) || 4096 }));

    // 3) 构建设置卡片 / 魔法棒入口 / 事件流面板
    initUI(dshCtx);

    // 4) 二次开发调试出口（与 st-agent 的 window.STAgent 同风格）
    window.STDSH = {
        version: VERSION,
        ctx: dshCtx,
        /** 兼容旧调试出口：registry 即 ctx.tools 服务 */
        get registry() { return dshCtx.tools; },
        get settings() { return getSettings(); },
        open: () => togglePanel(true),
        close: () => togglePanel(false),
        selfTest: () => runSelfTest(dshCtx),
        /**
         * 编程式运行一个 turn。
         * @param {string} input
         * @param {object} [opts] { real, sessionId, maxTokens, maxSteps }
         */
        run: async (input, opts = {}) => {
            const agent = await dshCtx.agents.create({
                sessionId: opts.sessionId,
                agentOptions: {
                provider: 'st',
                    maxTokens: opts.maxTokens || Number(settings.maxTokens) || 4096,
                    maxSteps: opts.maxSteps || Number(settings.maxSteps) || 8,
                },
            });
            return await agent.run(input);
        },
    };

    console.log(`[st-dsh] v${VERSION} booted (dsh kernel: context/session/tools/prompt/llm/agents/loop)`);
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
