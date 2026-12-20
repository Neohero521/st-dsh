// src/tools/goal.js
// 长期目标内置工具（精简移植 dsh packages/goal/tool-goal，MIT）。
//
// 上游是 get_goal / create_goal / update_goal 三工具；st-dsh 按既有单/双工具风格收敛为：
//   - goal_get（risk=low）：只读当前目标（action=get/list），默认自动放行；
//   - goal（risk=high）：写操作 create/edit/pause/resume/complete/block/clear，
//     在 standard/full 权限模式下经审批管线确认（用户在审批卡确认即视为人类授权）。
//
// 写操作采用 GoalRef{goal_id,revision} CAS：每次获准变更 revision+1，陈旧修订返回 GOAL_STALE_REVISION，
// 模型应先 goal_get 取最新 revision 再重试。block 需 blocked_reason{code,message}；
// 当服务配置 blockedAfterRounds>0 且目标轮次不足时拒绝模型自报阻塞（st-dsh 默认 0=不启用该阈值）。

import { defineTool } from '../dsh/tools.js';
import { goalValueForTool, GoalError } from '../dsh/goal.js';

export const GOAL_GET_TOOL_NAME = 'goal_get';
export const GOAL_TOOL_NAME = 'goal';

const REF_PROPS = {
    goal_id: { type: 'string', description: '目标 id（edit/pause/resume/complete/block/clear 必填；先 goal_get 获取）' },
    revision: { type: 'integer', description: '目标当前修订号（CAS；edit/pause/resume/complete/block/clear 必填，每次变更后 +1）' },
};

/** 只读目标工具。 */
function defineGoalGetTool(ctx) {
    return defineTool({
        name: GOAL_GET_TOOL_NAME,
        description: [
            '读取当前长期目标（跨 turn 的单一目标状态机）。返回 {goal:null} 表示尚未设定；',
            '否则返回 goal{id,revision,objective,phase,roundsStarted,maxGoalRounds,blockedReason?} 与 activation。',
            'phase：active 进行中 / paused 已暂停 / blocked 已阻塞 / complete 已完成。',
        ].join(''),
        risk: 'low',
        timeoutMs: 5000,
        parameters: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['get', 'list'], description: '固定 get（list 为别名）' },
            },
        },
        async execute(args, execCtx) {
            const svc = ctx.getService?.('goals');
            if (!svc) return { ok: false, error: 'GOAL_SERVICE_MISSING', message: 'goal 服务未挂载' };
            const session = execCtx?.session;
            if (!session) return { ok: false, error: 'GOAL_SESSION_MISSING', message: 'goal_get 需要会话上下文（execCtx.session 缺失）' };
            const view = svc.get(session);
            return { ok: true, action: 'get', ...goalValueForTool(view) };
        },
    });
}

/** 写操作目标工具（高危，走审批）。 */
function defineGoalWriteTool(ctx) {
    return defineTool({
        name: GOAL_TOOL_NAME,
        description: [
            '管理当前长期目标（跨 turn 持久的单一目标）。action 取值：',
            'create：设定新目标（objective 必填，max_goal_rounds 可选，默认 256）；已有未完成目标时需先 edit 或 clear。',
            'edit：修改 objective 和/或 max_goal_rounds（需 goal_id+revision；不改阶段）。',
            'pause：active → paused（需 goal_id+revision）。',
            'resume：paused/blocked/active(未 armed) → active（需 goal_id+revision；轮次预算耗尽时需先 edit 提高上限）。',
            'complete：active/paused/blocked → complete（需 goal_id+revision；仅在目标真正达成、有证据时调用）。',
            'block：active → blocked（需 goal_id+revision 与 blocked_reason{code,message}；code 为 lower-kebab-case，如 missing-api-key）。',
            'clear：清除当前目标并保留审计墓碑（需 goal_id+revision）。',
            '所有写操作都要先 goal_get 取最新 id/revision；revision 陈旧会返回 GOAL_STALE_REVISION，刷新后重试。',
        ].join(''),
        risk: 'high',
        timeoutMs: 8000,
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['create', 'edit', 'pause', 'resume', 'complete', 'block', 'clear'],
                    description: '目标写操作',
                },
                ...REF_PROPS,
                objective: { type: 'string', description: '目标描述（create 必填；edit 可选）' },
                max_goal_rounds: { type: 'integer', minimum: 1, description: '目标轮次预算上限（create/edit 可选）' },
                blocked_reason: {
                    type: 'object',
                    description: 'block 时的阻塞原因',
                    properties: {
                        code: { type: 'string', description: 'lower-kebab-case 稳定码，如 missing-api-key' },
                        message: { type: 'string', description: '人/模型可读的阻塞说明（非空）' },
                    },
                    required: ['code', 'message'],
                },
            },
            required: ['action'],
        },
        async execute(args, execCtx) {
            const svc = ctx.getService?.('goals');
            if (!svc) return { ok: false, error: 'GOAL_SERVICE_MISSING', message: 'goal 服务未挂载' };
            const session = execCtx?.session;
            if (!session) return { ok: false, error: 'GOAL_SESSION_MISSING', message: 'goal 工具需要会话上下文（execCtx.session 缺失）' };

            const action = String(args?.action || '').toLowerCase();
            const ref = { id: args.goal_id, revision: Number(args.revision) };
            try {
                let view;
                switch (action) {
                    case 'create': {
                        view = svc.create(session, {
                            objective: args.objective,
                            maxGoalRounds: args.max_goal_rounds,
                        });
                        return { ok: true, action, ...goalValueForTool(view), message: `目标已建立（r${view.revision}，${view.maxGoalRounds} 轮预算）` };
                    }
                    case 'edit': {
                        view = svc.edit(session, ref, {
                            objective: args.objective,
                            maxGoalRounds: args.max_goal_rounds,
                        });
                        return { ok: true, action, ...goalValueForTool(view), message: `目标已更新到 r${view.revision}` };
                    }
                    case 'pause':
                        view = svc.pause(session, ref);
                        return { ok: true, action, ...goalValueForTool(view), message: '目标已暂停' };
                    case 'resume':
                        view = svc.resume(session, ref);
                        return { ok: true, action, ...goalValueForTool(view), message: '目标已恢复进行' };
                    case 'complete':
                        view = svc.complete(session, ref);
                        return { ok: true, action, ...goalValueForTool(view), message: '目标已标记完成' };
                    case 'block': {
                        const current = svc.get(session);
                        if (!current) return { ok: false, error: 'GOAL_NOT_FOUND', message: '当前没有目标，无法 block' };
                        const threshold = Number(svc.config?.blockedAfterRounds) || 0;
                        if (threshold > 0 && (current.roundsStarted || 0) < threshold) {
                            return {
                                ok: false,
                                error: 'GOAL_TOOL_BLOCK_THRESHOLD',
                                message: `需先进行至少 ${threshold} 个目标轮次（当前 ${current.roundsStarted || 0}）才能自报阻塞；若确有阻塞，请在回复中向用户说明。`,
                            };
                        }
                        view = svc.block(session, ref, args.blocked_reason);
                        return { ok: true, action, ...goalValueForTool(view), message: '目标已标记阻塞' };
                    }
                    case 'clear': {
                        const tombstone = svc.clear(session, ref);
                        return { ok: true, action, cleared: tombstone, message: '目标已清除（保留审计记录）' };
                    }
                    default:
                        return { ok: false, error: 'GOAL_INVALID_ACTION', message: `未知 goal action：${action}` };
                }
            } catch (err) {
                if (err instanceof GoalError) {
                    return { ok: false, error: err.code, message: err.message };
                }
                return { ok: false, error: 'GOAL_TOOL_ERROR', message: String(err?.message || err) };
            }
        },
    });
}

/**
 * 注册 goal_get / goal 工具到 ctx.tools。
 * @param {import('../dsh/context.js').Context} ctx
 * @returns {() => void} 注销函数
 */
export function registerGoalTools(ctx) {
    const disposers = [
        ctx.tools.register(defineGoalGetTool(ctx)),
        ctx.tools.register(defineGoalWriteTool(ctx)),
    ];
    return () => { for (const dispose of disposers) { try { dispose?.(); } catch { /* ignore */ } } };
}
