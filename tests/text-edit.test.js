// tests/text-edit.test.js
// v0.39.0 行级补丁引擎（对齐 dsh str_replace_editor 语义）：
//   view 行号/范围/截断；str_replace 唯一/0/多匹配/replaceAll/空删除/字面量；
//   insert 边界/不补尾换行；create 拒绝覆盖；applyEdits 原子性；diff 输出。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    viewText, countLiteralOccurrences, locateMatchLines, buildTextDiff,
    applyStrReplace, applyInsert, applyCreate, applyEdits, applyTextEdit,
    TextEditError,
} from '../src/dsh/text-edit.js';

test('viewText：带 1-based 行号、保留 tab、支持 view_range', () => {
    const content = 'a\n\tb\nc';
    const full = viewText(content);
    assert.equal(full.totalLines, 3);
    assert.match(full.text, /1\|a/);
    assert.match(full.text, /2\|\tb/); // tab 原样保留
    assert.match(full.text, /3\|c/);

    const range = viewText(content, { viewRange: [2, 3] });
    assert.equal(range.startLine, 2);
    assert.equal(range.endLine, 3);
    assert.match(range.text, /2\|\tb/);
    assert.doesNotMatch(range.text, /1\|a/);
});

test('viewText：超长截断并给出 clipped 提示', () => {
    const content = Array.from({ length: 500 }, (_, i) => `line${i}`).join('\n');
    const r = viewText(content, { maxChars: 200 });
    assert.equal(r.truncated, true);
    assert.match(r.text, /response clipped/);
});

test('countLiteralOccurrences：字面量计数，正则元字符不被解释', () => {
    assert.equal(countLiteralOccurrences('a.b a.b', 'a.b'), 2);
    assert.equal(countLiteralOccurrences('a*b (x)', 'a*b (x)'), 1);
    assert.equal(countLiteralOccurrences('abc', ''), 0);
});

test('locateMatchLines：返回 1-based 起止行', () => {
    const loc = locateMatchLines('one\ntwo\nthree', 'two');
    assert.equal(loc.count, 1);
    assert.equal(loc.startLine, 2);
    assert.equal(loc.endLine, 2);
    const multi = locateMatchLines('a\nb\nc\nd', 'b\nc');
    assert.equal(multi.startLine, 2);
    assert.equal(multi.endLine, 3);
    const none = locateMatchLines('abc', 'zzz');
    assert.equal(none.startLine, null);
});

test('str_replace：唯一命中替换并返回 diff 与行号', () => {
    const r = applyStrReplace('body { color: red; }', { oldStr: 'red', newStr: 'blue' });
    assert.equal(r.ok, true);
    assert.equal(r.newContent, 'body { color: blue; }');
    assert.equal(r.replacements, 1);
    assert.equal(r.matchStartLine, 1);
    assert.match(r.diff, /- red/);
    assert.match(r.diff, /\+ blue/);
});

test('str_replace：0 匹配抛 TEXT_EDIT_NOT_FOUND', () => {
    assert.throws(
        () => applyStrReplace('abc', { oldStr: 'zzz', newStr: 'x' }),
        (e) => e instanceof TextEditError && e.code === 'TEXT_EDIT_NOT_FOUND',
    );
});

test('str_replace：多匹配默认抛 AMBIGUOUS，replaceAll 才全替换', () => {
    assert.throws(
        () => applyStrReplace('a a a', { oldStr: 'a', newStr: 'b' }),
        (e) => e.code === 'TEXT_EDIT_AMBIGUOUS' && e.count === 3,
    );
    const r = applyStrReplace('a a a', { oldStr: 'a', newStr: 'b', replaceAll: true });
    assert.equal(r.newContent, 'b b b');
    assert.equal(r.replacements, 3);
});

test('str_replace：new_str 空串表示删除；old===new 拒绝', () => {
    const r = applyStrReplace('hello world', { oldStr: ' world', newStr: '' });
    assert.equal(r.newContent, 'hello');
    assert.throws(
        () => applyStrReplace('abc', { oldStr: 'a', newStr: 'a' }),
        (e) => e.code === 'TEXT_EDIT_INVALID_ARGS',
    );
});

test('str_replace：跨行多行精确匹配（含缩进与换行）', () => {
    const css = '.a {\n  color: red;\n}\n.b {}\n';
    const r = applyStrReplace(css, { oldStr: '  color: red;', newStr: '  color: blue;\n  background: #000;' });
    assert.match(r.newContent, /color: blue;\n  background: #000;/);
    assert.equal(r.newContent.includes('color: red'), false);
});

test('insert：0-based 边界插入，不额外补尾换行', () => {
    // 空文件在开头插入
    const r0 = applyInsert('', { insertLine: 0, text: 'line1\nline2' });
    assert.equal(r0.newContent, 'line1\nline2');
    assert.equal(r0.insertedLines, 2);

    // 中间插入（boundary=1：第 1 行之后）
    const r1 = applyInsert('a\nb\nc', { insertLine: 1, text: 'X' });
    assert.equal(r1.newContent, 'a\nX\nb\nc');

    // 末尾插入（boundary 超过行数被钳制）
    const r2 = applyInsert('a\nb', { insertLine: 99, text: 'z' });
    assert.equal(r2.newContent, 'a\nb\nz');
    assert.equal(r2.newContent.endsWith('\n'), false);
});

test('insert：text 为空拒绝；非法 boundary 归零', () => {
    assert.throws(() => applyInsert('a', { insertLine: 0, text: '' }), (e) => e.code === 'TEXT_EDIT_INVALID_ARGS');
    const r = applyInsert('a', { insertLine: 'not-a-number', text: 'x' });
    assert.equal(r.newContent, 'x\na');
});

test('create：新建成功；已存在拒绝覆盖', () => {
    const r = applyCreate('', { fileText: 'body{}' });
    assert.equal(r.created, true);
    assert.equal(r.content, 'body{}');
    assert.throws(
        () => applyCreate('existing', { fileText: 'new' }),
        (e) => e.code === 'TEXT_EDIT_ALREADY_EXISTS',
    );
});

test('applyEdits：顺序原子应用；中途失败不产出 newContent', () => {
    const ok = applyEdits('a\nb\nc', [
        { command: 'str_replace', oldStr: 'b', newStr: 'B' },
        { command: 'insert', insertLine: 2, text: 'X' },
    ]);
    assert.equal(ok.ok, true);
    assert.equal(ok.newContent, 'a\nB\nX\nc');
    assert.equal(ok.results.length, 2);

    const bad = applyEdits('a\nb', [
        { command: 'str_replace', oldStr: 'a', newStr: 'A' },
        { command: 'str_replace', oldStr: 'missing', newStr: 'x' },
    ]);
    assert.equal(bad.ok, false);
    assert.equal(bad.failedIndex, 1);
    assert.equal(bad.newContent, undefined); // 原子：不返回半改内容
});

test('applyTextEdit：统一入口分发与未知命令报错', () => {
    assert.equal(applyTextEdit('abc', 'view').ok, true);
    assert.equal(applyTextEdit('abc', 'str_replace', { oldStr: 'b', newStr: 'B' }).newContent, 'aBc');
    assert.throws(() => applyTextEdit('x', 'frobnicate'), /未知 command/);
});

test('buildTextDiff：相同文本返回空；变化含 -/+ 与 hunk 头', () => {
    assert.equal(buildTextDiff('a\nb', 'a\nb'), '');
    const d = buildTextDiff('red', 'blue');
    assert.match(d, /@@/);
    assert.match(d, /- red/);
    assert.match(d, /\+ blue/);
});
