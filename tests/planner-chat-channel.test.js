// tests/planner-chat-channel.test.js
// v0.40.0 对话通道三态选择：resolveChatChannel 纯函数 + readCurrentPresetName 官方预设管理器。
// 背景：用户要求「可以不用酒馆助手，直接在插件里加是否读取预设」。
//  - native-preset：ST 原生 generateRaw 继承当前 oai_settings（无需 JS-Slash-Runner）；
//  - tavern-helper：显式开启增强且助手可用时走酒馆助手 generate；
//  - raw：usePreset=false 的纯净通道。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveChatChannel, readCurrentPresetName } from '../src/dsh/st-ai-generate-read.js';

test('resolveChatChannel：默认（usePreset=false）= raw', () => {
    assert.equal(resolveChatChannel({}), 'raw');
    assert.equal(resolveChatChannel({ usePreset: false, useTavernHelper: true, hasHelper: true }), 'raw');
});

test('resolveChatChannel：usePreset=true 但未开增强 = native-preset（无需酒馆助手）', () => {
    assert.equal(resolveChatChannel({ usePreset: true }), 'native-preset');
    assert.equal(resolveChatChannel({ usePreset: true, useTavernHelper: false, hasHelper: true }), 'native-preset');
    // 开了增强但助手不可用，也回退原生
    assert.equal(resolveChatChannel({ usePreset: true, useTavernHelper: true, hasHelper: false }), 'native-preset');
});

test('resolveChatChannel：usePreset=true + 增强开 + 助手可用 = tavern-helper', () => {
    assert.equal(resolveChatChannel({ usePreset: true, useTavernHelper: true, hasHelper: true }), 'tavern-helper');
});

test('resolveChatChannel：usePreset=false 时即使增强/助手齐备也不进酒馆助手', () => {
    assert.equal(resolveChatChannel({ usePreset: false, useTavernHelper: true, hasHelper: true }), 'raw');
});

test('readCurrentPresetName：优先 getPresetManager().getSelectedPresetName()', () => {
    const host = {
        getPresetManager: () => ({ getSelectedPresetName: () => '我的预设' }),
        preset_name: '旧字段',
    };
    assert.equal(readCurrentPresetName(host, null), '我的预设');
});

test('readCurrentPresetName：无 getPresetManager 时回退 oai_settings.preset_settings_openai', () => {
    const host = { oai_settings: { preset_settings_openai: 'OAI预设' } };
    assert.equal(readCurrentPresetName(host, null), 'OAI预设');
});

test('readCurrentPresetName：全部缺失或抛错时返回空串且不抛出', () => {
    assert.equal(readCurrentPresetName(null, null), '');
    assert.equal(readCurrentPresetName({}, null), '');
    assert.equal(
        readCurrentPresetName({ getPresetManager: () => { throw new Error('boom'); } }, null),
        '',
    );
});
