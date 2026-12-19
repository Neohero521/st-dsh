// src/dsh/st-poweruser-read.js
// v0.35.0 用户设置（power_user）结构化读写纯函数层。
// 字段与取值对齐 SillyTavern 1.19 public/scripts/power-user.js 的 export const power_user（L116-343）：
//   - 宿主 getContext() 暴露 powerUserSettings（=power_user 本体引用）或旧名 power_user；
//   - 加载期 loadPowerUserSettings 用 Object.assign(power_user, settings.power_user) 浅合并顶层键，
//     嵌套对象（auto_continue / stscript.autocomplete 等）直接改子属性后 saveSettingsDebounced 即可落盘；
//   - 滑块范围取自 public/index.html 对应 input 的 min/max/step（chat_width 25-100、font_scale 0.5-1.5、
//     blur_strength 0-30、shadow_width 0-5、chat_truncation 0-1000、streaming_fps 5-100、
//     smooth_streaming_speed 0-100、auto_continue.target_length 0-1024、stscript 字号 0.5-2 等）；
//   - 枚举取自 power-user.js 顶部 import 与 index.html select：send_on_enter -1/0/1、avatar_style 0-3、
//     chat_display 0-2、toastr_position 6 个字符串、tag_import_setting 1-4、tag_sort_mode 字符串、
//     stscript.matching strict/includes/fuzzy、autocomplete.state 0-2、style theme/dark/light、width 0-2、
//     media_display list/gallery、image_overswipe generate/rollover；
//   - 10 个主题色默认值在源码里由 getComputedStyle 动态取得，Node 无法复现，标记 dynamicDefault，不支持 reset；
//   - custom_css 无独立启用开关，非空即由 applyCustomCSS 注入 #custom-style（空串即清空）。
// 本文件不碰 DOM/fetch/宿主实例，便于 Node 单测；工具层负责取 host.powerUserSettings 与落盘。
// 设计原则：plan 阶段全量校验、零副作用；apply 阶段才按点路径深写宿主对象。

/** power_user 面板分组（顺序即手机端用户设置面板的分区顺序）。 */
export const POWER_USER_GROUPS = Object.freeze([
    { id: 'appearance', label: '外观与主题', description: '主题名、聊天/头像样式、宽度、字号、模糊、阴影、主题色与自定义 CSS' },
    { id: 'chat', label: '聊天与消息', description: '回车发送、流式帧率、自动滚动、Markdown、截断、时间戳与消息显示' },
    { id: 'behavior', label: '生成与自动行为', description: '自动续写/滑动、快捷继续、名字显示、提示词偏好、标签导入、外部媒体等' },
    { id: 'stscript', label: 'STscript 与自动补全', description: '斜杠脚本匹配方式与自动补全状态、样式、宽度、字号' },
    { id: 'media', label: '媒体显示', description: '图片/媒体布局与滑动手势' },
    { id: 'sound', label: '提示音', description: '消息提示音与后台播放' },
    { id: 'sort', label: '排序', description: '角色、标签与人设的排序字段和方向' },
]);

/**
 * 声明式字段 schema。
 * @typedef {Object} PowerUserField
 * @property {string} key 点路径键（与 power_user 真实属性一致）
 * @property {string} group 分组 id
 * @property {string} label 中文显示名
 * @property {'bool'|'number'|'enum'|'string'|'color'|'css'} type
 * @property {*} default 静态默认值；动态默认（主题色）为 null 且 dynamicDefault=true
 * @property {boolean} [dynamicDefault] 默认值运行时由宿主计算，不支持 reset
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {boolean} [integer]
 * @property {Array<[*,string]>} [options] enum 合法值与中文标签
 * @property {number} [maxLength] string/css 最大长度
 * @property {boolean} [reload] 写后建议刷新界面才完全生效
 * @property {string} [description]
 */

function f(key, group, label, type, def, extra = {}) {
    return { key, group, label, type, default: def, ...extra };
}

export const POWER_USER_FIELDS = Object.freeze([
    // ============ appearance 外观与主题 ============
    f('theme', 'appearance', '当前主题名', 'string', 'Default (Dark) 1.7.1', { maxLength: 200, reload: true, description: '主题下拉中的名称；写入后刷新页面或在主题下拉重新选择以应用换肤。' }),
    f('chat_display', 'appearance', '聊天显示样式', 'enum', 0, { options: [[0, '扁平 Flat'], [1, '气泡 Bubbles'], [2, '文档 Document']], reload: true }),
    f('avatar_style', 'appearance', '头像形状', 'enum', 0, { options: [[0, '圆形 Circle'], [1, '矩形 Rectangular'], [2, '方形 Square'], [3, '圆角 Rounded']], reload: true }),
    f('toastr_position', 'appearance', '通知弹窗位置', 'enum', 'toast-top-center', { options: [['toast-top-left', '左上'], ['toast-top-center', '上中'], ['toast-top-right', '右上'], ['toast-bottom-left', '左下'], ['toast-bottom-center', '下中'], ['toast-bottom-right', '右下']] }),
    f('chat_width', 'appearance', '聊天区宽度（vw）', 'number', 50, { min: 25, max: 100, step: 1, integer: true, reload: true }),
    f('font_scale', 'appearance', '全局字号缩放', 'number', 1, { min: 0.5, max: 1.5, step: 0.01, reload: true }),
    f('blur_strength', 'appearance', '模糊强度', 'number', 10, { min: 0, max: 30, step: 1, integer: true, reload: true }),
    f('shadow_width', 'appearance', '阴影宽度', 'number', 2, { min: 0, max: 5, step: 1, integer: true, reload: true }),
    f('main_text_color', 'appearance', '正文颜色', 'color', null, { dynamicDefault: true, reload: true }),
    f('italics_text_color', 'appearance', '斜体颜色', 'color', null, { dynamicDefault: true, reload: true }),
    f('underline_text_color', 'appearance', '下划线颜色', 'color', null, { dynamicDefault: true, reload: true }),
    f('quote_text_color', 'appearance', '引用颜色', 'color', null, { dynamicDefault: true, reload: true }),
    f('blur_tint_color', 'appearance', '模糊底色', 'color', null, { dynamicDefault: true, reload: true }),
    f('chat_tint_color', 'appearance', '聊天底色', 'color', null, { dynamicDefault: true, reload: true }),
    f('user_mes_blur_tint_color', 'appearance', '用户消息气泡底色', 'color', null, { dynamicDefault: true, reload: true }),
    f('bot_mes_blur_tint_color', 'appearance', '助手消息气泡底色', 'color', null, { dynamicDefault: true, reload: true }),
    f('shadow_color', 'appearance', '阴影颜色', 'color', null, { dynamicDefault: true, reload: true }),
    f('border_color', 'appearance', '边框颜色', 'color', null, { dynamicDefault: true, reload: true }),
    f('custom_css', 'appearance', '自定义 CSS', 'css', '', { maxLength: 100000, reload: true, description: '非空即注入页面样式表；清空字符串即移除自定义样式。' }),
    f('fast_ui_mode', 'appearance', '快速 UI 模式', 'bool', true),
    f('waifuMode', 'appearance', 'Waifu 模式', 'bool', false, { reload: true }),
    f('noShadows', 'appearance', '关闭阴影', 'bool', false, { reload: true }),
    f('gestures', 'appearance', '启用手势', 'bool', true),
    f('reduced_motion', 'appearance', '减少动态效果', 'bool', false),
    f('compact_input_area', 'appearance', '紧凑输入区', 'bool', true),
    f('pin_styles', 'appearance', '固定消息内样式', 'bool', true),
    f('click_to_edit', 'appearance', '点击消息进入编辑', 'bool', false),
    f('charListGrid', 'appearance', '角色列表网格视图', 'bool', false),
    f('never_resize_avatars', 'appearance', '不自动缩放头像', 'bool', false),
    f('show_card_avatar_urls', 'appearance', '显示角色卡头像 URL', 'bool', false),
    f('movingUI', 'appearance', '可移动 UI 面板', 'bool', false, { reload: true }),

    // ============ chat 聊天与消息 ============
    f('send_on_enter', 'chat', '回车发送', 'enum', 0, { options: [[-1, '禁用 Disabled'], [0, '自动 Auto'], [1, '启用 Enabled']] }),
    f('collapse_newlines', 'chat', '折叠空行', 'bool', false),
    f('trim_sentences', 'chat', '裁剪句尾空白', 'bool', false),
    f('trim_spaces', 'chat', '裁剪首尾空格', 'bool', true),
    f('auto_scroll_chat_to_bottom', 'chat', '自动滚动到最新消息', 'bool', true),
    f('auto_fix_generated_markdown', 'chat', '自动修复生成的 Markdown', 'bool', true),
    f('chat_truncation', 'chat', '聊天消息截断长度', 'number', 100, { min: 0, max: 1000, step: 5, integer: true }),
    f('streaming_fps', 'chat', '流式渲染帧率', 'number', 30, { min: 5, max: 100, step: 5, integer: true }),
    f('smooth_streaming', 'chat', '平滑流式输出', 'bool', false),
    f('smooth_streaming_no_think', 'chat', '平滑流式不显示思考', 'bool', false),
    f('smooth_streaming_speed', 'chat', '平滑流式速度', 'number', 50, { min: 0, max: 100, step: 10, integer: true }),
    f('stream_fade_in', 'chat', '流式淡入效果', 'bool', false),
    f('auto_save_msg_edits', 'chat', '自动保存消息编辑', 'bool', false),
    f('confirm_message_delete', 'chat', '删除消息前确认', 'bool', true),
    f('timestamps_enabled', 'chat', '显示时间戳', 'bool', true),
    f('timestamp_model_icon', 'chat', '时间戳旁显示模型图标', 'bool', false),
    f('timer_enabled', 'chat', '显示生成计时', 'bool', true),
    f('mesIDDisplay_enabled', 'chat', '显示消息 ID', 'bool', false),
    f('message_token_count_enabled', 'chat', '显示消息 token 数', 'bool', false),
    f('expand_message_actions', 'chat', '展开消息操作按钮', 'bool', false),
    f('show_swipe_num_all_messages', 'chat', '所有消息显示滑动编号', 'bool', false),
    f('hideChatAvatars_enabled', 'chat', '隐藏聊天头像', 'bool', false),
    f('show_group_chat_queue', 'chat', '显示群聊生成队列', 'bool', false),
    f('restore_user_input', 'chat', '恢复未发送输入', 'bool', true),
    f('single_line', 'chat', '单行输入模式', 'bool', false),
    f('allow_name1_display', 'chat', '显示用户名称', 'bool', false),
    f('allow_name2_display', 'chat', '显示角色名称', 'bool', false),
    f('always_force_name2', 'chat', '始终强制角色名前缀', 'bool', false),
    f('user_prompt_bias', 'chat', '用户提示词偏好（注入）', 'string', '', { maxLength: 2000 }),
    f('show_user_prompt_bias', 'chat', '显示用户提示词偏好', 'bool', true),
    f('markdown_escape_strings', 'chat', 'Markdown 转义字符串', 'string', '', { maxLength: 2000 }),
    f('custom_stopping_strings', 'chat', '自定义停止串（每行一个）', 'string', '', { maxLength: 20000 }),
    f('custom_stopping_strings_macro', 'chat', '停止串支持宏', 'bool', true),

    // ============ behavior 生成与自动行为 ============
    f('auto_continue.enabled', 'behavior', '自动续写开关', 'bool', false),
    f('auto_continue.allow_chat_completions', 'behavior', '自动续写允许聊天补全', 'bool', false),
    f('auto_continue.target_length', 'behavior', '自动续写目标长度', 'number', 400, { min: 0, max: 1024, step: 1, integer: true }),
    f('auto_swipe', 'behavior', '自动滑动（swipe）', 'bool', false),
    f('auto_swipe_minimum_length', 'behavior', '自动滑动最小消息长度', 'number', 0, { min: 0, max: 10000, step: 1, integer: true }),
    f('auto_swipe_blacklist_threshold', 'behavior', '自动滑动黑名单阈值', 'number', 2, { min: 0, max: 100, step: 1, integer: true }),
    f('quick_continue', 'behavior', '快捷续写按钮', 'bool', false),
    f('quick_impersonate', 'behavior', '快捷扮演按钮', 'bool', false),
    f('continue_on_send', 'behavior', '发送时续写', 'bool', false),
    f('hotswap_enabled', 'behavior', '角色热切换', 'bool', true),
    f('prefer_character_prompt', 'behavior', '优先角色提示词', 'bool', true),
    f('prefer_character_jailbreak', 'behavior', '优先角色越狱提示词', 'bool', true),
    f('enable_auto_select_input', 'behavior', '自动选中输入框', 'bool', false),
    f('enable_md_hotkeys', 'behavior', '启用 Markdown 快捷键', 'bool', false),
    f('console_log_prompts', 'behavior', '控制台打印提示词', 'bool', false),
    f('request_token_probabilities', 'behavior', '请求 token 概率', 'bool', false),
    f('fuzzy_search', 'behavior', '模糊搜索', 'bool', false),
    f('encode_tags', 'behavior', '编码标签', 'bool', false),
    f('experimental_macro_engine', 'behavior', '实验性宏引擎', 'bool', true),
    f('tag_import_setting', 'behavior', '标签导入策略', 'enum', 1, { options: [[1, '询问 ASK'], [2, '无 NONE'], [3, '全部 ALL'], [4, '仅已有 ONLY_EXISTING']] }),
    f('relaxed_api_urls', 'behavior', '宽松 API URL 校验', 'bool', false),
    f('world_import_dialog', 'behavior', '世界书导入弹窗', 'bool', true),
    f('disable_group_trimming', 'behavior', '禁用群聊裁剪', 'bool', false),
    f('max_context_unlocked', 'behavior', '解锁最大上下文', 'bool', false),
    f('enableZenSliders', 'behavior', '禅意滑块', 'bool', false),
    f('enableLabMode', 'behavior', '实验室模式', 'bool', false),
    f('forbid_external_media', 'behavior', '禁止外部媒体', 'bool', true),
    f('auto_connect', 'behavior', '自动连接', 'bool', false),
    f('auto_load_chat', 'behavior', '自动加载聊天', 'bool', false),
    f('bogus_folders', 'behavior', '显示空文件夹', 'bool', false),
    f('show_tag_filters', 'behavior', '显示标签筛选', 'bool', false),
    f('aux_field', 'behavior', '角色辅助字段', 'string', 'character_version', { maxLength: 80 }),

    // ============ stscript STscript 与自动补全 ============
    f('stscript.matching', 'stscript', 'STscript 匹配方式', 'enum', 'fuzzy', { options: [['strict', '开头匹配'], ['includes', '包含'], ['fuzzy', '模糊']] }),
    f('stscript.autocomplete.state', 'stscript', '自动补全显示时机', 'enum', 2, { options: [[0, '不显示'], [1, '输入长度大于 1'], [2, '始终显示']] }),
    f('stscript.autocomplete.autoHide', 'stscript', '自动补全自动隐藏', 'bool', false),
    f('stscript.autocomplete.style', 'stscript', '自动补全样式', 'enum', 'theme', { options: [['theme', '跟随主题'], ['dark', '深色'], ['light', '浅色']] }),
    f('stscript.autocomplete.font.scale', 'stscript', '自动补全字号缩放', 'number', 0.8, { min: 0.5, max: 2, step: 0.01 }),
    f('stscript.autocomplete.width.left', 'stscript', '自动补全左侧宽度', 'enum', 1, { options: [[0, '输入框'], [1, '聊天区'], [2, '整窗']] }),
    f('stscript.autocomplete.width.right', 'stscript', '自动补全右侧宽度', 'enum', 1, { options: [[0, '输入框'], [1, '聊天区'], [2, '整窗']] }),
    f('stscript.autocomplete.select', 'stscript', '自动补全确认键位掩码', 'number', 3, { min: 1, max: 3, step: 1, integer: true, description: '位掩码：1=Tab，2=Enter，3=两者。' }),
    f('stscript.autocomplete.showInAllMacroFields', 'stscript', '所有宏字段显示补全', 'bool', false),

    // ============ media 媒体显示 ============
    f('media_display', 'media', '媒体显示布局', 'enum', 'list', { options: [['list', '列表'], ['gallery', '画廊']] }),
    f('image_overswipe', 'media', '图片滑动手势', 'enum', 'generate', { options: [['generate', '生成下一张'], ['rollover', '悬停切换']] }),
    f('zoomed_avatar_magnification', 'media', '放大头像缩放', 'bool', false),

    // ============ sound 提示音 ============
    f('play_message_sound', 'sound', '播放消息提示音', 'bool', false),
    f('play_sound_unfocused', 'sound', '窗口失焦时播放提示音', 'bool', true),

    // ============ sort 排序 ============
    f('tag_sort_mode', 'sort', '标签排序模式', 'enum', 'manual', { options: [['manual', '手动'], ['alphabetical', '字母'], ['by_entries', '按条目数']] }),
    f('sort_field', 'sort', '角色排序字段', 'string', 'name', { maxLength: 80 }),
    f('sort_order', 'sort', '角色排序方向', 'enum', 'asc', { options: [['asc', '升序'], ['desc', '降序']] }),
    f('persona_sort_order', 'sort', '人设排序方向', 'enum', 'asc', { options: [['asc', '升序'], ['desc', '降序']] }),
]);

/** key -> field 索引（含点路径嵌套键）。 */
export const POWER_USER_FIELD_MAP = Object.freeze(
    Object.fromEntries(POWER_USER_FIELDS.map((field) => [field.key, field])),
);

/** group id -> 分组元数据。 */
export const POWER_USER_GROUP_MAP = Object.freeze(
    Object.fromEntries(POWER_USER_GROUPS.map((group) => [group.id, group])),
);

/** 允许通过工具写入的全部键（白名单）。 */
export const POWER_USER_WRITABLE_KEYS = Object.freeze(POWER_USER_FIELDS.map((field) => field.key));

export const POWER_USER_MAX_LEAVES = 100;

/** 宽松颜色校验：#rgb/#rrggbb/#rrggbbaa、rgb()/rgba()、hsl()/hsla()。 */
export const POWER_USER_COLOR_RE = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$|^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$|^hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/;

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 按点路径安全读取宿主 power_user 上的值；路径缺失返回 undefined。 */
export function getPowerUserValue(root, key) {
    if (!root || typeof root !== 'object') return undefined;
    const segments = String(key ?? '').split('.').map((s) => s.trim()).filter(Boolean);
    if (!segments.length) return undefined;
    let cur = root;
    for (const seg of segments) {
        if (cur === null || typeof cur !== 'object') return undefined;
        if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
        cur = cur[seg];
    }
    return cur;
}

function samePowerValue(a, b) {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/** 投影单个字段的 schema + 当前值。 */
export function projectPowerUserField(field, root) {
    if (!field) return null;
    const value = getPowerUserValue(root, field.key);
    return {
        key: field.key,
        group: field.group,
        label: field.label,
        type: field.type,
        value,
        present: value !== undefined,
        default: field.default,
        dynamicDefault: !!field.dynamicDefault,
        min: field.min,
        max: field.max,
        step: field.step,
        integer: !!field.integer,
        options: field.options ? field.options.map(([value, label]) => ({ value, label })) : undefined,
        reload: !!field.reload,
        maxLength: field.maxLength,
        description: field.description,
    };
}

/**
 * 列出 power_user 字段（默认带当前值）。
 * @param {object} root power_user 对象
 * @param {{group?:string, filter?:string, includeValues?:boolean, grouped?:boolean}} [opts]
 */
export function projectPowerUserList(root, opts = {}) {
    const group = opts.group ? String(opts.group).trim() : '';
    if (group && !POWER_USER_GROUP_MAP[group]) {
        return { ok: false, error: 'POWERUSER_INVALID_GROUP', message: `未知设置分组「${group}」。可选：${POWER_USER_GROUPS.map((g) => g.id).join('、')}。` };
    }
    const filter = opts.filter ? String(opts.filter).trim().toLowerCase() : '';
    const includeValues = opts.includeValues !== false;

    let fields = POWER_USER_FIELDS.slice();
    if (group) fields = fields.filter((f) => f.group === group);
    if (filter) {
        fields = fields.filter((f) => {
            const hay = `${f.key} ${f.label} ${f.description || ''}`.toLowerCase();
            return hay.includes(filter);
        });
    }

    const projected = fields.map((field) => {
        const p = projectPowerUserField(field, root);
        if (!includeValues) {
            delete p.value;
            delete p.present;
        }
        return p;
    });

    if (opts.grouped) {
        const groups = POWER_USER_GROUPS
            .map((g) => ({
                id: g.id,
                label: g.label,
                description: g.description,
                count: projected.filter((p) => p.group === g.id).length,
                fields: projected.filter((p) => p.group === g.id),
            }))
            .filter((g) => g.count > 0);
        return { ok: true, count: projected.length, grouped: true, groups };
    }
    return { ok: true, count: projected.length, grouped: false, fields: projected };
}

/**
 * 读取单个字段或整个分组。locator 可为字段 key、分组 id，或 {key}/{group}。
 */
export function projectPowerUserRead(root, locator) {
    let key = '';
    let group = '';
    if (typeof locator === 'string') {
        key = locator.trim();
    } else if (isPlainObject(locator)) {
        key = String(locator.key ?? locator.field ?? '').trim();
        group = String(locator.group ?? '').trim();
    }
    if (group) {
        if (!POWER_USER_GROUP_MAP[group]) {
            return { ok: false, error: 'POWERUSER_GROUP_UNKNOWN', message: `未知设置分组「${group}」。` };
        }
        const list = projectPowerUserList(root, { group, includeValues: true });
        return { ok: true, group, groupLabel: POWER_USER_GROUP_MAP[group].label, fields: list.fields };
    }
    if (!key) {
        return { ok: false, error: 'POWERUSER_INVALID_LOCATOR', message: '请提供字段 key 或分组 group。' };
    }
    const field = POWER_USER_FIELD_MAP[key];
    if (!field) {
        if (POWER_USER_GROUP_MAP[key]) {
            const list = projectPowerUserList(root, { group: key, includeValues: true });
            return { ok: true, group: key, groupLabel: POWER_USER_GROUP_MAP[key].label, fields: list.fields };
        }
        return { ok: false, error: 'POWERUSER_FIELD_UNKNOWN', message: `未知 power_user 字段「${key}」；可用 st_poweruser_list 查看全部受支持字段。` };
    }
    return { ok: true, field: projectPowerUserField(field, root) };
}

/**
 * 把用户传入的 updates（嵌套对象或点路径键值）展开为扁平 {key:value}。
 * 嵌套普通对象递归；数组/标量整体作为叶子（本 schema 无数组字段，此处仅做通用展开）。
 */
export function normalizePowerUserUpdates(input) {
    let updates = input;
    if (typeof updates === 'string') {
        const text = updates.trim();
        if (!text) return { ok: false, error: 'POWERUSER_EMPTY_UPDATES', message: 'values 不能为空。' };
        try { updates = JSON.parse(text); } catch (err) {
            return { ok: false, error: 'POWERUSER_INVALID_JSON', message: `values 不是合法 JSON：${err.message}` };
        }
    }
    if (!isPlainObject(updates)) {
        return { ok: false, error: 'POWERUSER_INVALID_ARGS', message: 'values 必须是对象（嵌套键值或点路径键值）。' };
    }

    const out = {};
    const walk = (obj, prefix) => {
        for (const [rawKey, value] of Object.entries(obj)) {
            const segments = String(rawKey).split('.').map((s) => s.trim()).filter(Boolean);
            const full = [...prefix, ...segments];
            if (full.some((seg) => FORBIDDEN_SEGMENTS.has(seg))) {
                throw new Error(`FORBIDDEN_PATH:${full.join('.')}`);
            }
            if (isPlainObject(value) && Object.keys(value).length > 0) {
                walk(value, full);
            } else {
                if (isPlainObject(value) && Object.keys(value).length === 0) continue;
                out[full.join('.')] = value;
            }
        }
    };
    try {
        walk(updates, []);
    } catch (err) {
        if (String(err.message || '').startsWith('FORBIDDEN_PATH:')) {
            return { ok: false, error: 'POWERUSER_FORBIDDEN_PATH', message: `禁止写入原型链路径段：${err.message.slice('FORBIDDEN_PATH:'.length)}。` };
        }
        throw err;
    }

    const keys = Object.keys(out);
    if (keys.length === 0) return { ok: false, error: 'POWERUSER_EMPTY_UPDATES', message: '没有可写入的设置叶子（空对象或仅含空嵌套对象）。' };
    if (keys.length > POWER_USER_MAX_LEAVES) {
        return { ok: false, error: 'POWERUSER_TOO_MANY_UPDATES', message: `单次最多写入 ${POWER_USER_MAX_LEAVES} 个字段，当前 ${keys.length} 个，请分批。` };
    }
    return { ok: true, updates: out };
}

/** 按 schema 校验单个值；返回 {ok} 或 {ok:false,error,message}。 */
export function validatePowerUserValue(field, value) {
    const fail = (message) => ({ ok: false, error: 'POWERUSER_INVALID_VALUE', message: `字段「${field.key}」(${field.label})：${message}` });
    if (value === null || value === undefined) {
        return fail('值不能为 null/undefined（如需清空字符串请传空串 ""）。');
    }
    switch (field.type) {
        case 'bool':
            if (typeof value !== 'boolean') return fail('必须是布尔值 true/false。');
            return { ok: true };
        case 'number': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return fail('必须是有限数字。');
            if (field.integer && !Number.isInteger(value)) return fail('必须是整数。');
            if (field.min !== undefined && value < field.min) return fail(`不能小于 ${field.min}。`);
            if (field.max !== undefined && value > field.max) return fail(`不能大于 ${field.max}。`);
            return { ok: true };
        }
        case 'enum': {
            const allowed = (field.options || []).map(([v]) => v);
            if (!allowed.some((v) => Object.is(v, value))) {
                return fail(`合法值为 ${allowed.map((v) => JSON.stringify(v)).join('、')}，收到 ${JSON.stringify(value)}。`);
            }
            return { ok: true };
        }
        case 'color':
            if (typeof value !== 'string' || !POWER_USER_COLOR_RE.test(value.trim())) {
                return fail('必须是合法颜色（#rgb/#rrggbb、rgb()/rgba()、hsl()/hsla()）。');
            }
            return { ok: true };
        case 'css':
        case 'string': {
            if (typeof value !== 'string') return fail('必须是字符串。');
            const max = field.maxLength || 2000;
            if (value.length > max) return fail(`长度不能超过 ${max} 字符（当前 ${value.length}）。`);
            return { ok: true };
        }
        default:
            return fail(`未知字段类型 ${field.type}。`);
    }
}

/**
 * 校验并规划一次 power_user 批量写入（纯函数，不触碰 root）。
 * 全量校验通过后才计算 before/after 审计；任一非法即整体失败、零副作用。
 * @returns {{ok:true,changes:Array,leaves:Array,changedCount:number,noopCount:number,noop:boolean}|
 *          {ok:false,error:string,message:string,errors:Array}}
 */
export function buildPowerUserSetPlan(root, rawUpdates) {
    const norm = normalizePowerUserUpdates(rawUpdates);
    if (!norm.ok) return norm;
    const { updates } = norm;

    const errors = [];
    const validated = [];
    for (const [key, value] of Object.entries(updates)) {
        const field = POWER_USER_FIELD_MAP[key];
        if (!field) {
            errors.push({ key, error: 'POWERUSER_FIELD_UNKNOWN', message: `未知字段「${key}」；可用 st_poweruser_list 查看受支持字段，或改用 st_settings_write(namespace=power) 写 schema 外字段。` });
            continue;
        }
        const check = validatePowerUserValue(field, value);
        if (!check.ok) {
            errors.push({ key, error: check.error, message: check.message });
            continue;
        }
        validated.push({ key, field, value });
    }
    if (errors.length) {
        return {
            ok: false,
            error: 'POWERUSER_VALIDATION_FAILED',
            message: `有 ${errors.length} 个字段未通过校验，本次写入未执行（零副作用）。`,
            errors,
        };
    }

    const changes = validated.map(({ key, field, value }) => {
        const before = getPowerUserValue(root, key);
        const changed = !samePowerValue(before, value);
        return {
            key,
            label: field.label,
            group: field.group,
            type: field.type,
            before,
            after: value,
            changed,
            reload: !!field.reload,
        };
    });
    const changedChanges = changes.filter((c) => c.changed);
    return {
        ok: true,
        changes,
        leaves: changedChanges.map((c) => ({ key: c.key, segments: c.key.split('.'), value: c.after })),
        changedCount: changedChanges.length,
        noopCount: changes.length - changedChanges.length,
        noop: changedChanges.length === 0,
    };
}

/**
 * 把 plan.leaves 深写进宿主 root（仅写变化项）。调用方负责 saveSettingsDebounced。
 * 中间对象缺失时创建普通对象；路径段已在 schema/normalize 阶段限定为白名单键。
 */
export function applyPowerUserChanges(root, plan) {
    if (!root || typeof root !== 'object' || !plan || !Array.isArray(plan.leaves)) return { applied: 0 };
    let applied = 0;
    for (const leaf of plan.leaves) {
        const segments = Array.isArray(leaf.segments) ? leaf.segments : String(leaf.key).split('.');
        if (!segments.length || segments.some((s) => FORBIDDEN_SEGMENTS.has(s))) continue;
        let cur = root;
        for (let i = 0; i < segments.length - 1; i += 1) {
            const seg = segments[i];
            if (!isPlainObject(cur[seg])) cur[seg] = {};
            cur = cur[seg];
        }
        cur[segments[segments.length - 1]] = leaf.value;
        applied += 1;
    }
    return { applied };
}

/**
 * 规划重置：把指定字段恢复为 schema 静态默认值。
 * 动态默认（主题色）与无静态默认的字段不支持 reset；任一非法即整体失败。
 */
export function buildPowerUserResetPlan(root, keys) {
    let list = keys;
    if (typeof list === 'string') list = [list];
    if (!Array.isArray(list) || list.length === 0) {
        return { ok: false, error: 'POWERUSER_INVALID_KEYS', message: '请提供要重置的字段 key（字符串或数组）。' };
    }
    if (list.length > POWER_USER_MAX_LEAVES) {
        return { ok: false, error: 'POWERUSER_TOO_MANY_UPDATES', message: `单次最多重置 ${POWER_USER_MAX_LEAVES} 个字段。` };
    }

    const errors = [];
    const targets = [];
    for (const rawKey of list) {
        const key = String(rawKey ?? '').trim();
        const field = POWER_USER_FIELD_MAP[key];
        if (!field) {
            errors.push({ key, error: 'POWERUSER_FIELD_UNKNOWN', message: `未知字段「${key}」。` });
            continue;
        }
        if (field.dynamicDefault || field.default === null || field.default === undefined) {
            errors.push({ key, error: 'POWERUSER_RESET_DYNAMIC', message: `字段「${key}」的默认值由宿主主题动态计算，不支持一键重置；请在酒馆用户设置/主题面板中恢复。` });
            continue;
        }
        targets.push({ key, field });
    }
    if (errors.length) {
        return { ok: false, error: 'POWERUSER_VALIDATION_FAILED', message: `有 ${errors.length} 个字段无法重置，本次未执行（零副作用）。`, errors };
    }

    const changes = targets.map(({ key, field }) => {
        const before = getPowerUserValue(root, key);
        const after = field.default;
        const changed = !samePowerValue(before, after);
        return { key, label: field.label, group: field.group, before, after, changed, reload: !!field.reload };
    });
    const changedChanges = changes.filter((c) => c.changed);
    return {
        ok: true,
        changes,
        leaves: changedChanges.map((c) => ({ key: c.key, segments: c.key.split('.'), value: c.after })),
        changedCount: changedChanges.length,
        noopCount: changes.length - changedChanges.length,
        noop: changedChanges.length === 0,
    };
}
