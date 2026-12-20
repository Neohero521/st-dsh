// src/ui/mcp-servers.js
// MCP 服务器管理模态（P1-4）：查看连接状态/已注册工具，添加 Streamable HTTP 服务器、
// 连接/断开/重连/启停/移除。连接外部服务器与加载其工具仅由用户在本模态显式操作；模型面只有只读 mcp_server_list。
// 原生 DOM，复用 stdsh-modal 系列 class，增量样式以 stdsh-mcp- 前缀注入一次。

const STYLE_ID = 'stdsh-mcp-style';
const STYLE_TEXT = `
.stdsh-mcp-modal{width:min(680px,94vw);max-height:88vh;overflow:auto;display:flex;flex-direction:column;gap:10px;}
.stdsh-mcp-sub{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);font-weight:400;margin-left:8px;}
.stdsh-mcp-warning{font-size:12px;line-height:1.55;color:#f0c674;background:rgba(240,198,116,.10);border:1px solid rgba(240,198,116,.30);border-radius:8px;padding:8px 10px;}
.stdsh-mcp-list{display:flex;flex-direction:column;gap:8px;}
.stdsh-mcp-empty{font-size:13px;color:var(--stdsh-text-dim,#9aa4b2);padding:12px;text-align:center;}
.stdsh-mcp-card{border:1px solid var(--stdsh-border,rgba(255,255,255,.10));border-radius:10px;padding:10px 12px;background:rgba(255,255,255,.03);display:flex;flex-direction:column;gap:6px;}
.stdsh-mcp-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.stdsh-mcp-name{font-weight:600;font-size:14px;}
.stdsh-mcp-url{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);word-break:break-all;flex:1;min-width:120px;}
.stdsh-mcp-badge{font-size:11px;padding:2px 9px;border-radius:999px;font-weight:600;white-space:nowrap;}
.stdsh-mcp-badge.is-connected{background:rgba(74,222,128,.15);color:#4ade80;}
.stdsh-mcp-badge.is-connecting{background:rgba(250,204,21,.15);color:#facc15;}
.stdsh-mcp-badge.is-error{background:rgba(248,113,113,.15);color:#f87171;}
.stdsh-mcp-badge.is-disabled,.stdsh-mcp-badge.is-idle{background:rgba(148,163,184,.15);color:#94a3b8;}
.stdsh-mcp-tools{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);word-break:break-all;}
.stdsh-mcp-err{font-size:12px;color:#f87171;line-height:1.5;word-break:break-word;}
.stdsh-mcp-actions{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-mcp-actions .stdsh-btn{min-height:36px;padding:6px 12px;font-size:12px;}
.stdsh-mcp-install{border-top:1px solid var(--stdsh-border,rgba(255,255,255,.10));padding-top:10px;display:flex;flex-direction:column;gap:8px;}
.stdsh-mcp-install-title{font-weight:600;font-size:13px;}
.stdsh-mcp-row{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-mcp-row .stdsh-modal-input{flex:1;min-width:140px;}
.stdsh-mcp-headers{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.5;min-height:64px;resize:vertical;}
.stdsh-mcp-form-err{font-size:12px;color:#f87171;line-height:1.5;}
@media (max-width:640px){.stdsh-mcp-modal{width:96vw;max-height:92vh;}.stdsh-mcp-row{flex-direction:column;}.stdsh-mcp-actions .stdsh-btn{flex:1;}}
`;

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    document.head.appendChild(style);
}

const STATUS_META = {
    connected: { text: '已连接', cls: 'is-connected' },
    connecting: { text: '连接中', cls: 'is-connecting' },
    error: { text: '连接失败', cls: 'is-error' },
    disabled: { text: '已禁用', cls: 'is-disabled' },
    idle: { text: '未连接', cls: 'is-idle' },
};

export function openMcpServerManager(ctx, deps = {}) {
    const svc = ctx?.mcp;
    if (!svc) {
        console.warn('[st-dsh] mcp 服务未挂载，无法打开 MCP 管理');
        return null;
    }
    const { getSettings, saveSettings } = deps;
    injectStyle();

    const existing = document.getElementById('stdsh-mcp-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'stdsh-modal-mask stdsh-modal-mask--top';
    overlay.id = 'stdsh-mcp-modal';
    overlay.innerHTML = `
        <div class="stdsh-modal stdsh-mcp-modal" role="dialog" aria-modal="true" aria-label="MCP 服务器管理">
            <div class="stdsh-modal-title">🔌 MCP 服务器<span class="stdsh-mcp-sub">Streamable HTTP · 工具桥接</span></div>
            <div class="stdsh-mcp-warning">⚠️ MCP 服务器会向模型暴露外部工具，默认 <b>high 风险</b>，调用前经审批管线；仅连接你信任的服务器。请求头（如 Authorization）仅保存在本地设置。模型只能只读查看服务器列表，不能自行添加或连接。</div>
            <div class="stdsh-mcp-list" id="stdsh-mcp-list"></div>
            <div class="stdsh-mcp-install">
                <div class="stdsh-mcp-install-title">添加服务器</div>
                <div class="stdsh-mcp-row">
                    <input class="stdsh-modal-input" id="stdsh-mcp-name" maxlength="80" placeholder="名称（可选，默认取 id）">
                    <input class="stdsh-modal-input" id="stdsh-mcp-url" placeholder="https://example.com/mcp" aria-label="MCP 服务器 URL">
                </div>
                <div class="stdsh-mcp-row">
                    <select class="stdsh-modal-input" id="stdsh-mcp-risk" aria-label="工具默认风险">
                        <option value="high">工具默认 high（需审批，推荐）</option>
                        <option value="low">工具默认 low（自动放行，仅可信服务器）</option>
                    </select>
                </div>
                <textarea class="stdsh-modal-input stdsh-mcp-headers" id="stdsh-mcp-headers" rows="3" spellcheck="false" placeholder='可选请求头 JSON，例如 {"Authorization":"Bearer <token>"}'></textarea>
                <div class="stdsh-mcp-form-err" id="stdsh-mcp-form-err" hidden></div>
                <div class="stdsh-modal-actions">
                    <button type="button" class="stdsh-btn primary" id="stdsh-mcp-add">添加并连接</button>
                    <button type="button" class="stdsh-btn" id="stdsh-mcp-close">完成</button>
                </div>
            </div>
        </div>`;
    document.body.appendChild(overlay);

    const $ = (id) => overlay.querySelector(`#${id}`);
    const listEl = $('stdsh-mcp-list');
    const nameEl = $('stdsh-mcp-name');
    const urlEl = $('stdsh-mcp-url');
    const riskEl = $('stdsh-mcp-risk');
    const headersEl = $('stdsh-mcp-headers');
    const formErrEl = $('stdsh-mcp-form-err');
    const addBtn = $('stdsh-mcp-add');

    function persist() {
        try {
            const settings = typeof getSettings === 'function' ? getSettings() : null;
            if (settings && typeof saveSettings === 'function') {
                settings.mcpServers = svc.getServers();
                saveSettings();
            }
        } catch (err) {
            console.warn('[st-dsh] MCP 服务器持久化失败：', err);
        }
    }

    function renderList() {
        const servers = svc.list();
        if (!servers.length) {
            listEl.innerHTML = '<div class="stdsh-mcp-empty">尚未配置 MCP 服务器。在下方填写 Streamable HTTP URL 添加。</div>';
            return;
        }
        listEl.innerHTML = servers.map((s) => {
            const meta = STATUS_META[s.status] || STATUS_META.idle;
            const tools = (s.toolNames || []).length
                ? `<div class="stdsh-mcp-tools">已注册工具（${s.toolNames.length}）：${s.toolNames.map(esc).join('、')}</div>`
                : '';
            const info = s.serverInfo ? `<div class="stdsh-mcp-tools">服务器：${esc(s.serverInfo.name || '')} v${esc(s.serverInfo.version || '')}</div>` : '';
            const err = s.error ? `<div class="stdsh-mcp-err">${esc(s.error)}</div>` : '';
            const connectLabel = s.status === 'connected' ? '断开' : (s.status === 'connecting' ? '连接中…' : '连接');
            const toggleLabel = s.enabled ? '禁用' : '启用';
            return `
                <div class="stdsh-mcp-card" data-id="${esc(s.id)}">
                    <div class="stdsh-mcp-head">
                        <span class="stdsh-mcp-name">${esc(s.name)}</span>
                        <span class="stdsh-mcp-badge ${meta.cls}">${meta.text}</span>
                        <span class="stdsh-mcp-url">${esc(s.url)}</span>
                    </div>
                    ${info}
                    ${tools}
                    ${err}
                    <div class="stdsh-mcp-actions">
                        <button type="button" class="stdsh-btn" data-action="connect" data-id="${esc(s.id)}">${connectLabel}</button>
                        <button type="button" class="stdsh-btn" data-action="reconnect" data-id="${esc(s.id)}">重连</button>
                        <button type="button" class="stdsh-btn" data-action="toggle" data-id="${esc(s.id)}">${toggleLabel}</button>
                        <button type="button" class="stdsh-btn" data-action="remove" data-id="${esc(s.id)}">移除</button>
                    </div>
                </div>`;
        }).join('');
    }

    function showFormError(message) {
        formErrEl.textContent = message || '';
        formErrEl.hidden = !message;
    }

    async function withBusy(btn, label, fn) {
        if (btn.dataset.busy === '1') return;
        btn.dataset.busy = '1';
        const original = btn.textContent;
        btn.disabled = true;
        btn.textContent = label;
        try {
            await fn();
        } catch (err) {
            showFormError(String(err?.message || err));
        } finally {
            btn.disabled = false;
            btn.textContent = original;
            btn.dataset.busy = '0';
            renderList();
            persist();
        }
    }

    listEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        if (action === 'connect') {
            const s = svc.get(id);
            withBusy(btn, s?.status === 'connected' ? '断开中…' : '连接中…', async () => {
                if (s?.status === 'connected') await svc.disconnect(id);
                else await svc.connect(id);
            });
        } else if (action === 'reconnect') {
            withBusy(btn, '重连中…', async () => { await svc.reconnect(id); });
        } else if (action === 'toggle') {
            const s = svc.get(id);
            withBusy(btn, '处理中…', async () => { await svc.setEnabled(id, !s?.enabled); });
        } else if (action === 'remove') {
            if (!window.confirm(`确定移除 MCP 服务器「${svc.get(id)?.name || id}」？将断开连接并注销其全部工具。`)) return;
            withBusy(btn, '移除中…', async () => { await svc.removeServer(id); });
        }
    });

    addBtn.addEventListener('click', () => {
        const url = urlEl.value.trim();
        if (!url) { showFormError('请填写 MCP 服务器 URL（http/https）'); return; }
        let headers = {};
        const headersText = headersEl.value.trim();
        if (headersText) {
            try {
                const parsed = JSON.parse(headersText);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('headers 必须是 JSON 对象');
                headers = parsed;
            } catch (err) {
                showFormError(`请求头 JSON 解析失败：${err.message}`);
                return;
            }
        }
        showFormError('');
        withBusy(addBtn, '添加连接中…', async () => {
            const record = await svc.addServer({
                name: nameEl.value.trim(),
                url,
                risk: riskEl.value,
                headers,
                enabled: true,
            });
            if (record?.status === 'error') {
                showFormError(`服务器已保存但连接失败：${record.error || '未知错误'}`);
            } else {
                urlEl.value = '';
                nameEl.value = '';
                headersEl.value = '';
                showFormError('');
            }
        });
    });

    function close() { overlay.remove(); }
    $('stdsh-mcp-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    const onKey = (e) => { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);

    renderList();
    Promise.resolve(svc.whenReady?.()).then(() => renderList()).catch(() => {});
    return overlay;
}
