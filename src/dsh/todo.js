// src/dsh/todo.js
// 任务清单服务（对应 packages/todo/tool-todo，MIT 的精简浏览器移植）。
//
// 严格对齐上游语义：
//   - TodoItem 极简：只有 content + status（pending / in_progress / completed），
//     没有 id / priority / activeForm；每次 write 都是「完整列表整体替换」（last-write-wins）。
//   - 每次写入向 Session 追加一条 todo/write 事件（log-only UI 状态）。
//     它不在 Session 的 SURFACE_TYPES 白名单内，因此不会被 deriveMessages() 投影进模型历史，
//     但会随 session.toJSON() 持久化，刷新后由最后一条 todo/write 回放恢复。
//   - TodoService 注册为 ctx.todo，供 todo_write 工具与 UI 面板共用。

import { SESSION_EVENTS, TODO_EVENTS } from './events.js';

export const TODO_STATUSES = ['pending', 'in_progress', 'completed'];

/**
 * 规范化并校验一次整体清单快照（对齐上游 toTodoList）。
 * @param {Array<{content:string,status:string}>} raw
 * @param {object} [opts]
 * @param {boolean} [opts.allowParallelInProgress=false] 是否允许同时多个 in_progress
 * @returns {{todos:Array<{content:string,status:string}>, counts:{pending:number,inProgress:number,completed:number}}}
 */
export function normalizeTodos(raw, { allowParallelInProgress = false } = {}) {
    if (!Array.isArray(raw)) {
        throw new Error('todos 必须是数组');
    }
    const todos = [];
    const seen = new Set();
    let active = 0;
    for (const item of raw) {
        if (!item || typeof item !== 'object') {
            throw new Error('todos 每一项必须是对象 { content, status }');
        }
        const content = String(item.content ?? '').trim();
        if (!content) throw new Error('todos[].content 必须是非空字符串');
        if (content.length > 500) throw new Error('todos[].content 长度不能超过 500 字');
        if (seen.has(content)) throw new Error(`todos 内容重复：${content}`);
        const status = String(item.status || 'pending');
        if (!TODO_STATUSES.includes(status)) {
            throw new Error(`todos[].status 非法：${status}（仅支持 ${TODO_STATUSES.join('/')}）`);
        }
        if (status === 'in_progress') {
            active += 1;
            if (!allowParallelInProgress && active > 1) {
                throw new Error('同一时刻最多只能有一个 in_progress 任务（除非允许并行）');
            }
        }
        seen.add(content);
        todos.push({ content, status });
    }
    const counts = {
        pending: todos.filter(t => t.status === 'pending').length,
        inProgress: todos.filter(t => t.status === 'in_progress').length,
        completed: todos.filter(t => t.status === 'completed').length,
    };
    return { todos, counts };
}

/** 从会话事件日志回放当前清单（最后一条 todo/write 快照，last-wins）。 */
export function replayTodos(session) {
    if (!session?.events) return [];
    let latest = null;
    for (const e of session.events) {
        if (e.type === SESSION_EVENTS.TODO_WRITE && Array.isArray(e.data?.todos)) {
            latest = e.data.todos;
        }
    }
    return latest ? latest.map(t => ({ content: String(t.content ?? ''), status: String(t.status || 'pending') })) : [];
}

export class TodoService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.allowParallelInProgress = config.allowParallelInProgress === true;
        ctx.service('todo', this);
    }

    /** 当前会话清单（事件回放，无写入时返回空数组）。 */
    current(session) {
        return replayTodos(session);
    }

    /**
     * 整体写入清单：规范化 → 追加 todo/write 事件 → 广播实时变更。
     * @returns {{todos:Array, counts:object}}
     */
    write(session, rawTodos) {
        if (!session) throw new Error('TodoService.write: 缺少 session');
        const { todos, counts } = normalizeTodos(rawTodos, { allowParallelInProgress: this.allowParallelInProgress });
        session.append(SESSION_EVENTS.TODO_WRITE, { todos, counts });
        this.ctx.emit(TODO_EVENTS.TODO_CHANGED, { session, todos, counts });
        // 主动触发持久化防抖保存（todo/write 虽走 session/event，但 persistence 已订阅该事件，
        // 这里无需额外处理；保留显式调用以兼容未订阅 session/event 的自定义后端）。
        try { this.ctx.getService?.('persistence')?.scheduleSave?.(session); } catch { /* 持久化可选 */ }
        return { todos, counts };
    }

    /** 按索引更新单个任务状态（UI 手动勾选 / 工具便捷操作），整体回写。 */
    setStatus(session, index, status) {
        const todos = this.current(session);
        const i = Number(index);
        if (!Number.isInteger(i) || i < 0 || i >= todos.length) {
            throw new Error(`todo 索引越界：${index}`);
        }
        if (!TODO_STATUSES.includes(status)) throw new Error(`非法状态：${status}`);
        todos[i] = { ...todos[i], status };
        return this.write(session, todos);
    }

    /** 清空清单（写入空快照，保留审计事件）。 */
    clear(session) {
        return this.write(session, []);
    }
}

/** 插件挂载函数。 */
export function todoPlugin(ctx, config) {
    return new TodoService(ctx, config);
}
