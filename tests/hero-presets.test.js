// tests/hero-presets.test.js
// v0.30.0 Hero 空状态快捷指令配置契约：酒馆实战导向、结构完整、无离线 demo 残留。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    HERO_PRESETS,
    getHeroPreset,
    isValidHeroPreset,
    renderHeroChipsHtml,
} from '../src/ui/hero-presets.js';

test('Hero 预设：4-8 个，结构完整且 id 唯一', () => {
    assert.ok(Array.isArray(HERO_PRESETS), 'HERO_PRESETS 应为数组');
    assert.ok(HERO_PRESETS.length >= 4 && HERO_PRESETS.length <= 8, `数量应在 4-8，实际 ${HERO_PRESETS.length}`);
    const ids = new Set();
    for (const p of HERO_PRESETS) {
        assert.ok(isValidHeroPreset(p), `预设结构不完整：${JSON.stringify(p)}`);
        assert.ok(!ids.has(p.id), `id 重复：${p.id}`);
        ids.add(p.id);
        assert.ok(p.label.length <= 12, `标签过长不利移动端胶囊：${p.label}（${p.label.length} 字）`);
        assert.ok(p.icon && p.icon.length > 0, `${p.id} 缺少图标`);
    }
});

test('每个 Hero 预设都引用真实 st_* 工具（真正在酒馆内实用）', () => {
    for (const p of HERO_PRESETS) {
        assert.match(p.prompt, /st_[a-z_]+/, `${p.id} 的指令未引用任何 st_* 工具`);
    }
});

test('Hero 预设不含离线 demo 示例残留措辞', () => {
    const banned = ['打个招呼', '计算 6', '6×7', 'calculator', '列任务清单', '离线 Demo', 'demo 适配器', 'data-preset'];
    for (const p of HERO_PRESETS) {
        const blob = `${p.label} ${p.prompt}`;
        for (const word of banned) {
            assert.ok(!blob.includes(word), `${p.id} 仍含 demo 残留措辞：${word}`);
        }
    }
});

test('getHeroPreset 命中与未命中', () => {
    assert.equal(getHeroPreset('character-create')?.label, '新建角色卡');
    assert.equal(getHeroPreset('world-book-create')?.label, '新建世界书');
    assert.equal(getHeroPreset('not-exist'), null);
});

test('renderHeroChipsHtml 输出与预设一一对应的可点击 chip，且转义属性', () => {
    const html = renderHeroChipsHtml();
    assert.ok(html.includes('stdsh-hero-chip'), '应包含 chip 类名');
    assert.ok(html.includes('data-hero-id="character-create"'), '应带稳定 data-hero-id');
    assert.ok(html.includes('新建角色卡'), '应渲染中文标签');
    assert.equal((html.match(/class="stdsh-hero-chip"/g) || []).length, HERO_PRESETS.length, 'chip 数量应与预设一致');
    // 每个 chip 都带 title 完整指令（桌面 hover 可读）
    for (const p of HERO_PRESETS) {
        assert.ok(html.includes(`data-hero-id="${p.id}"`), `缺少 ${p.id}`);
        assert.ok(html.includes(`title="`), '应带 title 提示');
    }
});

test('isValidHeroPreset 拒绝空对象/缺字段/过短 prompt', () => {
    assert.equal(isValidHeroPreset(null), false);
    assert.equal(isValidHeroPreset({ id: 'x', icon: '🎭', label: 'x', prompt: '短' }), false);
    assert.equal(isValidHeroPreset({ id: '', icon: '🎭', label: 'x', prompt: '足够长的指令文本' }), false);
    assert.equal(isValidHeroPreset({ id: 'x', icon: '', label: 'x', prompt: '足够长的指令文本' }), false);
    assert.equal(isValidHeroPreset({ id: 'x', icon: '🎭', label: 'x', prompt: '这是一段足够长的合法指令文本' }), true);
});
