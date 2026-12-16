/**
 * 订阅输出渲染缓存（isolate 内存 LRU）。
 *
 * 背景（Worker 1102 / CPU 超限）：节点列表本身有聚合缓存，但每次请求仍要
 * 把 500 个节点 URL 重新解析并生成 Clash/Loon/sing-box 等格式
 * （本地实测 Clash 约 54ms/次，免费版单请求 CPU 预算远低于此）。
 * 相同节点列表 + 相同渲染选项的输出是确定性的，因此按内容指纹缓存
 * 渲染结果：命中时只剩一次字符串哈希（FNV-1a 双路，约 0.1ms/200KB）。
 *
 * 约束：
 * - 只存 isolate 内存，不写 KV/D1（不烧写配额、不引入跨请求陈旧数据）；
 * - 条目数与总字节数双上限，防止大输出把 isolate 内存（128MB）撑爆；
 * - TTL 10 分钟：远程/自定义模板内容变化最多晚 10 分钟生效（持久层另有 SWR）
 *   （模板本身已有 5 分钟 revalidate 缓存，见 transform-template-cache）；
 * - 缓存键必须覆盖所有影响输出的输入（节点列表、格式、渲染选项、
 *   模板来源、订阅名、managed URL、UpdateInterval），宁可多算不可串配置。
 */

// 5478 节点 Clash 输出约 2.6MB：旧上限 2MB 让大订阅永远存不进内存缓存。
export const RENDER_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 8;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;

/** 双路 FNV-1a（不同种子/乘数），碰撞概率足够低且纯同步、无 crypto 开销。 */
export function hashString(text) {
    const str = String(text ?? '');
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193 ^ 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= code + i;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `${str.length.toString(36)}.${h1.toString(36)}.${h2.toString(36)}`;
}

function stableStringify(value) {
    if (value === null || value === undefined) return '';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * 构造渲染缓存键。builtinOptions 里含 URLSearchParams / userAgent：
 * searchParams 展开为排序后的键值对，userAgent 只取哈希
 * （不同客户端版本可能影响 isMeta 等判定，不能忽略）。
 */
export function buildRenderCacheKey({
    targetFormat,
    combinedNodeList,
    subName = '',
    config = {},
    builtinOptions = {},
    templateSource = {},
    managedConfigUrl = '',
} = {}) {
    const { searchParams, userAgent, ...restOptions } = builtinOptions || {};
    let paramsPart = '';
    if (searchParams && typeof searchParams.entries === 'function') {
        paramsPart = [...searchParams.entries()]
            .map(([k, v]) => `${k}=${v}`)
            .sort()
            .join('&');
    }
    const optionsPart = stableStringify({
        ...restOptions,
        // config 里只有 UpdateInterval 参与渲染（模板 interval 兜底）
        updateInterval: config?.UpdateInterval || 86400,
        templateKind: templateSource?.kind || 'none',
        templateValue: templateSource?.value || '',
        subName,
        managedConfigUrl,
        params: paramsPart,
        ua: userAgent ? hashString(userAgent) : '',
    });
    return `${targetFormat}|${hashString(combinedNodeList)}|${hashString(optionsPart)}`;
}

const cache = new Map(); // key -> { value, bytes, expiresAt }
let totalBytes = 0;

function evictUntilFits(incomingBytes) {
    while (
        cache.size >= MAX_ENTRIES ||
        (totalBytes + incomingBytes > MAX_TOTAL_BYTES && cache.size > 0)
    ) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        totalBytes -= cache.get(oldestKey).bytes;
        cache.delete(oldestKey);
    }
}

export function getCachedRender(key, now = Date.now()) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
        totalBytes -= entry.bytes;
        cache.delete(key);
        return null;
    }
    // LRU：命中后移到队尾
    cache.delete(key);
    cache.set(key, entry);
    return entry.value;
}

export function setCachedRender(key, value, now = Date.now()) {
    const bytes = typeof value?.content === 'string' ? value.content.length : 0;
    if (!bytes || bytes > MAX_ENTRY_BYTES) return false;
    const existing = cache.get(key);
    if (existing) {
        totalBytes -= existing.bytes;
        cache.delete(key);
    }
    evictUntilFits(bytes);
    cache.set(key, { value, bytes, expiresAt: now + RENDER_CACHE_TTL_MS });
    totalBytes += bytes;
    return true;
}

export function clearRenderCache() {
    cache.clear();
    totalBytes = 0;
}

/** 供测试/诊断：当前条目数与占用字节。 */
export function renderCacheStats() {
    return { entries: cache.size, totalBytes };
}

/**
 * 通用公开接口响应体缓存（已序列化的 JSON 字符串）。
 * 与渲染缓存分开计数，条目小、TTL 由调用方指定。
 */
const publicBodyCache = new Map();
const MAX_PUBLIC_BODY_ENTRIES = 16;

export function getCachedPublicBody(key, now = Date.now()) {
    const entry = publicBodyCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
        publicBodyCache.delete(key);
        return null;
    }
    return entry.body;
}

export function setCachedPublicBody(key, body, ttlMs = 30 * 1000, now = Date.now()) {
    if (typeof body !== 'string' || !body) return false;
    if (publicBodyCache.size >= MAX_PUBLIC_BODY_ENTRIES && !publicBodyCache.has(key)) {
        publicBodyCache.delete(publicBodyCache.keys().next().value);
    }
    publicBodyCache.set(key, { body, expiresAt: now + ttlMs });
    return true;
}

export function clearPublicBodyCache(prefix = '') {
    if (!prefix) {
        publicBodyCache.clear();
        return;
    }
    for (const key of [...publicBodyCache.keys()]) {
        if (key.startsWith(prefix)) publicBodyCache.delete(key);
    }
}

/**
 * 缓存归属键：按存储绑定对象身份区分。
 * 生产 isolate 单租户恒定命中；测试/多绑定场景不同 KV/D1 不串数据。
 * 无绑定时返回 'no-owner'（调用方应避免在无绑定时缓存公开响应）。
 */
const ownerIds = new WeakMap();
let nextOwnerId = 1;

export function cacheOwnerKey(env) {
    const binding = env?.MISUB_DB || env?.MISUB_KV || null;
    if (!binding || (typeof binding !== 'object' && typeof binding !== 'function')) {
        return 'no-owner';
    }
    if (!ownerIds.has(binding)) ownerIds.set(binding, nextOwnerId++);
    return `owner${ownerIds.get(binding)}`;
}
