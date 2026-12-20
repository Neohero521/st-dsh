// src/ui/goal-card.js
// 长期目标模态（v0.56.0，精简移植 dsh goal 的客户端呈现）。
// 纯 DOM 渲染与交互：展示当前目标（阶段徽标 / 轮次进度 / 阻塞原因 / 续跑资格），
// 提供新建、编辑、暂停、继续、完成、清除操作；所有写操作走 ctx.goals 服务（事件溯源 + CAS）。
// 原生 DOM，复用 stdsh-modal 系列 class；移动端竖屏优先（触控 ≥44px、底部安全区）。

import { goalPhaseLabel } from '../dsh/goal.js';
import { GOAL_EVENTS } from '../dsh/events.js';

const STYLE_ID = 'stdsh-goal-style';
const STYLE_TEXT = `
.stdsh-goal-modal{width:min(580px,95vw);max-height:92vh;display:flex;flex-direction:column;gap:10px;}
.stdsh-goal-sub{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);font-weight:400;margin-left:8px;}
.stdsh-goal-session{display:flex;align-items:center;gap:8px;}
.stdsh-goal-session label{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);flex:0 0 auto;}
.stdsh-goal-session select{flex:1;min-width:0;}
.stdsh-goal-body{flex:1;overflow:auto;display:flex;flex-direction:column;gap:12px;min-height:220px;}
.stdsh-goal-card{border:1px solid var(--stdsh-border,rgba(255,255,255,.10));border-radius:14px;padding:13px;display:flex;flex-direction:column;gap:11px;background:rgba(255,255,255,.025);}
.stdsh-goal-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.stdsh-goal-badge{font-size:11px;font-weight:700;padding:3px 11px;border-radius:999px;letter-spacing:.02em;}
.stdsh-goal-badge.is-active{background:rgba(74,222,128,.16);color:#86efac;border:1px solid rgba(74,222,128,.42);}
.stdsh-goal-badge.is-paused{background:rgba(250,204,21,.14);color:#fde68a;border:1px solid rgba(250,204,21,.40);}
.stdsh-goal-badge.is-blocked{background:rgba(248,113,113,.16);color:#fca5a5;border:1px solid rgba(248,113,113,.42);}
.stdsh-goal-badge.is-complete{background:rgba(148,163,184,.16);color:#cbd5e1;border:1px solid rgba(148,163,184,.38);}
.stdsh-goal-act{font-size:10px;color:var(--stdsh-text-dim,#7c8aa0);background:rgba(255,255,255,.05);border-radius:999px;padding:2px 9px;}
.stdsh-goal-rev{margin-left:auto;font-size:10px;color:var(--stdsh-text-dim,#64748b);font-variant-numeric:tabular-nums;}
.stdsh-goal-obj{font-size:14px;line-height:1.65;word-break:break-word;white-space:pre-wrap;color:#e8eef7;}
.stdsh-goal-progress{display:flex;flex-direction:column;gap:5px;}
.stdsh-goal-track{height:8px;border-radius:999px;background:rgba(255,255,255,.08);overflow:hidden;}
.stdsh-goal-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,#38bdf8,#818cf8);transition:width .25s ease;}
.stdsh-goal-meta{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);display:flex;justify-content:space-between;gap:8px;}
.stdsh-goal-blocker{border:1px solid rgba(248,113,113,.35);background:rgba(248,113,113,.10);border-radius:10px;padding:9px 11px;font-size:12px;line-height:1.55;color:#fecaca;word-break:break-word;}
.stdsh-goal-blocker code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;background:rgba(0,0,0,.28);padding:1px 6px;border-radius:6px;margin-right:6px;}
.stdsh-goal-actions{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-goal-actions .stdsh-btn{flex:1 1 120px;min-height:44px;font-size:13px;}
.stdsh-goal-field{display:flex;flex-direction:column;gap:5px;}
.stdsh-goal-field label{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);}
.stdsh-goal-field textarea{min-height:64px;resize:vertical;line-height:1.55;}
.stdsh-goal-edit-grid{display:grid;grid-template-columns:1fr 132px;gap:8px;}
.stdsh-goal-error{border:1px solid rgba(248,113,113,.4);background:rgba(248,113,113,.10);color:#fecaca;border-radius:10px;padding:9px 11px;font-size:12px;line-height:1.5;word-break:break-word;}
.stdsh-goal-empty{padding:26px 14px;text-align:center;color:var(--stdsh-text-dim,#9aa4b2);font-size:13px;line-height:1.8;}
.stdsh-goal-empty .stdsh-goal-hint{font-size:12px;opacity:.85;}
.stdsh-goal-foot{display:flex;justify-content:flex-end;}
.stdsh-goal-foot .stdsh-btn{min-height:40px;padding:6px 20px;}
@media (max-width:640px){
  .stdsh-goal-modal{width:97vw;max-height:94vh;}
  .stdsh-goal-edit-grid{grid-template-columns:1fr;}
  .stdsh-goal-actions .stdsh-btn{flex:1 1 46%;}
}
`;

function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    document.head.appendChild(style);
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * 打开长期目标模态。
 * @param {import('../dsh/context.js').Context} ctx
 * @param {object} [deps]
 * @param {()=>string|null} [deps.getCurrentSessionId]
 */
export function openGoalModal(ctx, deps = {}) {
    injectStyle();
    const existing = document.getElementById('stdsh-goal-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'stdsh-modal-mask stdsh-modal-mask--top';
    overlay.id = 'stdsh-goal-modal';
    overlay.innerHTML = `
        <div class="stdsh-modal stdsh-goal-modal" role="dialog" aria-modal="true" aria-label="长期目标">
            <div class="stdsh-modal-title">🎯 长期目标<span class="stdsh-goal-sub">跨 turn 单一目标 · 轮次预算 · 暂停 / 继续 / 完成</span></div>
            <div class="stdsh-goal-session">
                <label for="stdsh-goal-session">会话</label>
                <select class="stdsh-modal-input" id="stdsh-goal-session" aria-label="选择会话"></select>
            </div>
            <div class="stdsh-goal-body" id="stdsh-goal-body"></div>
            <div class="stdsh-goal-foot">
                <button type="button" class="stdsh-btn" id="stdsh-goal-close">完成</button>
            </div>
        </div>`;
    document.body.appendChild(overlay);

    const $ = (id) => overlay.querySelector(`#${id}`);
    const sessionEl = $('stdsh-goal-session');
    const bodyEl = $('stdsh-goal-body');

    let currentSession = resolveSession();
    let currentView = null;
    let errorMsg = '';
    let closed = false;

    function resolveSession() {
        try {
            const id = deps.getCurrentSessionId?.();
            if (id) {
                const s = ctx.sessions?.get?.(id);
                if (s) return s;
            }
        } catch { /* ignore */ }
        try {
            const list = ctx.sessions?.list?.() || [];
            if (list.length) return list[0];
        } catch { /* ignore */ }
        try { return ctx.sessions?.create?.() || null; } catch { return null; }
    }

    function sessionLabel(s) {
        return s?.meta?.title || s?.title || (s?.id ? `会话 ${String(s.id).slice(0, 8)}` : '未命名会话');
    }

    function fillSessionOptions() {
        let list = [];
        try { list = ctx.sessions?.list?.() || []; } catch { list = []; }
        if (currentSession && !list.some((s) => s?.id === currentSession.id)) {
            list = [currentSession, ...list];
        }
        sessionEl.innerHTML = list.map((s) =>
            `<option value="${escapeHtml(s.id)}"${s.id === currentSession?.id ? ' selected' : ''}>${escapeHtml(sessionLabel(s))}</option>`).join('');
    }

    function progressPercent(view) {
        const max = Number(view.maxGoalRounds) || 1;
        const done = Number(view.roundsStarted) || 0;
        return Math.max(0, Math.min(100, Math.round((done / max) * 100)));
    }

    function renderError() {
        if (!errorMsg) return '';
        return `<div class="stdsh-goal-error" role="alert">${escapeHtml(errorMsg)}</div>`;
    }

    function renderEmpty() {
        return `
            <div class="stdsh-goal-card">
                <div class="stdsh-goal-empty">
                    还没有设定长期目标。<br>
                    <span class="stdsh-goal-hint">设定后，每轮对话第一步会把目标摘要作为上下文注入，模型可持续推进直到完成。</span>
                </div>
                <div class="stdsh-goal-field">
                    <label for="stdsh-goal-new-obj">目标描述（祈使句，清晰可验证）</label>
                    <textarea class="stdsh-modal-input" id="stdsh-goal-new-obj" placeholder="例如：把 st-dsh 的 goal 子系统完整移植并通过全量测试"></textarea>
                </div>
                <div class="stdsh-goal-field">
                    <label for="stdsh-goal-new-max">轮次预算上限（留空用默认 ${Number(ctx.goals?.config?.defaultMaxRounds) || 256}）</label>
                    <input class="stdsh-modal-input" id="stdsh-goal-new-max" type="number" min="1" inputmode="numeric" placeholder="256">
                </div>
                <div class="stdsh-goal-actions">
                    <button type="button" class="stdsh-btn" id="stdsh-goal-create">🎯 设定目标</button>
                </div>
            </div>`;
    }

    function renderGoal(view) {
        const pct = progressPercent(view);
        const blocker = view.phase === 'blocked' && view.blockedReason ? `
            <div class="stdsh-goal-blocker"><code>${escapeHtml(view.blockedReason.code)}</code>${escapeHtml(view.blockedReason.message)}</div>` : '';
        const actions = [];
        if (view.phase === 'active') {
            actions.push('<button type="button" class="stdsh-btn" id="stdsh-goal-pause">⏸ 暂停</button>');
            actions.push('<button type="button" class="stdsh-btn" id="stdsh-goal-complete">✅ 完成</button>');
        } else if (view.phase === 'paused' || view.phase === 'blocked') {
            actions.push('<button type="button" class="stdsh-btn" id="stdsh-goal-resume">▶ 继续</button>');
            actions.push('<button type="button" class="stdsh-btn" id="stdsh-goal-complete">✅ 完成</button>');
        } else if (view.phase === 'complete') {
            actions.push('<button type="button" class="stdsh-btn" id="stdsh-goal-recreate">🔄 设定新目标</button>');
        }
        actions.push('<button type="button" class="stdsh-btn" id="stdsh-goal-clear">🗑 清除</button>');
        return `
            <div class="stdsh-goal-card">
                <div class="stdsh-goal-head">
                    <span class="stdsh-goal-badge is-${escapeHtml(view.phase)}">${escapeHtml(goalPhaseLabel(view.phase))}</span>
                    <span class="stdsh-goal-act">${view.activation === 'armed' ? '续跑就绪' : '未武装'}</span>
                    <span class="stdsh-goal-rev">r${escapeHtml(view.revision)} · ${escapeHtml(view.id)}</span>
                </div>
                <div class="stdsh-goal-obj" id="stdsh-goal-obj"></div>
                <div class="stdsh-goal-progress">
                    <div class="stdsh-goal-track"><div class="stdsh-goal-fill" style="width:${pct}%"></div></div>
                    <div class="stdsh-goal-meta"><span>轮次进度</span><span>${Number(view.roundsStarted) || 0} / ${escapeHtml(view.maxGoalRounds)}</span></div>
                </div>
                ${blocker}
                <div class="stdsh-goal-edit-grid">
                    <div class="stdsh-goal-field">
                        <label for="stdsh-goal-edit-obj">编辑目标描述</label>
                        <textarea class="stdsh-modal-input" id="stdsh-goal-edit-obj"></textarea>
                    </div>
                    <div class="stdsh-goal-field">
                        <label for="stdsh-goal-edit-max">轮次上限</label>
                        <input class="stdsh-modal-input" id="stdsh-goal-edit-max" type="number" min="1" inputmode="numeric">
                    </div>
                </div>
                <div class="stdsh-goal-actions">
                    <button type="button" class="stdsh-btn" id="stdsh-goal-save-edit">💾 保存编辑</button>
                    ${actions.join('')}
                </div>
            </div>`;
    }

    function render() {
        fillSessionOptions();
        if (!currentSession) {
            bodyEl.innerHTML = '<div class="stdsh-goal-empty">会话尚未就绪，请先在对话中发送一条消息创建会话。</div>';
            return;
        }
        let view = null;
        try {
            view = ctx.goals?.get?.(currentSession) || null;
        } catch (err) {
            errorMsg = String(err?.message || err);
            view = null;
        }
        currentView = view;
        bodyEl.innerHTML = renderError() + (view ? renderGoal(view) : renderEmpty());

        // 安全填充用户/模型文本（textContent / value，不经过 HTML 解析）
        const objEl = bodyEl.querySelector('#stdsh-goal-obj');
        if (objEl && view) objEl.textContent = view.objective;
        const editObj = bodyEl.querySelector('#stdsh-goal-edit-obj');
        if (editObj && view) editObj.value = view.objective;
        const editMax = bodyEl.querySelector('#stdsh-goal-edit-max');
        if (editMax && view) editMax.value = String(view.maxGoalRounds);

        bindActions();
    }

    async function act(fn, confirmText) {
        try {
            if (confirmText && typeof window !== 'undefined' && window.confirm
                && !window.confirm(confirmText)) {
                return;
            }
            errorMsg = '';
            await fn();
            render();
        } catch (err) {
            errorMsg = String(err?.message || err);
            render();
        }
    }

    function currentRef() {
        if (!currentView) throw new Error('当前没有目标');
        return { id: currentView.id, revision: currentView.revision };
    }

    function bindActions() {
        bodyEl.querySelector('#stdsh-goal-create')?.addEventListener('click', () => {
            const obj = bodyEl.querySelector('#stdsh-goal-new-obj')?.value?.trim() || '';
            const maxRaw = bodyEl.querySelector('#stdsh-goal-new-max')?.value?.trim() || '';
            if (!obj) { errorMsg = '请先填写目标描述'; render(); return; }
            act(() => ctx.goals.create(currentSession, { objective: obj, maxGoalRounds: maxRaw || undefined }));
        });

        bodyEl.querySelector('#stdsh-goal-save-edit')?.addEventListener('click', () => {
            const obj = bodyEl.querySelector('#stdsh-goal-edit-obj')?.value?.trim() || '';
            const maxRaw = bodyEl.querySelector('#stdsh-goal-edit-max')?.value?.trim() || '';
            act(() => ctx.goals.edit(currentSession, currentRef(), {
                objective: obj || undefined,
                maxGoalRounds: maxRaw || undefined,
            }));
        });

        bodyEl.querySelector('#stdsh-goal-pause')?.addEventListener('click', () =>
            act(() => ctx.goals.pause(currentSession, currentRef())));
        bodyEl.querySelector('#stdsh-goal-resume')?.addEventListener('click', () =>
            act(() => ctx.goals.resume(currentSession, currentRef())));
        bodyEl.querySelector('#stdsh-goal-complete')?.addEventListener('click', () =>
            act(() => ctx.goals.complete(currentSession, currentRef()), '确定把当前目标标记为已完成吗？请确认目标确实已经达成。'));
        bodyEl.querySelector('#stdsh-goal-clear')?.addEventListener('click', () =>
            act(() => ctx.goals.clear(currentSession, currentRef()), '确定清除当前目标吗？该操作会保留审计记录但不再注入上下文。'));
        bodyEl.querySelector('#stdsh-goal-recreate')?.addEventListener('click', () => {
            // complete 状态下 create 被服务允许（旧目标已完成）；滚动到新建表单
            errorMsg = '';
            render();
            bodyEl.querySelector('#stdsh-goal-new-obj')?.focus();
        });
    }

    sessionEl.addEventListener('change', () => {
        const id = sessionEl.value;
        currentSession = ctx.sessions?.get?.(id) || currentSession;
        errorMsg = '';
        render();
    });

    function close() {
        if (closed) return;
        closed = true;
        try { offChanged?.(); } catch { /* ignore */ }
        document.removeEventListener('keydown', onKeydown);
        overlay.remove();
    }
    function onKeydown(e) { if (e.key === 'Escape') close(); }
    $('stdsh-goal-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', onKeydown);

    // 模态打开期间订阅目标变更（/goal 命令或模型工具写入后实时刷新）
    let offChanged = null;
    try {
        offChanged = ctx.on?.(GOAL_EVENTS.GOAL_CHANGED, (payload) => {
            if (!closed && payload?.session === currentSession) render();
        });
    } catch { /* 事件总线可选 */ }

    render();
    return { close, refresh: render };
}
