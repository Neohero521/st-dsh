// tests/dsh-queue.test.js — v0.11.0 发送队列状态机
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSendQueue } from '../src/dsh/queue.js';

function memoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (k) => (map.has(k) ? map.get(k) : null),
        set: (k, v) => map.set(k, String(v)),
        remove: (k) => map.delete(k),
        _map: map,
    };
}

test('enqueue：入队并分配 id/createdAt，空文本拒绝', () => {
    const q = createSendQueue({ now: () => 1000 });
    q.setActive('s1');
    const a = q.enqueue('第一条');
    const b = q.enqueue('第二条', { mentionBlocks: [{ type: 'text' }] });
    assert.ok(a.id);
    assert.equal(a.createdAt, 1000);
    assert.equal(b.mentionBlocks.length, 1);
    assert.equal(q.size(), 2);
    assert.equal(q.enqueue('   '), null);
    assert.equal(q.size(), 2);
});

test('peek/take：peek 不移除，take 取出并移除（FIFO）', () => {
    const q = createSendQueue();
    q.setActive('s1');
    q.enqueue('a');
    q.enqueue('b');
    assert.equal(q.peek().text, 'a');
    assert.equal(q.size(), 2);
    assert.equal(q.take().text, 'a');
    assert.equal(q.size(), 1);
    assert.equal(q.take().text, 'b');
    assert.equal(q.take(), null);
});

test('remove：按 id 删除，返回命中；不存在返回 false', () => {
    const q = createSendQueue();
    q.setActive('s1');
    const a = q.enqueue('a');
    q.enqueue('b');
    assert.equal(q.remove(a.id), true);
    assert.equal(q.size(), 1);
    assert.equal(q.remove('nope'), false);
});

test('moveToFront：提前发送移到队首；已在队首/不存在的边界', () => {
    const q = createSendQueue();
    q.setActive('s1');
    const a = q.enqueue('a');
    const b = q.enqueue('b');
    const c = q.enqueue('c');
    assert.equal(q.moveToFront(c.id), true);
    assert.deepEqual(q.list().map((i) => i.text), ['c', 'a', 'b']);
    assert.equal(q.moveToFront(c.id), true); // 已在队首
    assert.equal(q.moveToFront('missing'), false);
    // 移到队首后 take 顺序
    assert.equal(q.take().text, 'c');
    assert.equal(q.take().text, 'a');
    assert.equal(q.take().text, 'b');
    assert.ok(a.id && b.id);
});

test('clear：清空当前会话并返回条数', () => {
    const q = createSendQueue();
    q.setActive('s1');
    q.enqueue('a');
    q.enqueue('b');
    assert.equal(q.clear(), 2);
    assert.equal(q.size(), 0);
});

test('按会话隔离：不同 sessionId 队列互不影响', () => {
    const q = createSendQueue();
    q.setActive('s1');
    q.enqueue('s1-a');
    q.setActive('s2');
    q.enqueue('s2-a');
    assert.equal(q.size('s1'), 1);
    assert.equal(q.size('s2'), 1);
    assert.equal(q.list('s1')[0].text, 's1-a');
    assert.equal(q.list('s2')[0].text, 's2-a');
});

test('持久化：storage 写入与新实例恢复', () => {
    const store = memoryStorage();
    const q1 = createSendQueue({ storage: store });
    q1.setActive('s1');
    q1.enqueue('持久消息');
    assert.ok(store._map.has('st-dsh:queue:s1'));
    const q2 = createSendQueue({ storage: store });
    q2.setActive('s1');
    assert.equal(q2.size(), 1);
    assert.equal(q2.peek().text, '持久消息');
});

test('dropSession：删除内存槽位；removeStorage 时清存储', () => {
    const store = memoryStorage();
    const q = createSendQueue({ storage: store });
    q.setActive('s1');
    q.enqueue('x');
    assert.ok(store._map.has('st-dsh:queue:s1'));
    q.dropSession('s1', { removeStorage: true });
    assert.equal(q.size('s1'), 0);
    assert.equal(store._map.has('st-dsh:queue:s1'), false);
});

test('损坏存储数据降级为空队列，不抛异常', () => {
    const store = memoryStorage({ 'st-dsh:queue:s1': '{not json' });
    const q = createSendQueue({ storage: store });
    q.setActive('s1');
    assert.equal(q.size(), 0);
});
