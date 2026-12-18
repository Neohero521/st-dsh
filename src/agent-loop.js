// src/agent-loop.js
// DSH 风格 AgentLoop 最小骨架：plan -> tool call -> observe -> 再 plan，直到 final 或步数上限。
// 真实接入时把 generate 替换为酒馆的流式生成（见 README 路线图）；
// 本文件不依赖 SillyTavern 全局，便于 node --test 直接验证循环逻辑。

/**
 * @typedef {Object} ToolCall
 * @property {string} name
 * @property {Record<string, any>} [arguments]
 */

export class AgentLoop {
    /**
     * @param {Object} opts
     * @param {import('./registry.js').PluginRegistry} opts.registry
     * @param {(messages: Array<object>, tools: Array<object>, signal?: AbortSignal) => Promise<{toolCalls?: ToolCall[], content?: string}>} [opts.generate]
     *        规划函数：返回 { toolCalls, content }；缺省走内置 demo 规划器（无 LLM 也能自检）。
     * @param {number} [opts.maxSteps=8]
     * @param {(event: object) => void} [opts.onEvent]
     * @param {AbortSignal} [opts.signal]
     */
    constructor({ registry, generate, maxSteps = 8, onEvent, signal } = {}) {
        if (!registry) throw new Error('[st-dsh] AgentLoop 需要 registry');
        this.registry = registry;
        this.generate = typeof generate === 'function' ? generate : null;
        this.maxSteps = Math.max(1, Number(maxSteps) || 8);
        this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
        this.signal = signal || null;
        this.aborted = false;
    }

    abort() {
        this.aborted = true;
    }

    emit(type, data = {}) {
        this.onEvent({ type, ...data, at: Date.now() });
    }

    /**
     * 运行一轮 Agent 循环。
     * @param {string} input 用户输入
     * @returns {Promise<{ok: boolean, final?: string, error?: string, aborted?: boolean, steps: Array, messages: Array}>}
     */
    async run(input) {
        const messages = [{ role: 'user', content: String(input ?? '') }];
        const toolNames = [...this.registry.tools.keys()];
        const steps = [];
        this.emit('start', { input, tools: toolNames });

        for (let step = 1; step <= this.maxSteps; step++) {
            if (this.aborted || this.signal?.aborted) {
                this.emit('abort', { step });
                return { ok: false, aborted: true, steps, messages };
            }
            this.emit('step', { step });

            // 1) 规划：优先外部 generate（真实 LLM），否则 demo 规划器
            const plan = this.generate
                ? await this.generate(messages, this.registry.listTools(), this.signal)
                : demoPlan(messages, this.registry);

            // 2) 工具调用
            const calls = Array.isArray(plan?.toolCalls) ? plan.toolCalls : [];
            if (calls.length > 0) {
                for (const call of calls) {
                    const name = String(call?.name || '');
                    const args = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
                    const tool = this.registry.getTool(name);
                    this.emit('tool-call', { step, name, args });

                    if (!tool) {
                        const error = `未知工具：${name}`;
                        this.emit('tool-error', { step, name, error });
                        messages.push({ role: 'tool', name, content: JSON.stringify({ error }) });
                        steps.push({ step, tool: name, ok: false, error });
                        continue;
                    }

                    let result;
                    let toolOk = true;
                    try {
                        result = await tool.execute(args, { messages, step, signal: this.signal });
                    } catch (err) {
                        toolOk = false;
                        result = { error: String(err?.message || err) };
                    }
                    const content = typeof result === 'string' ? result : JSON.stringify(result);
                    this.emit('tool-result', { step, name, result });
                    messages.push({ role: 'tool', name, content });
                    steps.push({ step, tool: name, ok: toolOk, result });
                }
                continue; // 带着观察结果进入下一轮规划
            }

            // 3) 最终回复
            const final = String(plan?.content ?? '');
            messages.push({ role: 'assistant', content: final });
            this.emit('final', { step, content: final });
            return { ok: true, final, steps, messages };
        }

        const error = `超过最大步数 ${this.maxSteps}，循环终止`;
        this.emit('limit', { maxSteps: this.maxSteps });
        return { ok: false, error, steps, messages };
    }
}

/**
 * 内置 demo 规划器：第一轮调用 echo 工具，第二轮基于观察收尾。
 * 仅用于骨架自检，不代表真实 Agent 能力；接入酒馆生成后由 generate 接管。
 */
function demoPlan(messages, registry) {
    const lastTool = [...messages].reverse().find(m => m.role === 'tool');
    if (!lastTool && registry.getTool('echo')) {
        return { toolCalls: [{ name: 'echo', arguments: { text: 'st-dsh self-test' } }] };
    }
    const echoResult = lastTool ? safeParse(lastTool.content) : null;
    const echoText = echoResult?.echo ?? lastTool?.content ?? '（无工具结果）';
    return {
        content: `[st-dsh 自检] AgentLoop 与工具注册表工作正常。echo 返回：${echoText}。接入酒馆生成后，这里将由 LLM 规划真实工具调用。`,
    };
}

function safeParse(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}
