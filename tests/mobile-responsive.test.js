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
