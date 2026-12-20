// src/dsh/goal.js
// 长期目标子系统（精简移植 deepseek-ai/deepseek-harness packages/goal，MIT）。
//
// 上游语义（packages/goal/goal/src/{types,domain,fold,runtime}.ts）：
//   - 事件溯源：每次持久变更追加一条 goal/change 会话事件（完整快照或 clear 墓碑），
//     严格折叠/投影只从事件派生；GoalRef{id,revision} 做 CAS，每次获准变更 revision+1；
//   - 持久阶段 phase：active | paused | blocked | complete；blocked 是唯一「因问题停止」的持久态，
//     携带 lower-kebab-case 稳定 code + 人/模型可读 message；
//   - activation（armed/disarmed）是进程本地续跑资格，绝不持久化；
//   - 服务方法 create/edit/pause/resume/complete/block/clear/disarm/get；
//   - round 归属：获准的 goal user/message 轮次标注连续正整数 round 与当前 revision，回放严格校验。
//
// st-dsh 浏览器适配（与 todo/repeat-guard 同构）：
//   - 不引入 dsh-session projection / cordis scope / agent 精确实例校验；以 st-dsh Session
//     （events/append/deriveMessages/toJSON）为事件日志，GoalService 注册 ctx.goals，方法以 session 为主参数；
//   - goal/change 是 log-only 事件（不在 SURFACE_TYPES 白名单），不进模型 deriveMessages 历史，
//     随 session.toJSON() 持久化，刷新后由 foldGoal 回放恢复；
//   - st-dsh 主对话由用户发送驱动，默认【不自动发起无用户确认的新 turn】：v0.56 只在每 turn 第一步
//     把 active 目标摘要作为瞬态消息注入（agent/pre-step，不持久化）；自动续跑（goal-round-driver）留待后续；
//   - 写操作经 goal 高危工具走审批管线；/goal 命令由用户主动输入直接执行（等同授权）。

import { SESSION_EVENTS, GOAL_EVENTS, AGENT_EVENTS } from './events.js';

export const GOAL_CHANGE_VERSION = 1;

export const GOAL_PHASES = ['active', 'paused', 'blocked', 'complete'];

export const GOAL_OPERATIONS = ['create', 'edit', 'pause', 'resume', 'complete', 'block', 'clear'];

export const GOAL_ERROR_CODES = {
    AGENT_NOT_LIVE: 'GOAL_AGENT_NOT_LIVE',
    NOT_FOUND: 'GOAL_NOT_FOUND',
    ALREADY_EXISTS: 'GOAL_ALREADY_EXISTS',
    STALE_REVISION: 'GOAL_STALE_REVISION',
    INVALID_OBJECTIVE: 'GOAL_INVALID_OBJECTIVE',
    INVALID_MAX_ROUNDS: 'GOAL_INVALID_MAX_ROUNDS',
    INVALID_BLOCK_REASON: 'GOAL_INVALID_BLOCK_REASON',
    INVALID_EDIT: 'GOAL_INVALID_EDIT',
    INVALID_TRANSITION: 'GOAL_INVALID_TRANSITION',
    STATE_CORRUPT: 'GOAL_STATE_CORRUPT',
};

export const DEFAULT_GOAL_CONFIG = {
    enabled: true,
    defaultMaxRounds: 256,
    blockedAfterRounds: 0, // 0=不启用 blocked 轮次阈值（st-dsh 默认不自动续跑，roundsStarted 不自动增长）
    injectContext: true,
};

/** 目标领域错误（带稳定机器可读 code）。 */
export class GoalError extends Error {
    constructor(message, code = GOAL_ERROR_CODES.STATE_CORRUPT) {
        super(message);
        this.name = 'GoalError';
        this.code = code;
    }
}

/** 生成浏览器安全的目标 id（无 node:crypto 依赖）。 */
export function newGoalId() {
    const rand = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
        : Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return `goal-${Date.now().toString(36)}-${rand}`;
}

/** 校验并 trim 目标描述。 */
export function resolveObjective(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new GoalError('goal objective 必须是非空字符串', GOAL_ERROR_CODES.INVALID_OBJECTIVE);
    }
    return value.trim();
}

/** 校验正整数轮次上限；fallback 用于创建时省略。 */
export function resolveMaxGoalRounds(value, fallback = DEFAULT_GOAL_CONFIG.defaultMaxRounds) {
    if (value === undefined || value === null || value === '') {
        const fb = Number(fallback);
        if (!Number.isSafeInteger(fb) || fb < 1) {
            throw new GoalError('defaultMaxGoalRounds 必须是正整数', GOAL_ERROR_CODES.INVALID_MAX_ROUNDS);
        }
        return fb;
    }
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1) {
        throw new GoalError('maxGoalRounds 必须是正安全整数', GOAL_ERROR_CODES.INVALID_MAX_ROUNDS);
    }
    return n;
}

/** 校验阻塞原因：lower-kebab-case code + 非空 message（message 归一 trim）。 */
export function resolveBlockReason(reason) {
    const record = (reason && typeof reason === 'object' && !Array.isArray(reason)) ? reason : null;
    const code = record?.code;
    const message = record?.message;
    if (typeof code !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(code)
        || typeof message !== 'string' || message.trim().length === 0) {
        throw new GoalError(
            'block reason 需要 lower-kebab-case code 与非空 message',
            GOAL_ERROR_CODES.INVALID_BLOCK_REASON,
        );
    }
    return { code, message: message.trim() };
}

/** 宽容规范化服务配置（坏值回退默认，不拖垮启动）。 */
export function normalizeGoalConfig(input = {}) {
    const defaultMax = Number(input.defaultMaxRounds);
    const blockedAfter = Number(input.blockedAfterRounds);
    return {
        enabled: input.enabled !== false,
        defaultMaxRounds: Number.isSafeInteger(defaultMax) && defaultMax >= 1
            ? defaultMax : DEFAULT_GOAL_CONFIG.defaultMaxRounds,
        blockedAfterRounds: Number.isSafeInteger(blockedAfter) && blockedAfter >= 0
            ? blockedAfter : DEFAULT_GOAL_CONFIG.blockedAfterRounds,
        injectContext: input.injectContext !== false,
    };
}

/* ---------------- 事件溯源严格折叠（对齐上游 fold.ts） ---------------- */

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value, field) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`goal change ${field} 必须是正安全整数`);
    }
    return value;
}

function nonNegativeInteger(value, field) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`goal change ${field} 必须是非负安全整数`);
    }
    return value;
}

function decodeBlockReason(value) {
    if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'code,message') {
        throw new Error('goal change goal.blockedReason 必须恰好含 code 与 message 字段');
    }
    if (typeof value.code !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.code)) {
        throw new Error('goal change goal.blockedReason.code 必须是 lower-kebab-case');
    }
    if (typeof value.message !== 'string' || value.message.trim().length === 0
        || value.message !== value.message.trim()) {
        throw new Error('goal change goal.blockedReason.message 必须非空且已归一');
    }
    return { code: value.code, message: value.message };
}

function decodeSnapshot(value) {
    if (!isRecord(value)) throw new Error('goal change goal 必须是对象');
    if (typeof value.id !== 'string' || value.id.length === 0) {
        throw new Error('goal change goal.id 必须是非空字符串');
    }
    if (typeof value.objective !== 'string' || value.objective.trim().length === 0
        || value.objective !== value.objective.trim()) {
        throw new Error('goal change goal.objective 必须非空且已归一');
    }
    if (typeof value.phase !== 'string' || !GOAL_PHASES.includes(value.phase)) {
        throw new Error('goal change goal.phase 非法');
    }
    const phase = value.phase;
    const expectedKeys = phase === 'blocked'
        ? 'blockedReason,id,maxGoalRounds,objective,phase,revision'
        : 'id,maxGoalRounds,objective,phase,revision';
    if (Object.keys(value).sort().join(',') !== expectedKeys) {
        throw new Error(`goal change goal for phase ${phase} 必须恰好含 ${expectedKeys} 字段`);
    }
    return {
        id: value.id,
        revision: positiveInteger(value.revision, 'goal.revision'),
        objective: value.objective,
        phase,
        maxGoalRounds: positiveInteger(value.maxGoalRounds, 'goal.maxGoalRounds'),
        ...(phase === 'blocked' ? { blockedReason: decodeBlockReason(value.blockedReason) } : {}),
    };
}

function decodeRef(value) {
    if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'id,revision') {
        throw new Error('goal clear 墓碑必须恰好含 id 与 revision 字段');
    }
    if (typeof value.id !== 'string' || value.id.length === 0) {
        throw new Error('goal clear 墓碑 id 必须是非空字符串');
    }
    return { id: value.id, revision: positiveInteger(value.revision, 'cleared.revision') };
}

/** 解码一条声明为 goal/change 的值；无关值返回 undefined；畸形变更大声抛错。 */
export function decodeGoalChange(value) {
    if (!isRecord(value) || value.kind !== 'goal/change') return undefined;
    if (value.version !== GOAL_CHANGE_VERSION) {
        throw new Error(`不支持的 goal change 版本 ${String(value.version)}`);
    }
    if (value.operation === 'clear') {
        const allowed = ['cleared', 'clearedAt', 'kind', 'operation', 'version'];
        if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
            throw new Error(`goal clear change 必须恰好含 ${allowed.sort().join(',')} 字段`);
        }
        return {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation: 'clear',
            cleared: decodeRef(value.cleared), clearedAt: nonNegativeInteger(value.clearedAt, 'clearedAt'),
        };
    }
    if (typeof value.operation !== 'string'
        || !GOAL_OPERATIONS.includes(value.operation) || value.operation === 'clear') {
        throw new Error('goal change operation 非法');
    }
    const allowed = ['createdAt', 'goal', 'kind', 'operation', 'roundsStarted', 'updatedAt', 'version'];
    if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
        throw new Error(`goal snapshot change 必须恰好含 ${allowed.sort().join(',')} 字段`);
    }
    const createdAt = nonNegativeInteger(value.createdAt, 'createdAt');
    const updatedAt = nonNegativeInteger(value.updatedAt, 'updatedAt');
    if (updatedAt < createdAt) throw new Error('goal change updatedAt 不能早于 createdAt');
    return {
        kind: 'goal/change', version: GOAL_CHANGE_VERSION,
        operation: value.operation, goal: decodeSnapshot(value.goal),
        roundsStarted: nonNegativeInteger(value.roundsStarted, 'roundsStarted'),
        createdAt, updatedAt,
    };
}

export function emptyGoalFoldState() {
    return { goal: undefined, roundsStarted: 0, createdAt: undefined, updatedAt: undefined, lastRef: undefined, seenGoalIds: new Set() };
}

export function goalChangeRef(change) {
    return change.operation === 'clear'
        ? change.cleared
        : { id: change.goal.id, revision: change.goal.revision };
}

function requireSameDefinition(current, next, operation) {
    if (next.objective !== current.objective || next.maxGoalRounds !== current.maxGoalRounds) {
        throw new Error(`goal ${operation} 不能改变 objective 或 maxGoalRounds`);
    }
}

function requireNextRevision(current, next, operation) {
    if (next.id !== current.id || next.revision !== current.revision + 1) {
        throw new Error(`goal ${operation} 必须把当前目标推进一个修订号`);
    }
}

function validateSnapshotTransition(state, change, current) {
    const next = change.goal;
    requireNextRevision(current, next, change.operation);
    if (state.updatedAt === undefined) throw new Error('当前 goal fold 缺少 updatedAt');
    if (change.createdAt !== state.createdAt
        || change.updatedAt < state.updatedAt
        || change.roundsStarted !== state.roundsStarted) {
        throw new Error(`goal ${change.operation} 未保持当前计数器与时间戳`);
    }
    switch (change.operation) {
        case 'edit':
            if (next.phase !== current.phase
                || JSON.stringify(next.blockedReason) !== JSON.stringify(current.blockedReason)) {
                throw new Error('goal edit 不能改变 phase 或 blocked reason');
            }
            break;
        case 'pause':
            requireSameDefinition(current, next, change.operation);
            if (current.phase !== 'active' || next.phase !== 'paused') {
                throw new Error('goal pause 阶段转换非法');
            }
            break;
        case 'resume': {
            requireSameDefinition(current, next, change.operation);
            const resumable = new Set(['active', 'paused', 'blocked']);
            if (!resumable.has(current.phase) || next.phase !== 'active'
                || state.roundsStarted >= next.maxGoalRounds) {
                throw new Error('goal resume 阶段转换非法或轮次预算已耗尽');
            }
            break;
        }
        case 'complete':
            requireSameDefinition(current, next, change.operation);
            if (current.phase === 'complete' || next.phase !== 'complete') {
                throw new Error('goal complete 阶段转换非法');
            }
            break;
        case 'block':
            requireSameDefinition(current, next, change.operation);
            if (current.phase !== 'active' || next.phase !== 'blocked') {
                throw new Error('goal block 阶段转换非法');
            }
            break;
        case 'create':
            throw new Error('goal create 不能按当前目标转换校验');
        default:
            throw new Error('未知 goal snapshot operation');
    }
}

/** 把一条已解码变更应用到可变折叠累加器。 */
export function applyGoalChange(state, change) {
    const ref = goalChangeRef(change);
    if (change.operation === 'clear') {
        const current = state.goal;
        if (current === undefined) throw new Error('goal clear 需要存在当前目标');
        requireNextRevision(current, change.cleared, 'clear');
        if (state.updatedAt === undefined) throw new Error('当前 goal fold 缺少 updatedAt');
        if (change.clearedAt < state.updatedAt) throw new Error('goal clear 时间戳不能早于当前更新时间');
        state.goal = undefined;
        state.roundsStarted = 0;
        state.createdAt = undefined;
        state.updatedAt = undefined;
        state.lastRef = ref;
        return;
    }
    if (change.operation === 'create') {
        if (change.goal.revision !== 1 || change.goal.phase !== 'active' || change.roundsStarted !== 0
            || (state.goal !== undefined && state.goal.phase !== 'complete')
            || state.seenGoalIds.has(change.goal.id)) {
            throw new Error('goal create 要求全新 active、revision=1、零轮次且 id 未复用');
        }
        state.seenGoalIds.add(change.goal.id);
    } else {
        const current = state.goal;
        if (current === undefined) throw new Error(`goal ${change.operation} 需要存在当前目标`);
        validateSnapshotTransition(state, change, current);
    }
    state.goal = change.goal;
    state.roundsStarted = change.roundsStarted;
    state.createdAt = change.createdAt;
    state.updatedAt = change.updatedAt;
    state.lastRef = ref;
}

/** 应用一条会话事件到严格 goal fold（goal/change 与 goal 归属的 user/message）。 */
export function applyGoalEvent(state, event) {
    if (event.type === SESSION_EVENTS.GOAL_CHANGE || event.type === 'goal/change') {
        const change = decodeGoalChange(event.data);
        if (change === undefined) throw new Error(`goal change 事件 ${event.seq} 的 kind 非法`);
        applyGoalChange(state, change);
        return;
    }
    if (event.type === SESSION_EVENTS.USER_MESSAGE || event.type === 'user/message') {
        const source = event.data?.source;
        if (!source || source.kind !== 'goal') return;
        if (typeof source.goalId !== 'string' || source.goalId.length === 0
            || !Number.isSafeInteger(source.revision) || source.revision < 1
            || !Number.isSafeInteger(source.round) || source.round < 1) {
            throw new Error('goal message source 非法');
        }
        const current = state.goal;
        if (current === undefined || current.phase !== 'active'
            || source.goalId !== current.id || source.revision !== current.revision
            || source.round !== state.roundsStarted + 1 || source.round > current.maxGoalRounds) {
            throw new Error(`goal round 事件 ${event.seq} 不是 active 目标的下一个获准轮次`);
        }
        state.roundsStarted = source.round;
    }
}

/** 从连续会话事件流折叠当前 goal 投影（activation 刻意不含）。 */
export function foldGoal(events) {
    const state = emptyGoalFoldState();
    for (const event of Array.isArray(events) ? events : []) {
        applyGoalEvent(state, event);
    }
    return {
        ...(state.goal === undefined ? {} : { goal: { ...state.goal } }),
        roundsStarted: state.roundsStarted,
        ...(state.createdAt === undefined ? {} : { createdAt: state.createdAt }),
        ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }),
        ...(state.lastRef === undefined ? {} : { lastRef: { ...state.lastRef } }),
        seenGoalIds: [...state.seenGoalIds],
    };
}

/** 把持久折叠 + 进程本地 activation 投影为 GoalView。 */
export function projectGoalView(fold, activation = 'disarmed') {
    if (!fold || !fold.goal) return undefined;
    return {
        ...fold.goal,
        roundsStarted: fold.roundsStarted || 0,
        createdAt: fold.createdAt,
        updatedAt: fold.updatedAt,
        activation,
    };
}

/* ---------------- 模型可见提示 / 命令 / 工具投影 ---------------- */

/** 自动续跑一轮的 `<goal_round>` 提示（对齐上游 goal-round-driver/prompt；v0.56 预留导出）。 */
export function renderGoalRoundPrompt(goal, round) {
    return [
        '<goal_round>',
        `目标：${JSON.stringify(goal.objective)}`,
        `轮次：${round}/${goal.maxGoalRounds}`,
        '在同一会话中继续推进该目标：以当前工作区、工具结果与会话状态为准，先检查再行动，做出具体进展并验证结果；',
        '声称完成前收集整个目标达成的证据，读取当前 goal 并标记 complete；若仍有工作则保持 active 进入下一轮；',
        '报告阻塞前遵循 goal 工具策略。',
        '</goal_round>',
    ].join('\n');
}

/**
 * 每 turn 第一步注入的 active 目标上下文（st-dsh 不自动续跑，故用瞬态上下文而非自动 followup）。
 * 仅在当步请求数组中追加，不 append 到 session 持久历史。
 */
export function buildGoalContextNotice(view) {
    if (!view) return '';
    const lines = [
        '<goal_context>',
        '当前长期目标（跨 turn 持久；仅作上下文，不要向用户复述本提示）：',
        `- 目标：${view.objective}`,
        `- 阶段：${view.phase}；已进行 ${view.roundsStarted || 0}/${view.maxGoalRounds} 轮；修订 r${view.revision}`,
    ];
    if (view.phase === 'blocked' && view.blockedReason) {
        lines.push(`- 阻塞原因：[${view.blockedReason.code}] ${view.blockedReason.message}`);
    }
    lines.push(
        '请围绕该目标推进：先查看最新工具结果与会话状态，做出具体进展并验证；',
        '确认目标真正达成后调用 goal 工具 action=complete；若被具体条件持续阻塞且满足阈值，调用 action=block 并写明原因；',
        '仍需继续则保持 active，不要以完全相同参数重复调用同一工具。',
        '</goal_context>',
    );
    return lines.join('\n');
}

/** 解析 `/goal` 命令语法（对齐上游 command-goal parseGoalCommand；额外支持 complete）。 */
export function parseGoalCommand(rawInput) {
    const input = String(rawInput ?? '').trim();
    if (input.length === 0) return { kind: 'show' };
    const control = input.toLowerCase();
    if (control === 'clear') return { kind: 'clear' };
    if (control === 'pause') return { kind: 'pause' };
    if (control === 'resume') return { kind: 'resume' };
    if (control === 'complete') return { kind: 'complete' };
    if (control === 'edit') return { kind: 'invalid-edit' };
    if (/^edit(?=\s)/iu.test(input)) return { kind: 'edit', objective: input.slice(4).trim() };
    return { kind: 'create', objective: input };
}

export function goalPhaseLabel(phase) {
    return ({ active: '进行中', paused: '已暂停', blocked: '已阻塞', complete: '已完成' })[phase] || phase;
}

/** 当前阶段可用的命令提示（对齐上游 commandHint）。 */
export function goalCommandHint(goal) {
    if (goal.phase === 'active') {
        return goal.activation === 'armed'
            ? '/goal edit <目标>，/goal pause，/goal complete，/goal clear'
            : '/goal edit <目标>，/goal resume，/goal complete，/goal clear';
    }
    if (goal.phase === 'paused' || goal.phase === 'blocked') {
        return '/goal edit <目标>，/goal resume，/goal complete，/goal clear';
    }
    return '/goal <新目标>，/goal clear';
}

/** 渲染人类可读的 /goal 结果（不暴露 CAS 内部细节）。 */
export function renderGoalCommandResult(title, goal) {
    if (!goal) return `${title}\n当前没有设定长期目标。用法：/goal <目标描述> 新建，或 /goal 查看。`;
    const blocker = goal.phase === 'blocked' && goal.blockedReason
        ? [`阻塞：[${goal.blockedReason.code}] ${goal.blockedReason.message}`]
        : [];
    return [
        title,
        `状态：${goalPhaseLabel(goal.phase)}（${goal.phase}）`,
        ...blocker,
        `目标：${goal.objective}`,
        `轮次：${goal.roundsStarted || 0}/${goal.maxGoalRounds}`,
        `续跑资格：${goal.activation}`,
        '',
        `可用命令：${goalCommandHint(goal)}`,
    ].join('\n');
}

/** 模型工具紧凑输出（对齐上游 goalValue）。 */
export function goalValueForTool(view) {
    if (!view) return { goal: null };
    return {
        goal: {
            id: view.id,
            revision: view.revision,
            objective: view.objective,
            phase: view.phase,
            roundsStarted: view.roundsStarted || 0,
            maxGoalRounds: view.maxGoalRounds,
            ...(view.blockedReason ? { blockedReason: { code: view.blockedReason.code, message: view.blockedReason.message } } : {}),
        },
        activation: view.activation,
    };
}

/* ---------------- GoalService（ctx.goals） ---------------- */

export class GoalService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = normalizeGoalConfig(config);
        /** @type {WeakMap<object, 'armed'|'disarmed'>} 进程本地 activation（不持久化） */
        this.activations = new WeakMap();
        this._disposers = [];
        ctx.service('goals', this);
        this._disposers.push(ctx.on(AGENT_EVENTS.AGENT_PRE_STEP, (payload, next) => this._onPreStep(payload, next)));
    }

    configure(patch = {}) {
        this.config = normalizeGoalConfig({ ...this.config, ...patch });
        return this.config;
    }

    _activation(session) {
        return this.activations.get(session) || 'disarmed';
    }

    _setActivation(session, activation) {
        if (!session) return;
        const prev = this._activation(session);
        if (prev === activation) return;
        this.activations.set(session, activation);
        try {
            const view = this.get(session);
            this.ctx.emit(GOAL_EVENTS.GOAL_ACTIVATION_CHANGED, {
                sessionId: session.id || null,
                ...(view ? { goal: { id: view.id, revision: view.revision, activation } } : {}),
            });
        } catch { /* 监听器故障隔离 */ }
    }

    /** 严格回放会话事件；损坏时抛 GOAL_STATE_CORRUPT。 */
    _replay(session) {
        if (!session) throw new GoalError('GoalService 缺少 session', GOAL_ERROR_CODES.NOT_FOUND);
        try {
            return foldGoal(session.events || []);
        } catch (err) {
            throw new GoalError(`目标事件回放失败：${String(err?.message || err)}`, GOAL_ERROR_CODES.STATE_CORRUPT);
        }
    }

    _view(session, fold) {
        return projectGoalView(fold, this._activation(session));
    }

    /** 读取当前目标视图（无目标返回 undefined）。 */
    get(session) {
        const fold = this._replay(session);
        return this._view(session, fold);
    }

    _expectCurrent(fold, ref) {
        if (!fold.goal) throw new GoalError('当前没有目标', GOAL_ERROR_CODES.NOT_FOUND);
        const current = fold.goal;
        if (!ref || ref.id !== current.id || Number(ref.revision) !== current.revision) {
            throw new GoalError(
                `目标修订陈旧：传入 ${ref?.id}@${ref?.revision}，当前 ${current.id}@${current.revision}`,
                GOAL_ERROR_CODES.STALE_REVISION,
            );
        }
        return fold;
    }

    _now() {
        return Date.now();
    }

    _scheduleSave(session) {
        try { this.ctx.getService?.('persistence')?.scheduleSave?.(session); } catch { /* 持久化可选 */ }
    }

    _emitChanged(session, operation, ref, view) {
        try {
            this.ctx.emit(GOAL_EVENTS.GOAL_CHANGED, {
                session,
                change: { operation, ref: { ...ref }, ...(view ? { goal: view } : {}) },
            });
        } catch { /* 监听器故障隔离 */ }
    }

    _append(session, change) {
        const event = session.append(SESSION_EVENTS.GOAL_CHANGE, change);
        this._scheduleSave(session);
        return event;
    }

    /** 创建并 arm 一个目标；已存在非 complete 目标时拒绝（需先 edit/clear）。 */
    create(session, request = {}) {
        const objective = resolveObjective(request.objective);
        const maxGoalRounds = resolveMaxGoalRounds(request.maxGoalRounds, this.config.defaultMaxRounds);
        const fold = this._replay(session);
        const current = fold.goal;
        if (current && current.phase !== 'complete') {
            throw new GoalError(`目标 ${current.id} 已处于 ${current.phase} 阶段；请先 edit 或 clear`, GOAL_ERROR_CODES.ALREADY_EXISTS);
        }
        const now = this._now();
        const goal = { id: newGoalId(), revision: 1, objective, phase: 'active', maxGoalRounds };
        const change = {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation: 'create',
            goal, roundsStarted: 0, createdAt: now, updatedAt: now,
        };
        this._append(session, change);
        this._setActivation(session, 'armed');
        const view = this.get(session);
        this._emitChanged(session, 'create', { id: goal.id, revision: 1 }, view);
        return view;
    }

    /** 局部编辑 objective/轮次上限（不改 phase/blockedReason）；至少一个字段。 */
    edit(session, ref, request = {}) {
        const fold = this._replay(session);
        const currentState = this._expectCurrent(fold, ref);
        const current = currentState.goal;
        if (request.objective === undefined && request.maxGoalRounds === undefined) {
            throw new GoalError('edit 需要提供 objective 和/或 maxGoalRounds', GOAL_ERROR_CODES.INVALID_EDIT);
        }
        const next = {
            ...current,
            revision: current.revision + 1,
            ...(request.objective !== undefined ? { objective: resolveObjective(request.objective) } : {}),
            ...(request.maxGoalRounds !== undefined
                ? { maxGoalRounds: resolveMaxGoalRounds(request.maxGoalRounds, current.maxGoalRounds) } : {}),
        };
        const now = Math.max(this._now(), fold.updatedAt || 0);
        const change = {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation: 'edit',
            goal: next, roundsStarted: fold.roundsStarted, createdAt: fold.createdAt, updatedAt: now,
        };
        this._append(session, change);
        const view = this.get(session);
        this._emitChanged(session, 'edit', { id: next.id, revision: next.revision }, view);
        return view;
    }

    /** 共享阶段转换（pause/complete）。 */
    _transition(session, ref, operation, allowed, phase, activation) {
        const fold = this._replay(session);
        const currentState = this._expectCurrent(fold, ref);
        const current = currentState.goal;
        if (!allowed.includes(current.phase)) {
            throw new GoalError(`不能从 ${current.phase} 执行 ${operation}；允许阶段：${allowed.join('/')}`, GOAL_ERROR_CODES.INVALID_TRANSITION);
        }
        const next = { ...current, revision: current.revision + 1, phase };
        // complete 可从 blocked 转换：非 blocked 快照不得携带 blockedReason（decode 字段集合严格）
        if (phase !== 'blocked') delete next.blockedReason;
        const now = Math.max(this._now(), fold.updatedAt || 0);
        const change = {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation,
            goal: next, roundsStarted: fold.roundsStarted, createdAt: fold.createdAt, updatedAt: now,
        };
        this._append(session, change);
        this._setActivation(session, activation);
        const view = this.get(session);
        this._emitChanged(session, operation, { id: next.id, revision: next.revision }, view);
        return view;
    }

    pause(session, ref) {
        return this._transition(session, ref, 'pause', ['active'], 'paused', 'disarmed');
    }

    resume(session, ref) {
        const fold = this._replay(session);
        const currentState = this._expectCurrent(fold, ref);
        const current = currentState.goal;
        const resumable = ['active', 'paused', 'blocked'];
        if (!resumable.includes(current.phase)) {
            throw new GoalError(`不能从 ${current.phase} resume；允许阶段：${resumable.join('/')}`, GOAL_ERROR_CODES.INVALID_TRANSITION);
        }
        if (current.phase === 'active' && this._activation(session) === 'armed') {
            throw new GoalError('目标已处于 active 且 armed', GOAL_ERROR_CODES.INVALID_TRANSITION);
        }
        if ((fold.roundsStarted || 0) >= current.maxGoalRounds) {
            throw new GoalError(`目标已耗尽 ${current.maxGoalRounds} 轮预算；请先提高 maxGoalRounds`, GOAL_ERROR_CODES.INVALID_TRANSITION);
        }
        const next = { ...current, revision: current.revision + 1, phase: 'active' };
        // blocked → active 恢复时清除阻塞原因（active 快照不含 blockedReason 字段）
        delete next.blockedReason;
        const now = Math.max(this._now(), fold.updatedAt || 0);
        const change = {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation: 'resume',
            goal: next, roundsStarted: fold.roundsStarted, createdAt: fold.createdAt, updatedAt: now,
        };
        this._append(session, change);
        this._setActivation(session, 'armed');
        const view = this.get(session);
        this._emitChanged(session, 'resume', { id: next.id, revision: next.revision }, view);
        return view;
    }

    complete(session, ref) {
        return this._transition(session, ref, 'complete', ['active', 'paused', 'blocked'], 'complete', 'disarmed');
    }

    block(session, ref, reason) {
        const fold = this._replay(session);
        const currentState = this._expectCurrent(fold, ref);
        const current = currentState.goal;
        if (current.phase !== 'active') {
            throw new GoalError('只有 active 目标可以 block', GOAL_ERROR_CODES.INVALID_TRANSITION);
        }
        const blockedReason = resolveBlockReason(reason);
        const next = { ...current, revision: current.revision + 1, phase: 'blocked', blockedReason };
        const now = Math.max(this._now(), fold.updatedAt || 0);
        const change = {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation: 'block',
            goal: next, roundsStarted: fold.roundsStarted, createdAt: fold.createdAt, updatedAt: now,
        };
        this._append(session, change);
        this._setActivation(session, 'disarmed');
        const view = this.get(session);
        this._emitChanged(session, 'block', { id: next.id, revision: next.revision }, view);
        return view;
    }

    /** 清除当前目标并保留墓碑历史；返回墓碑 ref（revision = 旧快照 +1）。 */
    clear(session, ref) {
        const fold = this._replay(session);
        const currentState = this._expectCurrent(fold, ref);
        const current = currentState.goal;
        const tombstone = { id: current.id, revision: current.revision + 1 };
        const change = {
            kind: 'goal/change', version: GOAL_CHANGE_VERSION, operation: 'clear',
            cleared: tombstone, clearedAt: Math.max(this._now(), fold.updatedAt || 0),
        };
        this._append(session, change);
        this._setActivation(session, 'disarmed');
        this._emitChanged(session, 'clear', tombstone, undefined);
        return { ...tombstone };
    }

    /** 仅移除进程本地续跑资格，不改持久 phase/revision。 */
    disarm(session) {
        this._setActivation(session, 'disarmed');
        return this.get(session);
    }

    /** agent/pre-step：每 turn 第一步把 active 目标摘要作为瞬态消息注入（不持久化）。 */
    _onPreStep(payload, next) {
        try {
            if (this.config.enabled !== false && this.config.injectContext !== false
                && payload?.step === 1 && payload.agent?.session) {
                const view = this.get(payload.agent.session);
                if (view && view.phase === 'active') {
                    const notice = buildGoalContextNotice(view);
                    const injected = {
                        role: 'user',
                        content: notice,
                        __stdshGuard: 'goal-context',
                        source: { kind: 'goal-context', form: 'notice' },
                    };
                    const messages = [...(payload.messages || []), injected];
                    return next({ ...payload, messages });
                }
            }
        } catch (err) {
            this.ctx.logger?.warn?.('[st-dsh:goal] pre-step 异常：', err);
        }
        return next();
    }

    dispose() {
        for (const dispose of this._disposers) {
            try { dispose(); } catch { /* ignore */ }
        }
        this._disposers = [];
        this.activations = new WeakMap();
    }
}

/** 插件式挂载（与 repeatGuardPlugin 同构）。 */
export function goalPlugin(ctx, config = {}) {
    const service = new GoalService(ctx, config);
    return () => service.dispose();
}
