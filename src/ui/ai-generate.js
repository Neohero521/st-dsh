// src/ui/ai-generate.js
// v0.38.0 面板「AI 补全」tab：当前预设开关（generate 全能力 vs generateRaw 纯净）+ 流式开关。
// 视图只负责表单/持久化/渲染；真正的通道选择与宿主适配在 src/tools/st-host.js 的 st_ai_generate。
// 执行复用对话工作台暴露的 callStTool（与 /st call 同一工具通道，high 工具由本视图二次确认）。

import { getSettings, saveSettings } from '../settings.js';
import { renderMarkdown } from './markdown.js';
import { buildAiGenerateArgsFromForm, summarizeAiGenerateResult } from './ai-generate-form.js';

export function createAiGenerateView(ctx, { callStTool } = {}) {
    let host = null;
    const els = {};

    function persist(key, value) {
        try {
            const s = getSettings();
            s[key] = value;
            saveSettings();
        } catch (err) {
            console.warn('[st-dsh] AI 补全设置保存失败：', err);
        }
    }

    function setBusy(busy) {
        if (!els.run) return;
        els.run.disabled = busy;
        els.run.textContent = busy ? '生成中…' : '生成';
        if (els.status) {
            els.status.textContent = busy ? '正在调用模型（流式请求已透传，等待最终全文）…' : '';
            els.status.dataset.kind = busy ? 'busy' : 'idle';
        }
    }

    function collectForm() {
        return {
            userInput: els.input.value,
            systemPrompt: els.system.value,
            guardPrompt: els.guard.value,
            usePreset: els.preset.checked,
            stream: els.stream.checked,
            isolateContext: els.isolate.checked,
            returnReasoning: els.reasoning.checked,
            maxTokens: els.maxTokens.value,
        };
    }

    function metaLine(s) {
        const parts = [
            `通道：${s.channel || '—'}`,
            `模式：${s.mode === 'preset' ? '当前预设（完整能力）' : '纯净 generateRaw'}`,
            s.streamed ? '流式请求' : '非流式',
        ];
        if (s.presetName) parts.push(`预设：${s.presetName}`);
        if (s.truncated) parts.push('正文已截断至上限');
        return parts.join(' · ');
    }

    function renderResult(summary) {
        const box = els.result;
        if (!box) return;
        box.hidden = false;
        box.className = `stdsh-aigen-result ${summary.ok ? 'is-ok' : 'is-error'}`;
        box.innerHTML = '';

        if (!summary.ok) {
            const head = document.createElement('div');
            head.className = 'stdsh-aigen-result-head';
            head.textContent = `生成失败：${summary.error || 'AI_GEN_FAILED'}`;
            const msg = document.createElement('div');
            msg.className = 'stdsh-aigen-result-msg';
            msg.textContent = summary.message || '';
            box.append(head, msg);
            if (summary.channel || summary.mode) {
                const meta = document.createElement('div');
                meta.className = 'stdsh-aigen-meta';
                meta.textContent = metaLine(summary);
                box.appendChild(meta);
            }
            return;
        }

        const meta = document.createElement('div');
        meta.className = 'stdsh-aigen-meta';
        meta.textContent = metaLine(summary);
        box.appendChild(meta);

        if (Array.isArray(summary.warnings) && summary.warnings.length) {
            const warn = document.createElement('ul');
            warn.className = 'stdsh-aigen-warnings';
            for (const w of summary.warnings) {
                const li = document.createElement('li');
                li.textContent = String(w);
                warn.appendChild(li);
            }
            box.appendChild(warn);
        }

        if (summary.reasoning) {
            const details = document.createElement('details');
            details.className = 'stdsh-aigen-reasoning';
            const summaryEl = document.createElement('summary');
            summaryEl.textContent = '模型思考过程（reasoning）';
            const pre = document.createElement('pre');
            pre.textContent = summary.reasoning;
            details.append(summaryEl, pre);
            box.appendChild(details);
        }

        const body = document.createElement('div');
        body.className = 'stdsh-aigen-body';
        body.innerHTML = renderMarkdown(summary.text || '');
        box.appendChild(body);
    }

    async function onRun() {
        const args = buildAiGenerateArgsFromForm(collectForm());
        if (!args.user_input) {
            renderResult({ ok: false, error: 'AI_GEN_MISSING_INPUT', message: '请先填写 user_input（发送给模型的内容）。' });
            return;
        }
        const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
            ? window.confirm(
                `将调用酒馆当前模型静默生成（消耗模型额度，不写入聊天）。\n`
                + `模式：${args.use_preset ? '调用当前预设（完整预设能力）' : '纯净 generateRaw'}\n`
                + `流式：${args.stream ? '是（should_stream 透传）' : '否'}\n确认执行？`,
            )
            : true;
        if (!confirmed) return;

        setBusy(true);
        try {
            if (typeof callStTool !== 'function') {
                renderResult({ ok: false, error: 'AI_GEN_NO_BRIDGE', message: '对话工作台尚未就绪，无法调用 st_ai_generate。请先打开「对话」tab 再回到本页。' });
                return;
            }
            const r = await callStTool('st_ai_generate', args);
            renderResult(summarizeAiGenerateResult(r));
        } catch (err) {
            renderResult({ ok: false, error: 'AI_GEN_EXCEPTION', message: String(err?.message || err) });
        } finally {
            setBusy(false);
        }
    }

    function mount(root) {
        host = root;
        const s = getSettings();
        const presetChecked = s.aiGenUsePreset === true ? 'checked' : '';
        const streamChecked = s.aiGenStream === true ? 'checked' : '';
        const isolateChecked = s.aiGenIsolate !== false ? 'checked' : '';
        const reasoningChecked = s.aiGenReturnReasoning === true ? 'checked' : '';
        const maxTokens = Number(s.aiGenMaxTokens) || 0;

        host.innerHTML = `
            <div class="stdsh-aigen">
                <div class="stdsh-aigen-head">
                    <div class="stdsh-aigen-title">AI 静默补全 · 预设 / 流式开关</div>
                    <p class="stdsh-aigen-desc">不写入聊天，直接调用当前模型试跑、写卡或创作补全。开启「调用当前预设」即继承当前启用预设的文风、破限、采样与提示词模板（默认隔离角色 / 世界书 / 聊天，做到借预设能力但不扮演）；关闭则走纯净 generateRaw，只发显式提示。</p>
                </div>

                <div class="stdsh-aigen-switches">
                    <label class="stdsh-aigen-switch">
                        <input type="checkbox" id="stdsh-aigen-preset" ${presetChecked}>
                        <span class="stdsh-aigen-switch-body">
                            <span class="stdsh-aigen-switch-label">调用当前预设（完整预设能力）</span>
                            <span class="stdsh-aigen-switch-hint" id="stdsh-aigen-preset-hint">${s.aiGenUsePreset === true ? 'generate · preset_name=in_use（当前预设全权接管）' : 'generateRaw · 纯净隔离，不经过预设'}</span>
                        </span>
                    </label>
                    <label class="stdsh-aigen-switch">
                        <input type="checkbox" id="stdsh-aigen-stream" ${streamChecked}>
                        <span class="stdsh-aigen-switch-body">
                            <span class="stdsh-aigen-switch-label">流式输出（should_stream）</span>
                            <span class="stdsh-aigen-switch-hint">请求层透传真流式；工具一次性返回最终全文，面板展示结果</span>
                        </span>
                    </label>
                </div>

                <details class="stdsh-aigen-advanced">
                    <summary>高级选项：隔离 / 系统提示 / 护栏 / max_tokens / 思考</summary>
                    <label class="stdsh-row stdsh-row-check"><input type="checkbox" id="stdsh-aigen-isolate" ${isolateChecked}> 预设模式隔离角色卡 / 人设 / 世界书 / 聊天记录</label>
                    <label class="stdsh-row stdsh-row-check"><input type="checkbox" id="stdsh-aigen-reasoning" ${reasoningChecked}> 结果带回模型思考 reasoning</label>
                    <label class="stdsh-row">最大回复 token（0 = 不覆盖，沿用预设 / 模型上限）
                        <input type="number" class="stdsh-num" id="stdsh-aigen-maxtokens" min="0" max="32768" step="1" value="${maxTokens}">
                    </label>
                    <label class="stdsh-aigen-field">系统提示 system_prompt（可选，≤8000）
                        <textarea id="stdsh-aigen-system" rows="2" placeholder="use_preset=false 时作为 ordered_prompts 的 system；use_preset=true 且隔离时作为 chat_history 内 system 消息"></textarea>
                    </label>
                    <label class="stdsh-aigen-field">创作护栏 guard_prompt（预设模式 depth=0，≤2000）
                        <textarea id="stdsh-aigen-guard" rows="2" placeholder="例如：以创作编辑身份回应，不要直接角色扮演"></textarea>
                    </label>
                </details>

                <label class="stdsh-aigen-field">用户输入 user_input（必填，≤8000）
                    <textarea id="stdsh-aigen-input" rows="4" placeholder="发送给模型的内容"></textarea>
                </label>

                <div class="stdsh-aigen-actions">
                    <button type="button" class="stdsh-btn primary" id="stdsh-aigen-run">生成</button>
                    <span class="stdsh-aigen-status" id="stdsh-aigen-status" data-kind="idle"></span>
                </div>

                <div class="stdsh-aigen-result" id="stdsh-aigen-result" hidden></div>
            </div>`;

        els.preset = host.querySelector('#stdsh-aigen-preset');
        els.stream = host.querySelector('#stdsh-aigen-stream');
        els.isolate = host.querySelector('#stdsh-aigen-isolate');
        els.reasoning = host.querySelector('#stdsh-aigen-reasoning');
        els.maxTokens = host.querySelector('#stdsh-aigen-maxtokens');
        els.system = host.querySelector('#stdsh-aigen-system');
        els.guard = host.querySelector('#stdsh-aigen-guard');
        els.input = host.querySelector('#stdsh-aigen-input');
        els.run = host.querySelector('#stdsh-aigen-run');
        els.status = host.querySelector('#stdsh-aigen-status');
        els.result = host.querySelector('#stdsh-aigen-result');
        els.presetHint = host.querySelector('#stdsh-aigen-preset-hint');

        els.preset.addEventListener('change', () => {
            persist('aiGenUsePreset', els.preset.checked);
            if (els.presetHint) {
                els.presetHint.textContent = els.preset.checked
                    ? 'generate · preset_name=in_use（当前预设全权接管）'
                    : 'generateRaw · 纯净隔离，不经过预设';
            }
        });
        els.stream.addEventListener('change', () => persist('aiGenStream', els.stream.checked));
        els.isolate.addEventListener('change', () => persist('aiGenIsolate', els.isolate.checked));
        els.reasoning.addEventListener('change', () => persist('aiGenReturnReasoning', els.reasoning.checked));
        els.maxTokens.addEventListener('change', () => {
            const n = Number(els.maxTokens.value);
            persist('aiGenMaxTokens', Number.isFinite(n) && n >= 0 ? n : 0);
        });
        els.run.addEventListener('click', onRun);
        els.input.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                onRun();
            }
        });
    }

    return { mount };
}
