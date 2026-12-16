/**
 * 节点检测前端纯逻辑：状态/风险/IP 类型标签与后端枚举对齐
 * （functions/modules/inspection/*）。UI 组件只引用这里的映射，
 * 不要在组件里另写一份状态文案，避免前后端口径漂移。
 *
 * 同时承载：检测设置默认值/归一化（与后端 inspection-settings.js 同字段）、
 * 后端检测结果 → node.intel 展示字段的映射、黑名单候选筛选与任务进度。
 * 全部纯函数，可单测；不发起请求、不读存储。
 */

export const AVAILABILITY_LABELS = Object.freeze({
    available: '可用',
    unavailable: '不可用',
    checking: '检测中',
    'not-checked': '未检测',
    'check-failed': '检测失败',
    unsupported: '不支持检测',
});

export const RISK_LABELS = Object.freeze({
    good: '良好',
    fair: '一般',
    risk: '风险',
    unknown: '未知',
});

export const IP_TYPE_LABELS = Object.freeze({
    datacenter: '判定为机房',
    residential: '判定为家宽',
    business: '疑似商宽',
    mobile: '移动网络',
    unknown: '无法确定',
});

export const REFRESH_POLICY_LABELS = Object.freeze({
    'keep-excluded': '继续排除',
    'allow-reacquire': '允许重新获取为候选',
    'cleanup-stale': '标记失效黑名单待清理',
});

export const STREAMING_LABELS = Object.freeze({
    chatgpt: 'ChatGPT',
    claude: 'Claude',
    netflix: 'Netflix',
    disney: 'Disney+',
});

export const STREAMING_STATUS_LABELS = Object.freeze({
    accessible: '可访问',
    inaccessible: '不可访问',
    'not-checked': '未检测',
    error: '检测异常',
});

export function availabilityLabel(status) {
    return AVAILABILITY_LABELS[status] || AVAILABILITY_LABELS['not-checked'];
}

export function riskLabel(level) {
    return RISK_LABELS[level] || RISK_LABELS.unknown;
}

/** IP 类型优先用后端审慎表述 label，缺失时按 type 映射。 */
export function ipTypeLabel(ipType) {
    if (!ipType) return IP_TYPE_LABELS.unknown;
    if (typeof ipType === 'string') return IP_TYPE_LABELS[ipType] || IP_TYPE_LABELS.unknown;
    return ipType.label || IP_TYPE_LABELS[ipType.type] || IP_TYPE_LABELS.unknown;
}

export function regionMatchLabel(match) {
    if (match === 'match') return '地区匹配';
    if (match === 'mismatch') return '地区不匹配';
    return '地区未知';
}

/* ------------------------------------------------------------------ */
/* 检测设置：默认值与归一化（字段/范围与后端 inspection-settings 对齐） */
/* ------------------------------------------------------------------ */

export const REFRESH_POLICIES = Object.freeze([
    'keep-excluded',
    'allow-reacquire',
    'cleanup-stale',
]);

export const IP_INTEL_PROVIDERS = Object.freeze(['ipapi.is', 'ipinfo', 'none']);

export const DEFAULT_NODE_INSPECTION_SETTINGS = Object.freeze({
    enabled: true,
    realExitEnabled: false,
    defaultIntervalMinutes: 360,
    concurrency: 5,
    failureThreshold: 3,
    timeoutMs: 8000,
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
        allowKeylessIpapiIs: false,
        hasIpapiIsApiKey: false,
        hasIpinfoToken: false,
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
        goodMax: 10,
        fairMax: 40,
    }),
    ipType: Object.freeze({ enabled: true }),
    regionMatch: Object.freeze({ enabled: true }),
    blacklist: Object.freeze({
        autoExcludeEnabled: false,
        autoExcludeFailureThreshold: 5,
        defaultRefreshPolicy: 'keep-excluded',
        hideUnavailable: false,
        cleanupPolicy: 'manual-confirm',
    }),
    realChecker: Object.freeze({
        enabled: false,
        baseUrl: '',
        apiKey: '',
        timeoutMs: 30000,
        hasApiKey: false,
    }),
    streaming: Object.freeze({
        enabled: false,
        services: Object.freeze(['chatgpt', 'claude', 'netflix', 'disney']),
    }),
    batch: Object.freeze({ maxNodes: 500, maxRetries: 2 }),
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

/**
 * 把服务端下发（可能缺失/旧版）的 nodeInspection 补齐为完整可绑定结构。
 * 密钥字段保持空串（服务端脱敏下发 + has* 标记）；has* 也兼容
 * 「服务端误下发了明文」时只保留标记、清空明文，绝不回显。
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
        ? [...new Set(streaming.services.filter((s) => s in STREAMING_LABELS))]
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
            url: stringOr(doh.url, d.doh.url) || d.doh.url,
            fallbackUrl: stringOr(doh.fallbackUrl, d.doh.fallbackUrl) || d.doh.fallbackUrl,
        },
        ipIntel: {
            primary: IP_INTEL_PROVIDERS.includes(ipIntel.primary)
                ? ipIntel.primary
                : d.ipIntel.primary,
            fallback: IP_INTEL_PROVIDERS.includes(ipIntel.fallback)
                ? ipIntel.fallback
                : d.ipIntel.fallback,
            // 新填入的密钥保留在表单里待保存；服务端下发的脱敏值为空串。
            ipapiIsApiKey: stringOr(ipIntel.ipapiIsApiKey),
            ipinfoToken: stringOr(ipIntel.ipinfoToken),
            allowKeylessIpapiIs: boolOr(ipIntel.allowKeylessIpapiIs, d.ipIntel.allowKeylessIpapiIs),
            hasIpapiIsApiKey: Boolean(ipIntel.hasIpapiIsApiKey),
            hasIpinfoToken: Boolean(ipIntel.hasIpinfoToken),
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
            baseUrl: stringOr(realChecker.baseUrl),
            apiKey: stringOr(realChecker.apiKey),
            timeoutMs: clampInt(realChecker.timeoutMs, d.realChecker.timeoutMs, 3000, 120000),
            hasApiKey: Boolean(realChecker.hasApiKey),
        },
        streaming: { enabled: boolOr(streaming.enabled, d.streaming.enabled), services },
        batch: {
            maxNodes: clampInt(batch.maxNodes, d.batch.maxNodes, 1, 2000),
            maxRetries: clampInt(batch.maxRetries, d.batch.maxRetries, 0, 5),
        },
        historyRetentionDays: clampInt(source.historyRetentionDays, d.historyRetentionDays, 1, 365),
    };
}

/** 保存前剥掉 has* 只读标记；密钥空串保留（后端语义：空 = 不修改）。 */
export function serializeNodeInspectionSettings(raw) {
    const settings = normalizeNodeInspectionSettings(raw);
    delete settings.ipIntel.hasIpapiIsApiKey;
    delete settings.ipIntel.hasIpinfoToken;
    delete settings.realChecker.hasApiKey;
    return settings;
}

/** 真实检测服务在前端可判定的配置状态（密钥只看 has 标记/新填值）。 */
export function realCheckerStatus(raw) {
    const settings = normalizeNodeInspectionSettings(raw);
    const hasKey = settings.realChecker.hasApiKey || Boolean(settings.realChecker.apiKey.trim());
    if (!settings.realExitEnabled || !settings.realChecker.enabled) return 'disabled';
    if (!settings.realChecker.baseUrl.trim() || !hasKey) return 'not-configured';
    return 'configured';
}

/** IP 情报数据源是否已配置（任一主备可用，或显式允许无 key）。 */
export function ipIntelConfigured(raw) {
    const settings = normalizeNodeInspectionSettings(raw);
    const { primary, fallback, allowKeylessIpapiIs } = settings.ipIntel;
    const usable = (provider) => {
        if (provider === 'ipapi.is') {
            return (
                settings.ipIntel.hasIpapiIsApiKey ||
                Boolean(settings.ipIntel.ipapiIsApiKey.trim()) ||
                allowKeylessIpapiIs
            );
        }
        if (provider === 'ipinfo') {
            return settings.ipIntel.hasIpinfoToken || Boolean(settings.ipIntel.ipinfoToken.trim());
        }
        return false;
    };
    return usable(primary) || usable(fallback);
}

/* ------------------------------------------------------------------ */
/* 后端检测结果 → node.intel 展示字段                                   */
/* ------------------------------------------------------------------ */

const RISK_LEVEL_TO_INTEL = Object.freeze({ good: 'low', fair: 'medium', risk: 'high' });
const INTEL_IP_TYPES = Object.freeze(['residential', 'datacenter', 'mobile', 'business']);

/**
 * 入口 IP 检测结果（check type=entry-ip 的单项）→ intel 补丁。
 * 未配置数据源（not-configured）/禁用/解析失败时只记录状态与入口 IP
 * （若已解析），不编造 ASN/类型/风险；展示层据此显示「未配置/未检测」。
 */
export function intelFromEntryResult(result) {
    if (!result || typeof result !== 'object') return null;
    const status = String(result.status || 'unknown');
    const intel = result.intel && typeof result.intel === 'object' ? result.intel : null;
    const entryIp = (Array.isArray(result.publicIps) && result.publicIps[0]) || intel?.ip || null;
    const patch = {
        intelStatus: status,
        checkedAt: result.checkedAt || new Date().toISOString(),
    };
    if (entryIp) patch.entryIp = entryIp;
    if (status !== 'ok' || !intel) return patch;

    if (intel.asn) patch.asn = intel.asn;
    const carrier = intel.isp || intel.asnOrg;
    if (carrier) patch.carrier = carrier;
    if (intel.country) patch.country = intel.country;
    const regionCode = result.region?.entryCountryCode || intel.countryCode;
    if (regionCode) patch.regionCode = String(regionCode).toLowerCase();

    const ipType = result.ipType?.type;
    if (INTEL_IP_TYPES.includes(ipType)) patch.ipType = ipType;
    if (result.ipType?.label) patch.ipTypeLabel = result.ipType.label;

    const riskLevel = RISK_LEVEL_TO_INTEL[result.risk?.level];
    if (riskLevel) patch.riskLevel = riskLevel;
    if (typeof result.risk?.score === 'number') patch.riskScore = result.risk.score;
    const basis = [
        ...(Array.isArray(result.risk?.evidence) ? result.risk.evidence : []),
        ...(Array.isArray(result.ipType?.evidence) ? result.ipType.evidence : []),
    ].filter(Boolean);
    if (basis.length) patch.riskBasis = [...new Set(basis)].slice(0, 8);

    // 地区匹配：出口判定优先（真实出口），无出口时用入口判定，
    // 并保留后端提示（入口不匹配 ≠ 出口不匹配）。
    const region = result.region || {};
    const match =
        region.exitMatch !== 'unknown' && region.exitMatch ? region.exitMatch : region.entryMatch;
    if (match === 'match') patch.regionMatch = true;
    else if (match === 'mismatch') patch.regionMatch = false;
    if (region.note) patch.regionNote = region.note;
    return patch;
}

/**
 * 可用性检测结果（lightweight / real-proxy 单项 {result, availability}）
 * → intel 补丁。轻量 reachable 只证明入口可达：connectivity=ok 但
 * availability 保持后端状态机结果，不冒充代理可用。
 */
export function intelFromAvailabilityResult(item) {
    if (!item || typeof item !== 'object') return null;
    const result = item.result && typeof item.result === 'object' ? item.result : item;
    const availability =
        item.availability && typeof item.availability === 'object' ? item.availability : null;
    const patch = { checkedAt: result.checkedAt || new Date().toISOString() };
    if (availability?.status) patch.availability = availability.status;
    if (typeof result.latencyMs === 'number') patch.latencyMs = result.latencyMs;
    else if (typeof availability?.lastLatencyMs === 'number')
        patch.latencyMs = availability.lastLatencyMs;

    switch (result.outcome) {
        case 'available':
            patch.connectivity = 'ok';
            break;
        case 'reachable':
            patch.connectivity = 'ok';
            break;
        case 'failed':
            patch.connectivity = result.failureType === 'timeout' ? 'timeout' : 'error';
            break;
        case 'unsupported':
            if (!patch.availability) patch.availability = 'unsupported';
            break;
        case 'not-configured':
            patch.intelStatus = 'real-not-configured';
            break;
        case 'service-fault':
            patch.intelStatus = 'checker-service-fault';
            break;
        default:
            break;
    }
    if (result.exitIp) patch.exitIp = result.exitIp;
    if (result.exitCountryCode) patch.regionCode = String(result.exitCountryCode).toLowerCase();
    const entryIp = Array.isArray(result.entryIps) && result.entryIps[0];
    if (entryIp) patch.entryIp = entryIp;
    return patch;
}

/**
 * 把补丁合并进节点已有 intel，并追加一条历史（上限 20）。
 * 补丁里没有的字段保留旧值；checkedAt 以补丁为准。
 */
export function mergeNodeIntel(existing, patch) {
    const base = existing && typeof existing === 'object' ? { ...existing } : {};
    if (!patch || typeof patch !== 'object') return base;
    const merged = { ...base, ...patch };
    const history = Array.isArray(base.history) ? [...base.history] : [];
    history.unshift({
        checkedAt: patch.checkedAt || new Date().toISOString(),
        connectivity: patch.connectivity || null,
        latencyMs: typeof patch.latencyMs === 'number' ? patch.latencyMs : null,
        riskScore: typeof patch.riskScore === 'number' ? patch.riskScore : null,
        exitIp: patch.exitIp || null,
    });
    merged.history = history.slice(0, 20);
    return merged;
}

/* ------------------------------------------------------------------ */
/* 黑名单候选与任务进度                                                 */
/* ------------------------------------------------------------------ */

/**
 * 从已知节点清单（/node-inspection/nodes 的 annotateInventory 形状）
 * 按模式挑批量排除候选（已排除的不重复挑）：
 * - unavailable：可用性状态为 unavailable
 * - risk：入口风险等级为 risk
 * - risk-fair：风险等级 fair 或 risk
 */
export function selectExcludeCandidates(nodes, mode) {
    const list = Array.isArray(nodes) ? nodes : [];
    return list.filter((node) => {
        if (!node || node.excluded) return false;
        const inspection = node.inspection || {};
        if (mode === 'unavailable') return inspection.availability?.status === 'unavailable';
        const level = inspection.entry?.risk?.level;
        if (mode === 'risk') return level === 'risk';
        if (mode === 'risk-fair') return level === 'risk' || level === 'fair';
        return false;
    });
}

/**
 * 黑名单失效判定：记录指纹不在当前已知节点清单中。
 * 注意清单只含已刷新/预览过的机场节点 + 手动节点，未刷新机场的
 * 节点不在清单里不等于已失效——UI 必须提示并经用户确认才清理。
 */
export function staleBlacklistRecords(records, nodes) {
    const known = new Set((Array.isArray(nodes) ? nodes : []).map((n) => n?.fingerprint));
    return (Array.isArray(records) ? records : []).filter(
        (record) => record && !known.has(record.fingerprint)
    );
}

/** 批量任务进度归一化：{total, completed, percent, running, cancellable}。 */
export function taskProgress(task) {
    if (!task || typeof task !== 'object') {
        return {
            total: 0,
            completed: 0,
            succeeded: 0,
            failed: 0,
            percent: 0,
            running: false,
            cancellable: false,
            status: 'unknown',
        };
    }
    const total = Math.max(0, Number(task.total) || 0);
    const completed = Math.min(total, Math.max(0, Number(task.completed) || 0));
    const status = String(task.status || 'unknown');
    const running = status === 'queued' || status === 'running';
    return {
        total,
        completed,
        succeeded: Math.max(0, Number(task.succeeded) || 0),
        failed: Math.max(0, Number(task.failed) || 0),
        percent:
            total > 0 ? Math.round((completed / total) * 100) : status === 'completed' ? 100 : 0,
        running,
        cancellable: running && task.cancelRequested !== true,
        status,
    };
}

/* ------------------------------------------------------------------ */
/* 批量检测分片（与后端 subrequest-budget.js 同数值，勿单独改）        */
/* ------------------------------------------------------------------ */

/**
 * 单请求分片大小：Workers 免费版 50 子请求/请求，整批一次调用
 * （旧实现大批量走服务端 waitUntil）约 10 节点就耗尽预算卡死。
 * 客户端必须按此分片顺序调用，每片独立请求、独立预算，逐片回填。
 */
export const CHECK_CHUNK_SIZES = Object.freeze({
    latency: 8,
    lightweight: 8,
    'entry-ip': 3,
    'real-proxy': 12,
    streaming: 12,
});

export function checkChunkSize(type) {
    return CHECK_CHUNK_SIZES[type] || CHECK_CHUNK_SIZES['entry-ip'];
}

/** 把节点数组按检测类型切成顺序分片（纯函数）。 */
export function chunkCheckNodes(nodes, type) {
    const list = Array.isArray(nodes) ? nodes : [];
    const size = checkChunkSize(type);
    const chunks = [];
    for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
    return chunks;
}
