// src/dsh/events.js
// dsh 事件分类常量：命名与上游 deepseek-ai/deepseek-harness 对齐（MIT）。
// 三域：Session 持久事件（追加进日志）、Agent 实时事件（agent/*）、Capability 事件（tools/*、fs/*）。
// 参考：docs/architecture.md「Events」。

export const SESSION_EVENTS = {
    SESSION_EVENT: 'session/event',
    SESSION_CREATED: 'session/created',
    SESSION_DISPOSED: 'session/disposed',
    TURN_START: 'turn/start',
    TURN_END: 'turn/end',
    STEP_START: 'step/start',
    STEP_END: 'step/end',
    SYSTEM_MESSAGE: 'system/message',
    USER_MESSAGE: 'user/message',
    ASSISTANT_MESSAGE: 'assistant/message',
    TOOL_CALL: 'tool/call',
    TOOL_RESULT: 'tool/result',
    TODO_WRITE: 'todo/write', // 任务清单整体快照（log-only UI 状态，不进模型历史，对齐 dsh todo/write）
    COMPACTION_SUMMARY: 'compaction/summary', // 上下文压缩摘要（追加式，data.throughSeq 标记被覆盖边界，对齐官方 compaction/summary）
    COMPACTION_START: 'compaction/start', // 压缩锁开始（turn=null 手动；崩溃遗留 start 无匹配 end 可检测，对齐官方 compaction/start）
    COMPACTION_END: 'compaction/end',     // 压缩锁释放（ok/error；失败也闭合，避免虚假持锁，对齐官方 compaction/end）
    TOOL_RESULT_PRUNED: 'tool/result-pruned', // 长工具结果头尾裁剪的持久替换记录（原事件保留，deriveMessages 按 callId 取最新裁剪）
    IMAGE_OFFLOAD: 'image/offload',       // 图片转占位的持久决策（data.targets=[{seq,imageIndexes}]，对齐官方 image/offload）
    SESSION_TITLE: 'session/title', // 会话标题更新（追加式 log-only 事件，data.title/source；不进模型历史）
    APPROVAL_AUDIT: 'approval/audit', // 权限审计（full 档自动放行中高危）：追加式持久事件，随会话落盘，不进模型历史
    PLAN_MODE: 'plan/mode', // 计划模式开关（log-only 整值替换，data.active；不进模型历史，对齐 dsh plan/mode）
    GOAL_CHANGE: 'goal/change', // 长期目标变更（完整快照或 clear 墓碑；log-only 事件溯源，不进模型历史，对齐 dsh goal/change）
};

// 任务清单实时域（UI 订阅；持久化与回放走 SESSION_EVENT 的 todo/write）。
export const TODO_EVENTS = {
    TODO_CHANGED: 'todo/changed',
};

// agent/assistant-stream 瞬态帧阶段（对齐官方 AssistantStreamAttempt 的 start/chunk/end）。
// 这些帧只驱动 UI 打字机，不进 session 日志；最终完整回复仍以 assistant/message 持久落盘。
export const STREAM_PHASE = {
    START: 'start',
    CHUNK: 'chunk',
    END: 'end',
};

export const AGENT_EVENTS = {
    AGENT_CREATED: 'agent/created',
    AGENT_PRE_STEP: 'agent/pre-step',   // waterfall：可 reject / rewrite
    AGENT_REQUEST: 'agent/request',     // waterfall：调整采样等
    AGENT_STREAM: 'agent/assistant-stream',
    AGENT_TURN_STOPPING: 'agent/turn-stopping', // serial，无 next
    AGENT_REQUEST_ERROR: 'agent/request-error',
    AGENT_INBOX: 'agent/inbox/spliced',
};

// 子代理委派域（in-process spawn：主代理派生隔离上下文的子 agent，P1-1）。
export const SUBAGENT_EVENTS = {
    SUBAGENT_START: 'subagent/start',
    SUBAGENT_END: 'subagent/end',
};

// 技能系统域（P1-2 渐进披露：目录同步 + 模型按名加载正文）。
export const SKILL_EVENTS = {
    SKILL_CATALOG: 'skill/catalog',
    SKILL_LOADED: 'skill/loaded',
};

// 第三方工具插件域（P1-3 浏览器 ESM 插件热重载）。
export const TOOL_PLUGIN_EVENTS = {
    PLUGIN_INSTALLED: 'tool-plugin/installed',
    PLUGIN_LOADED: 'tool-plugin/loaded',
    PLUGIN_UNLOADED: 'tool-plugin/unloaded',
    PLUGIN_REMOVED: 'tool-plugin/removed',
    PLUGIN_ERROR: 'tool-plugin/error',
};

// MCP 客户端域（P1-4 Streamable HTTP 服务器连接与工具同步）。
export const MCP_EVENTS = {
    SERVER_ADDED: 'mcp/server-added',
    SERVER_CONNECTED: 'mcp/server-connected',
    SERVER_DISCONNECTED: 'mcp/server-disconnected',
    SERVER_REMOVED: 'mcp/server-removed',
    SERVER_ERROR: 'mcp/server-error',
    TOOLS_SYNCED: 'mcp/tools-synced',
};

export const TOOL_EVENTS = {
    TOOLS_CHANGE: 'tools/change',
    TOOLS_PRE_EXECUTE: 'tools/pre-execute', // waterfall：allow / deny / ask
    TOOLS_EXECUTE: 'tools/execute',         // waterfall：包裹分发（超时/重试）
    TOOLS_POST_EXECUTE: 'tools/post-execute', // waterfall：检查/替换结果
    TOOLS_RESULT: 'tools/result',           // observe：冻结的最终结果
};

// 工具审批域（对应 dsh approval.request 的浏览器精简版）。
export const APPROVAL_EVENTS = {
    APPROVAL_REQUEST: 'approval/request',   // emit：UI 监听后渲染审批卡片
    APPROVAL_RESOLVED: 'approval/resolved',   // emit：决策完成（allowed/rejected/cancelled）
    APPROVAL_AUDIT: 'approval/audit',       // emit：full 档自动放行中高危的审计记录（实时域）
};

// 通用澄清提问域（对应 dsh interaction/user-questions + tool-ask-user 的浏览器精简版）。
// 模型通过 ask_user_question 工具挂起 turn，UI 渲染结构化问题卡，用户提交后答案回灌工具结果。
export const USER_QUESTIONS_EVENTS = {
    QUESTIONS_REQUEST: 'user-questions/request',     // emit：UI 监听后渲染提问卡
    QUESTIONS_RESOLVED: 'user-questions/resolved',  // emit：答案提交（ok/skipped/timedOut/cancelled）
    QUESTIONS_CANCELLED: 'user-questions/cancelled', // emit：turn 中止等外部取消
};

// 通用动作卡域（P1-8：确认 / 选择 / 表单 / 进度，与 approval、user-questions 同构的交互 seam）。
// 模型通过 action_card 工具挂起 turn，UI 渲染动作卡；用户点动作/提交表单后结果回灌工具。
export const ACTION_CARDS_EVENTS = {
    CARD_REQUEST: 'action-cards/request',      // emit：UI 监听后渲染动作卡
    CARD_RESOLVED: 'action-cards/resolved',    // emit：动作提交（answered/skipped/timedOut/cancelled）
    CARD_CANCELLED: 'action-cards/cancelled',  // emit：turn 中止等外部取消
    CARD_UPDATED: 'action-cards/updated',      // emit：进度等卡片状态更新（不结算）
};

// 工具护栏域（v0.55.0 重复调用提醒；只观察增强，绝不否决/改写工具调用）。
export const GUARD_EVENTS = {
    REPEAT_REMINDER: 'guard/repeat-reminder', // emit：检测到连续重复调用并生成提醒（UI 可渲染轻量提示）
};

// 长期目标域（v0.56.0 精简移植 dsh goal：事件溯源 + CAS + 四阶段生命周期 + 进程本地 activation）。
export const GOAL_EVENTS = {
    GOAL_CHANGED: 'goal/changed', // emit：一次获准的目标变更已提交（payload {session,change}）
    GOAL_ACTIVATION_CHANGED: 'goal/activation-changed', // emit：进程本地续跑资格变化（不持久化）
};

export const ALL_EVENTS = {
    ...SESSION_EVENTS,
    ...AGENT_EVENTS,
    ...TOOL_EVENTS,
    ...APPROVAL_EVENTS,
    ...USER_QUESTIONS_EVENTS,
    ...ACTION_CARDS_EVENTS,
    ...GUARD_EVENTS,
    ...GOAL_EVENTS,
    ...TODO_EVENTS,
    ...SUBAGENT_EVENTS,
    ...SKILL_EVENTS,
    ...TOOL_PLUGIN_EVENTS,
    ...MCP_EVENTS,
};
