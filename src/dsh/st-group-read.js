// src/dsh/st-group-read.js
// v0.26.0 群聊（Group Chat）配置结构化读写纯函数层。
// 官方事实（ST 1.19，src/endpoints/groups.js + public/scripts/group-chats.js）：
//  - 读：POST /api/groups/all 实时扫描 data/<user>/groups/*.json，每个群补
//        date_added/create_date/date_last_chat/chat_size（stat 派生，非持久化）。
//  - 建：POST /api/groups/create，服务端 id=String(Date.now())，仅挑固定字段白名单
//        （name/members/avatar_url/allow_self_responses/activation_strategy/generation_mode/
//         disabled_members/fav/chat_id/chats/auto_mode_delay/generation_mode_join_prefix/suffix），
//        chat_id 默认 id、chats 默认 [id]，返回完整 metadata。
//  - 改：POST /api/groups/edit，**整个 request.body 原样覆盖写 <id>.json**（无字段白名单、
//        无服务端 merge），故插件必须先 /all 取 existing 全量 merge 后整体提交，否则丢
//        chats/chat_id/fav 等键。
//  - 删：POST /api/groups/delete {id}，先读群 json 遍历 group.chats 删除对应
//        data/<user>/groupChats/<chat>.jsonl，再删群 json；文件不存在也返回 {ok:true}。
//  - 枚举：activation_strategy NATURAL=0/LIST=1/MANUAL=2/POOLED=3；
//          generation_mode SWAP=0/APPEND=1/APPEND_DISABLED=2；auto_mode_delay 默认 5 秒。
//  - members/disabled_members 均为角色 avatar 文件名数组（旧格式曾存角色名，客户端 getGroups 会迁移）。
// 安全：chats/chat_id 属高危关联键（/delete 会按 chats 删群聊 jsonl），v0.26 不开放工具写，
//       update 时原样保留 existing 值；仅开放群配置白名单字段。

export const GROUP_ACTIVATION_STRATEGY = {
    NATURAL: 0,
    LIST: 1,
    MANUAL: 2,
    POOLED: 3,
};

export const GROUP_GENERATION_MODE = {
    SWAP: 0,
    APPEND: 1,
    APPEND_DISABLED: 2,
};

export const GROUP_ACTIVATION_LABELS = {
    0: '自然顺序',
    1: '按成员列表',
    2: '手动激活',
    3: '池化激活',
};

export const GROUP_GENERATION_LABELS = {
    0: '轮流交换（SWAP）',
    1: '追加合并（APPEND）',
    2: '追加含禁用成员（APPEND_DISABLED）',
};

// /all 端点用文件 stat 临时挂载的派生键，写回 /edit 前剔除（每次 /all 重新计算，不应持久化）。
export const GROUP_DERIVED_KEYS = ['date_added', 'create_date', 'date_last_chat', 'chat_size'];

// 工具允许写的群配置字段（chats/chat_id 故意不在内，避免误删群聊文件）。
export const GROUP_WRITABLE_FIELDS = [
    'name',
    'members',
    'avatar_url',
    'allow_self_responses',
    'activation_strategy',
    'generation_mode',
    'disabled_members',
    'fav',
    'auto_mode_delay',
    'generation_mode_join_prefix',
    'generation_mode_join_suffix',
];

const GROUP_ID_MAX = 64;
const GROUP_NAME_MAX = 100;
const GROUP_MEMBERS_MAX = 200;
const GROUP_AVATAR_MAX = 500;
const GROUP_JOIN_MAX = 2000;
const GROUP_DELAY_MIN = 1;
const GROUP_DELAY_MAX = 3600;

function fail(error, message) {
    return { ok: false, error, message };
}

function asBool(value, dflt) {
    if (value === true || value === 1 || value === 'true') return true;
    if (value === false || value === 0 || value === 'false') return false;
    return dflt;
}

/** 群 id：服务端为 Date.now() 数字串，客户端旧数据可能是 number；统一字符串化并防路径穿越。 */
export function normalizeGroupId(value) {
    if (value === undefined || value === null) return fail('GROUP_ID_REQUIRED', '缺少群 id。');
    const id = String(value).trim();
    if (!id) return fail('GROUP_ID_REQUIRED', '群 id 不能为空。');
    if (id.length > GROUP_ID_MAX) return fail('GROUP_ID_INVALID', `群 id 最长 ${GROUP_ID_MAX} 字符。`);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
        return fail('GROUP_ID_INVALID', '群 id 只能包含字母、数字、下划线与连字符（防止路径穿越）。');
    }
    return { ok: true, id };
}

/** 群名（文件名用 id 而非 name，故 name 允许中文/空格/标点，仅拒控制字符与超长）。 */
export function normalizeGroupName(value, { required = true } = {}) {
    if (value === undefined || value === null || value === '') {
        if (required) return fail('GROUP_NAME_REQUIRED', '缺少群名 name。');
        return { ok: true, name: '' };
    }
    if (typeof value !== 'string') return fail('GROUP_NAME_INVALID', '群名必须是字符串。');
    const name = value.trim();
    if (!name) {
        if (required) return fail('GROUP_NAME_REQUIRED', '群名不能为空。');
        return { ok: true, name: '' };
    }
    if (name.length > GROUP_NAME_MAX) return fail('GROUP_NAME_TOO_LONG', `群名最长 ${GROUP_NAME_MAX} 字符，当前 ${name.length}。`);
    if (/[\x00-\x1f\x7f]/.test(name)) return fail('GROUP_NAME_INVALID', '群名不能包含控制字符。');
    return { ok: true, name };
}

/**
 * 归一化成员数组（avatar 文件名数组）。
 * 接受字符串（角色名或 avatar 文件名）或 {name,avatar} 对象；
 * 提供 characters（[{name,avatar}]）时把精确匹配的角色名解析为 avatar，未命中按 avatar 原样保留。
 * 去空、去重（保序）、限长。
 */
export function normalizeGroupMembers(input, { characters = [] } = {}) {
    if (input === undefined || input === null) return { ok: true, members: [], resolvedCount: 0, unresolved: [] };
    if (!Array.isArray(input)) return fail('GROUP_MEMBERS_INVALID', 'members 必须是数组（avatar 文件名或角色名列表）。');

    const nameToAvatar = new Map();
    if (Array.isArray(characters)) {
        for (const c of characters) {
            if (c && typeof c.name === 'string' && typeof c.avatar === 'string' && c.avatar) {
                nameToAvatar.set(c.name, c.avatar);
            }
        }
    }

    const members = [];
    const seen = new Set();
    const unresolved = [];
    let resolvedCount = 0;

    for (const raw of input) {
        let token = null;
        if (typeof raw === 'string') {
            token = raw.trim();
        } else if (raw && typeof raw === 'object') {
            const avatar = typeof raw.avatar === 'string' ? raw.avatar.trim() : '';
            const name = typeof raw.name === 'string' ? raw.name.trim() : '';
            token = avatar || name;
        }
        if (!token) continue;

        let avatar = token;
        const resolved = nameToAvatar.has(token);
        if (resolved) {
            avatar = nameToAvatar.get(token);
        } else if (!/\.[A-Za-z0-9]{1,8}$/.test(token)) {
            // 既不是已知角色名、又不像带扩展名的 avatar 文件名：保留但记录为未解析（仅提示，不报错）。
            unresolved.push(token);
        }

        if (seen.has(avatar)) continue;
        seen.add(avatar);
        members.push(avatar);
        if (resolved) resolvedCount += 1;
    }

    if (members.length > GROUP_MEMBERS_MAX) {
        return fail('GROUP_MEMBERS_TOO_MANY', `群成员最多 ${GROUP_MEMBERS_MAX} 个，当前 ${members.length}。`);
    }
    return { ok: true, members, resolvedCount, unresolved };
}

/** 激活策略：数字 0-3 或名称（NATURAL/LIST/MANUAL/POOLED，大小写不敏感）。 */
export function normalizeActivationStrategy(value) {
    if (value === undefined || value === null || value === '') return { ok: true, value: GROUP_ACTIVATION_STRATEGY.NATURAL };
    if (typeof value === 'number' && Number.isInteger(value)) {
        if (value < 0 || value > 3) return fail('GROUP_FIELD_INVALID', 'activation_strategy 必须是 0-3（NATURAL/LIST/MANUAL/POOLED）。');
        return { ok: true, value };
    }
    if (typeof value === 'string') {
        const key = value.trim().toUpperCase();
        if (/^[0-3]$/.test(key)) return { ok: true, value: Number(key) };
        if (Object.prototype.hasOwnProperty.call(GROUP_ACTIVATION_STRATEGY, key)) {
            return { ok: true, value: GROUP_ACTIVATION_STRATEGY[key] };
        }
    }
    return fail('GROUP_FIELD_INVALID', 'activation_strategy 必须是 0-3 或 NATURAL/LIST/MANUAL/POOLED。');
}

/** 生成模式：数字 0-2 或名称（SWAP/APPEND/APPEND_DISABLED）。 */
export function normalizeGenerationMode(value) {
    if (value === undefined || value === null || value === '') return { ok: true, value: GROUP_GENERATION_MODE.SWAP };
    if (typeof value === 'number' && Number.isInteger(value)) {
        if (value < 0 || value > 2) return fail('GROUP_FIELD_INVALID', 'generation_mode 必须是 0-2（SWAP/APPEND/APPEND_DISABLED）。');
        return { ok: true, value };
    }
    if (typeof value === 'string') {
        const key = value.trim().toUpperCase();
        if (/^[0-2]$/.test(key)) return { ok: true, value: Number(key) };
        if (Object.prototype.hasOwnProperty.call(GROUP_GENERATION_MODE, key)) {
            return { ok: true, value: GROUP_GENERATION_MODE[key] };
        }
    }
    return fail('GROUP_FIELD_INVALID', 'generation_mode 必须是 0-2 或 SWAP/APPEND/APPEND_DISABLED。');
}

/** 自动模式延迟（秒）：1-3600 整数，默认 5。 */
export function normalizeAutoModeDelay(value) {
    if (value === undefined || value === null || value === '') return { ok: true, value: 5 };
    const n = Number(value);
    if (!Number.isFinite(n)) return fail('GROUP_FIELD_INVALID', 'auto_mode_delay 必须是数字（秒）。');
    const rounded = Math.round(n);
    if (rounded < GROUP_DELAY_MIN || rounded > GROUP_DELAY_MAX) {
        return fail('GROUP_FIELD_INVALID', `auto_mode_delay 需在 ${GROUP_DELAY_MIN}-${GROUP_DELAY_MAX} 秒之间。`);
    }
    return { ok: true, value: rounded };
}

/** 群头像 URL/相对路径：允许空串、http(s)、/相对路径、data URI；拒控制字符与超长。 */
export function normalizeAvatarUrl(value) {
    if (value === undefined || value === null) return { ok: true, value: '' };
    if (typeof value !== 'string') return fail('GROUP_FIELD_INVALID', 'avatar_url 必须是字符串。');
    const url = value.trim();
    if (url.length > GROUP_AVATAR_MAX) return fail('GROUP_FIELD_INVALID', `avatar_url 最长 ${GROUP_AVATAR_MAX} 字符。`);
    if (/[\x00-\x1f\x7f]/.test(url)) return fail('GROUP_FIELD_INVALID', 'avatar_url 含控制字符。');
    return { ok: true, value: url };
}

/** 追加前缀/后缀模板（允许换行制表，仅拒其余控制字符）。 */
export function normalizeJoinTemplate(value, fieldLabel) {
    if (value === undefined || value === null) return { ok: true, value: '' };
    if (typeof value !== 'string') return fail('GROUP_FIELD_INVALID', `${fieldLabel} 必须是字符串。`);
    if (value.length > GROUP_JOIN_MAX) return fail('GROUP_FIELD_INVALID', `${fieldLabel} 最长 ${GROUP_JOIN_MAX} 字符。`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return fail('GROUP_FIELD_INVALID', `${fieldLabel} 含非法控制字符。`);
    return { ok: true, value };
}

/**
 * 构造 /api/groups/create 请求体（严格对齐服务端白名单；id/chat_id/chats 由服务端生成）。
 * @param {object} input 工具参数
 * @param {{characters?:Array}} ctx 宿主上下文（角色列表用于成员名解析）
 */
export function buildGroupCreate(input = {}, { characters = [] } = {}) {
    const nameNorm = normalizeGroupName(input.name, { required: false });
    if (!nameNorm.ok) return nameNorm;

    const membersNorm = normalizeGroupMembers(input.members, { characters });
    if (!membersNorm.ok) return membersNorm;

    const disabledNorm = normalizeGroupMembers(input.disabled_members, { characters });
    if (!disabledNorm.ok) return disabledNorm;

    const activation = normalizeActivationStrategy(input.activation_strategy);
    if (!activation.ok) return activation;
    const generation = normalizeGenerationMode(input.generation_mode);
    if (!generation.ok) return generation;
    const delay = normalizeAutoModeDelay(input.auto_mode_delay);
    if (!delay.ok) return delay;
    const avatar = normalizeAvatarUrl(input.avatar_url);
    if (!avatar.ok) return avatar;
    const prefix = normalizeJoinTemplate(input.generation_mode_join_prefix, 'generation_mode_join_prefix');
    if (!prefix.ok) return prefix;
    const suffix = normalizeJoinTemplate(input.generation_mode_join_suffix, 'generation_mode_join_suffix');
    if (!suffix.ok) return suffix;

    const group = {
        name: nameNorm.name || 'New Group',
        members: membersNorm.members,
        avatar_url: avatar.value,
        allow_self_responses: asBool(input.allow_self_responses, false),
        activation_strategy: activation.value,
        generation_mode: generation.value,
        disabled_members: disabledNorm.members,
        fav: asBool(input.fav, false),
        auto_mode_delay: delay.value,
        generation_mode_join_prefix: prefix.value,
        generation_mode_join_suffix: suffix.value,
    };
    return {
        ok: true,
        group,
        resolvedCount: membersNorm.resolvedCount + disabledNorm.resolvedCount,
        unresolved: [...membersNorm.unresolved, ...disabledNorm.unresolved],
    };
}

function sameScalar(a, b) {
    if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
    if (typeof a === 'boolean' || typeof b === 'boolean') return !!a === !!b;
    return String(a ?? '') === String(b ?? '');
}

function mergeMemberList(oldList, incoming, op, { characters = [] } = {}) {
    const oldArr = Array.isArray(oldList) ? oldList.map((x) => String(x)) : [];
    const norm = normalizeGroupMembers(incoming, { characters });
    if (!norm.ok) return norm;
    const incomingArr = norm.members;

    if (op === 'add') {
        const merged = [...oldArr];
        const seen = new Set(merged);
        let added = 0;
        for (const m of incomingArr) {
            if (!seen.has(m)) { seen.add(m); merged.push(m); added += 1; }
        }
        return { ok: true, members: merged, added, removed: 0, resolvedCount: norm.resolvedCount };
    }
    if (op === 'remove') {
        const removeSet = new Set(incomingArr);
        const kept = oldArr.filter((m) => !removeSet.has(m));
        return { ok: true, members: kept, added: 0, removed: oldArr.length - kept.length, resolvedCount: norm.resolvedCount };
    }
    // replace（默认）
    const oldSet = new Set(oldArr);
    const newSet = new Set(incomingArr);
    const added = incomingArr.filter((m) => !oldSet.has(m)).length;
    const removed = oldArr.filter((m) => !newSet.has(m)).length;
    return { ok: true, members: incomingArr, added, removed, resolvedCount: norm.resolvedCount };
}

/**
 * 基于 /all 取到的 existing 全量群对象做部分更新合并，产出可整体 POST /api/groups/edit 的 body。
 * 关键：保留 chats/chat_id 及其余未开放键（整覆盖写），仅覆盖白名单字段；剔除 stat 派生键。
 * @param {object} existing /all 中的完整群对象
 * @param {object} patch 工具参数（仅显式提供的字段参与覆盖）
 * @param {{characters?:Array, memberOp?:string, disabledOp?:string}} ctx
 */
export function mergeGroupUpdate(existing, patch = {}, { characters = [], memberOp = 'replace', disabledOp = 'replace' } = {}) {
    if (!existing || typeof existing !== 'object') return fail('GROUP_NOT_FOUND', '缺少待更新的群对象。');
    const idNorm = normalizeGroupId(existing.id);
    if (!idNorm.ok) return idNorm;

    // 以 existing 为基底（整覆盖安全），剔除 /all 派生 stat 键。
    const base = { ...existing };
    for (const k of GROUP_DERIVED_KEYS) delete base[k];
    base.id = idNorm.id;

    const changes = { fields: [], membersAdded: 0, membersRemoved: 0, disabledAdded: 0, disabledRemoved: 0, ignored: [] };

    // chats/chat_id 属高危关联键，工具不开放写：即使 patch 携带也忽略并提示。
    for (const guarded of ['chats', 'chat_id']) {
        if (Object.prototype.hasOwnProperty.call(patch, guarded)) changes.ignored.push(guarded);
    }

    const applyScalar = (field, normalized, compare = true) => {
        if (!Object.prototype.hasOwnProperty.call(patch, field)) return;
        const next = normalized.value;
        if (compare && sameScalar(base[field], next)) return;
        base[field] = next;
        changes.fields.push(field);
    };

    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
        const n = normalizeGroupName(patch.name, { required: true });
        if (!n.ok) return n;
        applyScalar('name', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'avatar_url')) {
        const n = normalizeAvatarUrl(patch.avatar_url);
        if (!n.ok) return n;
        applyScalar('avatar_url', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'allow_self_responses')) {
        const next = asBool(patch.allow_self_responses, !!base.allow_self_responses);
        if (!!base.allow_self_responses !== next) { base.allow_self_responses = next; changes.fields.push('allow_self_responses'); }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'activation_strategy')) {
        const n = normalizeActivationStrategy(patch.activation_strategy);
        if (!n.ok) return n;
        applyScalar('activation_strategy', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'generation_mode')) {
        const n = normalizeGenerationMode(patch.generation_mode);
        if (!n.ok) return n;
        applyScalar('generation_mode', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fav')) {
        const next = asBool(patch.fav, !!base.fav);
        if (!!base.fav !== next) { base.fav = next; changes.fields.push('fav'); }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'auto_mode_delay')) {
        const n = normalizeAutoModeDelay(patch.auto_mode_delay);
        if (!n.ok) return n;
        applyScalar('auto_mode_delay', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'generation_mode_join_prefix')) {
        const n = normalizeJoinTemplate(patch.generation_mode_join_prefix, 'generation_mode_join_prefix');
        if (!n.ok) return n;
        applyScalar('generation_mode_join_prefix', n);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'generation_mode_join_suffix')) {
        const n = normalizeJoinTemplate(patch.generation_mode_join_suffix, 'generation_mode_join_suffix');
        if (!n.ok) return n;
        applyScalar('generation_mode_join_suffix', n);
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'members')) {
        const m = mergeMemberList(base.members, patch.members, memberOp, { characters });
        if (!m.ok) return m;
        base.members = m.members;
        changes.membersAdded = m.added;
        changes.membersRemoved = m.removed;
        if (m.added || m.removed) {
            if (!changes.fields.includes('members')) changes.fields.push('members');
        }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'disabled_members')) {
        const d = mergeMemberList(base.disabled_members, patch.disabled_members, disabledOp, { characters });
        if (!d.ok) return d;
        base.disabled_members = d.members;
        changes.disabledAdded = d.added;
        changes.disabledRemoved = d.removed;
        if (d.added || d.removed) {
            if (!changes.fields.includes('disabled_members')) changes.fields.push('disabled_members');
        }
    }

    const noop = changes.fields.length === 0 &&
        changes.membersAdded === 0 && changes.membersRemoved === 0 &&
        changes.disabledAdded === 0 && changes.disabledRemoved === 0;

    return { ok: true, group: base, changes, noop };
}

/** 列表摘要（不含完整条目，成员仅给 avatar 数组与计数）。 */
export function projectGroupSummary(g) {
    if (!g || typeof g !== 'object') return null;
    const activation = Number(g.activation_strategy ?? GROUP_ACTIVATION_STRATEGY.NATURAL);
    const generation = Number(g.generation_mode ?? GROUP_GENERATION_MODE.SWAP);
    return {
        id: String(g.id ?? ''),
        name: g.name ?? '',
        memberCount: Array.isArray(g.members) ? g.members.length : 0,
        disabledCount: Array.isArray(g.disabled_members) ? g.disabled_members.length : 0,
        activationStrategy: activation,
        activationLabel: GROUP_ACTIVATION_LABELS[activation] ?? `未知(${activation})`,
        generationMode: generation,
        generationLabel: GROUP_GENERATION_LABELS[generation] ?? `未知(${generation})`,
        fav: !!g.fav,
        allowSelfResponses: !!g.allow_self_responses,
        chatCount: Array.isArray(g.chats) ? g.chats.length : 0,
        chatSize: Number(g.chat_size ?? 0),
        dateLastChat: Number(g.date_last_chat ?? 0),
        avatarUrl: g.avatar_url ?? '',
        members: Array.isArray(g.members) ? g.members.map((m) => String(m)) : [],
    };
}

/** 单群全文投影（保留持久化字段，附加枚举标签与成员名解析）。 */
export function projectGroupFull(g, { characters = [] } = {}) {
    if (!g || typeof g !== 'object') return null;
    const activation = Number(g.activation_strategy ?? GROUP_ACTIVATION_STRATEGY.NATURAL);
    const generation = Number(g.generation_mode ?? GROUP_GENERATION_MODE.SWAP);
    const avatarToName = new Map();
    if (Array.isArray(characters)) {
        for (const c of characters) {
            if (c && typeof c.avatar === 'string' && typeof c.name === 'string') avatarToName.set(c.avatar, c.name);
        }
    }
    const resolveNames = (list) => (Array.isArray(list) ? list.map((m) => {
        const avatar = String(m);
        return { avatar, name: avatarToName.get(avatar) || avatar };
    }) : []);

    return {
        ...g,
        id: String(g.id ?? ''),
        activationStrategy: activation,
        activationLabel: GROUP_ACTIVATION_LABELS[activation] ?? `未知(${activation})`,
        generationMode: generation,
        generationLabel: GROUP_GENERATION_LABELS[generation] ?? `未知(${generation})`,
        members: Array.isArray(g.members) ? g.members.map((m) => String(m)) : [],
        disabled_members: Array.isArray(g.disabled_members) ? g.disabled_members.map((m) => String(m)) : [],
        memberNames: resolveNames(g.members),
        disabledMemberNames: resolveNames(g.disabled_members),
    };
}

/**
 * 定位群：id 精确优先（字符串化），否则按 name 精确；多同名返回 ambiguous。
 * @returns {{status:'found'|'not_found'|'ambiguous', group?:object, matches:number}}
 */
export function locateGroup(groups, idOrName) {
    const key = idOrName === undefined || idOrName === null ? '' : String(idOrName).trim();
    if (!key || !Array.isArray(groups)) return { status: 'not_found', matches: 0 };

    const byId = groups.find((g) => g && String(g.id) === key);
    if (byId) return { status: 'found', group: byId, matches: 1 };

    const byName = groups.filter((g) => g && g.name === key);
    if (byName.length === 1) return { status: 'found', group: byName[0], matches: 1 };
    if (byName.length > 1) return { status: 'ambiguous', matches: byName.length };
    return { status: 'not_found', matches: 0 };
}
