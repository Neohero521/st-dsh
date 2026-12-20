// src/dsh/action-cards.js
// 通用动作卡服务（P1-8，对应 dsh interaction 动作/表单卡的浏览器精简语义，MIT）。
//
// 与 approval / user-questions 同构，共同构成插件的「统一交互 seam」：
//   模型调用 action_card 工具
//     → 工具 execute 调 ctx.actionCards.ask(card)，返回 Promise
//     → 服务 emit action-cards/request，UI 渲染动作卡（确认 / 选择 / 表单 / 进度）
//     → 用户点动作按钮（可附带表单值）→ ctx.actionCards.submit(requestId, payload)
//     → Promise 以归一化结果 resolve，工具把动作与字段格式化后回灌模型
//   用户跳过 / 超时 / turn 中止 → skip / 超时 / cancelAll 结算。
//
// 与 ask_user_question 的分工：
//   - ask_user_question：以「答案」为中心（单选/多选/自由文本，批量问题），适合澄清；
//   - action_card：以「动作」为中心（带 id/value/样式的按钮 + 结构化表单字段 + 进度展示），
//     适合确认执行、选择操作、填写表单、展示进度并等待用户决策。
//
// 本文件只含纯函数与服务类，不依赖 DOM，可在 Node 单测中直接使用。

import { ACTION_CARDS_EVENTS } from './events.js';

/** 动作卡呈现形态。 */
export const ACTION_CARD_KINDS = {
    CONFIRM: 'confirm',   // 阻塞式确认（默认补 确认/取消 两个动作）
    CHOICE: 'choice',     // 多动作选择
    FORM: 'form',         // 结构化表单（默认补 提交 动作）
    PROGRESS: 'progress', // 进度展示 + 等待动作（如取消）
};

/** 一次动作卡请求的最终结算种类（与 questions 对齐）。 */
export const ACTION_CARD_RESOLVE_KINDS = {
    ANSWERED: 'answered',       // 用户点击了动作并提交
    SKIPPED: 'skipped',         // 用户主动跳过
    TIMED_OUT: 'timed-out',     // 前台等待超时
    CANCELLED: 'cancelled',    // 外部取消（turn 中止）
    UNAVAILABLE: 'unavailable',// 无 UI 消费者且策略为 fail
    INVALID: 'invalid',         // 请求参数非法（不挂起）
};

const ACTION_STYLES = ['primary', 'danger', 'ghost', 'default'];
const FIELD_TYPES = ['text', 'textarea', 'number', 'select', 'checkbox'];

const MAX_ACTIONS = 8;
const MAX_FIELDS = 8;
const MAX_OPTIONS = 12;
const MAX_ACTION_LABEL = 120;
const MAX_TITLE = 200;
const MAX_BODY = 4000;
const MAX_FIELD_LABEL = 120;
const MAX_PLACEHOLDER = 200;
const MAX_FIELD_TEXT = 4000;

function asString(v) {
    return v == null ? '' : String(v);
}

function truncate(s, n) {
    const str = asString(s);
    return str.length > n ? str.slice(0, n) : str;
}

export function normalizeCardKind(v) {
    const s = asString(v).trim().toLowerCase();
    return Object.values(ACTION_CARD_KINDS).includes(s) ? s : ACTION_CARD_KINDS.CHOICE;
}

function normalizeActionStyle(v) {
    const s = asString(v).trim().toLowerCase();
    return ACTION_STYLES.includes(s) ? s : 'default';
}

/** 归一化单个动作按钮。字符串简写 → {id,label,style,value,confirm}。 */
export function normalizeAction(raw, index = 0) {
    if (raw == null) throw new Error(`第 ${index + 1} 个动作不能为空`);
    if (typeof raw === 'string') {
        const label = truncate(raw.trim(), MAX_ACTION_LABEL);
        if (!label) throw new Error(`第 ${index + 1} 个动作文本为空`);
        return { id: `a_${index + 1}`, label, style: 'default', value: label, confirm: false };
    }
    if (typeof raw !== 'object') throw new Error(`第 ${index + 1} 个动作必须是字符串或对象`);
    const label = truncate(asString(raw.label ?? raw.text ?? raw.id).trim(), MAX_ACTION_LABEL);
    if (!label) throw new Error(`第 ${index + 1} 个动作缺少 label`);
    // id 仅取自显式 id（缺省回退 label）；value 是回传值，可与 id 不同（数字/布尔/对象），缺省回退 label。
    const id = asString(raw.id ?? label).trim() || `a_${index + 1}`;
    return {
        id,
        label,
        style: normalizeActionStyle(raw.style),
        value: raw.value !== undefined ? raw.value : label,
        confirm: raw.confirm === true,
    };
}

/** 归一化单个表单字段。 */
export function normalizeField(raw, index = 0) {
    if (raw == null || typeof raw !== 'object') throw new Error(`第 ${index + 1} 个字段必须是对象`);
    const label = truncate(asString(raw.label ?? raw.name ?? raw.id).trim(), MAX_FIELD_LABEL);
    if (!label) throw new Error(`第 ${index + 1} 个字段缺少 label`);
    const id = asString(raw.id ?? raw.name ?? label).trim() || `f_${index + 1}`;
    const type = FIELD_TYPES.includes(asString(raw.type).trim().toLowerCase())
        ? asString(raw.type).trim().toLowerCase()
        : 'text';

    let options = [];
    if (type === 'select' && Array.isArray(raw.options)) {
        options = raw.options.slice(0, MAX_OPTIONS).map((o) => {
            if (o == null) return null;
            if (typeof o === 'string') {
                const text = truncate(o.trim(), MAX_FIELD_LABEL);
                return text ? { label: text, value: text } : null;
            }
            const optLabel = truncate(asString(o.label ?? o.text ?? o.value).trim(), MAX_FIELD_LABEL);
            if (!optLabel) return null;
            return { label: optLabel, value: o.value !== undefined ? o.value : optLabel };
        }).filter(Boolean);
    }

    const field = {
        id,
        label,
        type,
        required: raw.required === true,
        placeholder: truncate(asString(raw.placeholder).trim(), MAX_PLACEHOLDER),
        options,
    };
    if (raw.default !== undefined && raw.default !== null) {
        if (type === 'checkbox') field.default = raw.default === true || raw.default === 'true';
        else if (type === 'number') {
            const n = Number(raw.default);
            if (Number.isFinite(n)) field.default = n;
        } else field.default = truncate(asString(raw.default), MAX_FIELD_TEXT);
    }
    if (type === 'number') {
        if (Number.isFinite(Number(raw.min))) field.min = Number(raw.min);
        if (Number.isFinite(Number(raw.max))) field.max = Number(raw.max);
    }
    if (Number.isFinite(Number(raw.maxLength))) field.maxLength = Math.max(1, Math.floor(Number(raw.maxLength)));
    return field;
}

/**
 * 校验并归一化整张动作卡。
 * @returns {{ok:boolean, errors:string[], card:object|null}}
 */
export function validateActionCard(raw) {
    const errors = [];
    if (!raw || typeof raw !== 'object') {
        return { ok: false, errors: ['动作卡必须是对象'], card: null };
    }

    const title = truncate(asString(raw.title ?? raw.heading).trim(), MAX_TITLE);
    if (!title) errors.push('动作卡缺少 title 标题');
    const kind = normalizeCardKind(raw.kind);
    const body = truncate(asString(raw.body ?? raw.description ?? raw.detail).trim(), MAX_BODY);

    const actions = [];
    const actionIds = new Set();
    if (Array.isArray(raw.actions)) {
        if (raw.actions.length > MAX_ACTIONS) errors.push(`动作最多 ${MAX_ACTIONS} 个`);
        raw.actions.slice(0, MAX_ACTIONS).forEach((a, i) => {
            try {
                const action = normalizeAction(a, i);
                if (actionIds.has(action.id)) errors.push(`动作 id 重复：${action.id}`);
                actionIds.add(action.id);
                actions.push(action);
            } catch (e) { errors.push(e.message); }
        });
    }

    const fields = [];
    const fieldIds = new Set();
    if (Array.isArray(raw.fields)) {
        if (raw.fields.length > MAX_FIELDS) errors.push(`表单字段最多 ${MAX_FIELDS} 个`);
        raw.fields.slice(0, MAX_FIELDS).forEach((f, i) => {
            try {
                const field = normalizeField(f, i);
                if (fieldIds.has(field.id)) errors.push(`字段 id 重复：${field.id}`);
                fieldIds.add(field.id);
                fields.push(field);
            } catch (e) { errors.push(e.message); }
        });
    }
    for (const f of fields) {
        if (f.type === 'select' && f.options.length === 0) {
            errors.push(`下拉字段「${f.label}」至少需要一个 options`);
        }
    }

    // 进度展示（可选）：current/total 归一并 clamp。
    let progress = null;
    if (raw.progress && typeof raw.progress === 'object') {
        const total = Number(raw.progress.total);
        if (Number.isFinite(total) && total > 0) {
            let current = Number(raw.progress.current);
            if (!Number.isFinite(current)) current = 0;
            current = Math.max(0, Math.min(current, total));
            progress = {
                current,
                total: Math.floor(total),
                label: truncate(asString(raw.progress.label).trim(), MAX_FIELD_LABEL),
            };
        } else {
            errors.push('progress.total 必须是正整数');
        }
    }

    // 保证卡片至少有一个可交互动作；按形态补默认动作。
    if (actions.length === 0 && errors.length === 0) {
        if (kind === ACTION_CARD_KINDS.CONFIRM) {
            actions.push(
                { id: 'confirm', label: '确认', style: 'primary', value: true, confirm: false },
                { id: 'cancel', label: '取消', style: 'ghost', value: false, confirm: false },
            );
        } else if (fields.length > 0 || kind === ACTION_CARD_KINDS.FORM) {
            actions.push({ id: 'submit', label: '提交', style: 'primary', value: 'submit', confirm: false });
        } else if (kind === ACTION_CARD_KINDS.PROGRESS) {
            actions.push({ id: 'cancel', label: '取消', style: 'ghost', value: false, confirm: false });
        } else {
            errors.push('动作卡至少需要一个 actions 按钮或 fields 表单字段');
        }
    }

    let timeoutMs = null;
    if (Number.isFinite(Number(raw.timeoutMs)) && Number(raw.timeoutMs) > 0) {
        timeoutMs = Number(raw.timeoutMs);
    }

    const card = {
        title,
        body,
        kind,
        actions,
        fields,
        progress,
        dismissible: raw.dismissible !== false,
        timeoutMs,
    };
    return { ok: errors.length === 0, errors, card };
}

/** 构造一次动作卡请求（校验 + 稳定 requestId + 时间戳）。 */
export function buildActionCardRequest({ card, callId, sessionId, agentId, timeoutMs, now = Date.now() } = {}) {
    const { ok, errors, card: normalized } = validateActionCard(card);
    if (!ok) throw new Error(errors.join('；'));
    const explicitTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : null;
    return {
        requestId: `ac_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        ...normalized,
        timeoutMs: explicitTimeout ?? normalized.timeoutMs,
        callId: callId || null,
        sessionId: sessionId || null,
        agentId: agentId || null,
        createdAt: now,
    };
}

/**
 * 依据卡片定义归一化用户提交。
 * @param {object} card 归一化卡片（含 actions/fields）
 * @param {object} raw { actionId/action, actionValue/value, values/fields }
 * @returns {{ok:boolean, errors:string[], actionId?:string, actionValue?:*, values?:object}}
 */
export function normalizeCardSubmission(card, raw) {
    if (!card || typeof card !== 'object') return { ok: false, errors: ['卡片定义缺失'] };
    if (!raw || typeof raw !== 'object') return { ok: false, errors: ['提交内容无效'] };

    const actionId = asString(raw.actionId ?? raw.action).trim();
    const action = (card.actions || []).find((a) => a.id === actionId);
    if (!action) return { ok: false, errors: [`未知动作：${actionId || '(空)'}`] };
    const actionValue = raw.actionValue !== undefined ? raw.actionValue : raw.value;

    const rawValues = raw.values ?? raw.fields ?? {};
    const rawMap = rawValues && typeof rawValues === 'object' ? rawValues : {};
    const errors = [];
    const values = {};

    for (const field of card.fields || []) {
        let v = rawMap[field.id];
        if (v === undefined) v = field.default !== undefined ? field.default : (field.type === 'checkbox' ? false : '');

        if (field.type === 'checkbox') {
            values[field.id] = v === true || v === 'true' || v === 1 || v === '1';
            continue;
        }

        if (field.type === 'number') {
            const text = asString(v).trim();
            if (text === '') {
                if (field.required) errors.push(`字段「${field.label}」为必填`);
                values[field.id] = null;
                continue;
            }
            const n = Number(text);
            if (!Number.isFinite(n)) { errors.push(`字段「${field.label}」必须是数字`); values[field.id] = null; continue; }
            if (field.min !== undefined && n < field.min) errors.push(`字段「${field.label}」不能小于 ${field.min}`);
            if (field.max !== undefined && n > field.max) errors.push(`字段「${field.label}」不能大于 ${field.max}`);
            values[field.id] = n;
            continue;
        }

        if (field.type === 'select') {
            const text = asString(v).trim();
            if (!text) {
                if (field.required) errors.push(`字段「${field.label}」为必填`);
                values[field.id] = '';
                continue;
            }
            const hit = field.options.find((o) => String(o.value) === text || o.label === text);
            if (!hit) { errors.push(`字段「${field.label}」选择了非法选项`); values[field.id] = text; continue; }
            values[field.id] = hit.value;
            continue;
        }

        // text / textarea
        let text = truncate(asString(v).trim(), MAX_FIELD_TEXT);
        if (field.maxLength && text.length > field.maxLength) text = text.slice(0, field.maxLength);
        if (field.required && !text) errors.push(`字段「${field.label}」为必填`);
        values[field.id] = text;
    }

    if (errors.length) return { ok: false, errors };
    return { ok: true, actionId, actionValue, values };
}

function formatFieldValue(field, value) {
    if (field.type === 'checkbox') return value ? '是' : '否';
    if (field.type === 'select') {
        const hit = (field.options || []).find((o) => String(o.value) === String(value));
        return hit ? hit.label : asString(value);
    }
    return asString(value);
}

/** 把结算结果格式化为可回灌模型的工具结果。 */
export function formatActionResultForModel(resolution) {
    const kind = resolution?.kind;
    if (kind !== ACTION_CARD_RESOLVE_KINDS.ANSWERED) {
        const message = kind === ACTION_CARD_RESOLVE_KINDS.SKIPPED ? '用户跳过了本次动作卡'
            : kind === ACTION_CARD_RESOLVE_KINDS.TIMED_OUT ? '用户未在时限内操作，动作卡超时'
            : kind === ACTION_CARD_RESOLVE_KINDS.CANCELLED ? '动作卡被取消（turn 中止）'
            : kind === ACTION_CARD_RESOLVE_KINDS.UNAVAILABLE ? '当前没有可用的动作卡界面，无法向用户呈现动作'
            : kind === ACTION_CARD_RESOLVE_KINDS.INVALID ? '动作卡参数非法'
            : '动作卡未完成';
        return { ok: false, code: kind || 'no-action', message, actionId: null, values: {} };
    }

    const actions = resolution.actions || [];
    const fields = resolution.fields || [];
    const action = actions.find((a) => a.id === resolution.actionId);
    const actionLabel = action?.label || resolution.actionId;
    const lines = [`用户点击动作「${actionLabel}」(id=${resolution.actionId})`];
    const values = resolution.values || {};
    for (const field of fields) {
        const v = values[field.id];
        if (v === '' || v === null || v === undefined || v === false) continue;
        lines.push(`- ${field.label} => ${formatFieldValue(field, v)}`);
    }
    return {
        ok: true,
        code: ACTION_CARD_RESOLVE_KINDS.ANSWERED,
        actionId: resolution.actionId,
        action: resolution.actionId,
        value: resolution.actionValue,
        values,
        summary: lines.join('\n'),
    };
}

/** 从会话事件流投影动作卡状态（纯函数，便于回放 / 测试）。 */
export function projectActionCards(events = []) {
    const active = new Map();
    const settled = [];
    for (const e of events || []) {
        const type = e?.type || e?.event;
        const data = e?.data || e;
        if (type === ACTION_CARDS_EVENTS.CARD_REQUEST || type === 'action-cards/request') {
            if (data?.requestId) active.set(data.requestId, data);
        } else if (type === ACTION_CARDS_EVENTS.CARD_RESOLVED || type === 'action-cards/resolved') {
            const req = data?.requestId ? active.get(data.requestId) : null;
            if (data?.requestId) active.delete(data.requestId);
            settled.push({ request: req || null, resolution: data || {} });
        } else if (type === ACTION_CARDS_EVENTS.CARD_CANCELLED || type === 'action-cards/cancelled') {
            const req = data?.requestId ? active.get(data.requestId) : null;
            if (data?.requestId) active.delete(data.requestId);
            settled.push({ request: req || null, resolution: { kind: ACTION_CARD_RESOLVE_KINDS.CANCELLED, ...(data || {}) } });
        }
    }
    return { active: [...active.values()], settled };
}

/**
 * 通用动作卡服务。注册为 ctx.actionCards。
 * 配置：defaultTimeoutMs（默认 300000=5min；0 不超时）、noUiPolicy 'fail'|'cancel'。
 */
export class ActionCardsService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            defaultTimeoutMs: config.defaultTimeoutMs ?? 300000,
            noUiPolicy: config.noUiPolicy === 'cancel' ? 'cancel' : 'fail',
        };
        /** @type {Map<string, {resolve:(r:object)=>void, request:object, timer:any}>} */
        this.pending = new Map();
        ctx.service('actionCards', this);
    }

    configure(patch = {}) {
        if (Number.isFinite(patch.defaultTimeoutMs)) this.config.defaultTimeoutMs = Number(patch.defaultTimeoutMs);
        if (patch.noUiPolicy === 'fail' || patch.noUiPolicy === 'cancel') this.config.noUiPolicy = patch.noUiPolicy;
    }

    /** 发起一张动作卡，返回结算 Promise。 */
    ask(req = {}) {
        let request;
        try {
            request = buildActionCardRequest({
                card: req.card ?? req,
                callId: req.callId,
                sessionId: req.session?.id ?? req.sessionId,
                agentId: req.agent?.id ?? req.agentId,
                timeoutMs: req.timeoutMs ?? this.config.defaultTimeoutMs,
            });
        } catch (e) {
            return Promise.resolve({
                kind: ACTION_CARD_RESOLVE_KINDS.INVALID,
                code: ACTION_CARD_RESOLVE_KINDS.INVALID,
                message: String(e?.message || e),
                actions: [],
                fields: [],
                values: {},
            });
        }

        return new Promise((resolve) => {
            const entry = { resolve, request, timer: null };
            this.pending.set(request.requestId, entry);

            if (request.timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    this._settle(request.requestId, { kind: ACTION_CARD_RESOLVE_KINDS.TIMED_OUT, timedOut: true });
                }, request.timeoutMs);
            }

            this.ctx.emit(ACTION_CARDS_EVENTS.CARD_REQUEST, request);

            const listeners = this.ctx._listeners?.get?.(ACTION_CARDS_EVENTS.CARD_REQUEST) || [];
            if (listeners.length === 0) {
                this._settle(request.requestId, {
                    kind: this.config.noUiPolicy === 'cancel' ? ACTION_CARD_RESOLVE_KINDS.CANCELLED : ACTION_CARD_RESOLVE_KINDS.UNAVAILABLE,
                    reason: 'no-ui',
                });
            }
        });
    }

    /** UI 提交动作与表单值。校验失败返回 {ok:false,errors} 且不结算（UI 提示重填）。 */
    submit(requestId, raw) {
        const entry = this.pending.get(requestId);
        if (!entry) return { ok: false, errors: ['动作卡不存在或已结算'] };
        const sub = normalizeCardSubmission(entry.request, raw);
        if (!sub.ok) return sub;
        this._settle(requestId, {
            kind: ACTION_CARD_RESOLVE_KINDS.ANSWERED,
            actionId: sub.actionId,
            actionValue: sub.actionValue,
            values: sub.values,
            submittedAt: Date.now(),
        });
        return { ok: true };
    }

    /** UI 主动跳过。 */
    skip(requestId, reason = 'user-skipped') {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        this._settle(requestId, { kind: ACTION_CARD_RESOLVE_KINDS.SKIPPED, reason });
        return true;
    }

    /** 取消单张卡。 */
    cancel(requestId, reason = 'cancelled') {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        this._settle(requestId, { kind: ACTION_CARD_RESOLVE_KINDS.CANCELLED, reason });
        return true;
    }

    /** 中止所有挂起卡（turn 中止 / 新会话切换）。 */
    cancelAll(reason = 'turn-ended') {
        for (const id of [...this.pending.keys()]) {
            this._settle(id, { kind: ACTION_CARD_RESOLVE_KINDS.CANCELLED, reason });
        }
    }

    /** 更新挂起卡的进度（不结算），供未来进度推送 / 外部桥接使用。 */
    updateProgress(requestId, patch = {}) {
        const entry = this.pending.get(requestId);
        if (!entry) return false;
        const total = Number(patch.total ?? entry.request.progress?.total);
        if (!Number.isFinite(total) || total <= 0) return false;
        let current = Number(patch.current ?? entry.request.progress?.current ?? 0);
        if (!Number.isFinite(current)) current = 0;
        current = Math.max(0, Math.min(current, Math.floor(total)));
        entry.request.progress = {
            current,
            total: Math.floor(total),
            label: patch.label !== undefined ? truncate(asString(patch.label).trim(), MAX_FIELD_LABEL) : (entry.request.progress?.label || ''),
        };
        this.ctx.emit(ACTION_CARDS_EVENTS.CARD_UPDATED, { requestId, progress: entry.request.progress });
        return true;
    }

    _settle(requestId, resolution) {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        if (entry.timer) clearTimeout(entry.timer);
        const payload = { requestId, ...entry.request, ...resolution };
        this.ctx.emit(ACTION_CARDS_EVENTS.CARD_RESOLVED, payload);
        if (resolution.kind === ACTION_CARD_RESOLVE_KINDS.CANCELLED) {
            this.ctx.emit(ACTION_CARDS_EVENTS.CARD_CANCELLED, payload);
        }
        entry.resolve(payload);
    }
}

/** 插件挂载函数（供 ctx.plugin(ActionCardsService, config)）。 */
export function actionCardsPlugin(ctx, config) {
    return new ActionCardsService(ctx, config);
}
