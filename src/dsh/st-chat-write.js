// src/dsh/st-chat-write.js
// 向 SillyTavern 当前主聊天追加一条真实楼层的共享写入内核（v0.58.0 从 st-host.js 抽取）。
//
// 两条调用路径共用同一套「push → 事件 → addOneMessage 渲染 → saveChat 落盘」官方范式，避免逻辑漂移：
//   1. st_send_message 工具（st-host.js）：高危，经审批管线，参数由工具层 requireString 校验（≤8000）；
//   2. 楼层自动同步（chat.js maybeAutoSyncToStChat）：用户在模型弹窗显式开启开关后授权，best-effort 直调内核，
//      不走逐条审批；文本长度不受工具 8000 限制（ST 楼层可容纳长正文）。
//
// 纯宿主鸭子类型，不依赖 DOM / st-context，可在 Node 单测中用 mock host 直接验证。
// host 需提供：chat:Array、addOneMessage?(message,opts)、reloadCurrentChat?()、saveChat?()、
//              eventSource?.emit、eventTypes?.MESSAGE_SENT/USER_MESSAGE_RENDERED、name1/name2。

export const ST_CHAT_WRITE_ERRORS = {
    NO_HOST: 'ST_HOST_UNAVAILABLE',
    NO_CHAT: 'ST_CHAT_UNAVAILABLE',
    EMPTY_TEXT: 'ST_SEND_EMPTY',
    SAVE_FAILED: 'ST_SEND_SAVE_FAILED',
    SEND_ERROR: 'ST_SEND_ERROR',
};

/**
 * 向当前 ST 聊天末尾追加一条消息并渲染/落盘。
 * @param {object} host SillyTavern 宿主（getStHost 返回值）
 * @param {{text:string, role?:'assistant'|'user', save?:boolean, scroll?:boolean}} options
 * @returns {Promise<object>} 归一化结果：
 *   成功 {ok:true, role, index, floor, chatLength, rendered, saved, events, name, renderWarning?}
 *   失败 {ok:false, error, message, index?, floor?}
 */
export async function appendMessageToStChat(host, options = {}) {
    if (!host) {
        return { ok: false, error: ST_CHAT_WRITE_ERRORS.NO_HOST, message: '酒馆宿主不可用（请在酒馆内打开扩展）。' };
    }
    if (!Array.isArray(host.chat)) {
        return {
            ok: false,
            error: ST_CHAT_WRITE_ERRORS.NO_CHAT,
            message: '当前没有打开的酒馆聊天，无法写入楼层。请先在酒馆打开角色卡会话。',
        };
    }
    const text = String(options.text ?? '');
    if (!text.trim()) {
        return { ok: false, error: ST_CHAT_WRITE_ERRORS.EMPTY_TEXT, message: '要写入聊天的消息文本为空。' };
    }
    const role = options.role === 'user' ? 'user' : 'assistant';
    const isUser = role === 'user';
    const message = {
        mes: text,
        is_user: isUser,
        name: isUser ? (host.name1 || '用户') : (host.name2 || '助手'),
        send_date: new Date(),
        extra: {},
    };
    const index = host.chat.length;
    let rendered = false;
    let renderWarning = null;
    let events = 0;

    const emit = async (key, idx) => {
        const evName = host.eventTypes?.[key];
        if (host.eventSource?.emit && evName) {
            try { await host.eventSource.emit(evName, idx); events += 1; } catch { /* 事件钩子失败不影响落盘 */ }
        }
    };

    try {
        // ST 原生 addOneMessage 只负责渲染 DOM，chat 数组 push 由调用方负责（与 st_system_message 同一范式）。
        host.chat.push(message);
        await emit('MESSAGE_SENT', index);

        if (typeof host.addOneMessage === 'function') {
            try {
                await host.addOneMessage(message, { scroll: options.scroll !== false });
                rendered = true;
            } catch (e) {
                renderWarning = String(e?.message || e);
            }
        } else if (typeof host.reloadCurrentChat === 'function') {
            try {
                await host.reloadCurrentChat();
                rendered = true;
            } catch (e) {
                renderWarning = String(e?.message || e);
            }
        }
        await emit('USER_MESSAGE_RENDERED', index);

        let saved = false;
        if (options.save !== false && typeof host.saveChat === 'function') {
            try {
                await host.saveChat();
                saved = true;
            } catch (e) {
                return {
                    ok: false,
                    error: ST_CHAT_WRITE_ERRORS.SAVE_FAILED,
                    message: `消息已写入并渲染，但 saveChat 失败：${String(e?.message || e)}`,
                    index, floor: index + 1, rendered, events,
                };
            }
        }

        return {
            ok: true,
            role,
            index,
            floor: index + 1,
            chatLength: host.chat.length,
            rendered,
            saved,
            events,
            name: message.name,
            ...(renderWarning ? { renderWarning } : {}),
        };
    } catch (err) {
        return {
            ok: false,
            error: ST_CHAT_WRITE_ERRORS.SEND_ERROR,
            message: String(err?.message || err),
            index,
            floor: index + 1,
        };
    }
}

export default { appendMessageToStChat, ST_CHAT_WRITE_ERRORS };
