// src/registry.js
// 轻量插件/服务/工具注册表：思路对标 DeepSeek Harness（dsh）的「万物皆插件」与 Cordis 服务容器。
// 酒馆扩展运行在浏览器 ESM 里，无法直接使用 Cordis 运行时，这里用最小实现复刻其核心心智模型：
//   - 插件（plugin）：带 name 的对象，可声明 apply(ctx) 挂载逻辑与 onReady/onDispose 生命周期；
//   - 服务（service）：注册到容器上的共享能力（如 AgentLoop、设置、会话）；
//   - 工具（tool）：AgentLoop 可调用的函数，带 name/description/parameters/execute/risk。

export class PluginRegistry {
    constructor() {
        this.plugins = new Map();
        this.services = new Map();
        this.tools = new Map();
        this._listeners = new Map();
        this._started = false;
        this.ctx = {
            registry: this,
            on: (event, handler) => this.on(event, handler),
            emit: (event, payload) => this.emit(event, payload),
        };
    }

    /** 注册插件；重复 name 先卸载旧实例，方便开发期热重载。 */
    registerPlugin(plugin) {
        if (!plugin || typeof plugin !== 'object' || !plugin.name) {
            throw new Error('[st-dsh] plugin 必须是带 name 的对象');
        }
        if (this.plugins.has(plugin.name)) {
            const old = this.plugins.get(plugin.name);
            try { old.onDispose?.(this.ctx); } catch (err) { console.error('[st-dsh] 旧插件卸载异常：', err); }
        }
        this.plugins.set(plugin.name, plugin);
        if (typeof plugin.apply === 'function') {
            plugin.apply(this.ctx);
        }
        return plugin;
    }

    /** 注册共享服务。 */
    registerService(name, api) {
        if (!name) throw new Error('[st-dsh] service 名称不能为空');
        this.services.set(name, api);
        this.emit('service:' + name, api);
        return api;
    }

    getService(name) {
        return this.services.get(name) ?? null;
    }

    /**
     * 注册 Agent 工具。
     * tool: { name, description, parameters, execute, risk? }
     * risk 取值：'low' | 'medium' | 'high'，后续审批策略按此分级。
     */
    registerTool(tool) {
        if (!tool || typeof tool.name !== 'string' || !tool.name) {
            throw new Error('[st-dsh] tool 必须包含非空 name');
        }
        if (typeof tool.execute !== 'function') {
            throw new Error(`[st-dsh] tool "${tool.name}" 缺少 execute 函数`);
        }
        this.tools.set(tool.name, {
            description: '',
            parameters: { type: 'object', properties: {}, required: [] },
            risk: 'low',
            ...tool,
        });
        this.emit('tool:register', tool.name);
        return tool;
    }

    unregisterTool(name) {
        return this.tools.delete(name);
    }

    getTool(name) {
        return this.tools.get(name) ?? null;
    }

    listTools() {
        return [...this.tools.values()].map(t => ({
            name: t.name,
            description: t.description,
            risk: t.risk,
            parameters: t.parameters,
        }));
    }

    on(event, handler) {
        if (!this._listeners.has(event)) this._listeners.set(event, new Set());
        this._listeners.get(event).add(handler);
        return () => this._listeners.get(event)?.delete(handler);
    }

    emit(event, payload) {
        const set = this._listeners.get(event);
        if (!set) return;
        for (const handler of [...set]) {
            try {
                handler(payload);
            } catch (err) {
                console.error(`[st-dsh] 事件 ${event} 监听器异常：`, err);
            }
        }
    }

    /** 启动所有已注册插件的 onReady（若声明）。 */
    async start() {
        if (this._started) return;
        this._started = true;
        for (const plugin of this.plugins.values()) {
            if (typeof plugin.onReady === 'function') {
                await plugin.onReady(this.ctx);
            }
        }
        this.emit('ready');
    }

    /** 逆序卸载插件。 */
    async stop() {
        for (const plugin of [...this.plugins.values()].reverse()) {
            if (typeof plugin.onDispose === 'function') {
                await plugin.onDispose(this.ctx);
            }
        }
        this._started = false;
        this.emit('dispose');
    }
}

/** 全局单例：扩展内所有模块共享同一个容器。 */
export const registry = new PluginRegistry();
