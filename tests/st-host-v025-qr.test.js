// tests/st-host-v025-qr.test.js
// v0.25.0 快速回复 QR：纯函数归一/合并/投影 + st_qr_set_read/create/update/delete 执行器（mock 注入源与 fetch）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/dsh/tools.js';
import { registerStHostTools } from '../src/tools/st-host.js';
import {
    normalizeQrSetName, normalizeQrColor, normalizeQrEntry, buildQrSet,
    mergeQrEntries, projectQrSetList, projectQrSetFull, projectQrSetSummary, locateQrSet,
} from '../src/dsh/st-qr-read.js';

function makeQrHost({ sets = [], useFetch = false } = {}) {
    const store = new Map(sets.map((s) => [s.name, JSON.parse(JSON.stringify(s))]));
    const calls = { save: [], delete: [], settingsGet: 0 };
    const host = {
        getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }),
        _store: store,
        _calls: calls,
    };
    if (!useFetch) {
        host.qrSets = async () => Array.from(store.values());
        host.qrSave = async (set) => { calls.save.push(set); store.set(set.name, JSON.parse(JSON.stringify(set))); return { ok: true }; };
        host.qrDelete = async (name) => { calls.delete.push(name); store.delete(name); return { ok: true }; };
    }
    host.fetch = async (url, init) => {
        if (url === '/api/settings/get') {
            calls.settingsGet += 1;
            return { ok: true, status: 200, json: async () => ({ quickReplyPresets: Array.from(store.values()) }), text: async () => '' };
        }
        if (url === '/api/quick-replies/save') {
            const body = JSON.parse(init.body);
            calls.save.push(body);
            store.set(body.name, JSON.parse(JSON.stringify(body)));
            return { ok: true, status: 200, text: async () => '' };
        }
        if (url === '/api/quick-replies/delete') {
            const body = JSON.parse(init.body);
            calls.delete.push(body.name);
            store.delete(body.name);
            return { ok: true, status: 200, text: async () => '' };
        }
        return { ok: false, status: 404, text: async () => 'nf' };
    };
    return host;
}

function setup(host) {
    const registry = new ToolRegistry();
    registerStHostTools({ tools: registry }, { getHost: () => host });
    return registry;
}
async function exec(tool, host, args) {
    return setup(host).get(tool).execute(args);
}

const sampleSet = {
    version: 2, name: 'Greet', disableSend: false, placeBeforeInput: true, injectInput: false,
    color: 'transparent', onlyBorderColor: false, idIndex: 2,
    qrList: [
        { id: 1, label: 'hi', title: '打招呼', message: '/say 你好', showLabel: false, preventAutoExecute: true, isHidden: false, executeOnStartup: false, executeOnUser: true, executeOnAi: false, executeOnChatChange: false, executeOnGroupMemberDraft: false, executeOnNewChat: false, executeBeforeGeneration: false, automationId: '', contextList: [] },
    ],
};

// ---------- 纯函数 ----------

test('name 校验：合法/空/非法字符/穿越/保留名/超长/尾点', () => {
    assert.equal(normalizeQrSetName('我的 QR_1').name, '我的 QR_1');
    assert.equal(normalizeQrSetName('a.b').ok, true);
    assert.equal(normalizeQrSetName('  ').error, 'QR_SET_NAME_REQUIRED');
    assert.equal(normalizeQrSetName('a/b').ok, false);
    assert.equal(normalizeQrSetName('a:b').ok, false);
    assert.equal(normalizeQrSetName('..').ok, false);
    assert.equal(normalizeQrSetName('CON').ok, false);
    assert.equal(normalizeQrSetName('a'.repeat(101)).ok, false);
    assert.equal(normalizeQrSetName('a.').ok, false);
});

test('color 归一：默认/合法/非法', () => {
    assert.equal(normalizeQrColor(undefined).value, 'transparent');
    assert.equal(normalizeQrColor('#3b82f6').value, '#3b82f6');
    assert.equal(normalizeQrColor('rgb(1, 2, 3)').value, 'rgb(1, 2, 3)');
    assert.equal(normalizeQrColor('red;drop').ok, false);
    assert.equal(normalizeQrColor('javascript:alert(1)').ok, false);
});

test('entry 归一：message 必填、自动 id、布尔默认、contextList、白名单', () => {
    const r = normalizeQrEntry({ label: 'x', message: '/say hi', extra: 'drop' }, { nextId: 7 });
    assert.equal(r.ok, true);
    assert.equal(r.entry.id, 7);
    assert.equal(r.entry.preventAutoExecute, true);
    assert.equal(r.entry.showLabel, false);
    assert.equal(r.entry.executeOnUser, false);
    assert.equal(r.entry.contextList.length, 0);
    assert.equal('extra' in r.entry, false);
    assert.equal(normalizeQrEntry({ label: 'x' }).ok, false);
    const badCtx = normalizeQrEntry({ message: 'm', contextList: [{ set: '' }] });
    assert.equal(badCtx.ok, false);
    const ctx = normalizeQrEntry({ message: 'm', contextList: [{ set: 'Greet', isChained: true }] });
    assert.deepEqual(ctx.entry.contextList, [{ set: 'Greet', isChained: true }]);
});

test('buildQrSet：version/meta 默认/idIndex/条目', () => {
    const r = buildQrSet({ name: 'New', entries: [{ message: 'a' }, { id: 5, message: 'b' }] });
    assert.equal(r.ok, true);
    assert.equal(r.set.version, 2);
    assert.equal(r.set.name, 'New');
    assert.equal(r.set.color, 'transparent');
    assert.equal(r.set.qrList.length, 2);
    assert.equal(r.set.qrList[0].id, 1);
    assert.equal(r.set.qrList[1].id, 5);
    assert.equal(r.set.idIndex, 6); // max id 5 +1
});

test('buildQrSet：existing 基底保留未提供 meta', () => {
    const r = buildQrSet({ name: 'Greet', meta: { disableSend: true }, entries: [], existing: sampleSet });
    assert.equal(r.set.disableSend, true);
    assert.equal(r.set.placeBeforeInput, true); // 来自 existing
    assert.equal(r.set.qrList.length, 0); // entries 显式空 → 清空（update 走 merge 保留）
});

test('merge replace：全量替换并从 1 分配', () => {
    const m = mergeQrEntries(sampleSet.qrList, [{ message: 'new1' }, { message: 'new2' }], 'replace');
    assert.equal(m.ok, true);
    assert.equal(m.qrList.length, 2);
    assert.equal(m.qrList[0].id, 1);
    assert.equal(m.changes.replaced, true);
});

test('merge upsert：id 命中合并保留未提供字段、label 兜底、未命中追加', () => {
    const m = mergeQrEntries(sampleSet.qrList, [
        { id: 1, message: '/say 你好呀' },                 // 命中 id，保留 executeOnUser
        { label: 'missing', message: 'brand new' },        // 未命中 → 追加
    ], 'upsert');
    assert.equal(m.ok, true);
    assert.equal(m.changes.updated, 1);
    assert.equal(m.changes.added, 1);
    assert.equal(m.qrList.length, 2);
    const updated = m.qrList.find((q) => q.id === 1);
    assert.equal(updated.message, '/say 你好呀');
    assert.equal(updated.executeOnUser, true);
});

test('merge remove：id/label 删除与 missing', () => {
    const m = mergeQrEntries(sampleSet.qrList, [{ id: 1 }, { label: 'nope' }], 'remove');
    assert.equal(m.ok, true);
    assert.equal(m.qrList.length, 0);
    assert.equal(m.changes.removed, 1);
    assert.deepEqual(m.changes.missing, ['nope']);
});

test('投影：list 摘要排序、full 含条目、locate 三态', () => {
    const list = projectQrSetList([sampleSet, { name: 'A', qrList: [] }]);
    assert.deepEqual(list.map((s) => s.name), ['A', 'Greet']);
    assert.equal(list[1].entryCount, 1);
    const full = projectQrSetFull(sampleSet);
    assert.equal(full.qrList[0].label, 'hi');
    assert.equal(full.qrList[0].executeOnUser, true);
    assert.equal(locateQrSet([sampleSet], 'Greet').status, 'found');
    assert.equal(locateQrSet([sampleSet], 'X').status, 'not_found');
    assert.equal(locateQrSet([sampleSet, sampleSet], 'Greet').status, 'ambiguous');
});

// ---------- 执行器 ----------

test('read：注入源列表摘要', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const r = await exec('st_qr_set_read', host, {});
    assert.equal(r.ok, true);
    assert.equal(r.source, 'injected');
    assert.equal(r.count, 1);
    assert.equal(r.sets[0].name, 'Greet');
});

test('read：单条全文', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const r = await exec('st_qr_set_read', host, { name: 'Greet' });
    assert.equal(r.ok, true);
    assert.equal(r.qrList[0].message, '/say 你好');
});

test('read：不存在 QR_SET_NOT_FOUND', async () => {
    const host = makeQrHost({ sets: [] });
    const r = await exec('st_qr_set_read', host, { name: 'Nope' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'QR_SET_NOT_FOUND');
});

test('read：无数据源 ST_QR_UNAVAILABLE', async () => {
    const r = await exec('st_qr_set_read', {}, {});
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ST_QR_UNAVAILABLE');
});

test('create：成功写 payload 并读回', async () => {
    const host = makeQrHost();
    const r = await exec('st_qr_set_create', host, {
        name: '__cdp_qr_new',
        meta: { disableSend: true, color: '#123456' },
        entries: [{ label: 'a', message: '/say hi', executeOnUser: true }],
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.created, true);
    assert.equal(r.entryCount, 1);
    assert.equal(host._calls.save.length, 1);
    const payload = host._calls.save[0];
    assert.equal(payload.version, 2);
    assert.equal(payload.name, '__cdp_qr_new');
    assert.equal(payload.disableSend, true);
    assert.equal(payload.color, '#123456');
    assert.equal(payload.qrList[0].executeOnUser, true);
    assert.ok(r.readback);
});

test('create：重名默认拒绝，overwrite 成功', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const dup = await exec('st_qr_set_create', host, { name: 'Greet', entries: [{ message: 'x' }] });
    assert.equal(dup.error, 'QR_SET_EXISTS');
    assert.equal(host._calls.save.length, 0);
    const ow = await exec('st_qr_set_create', host, { name: 'Greet', overwrite: true, meta: { injectInput: true } });
    assert.equal(ow.ok, true, JSON.stringify(ow));
    assert.equal(host._calls.save.length, 1);
});

test('create：坏名/缺 message 拦截且不写', async () => {
    const host = makeQrHost();
    const badName = await exec('st_qr_set_create', host, { name: 'a/b', entries: [{ message: 'x' }] });
    assert.equal(badName.error, 'QR_SET_NAME_INVALID');
    const noMsg = await exec('st_qr_set_create', host, { name: 'Ok', entries: [{ label: 'x' }] });
    assert.equal(noMsg.error, 'QR_ENTRY_MESSAGE_REQUIRED');
    assert.equal(host._calls.save.length, 0);
});

test('update：meta 部分覆盖 + upsert 条目', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const r = await exec('st_qr_set_update', host, {
        name: 'Greet',
        meta: { injectInput: true },
        entries: [{ id: 1, message: '/say 你好呀' }, { label: 'new', message: '新条目' }],
        entryOp: 'upsert',
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.changes.updated, 1);
    assert.equal(r.changes.added, 1);
    const payload = host._calls.save[0];
    assert.equal(payload.injectInput, true);
    assert.equal(payload.placeBeforeInput, true); // 未覆盖保留
    assert.equal(payload.qrList.length, 2);
});

test('update：replace 整体替换', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const r = await exec('st_qr_set_update', host, { name: 'Greet', entries: [{ message: 'only' }], entryOp: 'replace' });
    assert.equal(r.ok, true);
    assert.equal(r.entryCount, 1);
    assert.equal(host._calls.save[0].qrList[0].message, 'only');
});

test('update：remove 条目', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const r = await exec('st_qr_set_update', host, { name: 'Greet', entries: [{ id: 1 }], entryOp: 'remove' });
    assert.equal(r.ok, true);
    assert.equal(r.changes.removed, 1);
    assert.equal(host._calls.save[0].qrList.length, 0);
});

test('update：不存在拦截；createIfMissing 新建；无内容 noop', async () => {
    const host = makeQrHost();
    const nf = await exec('st_qr_set_update', host, { name: 'Ghost', meta: { color: '#fff' } });
    assert.equal(nf.error, 'QR_SET_NOT_FOUND');
    const created = await exec('st_qr_set_update', host, { name: 'Ghost', createIfMissing: true, entries: [{ message: 'm' }] });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    const noop = await exec('st_qr_set_update', host, { name: 'Ghost' });
    assert.equal(noop.error, 'QR_UPDATE_NOOP');
});

test('delete：成功；不存在拦截；allowMissing 幂等', async () => {
    const host = makeQrHost({ sets: [sampleSet] });
    const ok = await exec('st_qr_set_delete', host, { name: 'Greet' });
    assert.equal(ok.ok, true);
    assert.equal(host._calls.delete[0], 'Greet');
    const missing = await exec('st_qr_set_delete', host, { name: 'Greet' });
    assert.equal(missing.error, 'QR_SET_NOT_FOUND');
    const idem = await exec('st_qr_set_delete', host, { name: 'Greet', allowMissing: true });
    assert.equal(idem.ok, true);
    assert.equal(idem.deleted, true);
});

test('fetch 通道（无注入源）：read 走 settings/get，create/delete 走端点', async () => {
    const host = makeQrHost({ useFetch: true });
    const read = await exec('st_qr_set_read', host, {});
    assert.equal(read.ok, true);
    assert.equal(read.source, 'settings');
    assert.equal(host._calls.settingsGet, 1);
    const create = await exec('st_qr_set_create', host, { name: 'ViaFetch', entries: [{ message: 'm' }] });
    assert.equal(create.ok, true, JSON.stringify(create));
    assert.equal(host._calls.save.length, 1);
    const del = await exec('st_qr_set_delete', host, { name: 'ViaFetch' });
    assert.equal(del.ok, true);
    assert.equal(host._calls.delete[0], 'ViaFetch');
});

test('fetch 通道：settings 实时目录优先于客户端内存，create 后同 host 立即 read 可见', async () => {
    // 回归真机缺陷：QR 扩展客户端 list 是初始化快照，插件经 /save 写盘后不刷新，
    // 读列表/定位必须以 /api/settings/get 实时目录为准。
    const host = makeQrHost({ useFetch: true, sets: [sampleSet] });
    const before = await exec('st_qr_set_read', host, {});
    assert.equal(before.ok, true);
    assert.equal(before.source, 'settings');
    assert.equal(before.count, 1);
    const created = await exec('st_qr_set_create', host, { name: 'ViaFetch2', entries: [{ message: 'm' }] });
    assert.equal(created.ok, true, JSON.stringify(created));
    const afterList = await exec('st_qr_set_read', host, {});
    assert.ok(afterList.sets.some((s) => s.name === 'ViaFetch2'));
    const afterOne = await exec('st_qr_set_read', host, { name: 'ViaFetch2' });
    assert.equal(afterOne.ok, true);
    assert.equal(afterOne.qrList[0].message, 'm');
});
