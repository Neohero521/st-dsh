// src/ui/timeline.js
// 轨迹时间线模态（P1-7）：把会话事件流渲染为可交互时间线（turn/step/工具/审批/压缩/计划），
// 支持按类型过滤、关键词搜索、折叠展开详情、复制、按序回放（纯前端浏览，不触发 agent 执行）。
// 投影逻辑全部在 src/dsh/timeline.js；本文件只负责 DOM 渲染与交互。原生 DOM，复用 stdsh-modal 系列 class。

import {
    buildTimeline, groupByTurn, filterTimeline, timelineStats,
    TIMELINE_FILTERS, TIMELINE_KIND_META,
} from '../dsh/timeline.js';

const STYLE_ID = 'stdsh-tl-style';
const STYLE_TEXT = `
.stdsh-tl-modal{width:min(760px,95vw);max-height:90vh;display:flex;flex-direction:column;gap:9px;}
.stdsh-tl-sub{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);font-weight:400;margin-left:8px;}
.stdsh-tl-toolbar{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-tl-toolbar .stdsh-modal-input{flex:1;min-width:160px;}
.stdsh-tl-chips{display:flex;gap:6px;flex-wrap:wrap;}
.stdsh-tl-chip{font-size:12px;padding:4px 11px;border-radius:999px;border:1px solid var(--stdsh-border,rgba(255,255,255,.12));background:rgba(255,255,255,.03);color:var(--stdsh-text-dim,#9aa4b2);cursor:pointer;min-height:30px;}
.stdsh-tl-chip.is-active{background:rgba(96,165,250,.18);border-color:rgba(96,165,250,.55);color:#bfdbfe;}
.stdsh-tl-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.stdsh-tl-stats{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);line-height:1.5;}
.stdsh-tl-spacer{flex:1;}
.stdsh-tl-bar .stdsh-btn{min-height:32px;padding:4px 12px;font-size:12px;}
.stdsh-tl-body{flex:1;overflow:auto;border:1px solid var(--stdsh-border,rgba(255,255,255,.08));border-radius:10px;padding:10px;background:rgba(0,0,0,.18);display:flex;flex-direction:column;gap:12px;min-height:240px;}
.stdsh-tl-group{display:flex;flex-direction:column;gap:6px;}
.stdsh-tl-group-title{font-size:12px;font-weight:700;color:#cbd5e1;position:sticky;top:0;background:rgba(15,23,42,.92);padding:3px 6px;border-radius:6px;z-index:1;}
.stdsh-tl-group-title span{font-weight:400;color:var(--stdsh-text-dim,#9aa4b2);margin-left:6px;}
.stdsh-tl-item{border:1px solid var(--stdsh-border,rgba(255,255,255,.08));border-left-width:3px;border-radius:8px;background:rgba(255,255,255,.025);overflow:hidden;}
.stdsh-tl-item.tone-error{border-left-color:#f87171;}
.stdsh-tl-item.tone-success{border-left-color:#4ade80;}
.stdsh-tl-item.tone-warn{border-left-color:#facc15;}
.stdsh-tl-item.tone-user{border-left-color:#60a5fa;}
.stdsh-tl-item.tone-assistant{border-left-color:#a78bfa;}
.stdsh-tl-item.tone-running{border-left-color:#38bdf8;}
.stdsh-tl-item.is-replay{outline:2px solid rgba(96,165,250,.8);outline-offset:1px;background:rgba(96,165,250,.10);}
.stdsh-tl-head{width:100%;display:flex;align-items:center;gap:9px;padding:8px 10px;background:transparent;border:0;color:inherit;text-align:left;cursor:pointer;}
.stdsh-tl-icon{flex:0 0 auto;font-size:14px;width:20px;text-align:center;}
.stdsh-tl-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.stdsh-tl-title{font-size:13px;font-weight:600;line-height:1.35;word-break:break-word;}
.stdsh-tl-subtitle{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);line-height:1.45;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
.stdsh-tl-time{flex:0 0 auto;font-size:10px;color:var(--stdsh-text-dim,#64748b);font-variant-numeric:tabular-nums;}
.stdsh-tl-chevron{flex:0 0 auto;font-size:10px;color:var(--stdsh-text-dim,#9aa4b2);transition:transform .15s;}
.stdsh-tl-item.is-open .stdsh-tl-chevron{transform:rotate(90deg);}
.stdsh-tl-detail{padding:0 10px 10px 39px;display:flex;flex-direction:column;gap:6px;}
.stdsh-tl-pre{margin:0;max-height:260px;overflow:auto;background:rgba(0,0,0,.32);border-radius:7px;padding:8px 10px;font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-word;color:#dbe4ee;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
.stdsh-tl-copy{align-self:flex-start;font-size:11px;min-height:28px;padding:2px 10px;}
.stdsh-tl-empty{padding:30px 12px;text-align:center;color:var(--stdsh-text-dim,#9aa4b2);font-size:13px;line-height:1.7;}
@media (max-width:640px){.stdsh-tl-modal{width:97vw;max-height:94vh;}.stdsh-tl-toolbar{flex-direction:column;}.stdsh-tl-toolbar .stdsh-modal-input{width:100%;}.stdsh-tl-time{display:none;}.stdsh-tl-detail{padding-left:12px;}}
`;

function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    document.head.appendChild(style);
}

function formatTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const ms = n > 1e12 ? n : n * 1000;
    try {
        return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
    } catch {
        return '';
    }
}

async function copyText(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* 降级 */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch {
        return false;
    }
}

export function openTimelineModal(ctx, deps = {}) {
    injectStyle();
    const existing = document.getElementById('stdsh-timeline-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'stdsh-modal-mask stdsh-modal-mask--top';
    overlay.id = 'stdsh-timeline-modal';
    overlay.innerHTML = `
        <div class="stdsh-modal stdsh-tl-modal" role="dialog" aria-modal="true" aria-label="轨迹时间线">
            <div class="stdsh-modal-title">🕒 轨迹时间线<span class="stdsh-tl-sub">会话事件 · 折叠 / 过滤 / 回放</span></div>
            <div class="stdsh-tl-toolbar">
                <select class="stdsh-modal-input" id="stdsh-tl-session" aria-label="选择会话"></select>
                <input class="stdsh-modal-input" id="stdsh-tl-search" type="search" placeholder="搜索标题 / 内容 / 工具参数…">
            </div>
            <div class="stdsh-tl-chips" id="stdsh-tl-chips"></div>
            <div class="stdsh-tl-bar">
                <span class="stdsh-tl-stats" id="stdsh-tl-stats"></span>
                <span class="stdsh-tl-spacer"></span>
                <button type="button" class="stdsh-btn" id="stdsh-tl-replay">▶ 回放</button>
                <button type="button" class="stdsh-btn" id="stdsh-tl-close">完成</button>
            </div>
            <div class="stdsh-tl-body" id="stdsh-tl-body"></div>
        </div>`;
    document.body.appendChild(overlay);

    const $ = (id) => overlay.querySelector(`#${id}`);
    const sessionEl = $('stdsh-tl-session');
    const searchEl = $('stdsh-tl-search');
    const chipsEl = $('stdsh-tl-chips');
    const statsEl = $('stdsh-tl-stats');
    const bodyEl = $('stdsh-tl-body');
    const replayBtn = $('stdsh-tl-replay');

    let sessions = [];
    let currentEvents = [];
    let allEntries = [];
    let visibleEntries = [];
    let activeKind = 'all';
    let replayTimer = null;
    let replayIndex = 0;
    let itemEls = [];

    // 过滤 chips
    for (const filter of TIMELINE_FILTERS) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'stdsh-tl-chip' + (filter.id === 'all' ? ' is-active' : '');
        chip.dataset.kind = filter.id;
        chip.textContent = filter.label;
        chip.addEventListener('click', () => {
            activeKind = filter.id;
            chipsEl.querySelectorAll('.stdsh-tl-chip').forEach((c) => c.classList.toggle('is-active', c.dataset.kind === activeKind));
            stopReplay();
            render();
        });
        chipsEl.appendChild(chip);
    }

    async function listSessions() {
        const list = [];
        try {
            if (ctx.sessionQuery?.listSessions) {
                const summaries = await ctx.sessionQuery.listSessions({ limit: 60 });
                for (const s of Array.isArray(summaries) ? summaries : []) {
                    if (s?.id) list.push({ id: s.id, title: s.title || '未命名会话' });
                }
            }
        } catch { /* 回退内存 */ }
        if (!list.length) {
            try {
                const mem = ctx.sessions?.list?.() || [];
                for (const s of mem) {
                    if (s?.id) list.push({ id: s.id, title: s.meta?.title || s.title || '未命名会话' });
                }
            } catch { /* ignore */ }
        }
        // 去重
        const seen = new Set();
        return list.filter((s) => (seen.has(s.id) ? false : seen.add(s.id)));
    }

    async function loadEvents(sessionId) {
        try {
            if (ctx.sessionQuery?.getSession) {
                const session = await ctx.sessionQuery.getSession(sessionId);
                if (session?.events) return session.events;
            }
        } catch { /* 回退 */ }
        try {
            const mem = ctx.sessions?.get?.(sessionId);
            if (mem?.events) return mem.events;
        } catch { /* ignore */ }
        try {
            const stored = await ctx.persistence?.loadSession?.(sessionId);
            if (stored?.events) return stored.events;
        } catch { /* ignore */ }
        return [];
    }

    function renderSessionOptions() {
        sessionEl.innerHTML = '';
        if (!sessions.length) {
            const opt = document.createElement('option');
            opt.textContent = '暂无可读会话';
            sessionEl.appendChild(opt);
            return;
        }
        for (const s of sessions) {
            const opt = document.createElement('option');
            opt.value = s.id;
            opt.textContent = s.title;
            sessionEl.appendChild(opt);
        }
        const preferred = typeof deps.getCurrentSessionId === 'function' ? deps.getCurrentSessionId() : null;
        if (preferred && sessions.some((s) => s.id === preferred)) sessionEl.value = preferred;
    }

    function renderStats(entries) {
        const st = timelineStats(entries);
        const parts = [
            `共 ${st.total} 条`,
            st.turns ? `轮次 ${st.turns}` : '',
            st.messages ? `消息 ${st.messages}` : '',
            st.tools ? `工具 ${st.tools}` : '',
            st.approvals ? `审批 ${st.approvals}` : '',
            st.compactions ? `压缩 ${st.compactions}` : '',
            st.plans ? `计划 ${st.plans}` : '',
            st.errors ? `错误 ${st.errors}` : '',
        ].filter(Boolean);
        statsEl.textContent = parts.join(' · ');
    }

    function render() {
        stopReplay();
        const query = searchEl.value || '';
        const kinds = activeKind === 'all' ? null : [activeKind];
        visibleEntries = filterTimeline(allEntries, { kinds, query });
        renderStats(visibleEntries);
        bodyEl.innerHTML = '';
        itemEls = [];

        if (!visibleEntries.length) {
            const empty = document.createElement('div');
            empty.className = 'stdsh-tl-empty';
            empty.textContent = currentEvents.length
                ? '当前过滤条件下没有轨迹条目。'
                : '该会话暂无事件（可能是新会话或未持久化）。';
            bodyEl.appendChild(empty);
            return;
        }

        const groups = groupByTurn(visibleEntries);
        for (const group of groups) {
            const groupEl = document.createElement('div');
            groupEl.className = 'stdsh-tl-group';
            const titleEl = document.createElement('div');
            titleEl.className = 'stdsh-tl-group-title';
            titleEl.textContent = group.label;
            const count = document.createElement('span');
            count.textContent = `${group.entries.length} 条`;
            titleEl.appendChild(count);
            groupEl.appendChild(titleEl);

            for (const entry of group.entries) {
                groupEl.appendChild(buildItem(entry));
            }
            bodyEl.appendChild(groupEl);
        }
    }

    function buildItem(entry) {
        const item = document.createElement('div');
        item.className = `stdsh-tl-item tone-${entry.tone || 'info'}`;
        item.dataset.idx = String(itemEls.length);

        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'stdsh-tl-head';
        const icon = document.createElement('span');
        icon.className = 'stdsh-tl-icon';
        icon.textContent = entry.icon || TIMELINE_KIND_META[entry.kind]?.icon || '•';
        const main = document.createElement('span');
        main.className = 'stdsh-tl-main';
        const title = document.createElement('span');
        title.className = 'stdsh-tl-title';
        title.textContent = entry.title || TIMELINE_KIND_META[entry.kind]?.label || '事件';
        main.appendChild(title);
        if (entry.subtitle) {
            const sub = document.createElement('span');
            sub.className = 'stdsh-tl-subtitle';
            sub.textContent = entry.subtitle;
            main.appendChild(sub);
        }
        const time = document.createElement('span');
        time.className = 'stdsh-tl-time';
        time.textContent = formatTime(entry.ts);
        const chevron = document.createElement('span');
        chevron.className = 'stdsh-tl-chevron';
        chevron.textContent = '▶';
        head.append(icon, main, time, chevron);

        const detailWrap = document.createElement('div');
        detailWrap.className = 'stdsh-tl-detail';
        detailWrap.hidden = true;
        const pre = document.createElement('pre');
        pre.className = 'stdsh-tl-pre';
        pre.textContent = entry.detail || '（无详细内容）';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'stdsh-btn stdsh-tl-copy';
        copyBtn.textContent = '复制详情';
        copyBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const ok = await copyText(entry.detail || '');
            copyBtn.textContent = ok ? '已复制 ✓' : '复制失败';
            setTimeout(() => { copyBtn.textContent = '复制详情'; }, 1400);
        });
        detailWrap.append(pre, copyBtn);

        head.addEventListener('click', () => {
            const open = !detailWrap.hidden;
            detailWrap.hidden = open;
            item.classList.toggle('is-open', !open);
        });

        item.append(head, detailWrap);
        itemEls.push(item);
        return item;
    }

    async function selectSession(sessionId) {
        bodyEl.innerHTML = '<div class="stdsh-tl-empty">加载会话事件…</div>';
        currentEvents = await loadEvents(sessionId);
        allEntries = buildTimeline(currentEvents);
        searchEl.value = '';
        render();
    }

    sessionEl.addEventListener('change', () => selectSession(sessionEl.value));
    searchEl.addEventListener('input', () => render());

    function stopReplay() {
        if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
        replayBtn.textContent = '▶ 回放';
        replayBtn.classList.remove('primary');
        itemEls.forEach((el) => el.classList.remove('is-replay'));
    }

    function startReplay() {
        if (!visibleEntries.length) return;
        if (replayIndex >= visibleEntries.length) replayIndex = 0;
        replayBtn.textContent = '⏸ 暂停';
        replayBtn.classList.add('primary');
        replayTimer = setInterval(() => {
            if (replayIndex >= visibleEntries.length) { stopReplay(); return; }
            const el = itemEls[replayIndex];
            if (el) {
                itemEls.forEach((n) => n.classList.remove('is-replay'));
                el.classList.add('is-replay');
                const detail = el.querySelector('.stdsh-tl-detail');
                if (detail && detail.hidden) {
                    detail.hidden = false;
                    el.classList.add('is-open');
                }
                el.scrollIntoView({ block: 'center', behavior: 'smooth' });
            }
            replayIndex += 1;
        }, 700);
    }

    replayBtn.addEventListener('click', () => {
        if (replayTimer) { stopReplay(); return; }
        startReplay();
    });

    const onTimelineKey = (e) => { if (e.key === 'Escape') closeTimeline(); };
    const closeTimeline = () => { stopReplay(); overlay.remove(); document.removeEventListener('keydown', onTimelineKey); };
    $('stdsh-tl-close').addEventListener('click', closeTimeline);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeTimeline(); });
    document.addEventListener('keydown', onTimelineKey);

    // 初始化
    (async function init() {
        sessions = await listSessions();
        renderSessionOptions();
        if (sessions.length) {
            const preferred = typeof deps.getCurrentSessionId === 'function' ? deps.getCurrentSessionId() : null;
            const initial = (preferred && sessions.some((s) => s.id === preferred)) ? preferred : sessions[0].id;
            await selectSession(initial);
        } else {
            bodyEl.innerHTML = '<div class="stdsh-tl-empty">未找到可读会话。请先在对话工作台产生消息，或确认会话已持久化。</div>';
            statsEl.textContent = '';
        }
    })();

    return overlay;
}
