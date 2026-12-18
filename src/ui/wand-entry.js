// src/ui/wand-entry.js
// v0.13.0：把「打开 ST DSH 工作台」入口放进酒馆官方魔法棒菜单（#extensionsMenu）。
//
// 宿主机制（SillyTavern 1.19，public/scripts/extensions.js）：
//   - 输入框左侧 #leftSendForm 内有 #extensionsMenuButton（fa-magic-wand-sparkles），
//     由 addExtensionsButtonAndMenu() 注入，initExtensions() 启动即 display:flex；
//   - 点击后弹出 body 级 Popper 菜单 #extensionsMenu（.options-content，初始 display:none）；
//   - 官方扩展（SD / TTS / 翻译 / 图库等）通过各自的 *_wand_container 或直接 append 到
//     #extensionsMenu 加入口（参考 extensions/gallery/index.js 的 addGalleryWandButton）。
//
// 本模块在菜单顶部插入自带容器 #stdsh_wand_container，不依赖某个官方容器 id；
// 点击按钮后【不】stopPropagation，事件冒泡到 ST 的 $('html').on('click') 处理器，
// 由其自动 fadeOut #extensionsMenu 并同步内部 isDropdownVisible 状态（与官方扩展按钮一致）。

const MENU_ID = 'extensionsMenu';
const BUTTON_ID = 'stdsh-wand-button';
const CONTAINER_ID = 'stdsh_wand_container';
const MAX_RETRIES = 40; // 40 × 200ms ≈ 8s，覆盖扩展菜单晚于第三方扩展注入的极端时序

let retries = 0;
let mounted = false;

function buildButton(onOpen) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = BUTTON_ID;
    // 复用 ST 原生 list-group-item / flex-container / flexGap5 布局，再叠加 stdsh-wand-btn 皮肤。
    btn.className = 'list-group-item flex-container flexGap5 stdsh-wand-btn';
    btn.setAttribute('aria-label', '打开 ST DSH 对话工作台');
    btn.title = '打开 ST DSH · 酒馆内的 dsh';
    btn.innerHTML = `
        <span class="stdsh-wand-corner tl" aria-hidden="true"></span>
        <span class="stdsh-wand-corner tr" aria-hidden="true"></span>
        <span class="stdsh-wand-corner bl" aria-hidden="true"></span>
        <span class="stdsh-wand-corner br" aria-hidden="true"></span>
        <span class="stdsh-wand-icon fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton" aria-hidden="true"></span>
        <span class="stdsh-wand-label">ST DSH · 打开工作台</span>
        <span class="stdsh-wand-chevron fa-solid fa-chevron-right" aria-hidden="true"></span>`;
    btn.addEventListener('click', () => {
        try {
            onOpen?.();
        } catch (err) {
            console.error('[st-dsh] 魔法棒入口打开失败：', err);
        }
        // 刻意不调用 stopPropagation / 不手动隐藏菜单：
        // ST 的 html click 委托会因目标不在 noCloseTargets 白名单而 fadeOut 菜单。
    });
    return btn;
}

/**
 * 把魔法棒入口挂载到 #extensionsMenu 顶部（幂等，带重试）。
 * @param {() => void} [onOpen] 点击入口时的回调（通常为 togglePanel(true)）
 * @param {boolean} [initialVisible=true] 初始是否可见（受「启用扩展」开关控制）
 * @returns {{ setVisible: (v:boolean)=>void } | null} 控制器；菜单尚未就绪时返回 null
 */
export function mountWandEntry(onOpen, initialVisible = true) {
    const menu = document.getElementById(MENU_ID);
    if (!menu) {
        if (retries < MAX_RETRIES) {
            retries += 1;
            setTimeout(() => mountWandEntry(onOpen, initialVisible), 200);
        } else {
            console.warn('[st-dsh] 未找到 #extensionsMenu，魔法棒入口未挂载（仍可在扩展设置卡片打开面板）。');
        }
        return null;
    }

    if (mounted || document.getElementById(BUTTON_ID)) {
        return { setVisible: (v) => setWandEntryVisible(v) };
    }

    const container = document.createElement('div');
    container.id = CONTAINER_ID;
    container.className = 'extension_container stdsh-wand-container';
    container.style.display = initialVisible ? '' : 'none';
    container.appendChild(buildButton(onOpen));

    // 置顶：魔法棒菜单打开时第一个看到 ST DSH。
    if (menu.firstChild) {
        menu.insertBefore(container, menu.firstChild);
    } else {
        menu.appendChild(container);
    }

    mounted = true;
    return { setVisible: (v) => setWandEntryVisible(v) };
}

/** 显隐魔法棒入口容器（「启用扩展」开关联动）。 */
export function setWandEntryVisible(visible) {
    const container = document.getElementById(CONTAINER_ID);
    if (container) {
        container.style.display = visible ? '' : 'none';
    }
}
