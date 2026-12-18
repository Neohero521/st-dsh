// src/dsh/feedback.js
// 助手消息反馈（语义参考 dsh ui-message-feedback：Like/Dislike + 分类弹窗 + 持久化，MIT 精简移植）。
//
// 纯状态机 + 可选 storage（浏览器 localStorage / 测试内存后端），不碰 DOM。
// 按会话隔离：st-dsh:feedback:<sessionId> -> { [seq]: FeedbackRecord }
// FeedbackRecord: { rating: 'positive'|'negative', category: string, detail: string,
//                    content: string（被反馈助手消息摘要，便于离线查看）, updatedAt: number }
//
// 行为契约（对齐官方 MessageFeedbackActions）：
//   - 未反馈时点赞/踩：打开反馈弹窗，提交后才落库；
//   - 已反馈且再次点击同一评级：取消（retract）；
//   - 点另一评级：切换评级并重新打开弹窗（保留旧详情可覆盖）；
//   - 分类为固定枚举（对齐官方 zh 分类），detail 可选，长度受限。

export const FEEDBACK_STORAGE_PREFIX = 'st-dsh:feedback:';
export const FEEDBACK_DETAIL_MAX = 2000;

// 对齐官方 feedback 分类（中文 key 即展示文案，纯浏览器扩展不引入 i18n 包）。
export const FEEDBACK_CATEGORIES = Object.freeze([
    { id: 'task-result', label: '任务结果' },
    { id: 'instruction-following', label: '指令理解与遵循' },
    { id: 'product-interaction', label: '产品功能与交互' },
    { id: 'service-stability', label: '稳定性和速度' },
    { id: 'resource-cost', label: '资源使用与费用' },
    { id: 'security-privacy-permission', label: '安全隐私与权限' },
    { id: 'other', label: '其他' },
]);

export const FEEDBACK_RATINGS = Object.freeze({ POSITIVE: 'positive', NEGATIVE: 'negative' });

function storageKeyFor(sessionId) {
    return `${FEEDBACK_STORAGE_PREFIX}${sessionId}`;
}

function clampDetail(text) {
    return String(text ?? '').slice(0, FEEDBACK_DETAIL_MAX);
}

function normalizeRecord(raw, seq) {
    if (!raw || typeof raw !== 'object') return null;
    const rating = raw.rating === FEEDBACK_RATINGS.POSITIVE || raw.rating === FEEDBACK_RATINGS.NEGATIVE ? raw.rating : null;
    if (!rating) return null;
    return {
        seq: Number(seq),
        rating,
        category: typeof raw.category === 'string' ? raw.category : '',
        detail: clampDetail(raw.detail || ''),
        content: typeof raw.content === 'string' ? raw.content : '',
        updatedAt: Number(raw.updatedAt) || Date.now(),
    };
}

/**
 * 创建按会话隔离的反馈仓库。
 * @param {{storage?:{get:(k:string)=>string|null,set:(k:string,v:string)=>void,remove?:(k:string)=>void}, now?:()=>number}} [opts]
 */
export function createFeedbackStore({ storage = null, now = () => Date.now() } = {}) {
    // sessionId -> Map<seq, record>
    const bySession = new Map();
    let activeSessionId = null;

    function load(sessionId) {
        if (!sessionId) return new Map();
        if (bySession.has(sessionId)) return bySession.get(sessionId);
        const map = new Map();
        if (storage) {
            try {
                const raw = storage.get(storageKeyFor(sessionId));
                const obj = raw ? JSON.parse(raw) : {};
                if (obj && typeof obj === 'object') {
                    for (const [k, v] of Object.entries(obj)) {
                        const rec = normalizeRecord(v, k);
                        if (rec) map.set(rec.seq, rec);
                    }
                }
            } catch { /* 损坏数据忽略 */ }
        }
        bySession.set(sessionId, map);
        return map;
    }

    function persist(sessionId) {
        if (!storage || !sessionId) return;
        const map = bySession.get(sessionId);
        if (!map) return;
        const obj = {};
        for (const [seq, rec] of map.entries()) obj[String(seq)] = rec;
        try { storage.set(storageKeyFor(sessionId), JSON.stringify(obj)); } catch { /* 容量静默 */ }
    }

    function setActive(sessionId) {
        activeSessionId = sessionId || null;
        if (activeSessionId) load(activeSessionId);
        return activeSessionId;
    }

    /** 读取某条反馈（无则 null）。 */
    function get(sessionId, seq) {
        const sid = sessionId || activeSessionId;
        if (!sid || seq == null) return null;
        return load(sid).get(Number(seq)) || null;
    }

    /** 列出当前会话全部反馈（按 seq 升序）。 */
    function list(sessionId = activeSessionId) {
        const map = load(sessionId);
        return [...map.values()].sort((a, b) => a.seq - b.seq);
    }

    /**
     * 提交/覆盖一条反馈。
     * @returns {{ok:true, record:object}|{ok:false,error:string}}
     */
    function submit(sessionId, seq, { rating, category = '', detail = '', content = '' } = {}) {
        const sid = sessionId || activeSessionId;
        if (!sid) return { ok: false, error: 'no-session' };
        if (seq == null || Number.isNaN(Number(seq))) return { ok: false, error: 'bad-seq' };
        if (rating !== FEEDBACK_RATINGS.POSITIVE && rating !== FEEDBACK_RATINGS.NEGATIVE) {
            return { ok: false, error: 'bad-rating' };
        }
        const cat = String(category || '');
        if (cat && !FEEDBACK_CATEGORIES.some((c) => c.id === cat)) {
            return { ok: false, error: 'bad-category' };
        }
        const map = load(sid);
        const record = {
            seq: Number(seq),
            rating,
            category: cat,
            detail: clampDetail(detail),
            content: String(content || '').slice(0, 4000),
            updatedAt: now(),
        };
        map.set(record.seq, record);
        persist(sid);
        return { ok: true, record: { ...record } };
    }

    /** 取消某条反馈；返回是否命中。 */
    function retract(sessionId, seq) {
        const sid = sessionId || activeSessionId;
        if (!sid || seq == null) return false;
        const map = load(sid);
        const existed = map.delete(Number(seq));
        if (existed) persist(sid);
        return existed;
    }

    /** 清空某会话反馈（删除存储）。 */
    function clear(sessionId = activeSessionId) {
        const sid = sessionId || activeSessionId;
        if (!sid) return 0;
        const map = load(sid);
        const n = map.size;
        map.clear();
        if (storage) { try { storage.remove?.(storageKeyFor(sid)); } catch { /* ignore */ } }
        return n;
    }

    return {
        setActive,
        get,
        list,
        submit,
        retract,
        clear,
        get activeSessionId() { return activeSessionId; },
    };
}

/** 反馈分类 id -> 中文标签（供 UI 渲染）。 */
export function feedbackCategoryLabel(id) {
    return FEEDBACK_CATEGORIES.find((c) => c.id === id)?.label || '';
}
