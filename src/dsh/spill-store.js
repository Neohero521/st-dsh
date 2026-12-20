// src/dsh/spill-store.js
// 溢出文本存储后端（精简对齐 deepseek-harness packages/spill/spill-local 的 seam 语义，MIT）。
//
// 上游 SpillStore 只有 saveText：原样持久化全文，返回不透明 locator / 精确字节数 / retrievalHint，
// 真实存储失败时 reject，由策略层 best-effort 保留内联结果。浏览器无 Node fs，本仓提供：
//   - IndexedDbSpillStore：生产后端，DB `st-dsh-spill` / objectStore `blobs`，keyPath=locator，
//     按 sessionId 建索引支持整会话清理；locator 渲染为 idb://<session>/<uuid>-<safeName>；
//   - MemorySpillStore：Node 测试与 IDB 不可用时的降级后端（刷新即失效，locator 为 mem://）。
// 两个后端都实现 saveText / readText / deleteSession / health，SpillService 按 locator 前缀路由。

import { buildLocator, estimateBytes, sanitizeName, sanitizeSessionId, codePointLength } from './spill.js';

export const IDB_RETRIEVAL_HINT = '调用 spill_read 工具并传入该 locator 读回完整内容；可用 max_chars 限制返回长度。';
export const MEM_RETRIEVAL_HINT = '调用 spill_read 工具并传入该 locator 读回完整内容（当前为内存后端，刷新页面后失效）。';

export class SpillStoreError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'SpillStoreError';
        this.code = code;
    }
}

function randomId() {
    try {
        if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    } catch { /* 落到时间戳随机 */ }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 读回记录并按码点截断（截断标记追加在尾部）。 */
function truncateRecord(rec, options = {}) {
    let content = String(rec.content ?? '');
    const maxChars = Number(options.maxChars);
    let truncated = false;
    if (Number.isInteger(maxChars) && maxChars > 0 && codePointLength(content) > maxChars) {
        content = Array.from(content).slice(0, maxChars).join('')
            + `\n\n[…已按 max_chars=${maxChars} 截断；完整内容共 ${rec.bytes} 字节…]`;
        truncated = true;
    }
    return { locator: rec.locator, content, bytes: rec.bytes, truncated, sessionId: rec.sessionId };
}

/** 内存后端：Node 单测 / 无 IndexedDB 环境 / IDB 写失败时的本次会话兜底。 */
export class MemorySpillStore {
    constructor() {
        this.map = new Map();
        this.available = true;
    }

    health() {
        return { backend: 'memory', available: true, dbOpen: true, failCount: 0, lastError: null, size: this.map.size };
    }

    async saveText(input) {
        const sessionId = sanitizeSessionId(input?.owner?.sessionId);
        const safeName = sanitizeName(input?.suggestedName);
        const id = randomId();
        const locator = buildLocator({ backend: 'mem', sessionId, id, safeName });
        const content = String(input?.content ?? '');
        const record = {
            locator,
            sessionId,
            source: input?.source || null,
            suggestedName: String(input?.suggestedName || ''),
            content,
            bytes: estimateBytes(content),
            createdAt: Date.now(),
        };
        this.map.set(locator, record);
        return { locator, bytes: record.bytes, retrievalHint: MEM_RETRIEVAL_HINT };
    }

    async readText(locator, options = {}) {
        const rec = this.map.get(String(locator || ''));
        if (!rec) throw new SpillStoreError('SPILL_NOT_FOUND', `未找到溢出内容：${locator}`);
        return truncateRecord(rec, options);
    }

    async deleteSession(sessionId) {
        const sid = sanitizeSessionId(sessionId);
        let n = 0;
        for (const [key, value] of this.map) {
            if (value.sessionId === sid) { this.map.delete(key); n += 1; }
        }
        return n;
    }
}

/** 浏览器 IndexedDB 后端（idbFactory/keyRange 可注入，便于 Node 用 fake IDB 单测）。 */
export class IndexedDbSpillStore {
    constructor(config = {}) {
        this.dbName = config.dbName || 'st-dsh-spill';
        this.storeName = config.storeName || 'blobs';
        this.idbFactory = config.idbFactory ?? (typeof globalThis !== 'undefined' ? globalThis.indexedDB : null);
        this.keyRange = config.keyRange ?? (typeof globalThis !== 'undefined' ? globalThis.IDBKeyRange : null);
        this.available = !!this.idbFactory;
        this._dbPromise = null;
        this._db = null;
        this.failCount = 0;
        this.lastError = null;
    }

    health() {
        return {
            backend: 'indexeddb',
            available: this.available,
            dbOpen: !!this._db,
            failCount: this.failCount,
            lastError: this.lastError,
        };
    }

    _open() {
        if (this._dbPromise) return this._dbPromise;
        this._dbPromise = new Promise((resolve, reject) => {
            if (!this.idbFactory) {
                this.failCount += 1;
                this.lastError = 'indexedDB unavailable';
                reject(new SpillStoreError('SPILL_IDB_UNAVAILABLE', 'IndexedDB 不可用'));
                return;
            }
            let req;
            try {
                req = this.idbFactory.open(this.dbName, 1);
            } catch (err) {
                this.failCount += 1;
                this.lastError = String(err?.message || err);
                reject(err);
                return;
            }
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(this.storeName)) {
                    const os = db.createObjectStore(this.storeName, { keyPath: 'locator' });
                    os.createIndex('by-session', 'sessionId', { unique: false });
                }
            };
            req.onsuccess = () => {
                this._db = req.result;
                this._db.onversionchange = () => {
                    try { this._db.close(); } catch { /* ignore */ }
                    this._db = null;
                    this._dbPromise = null;
                };
                resolve(this._db);
            };
            req.onerror = () => {
                this.failCount += 1;
                this.lastError = String(req.error?.message || req.error);
                reject(req.error || new Error('IndexedDB open failed'));
            };
        });
        return this._dbPromise;
    }

    async saveText(input) {
        const db = await this._open();
        const sessionId = sanitizeSessionId(input?.owner?.sessionId);
        const safeName = sanitizeName(input?.suggestedName);
        const id = randomId();
        const locator = buildLocator({ backend: 'idb', sessionId, id, safeName });
        const content = String(input?.content ?? '');
        const record = {
            locator,
            sessionId,
            source: input?.source || null,
            suggestedName: String(input?.suggestedName || ''),
            content,
            bytes: estimateBytes(content),
            createdAt: Date.now(),
        };
        await new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const os = tx.objectStore(this.storeName);
            const req = os.put(record);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error || new Error('idb put failed'));
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('idb transaction failed'));
        });
        return { locator, bytes: record.bytes, retrievalHint: IDB_RETRIEVAL_HINT };
    }

    async readText(locator, options = {}) {
        const db = await this._open();
        const key = String(locator || '');
        const rec = await new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readonly');
            const os = tx.objectStore(this.storeName);
            const req = os.get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error || new Error('idb get failed'));
        });
        if (!rec) throw new SpillStoreError('SPILL_NOT_FOUND', `未找到溢出内容：${locator}`);
        return truncateRecord(rec, options);
    }

    async deleteSession(sessionId) {
        const db = await this._open();
        const sid = sanitizeSessionId(sessionId);
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            let n = 0;
            tx.oncomplete = () => resolve(n);
            tx.onerror = () => reject(tx.error || new Error('idb delete tx failed'));
            const os = tx.objectStore(this.storeName);
            const idx = os.index('by-session');
            const range = this.keyRange ? this.keyRange.only(sid) : sid;
            const req = idx.getAll(range);
            req.onsuccess = () => {
                for (const row of (req.result || [])) {
                    try { os.delete(row.locator); n += 1; } catch { /* 单条删除失败不阻断 */ }
                }
            };
            req.onerror = () => reject(req.error || new Error('idb getAll failed'));
        });
    }
}

/** 生产默认后端：浏览器有 indexedDB 用 IDB，否则内存。 */
export function createDefaultSpillStore(config = {}) {
    if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
        return new IndexedDbSpillStore(config);
    }
    return new MemorySpillStore();
}
