// src/dsh/queue.js
// 发送队列（语义参考 dsh ui-conversation/queue/QueueDock + agent inbox「next-turn」，MIT 精简移植）。
//
// 背景：生成进行中用户再次发送时，旧实现直接 return 静默丢弃。官方 dsh 会把消息放入
// 「下一轮收件箱」队列，当前 turn 结束后自动按序续跑，也可在 QueueDock 里删除/提前发送。
//
// 本模块是纯状态机（不碰 DOM、不依赖会话内核），便于 Node 单测：
//   - enqueue：入队一条待发消息，分配单调递增 id 与 createdAt；
//   - remove：删除指定项；moveToFront：提前发送（移到队首）；clear：清空；
//   - next：取出队首但不移除（peek），take：取出并移除；
//   - 可选 storage 持久化（浏览器 localStorage / 测试内存后端），刷新后队列不丢。
//
// 队列项结构：{ id, text, mentionBlocks, createdAt }
// 队列按会话隔离：createSendQueue({ storageKey, storage }) 内部维护 sessionId -> items。

export const QUEUE_STORAGE_PREFIX = 'st-dsh:queue:';

let queueSeq = 0;
function createQueueId() {
    queueSeq += 1;
    return `q_${Date.now().toString(36)}_${queueSeq.toString(36)}`;
}

function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const text = String(raw.text ?? '');
    if (!text.trim()) return null;
    return {
        id: String(raw.id || createQueueId()),
        text,
        mentionBlocks: Array.isArray(raw.mentionBlocks) ? raw.mentionBlocks : null,
        createdAt: Number(raw.createdAt) || Date.now(),
    };
}

/**
 * 创建按会话隔离的发送队列。
 * @param {{storageKey?:string, storage?:{get:(k:string)=>string|null,set:(k:string,v:string)=>void}, now?:()=>number}} [opts]
 */
export function createSendQueue({ storageKey = QUEUE_STORAGE_PREFIX, storage = null, now = () => Date.now() } = {}) {
    // sessionId -> 队列项数组（队首为下一条待发）
    const bySession = new Map();
    let activeSessionId = null;

    function storageKeyFor(sessionId) {
        return `${storageKey}${sessionId}`;
    }

    function persist(sessionId) {
        if (!storage || !sessionId) return;
        try {
            const items = bySession.get(sessionId) || [];
            storage.set(storageKeyFor(sessionId), JSON.stringify(items));
        } catch { /* 容量/隐私模式静默 */ }
    }

    function restore(sessionId) {
        if (!storage || !sessionId) return [];
        try {
            const raw = storage.get(storageKeyFor(sessionId));
            const arr = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(arr)) return [];
            return arr.map(normalizeItem).filter(Boolean);
        } catch {
            return [];
        }
    }

    function ensure(sessionId) {
        if (!sessionId) return null;
        if (!bySession.has(sessionId)) {
            bySession.set(sessionId, restore(sessionId));
        }
        return bySession.get(sessionId);
    }

    function setActive(sessionId) {
        activeSessionId = sessionId || null;
        if (activeSessionId) ensure(activeSessionId);
        return activeSessionId;
    }

    function list(sessionId = activeSessionId) {
        const items = ensure(sessionId);
        return items ? items.map((it) => ({ ...it })) : [];
    }

    function size(sessionId = activeSessionId) {
        return ensure(sessionId)?.length || 0;
    }

    /** 入队；返回新队列项（已规范化）。空文本返回 null。 */
    function enqueue(text, { mentionBlocks = null, sessionId = activeSessionId } = {}) {
        const sid = sessionId || activeSessionId;
        const items = ensure(sid);
        if (!items) return null;
        const item = normalizeItem({ id: createQueueId(), text, mentionBlocks, createdAt: now() });
        if (!item) return null;
        items.push(item);
        persist(sid);
        return { ...item };
    }

    /** 删除指定项；返回是否命中。 */
    function remove(id, { sessionId = activeSessionId } = {}) {
        const sid = sessionId || activeSessionId;
        const items = ensure(sid);
        if (!items) return false;
        const idx = items.findIndex((it) => it.id === id);
        if (idx === -1) return false;
        items.splice(idx, 1);
        persist(sid);
        return true;
    }

    /** 提前发送：把指定项移到队首；返回是否命中。 */
    function moveToFront(id, { sessionId = activeSessionId } = {}) {
        const sid = sessionId || activeSessionId;
        const items = ensure(sid);
        if (!items) return false;
        const idx = items.findIndex((it) => it.id === id);
        if (idx <= 0) return idx === 0;
        const [item] = items.splice(idx, 1);
        items.unshift(item);
        persist(sid);
        return true;
    }

    /** 清空指定会话队列；返回清除条数。 */
    function clear({ sessionId = activeSessionId } = {}) {
        const sid = sessionId || activeSessionId;
        const items = ensure(sid);
        if (!items) return 0;
        const n = items.length;
        items.length = 0;
        persist(sid);
        return n;
    }

    /** 查看队首（不移除）；空队列返回 null。 */
    function peek(sessionId = activeSessionId) {
        const items = ensure(sessionId);
        return items && items.length ? { ...items[0] } : null;
    }

    /** 取出并移除队首；空队列返回 null。 */
    function take(sessionId = activeSessionId) {
        const sid = sessionId || activeSessionId;
        const items = ensure(sid);
        if (!items || !items.length) return null;
        const item = items.shift();
        persist(sid);
        return { ...item };
    }

    /** 切换/删除会话时清理内存缓存（可选保留 storage，便于恢复）。 */
    function dropSession(sessionId, { removeStorage = false } = {}) {
        if (!sessionId) return;
        bySession.delete(sessionId);
        if (removeStorage && storage) {
            try { storage.remove(storageKeyFor(sessionId)); } catch { /* ignore */ }
        }
        if (activeSessionId === sessionId) activeSessionId = null;
    }

    return {
        setActive,
        list,
        size,
        enqueue,
        remove,
        moveToFront,
        clear,
        peek,
        take,
        dropSession,
        get activeSessionId() { return activeSessionId; },
    };
}
