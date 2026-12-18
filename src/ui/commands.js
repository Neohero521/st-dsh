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

/**
 * 参数阶段枚举补全：输入形如 "/model d"（正在输入第 1 个参数）时返回候选值。
 * 与 commandArgHint（仅 usage 文本提示）互补：本函数给出可点选 / Tab 补全的枚举候选。
 * 光标假定在输入末尾（composer 仅在 input 事件触发，不处理中间光标）。
 * @param {string} query 输入框当前文本
 * @param {Array<{name:string,aliases?:string[],params?:Array}>} commands
 * @returns {{command:object, rawName:string, paramIndex:number, token:string, committedArgs:string[], candidates:Array<{value:string,label:string,description:string}>}|null}
 */
export function matchCommandParams(query, commands) {
    const text = String(query ?? '');
    if (!text.startsWith('/')) return null;
    const body = text.slice(1);
    const space = body.search(/\s/);
    if (space === -1) return null; // 仍在命令名阶段，交给 matchCommands
    const rawName = body.slice(0, space);
    const name = rawName.toLowerCase();
    const cmd = commands.find((c) => {
        const names = [c.name, ...(c.aliases || [])].map((n) => String(n).toLowerCase());
        return names.includes(name);
    });
    if (!cmd || !Array.isArray(cmd.params) || !cmd.params.length) return null;

    const trailingSpace = /\s$/.test(body);
    const tokens = body.slice(space + 1).split(/\s+/).filter(Boolean);
    let paramIndex;
    let token;
    let committedArgs;
    if (trailingSpace) {
        // 尾空格：已输入参数均为已完成，当前参数为空 token
        paramIndex = tokens.length;
        token = '';
        committedArgs = tokens;
    } else {
        if (!tokens.length) return null;
        // 无尾空格：最后一个 token 是正在输入的参数
        paramIndex = tokens.length - 1;
        token = tokens[tokens.length - 1];
        committedArgs = tokens.slice(0, -1);
    }
    const param = cmd.params[paramIndex];
    if (!param) return null;
    const prefix = token.toLowerCase();
    const candidates = (param.values || [])
        .filter((v) => String(v).toLowerCase().startsWith(prefix))
        .map((v) => ({
            value: String(v),
            label: param.labels?.[v] || String(v),
            description: param.description || '',
        }));
    if (!candidates.length) return null;
    // 已完整输入且唯一匹配时不再弹层，避免打扰
    if (candidates.length === 1 && candidates[0].value.toLowerCase() === token.toLowerCase()) return null;
    return { command: cmd, rawName, paramIndex, token, committedArgs, candidates };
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
            params: [{
                name: 'action',
                values: ['clear'],
                labels: { clear: '清空任务清单' },
                description: '清单操作',
            }],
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
            params: [{
                name: 'mode',
                values: ['on', 'off'],
                labels: { on: '自动批准低危工具', off: '中高危需手动审批' },
                description: '低危工具自动批准开关',
            }],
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
            params: [{
                name: 'provider',
                values: ['demo', 'st'],
                labels: { demo: '离线 Demo（内置演示工具）', st: '酒馆真实模型（generateRaw）' },
                description: '生成后端',
            }],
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
            description: '压缩当前会话历史为摘要（保留最近消息，旧事件摘要注入模型上下文）',
            usage: '/compact',
            run: () => callView('compactCurrent'),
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
            params: [{
                name: 'format',
                values: ['md', 'json'],
                labels: { md: 'Markdown', json: 'JSON' },
                description: '导出格式',
            }],
            run: (args) => callView('exportCurrent', (args[0] || 'md').toLowerCase()),
        },
        {
            name: 'queue',
            aliases: ['队列', '发送队列'],
            description: '查看发送队列；/queue clear 清空待发消息',
            usage: '/queue [clear]',
            params: [{
                name: 'action',
                values: ['clear'],
                labels: { clear: '清空队列' },
                description: '队列操作',
            }],
            run: (args) => {
                if ((args[0] || '').toLowerCase() === 'clear') {
                    return callView('clearQueueCurrent');
                }
                return callView('showQueue');
            },
        },
        {
            name: 'st',
            aliases: ['酒馆', '宿主'],
            description: '酒馆深度桥接：status/context/export/macro/tools/slash/send',
            usage: '/st <status|context|export|macro|tools|slash|send> ...',
            params: [{
                name: 'sub',
                values: ['status', 'context', 'export', 'macro', 'tools', 'slash', 'send'],
                labels: {
                    status: '查看酒馆宿主状态快照',
                    context: '预览注入的酒馆最近聊天',
                    export: '导出酒馆当前聊天为 txt',
                    macro: '宏替换预览（只读）',
                    tools: '列出 st_* 宿主动作工具',
                    slash: '执行酒馆斜杠命令（高危·确认）',
                    send: '向酒馆主聊天追加消息（高危·确认）',
                },
                description: '酒馆桥接子命令',
            }],
            run: (args) => {
                // execute 为同步契约；异步宿主调用在 IIFE 内完成并回写系统消息。
                const sub = (args[0] || 'status').toLowerCase();
                const rest = args.slice(1);
                const joinRest = () => rest.join(' ');
                (async () => {
                    try {
                        if (sub === 'status') {
                            const r = await chatView.stStatus?.();
                            if (!r) { appendSystem('酒馆状态接口未就绪（chatView.stStatus 缺失，请重启酒馆让扩展完整加载）。', 'warn'); return; }
                            if (!r.ok) { appendSystem(`酒馆状态不可用：${r.message || r.error || '未知'}`, 'warn'); return; }
                            const s = r.snapshot || {};
                            const b = r.bridge || {};
                            appendSystem([
                                `酒馆宿主：${s.available ? '已连接' : '未连接'}`,
                                `角色：${s.characterName || '—'}（ID ${s.characterId ?? '—'}）`,
                                `模型 / API：${s.model || '—'} / ${s.mainApi || '—'}`,
                                `聊天消息：${s.chatLength ?? 0} 条；聊天 ID：${s.chatId ?? '—'}`,
                                `激活世界书：${(s.activeWorldBooks || []).join('、') || '—'}`,
                                `事件桥接：${b.available ? '运行中' : '未运行'}${b.generating ? '（酒馆生成中）' : ''}；事件计数 ${b.eventCount || 0}`,
                            ].join('\n'), 'info');
                            return;
                        }
                        if (sub === 'context') {
                            const n = parseInt(rest[0], 10) || 12;
                            const r = await chatView.stContextPreview?.(n);
                            if (!r?.ok) { appendSystem(`读取酒馆上下文失败：${r?.message || r?.error}`, 'warn'); return; }
                            if (!r.count) { appendSystem('酒馆最近聊天为空。', 'info'); return; }
                            const lines = r.messages.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content).slice(0, 200)}`);
                            appendSystem(`酒馆最近 ${r.count} 条消息（注入预览）：\n${lines.join('\n')}`, 'info');
                            return;
                        }
                        if (sub === 'export') {
                            const n = parseInt(rest[0], 10) || 20;
                            const r = chatView.stExportChat?.(n);
                            if (!r?.ok) appendSystem(`导出失败：${r?.message || r?.error}`, 'warn');
                            return;
                        }
                        if (sub === 'macro') {
                            const text = joinRest();
                            if (!text) { appendSystem('用法：/st macro <含宏文本>，例如 /st macro {{char}} 你好', 'warn'); return; }
                            const r = await chatView.stMacroPreview?.(text);
                            if (!r?.ok) { appendSystem(`宏替换失败：${r?.message || r?.error}`, 'warn'); return; }
                            appendSystem(`宏预览：\n输入：${r.input}\n输出：${r.output}`, 'info');
                            return;
                        }
                        if (sub === 'tools') {
                            const all = ctx.tools?.getAll?.() || [];
                            const st = all.filter((t) => String(t.name || '').startsWith('st_'));
                            if (!st.length) { appendSystem('未注册 st_* 工具（检查设置 stHostTools 是否开启）。', 'warn'); return; }
                            appendSystem(`酒馆工具（${st.length}）：\n${st.map((t) => `· ${t.name} [${t.risk || 'low'}] — ${String(t.description || '').slice(0, 70)}`).join('\n')}`, 'info');
                            return;
                        }
                        if (sub === 'slash') {
                            const command = (rest[0] || '').replace(/^\/+/, '');
                            const argStr = rest.slice(1).join(' ');
                            if (!command) { appendSystem('用法：/st slash <命令名> [参数]，例如 /st slash echo hello', 'warn'); return; }
                            const ok = typeof window !== 'undefined' && window.confirm
                                ? window.confirm(`将在酒馆执行斜杠命令 /${command}${argStr ? ` ${argStr}` : ''}，该操作会真实触发酒馆动作，确认执行？`)
                                : true;
                            if (!ok) { appendSystem('已取消执行。', 'warn'); return; }
                            const r = await chatView.callStTool?.('st_slash', { command, args: argStr });
                            if (r?.ok) appendSystem(`已执行 /${command}${argStr ? ` ${argStr}` : ''}${r.result != null ? `\n结果：${String(r.result).slice(0, 500)}` : ''}`, 'info');
                            else appendSystem(`命令执行失败：${r?.message || r?.error}`, 'error');
                            return;
                        }
                        if (sub === 'send') {
                            const text = joinRest();
                            if (!text) { appendSystem('用法：/st send <要写入酒馆主聊天的文本>', 'warn'); return; }
                            const preview = text.length > 60 ? `${text.slice(0, 60)}…` : text;
                            const ok = typeof window !== 'undefined' && window.confirm
                                ? window.confirm(`将向酒馆当前主聊天追加一条助手消息（${preview}），确认写入？`)
                                : true;
                            if (!ok) { appendSystem('已取消写入。', 'warn'); return; }
                            const r = await chatView.callStTool?.('st_send_message', { text, role: 'assistant' });
                            if (r?.ok) appendSystem('已写入酒馆主聊天。', 'info');
                            else appendSystem(`写入失败：${r?.message || r?.error}`, 'error');
                            return;
                        }
                        appendSystem(`未知 /st 子命令「${sub}」。可用：status context export macro tools slash send。`, 'warn');
                    } catch (err) {
                        appendSystem(`/st 执行异常：${String(err?.message || err)}`, 'error');
                    }
                })();
                return { handled: true };
            },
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
