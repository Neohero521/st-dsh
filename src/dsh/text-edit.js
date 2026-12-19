// src/dsh/text-edit.js
// 行级 / 字面量文本补丁引擎（纯函数，无 DOM / 宿主 / fs 依赖）。
//
// 语义对齐 deepseek-harness 的 str_replace_editor（view / create / str_replace / insert）：
//   - view：cat -n 风格带 1-based 行号，保留 tab，支持 view_range=[start,end] 与字符截断；
//   - create：仅在目标不存在时创建，拒绝覆盖（不做整文件重写）；
//   - str_replace：old_str 必须是字面量精确匹配，默认要求唯一
//       （0 匹配 -> TEXT_EDIT_NOT_FOUND；多匹配 -> TEXT_EDIT_AMBIGUOUS），
//       显式 replace_all=true 才替换全部；new_str 为空串表示删除匹配；
//   - insert：按 0-based 插入边界插入（0=文件开头，N=第 N 行之后），不额外补尾换行。
//
// 浏览器扩展没有 Node fs，本引擎操作“虚拟文本资产”（{ id, content }），
// 由 src/tools/st-host.js 的宿主适配层把资产映射到 ST 的 CSS / 角色卡 / 世界书 /
// 正则脚本 / 预设 JSON / 提示词等真实通道；引擎本身可在 Node 下单测。

export const TEXT_EDIT_COMMANDS = ['view', 'create', 'str_replace', 'insert'];
export const TEXT_EDIT_MAX_VIEW_CHARS = 16000;
export const TEXT_EDIT_MAX_DIFF_LINES = 4000;

export class TextEditError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.name = 'TextEditError';
        this.code = code;
        Object.assign(this, extra);
    }
}

function asString(value, field = 'content') {
    if (typeof value !== 'string') {
        throw new TextEditError('TEXT_EDIT_INVALID_ARGS', `${field} 必须是字符串`);
    }
    return value;
}

/** 统一换行：CRLF/CR -> LF；空文本返回空数组（避免 split('') 产生一个空行元素）。 */
function splitLines(text) {
    const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
    return normalized === '' ? [] : normalized.split('\n');
}

/** 字面量出现次数（indexOf 循环，非正则，old_str 中的 . * ( ) 等均按普通字符处理）。 */
export function countLiteralOccurrences(content, needle) {
    const hay = String(content ?? '');
    const n = String(needle ?? '');
    if (!n) return 0;
    let count = 0;
    let idx = hay.indexOf(n);
    while (idx !== -1) {
        count += 1;
        idx = hay.indexOf(n, idx + n.length);
    }
    return count;
}

/** 定位 oldStr 首次匹配的 1-based 起止行（按 \n 计数）；无匹配返回 null 行号。 */
export function locateMatchLines(content, oldStr) {
    const text = String(content ?? '');
    const needle = String(oldStr ?? '');
    const count = countLiteralOccurrences(text, needle);
    const idx = text.indexOf(needle);
    if (idx === -1) return { count, startLine: null, endLine: null };
    const startLine = text.slice(0, idx).split('\n').length;
    const matchedLines = needle.split('\n').length;
    return { count, startLine, endLine: startLine + matchedLines - 1 };
}

/**
 * 带行号视图（cat -n 风格，行号右对齐，分隔符用 |，行内容原样保留 tab）。
 * @param {string} content
 * @param {{viewRange?:[number,number], maxChars?:number}} [opts]
 */
export function viewText(content, opts = {}) {
    const text = asString(content, 'content');
    const allLines = splitLines(text);
    const totalLines = allLines.length;

    let start = 1;
    let end = totalLines;
    if (Array.isArray(opts.viewRange) && opts.viewRange.length === 2) {
        const s = Number(opts.viewRange[0]);
        const e = Number(opts.viewRange[1]);
        if (Number.isFinite(s) && Number.isFinite(e)) {
            start = Math.max(1, Math.min(totalLines || 1, Math.floor(s)));
            end = Math.max(start, Math.min(totalLines || 1, Math.floor(e)));
        }
    }

    const width = String(end).length;
    const numbered = [];
    for (let i = start; i <= end; i += 1) {
        numbered.push(`${String(i).padStart(width, ' ')}|${allLines[i - 1]}`);
    }
    let body = numbered.join('\n');

    const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : TEXT_EDIT_MAX_VIEW_CHARS;
    let truncated = false;
    if (body.length > maxChars) {
        body = body.slice(0, maxChars);
        truncated = true;
    }
    if (truncated || start > 1 || end < totalLines) {
        body += `\n... <response clipped: 共 ${totalLines} 行，当前显示 ${start}-${end}；可用 view_range=[start,end] 分段查看>`;
    }

    return { ok: true, text: body, totalLines, startLine: start, endLine: end, truncated };
}

/** 公共前缀/后缀行数（用于 diff 裁剪）。 */
function commonPrefixSuffix(a, b) {
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre &&
           a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;
    return { pre, suf };
}

/** 对两个行数组做 LCS 回溯，返回 [{type:'eq'|'del'|'ins', line}]。 */
function lcsOps(oldLines, newLines) {
    const n = oldLines.length;
    const m = newLines.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 1; i <= n; i += 1) {
        for (let j = 1; j <= m; j += 1) {
            dp[i][j] = oldLines[i - 1] === newLines[j - 1]
                ? dp[i - 1][j - 1] + 1
                : Math.max(dp[i - 1][j], dp[i][j - 1]);
        }
    }
    const ops = [];
    let i = n;
    let j = m;
    while (i > 0 && j > 0) {
        if (oldLines[i - 1] === newLines[j - 1]) {
            ops.push({ type: 'eq', line: oldLines[i - 1] });
            i -= 1; j -= 1;
        } else if (dp[i - 1][j] >= dp[i][j - 1]) {
            ops.push({ type: 'del', line: oldLines[i - 1] });
            i -= 1;
        } else {
            ops.push({ type: 'ins', line: newLines[j - 1] });
            j -= 1;
        }
    }
    while (i > 0) { ops.push({ type: 'del', line: oldLines[i - 1] }); i -= 1; }
    while (j > 0) { ops.push({ type: 'ins', line: newLines[j - 1] }); j -= 1; }
    return ops.reverse();
}

/**
 * 生成片段级 unified 风格 diff（审批卡 / 审计展示用）。
 * 只对 oldText->newText 的变化区做 LCS，前后各带 context 行；大文件自动降级为统计。
 */
export function buildTextDiff(oldText, newText, opts = {}) {
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);
    if (oldText === newText) return '';
    if (oldLines.length > TEXT_EDIT_MAX_DIFF_LINES || newLines.length > TEXT_EDIT_MAX_DIFF_LINES) {
        const added = newLines.filter((l, idx) => l !== oldLines[idx]).length;
        return `@@ 大文件 diff 已降级（旧 ${oldLines.length} 行 / 新 ${newLines.length} 行，约 ${added} 处差异）；请以读回内容为准。`;
    }
    const context = Number(opts.context) >= 0 ? Number(opts.context) : 3;
    const { pre, suf } = commonPrefixSuffix(oldLines, newLines);
    const oldMid = oldLines.slice(pre, oldLines.length - suf);
    const newMid = newLines.slice(pre, newLines.length - suf);
    const ops = lcsOps(oldMid, newMid);

    const out = [];
    const oldStart = Number(opts.oldStart) > 0 ? Number(opts.oldStart) : 1;
    out.push(`@@ -${oldStart},${oldLines.length} +${oldStart},${newLines.length} @@`);
    for (let k = Math.max(0, pre - context); k < pre; k += 1) out.push(`  ${oldLines[k]}`);
    for (const op of ops) {
        if (op.type === 'eq') out.push(`  ${op.line}`);
        else if (op.type === 'del') out.push(`- ${op.line}`);
        else out.push(`+ ${op.line}`);
    }
    const suffixStart = oldLines.length - suf;
    for (let k = suffixStart; k < Math.min(oldLines.length, suffixStart + context); k += 1) {
        out.push(`  ${oldLines[k]}`);
    }
    return out.join('\n');
}

/**
 * str_replace：字面量精确替换。
 * @param {string} content 原文本
 * @param {{oldStr:string,newStr?:string,replaceAll?:boolean}} args
 */
export function applyStrReplace(content, args = {}) {
    const text = asString(content, 'content');
    const oldStr = asString(args.oldStr, 'old_str');
    const newStr = asString(args.newStr ?? '', 'new_str');
    if (!oldStr) throw new TextEditError('TEXT_EDIT_INVALID_ARGS', 'old_str 不能为空字符串');
    if (oldStr === newStr) {
        throw new TextEditError('TEXT_EDIT_INVALID_ARGS', 'old_str 与 new_str 相同，无需替换');
    }
    const replaceAll = args.replaceAll === true;
    const count = countLiteralOccurrences(text, oldStr);
    if (count === 0) {
        throw new TextEditError('TEXT_EDIT_NOT_FOUND', 'old_str 在目标文本中未找到（请确认精确匹配、缩进与换行）', { oldStr });
    }
    if (count > 1 && !replaceAll) {
        const loc = locateMatchLines(text, oldStr);
        throw new TextEditError(
            'TEXT_EDIT_AMBIGUOUS',
            `old_str 匹配到 ${count} 处（默认要求唯一）；请补充更多上下文使其唯一，或显式 replace_all=true 替换全部`,
            { count, ...loc },
        );
    }

    let newContent;
    let replacements;
    if (replaceAll) {
        newContent = text.split(oldStr).join(newStr);
        replacements = count;
    } else {
        const idx = text.indexOf(oldStr);
        newContent = text.slice(0, idx) + newStr + text.slice(idx + oldStr.length);
        replacements = 1;
    }
    const loc = locateMatchLines(text, oldStr);
    const diff = buildTextDiff(oldStr, newStr, { oldStart: loc.startLine || 1 });
    return {
        ok: true, command: 'str_replace', newContent, replacements,
        matchCount: count, matchStartLine: loc.startLine, matchEndLine: loc.endLine, diff,
    };
}

/**
 * insert：在 0-based 边界插入文本（0=文件开头；N=第 N 行之后；超过行数钳制到末尾）。
 * 不额外添加隐式尾换行；text 内部换行按行拆分。
 * @param {string} content
 * @param {{insertLine?:number,insert_line?:number,text?:string,newStr?:string}} args
 */
export function applyInsert(content, args = {}) {
    const text = asString(content, 'content');
    const insertText = asString(args.text ?? args.newStr ?? '', 'text');
    if (!insertText) throw new TextEditError('TEXT_EDIT_INVALID_ARGS', 'insert 的 text 不能为空');

    const lines = splitLines(text);
    let boundary = Number(args.insertLine ?? args.insert_line ?? 0);
    if (!Number.isFinite(boundary)) boundary = 0;
    boundary = Math.max(0, Math.min(lines.length, Math.floor(boundary)));

    const insertLines = splitLines(insertText);
    const next = [...lines.slice(0, boundary), ...insertLines, ...lines.slice(boundary)];
    const newContent = next.join('\n');
    const diff = buildTextDiff('', insertText, { oldStart: boundary + 1 });
    return {
        ok: true, command: 'insert', newContent, insertLine: boundary,
        insertedLines: insertLines.length, diff,
    };
}

/**
 * create：仅当目标不存在（null/undefined/空串）时创建；已存在拒绝覆盖（对齐 dsh）。
 * @param {string|null|undefined} existingContent
 * @param {{fileText?:string,content?:string}} args
 */
export function applyCreate(existingContent, args = {}) {
    const fileText = asString(args.fileText ?? args.content ?? '', 'file_text');
    const exists = existingContent !== null && existingContent !== undefined && String(existingContent) !== '';
    if (exists) {
        throw new TextEditError('TEXT_EDIT_ALREADY_EXISTS', '目标已存在；create 拒绝覆盖，请改用 str_replace / insert', {
            existingLength: String(existingContent).length,
        });
    }
    return { ok: true, command: 'create', content: fileText, created: true, diff: buildTextDiff('', fileText) };
}

/**
 * 原子批量编辑：edits 顺序应用于同一快照；任一失败即返回 ok:false 且不产出 newContent
 * （纯函数语义，调用方仅在 ok 时采用结果，避免半改落盘）。
 * @param {string} content
 * @param {Array<{command:string}>} edits
 */
export function applyEdits(content, edits = []) {
    if (!Array.isArray(edits)) throw new TextEditError('TEXT_EDIT_INVALID_ARGS', 'edits 必须是数组');
    let current = asString(content, 'content');
    const results = [];
    for (let i = 0; i < edits.length; i += 1) {
        const e = edits[i] || {};
        try {
            let r;
            if (e.command === 'str_replace') r = applyStrReplace(current, e);
            else if (e.command === 'insert') r = applyInsert(current, e);
            else if (e.command === 'create') r = applyCreate(current, e);
            else throw new TextEditError('TEXT_EDIT_INVALID_ARGS', `edits[${i}] 未知 command：${String(e.command)}`);
            current = r.newContent ?? r.content;
            results.push({
                index: i, ok: true, command: e.command,
                replacements: r.replacements, insertedLines: r.insertedLines, diff: r.diff,
            });
        } catch (err) {
            return {
                ok: false, error: err.code || 'TEXT_EDIT_FAILED', message: err.message,
                failedIndex: i, results,
            };
        }
    }
    return { ok: true, newContent: current, results };
}

/** 统一入口：按 command 分发（供工具层调用）。 */
export function applyTextEdit(content, command, args = {}) {
    if (command === 'view') return viewText(content, args);
    if (command === 'str_replace') return applyStrReplace(content, args);
    if (command === 'insert') return applyInsert(content, args);
    if (command === 'create') return applyCreate(content, args);
    throw new TextEditError('TEXT_EDIT_INVALID_ARGS', `未知 command：${String(command)}（可选 ${TEXT_EDIT_COMMANDS.join('/')}）`);
}

export default {
    TEXT_EDIT_COMMANDS,
    viewText,
    countLiteralOccurrences,
    locateMatchLines,
    buildTextDiff,
    applyStrReplace,
    applyInsert,
    applyCreate,
    applyEdits,
    applyTextEdit,
};
