// src/tools/spill-read.js
// spill_read：低危只读工具，按 locator 读回此前溢出到本地 IndexedDB 的工具结果全文。
// 浏览器无 Node fs/read/grep，这是 st-dsh 相对上游 spill seam 的必要补充（差距文档 A3）。
// 安全边界：只读本地同源溢出存储，不访问网络、不写酒馆；locator 必须是系统返回的 idb:// / mem:// 句柄。

import { defineTool } from '../dsh/tools.js';
import { parseLocator } from '../dsh/spill.js';

export const SPILL_READ_NAME = 'spill_read';

export const SPILL_READ_ERROR_CODES = {
    UNAVAILABLE: 'SPILL_UNAVAILABLE',
    INVALID_LOCATOR: 'SPILL_INVALID_LOCATOR',
    READ_FAILED: 'SPILL_READ_FAILED',
};

export function registerSpillReadTool(ctx) {
    const disposers = [];

    disposers.push(ctx.tools.register(defineTool({
        name: SPILL_READ_NAME,
        description: [
            '读取此前因过长而溢出保存到本地存储（IndexedDB）的工具结果全文。',
            '当某个工具结果末尾出现「已溢出保存到本地存储：idb://...」提示时，把该 locator 原样传入本工具即可读回完整内容。',
            '本工具只读本地溢出存储，不访问网络、不写入酒馆；locator 必须是系统返回的 idb:// 或 mem:// 句柄。',
            '可用 max_chars 限制单次返回长度（默认取插件设置，上限 20000 字符），超长会截断并在末尾提示。',
        ].join(''),
        risk: 'low',
        timeoutMs: 15000,
        parameters: {
            type: 'object',
            properties: {
                locator: { type: 'string', description: '溢出结果的不透明定位符（idb:// 或 mem:// 开头）。' },
                max_chars: { type: 'integer', description: '本次最多返回的字符数（可选，默认取设置，上限 20000）。' },
            },
            required: ['locator'],
        },
        async execute(args = {}) {
            const svc = ctx.getService?.('spillStore');
            if (!svc) {
                return { ok: false, code: SPILL_READ_ERROR_CODES.UNAVAILABLE, error: 'ctx.spillStore 服务未挂载' };
            }

            const locator = String(args.locator || '').trim();
            if (!parseLocator(locator) || locator.length > 500) {
                return {
                    ok: false,
                    code: SPILL_READ_ERROR_CODES.INVALID_LOCATOR,
                    error: 'locator 非法：应为 spill 工具返回的 idb:// 或 mem:// 句柄',
                };
            }

            const hardMax = Number(svc.config?.readMaxChars) || 20000;
            let maxChars = hardMax;
            const requested = Number(args.max_chars);
            if (Number.isInteger(requested) && requested > 0) {
                maxChars = Math.min(requested, hardMax);
            }

            try {
                const rec = await svc.readText(locator, { maxChars });
                return {
                    ok: true,
                    locator: rec.locator,
                    bytes: rec.bytes,
                    truncated: !!rec.truncated,
                    content: rec.content,
                };
            } catch (err) {
                return {
                    ok: false,
                    code: err?.code || SPILL_READ_ERROR_CODES.READ_FAILED,
                    error: String(err?.message || err),
                };
            }
        },
    })));

    return () => {
        for (const dispose of disposers) {
            try { dispose?.(); } catch { /* 注销容错 */ }
        }
    };
}
