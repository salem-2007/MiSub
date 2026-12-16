/**
 * 节点可用性两级检测：
 * A. Workers 轻量检测——DNS 解析 + TCP 连通（适用时 TLS 连接），
 *    只证明入口端口可达，绝不冒充代理可用（proxyVerified 恒为 false）。
 *    UDP 类协议（Hysteria/TUIC/WireGuard 等）标记不支持轻量检测。
 * B. 真实代理检测——调用可配置的外部检测服务（Containers/Docker 部署
 *    sing-box/mihomo，见 docs/NODE-INSPECTION.md）。未配置时显示未配置，
 *    不影响核心订阅功能；检测服务自身故障不算节点不可用。
 *
 * 状态机：available / unavailable / checking / not-checked /
 * check-failed / unsupported。连续失败达到阈值（默认 3）才 unavailable，
 * 单次波动只记 check-failed；检测服务故障不累计连续失败。
 *
 * 轻量（入口）失败与真实代理失败分开计数：轻量失败（DNS 解析失败、
 * 私网拦截、TCP/TLS 连不上）只累计 lightweightConsecutiveFailures 并记
 * check-failed，绝不标 unavailable、绝不触发自动排除——入口检测在
 * Workers 环境下误报率高（DNS/出口限制），曾把大批可用节点误排除。
 * 只有真实代理检测失败才累计 consecutiveFailures 并可能 unavailable。
 */

import { extractNodeEndpoint, normalizeNodeIdentity } from './node-identity.js';
import { classifyIp, resolveEntryIps } from './ip-intel.js';
import {
    isRealCheckerConfigured,
    normalizeNodeInspectionSettings,
    STREAMING_SERVICES,
} from './inspection-settings.js';

export const FAILURE_TYPES = Object.freeze([
    'dns-failure',
    'network-failure',
    'port-closed',
    'tls-failure',
    'proxy-handshake-failure',
    'auth-failure',
    'exit-request-failure',
    'target-unreachable',
    'checker-service-fault',
    'timeout',
    'unsupported-protocol',
    'blocked-private-address',
    'unknown',
]);

/** 可做 TCP 轻量检测的协议；UDP/QUIC 类不在此列。 */
export const LIGHTWEIGHT_TCP_PROTOCOLS = Object.freeze([
    'vless',
    'vmess',
    'trojan',
    'ss',
    'ssr',
    'socks',
    'http',
    'https',
    'anytls',
    'snell',
    'naive',
]);

export function lightweightSupport(protocol) {
    return LIGHTWEIGHT_TCP_PROTOCOLS.includes(String(protocol || '').toLowerCase());
}

/**
 * Workers TCP 连接（cloudflare:sockets）。Node/测试环境无此模块时
 * 返回 null，由调用方注入 connectImpl 或标记检测失败（不误判节点）。
 */
async function defaultConnect({ hostname, port, secureTransport, timeoutMs }) {
    let connect;
    try {
        // 变量说明符：避免 Vite/Node 测试环境解析 Workers 专属内置模块；
        // Workers 运行时按原样解析 cloudflare:sockets。
        const specifier = 'cloudflare:sockets';
        ({ connect } = await import(/* @vite-ignore */ specifier));
    } catch {
        const error = new Error('cloudflare:sockets unavailable in this runtime');
        error.code = 'CONNECT_UNAVAILABLE';
        throw error;
    }
    const socket = connect(
        { hostname, port },
        secureTransport ? { secureTransport: 'on', allowHalfOpen: false } : { allowHalfOpen: false }
    );
    let timer;
    try {
        await Promise.race([
            socket.opened,
            new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })),
                    timeoutMs
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
        try {
            await socket.close();
        } catch {
            /* ignore */
        }
    }
}

function classifyConnectError(error, { tlsAttempted = false } = {}) {
    const code = String(error?.code || '');
    const message = String(error?.message || error || '').toLowerCase();
    if (code === 'TIMEOUT' || message.includes('timeout') || message.includes('timed out')) {
        return 'timeout';
    }
    if (code === 'CONNECT_UNAVAILABLE') return 'checker-service-fault';
    if (
        tlsAttempted &&
        (message.includes('tls') || message.includes('certificate') || message.includes('ssl'))
    ) {
        return 'tls-failure';
    }
    if (message.includes('refused') || message.includes('econnrefused')) return 'port-closed';
    return 'network-failure';
}

/**
 * 轻量检测单个节点。
 * @param {string|Object} node 节点 URL 或对象
 * @param {Object} [options] {settings, fetchImpl, connectImpl, timeoutMs}
 * 只连接节点自身配置的服务器:端口（端口限制），私网地址直接拦截（SSRF）。
 */
export async function lightweightCheck(node, options = {}) {
    const settings = normalizeNodeInspectionSettings(options.settings);
    const timeoutMs = options.timeoutMs || settings.timeoutMs;
    const endpoint = extractNodeEndpoint(node);
    const startedAt = Date.now();
    const base = {
        scope: 'lightweight',
        proxyVerified: false,
        protocol: endpoint.protocol,
        server: endpoint.server,
        port: endpoint.port,
        checkedAt: new Date().toISOString(),
    };

    if (!lightweightSupport(endpoint.protocol)) {
        return {
            ...base,
            outcome: 'unsupported',
            failureType: 'unsupported-protocol',
            latencyMs: null,
            detail: `${endpoint.protocol} 为 UDP/QUIC 类协议，不支持 Workers 轻量检测，需真实代理检测`,
        };
    }
    if (!endpoint.server || !endpoint.port) {
        return {
            ...base,
            outcome: 'failed',
            failureType: 'dns-failure',
            latencyMs: null,
            detail: '节点服务器或端口缺失',
        };
    }

    // timeoutMs 是单节点总预算（与批量任务单项超时同口径）：DoH 与
    // TCP 连接共享，避免旧实现每步各 8s、单节点最长拖 24s 卡住整片。
    const remainingMs = () => Math.max(500, timeoutMs - (Date.now() - startedAt));
    const resolution = await resolveEntryIps(endpoint.server, {
        settings,
        fetchImpl: options.fetchImpl,
        timeoutMs: remainingMs(),
        mode: 'latency',
        cache: options.resolveCache,
    });
    if (resolution.publicIps.length === 0) {
        const blocked =
            resolution.blockedIps.length > 0 || resolution.source === 'blocked-hostname';
        return {
            ...base,
            outcome: 'failed',
            failureType: blocked ? 'blocked-private-address' : 'dns-failure',
            latencyMs: null,
            entryIps: [],
            detail: blocked
                ? '服务器解析到私网/保留地址，已拦截（SSRF 防护）'
                : 'DNS 解析无公网结果',
        };
    }

    const identity = normalizeNodeIdentity(node);
    const wantsTls =
        identity.canonical.params.security === 'tls' ||
        identity.canonical.params.security === 'reality' ||
        endpoint.protocol === 'https' ||
        endpoint.protocol === 'naive';
    const connectImpl = options.connectImpl || defaultConnect;
    // 优先连解析出的公网 IP（防 rebinding 二次解析）；TLS 时用域名做 SNI 主机名
    const targetHost = wantsTls ? endpoint.server : resolution.publicIps[0];
    if (!wantsTls && classifyIp(targetHost) !== 'public') {
        return {
            ...base,
            outcome: 'failed',
            failureType: 'blocked-private-address',
            latencyMs: null,
            entryIps: resolution.publicIps,
            detail: '目标地址非公网，已拦截',
        };
    }
    try {
        await connectImpl({
            hostname: targetHost,
            port: endpoint.port,
            secureTransport: wantsTls,
            timeoutMs: remainingMs(),
        });
        return {
            ...base,
            outcome: 'reachable',
            failureType: null,
            latencyMs: Date.now() - startedAt,
            entryIps: resolution.publicIps,
            tlsAttempted: wantsTls,
            detail: wantsTls
                ? '入口 TCP/TLS 可达（未验证代理握手与出口）'
                : '入口 TCP 可达（未验证代理握手与出口）',
        };
    } catch (error) {
        const failureType = classifyConnectError(error, { tlsAttempted: wantsTls });
        return {
            ...base,
            outcome: 'failed',
            failureType,
            latencyMs: Date.now() - startedAt,
            entryIps: resolution.publicIps,
            tlsAttempted: wantsTls,
            detail:
                failureType === 'checker-service-fault'
                    ? '当前运行时不支持 TCP 连接，轻量检测不可用（不判定节点故障）'
                    : '入口连接失败',
        };
    }
}

/**
 * 可用性状态机推进。
 * result.outcome: 'available'（真实检测通过）| 'reachable'（轻量可达）|
 * 'failed' | 'unsupported' | 'service-fault'
 * 轻量 reachable 只更新 latency/入口信息，不把状态提升为 available
 * （TCP 通 ≠ 代理可用）；但它证明入口活着，清零连续失败。
 */
export function nextAvailabilityState(previous, result, options = {}) {
    const threshold = Math.max(1, Number(options.failureThreshold) || 3);
    const prev = previous && typeof previous === 'object' ? previous : {};
    const now = result?.checkedAt || new Date().toISOString();
    const state = {
        status: prev.status || 'not-checked',
        consecutiveFailures: Number(prev.consecutiveFailures) || 0,
        lightweightConsecutiveFailures: Number(prev.lightweightConsecutiveFailures) || 0,
        lastCheckedAt: now,
        lastSuccessAt: prev.lastSuccessAt || null,
        lastFailureType: prev.lastFailureType || null,
        lastLatencyMs: prev.lastLatencyMs ?? null,
        scope: result?.scope || prev.scope || null,
        proxyVerified: prev.proxyVerified === true,
    };
    if (typeof result?.latencyMs === 'number') state.lastLatencyMs = result.latencyMs;

    switch (result?.outcome) {
        case 'available':
            state.status = 'available';
            state.consecutiveFailures = 0;
            state.lightweightConsecutiveFailures = 0;
            state.lastSuccessAt = now;
            state.lastFailureType = null;
            state.proxyVerified = true;
            break;
        case 'reachable':
            state.consecutiveFailures = 0;
            state.lightweightConsecutiveFailures = 0;
            state.lastFailureType = null;
            if (state.status === 'unavailable' || state.status === 'check-failed') {
                // 入口恢复可达但代理未验证：回到未检测，等待真实检测确认
                state.status = 'not-checked';
                state.proxyVerified = false;
            }
            break;
        case 'unsupported':
            // 轻量不支持（UDP 类）不覆盖真实检测已判定的状态
            if (state.status !== 'available' && state.status !== 'unavailable') {
                state.status = 'unsupported';
            }
            state.lastFailureType = 'unsupported-protocol';
            break;
        case 'service-fault':
            // 检测服务自身故障：不累计、不改判节点状态
            state.lastFailureType = 'checker-service-fault';
            if (state.status === 'checking') state.status = prev.status || 'not-checked';
            break;
        case 'failed':
        default: {
            if (result?.failureType === 'checker-service-fault') {
                state.lastFailureType = 'checker-service-fault';
                break;
            }
            state.lastFailureType = FAILURE_TYPES.includes(result?.failureType)
                ? result.failureType
                : 'unknown';
            if (result?.scope === 'lightweight') {
                // 轻量/入口失败（含 DNS 失败、私网拦截）：单独计数，
                // 不累计真实失败、不标 unavailable、不触发自动排除，
                // 也不覆盖真实检测已判定的 available/unavailable。
                // hideUnavailable 只隐藏 unavailable，故轻量失败不会让节点消失。
                state.lightweightConsecutiveFailures += 1;
                if (state.status !== 'available' && state.status !== 'unavailable') {
                    state.status = 'check-failed';
                }
                break;
            }
            state.consecutiveFailures += 1;
            state.status = state.consecutiveFailures >= threshold ? 'unavailable' : 'check-failed';
            break;
        }
    }
    return state;
}

/** 流媒体/AI 检测结果归一化：分服务记录，异常不误判为节点故障。 */
export function normalizeStreamingResults(raw, services = STREAMING_SERVICES) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const results = {};
    for (const service of services) {
        const value = source[service];
        const status =
            value === 'accessible' || value === true
                ? 'accessible'
                : value === 'inaccessible' || value === false
                  ? 'inaccessible'
                  : value === 'error'
                    ? 'error'
                    : 'not-checked';
        results[service] = {
            status,
            region:
                value && typeof value === 'object' && value.region ? String(value.region) : null,
        };
        if (value && typeof value === 'object' && value.status) {
            results[service].status = ['accessible', 'inaccessible', 'error'].includes(value.status)
                ? value.status
                : 'not-checked';
        }
    }
    return results;
}

async function fetchJsonWithTimeout(fetchImpl, url, init, timeoutMs) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const response = await fetchImpl(url, { ...init, signal: controller?.signal });
        let json = null;
        try {
            json = await response.json();
        } catch {
            json = null;
        }
        return { response, json };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** 真实检测服务连接测试（GET {baseUrl}/health，Bearer 密钥认证）。 */
export async function testRealCheckerConnection(settings, options = {}) {
    const normalized = normalizeNodeInspectionSettings(settings);
    if (!normalized.realChecker.baseUrl || !String(normalized.realChecker.apiKey || '').trim()) {
        return {
            configured: false,
            ok: false,
            detail: '真实检测服务未配置（地址或 API 密钥缺失）',
        };
    }
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const startedAt = Date.now();
    try {
        const { response, json } = await fetchJsonWithTimeout(
            fetchImpl,
            `${normalized.realChecker.baseUrl}/health`,
            { headers: { Authorization: `Bearer ${normalized.realChecker.apiKey}` } },
            options.timeoutMs || normalized.realChecker.timeoutMs
        );
        return {
            configured: true,
            ok: Boolean(response?.ok),
            status: response?.status || null,
            latencyMs: Date.now() - startedAt,
            version: json?.version ? String(json.version) : null,
            detail: response?.ok ? '连接正常' : `检测服务返回 HTTP ${response?.status}`,
        };
    } catch {
        return {
            configured: true,
            ok: false,
            status: null,
            latencyMs: Date.now() - startedAt,
            detail: '无法连接检测服务（不影响订阅核心功能）',
        };
    }
}

/**
 * 真实代理检测：把节点配置发给外部检测服务，由其启动 sing-box/mihomo
 * 建立代理连接并回报出口 IP/延迟/流媒体状态。
 * 节点凭据只出现在发往检测服务的请求体中，绝不写入日志/历史；
 * 历史只保存出口 IP、延迟、状态等非凭据结果。
 * 未配置 → outcome 'not-configured'；服务故障 → 'service-fault'。
 */
export async function realProxyCheck(nodeUrl, settings, options = {}) {
    const normalized = normalizeNodeInspectionSettings(settings);
    const endpoint = extractNodeEndpoint(nodeUrl);
    const base = {
        scope: 'real-proxy',
        protocol: endpoint.protocol,
        server: endpoint.server,
        port: endpoint.port,
        checkedAt: new Date().toISOString(),
    };
    if (!isRealCheckerConfigured(normalized)) {
        return {
            ...base,
            outcome: 'not-configured',
            proxyVerified: false,
            failureType: null,
            detail: '真实代理检测未配置（可选模块，不影响订阅与入口 IP 检测）',
        };
    }
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const startedAt = Date.now();
    let response;
    let json;
    try {
        ({ response, json } = await fetchJsonWithTimeout(
            fetchImpl,
            `${normalized.realChecker.baseUrl}/check`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${normalized.realChecker.apiKey}`,
                },
                body: JSON.stringify({
                    node: String(nodeUrl),
                    timeoutMs: normalized.realChecker.timeoutMs,
                    services: normalized.streaming.enabled ? normalized.streaming.services : [],
                }),
            },
            (options.timeoutMs || normalized.realChecker.timeoutMs) + 5000
        ));
    } catch {
        return {
            ...base,
            outcome: 'service-fault',
            proxyVerified: false,
            failureType: 'checker-service-fault',
            latencyMs: Date.now() - startedAt,
            detail: '检测服务不可达（不判定节点故障）',
        };
    }
    if (!response?.ok || !json || typeof json !== 'object') {
        return {
            ...base,
            outcome: 'service-fault',
            proxyVerified: false,
            failureType: 'checker-service-fault',
            latencyMs: Date.now() - startedAt,
            detail: `检测服务返回异常（HTTP ${response?.status || 'error'}，不判定节点故障）`,
        };
    }
    const failureType = FAILURE_TYPES.includes(json.failureType) ? json.failureType : null;
    if (json.ok === true) {
        return {
            ...base,
            outcome: 'available',
            proxyVerified: true,
            failureType: null,
            latencyMs: typeof json.latencyMs === 'number' ? json.latencyMs : Date.now() - startedAt,
            exitIp: json.exitIp ? String(json.exitIp) : null,
            exitCountryCode: json.exitCountryCode
                ? String(json.exitCountryCode).toUpperCase()
                : null,
            udpOk: typeof json.udpOk === 'boolean' ? json.udpOk : null,
            streaming: normalizeStreamingResults(json.streaming, normalized.streaming.services),
            detail: '真实代理连接验证通过',
        };
    }
    if (failureType === 'checker-service-fault') {
        return {
            ...base,
            outcome: 'service-fault',
            proxyVerified: false,
            failureType,
            latencyMs: Date.now() - startedAt,
            detail: '检测服务自身故障（不判定节点故障）',
        };
    }
    return {
        ...base,
        outcome: 'failed',
        proxyVerified: false,
        failureType: failureType || 'proxy-handshake-failure',
        latencyMs: typeof json.latencyMs === 'number' ? json.latencyMs : Date.now() - startedAt,
        exitIp: null,
        streaming: normalizeStreamingResults(json.streaming, normalized.streaming.services),
        detail: '真实代理检测未通过',
    };
}
