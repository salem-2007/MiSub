/**
 * API处理模块
 * 处理各种API请求
 */

import { StorageFactory, SettingsCache, STORAGE_TYPES } from '../storage-adapter.js';
import {
    getCookieSecret,
    getAdminPassword,
    setAdminPassword,
    isUsingDefaultPassword,
    createJsonResponse,
    createErrorResponse,
    migrateProfileIds,
    migrateProfileLinkIds,
    JSON_BODY_LIMITS,
    readJsonWithLimit,
} from './utils.js';
import {
    authMiddleware,
    handleLogin,
    handleLogout,
    createUnauthorizedResponse,
} from './auth-middleware.js';
import { sendTgNotification } from './notifications.js';
import { invalidateNodeCaches } from '../services/node-cache-service.js';
import {
    buildSubscriptionNodeCacheKey,
    readSubscriptionNodeCache,
} from '../services/subscription-service.js';
import {
    decorateSubscriptionsWithSnapshots,
    getNodePersistenceCapabilities,
    isNodePersistenceAvailable,
    isNodePersistenceEnabled,
    runNextBackfillBatch,
    startNodeBackfill,
    deleteNodeSnapshotsForSubscription,
} from '../services/node-persistence-service.js';

import {
    KV_KEY_SUBS,
    KV_KEY_PROFILES,
    KV_KEY_SETTINGS,
    DEFAULT_SETTINGS as defaultSettings,
} from './config.js';
import { listRuleTemplates } from './rule-template-handler.js';
import { normalizeProfileAliases, validateProfileAliases } from './profile-alias.js';
import { changeAdminPassword, getPasswordStatus } from './security/password.js';
import { bumpSessionVersion } from './security/session.js';
import { issueSessionCookie } from './auth-middleware.js';
import {
    migrateSettings,
    migrateCollectionItems,
    getDefaultTokenStatus,
} from './security/settings-schema.js';
import { resolveGithubOAuthConfig } from './security/github-oauth.js';
import {
    getCachedPublicBody,
    setCachedPublicBody,
    clearPublicBodyCache,
    clearRenderCache,
    cacheOwnerKey,
} from './subscription/output-cache.js';
import {
    mergeNodeInspectionSettings,
    redactNodeInspectionSettings,
} from './inspection/inspection-settings.js';

const PROFILE_DOWNLOAD_COUNT_PREFIX = 'misub_profile_download_count_';

/**
 * 公开接口响应体缓存（isolate 内存，30 秒）。
 * /public/profiles 每次都要全量读 settings+profiles+subscriptions 并聚合，
 * /public/config 每次读 settings；公开页刷新/爬虫会把这笔开销放大成 1102。
 * 保存设置/订阅时主动清缓存（见 handleSettingsSave/handleMisubsSave），
 * 跨 isolate 最多陈旧 30 秒。Cache-Control 同步给浏览器/CDN 30 秒。
 */
const PUBLIC_BODY_CACHE_TTL_MS = 30 * 1000;

function publicCachedJsonResponse(cacheKey, buildData, extraHeaders = {}) {
    if (cacheKey) {
        const hit = getCachedPublicBody(cacheKey);
        if (hit) {
            return new Response(hit, {
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'public, max-age=30',
                    'X-MiSub-Cache': 'HIT',
                    ...extraHeaders,
                },
            });
        }
    }
    const body = JSON.stringify(buildData());
    if (cacheKey) setCachedPublicBody(cacheKey, body, PUBLIC_BODY_CACHE_TTL_MS);
    return new Response(body, {
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=30',
            'X-MiSub-Cache': 'MISS',
            ...extraHeaders,
        },
    });
}

/** 设置/订阅变更后清公开缓存与渲染缓存（本 isolate 立即生效）。 */
export function clearPublicCaches() {
    clearPublicBodyCache();
    clearRenderCache();
}


function normalizeLoginPath(customLoginPath) {
    if (typeof customLoginPath !== 'string') return '/login';
    const normalized = customLoginPath.trim().replace(/^\/+/, '');
    return normalized && normalized !== 'login' ? `/${normalized}` : '/login';
}

/**
 * 安全状态标记（供前端强提示）：默认密码、默认 token、内网订阅开关、OAuth 是否启用。
 * 只回布尔/来源枚举，绝不回 token/密码本身。
 */
export async function buildSecurityStatus(env, settings = {}) {
    const merged = { ...defaultSettings, ...settings };
    let passwordStatus = { source: 'unknown', isDefault: false };
    try {
        passwordStatus = await getPasswordStatus(env);
    } catch (_) {
        /* 状态读取失败不阻断主流程 */
    }
    const defaultTokens = getDefaultTokenStatus(merged);
    return {
        defaultPassword: passwordStatus.isDefault === true,
        passwordSource: passwordStatus.source,
        hasLegacyPasswordBackup: passwordStatus.hasLegacyBackup === true,
        defaultTokens,
        hasDefaultToken: defaultTokens.hasDefaultToken,
        allowPrivateSubscriptionUrls: merged.allowPrivateSubscriptionUrls === true,
        githubOAuthEnabled: resolveGithubOAuthConfig(env, merged).source !== 'none',
        githubOAuthSource: resolveGithubOAuthConfig(env, merged).source,
    };
}

function normalizeProfile(profile = {}) {
    const normalized = { ...profile };
    normalized.subscriptions = Array.isArray(profile.subscriptions) ? profile.subscriptions : [];
    normalized.manualNodes = Array.isArray(profile.manualNodes) ? profile.manualNodes : [];
    normalized.subProfiles = Array.isArray(profile.subProfiles) ? profile.subProfiles : [];
    normalized.enabled = profile.enabled !== false;
    normalized.isPublic = profile.isPublic === true;
    normalized.downloadCount = Number(profile.downloadCount) || 0;
    return normalized;
}

async function attachProfileDownloadCounts(storageAdapter, profiles) {
    if (!Array.isArray(profiles) || profiles.length === 0) return profiles;

    // [Fix] 计数 key 恒定用内部主键；legacy key（曾用 customId）读到后自愈回写
    const readCount = async (profile) => {
        const currentKey = `${PROFILE_DOWNLOAD_COUNT_PREFIX}${profile.id}`;
        const current = Number(await storageAdapter.get(currentKey));
        if (current) return current;
        if (!profile.customId) return 0;
        const legacyKey = `${PROFILE_DOWNLOAD_COUNT_PREFIX}${profile.customId}`;
        const legacy = Number(await storageAdapter.get(legacyKey));
        if (legacy) {
            await storageAdapter.put(currentKey, legacy).catch(() => {});
            return legacy;
        }
        return 0;
    };

    const counts = await Promise.all(profiles.map((profile) => readCount(profile)));

    return profiles.map((profile, index) =>
        normalizeProfile({
            ...profile,
            downloadCount: Number(counts[index]) || Number(profile.downloadCount) || 0,
        })
    );
}

function stripTransientSubscriptionFields(sub) {
    if (!sub || typeof sub !== 'object') return sub;
    if (
        !Object.prototype.hasOwnProperty.call(sub, 'nodeCacheUpdatedAt') &&
        !Object.prototype.hasOwnProperty.call(sub, 'nodeCacheCount')
    ) {
        return sub;
    }
    const { nodeCacheUpdatedAt: _updatedAt, nodeCacheCount: _count, ...clean } = sub;
    return clean;
}

async function attachSubscriptionNodeCacheMeta(storageAdapter, misubs) {
    if (!Array.isArray(misubs) || misubs.length === 0) return misubs;

    return Promise.all(
        misubs.map(async (sub) => {
            if (
                sub?.enableNodeCache !== true ||
                typeof sub?.url !== 'string' ||
                !/^https?:\/\//i.test(sub.url)
            ) {
                return sub;
            }
            const cached = await readSubscriptionNodeCache(storageAdapter, sub);
            const updatedAt =
                typeof cached?.updatedAt === 'string' && cached.updatedAt.trim()
                    ? cached.updatedAt.trim()
                    : null;
            const count = Array.isArray(cached?.nodes) ? cached.nodes.length : 0;
            return {
                ...sub,
                nodeCacheUpdatedAt: updatedAt,
                nodeCacheCount: count,
            };
        })
    );
}

function isStorageUnavailableError(error) {
    const message = String(error?.message || error || '').toLowerCase();
    return (
        message.includes('kv storage is paused') ||
        message.includes('storage is paused') ||
        message.includes('namespace is paused')
    );
}

/**
 * 获取存储适配器实例
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Object>} 存储适配器实例
 */
async function getStorageAdapter(env) {
    const storageType = await StorageFactory.getStorageType(env);
    return StorageFactory.createAdapter(env, storageType);
}

/**
 * 稳定序列化（键序无关）：条目经前端往返/TG 写入后键序可能不同，
 * 直接 JSON.stringify 比较会把没变的 193 个手动节点全判为已修改，
 * 然后逐条写回把子请求额度打满（保存 503 的主因之一）。
 */
function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// 服务端运行时字段：不是用户编辑内容，变化不触发保存写，
// 保存时以库里最新值为准，避免前端旧快照覆盖刚刷新的流量/节点数。
const SUB_RUNTIME_FIELDS = [
    'nodeCount',
    'userInfo',
    'lastUpdate',
    'lastError',
    'lastGoodNodeCount',
    'detectedName',
    'lastNotifiedExpire',
    'lastNotifiedTraffic',
];

function comparableItem(type, item) {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    if (type === 'profiles') {
        // 下载计数有独立计数键，profile 里的 downloadCount 只是展示镜像
        delete copy.downloadCount;
    } else {
        for (const field of SUB_RUNTIME_FIELDS) delete copy[field];
        delete copy.nodeCacheUpdatedAt;
        delete copy.nodeCacheCount;
    }
    return copy;
}

/**
 * 稀疏排序序号：只给新插入/被移动的条目赋新值，其余保留原 sortIndex。
 *
 * 旧实现每次保存都按位置重编 sortIndex=index：新节点 unshift 到队头
 * （或删掉靠前的条目）会让后面上千条的 sortIndex 全部 ±1，变化检测
 * 把它们全判为已修改，整表重写——1700 条时单次保存约 1700 行写
 * （连 updated_at 索引约 3400），橘子监控一轮多次保存即可烧穿
 * D1 免费版每日 10 万行写额度（2026-12-21 上午两轮即耗尽）。
 *
 * 现在保留已有 sortIndex 的最长严格递增子序列（未动条目零写入），
 * 其余条目在相邻保留值之间的空隙里均匀取值；队头新条目取
 * 首个保留值之前的大步长负值，队尾取之后的大步长正值。
 * 顺序仍由 sortIndex 唯一决定，读侧排序口径不变。
 */
const SORT_INDEX_STEP = 1024;

export function assignSparseSortIndexes(items) {
    const values = items.map((item) =>
        Number.isFinite(Number(item?.sortIndex)) && item?.sortIndex !== null && item?.sortIndex !== undefined && item?.sortIndex !== ''
            ? Number(item.sortIndex)
            : null
    );
    // 最长严格递增子序列（保留集）：patience sorting + 前驱回溯
    const tails = []; // tails[k] = 长度 k+1 的递增子序列末尾条目下标
    const prev = new Array(items.length).fill(-1);
    for (let i = 0; i < items.length; i += 1) {
        if (values[i] === null) continue;
        let lo = 0;
        let hi = tails.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (values[tails[mid]] < values[i]) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0) prev[i] = tails[lo - 1];
        tails[lo] = i;
    }
    const keep = new Set();
    for (let i = tails.length ? tails[tails.length - 1] : -1; i !== -1; i = prev[i]) {
        keep.add(i);
    }

    const result = new Array(items.length);
    let i = 0;
    while (i < items.length) {
        if (keep.has(i)) {
            result[i] = values[i];
            i += 1;
            continue;
        }
        // 一段连续待赋值的条目 [i, j)，左右锚点为保留值（或无）
        let j = i;
        while (j < items.length && !keep.has(j)) j += 1;
        const count = j - i;
        const left = i > 0 ? result[i - 1] : null;
        const right = j < items.length ? values[j] : null;
        for (let k = 0; k < count; k += 1) {
            if (left !== null && right !== null) {
                result[i + k] = left + ((right - left) * (k + 1)) / (count + 1);
            } else if (right !== null) {
                result[i + k] = right - SORT_INDEX_STEP * (count - k);
            } else if (left !== null) {
                result[i + k] = left + SORT_INDEX_STEP * (k + 1);
            } else {
                result[i + k] = SORT_INDEX_STEP * (i + k);
            }
        }
        i = j;
    }
    // 空隙耗尽（浮点精度下相邻值相等）时整表按大步长重编，保序优先；
    // 正常插入/删除永远走不到这里。
    for (let k = 1; k < result.length; k += 1) {
        if (!(result[k] > result[k - 1])) {
            return items.map((_, index) => SORT_INDEX_STEP * index);
        }
    }
    return result;
}

function normalizeCollectionForSave(type, items) {
    if (!Array.isArray(items)) return items;
    const migrated = migrateCollectionItems(items).items;
    const sortIndexes = assignSparseSortIndexes(migrated);
    if (type === 'profiles') {
        return migrated.map((profile, index) => ({
            ...normalizeProfile(profile),
            sortIndex: sortIndexes[index],
        }));
    }
    return migrated.map((sub, index) => ({
        ...stripTransientSubscriptionFields(sub),
        sortIndex: sortIndexes[index],
    }));
}

/**
 * 只持久化真正变化的条目。
 * - D1：变化行走 db.batch（一批一次子请求），删除同理；
 * - KV：集合未变跳过整表 put（省写额度与大 payload 序列化），
 *   变了才整表写（KV 无行级写，保持原子性）；
 * - 无基线（读失败）时退回全量写，保证不丢数据。
 * @returns {Promise<{changed:boolean, changedIds:Set<string>, removedIds:string[]}>}
 */
async function persistCollection(storageAdapter, type, currentItems, finalItems) {
    const isProfile = type === 'profiles';
    const table = isProfile ? 'profiles' : 'subscriptions';
    const kvKey = isProfile ? KV_KEY_PROFILES : KV_KEY_SUBS;

    if (!Array.isArray(currentItems)) {
        if (storageAdapter.type !== STORAGE_TYPES.KV && storageAdapter.putItemsBatch) {
            await storageAdapter.putItemsBatch(table, finalItems);
        } else {
            await storageAdapter.put(kvKey, finalItems);
        }
        return {
            changed: true,
            changedIds: new Set(finalItems.map((item) => item.id)),
            removedIds: [],
        };
    }

    const currentNormalized = normalizeCollectionForSave(type, currentItems);
    const currentMap = new Map(currentNormalized.map((item) => [item.id, item]));
    const finalMap = new Map(finalItems.map((item) => [item.id, item]));

    const changedItems = [];
    const changedIds = new Set();
    for (const item of finalItems) {
        const existing = currentMap.get(item.id);
        if (
            !existing ||
            stableStringify(comparableItem(type, existing)) !==
                stableStringify(comparableItem(type, item))
        ) {
            changedIds.add(item.id);
            if (!isProfile && existing) {
                // 运行时字段以库里最新为准，不被前端旧快照覆盖
                const merged = { ...item };
                for (const field of SUB_RUNTIME_FIELDS) {
                    if (existing[field] !== undefined) merged[field] = existing[field];
                }
                changedItems.push(merged);
            } else {
                changedItems.push(item);
            }
        }
    }
    const removedIds = currentNormalized
        .filter((item) => item.id && !finalMap.has(item.id))
        .map((item) => item.id);

    const changed = changedItems.length > 0 || removedIds.length > 0;
    if (!changed) {
        return { changed: false, changedIds, removedIds };
    }

    if (storageAdapter.type === STORAGE_TYPES.KV) {
        await storageAdapter.put(kvKey, finalItems);
    } else if (storageAdapter.putItemsBatch && storageAdapter.deleteItemsBatch) {
        await storageAdapter.putItemsBatch(table, changedItems);
        await storageAdapter.deleteItemsBatch(table, removedIds);
    } else {
        // 无 batch 的适配器（测试 mock/旧实现）：只写变化行，限并发 8
        const putItem = isProfile
            ? storageAdapter.putProfile?.bind(storageAdapter)
            : storageAdapter.putSubscription?.bind(storageAdapter);
        const deleteItem = isProfile
            ? storageAdapter.deleteProfileById?.bind(storageAdapter)
            : storageAdapter.deleteSubscriptionById?.bind(storageAdapter);
        if (!putItem || !deleteItem) {
            await storageAdapter.put(kvKey, finalItems);
        } else {
            const tasks = [
                ...changedItems.map((item) => () => putItem(item)),
                ...removedIds.map((id) => () => deleteItem(id)),
            ];
            for (let i = 0; i < tasks.length; i += 8) {
                await Promise.all(tasks.slice(i, i + 8).map((task) => task()));
            }
        }
    }

    return { changed: true, changedIds, removedIds };
}

/**
 * 处理数据获取API
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleDataRequest(env, context = null) {
    let storageType = 'unknown';
    try {
        storageType = await StorageFactory.getStorageType(env);
        if (storageType === 'd1' && !env.MISUB_DB) {
            console.error('[API Error /data] D1 binding missing while storageType=d1');
        }
        if (storageType === 'kv' && !StorageFactory.resolveKV(env)) {
            console.error('[API Error /data] KV binding missing while storageType=kv');
        }
        const storageAdapter = StorageFactory.createAdapter(env, storageType);
        const cachedSettings = await SettingsCache.get(env);
        const [rawMisubs, rawProfiles, settings, ruleTemplates] = await Promise.all([
            typeof storageAdapter.getAllSubscriptions === 'function'
                ? storageAdapter.getAllSubscriptions()
                : storageAdapter.get(KV_KEY_SUBS).then((res) => res || []),
            typeof storageAdapter.getAllProfiles === 'function'
                ? storageAdapter.getAllProfiles()
                : storageAdapter.get(KV_KEY_PROFILES).then((res) => res || []),
            Promise.resolve(cachedSettings || {}).then((res) => res || {}),
            listRuleTemplates(storageAdapter).catch((error) => {
                console.warn(
                    '[API /data] Failed to load custom rule templates:',
                    error?.message || error
                );
                return [];
            }),
        ]);
        const profiles = await attachProfileDownloadCounts(storageAdapter, rawProfiles);

        // 自动迁移旧版 profile ID（去除 'profile_' 前缀）
        // 并为存量订阅组补齐 linkId（= 原 id），保证升级后旧订阅链接不断
        const profileIdsMigrated = migrateProfileIds(profiles);
        const profileLinkIdsMigrated = migrateProfileLinkIds(profiles);
        if (profileIdsMigrated || profileLinkIdsMigrated) {
            const persisted =
                typeof storageAdapter.putAllProfiles === 'function'
                    ? storageAdapter.putAllProfiles(profiles)
                    : storageAdapter.put(KV_KEY_PROFILES, profiles);
            Promise.resolve(persisted).catch((err) =>
                console.error('[Migration] Failed to persist migrated profile IDs:', err)
            );
        }
        const migratedSettings = migrateSettings(settings).settings;
        const config = {
            ...defaultSettings,
            ...migratedSettings,
            storageType,
            isDefaultPassword: await isUsingDefaultPassword(env),
            securityStatus: await buildSecurityStatus(env, migratedSettings),
        };

        // D1 节点持久化：订阅列表的 nodeCount/userInfo 以快照为准，
        // 同时借这次管理端访问做一次到期检查（免费版 Worker 没有可靠定时）。
        const persistenceEnabled = isNodePersistenceEnabled(env, config);
        let misubs = rawMisubs;
        if (persistenceEnabled) {
            misubs = await decorateSubscriptionsWithSnapshots(env, rawMisubs);
            // 自动流程已砍：打开后台不再顺带到期刷新/推进回填，
            // 节点快照刷新改由后台手动触发（Cron 手动按钮/单订阅刷新）。
        }
        misubs = await attachSubscriptionNodeCacheMeta(storageAdapter, misubs);

        // 自动流程已砍：打开后台不再顺带检查 WebDAV 自动备份，
        // 备份改由后台手动运行。
        return createJsonResponse({
            misubs: migrateCollectionItems(misubs).items,
            profiles: migrateCollectionItems(profiles).items,
            ruleTemplates,
            config,
            capabilities: getNodePersistenceCapabilities(env, config),
        });
    } catch (e) {
        console.error('[API Error /data] Failed to read from storage', {
            error: e?.message,
            storageType,
            hasKv: !!StorageFactory.resolveKV(env),
            hasD1: !!env?.MISUB_DB,
        });
        return createErrorResponse(e, 500);
    }
}

/**
 * 处理订阅和配置保存API
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
import { applyPatch } from './patch-utils.js';

// ... (existing imports)

/**
 * 处理订阅和配置保存API
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleMisubsSave(request, env, context = null) {
    try {
        let requestData;
        try {
            requestData = await readJsonWithLimit(request, JSON_BODY_LIMITS.large);
        } catch (parseError) {
            console.error('[API Error /misubs] JSON解析失败:', parseError);
            return createJsonResponse(
                {
                    success: false,
                    message:
                        parseError.status === 413
                            ? parseError.message
                            : '请求数据格式错误，请检查数据格式',
                },
                parseError.status || 400
            );
        }

        const { misubs, profiles, diff } = requestData || {};
        const storageAdapter = await getStorageAdapter(env);

        // 基线只读一次：diff 应用、别名存量豁免、变化检测共用。
        // 旧实现全量保存时还要再读一遍 profiles、保存后 list+逐个删
        // 全部节点缓存、再逐个回读保护缓存拼响应，子请求与 CPU 都随
        // 节点数线性膨胀（193 手动节点时保存持续 503）。
        const loadCollection = async (type) => {
            try {
                const getter =
                    type === 'profiles'
                        ? storageAdapter.getAllProfiles
                        : storageAdapter.getAllSubscriptions;
                if (typeof getter === 'function') {
                    const items = await getter.call(storageAdapter);
                    return Array.isArray(items) ? items : [];
                }
                const raw = await storageAdapter.get(
                    type === 'profiles' ? KV_KEY_PROFILES : KV_KEY_SUBS
                );
                return Array.isArray(raw) ? raw : [];
            } catch (error) {
                console.warn(`[API /misubs] Failed to load ${type} baseline:`, error);
                return null;
            }
        };
        const [currentMisubs, currentProfiles] = await Promise.all([
            loadCollection('subscriptions'),
            loadCollection('profiles'),
        ]);

        let finalMisubs = misubs;
        let finalProfiles = profiles;

        if (diff) {
            console.info('[API] Processing Diff Patch...');
            if (!Array.isArray(currentMisubs) || !Array.isArray(currentProfiles)) {
                return createJsonResponse(
                    { success: false, message: '增量更新基线读取失败，请刷新后重试' },
                    503
                );
            }
            finalMisubs = diff.subscriptions
                ? applyPatch(currentMisubs, diff.subscriptions)
                : currentMisubs;
            finalProfiles = diff.profiles
                ? applyPatch(currentProfiles, diff.profiles)
                : currentProfiles;
            // diff 本身不携带顺序，order 是当前完整 id 顺序（重排也走 diff）
            const applyOrder = (items, order) => {
                if (!Array.isArray(order) || order.length === 0) return items;
                const byId = new Map(items.map((item) => [item.id, item]));
                const ordered = [];
                for (const id of order) {
                    if (byId.has(id)) {
                        ordered.push(byId.get(id));
                        byId.delete(id);
                    }
                }
                return [...ordered, ...byId.values()];
            };
            finalMisubs = applyOrder(finalMisubs, diff.order?.subscriptions);
            finalProfiles = applyOrder(finalProfiles, diff.order?.profiles);

            if (!Array.isArray(finalMisubs) || !Array.isArray(finalProfiles)) {
                return createJsonResponse(
                    { success: false, message: '增量更新结果格式错误，请检查补丁数据' },
                    400
                );
            }
        } else {
            if (typeof misubs === 'undefined' || typeof profiles === 'undefined') {
                return createJsonResponse(
                    { success: false, message: '请求体中缺少 misubs 或 profiles 字段' },
                    400
                );
            }
            if (
                (Array.isArray(misubs) &&
                    misubs.some(
                        (item) => !item || typeof item !== 'object' || Array.isArray(item)
                    )) ||
                (Array.isArray(profiles) &&
                    profiles.some(
                        (item) => !item || typeof item !== 'object' || Array.isArray(item)
                    ))
            ) {
                return createJsonResponse(
                    { success: false, message: 'misubs 和 profiles 的条目必须是对象' },
                    400
                );
            }
            if (!Array.isArray(misubs) || !Array.isArray(profiles)) {
                return createJsonResponse(
                    { success: false, message: 'misubs 和 profiles 必须是数组格式' },
                    400
                );
            }
        }

        finalProfiles = normalizeCollectionForSave('profiles', finalProfiles);
        normalizeProfileAliases(finalProfiles);
        const settings = (await SettingsCache.get(env).catch(() => null)) || defaultSettings;
        const aliasCheck = validateProfileAliases(finalProfiles, {
            mytoken: settings.mytoken,
            profileToken: settings.profileToken,
            previousProfiles: currentProfiles,
        });
        if (!aliasCheck.ok) {
            return createJsonResponse(
                {
                    success: false,
                    code: aliasCheck.code,
                    message:
                        aliasCheck.code === 'profile_alias_conflict'
                            ? `订阅 ID "${aliasCheck.alias}" 已被占用`
                            : aliasCheck.code === 'profile_alias_reserved'
                              ? `订阅 ID "${aliasCheck.alias}" 为系统保留值`
                              : `订阅 ID "${aliasCheck.alias}" 不合法：仅允许小写字母、数字、- 和 _，长度 2-${aliasCheck.field === 'linkId' ? 64 : 32}`,
                },
                400
            );
        }
        finalMisubs = normalizeCollectionForSave('subscriptions', finalMisubs);

        // 只写变化：D1 批量行写 / KV 未变跳过整表 put
        let subsResult;
        let profilesResult;
        try {
            [subsResult, profilesResult] = await Promise.all([
                persistCollection(storageAdapter, 'subscriptions', currentMisubs, finalMisubs),
                persistCollection(storageAdapter, 'profiles', currentProfiles, finalProfiles),
            ]);
        } catch (storageError) {
            console.error('[API Error /misubs] Storage put failed:', storageError);
            return createJsonResponse(
                {
                    success: false,
                    message: `数据保存失败: ${storageError.message || '存储服务暂时不可用，请稍后重试'}`,
                },
                500
            );
        }

        const anyChanged = subsResult.changed || profilesResult.changed;

        if (anyChanged) {
            // 聚合缓存失效只写世代号（1 次 put），不再 list+逐个 delete；
            // 单机场保护性缓存保留。失败不影响已落库的保存结果。
            try {
                const preserveKeys = finalMisubs
                    .filter((sub) => sub?.enableNodeCache === true)
                    .map((sub) => buildSubscriptionNodeCacheKey(sub));
                await invalidateNodeCaches(storageAdapter, { preserveKeys });
                console.info(
                    `[API] Node cache generation bumped after save, preserved ${preserveKeys.length} protective caches`
                );
            } catch (cacheError) {
                console.warn('[API] Failed to invalidate node caches:', cacheError.message);
            }
            clearPublicCaches();
        }

        // 以下都是非关键副作用：响应先行，waitUntil 后台处理，
        // 不再占用保存请求的子请求/CPU 预算。
        const backgroundTasks = [];

        // 删除订阅：清理节点快照与保护性缓存，避免孤儿数据
        if (subsResult.removedIds.length > 0) {
            const removedSubs = (currentMisubs || []).filter((sub) =>
                subsResult.removedIds.includes(sub.id)
            );
            backgroundTasks.push(
                (async () => {
                    if (env?.MISUB_DB) {
                        await Promise.all(
                            subsResult.removedIds.map((id) =>
                                deleteNodeSnapshotsForSubscription(env, id).catch(() => false)
                            )
                        );
                    }
                    if (typeof storageAdapter.delete === 'function') {
                        await Promise.all(
                            removedSubs.map((sub) =>
                                storageAdapter
                                    .delete(buildSubscriptionNodeCacheKey(sub))
                                    .catch(() => false)
                            )
                        );
                    }
                })()
            );
        }

        // 自动流程已砍：保存订阅不再自动发临期/流量通知，
        // 通知改由后台手动触发刷新时检查。

        if (backgroundTasks.length > 0) {
            const background = Promise.all(backgroundTasks).catch((error) =>
                console.warn('[API] Save background tasks failed:', error?.message || error)
            );
            if (typeof context?.waitUntil === 'function') {
                context.waitUntil(background);
            } else {
                void background;
            }
        }

        // 响应不再逐个回读保护缓存拼 nodeCacheCount（前端保留本地值），
        // 保存响应只回已落库的集合本身。
        return createJsonResponse({
            success: true,
            message: diff ? '增量更新已保存' : '订阅源及订阅组已保存',
            data: {
                misubs: finalMisubs,
                profiles: finalProfiles,
            },
        });
    } catch (e) {
        console.error('[API Error /misubs] Uncaught error:', e);
        return createJsonResponse(
            {
                success: false,
                message: `保存失败: ${e.message || '服务器内部错误，请稍后重试'}`,
            },
            500
        );
    }
}

/**
 * 处理设置获取API
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
function redactSettingsForResponse(settings = {}) {
    return {
        ...settings,
        webdavBackup: settings.webdavBackup
            ? { ...settings.webdavBackup, password: '' }
            : settings.webdavBackup,
        // AI 运维 key 不回显前端；hasApiKey 供设置页显示「已配置」状态
        aiOps: settings.aiOps
            ? {
                  ...settings.aiOps,
                  apiKey: '',
                  hasApiKey: Boolean(String(settings.aiOps.apiKey || '').trim()),
              }
            : settings.aiOps,
        // 节点检测密钥（IP 情报/真实检测服务）不回显前端
        nodeInspection: settings.nodeInspection
            ? redactNodeInspectionSettings(settings.nodeInspection)
            : settings.nodeInspection,
        // GitHub OAuth Secret 不回显前端；hasClientSecret 供设置页显示状态
        githubOAuth: settings.githubOAuth
            ? {
                  clientId: settings.githubOAuth.clientId || '',
                  clientSecret: '',
                  hasClientSecret: Boolean(
                      String(settings.githubOAuth.clientSecret || '').trim()
                  ),
                  allowedUsers: settings.githubOAuth.allowedUsers || '',
              }
            : settings.githubOAuth,
    };
}

export async function handleSettingsGet(env) {
    try {
        const storageType = await StorageFactory.getStorageType(env);
        const settings = (await SettingsCache.get(env)) || {};
        const merged = { ...defaultSettings, ...migrateSettings(settings).settings };
        return createJsonResponse({
            ...redactSettingsForResponse(merged),
            securityStatus: await buildSecurityStatus(env, merged),
            capabilities: getNodePersistenceCapabilities(env, {
                ...merged,
                storageType,
            }),
        });
    } catch (e) {
        if (isStorageUnavailableError(e)) {
            return createJsonResponse({
                ...defaultSettings,
                storageType: 'kv',
                storageUnavailable: true,
            });
        }
        return createErrorResponse('读取设置失败', 500);
    }
}

/**
 * 处理设置保存API
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleSettingsSave(request, env, context = null) {
    try {
        const newSettings = await readJsonWithLimit(request, JSON_BODY_LIMITS.large);
        // capabilities 是服务端派生的只读描述，任何客户端都不该把它写进设置。
        if (newSettings && typeof newSettings === 'object') {
            delete newSettings.capabilities;
            // securityStatus 是服务端派生的只读标记，不能写回 settings。
            delete newSettings.securityStatus;
            delete newSettings.isDefaultPassword;
        }

        // 安全相关字段类型校验（其余字段保持透传兼容，不做白名单以免误伤前端新字段）
        if (!newSettings || typeof newSettings !== 'object' || Array.isArray(newSettings)) {
            return createJsonResponse({ success: false, message: '设置数据格式错误' }, 400);
        }
        for (const field of ['mytoken', 'profileToken', 'customLoginPath', 'cronSecret']) {
            if (
                newSettings[field] !== undefined &&
                newSettings[field] !== null &&
                typeof newSettings[field] !== 'string'
            ) {
                return createJsonResponse(
                    { success: false, message: `${field} 必须是字符串` },
                    400
                );
            }
        }
        for (const field of ['enablePublicPage', 'allowPrivateSubscriptionUrls']) {
            if (newSettings[field] !== undefined && typeof newSettings[field] !== 'boolean') {
                return createJsonResponse(
                    { success: false, message: `${field} 必须是布尔值` },
                    400
                );
            }
        }

        const reservedPathRoots = new Set([
            'settings',
            'login',
            'groups',
            'nodes',
            'subscriptions',
            'dashboard',
            'api',
            'explore',
            'sub',
            'cron',
            'assets',
            '@vite',
            'public',
            'profile',
            'logout',
            'auth_debug',
            'auth_check',
            'data',
            'kv_test',
            'clients',
            'system',
            'github',
            'telegram',
            'test_notification',
            'misubs',
            'node_count',
            'nodes',
            'fetch_external_url',
            'batch_update_nodes',
            'subscription_nodes',
            'debug_subscription',
            'preview',
        ]);

        const normalizePathRoot = (value) => {
            if (typeof value !== 'string') return '';
            return value.trim().replace(/^\/+/, '').split('/')[0].toLowerCase();
        };

        const rejectReservedValue = (value, fieldLabel) => {
            const pathRoot = normalizePathRoot(value);
            if (pathRoot && reservedPathRoots.has(pathRoot)) {
                return createJsonResponse(
                    {
                        success: false,
                        message: `"/${pathRoot}" 是系统保留路径，不可用作${fieldLabel}`,
                    },
                    400
                );
            }
            return null;
        };

        // 校验 customLoginPath 是否为系统保留路径
        if (newSettings.customLoginPath) {
            const rejected = rejectReservedValue(newSettings.customLoginPath, '自定义登录路径');
            if (rejected) return rejected;
        }

        // 订阅 Token 也不能使用会和路由冲突的保留路径
        if (newSettings.mytoken && newSettings.mytoken !== 'auto') {
            const rejected = rejectReservedValue(newSettings.mytoken, '自定义订阅Token');
            if (rejected) return rejected;
        }
        if (newSettings.profileToken && newSettings.profileToken !== 'profiles') {
            const rejected = rejectReservedValue(newSettings.profileToken, '订阅组分享Token');
            if (rejected) return rejected;
        }

        // Telegram 运维字段校验：白名单必须是 ID 数组，aiOps 字段类型受限
        if (newSettings.telegramAdminChatIds !== undefined) {
            const raw = Array.isArray(newSettings.telegramAdminChatIds)
                ? newSettings.telegramAdminChatIds
                : String(newSettings.telegramAdminChatIds || '').split(/[,，\s]+/);
            const ids = [...new Set(raw.map((id) => String(id ?? '').trim()).filter(Boolean))];
            if (ids.length > 20 || ids.some((id) => !/^-?\d+$/.test(id))) {
                return createJsonResponse(
                    {
                        success: false,
                        message: 'telegramAdminChatIds 必须是最多 20 个数字 Chat ID',
                    },
                    400
                );
            }
            newSettings.telegramAdminChatIds = ids;
        }
        if (newSettings.aiOps !== undefined) {
            if (
                !newSettings.aiOps ||
                typeof newSettings.aiOps !== 'object' ||
                Array.isArray(newSettings.aiOps)
            ) {
                return createJsonResponse({ success: false, message: 'aiOps 必须是对象' }, 400);
            }
            const { enabled, baseUrl, apiKey, model } = newSettings.aiOps;
            if (
                (enabled !== undefined && typeof enabled !== 'boolean') ||
                (baseUrl !== undefined && typeof baseUrl !== 'string') ||
                (apiKey !== undefined && typeof apiKey !== 'string') ||
                (model !== undefined && typeof model !== 'string')
            ) {
                return createJsonResponse({ success: false, message: 'aiOps 字段类型不正确' }, 400);
            }
            if (baseUrl && !/^https?:\/\//i.test(baseUrl.trim())) {
                return createJsonResponse(
                    { success: false, message: 'aiOps.baseUrl 必须是 http(s) 地址' },
                    400
                );
            }
            // hasApiKey 是服务端派生标记，不落库
            delete newSettings.aiOps.hasApiKey;
        }
        if (newSettings.githubOAuth !== undefined) {
            if (
                !newSettings.githubOAuth ||
                typeof newSettings.githubOAuth !== 'object' ||
                Array.isArray(newSettings.githubOAuth)
            ) {
                return createJsonResponse({ success: false, message: 'githubOAuth 必须是对象' }, 400);
            }
            const { clientId, clientSecret, allowedUsers } = newSettings.githubOAuth;
            if (
                (clientId !== undefined && typeof clientId !== 'string') ||
                (clientSecret !== undefined && typeof clientSecret !== 'string') ||
                (allowedUsers !== undefined && typeof allowedUsers !== 'string')
            ) {
                return createJsonResponse({ success: false, message: 'githubOAuth 字段类型不正确' }, 400);
            }
            delete newSettings.githubOAuth.hasClientSecret;
        }

        if (
            newSettings.nodeInspection !== undefined &&
            (!newSettings.nodeInspection ||
                typeof newSettings.nodeInspection !== 'object' ||
                Array.isArray(newSettings.nodeInspection))
        ) {
            return createJsonResponse(
                { success: false, message: 'nodeInspection 必须是对象' },
                400
            );
        }

        const storageAdapter = await getStorageAdapter(env);
        const oldSettings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
        // nodeInspection 密钥置空/缺失表示不修改；深合并默认值并校验枚举/范围
        if (newSettings.nodeInspection !== undefined) {
            newSettings.nodeInspection = mergeNodeInspectionSettings(
                newSettings.nodeInspection,
                oldSettings.nodeInspection
            );
        }
        // aiOps.apiKey 置空/缺失表示不修改（沿用 webdav 密码模式）
        if (newSettings.aiOps && oldSettings.aiOps) {
            const incomingKey = newSettings.aiOps.apiKey;
            if (incomingKey === '' || incomingKey == null) {
                newSettings.aiOps = {
                    ...newSettings.aiOps,
                    apiKey: oldSettings.aiOps.apiKey || '',
                };
            }
        }
        // githubOAuth.clientSecret 置空/缺失表示不修改
        if (newSettings.githubOAuth && oldSettings.githubOAuth) {
            const incomingSecret = newSettings.githubOAuth.clientSecret;
            if (incomingSecret === '' || incomingSecret == null) {
                newSettings.githubOAuth = {
                    ...newSettings.githubOAuth,
                    clientSecret: oldSettings.githubOAuth.clientSecret || '',
                };
            }
        }
        if (newSettings.webdavBackup && oldSettings.webdavBackup) {
            const incomingPassword = newSettings.webdavBackup.password;
            if (incomingPassword === '' || incomingPassword == null) {
                newSettings.webdavBackup = {
                    ...newSettings.webdavBackup,
                    password: oldSettings.webdavBackup.password,
                };
            }
        }
        const finalSettings = migrateSettings({ ...oldSettings, ...newSettings }).settings;
        delete finalSettings.securityStatus;
        delete finalSettings.capabilities;
        delete finalSettings.isDefaultPassword;
        if (finalSettings.aiOps) delete finalSettings.aiOps.hasApiKey;
        if (finalSettings.githubOAuth) delete finalSettings.githubOAuth.hasClientSecret;
        finalSettings.allowPrivateSubscriptionUrls =
            finalSettings.allowPrivateSubscriptionUrls === true;

        // 节点持久化只能建立在 D1 上；未满足条件时强制关闭，避免 UI 残留脏状态。
        // 注意：这里必须用「本次保存后」的 storageType，否则用户在系统设置里
        // 从 KV 切到 D1 的保存请求会被旧值覆盖回去。
        const previousStorageType = await StorageFactory.getStorageType(env);
        const nextStorageType =
            finalSettings.storageType === 'd1' || finalSettings.storageType === 'kv'
                ? finalSettings.storageType
                : previousStorageType;
        finalSettings.storageType = nextStorageType;
        const persistenceAvailable = isNodePersistenceAvailable(env, {
            ...finalSettings,
            storageType: nextStorageType,
        });
        if (!persistenceAvailable) {
            finalSettings.enableNodePersistence = false;
            finalSettings.autoUpdateInterval = 0;
        } else if (finalSettings.enableNodePersistence !== true) {
            finalSettings.autoUpdateInterval = 0;
        }

        // 设置未变（前端常整包回传）：跳过全部写与缓存失效，
        // 避免每次点保存都三写存储 + 清全站节点缓存。
        const preferencesOnlyEarly =
            request.headers.get('x-misub-save-scope') === 'preferences';
        const settingsUnchanged =
            stableStringify(finalSettings) ===
            stableStringify(migrateSettings(oldSettings).settings);
        // 双存储时不早退：另一端可能还留着旧值，靠本次双写自愈；
        // 但下面会跳过缓存失效与 TG 通知。
        const dualStorage = Boolean(env?.MISUB_DB && StorageFactory.resolveKV(env));
        if (settingsUnchanged && !preferencesOnlyEarly && !dualStorage) {
            return createJsonResponse({
                success: true,
                message: '设置已保存',
                data: redactSettingsForResponse(finalSettings),
            });
        }

        // 每种已绑定存储只写一次并行落库（旧实现主存储+D1+KV 最多三写同一份；
        // 未绑定的一端 createAdapter 必抛错还白等一轮）。
        // 双写保留：SettingsCache 读取优先 D1，只写一端会读到另一端旧值。
        try {
            const writes = [storageAdapter.put(KV_KEY_SETTINGS, finalSettings)];
            if (env?.MISUB_DB && storageAdapter.type !== STORAGE_TYPES.D1) {
                writes.push(
                    StorageFactory.createAdapter(env, STORAGE_TYPES.D1)
                        .put(KV_KEY_SETTINGS, finalSettings)
                        .catch((syncError) =>
                            console.warn(
                                '[API] Failed to sync settings to D1:',
                                syncError?.message || syncError
                            )
                        )
                );
            }
            if (StorageFactory.resolveKV(env) && storageAdapter.type !== STORAGE_TYPES.KV) {
                writes.push(
                    StorageFactory.createAdapter(env, STORAGE_TYPES.KV)
                        .put(KV_KEY_SETTINGS, finalSettings)
                        .catch((syncError) =>
                            console.warn(
                                '[API] Failed to sync settings to KV:',
                                syncError?.message || syncError
                            )
                        )
                );
            }
            await Promise.all(writes);
        } catch (storageError) {
            if (isStorageUnavailableError(storageError)) {
                return createJsonResponse(
                    {
                        success: false,
                        message:
                            'KV 存储已暂停，设置当前无法保存。请先恢复 KV 绑定，或配置 D1 后切换到 D1 存储。',
                    },
                    503
                );
            }
            throw storageError;
        }

        SettingsCache.clear();
        clearPublicCaches();

        // 启用节点持久化（首次或关闭后重开）= 立刻做一次全量拉取，等价一次 Cron。
        // 用户无感：后台通过内部接口自触发链推进，页面关掉也能继续。
        const persistenceJustEnabled =
            finalSettings.enableNodePersistence === true &&
            isNodePersistenceEnabled(env, finalSettings) &&
            (oldSettings.enableNodePersistence !== true ||
                oldSettings.storageType !== finalSettings.storageType);
        if (persistenceJustEnabled) {
            try {
                await invalidateNodeCaches(storageAdapter);
            } catch (cacheError) {
                console.warn(
                    '[API] Failed to purge node caches:',
                    cacheError?.message || cacheError
                );
            }
            const backfillContext = { ...(context || {}), env };
            const backfillRun = (async () => {
                const started = await startNodeBackfill(env, { requestUrl: request.url });
                if (started.started && started.total > 0) {
                    await runNextBackfillBatch(env, {
                        requestUrl: request.url,
                        state: started.state,
                    });
                }
                return started;
            })().catch((error) =>
                console.warn('[NodePersistence] backfill start failed:', error?.message || error)
            );
            if (typeof backfillContext.waitUntil === 'function') {
                backfillContext.waitUntil(backfillRun);
            } else {
                void backfillRun;
            }
        }

        // 纯界面偏好的保存（客户端用 X-MiSub-Save-Scope: preferences 声明，
        // 目前只有「忽略的待处理项」走这条路）不需要让整站节点缓存失效，
        // 也不该给用户发一条「设置已更新」的 TG 消息 ——
        // 「忽略」是轻量动作，每次都触发通知 + 全量缓存重建会很扰民。
        // 用请求头而不是在 body 里塞标记：body 会被 { ...oldSettings, ...newSettings }
        // 合并进设置并持久化，标记会变成脏数据。
        // 注意：只有确实不影响节点处理的载荷才允许带这个头，
        // 否则会漏掉必要的缓存失效。
        const preferencesOnly = request.headers.get('x-misub-save-scope') === 'preferences';

        if (!preferencesOnly && !settingsUnchanged) {
            // 世代号失效聚合缓存（1 次 put），不再读全量订阅+逐个删缓存；
            // 单机场保护性缓存天然保留。
            try {
                await invalidateNodeCaches(storageAdapter);
            } catch (cacheError) {
                console.warn('[API] Failed to clear node caches:', cacheError.message);
            }

            const message = `⚙️ *MiSub 设置更新* ⚙️\n\n您的 MiSub 应用设置已成功更新。`;
            const notify = Promise.resolve()
                .then(() => sendTgNotification(finalSettings, message))
                .catch((error) =>
                console.warn('[API] Settings TG notification failed:', error?.message || error)
            );
            if (typeof context?.waitUntil === 'function') {
                context.waitUntil(notify);
            } else {
                void notify;
            }
        }

        return createJsonResponse({
            success: true,
            message: '设置已保存',
            data: redactSettingsForResponse(finalSettings),
        });
    } catch (e) {
        return createErrorResponse('保存设置失败', 500);
    }
}

/**
 * 处理设置重置API
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleSettingsReset(env) {
    try {
        const storageAdapter = await getStorageAdapter(env);

        // 使用存储适配器删除设置（会自动处理 KV 和 D1 映射）
        await storageAdapter.delete(KV_KEY_SETTINGS);

        // 如果存在双存储配置，尝试同时清理另一端
        try {
            if (storageAdapter.type === STORAGE_TYPES.D1) {
                const kvNs = StorageFactory.resolveKV(env);
                if (kvNs) await kvNs.delete(KV_KEY_SETTINGS);
            } else if (env.MISUB_DB) {
                const d1Adapter = StorageFactory.createAdapter(env, STORAGE_TYPES.D1);
                await d1Adapter.delete(KV_KEY_SETTINGS);
            }
        } catch (syncError) {
            console.warn('[API Reset] Dual storage sync cleanup failed:', syncError.message);
        }

        // 清除内存缓存
        SettingsCache.clear();
        clearPublicCaches();

        return createJsonResponse({
            success: true,
            message: '设置已恢复出厂状态',
            data: defaultSettings,
        });
    } catch (e) {
        console.error('[API Error /settings/reset]', e);
        return createErrorResponse('重置设置失败', 500);
    }
}

/**
 * 处理公开订阅组获取API
 * 安全口径：
 * - 查 enablePublicPage：关闭时不返回任何分组（旧版不查开关是漏洞）。
 * - 只返回明确公开字段，绝不返回 profileToken/mytoken/上游地址/备注/密码。
 * - 公开页需要的订阅链接由服务端拼好下发（links/subscriptionUrl），
 *   链接本身含 token 是公开分组的既有语义，仅对 isPublic && enabled 分组下发；
 *   不下发裸 token 字段，前端不要再自己拼链接。
 * 兼容旧调用 handlePublicProfilesRequest(env)。
 */
export async function handlePublicProfilesRequest(requestOrEnv, maybeEnv) {
    const request = maybeEnv ? requestOrEnv : null;
    const env = maybeEnv || requestOrEnv;
    // 缓存键含 origin（响应里拼了绝对订阅链接）；无 request 的旧调用不缓存
    let publicCacheKey = null;
    try {
        if (request?.url)
            publicCacheKey = `public-profiles:${cacheOwnerKey(env)}:${new URL(request.url).origin}`;
    } catch (_) {
        publicCacheKey = null;
    }
    if (publicCacheKey) {
        const hit = getCachedPublicBody(publicCacheKey);
        if (hit) {
            return new Response(hit, {
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'public, max-age=30',
                    'X-MiSub-Cache': 'HIT',
                },
            });
        }
    }
    try {
        const storageAdapter = await getStorageAdapter(env);
        const cachedSettings = await SettingsCache.get(env);
        const [profiles, rawSettings, misubs] = await Promise.all([
            typeof storageAdapter.getAllProfiles === 'function'
                ? storageAdapter.getAllProfiles()
                : storageAdapter.get(KV_KEY_PROFILES).then((res) => res || []),
            Promise.resolve(cachedSettings || {}).then((res) => res || {}),
            // 预览聚合（节点数/流量/更新时间）需要订阅源数据；读不到时降级为空
            (typeof storageAdapter.getAllSubscriptions === 'function'
                ? storageAdapter.getAllSubscriptions()
                : storageAdapter.get(KV_KEY_SUBS).then((res) => res || [])
            ).catch(() => []),
        ]);
        const settings = { ...defaultSettings, ...migrateSettings(rawSettings).settings };
        const publicPageEnabled = settings.enablePublicPage !== false;
        const defaultLocale = settings.defaultLocale || 'zh-CN';
        // 公开页附加功能开关（Star 弹窗/访问计数）：只下发布尔，
        // 旧设置缺失时 migrateSettings 已补默认值（全开）。
        const extras = {
            starPromptEnabled: settings.publicPageExtras?.starPromptEnabled !== false,
            visitCounterEnabled: settings.publicPageExtras?.visitCounterEnabled !== false,
        };

        const hero = {
            title1: settings.heroTitle1 || '你的订阅链接',
            title2: settings.heroTitle2 || '',
            description:
                settings.heroDescription ||
                '浏览并获取由管理员分享的精选订阅组合，一键导入到您的客户端。',
        };

        if (!publicPageEnabled) {
            return publicCachedJsonResponse(publicCacheKey, () => ({
                success: true,
                data: [],
                config: {
                    enablePublicPage: false,
                    announcement: null,
                    hero,
                    guestbook: { enabled: false },
                    customPage: { enabled: false },
                    extras: {
                        starPromptEnabled: false,
                        visitCounterEnabled: false,
                    },
                    defaultLocale,
                },
            }));
        }

        const profileToken = settings.profileToken || 'profiles';
        let origin = '';
        try {
            origin = request?.url ? new URL(request.url).origin : '';
        } catch (_) {
            origin = '';
        }
        if (!origin) {
            const configured = String(
                env?.MISUB_CALLBACK_URL || env?.MISUB_PUBLIC_URL || ''
            ).trim();
            if (configured) {
                try {
                    origin = new URL(
                        /^https?:\/\//i.test(configured) ? configured : `https://${configured}`
                    ).origin;
                } catch (_) {
                    origin = '';
                }
            }
        }

        const buildProfileLinks = (profile) => {
            const identifier = profile.customId || profile.linkId || profile.id;
            const base = `${origin}/${profileToken}/${encodeURIComponent(identifier)}`;
            return {
                subscriptionUrl: base,
                links: {
                    default: base,
                    clash: `${base}?target=clash&builtin=1`,
                    singbox: `${base}?target=singbox`,
                    surge: `${base}?target=surge`,
                    loon: `${base}?target=loon`,
                    quanx: `${base}?target=quanx`,
                    egern: `${base}?target=egern`,
                    base64: `${base}?target=base64`,
                    v2ray: `${base}?target=base64`,
                    shadowrocket: base,
                },
            };
        };

        const announcement = settings.announcement?.enabled
            ? {
                  enabled: true,
                  title: settings.announcement.title || '',
                  content: settings.announcement.content || '',
                  type: settings.announcement.type || 'info',
                  dismissible: settings.announcement.dismissible !== false,
                  updatedAt: settings.announcement.updatedAt,
              }
            : null;

        const guestbook = {
            enabled: settings.guestbook?.enabled !== false,
            requireAudit: settings.guestbook?.requireAudit,
            allowAnonymous: settings.guestbook?.allowAnonymous,
        };

        // 预览聚合：只下发汇总数字（节点数/流量合计/最近更新），
        // 不下发上游地址、节点凭据等任何源站信息。
        const misubById = new Map(
            (Array.isArray(misubs) ? misubs : []).map((item) => [item?.id, item])
        );
        const aggregatePreview = (profile) => {
            let nodeCount = 0;
            let hasNodeCount = false;
            let used = 0;
            let total = 0;
            let latest = new Date(profile.updatedAt || 0).getTime() || 0;
            for (const id of profile.subscriptions || []) {
                const sub = misubById.get(id);
                if (!sub || sub.enabled === false) continue;
                if (Number.isFinite(Number(sub.nodeCount))) {
                    nodeCount += Number(sub.nodeCount) || 0;
                    hasNodeCount = true;
                }
                const info = sub.userInfo || sub.traffic || {};
                const subTotal = Number(info.total || 0);
                if (subTotal > 0) {
                    total += subTotal;
                    used += Number(
                        info.used ?? Number(info.upload || 0) + Number(info.download || 0)
                    ) || 0;
                }
                const time = new Date(sub.lastUpdate || sub.updatedAt || 0).getTime();
                if (Number.isFinite(time) && time > latest) latest = time;
            }
            const manualCount = (profile.manualNodes || []).filter((id) => {
                const node = misubById.get(id);
                return !node || node.enabled !== false;
            }).length;
            if (manualCount > 0) {
                nodeCount += manualCount;
                hasNodeCount = true;
            }
            return {
                nodeCount: hasNodeCount ? nodeCount : null,
                traffic: total > 0 ? { used, total } : null,
                updatedAt: latest ? new Date(latest).toISOString() : profile.updatedAt || null,
            };
        };

        const publicProfiles = profiles
            .map(normalizeProfile)
            .filter((profile) => profile.isPublic && profile.enabled)
            .map((profile) => ({
                id: profile.id,
                name: profile.name,
                description: profile.description || '',
                customId: profile.customId,
                subscriptionCount: (profile.subscriptions || []).length,
                manualNodeCount: (profile.manualNodes || []).length,
                ...aggregatePreview(profile),
                ...buildProfileLinks(profile),
            }));

        const customPage = {
            enabled: settings.customPage?.enabled || false,
            type: settings.customPage?.type || 'html',
            content: settings.customPage?.content || '',
            css: settings.customPage?.css || '',
            useDefaultLayout: settings.customPage?.useDefaultLayout !== false,
            allowExternalStylesheets: settings.customPage?.allowExternalStylesheets === true,
            allowScripts: settings.customPage?.allowScripts === true,
            hideBranding: settings.customPage?.hideBranding === true,
            hideHeader: settings.customPage?.hideHeader === true,
            hideFooter: settings.customPage?.hideFooter === true,
            iframeUrl: settings.customPage?.iframeUrl || '',
        };

        return publicCachedJsonResponse(publicCacheKey, () => ({
            success: true,
            data: publicProfiles,
            config: {
                enablePublicPage: true,
                announcement,
                hero,
                guestbook,
                customPage,
                extras,
                defaultLocale,
            },
        }));
    } catch (e) {
        console.error('[API Error /public/profiles]', e?.message || e);
        return createErrorResponse('获取公开订阅组失败', 500);
    }
}

/**
 * 处理公开配置获取API
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handlePublicConfig(request, env) {
    try {
        const storageAdapter = await getStorageAdapter(env);
        const settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};

        // Merge with default settings to ensure enablePublicPage exists
        const mergedSettings = { ...defaultSettings, ...settings };
        const configuredLoginPath = normalizeLoginPath(mergedSettings.customLoginPath);
        let isLoginPath = configuredLoginPath === '/login';
        try {
            const clientPath = request?.headers?.get('X-MiSub-Path');
            const referer = request?.headers?.get('Referer');
            const sourcePath = clientPath || (referer ? new URL(referer).pathname : '');
            if (sourcePath) {
                isLoginPath = new URL(sourcePath, request.url).pathname === configuredLoginPath;
            }
        } catch {
            // Keep the safe default when the browser sends an invalid/missing path.
        }

        return publicCachedJsonResponse(
            `public-config:${cacheOwnerKey(env)}:${isLoginPath ? 'login' : 'public'}`,
            () => ({
                enablePublicPage: mergedSettings.enablePublicPage,
                isLoginPath,
            customPage: {
                enabled: mergedSettings.customPage?.enabled || false,
                useDefaultLayout: mergedSettings.customPage?.useDefaultLayout !== false,
                allowExternalStylesheets:
                    mergedSettings.customPage?.allowExternalStylesheets === true,
                allowScripts: mergedSettings.customPage?.allowScripts === true,
                hideBranding: mergedSettings.customPage?.hideBranding === true,
                    hideHeader: mergedSettings.customPage?.hideHeader === true,
                    hideFooter: mergedSettings.customPage?.hideFooter === true,
                },
            }),
            { Vary: 'Referer, X-MiSub-Path' }
        );
    } catch (e) {
        console.error('[API Error /public/config]', e);
        return createErrorResponse('获取公开配置失败', 500);
    }
}

/**
 * 处理密码更新API
 * 请求体：{ currentPassword, newPassword }（兼容别名 oldPassword / password=newPassword）。
 * 强制验旧密码 + 新密码 ≥8 位；成功后写哈希、删明文/备份、吊销全部旧会话，
 * 并给当前浏览器签发新会话 Cookie（其它设备需重新登录）。
 * 环境变量 ADMIN_PASSWORD 管理时明确拒绝并说明（旧版吞成 500）。
 */
export async function handleUpdatePassword(request, env) {
    if (request.method !== 'POST') {
        return createErrorResponse('Method Not Allowed', 405);
    }

    try {
        const body = await readJsonWithLimit(request, JSON_BODY_LIMITS.auth);
        const currentPassword = body?.currentPassword ?? body?.oldPassword;
        const newPassword = body?.newPassword ?? body?.password;

        const result = await changeAdminPassword(env, { currentPassword, newPassword });
        if (!result.ok) {
            return createJsonResponse(
                { success: false, error: result.error, message: result.error },
                result.status || 400
            );
        }

        await bumpSessionVersion(env);
        const cookieString = await issueSessionCookie(request, env);
        return createJsonResponse({ success: true, message: '密码已更新，其它设备已注销' }, 200, {
            'Set-Cookie': cookieString,
        });
    } catch (e) {
        console.error('[API Error /settings/password]', e?.message || e);
        if (e?.status === 413) return createErrorResponse(e.message, 413);
        return createErrorResponse('密码更新失败，请稍后重试', 500);
    }
}
