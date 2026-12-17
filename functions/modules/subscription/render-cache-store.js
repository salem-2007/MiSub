/**
 * 持久化订阅渲染缓存（KV/D1 分块 + stale-while-revalidate）。
 *
 * 背景：自用组含 5020 节点机场 + 458 手动节点时，Clash 输出约 2.6MB、
 * Loon 约 2.1MB，超过 isolate 内存渲染缓存的单条上限，缓存永远存不进去，
 * 每次拉取都要全量解析+渲染（本地实测 Clash ~440ms、Loon ~240ms），
 * 远超 Workers CPU 预算，表现为概率 503/1102；且 isolate 回收后内存
 * 缓存本就不存在。
 *
 * 方案：渲染结果落存储（分块，避开 D1 单行大小限制），请求先查
 * meta（小 JSON）：fresh 直接返回正文分块拼装；stale 先返回旧正文，
 * 后台 waitUntil 重渲染覆盖；ETag 命中连分块都不读直接 304。
 * 快路径不读关联订阅、不读聚合节点缓存、不渲染。
 *
 * 失效：缓存键指纹包含节点缓存世代号（保存即变）、规则指纹、订阅组
 * 成员/算子/模板、相关全局设置、格式与 URL 参数。机场节点在后台刷新
 * 后靠 stale 窗口重渲染跟上（fresh 3 分钟，与聚合缓存新鲜期一致）。
 */

import { hashString } from './output-cache.js';

export const RENDER_STORE_PREFIX = 'misub_render_cache_v1_';
export const RENDER_STORE_FRESH_MS = 3 * 60 * 1000;
export const RENDER_STORE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
// 分块大小（字符）：D1 单行与 KV 单值都安全，2.6MB 输出约 4 块并行读。
export const RENDER_STORE_CHUNK_CHARS = 700 * 1000;
const MAX_CONTENT_CHARS = 16 * 1024 * 1024;

function stableStringify(value) {
    if (value === null || value === undefined) return '';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * 渲染指纹：覆盖所有影响输出的输入。identity 只进哈希不落明文
 * （token 模式下 identity 是 token 本身）。
 */
export function buildRenderStoreKey(parts = {}) {
    return `${RENDER_STORE_PREFIX}${hashString(stableStringify(parts))}`;
}

function chunkKey(key, index) {
    return `${key}_c${index}`;
}

async function putWithTtl(storageAdapter, key, value) {
    // KV 原生 TTL 让孤儿条目（改选项后旧键）自动过期；D1 无 TTL 靠同键覆盖。
    if (storageAdapter?.kv && typeof storageAdapter.kv.put === 'function') {
        const data = typeof value === 'string' ? value : JSON.stringify(value);
        await storageAdapter.kv.put(key, data, {
            expirationTtl: Math.ceil(RENDER_STORE_MAX_AGE_MS / 1000) + 3600,
        });
        return;
    }
    await storageAdapter.put(key, value);
}

/**
 * 读取 meta（不读正文）。返回 { meta, state: 'fresh'|'stale' } 或 null。
 * generation 不一致视为 miss（保存后立即失效）。
 */
export async function readRenderStoreMeta(storageAdapter, key, { generation = null, now = Date.now() } = {}) {
    if (!storageAdapter || !key) return null;
    let meta;
    try {
        meta = await storageAdapter.get(key);
    } catch {
        return null;
    }
    if (!meta || typeof meta !== 'object' || !Number.isFinite(meta.createdAt)) return null;
    if (generation && String(meta.generation ?? '') !== String(generation)) return null;
    const age = now - meta.createdAt;
    if (age < 0 || age > RENDER_STORE_MAX_AGE_MS) return null;
    return { meta, state: age <= RENDER_STORE_FRESH_MS ? 'fresh' : 'stale' };
}

/** 按 meta 拼装正文；任一分块缺失/长度不符返回 null（调用方回退正常渲染）。 */
export async function readRenderStoreContent(storageAdapter, key, meta) {
    const chunks = Number(meta?.chunks) || 0;
    if (!chunks || chunks > 64) return null;
    let parts;
    try {
        parts = await Promise.all(
            Array.from({ length: chunks }, (_, i) => storageAdapter.get(chunkKey(key, i)))
        );
    } catch {
        return null;
    }
    if (parts.some((part) => typeof part !== 'string')) return null;
    // 分块以 JSON 字符串存储；真实适配器 get 已解析，裸存储则在此解析。
    const decoded = parts.map((part) => {
        if (part.startsWith('"')) {
            try {
                const parsed = JSON.parse(part);
                if (typeof parsed === 'string') return parsed;
            } catch { /* 裸文本 */ }
        }
        return part;
    });
    const content = decoded.join('');
    if (meta.contentLength && content.length !== meta.contentLength) return null;
    return content;
}

/**
 * 写入渲染结果：先并行写分块、最后写 meta（meta 存在即代表分块齐全），
 * 并清理上一版多出来的分块。失败静默（缓存写失败不影响订阅响应）。
 */
export async function writeRenderStore(storageAdapter, key, entry = {}) {
    const content = typeof entry.content === 'string' ? entry.content : '';
    if (!storageAdapter || !key || !content || content.length > MAX_CONTENT_CHARS) return false;
    try {
        const previous = await storageAdapter.get(key).catch(() => null);
        const chunks = [];
        for (let i = 0; i < content.length; i += RENDER_STORE_CHUNK_CHARS) {
            chunks.push(content.slice(i, i + RENDER_STORE_CHUNK_CHARS));
        }
        // 内容未变（etag+长度+块数一致）只刷新 meta，不重写分块：
        // 每次保存都会 bump 世代号使缓存失效，拉取重渲染后若输出没变，
        // 旧实现仍把数 MB 分块整份重写，白吃 D1 行写/KV put 额度。
        // 但分块有自己的 TTL：距上次写分块超过半个 MAX_AGE 时必须整份
        // 重写，否则 meta 续命而分块先过期，正文永远拼不出来。
        const now = entry.createdAt || Date.now();
        const chunksWrittenAt = Number(previous?.chunksWrittenAt) || Number(previous?.createdAt) || 0;
        const contentUnchanged =
            previous &&
            entry.etag &&
            previous.etag === entry.etag &&
            Number(previous.contentLength) === content.length &&
            Number(previous.chunks) === chunks.length &&
            chunksWrittenAt > 0 &&
            now - chunksWrittenAt < RENDER_STORE_MAX_AGE_MS / 2;
        if (!contentUnchanged) {
            // 分块存 JSON 字符串：D1 适配器 get 恒 JSON.parse，裸文本会读成 null。
            await Promise.all(
                chunks.map((chunk, i) => putWithTtl(storageAdapter, chunkKey(key, i), JSON.stringify(chunk)))
            );
        }
        const meta = {
            createdAt: now,
            chunksWrittenAt: contentUnchanged ? chunksWrittenAt : now,
            generation: entry.generation ?? null,
            contentType: entry.contentType || 'text/plain; charset=utf-8',
            headers: entry.headers || {},
            etag: entry.etag || '',
            nodeCount: Number(entry.nodeCount) || 0,
            userInfoHeader: entry.userInfoHeader || null,
            chunks: chunks.length,
            contentLength: content.length,
        };
        await putWithTtl(storageAdapter, key, meta);
        const previousChunks = Number(previous?.chunks) || 0;
        if (previousChunks > chunks.length) {
            await Promise.allSettled(
                Array.from({ length: previousChunks - chunks.length }, (_, i) =>
                    storageAdapter.delete(chunkKey(key, chunks.length + i))
                )
            );
        }
        return true;
    } catch (error) {
        console.warn('[RenderStore] write failed:', error?.message || error);
        return false;
    }
}

// 同 isolate 内 stale 后台重渲染合并 + 防抖，避免并发拉取叠多轮全量渲染。
const revalidateInFlight = new Map();
const revalidateLastRun = new Map();
const REVALIDATE_DEBOUNCE_MS = 60 * 1000;

export function triggerRenderRevalidate(context, key, revalidateFn, now = Date.now()) {
    if (!key || typeof revalidateFn !== 'function') return false;
    if (revalidateInFlight.has(key)) return false;
    const last = revalidateLastRun.get(key) || 0;
    if (now - last < REVALIDATE_DEBOUNCE_MS) return false;
    revalidateLastRun.set(key, now);
    const promise = Promise.resolve()
        .then(revalidateFn)
        .catch((error) => console.warn('[RenderStore] revalidate failed:', error?.message || error))
        .finally(() => {
            if (revalidateInFlight.get(key) === promise) revalidateInFlight.delete(key);
        });
    revalidateInFlight.set(key, promise);
    if (context && typeof context.waitUntil === 'function') context.waitUntil(promise);
    return true;
}

export function clearRenderRevalidateState() {
    revalidateInFlight.clear();
    revalidateLastRun.clear();
}
