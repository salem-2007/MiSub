/**
 * 手动节点「智能检测」数据层（增量结构，不改变现有节点数据）。
 *
 * 检测引擎（后端）把结果写进节点的 `intel` 嵌套字段，卡片与详情会自动从
 * 「未检测」占位切换为真实值，无需再改展示层。契约：
 *
 *   node.intel = {
 *       ipType: 'residential' | 'datacenter' | 'mobile', // IP 类型
 *       riskLevel: 'low' | 'medium' | 'high',            // 风险等级
 *       riskScore: 0-100,                                // 风险评分（越高越危险）
 *       riskBasis: ['命中机房 ASN', '出口与标注地区不一致'], // 评分依据（字符串数组）
 *       asn: 13335 | 'AS13335',                          // ASN
 *       carrier: 'Cloudflare, Inc.',                     // 运营商 / 组织名
 *       entryIp: '203.0.113.10',                         // 入口 IP（服务器解析结果）
 *       exitIp: '198.51.100.23',                         // 出口 IP（实测）
 *       country: 'Hong Kong',                            // 实测国家/地区名（可选）
 *       regionCode: 'hk',                                // 实测出口地区代码
 *       regionMatch: true | false,                       // 出口与节点名标注是否一致
 *       connectivity: 'ok' | 'error' | 'timeout',        // 连通性
 *       latencyMs: 42,                                   // 检测延迟
 *       checkedAt: '2026-12-16T00:00:00.000Z',           // 最近检测时间（ISO）
 *       history: [{ checkedAt, connectivity, latencyMs, riskScore, exitIp }], // 历史记录
 *   }
 *
 * 约束：
 * - 只读白名单字段；node.url 只用于解析协议/端口/脱敏主机，凭据绝不返回、
 *   不展示、不进日志（解析失败静默返回空，不打印原始链接）；
 * - 非法 / 未知值一律归一化为 null（展示「未检测」），不猜测、不冒充已检测；
 * - 纯函数、无副作用，旧节点（无 intel）行为与现在完全一致。
 */

import { countryCodeMap } from '@/composables/manual-nodes/filters.js';

export const NODE_IP_TYPES = ['residential', 'datacenter', 'mobile', 'business'];
export const NODE_AVAILABILITY = [
    'available',
    'unavailable',
    'checking',
    'not-checked',
    'check-failed',
    'unsupported',
];
export const NODE_INTEL_STATUSES = [
    'ok',
    'not-configured',
    'disabled',
    'dns-failed',
    'blocked',
    'error',
    'unknown',
    'real-not-configured',
    'checker-service-fault',
];
export const NODE_RISK_LEVELS = ['low', 'medium', 'high'];
export const NODE_CONNECTIVITY = ['ok', 'error', 'timeout'];

function normalizeEnum(value, allowed) {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toLowerCase();
    return allowed.includes(normalized) ? normalized : null;
}

function normalizeAsn(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return `AS${Math.trunc(value)}`;
    }
    if (typeof value === 'string') {
        const match = value.trim().match(/^(?:as)?\s*(\d{1,10})$/i);
        if (match) return `AS${match[1]}`;
    }
    return null;
}

function normalizeText(value, maxLength = 80) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text ? text.slice(0, maxLength) : null;
}

function normalizeRegionCode(value) {
    if (typeof value !== 'string') return null;
    const code = value.trim().toLowerCase();
    return /^[a-z]{2}$/.test(code) ? code : null;
}

function normalizeRegionMatch(value) {
    if (typeof value === 'boolean') return value;
    if (value === 'match') return true;
    if (value === 'mismatch') return false;
    return null;
}

function normalizeCheckedAt(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function normalizeIp(value) {
    if (typeof value !== 'string') return null;
    const ip = value.trim();
    const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) return v4.slice(1).every((part) => Number(part) <= 255) ? ip : null;
    // IPv6：只做宽松形态校验（十六进制段 + 冒号），不做完整展开校验
    if (/^[0-9a-fA-F:]+$/.test(ip) && ip.includes(':') && ip.length <= 45) return ip;
    return null;
}

function normalizeScore(value) {
    const score = typeof value === 'string' ? Number(value) : value;
    if (typeof score !== 'number' || !Number.isFinite(score)) return null;
    return Math.min(100, Math.max(0, Math.round(score)));
}

function normalizeLatency(value) {
    const latency = typeof value === 'string' ? Number(value) : value;
    if (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0) return null;
    return Math.round(latency);
}

function normalizeRiskBasis(value) {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    const basis = list
        .map((item) => normalizeText(item, 120))
        .filter(Boolean)
        .slice(0, 8);
    return basis.length ? basis : null;
}

function normalizeHistory(value) {
    if (!Array.isArray(value)) return [];
    return value
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
            checkedAt: normalizeCheckedAt(item.checkedAt),
            connectivity: normalizeEnum(item.connectivity, NODE_CONNECTIVITY),
            latencyMs: normalizeLatency(item.latencyMs),
            riskScore: normalizeScore(item.riskScore),
            exitIp: normalizeIp(item.exitIp ?? item.exitIP),
        }))
        .filter((item) => item.checkedAt || item.connectivity || item.latencyMs !== null)
        .sort((a, b) => String(b.checkedAt || '').localeCompare(String(a.checkedAt || '')))
        .slice(0, 20);
}

/** 把节点上（可能不存在的）intel 字段归一化为固定结构，缺失为 null / []。 */
export function normalizeNodeIntel(node) {
    const raw = node && typeof node.intel === 'object' && node.intel !== null ? node.intel : {};
    const intel = {
        ipType: normalizeEnum(raw.ipType, NODE_IP_TYPES),
        // 后端审慎表述（如「疑似家宽」），展示优先于 ipType 枚举文案
        ipTypeLabel: normalizeText(raw.ipTypeLabel, 40),
        // 可用性状态机结果与情报配置状态；未配置时展示「未配置」不冒充已检测
        availability: normalizeEnum(raw.availability, NODE_AVAILABILITY),
        intelStatus: normalizeEnum(raw.intelStatus, NODE_INTEL_STATUSES),
        regionNote: normalizeText(raw.regionNote, 160),
        riskLevel: normalizeEnum(raw.riskLevel, NODE_RISK_LEVELS),
        riskScore: normalizeScore(raw.riskScore),
        riskBasis: normalizeRiskBasis(raw.riskBasis),
        asn: normalizeAsn(raw.asn),
        carrier: normalizeText(raw.carrier),
        entryIp: normalizeIp(raw.entryIp ?? raw.entryIP),
        exitIp: normalizeIp(raw.exitIp ?? raw.exitIP),
        country: normalizeText(raw.country),
        regionCode: normalizeRegionCode(raw.regionCode),
        regionMatch: normalizeRegionMatch(raw.regionMatch),
        connectivity: normalizeEnum(raw.connectivity, NODE_CONNECTIVITY),
        latencyMs: normalizeLatency(raw.latencyMs),
        checkedAt: normalizeCheckedAt(raw.checkedAt),
        history: normalizeHistory(raw.history),
    };
    intel.hasIntel = Object.entries(intel).some(
        ([key, value]) => key !== 'history' && value !== null
    );
    return intel;
}

/**
 * 从节点名推断标注地区（与 SourcesView 地区筛选同一套 countryCodeMap 口径）。
 * 这是「名称标注」而非实测出口地区；实测值以 intel.regionCode 为准。
 * @returns {{code: string, flag: string, label: string}|null}
 */
export function detectNodeRegion(node) {
    const name = String(node?.name || '');
    if (!name) return null;
    for (const [code, names] of Object.entries(countryCodeMap)) {
        if (names.some((term) => term && name.includes(term))) {
            return { code, flag: names[0] || '', label: names[1] || code.toUpperCase() };
        }
    }
    return null;
}

/** 地区代码 → 展示信息（intel.regionCode 等实测代码用）。 */
export function regionInfoByCode(code) {
    const normalized = normalizeRegionCode(code);
    if (!normalized) return null;
    const names = countryCodeMap[normalized];
    if (!names) return { code: normalized, flag: '', label: normalized.toUpperCase() };
    return { code: normalized, flag: names[0] || '', label: names[1] || normalized.toUpperCase() };
}

function decodeBase64Text(text) {
    try {
        const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized.padEnd(
            normalized.length + ((4 - (normalized.length % 4)) % 4),
            '='
        );
        return atob(padded);
    } catch {
        return '';
    }
}

/**
 * 安全解析节点链接的协议 / 主机 / 端口：只取 authority 段，userinfo（凭据）
 * 直接丢弃，解析失败静默返回空字段，绝不把原始链接写进日志或返回值。
 * @returns {{protocol: string, host: string, port: string}}
 */
export function parseNodeEndpoint(node) {
    const empty = { protocol: '', host: '', port: '' };
    const url = typeof node?.url === 'string' ? node.url.trim() : '';
    const schemeEnd = url.indexOf('://');
    if (schemeEnd <= 0) return empty;
    const protocol = url.slice(0, schemeEnd).toLowerCase();
    let rest = url.slice(schemeEnd + 3).split('#')[0];

    try {
        if (protocol === 'vmess') {
            const config = JSON.parse(decodeBase64Text(rest) || '{}');
            return {
                protocol,
                host: String(config.add || ''),
                port: config.port ? String(config.port) : '',
            };
        }
        if ((protocol === 'ss' || protocol === 'ssr') && !rest.includes('@')) {
            rest = decodeBase64Text(rest.split('?')[0]) || rest;
        }
        if (protocol === 'ssr') {
            const [host = '', port = ''] = rest.split(':');
            return { protocol, host, port: /^\d+$/.test(port) ? port : '' };
        }
        // authority = 最后一个 @ 之后、? / 之前（@ 之前是凭据，丢弃）
        let authority = rest.slice(rest.lastIndexOf('@') + 1);
        authority = authority.split('?')[0].split('/')[0];
        if (authority.startsWith('[')) {
            const close = authority.indexOf(']');
            if (close === -1) return { protocol, host: '', port: '' };
            const host = authority.slice(1, close);
            const port = authority.slice(close + 1).replace(/^:/, '');
            return { protocol, host, port: /^\d+$/.test(port) ? port : '' };
        }
        const colon = authority.lastIndexOf(':');
        if (colon > 0 && /^\d+$/.test(authority.slice(colon + 1))) {
            return { protocol, host: authority.slice(0, colon), port: authority.slice(colon + 1) };
        }
        return { protocol, host: authority, port: '' };
    } catch {
        return { protocol, host: '', port: '' };
    }
}

/** 主机脱敏：域名保留首段前 2 字符与顶级域，IP 保留前两段，其余打码。 */
export function maskHost(host) {
    const value = String(host || '').trim();
    if (!value) return '';
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
        const [a, b] = value.split('.');
        return `${a}.${b}.***.***`;
    }
    if (value.includes(':')) {
        // IPv6
        return `${value.split(':').slice(0, 2).join(':')}:***`;
    }
    const labels = value.split('.').filter(Boolean);
    if (labels.length < 2) return `${value.slice(0, 2)}***`;
    return `${labels[0].slice(0, 2)}***.${labels[labels.length - 1]}`;
}

/** 原始服务器地址（脱敏）：maskedHost:port，拿不到主机返回 ''。 */
export function maskedServerAddress(node) {
    const { host, port } = parseNodeEndpoint(node);
    if (!host) return '';
    return port ? `${maskHost(host)}:${port}` : maskHost(host);
}
