// src/tools/builtin.js
// 浏览器可离线运行的开箱内置工具（对应 dsh 内置工具集的精简语义，MIT）：
//   - calculator：安全算术求值（tokenizer + 递归下降，绝不使用 eval/Function）；
//   - datetime：当前日期时间 / 时间戳 / 时区。
// 均为低风险（risk=low），默认自动放行。

import { defineTool } from '../dsh/tools.js';

/* ------------------------------- calculator ------------------------------- */

const FUNCTIONS = {
    sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, floor: Math.floor, ceil: Math.ceil,
    round: Math.round, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin,
    acos: Math.acos, atan: Math.atan, log: Math.log, ln: Math.log, exp: Math.exp,
    min: (...a) => Math.min(...a), max: (...a) => Math.max(...a),
};
const CONSTANTS = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

/** 词法分析：数字 / 标识符 / 运算符 / 括号 / 逗号。 */
function tokenize(expr) {
    const tokens = [];
    let i = 0;
    const s = String(expr);
    while (i < s.length) {
        const ch = s[i];
        if (/\s/.test(ch)) { i += 1; continue; }
        if (/[0-9.]/.test(ch)) {
            let j = i;
            let dot = false;
            while (j < s.length && /[0-9.]/.test(s[j])) {
                if (s[j] === '.') { if (dot) throw new Error('数字中出现多个小数点'); dot = true; }
                j += 1;
            }
            // 科学计数法 1e3
            if (j < s.length && /[eE]/.test(s[j]) && /[0-9]/.test(s[j + 1] || '')) {
                j += 1;
                if (/[+-]/.test(s[j])) j += 1;
                while (j < s.length && /[0-9]/.test(s[j])) j += 1;
            }
            const raw = s.slice(i, j);
            if (raw === '.' || raw === '') throw new Error('非法数字');
            tokens.push({ type: 'num', value: Number(raw) });
            i = j;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            let j = i;
            while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j += 1;
            tokens.push({ type: 'id', value: s.slice(i, j).toLowerCase() });
            i = j;
            continue;
        }
        if ('+-*/%^() ,'.includes(ch)) {
            tokens.push({ type: ch === ' ' ? 'ws' : 'op', value: ch });
            i += 1;
            continue;
        }
        throw new Error(`无法识别的字符：${ch}`);
    }
    return tokens.filter(t => t.type !== 'ws');
}

/** 递归下降解析器：expr = term (('+'|'-') term)*；term = factor (('*'|'/'|'%') factor)*；
 *  factor = unary ('^' factor)?；unary = ('-'|'+') unary | primary；primary = 数字/常量/函数/括号。 */
class Parser {
    constructor(tokens) { this.tokens = tokens; this.pos = 0; }
    peek() { return this.tokens[this.pos]; }
    next() { const t = this.tokens[this.pos]; this.pos += 1; return t; }
    expect(value) {
        const t = this.peek();
        if (!t || t.value !== value) throw new Error(`期望「${value}」，实际为「${t ? t.value : '结束'}」`);
        this.pos += 1;
    }
    parse() {
        const value = this.expr();
        if (this.pos !== this.tokens.length) throw new Error('表达式末尾有多余内容');
        return value;
    }
    expr() {
        let v = this.term();
        while (this.peek() && (this.peek().value === '+' || this.peek().value === '-')) {
            const op = this.next().value;
            const r = this.term();
            v = op === '+' ? v + r : v - r;
        }
        return v;
    }
    term() {
        let v = this.factor();
        while (this.peek() && ['*', '/', '%'].includes(this.peek().value)) {
            const op = this.next().value;
            const r = this.factor();
            if (op === '*') v *= r;
            else if (op === '/') { if (r === 0) throw new Error('除数为 0'); v /= r; }
            else { if (r === 0) throw new Error('取模除数为 0'); v %= r; }
        }
        return v;
    }
    factor() {
        let base = this.unary();
        if (this.peek() && this.peek().value === '^') {
            this.next();
            const exp = this.factor(); // 右结合
            base = base ** exp;
        }
        return base;
    }
    unary() {
        if (this.peek() && (this.peek().value === '-' || this.peek().value === '+')) {
            const op = this.next().value;
            const v = this.unary();
            return op === '-' ? -v : v;
        }
        return this.primary();
    }
    primary() {
        const t = this.peek();
        if (!t) throw new Error('表达式不完整');
        if (t.type === 'num') { this.next(); return t.value; }
        if (t.type === 'id') {
            this.next();
            // 函数调用
            if (this.peek() && this.peek().value === '(') {
                this.next();
                const args = [];
                if (this.peek() && this.peek().value !== ')') {
                    args.push(this.expr());
                    while (this.peek() && this.peek().value === ',') { this.next(); args.push(this.expr()); }
                }
                this.expect(')');
                const fn = FUNCTIONS[t.value];
                if (!fn) throw new Error(`未知函数：${t.value}`);
                return fn(...args);
            }
            if (Object.prototype.hasOwnProperty.call(CONSTANTS, t.value)) return CONSTANTS[t.value];
            throw new Error(`未知标识符：${t.value}（可用常量 pi/e/tau）`);
        }
        if (t.value === '(') {
            this.next();
            const v = this.expr();
            this.expect(')');
            return v;
        }
        throw new Error(`意外的符号：${t.value}`);
    }
}

/** 安全求值入口（纯函数，便于单测）。 */
export function evaluateExpression(expression) {
    const trimmed = String(expression ?? '').trim();
    if (!trimmed) throw new Error('表达式为空');
    if (trimmed.length > 500) throw new Error('表达式过长（上限 500 字符）');
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) throw new Error('表达式为空');
    const value = new Parser(tokens).parse();
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('计算结果不是有限数值');
    // 消除浮点尾差（如 0.1+0.2），保留最多 12 位有效小数
    return Math.round(value * 1e12) / 1e12;
}

/* -------------------------------- datetime -------------------------------- */

/** 日期时间工具（纯函数，便于单测；timezone 为 IANA 名，如 Asia/Shanghai）。 */
export function describeDateTime({ timezone, now = new Date() } = {}) {
    const date = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(date.getTime())) throw new Error('无效时间');
    const tz = timezone || 'local';
    let local = '';
    let weekday = '';
    try {
        local = new Intl.DateTimeFormat('zh-CN', {
            timeZone: timezone || undefined,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        }).format(date);
        weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: timezone || undefined, weekday: 'long' }).format(date);
    } catch {
        throw new Error(`非法时区：${timezone}`);
    }
    return {
        iso: date.toISOString(),
        local,
        weekday,
        timestamp: date.getTime(),
        timezone: tz,
    };
}

/* --------------------------------- 注册 --------------------------------- */

export function registerBuiltinTools(ctx) {
    const unregister = [];
    unregister.push(ctx.tools.register(defineTool({
        name: 'calculator',
        description: '安全数学计算器：支持 + - * / % ^、括号、一元负号，以及 sqrt/sin/cos/abs/floor/ceil/round/min/max 等函数和 pi/e 常量。输入 expression 字符串，返回数值结果。',
        risk: 'low',
        timeoutMs: 5000,
        parameters: {
            type: 'object',
            properties: { expression: { type: 'string', description: '数学表达式，例如 (1+2)*3/4 或 sqrt(16)+pi' } },
            required: ['expression'],
        },
        async execute(args) {
            const value = evaluateExpression(args.expression);
            return { expression: String(args.expression), result: value };
        },
    })));

    unregister.push(ctx.tools.register(defineTool({
        name: 'datetime',
        description: '获取当前日期时间、星期与 Unix 时间戳；可选 IANA 时区（如 Asia/Shanghai、UTC）。',
        risk: 'low',
        timeoutMs: 5000,
        parameters: {
            type: 'object',
            properties: { timezone: { type: 'string', description: 'IANA 时区名，缺省使用浏览器本地时区' } },
            required: [],
        },
        async execute(args) {
            return describeDateTime({ timezone: args.timezone });
        },
    })));

    return () => unregister.forEach(fn => { try { fn(); } catch { /* ignore */ } });
}
