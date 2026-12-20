// src/dsh/tool-plugins.js
// 第三方工具插件热重载（P1-3，精简对齐 dsh boot/plugin-manager 的「manifest + 注册 + 生命周期」语义，MIT）。
// 浏览器纯 ESM 环境无 Node fs/进程，故采用轻量方案：
//   - 插件来源：用户在面板显式粘贴的 ESM 源码（Blob/data URL 动态 import）或 http(s) URL；
//   - 插件契约：导出 `register(ctx)`（或 `install(ctx)`），内部用 ctx.tools.register 注册工具，
//     可返回 dispose 函数；也可导出 `dispose`；
//   - 热重载：unload（调 dispose + 按工具名兜底 unregister + revoke URL）→ 重新 import → 注册；
//   - 持久化：插件元数据（含源码）存 settings.toolPlugins，启动时按 enabled 自动加载；
//   - 安全边界：模型面只暴露只读 `tool_plugin_list`，**不提供** install/load/reload/remove 工具，
//     任意代码加载只能由用户在 UI 显式授权；插件注册的 high 风险工具仍走既有审批管线。

import { TOOL_PLUGIN_EVENTS } from './events.js';

export const PLUGIN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PLUGIN_ID_MAX_LENGTH = 64;
export const PLUGIN_SOURCE_MAX_CHARS = 256 * 1024;
export const PLUGIN_URL_RE = /^https?:\/\/[^\s]+$/i;

export const TOOL_PLUGIN_ERROR_CODES = {
    DISABLED: 'TOOL_PLUGINS_DISABLED',
    UNAVAILABLE: 'TOOL_PLUGINS_UNAVAILABLE',
    INVALID_ID: 'TOOL_PLUGIN_INVALID_ID',
    INVALID_SOURCE: 'TOOL_PLUGIN_INVALID_SOURCE',
    INVALID_MANIFEST: 'TOOL_PLUGIN_INVALID_MANIFEST',
    LOAD_FAILED: 'TOOL_PLUGIN_LOAD_FAILED',
    NOT_FOUND: 'TOOL_PLUGIN_NOT_FOUND',
    ALREADY_EXISTS: 'TOOL_PLUGIN_ALREADY_EXISTS',
};

export class ToolPluginError extends Error {
    constructor(message, code = TOOL_PLUGIN_ERROR_CODES.LOAD_FAILED) {
        super(message);
        this.name = 'ToolPluginError';
        this.code = code;
    }
}

export function isPluginId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= PLUGIN_ID_MAX_LENGTH && PLUGIN_ID_RE.test(id);
}

export function normalizePluginId(id) {
    const raw = String(id ?? '').trim().toLowerCase();
    if (isPluginId(raw)) return raw;
    const cleaned = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (isPluginId(cleaned)) return cleaned;
    throw new ToolPluginError(`非法插件 id "${String(id)}"（需为小写字母/数字/连字符，≤${PLUGIN_ID_MAX_LENGTH} 字符）`, TOOL_PLUGIN_ERROR_CODES.INVALID_ID);
}

/** 归一化插件元数据（源码/URL + 名称/版本/启用态/时间戳）。 */
export function normalizePluginMeta(input = {}, { existing = null } = {}) {
    if (!input || typeof input !== 'object') {
        throw new ToolPluginError('插件定义必须是对象', TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    }
    const fallbackId = `plugin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const id = normalizePluginId(input.id || input.name || existing?.id || fallbackId);
    const source = String(input.source ?? '');
    if (!source.trim()) {
        throw new ToolPluginError(`插件 ${id} 缺少 source（ESM 代码字符串或 http(s) URL）`, TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    }
    if (source.length > PLUGIN_SOURCE_MAX_CHARS) {
        throw new ToolPluginError(`插件 ${id} 源码超过 ${PLUGIN_SOURCE_MAX_CHARS} 字符上限`, TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    }
    const trimmedSource = source.trim();
    let sourceType = input.sourceType;
    if (sourceType !== 'url' && sourceType !== 'code') {
        if (PLUGIN_URL_RE.test(trimmedSource)) sourceType = 'url';
        else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmedSource)) {
            throw new ToolPluginError(`插件 ${id} 的 URL 协议非法（仅允许 http/https）`, TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
        } else {
            sourceType = 'code';
        }
    }
    if (sourceType === 'url' && !PLUGIN_URL_RE.test(trimmedSource)) {
        throw new ToolPluginError(`插件 ${id} 的 URL 非法（仅允许 http/https）`, TOOL_PLUGIN_ERROR_CODES.INVALID_SOURCE);
    }
    const now = Date.now();
    return {
        id,
        name: String(input.name || existing?.name || id).slice(0, 80),
        version: String(input.version || existing?.version || '0.0.0').slice(0, 40),
        source: source.trim(),
        sourceType,
        enabled: input.enabled !== false,
        installedAt: existing?.installedAt || now,
        updatedAt: now,
    };
}

/** 从动态 import 的模块中提取插件 manifest（default 导出或命名导出）。 */
export function extractPluginManifest(mod, fallbackId) {
    const candidate = (mod && (mod.default || mod)) || null;
    const registerFn = candidate?.register || candidate?.install;
    if (typeof registerFn !== 'function') {
        throw new ToolPluginError(`插件 ${fallbackId} 未导出 register(ctx) 或 install(ctx) 函数`, TOOL_PLUGIN_ERROR_CODES.INVALID_MANIFEST);
    }
    return {
        name: String(candidate.name || fallbackId).slice(0, 80),
        version: String(candidate.version || '0.0.0').slice(0, 40),
        register: registerFn,
        dispose: typeof candidate.dispose === 'function' ? candidate.dispose : null,
    };
}

/** 合并持久化元数据与运行时加载状态，投影给 UI/只读工具。 */
export function projectPluginInfo(meta, loaded) {
    const l = loaded || null;
    return {
        id: meta.id,
        name: meta.name,
        version: meta.version,
        sourceType: meta.sourceType,
        enabled: meta.enabled,
        installedAt: meta.installedAt,
        updatedAt: meta.updatedAt,
        status: l?.status || (meta.enabled ? 'idle' : 'disabled'),
        toolNames: l?.toolNames || [],
        error: l?.error || null,
        loadedAt: l?.loadedAt || null,
    };
}

export class ToolPluginService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            autoLoad: config.autoLoad !== false,
            plugins: Array.isArray(config.plugins) ? config.plugins : [],
        };
        this.loaded = new Map(); // id -> 运行时实例
        this._ready = Promise.resolve();
        ctx.service('toolPlugins', this);
        if (this.config.enabled && this.config.autoLoad) {
            this._ready = this._autoLoad().catch((err) => this.ctx.logger?.warn?.('插件自动加载异常：', err?.message));
        }
    }

    whenReady() {
        return this._ready;
    }

    configure(patch = {}) {
        if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
        if (typeof patch.autoLoad === 'boolean') this.config.autoLoad = patch.autoLoad;
        if (Array.isArray(patch.plugins)) this.config.plugins = patch.plugins;
        return this.config;
    }

    getPlugins() {
        return this.config.plugins.map((p) => ({ ...p }));
    }

    list() {
        return this.config.plugins.map((p) => this._project(p));
    }

    get(id) {
        const meta = this.config.plugins.find((p) => p.id === id);
        return meta ? this._project(meta) : null;
    }

    _project(meta) {
        return projectPluginInfo(meta, this.loaded.get(meta.id));
    }

    /** 安装（或 overwrite 覆盖）插件元数据；enabled 时立即加载，加载失败不回滚元数据（status=error）。 */
    async install(input = {}) {
        const existing = this.config.plugins.find((p) => p.id === (input.id || input.name));
        const meta = normalizePluginMeta(input, { existing });
        if (existing && !input.overwrite) {
            throw new ToolPluginError(`插件 ${meta.id} 已存在（如需覆盖请传 overwrite:true）`, TOOL_PLUGIN_ERROR_CODES.ALREADY_EXISTS);
        }
        if (this.loaded.has(meta.id)) await this.unload(meta.id);
        const idx = this.config.plugins.findIndex((p) => p.id === meta.id);
        if (idx >= 0) this.config.plugins[idx] = meta;
        else this.config.plugins.push(meta);
        if (meta.enabled && this.config.enabled) {
            try {
                await this.load(meta.id);
            } catch {
                /* load 已把 status=error 写入 loaded，UI 据状态展示 */
            }
        }
        this.ctx.emit?.(TOOL_PLUGIN_EVENTS.PLUGIN_INSTALLED, { id: meta.id });
        return this._project(meta);
    }

    /** 加载/重载单个插件（先幂等卸载旧实例）。 */
    async load(id) {
        if (!this.config.enabled) throw new ToolPluginError('工具插件系统已禁用', TOOL_PLUGIN_ERROR_CODES.DISABLED);
        const meta = this.config.plugins.find((p) => p.id === id);
        if (!meta) throw new ToolPluginError(`插件 ${id} 不存在`, TOOL_PLUGIN_ERROR_CODES.NOT_FOUND);
        await this.unload(id);

        const before = new Set(this.ctx.tools.getAll().map((t) => t.name));
        let moduleUrl = null;
        try {
            moduleUrl = await this._resolveModuleUrl(meta);
            const mod = await import(moduleUrl);
            const manifest = extractPluginManifest(mod, meta.id);
            const pluginCtx = this._createPluginContext(meta.id);
            const ret = await manifest.register(pluginCtx);
            const dispose = typeof ret === 'function' ? ret : manifest.dispose;
            const after = new Set(this.ctx.tools.getAll().map((t) => t.name));
            const toolNames = [...after].filter((n) => !before.has(n));
            this.loaded.set(id, {
                id, name: manifest.name, version: manifest.version, moduleUrl,
                toolNames, dispose, status: 'loaded', error: null, loadedAt: Date.now(),
            });
            this.ctx.emit?.(TOOL_PLUGIN_EVENTS.PLUGIN_LOADED, { id, toolNames });
            return this._project(meta);
        } catch (err) {
            // 失败兜底：注销可能已注册的工具，避免半加载残留
            const after = new Set(this.ctx.tools.getAll().map((t) => t.name));
            const leaked = [...after].filter((n) => !before.has(n));
            for (const name of leaked) {
                try { this.ctx.tools.unregister?.(name); } catch { /* ignore */ }
            }
            this.loaded.set(id, {
                id, status: 'error', error: String(err?.message || err),
                toolNames: [], moduleUrl, dispose: null, loadedAt: Date.now(),
            });
            this.ctx.emit?.(TOOL_PLUGIN_EVENTS.PLUGIN_ERROR, { id, error: String(err?.message || err) });
            throw err;
        }
    }

    async reload(id) {
        return this.load(id);
    }

    /** 卸载：调插件 dispose → 按工具名兜底注销 → revoke blob URL。 */
    async unload(id) {
        const instance = this.loaded.get(id);
        if (!instance) return true;
        try { await instance.dispose?.(); } catch (err) { this.ctx.logger?.warn?.(`插件 ${id} dispose 异常：`, err?.message); }
        for (const name of instance.toolNames || []) {
            try { this.ctx.tools.unregister?.(name); } catch { /* ignore */ }
        }
        if (instance.moduleUrl && String(instance.moduleUrl).startsWith('blob:')) {
            try { URL.revokeObjectURL(instance.moduleUrl); } catch { /* ignore */ }
        }
        this.loaded.delete(id);
        this.ctx.emit?.(TOOL_PLUGIN_EVENTS.PLUGIN_UNLOADED, { id });
        return true;
    }

    async setEnabled(id, enabled) {
        const meta = this.config.plugins.find((p) => p.id === id);
        if (!meta) throw new ToolPluginError(`插件 ${id} 不存在`, TOOL_PLUGIN_ERROR_CODES.NOT_FOUND);
        meta.enabled = !!enabled;
        if (meta.enabled) {
            if (this.config.enabled) await this.load(id);
        } else {
            await this.unload(id);
        }
        return this._project(meta);
    }

    async remove(id) {
        await this.unload(id);
        this.config.plugins = this.config.plugins.filter((p) => p.id !== id);
        this.ctx.emit?.(TOOL_PLUGIN_EVENTS.PLUGIN_REMOVED, { id });
        return true;
    }

    async _autoLoad() {
        for (const meta of this.config.plugins) {
            if (!meta.enabled) continue;
            try { await this.load(meta.id); } catch { /* 错误已写入 loaded.status=error */ }
        }
    }

    async _resolveModuleUrl(meta) {
        if (meta.sourceType === 'url') {
            const sep = meta.source.includes('?') ? '&' : '?';
            return `${meta.source}${sep}stdsh_t=${Date.now()}`;
        }
        const code = meta.source;
        // 仅浏览器页面用 blob: URL（Node ESM loader 不支持 blob: 协议，需回退 data: URL）。
        const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
        if (isBrowser && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
            const blob = new Blob([code], { type: 'text/javascript' });
            return URL.createObjectURL(blob);
        }
        // Node 测试 / 无 Blob URL 环境回退 data URL
        return `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
    }

    /** 受控插件上下文：仅暴露工具注册表/日志/事件/只读服务，不暴露内核装配能力。 */
    _createPluginContext(pluginId) {
        const self = this;
        return {
            pluginId,
            tools: {
                register: (tool) => self.ctx.tools.register(tool),
                get: (name) => self.ctx.tools.get(name),
                getAll: () => self.ctx.tools.getAll(),
                execute: (calls, execCtx) => self.ctx.tools.execute(calls, execCtx),
            },
            logger: self.ctx.logger,
            emit: (...args) => self.ctx.emit(...args),
            on: (...args) => self.ctx.on(...args),
            getService: (name) => self.ctx.getService(name),
        };
    }
}

export function toolPluginPlugin(ctx, config) {
    return new ToolPluginService(ctx, config);
}
