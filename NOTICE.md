# NOTICE

本扩展 `st-dsh`（SillyTavern 扩展）的内核架构、命名与事件语义参考了
**DeepSeek Harness（dsh）** 项目：

- 上游仓库：https://github.com/deepseek-ai/deepseek-harness
- 上游许可证：MIT License，Copyright (c) 2026 DeepSeek

## 移植说明

`st-dsh` 是面向 SillyTavern 浏览器 ESM 运行时的**语义级精简移植**，不是上游
TypeScript + Cordis + Node.js monorepo 的逐文件复制：

- `src/dsh/context.js` 对应上游内置 `vendor/cordis` 的 Context / Service / 事件分发
  （emit / parallel / serial / bail / waterfall）与可逆效果（effect / on）语义；
- `src/dsh/session.js` 对应 `packages/core/session` + `session-store` 的追加式事件日志、
  `session/event` 广播与 `deriveMessages` 投影；
- `src/dsh/tools.js` 对应 `packages/core/tools` 的 `defineTool` / 注册表 /
  pre-execute → guards → execute → post-execute → result 管线与结构化错误码；
- `src/dsh/system-prompt.js` 对应 `packages/core/system-prompt` 的分段装配；
- `src/dsh/llm.js` 对应 `packages/llm/llm` 的适配器接缝；
- `src/dsh/agents.js` + `src/dsh/agent-loop.js` 对应 `packages/core/agent` 与
  `packages/core/agent-loop` 的 AgentHandle 与 turn/step 状态机。

上游 MIT 许可证全文见其仓库 `LICENSE`；本扩展自身代码采用 MIT License
（Copyright (c) 2026 Neohero521，见 `LICENSE`）。

本项目与 DeepSeek 官方无隶属、背书或关联关系；“dsh” 名称仅用于说明架构来源。
