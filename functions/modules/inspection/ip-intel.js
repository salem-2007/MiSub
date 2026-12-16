/**
 * 入口 IP 检测引擎：DoH 解析、IP 分类、IP 情报（ipapi.is / IPinfo 主备）、
 * IP 类型判定、风险等级、地区匹配。
 *
 * 审慎原则：
 * - 入口 IP ≠ 出口 IP；本模块只描述入口，出口由真实代理检测单独给出；
 * - 未配置情报 key 时返回 not-configured/未知，绝不模拟数据；
 * - IP 类型用「判定为家宽/判定为机房/疑似商宽/无法确定」等审慎表述，
 *   家宽不能仅凭 ASN 名称判定，必须有情报字段支撑；
 * - SSRF：私网/保留/元数据地址不查询情报、不做连通检测；
 *   DoH 解析结果逐个校验，防 DNS rebinding 把域名指向内网。
 */

import { classifyHostname } from '../security-utils.js';
import { extractNodeRegion } from '../utils/geo-utils.js';
import { normalizeNodeInspectionSettings } from './inspection-settings.js';
import { normalizeIpv6 } from './node-identity.js';

export function isIpv4(value) {
    const parts = String(value || '').split('.');
    return (
        parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
    );
}

export function isIpv6(value) {
    const text = String(value || '')
        .trim()
        .replace(/^\[|\]$/g, '');
    return text.includes(':') && /^[0-9a-f:]+$/i.test(text.replace(/\.\d+(\.\d+){3}$/, ''));
}

export function isIpAddress(value) {
    return isIpv4(value) || isIpv6(value);
}

/** 'public' | 'private' | 'metadata' | 'invalid' */
export function classifyIp(value) {
    const text = String(value || '')
        .trim()
        .replace(/^\[|\]$/g, '');
    if (!isIpAddress(text)) return 'invalid';
    const normalized = isIpv6(text) ? normalizeIpv6(text) : text;
    return classifyHostname(normalized);
}

export function normalizeIp(value) {
    const text = String(value || '')
        .trim()
        .replace(/^\[|\]$/g, '')
        .toLowerCase();
    if (isIpv6(text)) return normalizeIpv6(text);
    if (isIpv4(text))
        return text
            .split('.')
            .map((p) => String(Number(p)))
            .join('.');
    return text;
}

/** 解析 DoH JSON 响应（application/dns-json），只取 A/AAAA 并去重分类。 */
export function parseDohResponse(json) {
    const answers = Array.isArray(json?.Answer) ? json.Answer : [];
    const ipv4 = [];
    const ipv6 = [];
    for (const answer of answers) {
        const data = String(answer?.data || '')
            .trim()
            .replace(/\.$/, '');
        if (answer?.type === 1 && isIpv4(data)) ipv4.push(normalizeIp(data));
        if (answer?.type === 28 && isIpv6(data)) ipv6.push(normalizeIp(data));
    }
    return { ipv4: [...new Set(ipv4)], ipv6: [...new Set(ipv6)] };
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        return await fetchImpl(url, { ...init, signal: controller?.signal });
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * DoH 解析域名（A + AAAA）。服务器本身是 IP 时直接分类返回。
 * 返回 {hostname, ipv4, ipv6, publicIps, blockedIps, source:'literal'|'doh', dohUrl}
 * blockedIps 为解析到私网/元数据的地址（rebinding 防护：上层不得连接/查询）。
 */
export async function resolveEntryIps(server, options = {}) {
    const settings = normalizeNodeInspectionSettings(options.settings);
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs || settings.timeoutMs;
    const hostname = String(server || '')
        .trim()
        .replace(/^\[|\]$/g, '')
        .toLowerCase();

    // 请求内缓存（调用方传入 Map）：同批节点常共用同一服务器域名，
    // 去重后每域名只花一次 DoH 子请求。只在单请求生命周期内有效，
    // 失败结果也缓存，避免解析器故障时整批反复烧子请求。
    const cache = options.cache instanceof Map ? options.cache : null;
    const cacheKey = `${options.mode || 'full'}:${hostname}`;
    if (cache?.has(cacheKey)) return cache.get(cacheKey);
    const resolution = await resolveEntryIpsUncached(hostname, {
        settings,
        fetchImpl,
        timeoutMs,
        mode: options.mode,
    });
    if (cache) cache.set(cacheKey, resolution);
    return resolution;
}

async function dohQuery(fetchImpl, dohUrl, hostname, type, timeoutMs) {
    const url = `${dohUrl}?name=${encodeURIComponent(hostname)}&type=${type}`;
    const response = await fetchWithTimeout(
        fetchImpl,
        url,
        { headers: { Accept: 'application/dns-json' } },
        timeoutMs
    );
    if (!response?.ok) throw new Error(`DoH HTTP ${response?.status || 'error'}`);
    return parseDohResponse(await response.json());
}

function dohResult(hostname, dohUrl, ipv4, ipv6) {
    const all = [...ipv4, ...ipv6];
    return {
        hostname,
        ipv4,
        ipv6,
        publicIps: all.filter((ip) => classifyIp(ip) === 'public'),
        blockedIps: all.filter((ip) => classifyIp(ip) !== 'public'),
        source: 'doh',
        dohUrl,
    };
}

async function resolveEntryIpsUncached(hostname, { settings, fetchImpl, timeoutMs, mode }) {
    if (isIpAddress(hostname)) {
        const ip = normalizeIp(hostname);
        const classification = classifyIp(ip);
        return {
            hostname,
            ipv4: isIpv4(ip) ? [ip] : [],
            ipv6: isIpv6(ip) ? [ip] : [],
            publicIps: classification === 'public' ? [ip] : [],
            blockedIps: classification === 'public' ? [] : [ip],
            source: 'literal',
            dohUrl: null,
        };
    }

    if (!hostname || classifyHostname(hostname) !== 'public') {
        return {
            hostname,
            ipv4: [],
            ipv6: [],
            publicIps: [],
            blockedIps: [],
            source: 'blocked-hostname',
            dohUrl: null,
            error: 'hostname-not-public',
        };
    }

    const dohUrls = [settings.doh.url, settings.doh.fallbackUrl].filter(Boolean);
    let lastError = null;

    if (mode === 'latency') {
        // 延迟/轻量检测只需一个公网入口做连通与 SSRF 校验：A 优先，
        // 典型只花 1 个 DoH 子请求（旧实现 A+AAAA 并行恒花 2 个）。
        // 主解析器网络错误才换备用；A 无公网结果再补查 AAAA（纯 v6 节点）。
        // 上限 2 次 DoH，保证分片子请求预算可算（见 subrequest-budget.js）。
        let attempts = 0;
        for (const dohUrl of dohUrls) {
            if (attempts >= 2) break;
            try {
                attempts += 1;
                const a = await dohQuery(fetchImpl, dohUrl, hostname, 1, timeoutMs);
                const ipv4 = [...new Set(a.ipv4)];
                if (ipv4.some((ip) => classifyIp(ip) === 'public')) {
                    return dohResult(hostname, dohUrl, ipv4, []);
                }
                if (attempts < 2) {
                    attempts += 1;
                    const aaaa = await dohQuery(fetchImpl, dohUrl, hostname, 28, timeoutMs);
                    return dohResult(hostname, dohUrl, ipv4, [...new Set(aaaa.ipv6)]);
                }
                return dohResult(hostname, dohUrl, ipv4, []);
            } catch (error) {
                lastError = error;
            }
        }
    } else {
        for (const dohUrl of dohUrls) {
            try {
                const results = await Promise.all(
                    [1, 28].map((type) => dohQuery(fetchImpl, dohUrl, hostname, type, timeoutMs))
                );
                const ipv4 = [...new Set(results.flatMap((r) => r.ipv4))];
                const ipv6 = [...new Set(results.flatMap((r) => r.ipv6))];
                return dohResult(hostname, dohUrl, ipv4, ipv6);
            } catch (error) {
                lastError = error;
            }
        }
    }
    return {
        hostname,
        ipv4: [],
        ipv6: [],
        publicIps: [],
        blockedIps: [],
        source: 'doh',
        dohUrl: dohUrls[0] || null,
        error: lastError ? 'doh-failed' : 'doh-not-configured',
    };
}

/** ipapi.is 响应归一化。字段缺失保持 null，不猜测。 */
export function normalizeIpapiIs(json, ip) {
    if (!json || typeof json !== 'object') return null;
    const location = json.location || {};
    const asn = json.asn || {};
    const company = json.company || {};
    const boolOrNull = (v) => (typeof v === 'boolean' ? v : null);
    return {
        ip: normalizeIp(json.ip || ip),
        provider: 'ipapi.is',
        asn: asn.asn ? `AS${String(asn.asn).replace(/^AS/i, '')}` : null,
        asnOrg: asn.org || asn.descr || null,
        asnType: asn.type || null,
        isp: company.name || asn.org || null,
        companyType: company.type || null,
        countryCode: location.country_code || null,
        country: location.country || null,
        city: location.city || null,
        isDatacenter: boolOrNull(json.is_datacenter),
        isVpn: boolOrNull(json.is_vpn),
        isProxy: boolOrNull(json.is_proxy),
        isTor: boolOrNull(json.is_tor),
        isAbuser: boolOrNull(json.is_abuser),
        isBogon: boolOrNull(json.is_bogon),
        isMobile: boolOrNull(json.is_mobile),
        isSatellite: boolOrNull(json.is_satellite),
        abuseScore: typeof json.abuse?.score === 'number' ? json.abuse.score : null,
        blocklist: null,
    };
}

/** IPinfo 响应归一化（org 形如 "AS12345 Example ISP"；privacy 需付费字段）。 */
export function normalizeIpinfo(json, ip) {
    if (!json || typeof json !== 'object' || json.bogon) {
        if (json?.bogon) {
            return {
                ip: normalizeIp(json.ip || ip),
                provider: 'ipinfo',
                asn: null,
                asnOrg: null,
                asnType: null,
                isp: null,
                companyType: null,
                countryCode: null,
                country: null,
                city: null,
                isDatacenter: null,
                isVpn: null,
                isProxy: null,
                isTor: null,
                isAbuser: null,
                isBogon: true,
                isMobile: null,
                isSatellite: null,
                abuseScore: null,
                blocklist: null,
            };
        }
        return null;
    }
    const orgMatch = String(json.org || '').match(/^(AS\d+)\s+(.*)$/i);
    const privacy = json.privacy || {};
    const boolOrNull = (v) => (typeof v === 'boolean' ? v : null);
    return {
        ip: normalizeIp(json.ip || ip),
        provider: 'ipinfo',
        asn: orgMatch ? orgMatch[1].toUpperCase() : null,
        asnOrg: orgMatch ? orgMatch[2] : json.org || null,
        asnType: json.asn?.type || null,
        isp: json.company?.name || (orgMatch ? orgMatch[2] : null),
        companyType: json.company?.type || null,
        countryCode: json.country || null,
        country: json.country || null,
        city: json.city || null,
        isDatacenter: boolOrNull(privacy.hosting),
        isVpn: boolOrNull(privacy.vpn),
        isProxy: boolOrNull(privacy.proxy),
        isTor: boolOrNull(privacy.tor),
        isAbuser: null,
        isBogon: false,
        isMobile: null,
        isSatellite: null,
        abuseScore: null,
        blocklist: null,
    };
}

/** 任一情报数据源已配置（未配置时上层应跳过缓存 KV 读写，省子请求）。 */
export function ipIntelConfigured(rawSettings) {
    const settings = normalizeNodeInspectionSettings(rawSettings);
    return [settings.ipIntel.primary, settings.ipIntel.fallback].some(
        (provider) => provider && provider !== 'none' && providerConfigured(provider, settings)
    );
}

function providerConfigured(provider, settings) {
    if (provider === 'ipapi.is') {
        return Boolean(
            String(settings.ipIntel.ipapiIsApiKey || '').trim() ||
            settings.ipIntel.allowKeylessIpapiIs
        );
    }
    if (provider === 'ipinfo') return Boolean(String(settings.ipIntel.ipinfoToken || '').trim());
    return false;
}

async function fetchFromProvider(provider, ip, settings, fetchImpl, timeoutMs) {
    if (provider === 'ipapi.is') {
        const key = String(settings.ipIntel.ipapiIsApiKey || '').trim();
        const url = `https://api.ipapi.is/?q=${encodeURIComponent(ip)}${key ? `&key=${encodeURIComponent(key)}` : ''}`;
        const response = await fetchWithTimeout(fetchImpl, url, {}, timeoutMs);
        if (!response?.ok) throw new Error(`ipapi.is HTTP ${response?.status || 'error'}`);
        return normalizeIpapiIs(await response.json(), ip);
    }
    if (provider === 'ipinfo') {
        const token = String(settings.ipIntel.ipinfoToken || '').trim();
        const url = `https://ipinfo.io/${encodeURIComponent(ip)}/json?token=${encodeURIComponent(token)}`;
        const response = await fetchWithTimeout(fetchImpl, url, {}, timeoutMs);
        if (!response?.ok) throw new Error(`ipinfo HTTP ${response?.status || 'error'}`);
        return normalizeIpinfo(await response.json(), ip);
    }
    return null;
}

/**
 * 查询单个公网 IP 情报（主备数据源）。
 * 未配置 key → {status:'not-configured'}；私网 IP → {status:'blocked'}；
 * 全部数据源失败 → {status:'error'}。不模拟数据。
 */
export async function fetchIpIntel(ip, options = {}) {
    const settings = normalizeNodeInspectionSettings(options.settings);
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs || settings.timeoutMs;
    const normalizedIp = normalizeIp(ip);
    if (classifyIp(normalizedIp) !== 'public') {
        return { status: 'blocked', ip: normalizedIp, intel: null, provider: null };
    }
    const providers = [settings.ipIntel.primary, settings.ipIntel.fallback].filter(
        (provider, index, list) =>
            provider && provider !== 'none' && list.indexOf(provider) === index
    );
    const configured = providers.filter((provider) => providerConfigured(provider, settings));
    if (configured.length === 0) {
        return { status: 'not-configured', ip: normalizedIp, intel: null, provider: null };
    }
    let lastError = null;
    for (const provider of configured) {
        try {
            const intel = await fetchFromProvider(
                provider,
                normalizedIp,
                settings,
                fetchImpl,
                timeoutMs
            );
            if (intel) return { status: 'ok', ip: normalizedIp, intel, provider };
        } catch (error) {
            lastError = error;
        }
    }
    return {
        status: 'error',
        ip: normalizedIp,
        intel: null,
        provider: null,
        error: lastError ? 'provider-failed' : 'no-data',
    };
}

const MOBILE_KEYWORDS = [
    'mobile',
    'wireless',
    'cellular',
    'telekom',
    'vodafone',
    'orange',
    't-mobile',
    'verizon wireless',
    'at&t mobility',
    'china mobile',
    '中国移动',
    '中国联通',
    '中国电信',
];

/**
 * IP 类型判定（审慎表述 + 证据）。
 * 返回 {type, label, confidence:'high'|'medium'|'low', evidence:[string]}
 */
export function assessIpType(intel) {
    if (!intel) {
        return {
            type: 'unknown',
            label: '无法确定',
            confidence: 'low',
            evidence: ['无 IP 情报数据'],
        };
    }
    const evidence = [];
    const asnType = String(intel.asnType || '').toLowerCase();
    const companyType = String(intel.companyType || '').toLowerCase();
    const orgText = `${intel.asnOrg || ''} ${intel.isp || ''}`.toLowerCase();

    if (intel.isDatacenter === true || asnType === 'hosting' || companyType === 'hosting') {
        if (intel.isDatacenter === true) evidence.push(`${intel.provider} 标记 is_datacenter`);
        if (asnType === 'hosting') evidence.push('ASN 类型为 hosting');
        if (companyType === 'hosting') evidence.push('公司类型为 hosting');
        return { type: 'datacenter', label: '判定为机房', confidence: 'high', evidence };
    }
    if (intel.isMobile === true) {
        evidence.push(`${intel.provider} 标记 is_mobile`);
        return { type: 'mobile', label: '判定为移动网络', confidence: 'high', evidence };
    }
    const mobileKeyword = MOBILE_KEYWORDS.find((keyword) => orgText.includes(keyword));
    if (mobileKeyword && (asnType === 'isp' || companyType === 'isp')) {
        evidence.push(`运营商名称含移动网络特征（${mobileKeyword}）且 ASN 类型为 isp`);
        return { type: 'mobile', label: '疑似移动网络', confidence: 'medium', evidence };
    }
    if (asnType === 'business' || companyType === 'business') {
        evidence.push(`ASN/公司类型为 business`);
        return { type: 'business', label: '疑似商宽', confidence: 'medium', evidence };
    }
    if (asnType === 'isp' && companyType === 'isp') {
        if (intel.isVpn || intel.isProxy || intel.isTor) {
            evidence.push('ASN 与公司类型均为 isp，但存在 VPN/Proxy/Tor 标记');
            return { type: 'residential', label: '疑似家宽', confidence: 'low', evidence };
        }
        evidence.push('ASN 类型与公司类型均为 isp，且无数据中心/VPN/Proxy 标记');
        return { type: 'residential', label: '判定为家宽', confidence: 'medium', evidence };
    }
    if (asnType === 'isp' || companyType === 'isp') {
        evidence.push('仅单一 isp 类型信号，证据不足以判定家宽');
        return { type: 'residential', label: '疑似家宽', confidence: 'low', evidence };
    }
    evidence.push('情报字段不足以判定 IP 类型');
    return { type: 'unknown', label: '无法确定', confidence: 'low', evidence };
}

/**
 * 风险等级：多信号加权（权重可配置），保存评分依据与来源。
 * 无任何风险信号字段时返回 unknown（score=null），不把未知当良好。
 */
export function assessRisk(intel, settings) {
    const normalized = normalizeNodeInspectionSettings(settings);
    if (!intel) {
        return {
            level: 'unknown',
            label: '未知',
            score: null,
            evidence: ['无 IP 情报数据'],
            sources: [],
        };
    }
    const weights = normalized.risk.weights;
    const signals = [
        ['isVpn', 'vpn', 'VPN 标记'],
        ['isProxy', 'proxy', 'Proxy 标记'],
        ['isTor', 'tor', 'Tor 标记'],
        ['isAbuser', 'abuse', 'Abuse 记录'],
        ['isDatacenter', 'datacenter', '数据中心属性'],
        ['blocklist', 'blocklist', '黑名单数据'],
    ];
    const knownSignals = signals.filter(([field]) => typeof intel[field] === 'boolean');
    if (knownSignals.length === 0 && typeof intel.abuseScore !== 'number') {
        return {
            level: 'unknown',
            label: '未知',
            score: null,
            evidence: [`${intel.provider} 未返回风险字段`],
            sources: [intel.provider],
        };
    }
    let score = 0;
    const evidence = [];
    for (const [field, weightKey, label] of signals) {
        if (intel[field] === true) {
            score += weights[weightKey];
            evidence.push(`${label} +${weights[weightKey]}（${intel.provider}）`);
        }
    }
    if (typeof intel.abuseScore === 'number' && intel.abuseScore > 0) {
        const extra = Math.min(weights.abuse, Math.round(intel.abuseScore * weights.abuse));
        if (extra > 0 && intel.isAbuser !== true) {
            score += extra;
            evidence.push(`Abuse 评分 ${intel.abuseScore} +${extra}（${intel.provider}）`);
        }
    }
    score = Math.min(100, score);
    if (evidence.length === 0) evidence.push(`无风险标记（${intel.provider}）`);
    const level =
        score <= normalized.risk.goodMax
            ? 'good'
            : score <= normalized.risk.fairMax
              ? 'fair'
              : 'risk';
    const label = level === 'good' ? '良好' : level === 'fair' ? '一般' : '风险';
    return { level, label, score, evidence, sources: [intel.provider] };
}

/** ISO 国家代码 → 与节点名称地区识别一致的中文地区名（常用子集）。 */
export const COUNTRY_CODE_TO_REGION = Object.freeze({
    HK: '香港',
    TW: '台湾',
    SG: '新加坡',
    JP: '日本',
    US: '美国',
    KR: '韩国',
    KP: '朝鲜',
    GB: '英国',
    DE: '德国',
    FR: '法国',
    CA: '加拿大',
    AU: '澳大利亚',
    NL: '荷兰',
    RU: '俄罗斯',
    IN: '印度',
    CN: '中国',
    MO: '澳门',
    MY: '马来西亚',
    TH: '泰国',
    VN: '越南',
    PH: '菲律宾',
    ID: '印度尼西亚',
    TR: '土耳其',
    AE: '阿联酋',
    CH: '瑞士',
    SE: '瑞典',
    ES: '西班牙',
    IT: '意大利',
    BR: '巴西',
    MX: '墨西哥',
    AR: '阿根廷',
    ZA: '南非',
    NZ: '新西兰',
    PL: '波兰',
    UA: '乌克兰',
    FI: '芬兰',
    NO: '挪威',
    DK: '丹麦',
    IE: '爱尔兰',
    AT: '奥地利',
    BE: '比利时',
    PT: '葡萄牙',
    GR: '希腊',
    CZ: '捷克',
    HU: '匈牙利',
    RO: '罗马尼亚',
    BG: '保加利亚',
    HR: '克罗地亚',
    SK: '斯洛伐克',
    SI: '斯洛文尼亚',
    LT: '立陶宛',
    LV: '拉脱维亚',
    EE: '爱沙尼亚',
    IS: '冰岛',
    LU: '卢森堡',
    MT: '马耳他',
    CY: '塞浦路斯',
});

function compareRegion(nameRegion, countryCode) {
    if (!nameRegion || nameRegion === '其他' || !countryCode) return 'unknown';
    const ipRegion = COUNTRY_CODE_TO_REGION[String(countryCode).toUpperCase()];
    if (!ipRegion) return 'unknown';
    return ipRegion === nameRegion ? 'match' : 'mismatch';
}

/**
 * 地区匹配：区分节点名称地区 / 入口 IP 地区 / 出口 IP 地区。
 * 入口不匹配不等于出口不匹配（中转/CDN 节点入口与出口本就不同）。
 */
export function matchRegion({
    nodeName = '',
    entryCountryCode = null,
    exitCountryCode = null,
} = {}) {
    const nameRegion = extractNodeRegion(nodeName || '');
    const entry = compareRegion(nameRegion, entryCountryCode);
    const exit = compareRegion(nameRegion, exitCountryCode);
    return {
        nameRegion: nameRegion === '其他' ? null : nameRegion,
        entryCountryCode: entryCountryCode ? String(entryCountryCode).toUpperCase() : null,
        exitCountryCode: exitCountryCode ? String(exitCountryCode).toUpperCase() : null,
        entryRegion: entryCountryCode
            ? COUNTRY_CODE_TO_REGION[String(entryCountryCode).toUpperCase()] || null
            : null,
        exitRegion: exitCountryCode
            ? COUNTRY_CODE_TO_REGION[String(exitCountryCode).toUpperCase()] || null
            : null,
        entryMatch: entry,
        exitMatch: exit,
        note:
            entry === 'mismatch' && exit === 'unknown'
                ? '入口 IP 地区与名称不一致；出口地区未检测，不能据此判定出口不匹配'
                : null,
    };
}
