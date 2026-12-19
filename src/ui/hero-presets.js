// src/ui/hero-presets.js
// Hero 空状态快捷指令配置（v0.30.0）。
// 历史：v0.7.0 曾用「打个招呼 / 计算 6×7 / 列任务清单」三个离线 demo 示例；
// v0.29.3 移除离线 Demo 后端、生成恒走酒馆 st 模型后，v0.30.0 改为面向真实酒馆工作流的快捷指令。
// 交互：点击 Hero chip 统一「填入 composer 并聚焦」（不自动发送），用户确认/补充后回车，
// 由 agent 经 st_* 工具完成；高危写操作在工具层仍走审批卡，不在空状态一键落盘。

/**
 * @typedef {Object} HeroPreset
 * @property {string} id     稳定唯一标识（用于 data-hero-id 与测试）
 * @property {string} icon   按钮 emoji 图标
 * @property {string} label  短标签（移动端胶囊，建议 ≤12 字）
 * @property {string} prompt 点击后填入 composer 的完整任务指令
 */

/** @type {HeroPreset[]} */
export const HERO_PRESETS = [
    {
        id: 'character-create',
        icon: '🎭',
        label: '新建角色卡',
        prompt: '帮我从零创建一张 SillyTavern 角色卡：先通过提问确认角色名、人设、性格、场景、开场白与说话风格，再调用 st_character_create 写入（高危操作请先弹出审批卡，不要直接落盘）。',
    },
    {
        id: 'world-book-create',
        icon: '📖',
        label: '新建世界书',
        prompt: '帮我新建一本 SillyTavern 世界书并写入第一条条目：先确认书名、主关键词与条目正文，再用 st_world_book_create 建书、st_world_info_entry_write 写条目（高危操作请先审批）。',
    },
    {
        id: 'chat-import',
        icon: '📥',
        label: '导入历史会话',
        prompt: '我要导入 SillyTavern 历史会话（.jsonl 或外部备份 json）。请先说明支持的格式与字段要求，再用 st_chat_import 处理文件；高危导入请先审批，优先 dry_run 预览。',
    },
    {
        id: 'st-context',
        icon: '📋',
        label: '查看酒馆状态',
        prompt: '读取当前酒馆上下文（当前角色、激活世界书、最近聊天、模型与生成状态），用 st_get_context 汇总成简明清单。',
    },
    {
        id: 'regex-preset',
        icon: '🧩',
        label: '正则与预设',
        prompt: '帮我管理酒馆的正则脚本或生成预设：先用 st_regex_script_read、st_preset_list 列出当前配置，再按我的要求用对应写工具修改（写操作走审批）。',
    },
    {
        id: 'tag-variable',
        icon: '🏷️',
        label: '标签与变量',
        prompt: '帮我整理角色或群聊的标签与通用变量：先用 st_tag_read、st_variable_read 读取现状，再用 st_tag_* 或 st_variable_write 调整（写操作走审批）。',
    },
];

/** 按 id 取预设；未命中返回 null。 */
export function getHeroPreset(id) {
    return HERO_PRESETS.find((p) => p.id === id) || null;
}

/** 结构校验：id/icon/label/prompt 均为非空字符串，prompt 至少 10 字。 */
export function isValidHeroPreset(p) {
    return !!p
        && typeof p.id === 'string' && p.id.trim().length > 0
        && typeof p.icon === 'string' && p.icon.trim().length > 0
        && typeof p.label === 'string' && p.label.trim().length > 0
        && typeof p.prompt === 'string' && p.prompt.trim().length >= 10;
}

function escapeHtmlAttr(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/** 渲染 Hero chips 的按钮 HTML（label 与 title 均转义；prompt 不进属性，点击时按 id 取）。 */
export function renderHeroChipsHtml() {
    return HERO_PRESETS.map((p) => `
        <button type="button" class="stdsh-hero-chip" data-hero-id="${escapeHtmlAttr(p.id)}" title="${escapeHtmlAttr(p.prompt)}">
            <span class="stdsh-hero-chip-icon" aria-hidden="true">${p.icon}</span>
            <span class="stdsh-hero-chip-label">${escapeHtmlAttr(p.label)}</span>
        </button>`.trim()).join('');
}
