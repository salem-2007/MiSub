/**
 * 节点检测管理 API 封装（/api/node-inspection/*，需管理员登录）。
 * 统一返回 { success, data?, error? }，与 src/lib/api.js 同口径；
 * 节点 URL 只在 check/exclude 请求体中发往同源后端算指纹，不落日志。
 */
import { api } from './http.js';
import { t } from '../i18n/index.js';

async function call(request) {
    try {
        const result = await request();
        if (result && result.success === false) {
            return {
                success: false,
                error: result.error || t('settings.operationFailed'),
                data: result.data,
            };
        }
        return { success: true, data: result?.data, raw: result };
    } catch (error) {
        return { success: false, error: error?.message || t('settings.operationFailed') };
    }
}

export function fetchNodeInspectionSettings() {
    return call(() => api.get('/api/node-inspection/settings'));
}

export function saveNodeInspectionSettings(nodeInspection) {
    return call(() => api.post('/api/node-inspection/settings', { nodeInspection }));
}

export function fetchInspectionNodes() {
    return call(() => api.get('/api/node-inspection/nodes'));
}

export function fetchBlacklist() {
    return call(() => api.get('/api/node-inspection/blacklist'));
}

/** refs: [{url,name,origin,sourceId,sourceName} | {fingerprint,...}] */
export function previewBlacklistExclude(refs, reason = '') {
    return call(() => api.post('/api/node-inspection/blacklist/preview', { nodes: refs, reason }));
}

export function excludeBlacklistNodes(refs, reason = '') {
    return call(() => api.post('/api/node-inspection/blacklist/exclude', { nodes: refs, reason }));
}

export function restoreBlacklistNodes(fingerprints) {
    return call(() => api.post('/api/node-inspection/blacklist/restore', { fingerprints }));
}

/** 失效清理：后端要求 confirm:true，未确认不执行。 */
export function cleanupStaleBlacklist(fingerprints) {
    return call(() =>
        api.post('/api/node-inspection/blacklist/cleanup-stale', { fingerprints, confirm: true })
    );
}

/**
 * 触发检测。type: entry-ip | lightweight | real-proxy | streaming | latency。
 * 调用方必须按 CHECK_CHUNK_SIZES 分片顺序调用：单片同步返回
 * {type, results}；超片或 async 返回 {taskId, hasMore,...}，
 * 需用 continueInspectionTask 逐片续跑（每请求独立子请求预算，
 * 整批一次调用会耗尽 Workers 免费版 50 子请求卡死）。
 */
export function runNodeCheck({ type, nodes, fingerprints, async: useAsync, force } = {}) {
    const body = { type };
    if (Array.isArray(nodes) && nodes.length) body.nodes = nodes;
    if (Array.isArray(fingerprints) && fingerprints.length) body.fingerprints = fingerprints;
    if (useAsync) body.async = true;
    if (force) body.force = true;
    return call(() => api.post('/api/node-inspection/check', body));
}

export function fetchInspectionTasks() {
    return call(() => api.get('/api/node-inspection/tasks'));
}

export function fetchInspectionTask(taskId) {
    return call(() => api.get(`/api/node-inspection/tasks/${encodeURIComponent(taskId)}`));
}

export function continueInspectionTask(taskId) {
    return call(() =>
        api.post(`/api/node-inspection/tasks/${encodeURIComponent(taskId)}/continue`)
    );
}

export function cancelInspectionTask(taskId) {
    return call(() => api.post(`/api/node-inspection/tasks/${encodeURIComponent(taskId)}/cancel`));
}

export function retryInspectionTask(taskId) {
    return call(() => api.post(`/api/node-inspection/tasks/${encodeURIComponent(taskId)}/retry`));
}

/** 真实检测服务连接测试；可传未保存的 baseUrl/apiKey 先测（密钥不回显）。 */
export function testRealChecker({ baseUrl, apiKey } = {}) {
    const body = {};
    if (baseUrl) body.baseUrl = baseUrl;
    if (apiKey) body.apiKey = apiKey;
    return call(() => api.post('/api/node-inspection/real-checker/test', body));
}
