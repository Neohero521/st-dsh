// src/ui/commands.js
// 斜杠命令系统（语义参考 dsh packages/interaction/commands 与 client/ui-commands，MIT 精简）。
// 纯函数部分（解析/过滤/注册表工厂）无 DOM 依赖，便于 Node 单测；
// 命令的具体副作用通过 deps 注入（chatView / ctx / settings / appendSystem 等），
// 由 chat.js 在发送前拦截以「/」开头的输入并执行，不进入 LLM。
// 命令支持中英文别名（对齐官方 builtinCommandTokens 的 zh/en 双语拼写）。

import { parseStCallArgs } from '../dsh/st-host-read.js';
import { parseGoalCommand, renderGoalCommandResult, GoalError } from '../dsh/goal.js';
import { safeStringify } from '../dsh/safe-json.js';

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
 * 参数阶段枚举补全：输入形如 "/approve o"（正在输入第 1 个参数）时返回候选值。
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
    const { ctx, chatView, getSettings, saveSettings, appendSystem, refreshTodo, refreshGoal } = deps;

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
            name: 'goal',
            aliases: ['目标'],
            description: '查看/设定长期目标；/goal <目标> 新建，edit/pause/resume/complete/clear 管理当前目标',
            usage: '/goal [<目标>|edit <目标>|pause|resume|complete|clear]',
            params: [{
                name: 'action',
                values: ['edit', 'pause', 'resume', 'complete', 'clear'],
                labels: {
                    edit: '编辑目标描述（/goal edit <内容>）',
                    pause: '暂停当前目标',
                    resume: '恢复当前目标',
                    complete: '标记目标完成',
                    clear: '清除目标（保留审计）',
                },
                description: '目标操作（直接输入目标文本=新建）',
            }],
            run: (args, parsed) => {
                const session = ctx.sessions?.get?.(chatView.currentSessionId);
                if (!session) {
                    appendSystem('当前没有活动会话，请先发送一条消息创建会话后再使用 /goal。', 'warn');
                    return { handled: true };
                }
                const svc = ctx.goals;
                if (!svc) {
                    appendSystem('目标服务未挂载（检查设置中的 goalEnabled / goalToolEnabled）。', 'warn');
                    return { handled: true };
                }
                const raw = parsed?.args ?? (Array.isArray(args) ? args.join(' ') : '');
                const cmd = parseGoalCommand(raw);
                try {
                    if (cmd.kind === 'show') {
                        const view = svc.get(session);
                        appendSystem(renderGoalCommandResult('🎯 当前目标', view), 'info');
                        return { handled: true };
                    }
                    if (cmd.kind === 'invalid-edit') {
                        appendSystem('用法：/goal edit <新目标描述>（裸 /goal edit 无效）。', 'warn');
                        return { handled: true };
                    }
                    const current = svc.get(session);
                    const ref = current ? { id: current.id, revision: current.revision } : null;
                    const requireRef = () => {
                        if (!ref) throw new GoalError('当前没有目标，请先用 /goal <目标描述> 新建。', 'GOAL_NOT_FOUND');
                        return ref;
                    };
                    let view;
                    switch (cmd.kind) {
                        case 'create':
                            view = svc.create(session, { objective: cmd.objective });
                            break;
                        case 'edit':
                            view = svc.edit(session, requireRef(), { objective: cmd.objective });
                            break;
                        case 'pause':
                            view = svc.pause(session, requireRef());
                            break;
                        case 'resume':
                            view = svc.resume(session, requireRef());
                            break;
                        case 'complete':
                            view = svc.complete(session, requireRef());
                            break;
                        case 'clear':
                            if (!ref) {
                                appendSystem('当前没有目标可清除。', 'info');
                                return { handled: true };
                            }
                            svc.clear(session, ref);
                            appendSystem('🎯 目标已清除（保留审计记录，不再注入上下文）。', 'info');
                            refreshGoal?.();
                            return { handled: true };
                        default:
                            appendSystem('未知 /goal 子命令。可用：/goal、/goal <目标>、edit、pause、resume、complete、clear。', 'warn');
                            return { handled: true };
                    }
                    appendSystem(renderGoalCommandResult('🎯 目标已更新', view), 'info');
                    refreshGoal?.();
                } catch (err) {
                    appendSystem(`/goal 操作失败：${String(err?.message || err)}`, 'error');
                }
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
            description: '打开模型与生成设置（当前酒馆模型、单次生成上限 maxTokens）',
            usage: '/model',
            run: () => callView('openModelPicker'),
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
            name: 'plan',
            aliases: ['计划模式', '计划'],
            description: '计划模式：/plan 开启（仅规划不执行）；/plan off 关闭；/plan <内容> 开启并把该消息提交给 agent',
            usage: '/plan [off|消息]',
            run: (args) => callView('planCommand', args.join(' ')),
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
            description: '酒馆深度桥接：status/context/export/macro/tools/chat/chars/groups/regex/vars/gen/models/settings/slash/send/call（深度写：message_edit/chat_rename/character_write/api_source_switch/world_entry_write 等经 call 调用）',
            usage: '/st <status|context|export|macro|tools|chat|chars|groups|regex|vars|gen|models|settings|slash|send|call> ...',
            params: [{
                name: 'sub',
                values: ['status', 'context', 'export', 'macro', 'tools', 'chat', 'chars', 'groups', 'regex', 'vars', 'gen', 'models', 'settings', 'slash', 'send', 'call'],
                labels: {
                    status: '查看酒馆宿主状态快照',
                    context: '预览注入的酒馆最近聊天',
                    export: '导出酒馆当前聊天为 txt',
                    macro: '宏替换预览（只读）',
                    tools: '列出 st_* 宿主动作工具',
                    chat: '列出/搜索当前酒馆聊天消息（chat [find 关键词]）',
                    chars: '列出酒馆角色卡',
                    groups: '列出酒馆群聊',
                    regex: '列出全局/角色正则',
                    vars: '读取 MVU 变量（vars [local|global] [name]）',
                    gen: '查看生成/连接状态',
                    models: '查看当前模型与 API 源',
                    settings: '脱敏查看生成设置',
                    slash: '执行酒馆斜杠命令（高危·确认）',
                    send: '向酒馆主聊天追加消息（高危·确认）',
                    call: '通用调用任意 st_* 工具（call <工具名> [JSON 或 key=value 参数]，高危·确认）',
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
                            if (r?.ok) appendSystem(`已写入酒馆主聊天第 ${r.floor ?? (Number(r.index) + 1)} 楼（index=${r.index}）。`, 'info');
                            else appendSystem(`写入失败：${r?.message || r?.error}`, 'error');
                            return;
                        }
                        // ---- v0.14.0 只读子命令（low 工具，命令层直接执行） ----
                        if (sub === 'chat') {
                            if (rest[0] === 'find') {
                                const q = rest.slice(1).join(' ').trim();
                                if (!q) { appendSystem('用法：/st chat find <关键词>', 'warn'); return; }
                                const r = await chatView.callStTool?.('st_chat_search', { query: q, limit: 20 });
                                if (!r?.ok) { appendSystem(`搜索失败：${r?.message || r?.error}`, 'warn'); return; }
                                if (!r.count) { appendSystem(`未找到包含「${q}」的消息。`, 'info'); return; }
                                appendSystem(`命中 ${r.count} 条：\n${r.matches.map((m) => `#${m.id} [${m.role}/${m.name}] ${m.snippet}`).join('\n')}`, 'info');
                                return;
                            }
                            const n = parseInt(rest[0], 10) || 20;
                            const r = await chatView.callStTool?.('st_chat_list', { limit: n });
                            if (!r?.ok) { appendSystem(`读取聊天失败：${r?.message || r?.error}`, 'warn'); return; }
                            appendSystem(`当前聊天最近 ${r.count}/${r.total} 条：\n${r.messages.map((m) => `#${m.id} [${m.role}/${m.name}] ${m.preview}`).join('\n')}`, 'info');
                            return;
                        }
                        if (sub === 'chars') {
                            const r = await chatView.callStTool?.('st_character_list', { limit: 100 });
                            if (!r?.ok) { appendSystem(`读取角色失败：${r?.message || r?.error}`, 'warn'); return; }
                            appendSystem(`角色卡（${r.count}）：\n${r.characters.map((c) => `#${c.id} ${c.name}${c.title ? `（${c.title}）` : ''}`).join('\n')}`, 'info');
                            return;
                        }
                        if (sub === 'groups') {
                            const r = await chatView.callStTool?.('st_group_list', { limit: 100 });
                            if (!r?.ok) { appendSystem(`读取群聊失败：${r?.message || r?.error}`, 'warn'); return; }
                            appendSystem(`群聊（${r.count}）：\n${r.groups.map((g) => `#${g.id} ${g.name}（成员 ${g.memberCount}，聊天 ${g.chatCount}）`).join('\n')}`, 'info');
                            return;
                        }
                        if (sub === 'regex') {
                            const r = await chatView.callStTool?.('st_regex_list', {});
                            if (!r?.ok) { appendSystem(`读取正则失败：${r?.message || r?.error}`, 'warn'); return; }
                            const fmt = (x) => `[${x.scope}] ${x.name}${x.disabled ? '（已禁用）' : ''}`;
                            appendSystem(`正则脚本共 ${r.total} 条：\n全局：\n${(r.global || []).map(fmt).join('\n') || '（无）'}\n角色级：\n${(r.character || []).map(fmt).join('\n') || '（无）'}`, 'info');
                            return;
                        }
                        if (sub === 'vars') {
                            const scope = rest[0] === 'global' ? 'global' : 'local';
                            const name = rest[1] ? rest.slice(1).join(' ') : '';
                            const r = await chatView.callStTool?.('st_mvu_read', { scope, name: name || undefined });
                            if (!r?.ok) { appendSystem(`读取变量失败：${r?.message || r?.error}`, 'warn'); return; }
                            if (name) {
                                appendSystem(`${scope} 变量「${name}」：${r.found ? safeStringify(r.value) : '（不存在）'}`, 'info');
                            } else {
                                const entries = Object.entries(r.variables || {});
                                appendSystem(`${scope} 变量（${r.count}）：\n${entries.map(([k, v]) => `${k} = ${typeof v === 'object' ? safeStringify(v) : String(v)}`).join('\n') || '（空）'}`, 'info');
                            }
                            return;
                        }
                        if (sub === 'gen') {
                            const r = await chatView.callStTool?.('st_generation_status', {});
                            if (!r?.ok) { appendSystem(`读取生成状态失败：${r?.message || r?.error}`, 'warn'); return; }
                            appendSystem([
                                `API / 模型：${r.mainApi || '—'} / ${r.model || '—'}`,
                                `在线状态：${r.onlineStatus || '—'}；生成中：${r.generating ? '是' : '否'}`,
                                `角色 #${r.characterId ?? '—'}；群 #${r.groupId ?? '—'}；聊天 ${r.chatId ?? '—'}；消息 ${r.messageCount} 条`,
                            ].join('\n'), 'info');
                            return;
                        }
                        if (sub === 'models') {
                            const r = await chatView.callStTool?.('st_model_list', {});
                            if (!r?.ok) { appendSystem(`读取模型失败：${r?.message || r?.error}`, 'warn'); return; }
                            appendSystem(`当前 API：${r.mainApi || '—'}；当前模型：${r.currentModel || '—'}；来源：${r.chatCompletionSource || '—'}\n已注册 API 源：${(r.apiSources || []).join('、') || '（无）'}`, 'info');
                            return;
                        }
                        if (sub === 'settings') {
                            const r = await chatView.callStTool?.('st_settings_read', {});
                            if (!r?.ok) { appendSystem(`读取设置失败：${r?.message || r?.error}`, 'warn'); return; }
                            const fmt = (g) => Object.entries(g || {}).map(([k, v]) => `${k}=${typeof v === 'object' ? safeStringify(v) : String(v)}`).join(', ') || '（无白名单字段）';
                            appendSystem(`聊天设置：${fmt(r.chat)}\n文本设置：${fmt(r.text)}\n高级设置：${fmt(r.power)}`, 'info');
                            return;
                        }
                        if (sub === 'call') {
                            const toolName = (rest[0] || '').replace(/^st_/, '');
                            const fullName = toolName ? `st_${toolName}` : '';
                            if (!fullName || !ctx.tools?.get?.(fullName)) {
                                appendSystem('用法：/st call <st_工具名> [参数]，支持 JSON 对象（/st call st_chat_list {"limit":10}）或 key=value（/st call st_world_entry_list book=书名 limit=20）', 'warn');
                                return;
                            }
                            let args = {};
                            if (rest[1]) {
                                const parsed = parseStCallArgs(rest.slice(1).join(' '));
                                if (!parsed.ok) {
                                    appendSystem(`参数解析失败：${parsed.error} 支持 JSON 对象（{"k":"v"}）或 key=value（k=v）。`, 'warn');
                                    return;
                                }
                                args = parsed.args;
                            }
                            const tool = ctx.tools.get(fullName);
                            if (tool.risk === 'high') {
                                const ok = typeof window !== 'undefined' && window.confirm
                                    ? window.confirm(`将调用高危工具 ${fullName}，参数：${safeStringify(args).slice(0, 300)}。确认执行？`)
                                    : true;
                                if (!ok) { appendSystem('已取消调用。', 'warn'); return; }
                            }
                            const r = await chatView.callStTool?.(fullName, args);
                            if (r?.ok) appendSystem(`工具 ${fullName} 返回：\n${safeStringify(r, 2).slice(0, 2000)}`, 'info');
                            else appendSystem(`工具 ${fullName} 失败 [${r?.error || 'ERROR'}]：${r?.message || r?.error || '未知'}`, 'error');
                            return;
                        }
                        appendSystem(`未知 /st 子命令「${sub}」。可用：status context export macro tools chat chars groups regex vars gen models settings slash send call。深度写工具（st_message_edit/st_chat_rename/st_character_write/st_character_create/st_api_source_switch/st_world_entry_list/st_world_info_entry_write/st_world_book_create/st_settings_write）请用 /st call <工具名> [JSON 或 key=value] 调用；不确定斜杠命令名时让 agent 调用 st_slash_commands 检索。`, 'warn');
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
