// src/settings.js
// 扩展设置：持久化到酒馆 extension_settings['st-dsh']。
// 与 st-agent 同一套稳妥写法：通过 getContext() 取宿主对象，不静态依赖 script.js，
// 避免不同 SillyTavern 版本导出路径差异导致模块加载失败。
// 注意本文件位于 st-dsh/src/ 下，比扩展根目录深一级：
//   st-dsh/src/settings.js -> 上四级才到 public/scripts/extensions.js
// （v0.3.0 曾误写为 ../../../extensions.js，解析到不存在的
//  public/scripts/extensions/extensions.js，导致整个 ESM 模块图 404、扩展完全不加载）。
import { getContext } from '../../../../extensions.js';

export const MODULE = 'st-dsh';

export const DEFAULT_SETTINGS = {
    enabled: true,         // 启动时是否构建魔法棒入口与面板
    maxTokens: 4096,       // 酒馆真实规划（generateRaw）单次生成上限
    maxSteps: 8,            // AgentLoop 最大步数
    autoBoot: false,        // 预留：酒馆启动后自动运行任务
    autoApproveLow: true,   // 低危工具（risk=low，如 echo）自动放行；中高危弹审批卡片
    persistSessions: true,  // 会话持久化到 localStorage（刷新后可在会话列表恢复）
    compactKeepRecent: 6,   // /compact 保留最近 N 条 USER/ASSISTANT 消息，更早的事件进入摘要
    stStreamDelay: 12,      // st 适配器拿到完整 generateRaw 后平滑分片的间隔 ms（0=一次性吐出）
    // v0.12.0 酒馆深度桥接
    stInjectContext: true,    // 真实生成时注入当前酒馆角色卡/世界书/最近聊天/宏
    stContextRecent: 12,      // 注入最近 N 条酒馆聊天
    stInjectCharacter: true,  // 注入当前角色卡
    stInjectWorldInfo: true,  // 注入当前激活世界书
    stSubstituteMacros: true,  // 注入前对聊天文本做宏替换
    stHostTools: true,        // 注册 st_* 宿主动作工具（只读自动、写/命令高危审批）
    stBridge: true,           // 订阅酒馆事件并显示顶部状态胶囊
    // v0.38.0 AI 静默补全面板默认值（st_ai_generate：当前预设开关 + 流式开关）
    aiGenUsePreset: false,    // 是否调用当前启用预设（true=generate 完整预设能力；false=generateRaw 纯净隔离）
    aiGenStream: false,       // 流式/非流式请求（should_stream 透传，工具仍一次性返回全文）
    aiGenIsolate: true,       // 预设模式下隔离角色卡/人设/世界书/聊天记录（借预设能力但不扮演）
    aiGenReturnReasoning: false, // 结果是否带回模型思考 reasoning
    aiGenMaxTokens: 0,        // 0=不覆盖（沿用预设/模型上限）；否则 1-32768
    // v0.38.1 对话工作台主回复生成开关（对话 tab「模型与生成设置」弹窗）
    chatUsePreset: true,       // 对话是否读取当前预设：true=ST 原生 generateQuietPrompt 完整预设管线（Prompt Manager 套模板/采样/角色/世界书，无需酒馆助手）；false=纯净 generateRaw
    chatUseTavernHelper: false, // v0.40.0 酒馆助手增强通道：true 且已装 JS-Slash-Runner 时走 th.generate 完整预设/真流式；false=默认 ST 原生通道
    chatStream: false,         // 对话回复流式总开关：true=请求 should_stream + 逐字动画；false=非流式一次性返回
    chatIntentFirst: true,      // v0.39.2 意图先行：回复前先输出【意图分析/执行计划】，UI 折叠为思考卡；false=关闭协议注入
    chatAutoTitle: true,        // v0.42.0 首条消息后经当前通道异步生成 ≤20 字会话标题；手动重命名后锁定，失败回退首条消息派生
    permissionMode: 'standard', // v0.43.0 工具权限模式：safe=低危也审批 / standard=低危自动·中高危确认 / full=全自动·中高危审计（纯浏览器扩展，无 OS 沙箱）
    tokenMeterEnabled: true,    // v0.44.0 对话顶部上下文用量进度条（usage 锚定优先，无 usage 时启发式估算）
    tokenContextWindow: 0,      // v0.44.0 手动上下文窗口（0=自动读 ST/未知按 32k 保守估算）
    autoCompact: true,          // v0.45.0 上下文超阈值自动压缩（agent-loop step 前触发；手动 /compact 优先、互斥）
    autoCompactRatio: 0.9,      // v0.45.0 自动压缩触发占用比（0.8-0.95，默认 critical 0.9）
    compactPruneToolResults: true,   // v0.45.0 压缩前裁剪超长工具结果（保留头尾 + 中间裁剪标记）
    compactToolResultMaxChars: 12000, // v0.45.0 工具结果裁剪阈值（Unicode 码点）
    compactImageOffload: true,  // v0.45.0 压缩时把旧窗口图片转占位文本（保留最近窗口图片）
    planMode: false,            // v0.46.0 计划模式偏好（默认关）；实际激活以当前会话 plan/mode 持久事件为准，/plan 或模型弹窗勾选切换
    // v0.47.0 in-process 子代理委派（subagent 工具）
    subagentEnabled: true,        // 允许主代理派生隔离上下文的子代理（默认开；关闭后工具返回 SUBAGENT_DISABLED）
    subagentMaxDepth: 1,          // 子代理递归深度上限（0=禁止委派；默认 1 层，子代理不能再派生孙代理）
    subagentMaxConcurrent: 4,     // 并行子代理上限（spawnMany / 一条消息多个调用）
    subagentDefaultMaxSteps: 8,   // 子代理默认最大 agent step 数
    subagentTimeoutMs: 600000,    // 单个子代理超时（毫秒，上限 600000）
    // v0.48.0 技能系统（skill 渐进披露：目录进系统提示，skill 工具按名加载完整正文）
    skillsEnabled: true,          // 技能系统总开关（关闭后不注入目录、skill 工具返回 SKILLS_DISABLED）
    skillsCatalogMaxLength: 500,  // 目录中每条技能简介最大字符数（≥3）
    skillsCustom: [],             // 用户自定义技能：{name,description,content} 对象或 SKILL.md 字符串数组
    // v0.49.0 第三方工具插件热重载（浏览器 ESM；模型只读 list，安装/重载/卸载仅 UI 显式授权）
    toolPluginsEnabled: true,
    toolPlugins: [],              // [{id,name,version,source,sourceType,enabled,installedAt}]
    // v0.50.0 MCP 客户端（Streamable HTTP；模型只读 list，连接/添加仅 UI 显式操作）
    mcpEnabled: true,
    mcpServers: [],               // [{id,name,url,transport,risk,headers,enabled,toolTimeoutMs}]
    // v0.51.0 会话结构化查询 + 跨会话 @引用（只读工具 + composer @ 历史会话）
    sessionQueryEnabled: true,
    sessionReferenceLimit: 12,    // 跨会话引用默认最近消息条数
    sessionReferenceMaxChars: 6000,
    // v0.52.0 通用联网工具（web_fetch/web_search；ST 服务端代理优先，密钥在 ST 侧）
    webToolsEnabled: true,
    webFetchEnabled: true,
    webSearchEnabled: true,
    webSearchProvider: 'searxng', // searxng/tavily/serper/zai/serpapi/duckduckgo
    webSearxngBaseUrl: '',        // SearXNG 实例 baseUrl（provider=searxng 时必填）
    webFetchMaxChars: 12000,
    webSearchMaxResults: 8,
    webSearchSummaryChars: 600,
    // v0.55.0 重复工具调用护栏（精简移植 dsh guard/repeat-tool-reminder；只提醒不否决，阈值默认 [3,5,8]）
    repeatGuardEnabled: true,          // 重复调用提醒总开关（关闭后 post-execute 不计数、pre-step 不注入）
    repeatGuardThresholds: [3, 5, 8],  // 连续重复次数触发阈值（整数≥2，去重升序；首档温和、后续详细）
    repeatGuardInclude: [],            // 仅跟踪这些工具名（* 通配；空=全部跟踪）
    repeatGuardExclude: [],           // 透明工具名（* 通配；既不计数也不重置）
    repeatGuardRestartAfter: [],       // 成功调用即删链的工具名（如 wait/job 读状态；* 通配）
    repeatGuardPreviewChars: 500,      // 详细提醒参数预览最大字符数（链 key 始终用完整参数）
    // v0.56.0 长期目标子系统（精简移植 dsh goal：跨 turn 单一目标 + 生命周期/轮次预算；事件溯源）
    goalEnabled: true,             // 目标服务/工具/UI 总开关（关闭后不挂载、不注入上下文）
    goalDefaultMaxRounds: 256,    // 新建目标未指定轮次上限时的默认值（正整数）
    goalBlockedAfterRounds: 0,     // 模型自报 blocked 前所需连续目标轮数（0=不启用阈值；st-dsh 默认不自动续跑，故关闭）
    goalInjectContext: true,       // 每 turn 第一步把 active 目标摘要作为瞬态上下文注入（不持久化）
    goalToolEnabled: true,         // 注册 goal_get（只读）/ goal（写，高危审批）工具
    // v0.58.0 楼层自动同步（B2）：每轮助手最终回复自动追加到当前打开的酒馆聊天楼层。
    // 属高危写操作，默认关闭；开启即视为用户显式授权（直调写入内核，不走逐条审批）。
    stAutoSyncToChat: false,        // 总开关：助手最终回复自动写入当前 ST 聊天（默认关）
    stAutoSyncSkipManual: true,     // 本轮已成功调用 st_send_message 时不重复写入（防重复楼层）
    stAutoSyncStripIntent: true,    // 写入前剥离「意图分析/执行计划」思考区，只同步最终正文
    // v0.59.0 大工具结果溢出（spill）：超长字符串工具结果落 IndexedDB，会话事件只留首尾预览+locator，
    // 避免 localStorage 被完整工具输出撑爆；模型经 spill_read 按 locator 读回全文。
    spillEnabled: true,             // 溢出总开关（IDB 不可用时自动降级内存/头尾裁剪，不阻断对话）
    spillMaxInlineChars: 12000,     // 触发溢出的码点阈值（与 compactToolResultMaxChars 对齐）
    spillHeadChars: 3000,           // 预览保留头部码点数
    spillTailChars: 1200,           // 预览保留尾部码点数（页脚 locator 落在尾部）
    spillReadMaxChars: 20000,       // spill_read 单次读回硬上限（码点）
    spillRedactSecrets: false,      // spill_read 读回时是否对明显密钥模式脱敏（默认关）
    spillDeleteOnSessionDelete: true, // 删除会话时清理其 IDB 溢出产物
};

/** 读取并合并默认设置；返回宿主上的设置对象引用。 */
export function loadSettings() {
    const ctx = getContext();
    ctx.extensionSettings[MODULE] = ctx.extensionSettings[MODULE] || {};
    const raw = ctx.extensionSettings[MODULE];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (raw[key] === undefined || raw[key] === null) {
            raw[key] = value;
        }
    }
    return raw;
}

/** 防抖保存（酒馆原生 saveSettingsDebounced）。 */
export function saveSettings() {
    try {
        const ctx = getContext();
        ctx.saveSettingsDebounced?.();
    } catch (err) {
        console.error('[st-dsh] 保存设置失败：', err);
    }
}

export function getSettings() {
    return getContext().extensionSettings[MODULE];
}
