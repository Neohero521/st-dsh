// tests/dsh-markdown.test.js
// 安全轻量 Markdown 渲染器：语法覆盖 + XSS/危险协议防回归。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, sanitizeUrl } from '../src/ui/markdown.js';

test('空输入返回空串', () => {
    assert.equal(renderMarkdown(''), '');
    assert.equal(renderMarkdown(null), '');
    assert.equal(renderMarkdown(undefined), '');
});

test('普通段落转义并保留换行', () => {
    const html = renderMarkdown('hello\nworld');
    assert.match(html, /<p class="stdsh-md-p">hello<br>world<\/p>/);
});

test('HTML 特殊字符被转义，防注入', () => {
    const html = renderMarkdown('<script>alert(1)</script> & "quotes"');
    assert.ok(!html.includes('<script>'), '不得出现原始 script 标签');
    assert.ok(html.includes('&lt;script&gt;'), '尖括号应转义');
    assert.ok(html.includes('&amp;'), '& 应转义');
    assert.ok(html.includes('&quot;'), '引号应转义');
});

test('围栏代码块原样保留且转义，语言标签输出', () => {
    const md = '```js\nconst a = 1 < 2;\n```';
    const html = renderMarkdown(md);
    assert.match(html, /<pre class="stdsh-md-pre">/);
    assert.match(html, /stdsh-md-code-lang">js</);
    assert.ok(html.includes('const a = 1 &lt; 2;'), '代码内 < 应转义');
    assert.ok(!html.includes('<code class="stdsh-md-codeblock"><'), '代码块内容不得被解析为标签');
});

test('行内代码不解析内部 markdown', () => {
    const html = renderMarkdown('use `**bold**` here');
    assert.match(html, /<code class="stdsh-md-code">\*\*bold\*\*<\/code>/);
});

test('粗体与斜体', () => {
    assert.match(renderMarkdown('**bold**'), /<strong>bold<\/strong>/);
    assert.match(renderMarkdown('__bold__'), /<strong>bold<\/strong>/);
    assert.match(renderMarkdown('*italic*'), /<em>italic<\/em>/);
});

test('标题分级', () => {
    const h = renderMarkdown('# H1\n## H2\n### H3');
    assert.match(h, /<h1 class="stdsh-md-h stdsh-md-h1">H1<\/h1>/);
    assert.match(h, /<h2 class="stdsh-md-h stdsh-md-h2">H2<\/h2>/);
    assert.match(h, /<h3 class="stdsh-md-h stdsh-md-h3">H3<\/h3>/);
});

test('无序列表与有序列表', () => {
    const ul = renderMarkdown('- a\n- b\n* c');
    assert.match(ul, /<ul class="stdsh-md-ul">/);
    assert.equal((ul.match(/<li class="stdsh-md-li">/g) || []).length, 3);
    const ol = renderMarkdown('1. one\n2. two');
    assert.match(ol, /<ol class="stdsh-md-ol">/);
    assert.equal((ol.match(/<li class="stdsh-md-li">/g) || []).length, 2);
});

test('引用块', () => {
    const html = renderMarkdown('> quoted text');
    assert.match(html, /<blockquote class="stdsh-md-quote">quoted text<\/blockquote>/);
});

test('分割线', () => {
    assert.match(renderMarkdown('---'), /<hr class="stdsh-md-hr">/);
});

test('安全链接：http/https/mailto/相对路径放行并加 noopener', () => {
    const html = renderMarkdown('[x](https://example.com/a?b=1&c=2)');
    assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer" class="stdsh-md-link">x<\/a>/);
    assert.match(renderMarkdown('[m](mailto:a@b.com)'), /href="mailto:a@b\.com"/);
    assert.match(renderMarkdown('[r](/local/path)'), /href="\/local\/path"/);
});

test('危险协议链接被拒绝并退化为纯文本', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,<script>', 'vbscript:msgbox(1)']) {
        const html = renderMarkdown(`[click](${bad})`);
        assert.ok(!/href="/.test(html), `${bad} 不得生成 href`);
        assert.ok(html.includes('click'), '链接文本应保留');
    }
});

test('sanitizeUrl 协议白名单', () => {
    assert.equal(sanitizeUrl('https://x.com'), 'https://x.com');
    assert.equal(sanitizeUrl('mailto:a@b.com'), 'mailto:a@b.com');
    assert.equal(sanitizeUrl('/a/b'), '/a/b');
    assert.equal(sanitizeUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeUrl('data:text/html,x'), '');
    assert.equal(sanitizeUrl(''), '');
});

test('代码块外的 <script> 与链接注入均被转义/拦截', () => {
    const html = renderMarkdown('[x](javascript:alert(1))\n\n<script>alert(2)</script>');
    assert.ok(!html.includes('javascript:alert'), '危险协议不得出现在输出');
    assert.ok(!html.includes('<script>'), '脚本标签不得出现');
});

test('多段落之间空行分段', () => {
    const html = renderMarkdown('para one\n\npara two');
    assert.equal((html.match(/<p class="stdsh-md-p">/g) || []).length, 2);
});

test('DSML 工具调用原文在渲染层被剥离，不裸露标签', () => {
    const md = '前文\n<|DSML| calls><|DSML| invoke name="todo_write"><|DSML| parameter name="todos" string="false">[]</|DSML| parameter></|DSML| invoke></|DSML| calls>\n后文';
    const html = renderMarkdown(md);
    assert.ok(!html.includes('DSML'), '不得出现 DSML 标记');
    assert.ok(!html.includes('invoke'), '不得出现 invoke 标签文本');
    assert.ok(!html.includes('parameter'), '不得出现 parameter 标签文本');
    assert.ok(html.includes('前文'), '前文应保留');
    assert.ok(html.includes('后文'), '后文应保留');
});

test('围栏代码块内的 DSML 示例被保留（strip 不误伤代码）', () => {
    const md = '```\n<|DSML| calls><|DSML| invoke name="x"></|DSML| invoke></|DSML| calls>\n```';
    const html = renderMarkdown(md);
    assert.ok(html.includes('DSML'), '代码块内 DSML 示例应原样保留并转义');
    assert.ok(html.includes('stdsh-md-pre'), '应渲染为代码块');
});
