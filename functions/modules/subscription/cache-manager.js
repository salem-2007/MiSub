import {
    getCache,
    triggerBackgroundRefresh,
    createCacheHeaders,
    isLikelyPartialAggregateNodeList,
    runCoalescedRefresh,
    hasInFlightRefresh,
} from '../../services/node-cache-service.js';

const refreshDebounce = new Map();
// stale 命中触发后台刷新的最小间隔。旧值 10s 小于一轮慢刷新的耗时，
// 会在上一轮还没结束时再叠一轮全量拉取；in-flight 合并之外再加 60s
// 间隔，挡住跨 isolate / 刷新刚失败时的反复重试雪崩。
const DEBOUNCE_TIME = 60000;

function countCachedNodes(cachedData) {
    const declaredCount = Number(cachedData?.nodeCount);
    if (Number.isFinite(declaredCount)) return declaredCount;
    return String(cachedData?.nodes || '')
        .split('\n')
        .filter((line) => line.trim()).length;
}

function hasUsableCachedNodes(cachedData) {
    return Boolean(String(cachedData?.nodes || '').trim()) && countCachedNodes(cachedData) > 0;
}

function isCacheFarBelowExpected(cachedData, expectedNodeCount) {
    const expected = Number(expectedNodeCount);
    if (!Number.isFinite(expected) || expected < 10) return false;
    const cached = countCachedNodes(cachedData);
    return cached / expected < 0.3;
}

function populateCachedStats(context, cachedNodeCount, targetMisubsCount) {
    if (!context) return;
    context.generationStats = {
        totalNodes: cachedNodeCount,
        sourceCount: targetMisubsCount,
        successCount: cachedNodeCount,
        failCount: 0,
        duration: 0,
    };
}

export async function resolveNodeListWithCache({
    storageAdapter,
    cacheKey,
    forceRefresh,
    refreshNodes,
    context,
    targetMisubsCount,
    expectedNodeCount = 0,
    cacheFlags = null,
    // 合并键：默认与 cacheKey 相同。带 URL 覆盖参数（include/exclude/
    // rename/emoji）的请求结果只服务本次请求，调用方应传 null 禁用合并，
    // 避免覆盖结果被共享给普通请求（或反之）。
    coalesceKey = undefined,
}) {
    const effectiveCoalesceKey = coalesceKey === undefined ? cacheKey : coalesceKey;
    const { data: cachedData, status: cacheStatus } = forceRefresh
        ? { data: null, status: 'miss' }
        : await getCache(storageAdapter, cacheKey);

    // 行为开关变化（例如关闭「流量与到期时间节点」）后，旧缓存里的伪节点必须失效。
    const flagsMismatch =
        Boolean(cachedData) &&
        Boolean(cacheFlags) &&
        JSON.stringify(cachedData.flags || null) !== JSON.stringify(cacheFlags);
    if (flagsMismatch) {
        console.info(`[Cache] Ignoring cache ${cacheKey} because render flags changed`);
    }

    let combinedNodeList;
    let cacheHeaders = {};
    const cacheLooksIncomplete =
        cachedData &&
        (isCacheFarBelowExpected(cachedData, expectedNodeCount) ||
            isLikelyPartialAggregateNodeList(cachedData.nodes));
    const canUseCachedData =
        cachedData && hasUsableCachedNodes(cachedData) && !cacheLooksIncomplete && !flagsMismatch;

    if (cacheLooksIncomplete) {
        console.warn(
            `[Cache] Ignoring incomplete cache ${cacheKey} (${countCachedNodes(cachedData)} cached vs ${expectedNodeCount} expected nodes)`
        );
    }

    if (cacheStatus === 'fresh' && canUseCachedData) {
        const cachedNodeCount = countCachedNodes(cachedData);
        combinedNodeList = cachedData.nodes;
        cacheHeaders = createCacheHeaders('HIT', cachedNodeCount);
        populateCachedStats(context, cachedNodeCount, targetMisubsCount);
    } else if ((cacheStatus === 'stale' || cacheStatus === 'expired') && canUseCachedData) {
        const cachedNodeCount = countCachedNodes(cachedData);
        combinedNodeList = cachedData.nodes;
        cacheHeaders = createCacheHeaders('REFRESHING', cachedNodeCount);

        const lastRun = refreshDebounce.get(cacheKey);
        if (
            !hasInFlightRefresh(effectiveCoalesceKey) &&
            (!lastRun || Date.now() - lastRun > DEBOUNCE_TIME)
        ) {
            refreshDebounce.set(cacheKey, Date.now());
            triggerBackgroundRefresh(context, () => refreshNodes(true), effectiveCoalesceKey);
        }

        populateCachedStats(context, cachedNodeCount, targetMisubsCount);
    } else {
        // 冷启动/强制刷新：同一 key 的并发请求共享一轮全量拉取，
        // 而不是每个请求各拉一遍全部机场。
        const isLeader = !hasInFlightRefresh(effectiveCoalesceKey);
        combinedNodeList = await runCoalescedRefresh(effectiveCoalesceKey, () =>
            refreshNodes(false)
        );
        const nodeCount = combinedNodeList.split('\n').filter((line) => line.trim()).length;
        cacheHeaders = createCacheHeaders('MISS', nodeCount);
        if (!isLeader && context && !context.generationStats) {
            // 跟随者没有真正执行 refreshNodes，补一份统计供上层日志/伪节点使用。
            populateCachedStats(context, nodeCount, targetMisubsCount);
        }
    }

    return { combinedNodeList, cacheHeaders, cacheStatus };
}
