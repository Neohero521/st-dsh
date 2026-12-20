// tests/mobile-responsive.test.js
// 移动端竖屏适配防回归：静态校验 style.css 与 ui.js 必须包含关键适配能力，
// 避免后续迭代误删安全区 / bottom-sheet / 遮罩 / 滚动锁 / 触摸目标 / iOS 防缩放等规则。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
const ui = fs.readFileSync(path.join(repoRoot, 'src', 'ui.js'), 'utf8');

test('style.css 包含竖屏 bottom-sheet / 安全区 / 横屏 / 触摸目标等关键规则', () => {
    const required = [
        'orientation: portrait',        // 竖屏媒体查询
        'orientation: landscape',       // 横屏小高度抽屉
        'safe-area-inset-bottom',       // 底部 Home 指示条安全区
        'safe-area-inset-right',        // 刘海/横屏右侧安全区
        'dvh',                          // 动态视口高度（规避移动端地址栏）
        '.stdsh-overlay',               // 模态遮罩
        '.stdsh-lock',                  // 背景滚动锁
        'pointer: coarse',              // 触摸设备
        'font-size: 16px',              // 输入框 ≥16px 防 iOS 聚焦缩放
        'min-height: 40px',             // 触摸目标 ≥40px
        'stdsh-sheet-up',               // bottom-sheet 上滑动画
        'max-width: 360px',             // 超窄屏兜底
    ];
    const missing = required.filter((token) => !css.includes(token));
    assert.deepEqual(missing, [], `style.css 缺少移动端适配标记：${missing.join(', ')}`);
});

test('ui.js 实现遮罩点击关闭、滚动锁与对话框 ARIA', () => {
    const required = [
        'stdsh-overlay',
        'stdsh-lock',
        'aria-modal',
        'role',
        'togglePanel(false)',
        'orientationchange',
        'isMobileLayout',
    ];
    const missing = required.filter((token) => !ui.includes(token));
    assert.deepEqual(missing, [], `ui.js 缺少移动端交互标记：${missing.join(', ')}`);
});

test('竖屏面板在移动端贴底且宽度占满（bottom-sheet 几何）', () => {
    // 抽取竖屏媒体查询块做关键几何断言
    const portraitBlock = css.split('@media (max-width: 600px) and (orientation: portrait)')[1] || '';
    assert.ok(portraitBlock.includes('bottom: 0'), '竖屏面板应贴底 bottom:0');
    assert.ok(portraitBlock.includes('width: 100%'), '竖屏面板宽度应占满');
    assert.ok(/border-radius:\s*18px\s+18px\s+0\s+0/.test(portraitBlock), '竖屏面板应为顶部圆角 bottom-sheet');
    assert.ok(portraitBlock.includes('stdsh-sheet-up'), '竖屏面板应使用上滑动画');
});

// v0.3.3 致命回归：ST 移动端给 <html> 挂 transform/perspective 且 body position:fixed，
// 导致 fixed 浮层以高度塌缩为 0 的 <html> 为包含块，面板/遮罩被推到视口上方（手机打不开）。
test('移动端 ≤1000px 浮层改用 absolute 相对 body，规避 html transform 包含块塌缩', () => {
    const mobileBlock = css.split('@media (max-width: 1000px)')[1] || '';
    assert.ok(mobileBlock.includes('position: absolute'), '≤1000px 媒体查询内应把浮层改为 absolute');
    for (const sel of ['.stdsh-panel', '.stdsh-overlay']) {
        assert.ok(mobileBlock.includes(sel), `≤1000px 块应覆盖 ${sel}`);
    }
});

test('浮层 z-index 接近 int32 上限以压过第三方常驻浮动球', () => {
    const zIndices = [...css.matchAll(/z-index:\s*(\d+)/g)].map(m => Number(m[1]));
    assert.ok(zIndices.some(z => z >= 2000000000), '至少一个浮层 z-index 应 ≥2e9，压过写卡器等 100004 级浮动球');
});

test('v0.13.0 魔法棒入口移动竖屏触控 ≥44px 且四角花纹齐全', () => {
    const mobileBlock = lastMediaBlock('(max-width: 600px)');
    assert.ok(/\.stdsh-wand-btn\s*\{[^}]*min-height:\s*44px/.test(mobileBlock), '竖屏魔法棒按钮触控目标 ≥44px');
    for (const corner of ['tl', 'tr', 'bl', 'br']) {
        assert.ok(css.includes(`.stdsh-wand-corner.${corner}`), `魔法棒按钮应有 ${corner} 角花纹`);
    }
});

test('触摸区显式声明 touch-action，避免被 ST body none 继承影响滚动/点击', () => {
    assert.ok(/\.stdsh-log\s*\{[^}]*touch-action:\s*pan-y/.test(css), '日志区应允许纵向触摸滚动');
    assert.ok(css.includes('touch-action: manipulation'), '按钮应声明 touch-action:manipulation');
});

// v0.4.0 对话工作台：消息流/输入框/审批卡/会话栏的移动端防回归
test('对话工作台 CSS 包含消息流、输入区、工具卡、审批卡、会话栏关键类', () => {
    const required = [
        '.stdsh-chat',
        '.stdsh-chat-scroll',
        '.stdsh-composer',
        '.stdsh-chat-input',
        '.stdsh-session-bar',
        '.stdsh-msg-user',
        '.stdsh-msg-assistant',
        '.stdsh-tool-card',
        '.stdsh-approval',
        '.stdsh-approval-actions',
        '.stdsh-tab',
    ];
    const missing = required.filter((token) => !css.includes(token));
    assert.deepEqual(missing, [], `style.css 缺少对话工作台类：${missing.join(', ')}`);
});

// 取某媒体查询的「最后一个」块（v0.4.0 对话样式追加在文件末尾，与旧块同名）。
function lastMediaBlock(mediaHeader) {
    const marker = `@media ${mediaHeader}`;
    // 合并所有同名 media 块（v0.5.0 起同一断点可能分多个块追加规则），
    // 这样断言在任意一个块里出现过该选择器/声明都能通过。
    const blocks = [];
    let from = 0;
    while (true) {
        const idx = css.indexOf(marker, from);
        if (idx < 0) break;
        const rest = css.slice(idx);
        const open = rest.indexOf('{');
        let depth = 0;
        let end = -1;
        for (let i = open; i < rest.length; i += 1) {
            if (rest[i] === '{') depth += 1;
            else if (rest[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
        }
        if (end < 0) break;
        blocks.push(rest.slice(0, end));
        from = idx + marker.length;
    }
    return blocks.join('\n');
}

test('对话工作台竖屏：消息流可滚动、输入框 16px、发送/中止触摸目标 ≥42px', () => {
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-chat-scroll\s*\{[^}]*flex:\s*1/.test(portraitBlock), '消息流应 flex:1 占满剩余高度');
    assert.ok(/\.stdsh-chat-input\s*\{[^}]*font-size:\s*16px/.test(portraitBlock), '输入框字号 ≥16px 防 iOS 缩放');
    assert.ok(/\.stdsh-composer-actions\s+\.stdsh-btn\s*\{[^}]*min-height:\s*42px/.test(portraitBlock), '发送/中止按钮触摸目标 ≥42px');
    assert.ok(portraitBlock.includes('safe-area-inset-bottom'), '输入区应适配底部安全区');
    assert.ok(/\.stdsh-approval-actions\s+\.stdsh-btn\s*\{[^}]*min-height:\s*42px/.test(portraitBlock), '审批按钮触摸目标 ≥42px');
});

test('对话工作台横屏小高度：压缩输入区高度避免挤占消息流', () => {
    const landBlock = lastMediaBlock('(max-height: 500px) and (orientation: landscape)');
    assert.ok(landBlock.includes('.stdsh-composer'), '横屏应覆盖 composer');
    assert.ok(/\.stdsh-chat-input\s*\{[^}]*max-height:\s*80px/.test(landBlock), '横屏输入框应限高');
});

test('chat.js 实现发送/中止/审批 resolve/会话切换与持久化恢复', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    const required = [
        'approval',
        '.resolve(',
        'agents.create',
        'agent.run',
        'currentAgent.abort',
        'persistence.loadSession',
        'persistence.listStored',
        'persistence.deleteSession',
        'APPROVAL_EVENTS.APPROVAL_REQUEST',
        'SESSION_EVENTS.SESSION_EVENT',
        'Enter',
        'isComposing',
    ];
    const missing = required.filter((token) => !chat.includes(token));
    assert.deepEqual(missing, [], `chat.js 缺少工作台交互标记：${missing.join(', ')}`);
});

test('ui.js 面板含对话/AI补全/日志三 tab 并挂载 chat 视图，保留既有导出', () => {
    const required = [
        'stdsh-tab-chat',
        'stdsh-tab-aigen',
        'stdsh-tab-log',
        'createChatView',
        'createAiGenerateView',
        'export function buildSettingsCard',
        "from './ui/wand-entry.js'",
        'mountWandEntry',
        'setWandEntryVisible',
        'export function togglePanel',
        'export async function runSelfTest',
        'export function initUI',
        "VERSION = '0.60.3'",
    ];
    const missing = required.filter((token) => !ui.includes(token));
    assert.deepEqual(missing, [], `ui.js 缺少三 tab/导出标记：${missing.join(', ')}`);
});

test('v0.5.0 Todo 面板与命令浮层具备移动端适配', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(css.includes('.stdsh-todo-panel'), '应包含 Todo 面板样式');
    assert.ok(css.includes('.stdsh-cmd-popup'), '应包含命令补全浮层样式');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(portraitBlock.includes('.stdsh-todo-check'), '竖屏 Todo 勾选按钮应放大触摸目标');
    assert.ok(/\.stdsh-todo-item\s*\{[^}]*min-height:\s*34px/.test(portraitBlock), '竖屏 Todo 行高 ≥34px');
    assert.ok(/\.stdsh-cmd-item\s*\{[^}]*min-height:\s*40px/.test(portraitBlock), '竖屏命令项触摸目标 ≥40px');
    const landBlock = lastMediaBlock('(max-height: 500px) and (orientation: landscape)');
    assert.ok(landBlock.includes('.stdsh-todo-panel'), '横屏 Todo 面板应限高可滚动');
});

test('chat.js 接入 Todo 面板、斜杠命令补全与发送前拦截', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    const required = [
        'renderTodoPanel',
        'TODO_EVENTS.TODO_CHANGED',
        'SESSION_EVENTS.TODO_WRITE',
        'createCommandRegistry',
        'matchCommands',
        'showCommandPopup',
        'moveCommandSelection',
        'applyCommandSelection',
        'commandRegistry.execute',
        'stdsh-cmd-popup',
        'stdsh-todo-panel',
        'clearCurrentSession',
    ];
    const missing = required.filter((token) => !chat.includes(token));
    assert.deepEqual(missing, [], `chat.js 缺少 v0.5.0 标记：${missing.join(', ')}`);
    // 防回归：模板自带 hidden 属性时，显示必须显式移除 hidden，否则 CSS [hidden]{display:none} 会永久隐藏
    assert.ok(/todoPanelEl\.hidden\s*=\s*false/.test(chat), 'Todo 面板显示时必须移除 hidden 属性');
    assert.ok(/todoPanelEl\.hidden\s*=\s*true/.test(chat), 'Todo 面板隐藏时必须设置 hidden 属性');
    assert.ok(/cmdPopupEl\.hidden\s*=\s*false/.test(chat), '命令浮层显示时必须移除 hidden 属性');
});

test('v0.6.0 流式打字机：chat.js 订阅 AGENT_STREAM 并维护临时气泡，CSS 有光标动画', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of ['AGENT_EVENTS.AGENT_STREAM', 'STREAM_PHASE.START', 'STREAM_PHASE.CHUNK', 'STREAM_PHASE.END', 'ensureStreamingEl', 'finishStreaming', 'stdsh-stream-cursor']) {
        assert.ok(chat.includes(token), `chat.js 缺少流式标记：${token}`);
    }
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(css.includes('.stdsh-stream-cursor'), 'CSS 应包含流式光标');
    assert.ok(/@keyframes\s+stdsh-stream-blink/.test(css), 'CSS 应包含光标闪烁关键帧');
    assert.ok(css.includes('prefers-reduced-motion'), '应尊重减少动态偏好');
});

test('v0.7.1 composer 初始高度自适应、移动端短 placeholder 与竖屏近全屏防回归', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    assert.ok(chat.includes('autoGrowInput'), '应抽取 autoGrowInput 并在挂载时调用，避免 placeholder 裁切');
    assert.ok(/matchMedia\('\(max-width: 600px\)'\)/.test(chat), '应按视口缩短移动端 placeholder');
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(/\.stdsh-composer-card\s*\{[^}]*display:\s*flex/.test(css), 'composer 卡片应为 flex 列布局');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-panel\s*\{[^}]*height:\s*96dvh/.test(portraitBlock), '竖屏面板应接近全屏 96dvh');
});

test('v0.8.0 多会话抽屉/重命名模态前后端防回归', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'openSessionDrawer', 'renderSessionDrawer', 'closeSessionDrawer',
        'openRenameModal', 'confirmRename', 'renameCurrent', 'setPinCurrent',
        'setArchiveCurrent', 'forkCurrent', 'exportCurrent', 'searchSessions',
        'stdsh-session-drawer', 'stdsh-session-row', 'stdsh-modal-mask',
        'stdsh-session-search', 'exportSessionText',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少多会话标记：${token}`);
    }
    const persistence = fs.readFileSync(path.join(repoRoot, 'src', 'dsh', 'persistence.js'), 'utf8');
    for (const token of ['renameSession', 'setPinned', 'setArchived', 'forkSession', 'searchStored', 'latestStored', 'extractPreview']) {
        assert.ok(persistence.includes(token), `persistence.js 缺少会话管理方法：${token}`);
    }
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(css.includes('.stdsh-session-drawer'), 'CSS 应包含会话抽屉');
    assert.ok(css.includes('.stdsh-session-row-actions'), 'CSS 应包含行操作区');
    assert.ok(css.includes('.stdsh-modal'), 'CSS 应包含重命名模态');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-session-drawer\s*\{[^}]*width:\s*100%/.test(portraitBlock), '竖屏抽屉应全屏宽');
    assert.ok(/\.stdsh-modal\s*\{[^}]*border-radius:\s*18px\s*18px\s*0\s*0/.test(portraitBlock), '竖屏模态应为底部 sheet');
    assert.ok(/\.stdsh-session-action\s*\{[^}]*width:\s*38px/.test(portraitBlock), '竖屏行操作触控目标应≥38px');
});

test('v0.9.0 消息级操作（编辑/重生成/删除）与模型选择器前后端防回归', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'data-msg-action', 'startEditUserMessage', 'resendUserMessage',
        'regenerateAssistant', 'deleteMessage', 'regenerateLast', 'editLastUser',
        'openModelPicker', 'closeModelPicker', 'readCurrentStModel',
        'stdsh-model-modal', 'stdsh-model-sheet', 'stdsh-msg-edit', 'commandArgHint',
        'truncateFromSeq', 'lastUserSeqBefore', 'removeEvent', 'seq: event.seq',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少 v0.9.0 标记：${token}`);
    }
    // 事件委托必须挂在消息滚动容器上，且覆盖四类动作
    assert.ok(/scrollEl\?\.addEventListener\('click'/.test(chat), '消息操作应在 scrollEl 上事件委托');
    for (const action of ['copy', 'edit', 'regenerate', 'delete']) {
        assert.ok(chat.includes(`'${action}'`), `应处理消息动作 ${action}`);
    }
    const session = fs.readFileSync(path.join(repoRoot, 'src', 'dsh', 'session.js'), 'utf8');
    for (const token of ['removeEvent', 'truncateFromSeq', 'lastUserSeqBefore']) {
        assert.ok(session.includes(token), `session.js 缺少消息变异方法：${token}`);
    }
    const commands = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'commands.js'), 'utf8');
    for (const token of ['commandArgHint', "name: 'regenerate'", "name: 'edit'", "name: 'model'"]) {
        assert.ok(commands.includes(token), `commands.js 缺少 v0.9.0 命令：${token}`);
    }
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    for (const token of ['.stdsh-msg-action', '.stdsh-msg-edit', '.stdsh-model-sheet', '.stdsh-model-input', '.stdsh-cmd-hint']) {
        assert.ok(css.includes(token), `style.css 缺少 v0.9.0 类：${token}`);
    }
});

test('v0.9.0 移动竖屏：消息操作常显、编辑输入 16px、模型选择器底部 sheet 与触控目标', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    // 消息操作行在触屏竖屏常显（不依赖 hover）
    assert.ok(/\.stdsh-msg-actions\s*\{[^}]*opacity:\s*1/.test(portraitBlock), '竖屏消息操作行应常显 opacity:1');
    assert.ok(/\.stdsh-msg-action\s*\{[^}]*width:\s*34px/.test(portraitBlock), '竖屏消息操作按钮触控目标≥34px');
    // 内联编辑输入 ≥16px 防 iOS 聚焦缩放
    assert.ok(/\.stdsh-msg-edit-input\s*\{[^}]*font-size:\s*16px/.test(portraitBlock), '编辑输入框字号≥16px');
    assert.ok(/\.stdsh-msg-edit-actions\s+\.stdsh-btn\s*\{[^}]*min-height:\s*42px/.test(portraitBlock), '编辑保存/取消按钮≥42px');
    // 模型选择器贴底 bottom-sheet
    assert.ok(/\.stdsh-model-sheet\s*\{[^}]*bottom:\s*0/.test(portraitBlock), '模型 sheet 应贴底 bottom:0');
    assert.ok(/\.stdsh-model-sheet\s*\{[^}]*width:\s*100%/.test(portraitBlock), '模型 sheet 竖屏宽度占满');
    assert.ok(/\.stdsh-model-sheet\s*\{[^}]*border-radius:\s*18px\s*18px\s*0\s*0/.test(portraitBlock), '模型 sheet 顶部圆角');
    assert.ok(portraitBlock.includes('stdsh-sheet-up'), '模型 sheet 应使用上滑动画');
    assert.ok(/\.stdsh-model-input\s*\{[^}]*font-size:\s*16px/.test(portraitBlock), '模型参数输入≥16px');
    assert.ok(/\.stdsh-model-actions\s+\.stdsh-btn\s*\{[^}]*min-height:\s*44px/.test(portraitBlock), '模型完成按钮≥44px');
    assert.ok(portraitBlock.includes('safe-area-inset-bottom'), '模型 sheet 应适配底部安全区');
});

test('v0.10.0 /compact 真实摘要：后端压缩内核 + chat.js 委托与卡片', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'compactCurrent', 'compactSession', 'buildCompactionNode',
        'stdsh-msg-compaction', 'stdsh-compaction-head', 'stdsh-compaction-body',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少 /compact 标记：${token}`);
    }
    const session = fs.readFileSync(path.join(repoRoot, 'src', 'dsh', 'session.js'), 'utf8');
    for (const token of ['planCompaction', 'appendCompaction', 'COMPACTION_SUMMARY', 'coveredSeq']) {
        assert.ok(session.includes(token), `session.js 缺少压缩方法：${token}`);
    }
    assert.ok(fs.existsSync(path.join(repoRoot, 'src', 'dsh', 'compact.js')), '应存在 src/dsh/compact.js');
    const commands = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'commands.js'), 'utf8');
    assert.ok(commands.includes("name: 'compact'"), 'commands.js 应注册 /compact');
    assert.ok(commands.includes("callView('compactCurrent')"), '/compact 应委托视图 compactCurrent');
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    for (const token of ['.stdsh-msg-compaction', '.stdsh-compaction-head', '.stdsh-compaction-body']) {
        assert.ok(css.includes(token), `style.css 缺少压缩卡片类：${token}`);
    }
    // 防回归：容器必须纵向堆叠，避免 head/body 并排把头部压成竖排单字
    const compactionBlock = css.match(/\.stdsh-msg-compaction\s*\{[^}]*\}/);
    assert.ok(compactionBlock && /flex-direction:\s*column/.test(compactionBlock[0]), '压缩卡片容器应 flex-direction:column');
    const headBlock = css.match(/\.stdsh-compaction-head\s*\{[^}]*\}/);
    assert.ok(headBlock && /width:\s*100%/.test(headBlock[0]) && /min-height:\s*44px/.test(headBlock[0]), '压缩头部应整行可点且触控≥44px');
    assert.ok(/\.stdsh-compaction-meta\s*\{[^}]*text-overflow:\s*ellipsis/.test(css), '压缩 meta 超长应省略而非换行挤压');
    // 防回归：消息流是纵向 flex 滚动容器，直接子项必须不收缩，否则 overflow:hidden
    // 的工具卡/压缩卡在长对话、矮视口下被压成 2px 边框
    assert.ok(/\.stdsh-chat-scroll\s*>\s*\*\s*\{[^}]*flex:\s*0\s+0\s+auto/.test(css), '消息流直接子项应 flex:0 0 auto 防止卡片被压缩');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-compaction-head\s*\{[^}]*min-height:\s*44px/.test(portraitBlock), '竖屏压缩头部触控目标≥44px');
});

test('v0.10.0 @ 引用：mentions 模块 + chat.js 弹层/注入 + 移动竖屏触控', () => {
    assert.ok(fs.existsSync(path.join(repoRoot, 'src', 'ui', 'mentions.js')), '应存在 src/ui/mentions.js');
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'stdsh-mention-popup', 'showMentionPopup', 'hideMentionPopup', 'moveMentionSelection',
        'applyMentionSelection', 'ensureMentionSources', 'detectMentionToken',
        'resolveMentions', 'buildMentionInjection', 'mentionBlocks', 'stdsh-chat-mention',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少 @引用标记：${token}`);
    }
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    for (const token of ['.stdsh-mention-popup', '.stdsh-mention-item', '.stdsh-mention-group', '.stdsh-mention-name']) {
        assert.ok(css.includes(token), `style.css 缺少 @弹层类：${token}`);
    }
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-mention-item\s*\{[^}]*min-height:\s*44px/.test(portraitBlock), '竖屏 @候选项触控目标≥44px');
    assert.ok(/\.stdsh-mention-popup\s*\{[^}]*max-height:\s*46dvh/.test(portraitBlock), '竖屏 @弹层应限高可滚');
});

test('v0.10.0 命令历史 + 参数枚举：input-history 模块、commands 纯函数与 chat.js 键位', () => {
    assert.ok(fs.existsSync(path.join(repoRoot, 'src', 'ui', 'input-history.js')), '应存在 src/ui/input-history.js');
    const commands = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'commands.js'), 'utf8');
    assert.ok(commands.includes('matchCommandParams'), 'commands.js 应导出 matchCommandParams');
    assert.ok(commands.includes('params:'), '命令应声明 params 枚举');
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'createInputHistory', 'inputHistory', 'handleHistoryKey', 'suppressHistoryEdit',
        'matchCommandParams', '__param', 'stdsh-cmd-param-tag', 'ArrowUp', 'ArrowDown',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少历史/参数标记：${token}`);
    }
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(css.includes('.stdsh-cmd-param-tag'), 'style.css 应有参数候选标签样式');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-cmd-item\s*\{[^}]*min-height:\s*44px/.test(portraitBlock), '竖屏命令/参数项触控目标≥44px');
});

test('v0.10.0 st 流式适配器：completeStream 平滑分片且保留 complete 回退', () => {
    const planner = fs.readFileSync(path.join(repoRoot, 'src', 'planner.js'), 'utf8');
    assert.ok(planner.includes('completeStream'), 'st 适配器应实现 completeStream');
    assert.ok(planner.includes('streamChunkSize'), '应支持分片大小配置');
    assert.ok(planner.includes('yield { delta: piece, text: accumulated }'), '应 yield {delta,text} 帧');
});

test('v0.38.1 对话主链路：当前预设 + 流式/非流式开关接线契约', () => {
    const planner = fs.readFileSync(path.join(repoRoot, 'src', 'planner.js'), 'utf8');
    for (const token of [
        'buildChatPresetConfig', 'describeUpstreamGenError', 'ST_PRESET_GEN_FAILED',
        'yield { delta: content, text: content }', 'usePreset', 'stream === true',
        'resolveChatChannel', 'st-native-quiet-preset', 'useTavernHelper',
        'generateQuietPrompt', 'serializeMessagesToQuietPrompt', 'ST_NATIVE_PRESET_GEN_FAILED',
    ]) {
        assert.ok(planner.includes(token), `planner.js 缺少 v0.38.1 标记：${token}`);
    }

    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'stdsh-model-usepreset', 'stdsh-model-stream', 'chatUsePreset', 'chatStream',
        'registerStAdapter', 'modelUsePresetEl', 'modelStreamEl',
        'stdsh-model-tavern-helper', 'chatUseTavernHelper', 'modelTavernHelperEl',
        'updateTavernHelperEnabled', 'readCurrentStPresetName', 'generateQuietPrompt',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少对话预设/流式接线：${token}`);
    }

    const settings = fs.readFileSync(path.join(repoRoot, 'src', 'settings.js'), 'utf8');
    assert.ok(/chatUsePreset:\s*true/.test(settings), 'chatUsePreset 默认开（ST 原生读取当前预设）');
    assert.ok(/chatUseTavernHelper:\s*false/.test(settings), 'chatUseTavernHelper 默认关（默认不依赖酒馆助手）');
    assert.ok(/chatStream:\s*false/.test(settings), 'chatStream 默认关（非流式一次性返回）');

    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(css.includes('.stdsh-model-check'), '模型弹窗开关应有样式');

    const read = fs.readFileSync(path.join(repoRoot, 'src', 'dsh', 'st-ai-generate-read.js'), 'utf8');
    assert.ok(read.includes('export function buildChatPresetConfig'), '应导出对话预设 config 构造');
    assert.ok(read.includes('export function describeUpstreamGenError'), '应导出上游错误引导');
    assert.ok(read.includes('export function resolveChatChannel'), '应导出 v0.40.0 通道选择纯函数');
    assert.ok(read.includes('should_stream: stream === true'), '预设 config 应透传 should_stream');
    assert.ok(read.includes("preset_name: presetName || 'in_use'"), '预设名默认 in_use');

    // v0.38.2 回归：ensureAgent 的 agentOptions 读取 settings，必须在本函数作用域声明
    // （v0.38.1 把 const settings 移进 registerStAdapter 局部后，ensureAgent 曾 ReferenceError: settings is not defined，CDP 真机发送即崩）。
    const ensureMatch = chat.match(/async function ensureAgent\s*\([^)]*\)\s*\{([\s\S]*?)\n\s{4}\}/);
    assert.ok(ensureMatch, '应能定位 ensureAgent 函数体');
    const ensureBody = ensureMatch ? ensureMatch[1] : '';
    assert.ok(/const\s+settings\s*=\s*getSettings\(\)/.test(ensureBody), 'ensureAgent 必须在本作用域声明 settings');
    assert.ok(ensureBody.includes('settings.maxTokens'), 'ensureAgent 应使用 settings.maxTokens');
});

test('v0.11.0 发送队列/反馈/草稿：模块、chat.js 接线与移动竖屏样式契约', () => {
    for (const f of ['src/dsh/queue.js', 'src/dsh/feedback.js', 'src/ui/draft-store.js']) {
        assert.ok(fs.existsSync(path.join(repoRoot, f)), `应存在 ${f}`);
    }
    const queue = fs.readFileSync(path.join(repoRoot, 'src', 'dsh', 'queue.js'), 'utf8');
    assert.ok(queue.includes('createSendQueue'), 'queue.js 应导出 createSendQueue');
    const feedback = fs.readFileSync(path.join(repoRoot, 'src', 'dsh', 'feedback.js'), 'utf8');
    assert.ok(feedback.includes('createFeedbackStore'), 'feedback.js 应导出 createFeedbackStore');
    assert.ok(feedback.includes('FEEDBACK_CATEGORIES'), 'feedback.js 应声明分类枚举');
    const draft = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'draft-store.js'), 'utf8');
    assert.ok(draft.includes('createDraftStore'), 'draft-store.js 应导出 createDraftStore');

    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        'createSendQueue', 'createFeedbackStore', 'createDraftStore',
        'renderQueueDock', 'scheduleQueueDrain', 'drainQueue', 'handleQueueAction',
        'openFeedbackModal', 'submitFeedback', 'handleFeedbackClick', 'syncFeedbackButtons',
        'restoreDraftForSession', 'persistDraftNow', 'clearDraftForSession',
        'stdsh-queue-dock', 'stdsh-feedback-modal', 'stdsh-feedback-cat',
        'feedbackStore', 'sendQueue', 'draftStore',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少 v0.11.0 接线标记：${token}`);
    }
    // 生成中发送必须入队而非静默 return
    assert.ok(/if \(busy\) \{[\s\S]*?sendQueue\?\.enqueue/.test(chat), 'busy 时普通消息应进入发送队列');
    // 回归 v0.11.0 真机 bug：busy 入队分支必须在 sendLock 重入检查之前，
    // 否则 turn 期间 sendLock 恒 true 会把 busy 时的入队/命令全部挡掉。
    const sendFn = chat.slice(chat.indexOf('async function send()'));
    const busyIdx = sendFn.indexOf('if (busy)');
    const lockIdx = sendFn.indexOf('if (sendLock) return');
    assert.ok(busyIdx !== -1 && lockIdx !== -1 && busyIdx < lockIdx, 'send() 中 busy 队列分支必须先于 sendLock 检查');
    // turn 结束应触发队列续跑
    assert.ok(/scheduleQueueDrain\(\)/.test(chat), 'runUserTurn finally 应触发队列 drain');
    // 回归真机 bug：busy 时发送键不得 disabled/hidden（否则 .click() 不派发，移动端无法点按入队），
    // 应保持可点并切换 is-queue 排队态，与停止键并存。
    const setBusyFn = chat.slice(chat.indexOf('function setBusy('), chat.indexOf('async function abortCurrentAgent'));
    assert.ok(/sendBtn\.disabled = false/.test(setBusyFn), 'setBusy 中发送键应保持 enabled');
    assert.ok(/sendBtn\.hidden = false/.test(setBusyFn), 'setBusy 中发送键应保持可见');
    assert.ok(/classList\.toggle\('is-queue', value\)/.test(setBusyFn), 'setBusy 应切换 is-queue 排队态');

    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    for (const token of ['.stdsh-queue-dock', '.stdsh-queue-item', '.stdsh-feedback-sheet', '.stdsh-feedback-cat', '.stdsh-feedback-detail']) {
        assert.ok(css.includes(token), `style.css 缺少 ${token}`);
    }
    assert.ok(css.includes('.stdsh-composer-send.is-queue'), 'CSS 应定义发送键排队态样式');
    const portraitBlock = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    assert.ok(/\.stdsh-queue-btn\s*\{[^}]*width:\s*40px/.test(portraitBlock), '竖屏队列操作钮触控≥40px');
    assert.ok(/\.stdsh-feedback-cat\s*\{[^}]*min-height:\s*40px/.test(portraitBlock), '竖屏反馈分类触控≥40px');
    assert.ok(/\.stdsh-feedback-detail\s*\{[^}]*font-size:\s*16px/.test(portraitBlock), '竖屏反馈详情输入 16px 防缩放');
    assert.ok(/\.stdsh-feedback-sheet\s*\{[^}]*border-radius:\s*18px\s+18px\s+0\s+0/.test(portraitBlock), '竖屏反馈弹窗应贴底 sheet');
});

// v0.12.0 酒馆深度桥接防回归：状态胶囊 / popover / 事件桥接 / 宿主动作工具接线。
test('v0.12.0 酒馆状态胶囊与 popover 已接入 chat.js 与 style.css', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    for (const token of [
        "from './st-bridge.js'",
        "from '../tools/st-host.js'",
        'createStBridge(',
        'registerStHostTools(',
        'startStBridge()',
        'stopStBridge()',
        'renderStState',
        'toggleStPopover',
        'stStatus',
        'callStTool',
        'stdsh-st-pill',
        'stdsh-st-popover',
        'stdsh-st-bar',
    ]) {
        assert.ok(chat.includes(token), `chat.js 缺少 v0.12.0 桥接标记：${token}`);
    }
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    for (const token of ['.stdsh-st-pill', '.stdsh-st-dot', '.stdsh-st-popover', '.stdsh-st-pop-body', '.stdsh-st-macro', '.stdsh-st-pop-actions']) {
        assert.ok(css.includes(token), `style.css 缺少酒馆状态条样式：${token}`);
    }
    // 移动端 popover 必须是 absolute 下拉（规避 ST html transform / backdrop-filter 的 fixed 包含块塌缩），
    // 且操作按钮触控 ≥42px。直接在整份 CSS 上断言（避免多个同名媒体查询 split 取段错位）。
    assert.ok(/@media\s*\(max-width:\s*600px\)[\s\S]*?\.stdsh-st-popover\s*\{[^}]*position:\s*absolute/.test(css), '移动端酒馆 popover 应为 absolute 下拉');
    assert.ok(!/@media\s*\(max-width:\s*600px\)[\s\S]*?\.stdsh-st-popover\s*\{[^}]*position:\s*fixed/.test(css), '移动端酒馆 popover 不得使用 fixed（包含块塌缩风险）');
    assert.ok(/\.stdsh-st-pop-actions\s+\.stdsh-btn[^{]*\{[^}]*min-height:\s*42px/.test(css), '移动端 popover 操作钮触控≥42px');
});

test('v0.12.2 桌面酒馆 popover 高度必须用视口单位（防相对矮胶囊栏百分比坍缩）', () => {
    // 真机 CDP 抓到：桌面基础规则曾用 max-height:72%，但其 absolute 包含块是仅约 40px 高的
    // 胶囊栏 .stdsh-st-bar（flex:0 0 auto），72% 坍缩成约 29px，popover 只剩标题条、主体被裁。
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    const baseMatch = css.match(/\.stdsh-st-popover\s*\{([^}]*)\}/);
    assert.ok(baseMatch, '应有桌面基础 .stdsh-st-popover 规则');
    const baseBody = baseMatch[1];
    assert.ok(/max-height:[^;]*vh/.test(baseBody), '桌面 popover max-height 必须使用 vh/dvh 视口单位');
    assert.ok(!/max-height:\s*[\d.]+%/.test(baseBody), '桌面 popover 不得用百分比 max-height（包含块为矮胶囊栏会坍缩）');
    // 移动端块同样使用视口单位（58vh），避免同类问题
    const mobileBlock = lastMediaBlock('(max-width: 600px)');
    const mPop = mobileBlock.match(/\.stdsh-st-popover\s*\{([^}]*)\}/);
    assert.ok(mPop && /max-height:[^;]*vh/.test(mPop[1]), '移动端 popover max-height 也应使用 vh/dvh');
});

test('v0.12.0 事件桥接使用 removeListener 解绑（ST EventEmitter 无 .off）', () => {
    const bridge = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'st-bridge.js'), 'utf8');
    assert.ok(bridge.includes('removeListener'), '桥接 stop 必须用 removeListener');
    assert.ok(!/eventSource\.off\(/.test(bridge), '不得调用不存在的 eventSource.off');
    for (const ev of ['GENERATION_STARTED', 'GENERATION_ENDED', 'CHAT_CHANGED', 'MESSAGE_RECEIVED', 'STREAM_TOKEN']) {
        assert.ok(bridge.includes(ev), `桥接应订阅 ${ev}`);
    }
});

test('v0.12.0 ST 动作工具集：4 只读 low + 2 高危 high', () => {
    const host = fs.readFileSync(path.join(repoRoot, 'src', 'tools', 'st-host.js'), 'utf8');
    for (const name of ['st_get_context', 'st_macro', 'st_world_info', 'st_chat_export', 'st_slash', 'st_send_message']) {
        assert.ok(host.includes(`name: '${name}'`), `缺少工具 ${name}`);
    }
    // 高危写/命令工具必须 risk: 'high' 以走审批卡
    const slashBlock = host.slice(host.indexOf("name: 'st_slash'"), host.indexOf("name: 'st_send_message'"));
    assert.ok(/risk:\s*'high'/.test(slashBlock), 'st_slash 必须 high 风险');
    const sendBlock = host.slice(host.indexOf("name: 'st_send_message'"));
    assert.ok(/risk:\s*'high'/.test(sendBlock), 'st_send_message 必须 high 风险');
    // 宿主缺失不得抛异常
    assert.ok(host.includes('ST_HOST_UNAVAILABLE'), '宿主缺失应返回结构化错误');
});

test('v0.12.0 /st 命令组与设置开关已接线', () => {
    const commands = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'commands.js'), 'utf8');
    assert.ok(commands.includes("name: 'st'"), 'commands.js 应注册 /st 命令组');
    for (const sub of ['status', 'context', 'export', 'macro', 'tools', 'slash', 'send']) {
        assert.ok(commands.includes(`'${sub}'`), `/st 应支持子命令 ${sub}`);
    }
    const ui = fs.readFileSync(path.join(repoRoot, 'src', 'ui.js'), 'utf8');
    for (const key of ['stInjectContext', 'stInjectCharacter', 'stInjectWorldInfo', 'stSubstituteMacros', 'stHostTools', 'stBridge', 'stContextRecent']) {
        assert.ok(ui.includes(`data-key="${key}"`), `设置卡片缺少开关 ${key}`);
    }
});

test('v0.13.0 入口迁移到酒馆魔法棒：wand-entry 模块 + ui.js 接线 + 彻底移除 FAB', () => {
    const wandPath = path.join(repoRoot, 'src', 'ui', 'wand-entry.js');
    assert.ok(fs.existsSync(wandPath), '应存在 src/ui/wand-entry.js');
    const wand = fs.readFileSync(wandPath, 'utf8');
    for (const token of [
        'extensionsMenu',
        'stdsh-wand-button',
        'stdsh_wand_container',
        'insertBefore',
        'mountWandEntry',
        'setWandEntryVisible',
        'stdsh-wand-corner',
        'fa-wand-magic-sparkles',
    ]) {
        assert.ok(wand.includes(token), `wand-entry.js 缺少 ${token}`);
    }
    const ui = fs.readFileSync(path.join(repoRoot, 'src', 'ui.js'), 'utf8');
    assert.ok(ui.includes("from './ui/wand-entry.js'"), 'ui.js 应导入 wand-entry');
    assert.ok(ui.includes('mountWandEntry(() => togglePanel(true)'), 'initUI 应挂载魔法棒入口');
    assert.ok(!/stdsh-fab/.test(ui), 'ui.js 不应再出现 stdsh-fab');
    assert.ok(!/buildFab|toggleFab/.test(ui), 'ui.js 不应再构建/切换 FAB');
    const settings = fs.readFileSync(path.join(repoRoot, 'src', 'settings.js'), 'utf8');
    assert.ok(!/showFab/.test(settings), 'settings.js 不应再保留 showFab 默认项');
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(!/\.stdsh-fab\s*\{/.test(css), 'style.css 不应再定义 .stdsh-fab 基础样式');
    for (const token of [
        '.stdsh-wand-btn',
        '.stdsh-wand-corner.tl',
        '.stdsh-wand-corner.tr',
        '.stdsh-wand-corner.bl',
        '.stdsh-wand-corner.br',
    ]) {
        assert.ok(css.includes(token), `style.css 缺少魔法棒样式 ${token}`);
    }
    // 魔法棒按钮必须复用 ST 原生菜单条目类，保证在官方弹层里布局一致
    assert.ok(wand.includes("list-group-item"), '魔法棒按钮应复用 list-group-item 原生类');
});

test('v0.29.2 会话抽屉/遮罩层级必须高于酒馆状态条、低于模态（防胶囊穿透搜索行）', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    const zOf = (selector) => {
        const m = css.match(new RegExp('\\.' + selector + '\\s*\\{([^}]*)\\}'));
        if (!m) return null;
        // 先剥离块内注释（注释里可能举例 z-index 数值，不能当作真实声明）。
        const body = m[1].replace(/\/\*[\s\S]*?\*\//g, '');
        const z = body.match(/z-index:\s*(\d+)/);
        return z ? Number(z[1]) : null;
    };
    const bar = zOf('stdsh-st-bar');              // 35
    const mask = zOf('stdsh-session-drawer-mask'); // 38
    const drawer = zOf('stdsh-session-drawer');    // 39
    const modal = zOf('stdsh-modal-mask');         // 40
    assert.ok(bar !== null && mask !== null && drawer !== null && modal !== null, '四个层级选择器都应存在');
    assert.ok(mask > bar, '抽屉遮罩 z-index 必须高于酒馆状态条，否则状态胶囊穿透遮罩浮在搜索行上');
    assert.ok(drawer > mask, '抽屉本体 z-index 必须高于遮罩');
    assert.ok(modal > drawer, '重命名/模型模态必须高于抽屉（抽屉内弹窗）');
    // 移动竖屏媒体块内 mask 不得回退到状态条之下（v0.29.0 曾在移动块显式写回 30）
    const portrait = lastMediaBlock('(max-width: 600px) and (orientation: portrait)');
    const mMask = portrait.match(/\.stdsh-session-drawer-mask\s*\{([^}]*)\}/);
    assert.ok(mMask && /z-index:\s*\d+/.test(mMask[1]), '竖屏块应显式声明抽屉遮罩层级');
    const mMaskBody = mMask[1].replace(/\/\*[\s\S]*?\*\//g, '');
    const mMaskZ = Number(mMaskBody.match(/z-index:\s*(\d+)/)[1]);
    assert.ok(mMaskZ > bar, '竖屏抽屉遮罩不得回退到状态条 z-index 之下');
});

test('v0.56.0 body 级全屏模态桌面 fixed 顶层、移动端 absolute 回退并严格盖过面板', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
    // 1) 顶层修饰类：桌面 fixed + 接近 int32 上限的 z，且严格高于面板
    const topMatch = css.match(/\.stdsh-modal-mask\.stdsh-modal-mask--top\s*\{([^}]*)\}/);
    assert.ok(topMatch, '应定义 .stdsh-modal-mask--top 顶层修饰类');
    const topBody = stripComments(topMatch[1]);
    assert.ok(/position:\s*fixed/.test(topBody), '桌面端 body 级模态默认 fixed 相对视口');
    const topZ = Number(topBody.match(/z-index:\s*(\d+)/)[1]);
    assert.ok(topZ >= 2000000000, '顶层模态 z-index 应接近 int32 上限以压过第三方浮动球');
    // ST ≤1000px 时 <html> 挂 transform/perspective、body position:fixed，fixed 包含块塌缩为高度 0 的 <html>
    // （真机 CDP 诊断：goal/web overlay computed fixed 但 rect.height=0、hit-test 穿透到模型弹窗）；
    // 必须在 ≤1000px 媒体查询把 --top 回退为 absolute，相对盒尺寸=视口的 body 定位。
    const mobileFallback = css.match(/@media\s*\(max-width:\s*1000px\)\s*\{[\s\S]*?\.stdsh-modal-mask\.stdsh-modal-mask--top\s*\{[^}]*position:\s*absolute/);
    assert.ok(mobileFallback, '≤1000px 移动端必须把 --top 模态回退为 absolute，规避 ST html transform 导致的 fixed 高度塌缩');
    const panelMatch = css.match(/\.stdsh-panel\s*\{([^}]*)\}/);
    assert.ok(panelMatch, '应存在 .stdsh-panel 规则');
    const panelZ = Number(stripComments(panelMatch[1]).match(/z-index:\s*(\d+)/)[1]);
    assert.ok(topZ > panelZ, `顶层模态 z-index(${topZ}) 必须严格高于面板(${panelZ})，否则 body 模态被面板整体盖住、真机不可见`);
    // 2) 五个 append 到 document.body 的模态都必须挂 --top 类
    const uiDir = path.join(repoRoot, 'src', 'ui');
    for (const file of ['goal-card.js', 'timeline.js', 'web-tools.js', 'mcp-servers.js', 'tool-plugins.js']) {
        const src = fs.readFileSync(path.join(uiDir, file), 'utf8');
        assert.ok(
            /overlay\.className\s*=\s*'[^']*stdsh-modal-mask--top'/.test(src),
            `${file} 的 body 级 overlay 必须加 stdsh-modal-mask--top 类`
        );
    }
    // 3) 面板内模态（模型/重命名）保持局部 absolute z40，不得误用 --top
    const chat = fs.readFileSync(path.join(uiDir, 'chat.js'), 'utf8');
    assert.ok(!/stdsh-modal-mask--top/.test(chat), 'chat.js 面板内模型/重命名模态保持局部层级，不应加 --top');
    // 4) 设计令牌必须挂 :root：五个 body 级模态是 .stdsh-panel 的兄弟节点（都 append 到 body），
    //    无法继承 .stdsh-panel 作用域变量；曾导致 .stdsh-modal 的 var(--stdsh-bg-2) 失效、
    //    卡片背景回退透明，底层设置列表穿透叠印（真机截图目检）。
    const rootMatch = css.match(/:root\s*\{([^}]*)\}/);
    assert.ok(rootMatch, '应在 :root 定义全局设计令牌，供 append 到 body 的模态继承');
    assert.ok(/--stdsh-bg-2\s*:\s*#161b29/i.test(rootMatch[1]), ':root 必须定义 --stdsh-bg-2 不透明卡片底色');
    // 锚定行首的基础 .stdsh-modal {，避免误匹配 “.stdsh-modal-mask--top > .stdsh-modal {” 子选择器块
    const modalCard = css.match(/(?:^|\n)\s*\.stdsh-modal\s*\{([^}]*)\}/);
    assert.ok(modalCard, '应存在 .stdsh-modal 卡片规则');
    assert.ok(/background:\s*var\(--stdsh-bg-2\)/.test(modalCard[1]), '.stdsh-modal 卡片背景必须使用 :root 全局可用的 --stdsh-bg-2，不得透明');
});

// ===================== v0.57.0 移动端专项 =====================

test('v0.57.0 横屏 P0 根因：桌面浮窗块收紧 min-height:501px，避免手机横屏误命中覆盖抽屉块', () => {
    assert.ok(
        /@media\s*\(min-width:\s*601px\)\s*and\s*\(min-height:\s*501px\)/.test(css),
        '1399 桌面块必须加 min-height:501px 条件，手机横屏（高≤500）走横屏抽屉块'
    );
});

test('v0.57.0 Hero 首屏功能入口网格：chat.js 接线 6 个入口，style.css 有网格样式', () => {
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    assert.ok(chat.includes('stdsh-hero-tools'), 'Hero 应渲染功能网格容器');
    for (const kind of ['plugins', 'mcp', 'web', 'timeline', 'goal', 'sessions']) {
        assert.ok(chat.includes(`data-hero-tool="${kind}"`), `Hero 缺少入口 ${kind}`);
    }
    assert.ok(chat.includes('openToolPluginManager'), '应接线工具插件管理器');
    assert.ok(chat.includes('openMcpServerManager'), '应接线 MCP 管理器');
    assert.ok(chat.includes('openWebToolsManager'), '应接线联网管理器');
    assert.ok(chat.includes('openTimelineModal'), '应接线轨迹时间线');
    assert.ok(chat.includes('openGoalModal'), '应接线长期目标');
    assert.ok(chat.includes('openSessionDrawer'), '应接线会话抽屉');
    assert.ok(css.includes('.stdsh-hero-tools'), 'style.css 应有 Hero 功能网格样式');
    assert.ok(/\.stdsh-hero-tool\s*\{[^}]*min-height:\s*66px/.test(css), 'Hero 功能按钮触控高度 ≥66px');
});

test('v0.57.0 模型弹窗触摸端 sticky 底栏 + 两列网格，长表单无需滚到底', () => {
    const coarse = lastMediaBlock('(pointer: coarse)');
    assert.ok(/\.stdsh-model-actions\s*\{[^}]*position:\s*sticky/.test(coarse), 'coarse 块模型操作区应 sticky 贴底');
    assert.ok(/grid-template-columns:\s*1fr\s+1fr/.test(coarse), '模型操作区应为两列网格');
    assert.ok(coarse.includes('#stdsh-model-done'), '完成按钮应跨整列');
    assert.ok(/\.stdsh-model-actions\s+\.stdsh-btn\s*\{[^}]*min-height:\s*44px/.test(coarse), '模型操作按钮触控 ≥44px');
});

test('v0.57.0 iOS 输入字号补齐 16px，图标按钮触控 ≥40px', () => {
    const mobile = lastMediaBlock('(max-width: 640px)');
    for (const sel of [
        '.stdsh-st-macro-input',
        '.stdsh-session-select',
        '.stdsh-token-meter-window-edit input',
        '.stdsh-compact-check select',
    ]) {
        assert.ok(mobile.includes(sel), `移动端 640 块应覆盖 ${sel}`);
    }
    assert.ok(/font-size:\s*16px/.test(mobile), '移动端输入框字号应 ≥16px 防 iOS 缩放');

    const coarse = lastMediaBlock('(pointer: coarse)');
    for (const sel of [
        '.stdsh-header-actions .stdsh-icon-btn',
        '.stdsh-session-bar .stdsh-icon-btn',
        '.stdsh-drawer-head .stdsh-icon-btn',
        '.stdsh-st-pop-head .stdsh-icon-btn',
    ]) {
        assert.ok(coarse.includes(sel), `coarse 块应覆盖 ${sel} 高特异性旧规则`);
    }
    assert.ok(/width:\s*40px;\s*height:\s*40px/.test(coarse), '图标按钮触控目标应 ≥40px');
});

test('v0.57.0 模态 dvh、平板宽度放宽、归档 checkbox 主题统一', () => {
    assert.ok(css.includes('100dvh - 40px'), 'body 级模态应使用 dvh 动态视口高度');
    const tablet = lastMediaBlock('(min-width: 601px) and (max-width: 1000px) and (min-height: 501px)');
    assert.ok(tablet.includes('min(600px, 94vw)'), '平板（601–1000px）面板应放宽到 600px');
    assert.ok(css.includes('#stdsh-session-show-archived'), '会话抽屉归档 checkbox 应纳入统一 accent 样式');
    assert.ok(css.includes('.stdsh-drawer-archived-toggle'), '归档开关 label 应有触控/排版样式');
});

test('v0.60.1 真机目检修复：body 模态层级 / 警示条 / 横屏 composer / checkbox / hidden / Escape', () => {
    // 1) --top body 模态必须显式恢复最高 z-index，防止末尾通用层压低被满宽 panel 遮盖
    assert.ok(
        /\.stdsh-modal-mask\.stdsh-modal-mask--top\s*\{[^}]*z-index:\s*2147483647/.test(css),
        'v0.60.1 应显式保证 --top 模态 z-index=2147483647 盖过 panel(2147483646)',
    );

    // 2) v0.60.1 修复层内权限警示条改回 block（修复混合文本/strong 被 flex 横排重叠）
    const fixLayer = css.slice(css.indexOf('v0.60.1 真机 CDP 目检修复层'));
    assert.ok(fixLayer.length > 0, '应存在 v0.60.1 修复层注释标记');
    assert.ok(/\.stdsh-perm-warn\s*\{[^}]*display:\s*block/.test(fixLayer), '权限警示条应在修复层 display:block');

    // 3) 修复层末尾横屏小高度块必须重新紧凑 composer（覆盖通用层对旧横屏值的后写覆盖）
    assert.ok(
        /@media\s*\(max-height:\s*500px\)\s*and\s*\(orientation:\s*landscape\)[\s\S]*?\.stdsh-composer-card\s*\{[^}]*padding:\s*6px\s+9px/.test(fixLayer),
        '横屏修复块应紧凑 .stdsh-composer-card padding',
    );
    assert.ok(
        /@media\s*\(max-height:\s*500px\)\s*and\s*\(orientation:\s*landscape\)[\s\S]*?\.stdsh-composer\s*\{[^}]*padding:\s*5px\s+10px/.test(fixLayer),
        '横屏修复块应紧凑 .stdsh-composer 外层 padding',
    );

    // 4) checkbox 深色定制：appearance:none + 选中 SVG 对勾（面板内与 body 模态）
    assert.ok(/input\[type="checkbox"\][^}]*appearance:\s*none/.test(css), 'checkbox 应 appearance:none 深色定制');
    assert.ok(
        /input\[type="checkbox"\]:checked[^}]*background-image:\s*url\("data:image\/svg\+xml/.test(css),
        '选中 checkbox 应有 SVG 对勾背景图',
    );

    // 5) [hidden] 通用保护：作者 display 不得覆盖 UA display:none（修 aigen 空结果绿条）
    assert.ok(
        /\.stdsh-panel\s+\[hidden\][^}]*display:\s*none\s*!important/.test(css),
        '应保护 panel 内 [hidden] 不被 display 覆盖',
    );
    assert.ok(
        /\.stdsh-modal-mask\s+\[hidden\][^}]*display:\s*none\s*!important/.test(css),
        '应保护 body 模态内 [hidden] 不被 display 覆盖',
    );

    // 6) timeline / web-tools 两个 body 模态补 Escape 关闭（与 mcp/goal/tool-plugins 一致）
    const timeline = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'timeline.js'), 'utf8');
    const web = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'web-tools.js'), 'utf8');
    for (const [name, src, closeFn] of [
        ['timeline', timeline, 'closeTimeline'],
        ['web-tools', web, 'closeWeb'],
    ]) {
        assert.ok(src.includes("e.key === 'Escape'"), `${name} 应在 Escape 时关闭`);
        assert.ok(src.includes(`addEventListener('keydown', on${closeFn.slice(5)}Key)`), `${name} 应注册 keydown 监听`);
        assert.ok(src.includes(`removeEventListener('keydown', on${closeFn.slice(5)}Key)`), `${name} close 应移除 keydown 监听`);
        assert.ok(src.includes(closeFn), `${name} 应有统一 close 函数`);
    }
});

test('v0.60.2 全量巡检修复：timeline 关闭清回放 / 会话抽屉 Escape / 桌面 overlay 隐藏', () => {
    // 1) timeline 关闭模态时必须先停止回放定时器，避免 interval 空转并持有已脱离 DOM 的元素
    const timeline = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'timeline.js'), 'utf8');
    const closeTimelineHead = timeline.slice(timeline.indexOf('const closeTimeline'), timeline.indexOf('const closeTimeline') + 420);
    assert.ok(/stopReplay\(\)/.test(closeTimelineHead), 'closeTimeline 应先调用 stopReplay() 清理回放定时器');

    // 2) 会话抽屉（panel 内 aside，非 body 级模态）Escape 应经 root keydown 调用 closeSessionDrawer
    const chat = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'chat.js'), 'utf8');
    assert.ok(
        /sessionDrawerEl\s*&&\s*!sessionDrawerEl\.hidden[\s\S]{0,220}closeSessionDrawer\(\)/.test(chat),
        'root keydown 应在会话抽屉打开时调用 closeSessionDrawer',
    );

    // 3) 桌面精细指针隐藏 overlay（桌面 panel 为非模态浮窗）；触屏平板(pointer:coarse)不受影响
    assert.ok(
        /@media\s*\(min-width:\s*601px\)\s*and\s*\(pointer:\s*fine\)[\s\S]*?\.stdsh-overlay\.open\s*\{[^}]*display:\s*none/.test(css),
        '桌面精细指针应隐藏 .stdsh-overlay.open',
    );
});

test('v0.60.3 移动端专项：会话名恢复 / 平板 sheet / 横屏压缩 / 触控目标 / 模态常驻操作 / 弹层实色', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    const layer = css.slice(css.indexOf('v0.60.3 移动端专项修复层'));
    assert.ok(layer.length > 200, '应包含 v0.60.3 移动端修复层');

    // 1) 手机竖屏恢复当前会话标题（旧 display:none 会让按钮占位空白、热区过小）
    assert.ok(
        /\.stdsh-session-current\s+\.stdsh-session-title\s*\{[^}]*display:\s*block/.test(layer),
        '手机竖屏应恢复当前会话标题显示',
    );
    assert.ok(/#stdsh-session-current\s*\{[^}]*min-height:\s*40px/.test(layer), '当前会话按钮应达到 40px 触控高度');

    // 2) 平板竖屏（601–1100px）贴底 sheet，不再右侧悬浮
    assert.ok(
        /@media\s*\(min-width:\s*601px\)\s*and\s*\(max-width:\s*1100px\)\s*and\s*\(orientation:\s*portrait\)[\s\S]*?\.stdsh-panel\s*\{[\s\S]*?bottom:\s*0[\s\S]*?width:\s*100%/.test(layer),
        '平板竖屏 panel 应改为贴底满宽 sheet',
    );
    assert.ok(/height:\s*94dvh/.test(layer), '平板 sheet 高度应自适应 94dvh（不设过小 px 上限）');
    assert.ok(/label\.stdsh-drawer-archived-toggle/.test(layer), '归档开关应使用 class 选择器（label 本身无 id）');

    // 3) 手机横屏矮屏隐藏 token meter 并压缩头部，消息流保留 flex 高度
    assert.ok(
        /@media\s*\(max-height:\s*500px\)\s*and\s*\(orientation:\s*landscape\)[\s\S]*?\.stdsh-token-meter\s*\{\s*display:\s*none/.test(layer),
        '横屏矮屏应隐藏 token meter',
    );
    assert.ok(
        /@media\s*\(max-height:\s*500px\)\s*and\s*\(orientation:\s*landscape\)[\s\S]*?\.stdsh-chat-scroll\s*\{[^}]*flex:\s*1\s+1\s+auto/.test(layer),
        '横屏消息流应保持 flex 填充',
    );

    // 4) 触控目标：#stdsh-close 等 ID 在 coarse/窄屏媒体块达到 40px
    assert.ok(
        /@media\s*\(pointer:\s*coarse\),\s*\(max-width:\s*600px\)[\s\S]*?#stdsh-close[\s\S]*?width:\s*40px;\s*height:\s*40px/.test(layer),
        '触屏/窄屏主关闭钮应达到 40px',
    );
    assert.ok(/#stdsh-st-pill[\s\S]*?min-height:\s*40px/.test(layer), '状态胶囊应达到 40px');

    // 5) body 级长模态底部操作栏 sticky 常驻
    assert.ok(
        /\.stdsh-modal-mask--top\s+\.stdsh-modal-actions\s*\{[^}]*position:\s*sticky/.test(layer),
        '长模态操作栏应 sticky 常驻',
    );

    // 6) 窄屏 /@ 弹层实色背景，避免与背后 hero 文字叠印
    assert.ok(
        /@media\s*\(max-width:\s*600px\)[\s\S]*?\.stdsh-cmd-popup,\s*\.stdsh-mention-popup\s*\{[^}]*background:\s*#121726/.test(layer),
        '窄屏命令/@ 弹层应使用实色背景',
    );
});
