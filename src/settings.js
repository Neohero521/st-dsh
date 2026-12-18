// src/settings.js
// 扩展设置：持久化到酒馆 extension_settings['st-dsh']。
// 与 st-agent 同一套稳妥写法：通过 getContext() 取宿主对象，不静态依赖 script.js，
// 避免不同 SillyTavern 版本导出路径差异导致模块加载失败。
// 注意本文件位于 st-dsh/src/ 下，比扩展根目录深一级：
//   st-dsh/src/settings.js -> 上四级才到 public/scripts/extensions.js
// （v0.3.0 曾误写为 ../../../extensions.js，解析到不存在的
//  public/scripts/extensions/extensions.js，导致整个 ESM 模块图 404、扩展完全不加载）。
import { getContext } from '../../../../extensions.js';

export const MODULE = 'st-dsh';

export const DEFAULT_SETTINGS = {
    enabled: true,         // 启动时是否构建悬浮球与面板
    showFab: true,         // 桌面端右下角悬浮球
    useRealGenerate: false, // 用酒馆当前 API（generateRaw）做真实规划；关闭时走内置 Demo 规划器
    maxTokens: 4096,       // 真实规划单次生成上限
    demoStreamDelay: 14,   // Demo 流式分片间隔 ms（0=最快，越大打字机越明显）
    maxSteps: 8,            // AgentLoop 最大步数
    autoBoot: false,        // 预留：酒馆启动后自动运行任务
    autoApproveLow: true,   // 低危工具（risk=low，如 echo）自动放行；中高危弹审批卡片
    persistSessions: true,  // 会话持久化到 localStorage（刷新后可在会话列表恢复）
    compactKeepRecent: 6,   // /compact 保留最近 N 条 USER/ASSISTANT 消息，更早的事件进入摘要
    stStreamDelay: 12,      // st 适配器拿到完整 generateRaw 后平滑分片的间隔 ms（0=一次性吐出）
    // v0.12.0 酒馆深度桥接
    stInjectContext: true,    // 真实生成时注入当前酒馆角色卡/世界书/最近聊天/宏
    stContextRecent: 12,      // 注入最近 N 条酒馆聊天
    stInjectCharacter: true,  // 注入当前角色卡
    stInjectWorldInfo: true,  // 注入当前激活世界书
    stSubstituteMacros: true, // 注入前对聊天文本做宏替换
    stHostTools: true,        // 注册 st_* 宿主动作工具（只读自动、写/命令高危审批）
    stBridge: true,           // 订阅酒馆事件并显示顶部状态胶囊
};

/** 读取并合并默认设置；返回宿主上的设置对象引用。 */
export function loadSettings() {
    const ctx = getContext();
    ctx.extensionSettings[MODULE] = ctx.extensionSettings[MODULE] || {};
    const raw = ctx.extensionSettings[MODULE];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (raw[key] === undefined || raw[key] === null) {
            raw[key] = value;
        }
    }
    return raw;
}

/** 防抖保存（酒馆原生 saveSettingsDebounced）。 */
export function saveSettings() {
    try {
        const ctx = getContext();
        ctx.saveSettingsDebounced?.();
    } catch (err) {
        console.error('[st-dsh] 保存设置失败：', err);
    }
}

export function getSettings() {
    return getContext().extensionSettings[MODULE];
}
