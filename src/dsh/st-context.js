// src/dsh/st-context.js
// 酒馆宿主上下文只读桥接（v0.12.0「深度桥接」）。
// 职责：从 SillyTavern getContext() 只读抽取当前角色 / 最近聊天 / 世界书 / 宏，
// 序列化为可注入 generateRaw 的 system 上下文块与最近消息，让 dsh 真正基于当前酒馆设定生成。
// 设计原则：
//   1) 纯函数（serialize*/build*）不碰 window，Node 单测可直接跑；
//   2) 宿主适配（getStHost/readStSnapshot/loadActiveWorldBooks）全部可选链 + try/catch，
//      宿主缺失或字段异常时降级为空，绝不抛断 agent turn；
//   3) 只读：本模块不写酒馆 chat / 不执行命令（写操作在 src/tools/st-host.js，且走审批）。

/** 安全取酒馆宿主 context；优先显式传入，其次 window.SillyTavern.getContext。 */
export function getStHost(host = null) {
    if (host && typeof host === 'object') return host;
    try {
        if (typeof window !== 'undefined' && window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
            return window.SillyTavern.getContext();
        }
        if (typeof globalThis !== 'undefined' && globalThis.SillyTavern && typeof globalThis.SillyTavern.getContext === 'function') {
            return globalThis.SillyTavern.getContext();
        }
    } catch {
        /* 宿主未就绪 */
    }
    return null;
}

/** 截断到 maxChars，超长加省略号；非字符串安全转字符串。 */
export function truncateChars(value, maxChars = 4000) {
    const s = String(value ?? '');
    const n = Math.max(0, Number(maxChars) || 0);
    if (n === 0) return '';
    if (s.length <= n) return s;
    return `${s.slice(0, n)}…`;
}

/** 从角色对象抽取标准化字段，兼容 v1（顶层）与 v2（data.*）卡。 */
export function pickCharacterFields(character) {
    if (!character || typeof character !== 'object') return null;
    const data = character.data && typeof character.data === 'object' ? character.data : {};
    const pick = (...keys) => {
        for (const k of keys) {
            const v = character[k] ?? data[k];
            if (typeof v === 'string' && v.trim()) return v;
        }
        return '';
    };
    return {
        name: String(character.name ?? data.name ?? '').trim(),
        description: pick('description'),
        personality: pick('personality'),
        scenario: pick('scenario'),
        firstMes: pick('first_mes', 'firstMes'),
        mesExample: pick('mes_example', 'mesExample'),
        systemPrompt: pick('system_prompt', 'systemPrompt'),
        creatorNotes: pick('creator_notes', 'creatorNotes'),
    };
}

/** 序列化角色卡为可读文本块（空字段跳过，整体截断）。 */
export function serializeCharacterCard(character, { maxChars = 6000 } = {}) {
    const f = pickCharacterFields(character);
    if (!f || !f.name) return '';
    const lines = [`【当前角色：${f.name}】`];
    if (f.description) lines.push(`[角色描述]\n${f.description}`);
    if (f.personality) lines.push(`[性格]\n${f.personality}`);
    if (f.scenario) lines.push(`[场景]\n${f.scenario}`);
    if (f.systemPrompt) lines.push(`[角色系统提示]\n${f.systemPrompt}`);
    if (f.mesExample) lines.push(`[对话示例]\n${f.mesExample}`);
    if (f.firstMes) lines.push(`[开场白]\n${f.firstMes}`);
    if (f.creatorNotes) lines.push(`[创作者备注]\n${f.creatorNotes}`);
    return truncateChars(lines.join('\n\n'), maxChars);
}

/**
 * 把酒馆 chat 数组映射为最近对话文本（只读）。
 * @param {Array} chat 酒馆 chat（{is_user,name,mes,is_system,...}）
 * @param {object} opts {recent=12, maxCharsPerMessage=1200, substitute=false, host=null}
 * @returns {Array<{role:string,content:string}>} 供 generateRaw prompt 注入的消息
 */
export function serializeChatTail(chat, { recent = 12, maxCharsPerMessage = 1200, substitute = false, host = null } = {}) {
    if (!Array.isArray(chat) || chat.length === 0) return [];
    const n = Math.max(1, Number(recent) || 12);
    const tail = chat.slice(-n);
    const out = [];
    for (const m of tail) {
        if (!m || typeof m !== 'object') continue;
        if (m.is_system || m.isSystem) continue; // 跳过酒馆系统/元消息
        let text = String(m.mes ?? m.message ?? '');
        if (!text.trim()) continue;
        if (substitute && host && typeof host.substituteParams === 'function') {
            try {
                const replaced = host.substituteParams(text, {});
                if (typeof replaced === 'string' && replaced) text = replaced;
            } catch {
                /* 宏替换失败保留原文 */
            }
        }
        text = truncateChars(text, maxCharsPerMessage);
        const role = m.is_user ? 'user' : 'assistant';
        const name = typeof m.name === 'string' && m.name ? m.name : (m.is_user ? '用户' : '助手');
        out.push({ role, content: `${name}：${text}` });
    }
    return out;
}

/** 读取当前激活世界书名称（容错：chatMetadata / 角色扩展 / 显式列表）。 */
export function inferActiveWorldBookNames(host, character) {
    const names = new Set();
    const push = (v) => {
        if (!v) return;
        if (typeof v === 'string' && v.trim()) names.add(v.trim());
        else if (Array.isArray(v)) v.forEach((x) => { if (typeof x === 'string' && x.trim()) names.add(x.trim()); });
    };
    try {
        push(host?.chatMetadata?.world_info);
        push(host?.chatMetadata?.worldInfo);
        const data = character?.data && typeof character.data === 'object' ? character.data : {};
        push(character?.world_info);
        push(data?.extensions?.world_info);
        push(data?.world_info);
    } catch { /* ignore */ }
    return [...names];
}

/**
 * 加载指定世界书条目并序列化为文本（只读，单本失败不阻断）。
 * @returns {Promise<string>} 世界书文本块（可能为空串）
 */
export async function serializeWorldBooks(host, names, { maxCharsPerBook = 3000 } = {}) {
    if (!host || typeof host.loadWorldInfo !== 'function' || !Array.isArray(names) || names.length === 0) return '';
    const blocks = [];
    for (const name of names) {
        try {
            const book = await host.loadWorldInfo(name);
            const entries = book?.entries;
            if (!entries || typeof entries !== 'object') continue;
            const list = Array.isArray(entries) ? entries : Object.values(entries);
            const active = list.filter((e) => e && (e.enabled !== false));
            if (active.length === 0) continue;
            const body = active
                .map((e) => {
                    const key = e.key || e.keys ? `[${[].concat(e.key || e.keys).join(',')}]` : '';
                    const content = String(e.content ?? '').trim();
                    return content ? `${key} ${content}`.trim() : '';
                })
                .filter(Boolean)
                .join('\n');
            if (body) blocks.push(`【世界书：${name}】\n${truncateChars(body, maxCharsPerBook)}`);
        } catch {
            /* 单本世界书加载失败跳过 */
        }
    }
    return blocks.join('\n\n');
}

/** 只读快照：供状态面板与 st_get_context 工具使用。 */
export function readStSnapshot(host) {
    const h = getStHost(host);
    if (!h) {
        return { available: false, reason: 'ST_HOST_UNAVAILABLE' };
    }
    const character = Array.isArray(h.characters) ? h.characters[h.characterId] : null;
    const charFields = pickCharacterFields(character);
    let chatLength = 0;
    try { chatLength = Array.isArray(h.chat) ? h.chat.length : 0; } catch { chatLength = 0; }
    let worldNames = [];
    try {
        worldNames = typeof h.getWorldInfoNames === 'function' ? h.getWorldInfoNames() : (Array.isArray(h.world_names) ? h.world_names : []);
    } catch { worldNames = []; }
    let model = '';
    try { model = typeof h.getChatCompletionModel === 'function' ? String(h.getChatCompletionModel() || '') : ''; } catch { model = ''; }
    return {
        available: true,
        model,
        mainApi: String(h.mainApi ?? ''),
        onlineStatus: String(h.onlineStatus ?? ''),
        characterName: charFields?.name || '',
        characterId: h.characterId ?? null,
        groupId: h.groupId ?? null,
        groupName: h.groupId && Array.isArray(h.groups) ? (h.groups.find((g) => g.id === h.groupId)?.name || '') : '',
        name1: String(h.name1 ?? ''),
        name2: String(h.name2 ?? ''),
        chatId: h.getCurrentChatId?.() ?? h.chatId ?? null,
        chatLength,
        worldNames: Array.isArray(worldNames) ? worldNames : [],
        activeWorldBooks: inferActiveWorldBookNames(h, character),
        maxContext: Number(h.maxContext) || 0,
    };
}

/**
 * 高层入口：按设置组装注入给 generateRaw 的上下文。
 * @param {object} host 宿主 context（可空，空则返回空注入）
 * @param {object} settings {stInjectContext,stContextRecent,stInjectCharacter,stInjectWorldInfo,stSubstituteMacros,stContextMaxChars}
 * @returns {Promise<{systemPromptAddition:string, recentMessages:Array, snapshot:object}>}
 */
export async function buildStInjection(host, settings = {}) {
    const h = getStHost(host);
    const empty = { systemPromptAddition: '', recentMessages: [], snapshot: readStSnapshot(h) };
    if (!h || settings.stInjectContext === false) return empty;

    const snapshot = readStSnapshot(h);
    const character = Array.isArray(h.characters) ? h.characters[h.characterId] : null;
    const parts = [];

    if (settings.stInjectCharacter !== false) {
        const card = serializeCharacterCard(character, { maxChars: Number(settings.stContextMaxChars) || 6000 });
        if (card) parts.push(card);
    }

    if (settings.stInjectWorldInfo !== false) {
        const names = inferActiveWorldBookNames(h, character);
        if (names.length > 0) {
            const wb = await serializeWorldBooks(h, names, { maxCharsPerBook: Number(settings.stContextMaxChars) || 3000 });
            if (wb) parts.push(wb);
        }
    }

    // recent=0 显式表示不注入最近聊天；非法/缺省回退 12。
    const recentRaw = Number(settings.stContextRecent);
    const recent = Number.isFinite(recentRaw) && recentRaw >= 0 ? recentRaw : 12;
    const recentMessages = recent > 0 ? serializeChatTail(h.chat, {
        recent,
        maxCharsPerMessage: 1200,
        substitute: settings.stSubstituteMacros !== false,
        host: h,
    }) : [];

    // 最近聊天以「酒馆近期对话」块放进 system，避免与 agent 自身 messages 角色冲突；
    // 同时返回结构化 recentMessages 供需要时插入 prompt 数组。
    if (recentMessages.length > 0) {
        const tail = recentMessages.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content.replace(/^[^：]+：/, '')}`).join('\n');
        parts.push(`【酒馆当前聊天最近 ${recentMessages.length} 条（仅供理解上下文，不要原样复述）】\n${truncateChars(tail, Number(settings.stContextMaxChars) || 6000)}`);
    }

    const systemPromptAddition = parts.length
        ? `以下是 SillyTavern 酒馆当前宿主上下文（只读注入，用于贴合当前角色/世界书/聊天）：\n\n${parts.join('\n\n')}`
        : '';

    return { systemPromptAddition, recentMessages, snapshot };
}
