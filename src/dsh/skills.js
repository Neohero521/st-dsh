// src/dsh/skills.js
// 技能系统（P1-2，精简对齐 deepseek-ai/deepseek-harness packages/skill + tool-skill，MIT）。
// 核心语义：渐进披露（progressive disclosure）——系统提示只注入技能目录（name+description 摘要），
// 模型在任务匹配时经 `skill` 工具按精确 name 加载完整 SKILL.md 正文；避免把全部技能正文塞进系统提示。
// 本仓为纯浏览器 ESM、单 Context、无 Node fs，故技能来源分三层：内置（builtin-skills）、
// 设置持久化（settings.skillsCustom）、运行时 register()；预留 provider 接口便于后续接文件系统/远程源。

import { BUILTIN_SKILLS } from './builtin-skills.js';
import { SKILL_EVENTS } from './events.js';

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX_LENGTH = 64;
export const DEFAULT_CATALOG_DESC_MAX = 500;
export const SKILL_CATALOG_SECTION = 'skills:catalog';
export const SKILL_CATALOG_ORDER = 40;

export const SKILL_ERROR_CODES = {
    DISABLED: 'SKILLS_DISABLED',
    UNAVAILABLE: 'SKILLS_UNAVAILABLE',
    NOT_FOUND: 'SKILL_NOT_FOUND',
    INVALID_NAME: 'SKILL_INVALID_NAME',
    NOT_MODEL_INVOCABLE: 'SKILL_NOT_MODEL_INVOCABLE',
    INVALID_DEFINITION: 'SKILL_INVALID_DEFINITION',
};

export class SkillError extends Error {
    constructor(message, code = SKILL_ERROR_CODES.INVALID_DEFINITION) {
        super(message);
        this.name = 'SkillError';
        this.code = code;
    }
}

export function isSkillName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_RE.test(name);
}

export function normalizeSkillName(name) {
    const raw = String(name ?? '').trim().toLowerCase();
    if (isSkillName(raw)) return raw;
    const cleaned = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (isSkillName(cleaned)) return cleaned;
    throw new SkillError(`非法技能名 "${String(name)}"（需为小写字母/数字/连字符，字母或数字开头，≤${SKILL_NAME_MAX_LENGTH} 字符）`, SKILL_ERROR_CODES.INVALID_NAME);
}

function clampDescription(text, maxLength) {
    const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, Math.max(3, maxLength - 3))}...`;
}

function deriveDescriptionFromBody(body) {
    const first = String(body || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '';
    return clampDescription(first.replace(/[*_`>]/g, ''), 160);
}

function parseBool(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

/**
 * 解析极简 SKILL.md frontmatter（--- 包裹的 name/description/title/provider/model_invokable/user_invokable）。
 * 不引入 YAML 依赖；仅支持单行标量值。
 */
export function parseSkillFrontmatter(markdown, fallbackName = '') {
    const text = String(markdown ?? '');
    const meta = {};
    let body = text;
    const trimmed = text.replace(/^\uFEFF/, '').trimStart();
    if (trimmed.startsWith('---')) {
        const afterOpen = trimmed.slice(3);
        const closeMatch = afterOpen.match(/\r?\n---[ \t]*(?:\r?\n|$)/);
        if (closeMatch && closeMatch.index !== undefined) {
            const block = afterOpen.slice(0, closeMatch.index);
            body = afterOpen.slice(closeMatch.index + closeMatch[0].length);
            for (const line of block.split(/\r?\n/)) {
                const m = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)\s*$/);
                if (!m) continue;
                let val = m[2].trim();
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                    val = val.slice(1, -1);
                }
                meta[m[1]] = val;
            }
        }
    }
    const name = normalizeSkillName(meta.name || fallbackName);
    const content = body.trim();
    if (!content) throw new SkillError(`技能 "${name}" 正文为空`, SKILL_ERROR_CODES.INVALID_DEFINITION);
    const description = String(meta.description || '').trim() || deriveDescriptionFromBody(content);
    if (!description) throw new SkillError(`技能 "${name}" 缺少 description`, SKILL_ERROR_CODES.INVALID_DEFINITION);
    return {
        name,
        title: String(meta.title || '').trim(),
        description,
        content,
        provider: String(meta.provider || '').trim(),
        modelInvocable: parseBool(meta.model_invokable, true),
        userInvocable: parseBool(meta.user_invokable, false),
    };
}

/**
 * 归一化技能输入：字符串走 frontmatter 解析；对象接受 name/description/content|body/
 * provider/source/modelInvocable/userInvocable/title。返回标准记录。
 */
export function normalizeSkill(input, meta = {}) {
    if (typeof input === 'string') {
        const parsed = parseSkillFrontmatter(input, meta.name || '');
        return {
            name: parsed.name,
            title: parsed.title || '',
            description: parsed.description,
            content: parsed.content,
            provider: parsed.provider || meta.provider || 'custom',
            source: meta.source || 'runtime',
            modelInvocable: parsed.modelInvocable,
            userInvocable: parsed.userInvocable,
        };
    }
    if (!input || typeof input !== 'object') {
        throw new SkillError('技能定义必须是字符串或对象', SKILL_ERROR_CODES.INVALID_DEFINITION);
    }
    const name = normalizeSkillName(input.name || meta.name);
    const content = String(input.content ?? input.body ?? '').trim();
    if (!content) throw new SkillError(`技能 "${name}" 缺少 content/body`, SKILL_ERROR_CODES.INVALID_DEFINITION);
    const description = String(input.description || '').trim() || deriveDescriptionFromBody(content);
    if (!description) throw new SkillError(`技能 "${name}" 缺少 description`, SKILL_ERROR_CODES.INVALID_DEFINITION);
    return {
        name,
        title: String(input.title || '').trim(),
        description,
        content,
        provider: String(input.provider || meta.provider || 'custom'),
        source: String(input.source || meta.source || 'runtime'),
        modelInvocable: input.modelInvocable !== false,
        userInvocable: input.userInvocable === true,
    };
}

export function projectSkillSummary(skill, maxLength = DEFAULT_CATALOG_DESC_MAX) {
    return {
        name: skill.name,
        description: clampDescription(skill.description, maxLength),
        provider: skill.provider,
        source: skill.source,
        modelInvocable: skill.modelInvocable !== false,
        userInvocable: skill.userInvocable === true,
    };
}

export function renderSkillCatalog(skills, maxLength = DEFAULT_CATALOG_DESC_MAX) {
    const list = Array.isArray(skills) ? skills : [];
    if (!list.length) return '';
    const lines = list.map((s) => `- \`${s.name}\`: ${clampDescription(s.description, maxLength)}`);
    return [
        '【可用技能目录】以下仅为技能名称与简介（渐进披露）。当任务明确匹配某技能，或用户直接点名某技能时，',
        '必须先调用 skill 工具（参数 name=精确技能名）加载完整指令，再严格按其正文执行；不要仅凭简介臆测技能细节。',
        '<available_skills>',
        ...lines,
        '</available_skills>',
        '加载后遵循该技能的全部规范；若技能要求调用其他工具，按其指引使用。',
    ].join('\n');
}

function escapeAttr(value) {
    return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function renderSkillContent(skill) {
    return [
        `<skill_content name="${escapeAttr(skill.name)}">`,
        '<skill_instructions>',
        String(skill.content || ''),
        '</skill_instructions>',
        '</skill_content>',
    ].join('\n');
}

export class SkillService {
    constructor(ctx, config = {}) {
        this.ctx = ctx;
        this.config = {
            enabled: config.enabled !== false,
            catalog: config.catalog !== false,
            catalogDescriptionMaxLength: Number.isInteger(config.catalogDescriptionMaxLength) && config.catalogDescriptionMaxLength >= 3
                ? config.catalogDescriptionMaxLength
                : DEFAULT_CATALOG_DESC_MAX,
            builtin: config.builtin !== false,
            settingsSkills: Array.isArray(config.settingsSkills) ? config.settingsSkills : [],
        };
        this.base = new Map(); // builtin + settings（configure 可重建）
        this.runtime = new Map(); // register() 运行时技能（configure 不丢）
        ctx.service('skills', this);
        this._reloadBase();
        this.syncCatalog();
    }

    configure(patch = {}) {
        let baseChanged = false;
        if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
        if (typeof patch.catalog === 'boolean') this.config.catalog = patch.catalog;
        if (Number.isInteger(patch.catalogDescriptionMaxLength) && patch.catalogDescriptionMaxLength >= 3) {
            this.config.catalogDescriptionMaxLength = patch.catalogDescriptionMaxLength;
        }
        if (typeof patch.builtin === 'boolean') {
            this.config.builtin = patch.builtin;
            baseChanged = true;
        }
        if (Array.isArray(patch.settingsSkills)) {
            this.config.settingsSkills = patch.settingsSkills;
            baseChanged = true;
        }
        if (baseChanged) this._reloadBase();
        this.syncCatalog();
        return this.config;
    }

    _reloadBase() {
        this.base.clear();
        if (this.config.builtin) {
            for (const skill of BUILTIN_SKILLS) {
                try {
                    this.base.set(skill.name, normalizeSkill(skill, { provider: 'builtin', source: 'builtin' }));
                } catch (err) {
                    this.ctx.logger?.warn?.(`内置技能 ${skill?.name} 解析失败：`, err.message);
                }
            }
        }
        for (const raw of this.config.settingsSkills) {
            try {
                const rec = normalizeSkill(raw, { provider: 'settings', source: 'settings' });
                this.base.set(rec.name, rec);
            } catch (err) {
                this.ctx.logger?.warn?.('设置技能解析失败：', err.message);
            }
        }
    }

    _all() {
        const merged = new Map(this.base);
        for (const [name, skill] of this.runtime) merged.set(name, skill); // runtime 同名覆盖 base
        return merged;
    }

    /** 运行时注册/覆盖技能；返回注销函数。 */
    register(input) {
        const rec = normalizeSkill(input, { provider: 'runtime', source: 'runtime' });
        this.runtime.set(rec.name, rec);
        this.syncCatalog();
        return () => {
            if (this.runtime.get(rec.name) === rec) {
                this.runtime.delete(rec.name);
                this.syncCatalog();
            }
        };
    }

    unregister(name) {
        const ok = this.runtime.delete(name);
        if (ok) this.syncCatalog();
        return ok;
    }

    list({ modelInvocableOnly = true } = {}) {
        return [...this._all().values()]
            .filter((s) => !modelInvocableOnly || s.modelInvocable !== false)
            .map((s) => projectSkillSummary(s, this.config.catalogDescriptionMaxLength))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    get(name) {
        if (!isSkillName(name)) return undefined;
        return this._all().get(name) || undefined;
    }

    /** 加载完整技能；禁用/非法/未知/不可模型调用均抛 SkillError（带 code）。 */
    load(name) {
        if (!this.config.enabled) throw new SkillError('技能系统已禁用', SKILL_ERROR_CODES.DISABLED);
        if (!isSkillName(name)) throw new SkillError(`非法技能名 "${name}"`, SKILL_ERROR_CODES.INVALID_NAME);
        const skill = this._all().get(name);
        if (!skill) throw new SkillError(`技能 "${name}" 不存在或不可用`, SKILL_ERROR_CODES.NOT_FOUND);
        if (skill.modelInvocable === false) throw new SkillError(`技能 "${name}" 不允许模型调用`, SKILL_ERROR_CODES.NOT_MODEL_INVOCABLE);
        this.ctx.emit?.(SKILL_EVENTS.SKILL_LOADED, { name: skill.name, provider: skill.provider });
        return { name: skill.name, provider: skill.provider, content: skill.content, rendered: renderSkillContent(skill) };
    }

    snapshot() {
        return { skills: this.list({ modelInvocableOnly: true }), complete: true };
    }

    /** 按当前技能集合同步系统提示目录段（全局单例 section；本仓单 Context 即全部 agent 作用域）。 */
    syncCatalog() {
        const promptSvc = this.ctx.getService?.('systemPrompt');
        if (!promptSvc) return;
        if (!this.config.enabled || !this.config.catalog) {
            promptSvc.remove(SKILL_CATALOG_SECTION);
            return;
        }
        const skills = this.list({ modelInvocableOnly: true });
        if (!skills.length) {
            promptSvc.remove(SKILL_CATALOG_SECTION);
            return;
        }
        promptSvc.section({
            name: SKILL_CATALOG_SECTION,
            order: SKILL_CATALOG_ORDER,
            text: renderSkillCatalog(skills, this.config.catalogDescriptionMaxLength),
        });
    }
}

export function skillPlugin(ctx, config) {
    return new SkillService(ctx, config);
}
