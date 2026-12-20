// src/dsh/compact.js
// 会话上下文压缩（语义参考 deepseek-harness packages/compaction，MIT 精简移植）。
//
// 追加式日志：不物理删除旧事件，而是 append 一条 compaction/summary
// （data.throughSeq 标记被覆盖的 seq 边界）；Session.deriveMessages() 投影时
// 跳过 throughSeq 及之前的 surface 事件，并把摘要作为 system 消息注入模型上下文。
// 完整事件日志仍保留在 session.events 中，可导出/审计/在 UI 展开查看。
//
// v0.45.0 增强（P0-5）：
//   - compaction/start + compaction/end 持久锁：互斥（手动优先），崩溃遗留 start 可检测/恢复；
//   - 摘要前先做长工具结果头尾裁剪（tool/result-pruned）与旧窗口图片转占位（image/offload）；
//   - 自动压缩 source='auto'（阈值由 CompactionService 判定），手动 /compact source='manual'。
//
// 真实 st 后端走 ctx.llm.complete 生成摘要；未配置模型或 LLM 调用失败时回退启发式抽取兜底，
// 保证 /compact 始终有可用结果，不阻断用户操作。

import { SESSION_EVENTS } from './events.js';
import { pruneSessionToolResults } from './tool-result-pruner.js';
import { offloadSessionImages } from './image-offload.js';

export const DEFAULT_KEEP_RECENT = 6;
export const SUMMARY_MAX_TOKENS = 1024;
export const DEFAULT_TOOL_RESULT_MAX_CHARS = 12000;

/** 把待压缩事件序列化为纯文本 transcript（供 LLM 摘要）。 */
export function serializeEventsForSummary(events = []) {
    const lines = [];
    for (const e of events) {
        const d = e.data || {};
        switch (e.type) {
            case SESSION_EVENTS.USER_MESSAGE:
                lines.push(`用户：${String(d.content ?? '').slice(0, 1200)}`);
                break;
            case SESSION_EVENTS.ASSISTANT_MESSAGE:
                if (d.content) lines.push(`助手：${String(d.content).slice(0, 1200)}`);
                for (const c of Array.isArray(d.toolCalls) ? d.toolCalls : []) {
                    lines.push(`助手调用工具 ${c.name}：${JSON.stringify(c.arguments || {}).slice(0, 400)}`);
                }
                break;
            case SESSION_EVENTS.TOOL_RESULT:
                lines.push(`工具结果 ${d.name || ''}${d.isError ? '（错误）' : ''}：${String(d.content ?? '').slice(0, 800)}`);
                break;
            case SESSION_EVENTS.SYSTEM_MESSAGE:
                if (d.content) lines.push(`系统：${String(d.content).slice(0, 600)}`);
                break;
            default:
                break;
        }
    }
    return lines.join('\n');
}

/** 启发式摘要：抽取最近用户诉求、助手要点与已执行工具（无 LLM 或模型调用失败时兜底）。 */
export function heuristicSummary(events = []) {
    const users = [];
    const assistants = [];
    const tools = [];
    for (const e of events) {
        const d = e.data || {};
        if (e.type === SESSION_EVENTS.USER_MESSAGE && String(d.content ?? '').trim()) {
            users.push(String(d.content).replace(/\s+/g, ' ').trim().slice(0, 200));
        } else if (e.type === SESSION_EVENTS.ASSISTANT_MESSAGE && String(d.content ?? '').trim()) {
            assistants.push(String(d.content).replace(/\s+/g, ' ').trim().slice(0, 200));
        } else if (e.type === SESSION_EVENTS.TOOL_RESULT) {
            tools.push(`${d.name || 'tool'}${d.isError ? '(err)' : ''}`);
        }
    }
    const out = [];
    if (users.length) out.push(`用户诉求：${users.slice(-6).join('；')}`);
    if (assistants.length) out.push(`已给出的回复要点：${assistants.slice(-4).join('；')}`);
    if (tools.length) out.push(`已执行工具：${[...new Set(tools)].slice(-10).join('、')}`);
    if (!out.length) out.push('（无可摘要的历史消息）');
    return out.join('\n');
}

/**
 * 构造摘要请求消息。指令同时放在 system 与 user 内联前缀：
 * st 规划器会过滤 messages 中的 system 角色（统一注入工具系统提示），
 * 因此 user 内联前缀保证指令不丢失；其他适配器可正常读取 system。
 */
export function buildCompactMessages(events) {
    const transcript = serializeEventsForSummary(events);
    const instruction = '你是对话上下文压缩器。请把以下多轮对话压缩为中文结构化摘要，保留：1) 用户的核心目标与约束；2) 已做出的关键决策与结论；3) 已调用的工具及结果要点；4) 未完成事项/待办。用简洁条目输出，不要复述全部原文，不要编造未发生的事实。';
    return [
        { role: 'system', content: instruction },
        { role: 'user', content: `${instruction}\n\n待压缩对话：\n${transcript}` },
    ];
}

/**
 * 对一个 Session 执行压缩：锁互斥 → 选窗口 → 裁剪/图片占位 → 生成摘要 → append 事件 → 释放锁。
 * 不经过 agent-loop、不追加 TURN 事件，避免污染对话流。
 * @param {import('./session.js').Session} session
 * @param {object} [options]
 * @param {object} [options.llm] ctx.llm 服务（可选）
 * @param {string} [options.provider='st']
 * @param {number} [options.keepRecent=6]
 * @param {number} [options.maxTokens=1024]
 * @param {AbortSignal} [options.signal]
 * @param {'manual'|'auto'} [options.source='manual'] 手动 / 自动
 * @param {string} [options.trigger] 触发原因（manual / pressure / context-overflow）
 * @param {number|null} [options.turn] 自动压缩所属 step（手动为 null）
 * @param {boolean} [options.pruneToolResults=true] 摘要前裁剪超长工具结果
 * @param {number} [options.toolResultMaxChars=12000] 工具结果裁剪阈值（码点）
 * @param {boolean} [options.imageOffload=true] 旧窗口图片转占位
 * @returns {Promise<{ok:boolean, reason?:string, throughSeq?:number, compressedCount?:number, summary?:string, usedLlm?:boolean, seq?:number, startSeq?:number, summarySeq?:number, pruned?:object, offloadedImages?:number}>}
 */
export async function compactSession(session, options = {}) {
    if (!session || typeof session.planCompaction !== 'function') {
        return { ok: false, reason: 'no-session' };
    }

    // 1) 锁互斥：已有未闭合压缩（手动/自动）时拒绝，保证手动优先、不并发。
    const openLocks = typeof session.getOpenCompactionLocks === 'function' ? session.getOpenCompactionLocks() : [];
    if (openLocks.length > 0) {
        return { ok: false, reason: 'busy', lockStartSeq: openLocks[0]?.seq || null };
    }

    const keepRecent = Number(options.keepRecent) > 0 ? Number(options.keepRecent) : DEFAULT_KEEP_RECENT;
    const plan = session.planCompaction({ keepRecent });
    if (!plan || !plan.oldEvents.length) {
        return { ok: false, reason: 'nothing-to-compact' };
    }

    const source = options.source === 'auto' ? 'auto' : 'manual';
    const turn = options.turn === null || options.turn === undefined ? null : Number(options.turn);
    const trigger = options.trigger || (source === 'auto' ? 'pressure' : 'manual');
    const startedAt = Date.now();

    // 2) 先登记持久锁（start）；进程中途崩溃后可由 recoverStaleCompactionLocks 检测并闭合。
    const startEvent = session.append(SESSION_EVENTS.COMPACTION_START, {
        turn, source, trigger, keepRecent, startedAt,
    });
    const startSeq = startEvent.seq;

    let summary = '';
    let usedLlm = false;
    let pruneResult = { pruned: [], charsRemoved: 0 };
    let offloadedImages = 0;

    try {
        // 3a) 摘要前先裁剪超长工具结果（对齐上游 prune → 重测 → 摘要）。
        if (options.pruneToolResults !== false) {
            try {
                pruneResult = pruneSessionToolResults(session, {
                    thresholdChars: Number(options.toolResultMaxChars) || DEFAULT_TOOL_RESULT_MAX_CHARS,
                    coveredSeq: plan.coveredSeq || 0,
                });
            } catch {
                pruneResult = { pruned: [], charsRemoved: 0 };
            }
        }

        // 3b) 旧窗口内图片转占位（仅摘要范围，保留最近窗口的图片）。
        if (options.imageOffload !== false) {
            try {
                const offloadResult = offloadSessionImages(session, { seqs: plan.oldEvents.map(e => e.seq) });
                offloadedImages = offloadResult.offloadedCount;
            } catch {
                offloadedImages = 0;
            }
        }

        // 4) 生成摘要（LLM 优先，失败回退启发式）。
        const llm = options.llm;
        const provider = options.provider || 'st';
        const useLlm = !!llm && typeof llm.complete === 'function';
        if (useLlm) {
            try {
                const resp = await llm.complete({
                    provider,
                    messages: buildCompactMessages(plan.oldEvents),
                    maxTokens: Number(options.maxTokens) || SUMMARY_MAX_TOKENS,
                    signal: options.signal,
                });
                const text = String(resp?.content || '').trim();
                if (text) {
                    summary = text;
                    usedLlm = true;
                }
            } catch (err) {
                if (options.signal?.aborted) throw err;
                // LLM 失败不阻断：回退启发式
                summary = '';
            }
        }
        if (!summary) summary = heuristicSummary(plan.oldEvents);

        // 5) 写摘要事件（追加式遮蔽边界）。
        const summaryEvent = session.appendCompaction({
            throughSeq: plan.throughSeq,
            summary,
            compressedCount: plan.compressedCount,
            model: usedLlm ? provider : 'heuristic',
            keepRecent,
        });

        // 6) 释放锁（成功）。
        session.append(SESSION_EVENTS.COMPACTION_END, {
            turn,
            ok: true,
            source,
            trigger,
            summarySeq: summaryEvent.seq,
            throughSeq: plan.throughSeq,
            compressedCount: plan.compressedCount,
            prunedCharsRemoved: pruneResult.charsRemoved,
            prunedCount: pruneResult.pruned.length,
            offloadedImages,
            finishedAt: Date.now(),
        });

        return {
            ok: true,
            startSeq,
            summarySeq: summaryEvent.seq,
            throughSeq: plan.throughSeq,
            compressedCount: plan.compressedCount,
            summary,
            usedLlm,
            seq: summaryEvent.seq,
            pruned: pruneResult,
            offloadedImages,
        };
    } catch (err) {
        // 取消：闭合锁后原样抛出（对齐上游取消保留 abort 原因）。
        if (options.signal?.aborted || err?.name === 'AbortError') {
            try {
                session.append(SESSION_EVENTS.COMPACTION_END, { turn, ok: false, source, error: 'aborted', aborted: true });
            } catch { /* ignore */ }
            throw err;
        }
        // 其他失败：闭合锁（失败也释放，避免虚假持锁），返回失败结果而不抛。
        try {
            session.append(SESSION_EVENTS.COMPACTION_END, {
                turn, ok: false, source, trigger,
                error: String(err?.message || err),
                finishedAt: Date.now(),
            });
        } catch { /* ignore */ }
        return { ok: false, reason: 'summary-failed', error: String(err?.message || err), startSeq };
    }
}

/** 崩溃遗留锁恢复（委托 Session 方法；供 UI/服务在重建会话后调用）。 */
export function recoverStaleCompactionLocks(session) {
    if (!session || typeof session.recoverStaleCompactionLocks !== 'function') return 0;
    return session.recoverStaleCompactionLocks();
}
