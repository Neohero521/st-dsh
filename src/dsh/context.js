// src/dsh/context.js
// Cordis 风格最小容器（浏览器 ESM 移植）。
// 语义参考 deepseek-ai/deepseek-harness 内置 vendor/cordis（MIT, Copyright (c) 2026 DeepSeek）：
//   - 插件：函数 / 带 apply 的对象 / Service 类，挂载到共享 Context；
//   - 服务：ctx.service(name, impl) 占据稳定的 ctx.<key>，其他插件按 key 取用；
//   - 事件：emit / parallel / serial / bail / waterfall 五种分发模式；
//   - 可逆效果：ctx.effect(fn) 与 ctx.on() 的监听器在 dispose 时统一回滚。
// 本实现是面向酒馆扩展的精简子集，不包含 Cordis 的 fiber/scope/HMR。

function createLogger(name) {
    const prefix = `[st-dsh:${name}]`;
    return {
        info: (...args) => console.log(prefix, ...args),
        warn: (...args) => console.warn(prefix, ...args),
        error: (...args) => console.error(prefix, ...args),
        debug: (...args) => { if (globalThis.__STDSH_DEBUG__) console.debug(prefix, ...args); },
    };
}

function isClass(fn) {
    return typeof fn === 'function' && /^\s*class\s/.test(Function.prototype.toString.call(fn));
}

export class Context {
    constructor({ name = 'root', parent = null } = {}) {
        this.name = name;
        this.parent = parent;
        this.logger = createLogger(name);
        this._services = new Map();
        this._listeners = new Map(); // event -> Array<{fn, prepend, once}>
        this._effects = [];
        this._plugins = new Map();
        this._disposed = false;
    }

    /* ------------------------------ 服务 ------------------------------ */

    /** 注册服务并挂到 ctx.<name>；重复注册覆盖旧值。 */
    service(name, value) {
        this._services.set(name, value);
        Object.defineProperty(this, name, {
            value,
            writable: true,
            configurable: true,
            enumerable: true,
        });
        this.emit('service:' + name, value);
        return value;
    }

    getService(name) {
        if (this._services.has(name)) return this._services.get(name);
        return this.parent?.getService?.(name) ?? null;
    }

    hasService(name) {
        return this._services.has(name) || !!this.parent?.hasService?.(name);
    }

    /* ------------------------------ 事件 ------------------------------ */

    /** 注册监听器；返回取消函数。prepend 用于需要先于普通监听器执行的策略。 */
    on(event, handler, options = {}) {
        if (!this._listeners.has(event)) this._listeners.set(event, []);
        const entry = { fn: handler, prepend: !!options.prepend, once: !!options.once };
        const list = this._listeners.get(event);
        if (options.prepend) list.unshift(entry);
        else list.push(entry);
        return () => this.off(event, handler);
    }

    once(event, handler) {
        return this.on(event, handler, { once: true });
    }

    off(event, handler) {
        const list = this._listeners.get(event);
        if (!list) return;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].fn === handler) list.splice(i, 1);
        }
    }

    /** 同步观察分发：监听器按注册顺序执行，不等待、无返回值；支持多参数。 */
    emit(event, ...args) {
        const list = [...(this._listeners.get(event) || [])];
        for (const entry of list) {
            try {
                entry.fn(...args);
                if (entry.once) this.off(event, entry.fn);
            } catch (err) {
                this.logger.error(`事件 ${event} 监听器异常：`, err);
            }
        }
    }

    /** 并行分发：所有监听器并发执行，等待全部完成。 */
    async parallel(event, ...args) {
        const list = [...(this._listeners.get(event) || [])];
        await Promise.all(list.map(entry => Promise.resolve().then(() => entry.fn(...args))));
    }

    /** 串行分发：按注册顺序 await，返回最后一个监听器的返回值。 */
    async serial(event, ...args) {
        let result;
        for (const entry of [...(this._listeners.get(event) || [])]) {
            result = await entry.fn(...args);
        }
        return result;
    }

    /** 短路分发：第一个返回非 null/undefined 的监听器决定结果。 */
    async bail(event, ...args) {
        for (const entry of [...(this._listeners.get(event) || [])]) {
            const result = await entry.fn(...args);
            if (result !== undefined && result !== null) return result;
        }
        return null;
    }

    /**
     * 环绕中间件（waterfall）：监听器签名 (payload, next)。
     * 调用 next(value) 把（可能被替换的）结果交给下一个监听器；不调用 next 即短路。
     * terminal 为最终兜底（通常是真正的执行函数）。
     */
    async waterfall(event, payload, terminal) {
        const list = [...(this._listeners.get(event) || [])];
        let index = 0;
        // current 跟踪链上最新载荷：仅显式 next(value) 才替换；无参 next() 透传当前值。
        // 否则末位监听器无参透传时会回退到初始 payload，覆盖前序监听器的替换
        // （典型：repeatGuard 先注入 pre-step messages，后注册的 goal 无参 next() 把注入覆盖丢失）。
        let current = payload;
        const next = async value => {
            if (value !== undefined) current = value;
            if (index < list.length) {
                const entry = list[index++];
                return await entry.fn(current, next);
            }
            return terminal ? await terminal(current) : current;
        };
        return await next(payload);
    }

    /* ------------------------------ 插件与效果 ------------------------------ */

    /**
     * 挂载插件。支持：
     *  - 函数：(ctx, config) => disposer
     *  - 类：new Plugin(ctx, config)，可声明 dispose()
     *  - 对象：{ name, inject, apply(ctx, config), start, dispose }
     * 返回卸载函数。
     */
    plugin(plugin, config = {}) {
        const name = plugin?.name || plugin?.constructor?.name || 'anonymous';
        let disposer = null;

        if (isClass(plugin)) {
            const instance = new plugin(this, config);
            if (typeof instance.start === 'function') {
                Promise.resolve(instance.start(this, config)).catch(err => this.logger.error(`插件 ${name} start 失败：`, err));
            }
            disposer = () => { try { instance.dispose?.(this); } catch (err) { this.logger.error(`插件 ${name} dispose 异常：`, err); } };
        } else if (typeof plugin === 'function') {
            disposer = plugin(this, config);
        } else if (plugin && typeof plugin === 'object') {
            if (Array.isArray(plugin.inject)) {
                for (const dep of plugin.inject) {
                    if (!this.hasService(dep)) this.logger.warn(`插件 ${name} 声明依赖 ${dep}，但当前未注册（按挂载顺序应先挂载）`);
                }
            }
            const ret = plugin.apply?.(this, config);
            if (typeof ret === 'function') disposer = ret;
            if (typeof plugin.start === 'function') {
                Promise.resolve(plugin.start(this, config)).catch(err => this.logger.error(`插件 ${name} start 失败：`, err));
            }
            if (typeof plugin.dispose === 'function') {
                const userDispose = plugin.dispose;
                disposer = () => { try { userDispose.call(plugin, this); } catch (err) { this.logger.error(`插件 ${name} dispose 异常：`, err); } };
            }
        } else {
            throw new Error(`[st-dsh] 非法插件：${name}`);
        }

        const dispose = () => {
            try { disposer?.(); } catch (err) { this.logger.error(`插件 ${name} 卸载异常：`, err); }
            this._plugins.delete(name);
        };
        this._plugins.set(name, dispose);
        this._effects.push(dispose);
        return dispose;
    }

    /** 注册可逆效果：fn 返回清理函数，dispose 时逆序执行。 */
    effect(fn) {
        const disposer = typeof fn === 'function' ? fn() : null;
        if (typeof disposer === 'function') this._effects.push(disposer);
        return disposer;
    }

    /** 逆序卸载所有效果与插件，清空监听器。 */
    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        for (const dispose of [...this._effects].reverse()) {
            try { dispose(); } catch (err) { this.logger.error('效果清理异常：', err); }
        }
        this._effects = [];
        this._plugins.clear();
        this._listeners.clear();
    }
}

export function createContext(options) {
    return new Context(options);
}
