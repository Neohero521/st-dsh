// src/ui/commands.js
// 斜杠命令系统（语义参考 dsh packages/interaction/commands 与 client/ui-commands，MIT 精简）。
// 纯函数部分（解析/过滤/注册表工厂）无 DOM 依赖，便于 Node 单测；
// 命令的具体副作用通过 deps 注入（chatView / ctx / settings / appendSystem 等），
// 由 chat.js 在发送前拦截以「/」开头的输入并执行，不进入 LLM。
// 命令支持中英文别名（对齐官方 builtinCommandTokens 的 zh/en 双语拼写）。

/**
 * 解析一行输入为命令。
 * @param {string} input
 * @returns {{name:string, rawName:string, args:string, argList:string[]}|null}
 */
export function parseCommand(input) {
    const text = String(input ?? '').trim();
    if (!text.startsWith('/')) return null;
    const body = text.slice(1).trim();
    if (!body) return null;
    const space = body.search(/\s/);
    const rawName = space === -1 ? body : body.slice(0, space);
    const args = space === -1 ? '' : body.slice(space + 1).trim();
    const name = rawName.toLowerCase();
    const argList = args ? args.split(/\s+/).filter(Boolean) : [];
    return { name, rawName, args, argList };
}

/**
 * 命令补全过滤：query 为输入框当前文本（可能是 "/to" 或 "/todo "）。
 * 仅在「正在输入命令名（无空格）」时返回候选；带参数后不弹命令补全。
 * @param {string} query
 * @param {Array<{name:string,aliases?:string[],description:string,usage?:string}>} commands
 */
export function matchCommands(query, commands) {
    const text = String(query ?? '');
    if (!text.startsWith('/')) return [];
    const body = text.slice(1);
    if (/\s/.test(body)) return []; // 已进入参数阶段
    const prefix = body.toLowerCase();
    if (!prefix) return commands;
    return commands.filter(cmd => {
        const names = [cmd.name, ...(cmd.aliases || [])].map(n => String(n).toLowerCase());
        return names.some(n => n.startsWith(prefix));
    });
}

/**
 * 参数阶段用法提示：输入形如 "/name arg"（已进入参数阶段）且命令存在、声明了 usage 时返回提示。
 * 与 matchCommands 互补：matchCommands 只负责「命令名前缀」候选，本函数负责「参数用法」提示行。
 * @param {string} query 输入框当前文本
 * @param {Array<{name:string,aliases?:string[],usage?:string,description?:string}>} commands
 * @returns {{command:object, usage:string, entered:string}|null}
 */
export function commandArgHint(query, commands) {
    const text = String(query ?? '');
    if (!text.startsWith('/')) return null;
    const body = text.slice(1);
    const space = body.search(/\s/);
    if (space === -1) return null; // 仍在命令名阶段，交给 matchCommands
    const name = body.slice(0, space).toLowerCase();
    const cmd = commands.find((c) => {
        const names = [c.name, ...(c.aliases || [])].map((n) => String(n).toLowerCase());
        return names.includes(name);
    });
    if (!cmd || !cmd.usage) return null;
    return { command: cmd, usage: cmd.usage, entered: body.slice(space + 1) };
}

/** 把命令注册表展开成补全候选（name + 别名）。 */
export function commandCatalog(registry) {
    return registry.list().map(c => ({
        name: c.name,
        aliases: c.aliases || [],
        description: c.description,
        usage: c.usage || '',
    }));
}

/**
 * 创建命令注册表。
 * @param {object} deps
 * @param {import('../dsh/context.js').Context} deps.ctx
 * @param {object} deps.chatView 对话视图句柄 { newSession, abortCurrentAgent, clearCurrentSession, currentSessionId }
 * @param {()=>object} deps.getSettings
 * @param {(patch:object)=>void} deps.saveSettings
 * @param {(text:string, tone?:string)=>void} deps.appendSystem 向消息流追加系统消息
 * @param {()=>void} [deps.refreshTodo] 刷新 Todo 面板
 * @returns {{list:Function, get:Function, execute:Function}}
 */
export function createCommandRegistry(deps) {
    const { ctx, chatView, getSettings, saveSettings, appendSystem, refreshTodo } = deps;

    /** 调用 chatView 可选方法并统一反馈；方法缺失（旧测试 mock）时静默不报错。 */
    function callView(method, ...args) {
        try {
            const result = chatView?.[method]?.(...args);
            if (result && typeof result === 'object' && result.message) {
                appendSystem(result.message, result.ok === false ? 'warn' : 'info');
            } else if (result === false) {
                appendSystem('操作未完成：可能没有当前会话或会话尚未保存。', 'warn');
            }
        } catch (err) {
            appendSystem(`操作失败：${String(err?.message || err)}`, 'error');
        }
        return { handled: true };
    }

    const commands = [
        {
            name: 'help',
            aliases: ['帮助', '?'],
            description: '显示所有可用斜杠命令',
            usage: '/help',
            run: () => {
                const lines = ['可用命令：'];
                for (const c of commands) {
                    const alias = c.aliases && c.aliases.length ? `（${c.aliases.join(' / ')}）` : '';
                    lines.push(`· /${c.name}${alias} — ${c.description}`);
                }
                appendSystem(lines.join('\n'), 'info');
                return { handled: true };
            },
        },
        {
            name: 'new',
            aliases: ['新建', '新会话'],
            description: '新建一个空白会话',
            usage: '/new',
            run: () => { chatView.newSession(); return { handled: true }; },
        },
        {
            name: 'clear',
            aliases: ['清空', '清除'],
            description: '清空当前会话的消息与任务清单（需确认）',
            usage: '/clear',
            run: () => {
                const ok = typeof window !== 'undefined' && window.confirm
                    ? window.confirm('确定清空当前会话的全部消息与任务清单吗？此操作不可恢复。')
                    : true;
                if (!ok) { appendSystem('已取消清空。', 'warn'); return { handled: true }; }
                chatView.clearCurrentSession?.();
                appendSystem('当前会话已清空。', 'info');
                return { handled: true };
            },
        },
        {
            name: 'todo',
            aliases: ['任务', '清单'],
            description: '查看当前任务清单；/todo clear 清空',
            usage: '/todo [clear]',
            run: (args) => {
                const session = ctx.sessions?.get?.(chatView.currentSessionId);
                if (args[0] === 'clear') {
                    if (session) ctx.todo?.clear(session);
                    refreshTodo?.();
                    appendSystem('任务清单已清空。', 'info');
                    return { handled: true };
                }
                const todos = session ? ctx.todo?.current(session) || [] : [];
                if (!todos.length) {
                    appendSystem('当前没有任务清单。让模型规划多步任务时会自动生成，或输入 /todo 查看。', 'info');
                    return { handled: true };
                }
                const mark = { pending: '⬜', in_progress: '🔄', completed: '✅' };
                const lines = todos.map((t, i) => `${mark[t.status] || '⬜'} ${i + 1}. ${t.content}（${t.status}）`);
                const done = todos.filter(t => t.status === 'completed').length;
                appendSystem(`任务清单（${done}/${todos.length} 完成）：\n${lines.join('\n')}`, 'info');
                return { handled: true };
            },
        },
        {
            name: 'tools',
            aliases: ['工具'],
            description: '列出已注册的内核工具与风险等级',
            usage: '/tools',
            run: () => {
                const tools = ctx.tools?.getAll?.() || [];
                if (!tools.length) { appendSystem('当前没有注册工具。', 'warn'); return { handled: true }; }
                const lines = tools.map(t => `· ${t.name} [${t.risk || 'low'}] — ${String(t.description || '').slice(0, 60)}`);
                appendSystem(`已注册工具（${tools.length}）：\n${lines.join('\n')}`, 'info');
                return { handled: true };
            },
        },
        {
            name: 'approve',
            aliases: ['审批', '权限'],
            description: '查看/切换低危工具自动批准（on/off）',
            usage: '/approve [on|off]',
            run: (args) => {
                const settings = getSettings();
                if (args[0] === 'on' || args[0] === 'off') {
                    settings.autoApproveLow = args[0] === 'on';
                    saveSettings?.();
                    appendSystem(`低危工具自动批准已${settings.autoApproveLow ? '开启' : '关闭'}。`, 'info');
                } else {
                    appendSystem(`当前低危工具自动批准：${settings.autoApproveLow ? '开启' : '关闭'}。用法：/approve on|off`, 'info');
                }
                return { handled: true };
            },
        },
        {
            name: 'model',
            aliases: ['模型'],
            description: '打开生成后端选择器；或直接切换 demo（离线）/ st（酒馆真实模型）',
            usage: '/model [demo|st]',
            run: (args) => {
                if (args[0] === 'demo' || args[0] === 'st') {
                    return callView('setProvider', args[0]);
                }
                // 无参：打开可视化选择器（弹层），并在系统消息里给出当前状态
                const settings = getSettings();
                appendSystem(`当前生成后端：${settings.useRealGenerate ? 'st（酒馆真实模型）' : 'demo（离线自检）'}。已打开选择器，也可直接输入 /model demo 或 /model st。`, 'info');
                return callView('openModelPicker');
            },
        },
        {
            name: 'regenerate',
            aliases: ['重新生成', '重发'],
            description: '基于上一条用户消息重新生成最后一条助手回复',
            usage: '/regenerate',
            run: () => callView('regenerateLast'),
        },
        {
            name: 'edit',
            aliases: ['编辑消息', '修改消息'],
            description: '编辑最后一条用户消息并重新发送',
            usage: '/edit',
            run: () => callView('editLastUser'),
        },
        {
            name: 'abort',
            aliases: ['中止', '停止'],
            description: '中止当前正在运行的 turn',
            usage: '/abort',
            run: () => { chatView.abortCurrentAgent?.(); return { handled: true }; },
        },
        {
            name: 'compact',
            aliases: ['压缩'],
            description: '查看当前会话规模（上下文压缩将在后续版本提供）',
            usage: '/compact',
            run: () => {
                const session = ctx.sessions?.get?.(chatView.currentSessionId);
                const count = session?.events?.length || 0;
                appendSystem(`当前会话共 ${count} 条事件。会话压缩（长上下文摘要/fork）将在后续版本提供。`, 'info');
                return { handled: true };
            },
        },
        {
            name: 'sessions',
            aliases: ['会话列表', '历史会话', '会话'],
            description: '打开会话管理抽屉（搜索/切换/重命名/置顶/归档/分叉/导出）',
            usage: '/sessions',
            run: () => callView('openSessions'),
        },
        {
            name: 'search',
            aliases: ['搜索会话', '查找会话'],
            description: '按标题或内容搜索历史会话',
            usage: '/search <关键词>',
            run: (args) => callView('searchSessions', args.join(' ')),
        },
        {
            name: 'rename',
            aliases: ['重命名'],
            description: '重命名当前会话；不带标题时打开重命名对话框',
            usage: '/rename <新标题>',
            run: (args) => {
                const title = args.join(' ').trim();
                if (!title) return callView('openRenameModal');
                return callView('renameCurrent', title);
            },
        },
        {
            name: 'pin',
            aliases: ['置顶'],
            description: '置顶当前会话（列表中排在最前）',
            usage: '/pin',
            run: () => callView('setPinCurrent', true),
        },
        {
            name: 'unpin',
            aliases: ['取消置顶'],
            description: '取消置顶当前会话',
            usage: '/unpin',
            run: () => callView('setPinCurrent', false),
        },
        {
            name: 'archive',
            aliases: ['归档'],
            description: '归档当前会话（从默认列表隐藏，可在抽屉中查看）',
            usage: '/archive',
            run: () => callView('setArchiveCurrent', true),
        },
        {
            name: 'unarchive',
            aliases: ['取消归档'],
            description: '取消归档当前会话',
            usage: '/unarchive',
            run: () => callView('setArchiveCurrent', false),
        },
        {
            name: 'fork',
            aliases: ['分叉', '复制会话', '另存副本'],
            description: '把当前会话复制为一个新会话（分叉，保留全部历史事件）',
            usage: '/fork [新标题]',
            run: (args) => callView('forkCurrent', args.join(' ')),
        },
        {
            name: 'export',
            aliases: ['导出'],
            description: '导出当前会话为 Markdown（默认）或 JSON 文件',
            usage: '/export [md|json]',
            run: (args) => callView('exportCurrent', (args[0] || 'md').toLowerCase()),
        },
    ];

    const byName = new Map();
    for (const c of commands) {
        byName.set(c.name.toLowerCase(), c);
        for (const alias of c.aliases || []) byName.set(String(alias).toLowerCase(), c);
    }

    return {
        list: () => commands,
        get: (name) => byName.get(String(name || '').toLowerCase()) || null,
        /**
         * 执行命令。
         * @param {string} input 原始输入
         * @returns {{handled:boolean, command?:object, error?:string}}
         */
        execute(input) {
            const parsed = parseCommand(input);
            if (!parsed) return { handled: false };
            const cmd = byName.get(parsed.name);
            if (!cmd) return { handled: false, unknown: true, name: parsed.name };
            try {
                const result = cmd.run(parsed.argList, parsed) || { handled: true };
                return { handled: true, command: cmd, ...result };
            } catch (err) {
                appendSystem(`命令 /${parsed.name} 执行失败：${String(err?.message || err)}`, 'error');
                return { handled: true, error: String(err?.message || err) };
            }
        },
    };
}
