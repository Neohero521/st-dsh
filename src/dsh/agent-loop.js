// src/dsh/agent-loop.js
// AgentLoop turn/step 状态机（对应 packages/core/agent-loop，MIT 的精简浏览器移植）。
//
// 每个 turn 的流程（对齐 docs/architecture.md）：
//   turn/start → 追加 user/message
//     循环 step：
//       step/start → 冻结工具集 → 装配 systemPrompt → agent/pre-step(waterfall)
//       → agent/request(waterfall) → ctx.llm.complete
//       → 追加 assistant/message
//       → 有 toolCalls：tool/call → ctx.tools.execute → tool/result → step/end → 下一步
//       → 无 toolCalls：step/end → 退出
//     agent/turn-stopping(serial) → turn/end
// 取消 / 异常都会补记 turn/end，保证会话日志闭合。

import { SESSION_EVENTS, AGENT_EVENTS, STREAM_PHASE } from './events.js';
import { safeStringify } from './safe-json.js';

const DEFAULT_MAX_STEPS = 8;

export class AgentLoopService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.maxSteps = Number(config.maxSteps) || DEFAULT_MAX_STEPS;
        this.maxParallelToolCalls = Number(config.maxParallelToolCalls) || 10;
        ctx.service('agentLoop', this);
    }

    /**
     * 驱动一个 Agent 跑完整 turn。
     * @param {import('./agents.js').AgentHandle} agent
     * @param {string} input 用户输入
     * @param {{appendUser?:boolean}} [options] appendUser=false 时不追加 user 事件
     *   （用于重新生成：历史中已保留触发用的 user 消息，避免重复 append）。
     * @returns {Promise<{ok:boolean, final:string, steps:Array, session:object, error?:string}>}
     */
    async runAgent(agent, input, options = {}) {
        const { session, ctx } = agent;
        const signal = agent.signal;
        const toolsSvc = ctx.getService('tools');
        const promptSvc = ctx.getService('systemPrompt');
        const llm = ctx.getService('llm');
        const maxSteps = Number(agent.agentOptions?.maxSteps) || this.maxSteps;

        const steps = [];
        let final = '';

        session.append(SESSION_EVENTS.TURN_START, { agentId: agent.id });
        if (options.appendUser !== false) {
            session.append(SESSION_EVENTS.USER_MESSAGE, { content: String(input ?? '') });
        }

        try {
            for (let step = 1; step <= maxSteps; step += 1) {
                if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' });

                session.append(SESSION_EVENTS.STEP_START, { step });

                // P0-5 自动压缩：在组装本步 messages 前按 token 压力触发；
                // 手动压缩进行中自动让位，未达阈值/忙/失败均不阻断 turn。
                try {
                    await ctx.getService('compaction')?.maybeAutoCompact?.(session, {
                        turn: step,
                        trigger: 'pressure',
                        signal,
                    });
                } catch { /* 自动压缩异常不阻断主循环 */ }

                // P0-6 计划模式：组装本步系统提示前，按当前会话 plan/mode 状态幂等注册/移除
                // plan:policy 段（order 50）。turn 进行中切换也在下一个 step 生效。
                try { ctx.planMode?.applyPolicy?.(session); } catch { /* 计划策略注入失败不阻断主循环 */ }

                // 冻结本步工具集（对应 ToolStep = ctx.tools.getAll(agent)）
                // 子代理可经 agentOptions.toolAllowlist 限定工具白名单（委派最小权限）；主 agent 无此选项时全量。
                const allTools = toolsSvc ? toolsSvc.getAll() : [];
                const allowlist = Array.isArray(agent.agentOptions?.toolAllowlist) ? agent.agentOptions.toolAllowlist : null;
                const tools = allowlist && allowlist.length
                    ? allTools.filter(tool => allowlist.includes(tool.name))
                    : allTools;
                const toolSchemas = tools.map(tool => (tool.projectSchema ? tool.projectSchema() : tool));
                const systemPrompt = promptSvc ? promptSvc.assemble(tools) : '';
                const messages = [
                    { role: 'system', content: systemPrompt },
                    ...session.deriveMessages(),
                ];

                // agent/pre-step 环绕：可改写 messages/tools 或短路
                const pre = await ctx.waterfall(
                    AGENT_EVENTS.AGENT_PRE_STEP,
                    { agent, step, messages, tools: toolSchemas },
                    async payload => payload,
                );
                const finalMessages = pre.messages || messages;
                const finalTools = pre.tools || toolSchemas;

                // agent/request 环绕：可调整请求参数
                const request = {
                    agent,
                    step,
                    provider: agent.agentOptions?.provider || 'st',
                    model: agent.agentOptions?.model,
                    messages: finalMessages,
                    tools: finalTools,
                    signal,
                    maxTokens: Number(agent.agentOptions?.maxTokens) || 4096,
                };
                const prepared = await ctx.waterfall(AGENT_EVENTS.AGENT_REQUEST, request, async payload => payload);

                // 流式调用：start/chunk/end 为瞬态帧（UI 打字机），最终完整 response 仍落 assistant/message。
                const attemptId = `${agent.id}:step${step}:${Date.now().toString(36)}`;
                ctx.emit(AGENT_EVENTS.AGENT_STREAM, { agent, step, attemptId, phase: STREAM_PHASE.START });
                let streamText = '';
                const response = await llm.stream(prepared, {
                    onChunk: ({ delta, text }) => {
                        streamText = text;
                        ctx.emit(AGENT_EVENTS.AGENT_STREAM, { agent, step, attemptId, phase: STREAM_PHASE.CHUNK, delta, text });
                    },
                });
                ctx.emit(AGENT_EVENTS.AGENT_STREAM, {
                    agent, step, attemptId, phase: STREAM_PHASE.END,
                    text: streamText || String(response.content || ''), response,
                });
                const toolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
                const content = String(response.content || '');

                // 先统一规范化 callId：ASSISTANT_MESSAGE / TOOL_CALL / tools.execute /
                // TOOL_RESULT 必须共用同一个 ID，否则 UI 会把同一次调用渲染成两张卡、首张残留执行中。
                const normalizedCalls = toolCalls.map(call => ({
                    callId: call.callId || `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
                    name: call.name,
                    arguments: call.arguments || {},
                }));

                session.append(SESSION_EVENTS.ASSISTANT_MESSAGE, {
                    content,
                    toolCalls: normalizedCalls,
                });

                if (normalizedCalls.length > 0) {
                    for (const call of normalizedCalls) {
                        session.append(SESSION_EVENTS.TOOL_CALL, { callId: call.callId, name: call.name, arguments: call.arguments });
                    }

                    const results = toolsSvc
                        ? await toolsSvc.execute(normalizedCalls, { agent, session, signal, maxParallelToolCalls: this.maxParallelToolCalls })
                        : normalizedCalls.map(call => ({ callId: call.callId, name: call.name, ok: false, code: 'TOOL_REGISTRY_UNAVAILABLE', error: 'tools 服务未挂载' }));

                    // 交互工具可在结果中要求结束当前轮（如 exit_plan_mode 放弃评审）；
                    // 工具结果仍正常落盘，随后跳出 step 循环走 TURN_END completed。
                    let stopAfterTools = false;
                    for (const result of results) {
                        const content = result.ok
                            ? (typeof result.result === 'string' ? result.result : safeStringify(result.result ?? null))
                            : (result.error || '');
                        session.append(SESSION_EVENTS.TOOL_RESULT, {
                            callId: result.callId,
                            name: result.name,
                            content,
                            isError: !result.ok,
                            code: result.code || null,
                        });
                        if (result.ok && result.result && result.result.stopTurn) stopAfterTools = true;
                    }

                    session.append(SESSION_EVENTS.STEP_END, { step, toolCalls: normalizedCalls.length });
                    steps.push({ step, toolCalls: normalizedCalls.length, results });
                    if (stopAfterTools) break;
                    continue;
                }

                final = content;
                session.append(SESSION_EVENTS.STEP_END, { step });
                steps.push({ step, toolCalls: 0 });
                break;
            }

            await ctx.serial(AGENT_EVENTS.AGENT_TURN_STOPPING, { agent, final });
            session.append(SESSION_EVENTS.TURN_END, { agentId: agent.id, outcome: 'completed' });
            return { ok: true, final, steps, session };
        } catch (err) {
            const aborted = signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED';
            const errorMessage = aborted ? '已中止' : String(err?.message || err);
            ctx.emit(AGENT_EVENTS.AGENT_REQUEST_ERROR, { agent, error: err });
            session.append(SESSION_EVENTS.TURN_END, { agentId: agent.id, outcome: aborted ? 'aborted' : 'error', error: errorMessage });
            return { ok: false, error: errorMessage, aborted, steps, session };
        } finally {
            // turn 结束（正常完成 / 中止 / 异常）时清理仍挂起的交互 Promise，避免泄漏到超时。
            try { ctx.questions?.cancelAll?.('turn-ended'); } catch { /* ignore */ }
            // v0.58.0：动作卡与澄清提问同属交互 seam，turn 中止/异常时必须一并结算，
            // 否则挂起的 action_card Promise 要等到 defaultTimeoutMs（5min）才超时。
            try { ctx.actionCards?.cancelAll?.('turn-ended'); } catch { /* ignore */ }
        }
    }
}
