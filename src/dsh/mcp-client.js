// src/dsh/mcp-client.js
// MCP 客户端（P1-4，精简对齐 dsh packages/mcp/mcp-client 的命名/映射/生命周期语义，MIT）。
// 浏览器扩展无 stdio 子进程，故只实现 Streamable HTTP 传输（fetch POST JSON-RPC，响应兼容 application/json
// 与 text/event-stream）；旧版 SSE 与 stdio 不在本版范围。MCP 工具以 `mcp__<serverId>__<rawName>` 注册进
// ctx.tools，复用既有审批管线（默认 high 风险，可在服务器配置降为 low）；连接/添加仅 UI 显式操作，模型只读。

import { MCP_EVENTS } from './events.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MCP_NAME_MAX_LENGTH = 64;
export const MCP_DEFAULT_TOOL_TIMEOUT_MS = 60000;

export const MCP_ERROR_CODES = {
    DISABLED: 'MCP_DISABLED',
    UNAVAILABLE: 'MCP_UNAVAILABLE',
    INVALID_ID: 'MCP_INVALID_ID',
    INVALID_CONFIG: 'MCP_INVALID_CONFIG',
    NOT_FOUND: 'MCP_SERVER_NOT_FOUND',
    ALREADY_EXISTS: 'MCP_SERVER_ALREADY_EXISTS',
    NETWORK_ERROR: 'MCP_NETWORK_ERROR',
    HTTP_ERROR: 'MCP_HTTP_ERROR',
    BAD_RESPONSE: 'MCP_BAD_RESPONSE',
    RPC_ERROR: 'MCP_RPC_ERROR',
    TOOL_ERROR: 'MCP_TOOL_ERROR',
    CONNECT_FAILED: 'MCP_CONNECT_FAILED',
};

export class McpError extends Error {
    constructor(message, code = MCP_ERROR_CODES.RPC_ERROR, rpcCode = null) {
        super(message);
        this.name = 'McpError';
        this.code = code;
        this.rpcCode = rpcCode;
    }
}

export function isMcpServerId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= MCP_NAME_MAX_LENGTH && MCP_NAME_RE.test(id);
}

export function normalizeMcpServerId(id) {
    const raw = String(id ?? '').trim().toLowerCase();
    if (isMcpServerId(raw)) return raw;
    const cleaned = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (isMcpServerId(cleaned)) return cleaned;
    throw new McpError(`非法 MCP 服务器 id "${String(id)}"（小写字母/数字/连字符，≤${MCP_NAME_MAX_LENGTH} 字符）`, MCP_ERROR_CODES.INVALID_ID);
}

/** 确定性短 hash（cyrb53 截断），用于超长/非法名去碰撞。 */
function shortHash(str) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/** 模型面公开工具名：mcp__<server>__<raw>，非法字符替换为 _，超 64 字符加 hash。 */
export function publicMcpToolName(serverId, rawName) {
    const joined = `mcp__${serverId}__${String(rawName)}`;
    const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_');
    if (normalized === joined && normalized.length <= MCP_NAME_MAX_LENGTH) return normalized;
    const hash = shortHash(`${serverId}\0${rawName}`).slice(0, 10);
    return `${normalized.slice(0, MCP_NAME_MAX_LENGTH - hash.length - 1)}_${hash}`;
}

/** 归一化服务器配置（url/transport/risk/headers/超时）。 */
export function normalizeMcpServerConfig(input = {}, { existing = null } = {}) {
    if (!input || typeof input !== 'object') {
        throw new McpError('MCP 服务器配置必须是对象', MCP_ERROR_CODES.INVALID_CONFIG);
    }
    const id = normalizeMcpServerId(input.id || input.name || existing?.id || `mcp-${Date.now().toString(36)}`);
    const url = String(input.url ?? '').trim();
    if (!url) throw new McpError(`MCP 服务器 ${id} 缺少 url`, MCP_ERROR_CODES.INVALID_CONFIG);
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
        throw new McpError(`MCP 服务器 ${id} 的 url 非法（仅允许 http/https）`, MCP_ERROR_CODES.INVALID_CONFIG);
    }
    const transport = input.transport === 'sse' ? 'sse' : 'http'; // 本版 http（Streamable HTTP，兼容 SSE 响应）
    const risk = input.risk === 'low' ? 'low' : 'high'; // 默认 high：外部工具默认需审批
    const headers = {};
    if (input.headers && typeof input.headers === 'object') {
        for (const [k, v] of Object.entries(input.headers)) {
            if (typeof k === 'string' && k.trim() && v !== undefined && v !== null) headers[k.trim()] = String(v);
        }
    }
    const toolTimeoutMs = Number.isInteger(input.toolTimeoutMs) && input.toolTimeoutMs >= 1000
        ? input.toolTimeoutMs
        : (existing?.toolTimeoutMs || MCP_DEFAULT_TOOL_TIMEOUT_MS);
    const now = Date.now();
    return {
        id,
        name: String(input.name || existing?.name || id).slice(0, 80),
        url,
        transport,
        enabled: input.enabled !== false,
        risk,
        headers,
        toolTimeoutMs,
        installedAt: existing?.installedAt || now,
        updatedAt: now,
    };
}

/** 解析 JSON 或 SSE（data: 行）响应为单个 JSON-RPC message。 */
export function parseJsonRpcResponse(text) {
    const t = String(text || '').trim();
    if (!t) throw new McpError('MCP 响应为空', MCP_ERROR_CODES.BAD_RESPONSE);
    if (t.startsWith('{')) {
        try { return JSON.parse(t); } catch { /* 落到 SSE 解析 */ }
    }
    const dataLines = [];
    for (const line of t.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length) {
        for (let i = dataLines.length - 1; i >= 0; i--) {
            try { return JSON.parse(dataLines[i]); } catch { /* 尝试上一条 */ }
        }
    }
    throw new McpError('无法解析 MCP 响应（非 JSON/SSE）', MCP_ERROR_CODES.BAD_RESPONSE);
}

/** 把 MCP content 块投影为模型可见文本（text 拼接，image/audio/resource 转占位）。 */
export function extractMcpText(content) {
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const block of content) {
        if (!block || typeof block !== 'object') { parts.push('[unsupported MCP content block]'); continue; }
        switch (block.type) {
            case 'text':
                if (typeof block.text === 'string') parts.push(block.text);
                break;
            case 'image':
                parts.push('[image result omitted in text projection]');
                break;
            case 'audio':
                parts.push('[audio result omitted in text projection]');
                break;
            case 'resource':
            case 'resource_link':
                parts.push(`[resource: ${block.uri || block.name || 'unknown'}]`);
                break;
            default:
                parts.push(`[unsupported MCP content type: ${block.type || 'unknown'}]`);
        }
    }
    return parts.join('\n');
}

/** 投影服务器信息给 UI/只读工具（headers 脱敏）。 */
export function projectMcpServerInfo(config, runtime) {
    const r = runtime || null;
    const safeHeaders = {};
    for (const [k, v] of Object.entries(config.headers || {})) {
        safeHeaders[k] = /authorization|token|secret|key|cookie/i.test(k) ? '***' : v;
    }
    return {
        id: config.id,
        name: config.name,
        url: config.url,
        transport: config.transport,
        enabled: config.enabled,
        risk: config.risk,
        headers: safeHeaders,
        toolTimeoutMs: config.toolTimeoutMs,
        installedAt: config.installedAt,
        updatedAt: config.updatedAt,
        status: r?.status || (config.enabled ? 'idle' : 'disabled'),
        toolNames: r?.toolNames || [],
        serverInfo: r?.serverInfo || null,
        error: r?.error || null,
        connectedAt: r?.connectedAt || null,
    };
}

/** 单服务器 Streamable HTTP JSON-RPC 客户端。 */
export class McpHttpClient {
    constructor({ url, headers = {}, fetchImpl, timeoutMs = 30000 }) {
        this.url = url;
        this.headers = headers;
        this.fetchImpl = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
        this.timeoutMs = timeoutMs;
        this._id = 0;
        this.sessionId = null;
        this.serverInfo = null;
        this.closed = false;
    }

    async _post(method, params, { notification = false, signal = null } = {}) {
        if (!this.fetchImpl) throw new McpError('当前环境无 fetch 实现', MCP_ERROR_CODES.NETWORK_ERROR);
        const id = notification ? undefined : ++this._id;
        const payload = { jsonrpc: '2.0', method };
        if (params !== undefined) payload.params = params;
        if (id !== undefined) payload.id = id;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('MCP request timeout')), this.timeoutMs);
        const onAbort = () => controller.abort();
        signal?.addEventListener?.('abort', onAbort, { once: true });
        let res;
        try {
            res = await this.fetchImpl(this.url, {
                method: 'POST',
                headers: {
                    ...this.headers,
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
        } catch (err) {
            throw new McpError(`MCP 网络请求失败：${err?.message || err}`, MCP_ERROR_CODES.NETWORK_ERROR);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
        }
        if (!res || !res.ok) {
            const text = await res?.text?.().catch(() => '') || '';
            throw new McpError(`MCP HTTP ${res?.status || '?'}：${text.slice(0, 300)}`, MCP_ERROR_CODES.HTTP_ERROR);
        }
        const sid = res.headers?.get?.('mcp-session-id') || res.headers?.get?.('Mcp-Session-Id');
        if (sid) this.sessionId = sid;
        if (notification) return null;
        const text = await res.text();
        const msg = parseJsonRpcResponse(text);
        if (msg.error) {
            throw new McpError(`MCP ${method} 错误：${msg.error.message || JSON.stringify(msg.error)}`, MCP_ERROR_CODES.RPC_ERROR, msg.error.code);
        }
        return msg.result;
    }

    async initialize() {
        const result = await this._post('initialize', {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'st-dsh', version: 'browser' },
        });
        this.serverInfo = result?.serverInfo || null;
        await this._post('notifications/initialized', {}, { notification: true }).catch(() => {});
        return result;
    }

    async listTools() {
        const result = await this._post('tools/list', {});
        return Array.isArray(result?.tools) ? result.tools : [];
    }

    async callTool(rawName, args, signal) {
        return this._post('tools/call', { name: rawName, arguments: args || {} }, { signal });
    }

    close() {
        this.closed = true;
    }
}

export class McpServerService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            autoConnect: config.autoConnect !== false,
            servers: Array.isArray(config.servers) ? config.servers : [],
            fetchImpl: config.fetchImpl || null,
        };
        this.connections = new Map(); // id -> runtime
        this._ready = Promise.resolve();
        ctx.service('mcp', this);
        if (this.config.enabled && this.config.autoConnect) {
            this._ready = this._autoConnect().catch((err) => this.ctx.logger?.warn?.('MCP 自动连接异常：', err?.message));
        }
    }

    whenReady() { return this._ready; }

    configure(patch = {}) {
        if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
        if (typeof patch.autoConnect === 'boolean') this.config.autoConnect = patch.autoConnect;
        if (Array.isArray(patch.servers)) this.config.servers = patch.servers;
        if (patch.fetchImpl) this.config.fetchImpl = patch.fetchImpl;
        return this.config;
    }

    getServers() {
        return this.config.servers.map((s) => ({ ...s, headers: { ...(s.headers || {}) } }));
    }

    list() {
        return this.config.servers.map((s) => this._project(s));
    }

    get(id) {
        const meta = this.config.servers.find((s) => s.id === id);
        return meta ? this._project(meta) : null;
    }

    _project(meta) {
        return projectMcpServerInfo(meta, this.connections.get(meta.id));
    }

    /** 添加（或覆盖）服务器配置；enabled 且全局启用时立即连接。 */
    async addServer(input = {}) {
        const existing = this.config.servers.find((s) => s.id === (input.id || input.name));
        const meta = normalizeMcpServerConfig(input, { existing });
        const idx = this.config.servers.findIndex((s) => s.id === meta.id);
        if (idx >= 0) this.config.servers[idx] = meta;
        else this.config.servers.push(meta);
        if (meta.enabled && this.config.enabled) {
            try { await this.connect(meta.id); } catch { /* status=error 已记录 */ }
        }
        this.ctx.emit?.(MCP_EVENTS.SERVER_ADDED, { id: meta.id });
        return this._project(meta);
    }

    async connect(id) {
        if (!this.config.enabled) throw new McpError('MCP 客户端已禁用', MCP_ERROR_CODES.DISABLED);
        const meta = this.config.servers.find((s) => s.id === id);
        if (!meta) throw new McpError(`MCP 服务器 ${id} 不存在`, MCP_ERROR_CODES.NOT_FOUND);
        await this.disconnect(id);

        const runtime = { status: 'connecting', client: null, disposers: new Map(), toolNames: [], serverInfo: null, error: null, connectedAt: null };
        this.connections.set(id, runtime);
        const client = new McpHttpClient({ url: meta.url, headers: meta.headers, fetchImpl: this.config.fetchImpl, timeoutMs: meta.toolTimeoutMs });
        runtime.client = client;
        try {
            await client.initialize();
            const rawTools = await client.listTools();
            // 两阶段：先拿到全部工具定义，再统一注册（失败不残留半代）。
            const definitions = [];
            for (const raw of rawTools) {
                if (!raw || typeof raw.name !== 'string') continue;
                const publicName = publicMcpToolName(meta.id, raw.name);
                definitions.push({ raw, publicName });
            }
            for (const { raw, publicName } of definitions) {
                const tool = this._buildTool(meta, raw, publicName, client);
                const disposer = this.ctx.tools.register(tool);
                runtime.disposers.set(publicName, disposer);
                runtime.toolNames.push(publicName);
            }
            runtime.status = 'connected';
            runtime.serverInfo = client.serverInfo;
            runtime.connectedAt = Date.now();
            runtime.error = null;
            this.ctx.emit?.(MCP_EVENTS.TOOLS_SYNCED, { id, toolNames: runtime.toolNames });
            this.ctx.emit?.(MCP_EVENTS.SERVER_CONNECTED, { id, toolCount: runtime.toolNames.length });
            return this._project(meta);
        } catch (err) {
            // 失败清理已注册工具
            for (const dispose of runtime.disposers.values()) { try { dispose(); } catch { /* ignore */ } }
            runtime.disposers.clear();
            runtime.toolNames = [];
            runtime.status = 'error';
            runtime.error = String(err?.message || err);
            runtime.client?.close?.();
            this.ctx.emit?.(MCP_EVENTS.SERVER_ERROR, { id, error: runtime.error });
            throw err;
        }
    }

    _buildTool(meta, raw, publicName, client) {
        const self = this;
        const inputSchema = raw.inputSchema && typeof raw.inputSchema === 'object'
            ? raw.inputSchema
            : { type: 'object', properties: {} };
        return {
            name: publicName,
            description: `[MCP:${meta.id}] ${raw.description || raw.name}`,
            risk: meta.risk === 'low' ? 'low' : 'high',
            timeoutMs: meta.toolTimeoutMs || MCP_DEFAULT_TOOL_TIMEOUT_MS,
            parameters: inputSchema,
            async execute(args, exec) {
                try {
                    const result = await client.callTool(raw.name, args, exec?.signal);
                    const text = extractMcpText(result?.content);
                    if (result?.isError === true) {
                        return { ok: false, code: MCP_ERROR_CODES.TOOL_ERROR, error: text || `MCP 工具 ${raw.name} 返回错误` };
                    }
                    return {
                        ok: true,
                        server: meta.id,
                        tool: raw.name,
                        text,
                        content: Array.isArray(result?.content) ? result.content : [],
                        structuredContent: result?.structuredContent,
                    };
                } catch (err) {
                    return { ok: false, code: err?.code || MCP_ERROR_CODES.NETWORK_ERROR, error: String(err?.message || err) };
                }
            },
        };
    }

    async disconnect(id) {
        const runtime = this.connections.get(id);
        if (!runtime) return true;
        for (const dispose of runtime.disposers.values()) { try { dispose(); } catch { /* ignore */ } }
        runtime.disposers.clear();
        runtime.client?.close?.();
        this.connections.delete(id);
        this.ctx.emit?.(MCP_EVENTS.SERVER_DISCONNECTED, { id });
        return true;
    }

    async reconnect(id) {
        return this.connect(id);
    }

    async setEnabled(id, enabled) {
        const meta = this.config.servers.find((s) => s.id === id);
        if (!meta) throw new McpError(`MCP 服务器 ${id} 不存在`, MCP_ERROR_CODES.NOT_FOUND);
        meta.enabled = !!enabled;
        if (meta.enabled) {
            if (this.config.enabled) await this.connect(id);
        } else {
            await this.disconnect(id);
        }
        return this._project(meta);
    }

    async removeServer(id) {
        await this.disconnect(id);
        this.config.servers = this.config.servers.filter((s) => s.id !== id);
        this.ctx.emit?.(MCP_EVENTS.SERVER_REMOVED, { id });
        return true;
    }

    async _autoConnect() {
        for (const meta of this.config.servers) {
            if (!meta.enabled) continue;
            try { await this.connect(meta.id); } catch { /* status=error 已记录 */ }
        }
    }
}

export function mcpPlugin(ctx, config) {
    return new McpServerService(ctx, config);
}
