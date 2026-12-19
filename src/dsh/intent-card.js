// src/dsh/intent-card.js
// v0.39.2 意图先行思考卡解析（纯函数，无 DOM 依赖）。
//
// 模型按 intent-protocol 在回复开头输出【意图分析】【执行计划】，随后才是工具调用或最终答案。
// 本模块把「思考区」从 assistant 文本中切出，供 UI 折叠为「意图与执行计划」卡；
// 剩余正文（rest）交回正常 Markdown 渲染。流式未闭合时也能安全解析（partial=true）。

export const INTENT_ANALYSIS_LABEL = '意图分析';
export const INTENT_PLAN_LABEL = '执行计划';

// 工具调用开标签起点（与 src/tool-protocol.js 支持的协议对齐），用于界定思考区在工具调用前结束。
const TOOL_START_RE = /<\s*(?:tool_call|call_call|call|function_calls|tool_calls|invoke)\b|<\s*\|\s*DSML\s*\|/i;

// 标题标记：允许【】或 []，核心是中文标签；前后的 markdown 装饰（**、#、序号）由行首回退处理。
function labelRe(label) {
    return new RegExp(`[【\\[]\\s*${label}\\s*[】\\]]`);
}
const INTENT_LABEL_RE = labelRe(INTENT_ANALYSIS_LABEL);
const PLAN_LABEL_RE = labelRe(INTENT_PLAN_LABEL);

function normalize(text) {
    return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// 回退到标记所在行的行首（跳过前导序号 / markdown 符号 / 空白），返回思考块起始下标。
function lineStartIndex(text, index) {
    const nl = text.lastIndexOf('\n', index - 1);
    return nl === -1 ? 0 : nl + 1;
}

function findLabel(text, re, fromIndex = 0) {
    const slice = text.slice(fromIndex);
    const m = re.exec(slice);
    if (!m) return null;
    const abs = fromIndex + m.index;
    return { index: abs, end: abs + m[0].length };
}

// 去掉标记后紧跟的冒号 / 空白 / 行首装饰符号。
function cleanSection(s) {
    return String(s ?? '').replace(/^[\s:：\-—*#]+/, '').trim();
}

/**
 * 从 assistant 原始文本中提取意图思考块。
 * @param {string} rawText
 * @returns {{
 *   found:boolean, intent:string, plan:string, rest:string, cardText:string,
 *   partial:boolean, hasToolCall:boolean
 * }}
 */
export function extractIntentCard(rawText) {
    const text = normalize(rawText);
    const empty = { found: false, intent: '', plan: '', rest: text, cardText: '', partial: false, hasToolCall: false };
    if (!text.trim()) return empty;

    const intent = findLabel(text, INTENT_LABEL_RE, 0);
    if (!intent) return empty;

    // 异常顺序：工具调用出现在意图标记之前，说明不是协议规定的前置思考，不提取（避免误切工具协议文本）。
    if (TOOL_START_RE.test(text.slice(0, intent.index))) return empty;

    const plan = findLabel(text, PLAN_LABEL_RE, intent.end);

    // 思考区结束边界：优先第一个工具调用开标签（协议要求思考在工具调用之前）。
    const toolMatch = TOOL_START_RE.exec(text.slice(intent.end));
    const toolStart = toolMatch ? intent.end + toolMatch.index : -1;
    const hasToolCall = toolStart !== -1;

    let blockEnd;
    if (hasToolCall) {
        blockEnd = toolStart;
    } else if (plan) {
        // 无工具调用（纯最终回答）：计划通常是列表，结束于「计划正文之后」的首个空行（其后为最终答案）。
        // 先跳过标题与列表之间的前导空行，避免把标题后的空行误判为计划结束。
        const afterPlan = text.slice(plan.end);
        const firstNonWs = afterPlan.search(/\S/);
        if (firstNonWs === -1) {
            blockEnd = text.length;
        } else {
            const bodyStart = plan.end + firstNonWs;
            const blankRel = text.slice(bodyStart).search(/\n\s*\n/);
            blockEnd = blankRel === -1 ? text.length : bodyStart + blankRel;
        }
    } else {
        // 只有意图分析、计划尚未出现（流式未闭合）：思考区到当前末尾。
        blockEnd = text.length;
    }

    const blockStart = lineStartIndex(text, intent.index);
    // intent 段结束于「执行计划」标题行行首，避免把下一标题的序号 / markdown 前导装饰（如 **2.）吞入。
    const intentEnd = plan ? lineStartIndex(text, plan.index) : blockEnd;
    const intentContent = cleanSection(text.slice(intent.end, intentEnd));
    const planContent = plan ? cleanSection(text.slice(plan.end, blockEnd)) : '';

    if (!intentContent && !planContent) {
        return { ...empty, rest: text };
    }

    // rest = 思考块之前的前缀（通常为空）+ 思考块之后的后缀（工具标签或最终答案）。
    const before = text.slice(0, blockStart);
    const after = text.slice(blockEnd);
    const rest = (before + '\n' + after).replace(/\n{3,}/g, '\n\n').trim();

    return {
        found: true,
        intent: intentContent,
        plan: planContent,
        rest,
        cardText: text.slice(blockStart, blockEnd).trim(),
        partial: !plan && !hasToolCall,
        hasToolCall,
    };
}

/** 卡片折叠头摘要：优先意图首行，其次计划首行；截断到 48 字。 */
export function intentCardSummary(card) {
    const src = (card?.intent || card?.plan || '')
        .split('\n')
        .map((l) => l.replace(/^[\s\-*\d.、)+]+/, '').trim())
        .find(Boolean) || '';
    return src.length > 48 ? `${src.slice(0, 48)}…` : src;
}

export default { extractIntentCard, intentCardSummary, INTENT_ANALYSIS_LABEL, INTENT_PLAN_LABEL };
