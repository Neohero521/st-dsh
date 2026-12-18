// src/ui/draft-store.js
// 作曲家草稿持久化（语义参考 dsh ui-user-questions/draft-store + 会话级 composer 草稿，MIT 精简移植）。
//
// 纯状态机 + 可选 storage（浏览器 localStorage / 测试内存后端），不碰 DOM。
// 按会话隔离：st-dsh:draft:<sessionId> -> 草稿文本。
//   - save(sessionId, text)：立即写入内存缓存；debounce 内的连续输入合并为一次 storage 写；
//   - load(sessionId)：读取草稿（无则 ''）；
//   - clear(sessionId)：发送成功 / 会话删除时清除；
//   - setActive(sessionId)：切换会话时切换当前草稿槽位。
// 空文本不落盘（避免大量空键）；storage 不可用时静默降级为内存。

export const DRAFT_STORAGE_PREFIX = 'st-dsh:draft:';
const DEFAULT_DEBOUNCE_MS = 250;

function storageKeyFor(sessionId) {
    return `${DRAFT_STORAGE_PREFIX}${sessionId}`;
}

export function createDraftStore({ storage = null, debounceMs = DEFAULT_DEBOUNCE_MS, now = () => Date.now(), setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout } = {}) {
    // sessionId -> 草稿文本（内存权威值，storage 为持久镜像）
    const drafts = new Map();
    let activeSessionId = null;
    let timer = null;
    let pendingSessionId = null;

    function readFromStorage(sessionId) {
        if (!storage || !sessionId) return '';
        try {
            return String(storage.get(storageKeyFor(sessionId)) ?? '');
        } catch {
            return '';
        }
    }

    function writeStorage(sessionId, text) {
        if (!storage || !sessionId) return;
        try {
            if (text) storage.set(storageKeyFor(sessionId), text);
            else storage.remove?.(storageKeyFor(sessionId));
        } catch { /* 容量/隐私模式静默 */ }
    }

    function flush() {
        if (timer) { clearTimer(timer); timer = null; }
        if (pendingSessionId != null) {
            const sid = pendingSessionId;
            pendingSessionId = null;
            writeStorage(sid, drafts.get(sid) || '');
        }
    }

    function setActive(sessionId) {
        // 切换前先把旧会话待写草稿落盘
        flush();
        activeSessionId = sessionId || null;
        if (activeSessionId && !drafts.has(activeSessionId)) {
            drafts.set(activeSessionId, readFromStorage(activeSessionId));
        }
        return activeSessionId;
    }

    /** 保存草稿（内存立即更新，storage 防抖合并）。空串等价于清除。 */
    function save(sessionId, text) {
        const sid = sessionId || activeSessionId;
        if (!sid) return;
        const value = String(text ?? '');
        drafts.set(sid, value);
        if (timer) clearTimer(timer);
        pendingSessionId = sid;
        timer = setTimer(() => {
            timer = null;
            if (pendingSessionId != null) {
                const id = pendingSessionId;
                pendingSessionId = null;
                writeStorage(id, drafts.get(id) || '');
            }
        }, debounceMs);
    }

    /** 读取草稿（优先内存，其次 storage）。 */
    function load(sessionId = activeSessionId) {
        const sid = sessionId || activeSessionId;
        if (!sid) return '';
        if (drafts.has(sid)) return drafts.get(sid) || '';
        const value = readFromStorage(sid);
        drafts.set(sid, value);
        return value;
    }

    /** 立即清除某会话草稿（内存 + storage）。 */
    function clear(sessionId = activeSessionId) {
        const sid = sessionId || activeSessionId;
        if (!sid) return;
        if (pendingSessionId === sid) {
            if (timer) { clearTimer(timer); timer = null; }
            pendingSessionId = null;
        }
        drafts.set(sid, '');
        writeStorage(sid, '');
    }

    /** 删除会话时彻底移除草稿槽位。 */
    function dropSession(sessionId) {
        if (!sessionId) return;
        if (pendingSessionId === sessionId) {
            if (timer) { clearTimer(timer); timer = null; }
            pendingSessionId = null;
        }
        drafts.delete(sessionId);
        writeStorage(sessionId, '');
    }

    return {
        setActive,
        save,
        load,
        clear,
        dropSession,
        flush,
        get activeSessionId() { return activeSessionId; },
    };
}
