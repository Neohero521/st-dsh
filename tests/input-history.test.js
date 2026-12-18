// tests/input-history.test.js — v0.10.0 作曲家 ↑/↓ 输入历史状态机
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInputHistory } from '../src/ui/input-history.js';

function memoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (k) => (map.has(k) ? map.get(k) : null),
        set: (k, v) => map.set(k, String(v)),
        _map: map,
    };
}

test('push：去空白、去连续重复、截断上限', () => {
    const h = createInputHistory({ max: 3 });
    h.push('第一条');
    h.push('第一条'); // 连续重复忽略
    h.push('  第二条  ');
    h.push('第三条');
    h.push('第四条'); // 超过 max 丢弃最旧
    assert.deepEqual(h.stack, ['第二条', '第三条', '第四条']);
    assert.equal(h.size, 3);
    h.push('   '); // 空白忽略
    assert.equal(h.size, 3);
});

test('recall：首次 older 取最新，继续向更早；newer 向更新，越过最新恢复草稿', () => {
    const h = createInputHistory();
    h.push('a');
    h.push('b');
    h.push('c');
    // 未浏览时 ArrowDown 无动作
    assert.equal(h.recall('newer', '草稿'), null);
    // 首次 older 保存草稿并取最新
    assert.equal(h.recall('older', '草稿'), 'c');
    assert.equal(h.recall('older', 'c'), 'b');
    assert.equal(h.recall('older', 'b'), 'a');
    // 到最旧边界不循环
    assert.equal(h.recall('older', 'a'), null);
    // newer 回退
    assert.equal(h.recall('newer', 'a'), 'b');
    assert.equal(h.recall('newer', 'b'), 'c');
    // 越过最新：恢复进入浏览前的草稿
    assert.equal(h.recall('newer', 'c'), '草稿');
    assert.equal(h.index, -1);
});

test('recall：空历史返回 null', () => {
    const h = createInputHistory();
    assert.equal(h.recall('older', ''), null);
    assert.equal(h.recall('newer', ''), null);
});

test('noteEdit：浏览中手动编辑即退出浏览态', () => {
    const h = createInputHistory();
    h.push('a');
    h.push('b');
    assert.equal(h.recall('older', 'x'), 'b');
    assert.equal(h.index, 1);
    h.noteEdit();
    assert.equal(h.index, -1);
    // 退出后再次 older 从最新开始（而非继续旧位置）
    assert.equal(h.recall('older', '新输入'), 'b');
});

test('reset：程序化设值后复位浏览位置', () => {
    const h = createInputHistory();
    h.push('a');
    h.recall('older', '');
    assert.notEqual(h.index, -1);
    h.reset();
    assert.equal(h.index, -1);
});

test('持久化：push 写入 storage，新建实例恢复', () => {
    const storage = memoryStorage();
    const h1 = createInputHistory({ storageKey: 'k', storage });
    h1.push('持久消息');
    assert.ok(storage._map.has('k'));
    const h2 = createInputHistory({ storageKey: 'k', storage });
    assert.deepEqual(h2.stack, ['持久消息']);
});

test('持久化：损坏 JSON 静默降级为空历史', () => {
    const storage = memoryStorage({ k: '{not-json' });
    const h = createInputHistory({ storageKey: 'k', storage });
    assert.equal(h.size, 0);
});

test('持久化：storage 抛错不影响内存使用', () => {
    const bad = { get() { throw new Error('denied'); }, set() { throw new Error('denied'); } };
    const h = createInputHistory({ storageKey: 'k', storage: bad });
    h.push('ok'); // 不应抛
    assert.equal(h.size, 1);
});

test('clear：清空内存与持久化', () => {
    const storage = memoryStorage();
    const h = createInputHistory({ storageKey: 'k', storage });
    h.push('a');
    h.clear();
    assert.equal(h.size, 0);
    assert.equal(storage.get('k'), '[]');
});
