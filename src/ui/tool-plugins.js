// src/ui/tool-plugins.js
// 第三方工具插件管理模态（P1-3）：查看已装插件状态、安装（ESM 源码 / http(s) URL / 上传 .js）、
// 热重载、启用/禁用、卸载。任意代码加载仅由用户在本模态显式操作；模型面只有只读 tool_plugin_list。
// 原生 DOM，无 jQuery；复用 stdsh-modal 系列 class，增量样式以 stdsh-tp- 前缀注入一次。

const STYLE_ID = 'stdsh-tp-style';
const STYLE_TEXT = `
.stdsh-tp-modal{width:min(680px,94vw);max-height:88vh;overflow:auto;display:flex;flex-direction:column;gap:10px;}
.stdsh-tp-sub{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);font-weight:400;margin-left:8px;}
.stdsh-tp-warning{font-size:12px;line-height:1.55;color:#f0c674;background:rgba(240,198,116,.10);border:1px solid rgba(240,198,116,.30);border-radius:8px;padding:8px 10px;}
.stdsh-tp-list{display:flex;flex-direction:column;gap:8px;}
.stdsh-tp-empty{font-size:13px;color:var(--stdsh-text-dim,#9aa4b2);padding:12px;text-align:center;}
.stdsh-tp-card{border:1px solid var(--stdsh-border,rgba(255,255,255,.10));border-radius:10px;padding:10px 12px;background:rgba(255,255,255,.03);display:flex;flex-direction:column;gap:6px;}
.stdsh-tp-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.stdsh-tp-name{font-weight:600;font-size:14px;}
.stdsh-tp-ver{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);}
.stdsh-tp-badge{font-size:11px;padding:2px 9px;border-radius:999px;font-weight:600;white-space:nowrap;}
.stdsh-tp-badge.is-loaded{background:rgba(74,222,128,.15);color:#4ade80;}
.stdsh-tp-badge.is-error{background:rgba(248,113,113,.15);color:#f87171;}
.stdsh-tp-badge.is-disabled,.stdsh-tp-badge.is-idle{background:rgba(148,163,184,.15);color:#94a3b8;}
.stdsh-tp-tools{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);word-break:break-all;}
.stdsh-tp-err{font-size:12px;color:#f87171;line-height:1.5;word-break:break-word;}
.stdsh-tp-actions{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-tp-actions .stdsh-btn{min-height:36px;padding:6px 12px;font-size:12px;}
.stdsh-tp-install{border-top:1px solid var(--stdsh-border,rgba(255,255,255,.10));padding-top:10px;display:flex;flex-direction:column;gap:8px;}
.stdsh-tp-install-title{font-weight:600;font-size:13px;}
.stdsh-tp-row{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-tp-row .stdsh-modal-input{flex:1;min-width:140px;}
.stdsh-tp-source{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.55;min-height:150px;resize:vertical;}
.stdsh-tp-file{font-size:12px;flex:1;min-width:160px;}
.stdsh-tp-form-err{font-size:12px;color:#f87171;line-height:1.5;}
@media (max-width:640px){.stdsh-tp-modal{width:96vw;max-height:92vh;}.stdsh-tp-row{flex-direction:column;}.stdsh-tp-actions .stdsh-btn{flex:1;}}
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
    loaded: { text: '已加载', cls: 'is-loaded' },
    error: { text: '加载失败', cls: 'is-error' },
    disabled: { text: '已禁用', cls: 'is-disabled' },
    idle: { text: '未加载', cls: 'is-idle' },
};

export function openToolPluginManager(ctx, deps = {}) {
    const svc = ctx?.toolPlugins;
    if (!svc) {
        console.warn('[st-dsh] toolPlugins 服务未挂载，无法打开插件管理');
        return null;
    }
    const { getSettings, saveSettings } = deps;
    injectStyle();

    const existing = document.getElementById('stdsh-tp-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'stdsh-modal-mask stdsh-modal-mask--top';
    overlay.id = 'stdsh-tp-modal';
    overlay.innerHTML = `
        <div class="stdsh-modal stdsh-tp-modal" role="dialog" aria-modal="true" aria-label="工具插件管理">
            <div class="stdsh-modal-title">🧩 工具插件管理<span class="stdsh-tp-sub">浏览器 ESM · 热重载</span></div>
            <div class="stdsh-tp-warning">⚠️ 第三方插件代码在酒馆页面同源执行，拥有与扩展相同的权限，仅安装来源可信的插件。插件注册的 high 风险工具仍会经过审批管线；模型只能只读查看插件列表，不能自行安装或加载代码。</div>
            <div class="stdsh-tp-list" id="stdsh-tp-list"></div>
            <div class="stdsh-tp-install">
                <div class="stdsh-tp-install-title">安装新插件</div>
                <div class="stdsh-tp-row">
                    <input class="stdsh-modal-input" id="stdsh-tp-name" maxlength="80" placeholder="插件名称（可选，默认取导出 name）">
                    <input class="stdsh-modal-input" id="stdsh-tp-version" maxlength="40" placeholder="版本（可选，如 1.0.0）">
                </div>
                <div class="stdsh-tp-row">
                    <select class="stdsh-modal-input" id="stdsh-tp-type" aria-label="来源类型">
                        <option value="code">ESM 源码</option>
                        <option value="url">http(s) URL</option>
                    </select>
                    <input type="file" class="stdsh-tp-file" id="stdsh-tp-file" accept=".js,.mjs,text/javascript" aria-label="上传 .js 插件文件">
                </div>
                <textarea class="stdsh-modal-input stdsh-tp-source" id="stdsh-tp-source" rows="7" spellcheck="false" placeholder="粘贴 ESM 源码，例如：&#10;export const name = 'my-tool-pack';&#10;export function register(ctx) {&#10;  ctx.tools.register({ name:'my_tool', risk:'low', description:'示例', parameters:{type:'object',properties:{}}, async execute(){ return { ok:true }; } });&#10;}"></textarea>
                <input class="stdsh-modal-input" id="stdsh-tp-url" hidden placeholder="https://example.com/plugin.js">
                <div class="stdsh-tp-form-err" id="stdsh-tp-form-err" hidden></div>
                <div class="stdsh-modal-actions">
                    <button type="button" class="stdsh-btn primary" id="stdsh-tp-install">安装并加载</button>
                    <button type="button" class="stdsh-btn" id="stdsh-tp-close">完成</button>
                </div>
            </div>
        </div>`;
    document.body.appendChild(overlay);

    const $ = (id) => overlay.querySelector(`#${id}`);
    const listEl = $('stdsh-tp-list');
    const nameEl = $('stdsh-tp-name');
    const versionEl = $('stdsh-tp-version');
    const typeEl = $('stdsh-tp-type');
    const fileEl = $('stdsh-tp-file');
    const sourceEl = $('stdsh-tp-source');
    const urlEl = $('stdsh-tp-url');
    const formErrEl = $('stdsh-tp-form-err');
    const installBtn = $('stdsh-tp-install');

    function persist() {
        try {
            const settings = typeof getSettings === 'function' ? getSettings() : null;
            if (settings && typeof saveSettings === 'function') {
                settings.toolPlugins = svc.getPlugins();
                saveSettings();
            }
        } catch (err) {
            console.warn('[st-dsh] 插件元数据持久化失败：', err);
        }
    }

    function renderList() {
        const plugins = svc.list();
        if (!plugins.length) {
            listEl.innerHTML = '<div class="stdsh-tp-empty">尚未安装插件。在下方粘贴 ESM 源码或填写 URL 安装。</div>';
            return;
        }
        listEl.innerHTML = plugins.map((p) => {
            const meta = STATUS_META[p.status] || STATUS_META.idle;
            const tools = (p.toolNames || []).length
                ? `<div class="stdsh-tp-tools">已注册工具：${p.toolNames.map(esc).join('、')}</div>`
                : '';
            const err = p.error ? `<div class="stdsh-tp-err">${esc(p.error)}</div>` : '';
            const toggleLabel = p.enabled ? '禁用' : '启用';
            return `
                <div class="stdsh-tp-card" data-id="${esc(p.id)}">
                    <div class="stdsh-tp-head">
                        <span class="stdsh-tp-name">${esc(p.name)}</span>
                        <span class="stdsh-tp-ver">v${esc(p.version)}</span>
                        <span class="stdsh-tp-badge ${meta.cls}">${meta.text}</span>
                    </div>
                    ${tools}
                    ${err}
                    <div class="stdsh-tp-actions">
                        <button type="button" class="stdsh-btn" data-action="reload" data-id="${esc(p.id)}">重载</button>
                        <button type="button" class="stdsh-btn" data-action="toggle" data-id="${esc(p.id)}">${toggleLabel}</button>
                        <button type="button" class="stdsh-btn" data-action="remove" data-id="${esc(p.id)}">卸载</button>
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
        if (action === 'reload') {
            withBusy(btn, '重载中…', async () => { await svc.reload(id); });
        } else if (action === 'toggle') {
            const plugin = svc.get(id);
            withBusy(btn, '处理中…', async () => { await svc.setEnabled(id, !plugin?.enabled); });
        } else if (action === 'remove') {
            if (!window.confirm(`确定卸载插件「${svc.get(id)?.name || id}」？将注销其全部工具并删除元数据。`)) return;
            withBusy(btn, '卸载中…', async () => { await svc.remove(id); });
        }
    });

    typeEl.addEventListener('change', () => {
        const isUrl = typeEl.value === 'url';
        urlEl.hidden = !isUrl;
        sourceEl.hidden = isUrl;
        fileEl.hidden = isUrl;
    });

    fileEl.addEventListener('change', () => {
        const file = fileEl.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            sourceEl.value = String(reader.result || '');
            if (!nameEl.value) nameEl.value = file.name.replace(/\.(m?js)$/i, '');
            typeEl.value = 'code';
            typeEl.dispatchEvent(new Event('change'));
        };
        reader.readAsText(file);
    });

    installBtn.addEventListener('click', () => {
        const isUrl = typeEl.value === 'url';
        const source = isUrl ? urlEl.value.trim() : sourceEl.value.trim();
        if (!source) {
            showFormError(isUrl ? '请填写插件 http(s) URL' : '请粘贴 ESM 源码或上传 .js 文件');
            return;
        }
        showFormError('');
        withBusy(installBtn, '安装加载中…', async () => {
            const record = await svc.install({
                name: nameEl.value.trim(),
                version: versionEl.value.trim(),
                source,
                sourceType: typeEl.value,
                enabled: true,
                overwrite: true,
            });
            if (record?.status === 'error') {
                showFormError(`插件已保存但加载失败：${record.error || '未知错误'}`);
            } else {
                sourceEl.value = '';
                urlEl.value = '';
                showFormError('');
            }
        });
    });

    function close() {
        overlay.remove();
    }
    $('stdsh-tp-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    const onKey = (e) => { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);

    renderList();
    Promise.resolve(svc.whenReady?.()).then(() => renderList()).catch(() => {});
    return overlay;
}
