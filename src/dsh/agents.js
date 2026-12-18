// src/dsh/agents.js
// Agent 注册表（对应 packages/core/agent，MIT 的精简移植）：ctx.agents.create()
// 返回带 dispose/abort/run 的 AgentHandle；agent/created 实时事件在创建时广播。

import { AGENT_EVENTS } from './events.js';
import { createSessionId } from './session.js';

let agentCounter = 0;

export class AgentHandle {
    constructor({ id, session, ctx, agentOptions = {} }) {
        this.id = id;
        this.session = session;
        this.ctx = ctx;
        this.agentOptions = agentOptions;
        this.abortController = new AbortController();
        this.running = false;
        this.createdAt = Date.now();
    }

    get signal() {
        return this.abortController.signal;
    }

    abort() {
        this.abortController.abort();
    }

    /** 运行一个 turn；实际状态机由 ctx.agentLoop 提供。 */
    async run(input, options) {
        const loop = this.ctx.getService('agentLoop');
        if (!loop) throw new Error('agentLoop 服务未挂载');
        this.running = true;
        try {
            return await loop.runAgent(this, input, options);
        } finally {
            this.running = false;
        }
    }

    dispose() {
        this.abort();
        this.ctx.getService('agents')?.agents.delete(this.id);
    }
}

export class AgentRegistry {
    constructor(ctx) {
        this.ctx = ctx;
        this.agents = new Map();
        ctx.service('agents', this);
    }

    /**
     * 创建 Agent。
     * @param {object} opts
     * @param {string} [opts.sessionId] 复用已有会话；缺省自动创建
     * @param {object} [opts.agentOptions] { provider, model, maxTokens, id }
     * @param {(ctx:Context, agent:AgentHandle)=>void|Promise<void>} [opts.setup]
     */
    async create({ sessionId, agentOptions = {}, setup } = {}) {
        const sessions = this.ctx.getService('sessions');
        const sid = sessionId || createSessionId();
        const session = sessions?.get(sid) || sessions?.create(sid);
        if (!session) throw new Error('sessions 服务未挂载，无法创建 Agent');

        agentCounter += 1;
        const id = agentOptions.id || `agent_${Date.now().toString(36)}_${agentCounter.toString(36)}`;
        const agent = new AgentHandle({ id, session, ctx: this.ctx, agentOptions });
        this.agents.set(id, agent);
        this.ctx.emit(AGENT_EVENTS.AGENT_CREATED, agent);

        if (typeof setup === 'function') {
            await setup(this.ctx, agent);
        }
        return agent;
    }

    get(id) {
        return this.agents.get(id) || null;
    }

    list() {
        return [...this.agents.values()];
    }

    dispose(id) {
        const agent = this.agents.get(id);
        if (agent) {
            agent.dispose();
            return true;
        }
        return false;
    }
}
