// src/dsh/user-questions.js
// 通用澄清提问服务（对应 dsh interaction/user-questions + tool-ask-user 的浏览器精简语义，MIT）。
//
// 与 approval 的区别：
//   approval 是「允许 / 拒绝」的一次性门禁；user-questions 是「结构化答案」的交互通道，
//   支持单选 / 多选 / 自由文本、批量问题、计划审批意图、超时与外部取消。
//
// 数据流（与 approval 完全同构，便于复用 UI 卡片管线）：
//   模型调用 ask_user_question 工具
//     → 工具 execute 调 ctx.questions.ask(req)，返回 Promise
//     → 服务 emit user-questions/request，UI 渲染提问卡
//     → 用户提交 → ctx.questions.resolve(requestId, answers)
//     → Promise 以归一化答案 resolve，工具把答案格式化后回灌模型
//   turn 中止 / 异常 → agent-loop finally 调 ctx.questions.cancelAll() 清理挂起 Promise。
//
// 本文件只含纯函数与服务类，不依赖 DOM，可在 Node 单测中直接使用。

import { USER_QUESTIONS_EVENTS } from './events.js';

/** 提问呈现意图（对齐上游 AskUserQuestionIntent）。 */
export const QUESTION_INTENTS = {
    GENERAL: 'general',           // 普通澄清
    PLAN_REVIEW: 'plan-review',   // 计划审批（批准 / 修订 / 放弃）
    APPROVAL: 'approval',         // 阻塞式确认
};

/** 一次提问请求的最终结算种类。 */
export const QUESTION_RESOLVE_KINDS = {
    ANSWERED: 'answered',       // 用户提交了答案
    SKIPPED: 'skipped',         // 用户主动跳过
    TIMED_OUT: 'timed-out',     // 前台等待超时
    CANCELLED: 'cancelled',     // 外部取消（turn 中止）
    UNAVAILABLE: 'unavailable', // 无 UI 消费者且策略为 fail
    INVALID: 'invalid',         // 请求参数非法（不挂起）
};

const MAX_QUESTIONS = 8;
const MAX_OPTIONS = 12;
const MAX_LABEL = 200;
const MAX_TEXT = 4000;

function asString(v) {
    return v == null ? '' : String(v);
}

function truncate(s, n) {
    const str = asString(s);
    return str.length > n ? str.slice(0, n) : str;
}

/** 归一化意图字符串，非法值回退 general。 */
export function normalizeIntent(v) {
    const s = asString(v).trim().toLowerCase();
    return Object.values(QUESTION_INTENTS).includes(s) ? s : QUESTION_INTENTS.GENERAL;
}

/**
 * 归一化单个问题。
 * @param {object} raw { id?, question, header?, detail?, options?, multiSelect?, intent? }
 * @param {number} index 数组下标（用于缺省 id 与错误定位）
 * @returns {object} 归一化问题
 */
export function normalizeQuestion(raw, index = 0) {
    if (!raw || typeof raw !== 'object') {
        throw new Error(`第 ${index + 1} 个问题必须是对象`);
    }
    const question = asString(raw.question).trim();
    if (!question) throw new Error(`第 ${index + 1} 个问题缺少 question 文本`);

    const id = asString(raw.id).trim() || `q_${index + 1}`;
    const header = truncate(asString(raw.header).trim(), 120);
    const detail = truncate(asString(raw.detail).trim(), MAX_TEXT);
    const multiSelect = raw.multiSelect === true || raw.multi_select === true;
    const intent = normalizeIntent(raw.intent);

    let options = [];
    if (Array.isArray(raw.options)) {
        options = raw.options.slice(0, MAX_OPTIONS).map((o) => {
            if (o == null) return null;
            if (typeof o === 'string') {
                const label = truncate(o.trim(), MAX_LABEL);
                return label ? { label, description: '' } : null;
            }
            const label = asString(o.label ?? o.value ?? o.text).trim();
            if (!label) return null;
            return {
                label: truncate(label, MAX_LABEL),
                description: truncate(asString(o.description ?? o.desc).trim(), MAX_TEXT),
            };
        }).filter(Boolean);
    }

    return { id, question: truncate(question, MAX_TEXT), header, detail, options, multiSelect, intent };
}

/**
 * 校验并归一化整组问题。
 * @returns {{ok:boolean, errors:string[], questions:object[]}}
 */
export function validateQuestions(items) {
    const errors = [];
    if (!Array.isArray(items) || items.length === 0) {
        return { ok: false, errors: ['questions 必须是非空数组'], questions: [] };
    }
    if (items.length > MAX_QUESTIONS) errors.push(`一次最多提交 ${MAX_QUESTIONS} 个问题`);

    const questions = [];
    const seen = new Set();
    items.forEach((raw, i) => {
        try {
            const q = normalizeQuestion(raw, i);
            if (seen.has(q.id)) errors.push(`问题 id 重复：${q.id}`);
            seen.add(q.id);
            questions.push(q);
        } catch (e) {
            errors.push(e.message);
        }
    });
    return { ok: errors.length === 0, errors, questions };
}

/** 把 UI 提交的原始答案归一为 Map<id, {selected:string[], custom:string}>。 */
function normalizeRawAnswers(raw) {
    const map = new Map();
    if (!raw) return map;
    if (Array.isArray(raw)) {
        for (const a of raw) {
            if (a && a.id != null) {
                map.set(String(a.id), { selected: a.selected, custom: a.custom });
            }
        }
    } else if (typeof raw === 'object') {
        for (const [id, v] of Object.entries(raw)) {
            if (v && typeof v === 'object') {
                map.set(id, { selected: v.selected, custom: v.custom });
            } else {
                // 简写：id -> 单个 label
                map.set(id, { selected: v, custom: '' });
            }
        }
    }
    return map;
}

/**
 * 依据问题定义归一化答案：
 *  - selected 仅保留合法 option label，去重保序；
 *  - 单选最多保留 1 个；
 *  - custom 去空白并截断；
 *  - 未作答的问题补空答案，保证每个问题都有对应条目。
 * @returns {{answers:Array<{id:string, selected:string[], custom:string}>}}
 */
export function normalizeAnswers(questions, rawAnswers) {
    const rawMap = normalizeRawAnswers(rawAnswers);
    const answers = [];
    for (const q of questions || []) {
        const raw = rawMap.get(q.id) || {};
        let selected = Array.isArray(raw.selected)
            ? raw.selected
            : (raw.selected != null ? [raw.selected] : []);
        const validLabels = new Set((q.options || []).map((o) => o.label));
        selected = selected
            .map((s) => asString(s).trim())
            .filter((s) => s && validLabels.has(s));
        selected = [...new Set(selected)];
        if (!q.multiSelect) selected = selected.slice(0, 1);
        const custom = truncate(asString(raw.custom).trim(), MAX_TEXT);
        answers.push({ id: q.id, selected, custom });
    }
    return { answers };
}

/**
 * 从会话事件流投影提问状态（纯函数，便于回放 / 测试）。
 * 兼容两种事件形状：{type,data} 与直接平铺字段。
 * @returns {{active:object[], settled:Array<{request:object|null, resolution:object}>}}
 */
export function projectUserQuestions(events = []) {
    const active = new Map();
    const settled = [];
    for (const e of events || []) {
        const type = e?.type || e?.event;
        const data = e?.data || e;
        if (type === USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST || type === 'user-questions/request') {
            if (data?.requestId) active.set(data.requestId, data);
        } else if (type === USER_QUESTIONS_EVENTS.QUESTIONS_RESOLVED || type === 'user-questions/resolved') {
            const req = data?.requestId ? active.get(data.requestId) : null;
            if (data?.requestId) active.delete(data.requestId);
            settled.push({ request: req || null, resolution: data || {} });
        } else if (type === USER_QUESTIONS_EVENTS.QUESTIONS_CANCELLED || type === 'user-questions/cancelled') {
            const req = data?.requestId ? active.get(data.requestId) : null;
            if (data?.requestId) active.delete(data.requestId);
            settled.push({ request: req || null, resolution: { kind: QUESTION_RESOLVE_KINDS.CANCELLED, ...(data || {}) } });
        }
    }
    return { active: [...active.values()], settled };
}

/** 构造一次提问请求（校验 + 稳定 requestId + 时间戳）。 */
export function buildQuestionRequest({ questions, intent, callId, sessionId, agentId, timeoutMs, now = Date.now() } = {}) {
    const { ok, errors, questions: qs } = validateQuestions(questions);
    if (!ok) throw new Error(errors.join('；'));
    const t = Number.isFinite(timeoutMs) ? Number(timeoutMs) : null;
    return {
        requestId: `uq_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        questions: qs,
        intent: normalizeIntent(intent),
        callId: callId || null,
        sessionId: sessionId || null,
        agentId: agentId || null,
        timeoutMs: t && t > 0 ? t : null,
        createdAt: now,
    };
}

/** 超时判断（纯函数，便于测试）。 */
export function isQuestionTimedOut(request, now = Date.now()) {
    if (!request?.timeoutMs || request.timeoutMs <= 0) return false;
    return now - request.createdAt >= request.timeoutMs;
}

/**
 * 把结算结果格式化为可回灌模型的工具结果。
 * 入参 resolution 即服务 settle 的 payload（含 questions 与 kind/answers）。
 * @returns {{ok:boolean, code:string, message?:string, answers?:array, summary?:string}}
 */
export function formatAnswersForModel(resolution) {
    const kind = resolution?.kind;
    if (kind !== QUESTION_RESOLVE_KINDS.ANSWERED) {
        const message = kind === QUESTION_RESOLVE_KINDS.SKIPPED ? '用户跳过了本次提问'
            : kind === QUESTION_RESOLVE_KINDS.TIMED_OUT ? '用户未在时限内回答，提问超时'
            : kind === QUESTION_RESOLVE_KINDS.CANCELLED ? '提问被取消（turn 中止）'
            : kind === QUESTION_RESOLVE_KINDS.UNAVAILABLE ? '当前没有可用的提问界面，无法向用户提问'
            : kind === QUESTION_RESOLVE_KINDS.INVALID ? '提问参数非法'
            : '提问未完成';
        return { ok: false, code: kind || 'no-answer', message, answers: [] };
    }

    const questions = resolution.questions || [];
    const lines = [];
    for (const a of resolution.answers || []) {
        const q = questions.find((x) => x.id === a.id);
        const qText = q?.question || a.id;
        const parts = [];
        if (Array.isArray(a.selected) && a.selected.length) parts.push(...a.selected);
        if (a.custom) parts.push(`其他：${a.custom}`);
        lines.push(`- ${qText} => ${parts.length ? parts.join('；') : '（未选择）'}`);
    }
    return {
        ok: true,
        code: QUESTION_RESOLVE_KINDS.ANSWERED,
        answers: resolution.answers || [],
        summary: lines.join('\n'),
    };
}

/**
 * 澄清提问服务。注册为 ctx.questions。
 * 配置：
 *   defaultTimeoutMs number  默认前台等待毫秒（默认 300000=5min；0 表示不超时）
 *   noUiPolicy      string  无 UI 监听器时策略：'fail'（默认，返回 unavailable）| 'cancel'
 */
export class UserQuestionsService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            defaultTimeoutMs: config.defaultTimeoutMs ?? 300000,
            noUiPolicy: config.noUiPolicy === 'cancel' ? 'cancel' : 'fail',
        };
        /** @type {Map<string, {resolve:(r:object)=>void, request:object, timer:any}>} */
        this.pending = new Map();
        this.counter = 0;
        ctx.service('questions', this);
    }

    configure(patch = {}) {
        if (Number.isFinite(patch.defaultTimeoutMs)) this.config.defaultTimeoutMs = Number(patch.defaultTimeoutMs);
        if (patch.noUiPolicy === 'fail' || patch.noUiPolicy === 'cancel') this.config.noUiPolicy = patch.noUiPolicy;
    }

    /**
     * 发起一次提问。
     * @param {object} req { questions, intent, callId, session, agent, timeoutMs }
     * @returns {Promise<object>} 结算 payload（含 kind/questions/answers）
     */
    ask(req = {}) {
        let request;
        try {
            request = buildQuestionRequest({
                questions: req.questions,
                intent: req.intent,
                callId: req.callId,
                sessionId: req.session?.id ?? req.sessionId,
                agentId: req.agent?.id ?? req.agentId,
                timeoutMs: req.timeoutMs ?? this.config.defaultTimeoutMs,
            });
        } catch (e) {
            return Promise.resolve({
                kind: QUESTION_RESOLVE_KINDS.INVALID,
                code: QUESTION_RESOLVE_KINDS.INVALID,
                message: String(e?.message || e),
                questions: [],
                answers: [],
            });
        }

        return new Promise((resolve) => {
            const entry = { resolve, request, timer: null };
            this.pending.set(request.requestId, entry);

            // 先登记超时定时器再 emit：若 UI 监听器在 emit 同步栈内立即 resolve，
            // _settle 能在 timer 已登记的情况下 clearTimeout；否则 timer 在 settle 之后才创建、
            // 而 pending 已删除，会变成永不清理的残留句柄（进程无法退出）。
            if (request.timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    this._settle(request.requestId, { kind: QUESTION_RESOLVE_KINDS.TIMED_OUT, timedOut: true });
                }, request.timeoutMs);
            }

            this.ctx.emit(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST, request);

            // 无 UI 消费者时安全兜底，避免工具管线永久挂起（_settle 会一并清掉上面的 timer）。
            const listeners = this.ctx._listeners?.get?.(USER_QUESTIONS_EVENTS.QUESTIONS_REQUEST) || [];
            if (listeners.length === 0) {
                this._settle(request.requestId, {
                    kind: this.config.noUiPolicy === 'cancel' ? QUESTION_RESOLVE_KINDS.CANCELLED : QUESTION_RESOLVE_KINDS.UNAVAILABLE,
                    reason: 'no-ui',
                });
            }
        });
    }

    /** UI 提交答案。rawAnswers 形如 { [id]: { selected:[], custom:'' } } 或数组。 */
    resolve(requestId, rawAnswers) {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        const { answers } = normalizeAnswers(entry.request.questions, rawAnswers);
        this._settle(requestId, { kind: QUESTION_RESOLVE_KINDS.ANSWERED, answers, resolvedAt: Date.now() });
        return true;
    }

    /** UI 主动跳过（不提供答案）。 */
    skip(requestId, reason = 'user-skipped') {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        this._settle(requestId, { kind: QUESTION_RESOLVE_KINDS.SKIPPED, reason });
        return true;
    }

    /** 取消单个提问。 */
    cancel(requestId, reason = 'cancelled') {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        this._settle(requestId, { kind: QUESTION_RESOLVE_KINDS.CANCELLED, reason });
        return true;
    }

    /** 中止所有挂起提问（turn 中止 / 新会话切换时调用）。 */
    cancelAll(reason = 'turn-ended') {
        for (const id of [...this.pending.keys()]) {
            this._settle(id, { kind: QUESTION_RESOLVE_KINDS.CANCELLED, reason });
        }
    }

    _settle(requestId, resolution) {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        if (entry.timer) clearTimeout(entry.timer);
        const payload = { requestId, ...entry.request, ...resolution };
        this.ctx.emit(USER_QUESTIONS_EVENTS.QUESTIONS_RESOLVED, payload);
        if (resolution.kind === QUESTION_RESOLVE_KINDS.CANCELLED) {
            this.ctx.emit(USER_QUESTIONS_EVENTS.QUESTIONS_CANCELLED, payload);
        }
        entry.resolve(payload);
    }
}

/** 插件挂载函数（供 ctx.plugin(UserQuestionsService, config)）。 */
export function userQuestionsPlugin(ctx, config) {
    return new UserQuestionsService(ctx, config);
}
