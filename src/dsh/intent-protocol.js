// src/dsh/intent-protocol.js
// 意图先行协议（v0.39.0，对应需求：每次用户下达指令后先思考用户意图，再行动）。
//
// 纯文本提示段，注入 st 规划器（planner.js）的 system prompt；
// 预设通道（酒馆助手 generate preset_name=in_use）与原生通道（generateRaw）都经过同一拼装，
// 因此两条链路都会先做意图分析与执行计划。模型输出的思考块由 tool-protocol / UI 层识别折叠。

export const INTENT_PROTOCOL_NAME = 'st-dsh-intent-protocol';

export const INTENT_PROTOCOL_TEXT = `【工作方式：先理解意图，再行动】
收到用户消息后，在调用任何工具或给出最终回复之前，先在回复开头用简短中文输出两部分（各 2-5 行，不要长篇）：
1. 【意图分析】用户真正想达成的目标、关键约束、隐含需求，以及当前酒馆上下文（角色 / 模型 / 聊天 / 已装扩展）中需要注意的点；任务简单时可一句话概括。
2. 【执行计划】按顺序列出打算调用的工具与步骤（工具名 + 目的）及预期结果；若无需工具，则说明直接回答的理由。
随后再执行工具调用或输出最终答案。要求：
- 思考块只用于内部规划与向用户展示思路，不要在其中书写工具调用 JSON 或 <tool_call> 标签；工具调用必须放在思考之后，按既有文本工具协议输出。
- 涉及写操作（修改酒馆设置 / 角色卡 / 世界书 / 正则 / 预设 / CSS / 文本资产等）前，先确认目标资产与定位参数；高危写操作会经审批卡，不要试图绕过审批。
- 若用户意图不清或存在多种合理做法，先用一句话说明你的默认选择并继续（优先可逆、低风险动作），不要反复追问；只有不可逆或高风险操作才需要先确认。
- 最终回复应基于工具返回结果，简洁落地，不要重复思考块全文。`;

/**
 * 构造意图协议提示段。
 * @param {{enabled?:boolean}} [opts] enabled=false 时返回空串（可由设置开关关闭）。
 * @returns {string}
 */
export function buildIntentProtocolSection({ enabled = true } = {}) {
    if (enabled === false) return '';
    return INTENT_PROTOCOL_TEXT;
}

export default { INTENT_PROTOCOL_NAME, INTENT_PROTOCOL_TEXT, buildIntentProtocolSection };
