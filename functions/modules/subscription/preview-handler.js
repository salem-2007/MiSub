import { StorageFactory } from '../../storage-adapter.js';
import {
    createJsonResponse,
    createErrorResponse,
    JSON_BODY_LIMITS,
    readJsonWithLimit,
} from '../utils.js';
import { KV_KEY_PROFILES, KV_KEY_SETTINGS, DEFAULT_SETTINGS } from '../config.js';
import { handleProfileMode } from './profile-handler.js';
import { handleSingleSubscriptionMode, handleDirectUrlMode } from './single-subscription.js';
import { resolvePublicProfile } from './profile-resolver.js';
import { checkMemoryRateLimit } from '../security/rate-limit.js';
import { getCachedPublicBody, setCachedPublicBody, hashString, cacheOwnerKey } from './output-cache.js';
import { fingerprintNodes } from '../inspection/node-identity.js';
import { loadInspectionContext, syncRefreshForSource } from '../inspection/inspection-service.js';

/**
 * 管理端刷新同步：订阅节点预览是管理员主动刷新动作，在此计算指纹、
 * 查黑名单并生成刷新摘要。订阅输出链路保持只读，不在此列。
 */
async function syncRefreshFromPreview(result, env, sharedCtx = null) {
    const summaries = [];
    try {
        if (!result || !Array.isArray(result.subscriptions)) return summaries;
        const ctx = sharedCtx || (await loadInspectionContext(env));
        const allSubs =
            typeof ctx.storage.getAllSubscriptions === 'function'
                ? await ctx.storage.getAllSubscriptions()
                : [];
        for (const entry of result.subscriptions) {
            if (!entry || !Array.isArray(entry.nodes)) continue;
            const subscription = (allSubs || []).find(
                (sub) => sub?.url && entry.url && sub.url === entry.url
            );
            if (!subscription) continue;
            const summary = await syncRefreshForSource(ctx, {
                subscription,
                currentNodes: entry.nodes.map((node) => node?.url).filter(Boolean),
                fetchOk: entry.success !== false && entry.nodes.length > 0,
            });
            summaries.push(summary);
        }
    } catch (error) {
        console.warn('[NodeInspection] preview refresh sync skipped:', error?.message || error);
    }
    return summaries;
}

/**
 * 预览结果与黑名单/检测状态对齐：
 * - 管理端（annotate）：节点附指纹、是否已排除、可用性状态，供 UI 操作；
 * - 公开端（filterOnly）：已排除/禁用/隐藏不可用节点直接移除，
 *   不暴露指纹与检测数据。
 * 任何异常都 fail-open 返回原结果，预览不被检测模块拖垮。
 */
async function alignPreviewWithBlacklist(
    result,
    env,
    { filterOnly = false, sharedCtx = null } = {}
) {
    try {
        if (!result || !Array.isArray(result.nodes) || result.nodes.length === 0) return result;
        const ctx = sharedCtx || (await loadInspectionContext(env));
        const hideUnavailable = ctx.nodeInspection.blacklist.hideUnavailable;
        // 同一 URL 只算一次指纹：扁平节点列表与各订阅子列表高度重叠，
        // 旧实现两边各算一遍 HMAC，节点越多浪费越明显。
        const identityByUrl = new Map();
        const alignList = async (nodes) => {
            const urls = nodes.map((node) => node?.url || '');
            const missingUrls = [...new Set(urls.filter((url) => !identityByUrl.has(url)))];
            if (missingUrls.length > 0) {
                const missingIdentities = await fingerprintNodes(missingUrls, ctx.secret);
                missingUrls.forEach((url, index) =>
                    identityByUrl.set(url, missingIdentities[index])
                );
            }
            const identities = urls.map((url) => identityByUrl.get(url));
            const aligned = [];
            nodes.forEach((node, index) => {
                const fingerprint = identities[index]?.fingerprint;
                const excluded = Boolean(fingerprint && ctx.blacklist.records[fingerprint]);
                const inspection = fingerprint ? ctx.inspection.nodes[fingerprint] : null;
                const disabled = inspection?.disabled === true;
                const unavailable = inspection?.availability?.status === 'unavailable';
                if (filterOnly && (excluded || disabled || (hideUnavailable && unavailable))) {
                    return;
                }
                aligned.push(
                    filterOnly
                        ? node
                        : {
                              ...node,
                              fingerprint,
                              excluded,
                              availabilityStatus: inspection?.availability?.status || 'not-checked',
                          }
                );
            });
            return aligned;
        };
        const nodes = await alignList(result.nodes);
        let subscriptions = result.subscriptions;
        if (Array.isArray(subscriptions)) {
            subscriptions = [];
            for (const sub of result.subscriptions) {
                subscriptions.push(
                    sub && Array.isArray(sub.nodes)
                        ? { ...sub, nodes: await alignList(sub.nodes) }
                        : sub
                );
            }
        }
        return { ...result, nodes, subscriptions, totalCount: nodes.length };
    } catch (error) {
        console.warn('[NodeInspection] preview align skipped:', error?.message || error);
        return result;
    }
}

/**
 * 确定请求模式
 * @param {Object} requestData - 请求数据
 * @returns {string} 请求模式
 */
export function determineRequestMode(requestData) {
    if (requestData.profileId) {
        return 'profile';
    } else if (requestData.subscriptionId) {
        return 'subscription';
    } else if (requestData.url) {
        return 'direct';
    }
    return 'unknown';
}

/**
 * 处理公开订阅组预览请求
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handlePublicPreviewRequest(request, env, context = null) {
    if (request.method !== 'POST') {
        return createJsonResponse('Method Not Allowed', 405);
    }

    try {
        // 内存限速：旧实现每次预览都读+写一次 KV 限速记录，
        // 与预览本身的实时拉取叠加，是公开接口的存储/CPU 热点。
        const rateLimit = checkMemoryRateLimit(request, {
            prefix: 'public-preview',
            limit: 20,
            windowMs: 60 * 1000,
        });
        if (!rateLimit.allowed) {
            return createJsonResponse({ error: 'Too many requests' }, 429, {
                'Retry-After': String(rateLimit.retryAfterSeconds),
            });
        }
        const requestData = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
        const { profileId, userAgent = 'MiSub-Public-Preview/1.0' } = requestData;

        if (!profileId) {
            return createJsonResponse({ error: 'Missing profile ID' }, 400);
        }

        // 验证是否为公开订阅组
        const storageAdapter = StorageFactory.createAdapter(
            env,
            await StorageFactory.getStorageType(env)
        );
        // [Fix #538] 与订阅主链路同一套公开解析规则，退役的标识不能继续预览
        const allProfiles =
            typeof storageAdapter.getAllProfiles === 'function'
                ? await storageAdapter.getAllProfiles()
                : (await storageAdapter.get(KV_KEY_PROFILES)) || [];
        // 公开页开关关闭时预览同样不返回（旧版不查开关）。
        const settings =
            (await storageAdapter.get(KV_KEY_SETTINGS).catch(() => null)) || DEFAULT_SETTINGS;
        if (settings.enablePublicPage === false) {
            return createJsonResponse({ error: 'Profile not found or not public' }, 404);
        }

        const profile = resolvePublicProfile(allProfiles, profileId);

        if (!profile || !profile.enabled || !profile.isPublic) {
            return createJsonResponse({ error: 'Profile not found or not public' }, 404);
        }

        // 预览结果缓存 60 秒：旧实现每次都实时拉全部上游并逐节点算指纹对齐黑名单，
        // 公开页点开预览即可打爆 CPU。键含订阅组更新时间与成员指纹，
        // 改配置后立即失效；黑名单变更最多晚 60 秒反映到预览（订阅输出不受影响）。
        const previewCacheKey = `public-preview:${cacheOwnerKey(env)}:${profile.id}:${hashString(
            JSON.stringify([
                profile.updatedAt || '',
                profile.subscriptions || [],
                profile.manualNodes || [],
                profile.operators || [],
                profile.include || '',
                profile.exclude || '',
            ])
        )}`;
        const cachedPreview = getCachedPublicBody(previewCacheKey);
        if (cachedPreview) {
            return new Response(cachedPreview, {
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'private, max-age=60',
                    'X-MiSub-Cache': 'HIT',
                },
            });
        }

        // 调用 handleProfileMode 获取节点（公开页默认显示处理后的结果）
        const shouldSkipCertificateVerify = Boolean(
            profile?.builtinSkipCertVerify ||
            profile?.transformBackendScv ||
            profile?.skipCertVerify ||
            profile?.skipCertificateVerify ||
            profile?.settings?.builtinSkipCertVerify ||
            profile?.settings?.transformBackendScv
        );
        const result = await handleProfileMode(
            request,
            env,
            profile.id,
            userAgent,
            true,
            shouldSkipCertificateVerify,
            0,
            new Set(),
            context
        );

        const aligned = await alignPreviewWithBlacklist(result, env, { filterOnly: true });
        const body = JSON.stringify({
            ...aligned,
            // 预览数据来源：persistence=读 D1 快照；live=本次实时拉取
            nodeSource: result?.nodeSource || 'live',
        });
        setCachedPublicBody(previewCacheKey, body, 60 * 1000);
        return new Response(body, {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'private, max-age=60',
                'X-MiSub-Cache': 'MISS',
            },
        });
    } catch (e) {
        console.error('[API Error /public/preview]', e?.message || e);
        return createErrorResponse('Preview failed', e.status || 500);
    }
}

/**
 * 处理订阅节点请求的主要入口
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleSubscriptionNodesRequest(request, env, context = null) {
    if (request.method !== 'POST') {
        return createJsonResponse('Method Not Allowed', 405);
    }

    try {
        const requestData = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
        const {
            url: subscriptionUrl,
            subscriptionId,
            profileId,
            userAgent = 'MiSub-Node-Preview/1.0',
            applyTransform = false, // 管理后台默认不应用转换，由前端控制
            skipCertVerify = false,
            plusAsSpace = false,
        } = requestData;

        // 验证必需参数
        if (!subscriptionUrl && !subscriptionId && !profileId) {
            return createJsonResponse(
                {
                    error: '请提供订阅URL、订阅ID或订阅组ID',
                },
                400
            );
        }

        // 根据参数确定请求模式
        const mode = determineRequestMode(requestData);

        let result;
        switch (mode) {
            case 'profile':
                // [Modified] Default applyTransform to true for profile preview if not specified
                // This ensures preview matches the final output ("What You See Is What You Get")
                result = await handleProfileMode(
                    request,
                    env,
                    profileId,
                    userAgent,
                    requestData.applyTransform !== undefined ? requestData.applyTransform : true,
                    skipCertVerify,
                    0,
                    new Set(),
                    context
                );
                break;
            case 'subscription':
                result = await handleSingleSubscriptionMode(
                    request,
                    env,
                    subscriptionId,
                    userAgent,
                    skipCertVerify
                );
                break;
            case 'direct':
                result = await handleDirectUrlMode(
                    subscriptionUrl,
                    userAgent,
                    skipCertVerify,
                    plusAsSpace
                );
                break;
            default:
                return createJsonResponse(
                    {
                        error: '无效的请求参数',
                    },
                    400
                );
        }

        // 检测上下文（设置+黑名单+检测状态+密钥，多次 KV 读）只加载一次，
        // 刷新同步与黑名单对齐共用。加载失败时各自 fail-open。
        const sharedCtx = await loadInspectionContext(env).catch(() => null);
        const refreshSummaries = await syncRefreshFromPreview(result, env, sharedCtx);
        const aligned = await alignPreviewWithBlacklist(result, env, { sharedCtx });
        return createJsonResponse({
            ...aligned,
            refreshSummaries,
            nodeSource: result?.nodeSource || 'live',
        });
    } catch (e) {
        console.error('[API Error /subscription_nodes]', e?.message || e);
        return createJsonResponse(
            { error: '获取节点列表失败' },
            e.status && e.status < 500 ? e.status : 500
        );
    }
}
