// src/dsh/image-offload.js
// 图片压缩转占位（精简对齐 deepseek-harness packages/compaction/compaction-image-offload，MIT）。
//
// 追加式日志：不物理改写原 user/assistant 消息，而是追加 image/offload 持久决策
// （targets=[{seq,imageIndexes}]）；Session.deriveMessages() 投影时对被标记 seq 的
// 结构化 content 做图片→占位文本替换，后续模型请求不再携带 base64/图片块。

import { SESSION_EVENTS } from './events.js';

export const IMAGE_PLACEHOLDER = '[图片已省略以节省上下文]';

function isImageBlock(block) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
    return block.type === 'image_url' || block.type === 'image'
        || (block.image_url && typeof block.image_url === 'object');
}

/**
 * 深度优先把结构化 content 中的图片块替换为占位文本块。
 * @param {*} content 字符串 / block 数组 / 单个 block
 * @param {{placeholder?:string}} [options]
 * @returns {{content:*, offloaded:number, indexes:number[]}}
 */
export function offloadImagesInContent(content, options = {}) {
    const placeholder = options.placeholder || IMAGE_PLACEHOLDER;
    let offloaded = 0;
    const indexes = [];

    const walk = (node) => {
        if (Array.isArray(node)) {
            return node.map(walk);
        }
        if (node && typeof node === 'object') {
            if (isImageBlock(node)) {
                indexes.push(offloaded); // 深度优先、0-based 序号
                offloaded += 1;
                return { type: 'text', text: placeholder };
            }
            if (Array.isArray(node.content)) {
                return { ...node, content: walk(node.content) };
            }
        }
        return node;
    };

    return { content: walk(content), offloaded, indexes };
}

/** 把 offload 后的 block 数组/对象拼成纯文本（保证 deriveMessages 始终输出 string content）。 */
export function blocksToPlainText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((b) => {
            if (typeof b === 'string') return b;
            if (b && typeof b === 'object') {
                if (b.type === 'text' && typeof b.text === 'string') return b.text;
                if (Array.isArray(b.content)) return blocksToPlainText(b.content);
            }
            return '';
        }).filter(Boolean).join('\n');
    }
    if (content && typeof content === 'object') {
        if (content.type === 'text' && typeof content.text === 'string') return content.text;
        if (Array.isArray(content.content)) return blocksToPlainText(content.content);
    }
    return String(content ?? '');
}

/** 收集会话内所有已 offload 的消息 seq（供 deriveMessages 投影）。 */
export function getOffloadedSeqSet(session) {
    const set = new Set();
    if (!session || !Array.isArray(session.events)) return set;
    for (const e of session.events) {
        if (e.type !== SESSION_EVENTS.IMAGE_OFFLOAD) continue;
        const targets = Array.isArray(e.data?.targets) ? e.data.targets : [];
        for (const t of targets) {
            if (t && Number.isInteger(t.seq)) set.add(t.seq);
        }
    }
    return set;
}

/**
 * 扫描指定（或全部）user/assistant 消息中的图片并追加 image/offload 事件。
 * @param {import('./session.js').Session} session
 * @param {{seqs?:Set<number>|number[], placeholder?:string}} [options]
 *   seqs 限定只处理这些事件 seq（压缩时传旧窗口 oldEvents 的 seq 集合）。
 * @returns {{targets:Array<{seq:number,imageIndexes:number[]}>, offloadedCount:number}}
 */
export function offloadSessionImages(session, options = {}) {
    if (!session || typeof session.append !== 'function') {
        return { targets: [], offloadedCount: 0 };
    }
    const seqFilter = options.seqs ? new Set(options.seqs) : null;
    const already = getOffloadedSeqSet(session);
    const targets = [];
    let offloadedCount = 0;

    for (const e of session.events) {
        if (e.type !== SESSION_EVENTS.USER_MESSAGE && e.type !== SESSION_EVENTS.ASSISTANT_MESSAGE) continue;
        if (seqFilter && !seqFilter.has(e.seq)) continue;
        if (already.has(e.seq)) continue;
        const content = e.data?.content;
        if (!Array.isArray(content)) continue;
        const r = offloadImagesInContent(content, { placeholder: options.placeholder });
        if (r.offloaded > 0) {
            targets.push({ seq: e.seq, imageIndexes: r.indexes });
            offloadedCount += r.offloaded;
        }
    }

    if (targets.length > 0) {
        session.append(SESSION_EVENTS.IMAGE_OFFLOAD, {
            targets,
            placeholder: options.placeholder || IMAGE_PLACEHOLDER,
        });
    }
    return { targets, offloadedCount };
}
