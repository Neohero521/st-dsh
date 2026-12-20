// src/ui/mentions.js
// 作曲家 @ 引用（语义参考 dsh composer mention / reference，MIT 精简浏览器移植）。
// 数据源（运行在酒馆内，经 window.SillyTavern.getContext() 读取，均做容错）：
//   - 角色卡：ctx.characters（数组，元素含 name/description/personality/scenario/first_mes）
//   - 世界书：ctx.getWorldInfoNames() 书名列表 + ctx.loadWorldInfo(name) 条目（entries 为 uid→entry map 或数组）
// 纯函数部分（归一化/过滤/光标 token/标记解析/序列化/注入拼装）无 DOM 依赖，便于 Node 单测；
// 仅 loadMentionSources / resolveMentions 接触宿主异步 API。

/** 归一化角色卡列表（同步、容错）。 */
export function normalizeCharacterSources(characters) {
    if (!Array.isArray(characters)) return [];
    return characters
        .filter(c => c && typeof c === 'object')
        .map((c, i) => ({
            kind: 'character',
            id: `char_${c.avatar || c.name || i}`,
            name: String(c.name || `角色 ${i + 1}`),
            subtitle: '角色卡',
            description: String(c.description || ''),
            personality: String(c.personality || ''),
            scenario: String(c.scenario || ''),
            firstMes: String(c.first_mes || c.firstMes || ''),
            avatar: c.avatar || '',
        }));
}

/** 归一化世界书书名列表（同步）。 */
export function normalizeWorldBookSources(names) {
    if (!Array.isArray(names)) return [];
    return names
        .filter(n => n != null && String(n).trim())
        .map(n => ({
            kind: 'worldbook',
            id: `wb_${String(n)}`,
            name: String(n),
            subtitle: '世界书',
        }));
}

/** 归一化历史会话源（P1-5 跨会话 @引用）。 */
export function normalizeSessionSources(sessions) {
    if (!Array.isArray(sessions)) return [];
    return sessions
        .filter(s => s && s.id)
        .map(s => ({
            kind: 'session',
            id: `sess_${s.id}`,
            sessionId: String(s.id),
            name: String(s.title || '未命名会话'),
            subtitle: '历史会话',
            preview: String(s.preview || ''),
            updatedAt: s.updatedAt || null,
        }));
}

/** 合并角色卡 + 世界书 + 历史会话源。 */
export function combineMentionSources(characters, worldNames, sessions) {
    return [
        ...normalizeCharacterSources(characters),
        ...normalizeWorldBookSources(worldNames),
        ...normalizeSessionSources(sessions),
    ];
}

/** 按名称/副标题模糊过滤，角色卡优先，限制数量。 */
export function filterMentionSources(sources, query = '', limit = 20) {
    const q = String(query || '').trim().toLowerCase();
    const list = Array.isArray(sources) ? sources : [];
    const matched = q
        ? list.filter(s =>
            String(s.name || '').toLowerCase().includes(q) ||
            String(s.subtitle || '').toLowerCase().includes(q))
        : list;
    const rank = s => (s.kind === 'character' ? 0 : s.kind === 'worldbook' ? 1 : 2);
    return matched
        .slice()
        .sort((a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name), 'zh'))
        .slice(0, limit);
}

/**
 * 检测光标前的 @ 触发 token（光标假定在输入末尾；匹配 @ 后接中英文/数字/连字符，直到空白或末尾）。
 * @returns {{query:string, atIndex:number, tokenStart:number, tokenEnd:number}|null}
 */
export function detectMentionToken(text, caret = null) {
    const value = String(text ?? '');
    const pos = caret == null ? value.length : Math.max(0, Math.min(Number(caret) || 0, value.length));
    const before = value.slice(0, pos);
    const m = before.match(/(?:^|[\s(（\[{])@([\w\u4e00-\u9fa5\-]*)$/);
    if (!m) return null;
    const query = m[1] || '';
    const atIndex = before.length - m[0].length + (m[0].startsWith('@') ? 0 : 1);
    return { query, atIndex, tokenStart: atIndex, tokenEnd: pos };
}

/** 把 @query 替换为选中源的方括号标记；世界书用 `@[世界书:书名]` 以区分同名角色。 */
export function mentionMarkerFor(source) {
    if (!source) return '';
    if (source.kind === 'worldbook') return `@[世界书:${source.name}]`;
    if (source.kind === 'session') return `@[会话:${source.name}]`;
    return `@[${source.name}]`;
}

/**
 * 在指定位置插入标记（替换 @query 片段）。
 * @returns {{text:string, caret:number}}
 */
export function insertMentionToken(text, token, marker) {
    const value = String(text ?? '');
    const start = token?.tokenStart ?? value.length;
    const end = token?.tokenEnd ?? value.length;
    const next = value.slice(0, start) + marker + ' ' + value.slice(end);
    return { text: next, caret: start + marker.length + 1 };
}

/** 解析文本中所有 @[名称] / @[世界书:名称] 标记。 */
export function parseMentionMarkers(text) {
    const out = [];
    const re = /@\[([^\]]+)\]/g;
    let m;
    while ((m = re.exec(String(text ?? ''))) !== null) {
        const raw = m[1].trim();
        const isWorld = raw.startsWith('世界书:');
        const isSession = raw.startsWith('会话:');
        out.push({
            raw,
            kind: isWorld ? 'worldbook' : isSession ? 'session' : 'character',
            name: isWorld ? raw.slice('世界书:'.length).trim() : isSession ? raw.slice('会话:'.length).trim() : raw,
            index: m.index,
            marker: m[0],
        });
    }
    return out;
}

function clip(text, max) {
    const s = String(text ?? '').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 角色卡序列化为可注入 prompt 的资料块。 */
export function serializeCharacterSource(source) {
    const parts = [`【角色卡：${source.name}】`];
    if (source.description) parts.push(`设定：${clip(source.description, 2000)}`);
    if (source.personality) parts.push(`性格：${clip(source.personality, 1200)}`);
    if (source.scenario) parts.push(`场景：${clip(source.scenario, 1200)}`);
    if (source.firstMes) parts.push(`首条消息：${clip(source.firstMes, 800)}`);
    return parts.join('\n');
}

/** 世界书条目（entries 为对象 map 或数组）归一化为 {name,content}[]。 */
export function normalizeWorldEntries(entries) {
    if (Array.isArray(entries)) {
        return entries.map((e, i) => ({
            name: String(e?.comment || e?.key?.[0] || e?.uid || `条目 ${i + 1}`),
            content: String(e?.content ?? ''),
        })).filter(e => e.content.trim());
    }
    if (entries && typeof entries === 'object') {
        return Object.values(entries).map((e, i) => ({
            name: String(e?.comment || (Array.isArray(e?.key) ? e.key[0] : e?.key) || e?.uid || `条目 ${i + 1}`),
            content: String(e?.content ?? ''),
        })).filter(e => e.content.trim());
    }
    return [];
}

/** 世界书序列化为资料块（条目总长度封顶，避免撑爆上下文）。 */
export function serializeWorldBookSource(bookName, entries) {
    const items = normalizeWorldEntries(entries);
    const body = items
        .map(e => `### ${e.name}\n${clip(e.content, 1500)}`)
        .join('\n\n');
    return `【世界书：${bookName}】\n${clip(body, 12000)}`;
}

/** 把已解析引用块拼成注入 system 消息的文本。 */
export function buildMentionInjection(blocks = []) {
    if (!blocks.length) return '';
    const body = blocks.map((b, i) => `--- 引用 ${i + 1} ---\n${b.content}`).join('\n\n');
    return `以下是用户通过 @ 引用的酒馆资料，请在回答时参考（引用内容仅作上下文，不要原样复述）：\n\n${body}`;
}

/**
 * 从宿主读取 @ 候选源（角色卡 + 世界书名）。宿主缺失时返回空数组，不抛异常。
 * @param {object} [host] 默认为 window.SillyTavern.getContext()
 */
export function loadMentionSources(host) {
    let ctx = host;
    if (!ctx && typeof window !== 'undefined') {
        try { ctx = window.SillyTavern?.getContext?.() || window.getContext?.() || null; } catch { ctx = null; }
    }
    if (!ctx) return [];
    const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
    let worldNames = [];
    try {
        worldNames = typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : (Array.isArray(ctx.world_names) ? ctx.world_names : []);
    } catch { worldNames = []; }
    return combineMentionSources(characters, worldNames);
}

/**
 * 发送前解析文本中的 @ 标记：匹配候选源，世界书异步加载条目，生成注入块。
 * 未匹配到的标记原样保留（不阻断发送）。
 * @returns {Promise<{text:string, blocks:Array<{kind:string,name:string,content:string}>}>}
 */
export async function resolveMentions(text, sources = [], host = null, deps = {}) {
    const markers = parseMentionMarkers(text);
    if (!markers.length) return { text: String(text ?? ''), blocks: [] };
    let ctx = host;
    if (!ctx && typeof window !== 'undefined') {
        try { ctx = window.SillyTavern?.getContext?.() || window.getContext?.() || null; } catch { ctx = null; }
    }
    const sessionQuery = deps?.sessionQuery || null;
    const blocks = [];
    for (const marker of markers) {
        const source = sources.find(s => s.kind === marker.kind && s.name === marker.name);
        if (!source) continue;
        try {
            if (source.kind === 'character') {
                blocks.push({ kind: 'character', name: source.name, content: serializeCharacterSource(source) });
            } else if (source.kind === 'worldbook') {
                let entries = null;
                if (ctx && typeof ctx.loadWorldInfo === 'function') {
                    const book = await ctx.loadWorldInfo(source.name);
                    entries = book?.entries ?? null;
                }
                blocks.push({ kind: 'worldbook', name: source.name, content: serializeWorldBookSource(source.name, entries) });
            } else if (source.kind === 'session') {
                // P1-5 跨会话引用：经 SessionQueryService 生成摘要/消息文本；服务缺失或会话不存在则跳过
                if (sessionQuery && typeof sessionQuery.referenceSession === 'function') {
                    const ref = sessionQuery.referenceSession(source.sessionId, {
                        mode: 'summary',
                        limit: deps.sessionReferenceLimit || 12,
                        maxChars: deps.sessionReferenceMaxChars || 6000,
                    });
                    if (ref && ref.text) {
                        blocks.push({ kind: 'session', name: source.name, content: ref.text });
                    }
                }
            }
        } catch {
            // 单个引用加载失败不阻断发送，跳过该块
        }
    }
    return { text: String(text ?? ''), blocks };
}
