// tests/dsh-skills.test.js — P1-2 技能系统（渐进披露目录 + skill 加载工具）
// 覆盖：技能名/frontmatter/归一化/摘要/目录与正文渲染纯函数、SkillService 内置/设置/运行时三层、
// 禁用/目录开关/覆盖/注销/事件/快照、skill 工具注册与执行、mountDsh 接线与 skillTool 联动。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/dsh/context.js';
import { ToolsService } from '../src/dsh/tools.js';
import { SystemPromptService } from '../src/dsh/system-prompt.js';
import { SkillService, SkillError, SKILL_ERROR_CODES, SKILL_CATALOG_SECTION, isSkillName, normalizeSkillName, parseSkillFrontmatter, normalizeSkill, projectSkillSummary, renderSkillCatalog, renderSkillContent } from '../src/dsh/skills.js';
import { registerSkillTool, SKILL_TOOL_NAME } from '../src/tools/skill.js';
import { mountDsh } from '../src/dsh/index.js';
import { ALL_EVENTS } from '../src/dsh/events.js';

function setup({ skillConfig = {}, registerTool = true } = {}) {
    const ctx = createContext();
    const tools = new ToolsService(ctx);
    const systemPrompt = new SystemPromptService(ctx);
    const skills = new SkillService(ctx, skillConfig);
    if (registerTool) registerSkillTool(ctx);
    return { ctx, tools, systemPrompt, skills };
}

/* ------------------------------- 纯函数 ------------------------------- */

test('isSkillName：kebab-case 语法与长度边界', () => {
    assert.equal(isSkillName('my-skill'), true);
    assert.equal(isSkillName('a'), true);
    assert.equal(isSkillName('123abc'), true);
    assert.equal(isSkillName('MySkill'), false);
    assert.equal(isSkillName('a_b'), false);
    assert.equal(isSkillName('-x'), false);
    assert.equal(isSkillName('x-'), false);
    assert.equal(isSkillName(''), false);
    assert.equal(isSkillName('a'.repeat(65)), false);
    assert.equal(isSkillName(null), false);
});

test('normalizeSkillName：清洗非法字符并拒绝无法归一的名字', () => {
    assert.equal(normalizeSkillName('My Skill!'), 'my-skill');
    assert.equal(normalizeSkillName('  Foo Bar  '), 'foo-bar');
    assert.throws(() => normalizeSkillName('!!!'), (e) => e.code === SKILL_ERROR_CODES.INVALID_NAME);
});

test('parseSkillFrontmatter：解析 name/description/布尔与正文', () => {
    const md = [
        '---',
        'name: demo-skill',
        'description: 一个演示技能',
        'model_invokable: false',
        '---',
        '# 标题',
        '',
        '正文内容。',
    ].join('\n');
    const parsed = parseSkillFrontmatter(md);
    assert.equal(parsed.name, 'demo-skill');
    assert.equal(parsed.description, '一个演示技能');
    assert.equal(parsed.modelInvocable, false);
    assert.equal(parsed.userInvocable, false); // 默认 false（本版未实现用户手势）
    assert.match(parsed.content, /正文内容/);
});

test('parseSkillFrontmatter：无 frontmatter 用 fallbackName，description 从正文首段派生', () => {
    const parsed = parseSkillFrontmatter('# 标题\n\n这是描述正文。\n', 'fallback-skill');
    assert.equal(parsed.name, 'fallback-skill');
    assert.match(parsed.description, /这是描述正文/);
    assert.match(parsed.content, /标题/);
});

test('parseSkillFrontmatter：空正文 / 非法 name 抛 INVALID_DEFINITION / INVALID_NAME', () => {
    assert.throws(() => parseSkillFrontmatter('---\nname: x\n---\n   '), (e) => e.code === SKILL_ERROR_CODES.INVALID_DEFINITION);
    assert.throws(() => parseSkillFrontmatter('---\nname: !!!\n---\nbody'), (e) => e.code === SKILL_ERROR_CODES.INVALID_NAME);
});

test('normalizeSkill：对象接受 content/body 别名，默认模型可调用、用户不可调用', () => {
    const rec = normalizeSkill({ name: 'obj-skill', description: 'd', body: '正文' }, { provider: 'custom' });
    assert.equal(rec.name, 'obj-skill');
    assert.equal(rec.content, '正文');
    assert.equal(rec.provider, 'custom');
    assert.equal(rec.modelInvocable, true);
    assert.equal(rec.userInvocable, false);
    assert.throws(() => normalizeSkill({ name: 'x', description: 'd' }), (e) => e.code === SKILL_ERROR_CODES.INVALID_DEFINITION);
});

test('projectSkillSummary：空白归一与超长截断', () => {
    const summary = projectSkillSummary({ name: 's', description: '  多\n\n  行  ', provider: 'builtin', source: 'builtin', modelInvocable: true, userInvocable: false }, 10);
    assert.equal(summary.description, '多 行');
    assert.ok(summary.description.length <= 10);
    assert.equal(summary.provider, 'builtin');
});

test('renderSkillCatalog：含 available_skills 与每条 name/description；空数组返回空串', () => {
    const text = renderSkillCatalog([{ name: 'a-skill', description: '简介A' }]);
    assert.match(text, /<available_skills>/);
    assert.match(text, /`a-skill`: 简介A/);
    assert.match(text, /skill 工具/);
    assert.equal(renderSkillCatalog([]), '');
});

test('renderSkillContent：skill_content/skill_instructions 包裹正文', () => {
    const out = renderSkillContent({ name: 'a-skill', content: '指令正文' });
    assert.match(out, /<skill_content name="a-skill">/);
    assert.match(out, /<skill_instructions>/);
    assert.match(out, /指令正文/);
    assert.match(out, /<\/skill_content>/);
});

/* ------------------------------- SkillService ------------------------------- */

test('构造默认加载两个内置技能并按名排序', () => {
    const env = setup();
    const names = env.skills.list().map((s) => s.name);
    assert.deepEqual(names, ['st-dsh-workflow', 'st-sillytavern-authoring']);
    assert.ok(env.skills.get('st-sillytavern-authoring').content.length > 100);
});

test('enabled=false：目录段移除、load 抛 DISABLED（list 仍可供 UI 管理）', () => {
    const env = setup();
    env.skills.configure({ enabled: false });
    assert.equal(env.systemPrompt.list().some((s) => s.name === SKILL_CATALOG_SECTION), false);
    assert.throws(() => env.skills.load('st-dsh-workflow'), (e) => e.code === SKILL_ERROR_CODES.DISABLED);
    assert.ok(env.skills.list().length >= 2);
});

test('catalog=false：即使 enabled 也不注入目录段', () => {
    const env = setup();
    env.skills.configure({ catalog: false });
    assert.equal(env.systemPrompt.list().some((s) => s.name === SKILL_CATALOG_SECTION), false);
    assert.doesNotThrow(() => env.skills.load('st-dsh-workflow'));
});

test('register 运行时技能可 list/get/load，注销后消失', () => {
    const env = setup();
    const dispose = env.skills.register({ name: 'rt-skill', description: '运行时', content: 'RT 正文' });
    assert.ok(env.skills.get('rt-skill'));
    const loaded = env.skills.load('rt-skill');
    assert.equal(loaded.content, 'RT 正文');
    assert.match(loaded.rendered, /RT 正文/);
    dispose();
    assert.equal(env.skills.get('rt-skill'), undefined);
});

test('register 同名覆盖内置（runtime 优先），注销后恢复内置', () => {
    const env = setup();
    const dispose = env.skills.register({ name: 'st-dsh-workflow', description: '覆盖简介', content: '覆盖正文' });
    assert.equal(env.skills.get('st-dsh-workflow').content, '覆盖正文');
    assert.equal(env.skills.list().find((s) => s.name === 'st-dsh-workflow').description, '覆盖简介');
    dispose();
    assert.match(env.skills.get('st-dsh-workflow').content, /意图先行/);
});

test('register 非法 name / 缺 content 抛错；description 缺省从正文派生', () => {
    const env = setup();
    assert.throws(() => env.skills.register({ name: '!!!', description: 'd', content: 'c' }), SkillError);
    assert.throws(() => env.skills.register({ name: 'no-content', description: 'd' }), SkillError);
    // 缺 description 但正文可派生 → 成功
    const dispose = env.skills.register({ name: 'derived-desc', content: '这是从正文派生的简介。' });
    assert.ok(env.skills.get('derived-desc').description.includes('派生'));
    dispose();
    // 缺 description 且正文仅标题无法派生 → 抛 INVALID_DEFINITION
    assert.throws(() => env.skills.register({ name: 'only-title', content: '# 只有标题' }), (e) => e.code === SKILL_ERROR_CODES.INVALID_DEFINITION);
});

test('load 未知抛 NOT_FOUND；modelInvocable=false 抛 NOT_MODEL_INVOCABLE', () => {
    const env = setup();
    assert.throws(() => env.skills.load('nope'), (e) => e.code === SKILL_ERROR_CODES.NOT_FOUND);
    env.skills.register({ name: 'hidden-skill', description: 'd', content: 'c', modelInvocable: false });
    assert.throws(() => env.skills.load('hidden-skill'), (e) => e.code === SKILL_ERROR_CODES.NOT_MODEL_INVOCABLE);
    // 不可模型调用的技能不出现在目录 list
    assert.equal(env.skills.list().some((s) => s.name === 'hidden-skill'), false);
});

test('settingsSkills 注入并可经 configure 替换', () => {
    const env = setup({ skillConfig: { settingsSkills: [{ name: 'custom-one', description: '设置技能', content: 'C' }] } });
    assert.ok(env.skills.list().some((s) => s.name === 'custom-one'));
    env.skills.configure({ settingsSkills: [{ name: 'custom-two', description: '二', content: 'C2' }] });
    assert.ok(env.skills.get('custom-two'));
    assert.equal(env.skills.get('custom-one'), undefined);
});

test('configure builtin=false 清空内置但保留运行时技能', () => {
    const env = setup();
    env.skills.register({ name: 'rt-keep', description: 'd', content: 'c' });
    env.skills.configure({ builtin: false });
    assert.equal(env.skills.get('st-dsh-workflow'), undefined);
    assert.ok(env.skills.get('rt-keep'));
});

test('syncCatalog：注册后系统提示段含技能名，注销后更新', () => {
    const env = setup();
    let section = env.systemPrompt.list().find((s) => s.name === SKILL_CATALOG_SECTION);
    assert.ok(section);
    assert.match(section.text, /st-sillytavern-authoring/);
    const dispose = env.skills.register({ name: 'catalog-new', description: '新技能', content: 'x' });
    section = env.systemPrompt.list().find((s) => s.name === SKILL_CATALOG_SECTION);
    assert.match(section.text, /catalog-new/);
    dispose();
    section = env.systemPrompt.list().find((s) => s.name === SKILL_CATALOG_SECTION);
    assert.doesNotMatch(section.text, /catalog-new/);
});

test('load 成功发出 skill/loaded 事件', () => {
    const env = setup();
    const received = [];
    env.ctx.on(ALL_EVENTS.SKILL_LOADED, (payload) => received.push(payload));
    env.skills.load('st-dsh-workflow');
    assert.equal(received.length, 1);
    assert.equal(received[0].name, 'st-dsh-workflow');
    assert.equal(received[0].provider, 'builtin');
});

test('snapshot 返回 {skills, complete:true}', () => {
    const env = setup();
    const snap = env.skills.snapshot();
    assert.equal(snap.complete, true);
    assert.ok(Array.isArray(snap.skills));
    assert.ok(snap.skills.length >= 2);
});

/* ------------------------------- 工具层 ------------------------------- */

test('skill 工具注册：low 风险、name=skill、required name', () => {
    const env = setup();
    const tool = env.tools.get(SKILL_TOOL_NAME);
    assert.ok(tool);
    assert.equal(tool.risk, 'low');
    assert.equal(tool.name, 'skill');
    assert.deepEqual(tool.parameters.required, ['name']);
});

test('skill 工具 execute 成功返回 content/rendered', async () => {
    const env = setup();
    const tool = env.tools.get(SKILL_TOOL_NAME);
    const r = await tool.execute({ name: 'st-dsh-workflow' }, { agent: {} });
    assert.equal(r.ok, true);
    assert.equal(r.name, 'st-dsh-workflow');
    assert.match(r.content, /意图先行/);
    assert.match(r.rendered, /<skill_content/);
});

test('skill 工具：无 skills 服务返回 UNAVAILABLE', async () => {
    const ctx = createContext();
    new ToolsService(ctx);
    registerSkillTool(ctx);
    const tool = ctx.tools.get(SKILL_TOOL_NAME);
    const r = await tool.execute({ name: 'x' }, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, SKILL_ERROR_CODES.UNAVAILABLE);
});

test('skill 工具：缺 name 返回 INVALID_NAME；未知 name 返回 NOT_FOUND', async () => {
    const env = setup();
    const tool = env.tools.get(SKILL_TOOL_NAME);
    const missing = await tool.execute({}, {});
    assert.equal(missing.ok, false);
    assert.equal(missing.code, SKILL_ERROR_CODES.INVALID_NAME);
    const unknown = await tool.execute({ name: 'nope' }, {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, SKILL_ERROR_CODES.NOT_FOUND);
});

test('tools.execute 端到端：low 工具经管线返回业务结果', async () => {
    const env = setup();
    const results = await env.tools.execute(
        [{ name: SKILL_TOOL_NAME, arguments: { name: 'st-sillytavern-authoring' } }],
        { agent: {}, signal: new AbortController().signal },
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].result.ok, true);
    assert.match(results[0].result.content, /世界书/);
});

/* ------------------------------- mountDsh 接线 ------------------------------- */

const MINIMAL_OPTS = {
    persistence: { enabled: false },
    echo: false,
    todoTool: false,
    builtinTools: false,
    askUserTool: false,
    exitPlanTool: false,
    subagentTool: false,
};

test('mountDsh：默认挂载 SkillService + skill 工具，系统提示含目录', () => {
    const root = mountDsh(createContext(), { ...MINIMAL_OPTS, skills: {} });
    assert.ok(root.skills);
    assert.ok(root.tools.get('skill'));
    const assembled = root.systemPrompt.assemble(root.tools.getAll());
    assert.match(assembled, /available_skills/);
    assert.match(assembled, /st-sillytavern-authoring/);
});

test('mountDsh：skillTool=false 时不注册工具且目录段联动不注入', () => {
    const root = mountDsh(createContext(), { ...MINIMAL_OPTS, skillTool: false });
    assert.ok(root.skills); // 服务仍挂载（可供 UI/运行时使用）
    assert.ok(!root.tools.get('skill')); // ToolsService.get 缺失返回 null
    const assembled = root.systemPrompt.assemble([]);
    assert.doesNotMatch(assembled, /available_skills/);
});

test('mountDsh：skills.enabled=false 时不注入目录', () => {
    const root = mountDsh(createContext(), { ...MINIMAL_OPTS, skills: { enabled: false } });
    assert.ok(root.skills);
    const assembled = root.systemPrompt.assemble([]);
    assert.doesNotMatch(assembled, /available_skills/);
});
