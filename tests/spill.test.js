// tests/spill.test.js — 大工具结果溢出纯函数（v0.59.0，精简移植 dsh spill-policy）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_SPILL_CONFIG,
    codePointLength,
    estimateBytes,
    sanitizeName,
    sanitizeSessionId,
    buildLocator,
    parseLocator,
    resolveSpillConfig,
    shouldSpillText,
    buildSpillNotice,
    buildSpillReplacement,
    redactSecrets,
    SPILL_MARKER,
} from '../src/dsh/spill.js';

test('codePointLength：按码点计数，emoji 代理对算 1', () => {
    assert.equal(codePointLength('abc'), 3);
    assert.equal(codePointLength('😀'), 1);
    assert.equal(codePointLength('a😀b'), 3);
    assert.equal(codePointLength(null), 0);
});

test('estimateBytes：ASCII 1 字节、中文 3 字节（TextEncoder）', () => {
    assert.equal(estimateBytes('abc'), 3);
    assert.equal(estimateBytes('中'), 3);
    assert.equal(estimateBytes(''), 0);
});

test('sanitizeName：去路径/非法字符/连续点，空值回退，超长截断', () => {
    assert.equal(sanitizeName('web_fetch.txt'), 'web_fetch.txt');
    assert.equal(sanitizeName('web fetch.txt'), 'web_fetch.txt');
    assert.equal(sanitizeName('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeName('a/b\\c.txt'), 'c.txt');
    assert.equal(sanitizeName(''), 'result.txt');
    assert.equal(sanitizeName('///'), 'result.txt');
    assert.equal(sanitizeName('x'.repeat(120)).length, 80);
    assert.equal(sanitizeName('中文.txt'), 'txt'); // 非 ASCII 段替换为下划线并合并/修剪，仅剩安全主段
});

test('sanitizeSessionId：特殊字符替换、空值 default、截断 64', () => {
    assert.equal(sanitizeSessionId('sess_abc-123'), 'sess_abc-123');
    assert.equal(sanitizeSessionId('a/b c'), 'a_b_c');
    assert.equal(sanitizeSessionId(''), 'default');
    assert.equal(sanitizeSessionId('x'.repeat(100)).length, 64);
});

test('buildLocator / parseLocator：前缀、会话、id、安全名；非法返回 null', () => {
    const loc = buildLocator({ backend: 'idb', sessionId: 's1', id: 'uuid-1', safeName: 'web_fetch.txt' });
    assert.match(loc, /^idb:\/\/s1\/uuid-1-web_fetch\.txt$/);
    const parsed = parseLocator(loc);
    assert.equal(parsed.backend, 'idb');
    assert.equal(parsed.sessionId, 's1');
    assert.ok(parsed.key.endsWith('web_fetch.txt'));
    assert.equal(parseLocator('mem://s1/abc').backend, 'mem');
    assert.equal(parseLocator('http://x/y'), null);
    assert.equal(parseLocator(''), null);
    assert.equal(parseLocator(null), null);
});

test('resolveSpillConfig：默认值、坏值回退、head+tail 超阈值钳制、布尔归一', () => {
    const d = resolveSpillConfig({});
    assert.equal(d.enabled, true);
    assert.equal(d.maxInlineChars, DEFAULT_SPILL_CONFIG.maxInlineChars);
    assert.equal(d.readMaxChars, 20000);
    assert.equal(d.redactSecrets, false);
    assert.equal(d.deleteOnSessionDelete, true);

    const bad = resolveSpillConfig({ maxInlineChars: 50, headChars: 'x', tailChars: -3, redactSecrets: 1, deleteOnSessionDelete: 0 });
    assert.equal(bad.maxInlineChars, 12000); // 低于 min 回退默认
    assert.equal(bad.headChars, 3000);
    assert.equal(bad.tailChars, 1200);
    assert.equal(bad.redactSecrets, false); // 严格 === true，数字 1 不启用
    assert.equal(bad.deleteOnSessionDelete, true); // 仅显式 false 关闭，数字 0 不关闭
    const strict = resolveSpillConfig({ redactSecrets: true, deleteOnSessionDelete: false });
    assert.equal(strict.redactSecrets, true);
    assert.equal(strict.deleteOnSessionDelete, false);

    const clamped = resolveSpillConfig({ maxInlineChars: 1000, headChars: 800, tailChars: 800 });
    assert.ok(clamped.headChars + clamped.tailChars < clamped.maxInlineChars);
});

test('shouldSpillText：开关/类型/阈值三条件', () => {
    assert.equal(shouldSpillText('x'.repeat(12001), { enabled: true, maxInlineChars: 12000 }), true);
    assert.equal(shouldSpillText('x'.repeat(12000), { enabled: true, maxInlineChars: 12000 }), false); // 等于阈值不溢出
    assert.equal(shouldSpillText('short', { enabled: true }), false);
    assert.equal(shouldSpillText('x'.repeat(99999), { enabled: false }), false);
    assert.equal(shouldSpillText({ a: 1 }, { enabled: true }), false);
    assert.equal(shouldSpillText(null, { enabled: true }), false);
});

test('buildSpillNotice：含 locator、字节数与检索指引', () => {
    const n = buildSpillNotice({ locator: 'idb://s1/u-a.txt', bytes: 12345, retrievalHint: '用 spill_read 读回', charsBefore: 5000 });
    assert.ok(n.includes('idb://s1/u-a.txt'));
    assert.ok(n.includes('12345'));
    assert.ok(n.includes('5000'));
    assert.ok(n.includes('spill_read'));
});

test('buildSpillReplacement：保留首尾、插入标记与页脚 locator，码点安全', () => {
    const head = 'H'.repeat(3000);
    const tail = 'T'.repeat(1200);
    const middle = 'M'.repeat(20000);
    const text = head + middle + tail;
    const ref = { locator: 'idb://s1/u-big.txt', bytes: estimateBytes(text), retrievalHint: 'hint' };
    const out = buildSpillReplacement(text, ref, resolveSpillConfig({}));
    assert.ok(out.startsWith(head.slice(0, 100)));
    assert.ok(out.endsWith(tail.slice(-100)) || out.includes(tail.slice(-100)));
    assert.ok(out.includes(SPILL_MARKER.trim().slice(0, 12)));
    assert.ok(out.includes('idb://s1/u-big.txt'));
    assert.ok(out.includes('spill_read'));
    // 替换后显著短于原文
    assert.ok(codePointLength(out) < codePointLength(text));
    // 尾部页脚在 tail 之后，locator 不会被 tail 切片丢弃
    assert.ok(out.lastIndexOf('idb://s1/u-big.txt') > out.indexOf('TTTT'));
});

test('buildSpillReplacement：head/tail 为 0 时仅输出页脚，不抛错', () => {
    const out = buildSpillReplacement('x'.repeat(5000), { locator: 'mem://s1/u.txt', bytes: 5000, retrievalHint: 'h' },
        resolveSpillConfig({ headChars: 0, tailChars: 0 }));
    assert.ok(out.includes('mem://s1/u.txt'));
});

test('redactSecrets：覆盖 sk-/Bearer/赋值密钥，普通文本不误伤', () => {
    assert.ok(redactSecrets('key=sk-ABCDEFGHIJKLMNOP1234').includes('[REDACTED_KEY]'));
    assert.ok(redactSecrets('Authorization: Bearer abcdefghijklmnop123456').includes('[REDACTED_TOKEN]'));
    assert.ok(redactSecrets('api_key: "supersecretvalue123"').includes('[REDACTED]'));
    assert.ok(redactSecrets('token=abc123def456ghi789').includes('[REDACTED]'));
    const normal = '这是一段普通文本，包含 sk 这个词但没有长密钥，以及 Bearer 这个单词。';
    assert.equal(redactSecrets(normal), normal);
});
