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

    /** 注册适配器：{ name, complete({messages, tools, signal, maxTokens}) => {content, toolCalls} }。 */
    registerAdapter(name, adapter) {
        if (!name || !adapter || typeof adapter.complete !== 'function') {
            throw new Error('llm.registerAdapter: 需要 name 与 complete 方法');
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
}
