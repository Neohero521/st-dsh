// src/dsh/st-chat-sync.js
// 楼层自动同步（v0.58.0 B2）的纯决策层：判断「本轮助手回复是否应自动写入当前 ST 聊天楼层」。
// 不依赖 DOM / 宿主，可在 Node 单测中直接覆盖各种跳过原因。
//
// 设计原则：
//   - 默认关闭（stAutoSyncToChat !== true 即不动作），开启即视为用户显式授权自动写当前 ST 聊天；
//   - 只写助手最终回复（result.final），不写 user 消息、不新建聊天；
//   - 本轮模型已成功调用 st_send_message 时跳过（防重复楼层，stAutoSyncSkipManual 默认 true）；
//   - 写入前可剥离「意图分析 / 执行计划」思考折叠区，只同步最终正文（stAutoSyncStripIntent 默认 true）；
//   - 无宿主 / 无打开的聊天 / 最终文本为空均安全跳过，不报错打断 turn。

import { extractIntentCard } from './intent-card.js';

/** 自动同步相关设置默认值（与 src/settings.js DEFAULT_SETTINGS 保持一致，供纯函数/测试兜底）。 */
export const ST_SYNC_DEFAULTS = {
    stAutoSyncToChat: false,
    stAutoSyncSkipManual: true,
    stAutoSyncStripIntent: true,
};

/**
 * 检测本轮 agent 执行是否已成功调用 st_send_message（用于防重复）。
 * agent-loop 返回的 result.steps[].results[] 每项含 {name, ok}。
 * @param {object|null} result agent.run 返回值
 * @returns {boolean}
 */
export function didManualSend(result) {
    const steps = Array.isArray(result?.steps) ? result.steps : [];
    for (const step of steps) {
        const results = Array.isArray(step?.results) ? step.results : [];
        for (const r of results) {
            if (r && r.name === 'st_send_message' && r.ok === true) return true;
        }
    }
    return false;
}

/**
 * 从助手最终文本中取出应写入 ST 楼层的正文。
 * @param {string} rawFinal result.final 原始文本
 * @param {{stripIntent?:boolean}} [options]
 * @returns {string} 去空白后的正文（可能为空字符串）
 */
export function resolveSyncText(rawFinal, { stripIntent = true } = {}) {
    const raw = String(rawFinal ?? '').trim();
    if (!raw) return '';
    if (!stripIntent) return raw;
    const card = extractIntentCard(raw);
    // found 时 rest 是思考块之前前缀 + 之后最终答案；协议规定思考在工具调用之前，
    // 纯最终回答通常 rest 即正文。若剥离后为空（整段都是思考/计划），回退原文避免丢内容。
    if (card.found && card.rest && card.rest.trim()) return card.rest.trim();
    return raw;
}

/**
 * 计算本轮自动同步计划。
 * @param {object} input
 * @param {object} input.settings 扩展设置（stAutoSync*）
 * @param {object|null} input.result agent.run 返回值（取 final/steps）
 * @param {boolean} input.hasHost 是否存在 ST 宿主
 * @param {boolean} input.hasChat 当前是否打开了 ST 聊天（host.chat 为数组）
 * @returns {{should:boolean, reason:string, text?:string}}
 *   reason: disabled | no-host | no-chat | manual-sent | empty | ok
 */
export function planStChatSync({ settings = {}, result = null, hasHost = false, hasChat = false } = {}) {
    if (settings.stAutoSyncToChat !== true) return { should: false, reason: 'disabled' };
    if (!hasHost) return { should: false, reason: 'no-host' };
    if (!hasChat) return { should: false, reason: 'no-chat' };
    if (settings.stAutoSyncSkipManual !== false && didManualSend(result)) {
        return { should: false, reason: 'manual-sent' };
    }
    const stripIntent = settings.stAutoSyncStripIntent !== false;
    const text = resolveSyncText(result?.final, { stripIntent });
    if (!text) return { should: false, reason: 'empty' };
    return { should: true, reason: 'ok', text };
}

export default { ST_SYNC_DEFAULTS, didManualSend, resolveSyncText, planStChatSync };
