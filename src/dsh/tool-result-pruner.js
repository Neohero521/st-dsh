// src/dsh/tool-result-pruner.js
// 长工具结果确定性头尾裁剪（精简对齐 deepseek-harness packages/compaction/compaction-tool-result-pruner，MIT）。
//
// 与上游「surface 替换」不同：本仓是追加式事件日志，不物理改写原 TOOL_RESULT，
// 而是追加一条 tool/result-pruned 记录（含裁剪后文本与计量）；Session.deriveMessages()
// 投影时按 callId 取最新一条裁剪内容，原事件仍完整保留在日志中可审计/回放。
// 切片按 Unicode 码点（Array.from），不会劈开代理对（emoji/生僻字）。

import { SESSION_EVENTS } from './events.js';

/** 替换被裁掉的中间段的固定标记（中文，便于模型与用户识别）。 */
export const PRUNE_MARKER = '\n\n[…工具结果中间内容已裁剪，完整输出保留在会话事件日志中…]\n\n';

/** 编码 Agent 工具输出的低摩擦默认预算（码点）。 */
export const DEFAULT_PRUNE_CONFIG = Object.freeze({
    thresholdChars: 12000,
    headChars: 4000,
    tailChars: 1500,
});

/** Unicode 码点长度（不按 UTF-16 单元计数）。 */
export function codePointLength(text) {
    return Array.from(String(text ?? '')).length;
}

function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nonNegInt(value, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** 解析并钳制裁剪预算，保证 head + marker + tail 不超过阈值且裁剪后严格变短。 */
export function resolvePruneConfig(config = {}) {
    const thresholdChars = positiveInt(config.thresholdChars, DEFAULT_PRUNE_CONFIG.thresholdChars);
    let headChars = nonNegInt(config.headChars, DEFAULT_PRUNE_CONFIG.headChars);
    let tailChars = nonNegInt(config.tailChars, DEFAULT_PRUNE_CONFIG.tailChars);
    const markerLen = codePointLength(PRUNE_MARKER);
    const budget = Math.max(0, thresholdChars - markerLen);
    if (headChars + tailChars > budget) {
        headChars = Math.floor(budget / 2);
        tailChars = budget - headChars;
    }
    return { thresholdChars, headChars, tailChars, marker: PRUNE_MARKER };
}

/**
 * 裁剪单段文本：未超阈值原样返回；超阈值保留头/尾，中间插入标记。
 * @param {string} text
 * @param {object} [config] { thresholdChars, headChars, tailChars }
 * @returns {{text:string, pruned:boolean, charsBefore:number, charsAfter:number, removedChars:number, headChars:number, tailChars:number}}
 */
export function pruneToolResultText(text, config = {}) {
    const original = String(text ?? '');
    const cfg = resolvePruneConfig(config);
    const charsBefore = codePointLength(original);
    if (charsBefore <= cfg.thresholdChars) {
        return {
            text: original, pruned: false, charsBefore, charsAfter: charsBefore,
            removedChars: 0, headChars: cfg.headChars, tailChars: cfg.tailChars,
        };
    }
    const points = Array.from(original);
    const head = points.slice(0, cfg.headChars).join('');
    const tail = points.slice(points.length - cfg.tailChars).join('');
    const prunedText = `${head}${cfg.marker}${tail}`;
    const charsAfter = codePointLength(prunedText);
    return {
        text: prunedText,
        pruned: true,
        charsBefore,
        charsAfter,
        removedChars: Math.max(0, charsBefore - charsAfter),
        headChars: cfg.headChars,
        tailChars: cfg.tailChars,
    };
}

/**
 * 读取会话内每个 callId 最新一条裁剪记录（供 deriveMessages 投影）。
 * @returns {Map<string,{content:string,seq:number,replacementSeq:number}>}
 */
export function getPrunedContentMap(session) {
    const map = new Map();
    if (!session || !Array.isArray(session.events)) return map;
    for (const e of session.events) {
        if (e.type !== SESSION_EVENTS.TOOL_RESULT_PRUNED) continue;
        const callId = e.data?.callId;
        if (!callId) continue;
        map.set(callId, {
            content: String(e.data.prunedContent ?? ''),
            seq: e.seq,
            replacementSeq: Number(e.data.replacementSeq) || e.seq,
        });
    }
    return map;
}

/**
 * 扫描会话当前 surface 上超长的工具结果并追加裁剪记录（幂等：同一 callId 不重复裁剪）。
 * @param {import('./session.js').Session} session
 * @param {object} [config] { thresholdChars, headChars, tailChars, coveredSeq }
 *   coveredSeq：已被上次摘要覆盖的 seq 边界，这些旧结果不再裁剪。
 * @returns {{pruned:Array, charsRemoved:number, scanned:number}}
 */
export function pruneSessionToolResults(session, config = {}) {
    if (!session || typeof session.append !== 'function') {
        return { pruned: [], charsRemoved: 0, scanned: 0 };
    }
    const cfg = resolvePruneConfig(config);
    const coveredSeq = Number(config.coveredSeq) || 0;
    const existing = getPrunedContentMap(session);
    const pruned = [];
    let charsRemoved = 0;
    let scanned = 0;

    for (const e of session.events) {
        if (e.type !== SESSION_EVENTS.TOOL_RESULT) continue;
        if (e.seq <= coveredSeq) continue;
        const callId = e.data?.callId;
        if (!callId || existing.has(callId)) continue;
        const raw = e.data?.content;
        if (typeof raw !== 'string') continue;
        scanned += 1;
        const r = pruneToolResultText(raw, cfg);
        if (!r.pruned) continue;

        const ev = session.append(SESSION_EVENTS.TOOL_RESULT_PRUNED, {
            callId,
            name: e.data?.name || '',
            originalSeq: e.seq,
            replacementSeq: 0,
            charsBefore: r.charsBefore,
            charsAfter: r.charsAfter,
            removedChars: r.removedChars,
            prunedContent: r.text,
        });
        // append 后回填 replacementSeq（data 与 event.data 同一引用）。
        ev.data.replacementSeq = ev.seq;
        existing.set(callId, { content: r.text, seq: ev.seq, replacementSeq: ev.seq });
        pruned.push({
            originalSeq: e.seq,
            replacementSeq: ev.seq,
            callId,
            name: e.data?.name || '',
            charsBefore: r.charsBefore,
            charsAfter: r.charsAfter,
            removedChars: r.removedChars,
        });
        charsRemoved += r.removedChars;
    }
    return { pruned, charsRemoved, scanned };
}
