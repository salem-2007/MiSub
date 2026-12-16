/**
 * 节点缓存服务
 * 解决订阅拉取超时问题：缓存节点数据，快速响应客户端请求
 * @author MiSub Team
 */

/**
 * 缓存配置
 * 策略：仅首次缓存 - 首次同步获取，后续返回缓存+后台刷新
 */
const CACHE_CONFIG = {
    KEY_PREFIX: 'node_cache_', // 缓存键前缀
    FRESH_TTL: 3 * 60 * 1000, // 新鲜期：3 分钟（命中时不触发后台刷新）
    STALE_TTL: 60 * 60 * 1000, // 可用期：1 小时（超过后同步获取）
    MAX_AGE: 12 * 60 * 60 * 1000, // 最大缓存时间：12 小时
    BACKGROUND_REFRESH_TIMEOUT: 25000, // 后台刷新超时：25 秒（保留配置兼容，见 triggerBackgroundRefresh）
};

// 同一 isolate 内同一 cacheKey 的聚合刷新合并：并发的冷启动/强制刷新/stale
// 后台刷新只真正拉一遍全部上游，其余请求共享同一 Promise。旧实现每个请求
// 各拉一遍全部机场，客户端/Loon/监控并发命中时子请求与 CPU 成倍放大。
// 注意：合并只在单 isolate 内有效，跨 isolate 仍可能各刷一次，但已能挡住
// 最常见的同机并发雪崩。
const inFlightRefreshes = new Map();

/**
 * 聚合节点缓存的世代号键（刻意不用 node_cache_ 前缀，避免被
 * clearAllNodeCaches 的前缀清理误删）。
 *
 * 保存订阅/设置时旧实现要 list 全部 node_cache_* 再逐个 delete：
 * 每个 delete 都是一次子请求，缓存 key 一多就把免费版 50 子请求/请求
 * 的额度打满，保存接口直接 503。现在保存只写这一个世代号（1 次 put），
 * getCache 读到世代不一致的聚合缓存直接当 miss，旧条目靠 TTL 自然过期。
 * 单机场保护性缓存（node_cache_subscription_*）不参与世代失效：
 * 它是上游故障时的兜底，保存时本就要求保留开启了保护的机场缓存。
 */
export const NODE_CACHE_GENERATION_KEY = 'misub_node_cache_generation_v1';

function isAggregateNodeCacheKey(key) {
    return (
        typeof key === 'string' &&
        key.startsWith(CACHE_CONFIG.KEY_PREFIX) &&
        !isSubscriptionNodeCacheKey(key)
    );
}

export async function readNodeCacheGeneration(storageAdapter) {
    try {
        const value = await storageAdapter.get(NODE_CACHE_GENERATION_KEY);
        if (value === null || value === undefined || value === '') return null;
        // KV 存字符串、D1 存 JSON，统一成字符串比对
        return typeof value === 'object' ? String(value.generation ?? '') || null : String(value);
    } catch {
        return null;
    }
}

/**
 * 使全部聚合节点缓存失效：只写世代号，不枚举、不逐个删除。
 * @returns {Promise<{generation: string, preserved: number}>}
 */
export async function invalidateNodeCaches(storageAdapter, options = {}) {
    const generation = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    await storageAdapter.put(NODE_CACHE_GENERATION_KEY, generation);
    const preserveKeys = Array.isArray(options?.preserveKeys) ? options.preserveKeys : [];
    return { generation, preserved: preserveKeys.length };
}

export function runCoalescedRefresh(cacheKey, refreshFn) {
    if (!cacheKey) return refreshFn();
    const existing = inFlightRefreshes.get(cacheKey);
    if (existing) return existing;
    const promise = Promise.resolve()
        .then(refreshFn)
        .finally(() => {
            if (inFlightRefreshes.get(cacheKey) === promise) {
                inFlightRefreshes.delete(cacheKey);
            }
        });
    inFlightRefreshes.set(cacheKey, promise);
    return promise;
}

export function hasInFlightRefresh(cacheKey) {
    return Boolean(cacheKey) && inFlightRefreshes.has(cacheKey);
}

// A truncated upstream response can still contain a few valid nodes. Protect
// a previously healthy large cache from being replaced by that partial result.
const SHRINK_PROTECTION_MIN_CACHED_NODES = 10;
const SHRINK_PROTECTION_MAX_RATIO = 0.3;

export function isSuspiciousNodeCountDrop(previousCount, nextCount) {
    const previous = Number(previousCount);
    const next = Number(nextCount);
    if (!Number.isFinite(previous) || !Number.isFinite(next)) return false;
    if (previous < SHRINK_PROTECTION_MIN_CACHED_NODES || next >= previous) return false;
    return next / previous < SHRINK_PROTECTION_MAX_RATIO;
}

export function isLikelyPartialAggregateNodeList(nodes) {
    const lines = String(nodes || '')
        .split(/\r?\n+/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length < 2 || lines.length > 3) return false;
    const hasTrafficNode = lines.some((line) => /@127\.0\.0\.1(?::443)?(?:[/?#]|$)/i.test(line));
    const hasUuidNamedNode = lines.some((line) =>
        /^(?:vless|vmess|trojan):\/\/.*#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:$|[?&])/i.test(
            line
        )
    );
    return hasTrafficNode && hasUuidNamedNode;
}

/**
 * 生成缓存键
 * @param {string} type - 缓存类型 ('profile' | 'token')
 * @param {string} identifier - 标识符
 * @returns {string} 缓存键
 */
export function generateCacheKey(type, identifier) {
    return `${CACHE_CONFIG.KEY_PREFIX}${type}_${identifier}`;
}

function isSubscriptionNodeCacheKey(key) {
    return (
        typeof key === 'string' &&
        (key.startsWith(`${CACHE_CONFIG.KEY_PREFIX}subscription_`) ||
            key.startsWith(`${CACHE_CONFIG.KEY_PREFIX}subscription_url_`))
    );
}

/**
 * 缓存数据结构
 * @typedef {Object} CacheEntry
 * @property {string} nodes - Base64 编码的节点列表
 * @property {number} timestamp - 缓存时间戳
 * @property {number} nodeCount - 节点数量
 * @property {string[]} sources - 来源订阅名称列表
 */

/**
 * 获取缓存
 * @param {Object} storageAdapter - 存储适配器
 * @param {string} cacheKey - 缓存键
 * @returns {Promise<{data: CacheEntry|null, status: 'fresh'|'stale'|'expired'|'miss'}>}
 */
export async function getCache(storageAdapter, cacheKey) {
    try {
        // 聚合缓存与世代号并行读，少一次串行存储往返。
        const [cached, generation] = await Promise.all([
            storageAdapter.get(cacheKey),
            isAggregateNodeCacheKey(cacheKey)
                ? readNodeCacheGeneration(storageAdapter)
                : Promise.resolve(null),
        ]);
        if (!cached) {
            return { data: null, status: 'miss' };
        }

        // 世代失效：保存后世代号变化，旧聚合缓存一律 miss（等价于旧的
        // 全量删除，但保存侧只花 1 次 put）。无世代号时兼容存量缓存。
        if (generation && String(cached.generation ?? '') !== generation) {
            return { data: null, status: 'miss' };
        }

        const now = Date.now();
        const age = now - cached.timestamp;

        if (age < CACHE_CONFIG.FRESH_TTL) {
            return { data: cached, status: 'fresh' };
        } else if (age < CACHE_CONFIG.STALE_TTL) {
            return { data: cached, status: 'stale' };
        } else if (age < CACHE_CONFIG.MAX_AGE) {
            return { data: cached, status: 'expired' };
        } else {
            return { data: null, status: 'miss' };
        }
    } catch (error) {
        console.error('[Cache] Failed to get cache:', error);
        return { data: null, status: 'miss' };
    }
}

/**
 * 设置缓存
 * @param {Object} storageAdapter - 存储适配器
 * @param {string} cacheKey - 缓存键
 * @param {string} nodes - 节点列表字符串
 * @param {string[]} sources - 来源订阅名称列表
 * @returns {Promise<boolean>}
 */
export async function setCache(
    storageAdapter,
    cacheKey,
    nodes,
    sources = [],
    flags = null,
    options = {}
) {
    try {
        const nodeCount = nodes.split('\n').filter((line) => line.trim()).length;
        if (isLikelyPartialAggregateNodeList(nodes)) {
            console.warn(
                `[Cache] Refusing to cache a likely partial aggregate node list for ${cacheKey}`
            );
            return false;
        }
        // 调用方已读过缓存时可传入 existing，省一次 KV get。
        const existing =
            options && Object.prototype.hasOwnProperty.call(options, 'existing')
                ? options.existing
                : await storageAdapter.get(cacheKey);
        const generation = isAggregateNodeCacheKey(cacheKey)
            ? await readNodeCacheGeneration(storageAdapter)
            : null;
        // 内容与开关都没变且缓存仍新鲜：跳过 KV put（并发刷新/重复刷新时
        // 避免无意义写入；KV 免费额度写次数很紧）。缓存已 stale 时仍要写，
        // 否则 timestamp 不更新、每次请求都会再触发后台刷新。
        if (
            existing &&
            existing.nodes === nodes &&
            String(existing.generation ?? '') === String(generation ?? '') &&
            JSON.stringify(existing.flags || null) === JSON.stringify(flags || null) &&
            Date.now() - Number(existing.timestamp || 0) < CACHE_CONFIG.FRESH_TTL
        ) {
            return true;
        }
        // 旧世代缓存已被保存失效：用户删节点后节点数变少是预期，
        // 不能再拿它做骤降保护把新缓存挡在门外。
        const existingIsCurrentGeneration =
            !generation || String(existing?.generation ?? '') === generation;
        const existingNodeCount = existingIsCurrentGeneration
            ? existing?.nodeCount ||
              String(existing?.nodes || '')
                  .split('\n')
                  .filter((line) => line.trim()).length
            : 0;
        if (nodeCount === 0) {
            if (existingNodeCount > 0) {
                console.warn(
                    `[Cache] Refusing to overwrite non-empty cache ${cacheKey} with empty node list`
                );
                return false;
            }
        }
        if (isSuspiciousNodeCountDrop(existingNodeCount, nodeCount)) {
            console.warn(
                `[Cache] Refusing to overwrite cache ${cacheKey} after suspicious node-count drop (${existingNodeCount} -> ${nodeCount})`
            );
            return false;
        }

        const cacheEntry = {
            nodes,
            timestamp: Date.now(),
            nodeCount,
            sources,
            ...(generation ? { generation } : {}),
            // 记录生成这份缓存时的行为开关（目前只有“流量/到期伪节点”），
            // 命中缓存时与当前设置比对，避免关掉开关后仍返回旧伪节点。
            ...(flags ? { flags } : {}),
        };

        // 计算 TTL（秒），使用 MAX_AGE 作为过期时间
        const ttlSeconds = Math.ceil(CACHE_CONFIG.MAX_AGE / 1000);

        // 尝试使用 KV 原生 TTL
        if (storageAdapter.kv && typeof storageAdapter.kv.put === 'function') {
            await storageAdapter.kv.put(cacheKey, JSON.stringify(cacheEntry), {
                expirationTtl: ttlSeconds,
            });
        } else {
            // 降级：使用普通 put（无 TTL）
            await storageAdapter.put(cacheKey, cacheEntry);
        }

        return true;
    } catch (error) {
        console.error('[Cache] Failed to set cache:', error);
        return false;
    }
}

/**
 * 触发后台刷新（使用 waitUntil）
 * @param {Object} context - Cloudflare 上下文
 * @param {Function} refreshFn - 刷新函数
 */
export function triggerBackgroundRefresh(context, refreshFn, cacheKey = null) {
    if (context && typeof context.waitUntil === 'function') {
        // 旧实现用 Promise.race 假装 25s 超时：race 输了底层刷新并不会停，
        // 还在继续拉全部上游并写 KV，而防抖只有 10s，于是慢刷新期间每个
        // stale 命中都会再叠一轮全量刷新。现在按 cacheKey 合并 in-flight，
        // 同一 key 同时最多一轮；真正的耗时上限由单机场超时/重试上限保证。
        const refreshPromise = runCoalescedRefresh(cacheKey, refreshFn).catch((error) => {
            console.warn('[Cache] Background refresh failed:', error.message);
        });

        context.waitUntil(refreshPromise);
        return refreshPromise;
    }
    // 降级：不等待刷新完成
    console.warn('[Cache] waitUntil not available, skipping background refresh');
    return null;
}

/**
 * 创建缓存响应头
 * @param {string} status - 缓存状态
 * @param {number} nodeCount - 节点数量
 * @returns {Object} 响应头对象
 */
export function createCacheHeaders(status, nodeCount) {
    return {
        'X-Cache-Status': status,
        'X-Node-Count': String(nodeCount),
        'X-Cache-Time': new Date().toISOString(),
    };
}

/**
 * 获取缓存配置（供外部使用）
 */
export function getCacheConfig() {
    return { ...CACHE_CONFIG };
}

/**
 * 清除指定缓存
 * @param {Object} storageAdapter - 存储适配器
 * @param {string} cacheKey - 缓存键
 * @returns {Promise<boolean>}
 */
export async function clearCache(storageAdapter, cacheKey) {
    try {
        await storageAdapter.delete(cacheKey);

        return true;
    } catch (error) {
        console.error('[Cache] Failed to clear cache:', error);
        return false;
    }
}

/**
 * 清除所有节点缓存
 * @param {Object} storageAdapter - 存储适配器
 * @returns {Promise<{cleared: number, failed: number}>}
 */
export async function clearAllNodeCaches(storageAdapter, options = {}) {
    try {
        let cleared = 0;
        let failed = 0;
        let skipped = 0;
        let cursor = null;
        const preserveKeys = new Set(
            Array.isArray(options?.preserveKeys)
                ? options.preserveKeys.filter(isSubscriptionNodeCacheKey)
                : []
        );

        // 循环处理分页，KV list 默认最多返回 1000 个 key
        do {
            let keys = [];
            let listComplete = true;

            // 判断存储适配器类型并正确调用
            if (storageAdapter.kv && typeof storageAdapter.kv.list === 'function') {
                // 直接使用 KV namespace
                const listOptions = { prefix: CACHE_CONFIG.KEY_PREFIX };
                if (cursor) {
                    listOptions.cursor = cursor;
                }
                const result = await storageAdapter.kv.list(listOptions);
                keys = result.keys || [];
                cursor = result.list_complete ? null : result.cursor;
                listComplete = result.list_complete !== false;
            } else if (typeof storageAdapter.list === 'function') {
                // 使用适配器的 list 方法（KVStorageAdapter 或 D1StorageAdapter）
                // 注意：适配器的 list 方法接受 prefix 字符串参数
                const result = await storageAdapter.list(CACHE_CONFIG.KEY_PREFIX);
                keys = Array.isArray(result) ? result : result.keys || [];
                cursor = null; // 适配器可能不支持分页，一次性返回所有
                listComplete = true;
            } else {
                console.warn('[Cache] Storage adapter does not support list operation');
                break;
            }

            // 删除缓存：限并发 8。旧实现逐个串行 await，key 多时保存接口
            // 要等几十次 KV 往返；无界并行又会瞬间打满子请求额度。
            const keysToDelete = [];
            for (const keyInfo of keys) {
                const key = typeof keyInfo === 'string' ? keyInfo : keyInfo.name || keyInfo;
                if (preserveKeys.has(key)) {
                    skipped++;
                } else {
                    keysToDelete.push(key);
                }
            }
            for (let i = 0; i < keysToDelete.length; i += 8) {
                const batch = keysToDelete.slice(i, i + 8);
                const outcomes = await Promise.allSettled(
                    batch.map((key) =>
                        storageAdapter.kv && typeof storageAdapter.kv.delete === 'function'
                            ? storageAdapter.kv.delete(key)
                            : storageAdapter.delete(key)
                    )
                );
                for (const outcome of outcomes) {
                    if (outcome.status === 'fulfilled') cleared++;
                    else failed++;
                }
            }

            // 如果列表完成或没有更多数据，退出循环
            if (listComplete || keys.length === 0) {
                cursor = null;
            }
        } while (cursor);

        return { cleared, failed, skipped };
    } catch (error) {
        console.error('[Cache] Failed to clear all caches:', error);
        return { cleared: 0, failed: 0, skipped: 0 };
    }
}

/**
 * 使指定 Profile 或 Token 的缓存失效
 * @param {Object} storageAdapter - 存储适配器
 * @param {string[]} profileIds - Profile ID 列表
 * @param {string} token - Token（可选）
 * @returns {Promise<number>} 清除的缓存数量
 */
export async function invalidateCaches(storageAdapter, profileIds = [], token = null) {
    let clearedCount = 0;

    // 清除 Profile 缓存
    for (const profileId of profileIds) {
        const cacheKey = generateCacheKey('profile', profileId);
        if (await clearCache(storageAdapter, cacheKey)) {
            clearedCount++;
        }
    }

    // 清除 Token 缓存（主订阅）
    if (token) {
        const cacheKey = generateCacheKey('token', token);
        if (await clearCache(storageAdapter, cacheKey)) {
            clearedCount++;
        }
    }

    return clearedCount;
}
