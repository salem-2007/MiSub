/**
 * 节点检测设置数据模型（纯逻辑）。
 * 增量挂在 settings.nodeInspection 下；旧 settings 无此字段时补默认值，
 * 不改任何旧字段语义。密钥字段（IP 情报 key、真实检测服务 key）只存
 * 服务端：回前端脱敏置空 + has* 标记，保存时空值表示不修改，
 * 备份导出时清空（见 webdav-backup-handler）。
 */

export const REFRESH_POLICIES = Object.freeze([
    'keep-excluded', // A：继续排除（默认）
    'allow-reacquire', // B：允许重新获取为恢复候选（仍不输出，待用户恢复）
    'cleanup-stale', // C：标记机场已不存在的黑名单为可清理（清理仍需确认）
]);

export const IP_INTEL_PROVIDERS = Object.freeze(['ipapi.is', 'ipinfo', 'none']);
export const STREAMING_SERVICES = Object.freeze(['chatgpt', 'claude', 'netflix', 'disney']);

export const DEFAULT_NODE_INSPECTION_SETTINGS = Object.freeze({
    // 入口 IP 检测总开关（无情报 key 时结果为「未检测/未知」，不模拟数据）
    enabled: true,
    // 真实出口检测（外部检测服务）总开关，默认关
    realExitEnabled: false,
    defaultIntervalMinutes: 360,
    concurrency: 5,
    // 连续失败达到阈值才标记不可用
    failureThreshold: 3,
    timeoutMs: 8000,
    // 按检测类型分开的缓存有效期（秒）；ipIntel 默认 24 小时
    cacheTtlSeconds: Object.freeze({
        dns: 3600,
        ipIntel: 86400,
        exitIp: 3600,
        latency: 300,
        availability: 300,
        streaming: 3600,
    }),
    doh: Object.freeze({
        url: 'https://cloudflare-dns.com/dns-query',
        fallbackUrl: 'https://dns.google/resolve',
    }),
    ipIntel: Object.freeze({
        primary: 'ipapi.is',
        fallback: 'ipinfo',
        ipapiIsApiKey: '',
        ipinfoToken: '',
        // 默认未配 key 不调用情报源（显示未检测）；显式开启才允许 ipapi.is 无 key 调用
        allowKeylessIpapiIs: false,
    }),
    risk: Object.freeze({
        weights: Object.freeze({
            vpn: 25,
            proxy: 25,
            tor: 40,
            abuse: 30,
            datacenter: 10,
            blocklist: 40,
        }),
        // score <= goodMax 良好；<= fairMax 一般；更高为风险；无数据为未知
        goodMax: 10,
        fairMax: 40,
    }),
    ipType: Object.freeze({ enabled: true }),
    regionMatch: Object.freeze({ enabled: true }),
    blacklist: Object.freeze({
        // 自动排除独立开关，默认关闭；仅真实代理检测失败触发，
        // 阈值默认 5 且下限 3，避免轻量检测误报批量误排除
        autoExcludeEnabled: false,
        autoExcludeFailureThreshold: 5,
        defaultRefreshPolicy: 'keep-excluded',
        // 是否在订阅输出中隐藏「不可用」节点（未知/未检测不隐藏）
        hideUnavailable: false,
        // 黑名单清理策略：manual-confirm=需确认（默认）；never=不提示清理
        cleanupPolicy: 'manual-confirm',
    }),
    realChecker: Object.freeze({
        enabled: false,
        baseUrl: '',
        apiKey: '',
        timeoutMs: 30000,
    }),
    streaming: Object.freeze({
        enabled: false,
        services: Object.freeze(['chatgpt', 'claude', 'netflix', 'disney']),
    }),
    batch: Object.freeze({
        maxNodes: 500,
        maxRetries: 2,
    }),
    historyRetentionDays: 90,
});

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, fallback, min, max) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
}

function boolOr(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}

function stringOr(value, fallback = '') {
    return typeof value === 'string' ? value : fallback;
}

/** 仅接受 https 且主机名像公网域名的 DoH/检测服务地址；非法回落默认值/空。 */
function normalizeHttpsUrl(value, fallback) {
    const text = stringOr(value, '').trim();
    if (!text) return fallback;
    try {
        const url = new URL(text);
        if (url.protocol !== 'https:') return fallback;
        if (!url.hostname || url.username || url.password) return fallback;
        return url.toString().replace(/\/$/, '');
    } catch {
        return fallback;
    }
}

/**
 * 深合并 + 校验 nodeInspection 设置。未知字段丢弃（防脏数据膨胀），
 * 数值钳制到安全范围，枚举非法回落默认。幂等。
 */
export function normalizeNodeInspectionSettings(raw) {
    const source = isPlainObject(raw) ? raw : {};
    const d = DEFAULT_NODE_INSPECTION_SETTINGS;
    const cache = isPlainObject(source.cacheTtlSeconds) ? source.cacheTtlSeconds : {};
    const doh = isPlainObject(source.doh) ? source.doh : {};
    const ipIntel = isPlainObject(source.ipIntel) ? source.ipIntel : {};
    const risk = isPlainObject(source.risk) ? source.risk : {};
    const weights = isPlainObject(risk.weights) ? risk.weights : {};
    const blacklist = isPlainObject(source.blacklist) ? source.blacklist : {};
    const realChecker = isPlainObject(source.realChecker) ? source.realChecker : {};
    const streaming = isPlainObject(source.streaming) ? source.streaming : {};
    const batch = isPlainObject(source.batch) ? source.batch : {};

    const goodMax = clampInt(risk.goodMax, d.risk.goodMax, 0, 100);
    const fairMax = Math.max(goodMax, clampInt(risk.fairMax, d.risk.fairMax, 0, 100));
    const services = Array.isArray(streaming.services)
        ? [...new Set(streaming.services.filter((s) => STREAMING_SERVICES.includes(s)))]
        : [...d.streaming.services];

    return {
        enabled: boolOr(source.enabled, d.enabled),
        realExitEnabled: boolOr(source.realExitEnabled, d.realExitEnabled),
        defaultIntervalMinutes: clampInt(
            source.defaultIntervalMinutes,
            d.defaultIntervalMinutes,
            5,
            10080
        ),
        concurrency: clampInt(source.concurrency, d.concurrency, 1, 20),
        failureThreshold: clampInt(source.failureThreshold, d.failureThreshold, 1, 10),
        timeoutMs: clampInt(source.timeoutMs, d.timeoutMs, 1000, 30000),
        cacheTtlSeconds: {
            dns: clampInt(cache.dns, d.cacheTtlSeconds.dns, 0, 604800),
            ipIntel: clampInt(cache.ipIntel, d.cacheTtlSeconds.ipIntel, 0, 604800),
            exitIp: clampInt(cache.exitIp, d.cacheTtlSeconds.exitIp, 0, 604800),
            latency: clampInt(cache.latency, d.cacheTtlSeconds.latency, 0, 86400),
            availability: clampInt(cache.availability, d.cacheTtlSeconds.availability, 0, 86400),
            streaming: clampInt(cache.streaming, d.cacheTtlSeconds.streaming, 0, 604800),
        },
        doh: {
            url: normalizeHttpsUrl(doh.url, d.doh.url),
            fallbackUrl: normalizeHttpsUrl(doh.fallbackUrl, d.doh.fallbackUrl),
        },
        ipIntel: {
            primary: IP_INTEL_PROVIDERS.includes(ipIntel.primary)
                ? ipIntel.primary
                : d.ipIntel.primary,
            fallback: IP_INTEL_PROVIDERS.includes(ipIntel.fallback)
                ? ipIntel.fallback
                : d.ipIntel.fallback,
            ipapiIsApiKey: stringOr(ipIntel.ipapiIsApiKey),
            ipinfoToken: stringOr(ipIntel.ipinfoToken),
            allowKeylessIpapiIs: boolOr(ipIntel.allowKeylessIpapiIs, d.ipIntel.allowKeylessIpapiIs),
        },
        risk: {
            weights: {
                vpn: clampInt(weights.vpn, d.risk.weights.vpn, 0, 100),
                proxy: clampInt(weights.proxy, d.risk.weights.proxy, 0, 100),
                tor: clampInt(weights.tor, d.risk.weights.tor, 0, 100),
                abuse: clampInt(weights.abuse, d.risk.weights.abuse, 0, 100),
                datacenter: clampInt(weights.datacenter, d.risk.weights.datacenter, 0, 100),
                blocklist: clampInt(weights.blocklist, d.risk.weights.blocklist, 0, 100),
            },
            goodMax,
            fairMax,
        },
        ipType: { enabled: boolOr(source.ipType?.enabled, d.ipType.enabled) },
        regionMatch: { enabled: boolOr(source.regionMatch?.enabled, d.regionMatch.enabled) },
        blacklist: {
            autoExcludeEnabled: boolOr(
                blacklist.autoExcludeEnabled,
                d.blacklist.autoExcludeEnabled
            ),
            autoExcludeFailureThreshold: clampInt(
                blacklist.autoExcludeFailureThreshold,
                d.blacklist.autoExcludeFailureThreshold,
                3,
                10
            ),
            defaultRefreshPolicy: REFRESH_POLICIES.includes(blacklist.defaultRefreshPolicy)
                ? blacklist.defaultRefreshPolicy
                : d.blacklist.defaultRefreshPolicy,
            hideUnavailable: boolOr(blacklist.hideUnavailable, d.blacklist.hideUnavailable),
            cleanupPolicy: ['manual-confirm', 'never'].includes(blacklist.cleanupPolicy)
                ? blacklist.cleanupPolicy
                : d.blacklist.cleanupPolicy,
        },
        realChecker: {
            enabled: boolOr(realChecker.enabled, d.realChecker.enabled),
            baseUrl: normalizeHttpsUrl(realChecker.baseUrl, ''),
            apiKey: stringOr(realChecker.apiKey),
            timeoutMs: clampInt(realChecker.timeoutMs, d.realChecker.timeoutMs, 3000, 120000),
        },
        streaming: {
            enabled: boolOr(streaming.enabled, d.streaming.enabled),
            services,
        },
        batch: {
            maxNodes: clampInt(batch.maxNodes, d.batch.maxNodes, 1, 2000),
            maxRetries: clampInt(batch.maxRetries, d.batch.maxRetries, 0, 5),
        },
        historyRetentionDays: clampInt(source.historyRetentionDays, d.historyRetentionDays, 1, 365),
    };
}

const SECRET_PATHS = [
    ['ipIntel', 'ipapiIsApiKey', 'hasIpapiIsApiKey'],
    ['ipIntel', 'ipinfoToken', 'hasIpinfoToken'],
    ['realChecker', 'apiKey', 'hasApiKey'],
];

/** 回前端/进备份前的脱敏：密钥置空，附 has* 标记（备份时连标记也无妨）。 */
export function redactNodeInspectionSettings(raw) {
    const settings = normalizeNodeInspectionSettings(raw);
    for (const [section, field, flag] of SECRET_PATHS) {
        settings[section][flag] = Boolean(String(settings[section][field] || '').trim());
        settings[section][field] = '';
    }
    return settings;
}

/**
 * 保存设置时合并密钥：incoming 为空/缺失表示不修改（沿用 aiOps/webdav 模式）；
 * has* 标记不落库。返回可直接存入 settings.nodeInspection 的对象。
 */
export function mergeNodeInspectionSettings(incoming, existing) {
    const next = normalizeNodeInspectionSettings(incoming);
    const prev = normalizeNodeInspectionSettings(existing);
    for (const [section, field] of SECRET_PATHS) {
        if (!String(next[section][field] || '').trim()) {
            next[section][field] = prev[section][field] || '';
        }
    }
    return next;
}

/** 真实检测服务是否已配置（启用 + 地址 + 密钥齐全）。 */
export function isRealCheckerConfigured(settings) {
    const normalized = normalizeNodeInspectionSettings(settings);
    return Boolean(
        normalized.realExitEnabled &&
        normalized.realChecker.enabled &&
        normalized.realChecker.baseUrl &&
        String(normalized.realChecker.apiKey || '').trim()
    );
}
