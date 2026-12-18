// src/dsh/llm.js
// LLM 接缝（对应 packages/llm/llm 的精简移植）：ctx.llm 管理命名适配器，
// AgentLoop 通过 ctx.llm.complete({ provider, messages, tools, signal, maxTokens }) 调用。
// 酒馆内默认适配器 'st' 由 src/planner.js 基于 generateRaw 实现；测试用 'demo'。

export class LlmService {
    constructor(ctx) {
        this.ctx = ctx;
        this.adapters = new Map();
        ctx.service('llm', this);
    }

    /**
     * 注册适配器：{ name, complete?, completeStream? }。
     * complete 与 completeStream 至少实现一个；agent-loop 优先走 stream，
     * 仅有 complete 的适配器由 stream 回退分片，仅有 completeStream 的纯流式适配器也可注册。
     */
    registerAdapter(name, adapter) {
        if (!name || !adapter || (typeof adapter.complete !== 'function' && typeof adapter.completeStream !== 'function')) {
            throw new Error('llm.registerAdapter: 需要 name 与 complete/completeStream 方法');
        }
        this.adapters.set(name, adapter);
        return () => this.adapters.delete(name);
    }

    getAdapter(name) {
        return this.adapters.get(name) || null;
    }

    hasAdapter(name) {
        return this.adapters.has(name);
    }

    async complete(request = {}) {
        const provider = request.provider || 'st';
        const adapter = this.adapters.get(provider);
        if (!adapter) {
            const err = new Error(`NO_ADAPTER: 未注册的模型适配器「${provider}」`);
            err.code = 'NO_ADAPTER';
            throw err;
        }
        return await adapter.complete(request);
    }

    /**
     * 流式调用（对应官方 llm stream seam 的精简浏览器移植）。
     * 优先使用适配器可选的 completeStream（async generator，yield { delta }）；
     * 未实现时回退到 complete 并把完整 content 按块切片回调，保证所有适配器都能走流式路径。
     *
     * @param {object} request 同 complete，额外支持 streamDelay（demo 分片间隔，ms）
     * @param {{onChunk?:(chunk:{delta:string,text:string})=>void}} [handlers]
     * @returns {Promise<{content:string, toolCalls?:Array, raw?:*>}>>} 最终完整响应（同 complete）
     */
    async stream(request = {}, handlers = {}) {
        const provider = request.provider || 'st';
        const adapter = this.adapters.get(provider);
        if (!adapter) {
            const err = new Error(`NO_ADAPTER: 未注册的模型适配器「${provider}」`);
            err.code = 'NO_ADAPTER';
            throw err;
        }
        const onChunk = typeof handlers.onChunk === 'function' ? handlers.onChunk : () => {};
        const signal = request.signal;
        const throwIfAborted = () => {
            if (signal?.aborted) {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                err.code = 'ABORTED';
                throw err;
            }
        };

        // 1) 适配器原生 async generator
        if (typeof adapter.completeStream === 'function') {
            const gen = adapter.completeStream(request);
            let finalResponse = null;
            let accumulated = '';
            try {
                while (true) {
                    throwIfAborted();
                    const next = await gen.next();
                    if (next.done) { finalResponse = next.value; break; }
                    const chunk = next.value || {};
                    const delta = typeof chunk.delta === 'string'
                        ? chunk.delta
                        : (typeof chunk.text === 'string' ? chunk.text : '');
                    if (delta) {
                        accumulated += delta;
                        onChunk({ delta, text: accumulated });
                    }
                }
            } catch (err) {
                // 中止时尽量关闭 generator，避免底层挂起
                if (signal?.aborted) { try { await gen.return?.(); } catch { /* ignore */ } }
                throw err;
            }
            if (!finalResponse) finalResponse = { content: accumulated };
            return finalResponse;
        }

        // 2) 回退：一次性 complete，再按块切片（微任务让出，UI 可逐片渲染）
        const response = await adapter.complete(request);
        const content = String(response.content || '');
        if (content) {
            const chunkSize = 24;
            let accumulated = '';
            for (let i = 0; i < content.length; i += chunkSize) {
                throwIfAborted();
                const delta = content.slice(i, i + chunkSize);
                accumulated += delta;
                onChunk({ delta, text: accumulated });
                await Promise.resolve();
            }
        }
        return response;
    }
}
