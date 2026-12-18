// tests/extension-loading.test.js
// 防回归：按 SillyTavern 真实安装布局
//   public/scripts/extensions/third-party/st-dsh/   <- 本仓库根
//   public/scripts/extensions.js                      <- 宿主 ESM（re-export getContext）
//   public/scripts/st-context.js                     <- 宿主（ST 1.19 暴露 generateRaw）
// 静态校验所有 ESM import 路径可解析，并在临时目录复刻该布局做一次真实 ESM 加载 + 初始化冒烟。
// 背景：v0.3.0 的 src/settings.js 误用 '../../../extensions.js'（从 src/ 上三级落到
// public/scripts/extensions/extensions.js，不存在），导致整个模块图链接失败、扩展完全不执行，
// 表现为“插件装了但酒馆内打不开”。Node 单文件 --check 与纯内核测试都无法发现该问题。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// 虚拟 ST 布局根（仅用于路径运算，不要求物理存在）
const VIRTUAL_ST = '/virtual-st';
const extRoot = path.join(VIRTUAL_ST, 'public', 'scripts', 'extensions', 'third-party', 'st-dsh');
const scriptsRoot = path.join(VIRTUAL_ST, 'public', 'scripts');
// 宿主 public/scripts 下允许扩展引用的模块（script.js 为旧版兜底候选，ST 1.19 已移除但允许出现在动态候选里）
const HOST_ALLOWLIST = new Set(['extensions.js', 'st-context.js', 'script.js']);

function walkJs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walkJs(p, out);
        else if (entry.name.endsWith('.js')) out.push(p);
    }
    return out;
}

function extractSpecifiers(src) {
    const specs = new Set();
    const reFrom = /\bfrom\s*['"]([^'"]+)['"]/g;
    const reDynamic = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reFrom.exec(src))) specs.add(m[1]);
    while ((m = reDynamic.exec(src))) specs.add(m[1]);
    return [...specs];
}

function normalize(p) {
    return p.split(path.sep).join('/');
}

test('所有相对 import 在 ST 安装布局下可解析（宿主路径精确匹配白名单）', () => {
    const files = walkJs(repoRoot).filter(f => !f.includes(`${path.sep}tests${path.sep}`));
    const problems = [];

    for (const file of files) {
        const relFile = path.relative(repoRoot, file);
        const src = fs.readFileSync(file, 'utf8');
        // 该文件在 ST 布局中的虚拟绝对路径
        const vFile = path.join(extRoot, relFile);

        for (const spec of extractSpecifiers(src)) {
            if (!spec.startsWith('.') && !spec.startsWith('/')) continue; // 裸包名 / 绝对 URL 跳过
            const vTarget = path.resolve(path.dirname(vFile), spec);

            if (vTarget === extRoot || vTarget.startsWith(extRoot + path.sep)) {
                // 扩展内部模块：仓库物理文件必须存在
                const phys = path.resolve(path.dirname(file), spec);
                const exists =
                    fs.existsSync(phys) ||
                    fs.existsSync(phys + '.js') ||
                    fs.existsSync(path.join(phys, 'index.js'));
                if (!exists) {
                    problems.push(`${relFile}: ${spec} → 扩展内部文件不存在`);
                }
            } else if (vTarget.startsWith(scriptsRoot + path.sep)) {
                // 宿主 public/scripts 模块：相对 scripts 根必须精确命中白名单（不能落到子目录）
                const relToScripts = normalize(path.relative(scriptsRoot, vTarget));
                if (!HOST_ALLOWLIST.has(relToScripts)) {
                    problems.push(`${relFile}: ${spec} → 宿主路径 public/scripts/${relToScripts} 不在白名单`);
                }
            } else {
                problems.push(`${relFile}: ${spec} → 解析到扩展与 public/scripts 之外：${normalize(path.relative(VIRTUAL_ST, vTarget))}`);
            }
        }
    }

    assert.deepEqual(problems, [], 'import 路径问题：\n' + problems.join('\n'));
});

test('manifest 入口/样式存在且字段合法', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8'));
    assert.equal(manifest.name, 'st-dsh');
    assert.equal(manifest.type, 'module');
    assert.ok(fs.existsSync(path.join(repoRoot, manifest.js)), `manifest.js=${manifest.js} 不存在`);
    assert.ok(fs.existsSync(path.join(repoRoot, manifest.css)), `manifest.css=${manifest.css} 不存在`);
    assert.match(manifest.version, /^\d+\.\d+\.\d+/);
});

test('v0.12.0 命令注册表内联 chatView 适配对象必须转发全部 st_* 桥接方法（防双对象漂移）', () => {
    // 背景：chat.js 里 createCommandRegistry 传入的是内联适配对象，而 createChatView 最终
    // return 的是另一个对象。v0.12.0 初版只把 stStatus 等加进了最终 return，漏了命令适配
    // 对象，真机表现为 /st status 已执行却回写「酒馆状态不可用：未知」（chatView.stStatus 为 undefined）。
    const chatJs = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    const start = chatJs.indexOf('createCommandRegistry(');
    assert.ok(start >= 0, 'chat.js 应存在 createCommandRegistry 调用');
    const anchor = chatJs.indexOf('appendSystem:', start);
    assert.ok(anchor > start, '命令 deps 中应能找到 appendSystem 锚点');
    const adapterBlock = chatJs.slice(start, anchor);
    for (const key of ['stStatus', 'stContextPreview', 'stExportChat', 'stMacroPreview', 'callStTool', 'refreshStBridge']) {
        assert.ok(adapterBlock.includes(key), `命令注册表适配对象缺少 ${key}，/st 子命令将取到 undefined`);
    }
});

test('复刻 ST 目录布局后入口可被真实 ESM 加载并完成初始化冒烟', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stdsh-load-'));
    const extDir = path.join(tmp, 'public', 'scripts', 'extensions', 'third-party', 'st-dsh');
    fs.mkdirSync(extDir, { recursive: true });

    // 复制扩展仓库（排除依赖/版本库）
    fs.cpSync(repoRoot, extDir, {
        recursive: true,
        filter: (p) => !p.includes('node_modules') && !p.includes(`${path.sep}.git${path.sep}`),
    });

    // 占位宿主 public/scripts/extensions.js（ST 1.19 真实 re-export getContext）
    fs.writeFileSync(
        path.join(tmp, 'public', 'scripts', 'extensions.js'),
        `export function getContext() { return globalThis.__stdshTestCtx; }\n`,
    );

    // ---- 浏览器全局桩（够入口 initialize + open 面板/挂载 chat 视图同步跑完）----
    function makeEl(tag) {
        const node = {
            tagName: tag,
            className: '',
            innerHTML: '',
            textContent: '',
            value: '',
            disabled: false,
            checked: false,
            style: {},
            dataset: {},
            children: [],
            appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
            append(...cs) { cs.forEach((c) => { this.children.push(c); c.parentNode = this; }); },
            prepend(...cs) { cs.forEach((c) => { this.children.unshift(c); c.parentNode = this; }); },
            insertBefore(c) { this.children.unshift(c); c.parentNode = this; return c; },
            removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
            addEventListener() {},
            removeEventListener() {},
            querySelectorAll() { return []; },
            querySelector() { return makeEl('q'); },
            classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
            scrollTop: 0,
            scrollHeight: 0,
            scrollTo() {},
            focus() {},
            blur() {},
            remove() { if (this.parentNode) this.parentNode.removeChild(this); },
            setAttribute() {},
            removeAttribute() {},
            hasAttribute() { return false; },
            getAttribute() { return null; },
            parentNode: null,
        };
        return node;
    }
    globalThis.__stdshTestCtx = {
        extensionSettings: {},
        saveSettingsDebounced() {},
        generateRaw: async () => 'ok',
    };
    const settingsHost = makeEl('host');
    const menuHost = makeEl('menu');
    globalThis.document = {
        documentElement: { dataset: {} },
        readyState: 'complete',
        body: makeEl('body'),
        addEventListener() {},
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => {
            if (id === 'extensions_settings') return settingsHost;
            if (id === 'extensionsMenu') return menuHost;
            return null;
        },
    };
    globalThis.window = {
        addEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        confirm: () => true,
    };

    const entryUrl = pathToFileURL(path.join(extDir, 'index.js')).href;
    const mod = await import(entryUrl);
    assert.ok(mod, '入口模块应成功链接');

    // readyState=complete 时 boot() 同步执行 initialize()
    const expectedVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8')).version;
    assert.ok(globalThis.window.STDSH, 'window.STDSH 调试出口应在初始化后挂载');
    assert.equal(globalThis.window.STDSH.version, expectedVersion);
    assert.equal(globalThis.window.__stdshBooted, true);

    // v0.4.0：open() 会 buildPanel 并挂载 chat 工作台（chatView.mount → 会话列表/新建会话），
    // 桩 DOM 下不应抛错；approval/persistence 服务应已装配。
    assert.ok(globalThis.window.STDSH.ctx.approval, 'approval 服务应已挂载');
    assert.ok(globalThis.window.STDSH.ctx.persistence, 'persistence 服务应已挂载');
    assert.doesNotThrow(() => globalThis.window.STDSH.open(), 'open() 构建面板与 chat 视图不应抛错');
    assert.doesNotThrow(() => globalThis.window.STDSH.close(), 'close() 关闭面板不应抛错');

    // v0.13.0：魔法棒入口应挂到 #extensionsMenu 顶部，且不再创建 FAB
    assert.equal(menuHost.children.length, 1, '魔法棒容器应挂载到 #extensionsMenu');
    const wandContainer = menuHost.children[0];
    assert.equal(wandContainer.id, 'stdsh_wand_container', '魔法棒容器 id 应为 stdsh_wand_container');
    assert.equal(wandContainer.children.length, 1, '容器内应含一个入口按钮');
    assert.equal(wandContainer.children[0].id, 'stdsh-wand-button', '入口按钮 id 应为 stdsh-wand-button');
    assert.equal(settingsHost.children.length, 1, '扩展设置卡片应挂载到 #extensions_settings');

    fs.rmSync(tmp, { recursive: true, force: true });
});
