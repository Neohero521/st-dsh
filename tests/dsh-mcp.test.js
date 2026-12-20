// tests/dsh-mcp.test.js — P1-4 MCP 客户端（Streamable HTTP 工具桥接）
// 覆盖：id/命名/配置/文本投影/响应解析纯函数、mock fetch 下 connect/list/call/disconnect/重连、
// isError 业务失败、连接失败清理、add/remove/启停、全局禁用、模型只读安全边界、autoConnect 与 mountDsh 接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import {
    McpServerService, McpError, MCP_ERROR_CODES,
    isMcpServerId, normalizeMcpServerId, publicMcpToolName,
    normalizeMcpServerConfig, extractMcpText, parseJsonRpcResponse, projectMcpServerInfo,
} from '../src/dsh/mcp-client.js';
import { registerMcpTool, MCP_SERVER_LIST_NAME } from '../src/tools/mcp.js';
import { mountDsh } from '../src/dsh/index.js';

function setup({ config = {}, registerTool = true, fetchImpl = null } = {}) {
    const ctx = createContext();
    new ToolsService(ctx);
    const mcp = new McpServerService(ctx, { enabled: true, autoConnect: false, fetchImpl, ...config });
    if (registerTool) registerMcpTool(ctx);
    return { ctx, tools: ctx.tools, mcp };
}

function mockMcpFetch({ tools = [], serverInfo = { name: 'mock-mcp', version: '1.0' }, initializeError = null, initializeStatus = 200, listError = null, callResult = null, callIsError = false, callError = null } = {}) {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        let body = {};
        try { body = JSON.parse(init.body || '{}'); } catch { /* ignore */ }
        requests.push({ url, method: init.method, body, headers: init.headers || {} });
        const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...extra } });
        const method = body.method;
        if (method === 'initialize') {
            if (initializeError) return json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: initializeError } }, initializeStatus);
            return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', serverInfo, capabilities: { tools: {} } } }, 200, { 'mcp-session-id': 'sess-test' });
        }
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (method === 'tools/list') {
            if (listError) return json({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: listError } });
            return json({ jsonrpc: '2.0', id: body.id, result: { tools } });
        }
        if (method === 'tools/call') {
            if (callError) return json({ jsonrpc: '2.0', id: body.id, error: { code: -32002, message: callError } });
            if (callResult) return json({ jsonrpc: '2.0', id: body.id, result: callResult });
            return json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `echo:${body.params?.name}` }], isError: callIsError } });
        }
        return json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } });
    };
    return { fetchImpl, requests };
}

const sampleTools = [
    { name: 'search', description: 'search the web', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
    { name: 'calc', description: 'calculator', inputSchema: { type: 'object', properties: { expr: { type: 'string' } } } },
];

/* ------------------------------- 纯函数 ------------------------------- */

test('isMcpServerId / normalizeMcpServerId：合法、清洗与非法拒绝', () => {
    assert.equal(isMcpServerId('s1'), true);
    assert.equal(isMcpServerId('my-server'), true);
    assert.equal(isMcpServerId('MyServer'), false);
    assert.equal(isMcpServerId('a_b'), false);
    assert.equal(normalizeMcpServerId('My Server!'), 'my-server');
    assert.throws(() => normalizeMcpServerId('!!!'), (e) => e.code === MCP_ERROR_CODES.INVALID_ID);
});

test('publicMcpToolName：前缀、合法名原样、非法/超长规范化加 hash 且不碰撞', () => {
    assert.equal(publicMcpToolName('s1', 'search'), 'mcp__s1__search');
    // 含非法字符（. / 空格）发生有损替换，按上游语义追加确定性 hash 防碰撞
    const dotted = publicMcpToolName('s1', 'a.b c');
    assert.match(dotted, /^mcp__s1__a_b_c_[0-9a-f]{10}$/);
    assert.equal(publicMcpToolName('s1', 'a.b c'), dotted); // 确定性
    const longA = publicMcpToolName('s1', 'x'.repeat(200));
    const longB = publicMcpToolName('s1', 'y'.repeat(200));
    assert.ok(longA.length <= 64);
    assert.notEqual(longA, longB);
    assert.ok(longA.startsWith('mcp__s1__'));
});

test('normalizeMcpServerConfig：url 校验、risk 默认 high、headers、enabled 与 installedAt', () => {
    const cfg = normalizeMcpServerConfig({ id: 's1', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x', X: 1 } });
    assert.equal(cfg.risk, 'high');
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.transport, 'http');
    assert.deepEqual(cfg.headers, { Authorization: 'Bearer x', X: '1' });
    assert.throws(() => normalizeMcpServerConfig({ id: 's2', url: '' }), (e) => e.code === MCP_ERROR_CODES.INVALID_CONFIG);
    assert.throws(() => normalizeMcpServerConfig({ id: 's3', url: 'ftp://x' }), (e) => e.code === MCP_ERROR_CODES.INVALID_CONFIG);
    const existing = { installedAt: 1000 };
    const kept = normalizeMcpServerConfig({ id: 's1', url: 'https://x' }, { existing });
    assert.equal(kept.installedAt, 1000);
    const sse = normalizeMcpServerConfig({ id: 's4', url: 'https://x', transport: 'sse', risk: 'low' });
    assert.equal(sse.transport, 'sse');
    assert.equal(sse.risk, 'low');
});

test('extractMcpText：text 拼接、非文本块占位、非数组返回空', () => {
    assert.equal(extractMcpText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
    const mixed = extractMcpText([{ type: 'text', text: 'hi' }, { type: 'image', data: 'x' }, { type: 'audio' }, { type: 'resource', uri: 'u' }]);
    assert.match(mixed, /hi/);
    assert.match(mixed, /image result omitted/);
    assert.match(mixed, /audio result omitted/);
    assert.match(mixed, /resource: u/);
    assert.equal(extractMcpText(null), '');
});

test('parseJsonRpcResponse：纯 JSON 与 SSE data 行', () => {
    const json = parseJsonRpcResponse('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
    assert.equal(json.result.ok, true);
    const sse = parseJsonRpcResponse('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"v":2}}\n\n');
    assert.equal(sse.result.v, 2);
    assert.throws(() => parseJsonRpcResponse(''), (e) => e.code === MCP_ERROR_CODES.BAD_RESPONSE);
    assert.throws(() => parseJsonRpcResponse('not json'), (e) => e.code === MCP_ERROR_CODES.BAD_RESPONSE);
});

test('projectMcpServerInfo：headers 脱敏与状态合并', () => {
    const info = projectMcpServerInfo(
        { id: 's1', name: 'n', url: 'https://x', transport: 'http', enabled: true, risk: 'high', headers: { Authorization: 'secret', 'X-Trace': '1' } },
        { status: 'connected', toolNames: ['mcp__s1__search'], serverInfo: { name: 'm' }, connectedAt: 123 },
    );
    assert.equal(info.headers.Authorization, '***');
    assert.equal(info.headers['X-Trace'], '1');
    assert.equal(info.status, 'connected');
    assert.deepEqual(info.toolNames, ['mcp__s1__search']);
    assert.equal(info.serverInfo.name, 'm');
});

/* ------------------------------- 服务生命周期 ------------------------------- */

test('connect 成功：initialize + tools/list，工具以 mcp__ 前缀注册且默认 high', async () => {
    const { fetchImpl, requests } = mockMcpFetch({ tools: sampleTools });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    const connected = await mcp.connect('s1');
    assert.equal(connected.status, 'connected');
    assert.equal(connected.serverInfo.name, 'mock-mcp');
    assert.ok(tools.get('mcp__s1__search'));
    assert.ok(tools.get('mcp__s1__calc'));
    assert.equal(tools.get('mcp__s1__search').risk, 'high');
    assert.deepEqual(tools.get('mcp__s1__search').parameters.required, ['q']);
    // initialize 与 tools/list 均发出，且带 session id
    const methods = requests.map((r) => r.body.method);
    assert.ok(methods.includes('initialize'));
    assert.ok(methods.includes('tools/list'));
    const initReq = requests.find((r) => r.body.method === 'initialize');
    assert.equal(initReq.headers.Accept, 'application/json, text/event-stream');
    const listReq = requests.find((r) => r.body.method === 'tools/list');
    assert.equal(listReq.headers['Mcp-Session-Id'], 'sess-test');
});

test('工具 execute：tools/call 文本投影为 ok 结果', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await mcp.connect('s1');
    const tool = tools.get('mcp__s1__search');
    const res = await tool.execute({ q: 'hello' }, {});
    assert.equal(res.ok, true);
    assert.equal(res.text, 'echo:search');
    assert.equal(res.server, 's1');
    assert.equal(res.tool, 'search');
});

test('MCP isError：execute 返回业务失败 ok:false / MCP_TOOL_ERROR', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools, callIsError: true });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await mcp.connect('s1');
    const res = await tools.get('mcp__s1__search').execute({ q: 'x' }, {});
    assert.equal(res.ok, false);
    assert.equal(res.code, MCP_ERROR_CODES.TOOL_ERROR);
    assert.match(res.error, /echo:search/);
});

test('connect 失败（initialize 500）：status=error 且无工具残留', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools, initializeError: 'boom', initializeStatus: 500 });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await assert.rejects(() => mcp.connect('s1'), (e) => e.code === MCP_ERROR_CODES.HTTP_ERROR);
    assert.equal(mcp.get('s1').status, 'error');
    assert.equal(tools.get('mcp__s1__search'), null);
});

test('tools/list JSON-RPC 错误：连接失败并清理', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools, listError: 'bad list' });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await assert.rejects(() => mcp.connect('s1'), (e) => e.code === MCP_ERROR_CODES.RPC_ERROR);
    assert.equal(tools.get('mcp__s1__search'), null);
    assert.equal(mcp.get('s1').status, 'error');
});

test('disconnect：注销全部 MCP 工具并移除运行时', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await mcp.connect('s1');
    assert.ok(tools.get('mcp__s1__search'));
    await mcp.disconnect('s1');
    assert.equal(tools.get('mcp__s1__search'), null);
    assert.equal(tools.get('mcp__s1__calc'), null);
    assert.equal(mcp.get('s1').status, 'idle');
});

test('reconnect：断开后重新连接成功', async () => {
    const { fetchImpl, requests } = mockMcpFetch({ tools: sampleTools });
    const { mcp } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await mcp.connect('s1');
    const before = requests.filter((r) => r.body.method === 'initialize').length;
    await mcp.reconnect('s1');
    const after = requests.filter((r) => r.body.method === 'initialize').length;
    assert.ok(after > before);
    assert.equal(mcp.get('s1').status, 'connected');
});

test('addServer 自动连接 + removeServer 断开并删除', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const { mcp, tools } = setup({ fetchImpl });
    const info = await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    assert.equal(info.status, 'connected');
    assert.ok(tools.get('mcp__s1__search'));
    await mcp.removeServer('s1');
    assert.equal(mcp.get('s1'), null);
    assert.equal(tools.get('mcp__s1__search'), null);
});

test('setEnabled：禁用断开、启用重连', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await mcp.connect('s1');
    await mcp.setEnabled('s1', false);
    assert.equal(tools.get('mcp__s1__search'), null);
    assert.equal(mcp.get('s1').enabled, false);
    await mcp.setEnabled('s1', true);
    assert.equal(mcp.get('s1').status, 'connected');
    assert.ok(tools.get('mcp__s1__search'));
});

test('全局禁用：connect 抛 DISABLED，addServer 不自动连接', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const { mcp } = setup({ config: { enabled: false }, fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    assert.equal(mcp.connections.size, 0);
    await assert.rejects(() => mcp.connect('s1'), (e) => e.code === MCP_ERROR_CODES.DISABLED);
});

test('模型只读：mcp_server_list 返回脱敏列表，且无连接/添加类工具', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const { mcp, tools } = setup({ fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer secret' } });
    await mcp.connect('s1');
    const listTool = tools.get(MCP_SERVER_LIST_NAME);
    assert.ok(listTool);
    const res = await listTool.execute({}, {});
    assert.equal(res.ok, true);
    assert.equal(res.servers.length, 1);
    assert.equal(res.servers[0].headers.Authorization, '***');
    const names = tools.getAll().map((t) => t.name);
    assert.ok(!names.includes('mcp_connect'));
    assert.ok(!names.includes('mcp_add_server'));
    assert.ok(!names.includes('mcp_remove_server'));
    assert.ok(names.includes(MCP_SERVER_LIST_NAME));
});

test('ctx.mcp 缺失时只读工具返回 UNAVAILABLE', async () => {
    const ctx = createContext();
    new ToolsService(ctx);
    registerMcpTool(ctx);
    const res = await ctx.tools.get(MCP_SERVER_LIST_NAME).execute({}, {});
    assert.equal(res.ok, false);
    assert.equal(res.code, MCP_ERROR_CODES.UNAVAILABLE);
});

test('autoConnect：构造时自动连接 enabled 服务器', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const ctx = createContext();
    new ToolsService(ctx);
    const mcp = new McpServerService(ctx, {
        enabled: true,
        autoConnect: true,
        fetchImpl,
        servers: [{ id: 's1', name: 'n', url: 'https://example.com/mcp', transport: 'http', risk: 'high', headers: {}, enabled: true }],
    });
    await mcp.whenReady();
    assert.equal(mcp.get('s1').status, 'connected');
});

test('mountDsh 接线：mcpTool 开关控制只读工具注册', () => {
    const rootOn = mountDsh(createContext(), { mcp: { enabled: false, servers: [] }, mcpTool: true });
    assert.ok(rootOn.tools.get(MCP_SERVER_LIST_NAME));
    const rootOff = mountDsh(createContext(), { mcp: { enabled: false, servers: [] }, mcpTool: false });
    assert.equal(rootOff.tools.get(MCP_SERVER_LIST_NAME), null);
});

test('连接成功发出 SERVER_CONNECTED 与 TOOLS_SYNCED 事件', async () => {
    const { fetchImpl } = mockMcpFetch({ tools: sampleTools });
    const ctx = createContext();
    new ToolsService(ctx);
    const emitted = [];
    if (typeof ctx.emit === 'function') {
        const orig = ctx.emit.bind(ctx);
        ctx.emit = (...args) => { emitted.push(args[0]); return orig(...args); };
    }
    const mcp = new McpServerService(ctx, { enabled: true, autoConnect: false, fetchImpl });
    await mcp.addServer({ id: 's1', url: 'https://example.com/mcp' });
    await mcp.connect('s1');
    assert.ok(emitted.includes('mcp/server-connected'));
    assert.ok(emitted.includes('mcp/tools-synced'));
});
