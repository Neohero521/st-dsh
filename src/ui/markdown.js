// src/ui/markdown.js
// 轻量、安全的 Markdown 渲染器（原生 ESM，无第三方依赖）。
// 设计原则：
//  1. 先对原文做 HTML 转义，所有后续替换都在安全文本上进行，杜绝 <script>/onerror 注入；
//  2. 覆盖对话最常见语法：围栏代码块、行内代码、标题、粗体/斜体、链接、无序/有序列表、引用、分割线、段落与换行；
//  3. 链接仅允许 http/https/mailto 与相对锚点，拒绝 javascript:/data: 等危险协议；
//  4. 输出统一带 stdsh-md-* 类名，由 style.css 做 dsh 风格排版。
// 该模块为纯函数，便于 Node 单测；不依赖 document。

import { escapeHtml } from './chat-model.js';
import { stripToolMarkup } from '../tool-protocol.js';

/** 行内语法：先转义，再处理行内代码、粗体、斜体、链接。输入为原始文本。 */
function renderInline(input) {
    let out = escapeHtml(input);
    // 行内代码优先，内部不再解析其它语法
    const codeStore = [];
    out = out.replace(/`([^`\n]+)`/g, (_m, code) => {
        codeStore.push(code);
        return `\u0000CODE${codeStore.length - 1}\u0000`;
    });

    // 链接 [text](url)：协议白名单
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
        const safeUrl = sanitizeUrl(url);
        if (!safeUrl) return escapeHtml(label);
        return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="stdsh-md-link">${label}</a>`;
    });

    // 粗体 **x** / __x__
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    // 斜体 *x* / _x_（避免误伤下划线标识符：要求两侧非空白）
    out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1<em>$2</em>');
    out = out.replace(/(^|[^\w_])_([^_\n]+)_(?![\w_])/g, '$1<em>$2</em>');

    // 还原行内代码
    out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) =>
        `<code class="stdsh-md-code">${codeStore[Number(i)]}</code>`);
    return out;
}

/** 链接协议白名单；非法协议返回空串（调用方退化为纯文本）。 */
export function sanitizeUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    // 调用方（renderInline）已对文本做 HTML 转义；此处只做协议白名单校验并原样返回。
    if (raw.startsWith('#') || raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
        return raw;
    }
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(raw);
    if (!match) return ''; // 无协议的裸文本（如 www.x.com）不自动加链接，避免误判
    const protocol = match[1].toLowerCase();
    if (protocol === 'http' || protocol === 'https' || protocol === 'mailto') {
        return raw;
    }
    return '';
}

/** 拆分一行 GFM 表格为单元格；支持首尾可选管道与 `\|` 转义管道。 */
export function splitTableRow(line) {
    const PIPE_ESC = '\u0001PIPE\u0001';
    let s = String(line ?? '').trim().replace(/\\\|/g, PIPE_ESC);
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map(c => c.replace(new RegExp(PIPE_ESC, 'g'), '|').trim());
}

/**
 * 判断是否为 GFM 表格分隔行：每个单元格为 `:?-+:?`。
 * 必须含至少一个管道，避免把独占一行的 `---`（分割线 / setext 下划线）误判成单列空表。
 */
export function isTableDelimiterRow(line) {
    const s = String(line ?? '').trim();
    if (!s.includes('|')) return false;
    const cells = splitTableRow(s);
    return cells.length > 0 && cells.every((c) => {
        const n = c.replace(/\s+/g, '');
        return /^:?-+:?$/.test(n) && n.includes('-');
    });
}

/** 由分隔单元格的冒号位置得到对齐方式。 */
function tableAlign(delimCell) {
    const n = String(delimCell || '').replace(/\s+/g, '');
    if (n.startsWith(':') && n.endsWith(':')) return 'center';
    if (n.endsWith(':')) return 'right';
    if (n.startsWith(':')) return 'left';
    return null;
}

const padCells = (cells, count) => {
    const out = cells.slice(0, count);
    while (out.length < count) out.push('');
    return out;
};

/**
 * 若 lines[start] 为表头、lines[start+1] 为合法分隔行，则解析整张 GFM 表。
 * 表体在空行或首个不含管道的行处结束。单元格走 renderInline（先转义，防 XSS）。
 * @returns {{html:string,next:number}|null} next 为表格后首个未消费行下标。
 */
export function parseTableAt(lines, start) {
    if (start + 1 >= lines.length || !isTableDelimiterRow(lines[start + 1])) return null;

    const aligns = splitTableRow(lines[start + 1]).map(tableAlign);
    const colCount = aligns.length;
    if (colCount < 1) return null;

    const header = padCells(splitTableRow(lines[start]), colCount);
    let i = start + 2;
    const rows = [];
    while (i < lines.length) {
        const t = String(lines[i] ?? '').trim();
        if (!t || !t.includes('|')) break;
        rows.push(padCells(splitTableRow(t), colCount));
        i += 1;
    }

    const alignClass = (a) => (a ? ` stdsh-md-align-${a}` : '');
    const th = header
        .map((c, idx) => `<th class="stdsh-md-th${alignClass(aligns[idx])}">${renderInline(c)}</th>`)
        .join('');
    const body = rows
        .map((r) => `<tr class="stdsh-md-tr">${r
            .map((c, idx) => `<td class="stdsh-md-td${alignClass(aligns[idx])}">${renderInline(c)}</td>`)
            .join('')}</tr>`)
        .join('\n');

    const html =
        '<div class="stdsh-md-table-wrap"><table class="stdsh-md-table">' +
        `<thead class="stdsh-md-thead"><tr class="stdsh-md-tr">${th}</tr></thead>` +
        (body ? `<tbody class="stdsh-md-tbody">${body}</tbody>` : '') +
        '</table></div>';
    return { html, next: i };
}

/**
 * 把 Markdown 文本渲染为安全 HTML。
 * @param {string} text 原始消息文本
 * @returns {string} HTML 字符串
 */
export function renderMarkdown(text) {
    const source = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!source.trim()) return '';

    // 1) 先抽取围栏代码块，占位保护，避免内部 markdown 被解析
    const blocks = [];
    let protected_ = source.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
        const idx = blocks.length;
        const langLabel = String(lang || '').trim().slice(0, 32);
        blocks.push({ lang: langLabel, code: code.replace(/\n$/, '') });
        return `\u0000BLOCK${idx}\u0000`;
    });

    // 1b) 兜底剥离未被解析器消费的工具调用原文（DSML/<tool_call>），避免标签裸露成乱码；
    //     此时围栏代码块已替换为占位符，不会误删代码示例里的标签文本。
    protected_ = stripToolMarkup(protected_);

    // 2) 按行解析块级结构
    const lines = protected_.split('\n');
    const html = [];
    let listType = null; // 'ul' | 'ol'
    let quoteBuf = [];
    let paraBuf = [];

    const flushList = () => {
        if (listType) {
            html.push(`</${listType}>`);
            listType = null;
        }
    };
    const flushQuote = () => {
        if (quoteBuf.length) {
            html.push(`<blockquote class="stdsh-md-quote">${quoteBuf.map(renderInline).join('<br>')}</blockquote>`);
            quoteBuf = [];
        }
    };
    const flushPara = () => {
        if (paraBuf.length) {
            html.push(`<p class="stdsh-md-p">${paraBuf.map(renderInline).join('<br>')}</p>`);
            paraBuf = [];
        }
    };
    const flushAll = () => { flushPara(); flushList(); flushQuote(); };

    for (let li = 0; li < lines.length; li++) {
        const rawLine = lines[li];
        const line = rawLine;
        const trimmed = line.trim();

        // 代码块占位行（独占一行）
        const blockMatch = /^\u0000BLOCK(\d+)\u0000$/.exec(trimmed);
        if (blockMatch) {
            flushAll();
            const b = blocks[Number(blockMatch[1])];
            const langTag = b.lang ? `<span class="stdsh-md-code-lang">${escapeHtml(b.lang)}</span>` : '';
            html.push(
                `<pre class="stdsh-md-pre">${langTag}<code class="stdsh-md-codeblock">${escapeHtml(b.code)}</code></pre>`
            );
            continue;
        }

        if (!trimmed) {
            flushAll();
            continue;
        }

        // 分割线
        if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
            flushAll();
            html.push('<hr class="stdsh-md-hr">');
            continue;
        }

        // 标题
        const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
        if (heading) {
            flushAll();
            const level = heading[1].length;
            html.push(`<h${level} class="stdsh-md-h stdsh-md-h${level}">${renderInline(heading[2])}</h${level}>`);
            continue;
        }

        // GFM 表格（需前瞻：当前行为表头、下一行为分隔行）；命中后按消费行数跳过索引
        if (li + 1 < lines.length && isTableDelimiterRow(lines[li + 1])) {
            const table = parseTableAt(lines, li);
            if (table) {
                flushAll();
                html.push(table.html);
                li = table.next - 1;
                continue;
            }
        }

        // 引用
        if (/^>\s?/.test(trimmed)) {
            flushPara();
            flushList();
            quoteBuf.push(trimmed.replace(/^>\s?/, ''));
            continue;
        }
        flushQuote();

        // 无序列表
        const ul = /^[-*+]\s+(.*)$/.exec(trimmed);
        if (ul) {
            flushPara();
            if (listType !== 'ul') { flushList(); html.push('<ul class="stdsh-md-ul">'); listType = 'ul'; }
            html.push(`<li class="stdsh-md-li">${renderInline(ul[1])}</li>`);
            continue;
        }

        // 有序列表
        const ol = /^\d+[.)]\s+(.*)$/.exec(trimmed);
        if (ol) {
            flushPara();
            if (listType !== 'ol') { flushList(); html.push('<ol class="stdsh-md-ol">'); listType = 'ol'; }
            html.push(`<li class="stdsh-md-li">${renderInline(ol[1])}</li>`);
            continue;
        }

        // 普通段落行（连续行合并为一段，换行用 <br>）
        flushList();
        paraBuf.push(trimmed);
    }
    flushAll();

    return html.join('\n');
}

export default { renderMarkdown, sanitizeUrl };
