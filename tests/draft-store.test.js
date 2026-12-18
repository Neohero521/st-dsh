// tests/draft-store.test.js — v0.11.0 作曲家草稿持久化
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDraftStore } from '../src/ui/draft-store.js';

function memoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (k) => (map.has(k) ? map.get(k) : null),
        set: (k, v) => map.set(k, String(v)),
        remove: (k) => map.delete(k),
        _map: map,
    };
}

// 手动定时器：不依赖真实等待，flush 立即落盘
function manualTimers() {
    let fn = null;
    return {
        setTimeout: (cb) => { fn = cb; return 1; },
        clearTimeout: () => { fn = null; },
        flush: () => { if (fn) { const f = fn; fn = null; f(); } },
    };
}

test('save/load：内存立即一致，空草稿不写 storage', () => {
    const t = manualTimers();
    const store = memoryStorage();
    const d = createDraftStore({ storage: store, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout });
    d.setActive('s1');
    d.save('s1', '未发送草稿');
    assert.equal(d.load('s1'), '未发送草稿');
    // 防抖未 flush 前 storage 还没写
    assert.equal(store._map.has('st-dsh:draft:s1'), false);
    t.flush();
    assert.equal(store._map.get('st-dsh:draft:s1'), '未发送草稿');
    d.save('s1', '');
    t.flush();
    assert.equal(store._map.has('st-dsh:draft:s1'), false);
});

test('setActive 切换会话：各自草稿隔离，切换时 flush 旧会话', () => {
    const t = manualTimers();
    const store = memoryStorage();
    const d = createDraftStore({ storage: store, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout });
    d.setActive('s1');
    d.save('s1', '草稿一');
    d.setActive('s2'); // 切换触发 flush s1
    assert.equal(store._map.get('st-dsh:draft:s1'), '草稿一');
    assert.equal(d.load('s2'), '');
    d.save('s2', '草稿二');
    t.flush();
    assert.equal(store._map.get('st-dsh:draft:s2'), '草稿二');
    d.setActive('s1');
    assert.equal(d.load('s1'), '草稿一');
    assert.equal(d.load('s2'), '草稿二');
});

test('新实例从 storage 恢复草稿', () => {
    const store = memoryStorage({ 'st-dsh:draft:s1': '刷新后还在' });
    const d = createDraftStore({ storage: store });
    d.setActive('s1');
    assert.equal(d.load('s1'), '刷新后还在');
});

test('clear：立即清内存与 storage；dropSession 彻底移除', () => {
    const t = manualTimers();
    const store = memoryStorage();
    const d = createDraftStore({ storage: store, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout });
    d.setActive('s1');
    d.save('s1', 'x');
    t.flush();
    assert.ok(store._map.has('st-dsh:draft:s1'));
    d.clear('s1');
    assert.equal(d.load('s1'), '');
    assert.equal(store._map.has('st-dsh:draft:s1'), false);
    d.save('s1', 'y');
    t.flush();
    d.dropSession('s1');
    assert.equal(store._map.has('st-dsh:draft:s1'), false);
    assert.equal(d.load('s1'), '');
});

test('无 storage 时静默降级为内存，不抛异常', () => {
    const d = createDraftStore();
    d.setActive('s1');
    d.save('s1', '仅内存');
    assert.equal(d.load('s1'), '仅内存');
    d.clear('s1');
    assert.equal(d.load('s1'), '');
});

test('防抖合并：连续 save 只保留最后一次并在 flush 写一次', () => {
    const t = manualTimers();
    const store = memoryStorage();
    const d = createDraftStore({ storage: store, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout });
    d.setActive('s1');
    d.save('s1', 'a');
    d.save('s1', 'ab');
    d.save('s1', 'abc');
    t.flush();
    assert.equal(store._map.get('st-dsh:draft:s1'), 'abc');
});
