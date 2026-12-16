import { StorageFactory } from '../../storage-adapter.js';
import { hashString } from './output-cache.js';
import {
    migrateConfigSettings,
    formatBytes,
    migrateProfileIds,
    migrateProfileLinkIds,
    base64EncodeUtf8,
} from '../utils.js';
import { generateCombinedNodeList } from '../../services/subscription-service.js';
import { sendEnhancedTgNotification, tgEscape } from '../notifications.js';
import {
    KV_KEY_SUBS,
    KV_KEY_PROFILES,
    KV_KEY_SETTINGS,
    DEFAULT_SETTINGS as defaultSettings,
    DEFAULT_SUBCONVERTER_BACKEND,
} from '../config.js';
import { createDisguiseResponse } from '../disguise-page.js';
import {
    generateCacheKey,
    setCache,
    readNodeCacheGeneration,
    isSuspiciousNodeCountDrop,
    isLikelyPartialAggregateNodeList,
} from '../../services/node-cache-service.js';
import { resolveRequestContext } from './request-context.js';
import { resolvePublicProfile } from './profile-resolver.js';
import { resolveNodeListWithCache } from './cache-manager.js';
import { ProcessorService } from '../../services/processor-service.js';
import { logAccessSuccess, shouldSkipLogging as shouldSkipAccessLog } from './access-logger.js';
import {
    isNodePersistenceEnabled,
    maybeContinueBackfill,
    maybeRefreshDueNodes,
} from '../../services/node-persistence-service.js';
import {
    isBrowserAgent,
    determineTargetFormat,
    isMetaCore,
    isHiddifyAgent,
} from './user-agent-utils.js'; // [Added] Import centralized util
import { authMiddleware } from '../auth-middleware.js';
import { transformBuiltinSubscription } from './transformer-factory.js';
import { fetchTransformTemplate } from './transform-template-cache.js';
import {
    buildTransformTemplateContext,
    renderTransformTemplate,
} from './transform-template-renderer.js';
import { groupNodeLinesByRegion } from './region-groups.js';
import { groupNodeLinesByProtocol } from './protocol-groups.js';
import { shouldApplyExternalTemplateForTarget } from './template-compatibility.js';
import {
    renderClashFromIniTemplate,
    renderLoonFromIniTemplate,
    renderQuanxFromIniTemplate,
    renderSingboxFromIniTemplate,
    renderSurgeFromIniTemplate,
} from './template-pipeline.js';
import { handleProfileMode } from './profile-handler.js';
import {
    buildRenderStoreKey,
    readRenderStoreMeta,
    readRenderStoreContent,
    writeRenderStore,
    triggerRenderRevalidate,
} from './render-cache-store.js';
import { getBuiltinTemplate } from './builtin-template-registry.js';
import { assertPublicNetworkUrl } from '../security-utils.js';
import { timingSafeEqualSync } from '../security/crypto-utils.js';

function maskSensitiveLogValue(value) {
    const text = String(value ?? '');
    if (!text) return '';
    // 只记长度，不露任何 token 字符。
    return `*** (${text.length})`;
}

const PROFILE_DOWNLOAD_COUNT_PREFIX = 'misub_profile_download_count_';

// [Fix] 计数 key 恒定使用内部主键：改自定义 ID、重置链接都不会让统计掉档
function getProfileDownloadCountKey(profile) {
    return `${PROFILE_DOWNLOAD_COUNT_PREFIX}${profile.id}`;
}

/**
 * 下载计数合并写：旧实现每次订阅请求都读+写一次存储（KV 写配额
 * 免费版 1000 次/天，客户端定时拉取即可烧光）。改为 isolate 内累积，
 * 满 20 次或距首次累积 5 分钟才落盘；isolate 回收可能丢最后不足
 * 20 次计数——计数本身在并发下就是读-改-写近似值，可接受。
 */
const DOWNLOAD_COUNT_FLUSH_AT = 20;
const DOWNLOAD_COUNT_FLUSH_MS = 5 * 60 * 1000;
const pendingDownloadCounts = new Map(); // key -> { count, firstAt }

export function queueProfileDownloadCount(context, storageAdapter, profile, now = Date.now()) {
    const key = getProfileDownloadCountKey(profile);
    const pending = pendingDownloadCounts.get(key) || { count: 0, firstAt: now };
    pending.count += 1;
    pendingDownloadCounts.set(key, pending);
    if (
        pending.count < DOWNLOAD_COUNT_FLUSH_AT &&
        now - pending.firstAt < DOWNLOAD_COUNT_FLUSH_MS
    ) {
        return false;
    }
    pendingDownloadCounts.delete(key);
    const flush = (async () => {
        const current = Number(await storageAdapter.get(key)) || 0;
        await storageAdapter.put(key, current + pending.count);
    })().catch((err) => console.error('[Download Count] Failed to update:', err));
    if (context && typeof context.waitUntil === 'function') context.waitUntil(flush);
    return true;
}

export function clearPendingDownloadCounts() {
    pendingDownloadCounts.clear();
}

/**
 * 内容 ETag：客户端带 If-None-Match 且内容未变时回 304，
 * 省掉 200KB 级正文传输与后续日志/通知。哈希成本远低于重新生成。
 */
export function buildContentEtag(content) {
    return `"${hashString(content)}"`;
}

export function isEtagMatch(request, etag) {
    const header = request?.headers?.get?.('If-None-Match') || '';
    if (!header) return false;
    return header
        .split(',')
        .map((part) => part.trim().replace(/^W\//, ''))
        .includes(etag);
}

/**
 * 渲染结果回写持久缓存（waitUntil，不阻塞响应）。
 * 只写快路径同指纹的条目；写失败静默，下次拉取重试。
 */
export function queueRenderStoreWrite(context, storageAdapter, entry) {
    const store = context?.__renderStore;
    if (!store?.key || !entry?.content) return false;
    const { ['Subscription-Userinfo']: _ignored, ...headers } = entry.headers || {};
    const write = writeRenderStore(storageAdapter, store.key, {
        ...entry,
        headers,
        generation: store.generation ?? null,
    });
    if (context && typeof context.waitUntil === 'function') context.waitUntil(write);
    return true;
}

// 优先走行级写入；D1 上直接 put(KV_KEY_PROFILES) 会写进 legacy 'main' 行，与行级数据打架
function persistProfiles(storageAdapter, profiles) {
    return typeof storageAdapter.putAllProfiles === 'function'
        ? storageAdapter.putAllProfiles(profiles)
        : storageAdapter.put(KV_KEY_PROFILES, profiles);
}

function buildTemplateProxyBlock(nodeList) {
    return nodeList
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .join('\n');
}

export function extractProxySectionFromBuiltin(content, targetFormat) {
    if (typeof content !== 'string' || content.trim() === '') return '';

    if (targetFormat === 'clash') {
        const match = content.match(/proxies:\s*\n([\s\S]*?)\n\nproxy-groups:/i);
        return match ? match[1].trim() : '';
    }

    if (targetFormat.startsWith('surge') || targetFormat === 'loon') {
        const match = content.match(/\[Proxy\]\s*\n([\s\S]*?)(?:\n\n\[|$)/i);
        if (!match) return '';
        return match[1]
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line && !/^DIRECT\s*=\s*direct$/i.test(line))
            .join('\n');
    }

    if (targetFormat === 'quanx') {
        const match = content.match(/\[server_local\]\s*\n([\s\S]*?)(?:\n\n\[|$)/i);
        if (!match) return '';
        return match[1]
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line && !/^DIRECT\s*=\s*direct$/i.test(line))
            .join('\n');
    }

    if (targetFormat === 'singbox' || targetFormat === 'sing-box') {
        try {
            const config = JSON.parse(content);
            if (config.outbounds && Array.isArray(config.outbounds)) {
                // 过滤掉 direct, block, dns-out 等元 outbound
                const proxies = config.outbounds.filter(
                    (o) => o.type !== 'direct' && o.type !== 'block' && o.type !== 'dns'
                );
                return JSON.stringify(proxies, null, 2);
            }
        } catch {
            return '';
        }
    }

    return '';
}

export function buildManagedConfigUrl(requestUrl) {
    const managedUrl = new URL(requestUrl);
    managedUrl.searchParams.delete('refresh');
    managedUrl.searchParams.delete('nocache');
    return managedUrl.toString();
}

function getCurrentRequestUserInfo(context, sub) {
    const currentInfo = context?.currentSubscriptionRuntimeInfo || {};
    const runtimeKey = [sub?.id, sub?.url].find(
        (key) => key && Object.prototype.hasOwnProperty.call(currentInfo, key)
    );
    if (runtimeKey) {
        return currentInfo[runtimeKey]?.userInfo || null;
    }
    return sub?.userInfo || null;
}

function mergeSubscriptionUserInfo(context, subscriptions) {
    const strategy = context?.config?.mergeExpireStrategy || 'max';
    return subscriptions.reduce(
        (acc, sub) => {
            const userInfo = sub?.enabled ? getCurrentRequestUserInfo(context, sub) : null;
            if (!userInfo) return acc;

            let nextExpire = acc.expire;
            if (userInfo.expire > 0) {
                if (acc.expire === 0) {
                    nextExpire = userInfo.expire;
                } else {
                    nextExpire =
                        strategy === 'min'
                            ? Math.min(acc.expire, userInfo.expire)
                            : Math.max(acc.expire, userInfo.expire);
                }
            }

            if (sub?.excludeTraffic) {
                return {
                    ...acc,
                    expire: nextExpire,
                };
            }

            return {
                upload: (acc.upload || 0) + (userInfo.upload || 0),
                download: (acc.download || 0) + (userInfo.download || 0),
                total: (acc.total || 0) + (userInfo.total || 0),
                expire: nextExpire,
            };
        },
        { upload: 0, download: 0, total: 0, expire: 0 }
    );
}

function buildUserInfoHeaderFromSubscriptions(context, subscriptions, profileExpiresAt = '') {
    const totalUserInfo = mergeSubscriptionUserInfo(context, subscriptions);

    const profileExpireTimestamp = profileExpiresAt
        ? Math.floor(new Date(profileExpiresAt).getTime() / 1000)
        : 0;
    const safeUserInfo = {
        upload: isFinite(totalUserInfo.upload) ? totalUserInfo.upload : 0,
        download: isFinite(totalUserInfo.download) ? totalUserInfo.download : 0,
        total: isFinite(totalUserInfo.total) ? totalUserInfo.total : 0,
        expire:
            profileExpireTimestamp > 0
                ? profileExpireTimestamp
                : isFinite(totalUserInfo.expire)
                  ? totalUserInfo.expire
                  : 0,
    };

    return safeUserInfo.total > 0
        ? `upload=${safeUserInfo.upload}; download=${safeUserInfo.download}; total=${safeUserInfo.total}; expire=${safeUserInfo.expire}`
        : null;
}

// [RFC 6266 / RFC 5987] Standardized Content-Disposition
// filename: ASCII-only fallback, filename*: UTF-8 encoded
function buildContentDispositionHeader(subName) {
    const safeSubName = String(subName || 'MiSub');
    const asciiSubName = safeSubName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '\\"');
    const encodedSubName = encodeURIComponent(safeSubName)
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
        .replace(/\*/g, '%2A');
    return `attachment; filename="${asciiSubName}"; filename*=utf-8''${encodedSubName}`;
}

function resolveNotificationExpireDate(profileExpiresAt, mergedExpireTimestamp = 0) {
    let date = profileExpiresAt ? new Date(profileExpiresAt) : null;
    if (!date || Number.isNaN(date.getTime())) {
        const timestamp = Number(mergedExpireTimestamp);
        date =
            Number.isFinite(timestamp) && timestamp > 0
                ? new Date(timestamp > 1e12 ? timestamp : timestamp * 1000)
                : null;
    }

    return !date || Number.isNaN(date.getTime()) ? null : date;
}

export function formatNotificationExpireTime(profileExpiresAt, mergedExpireTimestamp = 0) {
    const date = resolveNotificationExpireDate(profileExpiresAt, mergedExpireTimestamp);

    if (!date) return '未设置';

    return date.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour12: false,
    });
}

export function formatNotificationExpireStatus(
    profileExpiresAt,
    mergedExpireTimestamp = 0,
    now = Date.now(),
    thresholdDays = 3
) {
    const date = resolveNotificationExpireDate(profileExpiresAt, mergedExpireTimestamp);
    if (!date) return '正常';
    if (date.getTime() <= now) return '已到期';

    const threshold = Number.isFinite(Number(thresholdDays))
        ? Math.max(0, Number(thresholdDays))
        : 3;
    const remainingMs = date.getTime() - now;
    if (remainingMs <= threshold * 24 * 60 * 60 * 1000) return '即将到期';
    return '正常';
}

function formatSubscriptionExpireTime(expireTimestamp) {
    const timestamp = Number(expireTimestamp);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';

    const date = new Date(timestamp * 1000);
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function countSubscriptionNodes(nodeList, prependedContent = '') {
    const lines = String(nodeList || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    const prependedLines = String(prependedContent || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    if (prependedLines.length > 0 && prependedLines.every((line, index) => lines[index] === line)) {
        return Math.max(0, lines.length - prependedLines.length);
    }

    return lines.length;
}

/**
 * URL 参数里会改变节点列表本身的覆盖项（include/exclude/rename/emoji）。
 * 这类请求不能读聚合缓存（否则参数被静默忽略），也不能写聚合缓存
 * （否则过滤/重命名后的列表会污染后续所有正常请求）。
 */
export function hasUrlNodeOverrides(searchParams) {
    if (!searchParams || typeof searchParams.get !== 'function') return false;
    return Boolean(
        searchParams.get('include') ||
        searchParams.get('exclude') ||
        searchParams.get('rename') ||
        searchParams.get('emoji')
    );
}

/**
 * 聚合缓存的规则指纹：算子链/include/exclude/nodeTransform 任一变化，
 * 旧缓存立即失效。不能只依赖保存路径主动清缓存——外部 API/TG 等
 * 写入路径漏清时，用户改了规则订阅输出却不变（「规则不行」）。
 */
export function buildRulesCacheFingerprint(profile, config = {}) {
    const payload = JSON.stringify([
        profile?.operators || [],
        config.defaultOperators || [],
        profile?.include || '',
        profile?.exclude || '',
        config.include || '',
        config.exclude || '',
        resolveEffectiveNodeTransform(profile, config),
        config.enableFlagEmoji !== false,
        config.defaultPrefixSettings || {},
        profile?.prefixSettings || {},
    ]);
    // FNV-1a 32bit，足够区分配置变化，不把整份规则存进缓存条目
    let hash = 0x811c9dc5;
    for (let i = 0; i < payload.length; i++) {
        hash ^= payload.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
}

export function resolveTemplateUrl(mode, value, fallbackUrl = '') {
    const normalizedMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    const normalizedValue = typeof value === 'string' ? value.trim() : '';
    const normalizedFallback = typeof fallbackUrl === 'string' ? fallbackUrl.trim() : '';

    if (normalizedMode === 'builtin') return '';
    if (normalizedMode === 'global') return normalizedFallback;
    if (normalizedMode === 'custom_template') {
        return normalizedValue.startsWith('custom:') ? normalizedValue : '';
    }
    if (normalizedMode === 'preset' || normalizedMode === 'custom') return normalizedValue;

    return normalizedValue || normalizedFallback;
}

export function resolveTemplateSource(value) {
    const normalizedValue = typeof value === 'string' ? value.trim() : '';
    if (!normalizedValue) return { kind: 'none', value: '' };
    if (normalizedValue.startsWith('builtin:')) {
        return { kind: 'builtin', value: normalizedValue.slice('builtin:'.length) };
    }
    if (normalizedValue.startsWith('custom:')) {
        return { kind: 'custom', value: normalizedValue.slice('custom:'.length) };
    }
    return { kind: 'remote', value: normalizedValue };
}

export function resolveExternalTemplateConfigUrl(templateSource) {
    if (!templateSource || typeof templateSource !== 'object') return '';
    if (templateSource.kind !== 'remote') return '';
    return normalizeExternalTemplateConfigUrl(String(templateSource.value || '').trim());
}

export function normalizeExternalTemplateConfigUrl(input) {
    const raw = typeof input === 'string' ? input.trim() : '';
    if (!raw) return '';

    try {
        const parsed = new URL(raw);
        if (parsed.hostname.toLowerCase() !== 'github.com') {
            return raw;
        }

        const parts = parsed.pathname.split('/').filter(Boolean);
        const markerIndex = parts.findIndex((part) => part === 'blob' || part === 'raw');
        if (parts.length < 5 || markerIndex !== 2) {
            return raw;
        }

        const [owner, repo, , branch, ...fileParts] = parts;
        if (!owner || !repo || !branch || fileParts.length === 0) {
            return raw;
        }

        const rawUrl = new URL(
            `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${fileParts.join('/')}`
        );
        rawUrl.search = parsed.search;
        return rawUrl.toString();
    } catch {
        return raw;
    }
}

export function normalizeSubconverterBackend(input, fallback = DEFAULT_SUBCONVERTER_BACKEND) {
    let backend = String(input || fallback || DEFAULT_SUBCONVERTER_BACKEND).trim();

    // 防止历史 UI 文案或标签被误保存为后端地址。
    if (!backend || backend.includes('后端') || backend.includes('参数')) {
        backend = fallback || DEFAULT_SUBCONVERTER_BACKEND;
    }

    // 用户只需填写 host，例如 subapi.cmliussss.net 或 api.v1.mk。
    // 兼容历史完整 URL，但统一规范为 https://<host>/sub。
    backend = backend.replace(/\s+/g, '');
    if (!/^https?:\/\//i.test(backend)) {
        backend = `https://${backend}`;
    }

    const externalUrl = assertPublicNetworkUrl(backend);
    if (externalUrl.pathname === '/' || !externalUrl.pathname) {
        externalUrl.pathname = '/sub';
    }
    if (externalUrl.pathname !== '/sub') {
        externalUrl.pathname = '/sub';
    }

    // 历史默认值可能保存为 /sub?；URL 会自动消除空 query。
    externalUrl.hash = '';
    return externalUrl;
}

export function buildExternalSubconverterUrl({
    backend,
    targetFormat,
    nodeList,
    requestUrl,
    profileSub = {},
    globalSub = {},
    userAgent = '',
    searchParams,
    templateSource,
    subName = '',
} = {}) {
    const externalUrl = normalizeSubconverterBackend(backend);
    const params = searchParams || new URLSearchParams('');

    // [优化] 解析 targetFormat，支持带参数的格式（如 surge&ver=4）
    const [targetBase, ...targetParams] = String(targetFormat || '').split('&');
    externalUrl.searchParams.set('target', targetBase || 'clash');
    targetParams.forEach((p) => {
        const [k, v] = p.split('=');
        if (k && v) externalUrl.searchParams.set(k, v);
    });

    if (requestUrl) {
        const dataSourceUrl = new URL(requestUrl);
        const paramsToClear = [
            'target',
            'engine',
            'builtin',
            'clash',
            'singbox',
            'surge',
            'loon',
            'quanx',
            'egern',
            'base64',
            'v2ray',
            'trojan',
            'nodes',
            'list',
            'backend',
            'refresh',
            'nocache',
            'debug',
        ];
        paramsToClear.forEach((p) => dataSourceUrl.searchParams.delete(p));
        dataSourceUrl.searchParams.set('base64', '');
        dataSourceUrl.searchParams.set('callback_token', 'external');
        externalUrl.searchParams.set('url', dataSourceUrl.toString());
    } else {
        const normalizedNodeList = String(nodeList || '').trim();
        if (normalizedNodeList) {
            const inlineNodeList = normalizedNodeList
                .split(/\r?\n+/)
                .map((line) => line.trim())
                .filter(Boolean)
                .join('|');
            externalUrl.searchParams.set('url', inlineNodeList);
        }
    }

    const effectiveOptions = { ...(globalSub.defaultOptions || {}), ...(profileSub.options || {}) };
    const flagMap = {
        udp: 'udp',
        emoji: 'emoji',
        scv: 'scv',
        sort: 'sort',
        tfo: 'tfo',
        list: 'list',
    };

    if (isMetaCore(userAgent, params)) {
        externalUrl.searchParams.set('meta', 'true');
    }

    Object.entries(flagMap).forEach(([key, paramName]) => {
        const val = params.has(paramName)
            ? params.get(paramName) === 'true'
            : effectiveOptions[key];
        externalUrl.searchParams.set(paramName, val ? 'true' : 'false');
    });

    const externalTemplateConfigUrl = resolveExternalTemplateConfigUrl(templateSource);
    if (externalTemplateConfigUrl) {
        externalUrl.searchParams.set('config', externalTemplateConfigUrl);
    }

    externalUrl.searchParams.set('filename', subName);
    return externalUrl;
}

export function resolveBuiltinEngineFlags(config = {}, isExternalMode = false) {
    if (isExternalMode) {
        return {
            shouldSkipCertificateVerify: false,
            shouldEnableUdp: false,
        };
    }

    return {
        shouldSkipCertificateVerify: Boolean(config.builtinSkipCertVerify),
        shouldEnableUdp: Boolean(config.builtinEnableUdp),
    };
}

export function resolveEffectiveEngine({
    searchParams,
    userAgent = '',
    profileEngineMode = '',
    globalEngineMode = '',
} = {}) {
    const params = searchParams || new URLSearchParams('');
    const builtinParam = (params.get('builtin') || '').toLowerCase();
    const engineParam = (params.get('engine') || '').toLowerCase();
    const hasExplicitFormat = Boolean(
        params.get('target') ||
        params.has('clash') ||
        params.has('singbox') ||
        params.has('surge') ||
        params.has('loon') ||
        params.has('quanx') ||
        params.has('egern') ||
        params.has('base64') ||
        params.has('v2ray') ||
        params.has('trojan') ||
        params.has('nodes')
    );

    if (engineParam) return engineParam;
    if (builtinParam === 'external') return 'external';
    if (builtinParam === 'true' || builtinParam === '1' || builtinParam === 'builtin')
        return 'builtin';

    if (!hasExplicitFormat && isHiddifyAgent(userAgent)) {
        return 'builtin';
    }

    return profileEngineMode || globalEngineMode || 'builtin';
}

export function resolveBuiltinRequestOptions({ searchParams, userAgent = '' } = {}) {
    const params = searchParams || new URLSearchParams('');
    const dnsMode = params.get('dns-mode') || params.get('dnsMode') || '';
    return {
        userAgent,
        searchParams: params,
        hiddifyCompatible: isHiddifyAgent(userAgent),
        dnsMode: dnsMode.toLowerCase() === 'polluted' ? 'polluted' : 'clean',
    };
}

/**
 * 解析 profile 生效的 nodeTransform（订阅组 > 预设 > 全局）。
 *
 * 与 refreshNodes 闭包内的回退链保持一致，供闭包外的 builtinOptions 复用。
 * 闭包内的 effectiveNodeTransform 无法外泄，而 builtinOptions 在闭包外构造，
 * 因此需要独立解析一次。
 *
 * @param {Object|null} profile - 当前订阅组
 * @param {Object} config - 全局设置
 * @returns {Object} 生效的 nodeTransform（可能为空对象）
 */
export function resolveEffectiveNodeTransform(profile, config = {}) {
    const globalNodeTransform = config.defaultNodeTransform || {};
    const presets = Array.isArray(config.nodeTransformPresets) ? config.nodeTransformPresets : [];
    const profileNodeTransform = profile?.nodeTransform ?? null;
    const presetId = profile?.nodeTransformPresetId || '';
    const presetNodeTransform = presetId
        ? presets.find((item) => item?.id === presetId)?.config
        : null;
    const hasProfileNodeTransform =
        profileNodeTransform && Object.keys(profileNodeTransform).length > 0;

    // 整体覆盖逻辑，与 refreshNodes 内一致
    return hasProfileNodeTransform
        ? profileNodeTransform
        : presetNodeTransform || globalNodeTransform;
}

/**
 * 解析内置生成器应使用的 addFlagEmoji 开关。
 *
 * 优先级与 subscription-service 的 shouldKeepEmoji 一致：
 *   nodeTransform.addFlagEmoji（true/false） > config.enableFlagEmoji > 默认 true
 *
 * 返回 undefined 表示两边都没显式配置，保持 url-to-clash.js 的默认行为（加国旗）。
 *
 * @param {Object|null} profile - 当前订阅组
 * @param {Object} config - 全局设置
 * @returns {boolean|undefined}
 */
export function resolveAddFlagEmoji(profile, config = {}) {
    const explicit = resolveEffectiveNodeTransform(profile, config).addFlagEmoji;
    if (explicit === true || explicit === false) return explicit;
    if (config.enableFlagEmoji === true || config.enableFlagEmoji === false) {
        return config.enableFlagEmoji;
    }
    return undefined;
}

export function shouldRenderClashYamlProfileTemplateLocally({
    isExternalMode = false,
    targetFormat = '',
    templateSource = {},
} = {}) {
    if (!isExternalMode || targetFormat !== 'clash' || templateSource?.kind !== 'remote')
        return false;
    try {
        const parsed = new URL(String(templateSource.value || '').trim());
        return /\.ya?ml$/i.test(parsed.pathname);
    } catch {
        return /\.ya?ml(?:[?#].*)?$/i.test(String(templateSource.value || '').trim());
    }
}

/**
 * 处理MiSub订阅请求
 * @param {Object} context - Cloudflare上下文
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleMisubRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const userAgentHeader = request.headers.get('User-Agent') || 'Unknown';

    console.log(
        `\n[MiSub Request] ${request.method} ${maskSensitiveLogValue(url.pathname)}${url.search ? ' ?…' : ''}`
    );
    console.log(`[MiSub UA] ${userAgentHeader}`);

    const storageAdapter = StorageFactory.createAdapter(
        env,
        await StorageFactory.getStorageType(env)
    );
    context.storage = storageAdapter;
    // 只先读 settings + profiles：
    // 旧实现每次请求无条件全量读 settings+subscriptions+profiles 三份大 JSON，
    // 分组请求随后还要按 ID 再读一遍关联订阅。subscriptions 改为按需加载
    // （仅 token 全量模式，或适配器不支持按 ID 查询时）。
    // settings 直读（体积小，且 token/伪装开关需要最新值，不走 10 秒缓存）
    const [settingsData, allProfiles] = await Promise.all([
        storageAdapter.get(KV_KEY_SETTINGS),
        storageAdapter.getAllProfiles(),
    ]);
    const settings = settingsData || {};
    let allMisubsPromise = null;
    const loadAllMisubs = () => {
        if (!allMisubsPromise) {
            allMisubsPromise =
                typeof storageAdapter.getAllSubscriptions === 'function'
                    ? storageAdapter.getAllSubscriptions()
                    : storageAdapter.get(KV_KEY_SUBS).then((res) => res || []);
        }
        return allMisubsPromise;
    };

    // 自动迁移旧版 profile ID（去除 'profile_' 前缀）
    // 并为存量订阅组补齐 linkId（= 原 id），保证升级后旧订阅链接不断
    const profileIdsMigrated = migrateProfileIds(allProfiles);
    const profileLinkIdsMigrated = migrateProfileLinkIds(allProfiles);
    if (profileIdsMigrated || profileLinkIdsMigrated) {
        persistProfiles(storageAdapter, allProfiles).catch((err) =>
            console.error('[Migration] Failed to persist migrated profile IDs:', err)
        );
    }
    // 关键：我们在这里定义了 `config`，后续都应该使用它
    const config = migrateConfigSettings({ ...defaultSettings, ...settings });
    context.config = config;
    context.accessLogPersistenceMode = config.accessLogPersistenceMode || 'light';

    // [Subconverter API] 提取 URL 控制参数，用于覆盖默认设置
    const urlInclude = url.searchParams.get('include');
    const urlExclude = url.searchParams.get('exclude');
    const urlRename = url.searchParams.get('rename');
    const urlEmoji = url.searchParams.get('emoji'); // true/false
    const urlUdp = url.searchParams.get('udp'); // true/false
    const urlTfo = url.searchParams.get('tfo'); // true/false
    const urlScv = url.searchParams.get('scv'); // true/false (skip-cert-verify)
    const urlList = url.searchParams.get('list') === 'true';

    const isBrowser = isBrowserAgent(userAgentHeader);

    console.log(`[MiSub Logic] isBrowser: ${isBrowser}, Disguise: ${config.disguise?.enabled}`);

    // 鉴权要读会话密钥存储，只在伪装判定真正需要时才做；
    // 普通客户端拉取（绝大多数请求）不再付这笔存储读。
    const isAuthenticated =
        config.disguise?.enabled && isBrowser && !url.searchParams.has('callback_token')
            ? await authMiddleware(request, env)
            : false;

    if (
        config.disguise?.enabled &&
        isBrowser &&
        !url.searchParams.has('callback_token') &&
        !isAuthenticated
    ) {
        // [Smart Camouflage]
        // If disguise is enabled and it's a browser request (not a known client),
        // show the disguise page unless the user is authenticated.
        return createDisguiseResponse(config.disguise, request.url);
    }

    context.url = url; // [核心修复] 将 url 挂载到 context，确保后续服务能获取到 debug 参数
    const { token, profileIdentifier } = resolveRequestContext(url, config, allProfiles);

    console.log(
        `[MiSub Parse] Token: ${maskSensitiveLogValue(token)}, Profile: ${maskSensitiveLogValue(profileIdentifier)}`
    );
    const shouldSkipLogging = shouldSkipAccessLog(userAgentHeader);

    let targetMisubs;
    let loadTargetMisubs = null;
    let subName = config.FileName;
    let isProfileExpired = false; // Moved declaration here

    // Use a valid, non-routable Shadowsocks URL so clients can display the
    // expiration notice as a node instead of dropping a comment line.
    const DEFAULT_EXPIRED_NODE = `trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#${encodeURIComponent('您的订阅已到期')}`;

    let currentProfile = null;
    let isExternalMode = false;
    let useBuiltin = true;
    let shouldSkipCertificateVerify = false;
    let shouldEnableUdp = true;

    const initEngineFlags = (targetProf) => {
        const profileSub = targetProf?.subconverter || {};
        const globalSub = config.subconverter || {};
        const effectiveEngine = resolveEffectiveEngine({
            searchParams: url.searchParams,
            userAgent: userAgentHeader,
            profileEngineMode: profileSub.engineMode,
            globalEngineMode: globalSub.engineMode,
        });
        isExternalMode = effectiveEngine === 'external';
        useBuiltin = !isExternalMode;
        const flags = resolveBuiltinEngineFlags(config, isExternalMode);
        shouldSkipCertificateVerify = flags.shouldSkipCertificateVerify;
        shouldEnableUdp = flags.shouldEnableUdp;
    };

    if (profileIdentifier) {
        // [修正] 使用 config 變量
        if (!token || !timingSafeEqualSync(token, config.profileToken)) {
            // [伪装加固] 不使用裸 403/403 文本响应：403 会暴露「该地址存在一个受保护的服务」，
            // 与首页的伪装行为形成差异，可被扫描器识别。改为返回伪装页（或 404），
            // 与未授权的 SPA 路由行为保持一致。
            return (
                createDisguiseResponse(settings?.disguise, request.url) ||
                new Response('Not Found', { status: 404 })
            );
        }
        // [Fix #538] 公开入口：customId > linkId；主键 id 不再参与路由
        currentProfile = resolvePublicProfile(allProfiles, profileIdentifier);
        initEngineFlags(currentProfile);
        const profile = currentProfile;
        if (profile && profile.enabled) {
            // Check if the profile has an expiration date and if it's expired
            if (profile.expiresAt) {
                const expiryDate = new Date(profile.expiresAt);
                const now = new Date();
                if (now > expiryDate) {
                    isProfileExpired = true;
                }
            }

            if (isProfileExpired) {
                subName = profile.name; // Still use profile name for filename
                targetMisubs = [
                    {
                        id: 'expired-node',
                        url: DEFAULT_EXPIRED_NODE,
                        name: '您的订阅已到期',
                        isExpiredNode: true,
                    },
                ]; // Set expired node as the only targetMisub
            } else {
                subName = profile.name;
                // 关联订阅延迟加载：持久渲染缓存命中时不读几百条订阅记录。
                loadTargetMisubs = async () => {
                targetMisubs = [];
                const relatedIds = [
                    ...(Array.isArray(profile.subscriptions)
                        ? profile.subscriptions.map((item) =>
                              typeof item === 'object' ? item.id : item
                          )
                        : []),
                    ...(Array.isArray(profile.manualNodes) ? profile.manualNodes : []),
                ].filter(Boolean);
                const relatedSubs =
                    typeof storageAdapter.getSubscriptionsByIds === 'function'
                        ? await storageAdapter.getSubscriptionsByIds(
                              Array.from(new Set(relatedIds))
                          )
                        : await loadAllMisubs();
                const misubMap = new Map(relatedSubs.map((item) => [item.id, item]));

                // 1. Add subscriptions in order defined by profile
                const profileSubIds = profile.subscriptions || [];
                if (Array.isArray(profileSubIds)) {
                    profileSubIds.forEach((item) => {
                        // 支持两种格式：纯字符串 ID 或 带有覆盖配置的对象 { id, exclude, operators, ... }
                        const isObject = item && typeof item === 'object';
                        const id = isObject ? item.id : item;

                        const baseSub = misubMap.get(id);
                        if (
                            baseSub &&
                            baseSub.enabled &&
                            typeof baseSub.url === 'string' &&
                            baseSub.url.startsWith('http')
                        ) {
                            // 如果是对象，则合并覆盖配置（Profile 级别的设置优先级更高）
                            const sub = isObject ? { ...baseSub, ...item } : baseSub;
                            targetMisubs.push(sub);
                        }
                    });
                }

                // 2. Add manual nodes in order defined by profile
                const profileNodeIds = profile.manualNodes || [];
                if (Array.isArray(profileNodeIds)) {
                    profileNodeIds.forEach((id) => {
                        const node = misubMap.get(id);
                        if (
                            node &&
                            node.enabled &&
                            typeof node.url === 'string' &&
                            !node.url.startsWith('http')
                        ) {
                            targetMisubs.push(node);
                        }
                    });
                }

                // 3. Add sub-profiles in order defined by profile (嵌套组合订阅)
                const profileSubProfileIds = profile.subProfiles || [];
                if (Array.isArray(profileSubProfileIds) && profileSubProfileIds.length > 0) {
                    for (const subProfileId of profileSubProfileIds) {
                        if (
                            !subProfileId ||
                            subProfileId === profile.id ||
                            subProfileId === profile.customId
                        ) {
                            continue;
                        }
                        try {
                            const subResult = await handleProfileMode(
                                request,
                                env,
                                subProfileId,
                                userAgentHeader,
                                true,
                                shouldSkipCertificateVerify,
                                1,
                                new Set([profile.id, profile.customId].filter(Boolean))
                            );
                            if (subResult.success && Array.isArray(subResult.nodes)) {
                                subResult.nodes.forEach((node) => {
                                    targetMisubs.push({
                                        id: `nested-${subProfileId}-${node.url}`,
                                        name: node.name,
                                        url: node.url,
                                        group: subResult.profileName || '组合订阅',
                                        isFromSubProfile: true,
                                        enabled: true,
                                    });
                                });
                            }
                        } catch (err) {
                            console.error(
                                `[MainHandler] Failed to resolve sub-profile ${subProfileId}:`,
                                err
                            );
                        }
                    }
                }
                            return targetMisubs;
                };
            }
            // [新增] 增加订阅组下载计数
            // 仅在非回调请求时及非内部请求时增加计数(避免重复计数)
            // 且仅当开启访问日志时才计数
            if (
                !context.__renderRevalidate &&
                !url.searchParams.has('callback_token') &&
                !shouldSkipLogging &&
                config.enableAccessLog
            ) {
                try {
                    queueProfileDownloadCount(context, storageAdapter, profile);
                } catch (err) {
                    // 计数失败不影响订阅服务
                    console.error('[Download Count] Error:', err);
                }
            }
        } else {
            // [伪装加固] 与未授权的 SPA 路由保持一致，避免裸文本 404 暴露服务存在
            return (
                createDisguiseResponse(settings?.disguise, request.url) ||
                new Response('Not Found', { status: 404 })
            );
        }
    } else {
        // [修正] 使用 config 變量
        if (!token || !timingSafeEqualSync(token, config.mytoken)) {
            // [伪装加固] 同 profile token：避免裸 403 暴露服务存在
            return (
                createDisguiseResponse(settings?.disguise, request.url) ||
                new Response('Not Found', { status: 404 })
            );
        }
        loadTargetMisubs = async () => {
            targetMisubs = (await loadAllMisubs()).filter((s) => s.enabled);
            return targetMisubs;
        };
        initEngineFlags(null);
    }

    // 使用统一的确定目标格式的方法（此方法中包含了处理各类客户端如 Surge 等对应版本的最新支持规则）
    let targetFormat = determineTargetFormat(userAgentHeader, url.searchParams);

    // [Access Log] Record access log and stats if enabled
    if (!url.searchParams.has('callback_token') && !shouldSkipLogging && config.enableAccessLog) {
        // [Log Deduplication]
        // Removed the premature LogService.addLog here.
        // We will pass the log metadata to generateCombinedNodeList (or log manually for cache hits)
        // to ensure we have the correct stats and avoid duplicates.
    }

    const profileSub = currentProfile?.subconverter || {};
    const globalSub = config.subconverter || {};

    const globalTemplateUrl = resolveTemplateUrl(
        config.transformConfigMode,
        config.transformConfig,
        ''
    );
    const templateUrl = currentProfile
        ? resolveTemplateUrl(
              currentProfile.transformConfigMode,
              currentProfile.transformConfig,
              globalTemplateUrl
          )
        : globalTemplateUrl;
    const templateSource = resolveTemplateSource(templateUrl);

    // [逻辑统一] 规则等级：URL 参数 > 订阅组设置 > 全局设置 > 默认值 (std)
    // [重要变更] 如果使用了远程自定义配置 (templateSource.kind === 'remote')，则完全禁用内置等级 (强制为 none)
    const resolvedProfileLevel = currentProfile?.ruleLevel || currentProfile?.clashRuleLevel || '';
    const resolvedGlobalLevel = config.ruleLevel || config.clashRuleLevel || 'std';

    let ruleLevel;
    if (templateSource.kind === 'remote' || templateSource.kind === 'custom') {
        ruleLevel = 'none';
    } else {
        ruleLevel =
            url.searchParams.get('level') ||
            url.searchParams.get('ruleLevel') ||
            resolvedProfileLevel ||
            resolvedGlobalLevel;
    }

    // 按请求方地理位置决定规则源下载链路：国内走 gh-proxy 加速，国外直连 GitHub。
    // Cloudflare 生产环境始终提供 request.cf.country；缺失（本地开发等）时按国内处理，
    // gh-proxy 对国外请求同样可用，仅多一跳代理。
    const clientCountryCode = String(
        request.cf?.country || request.headers.get('CF-IPCountry') || ''
    ).toUpperCase();
    const isChinaClient = clientCountryCode ? clientCountryCode === 'CN' : true;


    // === 持久渲染缓存快路径（SWR）===
    // 大订阅（5000+ 节点）全量渲染远超 Workers CPU 预算，是拉取概率
    // 503 的主因。命中时不读关联订阅、不读聚合缓存、不渲染；
    // stale 先回旧正文，后台重渲染覆盖。refresh/nocache 绕过读但回写。
    const urlNodeOverridesEarly = hasUrlNodeOverrides(url.searchParams);
    const renderStoreEligible =
        !isExternalMode &&
        !isProfileExpired &&
        !urlList &&
        !urlNodeOverridesEarly &&
        !url.searchParams.has('debug') &&
        !url.searchParams.has('callback_token') &&
        (targetFormat === 'base64' ||
            targetFormat === 'clash' ||
            targetFormat === 'egern' ||
            targetFormat.startsWith('surge') ||
            targetFormat === 'loon' ||
            targetFormat === 'quanx' ||
            targetFormat === 'singbox' ||
            targetFormat === 'sing-box');
    let renderStore = null;
    if (renderStoreEligible) {
        const generation = await readNodeCacheGeneration(storageAdapter);
        const excludedParams = new Set([
            'token',
            'profile',
            'refresh',
            'nocache',
            'debug',
            'callback_token',
        ]);
        const paramsPart = [...url.searchParams.entries()]
            .filter(([k]) => !excludedParams.has(k))
            .map(([k, v]) => `${k}=${v}`)
            .sort()
            .join('&');
        const key = buildRenderStoreKey({
            identity: currentProfile ? `profile:${currentProfile.id}` : 'token',
            targetFormat,
            subName,
            ruleLevel,
            templateSource,
            params: paramsPart,
            ua: hashString(userAgentHeader),
            isMeta: isMetaCore(userAgentHeader, url.searchParams),
            addFlagEmoji: resolveAddFlagEmoji(currentProfile, config) ?? null,
            skipCertVerify: urlScv !== null ? urlScv === 'true' || urlScv === '1' : shouldSkipCertificateVerify,
            enableUdp: urlUdp !== null ? urlUdp === 'true' || urlUdp === '1' : shouldEnableUdp,
            enableTfo: urlTfo === 'true' || urlTfo === '1',
            managedConfigUrl: buildManagedConfigUrl(request.url),
            rules: buildRulesCacheFingerprint(currentProfile, config),
            profile: currentProfile
                ? {
                      name: currentProfile.name,
                      expiresAt: currentProfile.expiresAt || '',
                      subscriptions: currentProfile.subscriptions || [],
                      manualNodes: currentProfile.manualNodes || [],
                      subProfiles: currentProfile.subProfiles || [],
                      operators: currentProfile.operators || [],
                      include: currentProfile.include || '',
                      exclude: currentProfile.exclude || '',
                      nodeTransform: currentProfile.nodeTransform || null,
                      nodeTransformPresetId: currentProfile.nodeTransformPresetId || '',
                      prefixSettings: currentProfile.prefixSettings || null,
                      transformConfigMode: currentProfile.transformConfigMode || '',
                      transformConfig: currentProfile.transformConfig || '',
                      ruleLevel: currentProfile.ruleLevel || '',
                      clashRuleLevel: currentProfile.clashRuleLevel || '',
                      subconverter: currentProfile.subconverter || null,
                  }
                : null,
            config: {
                UpdateInterval: config.UpdateInterval || 24,
                clashEnhance: config.clashEnhance || null,
                customDnsOverride: config.customDnsOverride || '',
                dnsMode: config.dnsMode || '',
                regionOverrides: config.regionOverrides || [],
                builtinSkipCertVerify: Boolean(config.builtinSkipCertVerify),
                builtinEnableUdp: Boolean(config.builtinEnableUdp),
                enableTrafficNode: config.enableTrafficNode === true,
                transformConfigMode: config.transformConfigMode || '',
                transformConfig: config.transformConfig || '',
                ruleLevel: config.ruleLevel || '',
                clashRuleLevel: config.clashRuleLevel || '',
                mergeExpireStrategy: config.mergeExpireStrategy || '',
                isChinaClient,
            },
        });
        renderStore = { key, generation };
        context.__renderStore = renderStore;

        const bypassRead =
            context.__bypassRenderCache ||
            url.searchParams.has('refresh') ||
            url.searchParams.has('nocache');
        if (!bypassRead) {
            const hit = await readRenderStoreMeta(storageAdapter, key, { generation });
            if (hit) {
                const { meta, state } = hit;
                const responseHeaders = new Headers({
                    'Content-Disposition': buildContentDispositionHeader(subName),
                    'Content-Type': meta.contentType || 'text/plain; charset=utf-8',
                    'Cache-Control': 'no-store, no-cache',
                    'X-MiSub-Mode':
                        targetFormat === 'base64' ? 'render-cache-base64' : `builtin-${targetFormat}`,
                    'X-Cache-Status': state === 'fresh' ? 'RENDER-HIT' : 'RENDER-STALE',
                    'X-Node-Count': String(meta.nodeCount || 0),
                });
                Object.entries(meta.headers || {}).forEach(([k, v]) => {
                    if (k.toLowerCase() !== 'subscription-userinfo') responseHeaders.set(k, v);
                });
                if (meta.userInfoHeader) {
                    responseHeaders.set('Subscription-Userinfo', meta.userInfoHeader);
                    responseHeaders.set(
                        'Profile-Update-Interval',
                        String(config.UpdateInterval || 24)
                    );
                }
                if (meta.etag) responseHeaders.set('ETag', meta.etag);

                if (state === 'stale') {
                    triggerRenderRevalidate(context, key, () =>
                        handleMisubRequest({
                            ...context,
                            __bypassRenderCache: true,
                            __renderRevalidate: true,
                        })
                    );
                }
                if (meta.etag && isEtagMatch(request, meta.etag)) {
                    return new Response(null, { status: 304, headers: responseHeaders });
                }
                const content = await readRenderStoreContent(storageAdapter, key, meta);
                if (content !== null) {
                    if (!shouldSkipLogging && !context.__renderRevalidate) {
                        const clientIp =
                            request.headers.get('CF-Connecting-IP') ||
                            request.headers.get('X-Real-IP') ||
                            request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
                            'N/A';
                        context.generationStats = {
                            totalNodes: meta.nodeCount || 0,
                            sourceCount: 0,
                            successCount: meta.nodeCount || 0,
                            failCount: 0,
                            duration: 0,
                        };
                        context.waitUntil(
                            sendEnhancedTgNotification(
                                config,
                                '🛰️ <b>订阅被访问</b> (渲染缓存)',
                                clientIp,
                                `<b>域名:</b> <code>${tgEscape(url.hostname)}</code>\n<b>请求格式:</b> <code>${tgEscape(targetFormat)}</code>\n<b>客户端:</b> <code>${tgEscape(userAgentHeader)}</code>\n<b>订阅组:</b> <code>${tgEscape(subName)}</code>\n<b>节点数:</b> <code>${meta.nodeCount || 0}</code>`
                            )
                        );
                        if (config.enableAccessLog) {
                            logAccessSuccess({
                                context,
                                env,
                                request,
                                userAgentHeader,
                                targetFormat:
                                    targetFormat === 'base64'
                                        ? 'base64'
                                        : `builtin-${targetFormat}`,
                                token,
                                profileIdentifier,
                                profileId: currentProfile?.id,
                                subName,
                                domain: url.hostname,
                            });
                        }
                    }
                    return new Response(content, { headers: responseHeaders });
                }
                // 分块缺失：回退正常渲染并回写修复
            }
        }
    }

    if (loadTargetMisubs) {
        await loadTargetMisubs();
    }

    let prependedContentForSubconverter = '';

    if (isProfileExpired) {
        // Use the flag set earlier
        prependedContentForSubconverter = ''; // Expired node is now in targetMisubs
    } else {
        // 只有显式开启才注入伪节点：undefined / 缺失一律按关闭处理，
        // 避免老设置或异常数据导致关掉开关后仍出现「流量剩余 / 到期时间」。
        if (config.enableTrafficNode === true) {
            const totalUserInfo = mergeSubscriptionUserInfo(context, targetMisubs);
            const profileExpireTimestamp = currentProfile?.expiresAt
                ? Math.floor(new Date(currentProfile.expiresAt).getTime() / 1000)
                : 0;
            const expireTimestamp =
                profileExpireTimestamp > 0 ? profileExpireTimestamp : totalUserInfo.expire;
            const virtualNodes = [];

            const totalRemainingBytes = targetMisubs.reduce((acc, sub) => {
                const userInfo = sub?.enabled ? getCurrentRequestUserInfo(context, sub) : null;
                if (userInfo && userInfo.total > 0) {
                    const used = (userInfo.upload || 0) + (userInfo.download || 0);
                    return acc + Math.max(0, userInfo.total - used);
                }
                return acc;
            }, 0);
            if (totalRemainingBytes > 0) {
                const fakeNodeName = `流量剩余 ≫ ${formatBytes(totalRemainingBytes)}`;
                virtualNodes.push(
                    `trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#${encodeURIComponent(fakeNodeName)}`
                );
            }

            const expireText = formatSubscriptionExpireTime(expireTimestamp);
            if (expireText) {
                const fakeNodeName = `到期时间 ≫ ${expireText}`;
                virtualNodes.push(
                    `trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#${encodeURIComponent(fakeNodeName)}`
                );
            }

            prependedContentForSubconverter = virtualNodes.join('\n');
        }
    }

    // === 缓存机制：快速响应客户端请求 ===
    const cacheKey = generateCacheKey(
        profileIdentifier ? 'profile' : 'token',
        profileIdentifier || token
    );

    // 检查是否强制刷新（通过 URL 参数）
    // URL 节点覆盖参数（include/exclude/rename/emoji）必须绕过聚合缓存，
    // 且其结果不能写回缓存污染正常请求。
    const urlNodeOverrides = urlNodeOverridesEarly;
    const forceRefresh =
        url.searchParams.has('refresh') ||
        url.searchParams.has('nocache') ||
        url.searchParams.has('debug') ||
        urlNodeOverrides;

    // 定义刷新函数（用于后台刷新）
    const refreshNodes = async (isBackground = false) => {
        // 组合节点列表
        // 传递 context 对象以获取请求信息用于日志记录
        context.startTime = Date.now();

        // Prepare log metadata to pass down
        const clientIp =
            request.headers.get('CF-Connecting-IP') ||
            request.headers.get('X-Real-IP') ||
            request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
            'N/A';
        const country = request.headers.get('CF-IPCountry') || 'N/A';
        const domain = url.hostname;

        context.logMetadata = {
            clientIp,
            geoInfo: {
                country,
                city: request.cf?.city,
                isp: request.cf?.asOrganization,
                asn: request.cf?.asn,
            },
            format: targetFormat,
            // [Fix] 日志归属用内部主键：换自定义 ID / 重置链接都不会让历史记录“换人”
            token: currentProfile ? currentProfile.id : token,
            type: currentProfile ? 'profile' : 'token',
            domain,
        };

        const activeProfile = currentProfile;

        // 设置优先级：订阅组设置 > 全局设置 > 内置默认值
        // prefixSettings 回退逻辑
        const globalPrefixSettings = config.defaultPrefixSettings || {};
        const profilePrefixSettings = activeProfile?.prefixSettings || null;
        const effectivePrefixSettings = { ...globalPrefixSettings };

        if (profilePrefixSettings && typeof profilePrefixSettings === 'object') {
            if (
                profilePrefixSettings.enableManualNodes !== null &&
                profilePrefixSettings.enableManualNodes !== undefined
            ) {
                effectivePrefixSettings.enableManualNodes = profilePrefixSettings.enableManualNodes;
            }
            if (
                profilePrefixSettings.enableSubscriptions !== null &&
                profilePrefixSettings.enableSubscriptions !== undefined
            ) {
                effectivePrefixSettings.enableSubscriptions =
                    profilePrefixSettings.enableSubscriptions;
            }
            if (
                profilePrefixSettings.manualNodePrefix &&
                profilePrefixSettings.manualNodePrefix.trim() !== ''
            ) {
                effectivePrefixSettings.manualNodePrefix = profilePrefixSettings.manualNodePrefix;
            }
        }

        // nodeTransform 回退逻辑
        const globalNodeTransform = config.defaultNodeTransform || {};
        const globalNodeTransformPresets = Array.isArray(config.nodeTransformPresets)
            ? config.nodeTransformPresets
            : [];
        const profileNodeTransform = activeProfile?.nodeTransform ?? null;
        const profileNodeTransformPresetId = activeProfile?.nodeTransformPresetId || '';
        const profilePresetNodeTransform = profileNodeTransformPresetId
            ? globalNodeTransformPresets.find((item) => item?.id === profileNodeTransformPresetId)
                  ?.config || null
            : null;
        const hasProfileNodeTransform =
            profileNodeTransform && Object.keys(profileNodeTransform).length > 0;

        // nodeTransform 使用整体覆盖逻辑
        const effectiveNodeTransform = hasProfileNodeTransform
            ? profileNodeTransform
            : profilePresetNodeTransform || globalNodeTransform;

        const generationSettings = {
            ...effectivePrefixSettings,
            nodeTransform: { ...effectiveNodeTransform },
            name: subName,
            operators: Array.isArray(activeProfile?.operators) ? [...activeProfile.operators] : [],
            exclude: urlExclude || activeProfile?.exclude,
            include: urlInclude || activeProfile?.include,
            // [Issue #345] 透传 emoji 开关到内置生成器
            addFlagEmoji: effectiveNodeTransform.addFlagEmoji,
        };

        // [Subconverter API] 动态注入更名算子 (rename=old@new|A@B)
        if (urlRename) {
            const renameGroups = urlRename.split('|');
            renameGroups.forEach((group) => {
                const [regex, replace] = group.split('@');
                if (regex) {
                    generationSettings.operators.push({
                        type: 'rename',
                        enabled: true,
                        params: {
                            regex: {
                                enabled: true,
                                rules: [
                                    {
                                        pattern: regex,
                                        replacement: replace || '',
                                        flags: 'gi',
                                    },
                                ],
                            },
                        },
                    });
                }
            });
        }

        // [Subconverter API] 控制 Emoji 注入
        if (urlEmoji === 'false') {
            generationSettings.nodeTransform.addFlagEmoji = false;
            generationSettings.nodeTransform.removeFlagEmoji = true;
        } else if (urlEmoji === 'true') {
            generationSettings.nodeTransform.addFlagEmoji = true;
        }

        const freshNodes = await generateCombinedNodeList(
            context, // 传入完整 context
            { ...config, enableAccessLog: false }, // [Deferred Logging] Disable service-side logging, we will log manually in handler
            userAgentHeader,
            targetMisubs,
            prependedContentForSubconverter,
            {
                ...generationSettings,
                // [强制透传] 确保 ruleLevel 在订阅组内能够生效
                ruleLevel: ruleLevel || generationSettings.ruleLevel,
            }
        );
        const sourceNames = targetMisubs
            .filter((s) => typeof s?.url === 'string' && s.url.startsWith('http'))
            .map((s) => s.name || s.url);
        // 仅在至少一个订阅源真正从远程拉取成功时才刷新缓存时间
        // 如果没有 HTTP 订阅源（纯手动节点/过期订阅组），则始终写入缓存
        const stats = context.generationStats;
        if (isNodePersistenceEnabled(env, config)) {
            // 持久化模式不在聚合缓存写入结果：下一次请求必须重新读 D1 快照。
            return freshNodes;
        }
        if (urlNodeOverrides) {
            // URL 覆盖参数的结果只服务本次请求，不写聚合缓存
            return freshNodes;
        }
        if (!stats?.sourceCount || stats.upstreamSuccessCount > 0) {
            const cacheSaved = await setCache(storageAdapter, cacheKey, freshNodes, sourceNames, {
                trafficNodes: config.enableTrafficNode === true,
                rules: buildRulesCacheFingerprint(currentProfile, config),
            });
            const freshNodeCount = freshNodes.split('\n').filter((line) => line.trim()).length;
            const existingCache = cacheSaved ? null : await storageAdapter.get(cacheKey);
            const existingNodeCount =
                existingCache?.nodeCount ||
                String(existingCache?.nodes || '')
                    .split('\n')
                    .filter((line) => line.trim()).length;
            if (
                !cacheSaved &&
                (isSuspiciousNodeCountDrop(existingNodeCount, freshNodeCount) ||
                    isLikelyPartialAggregateNodeList(freshNodes))
            ) {
                if (
                    existingCache?.nodes &&
                    String(existingCache.nodes).trim() &&
                    !isLikelyPartialAggregateNodeList(existingCache.nodes)
                ) {
                    console.warn(
                        '[MiSub Cache] Serving preserved aggregate cache after rejecting a suspicious refresh'
                    );
                    return existingCache.nodes;
                }
            }
        }
        return freshNodes;
    };

    const expectedRemoteNodeCount =
        targetMisubs.reduce((total, sub) => {
            if (!sub?.enabled || typeof sub?.url !== 'string' || !sub.url.startsWith('http'))
                return total;
            const knownCount = Math.max(
                Number(sub.lastGoodNodeCount) || 0,
                Number(sub.nodeCount) || 0
            );
            return total + (Number.isFinite(knownCount) && knownCount > 0 ? knownCount : 0);
        }, 0) +
        targetMisubs.filter(
            (sub) => sub?.enabled && typeof sub?.url === 'string' && !sub.url.startsWith('http')
        ).length;

    // D1 节点持久化模式：输出必须反映快照的最新状态，聚合缓存会额外引入最多 12 小时的陈旧窗口，
    // 因此直接重建（重建只读 D1 快照，不请求机场）。
    const persistenceEnabled = isNodePersistenceEnabled(env, config);
    if (persistenceEnabled) {
        maybeRefreshDueNodes(context, targetMisubs, { reason: 'subscription' }).catch((error) => {
            console.warn('[NodePersistence] due refresh check failed:', error?.message || error);
        });
        maybeContinueBackfill(context, { requestUrl: request.url }).catch((error) => {
            console.warn('[NodePersistence] backfill continue failed:', error?.message || error);
        });
    }

    const { combinedNodeList, cacheHeaders } = await resolveNodeListWithCache({
        storageAdapter,
        cacheKey,
        forceRefresh: forceRefresh || persistenceEnabled,
        refreshNodes,
        context,
        targetMisubsCount: targetMisubs.length,
        expectedNodeCount: expectedRemoteNodeCount,
        // 让聚合缓存按「是否注入伪节点 + 规则指纹」区分，
        // 规则一改旧缓存立即失效，不依赖保存路径主动清缓存。
        cacheFlags: {
            trafficNodes: config.enableTrafficNode === true,
            rules: buildRulesCacheFingerprint(currentProfile, config),
        },
        // URL 覆盖参数的结果只服务本次请求，禁止与普通请求合并刷新。
        coalesceKey: urlNodeOverrides ? null : undefined,
    });

    console.log(`[MiSub Nodes] Count/Length: ${combinedNodeList ? combinedNodeList.length : 0}`);

    const domain = url.hostname;
    const mergedExpireTimestamp = mergeSubscriptionUserInfo(context, targetMisubs).expire;
    const expireTime = formatNotificationExpireTime(
        currentProfile?.expiresAt,
        mergedExpireTimestamp
    );
    const expireStatus = formatNotificationExpireStatus(
        currentProfile?.expiresAt,
        mergedExpireTimestamp,
        Date.now(),
        config.NotifyThresholdDays
    );
    const profileExpireText = `<b>状态:</b> <code>${tgEscape(expireStatus)}</code>\n<b>到期时间:</b> <code>${tgEscape(expireTime)}</code>`;
    const nodeCount = isProfileExpired
        ? 0
        : countSubscriptionNodes(combinedNodeList, prependedContentForSubconverter);
    const nodeCountText = `<b>节点数:</b> <code>${nodeCount}</code>`;

    // [Support] External Subconverter Logic
    // 1. If 'nodes' format requested, return plain text nodes (DataSource for external converters)
    if (targetFormat === 'nodes') {
        const contentToReturn = isProfileExpired ? DEFAULT_EXPIRED_NODE + '\n' : combinedNodeList;
        const userInfoHeader = buildUserInfoHeaderFromSubscriptions(
            context,
            targetMisubs,
            currentProfile?.expiresAt
        );
        const nodeHeaders = {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store, no-cache',
            'X-MiSub-Mode': 'node-export-plain',
        };
        if (userInfoHeader) {
            nodeHeaders['Subscription-Userinfo'] = userInfoHeader;
            nodeHeaders['Profile-Update-Interval'] = String(config.UpdateInterval || 24);
        }
        // [兼容性优化] 第三方转换后端对明文列表的支持通常比 Base64 更好。
        // 同时对于 Cloudflare 而言，明文输出更有利于其边缘节点的流式处理。
        return new Response(contentToReturn, {
            headers: nodeHeaders,
        });
    }

    // 2. If external mode active, build the redirect URL and return 302
    if (isExternalMode && targetFormat !== 'base64') {
        if (
            shouldRenderClashYamlProfileTemplateLocally({
                isExternalMode,
                targetFormat,
                templateSource,
            })
        ) {
            try {
                const userInfoHeader = buildUserInfoHeaderFromSubscriptions(
                    context,
                    targetMisubs,
                    currentProfile?.expiresAt
                );
                const builtinOptions = {
                    ...resolveBuiltinRequestOptions({
                        searchParams: url.searchParams,
                        userAgent: userAgentHeader,
                    }),
                    // 透传 emoji 开关到内置生成器（url-to-clash.js 读 options.addFlagEmoji）。
                    // 漏传时 `undefined !== false` 恒为 true，导致无条件加国旗。
                    addFlagEmoji: resolveAddFlagEmoji(currentProfile, config),
                    fileName: subName,
                    managedConfigUrl: buildManagedConfigUrl(request.url),
                    interval: config.UpdateInterval || 86400,
                    skipCertVerify: shouldSkipCertificateVerify,
                    enableUdp: shouldEnableUdp,
                    enableTfo: urlTfo === 'true' || urlTfo === '1',
                    ruleLevel,
                    regionOverrides: Array.isArray(config.regionOverrides)
                        ? config.regionOverrides
                        : [],
                    isMeta: isMetaCore(userAgentHeader, url.searchParams),
                    customDnsOverride: config.customDnsOverride || '',
                    clashEnhance: config.clashEnhance || null,
                    dnsMode:
                        url.searchParams.get('dns-mode') ||
                        url.searchParams.get('dnsMode') ||
                        config.dnsMode ||
                        'clean',
                    isChinaClient,
                };
                const rendered = await ProcessorService.renderOutput({
                    targetFormat,
                    combinedNodeList: isProfileExpired
                        ? DEFAULT_EXPIRED_NODE + '\n'
                        : combinedNodeList,
                    subName,
                    config,
                    builtinOptions,
                    templateSource,
                    managedConfigUrl: builtinOptions.managedConfigUrl,
                    storageAdapter,
                    userInfoHeader,
                });

                if (rendered.headers?.['X-MiSub-Template-Mode'] === 'clash-yaml-profile') {
                    const responseHeaders = new Headers({
                        'Content-Type': rendered.contentType || 'application/x-yaml; charset=utf-8',
                        'Cache-Control': 'no-store, no-cache',
                        'X-MiSub-Mode': 'local-clash-yaml-profile-template',
                    });
                    if (userInfoHeader) {
                        responseHeaders.set('Subscription-Userinfo', userInfoHeader);
                        responseHeaders.set(
                            'Profile-Update-Interval',
                            String(config.UpdateInterval || 24)
                        );
                    }
                    Object.entries(rendered.headers || {}).forEach(([key, value]) =>
                        responseHeaders.set(key, value)
                    );
                    return new Response(rendered.content, { headers: responseHeaders });
                }
            } catch (err) {
                console.warn(
                    '[ExternalTemplate] Local Clash YAML profile render failed, falling back to external redirect:',
                    err?.message || err
                );
            }
        }

        const backend =
            url.searchParams.get('backend') || profileSub.backend || globalSub.defaultBackend;
        const externalNodeList = isProfileExpired ? DEFAULT_EXPIRED_NODE + '\n' : combinedNodeList;
        const externalUrl = buildExternalSubconverterUrl({
            backend,
            targetFormat,
            nodeList: externalNodeList,
            requestUrl: request.url,
            profileSub,
            globalSub,
            userAgent: userAgentHeader,
            searchParams: url.searchParams,
            templateSource,
            subName,
        });

        // [Access Log] Send notification for external redirection
        if (
            !url.searchParams.has('callback_token') &&
            !shouldSkipLogging &&
            config.enableAccessLog
        ) {
            const clientIp =
                request.headers.get('CF-Connecting-IP') ||
                request.headers.get('X-Real-IP') ||
                request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
                'N/A';
            context.waitUntil(
                sendEnhancedTgNotification(
                    config,
                    '🛰️ <b>订阅被访问</b> (第三方转换)',
                    clientIp,
                    `<b>域名:</b> <code>${tgEscape(domain)}</code>\n<b>请求格式:</b> <code>${tgEscape(targetFormat)}</code>\n<b>客户端:</b> <code>${tgEscape(userAgentHeader)}</code>\n<b>订阅组:</b> <code>${tgEscape(subName)}</code>\n${nodeCountText}\n${profileExpireText}`
                )
            );
        }

        // [重要修复] 使用手动构建出的 302 响应，以确保头部是可变的 (Mutable)
        return new Response(null, {
            status: 302,
            headers: {
                Location: externalUrl.toString(),
                'Cache-Control': 'no-store, no-cache',
                'X-MiSub-Mode': 'external-redirect-v2',
                ...(templateSource.kind === 'builtin'
                    ? { 'X-MiSub-Template-Warning': 'external-engine-ignores-builtin-template' }
                    : {}),
            },
        });
    }

    if (targetFormat === 'base64') {
        let contentToEncode;
        if (isProfileExpired) {
            contentToEncode = DEFAULT_EXPIRED_NODE + '\n';
        } else {
            contentToEncode = combinedNodeList;
        }
        const userInfoHeader = buildUserInfoHeaderFromSubscriptions(
            context,
            targetMisubs,
            currentProfile?.expiresAt
        );
        const headers = {
            'Content-Disposition': buildContentDispositionHeader(subName),
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store, no-cache',
        };
        if (userInfoHeader) {
            headers['Subscription-Userinfo'] = userInfoHeader;
            headers['Profile-Update-Interval'] = String(config.UpdateInterval || 24);
        }
        Object.entries(cacheHeaders).forEach(([key, value]) => {
            headers[key] = value;
        });
        const base64Content = base64EncodeUtf8(contentToEncode);
        const base64Etag = buildContentEtag(base64Content);
        headers.ETag = base64Etag;
        if (isEtagMatch(request, base64Etag)) {
            return new Response(null, { status: 304, headers });
        }

        queueRenderStoreWrite(context, storageAdapter, {
            content: base64Content,
            contentType: 'text/plain; charset=utf-8',
            headers: {},
            etag: base64Etag,
            nodeCount,
            userInfoHeader,
        });

        // [Deferred Logging] Log Success for Base64 (Direct Return)
        if (
            !context.__renderRevalidate &&
            !url.searchParams.has('callback_token') &&
            !shouldSkipLogging
        ) {
            // 发送 Telegram 通知（独立于访问日志开关，只需配置 BotToken 和 ChatID）
            const clientIp =
                request.headers.get('CF-Connecting-IP') ||
                request.headers.get('X-Real-IP') ||
                request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
                'N/A';
            context.waitUntil(
                sendEnhancedTgNotification(
                    config,
                    '🛰️ <b>订阅被访问</b>',
                    clientIp,
                    `<b>域名:</b> <code>${tgEscape(domain)}</code>\n<b>请求格式:</b> <code>${tgEscape(targetFormat)}</code>\n<b>客户端:</b> <code>${tgEscape(userAgentHeader)}</code>\n<b>订阅组:</b> <code>${tgEscape(subName)}</code>\n${nodeCountText}\n${profileExpireText}`
                )
            );

            // 访问日志（需要 enableAccessLog 开关）
            if (config.enableAccessLog) {
                logAccessSuccess({
                    context,
                    env,
                    request,
                    userAgentHeader,
                    targetFormat,
                    token,
                    profileIdentifier,
                    profileId: currentProfile?.id,
                    subName,
                    domain,
                });
            }
        }

        return new Response(base64Content, { headers });
    }

    // [Subconverter API] URL 参数优先级高于全局/Profile 设置
    const finalSkipCertVerify =
        urlScv !== null ? urlScv === 'true' || urlScv === '1' : shouldSkipCertificateVerify;
    const finalEnableUdp = urlUdp !== null ? urlUdp === 'true' || urlUdp === '1' : shouldEnableUdp;
    const finalEnableTfo = urlTfo === 'true' || urlTfo === '1';

    const builtinOptions = {
        ...resolveBuiltinRequestOptions({
            searchParams: url.searchParams,
            userAgent: userAgentHeader,
        }),
        // 透传 emoji 开关到内置生成器（url-to-clash.js 读 options.addFlagEmoji）。
        // 漏传时 `undefined !== false` 恒为 true，导致无条件加国旗。
        addFlagEmoji: resolveAddFlagEmoji(currentProfile, config),
        fileName: subName,
        managedConfigUrl: '',
        interval: config.UpdateInterval || 86400,
        skipCertVerify: finalSkipCertVerify,
        enableUdp: finalEnableUdp,
        enableTfo: finalEnableTfo,
        ruleLevel: ruleLevel, // 统一后的规则等级
        regionOverrides: Array.isArray(config.regionOverrides) ? config.regionOverrides : [],
        isMeta: isMetaCore(userAgentHeader, url.searchParams),
        customDnsOverride: config.customDnsOverride || '',
        clashEnhance: config.clashEnhance || null,
        dnsMode:
            url.searchParams.get('dns-mode') ||
            url.searchParams.get('dnsMode') ||
            config.dnsMode ||
            'clean',
        isChinaClient,
    };

    const managedConfigUrl = buildManagedConfigUrl(request.url);

    const shouldUseBuiltin =
        useBuiltin &&
        (targetFormat === 'clash' ||
            targetFormat === 'egern' ||
            targetFormat.startsWith('surge') ||
            targetFormat === 'loon' ||
            targetFormat === 'quanx' ||
            targetFormat === 'singbox' ||
            targetFormat === 'sing-box');

    if (shouldUseBuiltin) {
        try {
            const userInfoHeader = buildUserInfoHeaderFromSubscriptions(
                context,
                targetMisubs,
                currentProfile?.expiresAt
            );

            let {
                content: finalContent,
                contentType,
                headers: resultHeaders,
            } = await ProcessorService.renderOutput({
                targetFormat,
                combinedNodeList,
                subName,
                config,
                builtinOptions,
                templateSource,
                managedConfigUrl,
                storageAdapter,
                userInfoHeader,
            });

            // [Subconverter API] 处理 list=true 逻辑：仅输出节点片段
            if (urlList) {
                const extracted = extractProxySectionFromBuiltin(finalContent, targetFormat);
                if (extracted) {
                    finalContent = extracted;
                    contentType = 'text/plain; charset=utf-8';
                }
            }

            const isJson = targetFormat === 'singbox' || targetFormat === 'sing-box';

            const responseHeaders = new Headers({
                'Content-Disposition': buildContentDispositionHeader(subName),
                'Content-Type': contentType || 'text/plain; charset=utf-8',
                'Cache-Control': 'no-store, no-cache',
                'X-MiSub-Mode': `builtin-${targetFormat}`,
            });

            if (userInfoHeader) {
                responseHeaders.set('Subscription-Userinfo', userInfoHeader);
                responseHeaders.set('Profile-Update-Interval', String(config.UpdateInterval || 24));
            }

            Object.entries(resultHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
            Object.entries(cacheHeaders).forEach(([key, value]) => responseHeaders.set(key, value));
            const contentEtag = buildContentEtag(finalContent || '');
            responseHeaders.set('ETag', contentEtag);
            if (!urlList) {
                queueRenderStoreWrite(context, storageAdapter, {
                    content: finalContent || '',
                    contentType: contentType || 'text/plain; charset=utf-8',
                    headers: resultHeaders,
                    etag: contentEtag,
                    nodeCount,
                    userInfoHeader,
                });
            }
            if (isEtagMatch(request, contentEtag)) {
                return new Response(null, { status: 304, headers: responseHeaders });
            }

            if (
                !context.__renderRevalidate &&
                !url.searchParams.has('callback_token') &&
                !shouldSkipLogging
            ) {
                const clientIp =
                    request.headers.get('CF-Connecting-IP') ||
                    request.headers.get('X-Real-IP') ||
                    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
                    'N/A';
                context.waitUntil(
                    sendEnhancedTgNotification(
                        config,
                        '🛰️ <b>订阅被访问</b> (内置转换)',
                        clientIp,
                        `<b>域名:</b> <code>${tgEscape(domain)}</code>\n<b>请求格式:</b> <code>${tgEscape(targetFormat)}</code>\n<b>客户端:</b> <code>${tgEscape(userAgentHeader)}</code>\n<b>订阅组:</b> <code>${tgEscape(subName)}</code>\n${nodeCountText}\n${profileExpireText}`
                    )
                );

                if (config.enableAccessLog) {
                    logAccessSuccess({
                        context,
                        env,
                        request,
                        userAgentHeader,
                        targetFormat: `builtin-${targetFormat}`,
                        token,
                        profileIdentifier,
                        profileId: currentProfile?.id,
                        subName,
                        domain,
                    });
                }
            }

            return new Response(finalContent || '', { headers: responseHeaders });
        } catch (e) {
            console.error(`[Builtin${targetFormat}] Generation failed:`, e);
        }
    }

    const base64Headers = {
        'Content-Disposition': buildContentDispositionHeader(subName),
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store, no-cache',
    };
    const userInfoHeader = buildUserInfoHeaderFromSubscriptions(
        context,
        targetMisubs,
        currentProfile?.expiresAt
    );
    if (userInfoHeader) {
        base64Headers['Subscription-Userinfo'] = userInfoHeader;
        base64Headers['Profile-Update-Interval'] = String(config.UpdateInterval || 24);
    }
    Object.entries(cacheHeaders).forEach(([key, value]) => {
        base64Headers[key] = value;
    });

    return new Response(base64EncodeUtf8(combinedNodeList), { headers: base64Headers });
}
