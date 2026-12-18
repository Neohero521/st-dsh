// tests/dsh-feedback.test.js — v0.11.0 助手消息反馈状态机
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFeedbackStore, FEEDBACK_CATEGORIES, feedbackCategoryLabel } from '../src/dsh/feedback.js';

function memoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (k) => (map.has(k) ? map.get(k) : null),
        set: (k, v) => map.set(k, String(v)),
        remove: (k) => map.delete(k),
        _map: map,
    };
}

test('submit：合法评级+分类落库，get 可读回', () => {
    const fb = createFeedbackStore({ now: () => 1234 });
    fb.setActive('s1');
    const r = fb.submit('s1', 7, { rating: 'positive', category: 'task-result', detail: '很好', content: '回复摘要' });
    assert.equal(r.ok, true);
    assert.equal(r.record.updatedAt, 1234);
    const got = fb.get('s1', 7);
    assert.equal(got.rating, 'positive');
    assert.equal(got.category, 'task-result');
    assert.equal(got.detail, '很好');
    assert.equal(got.content, '回复摘要');
});

test('submit：非法评级/分类/缺会话/坏 seq 拒绝', () => {
    const fb = createFeedbackStore();
    fb.setActive('s1');
    assert.equal(fb.submit('s1', 1, { rating: 'love' }).ok, false);
    assert.equal(fb.submit('s1', 1, { rating: 'positive', category: 'nope' }).ok, false);
    assert.equal(fb.submit('s1', 'abc', { rating: 'positive' }).ok, false);
    const fb2 = createFeedbackStore(); // 未 setActive
    assert.equal(fb2.submit(null, 1, { rating: 'positive' }).ok, false);
});

test('retract：取消反馈返回 true，再次取消 false', () => {
    const fb = createFeedbackStore();
    fb.setActive('s1');
    fb.submit('s1', 3, { rating: 'negative' });
    assert.equal(fb.retract('s1', 3), true);
    assert.equal(fb.get('s1', 3), null);
    assert.equal(fb.retract('s1', 3), false);
});

test('切换评级：同 seq 覆盖为新评级与详情', () => {
    const fb = createFeedbackStore();
    fb.setActive('s1');
    fb.submit('s1', 5, { rating: 'positive', detail: '赞' });
    fb.submit('s1', 5, { rating: 'negative', category: 'instruction-following', detail: '答非所问' });
    const got = fb.get('s1', 5);
    assert.equal(got.rating, 'negative');
    assert.equal(got.category, 'instruction-following');
    assert.equal(got.detail, '答非所问');
});

test('list：按 seq 升序；按会话隔离', () => {
    const fb = createFeedbackStore();
    fb.setActive('s1');
    fb.submit('s1', 9, { rating: 'positive' });
    fb.submit('s1', 2, { rating: 'negative' });
    fb.submit('s2', 1, { rating: 'positive' });
    assert.deepEqual(fb.list('s1').map((r) => r.seq), [2, 9]);
    assert.equal(fb.list('s2').length, 1);
});

test('持久化：新实例从 storage 恢复；clear 删除存储', () => {
    const store = memoryStorage();
    const fb1 = createFeedbackStore({ storage: store });
    fb1.setActive('s1');
    fb1.submit('s1', 1, { rating: 'positive', category: 'other' });
    assert.ok(store._map.has('st-dsh:feedback:s1'));
    const fb2 = createFeedbackStore({ storage: store });
    fb2.setActive('s1');
    assert.equal(fb2.get('s1', 1).rating, 'positive');
    assert.equal(fb2.clear('s1'), 1);
    assert.equal(store._map.has('st-dsh:feedback:s1'), false);
});

test('detail 超长截断到 2000；损坏 JSON 降级为空', () => {
    const fb = createFeedbackStore();
    fb.setActive('s1');
    const long = 'x'.repeat(5000);
    fb.submit('s1', 1, { rating: 'positive', detail: long });
    assert.equal(fb.get('s1', 1).detail.length, 2000);
    const store = memoryStorage({ 'st-dsh:feedback:s1': '{bad' });
    const fb2 = createFeedbackStore({ storage: store });
    fb2.setActive('s1');
    assert.equal(fb2.list('s1').length, 0);
});

test('分类枚举与中文标签', () => {
    assert.ok(FEEDBACK_CATEGORIES.length >= 6);
    assert.equal(feedbackCategoryLabel('task-result'), '任务结果');
    assert.equal(feedbackCategoryLabel('missing'), '');
});
