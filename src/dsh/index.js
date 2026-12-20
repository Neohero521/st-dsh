// src/dsh/index.js
// st-dsh 内核装配入口（对应 dsh-base 组合行的浏览器精简版）。
// 按依赖顺序挂载核心服务：sessions → tools → systemPrompt → llm → agents → agentLoop，
// 再注册内置 echo 工具。所有服务都在同一个 Context 上，插件可通过 ctx.<key> 取用。

import { createContext } from './context.js';
import { SessionStore } from './session.js';
import { ToolsService } from './tools.js';
import { SystemPromptService } from './system-prompt.js';
import { LlmService } from './llm.js';
import { AgentRegistry } from './agents.js';
import { AgentLoopService } from './agent-loop.js';
import { ApprovalService } from './approval.js';
import { PERMISSION_MODES, PERMISSION_MODE_META, PERMISSION_MODE_ORDER, normalizePermissionMode, modeToApprovalConfig, resolveToolPolicy, buildAuditEntry } from './permission-policy.js';
import { UserQuestionsService } from './user-questions.js';
import { ActionCardsService } from './action-cards.js';
import { SessionTitleService } from './session-title.js';
import { TokenMeterService } from './token-meter.js';
import { CompactionService } from './compaction-service.js';
import { PlanModeService } from './plan-mode.js';
import { SubagentService } from './subagent.js';
import { SkillService } from './skills.js';
import { ToolPluginService } from './tool-plugins.js';
import { McpServerService } from './mcp-client.js';
import { SessionQueryService } from './session-query.js';
import { WebToolsService } from './web-tools.js';
import { SpillService } from './spill-service.js';
import { PersistenceService } from './persistence.js';
import { TodoService } from './todo.js';
import { RepeatGuardService } from './repeat-guard.js';
import { GoalService } from './goal.js';
import { registerEchoTool } from '../tools/echo.js';
import { registerTodoTool } from '../tools/todo.js';
import { registerGoalTools } from '../tools/goal.js';
import { registerBuiltinTools } from '../tools/builtin.js';
import { registerAskUserTool } from '../tools/ask-user.js';
import { registerActionCardTool } from '../tools/action-card.js';
import { registerExitPlanModeTool } from '../tools/exit-plan-mode.js';
import { registerSubagentTool } from '../tools/subagent.js';
import { registerSkillTool } from '../tools/skill.js';
import { registerToolPluginTool } from '../tools/tool-plugin.js';
import { registerMcpTool } from '../tools/mcp.js';
import { registerSessionQueryTools } from '../tools/session-query.js';
import { registerWebTools } from '../tools/web.js';
import { registerSpillReadTool } from '../tools/spill-read.js';

export { createContext } from './context.js';
export { Context } from './context.js';
export * from './events.js';
export { Session, SessionStore, createSessionId } from './session.js';
export { defineTool, ToolRegistry, ToolsService, TOOL_ERROR_CODES } from './tools.js';
export { SystemPromptService } from './system-prompt.js';
export { LlmService } from './llm.js';
export { AgentRegistry, AgentHandle } from './agents.js';
export { AgentLoopService } from './agent-loop.js';
export { ApprovalService, APPROVAL_DECISIONS, approvalPlugin } from './approval.js';
export { PERMISSION_MODES, PERMISSION_MODE_META, PERMISSION_MODE_ORDER, normalizePermissionMode, modeToApprovalConfig, resolveToolPolicy, buildAuditEntry } from './permission-policy.js';
export { UserQuestionsService, QUESTION_INTENTS, QUESTION_RESOLVE_KINDS, userQuestionsPlugin, normalizeQuestion, validateQuestions, normalizeAnswers, projectUserQuestions, buildQuestionRequest, formatAnswersForModel } from './user-questions.js';
export { ActionCardsService, ACTION_CARD_KINDS, ACTION_CARD_RESOLVE_KINDS, actionCardsPlugin, normalizeAction, normalizeField, validateActionCard, buildActionCardRequest, normalizeCardSubmission, formatActionResultForModel, projectActionCards } from './action-cards.js';
export { registerActionCardTool, ACTION_CARD_TOOL_NAME } from '../tools/action-card.js';
export { registerAskUserTool, ASK_USER_TOOL_NAME } from '../tools/ask-user.js';
export { registerExitPlanModeTool, EXIT_PLAN_MODE_TOOL_NAME, PLAN_REVIEW_QUESTION_ID, PLAN_APPROVE_LABEL, PLAN_REVISE_LABEL, PLAN_ABANDON_LABEL, resolvePlanReviewDecision } from '../tools/exit-plan-mode.js';
export { SessionTitleService, sessionTitlePlugin, TITLE_SOURCES, normalizeTitle, buildTitlePrompt, pickFirstUserText, shouldAutoTitle } from './session-title.js';
export { TokenMeterService, tokenMeterPlugin, TOKEN_METER_EVENTS, DEFAULT_CONTEXT_WINDOW, COMPACT_WARN_RATIO, COMPACT_CRITICAL_RATIO, estimateTextTokens, estimateContentTokens, estimateMessageTokens, estimateMessagesTokens, extractUsageFromResponse, normalizeContextWindow, computePressure } from './token-meter.js';
export { CompactionService, compactionPlugin, COMPACTION_SERVICE_EVENTS } from './compaction-service.js';
export { PlanModeService, planModePlugin, PLAN_POLICY_ORDER, PLAN_POLICY_TEXT, validatePlanMarkdown } from './plan-mode.js';
export { SubagentService, subagentPlugin, SUBAGENT_ERROR_CODES, DEFAULT_MAX_DEPTH, DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_STEPS, DEFAULT_TIMEOUT_MS, delegationDepthOf, resolveChildDepth, resolveChildAgentOptions, buildChildSessionMeta, normalizeSubagentName, normalizeSubagentTask, projectChildResult, SUBAGENT_DELEGATION_CONTEXT } from './subagent.js';
export { registerSubagentTool, SUBAGENT_TOOL_NAME } from '../tools/subagent.js';
export { SkillService, skillPlugin, SKILL_ERROR_CODES, SKILL_CATALOG_SECTION, SKILL_CATALOG_ORDER, DEFAULT_CATALOG_DESC_MAX, isSkillName, normalizeSkillName, parseSkillFrontmatter, normalizeSkill, projectSkillSummary, renderSkillCatalog, renderSkillContent } from './skills.js';
export { registerSkillTool, SKILL_TOOL_NAME } from '../tools/skill.js';
export { ToolPluginService, toolPluginPlugin, TOOL_PLUGIN_ERROR_CODES, isPluginId, normalizePluginId, normalizePluginMeta, extractPluginManifest, projectPluginInfo } from './tool-plugins.js';
export { registerToolPluginTool, TOOL_PLUGIN_LIST_NAME } from '../tools/tool-plugin.js';
export { McpServerService, mcpPlugin, MCP_ERROR_CODES, publicMcpToolName, normalizeMcpServerConfig, extractMcpText, parseJsonRpcResponse, projectMcpServerInfo } from './mcp-client.js';
export { registerMcpTool, MCP_SERVER_LIST_NAME } from '../tools/mcp.js';
export { SessionQueryService, sessionQueryPlugin, SESSION_QUERY_ERROR_CODES, normalizeSessionSummary, sessionMessages, searchSessionMessages, buildSessionReferenceText, rankSessionSummaries } from './session-query.js';
export { registerSessionQueryTools, SESSION_SEARCH_NAME, SESSION_READ_NAME, SESSION_REFERENCE_NAME } from '../tools/session-query.js';
export { WebToolsService, webToolsPlugin, WEB_TOOLS_ERROR_CODES, WEB_SEARCH_PROVIDERS, normalizeWebUrl, htmlToText, decodeHtmlEntities, extractHtmlTitle, parseSearxngResults, parseDuckDuckGoResults, normalizeSearchResponse, buildFetchOutput, buildSearchOutput } from './web-tools.js';
export { registerWebTools, WEB_FETCH_NAME, WEB_SEARCH_NAME } from '../tools/web.js';
export { SpillService, spillPlugin, SPILL_SERVICE_NAME } from './spill-service.js';
export { registerSpillReadTool, SPILL_READ_NAME, SPILL_READ_ERROR_CODES } from '../tools/spill-read.js';
export { DEFAULT_SPILL_CONFIG, resolveSpillConfig, shouldSpillText, buildSpillReplacement, buildSpillNotice, sanitizeName, sanitizeSessionId, buildLocator, parseLocator, estimateBytes, redactSecrets, SPILL_MARKER } from './spill.js';
export { MemorySpillStore, IndexedDbSpillStore, createDefaultSpillStore, SpillStoreError, IDB_RETRIEVAL_HINT, MEM_RETRIEVAL_HINT } from './spill-store.js';
export { RepeatGuardService, repeatGuardPlugin, DEFAULT_REPEAT_GUARD_CONFIG, GENTLE_REMINDER, sortJsonValue, canonicalize, wildcardToRegExp, validateThresholds, normalizeThresholds, normalizePatternList, previewArguments, normalizeRepeatGuardConfig, isToolTracked, advanceRepeatChain, buildDetailedReminder } from './repeat-guard.js';
export { compactSession, recoverStaleCompactionLocks, DEFAULT_KEEP_RECENT, SUMMARY_MAX_TOKENS, DEFAULT_TOOL_RESULT_MAX_CHARS, serializeEventsForSummary, heuristicSummary, buildCompactMessages } from './compact.js';
export { pruneToolResultText, pruneSessionToolResults, getPrunedContentMap, codePointLength, PRUNE_MARKER, DEFAULT_PRUNE_CONFIG } from './tool-result-pruner.js';
export { offloadImagesInContent, offloadSessionImages, getOffloadedSeqSet, blocksToPlainText, IMAGE_PLACEHOLDER } from './image-offload.js';
export { PersistenceService, MemoryStorage, LocalStorageBackend, summarizeTitle, persistencePlugin } from './persistence.js';
export { TodoService, normalizeTodos, replayTodos, todoPlugin, TODO_STATUSES } from './todo.js';
export { registerTodoTool, TODO_WRITE_TOOL_NAME } from '../tools/todo.js';
export { GoalService, goalPlugin, GoalError, GOAL_PHASES, GOAL_OPERATIONS, GOAL_ERROR_CODES, DEFAULT_GOAL_CONFIG, normalizeGoalConfig, foldGoal, projectGoalView, decodeGoalChange, applyGoalEvent, applyGoalChange, parseGoalCommand, renderGoalCommandResult, renderGoalRoundPrompt, buildGoalContextNotice, goalValueForTool, goalPhaseLabel, goalCommandHint, newGoalId, resolveObjective, resolveMaxGoalRounds, resolveBlockReason } from './goal.js';
export { registerGoalTools, GOAL_GET_TOOL_NAME, GOAL_TOOL_NAME } from '../tools/goal.js';
export { registerBuiltinTools, evaluateExpression, describeDateTime } from '../tools/builtin.js';

/**
 * 挂载 dsh 内核到给定 Context（缺省新建根 Context）。
 * @param {import('./context.js').Context} [ctx]
 * @param {object} [options]
 * @param {object} [options.loop] AgentLoopService 配置 { maxSteps, maxParallelToolCalls }
 * @param {boolean} [options.echo=true] 是否注册内置 echo 工具
 * @param {object} [options.approval] ApprovalService 配置 { autoApproveLow, defaultDenyHigh }
 * @param {object} [options.questions] UserQuestionsService 配置 { defaultTimeoutMs, noUiPolicy }
 * @param {object} [options.actionCards] ActionCardsService 配置 { defaultTimeoutMs, noUiPolicy }
 * @param {object} [options.approval] ApprovalService 配置 { permissionMode, autoApproveLow, defaultDenyHigh, auditLimit }
 * @param {object} [options.persistence] PersistenceService 配置 { enabled, backend, debounceMs }
 * @param {object} [options.titles] SessionTitleService 配置 { enabled, maxChars, generate }
 * @param {object} [options.tokenMeter] TokenMeterService 配置 { defaultContextWindow, warnRatio, criticalRatio, imageTokens }
 * @param {object} [options.compaction] CompactionService 配置 { enabled, autoCompact, autoCompactRatio, keepRecent, pruneToolResults, toolResultMaxChars, imageOffload, maxTokens, cooldownMs }
 * @param {object} [options.planMode] PlanModeService 配置 { enabled, defaultActive, policyText }
 * @param {object} [options.subagents] SubagentService 配置 { enabled, maxDepth, maxConcurrent, defaultMaxSteps, timeoutMs }
 * @param {boolean} [options.subagentTool=true] 是否注册 subagent 委派工具
 * @param {object} [options.skills] SkillService 配置 { enabled, catalog, catalogDescriptionMaxLength, builtin, settingsSkills }
 * @param {boolean} [options.skillTool=true] 是否注册 skill 技能加载工具（关闭时目录段联动不注入）
 * @param {object} [options.toolPlugins] ToolPluginService 配置 { enabled, autoLoad, plugins }
 * @param {boolean} [options.toolPluginTool=true] 是否注册 tool_plugin_list 只读工具
 * @param {object} [options.mcp] McpServerService 配置 { enabled, autoConnect, servers, fetchImpl }
 * @param {boolean} [options.mcpTool=true] 是否注册 mcp_server_list 只读工具
 * @param {object} [options.sessionQuery] SessionQueryService 配置 { enabled, defaultLimit, maxReferenceChars, searchLimit }
 * @param {boolean} [options.sessionQueryTool=true] 是否注册 session_search/read/reference 只读工具
 * @param {object} [options.webTools] WebToolsService 配置 { enabled, fetchEnabled, searchEnabled, searchProvider, searxngBaseUrl, fetchMaxChars, searchMaxResults, searchSummaryChars, timeoutMs, preferStProxy }
 * @param {boolean} [options.webTool=true] 是否注册 web_fetch/web_search 只读工具
 * @param {object} [options.spill] SpillService 配置 { enabled, maxInlineChars, headChars, tailChars, readMaxChars, redactSecrets, deleteOnSessionDelete, store }
 * @param {boolean} [options.spillTool=true] 是否注册 spill_read 只读工具
 * @param {object} [options.repeatGuard] RepeatGuardService 配置 { enabled, thresholds, include, exclude, restartCountAfter, argumentsPreviewChars }
 * @param {object} [options.todo] TodoService 配置 { allowParallelInProgress }
 * @param {boolean} [options.todoTool=true] 是否注册 todo_write 工具
 * @param {object} [options.goal] GoalService 配置 { enabled, defaultMaxRounds, blockedAfterRounds, injectContext }
 * @param {boolean} [options.goalTool=true] 是否注册 goal_get（只读低危）/ goal（写操作高危审批）工具
 * @param {boolean} [options.builtinTools=true] 是否注册 calculator/datetime 内置工具
 * @param {boolean} [options.askUserTool=true] 是否注册 ask_user_question 澄清提问工具
 * @param {boolean} [options.actionCardTool=true] 是否注册 action_card 通用动作卡工具
 * @param {boolean} [options.exitPlanTool=true] 是否注册 exit_plan_mode 计划评审工具
 * @returns {import('./context.js').Context}
 */
export function mountDsh(ctx, options = {}) {
    const root = ctx || createContext({ name: 'st-dsh' });

    root.plugin(SessionStore);
    root.plugin(ToolsService);
    root.plugin(SystemPromptService);
    root.plugin(LlmService);
    root.plugin(AgentRegistry);
    root.plugin(AgentLoopService, options.loop || {});
    // 审批在工具管线之后挂载（pre-execute 监听器按注册顺序执行，approval 需在 execute 前决策）
    root.plugin(ApprovalService, options.approval || {});
    // 重复工具调用护栏（post-execute 观察入队 + pre-step 瞬态提醒注入；只提醒不否决，v0.55.0）
    root.plugin(RepeatGuardService, options.repeatGuard || {});
    // 澄清提问服务（ask_user_question 工具依赖它，需在注册工具前挂载）
    root.plugin(UserQuestionsService, options.questions || {});
    // 通用动作卡服务（action_card 工具依赖它，需在注册工具前挂载；与 questions/approval 同构交互 seam）
    root.plugin(ActionCardsService, options.actionCards || {});
    // 任务清单服务（todo_write 工具依赖它，需在注册工具前挂载）
    root.plugin(TodoService, options.todo || {});
    // 长期目标服务（goal_get/goal 工具依赖它；事件溯源 + CAS + 四阶段生命周期 + pre-step 上下文注入，v0.56.0）
    root.plugin(GoalService, options.goal || {});
    // 持久化订阅 session/event，放在最后挂载以覆盖全部会话事件
    root.plugin(PersistenceService, options.persistence || {});
    // 会话自动标题服务（依赖 persistence 落盘；generate 由 UI 装配层注入）
    root.plugin(SessionTitleService, options.titles || {});
    // 上下文/token 计量（usage 锚定 + 估算回退 + 压缩阈值信号；ST 窗口/usage 由 UI 装配层注入）
    root.plugin(TokenMeterService, options.tokenMeter || {});
    // 上下文压缩服务（自动阈值 / 手动入口 / 崩溃锁恢复；运行时取 tokenMeter 信号与 compact 编排）
    root.plugin(CompactionService, options.compaction || {});
    // 计划模式服务（plan:policy 段 order50 + plan/mode 持久事件；exit_plan_mode 工具依赖它与 questions）
    root.plugin(PlanModeService, options.planMode || {});
    // 子代理委派服务（in-process spawn：独立子会话 + 并行 + 深度/权限边界；subagent 工具依赖它）
    root.plugin(SubagentService, options.subagents || {});
    // 技能系统服务（渐进披露：目录段进系统提示，skill 工具按名加载正文；skill 工具依赖它）
    root.plugin(SkillService, { catalog: options.skillTool !== false, ...(options.skills || {}) });
    // 第三方工具插件服务（浏览器 ESM 热重载；tool_plugin_list 只读工具依赖它）
    root.plugin(ToolPluginService, options.toolPlugins || {});
    // MCP 客户端服务（Streamable HTTP 服务器连接 + 工具桥接；mcp_server_list 只读工具依赖它）
    root.plugin(McpServerService, options.mcp || {});
    // 会话结构化查询 + 跨会话引用服务（只读；session_search/read/reference 工具依赖它）
    root.plugin(SessionQueryService, options.sessionQuery || {});
    // 通用联网服务（web_fetch/web_search；ST 服务端代理优先 + 多 provider 搜索归一）
    root.plugin(WebToolsService, options.webTools || {});
    // 大工具结果溢出服务（超长字符串落 IndexedDB，事件只留预览+locator；spill_read 工具依赖它，v0.59.0）
    root.plugin(SpillService, options.spill || {});

    if (options.echo !== false) {
        registerEchoTool(root);
    }
    if (options.todoTool !== false) {
        registerTodoTool(root);
    }
    if (options.goalTool !== false) {
        registerGoalTools(root);
    }
    if (options.builtinTools !== false) {
        registerBuiltinTools(root);
    }
    if (options.askUserTool !== false) {
        registerAskUserTool(root);
    }
    if (options.actionCardTool !== false) {
        registerActionCardTool(root);
    }
    if (options.exitPlanTool !== false) {
        registerExitPlanModeTool(root);
    }
    if (options.subagentTool !== false) {
        registerSubagentTool(root);
    }
    if (options.skillTool !== false) {
        registerSkillTool(root);
    }
    if (options.toolPluginTool !== false) {
        registerToolPluginTool(root);
    }
    if (options.mcpTool !== false) {
        registerMcpTool(root);
    }
    if (options.sessionQueryTool !== false) {
        registerSessionQueryTools(root);
    }
    if (options.webTool !== false) {
        registerWebTools(root);
    }
    if (options.spillTool !== false) {
        registerSpillReadTool(root);
    }
    return root;
}
