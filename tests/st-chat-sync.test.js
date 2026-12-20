// tests/st-chat-sync.test.js — 楼层自动同步决策纯函数（开关 / 宿主 / 防重复 / 剥离思考区）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planStChatSync, didManualSend, resolveSyncText } from '../src/dsh/st-chat-sync.js';

const settingsOn = { stAutoSyncToChat: true, stAutoSyncSkipManual: true, stAutoSyncStripIntent: true };

test('默认关闭（未设置 stAutoSyncToChat）→ disabled', () => {
    const plan = planStChatSync({ settings: {}, result: { final: 'x' }, hasHost: true, hasChat: true });
    assert.equal(plan.should, false);
    assert.equal(plan.reason, 'disabled');
});

test('开启但无宿主 / 无打开聊天 → no-host / no-chat', () => {
    assert.equal(planStChatSync({ settings: settingsOn, result: { final: 'x' }, hasHost: false, hasChat: false }).reason, 'no-host');
    assert.equal(planStChatSync({ settings: settingsOn, result: { final: 'x' }, hasHost: true, hasChat: false }).reason, 'no-chat');
});

test('本轮已成功调用 st_send_message → manual-sent 防重复', () => {
    const result = { final: '最终', steps: [{ results: [{ name: 'st_send_message', ok: true }] }] };
    const plan = planStChatSync({ settings: settingsOn, result, hasHost: true, hasChat: true });
    assert.equal(plan.should, false);
    assert.equal(plan.reason, 'manual-sent');
});

test('st_send_message 失败不算已手动写入，仍可自动同步', () => {
    const result = { final: '最终', steps: [{ results: [{ name: 'st_send_message', ok: false }] }] };
    const plan = planStChatSync({ settings: settingsOn, result, hasHost: true, hasChat: true });
    assert.equal(plan.should, true);
    assert.equal(plan.reason, 'ok');
});

test('stAutoSyncSkipManual=false 时即使手动发送过也同步', () => {
    const result = { final: '最终', steps: [{ results: [{ name: 'st_send_message', ok: true }] }] };
    const settings = { ...settingsOn, stAutoSyncSkipManual: false };
    const plan = planStChatSync({ settings, result, hasHost: true, hasChat: true });
    assert.equal(plan.should, true);
});

test('剥离意图思考区：只保留最终正文；关闭剥离时保留原文', () => {
    const raw = '【意图分析】\n分析需求。\n\n【执行计划】\n1. 一\n2. 二\n\n最终答案正文。';
    assert.equal(resolveSyncText(raw, { stripIntent: true }), '最终答案正文。');
    const kept = resolveSyncText(raw, { stripIntent: false });
    assert.match(kept, /意图分析/);
    assert.match(kept, /最终答案正文/);
});

test('普通回复（无意图块）正常同步', () => {
    const plan = planStChatSync({ settings: settingsOn, result: { final: '普通回复' }, hasHost: true, hasChat: true });
    assert.equal(plan.should, true);
    assert.equal(plan.reason, 'ok');
    assert.equal(plan.text, '普通回复');
});

test('最终文本为空白 → empty', () => {
    const plan = planStChatSync({ settings: settingsOn, result: { final: '   ' }, hasHost: true, hasChat: true });
    assert.equal(plan.should, false);
    assert.equal(plan.reason, 'empty');
});

test('didManualSend 对 null/空结果安全返回 false', () => {
    assert.equal(didManualSend(null), false);
    assert.equal(didManualSend({}), false);
    assert.equal(didManualSend({ steps: [] }), false);
});
