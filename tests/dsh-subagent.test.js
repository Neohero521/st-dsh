// tests/dsh-subagent.test.js — P1-1 in-process 子代理委派
// 覆盖：深度/选项/元数据/命名/任务归一纯函数、SubagentService spawn 成功隔离、
// 深度上限/禁用/并发/超时、spawnMany 并行、subagent 工具注册与执行、
// 委派权限固定（approval 短路）、子代理工具白名单、ephemeral 不持久化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { SessionStore, Session } from '../src/dsh/session.js';
import { ToolsService, defineTool } from '../src/dsh/tools.js';
import { SystemPromptService } from '../src/dsh/system-prompt.js';
import { LlmService } from '../src/dsh/llm.js';
import { AgentRegistry } from '../src/dsh/agents.js';
import { AgentLoopService } from '../src/dsh/agent-loop.js';
import { ApprovalService } from '../src/dsh/approval.js';
import { PersistenceService } from '../src/dsh/persistence.js';
import { SubagentService, SUBAGENT_ERROR_CODES, delegationDepthOf, resolveChildDepth, resolveChildAgentOptions, buildChildSessionMeta, normalizeSubagentName, normalizeSubagentTask, projectChildResult } from '../src/dsh/subagent.js';
import { registerSubagentTool, SUBAGENT_TOOL_NAME } from '../src/tools/subagent.js';

function abortError() {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    err.code = 'ABORTED';
    return err;
}

/** 脚本化 fake LLM：默认一步返回 final；可延迟 / 永不响应（响应 abort）/ 记录请求。 */
function createFakeLlm({ delay = 0, never = false, reply = (task) => `子代理最终结果：${task.slice(0, 40)}`, onRequest = null } = {}) {
    const requests = [];
    let active = 0;
    let maxActive = 0;
    return {
        name: 'st',
        requests,
        get maxActive() { return maxActive; },
        async complete(request = {}) {
            requests.push(request);
            onRequest?.(request);
            active += 1;
            maxActive = Math.max(maxActive, active);
            try {
                if (never) {
                    await new Promise((resolve, reject) => {
                        if (request.signal?.aborted) return reject(abortError());
                        request.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
                    });
                }
                if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                const lastUser = [...(request.messages || [])].reverse().find((m) => m.role === 'user');
                const taskText = String(lastUser?.content || '');
                return { content: typeof reply === 'function' ? reply(taskText, request) : reply };
            } finally {
                active -= 1;
            }
        },
    };
}

function setup({ approval = true, permissionMode = 'standard', subagentConfig = {}, fakeLlm = null, registerExtraTools = true } = {}) {
    const ctx = createContext();
    const sessions = new SessionStore(ctx);
    const tools = new ToolsService(ctx);
    const systemPrompt = new SystemPromptService(ctx);
    const llm = new LlmService(ctx);
    const agents = new AgentRegistry(ctx);
    const loop = new AgentLoopService(ctx, { maxSteps: 8 });
    const approvalSvc = approval ? new ApprovalService(ctx, { permissionMode, autoApproveLow: true, defaultDenyHigh: true }) : null;
    const subagents = new SubagentService(ctx, subagentConfig);
    registerSubagentTool(ctx);
    if (registerExtraTools) {
        tools.register(defineTool({ name: 'echo', risk: 'low', execute: async () => ({ ok: true, result: 'echo' }) }));
        tools.register(defineTool({ name: 'fake_high', risk: 'high', execute: async () => ({ ok: true, result: 'high-ok' }) }));
        tools.register(defineTool({ name: 'fake_low', risk: 'low', execute: async () => ({ ok: true, result: 'low-ok' }) }));
    }
    const fake = fakeLlm || createFakeLlm();
    llm.registerAdapter('st', fake);
    const parentSession = sessions.create('sess_parent');
    return { ctx, sessions, tools, systemPrompt, llm, agents, loop, approval: approvalSvc, subagents, fake, parentSession };
}

async function makeParent(env, agentOptions = {}) {
    return env.agents.create({ sessionId: 'sess_parent', agentOptions: { provider: 'st', ...agentOptions } });
}

/* ------------------------------- 纯函数 ------------------------------- */

test('delegationDepthOf：根 agent 为 0，非法值按 0', () => {
    assert.equal(delegationDepthOf(undefined), 0);
    assert.equal(delegationDepthOf({ agentOptions: {} }), 0);
    assert.equal(delegationDepthOf({ agentOptions: { subagentDepth: 2 } }), 2);
    assert.equal(delegationDepthOf({ agentOptions: { subagentDepth: -1 } }), 0);
    assert.equal(delegationDepthOf({ agentOptions: { subagentDepth: 'x' } }), 0);
});

test('resolveChildDepth：默认上限 1 允许一层，超限 / maxDepth=0 拒绝', () => {
    assert.equal(resolveChildDepth(0, 1), 1);
    assert.equal(resolveChildDepth(1, 2), 2);
    assert.throws(() => resolveChildDepth(1, 1), (e) => e.code === 'DEPTH_EXCEEDED');
    assert.throws(() => resolveChildDepth(0, 0), (e) => e.code === 'DEPTH_EXCEEDED');
    assert.throws(() => resolveChildDepth(2, 2), (e) => e.code === 'DEPTH_EXCEEDED');
});

test('resolveChildAgentOptions：继承父路由并盖深度/委派标记，overrides 覆盖', () => {
    const parent = { agentOptions: { provider: 'st', model: 'parent-model', maxTokens: 1024, maxSteps: 6 } };
    const child = resolveChildAgentOptions(parent, { model: 'child-model', tools: ['echo'] }, 1);
    assert.equal(child.provider, 'st');
    assert.equal(child.model, 'child-model');
    assert.equal(child.maxTokens, 1024);
    assert.equal(child.maxSteps, 6);
    assert.equal(child.subagentDepth, 1);
    assert.equal(child.delegated, true);
    assert.deepEqual(child.toolAllowlist, ['echo']);
    // 无 override 时继承 model
    const child2 = resolveChildAgentOptions(parent, {}, 2);
    assert.equal(child2.model, 'parent-model');
    assert.equal(child2.subagentDepth, 2);
});

test('buildChildSessionMeta：血缘 + ephemeral + 深度', () => {
    const parent = { id: 'agent_p', session: { id: 'sess_parent' } };
    const meta = buildChildSessionMeta(parent, 1, { label: '分析', name: 'agent-1' });
    assert.equal(meta.origin, 'subagent');
    assert.equal(meta.ephemeral, true);
    assert.equal(meta.parentSessionId, 'sess_parent');
    assert.equal(meta.parentAgentId, 'agent_p');
    assert.equal(meta.delegationDepth, 1);
    assert.equal(meta.childName, 'agent-1');
});

test('normalizeSubagentName：缺省/清洗/字母开头/长度', () => {
    assert.equal(normalizeSubagentName('', 1), 'agent-1');
    assert.equal(normalizeSubagentName('My Task!', 2), 'my-task');
    assert.equal(normalizeSubagentName('123abc', 3), 'agent-123abc');
    assert.equal(normalizeSubagentName('a'.repeat(50), 1).length, 32);
});

test('normalizeSubagentTask：空任务拒绝，prompt 别名兼容，description 缺省取首段', () => {
    assert.equal(normalizeSubagentTask({}).ok, false);
    assert.equal(normalizeSubagentTask({ task: '   ' }).code, 'SUBAGENT_INVALID_TASK');
    const r = normalizeSubagentTask({ prompt: '做调研' });
    assert.equal(r.ok, true);
    assert.equal(r.task, '做调研');
    assert.equal(r.description, '做调研');
    const r2 = normalizeSubagentTask({ task: 'x'.repeat(30000) });
    assert.equal(r2.ok, false);
});

test('projectChildResult：投影为纯数据并统计 steps', () => {
    const out = projectChildResult({ ok: true, final: 'done', steps: [{}, {}], aborted: false }, { childId: 'c1', childName: 'a', sessionId: 's1' });
    assert.deepEqual(out, { ok: true, childId: 'c1', childName: 'a', sessionId: 's1', final: 'done', steps: 2, aborted: false });
    const fail = projectChildResult({ ok: false, error: 'boom' }, { childId: 'c2' });
    assert.equal(fail.ok, false);
    assert.equal(fail.error, 'boom');
    assert.equal(fail.sessionId, null);
});

/* ------------------------------- 服务 spawn ------------------------------- */

test('spawn 成功：独立子会话隔离、返回 final、子 agent 清理、父会话无事件', async () => {
    const env = setup();
    const parent = await makeParent(env);
    const r = await env.subagents.spawn({ parent, task: '分析这个问题', signal: new AbortController().signal });
    assert.equal(r.ok, true, r.error);
    assert.match(r.final, /子代理最终结果/);
    assert.ok(r.childId);
    assert.ok(r.sessionId);
    assert.ok(r.steps >= 1);
    // 子会话独立且带血缘/临时标记
    const childSession = env.sessions.get(r.sessionId);
    assert.ok(childSession);
    assert.equal(childSession.meta.origin, 'subagent');
    assert.equal(childSession.meta.ephemeral, true);
    assert.equal(childSession.meta.parentSessionId, 'sess_parent');
    assert.equal(childSession.meta.delegationDepth, 1);
    // 子会话含 user task + assistant final
    assert.ok(childSession.events.some((e) => e.type === 'user/message'));
    assert.ok(childSession.events.some((e) => e.type === 'assistant/message'));
    // 父会话不被子代理事件污染
    assert.equal(env.parentSession.events.length, 0);
    // 子 agent 已从注册表清理，仅剩父 agent；active 槽位清空
    assert.equal(env.agents.list().length, 1);
    assert.equal(env.agents.list()[0].id, parent.id);
    assert.equal(env.subagents.active.size, 0);
});

test('spawn 深度超限：maxDepth=1 时子代理不能再派生，且不创建会话', async () => {
    const env = setup({ subagentConfig: { maxDepth: 1 } });
    const parent = await makeParent(env, { subagentDepth: 1 });
    const before = env.sessions.list().length;
    const r = await env.subagents.spawn({ parent, task: '孙任务' });
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_ERROR_CODES.DEPTH_EXCEEDED);
    assert.equal(env.sessions.list().length, before);
});

test('spawn maxDepth=0 禁止一切委派', async () => {
    const env = setup({ subagentConfig: { maxDepth: 0 } });
    const parent = await makeParent(env);
    const r = await env.subagents.spawn({ parent, task: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_ERROR_CODES.DEPTH_EXCEEDED);
});

test('spawn 功能关闭返回 DISABLED', async () => {
    const env = setup({ subagentConfig: { enabled: false } });
    const parent = await makeParent(env);
    const r = await env.subagents.spawn({ parent, task: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_ERROR_CODES.DISABLED);
});

test('spawn 缺少 parent 返回 NO_PARENT', async () => {
    const env = setup();
    const r = await env.subagents.spawn({ task: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_ERROR_CODES.NO_PARENT);
});

test('spawn 并发上限：maxConcurrent=1 时第二个立即拒绝', async () => {
    const env = setup({ subagentConfig: { maxConcurrent: 1 }, fakeLlm: createFakeLlm({ delay: 60 }) });
    const parent = await makeParent(env);
    const p1 = env.subagents.spawn({ parent, task: 't1' });
    // 等待 p1 同步预留槽位并进入执行
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await env.subagents.spawn({ parent, task: 't2' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, SUBAGENT_ERROR_CODES.CONCURRENCY_LIMIT);
    const r1 = await p1;
    assert.equal(r1.ok, true, r1.error);
});

test('spawnMany 并行：tasks 数组 Promise.all 汇总，顺序对应', async () => {
    const env = setup({ subagentConfig: { maxConcurrent: 4 }, fakeLlm: createFakeLlm({ delay: 20 }) });
    const parent = await makeParent(env);
    const r = await env.subagents.spawnMany({
        parent,
        tasks: [{ task: '任务A' }, { task: '任务B' }],
    });
    assert.equal(r.ok, true);
    assert.equal(r.parallel, true);
    assert.equal(r.count, 2);
    assert.equal(r.results.length, 2);
    assert.match(r.results[0].final, /任务A/);
    assert.match(r.results[1].final, /任务B/);
    assert.ok(env.fake.maxActive >= 2, `期望并行峰值≥2，实际 ${env.fake.maxActive}`);
});

test('spawn 超时：timeoutMs 后 abort 并返回 TIMEOUT，不挂起', async () => {
    const env = setup({ subagentConfig: { timeoutMs: 50 }, fakeLlm: createFakeLlm({ never: true }) });
    const parent = await makeParent(env);
    const t0 = Date.now();
    const r = await env.subagents.spawn({ parent, task: 'hang', timeoutMs: 50 });
    const elapsed = Date.now() - t0;
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_ERROR_CODES.TIMEOUT);
    assert.ok(elapsed < 2000, `超时应快速返回，实际 ${elapsed}ms`);
    assert.equal(env.subagents.active.size, 0);
});

/* ------------------------------- 工具层 ------------------------------- */

test('subagent 工具注册：high 风险、schema 存在、task/tasks 非必填（execute 互斥校验）', () => {
    const env = setup();
    const tool = env.tools.get(SUBAGENT_TOOL_NAME);
    assert.ok(tool);
    assert.equal(tool.risk, 'high');
    assert.ok(tool.parameters.properties.task);
    assert.ok(tool.parameters.properties.tasks);
    assert.deepEqual(tool.parameters.required, []);
});

test('tools.execute 单任务：经工具管线返回子代理 final', async () => {
    const env = setup({ approval: false });
    const parent = await makeParent(env);
    const results = await env.tools.execute(
        [{ name: SUBAGENT_TOOL_NAME, arguments: { task: '工具委派任务', description: '委派' } }],
        { agent: parent, session: env.parentSession, signal: new AbortController().signal },
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.match(results[0].result.final, /工具委派任务/);
    assert.ok(results[0].result.childId);
});

test('tools.execute 无 agent 返回 NO_PARENT（业务层 result.code）', async () => {
    const env = setup({ approval: false });
    const results = await env.tools.execute(
        [{ name: SUBAGENT_TOOL_NAME, arguments: { task: 'x' } }],
        { agent: null, session: env.parentSession },
    );
    // 管线层执行成功（未抛错），业务级失败码放在 result 内（本仓工具管线约定）。
    assert.equal(results[0].ok, true);
    assert.equal(results[0].result.ok, false);
    assert.equal(results[0].result.code, SUBAGENT_ERROR_CODES.NO_PARENT);
});

test('tools.execute tasks 批量（snake_case 归一）返回 parallel 汇总', async () => {
    const env = setup({ approval: false, fakeLlm: createFakeLlm({ delay: 5 }) });
    const parent = await makeParent(env);
    const results = await env.tools.execute(
        [{ name: SUBAGENT_TOOL_NAME, arguments: { tasks: [{ task: 'A' }, { task: 'B' }] } }],
        { agent: parent, session: env.parentSession },
    );
    assert.equal(results[0].ok, true);
    assert.equal(results[0].result.parallel, true);
    assert.equal(results[0].result.count, 2);
});

/* ------------------------------- 委派权限 / 白名单 ------------------------------- */

test('委派权限固定：standard 下子 agent 的 high 工具被自动拒绝（不弹卡），low 放行', async () => {
    const env = setup({ permissionMode: 'standard' });
    const delegatedAgent = { id: 'child_delegated', agentOptions: { delegated: true, subagentDepth: 1 } };
    const childSession = new Session('sess_child', { ctx: env.ctx });
    const highResults = await env.tools.execute(
        [{ name: 'fake_high', arguments: {} }],
        { agent: delegatedAgent, session: childSession },
    );
    assert.equal(highResults[0].ok, false);
    assert.equal(highResults[0].code, 'TOOL_DENIED');
    assert.match(highResults[0].error, /委派/);
    const lowResults = await env.tools.execute(
        [{ name: 'fake_low', arguments: {} }],
        { agent: delegatedAgent, session: childSession },
    );
    assert.equal(lowResults[0].ok, true);
});

test('委派权限：full 模式下子 agent high 工具正常放行（策略本身 allow）', async () => {
    const env = setup({ permissionMode: 'full' });
    const delegatedAgent = { id: 'child_full', agentOptions: { delegated: true, subagentDepth: 1 } };
    const childSession = new Session('sess_child_full', { ctx: env.ctx });
    const results = await env.tools.execute(
        [{ name: 'fake_high', arguments: {} }],
        { agent: delegatedAgent, session: childSession },
    );
    assert.equal(results[0].ok, true, results[0].error);
});

test('子代理工具白名单：toolAllowlist 仅保留指定工具进入模型请求', async () => {
    const env = setup();
    const parent = await makeParent(env);
    await env.subagents.spawn({ parent, task: '只用 echo', tools: ['echo'] });
    assert.ok(env.fake.requests.length >= 1);
    const toolNames = env.fake.requests[0].tools.map((t) => t.name);
    assert.deepEqual(toolNames, ['echo']);
});

/* ------------------------------- 持久化 ------------------------------- */

test('ephemeral 子会话不写入持久化（saveSession 短路）', () => {
    const env = setup();
    const persistence = new PersistenceService(env.ctx, { enabled: false });
    const ephemeral = new Session('sess_ep', { ctx: env.ctx, meta: { ephemeral: true, origin: 'subagent' } });
    assert.equal(persistence.saveSession(ephemeral), false);
    const normal = new Session('sess_normal', { ctx: env.ctx });
    // enabled:false 实例仍具备 saveSession 方法；普通会话走后端（Node 内存后端）返回 true
    assert.equal(persistence.saveSession(normal), true);
});
