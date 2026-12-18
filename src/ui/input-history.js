// src/ui/input-history.js
// 作曲家输入历史（终端式 ↑/↓ 回溯，语义参考 dsh composer-history，MIT 精简移植）。
// 纯状态机 + 可选持久化存储；不碰 DOM，便于 Node 单测。
//
// 行为契约（对齐官方 composer-history.client.spec）：
//   - 空草稿/光标在末尾时 ArrowUp 取最新一条，继续 Up 向更早；ArrowDown 向更新，越过最新回到进入浏览前的草稿；
//   - 正在浏览时用户手动编辑（noteEdit）即退出浏览态，避免覆盖新输入；
//   - 连续重复文本只保留一份；超过 max 丢弃最旧；
//   - 持久化 storage 可选（浏览器 localStorage 包装 / 测试内存后端）。

export function createInputHistory({ max = 50, storageKey = null, storage = null } = {}) {
    let stack = []; // 最新在末尾
    let index = -1; // -1 = 未在浏览（当前草稿）；0..len-1 = 浏览位置
    let draft = ''; // 进入浏览前的草稿，ArrowDown 越过最新时恢复
    let persistTimer = null;

    function persist() {
        if (!storage || !storageKey) return;
        try {
            storage.set(storageKey, JSON.stringify(stack));
        } catch { /* 容量/隐私模式静默 */ }
    }

    function restore() {
        if (!storage || !storageKey) return;
        try {
            const raw = storage.get(storageKey);
            const arr = raw ? JSON.parse(raw) : [];
            if (Array.isArray(arr)) stack = arr.filter(x => typeof x === 'string').slice(-max);
        } catch { stack = []; }
    }
    restore();

    return {
        /** 追加一条已发送文本（去连续重复、截断上限）；追加后退出浏览态。 */
        push(text) {
            const value = String(text ?? '').trim();
            if (!value) return;
            if (stack[stack.length - 1] === value) return;
            stack.push(value);
            if (stack.length > max) stack = stack.slice(-max);
            index = -1;
            draft = '';
            persist();
        },

        /**
         * 方向键回溯。
         * @param {'older'|'newer'} direction
         * @param {string} currentDraft 进入/继续浏览时输入框当前值（仅在首次 older 时保存为恢复草稿）
         * @returns {string|null} 要填入输入框的文本；null 表示无历史/已到边界（调用方不替换）
         */
        recall(direction, currentDraft = '') {
            if (!stack.length) return null;
            if (index === -1) {
                draft = String(currentDraft ?? '');
                if (direction === 'older') {
                    index = stack.length - 1;
                    return stack[index];
                }
                return null; // 未浏览时 ArrowDown 无动作
            }
            if (direction === 'older') {
                if (index > 0) {
                    index -= 1;
                    return stack[index];
                }
                return null; // 已到最旧，不循环
            }
            // newer
            if (index < stack.length - 1) {
                index += 1;
                return stack[index];
            }
            // 越过最新：恢复进入浏览前的草稿
            index = -1;
            return draft;
        },

        /** 用户手动编辑：退出浏览态（官方「edited ends browsing」）。 */
        noteEdit() {
            if (index !== -1) {
                index = -1;
                draft = '';
            }
        },

        /** 程序化设值后调用：不视为用户编辑，保留浏览位置（可选）。 */
        reset() {
            index = -1;
            draft = '';
        },

        clear() {
            stack = [];
            index = -1;
            draft = '';
            persist();
        },

        get size() { return stack.length; },
        get index() { return index; },
        get stack() { return [...stack]; },
    };
}
