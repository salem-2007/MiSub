/**
 * 统一节点检测引擎服务层：机场订阅节点与手动节点共用同一套
 * 身份指纹、检测接口、结果模型与状态管理。
 *
 * 节点清单来源（不主动拉取机场，避免检测动作产生意外流量）：
 * - 手动节点：subscriptions 集合中非 HTTP 订阅的条目；
 * - 机场节点：D1 节点快照（持久化开启时）或保护性节点缓存，
 *   即最近一次刷新/预览留下的节点集。
 * 清单中的节点 URL 只在运行时内存中使用，API 响应与落库记录不含凭据。
 */

import { StorageFactory } from '../../storage-adapter.js';
import { fingerprintNodes, extractNodeEndpoint } from './node-identity.js';
import { applyExclusions } from './blacklist.js';
import {
    computeRefreshSummary,
    appendRefreshHistory,
    resolveRefreshPolicy,
} from './refresh-sync.js';
import {
    assessIpType,
    assessRisk,
    fetchIpIntel,
    ipIntelConfigured,
    matchRegion,
    resolveEntryIps,
} from './ip-intel.js';
import { checkChunkSize, effectiveConcurrency } from './subrequest-budget.js';
import { lightweightCheck, nextAvailabilityState, realProxyCheck } from './availability.js';
import { ipIntelCacheKey, isCacheFresh, runBatchTask, upsertTask } from './batch-tasks.js';
import {
    loadBlacklistState,
    loadInspectionSettings,
    loadInspectionState,
    loadRefreshHistoryState,
    loadRefreshState,
    saveRefreshState,
    loadTaskState,
    resolveIdentitySecret,
    resolveStorage,
    saveBlacklistState,
    saveInspectionState,
    saveRefreshHistoryState,
    saveTaskState,
    upsertNodeInspection,
} from './inspection-store.js';
import { clearAllNodeCaches } from '../../services/node-cache-service.js';

const HTTP_PROXY_NODE_PATTERN = /^https?:\/\/[^/?#]+:\d+(?:[/?#]|$)/i;

export function isManualNodeEntry(sub) {
    const url = typeof sub?.url === 'string' ? sub.url.trim() : '';
    if (!url) return false;
    return !/^https?:\/\//i.test(url) || HTTP_PROXY_NODE_PATTERN.test(url);
}

/** 汇总检测上下文：存储、设置、密钥、黑名单、检测状态。 */
export async function loadInspectionContext(env, storage = null) {
    const adapter = await resolveStorage(env, storage);
    const [{ settings, nodeInspection }, secret, blacklist, inspection] = await Promise.all([
        loadInspectionSettings(env, adapter),
        resolveIdentitySecret(env),
        loadBlacklistState(adapter),
        loadInspectionState(adapter),
    ]);
    return {
        env,
        storage: adapter,
        settings,
        nodeInspection,
        secret,
        blacklist,
        inspection,
        // 请求内去重缓存（单请求生命周期）：同域名 DoH、同 IP 情报
        // 只花一次子请求，是分片预算成立的前提（subrequest-budget.js）。
        dnsCache: new Map(),
        intelCache: new Map(),
    };
}

/**
 * 收集已知节点清单（运行时含 url，勿直接回 API）。
 * 同指纹节点去重，保留首个来源并记录全部来源。
 */
export async function collectNodeInventory(env, ctx, options = {}) {
    const storage = ctx.storage;
    // 任务续跑时只收集任务涉及的来源，避免每片都给全部机场节点
    // 算指纹（CPU 超限 1102 的来源之一）。
    const onlySourceIds =
        options.sourceIds instanceof Set && options.sourceIds.size > 0 ? options.sourceIds : null;
    const subscriptions =
        typeof storage.getAllSubscriptions === 'function'
            ? await storage.getAllSubscriptions()
            : [];
    const rawEntries = [];

    for (const sub of Array.isArray(subscriptions) ? subscriptions : []) {
        if (!sub?.id) continue;
        if (onlySourceIds && !onlySourceIds.has(sub.id)) continue;
        if (isManualNodeEntry(sub)) {
            rawEntries.push({
                url: sub.url.trim(),
                name: String(sub.name || ''),
                origin: 'manual',
                sourceId: sub.id,
                sourceName: String(sub.name || '手动节点'),
                enabled: sub.enabled !== false,
            });
            continue;
        }
        if (!/^https?:\/\//i.test(sub.url || '')) continue;
        let nodes = [];
        const nodeStore = StorageFactory.createNodeStore(env);
        if (nodeStore) {
            try {
                const row = await nodeStore.getSnapshot(sub.id);
                if (row?.state === 'ready' && row.nodes_json) {
                    const parsed = JSON.parse(row.nodes_json);
                    if (Array.isArray(parsed)) nodes = parsed;
                }
            } catch {
                /* 快照读取失败时回落保护性缓存 */
            }
        }
        if (nodes.length === 0) {
            try {
                const cached = await storage.get(
                    `node_cache_subscription_${encodeURIComponent(sub.id)}`
                );
                if (Array.isArray(cached?.nodes)) nodes = cached.nodes;
            } catch {
                /* 无缓存则该机场暂无已知节点 */
            }
        }
        for (const url of nodes) {
            if (typeof url !== 'string' || !url.trim()) continue;
            rawEntries.push({
                url: url.trim(),
                name: '',
                origin: 'subscription',
                sourceId: sub.id,
                sourceName: String(sub.name || ''),
                enabled: sub.enabled !== false,
            });
        }
    }

    const identities = await fingerprintNodes(
        rawEntries.map((entry) => entry.url),
        ctx.secret
    );
    const byFingerprint = new Map();
    rawEntries.forEach((entry, index) => {
        const identity = identities[index];
        const existing = byFingerprint.get(identity.fingerprint);
        if (existing) {
            existing.sources.push({
                origin: entry.origin,
                sourceId: entry.sourceId,
                sourceName: entry.sourceName,
            });
            return;
        }
        byFingerprint.set(identity.fingerprint, {
            fingerprint: identity.fingerprint,
            confidence: identity.confidence,
            protocol: identity.protocol,
            server: identity.server,
            port: identity.port,
            name: entry.name || identity.name,
            origin: entry.origin,
            sourceId: entry.sourceId,
            sourceName: entry.sourceName,
            enabled: entry.enabled,
            url: entry.url,
            sources: [
                { origin: entry.origin, sourceId: entry.sourceId, sourceName: entry.sourceName },
            ],
        });
    });
    return [...byFingerprint.values()];
}

/** 清单脱敏 + 附黑名单/检测状态，供管理 API 返回（无凭据、无节点 URL）。 */
export function annotateInventory(inventory, ctx) {
    return inventory.map((node) => {
        const record = ctx.blacklist.records[node.fingerprint] || null;
        const inspection = ctx.inspection.nodes[node.fingerprint] || null;
        return {
            fingerprint: node.fingerprint,
            confidence: node.confidence,
            protocol: node.protocol,
            server: node.server,
            port: node.port,
            name: node.name,
            origin: node.origin,
            sourceId: node.sourceId,
            sourceName: node.sourceName,
            sources: node.sources,
            enabled: node.enabled,
            excluded: Boolean(record),
            blacklistStatus: record?.status || null,
            inspection: inspection
                ? {
                      availability: inspection.availability || { status: 'not-checked' },
                      entry: inspection.entry || null,
                      exit: inspection.exit || null,
                      streaming: inspection.streaming || null,
                      latencyMs: inspection.latencyMs ?? null,
                      disabled: inspection.disabled === true,
                      updatedAt: inspection.updatedAt || null,
                  }
                : null,
        };
    });
}

async function cachedIpIntel(ctx, ip, options = {}) {
    // 请求内去重：同批节点入口 IP 常重复，不重复花 KV/fetch 子请求
    if (ctx.intelCache?.has(ip) && !options.force) return ctx.intelCache.get(ip);
    const result = await cachedIpIntelUncached(ctx, ip, options);
    if (ctx.intelCache) ctx.intelCache.set(ip, result);
    return result;
}

async function cachedIpIntelUncached(ctx, ip, options = {}) {
    // 未配置情报源时直接降级，不白花缓存 KV 读子请求
    if (!ipIntelConfigured(ctx.nodeInspection)) {
        return { status: 'not-configured', ip, intel: null, provider: null };
    }
    const ttl = ctx.nodeInspection.cacheTtlSeconds.ipIntel;
    const key = ipIntelCacheKey(ip);
    if (!options.force && ttl > 0) {
        try {
            const cached = await ctx.storage.get(key);
            if (cached?.intel && isCacheFresh(cached, ttl)) {
                return {
                    status: 'ok',
                    ip,
                    intel: cached.intel,
                    provider: cached.intel.provider,
                    fromCache: true,
                };
            }
        } catch {
            /* 缓存读取失败不阻断检测 */
        }
    }
    const result = await fetchIpIntel(ip, {
        settings: ctx.nodeInspection,
        fetchImpl: options.fetchImpl,
    });
    if (result.status === 'ok' && ttl > 0) {
        try {
            await ctx.storage.put(key, { cachedAt: Date.now(), intel: result.intel });
        } catch {
            /* 缓存写入失败不阻断检测 */
        }
    }
    return result;
}

/**
 * 入口 IP 检测：DoH 解析 → 公网 IP 分类去重 → 情报 → 类型/风险/地区。
 * 结果写入检测状态与历史（无凭据）。返回该节点的 entry 结果。
 */
export async function checkEntryIp(ctx, node, options = {}) {
    const endpoint = extractNodeEndpoint(node.url || node);
    const fingerprint = node.fingerprint;
    const checkedAt = new Date().toISOString();
    if (!ctx.nodeInspection.enabled) {
        return { fingerprint, status: 'disabled', checkedAt };
    }
    const resolution = await resolveEntryIps(endpoint.server, {
        settings: ctx.nodeInspection,
        fetchImpl: options.fetchImpl,
        cache: ctx.dnsCache,
    });
    const entry = {
        status: 'unknown',
        hostname: resolution.hostname,
        ipv4: resolution.ipv4,
        ipv6: resolution.ipv6,
        publicIps: resolution.publicIps,
        blockedIps: resolution.blockedIps,
        resolutionSource: resolution.source,
        intel: null,
        ipType: null,
        risk: null,
        region: null,
        checkedAt,
    };
    if (resolution.publicIps.length === 0) {
        entry.status = resolution.blockedIps.length > 0 ? 'blocked' : 'dns-failed';
        entry.ipType = assessIpType(null);
        entry.risk = assessRisk(null, ctx.nodeInspection);
        entry.region = matchRegion({ nodeName: node.name || endpoint.name });
    } else {
        // 以第一个公网 IP 为主情报，其余 IP 一并查询（上限 4 个，防滥用）
        const intelResults = [];
        for (const ip of resolution.publicIps.slice(0, 4)) {
            intelResults.push(await cachedIpIntel(ctx, ip, options));
        }
        const primary = intelResults.find((result) => result.status === 'ok') || intelResults[0];
        entry.intelStatus = primary?.status || 'unknown';
        entry.intelByIp = intelResults.map((result) => ({
            ip: result.ip,
            status: result.status,
            provider: result.provider,
            fromCache: result.fromCache === true,
        }));
        if (primary?.status === 'ok' && primary.intel) {
            entry.status = 'ok';
            entry.intel = primary.intel;
            entry.ipType = ctx.nodeInspection.ipType.enabled ? assessIpType(primary.intel) : null;
            entry.risk = assessRisk(primary.intel, ctx.nodeInspection);
            entry.region = ctx.nodeInspection.regionMatch.enabled
                ? matchRegion({
                      nodeName: node.name || endpoint.name,
                      entryCountryCode: primary.intel.countryCode,
                      exitCountryCode: ctx.inspection.nodes[fingerprint]?.exit?.countryCode || null,
                  })
                : null;
        } else {
            entry.status = primary?.status || 'unknown';
            entry.ipType = assessIpType(null);
            entry.risk = assessRisk(null, ctx.nodeInspection);
            entry.region = matchRegion({ nodeName: node.name || endpoint.name });
        }
    }

    ctx.inspection = upsertNodeInspection(
        ctx.inspection,
        fingerprint,
        {
            name: node.name || endpoint.name,
            protocol: endpoint.protocol,
            server: endpoint.server,
            port: endpoint.port,
            origin: node.origin || 'unknown',
            sourceId: node.sourceId || null,
            entry,
        },
        {
            type: 'entry-ip',
            status: entry.status,
            entryIps: entry.publicIps,
            riskLevel: entry.risk?.level || null,
            ipTypeLabel: entry.ipType?.label || null,
        },
        { retentionDays: ctx.nodeInspection.historyRetentionDays }
    );
    if (options.persist !== false) await saveInspectionState(ctx.storage, ctx.inspection);
    return { fingerprint, ...entry };
}

async function maybeAutoExclude(ctx, node, availability, scope) {
    // 自动流程已砍：检测后不再自动排除节点（设置开关也不再生效），
    // 排除/恢复改由用户在黑名单里手动操作。检测本身仍为手动发起。
    void ctx;
    void node;
    void availability;
    void scope;
    return false;
    if (scope !== 'real-proxy') return false;
    const { autoExcludeEnabled, autoExcludeFailureThreshold } = ctx.nodeInspection.blacklist;
    if (!autoExcludeEnabled) return false;
    if (availability.status !== 'unavailable') return false;
    if ((availability.consecutiveFailures || 0) < autoExcludeFailureThreshold) return false;
    if (ctx.blacklist.records[node.fingerprint]) return false;
    const { state, excluded } = applyExclusions(
        ctx.blacklist,
        [
            {
                fingerprint: node.fingerprint,
                name: node.name,
                protocol: node.protocol,
                server: node.server,
                port: node.port,
                confidence: node.confidence,
                origin: node.origin,
                sourceId: node.sourceId,
                sourceName: node.sourceName,
            },
        ],
        {
            actor: 'auto',
            reason: `真实代理检测连续失败 ${availability.consecutiveFailures} 次自动排除`,
        }
    );
    if (excluded.length === 0) return false;
    ctx.blacklist = state;
    await saveBlacklistState(ctx.storage, state);
    await clearAllNodeCaches(ctx.storage).catch(() => {});
    return true;
}

/** 轻量检测并推进可用性状态机（不提升为 available，见 availability.js）。 */
export async function checkLightweight(ctx, node, options = {}) {
    const result = await lightweightCheck(node.url || node, {
        settings: ctx.nodeInspection,
        fetchImpl: options.fetchImpl,
        connectImpl: options.connectImpl,
        resolveCache: ctx.dnsCache,
    });
    const previous = ctx.inspection.nodes[node.fingerprint]?.availability;
    const availability = nextAvailabilityState(previous, result, {
        failureThreshold: ctx.nodeInspection.failureThreshold,
    });
    ctx.inspection = upsertNodeInspection(
        ctx.inspection,
        node.fingerprint,
        {
            name: node.name,
            protocol: node.protocol,
            server: node.server,
            port: node.port,
            origin: node.origin || 'unknown',
            sourceId: node.sourceId || null,
            availability,
            latencyMs: result.latencyMs,
        },
        {
            type: 'lightweight',
            status: result.outcome,
            failureType: result.failureType,
            latencyMs: result.latencyMs,
            entryIps: result.entryIps || [],
        },
        { retentionDays: ctx.nodeInspection.historyRetentionDays }
    );
    if (options.persist !== false) await saveInspectionState(ctx.storage, ctx.inspection);
    // 轻量失败不自动排除（见 availability.js），autoExcluded 恒为 false
    return { fingerprint: node.fingerprint, result, availability, autoExcluded: false };
}

/** 真实代理检测：出口 IP/延迟/流媒体；未配置时不改节点状态。 */
export async function checkRealProxy(ctx, node, options = {}) {
    const result = await realProxyCheck(node.url || node, ctx.nodeInspection, {
        fetchImpl: options.fetchImpl,
    });
    if (result.outcome === 'not-configured') {
        return { fingerprint: node.fingerprint, result, availability: null, autoExcluded: false };
    }
    const previous = ctx.inspection.nodes[node.fingerprint]?.availability;
    const availability = nextAvailabilityState(previous, result, {
        failureThreshold: ctx.nodeInspection.failureThreshold,
    });
    const patch = {
        name: node.name,
        protocol: node.protocol,
        server: node.server,
        port: node.port,
        origin: node.origin || 'unknown',
        sourceId: node.sourceId || null,
        availability,
        latencyMs: result.latencyMs ?? null,
        streaming: result.streaming || ctx.inspection.nodes[node.fingerprint]?.streaming || null,
    };
    if (result.outcome === 'available' && result.exitIp) {
        patch.exit = {
            ip: result.exitIp,
            countryCode: result.exitCountryCode || null,
            udpOk: result.udpOk ?? null,
            checkedAt: result.checkedAt,
        };
        // 出口地区已知后刷新地区匹配（入口/出口分开判定）
        const entry = ctx.inspection.nodes[node.fingerprint]?.entry;
        if (entry && ctx.nodeInspection.regionMatch.enabled) {
            patch.entry = {
                ...entry,
                region: matchRegion({
                    nodeName: node.name,
                    entryCountryCode: entry.intel?.countryCode || null,
                    exitCountryCode: result.exitCountryCode || null,
                }),
            };
        }
    }
    ctx.inspection = upsertNodeInspection(
        ctx.inspection,
        node.fingerprint,
        patch,
        {
            type: 'real-proxy',
            status: result.outcome,
            failureType: result.failureType,
            latencyMs: result.latencyMs,
            exitIp: result.exitIp || null,
        },
        { retentionDays: ctx.nodeInspection.historyRetentionDays }
    );
    if (options.persist !== false) await saveInspectionState(ctx.storage, ctx.inspection);
    const autoExcluded = await maybeAutoExclude(ctx, node, availability, result.scope);
    return { fingerprint: node.fingerprint, result, availability, autoExcluded };
}

const CHECKERS = {
    'entry-ip': checkEntryIp,
    lightweight: checkLightweight,
    latency: checkLightweight,
    'real-proxy': checkRealProxy,
    streaming: checkRealProxy,
};

/**
 * 执行批量任务的一片（本地降级路径；Queues 消费者同样调用此函数）。
 * 任务项按指纹解析当前节点，解析不到记失败，不使用历史凭据。
 * 每片至多 checkChunkSize(type) 项，剩余 pending 待续跑——
 * 单请求子请求预算见 subrequest-budget.js，禁止整批 waitUntil。
 */
export async function runInspectionTask(env, task, options = {}) {
    const ctx = options.ctx || (await loadInspectionContext(env, options.storage || null));
    // 只收集本任务 pending 项涉及的来源；来源不明（旧任务）才全量收集
    const pendingItems = task.items.filter((item) => item.status === 'pending');
    const sourceIds = new Set(pendingItems.map((item) => item.sourceId).filter(Boolean));
    const inventory = await collectNodeInventory(env, ctx, {
        sourceIds: sourceIds.size === pendingItems.length ? sourceIds : null,
    });
    const byFingerprint = new Map(inventory.map((node) => [node.fingerprint, node]));
    const checker = CHECKERS[task.type] || checkEntryIp;
    let taskState = await loadTaskState(ctx.storage);
    // 取消请求可能由另一个请求写入：片首同步一次即可（片内至多
    // chunkSize 项，跑完本片再响应取消，不再每项 KV 读+写回填）。
    const stored = taskState.tasks.find((item) => item.id === task.id);
    if (stored?.cancelRequested) task.cancelRequested = true;
    task.concurrency = effectiveConcurrency(task.concurrency, task.total);

    // 进度回填节流：旧实现每项 save+load 两次 KV 子请求，本身就
    // 耗尽预算。改为每 4 项落一次盘，片末强制落盘（见下方）。
    let sincePersist = 0;
    const persistProgress = async (current, force = false) => {
        sincePersist += 1;
        if (!force && sincePersist < 4) return;
        sincePersist = 0;
        taskState = upsertTask(taskState, current);
        await saveTaskState(ctx.storage, taskState);
    };

    await runBatchTask(
        task,
        async (item) => {
            const node = byFingerprint.get(item.fingerprint);
            if (!node) {
                const error = new Error('node-not-found');
                error.code = 'NODE_NOT_FOUND';
                throw error;
            }
            await checker(ctx, node, { ...options, persist: false });
        },
        {
            onProgress: (current) => persistProgress(current),
            sleep: options.sleep,
            // 单请求只跑一片（独立子请求预算），剩余 pending 由
            // continue/队列重投续跑；显式传 maxItems 可覆盖（测试）。
            maxItems: options.maxItems || checkChunkSize(task.type),
        }
    );
    // 片末强制回填：任务进度 + 本片检测结果一起落盘，后续片失败
    // 也不丢已完成结果（旧实现整批跑完才存，一崩全丢且任务卡死）。
    await persistProgress(task, true).catch(() => {});
    await saveInspectionState(ctx.storage, ctx.inspection);
    return task;
}

/**
 * 刷新摘要落历史（去重）。供订阅刷新路径调用；
 * 策略 B 候选同时标记黑名单记录状态。
 */
export async function recordRefreshSummary(ctx, input) {
    const summary = computeRefreshSummary({
        ...input,
        blacklistState: ctx.blacklist,
        inspectionByFingerprint: ctx.inspection.nodes,
    });
    if (summary.policy === 'allow-reacquire' && summary.candidateFingerprints.length > 0) {
        const { markReacquireCandidates } = await import('./blacklist.js');
        const marked = markReacquireCandidates(ctx.blacklist, summary.candidateFingerprints);
        if (marked.candidates.length > 0) {
            ctx.blacklist = marked.state;
            await saveBlacklistState(ctx.storage, marked.state);
        }
    }
    const history = await loadRefreshHistoryState(ctx.storage);
    const appended = appendRefreshHistory(history, summary);
    if (appended.appended) await saveRefreshHistoryState(ctx.storage, appended.state);
    return summary;
}

/**
 * 单订阅源刷新同步：算指纹 → 与上次基线对比 → 查黑名单/策略 →
 * 摘要落历史 → 更新基线。失败/空内容只记 guard 摘要，不动基线与黑名单。
 * currentNodes 为节点 URL 数组（只在内存算指纹）。
 */
export async function syncRefreshForSource(ctx, input = {}) {
    const subscription = input.subscription || {};
    const sourceId = subscription.id ? String(subscription.id) : null;
    const currentUrls = Array.isArray(input.currentNodes) ? input.currentNodes : [];
    const identities = await fingerprintNodes(currentUrls, ctx.secret);
    const current = identities.map((identity) => ({
        fingerprint: identity.fingerprint,
        name: identity.name,
    }));
    const refreshState = await loadRefreshState(ctx.storage);
    const previous =
        input.previousNodes !== undefined
            ? await fingerprintNodes(input.previousNodes || [], ctx.secret).then((list) =>
                  list.map((identity) => ({
                      fingerprint: identity.fingerprint,
                      name: identity.name,
                  }))
              )
            : sourceId
              ? refreshState.bySource[sourceId] || []
              : [];
    const summary = await recordRefreshSummary(ctx, {
        sourceId,
        sourceName: String(subscription.name || ''),
        policy: resolveRefreshPolicy(subscription, { blacklist: ctx.nodeInspection.blacklist }),
        previous,
        current,
        fetchOk: input.fetchOk !== false,
        parseFailures: input.parseFailures || 0,
    });
    if (summary.fetchOk && sourceId) {
        const nextBaseline = current;
        const prevBaseline = refreshState.bySource[sourceId] || [];
        if (JSON.stringify(prevBaseline) !== JSON.stringify(nextBaseline)) {
            refreshState.bySource[sourceId] = nextBaseline;
            await saveRefreshState(ctx.storage, refreshState);
        }
    }
    return summary;
}

export { resolveRefreshPolicy };
