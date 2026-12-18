# ST DSH · 酒馆内的 dsh

SillyTavern 第三方扩展：把 [DeepSeek Harness（dsh）](https://github.com/deepseek-ai/deepseek-harness)「万物皆插件」的 Agent 内核，以**纯前端 ESM** 的形式高保真移植进 SillyTavern。当前为 **v0.16.0**：v0.16.0 修复「模型（如 gemini 经 OpenAI 兼容源）以 DeepSeek DSML 文本协议输出工具调用时，扩展只认 `<tool_call>` 系标签、解析为空导致工具不执行，且 `<|DSML| invoke/parameter>` 原文被 Markdown 渲染成带空格乱码」的核心缺陷——`src/tool-protocol.js` 新增 DSML 状态机解析器（兼容半角/全角 `｜`/双竖线/代理转码 ASCII 空格变体 `< | DSML | calls>`，外层 `calls`/`function_calls`/`tool_calls`，内层 invoke/parameter，`string="true"` 原样字符串、`string="false"` JSON 值，支持多行参数、裸 invoke、未闭合截断容错），`parseToolCalls` 合并 DSML 结果并按 name+参数去重，`stripToolMarkup` 同步剥离 DSML 完整块与残标签；`src/ui/markdown.js` 在围栏代码块保护后兜底剥离，历史消息与畸形输出不再裸露；系统提示补充 DSML 兼容说明（主协议仍为 `<tool_call>`）。新增 12 个回归测试，全量 **310 个测试全绿**。v0.15.2 修复 Windows 真机 CDP 复验（67/71）暴露的两个真机缺陷——①世界书存在性判定增加 `/api/worldinfo/list` 磁盘实时源：`saveWorldInfo(immediately)` 只写 cache+文件、不刷新客户端 `world_names`，导致同会话刚落盘的新书被 `getWorldInfoNames()` 误判 `ST_WORLD_BOOK_NOT_FOUND`（N6c/d/d2），现改为 world_names 快路径 + 磁盘清单双源（真机经官方 `getRequestHeaders` 带 CSRF，宿主可注入 `fetchWorldBooks`），两源明确不含才拒绝，数据源全不可用且 names 为空时降级交 `loadWorldInfo`；②`/st call` 参数解析支持 STscript 风格 `key=value`（此前只认 JSON，`book=xxx` 直接解析失败、根本不调工具，N5b），新增纯函数 `parseStCallArgs`（JSON 对象 / 引号感知分词 / 布尔·数字·数组类型推断），失败回写同时带错误码（`[ST_WORLD_BOOK_NOT_FOUND]`）便于定位；新增 6 个回归测试，全量 **298 个测试全绿**。v0.15.1 修复 Windows 真机 CDP 复验发现的世界书条目工具健壮性缺陷——①`st_world_entry_list` 改用官方 `getWorldInfoNames()` 清单校验书存在（真机对不存在的书 `/api/worldinfo/get` 可能返回 200 + 空 entries，仅判 `entries` 会误返回空列表 ok）；②`st_world_info_entry_write` 的 create 不再把 `/createentry` 经 `executeSlashCommandsWithOptions` 返回的对象 `String()` 成 `[object Object]`，改为 create 前快照 uid 集合、create 后回读比对（新增 uid 优先按 key 匹配、再取最大 uid）提取真实 uid，回读重试 6 次×250ms；③update 执行前先 `loadWorldInfo` 校验 uid 存在，无效 uid 直接返回 `ST_WORLD_ENTRY_NOT_FOUND` 且不发斜杠命令；新增 4 个回归测试，全量 **292 个测试全绿**。v0.15.0 补齐「内容级深度写」，把 `st_*` 工具从 24 个扩到 **30 个（15 只读 low + 15 高危 high）**——①聊天消息：新增 `st_message_edit`（改写 chat 数组 + `updateMessageBlock` 重渲染 + `saveChat` 持久化，支持 swipe 档）与 `st_chat_rename`（官方 `renameChat`）；②角色卡/世界书：新增 `st_character_write`（结构化拼官方 `/char-update` → `/api/characters/merge-attributes`，覆盖 name/description/personality/scenario/firstMessage/messageExamples/systemPrompt/tags/favorite/talkativeness/world 等字段，自动校验角色存在）、`st_world_entry_list`（条目 uid/关键词/预览/禁用态只读投影）与 `st_world_info_entry_write`（`action=create/update/delete`：create/update 走官方 `/createentry`、`/setentryfield`，delete 走 `loadWorldInfo→delete entries[uid]→saveWorldInfo`，字段白名单 + 类型自动转换）；③生成与模型：新增 `st_api_source_switch`（官方 `/api <source> quiet=true`，按 `CONNECT_API_MAP` 枚举校验，联动 main_api 与 chat_completion_source）。所有写工具均 `risk:'high'` 复用 approval 审批卡（无 UI 默认拒绝），参数经 `st-host-read.js` 纯函数校验/规范化（布尔/数字/数组/引号转义/长度截断），宿主缺失统一 `ST_HOST_UNAVAILABLE`；`/st call <工具名> [JSON]` 通用通道可直接调用全部新工具（high 命令层二次 confirm）。v0.14.0 把酒馆操控从 6 个工具扩到 **24 个 `st_*` 工具**，覆盖四大面——①聊天消息（`st_chat_list`/`st_chat_search`/`st_message_delete`/`st_chat_export`/`st_send_message`/`st_generation_regenerate`）；②角色卡/群/世界书/正则（`st_character_list`/`st_character_read`/`st_character_select`/`st_group_list`/`st_group_select`/`st_world_info`/`st_regex_list`）；③生成与模型（`st_generation_status`/`st_generation_start`/`st_generation_abort`/`st_model_list`/`st_model_select`）；④STscript 与变量设置（`st_slash`/`st_macro`/`st_settings_read`/`st_mvu_read`/`st_mvu_write`/`st_get_context`）。只读工具 `risk:'low'` 默认自动放行，删除消息/触发·中止·重生成/切角色·群·模型/写变量/执行命令等动作工具 `risk:'high'` 复用 approval 审批卡（无 UI 默认拒绝）；新增 `src/dsh/st-host-read.js` 纯函数投影层（设置白名单 + 密钥正则双保险脱敏），`/st` 命令组新增 `chat/chars/groups/regex/vars/gen/models/settings` 8 个只读子命令与通用 `call <工具> [JSON]`（高危工具命令层二次 confirm）。v0.13.0 按需求移除右下角悬浮球（FAB），把打开工作台的入口收进 SillyTavern 官方魔法棒菜单——点击输入框左侧魔法棒图标（`#extensionsMenuButton`），在弹出的扩展菜单顶部即可看到「ST DSH · 打开对话工作台」，按钮复用原生 `list-group-item` 布局并叠加专属渐变描边与四角金色花纹（L 形描边 + 转角菱形光点，hover 点亮延展），移动端竖屏触控目标 ≥44px；设置卡片保留「打开对话工作台」备用按钮，enabled 开关联动魔法棒入口显隐。v0.12.2 修复桌面端酒馆状态 popover 的高度坍缩（桌面基础规则曾用 `max-height:72%`，但其 absolute 包含块是仅约 40px 高的胶囊栏，百分比坍缩成约 29px、主体被裁只剩标题条；改为 `min(640px, calc(100vh - 264px))` 视口单位并新增契约测试）。v0.12.1 修复真机 CDP 回归抓到的 `/st` 命令接线缺陷——`createCommandRegistry` 持有的内联 chatView 适配对象漏转发 `stStatus/stContextPreview/stExportChat/stMacroPreview/callStTool/refreshStBridge`（最终 return 对象有、命令适配对象没有的双对象漂移），导致 `/st status` 已执行却回写「酒馆状态不可用：未知」；补齐 6 个转发、commands 层缺失接口明确报错，并新增 4 个回归测试（累计 255 全绿）。v0.12.0 在既有内核（Cordis 风格 Context/Service/Events、Session 追加式事件日志、Tools 防护管线、Agent turn/step 状态机、systemPrompt 段装配、llm 适配器接缝、工具审批、会话持久化）之上，v0.12.0 聚焦**深度桥接 SillyTavern 宿主、让 dsh 可操控酒馆**：①**酒馆上下文注入**——真实 generateRaw 规划时把当前角色卡 / 激活世界书 / 最近聊天 / 宏只读组装进 system（`src/dsh/st-context.js`，纯函数 + 宿主适配，失败降级不阻断）；②**ST 动作工具集**（`src/tools/st-host.js`）——`st_get_context/st_macro/st_world_info/st_chat_export` 只读低危自动放行，`st_slash/st_send_message` 高危复用 approval 内核弹审批卡；③**事件桥接 + 状态胶囊/popover**（`src/ui/st-bridge.js` + chat.js）——订阅聊天切换/消息/生成起止/流式 token，顶部胶囊实时显示角色·消息数·生成态，点击查看快照、宏预览、导出聊天；配套 `/st` 命令组与扩展设置开关，移动端竖屏 absolute 下拉适配。v0.11.0 继续抄 dsh 前端交互与后端状态机，补齐三项「多会话/队列/反馈/草稿」能力：①**发送队列 QueueDock**——生成进行中再发消息不再被静默丢弃，普通消息进入按会话隔离的队列（`src/dsh/queue.js` 纯状态机 + localStorage 持久化），composer 上方渲染队列条（序号/摘要/立即发送/移出/清空），当前 turn 结束自动按 FIFO 续跑，`/queue`、`/queue clear` 可查看与清空；②**助手消息反馈**——每条助手回复操作行新增赞/踩按钮（对齐 dsh MessageFeedbackActions：填充态、`aria-pressed`、再次点击取消、切换评级重开弹窗），底部 sheet 提供 7 类反馈分类 chips + 详情文本，按会话+seq 持久化到 localStorage，刷新/切换会话后恢复已选态；③**作曲家草稿持久化**——输入框内容按会话防抖保存（`src/ui/draft-store.js`），切换/新建/删除会话时自动恢复或清除，发送成功即清空，刷新页面不丢未发草稿；三项均做移动端竖屏适配（队列条贴 composer、反馈 sheet 贴底、触控目标 ≥40–44px、反馈详情 16px 防 iOS 缩放、安全区）。v0.10.0 一次性补齐四项「继续抄 dsh」能力：①st 适配器新增 `completeStream`，拿到完整 `generateRaw` 响应后按小块平滑 yield `{delta,text}` 驱动打字机（纯扩展路线下 ST 1.19 的 quiet `generateRaw` 非流式，此为适配器层平滑流，已预留宿主真 `onStream` 前向兼容）；②`/compact` 真实摘要压缩——追加 `compaction/summary` 事件（`throughSeq` 标记覆盖边界，不物理删旧事件），`deriveMessages()` 投影时跳过旧 surface 事件并把摘要作为 system 消息注入，st 走 LLM 摘要、demo/失败回退离线启发式，消息流渲染可展开的压缩卡片；③作曲家 `@` 引用角色卡/世界书——独立分组弹层（角色卡 + 世界书名）、异步 `loadWorldInfo` 取条目、发送时把引用资料块作为 system 事件注入本轮上下文；④输入框 `↑/↓` 命令历史回溯（localStorage 持久化、越过最新恢复草稿、IME/修饰键/光标末尾/生成中保护）与命令参数枚举补全（`/model d`→demo/st、`/approve o`→on/off，可点选/Tab 替换当前参数 token）；v0.9.0 补齐**对话工作台消息级操作与生成后端选择**：用户消息内联编辑重发（截断旧 user 及其后事件后以新文本重跑）、助手消息重新生成（保留触发它的 user、删除其后 assistant/tool 后不重复追加 user 重放）、单条消息删除（追加式日志语义、不回退 seq 不复用 id）、composer 生成后端胶囊 + 模型选择底部 sheet（st/demo 即时切换并注册适配器、maxTokens 与 demo 流式速度参数、尝试读取酒馆当前模型名）、命令参数 usage 提示行与 `/regenerate /edit` 命令，移动端竖屏消息操作常显、内联编辑卡与模型 sheet 全量触控适配；v0.8.0 补齐**多会话管理体系**：dsh 风格会话抽屉（搜索、置顶/最近/归档分组、行内重命名/置顶/归档/分叉/导出/删除）、重命名模态（IME 组合态 + Enter/Esc）、会话分叉（深拷贝事件到新会话）、Markdown/JSON 导出下载、标题/预览/事件内容深度搜索、置顶优先排序与空会话过滤，配套 `/sessions /search /rename /pin /unpin /archive /unarchive /fork /export` 命令；v0.7.0 前端高保真复刻官方 dsh web 观感：deepseek 蓝 + neutral-bluish 深色设计令牌、助手全宽安全 Markdown 排版（代码块/标题/列表/引用/链接）与一键复制、dsh 风格 Hero 空状态（示例快捷指令）、卡片式 Composer（自适应输入 + 圆形发送/停止键 + 快捷工具钮）、菜单表面化的工具卡/Todo/命令浮层，并强化移动端竖屏（贴底、安全区、16px 输入防缩放、42px 触控目标）；v0.7.1 修复 Composer 初始 placeholder 裁切、竖屏 96dvh、桌面舒适高度与线性 SVG 工具钮；此前已具备消息流 / 输入发送 / 中止 / 工具调用卡片 / 审批卡片 / localStorage 持久化恢复、**dsh 风格 Todo 任务清单**（`todo_write` 整体快照 + 实时面板 + 勾选/进度）、**斜杠命令系统**（中英文别名 + 输入补全）、**开箱内置工具**（`calculator` 安全求值、`datetime`）与**流式打字机**（`agent/assistant-stream` 瞬态帧 + 临时气泡光标，最终消息持久落盘），零服务端改动；移动端竖屏 bottom-sheet 全量适配。

> 架构、命名与事件语义参考 deepseek-ai/deepseek-harness（MIT License, Copyright (c) 2026 DeepSeek）。本扩展是面向浏览器运行时的**语义级精简移植**，不是 dsh TypeScript + Cordis + Node monorepo 的逐文件复制；对应关系见 [NOTICE.md](./NOTICE.md)。

## 内核能力（对齐 dsh 概念）

- **Context 容器**（`src/dsh/context.js`）：`ctx.plugin()` 挂载函数/类/对象插件，`ctx.service()` 占据稳定的 `ctx.<key>`，`ctx.effect()` / `ctx.on()` 注册可逆效果，`dispose()` 逆序回滚。
- **五种事件分发**：`emit`（观察）、`parallel`（并发等待）、`serial`（顺序等待）、`bail`（首个非空决定）、`waterfall`（环绕中间件，`next()` 委托、不调即短路）。
- **Session 日志**（`src/dsh/session.js`）：`{type, seq, time, data}` 追加事件流，`session/event` 广播；`deriveMessages()` 把 system/user/assistant/tool surface 事件投影成模型历史；内存 SessionStore 对应 dsh 无持久化后端形态。
- **Tools 管线**（`src/dsh/tools.js`）：`defineTool()` 契约 + 注册表 `register/get/getAll/include`；执行顺序 `tools/pre-execute`（allow/deny/ask）→ 同步 guards → 参数校验 → `tools/execute`（环绕 + 超时/AbortSignal）→ `tools/post-execute` → `tools/result`（只观察）；结构化错误码 `UNKNOWN_TOOL / TOOL_DENIED / TOOL_TIMEOUT / ABORTED / INVALID_ARGS`。
- **AgentLoop 状态机**（`src/dsh/agent-loop.js`）：`turn/start → step/start → 冻结工具集 → systemPrompt 装配 → agent/pre-step → agent/request → llm.complete → assistant/message → tool/call → tools.execute → tool/result → step/end → … → agent/turn-stopping → turn/end`，取消与异常都会补记 `turn/end`。
- **SystemPrompt 段装配**（`src/dsh/system-prompt.js`）：`ctx.systemPrompt.section({name, text, order})` 可逆注册，`assemble(tools)` 按序拼接并追加工具 schema 段。
- **LLM 接缝**（`src/dsh/llm.js`）：`ctx.llm.registerAdapter(name, adapter)`；内置 `st`（酒馆 `generateRaw`）与 `demo`（离线自检）两个适配器。
- **Agent 注册表**（`src/dsh/agents.js`）：`ctx.agents.create({sessionId, agentOptions, setup})` 返回带 `run/abort/dispose` 的 AgentHandle，广播 `agent/created`。
- **工具审批服务**（`src/dsh/approval.js`）：`ctx.approval.request()` 发起审批，决策 `allowed-once / allowed-always / rejected / cancelled / unavailable`；作为插件接入 `tools/pre-execute` waterfall，拒绝时工具管线返回 `TOOL_DENIED`。低危工具在 `autoApproveLow` 下自动放行，中高危弹审批卡片，`allowed-always` 记忆本会话内的工具，无 UI 时按 `defaultDenyHigh` 安全兜底。
- **会话持久化**（`src/dsh/persistence.js`）：`PersistenceService` 订阅 `session/event` 防抖落盘到 localStorage（`st-dsh:session:<id>` + `st-dsh:index` 索引），`listStored / loadSession / deleteSession / restoreAll / clearAll`；`Session.fromStored()` 回填事件与 seq 且不重复广播，刷新后可在会话列表恢复历史对话。
- **Todo 任务清单**（`src/dsh/todo.js` + `src/tools/todo.js`）：对齐 dsh `todo/write` 语义——条目极简（`content` + `status: pending/in_progress/completed`，无 id/priority），每次 `todo_write` 传入完整列表整体替换（last-write-wins）；`todo/write` 是 log-only UI 事件，不进模型历史但随会话持久化，刷新后由最后一条快照回放。`TodoService` 提供 `write/current/setStatus/clear`，UI 面板实时渲染进度条、状态徽标与可点击勾选。
- **斜杠命令系统**（`src/ui/commands.js`）：`parseCommand/matchCommands/matchCommandParams/commandArgHint` 纯函数 + 可注入副作用的命令注册表；内置 `/help /new /clear /todo /tools /approve /model /regenerate /edit /abort /compact` 及 v0.8.0 会话管理命令，支持中英文别名（如 `/任务`、`/模型`、`/审批`、`/重新生成`），composer 输入 `/` 弹出命令名补全浮层（方向键/Tab/Enter/Esc），进入参数阶段（如 `/model `）优先弹出**枚举候选**（`/model d`→demo/st、`/approve o`→on/off、`/export`→md/json、`/todo clear`）可点选/Tab 替换，无枚举时退回 usage 提示行；命令在发送给 LLM 前拦截执行。
- **输入历史与 @ 引用**（`src/ui/input-history.js`、`src/ui/mentions.js`）：输入框 `↑/↓` 回溯已发送文本（localStorage 持久化、连续重复去重、越过最新恢复草稿、手动编辑即退出浏览、IME/修饰键/光标末尾/生成中保护）；`@` 触发角色卡/世界书分组弹层（角色卡 + `getWorldInfoNames` 书名，选中世界书时异步 `loadWorldInfo` 取条目），插入 `@[名称]` / `@[世界书:书名]` 标记，发送前解析并把资料块作为 system 事件注入本轮上下文。
- **上下文压缩**（`src/dsh/compact.js` + `session.js`）：`/compact` 选窗口（保留最近 N 条 USER/ASSISTANT，默认 6）→ st 走 `llm.complete` 生成中文结构化摘要、demo/失败回退启发式抽取 → 追加 `compaction/summary` 事件（`throughSeq` 覆盖边界，旧事件保留在日志可审计/导出）；`deriveMessages()` 投影时把摘要作为 system 消息置于最前并跳过 `throughSeq` 及之前的 surface 事件，UI 渲染可展开的压缩卡片。
- **发送队列 / 消息反馈 / 草稿**（`src/dsh/queue.js`、`src/dsh/feedback.js`、`src/ui/draft-store.js`）：生成中发送的普通消息进入按会话隔离的 FIFO 队列（enqueue/remove/moveToFront/take/clear + localStorage），QueueDock 队列条支持删除/立即发送/清空，turn 结束自动 drain，`/queue [clear]` 命令；助手回复赞/踩反馈（7 类分类 + 详情弹窗、按会话+seq 持久化、可取消/切换、刷新恢复填充态）；作曲家草稿按会话防抖持久化，切换/新建/删除会话恢复或清除、发送成功清空。
- **酒馆深度桥接**（`src/dsh/st-context.js`、`src/dsh/st-host-read.js`、`src/tools/st-host.js`、`src/ui/st-bridge.js`）：只读上下文注入（角色卡 v1/v2 兼容、激活世界书、最近聊天、宏替换，`buildStInjection` 组装进 st 规划 system）；`st_*` 宿主动作工具集 v0.15.0 达 **30 个（15 只读 low 自动放行 + 15 高危 high 走审批卡）**，覆盖聊天消息读/搜/删/改/重命名、角色卡读/选/写、群读/选、世界书读/条目列表/条目增删改、正则读、生成状态/启停/重生成、模型与 API 源切换、MVU 变量读写、设置脱敏读、宏与斜杠命令；事件桥接器订阅 ST `eventSource`（聊天切换/消息/生成起止/流式 token，`removeListener` 解绑）并驱动顶部状态胶囊与快照 popover；`/st` 命令组（8 个只读子命令 + 通用 `call` 高危二次确认）与扩展设置开关，移动端 absolute 下拉适配。
- **开箱内置工具**（`src/tools/builtin.js`）：`calculator`（tokenizer + 递归下降安全求值，无 eval，支持四则/幂/括号/函数/常量）与 `datetime`（IANA 时区时间），均为低风险自动放行；连同 `echo`、`todo_write` 构成离线 Demo 可完整驱动的工具集。
- **对话工作台**（`src/ui/chat.js` + `src/ui/chat-model.js` + `src/ui/markdown.js`）：面板「对话 / 事件日志」双 tab。对话页含会话栏（会话抽屉入口 + 当前会话标题点击重命名 + 新建）、**多会话抽屉**（搜索 / 置顶·最近·归档分组 / 行操作：重命名·置顶·归档·分叉·导出·删除 / 重命名模态）、消息流（用户蓝色气泡 / 助手全宽 Markdown + 复制 / 工具调用折叠卡片 / 审批卡片 / Todo 面板 / 系统提示）、**消息级操作**（用户消息复制·编辑重发·删除，助手消息复制·重新生成·删除；桌面 hover 显现、移动竖屏常显，编辑态内联 textarea 支持 IME/Enter 保存/Esc 取消）、**生成后端选择器**（composer 胶囊 + 底部 sheet：st/demo 即时切换、maxTokens/流式速度参数、当前酒馆模型名只读展示）、dsh 风格 Hero 空状态与示例快捷指令、底部卡片式自适应输入框（Enter 发送、Shift+Enter 换行、中文输入法组合态不误发、`/` 命令补全与参数提示、圆形发送/停止键）；事件日志页保留 turn/step 自检流。
- **酒馆集成**：扩展设置卡片（`#extensions_settings`）、魔法棒菜单入口（`#extensionsMenu` 顶部，v0.13.0 起替代悬浮球）、双 tab 面板；魔法棒按钮带四角精美花纹、移动端竖屏 ≥44px 触控，面板为贴底 bottom-sheet、遮罩点击关闭、背景滚动锁、安全区与 ≥40px 触摸目标适配，对话消息流独立滚动、输入区固定底部。
- **调试出口**：浏览器控制台 `window.STDSH`（`ctx` 内核、`run()` / `selfTest()` / `open()` / `close()`）。

## 安装

### 方式一：酒馆扩展管理从 URL 安装（推荐）

在 SillyTavern 扩展管理中选择「从 URL 安装」，填入：

```text
https://github.com/Neohero521/st-dsh
```

安装后彻底刷新酒馆页面（Ctrl+F5 / 移动端重开页面）。

### 方式二：手动克隆

```bash
git clone https://github.com/Neohero521/st-dsh.git \
  public/scripts/extensions/third-party/st-dsh
```

然后刷新酒馆页面。扩展设置里出现「ST DSH · 酒馆内的 DeepSeek Harness」即安装成功。

## 使用

### 对话工作台（v0.4.0 起默认入口）

1. 打开酒馆「扩展设置」，找到 **ST DSH** 卡片，确认「启用扩展」勾选；
2. 点击输入框左侧的**魔法棒图标**（Extensions 扩展菜单），在弹出菜单顶部点 **ST DSH · 打开对话工作台**（v0.13.0 起入口收进魔法棒，不再有右下角悬浮球）；也可在扩展设置卡片点「打开对话工作台」；
3. 面板默认停在「**对话**」页：
   - 底部输入框输入任务，**Enter 发送**、Shift+Enter 换行（中文输入法组词时不会误发）；
   - 助手回复、工具调用（可点开看参数与结果）、审批卡片、中止提示都会实时出现在消息流；
   - 中高危工具会弹出审批卡：**允许一次 / 始终允许 / 拒绝**；低危工具在「低危工具自动放行」开启时直接执行；
   - 顶部会话栏可切换历史会话、新建会话、删除当前会话；开启「会话持久化」后刷新页面历史仍在；
   - 运行中「发送」变为「中止」，点击可取消当前 turn（AbortSignal 贯穿 llm 与工具执行）。
4. 不勾「真实生成」时，对话走内置 **Demo 适配器**（离线可跑通：按意图调用 `echo` / `calculator` / `datetime` / `todo_write` 再产出回复），适合先验证界面与内核；勾选「真实生成」并在酒馆「API 连接」配好模型后，对话会用酒馆当前 API 规划。

### 斜杠命令（v0.5.0）

在输入框键入 `/` 即弹出命令补全，`↑/↓` 选择、`Tab/Enter` 选中、`Esc` 关闭；也可直接输入完整命令回车：

| 命令 | 别名 | 作用 |
| --- | --- | --- |
| `/help` | `/帮助` `/ ?` | 列出全部命令 |
| `/new` | `/新建` | 新建空白会话 |
| `/clear` | `/清空` | 清空当前会话消息与清单（需确认） |
| `/todo` | `/任务` `/清单` | 查看当前任务清单；`/todo clear` 清空 |
| `/tools` | `/工具` | 列出已注册工具与风险等级 |
| `/approve on\|off` | `/审批` `/权限` | 切换低危工具自动批准 |
| `/model` | `/模型` | 打开生成后端选择器（st/demo、maxTokens、流式速度） |
| `/model demo\|st` | `/模型 demo\|st` | 直接切换离线 Demo / 酒馆真实模型规划器（即时注册） |
| `/regenerate` | `/重新生成` `/重发` | 基于上一条用户消息重新生成最后一条助手回复 |
| `/edit` | `/编辑消息` `/修改消息` | 内联编辑最后一条用户消息并重新发送 |
| `/abort` | `/中止` `/停止` | 中止当前 turn |
| `/compact` | `/压缩` | 压缩当前会话历史为摘要（保留最近消息，旧事件摘要注入上下文，可展开卡片查看） |
| `/queue` | `/队列` `/发送队列` | 查看发送队列；`/queue clear` 清空待发消息 |

命令在前端直接执行，不会发送给模型；未注册的 `/xxx` 会提示 `/help`。

### 发送队列、消息反馈与草稿（v0.11.0）

- **发送队列**：生成进行中直接发送普通消息不会丢失，会进入 composer 上方的队列条（序号 + 摘要 + 立即发送/移出/清空），当前回复结束后自动按顺序发送；也可用 `/queue` 查看、`/queue clear` 清空。队列按会话隔离并持久化，刷新后仍在。
- **消息反馈**：每条助手回复操作行的 👍/👎 可标记「好的回答 / 有问题的回答」，点击后在底部弹层选择分类（任务结果、指令遵循、产品交互、稳定性速度、资源费用、安全隐私、其他）并可填写详情；再次点击同一评级取消，切换评级会重开弹窗。反馈仅存本浏览器 localStorage，按会话与消息 seq 对应，刷新后恢复填充态。
- **草稿自动保存**：输入框内容按当前会话自动保存（防抖），切换会话、新建会话、刷新页面后回到该会话时自动恢复；消息发送成功或删除会话时清除对应草稿。

### 酒馆深度桥接（v0.12.0）

面板对话页顶部新增一条**酒馆状态胶囊**（灰=未连接 / 绿=已连接 / 琥珀脉冲=酒馆生成中），点击展开宿主快照 popover（当前角色、模型、API、聊天条数、聊天 ID、群聊、激活/全部世界书、在线状态），并提供宏预览、导出当前酒馆聊天。

- **上下文注入**：开启「真实生成」后，agent 每轮规划会把当前酒馆**角色卡、激活世界书、最近 N 条聊天（可宏替换）**只读组装进 system 提示，让 dsh 真正贴合当前酒馆设定；可在扩展设置里分项开关（`stInjectContext / stInjectCharacter / stInjectWorldInfo / stSubstituteMacros / stContextRecent`）。
- **ST 动作工具集**（agent 可经审批调用，`stHostTools` 开关）：
  - 只读低危（默认自动放行）：`st_get_context`（宿主快照）、`st_macro`（宏替换预览）、`st_world_info`（列世界书 / 读条目摘要）、`st_chat_export`（导出聊天尾部文本）；
  - 高危（**弹审批卡**，无 UI 时默认拒绝）：`st_slash`（执行酒馆斜杠命令，等价 `executeSlashCommandsWithOptions`）、`st_send_message`（经 `addOneMessage` 向酒馆主聊天追加消息）。
- **事件桥接**（`stBridge` 开关）：订阅酒馆 `eventSource` 的聊天切换、消息收发/编辑/删除、生成起止与流式 token 事件，实时更新胶囊状态；解绑使用 `removeListener`（ST EventEmitter 无 `.off`）。
- **`/st` 命令组**：`/st status` 状态快照、`/st context [n]` 注入预览、`/st export [n]` 导出 txt、`/st macro <文本>` 宏预览、`/st tools` 列出 st_* 工具、`/st slash <命令> [参数]` 与 `/st send <文本>`（命令行显式触发，执行前二次确认）。
- 移动端竖屏 popover 采用 absolute 下拉卡片（规避 ST 移动端 html transform / 面板 backdrop-filter 导致的 fixed 包含块塌缩），操作按钮触控 ≥42px。

> 边界说明：本轮为**独立工作台深度桥接**——面板独立、真实生成注入酒馆上下文、agent 经审批操作酒馆工具；**不接管 ST 主聊天流**，也不做自动双向回写（`st_send_message` 仅作为经审批的工具/命令存在）。

### Todo 任务清单（v0.5.0）

模型在多步任务中调用 `todo_write` 后，消息流上方会出现**任务清单面板**：进度条、`待办/进行中/已完成` 徽标，点击左侧圆圈可手动切换状态，右上角「清空」重置。清单以 `todo/write` 事件追加进会话日志，刷新页面后随会话恢复；它属于 UI 状态，不会被投影进模型对话历史（与 dsh 一致）。离线 Demo 下发送「帮我列个任务清单」即可看到完整的写入→完成闭环。

### 事件日志与自检

切到「**事件日志**」页可看 turn/step/工具调用的完整内核事件流，点「运行自检」验证离线闭环（Demo 适配器先调 `echo` 再产出最终回复）。

### 控制台调试

```js
STDSH.ctx.tools.getAll();                          // 查看已注册工具
STDSH.ctx.sessions.list();                         // 查看内存会话
STDSH.ctx.persistence.listStored();                // 查看已持久化会话摘要
await STDSH.ctx.approval.request({ name: 'echo', risk: 'medium', arguments: {} }); // 手动发起审批
await STDSH.selfTest();                            // 面板同款自检（按当前设置）
await STDSH.run('你好');                            // Demo 适配器跑一轮
await STDSH.run('查一下当前聊天', { real: true });   // 用酒馆当前 API 真实规划
STDSH.open(); STDSH.close();                       // 开关面板
```

> 说明：真实规划复用酒馆「API 连接」的当前配置，不需要在扩展里另填 Key。裸 `generateRaw` 不支持原生 function calling，因此本扩展采用文本工具协议（`<tool_call>` / JSON 代码块），解析器对模型常见的标签损坏、JSON 裸换行做了容错（`src/tool-protocol.js`）。

## 目录结构

```text
st-dsh/
├── manifest.json              # 酒馆扩展清单（display_name / js / css / type=module）
├── index.js                   # 入口：上下文就绪重试、挂载内核、window.STDSH
├── style.css                  # 面板 / 魔法棒入口 / 设置卡片样式（stdsh- 前缀）
├── NOTICE.md                  # dsh 上游署名与移植对应关系
├── src/
│   ├── settings.js            # extension_settings['st-dsh'] 持久化
│   ├── planner.js             # st/demo 两个 llm 适配器 + generateRaw 动态加载
│   ├── tool-protocol.js       # 工具调用协议解析 / 系统提示词生成（纯函数）
│   ├── ui.js                  # 设置卡片、魔法棒入口接线、双 tab 面板（对话/日志）与自检
│   ├── ui/
│   │   ├── wand-entry.js      # v0.13.0 魔法棒菜单入口：#extensionsMenu 顶部挂载 + 四角花纹按钮 + 显隐控制
│   │   ├── chat.js            # 对话工作台：消息流/Markdown/复制/消息操作(编辑·重生成·删除)/模型选择器/Hero/卡片输入/审批/Todo/命令/会话抽屉
│   │   ├── markdown.js        # 安全轻量 Markdown：转义优先 + 代码块/标题/列表/引用/安全链接
│   │   ├── commands.js        # 斜杠命令：parse/match/matchCommandParams/commandArgHint/注册表（别名 + 参数枚举 + 副作用注入）
│   │   ├── mentions.js        # @ 引用：角色卡/世界书归一化/过滤/光标 token/标记解析/序列化/异步 resolve
│   │   ├── input-history.js   # 输入历史状态机：↑↓ 回溯/草稿恢复/去重/持久化降级
│   │   ├── draft-store.js     # v0.11.0 作曲家草稿：按会话防抖保存/恢复/清除/降级
│   │   ├── st-bridge.js       # v0.12.0 酒馆事件桥接：reduce 纯函数 + 订阅/removeListener 解绑/快照合并
│   │   └── chat-model.js      # 无 DOM 视图模型：事件归约(含 seq/compaction)/转义/轻量格式化/标题/Todo 回放
│   ├── dsh/                   # —— dsh 内核浏览器 ESM 移植 ——
│   │   ├── index.js           # mountDsh：按依赖顺序装配核心服务
│   │   ├── context.js         # Cordis 风格 Context：plugin/service/事件/effect
│   │   ├── events.js          # session/* / agent/* / tools/* / approval/* / todo/* 事件常量
│   │   ├── session.js         # Session 追加日志 + SessionStore（内存）+ fromStored + 消息变异(remove/truncate/lastUserSeq)
│   │   ├── tools.js           # defineTool / ToolRegistry / 执行管线
│   │   ├── approval.js        # 工具审批服务（pre-execute 决策 + 审批事件）
│   │   ├── todo.js            # TodoService：todo/write 整体快照、回放、setStatus/clear
│   │   ├── persistence.js     # 会话持久化（localStorage/内存 + 索引/重命名/置顶/归档/分叉/搜索）
│   │   ├── session-export.js  # 会话导出 Markdown/JSON 纯函数 + 安全文件名
│   │   ├── compact.js         # /compact 压缩：窗口选择/启发式摘要/LLM 摘要编排
│   │   ├── queue.js           # v0.11.0 发送队列：按会话 FIFO 状态机/持久化/提前发送/清空
│   │   ├── feedback.js        # v0.11.0 消息反馈：赞踩/分类/详情/按会话+seq 持久化/取消
│   │   ├── st-context.js      # v0.12.0 酒馆只读上下文：角色卡/聊天尾部/世界书/宏/快照/注入组装
│   │   ├── st-host-read.js    # v0.14.0 只读投影 + v0.15.0 深度写校验/规范化纯函数（角色/世界书/消息/重命名/API源）
│   │   ├── system-prompt.js   # 提示段注册与 assemble
│   │   ├── llm.js             # ctx.llm 适配器接缝
│   │   ├── agents.js          # AgentRegistry + AgentHandle
│   │   └── agent-loop.js      # turn/step 状态机
│   └── tools/
│       ├── echo.js            # 演示工具（自检链路）
│       ├── todo.js            # todo_write 工具（整体替换清单）
│       ├── st-host.js         # v0.15.0 st_* 宿主操控工具集（30 个）：15 只读 low + 15 动作 high（审批）
│       └── builtin.js         # calculator（安全求值）/ datetime
└── tests/
    ├── dsh-context.test.js    # 容器：服务/五种事件/插件生命周期
    ├── dsh-session.test.js    # 日志 seq/广播/deriveMessages/仓库
    ├── dsh-session-mutation.test.js # v0.9.0 单条删除/截断重放/定位触发 user（seq 不回退）
    ├── dsh-compact.test.js    # v0.10.0 压缩窗口/摘要/append 事件/deriveMessages 过滤/LLM 回退
    ├── mentions.test.js       # v0.10.0 @ 引用归一化/过滤/token/标记/序列化/异步 resolve
    ├── input-history.test.js  # v0.10.0 输入历史状态机/去重/持久化降级
    ├── dsh-queue.test.js      # v0.11.0 发送队列 FIFO/删除/提前/隔离/持久化/损坏降级
    ├── dsh-feedback.test.js   # v0.11.0 赞踩/分类/覆盖/取消/隔离/持久化/截断
    ├── draft-store.test.js    # v0.11.0 草稿防抖/会话隔离/恢复/清除/降级
    ├── st-context.test.js     # v0.12.0 角色卡/聊天尾部/世界书/宏/快照/注入组装
    ├── st-host-tools.test.js  # v0.12.0 st_* 工具注册/风险等级/只读/高危/宿主缺失/注销
    ├── st-bridge.test.js      # v0.12.0 事件归约/订阅解绑/快照合并/无宿主降级
    ├── dsh-tools.test.js      # 注册/成功/未知/拒绝/守卫/参数/中止
    ├── dsh-approval.test.js   # 自动放行/记忆/拒绝/取消/无 UI 兜底
    ├── dsh-todo.test.js       # Todo 规范化/整体替换/事件/回放/持久化
    ├── dsh-persistence.test.js# 自动保存/索引/恢复/删除/防抖/fromStored
    ├── dsh-agent-loop.test.js # 完整 turn、abort 闭合、agent 事件、pre-step
    ├── dsh-demo-adapter.test.js # Demo 意图路由 + calculator/datetime/todo 闭环
    ├── dsh-stream.test.js     # llm.stream 回退/generator、agent-loop 帧事件、abort
    ├── dsh-markdown.test.js    # 安全 Markdown：转义/代码块/粗斜/列表/链接协议白名单/XSS
    ├── tools-builtin.test.js  # calculator 求值/错误、datetime、todo_write 管线
    ├── commands.test.js       # 命令解析/补全/注册表/别名/设置切换
    ├── chat-model.test.js     # 事件归约/转义/格式化/标题/风险标签/Todo 回放
    ├── mobile-responsive.test.js # 移动端 CSS/交互防回归（含对话/Todo/命令浮层）
    ├── extension-loading.test.js  # ESM 路径 + 真实加载 + open 面板冒烟
    └── tool-protocol.test.js  # 协议解析、JSON 修复、消息映射
```

## 开发与测试

运行测试需要 Node.js 18+（开发环境为 Node 22），无第三方依赖：

```bash
npm test
```

当前 **257 个测试全部通过**。修改 `index.js` / `src/` 后，在真实 SillyTavern 页面刷新验证：扩展列表加载、设置卡片、魔法棒入口（输入框左侧魔法棒 → 菜单顶部四角花纹按钮）、对话工作台发送/Markdown/复制/Hero/审批/Todo/命令（`/` 补全 + 参数枚举 + `↑/↓` 历史）/`@` 引用/`/compact` 压缩卡片/会话抽屉（搜索/重命名/置顶/归档/分叉/导出）/消息操作（编辑重发/重新生成/单条删除/赞踩反馈）/模型选择器（st·demo 切换与参数）/发送队列（生成中入队/自动续跑/删除/清空）/草稿切换恢复/会话恢复、离线自检、真实生成、中止与移动端竖屏布局。

## 路线图

- [x] v0.2.0：酒馆 `generateRaw` 真实规划器 + 文本工具协议容错解析；
- [x] v0.3.0：dsh 内核语义移植（Context/Events/Session/Tools/SystemPrompt/Llm/Agents/AgentLoop）；
- [x] v0.3.1：修复 ESM 入口路径致命 bug，插件在酒馆内可正常加载；
- [x] v0.3.2：移动端竖屏 bottom-sheet / 横屏抽屉 / 安全区 / 触摸目标 / 遮罩滚动锁 / ARIA；
- [x] v0.3.3：修复 ST 移动端 `<html>` transform 包含块塌缩导致浮层跑到视口外（手机打不开），浮层 z-index 置顶、竖屏 FAB 移至左下避让第三方浮动球；
- [x] v0.4.0：酒馆内 dsh 风格对话工作台（消息流/输入发送/中止/工具卡片/会话栏）、工具审批服务（风险分级 + 审批卡片 + 始终允许记忆）、localStorage 会话持久化与刷新恢复；
- [x] v0.5.0：dsh 风格 Todo 任务清单（`todo_write` 整体快照 + 实时面板/勾选/进度/持久化回放）、斜杠命令系统（中英文别名 + `/` 补全浮层 + 9 个内置命令）、开箱内置工具 `calculator`/`datetime`，Demo 适配器按意图驱动多工具闭环；
- [x] v0.6.0：流式生成与打字机——`ctx.llm.stream`（优先适配器 `completeStream` async generator，回退 `complete` 分片）、agent-loop 发 `agent/assistant-stream` 的 start/chunk/end 瞬态帧、UI 临时气泡 + 闪烁光标实时渲染，最终完整回复仍以 `assistant/message` 持久落盘；Demo 适配器支持分片流式（真机 14ms 间隔）；
- [x] v0.7.0：前端高保真复刻官方 dsh web——deepseek 蓝/neutral-bluish 设计令牌、助手全宽安全 Markdown + 复制、Hero 空状态示例 chips、卡片式 Composer（圆形发送/停止键 + 快捷工具钮）、工具卡/Todo/命令浮层菜单表面化、移动竖屏 100dvh/安全区/42px 触控精修；
- [x] v0.8.0：多会话管理体系——dsh 风格会话抽屉（搜索/置顶·最近·归档分组/行操作）、重命名模态、分叉、Markdown/JSON 导出、深度搜索、置顶排序与空会话过滤，配套 9 个会话命令；
- [x] v0.9.0：对话工作台消息级操作（用户编辑重发/助手重新生成/单条删除，Session 截断与 seq 不回退）、生成后端选择器（st/demo 即时切换 + maxTokens/流式速度 + 移动底部 sheet）、命令参数 usage 提示与 `/regenerate /edit`，移动竖屏消息操作常显与编辑卡适配；
- [x] v0.10.0：st 适配器 `completeStream` 平滑分片流式（宿主真网络 token 流待 ST 暴露 `onStream` 后无缝替换）；
- [x] v0.10.0：`/compact` 真实摘要压缩（追加式 `compaction/summary` + `deriveMessages` 投影过滤 + LLM/启发式双路 + 可展开卡片）；
- [x] v0.10.0：`@` 引用角色卡/世界书（分组弹层 + 异步条目 + system 注入）、命令参数枚举补全与 `↑/↓` 输入历史；
- [x] v0.11.0：发送队列 QueueDock（生成中入队/自动续跑/删除/提前/清空 + `/queue`）、助手消息赞踩反馈（分类弹窗 + 按会话持久化）、作曲家草稿按会话防抖持久化；
- [x] v0.12.0：酒馆深度桥接——上下文注入（角色卡/世界书/最近聊天/宏）、`st_*` 动作工具集（只读自动 + 高危审批）、事件桥接与状态胶囊/popover、`/st` 命令组与设置开关、移动竖屏适配；
- [x] v0.12.1：修复 `/st` 命令组在真机因命令注册表内联适配对象漏转发桥接方法而失效的接线 bug，补回归测试；
- [x] v0.12.2：修复桌面端酒馆状态 popover 百分比 max-height 相对矮胶囊栏坍缩、主体被裁切的视觉 bug，改视口单位并补契约测试；
- [x] v0.13.0：入口收进酒馆官方魔法棒菜单（`#extensionsMenu` 顶部 `#stdsh-wand-button`，复用原生 list-group-item + 四角金色花纹/渐变描边，移动 ≥44px），彻底移除右下角 FAB 与 showFab 开关，enabled 联动入口显隐；
- [x] v0.14.0：酒馆宿主操控工具集扩到 **24 个 `st_*` 工具**（聊天消息 / 角色卡·群·世界书·正则 / 生成与模型 / STscript·变量·设置四大面，只读 low 自动 + 动作 high 审批），新增 `st-host-read.js` 纯函数投影与设置脱敏，`/st` 新增 8 个只读子命令 + 通用 `call`；
- [x] v0.15.0：补齐内容级深度写，工具集扩到 **30 个（15 low + 15 high）**——`st_message_edit`/`st_chat_rename`、`st_character_write`（官方 `/char-update`）、`st_world_entry_list`/`st_world_info_entry_write`（`/createentry`·`/setentryfield` + load/save 删条目）、`st_api_source_switch`（官方 `/api`），全部高危审批 + 纯函数参数校验；
- [x] v0.15.1：Windows CDP 真机复验修复世界书工具——`st_world_entry_list` 用 `getWorldInfoNames()` 校验书存在；`st_world_info_entry_write` create 回读提取真实 uid（不再 `[object Object]`）、update 预校验 uid；新增 4 个回归测试（292 全绿）；
- [x] v0.15.2：Windows CDP 真机复验修复——世界书存在性加 `/api/worldinfo/list` 磁盘实时源（救回 `saveWorldInfo` 后 `world_names` 滞后的同会话新书）；`/st call` 支持 `key=value` 参数并在失败回写带错误码；新增 6 个回归测试（298 全绿）；
- [x] v0.16.0：兼容 DeepSeek DSML 文本工具调用协议（全角/半角/双 bar/ASCII 空格变体、`calls`/`function_calls`/`tool_calls` 外层、`string` 语义、多行参数/裸 invoke/截断容错），解析 + 剥离 + Markdown 渲染兜底，新增 12 个测试（310 全绿）；
- [ ] 真实 `generateRaw` 网络逐 token 流（依赖 ST 宿主流式回调，当前为适配器层打字机）；
- [ ] fork 与酒馆聊天楼层双向同步；`@` 引用文件/STscript 与世界书条目级选择；
- [ ] 酒馆深度写剩余项：消息滑动档（swipe）切换、群聊成员/群配置编辑、正则脚本增删改、预设/生成参数结构化写（当前经 `st_slash` 官方 STscript 通道覆盖）；
- [ ] 第三方工具模块的插件化加载与热重载；
- [ ] 可选服务端桥接（文件系统 / Shell，参考 st-agent-bridge）。

## 更新日志

- **v0.16.0**：修复用户手机真机截图暴露的核心缺陷——模型（gemini-3-flash-preview 经 OpenAI 兼容源）以 **DeepSeek DSML 文本协议**输出工具调用时，扩展只认 `<tool_call>` 系标签导致解析为空、工具不执行，原始 `<|DSML| invoke/parameter>` 标签还被 Markdown 渲染成带空格乱码。**现象与根因**：手机竖屏面板（v0.15.1，会话 2）助手气泡完整裸露 `< | | DSML | | calls>` → `invoke name="todo_write"`（`parameter name="todos" string="false"` 为 JSON 数组）、`st_character_list`、`st_get_context` 三个调用，均未执行。精读 `src/tool-protocol.js` 确认原 `parseToolCalls` 仅用正则 `<[A-Za-z_]{0,12}call(?=[\s>/])` 匹配 `<tool_call>` 系标签，全仓零 DSML 命中；`stripToolMarkup` 也只剥 `*call`/`tool_result`/`result`；`src/ui/markdown.js` 安全渲染器（先 `escapeHtml`，无注入风险）在 chat.js 所有气泡 `renderMarkdown(content)` 时**不调用 stripToolMarkup**，历史/畸形 DSML 直接显示；系统提示 `buildToolSystemPrompt` 只教 `<tool_call>`，模型自发输出训练偏好的 DSML。**协议事实**（交叉核对 vLLM deepseekv32 解析器、AMD ATOM V4.1 文档与工具修复调研）：外层 wrapper 有 `function_calls`（V3.2）/`tool_calls`（V4）/`calls`（V4.1 dialect，即截图形态）；竖线兼容全角 `｜`(U+FF5C)、双 bar `｜｜`、无 leading bar、代理转码 ASCII 空格变体 `< | DSML | calls>`；`string="true"` 参数原样字符串、`string="false"` 为 JSON 值（number/bool/array/object）；parameter body 可含多行换行；支持裸 invoke（无 wrapper）；流式分片可能拆 token，本轮拿完整响应解析，仅需未闭合截断容错。**实现（纯函数内核，Node 可测）**：`src/tool-protocol.js` 新增模块级 `DSML_BAR='[|｜]'`、`DSML_KINDS`、`DSML_TAG_RE`（宽松匹配开/闭标签，捕获闭合斜杠/kind/attrs/自闭合）、`DSML_WRAPPER_BLOCK_RE`/`DSML_INVOKE_BLOCK_RE`/`DSML_PARAM_BLOCK_RE`（DOTALL 整块剥离）；新增 `parseDsmlParamValue(rawBody,stringAttr)`（`true` 原样、`false` 优先 `tryJson` 含 repairJson，失败退化字符串不丢参）与 `parseDsmlCalls(src)`（标签预扫描 + invoke/parameter 状态机，parameter 开/闭切片、未闭合 flush、裸 invoke/自闭合/多 wrapper 容错，返回 `{name,args,raw}`）；`parseToolCalls` 末尾合并 `parseDsmlCalls` 并按 `name|JSON.stringify(args)` 去重；`stripToolMarkup` 开头加 4 个 DSML replace（wrapper→invoke→parameter→孤立标签）；`buildToolSystemPrompt` 新增第 2b 条 DSML 兼容说明（主协议仍为 `<tool_call>`，保留 `/tool_call/` 断言）。**渲染兜底**：`src/ui/markdown.js` 导入 `stripToolMarkup`，`renderMarkdown` 在围栏代码块占位保护（步骤 1）之后、按行解析之前先 `stripToolMarkup(protected_)`，使代码块内 DSML 示例不被误删，历史消息与畸形输出不再裸露。**测试**：`tests/tool-protocol.test.js` +10 用例（截图 ASCII 双 bar 变体 3 调用与参数类型、全角 `function_calls`+`string=true`、全角双 bar `tool_calls`+`string=false`、裸 invoke+JSON 字符串解包、未闭合截断、多行 parameter、前后正文混合、strip 完整块/孤立标签、prompt 含 DSML），`tests/dsh-markdown.test.js` +2（渲染层剥离 DSML 不裸露、代码块内 DSML 保留），全量 **310 个测试全绿**（v0.15.2 基线 298 + 12）。**真机验证**：CDP 脚本升级 v0.16.0（端口 9264、独立 profile `stdsh-edge-v0160a`、临时书 `__cdp_v0160_tmp`、截图前缀 v0160-），移动 390×844 + 桌面 1280×800 双视口 **80/80 PASS**——77 项 v0.13–v0.15.2 回归（魔法棒四角/移动几何、30 工具 15+15、N2 只读错误路径、N3/N4/N6/N7 审批闭环与零副作用、N5 `/st` 子命令与 `key=value`、状态胶囊/popover、宏/导出/事件桥接、双视口无横向溢出）全部保持，新增 **N8a/b/c** 在浏览器内 `await import('/scripts/extensions/third-party/st-dsh/src/tool-protocol.js')` 动态加载真实 ESM，喂用户截图同款样本断言解析出 `todo_write`/`st_get_context` 两调用、`todos` 数组参数正确、`stripToolMarkup` 剥离干净。**诚实边界**：真实 gemini 是否复现 DSML 输出不可控，N8 以截图样本对解析器做浏览器 ESM 断言（Node 310 测试已覆盖状态机全分支）；纯扩展路线下 ST 1.19 quiet `generateRaw` 不暴露原生 function calling 与 `onStream`，文本协议解析（本轮 DSML）是当前唯一可靠的工具调用通道，原生 function calling/真流式仍待宿主暴露回调；工具总数仍为 **30 个（15 low + 15 high）**，本轮只增强文本协议解析与渲染兜底，无新增工具。
- **v0.15.2**：Windows headless CDP 双视口真机复验 v0.15.1 时 67/71 通过，4 个 FAIL 收敛为两个真实缺陷并修复，工具总数仍为 **30 个（15 low + 15 high）**。**缺陷一：同会话新建世界书被误判不存在（N6c/N6d/N6d2）**。根因（精读 ST 1.19 源码）：`saveWorldInfo(name,data,immediately=true)`（`public/scripts/world-info.js:4177`）只 `worldInfoCache.set` + `_save` 落盘，**不更新模块级 `world_names`**；`updateWorldInfoList()`（:2061）虽从 `/api/settings/get` 重建，但 settings 内 `world_names` 也不会因直接 saveWorldInfo 而更新；而 `/api/worldinfo/get`（`src/endpoints/worldinfo.js:71`）对不存在书经 `readWorldInfoFile(...,allowDummy=true)` 返回 `200 + {entries:{}}`（:17-35），与刚落盘的空书同构，`loadWorldInfo` 无法区分。修复：`checkWorldBookExists` 改为 async 双源——①`getWorldInfoNames()` 快路径（trim + 大小写不敏感匹配）；②磁盘实时源 `/api/worldinfo/list`（服务端 `router.post('/list')` 直接 `readdir` worlds 目录，返回 `[{file_id,name,extensions}]`，不依赖任何客户端/settings 缓存），真机经 `getContext().getRequestHeaders()`（`st-context.js:129` 暴露）带 CSRF，宿主也可注入 `fetchWorldBooks` 便于测试；任一源命中即放行，两源明确不含才返回 `ST_WORLD_BOOK_NOT_FOUND`，磁盘源不可用且 names 非空时沿用 v0.15.1 严格判定、names 为空时降级 `uncertain` 交 `loadWorldInfo`。工具25 `st_world_entry_list` 与工具30 `st_world_info_entry_write` 调用点改 `await`。**缺陷二：`/st call` 不支持 key=value 且失败回写无错误码（N5b）**。根因：commands.js 通用 call 通道仅 `JSON.parse(rest.slice(1).join(' '))`，手敲 `book=__cdp_no_such_book__` 直接抛「参数 JSON 解析失败」、根本不调用工具；且失败回写只输出 `r.message`（中文），不含 `error` 码，自动化断言与用户排障都困难。修复：`src/dsh/st-host-read.js` 新增纯函数 `parseStCallArgs(raw)`（JSON 对象优先；否则引号感知分词的 `key=value`，值推断 true/false/null/数字/JSON 数组·对象/裸字符串，支持引号内空格与转义；非法裸 token/数组返回结构化错误），commands.js 接入并把失败回写改为 `工具 <name> 失败 [<error>]：<message>`，usage/label 同步说明两种参数形态。**测试**：`tests/st-host-write.test.js` 新增 3 个用例（磁盘源救回 world_names 滞后的新书、磁盘明确不含返回 NOT_FOUND、真机 getRequestHeaders+fetch 路径与 header 透传），`tests/commands.test.js` 新增 parseStCallArgs 纯函数 + `/st call` JSON/key=value/失败码/非法参数/high confirm 取消共 3 个用例，全量 **298 个测试全绿**（v0.15.1 基线 292 + 6）。**真机验证**：CDP 脚本升级 v0.15.2（端口 9263、独立 profile `stdsh-edge-v0152a`、临时书 `__cdp_v0152_tmp`、截图前缀 v0152-），重跑移动 390×844 + 桌面 1280×800 双视口全量断言。**诚实边界**：对「磁盘与 world_names 都不存在」的书执行 create 仍按 v0.15.1 语义返回 NOT_FOUND（不自动建书，避免高危审批卡夹带未确认的建书副作用）；自动 upsert 建书留作后续候选。
- **v0.15.1**：Windows headless CDP 双视口真机复验（移动 390×844 + 桌面 1280×800）抓到并修复 v0.15.0 世界书条目工具的三个真机健壮性缺陷，工具总数仍为 **30 个（15 low + 15 high）**。**缺陷与修复**：①`st_world_entry_list` 原先只判断 `loadWorldInfo()` 返回值是否含 `entries`，但 ST 1.19 对不存在的世界书，`/api/worldinfo/get` 可能返回 `200 + {entries:{}}`（`loadWorldInfo` 仅在 `response.ok===false` 时返回 `null`，见 `world-info.js:2036`），导致查询不存在的书误返回 `ok:true,count:0`；改为优先用 `getContext().getWorldInfoNames()`（`st-context.js:284` 暴露的官方 `world_names` 清单）判定，清单为空/宿主未提供时再由 `loadWorldInfo` 的 `null` 兜底。②`st_world_info_entry_write` 的 create 原先把 `executeSlashCommandsWithOptions('/createentry ...')` 的返回值直接 `String(result)` 当 uid，但真机该返回值是对象（`String` 得 `[object Object]`），导致后续 update/delete 拼出错误 uid、`/setentryfield` 静默失败；改为 create 前 `loadWorldInfo` 快照已有 uid 集合，执行 `/createentry` 后以 250ms×6 次重试回读，新增纯函数 `extractCreatedEntryUid(before,after,{key})` 按「新增 uid 中 key 匹配 → 新增 uid 最大数值 → 全量 key 匹配最大 uid」提取真实 uid，返回 `uidResolved` 与 `slashResult`，回读失败时明确提示用 `st_world_entry_list` 查询。③update 原先不校验 uid 即拼 `/setentryfield`，无效 uid 会被 ST 静默忽略；改为执行前 `loadWorldInfo` + `hasOwnProperty(entries,uid)` 校验，不存在直接返回 `ST_WORLD_ENTRY_NOT_FOUND` 且不发斜杠命令；create/update/delete 三动作统一先过 `checkWorldBookExists` 书存在校验。**纯函数层**：`src/dsh/st-host-read.js` 新增 `isWorldBookKnown(names,book)` 与 `extractCreatedEntryUid`（含 `entriesToPairs/entryKeyText/uidNumeric` 辅助），不碰 window、Node 可测；`src/tools/st-host.js` 新增 `checkWorldBookExists/pickWorldEntries/sleepMs` 宿主适配 helper。**测试**：`tests/st-host-write.test.js` 新增 4 个用例（清单判定不存在书 + 空清单降级、create slash 返回对象时回读 uid、update 无效 uid 不发命令、书不存在三动作均拒绝），`makeWriteHost` mock 补 `getWorldInfoNames`，全量 **292 个测试全绿**（v0.15.0 基线 288 + 4）。**真机验证**：CDP 脚本升级到 v0.15.1（端口 9261、独立 profile、30 工具/15+15 断言、N6 临时世界书 create→update→delete 允许审批闭环 + `/api/worldinfo/delete` 清理、N7 新 high 工具审批拒绝零副作用、移动/桌面双视口与 v0.13/v0.14 回归）。
- **v0.15.0**：「完美操控 SillyTavern」深度写补齐——`st_*` 工具从 24 个扩到 **30 个（15 只读 low + 15 高危 high）**，把 v0.14.0 诚实延后的内容级写操作从「只能拼 `st_slash` 字符串」升级为结构化工具。**勘察**：切到 Windows 精读 ST 1.19.0（release 06bde939f）真实源码并核实签名——`getContext()`（`public/scripts/st-context.js:115`）暴露 `updateMessageBlock/saveChat(=saveChatConditional)/renameChat/loadWorldInfo/saveWorldInfo/writeExtensionField`，但**不暴露**角色卡保存函数；角色卡官方结构化写是斜杠命令 `/char-update`（`slash-commands.js:955`，`getCharacterFieldArgs()` 字段白名单 + `updateCharacterCallback` 走 `POST /api/characters/merge-attributes` 部分更新并 `getOneCharacter` 刷新）；跨 API 源官方命令是 `/api <source> quiet=true`（`slash-commands.js:240`，CONNECT_API_MAP 驱动联动 `#main_api`/`#chat_completion_source` change）；世界书条目官方命令 `/createentry`（返回 uid）、`/setentryfield`（字段白名单 `newWorldInfoEntryDefinition`，自动类型转换 + `saveWorldInfo` 落盘），删除无斜杠命令需 `loadWorldInfo→delete entries[uid]→saveWorldInfo`（`world-info.js:4043 deleteWorldInfoEntry` 的 silent 语义）；消息编辑链路为改 `chat[id].mes` + `updateMessageBlock(id,msg,{rerenderMessage:true})`（只重渲染 DOM）+ `saveChat()`（`saveChatConditional` 无参保存当前 chat 数组，群聊走 saveGroupChat）；`renameChat(oldFileName,newName)`（`script.js:10731`）自动带当前角色/群上下文。**新增只读工具（low）**：`st_world_entry_list`（`loadWorldInfo` 后投影 uid/主关键词/备注/内容预览/禁用/常量/order，默认 200 最大 500，供条目写取 uid）。**新增高危工具（high，approval 审批卡，无 UI 默认拒绝）**：`st_message_edit`（id+text，校验消息存在，改写 `chat[id].mes`、可选同步 swipe 档、`updateMessageBlock` 重渲染、`saveChat` 持久化，返回前后长度）；`st_chat_rename`（newName 必填、oldName 缺省取 `host.chatId`，调官方 `renameChat`）；`st_character_write`（char 可传角色名/avatar 键或缺省当前角色，本地 characters 预校验存在，按白名单字段拼 `/char-update` 命名参数并对值做双引号转义，favorite/talkativeness/tags 规范化，执行后返回字段清单）；`st_api_source_switch`（source 按 `CONNECT_API_MAP` 键枚举校验，拼 `/api <source> quiet=true`，切换后可用 `st_model_select` 在源内选模型）；`st_world_info_entry_write`（action=create/update/delete：create 拼 `/createentry file= key= <content>` 并回传 uid；update 拼 `/setentryfield file= uid= field= <value>`，数组/布尔/数字按字段类型转换；delete 走 load→`delete data.entries[uid]`→`saveWorldInfo(book,data,true)`→`reloadWorldInfoEditor`，uid 不存在返回 `ST_WORLD_ENTRY_NOT_FOUND`）。**纯函数层**：`src/dsh/st-host-read.js` 新增 `CHARACTER_WRITE_FIELDS`/`WORLD_ENTRY_FIELDS` 白名单与 `normalizeCharacterWriteArgs/buildCharUpdateCommand/normalizeWorldEntryWriteArgs/normalizeWorldEntryField/projectWorldEntryList/normalizeMessageEditArgs/normalizeChatRenameArgs/normalizeApiSourceSwitchArgs`，全部不碰 window、Node 可测；`src/tools/st-host.js` 只做宿主适配与注册，复用既有 `stHostTools` 总开关，宿主缺失统一 `ST_HOST_UNAVAILABLE`、参数严格校验、全部 try/catch。**`/st` 命令**：通用 `call <工具名> [JSON]` 通道天然覆盖全部新工具（high 自动 `window.confirm`），仅更新 usage 与未知子命令提示列出深度写工具名，不新增 chatView 方法（规避 v0.12.1 双对象漂移）。**测试**：新增 `tests/st-host-write.test.js` 17 个用例（角色/世界书/消息/重命名/API 源纯函数校验 + 7 工具宿主适配、高危闭环、参数校验、缺失降级、白名单常量），更新 `st-host-tools.test.js` 数量断言 24→30（15 low/15 high）与 unregister 长度，全量 **288 个测试全绿**。**诚实边界**：消息 swipe 档切换、群成员/群配置编辑、正则脚本增删改、预设与生成参数结构化写本轮仍经 `st_slash` 官方 STscript 通道覆盖；真实 generateRaw 逐 token 流仍待 ST 暴露宿主回调。
- **v0.14.0**：「完美操控 SillyTavern」——`st_*` 宿主工具从 6 个扩到 **24 个**，覆盖聊天消息、角色卡/群/世界书/正则、生成与模型、STscript/变量/设置四大面。**勘察**：精读 ST 1.19.0（release 06bde939f）`public/scripts/st-context.js` 的 `getContext()` 暴露面与 `public/script.js`、`group-chats.js`、`variables.js`、`world-info.js`、`openai.js`、`slash-commands.js`、`extensions/regex/engine.js` 的真实签名，所有工具均基于已核实 API，不编造内部数据结构。**只读工具（risk=low，自动放行）**：`st_chat_list`（保留原始消息 id，默认最近 50 条/最大 200，可含系统消息）、`st_chat_search`（大小写不敏感 + 命中片段）、`st_character_list`/`st_character_read`（复用 v0.12 角色卡字段抽取与序列化，支持 v1/v2 卡）、`st_group_list`（成员数/chatId/聊天文件数）、`st_regex_list`（全局 `extension_settings.regex` + 当前角色级 `data.extensions.regex_scripts`，只回名称/禁用/作用域）、`st_mvu_read`（local 读 `chat_metadata.variables`、global 读 `extension_settings.variables.global`，单值自动 JSON 还原，优先走 `variables.*.get` 适配器）、`st_generation_status`（mainApi/model/online/streaming/角色群聊天 id/消息数）、`st_model_list`（当前模型 + `CONNECT_API_MAP` 源，不编造模型清单）、`st_settings_read`（chat/text/power 三组白名单字段 + 密钥正则双保险脱敏，api_key/token/secret 永不回传）。**高危动作工具（risk=high，approval 审批卡，无 UI 默认拒绝）**：`st_message_delete`（`deleteMessage(id, undefined, false, true)`，原生确认关闭、审批由本扩展内核把关，deleteToolCalls 连带清理）、`st_generation_abort`（同步 `stopGeneration()` 返回 stopped）、`st_generation_start`（后台 `void generate(type,{})` 不阻塞工具管线，立即返回 started）、`st_generation_regenerate`（官方 `/regenerate`）、`st_character_select`（id 或 name 解析后 `selectCharacterById(id,{switchMenu:false})`）、`st_group_select`（按 groupId 取 `chat_id` 后 `openGroupChat`）、`st_model_select`（`/model <name> quiet=true`，含空格自动加引号）、`st_mvu_write`（`variables.local/global.set`，global 写后兜底 `saveSettingsDebounced`）。**架构**：新增 `src/dsh/st-host-read.js` 纯函数投影层（不碰 window，Node 可测），`src/tools/st-host.js` 只做宿主适配与注册，复用既有 `stHostTools` 总开关（无需新设置项），宿主缺失统一 `ST_HOST_UNAVAILABLE`、参数严格校验、全部 try/catch。**`/st` 命令组**：新增 `chat`（`chat [find 词]`）、`chars`、`groups`、`regex`、`vars [local|global] [name]`、`gen`、`models`、`settings` 8 个只读子命令（经既有 `callStTool` 直接执行 low 工具，**不新增 chatView 方法**，规避 v0.12.1 双对象漂移），以及通用 `call <st_工具名> [JSON参数]`（查 `tool.risk`，high 工具命令层 `window.confirm` 二次确认后经 `callStTool` 执行）；同步更新参数枚举/中文 label/usage/未知子命令提示。**诚实边界**：世界书条目结构化编辑、角色卡字段编辑、单条消息内联编辑、跨 API 源切换因 ST 无稳定公开写 API，本轮统一由既有 `st_slash`（STscript 万能通道，high 审批）覆盖，不硬造数据结构；真实 generateRaw 逐 token 流仍待宿主暴露回调。**测试**：新增 `tests/st-host-extended.test.js` 14 个用例（10 个纯函数投影 + 注册风险/宿主适配/高危 mock 调用/参数校验/缺失降级），更新 `st-host-tools.test.js` 数量断言 6→24，全量 **271 个测试全绿**。
- **v0.13.0**：入口迁移到酒馆官方魔法棒菜单，移除右下角悬浮球。**需求**：用户明确「不要图标了，插件面板打开放在魔法棒里（美化魔法棒里的插件按钮，四个角精美花纹）」，并强调移动端竖屏可用。**实现**：新增 `src/ui/wand-entry.js`，在 ST 官方 `#extensionsMenu`（输入框左侧 `#extensionsMenuButton` 魔法棒弹出的扩展快捷菜单）顶部 `prepend` 自带 `#stdsh_wand_container`，按钮 `#stdsh-wand-button` 复用官方 `list-group-item flex-container flexGap5` 条目范式（与 gallery 等内置扩展一致），叠加 `stdsh-wand-btn` 皮肤：渐变蓝紫底 + 金色四角 L 形描边（`.stdsh-wand-corner.tl/tr/bl/br`，转角 `::after` 旋转菱形光点，hover 点亮并延展）+ 魔法棒图标 + 文案 + 右箭头；点击调用 `togglePanel(true)` 且**不 stopPropagation**，由 ST `$('html').on('click')` 委托自动关闭菜单并同步 `isDropdownVisible`。挂载带 40 次×200ms 重试（等待 `#extensionsMenu` 注入）、幂等（重复初始化不重复插入），`setWandEntryVisible` 供 enabled 开关联动。**移除**：删除 `#stdsh-fab` DOM/`buildFab`/`toggleFab`、`settings.showFab` 默认项与 style.css 中 6 处 FAB 规则（基础段、≤1000px、touch-action、coarse、竖屏 portrait、横屏 landscape）。**移动适配**：`@media(max-width:600px)` 按钮 `min-height:44px`、角花略缩、文字省略；魔法棒菜单本身由 ST Popper 定位，移动端不越界。设置卡片保留「打开对话工作台」备用按钮。**防回归**：`mobile-responsive.test.js` 把 FAB 断言替换为魔法棒契约（四角齐全、移动 44px、ui.js 接线、FAB/showFab 彻底消失），`extension-loading.test.js` 桩 DOM 补 `prepend/insertBefore` 与 `#extensionsMenu` 并断言容器/按钮挂载，累计 **257 个测试全绿**。
- **v0.12.2**：修复桌面端酒馆状态 popover 高度坍缩。**问题**：`.stdsh-st-popover` 桌面基础规则使用 `max-height: 72%`，而该元素 `position:absolute` 的包含块是 `.stdsh-st-bar`（`position:relative; flex:0 0 auto` 的胶囊栏，实际高度仅约 40px），百分比高度相对矮父级计算后坍缩为约 29px，配合 `overflow-y:auto` 使 popover 只剩标题条、10 行快照与操作按钮被裁（v0.12.1 桌面 CDP 截图抓到；移动端媒体查询此前已显式用 `max-height:58vh` 故未暴露）。**修复**：桌面规则改为 `max-height: min(640px, calc(100vh - 264px))`（视口单位，为顶部胶囊/面板标题预留空间，内容超高时内部滚动），移动端维持 `58vh`。**防回归**：`mobile-responsive.test.js` 新增契约测试，断言桌面基础 popover 规则的 `max-height` 含 `vh` 且不得为裸百分比、移动端块同样使用视口单位。
- **v0.12.1**：真机 CDP 回归修复 `/st` 命令接线。**问题**：`chat.js` 中 `createCommandRegistry({ chatView: {…内联适配对象…} })` 传入的是一个独立的内联对象，而 `createChatView` 最终 `return` 的是另一个对象；v0.12.0 把 `stStatus/stContextPreview/stExportChat/stMacroPreview/callStTool/refreshStBridge` 只加进了最终 return，命令注册表闭包里的 `chatView.stStatus` 为 `undefined`，`/st status` 执行后 `await undefined` 走 `!r?.ok` 分支回写「酒馆状态不可用：未知」（状态胶囊走独立 `st-bridge` 故显示正常，造成「面板活着但命令失效」的假象）。**修复**：在命令适配对象补齐 6 个方法转发（`stExportChat: exportStChat`、`refreshStBridge` 箭头延迟引用 `stBridge`）；`commands.js` 的 `/st status` 在接口缺失时明确提示「接口未就绪」而非笼统「未知」。**防回归**：`extension-loading.test.js` 新增静态契约测试，断言 `createCommandRegistry(` 到 `appendSystem:` 锚点之间的适配对象片段包含全部 6 个桥接键；`commands.test.js` 新增 3 个 `/st` 行为测试（status/tools/macro 回写、slash 经 callStTool 转发、缺失接口明确报错），累计 **255 个测试全绿**。
- **v0.12.0**：深度桥接 SillyTavern 宿主，让 dsh 可在审批保护下操控酒馆。①**酒馆上下文注入**：新增 `src/dsh/st-context.js`（`getStHost/truncateChars/pickCharacterFields/serializeCharacterCard/serializeChatTail/inferActiveWorldBookNames/serializeWorldBooks/readStSnapshot/buildStInjection`），兼容角色卡 v1 顶层与 v2 `data.*`、聊天尾部跳过系统/空消息、宏替换可选、世界书单本失败跳过；`planner.js` 的 `createStPlanner/createStLlmAdapter` 新增 `stContext` 选项，每轮规划把角色卡/激活世界书/最近聊天组装进 systemPrompt（只读、失败降级为空，不阻断 turn），`stContextRecent=0` 可显式关闭聊天注入。②**ST 动作工具集**：新增 `src/tools/st-host.js`（`registerStHostTools`）注册 6 个工具——`st_get_context/st_macro/st_world_info/st_chat_export` 为 `risk:'low'` 默认自动放行，`st_slash`（`executeSlashCommandsWithOptions`，命令去前导斜杠、参数拼接）与 `st_send_message`（`addOneMessage`，默认助手消息、可指定 user、scroll）为 `risk:'high'`，复用既有 approval 管线弹审批卡、无 UI 时默认拒绝；宿主缺失统一返回 `ST_HOST_UNAVAILABLE` 结构化错误而非抛异常，注册返回 unregister 供 dispose。③**事件桥接 + 状态面板**：新增 `src/ui/st-bridge.js`（`createInitialStState/reduceStBridgeEvent/snapshotToBridgeState/createStBridge`），订阅 ST `eventSource` 的 APP_READY/CHAT_CHANGED/MESSAGE_*/GENERATION_*/STREAM_TOKEN，生成起止与流式 token 驱动 `generating/streaming`，聊天/消息事件触发 `readStSnapshot` 权威刷新；ST EventEmitter 无 `.off`，stop 逐个 `removeListener`。`chat.js` 会话栏下新增状态胶囊（灰/绿/琥珀脉冲三态 + 角色·消息数·生成文案）与 popover（快照 10 行、宏预览输入、导出当前酒馆聊天、刷新），mount 时按设置启动 bridge 与注册工具、dispose 停止/注销，return 暴露 `stStatus/stContextPreview/stExportChat/stMacroPreview/callStTool/refreshStBridge`；`commands.js` 新增 `/st <status|context|export|macro|tools|slash|send>` 命令组（slash/send 执行前 `window.confirm` 二次确认，异步 IIFE 兼容同步 execute 契约）；`ui.js` 设置卡片新增「酒馆深度桥接」分组 7 个开关（含注入条数）；`style.css` 追加胶囊/popover/宏输入/操作钮样式，移动端 `@media(max-width:600px)` 用 absolute 下拉卡片（规避 ST html transform 与面板 backdrop-filter 的 fixed 包含块塌缩）、操作钮 ≥42px。新增 `st-context`（12）、`st-host-tools`（10）、`st-bridge`（8）共 30 个测试并扩展 mobile 契约（累计 251 个全绿）。
- **v0.11.0**：继续抄 dsh 前端交互与后端状态机，补齐发送队列、消息反馈、草稿持久化三项。①**发送队列 QueueDock**：新增 `src/dsh/queue.js` 纯状态机（`createSendQueue` 按会话隔离，`enqueue/remove/moveToFront/clear/peek/take/dropSession`，可选 localStorage 持久化、损坏数据降级）；`chat.js` 的 `send()` 在 `busy` 时把普通消息（含 `@` 解析后的 mentionBlocks）入队而非静默丢弃，斜杠命令仍即时执行；composer 上方新增队列 Dock（序号、摘要省略、立即发送/移出/清空、计数徽标、入场动画），`runUserTurn` 的 finally 在队列非空时 `scheduleQueueDrain`（120ms 等 busy 复位后 FIFO 续跑，`drainQueue` 取出队首并复用 `runUserTurn`），`/queue` 查看、`/queue clear` 清空，切换/删除会话时 `setActive/dropSession` 隔离与清理。②**助手消息反馈**：新增 `src/dsh/feedback.js`（`createFeedbackStore` 按会话+seq 存 `{rating,category,detail,content,updatedAt}`，7 个对齐官方 zh 的分类枚举、detail 2000 字截断、submit/retract/clear、localStorage 持久化与损坏降级）；助手气泡操作行在复制后新增赞/踩按钮（`MSG_ICONS.like/dislike` 线性 + `likeFill/dislikeFill` 填充，`aria-pressed`、`is-active` 态、再次点击同评级 retract、切换评级重开弹窗并预填旧值），反馈底部 sheet 含分类 chips（单选高亮）、详情 textarea、取消/提交、遮罩与 Esc 关闭，`renderHistory` 重建气泡时经 `feedbackStore.get` 恢复填充态。③**作曲家草稿**：新增 `src/ui/draft-store.js`（`createDraftStore` 按会话槽位、内存权威 + 250ms 防抖写 localStorage、`setActive/save/load/clear/dropSession/flush`，空串不写键、无 storage 降级内存）；`chat.js` input 事件防抖 `persistDraftNow`，`switchSession/newSession` 调 `restoreDraftForSession`（恢复值并内联自适应高度），发送成功（含命令）与删除会话时清除，`dispose` flush 未落盘草稿。④`style.css` 追加队列 Dock（桌面卡片/移动贴 composer、队列项 40px 触控钮、34dvh 限高）、反馈按钮激活态、反馈底部 sheet（移动贴底圆角、分类 40px、详情 16px 防 iOS 缩放、按钮 44px + 安全区）。新增 9 个 queue 测试、8 个 feedback 测试、6 个 draft 测试（累计 219 个全绿）。
- **v0.10.0**：四项「继续抄 dsh」能力——真实流式体感、`/compact` 摘要、`@` 引用、命令历史与参数枚举。①**st 流式适配器**：`planner.js` 的 `createStLlmAdapter` 新增 `completeStream` async generator，先 `await plan()` 取得完整 `{content,toolCalls}`，再按 `streamChunkSize`（默认 3 字符）+ `stStreamDelay`（默认 12ms）平滑 yield `{delta,text}`，工具调用响应直接 return 不切片；`llm.js`/`agent-loop.js` 既有流式接缝无需改动，UI 打字机自动生效。诚实说明：ST 1.19 的 `generateRaw`/`generateRawData` quiet 路径走非流式 `sendOpenAIRequest('quiet')`/`fetch().json()`，签名不暴露 `onStream`，纯扩展路线无法获得真网络 token 流，本版为适配器层平滑打字机，已在调用处预留前向兼容，待宿主暴露流式回调即可无缝替换。②**`/compact` 真实摘要**：`events.js` 新增 `compaction/summary`；`session.js` 新增 `planCompaction({keepRecent})`（保留最近 N 条 USER/ASSISTANT 及其工具结果，排除已被上次摘要覆盖的事件）、`appendCompaction()`（追加式不删旧事件），`deriveMessages()` 找到最后一条压缩事件后把摘要作为 system 消息置于最前并跳过 `seq<=throughSeq` 的旧 surface 事件；新增 `src/dsh/compact.js`（`serializeEventsForSummary/heuristicSummary/buildCompactMessages/compactSession`，st 走 `llm.complete`、demo 与 LLM 失败回退启发式，不经过 agent-loop 不污染对话流）；`chat-model.js` 投影 `kind:'compaction'` 卡片，`chat.js` 新增 `compactCurrent()`（busy 守卫、落盘、重渲染、系统反馈）与可展开摘要卡片 `buildCompactionNode`，`/compact` 由占位改为 `callView('compactCurrent')`。③**`@` 引用角色卡/世界书**：新增 `src/ui/mentions.js`（`normalizeCharacterSources/normalizeWorldBookSources/combineMentionSources/filterMentionSources/detectMentionToken/mentionMarkerFor/insertMentionToken/parseMentionMarkers/serializeCharacterSource/normalizeWorldEntries/serializeWorldBookSource/buildMentionInjection/loadMentionSources/resolveMentions`）；`chat.js` 新增独立 `#stdsh-mention-popup`（与 `/` 命令弹层分离）、`@` 工具钮、光标前 `@token` 检测、方向键/Tab/Enter/点击选择、插入 `@[名称]`/`@[世界书:书名]`；`send` 普通消息先 `await resolveMentions`（世界书异步 `loadWorldInfo` 取 entries，单本失败不阻断），`runUserTurn` 在 agent.run 前把引用块作为 `SYSTEM_MESSAGE`（`kind:'mention'`）注入，重生成不重复注入。④**命令历史 + 参数枚举**：新增 `src/ui/input-history.js` 纯函数状态机（`push/recall(noteEdit/reset/clear`，连续重复去重、max=50、localStorage 持久化 try/catch 降级、越过最新恢复进入前草稿）；`chat.js` 发送成功（含 `/` 命令）后 push，`ArrowUp/Down` 在命令/@弹层均关闭、光标在末尾、无 shift/ctrl/alt/meta、非 IME、非 busy 时回溯，程序化设值用 `suppressHistoryEdit` 避免误退出浏览；`commands.js` 新增 `matchCommandParams(query,commands)`（解析 `/name a b` 定位当前参数 token、尾空格/前缀过滤、返回候选与 `committedArgs`），`model/approve/export/todo` 声明 `params` 枚举与中文 label，`showCommandPopup` 在命令名候选为空时优先渲染参数候选（`data-kind=__param`），`applyCommandSelection` 保留 `/命令名 已完成参数` 并替换当前 token、补尾空格，Enter/Tab/点击均可选中。⑤`style.css` 追加 @弹层（分组/选中/副标题）、参数候选标签、压缩胶囊卡片与可展开正文，移动竖屏 @候选与命令项 ≥44px、@弹层 46dvh 限高、压缩正文 40dvh 与安全区适配。新增 17 个 compact 测试、15 个 mentions 测试、9 个 input-history 测试，扩展 commands/chat-model/mobile 契约（累计 196 个），移动防回归静态测试升级到 0.10.0。
- **v0.9.0**：对话工作台消息级操作 + 生成后端选择器 + 命令参数提示。①后端 `session.js` 新增 `findEventIndexBySeq/removeEvent`（单条删除、不回退 seq）、`truncateFromSeq(seq,{includeAnchor})`（编辑重发删锚点及之后 / 重新生成保留锚点删其后）、`lastUserSeqBefore`（定位触发回复的用户消息）；`agent-loop.js` 与 `agents.js` 的 `runAgent/AgentHandle.run` 支持 `options.appendUser=false`，重新生成时不重复追加 user 事件；`chat-model.js` user/assistant 视图条目透传源事件 `seq`；`settings.js` 新增 `demoStreamDelay`（Demo 流式分片毫秒，0=最快）。②前端 `chat.js` 消息气泡新增操作行：用户消息复制/编辑/删除、助手消息复制/重新生成/删除（桌面 hover 显现、触摸设备与移动竖屏常显）；编辑态为内联 textarea（IME composition 保护、Enter 保存重发、Shift+Enter 换行、Esc 取消，取消经 `renderHistory` 恢复）；`resendUserMessage` 截断旧 user 及后续后以新文本跑 turn，`regenerateAssistant` 定位上一条 user、确认后保留 user 截断其后并以 `appendUser:false` 重放，`deleteMessage` 二次确认后物理移除并重渲染；`send` 抽出 `runUserTurn(text,{appendUser})` 供发送与重发共用；实时 `SESSION_EVENT` 追加 user/assistant 气泡时同样透传数字 `seq`（此前仅 `renderHistory` 归约路径带 seq，导致当轮新消息缺少 `data-seq`、助手不渲染重生成/删除按钮）。③生成后端选择器：composer 工具行新增 st/demo 胶囊按钮，打开居中卡片（移动竖屏为贴底 bottom-sheet + 安全区），两个 provider 选项即时 `setProvider`（写设置、注册对应适配器、中止当前 agent 使下次重建、系统消息反馈），st 字段只读展示酒馆当前模型名（`SillyTavern.getContext().model` 多字段容错）与 maxTokens，demo 字段提供流式速度选择；`/model` 无参打开选择器、带参直接切换。④命令补全增强：`commands.js` 新增纯函数 `commandArgHint`，参数阶段（如 `/model `、`/export `）显示 usage 提示行；新增 `/regenerate`（重新生成最后一条助手回复）与 `/edit`（编辑最后一条用户消息）。⑤`style.css` 追加消息操作图标按钮、内联编辑卡、模型选择 sheet/选项/字段、命令提示行样式，移动竖屏消息操作常显、编辑输入 16px 防缩放、模型 sheet 贴底 + 48/44px 触控目标与安全区。新增 8 个 Session 变异测试、2 个命令测试、1 个 seq 透传断言与 2 个移动静态契约测试（累计 149 个），移动防回归静态测试升级到 0.9.0。
- **v0.8.0**：多会话管理体系（前端抽屉 + 后端持久化增强 + 命令 + 导出）。①后端 `persistence.js` 索引摘要扩展 `pinned/archived/manualTitle/preview/empty`：新增 `renameSession`（手动标题优先，后续自动保存不覆盖）、`setPinned/setArchived`、`forkSession`（深拷贝事件到新 Session、`meta.forkedFrom`、副本标题保留）、`searchStored`（标题/预览 + 事件内容深度匹配）、`latestStored`（启动恢复最近活跃，不受置顶影响），`listStored({includeArchived,includeEmpty,query})` 置顶优先排序并兼容旧无参调用；`saveSession` 写入最后一条用户消息预览与空会话标记。②新增 `src/dsh/session-export.js`：`sessionToMarkdown/sessionToJson/exportSessionText/safeSessionFileName` 纯函数导出。③前端 `chat.js` 用 dsh 风格会话抽屉替换原下拉：搜索框（150ms 防抖）、置顶/最近/归档分组、行 hover 操作（置顶/归档/重命名/分叉/导出/删除，线性 SVG 图标）、重命名模态（聚焦全选、IME composition、Enter/Esc、底部 sheet 移动形态）、导出 Blob 下载、归档当前会话先中止并确认、删除二次确认、切换后自动关抽屉；会话栏改为抽屉按钮（数量徽标）+ 当前标题（点击重命名）+ 新建。④命令新增 `/sessions /search /rename /pin /unpin /archive /unarchive /fork /export`（chatView 方法可选注入，旧测试 mock 不受影响）。⑤`style.css` 追加抽屉滑入/遮罩/分组/行操作/模态动画，移动竖屏抽屉全屏、行操作常显 38px 触控、模态底部 sheet + 安全区。新增 9 个会话管理后端/导出测试与 2 个命令测试（累计 137 个），移动防回归静态测试升级到 0.8.0。
- **v0.7.1**：v0.7.0 Windows 真机双视口（390×844 移动 + 1280×800 桌面）复验后的视觉 polish。①修复卡片式 Composer 在空会话时长 placeholder 换行被 textarea 固定高度裁切、与底部工具行拥挤的问题：抽取 `autoGrowInput()`，挂载后与每次输入都按 `scrollHeight` 自适应（上限 120px），移动端按视口改用短 placeholder「发消息… Enter 发送」，textarea 初始 min-height 提升至 40/42px 并让 composer-card 采用 flex 列布局。②移动竖屏面板由 90dvh 提升到 96dvh，更接近 dsh 移动端全屏对话；桌面面板固定 `height: min(680px, calc(100vh - 100px))`，Hero 居中、Composer 贴底。③Composer 左侧工具钮由彩色 emoji 换成与 dsh 一致的线性 SVG（扳手）。新增 1 个 composer 自适应/竖屏高度防回归测试（累计 125 个）。
- **v0.7.0**：前端高保真复刻官方 dsh web 观感与移动端竖屏体验。①新增 `src/ui/markdown.js` 安全轻量 Markdown 渲染器（先 HTML 转义，再支持围栏代码块/行内代码/标题/粗斜体/无序有序列表/引用/分割线/段落，链接仅放行 http/https/mailto/相对路径，拒绝 `javascript:`/`data:` 协议），助手正式气泡由纯文本升级为 Markdown 排版并新增「复制」操作按钮（clipboard API + execCommand 降级）；流式期间仍用 textContent 避免半截标签闪烁，END 后正式气泡渲染完整 Markdown。②空状态升级为 dsh 风格 Hero（品牌 SVG 标识 + 渐变标题 + 副标题 + 三个可点击示例 chips，点击直接发送）。③Composer 卡片化：输入区包入 elevated 圆角卡片（focus-within 蓝色光环），底部工具行左侧 `/` 与 🧰 快捷钮、右侧 34–42px 圆形发送键（蓝色渐变箭头）/停止键（运行中替换发送），保留 `#stdsh-chat-input/#stdsh-chat-send/#stdsh-chat-abort/.stdsh-composer-actions` 既有 id 与契约。④`style.css` 追加 v0.7.0 覆盖段：dsh neutral-bluish 深色令牌 + deepseek 业务蓝、助手全宽无气泡排版 + 品牌头像块、用户蓝色右气泡、工具卡/Todo/命令浮层菜单表面（backdrop-blur + 面板阴影 + 状态胶囊）、细滚动条与焦点环；移动竖屏强化 94dvh 面板、16px 输入防 iOS 缩放、42px 圆形触控键、安全区与 Hero chips 触控目标，横屏小高度压缩 composer，超窄屏 chips 纵向铺满。新增 15 个 Markdown 安全/语法测试（累计 124 个），移动防回归静态测试同步升级到 0.7.0。
- **v0.6.0**：对齐官方 dsh 的流式生成体感。①`src/dsh/llm.js` 新增 `ctx.llm.stream(request, {onChunk})`：优先调用适配器可选的 `completeStream`（async generator，yield `{delta,text}`），未实现时回退 `complete` 并按 24 字符切片回调；注册校验放宽为 `complete`/`completeStream` 至少其一，支持纯流式适配器。②`src/dsh/agent-loop.js` 每个 step 在模型调用前后发射 `agent/assistant-stream` 的 `start/chunk/end` 瞬态帧（带 `attemptId/step`），帧只驱动 UI、不进会话日志，最终完整响应仍照常追加 `assistant/message` 持久落盘，刷新恢复不受影响；abort 时 generator 响应 signal 并以 aborted 闭合。③`src/planner.js` 抽出纯函数 `buildDemoResponse`，Demo 适配器新增 `completeStream`（按 1~2 字符分片、可配 `streamDelay`，真机 14ms 形成打字机，测试 0 延迟）。④`src/ui/chat.js` 订阅流式帧，首个文本 chunk 才创建临时助手气泡（带闪烁光标），chunk 增量渲染，`end`/持久 `assistant/message`/`turn/end`/切换会话/中止时清理，避免重复气泡与残留；`style.css` 增加光标动画并尊重 `prefers-reduced-motion`。新增 8 个流式测试（累计 109 个）。
- **v0.5.2**：修复 Todo 面板在真机上永久不可见的缺陷。面板模板自带 `hidden` 属性，而 CSS 存在 `.stdsh-todo-panel[hidden]{display:none}`（特异性高于 `.stdsh-todo-panel{display:flex}`），`renderTodoPanel` 显示时仅清内联 `display`、未移除 `hidden`，导致 `todo_write` 数据已写入但面板始终 `display:none`；现显式切换 `hidden` 属性（显示 `false`/隐藏 `true`），并在移动端静态测试中加入 Todo/命令浮层 `hidden` 切换防回归断言（累计 101 个测试）。
- **v0.5.1**：v0.5.0 移动真机复验后的两个缺陷修复。①命令补全浮层模板自带 `hidden` 属性，`showCommandPopup` 仅清内联 `display` 无法覆盖 UA 的 `[hidden]{display:none}`，导致输入 `/` 时浮层数据已填充却不可见；改为显式切换 `hidden` 属性并同步 keydown 可见性判断。②Demo 适配器跨 turn 复用同一 session 时，用「全局最后一条 tool 消息」判断阶段，会把上一轮 calculator 的工具结果误判为当前 turn 结果，导致第二轮（如 calculator 后再让列任务清单）不再发起 `todo_write`；改为按**最后一条消息角色**判定当前 turn 阶段，todo 二次快照计数只统计最后一条 user 之后的调用，并新增跨 turn 回归测试（累计 101 个测试）。
- **v0.5.0**：对齐 dsh 标志性能力的一轮功能扩充。①**Todo 任务清单**：新增 `src/dsh/todo.js` TodoService 与 `todo_write` 工具，严格复刻上游极简语义（`content`+`status` 三态、每次整体替换 last-write-wins、`todo/write` log-only 事件不进模型历史、随会话持久化回放）；对话页新增可折叠 Todo 面板（进度条/状态徽标/点击勾选/清空），刷新后恢复。②**斜杠命令系统**：新增 `src/ui/commands.js`（`parseCommand`/`matchCommands` 纯函数 + 可注入注册表），内置 `/help /new /clear /todo /tools /approve /model /abort /compact` 并支持中英文别名，composer 输入 `/` 弹出补全浮层（方向键/Tab/Enter/Esc），命令在发送前拦截不进 LLM。③**开箱内置工具**：`calculator`（tokenizer+递归下降安全求值，无 eval，支持函数/常量/幂/浮点尾差修正）与 `datetime`（IANA 时区），均低风险自动放行。④Demo 适配器升级为意图路由，可离线驱动 calculator/datetime/todo_write 多步闭环（todo 写入→全部完成→最终回复）。新增 30 个测试（累计 100 个），移动端补 Todo/命令浮层触摸目标与横屏限高适配。
- **v0.4.3**：真机移动复验收尾 polish——刷新页面后从 localStorage 异步恢复历史会话时，顶部「工具 N · 会话 N」统计未随 `loadSession` 回填内存 store 刷新（仍显示 0）；对话视图新增 `onStatsChange` 回调，在会话列表刷新/切换/新建/删除后通知外层重算统计。v0.4.2 已在 390×844 移动视口真机 CDP 全量复验：面板贴底、demo 单张工具卡完成、审批拒绝卡片保留并显示「已拒绝」、刷新后会话与历史消息完整恢复、composer 固定底部且输入字号 16px。
- **v0.4.2**：修复真机移动复验发现的内核 callId 不一致——`AgentLoop` 此前在 `assistant/message` 与 `tool/call` 两处对同一无 callId 的工具调用各自生成随机 ID，导致 UI 把一次工具调用渲染成两张卡（首张残留「执行中」）；现先统一规范化 callId，assistant/message、tool/call、tools.execute、tool/result 全程共用。审批卡片点击决策后保留并显示「已允许/已拒绝」结果（仅 turn 中止等外部取消才移除）；新增 callId 一致性回归测试（累计 70 个）。
- **v0.4.1**：修复真机移动复验发现的两个问题——①对话流中 `ASSISTANT_MESSAGE.toolCalls` 与随后的 `TOOL_CALL` 事件对同一 callId 重复渲染工具卡、首张残留「执行中」，改为按 callId 幂等 upsert（已存在则补全参数/状态，不重复插入）；②离线 Demo 适配器的 echo 入参由固定自检文案改为回显最后一条用户消息，对话演示更自然。补充同 callId 工具卡去重断言。
- **v0.4.0**：面板升级为「对话 / 事件日志」双 tab。新增 `src/ui/chat.js` 对话工作台（消息流、自适应输入框、Enter 发送/Shift+Enter 换行/输入法组合态保护、发送与中止、工具调用折叠卡片、审批卡片、会话栏新建/切换/删除）与无 DOM 视图模型 `src/ui/chat-model.js`（事件归约、HTML 转义、轻量代码块/行内代码格式化、标题提取、风险标签）；新增 `src/dsh/approval.js` 工具审批服务（allowed-once/allowed-always/rejected/cancelled/unavailable，接入 `tools/pre-execute`，低危自动放行、无 UI 安全兜底、alwaysAllow 记忆）；新增 `src/dsh/persistence.js` 会话持久化（localStorage/内存后端、防抖落盘、索引、`Session.fromStored` 恢复、删除/清空）；`Session` 增加 `fromStored`，`events.js` 增加 approval 事件域，设置新增 `autoApproveLow/persistSessions` 开关；移动端对话消息流独立滚动、输入区固定底部、审批/发送触摸目标 ≥42px。新增 27 个测试（累计 69 个），扩展加载冒烟测试实际 open 面板挂载 chat 视图。
- **v0.3.3**：修复移动端竖屏打不开——ST 移动端在 `<html>` 上挂 `transform/perspective` 且 `body` 固定定位导致 html 高度塌缩为 0，`position:fixed` 的 FAB/面板/遮罩以 html 为包含块被推到视口外；≤1000px 改为 `position:absolute`（相对固定的 body，视觉等同 fixed）。浮层 z-index 提升至接近 int32 上限以压过写卡器等第三方常驻浮动球；竖屏 FAB 移至左下角并重置 right，横屏同步移至左侧；补 `touch-action` 对抗 ST body 的 `touch-action:none`；新增 4 个移动端防回归测试（累计 42 个）。
- **v0.3.2**：移动端竖屏 bottom-sheet 面板、遮罩点击关闭与背景滚动锁、安全区适配、≥40px 触摸目标、输入框 16px 防 iOS 缩放、横屏右侧抽屉、超窄屏兜底与对话框 ARIA；新增 3 个静态适配测试。
- **v0.3.1**：修复扩展入口 ESM 相对路径在酒馆扩展加载器下解析失败导致「装了打不开」的致命问题；新增真实 ESM 加载冒烟测试。
- **v0.3.0**：高保真移植 dsh 核心运行时——Cordis 风格 Context（五种事件分发 + 可逆效果）、Session 追加日志与 deriveMessages、Tools 防护管线（结构化错误码）、Agent turn/step 状态机、systemPrompt 段装配、llm 适配器接缝与 AgentRegistry；面板改为实时事件流并支持中止；新增 14 个内核测试（累计 32 个）；新增 NOTICE 署名。
- **v0.2.0**：新增 `generateRaw` 真实规划器与工具调用协议解析器；设置面板增加真实生成开关与 token 上限；新增 9 个协议/映射单测（累计 18 个测试）。
- **v0.1.0**：初始骨架——插件/服务/工具注册表、AgentLoop、echo 自检、悬浮球面板与 9 个单测。

## 安全说明

内置 `echo` 工具只做本地文本回显，不触碰酒馆数据、不发起网络请求；真实规划仅调用酒馆自身的生成接口。Tools 管线已接入 `pre-execute` 审批：中高危工具默认弹出审批卡片，低危工具可在设置中自动放行，无审批界面时中高危安全拒绝；后续接入 STscript、文件系统或 Shell 后，相关工具会被标记为高危并进入审批流程；不要在不受信任的 Agent 任务中批准代码执行或文件写入。会话历史仅保存在浏览器 localStorage（`st-dsh:` 前缀），可在会话栏删除或清空。

## 许可证

[MIT](./LICENSE) © 2026 Neohero521。架构灵感致谢 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT），移植对应关系见 [NOTICE.md](./NOTICE.md)。
