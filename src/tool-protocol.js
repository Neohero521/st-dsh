// src/tool-protocol.js
// 纯函数工具调用协议解析：不依赖 SillyTavern 运行时，可直接 node --test。
// 支持的模型输出写法（容错优先，思路对齐 st-agent 的 parseToolCalls）：
//   1) <tool_call name="echo">{"text":"hi"}</tool_call>（双引号 / 单引号 / 裸 name）
//   2) <tool_call>{"name":"echo","arguments":{...}}</tool_call>（name 写在 JSON 里）
//   3) ```json {"name":"echo","arguments":{...}} ``` 代码块
// 解析出的调用交给 AgentLoop 校验：未知工具会作为错误观察回灌，而不是静默丢弃。

const TAG_TAB = ' \t\r\n';

export function tryJson(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { /* 再试修复版 */ }
    try { return JSON.parse(repairJson(raw)); } catch { return null; }
}

/**
 * 修复模型常见的「JSON 字符串里带裸换行/制表符」问题，只在字符串上下文内转义。
 */
export function repairJson(raw) {
    let out = '';
    let inString = false;
    let escaped = false;
    for (const ch of String(raw)) {
        if (escaped) { out += ch; escaped = false; continue; }
        if (ch === '\\') { out += ch; escaped = true; continue; }
        if (ch === '"') { inString = !inString; out += ch; continue; }
        if (inString) {
            if (ch === '\n') { out += '\\n'; continue; }
            if (ch === '\r') { continue; }
            if (ch === '\t') { out += '\\t'; continue; }
            if (ch < ' ') { out += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'); continue; }
        }
        out += ch;
    }
    return out;
}

/** 从开标签属性串里取 name，认 name="x" / name='x' / name=x 三种写法。 */
function pickName(attrs) {
    const low = String(attrs || '').toLowerCase();
    for (const q of ['"', "'"]) {
        let k = low.indexOf('name');
        while (k >= 0) {
            const before = k === 0 ? ' ' : low[k - 1];
            let p = k + 4;
            while (p < low.length && TAG_TAB.includes(low[p])) p++;
            if (TAG_TAB.includes(before) && low[p] === '=') {
                p++;
                while (p < low.length && TAG_TAB.includes(low[p])) p++;
                if (low[p] === q) {
                    const end = low.indexOf(q, p + 1);
                    if (end > p) {
                        const v = String(attrs).slice(p + 1, end).trim();
                        if (v) return v;
                    }
                }
            }
            k = low.indexOf('name', k + 4);
        }
    }
    // 无引号属性：name=tool.name
    let k = low.indexOf('name');
    while (k >= 0) {
        const before = k === 0 ? ' ' : low[k - 1];
        let p = k + 4;
        while (p < low.length && TAG_TAB.includes(low[p])) p++;
        if (TAG_TAB.includes(before) && low[p] === '=') {
            p++;
            while (p < low.length && TAG_TAB.includes(low[p])) p++;
            let end = p;
            while (end < low.length && !TAG_TAB.includes(low[end]) && low[end] !== '>' && low[end] !== '/') end++;
            const v = String(attrs).slice(p, end).trim();
            if (v) return v;
        }
        k = low.indexOf('name', k + 4);
    }
    return '';
}

/** 找到开标签 '>' 的位置（返回 '>' 之后下标，找不到返回 -1），跳过引号内的 '>'。 */
function headEndOf(src, from) {
    let q = '';
    for (let i = from; i < src.length; i++) {
        const ch = src[i];
        if (q) { if (ch === q) q = ''; continue; }
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === '>') return i + 1;
    }
    return -1;
}

// 开/闭标签按「任意前缀 + call」认：<tool_call / <call_call / <call> 都能匹配。
const OPEN_CALL_RE = /<[A-Za-z_]{0,12}call(?=[\s>/])/gi;
const CLOSE_CALL_RE = /<\/[A-Za-z_]{0,12}call(?=[\s>])/gi;

function findOpenCall(src, from) {
    OPEN_CALL_RE.lastIndex = from;
    const m = OPEN_CALL_RE.exec(src);
    if (!m) return null;
    return { start: m.index, len: m[0].length };
}

function findCloseCall(src, from) {
    CLOSE_CALL_RE.lastIndex = from;
    const m = CLOSE_CALL_RE.exec(src);
    if (!m) return null;
    return { start: m.index, len: m[0].length };
}

/** 扫描所有 <xxx_call ...>body</xxx_call ...> 块，返回 [{name, body, start, end, unclosed}]。 */
function scanCallBlocks(src) {
    const out = [];
    let pos = 0;
    while (pos < src.length) {
        const open = findOpenCall(src, pos);
        if (!open) break;
        const headEnd = headEndOf(src, open.start + open.len);
        if (headEnd < 0) break;
        const attrs = src.slice(open.start + open.len, headEnd - 1);
        let close = findCloseCall(src, headEnd);
        // 正文/参数里可能出现闭合标签字符串；若按当前闭合切出的 JSON 不完整，继续往后找，最多 4 次。
        for (let tries = 0; close && tries < 4; tries++) {
            const cut = src.slice(headEnd, close.start).trim();
            if (!cut) break;
            if (cut[0] !== '{' && cut[0] !== '[') break;
            if (tryJson(cut)) break;
            const next = findCloseCall(src, close.start + close.len);
            if (!next) { close = null; break; }
            close = next;
        }
        const closeEnd = close ? headEndOf(src, close.start + close.len) : -1;
        if (closeEnd < 0) {
            out.push({ name: pickName(attrs), body: src.slice(headEnd), start: open.start, end: src.length, unclosed: true });
            break;
        }
        out.push({
            name: pickName(attrs),
            body: src.slice(headEnd, close.start),
            start: open.start,
            end: closeEnd,
            unclosed: false,
        });
        pos = closeEnd;
    }
    return out;
}

/** 把模型输出里的调用/结果原始标签剥掉，得到可展示的最终正文。 */
export function stripToolMarkup(text) {
    let s = String(text == null ? '' : text);
    s = s.replace(/<[A-Za-z_]{0,12}call\b[^>]*>[\s\S]*?<\/[A-Za-z_]{0,12}call\s*>/gi, '');
    s = s.replace(/<tool_result\b[^>]*>[\s\S]*?<\/tool_result\s*>/gi, '');
    s = s.replace(/<[A-Za-z_]{0,12}call\b[^>]*>/gi, '');
    s = s.replace(/<\/[A-Za-z_]{0,12}call\s*>/gi, '');
    s = s.replace(/<\/?tool_result[^>]*>/gi, '');
    s = s.replace(/<\/?result\b[^>]*>/gi, '');
    return s.replace(/\n{3,}/g, '\n\n').trim();
}

/** 解析单个调用块的参数：JSON 对象优先，失败时返回 parseError 而不是静默吞掉。 */
export function buildCall(name, rawArgs) {
    const trimmed = String(rawArgs || '').trim();
    if (!trimmed) return { name, args: {}, raw: '' };
    let parsed = null;
    let err = '';
    try {
        parsed = JSON.parse(trimmed);
    } catch (e) {
        try {
            parsed = JSON.parse(repairJson(trimmed));
        } catch (e2) {
            err = e2.message;
        }
    }
    if (!err) {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { name, args: parsed, raw: '' };
        }
        err = '参数不是 JSON 对象';
    }
    return { name, args: {}, parseError: err, raw: trimmed.slice(0, 200) };
}

/**
 * 从模型回复中解析工具调用。
 * @param {string} text 模型原始输出
 * @returns {Array<{name: string, args: object, raw?: string, parseError?: string}>}
 */
export function parseToolCalls(text) {
    const src = String(text || '');
    const calls = [];

    // 1) XML 风格 <tool_call>...</tool_call>
    for (const block of scanCallBlocks(src)) {
        if (!block.unclosed) {
            if (block.name) {
                calls.push(buildCall(block.name, block.body));
            } else {
                // 2) <tool_call>{"name":"x","arguments":{...}}</tool_call>
                const obj = tryJson(block.body);
                const name = obj && (obj.name || obj.tool);
                if (name) {
                    calls.push({
                        name,
                        args: obj.arguments || obj.args || obj.parameters || {},
                        raw: src.slice(block.start, block.end),
                    });
                }
            }
        } else if (block.name) {
            // 未闭合：只有 body 像 JSON 时才当作被切断的调用
            const tail = block.body.trim();
            if (tail === '' || tail[0] === '{' || tail[0] === '[') {
                calls.push(buildCall(block.name, tail));
            }
        }
    }

    // 3) ```json {"name":"x","arguments":{...}} ``` 代码块
    const fenced = src.split('```');
    for (let i = 1; i < fenced.length; i += 2) {
        const chunk = fenced[i].replace(/^[ \t\r\n]*(?:json|JSON)[ \t\r\n]*/, '');
        if (chunk[0] !== '{') continue;
        const obj = tryJson(chunk);
        if (!obj) continue;
        const name = obj.tool || obj.name;
        const args = obj.args || obj.arguments || obj.parameters || {};
        if (name) {
            calls.push({ name, args: typeof args === 'object' && args ? args : {}, raw: '```' + fenced[i] + '```' });
        }
    }

    return calls;
}

/** 生成给模型看的工具协议系统提示词。 */
export function buildToolSystemPrompt(tools = []) {
    const lines = tools.length
        ? tools.map(t => {
            const schema = t.parameters ? JSON.stringify(t.parameters) : '{}';
            return `- ${t.name}: ${t.description || '（无描述）'}；参数 Schema：${schema}`;
        }).join('\n')
        : '（当前没有注册任何工具）';

    return [
        '你是运行在 SillyTavern 内的 ST DSH Agent，通过工具调用完成任务。',
        '',
        '可用工具：',
        lines,
        '',
        '工具调用协议（严格遵守）：',
        '1. 需要调用工具时，只输出一个或多个 <tool_call name="工具名">JSON参数</tool_call> 块，块内参数必须是 JSON 对象；',
        '2. 示例：<tool_call name="echo">{"text":"你好"}</tool_call>；',
        '3. 工具执行结果会以用户消息形式返回，你据此继续规划；',
        '4. 不需要调用工具时，直接用自然语言回复用户，不要输出工具标签；',
        '5. 不要伪造工具执行结果，也不要在参数里写注释。',
    ].join('\n');
}
