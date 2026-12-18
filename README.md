# ST DSH · 酒馆内的 dsh

SillyTavern 第三方扩展：把 [DeepSeek Harness（dsh）](https://github.com/deepseek-ai/deepseek-harness)「万物皆插件」的 Agent 内核，以**纯前端 ESM** 的形式高保真移植进 SillyTavern。当前为 **v0.3.3**：Cordis 风格 Context/Service/Events、Session 追加式事件日志、Tools 防护管线、Agent turn/step 状态机、systemPrompt 段装配与 llm 适配器接缝，零服务端改动；并完成移动端竖屏 bottom-sheet 适配与浮层定位修复。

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
- **酒馆集成**：扩展设置卡片（`#extensions_settings`）、悬浮球、dsh 事件流自检面板（turn/step/工具调用实时日志、工具/会话计数、中止按钮）；桌面端右下角悬浮球，移动端竖屏左下角悬浮球 + 贴底 bottom-sheet 面板、遮罩点击关闭、背景滚动锁、安全区与 ≥40px 触摸目标适配。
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

1. 打开酒馆「扩展设置」，找到 **ST DSH** 卡片，确认「启用扩展」勾选；
2. 桌面端点击右下角 **DSH** 悬浮球；移动端竖屏点击左下角 **DSH** 悬浮球（避开右下角发送键与其他扩展浮动球），或在扩展设置卡片点「打开面板 / 自检」；
3. **离线自检**：不勾「真实生成」，直接点「运行自检」。Demo 适配器会先调用 `echo` 工具，再基于工具结果产出最终回复，面板事件流可看到完整 turn/step 闭环；
4. **真实 Agent**：先在酒馆「API 连接」配好模型，勾选「真实生成（用酒馆当前 API 规划）」，设置最大步数与单次生成上限，再点自检。模型按文本工具协议输出调用，Tools 管线执行后把结果回灌继续规划；
5. 运行中可点「中止」取消当前 turn（AbortSignal 贯穿 llm 与工具执行）；
6. 控制台调试：

```js
STDSH.ctx.tools.getAll();                          // 查看已注册工具
STDSH.ctx.sessions.list();                         // 查看内存会话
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
├── style.css                  # 面板 / 悬浮球 / 设置卡片样式（stdsh- 前缀）
├── NOTICE.md                  # dsh 上游署名与移植对应关系
├── src/
│   ├── settings.js            # extension_settings['st-dsh'] 持久化
│   ├── planner.js             # st/demo 两个 llm 适配器 + generateRaw 动态加载
│   ├── tool-protocol.js       # 工具调用协议解析 / 系统提示词生成（纯函数）
│   ├── ui.js                  # 设置卡片、悬浮球、事件流面板与自检
│   ├── dsh/                   # —— dsh 内核浏览器 ESM 移植 ——
│   │   ├── index.js           # mountDsh：按依赖顺序装配核心服务
│   │   ├── context.js         # Cordis 风格 Context：plugin/service/事件/effect
│   │   ├── events.js          # session/* / agent/* / tools/* 事件常量
│   │   ├── session.js         # Session 追加日志 + SessionStore（内存）
│   │   ├── tools.js           # defineTool / ToolRegistry / 执行管线
│   │   ├── system-prompt.js   # 提示段注册与 assemble
│   │   ├── llm.js             # ctx.llm 适配器接缝
│   │   ├── agents.js          # AgentRegistry + AgentHandle
│   │   └── agent-loop.js      # turn/step 状态机
│   └── tools/
│       └── echo.js            # 演示工具（自检链路）
└── tests/
    ├── dsh-context.test.js    # 容器：服务/五种事件/插件生命周期
    ├── dsh-session.test.js    # 日志 seq/广播/deriveMessages/仓库
    ├── dsh-tools.test.js      # 注册/成功/未知/拒绝/守卫/参数/中止
    ├── dsh-agent-loop.test.js # 完整 turn、abort 闭合、agent 事件、pre-step
    └── tool-protocol.test.js  # 协议解析、JSON 修复、消息映射
```

## 开发与测试

运行测试需要 Node.js 18+（开发环境为 Node 22），无第三方依赖：

```bash
npm test
```

当前 **42 个测试全部通过**。修改 `index.js` / `src/` 后，在真实 SillyTavern 页面刷新验证：扩展列表加载、设置卡片、悬浮球、离线自检、真实生成、中止与移动端布局。

## 路线图

- [x] v0.2.0：酒馆 `generateRaw` 真实规划器 + 文本工具协议容错解析；
- [x] v0.3.0：dsh 内核语义移植（Context/Events/Session/Tools/SystemPrompt/Llm/Agents/AgentLoop）；
- [x] v0.3.1：修复 ESM 入口路径致命 bug，插件在酒馆内可正常加载；
- [x] v0.3.2：移动端竖屏 bottom-sheet / 横屏抽屉 / 安全区 / 触摸目标 / 遮罩滚动锁 / ARIA；
- [x] v0.3.3：修复 ST 移动端 `<html>` transform 包含块塌缩导致浮层跑到视口外（手机打不开），浮层 z-index 置顶、竖屏 FAB 移至左下避让第三方浮动球；
- [ ] 流式生成接入（`generateRaw` 流式 / 打字机）与 `agent/assistant-stream` 事件；
- [ ] 工具调用审批与风险分级（`tools/pre-execute` ask 决策 + 面板审批 UI）；
- [ ] 会话持久化（localStorage / 酒馆聊天楼层）与历史压缩、fork；
- [ ] 酒馆原生工具：STscript 斜杠命令、世界书、角色卡、正则、MVU 变量；
- [ ] 移动端魔法棒（魔杖菜单）入口；
- [ ] 第三方工具模块的插件化加载与热重载；
- [ ] 可选服务端桥接（文件系统 / Shell，参考 st-agent-bridge）。

## 更新日志

- **v0.3.3**：修复移动端竖屏打不开——ST 移动端在 `<html>` 上挂 `transform/perspective` 且 `body` 固定定位导致 html 高度塌缩为 0，`position:fixed` 的 FAB/面板/遮罩以 html 为包含块被推到视口外；≤1000px 改为 `position:absolute`（相对固定的 body，视觉等同 fixed）。浮层 z-index 提升至接近 int32 上限以压过写卡器等第三方常驻浮动球；竖屏 FAB 移至左下角并重置 right，横屏同步移至左侧；补 `touch-action` 对抗 ST body 的 `touch-action:none`；新增 4 个移动端防回归测试（累计 42 个）。
- **v0.3.2**：移动端竖屏 bottom-sheet 面板、遮罩点击关闭与背景滚动锁、安全区适配、≥40px 触摸目标、输入框 16px 防 iOS 缩放、横屏右侧抽屉、超窄屏兜底与对话框 ARIA；新增 3 个静态适配测试。
- **v0.3.1**：修复扩展入口 ESM 相对路径在酒馆扩展加载器下解析失败导致「装了打不开」的致命问题；新增真实 ESM 加载冒烟测试。
- **v0.3.0**：高保真移植 dsh 核心运行时——Cordis 风格 Context（五种事件分发 + 可逆效果）、Session 追加日志与 deriveMessages、Tools 防护管线（结构化错误码）、Agent turn/step 状态机、systemPrompt 段装配、llm 适配器接缝与 AgentRegistry；面板改为实时事件流并支持中止；新增 14 个内核测试（累计 32 个）；新增 NOTICE 署名。
- **v0.2.0**：新增 `generateRaw` 真实规划器与工具调用协议解析器；设置面板增加真实生成开关与 token 上限；新增 9 个协议/映射单测（累计 18 个测试）。
- **v0.1.0**：初始骨架——插件/服务/工具注册表、AgentLoop、echo 自检、悬浮球面板与 9 个单测。

## 安全说明

内置 `echo` 工具只做本地文本回显，不触碰酒馆数据、不发起网络请求；真实规划仅调用酒馆自身的生成接口。Tools 管线已预留 `pre-execute` 审批与 guard 机制，后续接入 STscript、文件系统或 Shell 后，相关工具会被标记为高危并进入审批流程；不要在不受信任的 Agent 任务中批准代码执行或文件写入。

## 许可证

[MIT](./LICENSE) © 2026 Neohero521。架构灵感致谢 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT），移植对应关系见 [NOTICE.md](./NOTICE.md)。
