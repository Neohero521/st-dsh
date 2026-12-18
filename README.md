# ST DSH · 酒馆内的 dsh

SillyTavern 第三方扩展：把 DeepSeek Harness（`dsh`）「万物皆插件」的 Agent 架构，以**纯前端扩展**的形式搬进 SillyTavern。当前为 **v0.1.0 可安装骨架**：插件/服务/工具注册表 + DSH 风格 AgentLoop + 自检面板，零服务端改动。

> 架构灵感来自 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（MIT License, Copyright (c) 2026 DeepSeek）。本项目**未复制 dsh 源码**：dsh 本体是 TypeScript + Cordis 运行时，本扩展用浏览器 ESM 最小复刻其核心心智模型（插件容器、服务注册、工具表、AgentLoop），二者不共享运行时。

## 当前能力（v0.1.0 骨架）

- **插件注册表** `PluginRegistry`：`registerPlugin` / `registerService` / `start` / `stop`，支持 `apply`、`onReady`、`onDispose` 生命周期与事件总线。
- **工具注册表**：`registerTool({ name, description, parameters, execute, risk })`，`risk` 预留 `low / medium / high` 分级。
- **AgentLoop**：`plan → tool-call → observe → 再 plan`，支持 `maxSteps`、`AbortSignal` 中止、`onEvent` 事件流；规划函数可注入。
- **内置 echo 工具 + Demo 规划器**：没有配置任何 LLM 也能在面板里一键跑通自检。
- **酒馆集成**：扩展设置卡片（`#extensions_settings`）、右下角悬浮球、自检日志面板，移动端安全区适配。
- **调试出口**：浏览器控制台 `window.STDSH`（`registry` / `run()` / `selfTest()` / `open()` / `close()`）。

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
2. 桌面端点击右下角 **DSH** 悬浮球；移动端在扩展设置卡片点「打开面板 / 自检」；
3. 点击 **运行自检（Demo Loop）**：日志应依次出现 `→ echo(...)`、`← echo` 结果与最终回复，状态变为「自检通过」；
4. 控制台调试：

```js
STDSH.registry.listTools();      // 查看已注册工具
await STDSH.selfTest();          // 面板同款自检
await STDSH.run('你好');          // 用默认 Demo 规划器跑一轮
STDSH.open(); STDSH.close();      // 开关面板
```

## 目录结构

```text
st-dsh/
├── manifest.json              # 酒馆扩展清单（display_name / js / css / type=module）
├── index.js                   # 入口：上下文就绪重试、初始化、window.STDSH
├── style.css                  # 面板 / 悬浮球 / 设置卡片样式（stdsh- 前缀）
├── src/
│   ├── settings.js            # extension_settings['st-dsh'] 持久化
│   ├── registry.js            # 插件 / 服务 / 工具注册表（Cordis 风格最小实现）
│   ├── agent-loop.js          # AgentLoop 骨架 + 内置 Demo 规划器
│   ├── ui.js                  # 设置卡片、悬浮球、自检面板与日志
│   └── tools/
│       └── echo.js            # 演示工具（自检链路）
└── tests/
    ├── registry.test.js       # 注册表 / 生命周期 / 事件测试
    └── agent-loop.test.js     # 循环、未知工具、中止、异常观察测试
```

## 开发与测试

运行测试需要 Node.js 18+（开发环境为 Node 22），无第三方依赖：

```bash
npm test
```

修改 `index.js` / `src/` 后，在真实 SillyTavern 页面刷新验证：扩展列表加载、设置卡片、悬浮球、自检日志与移动端布局。

## 路线图

- [ ] 接入酒馆 `generateRaw` / 流式生成作为真实 planner，替换内置 Demo 规划器；
- [ ] 工具调用审批与风险分级（对齐 st-agent 的 risk / approval 机制）；
- [ ] 会话持久化（localStorage 或酒馆聊天楼层）与历史压缩；
- [ ] 酒馆原生工具：STscript 斜杠命令、世界书、角色卡、正则、MVU 变量；
- [ ] 移动端魔法棒（魔杖菜单）入口；
- [ ] 可选服务端桥接（文件系统 / Shell，参考 st-agent-bridge）；
- [ ] 第三方工具模块的插件化加载与热重载。

## 安全说明

当前骨架自带的 `echo` 工具只做本地文本回显，不触碰酒馆数据、不发起网络请求。后续接入 `generateRaw`、STscript、文件系统或 Shell 后，相关工具会被标记为高危并进入审批流程；不要在不受信任的 Agent 任务中批准代码执行或文件写入。

## 许可证

[MIT](./LICENSE) © 2026 Neohero521。架构灵感致谢 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）。
