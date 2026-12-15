/**
 * 节点检测/黑名单管理 API（全部需管理员登录，路由层已做 authMiddleware）。
 * 检测类接口额外限速 + 批量上限，防 SSRF/滥用；响应不含节点凭据。
 *
 * 路由（/api 前缀由 api-router 剥离后传入 path）：
 * GET  /node-inspection/settings
 * POST /node-inspection/settings
 * GET  /node-inspection/nodes
 * GET  /node-inspection/blacklist
 * POST /node-inspection/blacklist/preview   {nodes:[{url|fingerprint,...}], reason?}
 * POST /node-inspection/blacklist/exclude   {nodes:[...], reason?}
 * POST /node-inspection/blacklist/restore   {fingerprints:[...]}
 * POST /node-inspection/blacklist/cleanup-stale {fingerprints:[...], confirm:true}
 * POST /node-inspection/check               {type, fingerprints?|nodes?, async?}
 * GET  /node-inspection/tasks
 * GET  /node-inspection/tasks/:id
 * POST /node-inspection/tasks/:id/cancel
 * POST /node-inspection/tasks/:id/retry
 * GET  /node-inspection/history?fingerprint=
 * GET  /node-inspection/refresh-history
 * POST /node-inspection/refresh-policy      {subscriptionId, policy}
 * POST /node-inspection/real-checker/test
 * POST /node-inspection/nodes/disabled      {fingerprints:[...], disabled:boolean}
 */

import {
    createJsonResponse,
    createErrorResponse,
    JSON_BODY_LIMITS,
    readJsonWithLimit,
} from '../utils.js';
import { KV_KEY_SETTINGS, KV_KEY_SUBS } from '../config.js';
import { SettingsCache, StorageFactory, STORAGE_TYPES } from '../../storage-adapter.js';
import { checkAndRecordRateLimit } from '../security/rate-limit.js';
import { clearAllNodeCaches } from '../../services/node-cache-service.js';
import { fingerprintNodes } from './node-identity.js';
import {
    applyExclusions,
    cleanupStaleExclusions,
    listBlacklistRecords,
    previewExclusions,
    restoreExclusions,
} from './blacklist.js';
import {
    mergeNodeInspectionSettings,
    redactNodeInspectionSettings,
    REFRESH_POLICIES,
} from './inspection-settings.js';
import { testRealCheckerConnection } from './availability.js';
import {
    createBatchTask,
    enqueueBatchTask,
    requestTaskCancel,
    retryTask,
    upsertTask,
} from './batch-tasks.js';
import {
    loadRefreshHistoryState,
    loadTaskState,
    saveBlacklistState,
    saveInspectionState,
    saveTaskState,
    upsertNodeInspection,
} from './inspection-store.js';
import {
    annotateInventory,
    checkEntryIp,
    checkLightweight,
    checkRealProxy,
    collectNodeInventory,
    loadInspectionContext,
    runInspectionTask,
} from './inspection-service.js';

async function readBody(request) {
    try {
        return (await readJsonWithLimit(request, JSON_BODY_LIMITS.normal)) || {};
    } catch {
        return {};
    }
}

async function rateLimitCheck(request, env) {
    const result = await checkAndRecordRateLimit(request, env, {
        prefix: 'node-inspection',
        limit: 30,
        windowMs: 60 * 1000,
    });
    return result.allowed
        ? null
        : createJsonResponse({ success: false, error: 'Too many requests' }, 429, {
              'Retry-After': String(result.retryAfterSeconds),
          });
}

/**
 * 把请求里的节点引用（url 或 fingerprint）解析为带指纹的条目。
 * url 只在内存中算指纹，不落库、不回显。
 */
async function resolveNodeRefs(ctx, refs, inventoryByFingerprint) {
    const list = Array.isArray(refs) ? refs.slice(0, ctx.nodeInspection.batch.maxNodes) : [];
    const urlRefs = list.filter((ref) => typeof ref?.url === 'string' && ref.url.trim());
    const identities = await fingerprintNodes(
        urlRefs.map((ref) => ref.url.trim()),
        ctx.secret
    );
    const identityByUrl = new Map(urlRefs.map((ref, i) => [ref, identities[i]]));
    const resolved = [];
    for (const ref of list) {
        if (typeof ref === 'string') {
            const node = inventoryByFingerprint.get(ref);
            if (node) resolved.push(node);
            continue;
        }
        if (ref?.fingerprint && inventoryByFingerprint.has(ref.fingerprint)) {
            resolved.push(inventoryByFingerprint.get(ref.fingerprint));
            continue;
        }
        if (typeof ref?.url === 'string' && ref.url.trim()) {
            const identity = identityByUrl.get(ref);
            const known = inventoryByFingerprint.get(identity.fingerprint);
            resolved.push(
                known || {
                    fingerprint: identity.fingerprint,
                    confidence: identity.confidence,
                    protocol: identity.protocol,
                    server: identity.server,
                    port: identity.port,
                    name: ref.name || identity.name,
                    origin: ref.origin || 'unknown',
                    sourceId: ref.sourceId || null,
                    sourceName: ref.sourceName || '',
                    url: ref.url.trim(),
                }
            );
            continue;
        }
        if (ref?.fingerprint) {
            resolved.push({
                fingerprint: String(ref.fingerprint),
                confidence: ref.confidence || 'low',
                protocol: ref.protocol || 'unknown',
                server: ref.server || '',
                port: Number(ref.port) || 0,
                name: ref.name || '',
                origin: ref.origin || 'unknown',
                sourceId: ref.sourceId || null,
                sourceName: ref.sourceName || '',
                url: null,
            });
        }
    }
    return resolved;
}

export async function handleNodeInspectionRequest(request, env, context, path) {
    const method = request.method;
    const ctx = await loadInspectionContext(env);

    try {
        if (path === '/node-inspection/settings') {
            if (method === 'GET') {
                return createJsonResponse({
                    success: true,
                    data: redactNodeInspectionSettings(ctx.nodeInspection),
                });
            }
            if (method === 'POST') {
                const body = await readBody(request);
                const merged = mergeNodeInspectionSettings(
                    body?.nodeInspection || body,
                    ctx.nodeInspection
                );
                const settings = { ...ctx.settings, nodeInspection: merged };
                await ctx.storage.put(KV_KEY_SETTINGS, settings);
                // 双存储同步（与 settings 保存一致，避免切换存储后设置丢失）
                for (const type of [STORAGE_TYPES.D1, STORAGE_TYPES.KV]) {
                    try {
                        await StorageFactory.createAdapter(env, type).put(
                            KV_KEY_SETTINGS,
                            settings
                        );
                    } catch {
                        /* 单侧同步失败不阻断保存 */
                    }
                }
                SettingsCache.clear();
                await clearAllNodeCaches(ctx.storage).catch(() => {});
                return createJsonResponse({
                    success: true,
                    data: redactNodeInspectionSettings(merged),
                });
            }
            return createErrorResponse('Method Not Allowed', 405);
        }

        if (path === '/node-inspection/nodes' && method === 'GET') {
            const inventory = await collectNodeInventory(env, ctx);
            return createJsonResponse({
                success: true,
                data: annotateInventory(inventory, ctx),
                blacklistCount: Object.keys(ctx.blacklist.records).length,
            });
        }

        if (path === '/node-inspection/blacklist' && method === 'GET') {
            return createJsonResponse({
                success: true,
                data: listBlacklistRecords(ctx.blacklist),
            });
        }

        if (
            path === '/node-inspection/blacklist/preview' ||
            path === '/node-inspection/blacklist/exclude'
        ) {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const body = await readBody(request);
            const inventory = await collectNodeInventory(env, ctx);
            const byFingerprint = new Map(inventory.map((node) => [node.fingerprint, node]));
            const refs = body.nodes || body.fingerprints || [];
            const nodes = await resolveNodeRefs(ctx, refs, byFingerprint);
            if (path.endsWith('/preview')) {
                return createJsonResponse({
                    success: true,
                    data: previewExclusions(ctx.blacklist, nodes),
                });
            }
            const { state, excluded, alreadyExcluded } = applyExclusions(ctx.blacklist, nodes, {
                actor: 'user',
                reason: String(body.reason || ''),
            });
            ctx.blacklist = state;
            await saveBlacklistState(ctx.storage, state);
            await clearAllNodeCaches(ctx.storage).catch(() => {});
            return createJsonResponse({
                success: true,
                data: { excluded, alreadyExcluded, total: Object.keys(state.records).length },
            });
        }

        if (path === '/node-inspection/blacklist/restore') {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const body = await readBody(request);
            const { state, restored, notFound } = restoreExclusions(
                ctx.blacklist,
                body.fingerprints || []
            );
            ctx.blacklist = state;
            await saveBlacklistState(ctx.storage, state);
            await clearAllNodeCaches(ctx.storage).catch(() => {});
            return createJsonResponse({ success: true, data: { restored, notFound } });
        }

        if (path === '/node-inspection/blacklist/cleanup-stale') {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const body = await readBody(request);
            const result = cleanupStaleExclusions(ctx.blacklist, body.fingerprints || [], {
                confirm: body.confirm === true,
            });
            if (result.cleaned.length > 0) {
                ctx.blacklist = result.state;
                await saveBlacklistState(ctx.storage, result.state);
                await clearAllNodeCaches(ctx.storage).catch(() => {});
            }
            return createJsonResponse({
                success: true,
                data: { cleaned: result.cleaned, requiresConfirm: result.requiresConfirm },
            });
        }

        if (path === '/node-inspection/nodes/disabled') {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const body = await readBody(request);
            const disabled = body.disabled === true;
            for (const fingerprint of Array.isArray(body.fingerprints) ? body.fingerprints : []) {
                ctx.inspection = upsertNodeInspection(ctx.inspection, String(fingerprint), {
                    disabled,
                });
            }
            await saveInspectionState(ctx.storage, ctx.inspection);
            await clearAllNodeCaches(ctx.storage).catch(() => {});
            return createJsonResponse({ success: true, data: { disabled } });
        }

        if (path === '/node-inspection/check') {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const limited = await rateLimitCheck(request, env);
            if (limited) return limited;
            const body = await readBody(request);
            const type = ['entry-ip', 'lightweight', 'real-proxy', 'streaming', 'latency'].includes(
                body.type
            )
                ? body.type
                : 'entry-ip';
            const inventory = await collectNodeInventory(env, ctx);
            const byFingerprint = new Map(inventory.map((node) => [node.fingerprint, node]));
            const refs = body.nodes || body.fingerprints || [];
            const nodes = (await resolveNodeRefs(ctx, refs, byFingerprint)).filter(
                (node) => node.url
            );
            if (nodes.length === 0) {
                return createJsonResponse(
                    { success: false, error: '未找到可检测节点（机场节点需先刷新/预览一次）' },
                    400
                );
            }
            const maxNodes = ctx.nodeInspection.batch.maxNodes;
            if (nodes.length > maxNodes) {
                return createJsonResponse(
                    { success: false, error: `单次批量检测上限 ${maxNodes} 个节点` },
                    400
                );
            }
            const useAsync = body.async === true || nodes.length > 20;
            if (useAsync) {
                const task = createBatchTask({
                    type,
                    items: nodes,
                    concurrency: ctx.nodeInspection.concurrency,
                    maxRetries: ctx.nodeInspection.batch.maxRetries,
                    timeoutMs:
                        type === 'real-proxy' || type === 'streaming'
                            ? ctx.nodeInspection.realChecker.timeoutMs
                            : ctx.nodeInspection.timeoutMs,
                });
                let taskState = await loadTaskState(ctx.storage);
                taskState = upsertTask(taskState, task);
                await saveTaskState(ctx.storage, taskState);
                const queued = await enqueueBatchTask(env, task).catch(() => ({
                    queued: false,
                    reason: 'queue-error',
                }));
                if (!queued.queued) {
                    const run = runInspectionTask(env, task, { ctx }).catch((error) =>
                        console.warn('[NodeInspection] batch task failed:', error?.message || error)
                    );
                    if (context && typeof context.waitUntil === 'function') context.waitUntil(run);
                    else await run;
                }
                return createJsonResponse({
                    success: true,
                    data: {
                        taskId: task.id,
                        status: task.status,
                        total: task.total,
                        queued: queued.queued,
                    },
                });
            }
            const checker =
                type === 'entry-ip'
                    ? checkEntryIp
                    : type === 'real-proxy' || type === 'streaming'
                      ? checkRealProxy
                      : checkLightweight;
            // 同步小批量也按并发上限并行，避免逐个 DoH/情报请求串行超时；
            // 状态写入在 checker 内串行化到同一 ctx 对象（JS 单线程安全）
            const results = new Array(nodes.length);
            let cursor = 0;
            const lanes = Array.from(
                { length: Math.min(ctx.nodeInspection.concurrency, nodes.length) },
                async () => {
                    while (cursor < nodes.length) {
                        const index = cursor;
                        cursor += 1;
                        results[index] = await checker(ctx, nodes[index], {
                            force: body.force === true,
                            persist: false,
                        });
                    }
                }
            );
            await Promise.all(lanes);
            await saveInspectionState(ctx.storage, ctx.inspection);
            return createJsonResponse({ success: true, data: { type, results } });
        }

        if (path === '/node-inspection/tasks' && method === 'GET') {
            const taskState = await loadTaskState(ctx.storage);
            return createJsonResponse({
                success: true,
                data: [...taskState.tasks].reverse(),
            });
        }

        const taskMatch = path.match(/^\/node-inspection\/tasks\/([^/]+)(\/(cancel|retry))?$/);
        if (taskMatch) {
            const taskId = decodeURIComponent(taskMatch[1]);
            const action = taskMatch[3] || null;
            let taskState = await loadTaskState(ctx.storage);
            if (!action && method === 'GET') {
                const task = taskState.tasks.find((item) => item.id === taskId);
                if (!task) return createErrorResponse('Task not found', 404);
                return createJsonResponse({ success: true, data: task });
            }
            if (action === 'cancel' && method === 'POST') {
                const result = requestTaskCancel(taskState, taskId);
                if (!result.task) return createErrorResponse('Task not found', 404);
                await saveTaskState(ctx.storage, result.state);
                return createJsonResponse({ success: true, data: result.task });
            }
            if (action === 'retry' && method === 'POST') {
                const limited = await rateLimitCheck(request, env);
                if (limited) return limited;
                const result = retryTask(taskState, taskId);
                if (!result.task) return createErrorResponse('Task not found', 404);
                taskState = result.state;
                await saveTaskState(ctx.storage, taskState);
                if (result.retried > 0) {
                    const queued = await enqueueBatchTask(env, result.task).catch(() => ({
                        queued: false,
                    }));
                    if (!queued.queued) {
                        const run = runInspectionTask(env, result.task, { ctx }).catch((error) =>
                            console.warn(
                                '[NodeInspection] task retry failed:',
                                error?.message || error
                            )
                        );
                        if (context && typeof context.waitUntil === 'function')
                            context.waitUntil(run);
                        else await run;
                    }
                }
                return createJsonResponse({
                    success: true,
                    data: { task: result.task, retried: result.retried },
                });
            }
            return createErrorResponse('Method Not Allowed', 405);
        }

        if (path === '/node-inspection/history' && method === 'GET') {
            const url = new URL(request.url);
            const fingerprint = url.searchParams.get('fingerprint') || '';
            const history = ctx.inspection.history.filter(
                (entry) => !fingerprint || entry.fingerprint === fingerprint
            );
            return createJsonResponse({ success: true, data: [...history].reverse() });
        }

        if (path === '/node-inspection/refresh-history' && method === 'GET') {
            const history = await loadRefreshHistoryState(ctx.storage);
            return createJsonResponse({
                success: true,
                data: [...history.entries].reverse(),
            });
        }

        if (path === '/node-inspection/refresh-policy') {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const body = await readBody(request);
            if (!REFRESH_POLICIES.includes(body.policy)) {
                return createJsonResponse({ success: false, error: '无效的刷新策略' }, 400);
            }
            const subscriptionId = String(body.subscriptionId || '');
            let updated = null;
            if (typeof ctx.storage.updateSubscriptionById === 'function') {
                updated = await ctx.storage.updateSubscriptionById(subscriptionId, (sub) => ({
                    ...sub,
                    nodeRefreshPolicy: body.policy,
                }));
            }
            if (!updated) {
                const all = (await ctx.storage.get(KV_KEY_SUBS)) || [];
                const index = Array.isArray(all)
                    ? all.findIndex((sub) => sub?.id === subscriptionId)
                    : -1;
                if (index === -1) return createErrorResponse('Subscription not found', 404);
                all[index] = { ...all[index], nodeRefreshPolicy: body.policy };
                await ctx.storage.put(KV_KEY_SUBS, all);
                updated = all[index];
            }
            return createJsonResponse({
                success: true,
                data: { subscriptionId, policy: body.policy },
            });
        }

        if (path === '/node-inspection/real-checker/test') {
            if (method !== 'POST') return createErrorResponse('Method Not Allowed', 405);
            const limited = await rateLimitCheck(request, env);
            if (limited) return limited;
            const body = await readBody(request);
            // 允许用未保存的地址/密钥先测连接；密钥不回显、不落日志
            const candidate = mergeNodeInspectionSettings(
                {
                    ...ctx.nodeInspection,
                    realChecker: {
                        ...ctx.nodeInspection.realChecker,
                        ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
                        ...(body.apiKey ? { apiKey: body.apiKey } : {}),
                    },
                },
                ctx.nodeInspection
            );
            const result = await testRealCheckerConnection(candidate);
            return createJsonResponse({ success: true, data: result });
        }

        return createErrorResponse('API route not found', 404);
    } catch (error) {
        console.error('[NodeInspection] request failed:', error?.message || error);
        return createErrorResponse('节点检测请求失败', 500);
    }
}

/**
 * Cloudflare Queues 消费者入口（可选）：Pages Functions 本身不能消费队列，
 * 需在独立 Worker 中绑定同一 KV/D1 后调用此函数，见 docs/NODE-INSPECTION.md。
 * 消息只含 taskId；重复投递时已完成任务直接 ack（幂等）。
 */
export async function handleInspectionQueueBatch(batch, env) {
    for (const message of batch?.messages || []) {
        try {
            const taskId = message.body?.taskId;
            if (!taskId) {
                message.ack?.();
                continue;
            }
            const ctx = await loadInspectionContext(env);
            const taskState = await loadTaskState(ctx.storage);
            const task = taskState.tasks.find((item) => item.id === taskId);
            if (!task || task.status === 'completed' || task.status === 'cancelled') {
                message.ack?.();
                continue;
            }
            await runInspectionTask(env, task, { ctx });
            message.ack?.();
        } catch (error) {
            console.warn('[NodeInspection] queue message failed:', error?.message || error);
            message.retry?.();
        }
    }
}
