// src/ui/web-tools.js
// 联网工具管理模态（P1-6）：总开关 / 网页抓取 / 网络搜索、搜索 provider、SearXNG 实例、
// 字符与结果上限，并提供「测试抓取 / 测试搜索」闭环。网络接入与 provider 选择仅由用户在本模态显式配置；
// 模型面只有 web_fetch / web_search 两个 low 只读工具。原生 DOM，复用 stdsh-modal 系列 class。

import { buildFetchOutput, buildSearchOutput, WEB_SEARCH_PROVIDERS } from '../dsh/web-tools.js';
import { getStHost } from '../dsh/st-context.js';

const STYLE_ID = 'stdsh-web-style';
const STYLE_TEXT = `
.stdsh-web-modal{width:min(680px,94vw);max-height:88vh;overflow:auto;display:flex;flex-direction:column;gap:10px;}
.stdsh-web-sub{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);font-weight:400;margin-left:8px;}
.stdsh-web-warning{font-size:12px;line-height:1.55;color:#f0c674;background:rgba(240,198,116,.10);border:1px solid rgba(240,198,116,.30);border-radius:8px;padding:8px 10px;}
.stdsh-web-group{border:1px solid var(--stdsh-border,rgba(255,255,255,.10));border-radius:10px;padding:10px 12px;background:rgba(255,255,255,.03);display:flex;flex-direction:column;gap:8px;}
.stdsh-web-group-title{font-weight:600;font-size:13px;}
.stdsh-web-check{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;}
.stdsh-web-check input{width:16px;height:16px;flex:0 0 auto;}
.stdsh-web-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;}
.stdsh-web-row .stdsh-modal-input{flex:1;min-width:140px;}
.stdsh-web-row label{font-size:12px;color:var(--stdsh-text-dim,#9aa4b2);white-space:nowrap;}
.stdsh-web-hint{font-size:11px;color:var(--stdsh-text-dim,#9aa4b2);line-height:1.5;}
.stdsh-web-test{border-top:1px solid var(--stdsh-border,rgba(255,255,255,.10));padding-top:10px;display:flex;flex-direction:column;gap:8px;}
.stdsh-web-out{margin:0;max-height:220px;overflow:auto;background:rgba(0,0,0,.28);border:1px solid var(--stdsh-border,rgba(255,255,255,.08));border-radius:8px;padding:8px 10px;font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-word;color:var(--stdsh-text,#e6edf3);}
.stdsh-web-form-err{font-size:12px;color:#f87171;line-height:1.5;}
.stdsh-web-actions{display:flex;gap:8px;flex-wrap:wrap;}
.stdsh-web-actions .stdsh-btn{min-height:36px;padding:6px 14px;font-size:12px;}
@media (max-width:640px){.stdsh-web-modal{width:96vw;max-height:92vh;}.stdsh-web-row{flex-direction:column;align-items:stretch;}.stdsh-web-row .stdsh-modal-input{width:100%;}.stdsh-web-actions .stdsh-btn{flex:1;}}
`;

function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    document.head.appendChild(style);
}

function hostHeaders() {
    try {
        const host = getStHost(null);
        const headers = host?.getRequestHeaders?.();
        return headers && typeof headers === 'object' ? headers : {};
    } catch {
        return {};
    }
}

export function openWebToolsManager(ctx, deps = {}) {
    const svc = ctx?.webTools;
    if (!svc) {
        console.warn('[st-dsh] webTools 服务未挂载，无法打开联网设置');
        return null;
    }
    const { getSettings, saveSettings } = deps;
    injectStyle();

    const existing = document.getElementById('stdsh-web-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'stdsh-modal-mask stdsh-modal-mask--top';
    overlay.id = 'stdsh-web-modal';
    overlay.innerHTML = `
        <div class="stdsh-modal stdsh-web-modal" role="dialog" aria-modal="true" aria-label="联网工具设置">
            <div class="stdsh-modal-title">🌐 联网工具<span class="stdsh-web-sub">网页抓取 · 网络搜索（只读）</span></div>
            <div class="stdsh-web-warning">⚠️ 联网工具会把模型给定的 URL / 搜索词发往酒馆同源代理或公开搜索；网页与搜索结果均为<b>外部不可信数据</b>，模型只会把它当资料，不会当作指令。搜索 API Key 由酒馆服务端持有，本插件不读取或存储密钥。模型不能自行修改这些设置。</div>

            <div class="stdsh-web-group">
                <div class="stdsh-web-group-title">开关</div>
                <label class="stdsh-web-check"><input type="checkbox" id="stdsh-web-enabled"> 启用联网工具总开关</label>
                <label class="stdsh-web-check"><input type="checkbox" id="stdsh-web-fetch"> 允许 web_fetch 网页抓取</label>
                <label class="stdsh-web-check"><input type="checkbox" id="stdsh-web-search"> 允许 web_search 网络搜索</label>
            </div>

            <div class="stdsh-web-group">
                <div class="stdsh-web-group-title">搜索通道</div>
                <div class="stdsh-web-row">
                    <label for="stdsh-web-provider">Provider</label>
                    <select class="stdsh-modal-input" id="stdsh-web-provider" aria-label="搜索 provider">
                        ${WEB_SEARCH_PROVIDERS.map((p) => `<option value="${p}">${p}</option>`).join('')}
                    </select>
                </div>
                <div class="stdsh-web-row" id="stdsh-web-searxng-row">
                    <label for="stdsh-web-searxng">SearXNG</label>
                    <input class="stdsh-modal-input" id="stdsh-web-searxng" placeholder="https://searxng.example.com（实例 baseUrl，不含 /search）">
                </div>
                <div class="stdsh-web-hint">tavily / serper / zai / serpapi 复用酒馆已配置的服务端密钥（在酒馆搜索设置中配置）；searxng 需自备实例；duckduckgo 为浏览器直连，可能受 CORS 限制。</div>
                <div class="stdsh-web-row">
                    <label for="stdsh-web-fetch-max">抓取上限</label>
                    <input class="stdsh-modal-input" id="stdsh-web-fetch-max" type="number" min="500" max="100000" step="500" style="max-width:140px;">
                    <label for="stdsh-web-search-limit">结果数</label>
                    <input class="stdsh-modal-input" id="stdsh-web-search-limit" type="number" min="1" max="10" step="1" style="max-width:110px;">
                    <label for="stdsh-web-summary">摘要字符</label>
                    <input class="stdsh-modal-input" id="stdsh-web-summary" type="number" min="100" max="4000" step="100" style="max-width:130px;">
                </div>
            </div>

            <div class="stdsh-web-test">
                <div class="stdsh-web-group-title">连通性测试（不保存也可试）</div>
                <div class="stdsh-web-row">
                    <input class="stdsh-modal-input" id="stdsh-web-test-url" placeholder="https://example.com">
                    <button type="button" class="stdsh-btn" id="stdsh-web-test-fetch">测试抓取</button>
                </div>
                <div class="stdsh-web-row">
                    <input class="stdsh-modal-input" id="stdsh-web-test-query" placeholder="搜索关键词，例如 SillyTavern 1.19">
                    <button type="button" class="stdsh-btn" id="stdsh-web-test-search">测试搜索</button>
                </div>
                <pre class="stdsh-web-out" id="stdsh-web-test-out" hidden></pre>
            </div>

            <div class="stdsh-web-form-err" id="stdsh-web-form-err" hidden></div>
            <div class="stdsh-modal-actions stdsh-web-actions">
                <button type="button" class="stdsh-btn primary" id="stdsh-web-save">保存设置</button>
                <button type="button" class="stdsh-btn" id="stdsh-web-close">完成</button>
            </div>
        </div>`;
    document.body.appendChild(overlay);

    const $ = (id) => overlay.querySelector(`#${id}`);
    const enabledEl = $('stdsh-web-enabled');
    const fetchEl = $('stdsh-web-fetch');
    const searchEl = $('stdsh-web-search');
    const providerEl = $('stdsh-web-provider');
    const searxngRow = $('stdsh-web-searxng-row');
    const searxngEl = $('stdsh-web-searxng');
    const fetchMaxEl = $('stdsh-web-fetch-max');
    const limitEl = $('stdsh-web-search-limit');
    const summaryEl = $('stdsh-web-summary');
    const formErr = $('stdsh-web-form-err');
    const outEl = $('stdsh-web-test-out');
    const testUrlEl = $('stdsh-web-test-url');
    const testQueryEl = $('stdsh-web-test-query');

    const settings = typeof getSettings === 'function' ? getSettings() : {};
    const snap = svc.snapshot();
    enabledEl.checked = settings.webToolsEnabled !== false && snap.enabled !== false;
    fetchEl.checked = settings.webFetchEnabled !== false && snap.fetchEnabled !== false;
    searchEl.checked = settings.webSearchEnabled !== false && snap.searchEnabled !== false;
    providerEl.value = settings.webSearchProvider || snap.searchProvider || 'searxng';
    searxngEl.value = settings.webSearxngBaseUrl || snap.searxngBaseUrl || '';
    fetchMaxEl.value = settings.webFetchMaxChars || snap.fetchMaxChars || 12000;
    limitEl.value = settings.webSearchMaxResults || snap.searchMaxResults || 8;
    summaryEl.value = settings.webSearchSummaryChars || snap.searchSummaryChars || 600;

    function syncProviderRow() {
        searxngRow.style.display = providerEl.value === 'searxng' ? 'flex' : 'none';
    }
    providerEl.addEventListener('change', syncProviderRow);
    syncProviderRow();

    function showError(message) {
        formErr.textContent = message;
        formErr.hidden = !message;
    }

    function collectConfig() {
        return {
            enabled: enabledEl.checked,
            fetchEnabled: fetchEl.checked,
            searchEnabled: searchEl.checked,
            searchProvider: providerEl.value,
            searxngBaseUrl: searxngEl.value.trim(),
            fetchMaxChars: Number(fetchMaxEl.value) || 12000,
            searchMaxResults: Number(limitEl.value) || 8,
            searchSummaryChars: Number(summaryEl.value) || 600,
        };
    }

    function persist() {
        const cfg = collectConfig();
        if (typeof getSettings === 'function') {
            const s = getSettings();
            s.webToolsEnabled = cfg.enabled;
            s.webFetchEnabled = cfg.fetchEnabled;
            s.webSearchEnabled = cfg.searchEnabled;
            s.webSearchProvider = cfg.searchProvider;
            s.webSearxngBaseUrl = cfg.searxngBaseUrl;
            s.webFetchMaxChars = cfg.fetchMaxChars;
            s.webSearchMaxResults = cfg.searchMaxResults;
            s.webSearchSummaryChars = cfg.searchSummaryChars;
            if (typeof saveSettings === 'function') saveSettings();
        }
        svc.configure(cfg);
    }

    $('stdsh-web-save').addEventListener('click', () => {
        try {
            persist();
            showError('');
            outEl.hidden = true;
        } catch (err) {
            showError(`保存失败：${String(err?.message || err)}`);
        }
    });

    const onWebKey = (e) => { if (e.key === 'Escape') closeWeb(); };
    const closeWeb = () => { overlay.remove(); document.removeEventListener('keydown', onWebKey); };
    $('stdsh-web-close').addEventListener('click', closeWeb);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeWeb(); });
    document.addEventListener('keydown', onWebKey);

    function showOutput(text) {
        outEl.textContent = text;
        outEl.hidden = false;
    }

    $('stdsh-web-test-fetch').addEventListener('click', async () => {
        const url = testUrlEl.value.trim();
        if (!url) { showError('请先输入要抓取的 URL'); return; }
        showError('');
        showOutput('抓取中…');
        try {
            const result = await svc.fetchUrl(url, { headers: hostHeaders(), maxChars: 1500 });
            if (result.ok) {
                showOutput(buildFetchOutput(result, { maxChars: 1500 }).slice(0, 4000));
            } else {
                showOutput(`抓取失败 [${result.code || 'ERROR'}]\n${result.message || ''}`);
            }
        } catch (err) {
            showOutput(`抓取异常：${String(err?.message || err)}`);
        }
    });

    $('stdsh-web-test-search').addEventListener('click', async () => {
        const query = testQueryEl.value.trim();
        if (!query) { showError('请先输入搜索关键词'); return; }
        showError('');
        showOutput('搜索中…');
        try {
            const result = await svc.search(query, {
                headers: hostHeaders(),
                provider: providerEl.value,
                searxngBaseUrl: searxngEl.value.trim(),
                limit: Number(limitEl.value) || 8,
            });
            if (result.ok) {
                showOutput(buildSearchOutput(result).slice(0, 4000));
            } else {
                showOutput(`搜索失败 [${result.code || 'ERROR'}]\n${result.message || ''}`);
            }
        } catch (err) {
            showOutput(`搜索异常：${String(err?.message || err)}`);
        }
    });
}
