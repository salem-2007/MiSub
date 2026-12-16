/**
 * 节点稳定身份指纹（纯逻辑，无存储/网络依赖）。
 *
 * 设计要点（见 docs/NODE-INSPECTION.md）：
 * - 身份 = 规范化连接配置（协议/服务器/端口/凭据/关键连接参数），
 *   不含节点名称、备注、排序、分组等展示信息——机场改名不能绕过黑名单。
 * - 同一服务器上的不同账号（UUID/密码不同）指纹不同。
 * - 指纹 = HMAC-SHA256(服务端密钥, 规范化序列化)；无密钥时降级为
 *   带域分隔的 SHA-256 并在结果里标记 hmac:false（身份可信度降级，
 *   调用方应尽量提供密钥，服务端路径默认有持久化密钥可用）。
 * - canonical/serialized 含凭据原文：只允许在内存中用于计算指纹，
 *   禁止写入日志、数据库、检测历史或 API 响应。
 */

export const IDENTITY_VERSION = 1;

const PROTOCOL_ALIASES = {
    hy2: 'hysteria2',
    shadowsocks: 'ss',
    socks5: 'socks',
    mieru: 'mierus',
    'naive+https': 'naive',
    'naive+quic': 'naive',
    shadowsocksr: 'ssr',
};

const DEFAULT_PORTS = {
    trojan: 443,
    vless: 443,
    vmess: 443,
    hysteria: 443,
    hysteria2: 443,
    tuic: 443,
    anytls: 443,
    naive: 443,
    https: 443,
    http: 80,
    socks: 1080,
};

/** 影响连接身份的 URL 查询参数白名单（键已小写化，值按规则规范化）。 */
const IDENTITY_PARAM_KEYS = new Set([
    'security',
    'sni',
    'peer',
    'host',
    'path',
    'type',
    'network',
    'flow',
    'encryption',
    'alpn',
    'fp',
    'fingerprint',
    'pbk',
    'sid',
    'spx',
    'servicename',
    'mode',
    'headertype',
    'seed',
    'quicsecurity',
    'key',
    'obfs',
    'obfs-password',
    'obfs-host',
    'method',
    'cipher',
    'alterid',
    'scy',
    'version',
    'protocol',
    'auth',
    'disable-sni',
    'insecure',
    'allowinsecure',
    'skip-cert-verify',
    'tls',
    'publickey',
    'public-key',
    'presharedkey',
    'preshared-key',
    'reserved',
    'profile',
    'multiplexing',
    'username',
]);

const LOWER_VALUE_KEYS = new Set([
    'security',
    'sni',
    'peer',
    'host',
    'type',
    'network',
    'flow',
    'encryption',
    'fp',
    'fingerprint',
    'headertype',
    'obfs',
    'obfs-host',
    'method',
    'cipher',
    'scy',
    'protocol',
    'mode',
    'plugin-mode',
    'plugin-host',
]);

const BOOL_KEYS = new Set(['disable-sni', 'insecure', 'allowinsecure', 'skip-cert-verify', 'tls']);

function safeDecode(value) {
    const text = String(value ?? '');
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

function decodeBase64Text(value) {
    let body = String(value ?? '')
        .trim()
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .replace(/\s/g, '');
    if (!body) return '';
    while (body.length % 4) body += '=';
    try {
        const binary = atob(body);
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        return new TextDecoder('utf-8').decode(bytes);
    } catch {
        return '';
    }
}

export function normalizeProtocol(raw) {
    const protocol = String(raw ?? '')
        .trim()
        .toLowerCase();
    return PROTOCOL_ALIASES[protocol] || protocol || 'unknown';
}

/** IPv6 规范化：展开后按 RFC 5952 压缩最长零段；非法输入原样小写返回。 */
export function normalizeIpv6(raw) {
    let text = String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '');
    const zoneIndex = text.indexOf('%');
    if (zoneIndex !== -1) text = text.slice(0, zoneIndex);
    if (!text.includes(':')) return text;
    // IPv4 尾段（如 ::ffff:1.2.3.4）先转成两组十六进制
    const v4Match = text.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4Match) {
        const parts = v4Match.slice(1).map(Number);
        if (parts.some((p) => p > 255)) return text;
        const hi = ((parts[0] << 8) | parts[1]).toString(16);
        const lo = ((parts[2] << 8) | parts[3]).toString(16);
        text = `${text.slice(0, v4Match.index)}${hi}:${lo}`;
    }
    const halves = text.split('::');
    if (halves.length > 2) return text;
    let groups;
    if (halves.length === 2) {
        const left = halves[0] ? halves[0].split(':') : [];
        const right = halves[1] ? halves[1].split(':') : [];
        const missing = 8 - left.length - right.length;
        if (missing < 0) return text;
        groups = [...left, ...Array(missing).fill('0'), ...right];
    } else {
        groups = text.split(':');
    }
    if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return text;
    const nums = groups.map((g) => parseInt(g, 16));
    // 找最长连续零段（>=2 才压缩）
    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    nums.forEach((n, i) => {
        if (n === 0) {
            if (curStart === -1) curStart = i;
            curLen += 1;
            if (curLen > bestLen) {
                bestLen = curLen;
                bestStart = curStart;
            }
        } else {
            curStart = -1;
            curLen = 0;
        }
    });
    const hex = nums.map((n) => n.toString(16));
    if (bestLen < 2) return hex.join(':');
    const left = hex.slice(0, bestStart).join(':');
    const right = hex.slice(bestStart + bestLen).join(':');
    return `${left}::${right}`;
}

export function normalizeServer(raw) {
    let server = safeDecode(String(raw ?? '').trim())
        .replace(/^\[|\]$/g, '')
        .replace(/\.+$/, '')
        .toLowerCase();
    if (!server) return '';
    if (server.includes(':')) return normalizeIpv6(server);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(server)) {
        return server
            .split('.')
            .map((part) => String(Number(part)))
            .join('.');
    }
    // IDN 转 punycode，保证 unicode 与 xn-- 写法同身份
    if (/[^\x00-\x7f]/.test(server)) {
        try {
            server = new URL(`http://${server}`).hostname.toLowerCase();
        } catch {
            /* 保持原样 */
        }
    }
    return server;
}

function normalizePort(raw, protocol) {
    const port = Number.parseInt(String(raw ?? ''), 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    return DEFAULT_PORTS[protocol] || 0;
}

function normalizeCredential(raw) {
    const credential = safeDecode(String(raw ?? '').trim());
    // UUID 形式不区分大小写
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(credential)) {
        return credential.toLowerCase();
    }
    // uuid:password（tuic 等）只小写 uuid 段
    const uuidPrefix = credential.match(
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.*)$/is
    );
    if (uuidPrefix) return `${uuidPrefix[1].toLowerCase()}:${uuidPrefix[2]}`;
    return credential;
}

function normalizeParamValue(key, rawValue) {
    let value = safeDecode(String(rawValue ?? '').trim());
    if (BOOL_KEYS.has(key)) {
        return value === '1' || value.toLowerCase() === 'true' ? '1' : '0';
    }
    if (key === 'alpn') {
        return value
            .split(',')
            .map((part) => part.trim().toLowerCase())
            .filter(Boolean)
            .sort()
            .join(',');
    }
    if (LOWER_VALUE_KEYS.has(key)) value = value.toLowerCase();
    if (['host', 'sni', 'peer', 'obfs-host', 'plugin-host'].includes(key)) {
        value = normalizeServer(value) || value;
    }
    return value;
}

/** 把参数收集进 params（跳过空值与默认等价的 tls=0/insecure=0，避免写法差异改身份）。 */
function putParam(params, key, rawValue) {
    if (rawValue === undefined || rawValue === null || rawValue === '') return;
    const normalizedKey = String(key).toLowerCase();
    const value = normalizeParamValue(normalizedKey, rawValue);
    if (value === '') return;
    if ((normalizedKey === 'tls' || normalizedKey === 'insecure') && value === '0') return;
    if (normalizedKey === 'allowinsecure' || normalizedKey === 'skip-cert-verify') {
        if (value === '1') params.insecure = '1';
        return;
    }
    if (normalizedKey === 'peer') {
        if (!params.sni) params.sni = value;
        return;
    }
    if (normalizedKey === 'fingerprint') {
        if (!params.fp) params.fp = value;
        return;
    }
    if (normalizedKey === 'method') {
        if (!params.cipher) params.cipher = value;
        return;
    }
    if (normalizedKey === 'publickey') {
        params['public-key'] = value;
        return;
    }
    if (normalizedKey === 'presharedkey') {
        params['preshared-key'] = value;
        return;
    }
    params[normalizedKey] = value;
}

function collectQueryParams(searchParams, params) {
    for (const [rawKey, rawValue] of searchParams.entries()) {
        const key = rawKey.toLowerCase();
        if (key === 'plugin') {
            // ss plugin=obfs-local;obfs=http;obfs-host=x.y
            const segments = safeDecode(rawValue).split(';');
            const pluginName = (segments[0] || '')
                .trim()
                .toLowerCase()
                .replace(/-local$/, '');
            if (pluginName) params.plugin = pluginName;
            for (const segment of segments.slice(1)) {
                const eq = segment.indexOf('=');
                if (eq === -1) continue;
                const optKey = segment.slice(0, eq).trim().toLowerCase();
                const optValue = segment.slice(eq + 1).trim();
                if (optKey === 'obfs' || optKey === 'mode')
                    putParam(params, 'plugin-mode', optValue);
                if (optKey === 'obfs-host' || optKey === 'host')
                    putParam(params, 'plugin-host', optValue);
            }
            continue;
        }
        if (!IDENTITY_PARAM_KEYS.has(key)) continue;
        putParam(params, key, rawValue);
    }
}

function splitHostPort(text) {
    const value = String(text ?? '').trim();
    if (value.startsWith('[')) {
        const close = value.indexOf(']');
        if (close !== -1) {
            const server = value.slice(1, close);
            const rest = value.slice(close + 1);
            const port = rest.startsWith(':') ? rest.slice(1).split(/[/?#]/)[0] : '';
            return { server, port };
        }
    }
    const colon = value.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(value.slice(colon + 1).split(/[/?#]/)[0])) {
        return { server: value.slice(0, colon), port: value.slice(colon + 1).split(/[/?#]/)[0] };
    }
    return { server: value.split(/[/?#]/)[0], port: '' };
}

function extractFragmentName(urlText) {
    const hashIndex = urlText.lastIndexOf('#');
    if (hashIndex === -1) return '';
    return safeDecode(urlText.slice(hashIndex + 1)).trim();
}

function parseVmessUrl(urlText) {
    const body = urlText.slice('vmess://'.length).split('#')[0].split('?')[0].trim();
    if (body.includes('@')) return null; // 明文 vmess 走通用 URL 解析
    const decoded = decodeBase64Text(body);
    if (!decoded) return null;
    let config;
    try {
        config = JSON.parse(decoded);
    } catch {
        return null;
    }
    if (!config || typeof config !== 'object') return null;
    const params = {};
    putParam(params, 'alterid', config.aid);
    putParam(params, 'scy', config.scy);
    putParam(params, 'type', config.net);
    putParam(params, 'headertype', config.type);
    putParam(params, 'host', config.host);
    putParam(params, 'path', config.path);
    if (String(config.tls || '').toLowerCase() === 'tls') putParam(params, 'security', 'tls');
    putParam(params, 'sni', config.sni);
    putParam(params, 'alpn', config.alpn);
    putParam(params, 'fp', config.fp);
    return {
        protocol: 'vmess',
        server: config.add || config.host || '',
        port: config.port,
        credential: config.id || '',
        params,
        name: String(config.ps || '').trim() || extractFragmentName(urlText),
    };
}

function parseSsUrl(urlText) {
    let body = urlText.slice('ss://'.length);
    const name = extractFragmentName(urlText);
    const hashIndex = body.indexOf('#');
    if (hashIndex !== -1) body = body.slice(0, hashIndex);
    let query = '';
    const queryIndex = body.indexOf('?');
    if (queryIndex !== -1) {
        query = body.slice(queryIndex + 1);
        body = body.slice(0, queryIndex);
    }
    const params = {};
    if (query) collectQueryParams(new URLSearchParams(query), params);

    let credential = '';
    let server = '';
    let port = '';
    const applyUserInfo = (userInfo) => {
        const colon = userInfo.indexOf(':');
        if (colon !== -1) {
            putParam(params, 'cipher', userInfo.slice(0, colon));
            credential = userInfo.slice(colon + 1);
        } else {
            credential = userInfo;
        }
    };

    const atIndex = body.lastIndexOf('@');
    if (atIndex !== -1) {
        const userInfoRaw = body.slice(0, atIndex);
        const hostPort = splitHostPort(body.slice(atIndex + 1));
        server = hostPort.server;
        port = hostPort.port;
        if (userInfoRaw.includes(':')) {
            applyUserInfo(safeDecode(userInfoRaw));
        } else {
            const decoded = decodeBase64Text(safeDecode(userInfoRaw));
            applyUserInfo(decoded || safeDecode(userInfoRaw));
        }
    } else {
        const decoded = decodeBase64Text(body);
        const decodedAt = decoded.lastIndexOf('@');
        if (decodedAt !== -1) {
            applyUserInfo(decoded.slice(0, decodedAt));
            const hostPort = splitHostPort(decoded.slice(decodedAt + 1));
            server = hostPort.server;
            port = hostPort.port;
        }
    }
    return { protocol: 'ss', server, port, credential, params, name };
}

function parseSsrUrl(urlText) {
    const payload = urlText.slice('ssr://'.length).split('#')[0].split('?')[0].trim();
    const decoded = decodeBase64Text(payload);
    if (!decoded) return null;
    const slashQuery = decoded.indexOf('/?');
    const main = slashQuery === -1 ? decoded : decoded.slice(0, slashQuery);
    const queryText = slashQuery === -1 ? '' : decoded.slice(slashQuery + 2);
    // server:port:protocol:method:obfs:base64(password)（server 可能是 [ipv6]）
    let server = '';
    let rest = main;
    if (main.startsWith('[')) {
        const close = main.indexOf(']');
        if (close === -1) return null;
        server = main.slice(1, close);
        rest = main.slice(close + 2); // 跳过 ]:
    } else {
        const firstColon = main.indexOf(':');
        if (firstColon === -1) return null;
        server = main.slice(0, firstColon);
        rest = main.slice(firstColon + 1);
    }
    const parts = rest.split(':');
    if (parts.length < 5) return null;
    const [port, protocolParam, method, obfs, passwordB64] = parts;
    const params = {};
    putParam(params, 'protocol', protocolParam);
    putParam(params, 'cipher', method);
    putParam(params, 'obfs', obfs);
    let name = extractFragmentName(urlText);
    if (queryText) {
        const query = new URLSearchParams(queryText);
        const obfsParam = query.get('obfsparam');
        const protoParam = query.get('protoparam');
        if (obfsParam) putParam(params, 'obfs-param', decodeBase64Text(obfsParam) || obfsParam);
        if (protoParam) putParam(params, 'proto-param', decodeBase64Text(protoParam) || protoParam);
        const remarks = query.get('remarks');
        if (remarks && !name) name = decodeBase64Text(remarks) || '';
    }
    return {
        protocol: 'ssr',
        server,
        port,
        credential: decodeBase64Text(passwordB64) || passwordB64,
        params,
        name,
    };
}

function parseGenericUrl(urlText, protocol) {
    let url;
    try {
        url = new URL(urlText);
    } catch {
        return null;
    }
    const params = {};
    collectQueryParams(url.searchParams, params);
    let credential = '';
    if (url.username || url.password) {
        const user = safeDecode(url.username);
        const pass = safeDecode(url.password);
        credential = pass ? `${user}:${pass}` : user;
    }
    // hysteria1 的 auth 可能在 query 里
    if (params.auth && !credential) {
        credential = params.auth;
        delete params.auth;
    } else if (params.auth) {
        delete params.auth;
    }
    if (protocol === 'https' && !params.security) putParam(params, 'security', 'tls');
    const name =
        extractFragmentName(urlText) ||
        safeDecode(url.searchParams.get('remarks') || url.searchParams.get('remark') || '').trim();
    return {
        protocol,
        server: url.hostname,
        port: url.port,
        credential,
        params,
        name,
    };
}

/** Clash/Mihomo proxy 对象 → 规范化身份（与 URL 写法尽量对齐）。 */
function parseClashProxyObject(proxy) {
    const protocol = normalizeProtocol(proxy.type);
    const params = {};
    const credential = proxy.uuid || proxy.password || proxy.psk || proxy['private-key'] || '';
    const username = proxy.username ? String(proxy.username) : '';
    const fullCredential =
        username && credential && !String(credential).includes(':')
            ? `${username}:${credential}`
            : String(credential || '');
    putParam(params, 'cipher', proxy.cipher);
    putParam(params, 'alterid', proxy.alterId ?? proxy.alterid);
    putParam(params, 'type', proxy.network);
    putParam(params, 'flow', proxy.flow);
    putParam(params, 'sni', proxy.servername || proxy.sni);
    if (proxy.tls === true) putParam(params, 'security', 'tls');
    if (proxy['skip-cert-verify'] === true) putParam(params, 'insecure', '1');
    putParam(params, 'alpn', Array.isArray(proxy.alpn) ? proxy.alpn.join(',') : proxy.alpn);
    putParam(params, 'fp', proxy['client-fingerprint'] || proxy.fingerprint);
    const reality = proxy['reality-opts'] || {};
    if (reality['public-key'] || reality['short-id']) {
        putParam(params, 'security', 'reality');
        putParam(params, 'pbk', reality['public-key']);
        putParam(params, 'sid', reality['short-id']);
    }
    const ws = proxy['ws-opts'] || {};
    putParam(params, 'path', ws.path);
    putParam(params, 'host', ws.headers?.Host || ws.headers?.host);
    const grpc = proxy['grpc-opts'] || {};
    putParam(params, 'servicename', grpc['grpc-service-name']);
    const h2 = proxy['h2-opts'] || {};
    if (!params.path) putParam(params, 'path', h2.path);
    if (!params.host) putParam(params, 'host', Array.isArray(h2.host) ? h2.host[0] : h2.host);
    if (proxy.plugin)
        params.plugin = String(proxy.plugin)
            .toLowerCase()
            .replace(/-local$/, '');
    const pluginOpts = proxy['plugin-opts'] || {};
    putParam(params, 'plugin-mode', pluginOpts.mode);
    putParam(params, 'plugin-host', pluginOpts.host);
    putParam(params, 'obfs', proxy.obfs);
    putParam(params, 'obfs-password', proxy['obfs-password']);
    putParam(params, 'protocol', proxy.protocol);
    putParam(params, 'obfs-param', proxy['obfs-param']);
    putParam(params, 'proto-param', proxy['protocol-param']);
    putParam(params, 'public-key', proxy['public-key']);
    putParam(params, 'preshared-key', proxy['preshared-key']);
    putParam(params, 'version', proxy.version);
    const obfsOpts = proxy['obfs-opts'] || {};
    if (!params.obfs) putParam(params, 'obfs', obfsOpts.mode);
    putParam(params, 'obfs-host', obfsOpts.host);
    return {
        protocol,
        server: proxy.server || '',
        port: proxy.port,
        credential: fullCredential,
        params,
        name: String(proxy.name || '').trim(),
    };
}

/** sing-box outbound 对象 → 规范化身份（基础字段）。 */
function parseSingboxOutbound(outbound) {
    const protocol = normalizeProtocol(outbound.type);
    const params = {};
    const credential = outbound.uuid || outbound.password || outbound.private_key || '';
    putParam(params, 'cipher', outbound.method);
    putParam(params, 'flow', outbound.flow);
    putParam(params, 'alterid', outbound.alter_id);
    const tls = outbound.tls || {};
    if (tls.enabled) putParam(params, 'security', tls.reality?.enabled ? 'reality' : 'tls');
    putParam(params, 'sni', tls.server_name);
    if (tls.insecure) putParam(params, 'insecure', '1');
    putParam(params, 'alpn', Array.isArray(tls.alpn) ? tls.alpn.join(',') : tls.alpn);
    putParam(params, 'pbk', tls.reality?.public_key);
    putParam(params, 'sid', tls.reality?.short_id);
    const transport = outbound.transport || {};
    putParam(params, 'type', transport.type);
    putParam(params, 'path', transport.path);
    putParam(params, 'host', transport.headers?.Host || transport.headers?.host);
    putParam(params, 'servicename', transport.service_name);
    putParam(params, 'public-key', outbound.peer_public_key);
    putParam(params, 'preshared-key', outbound.pre_shared_key);
    return {
        protocol,
        server: outbound.server || '',
        port: outbound.server_port,
        credential: String(credential || ''),
        params,
        name: String(outbound.tag || '').trim(),
    };
}

function fallbackIdentity(urlText) {
    const withoutFragment = urlText.split('#')[0].trim();
    const protocolMatch = withoutFragment.match(/^([a-z0-9+.-]+):\/\//i);
    return {
        protocol: normalizeProtocol(protocolMatch?.[1] || 'unknown'),
        server: '',
        port: 0,
        credential: '',
        params: { raw: withoutFragment },
        name: extractFragmentName(urlText),
        fallback: true,
    };
}

/**
 * 规范化节点身份。
 * @param {string|Object} input 节点 URL、{url}、Clash proxy 对象或 sing-box outbound
 * @returns {{canonical:Object, serialized:string, confidence:'high'|'medium'|'low',
 *   protocol:string, server:string, port:number, name:string, credentialPresent:boolean}}
 * 注意 canonical/serialized 含凭据，禁止落库/打日志/回 API。
 */
export function normalizeNodeIdentity(input) {
    let parsed = null;
    if (typeof input === 'string') {
        const urlText = input.trim();
        const protocolMatch = urlText.match(/^([a-z0-9+.-]+):\/\//i);
        const protocol = normalizeProtocol(protocolMatch?.[1] || 'unknown');
        if (protocol === 'vmess')
            parsed = parseVmessUrl(urlText) || parseGenericUrl(urlText, protocol);
        else if (protocol === 'ss') parsed = parseSsUrl(urlText);
        else if (protocol === 'ssr') parsed = parseSsrUrl(urlText);
        else parsed = parseGenericUrl(urlText, protocol);
        if (!parsed || (!parsed.server && !parsed.credential)) parsed = fallbackIdentity(urlText);
    } else if (input && typeof input === 'object') {
        if (typeof input.url === 'string') return normalizeNodeIdentity(input.url);
        if (input.server_port !== undefined || input.tag !== undefined) {
            parsed = parseSingboxOutbound(input);
        } else {
            parsed = parseClashProxyObject(input);
        }
    }
    if (!parsed) parsed = fallbackIdentity('');

    const protocol = normalizeProtocol(parsed.protocol);
    const server = normalizeServer(parsed.server);
    const port = normalizePort(parsed.port, protocol);
    const credential = normalizeCredential(parsed.credential);
    const params = {};
    for (const key of Object.keys(parsed.params || {}).sort()) {
        const value = parsed.params[key];
        if (value !== undefined && value !== null && value !== '') params[key] = String(value);
    }
    const canonical = {
        v: IDENTITY_VERSION,
        protocol,
        server,
        port,
        credential,
        params,
    };
    const confidence = parsed.fallback || !server || !port ? 'low' : credential ? 'high' : 'medium';
    return {
        canonical,
        serialized: JSON.stringify(canonical),
        confidence,
        protocol,
        server,
        port,
        name: String(parsed.name || '').trim(),
        credentialPresent: Boolean(credential),
    };
}

/** 只提取端点信息（不含凭据），供检测引擎与管理 API 使用。 */
export function extractNodeEndpoint(input) {
    const identity = normalizeNodeIdentity(input);
    return {
        protocol: identity.protocol,
        name: identity.name,
        server: identity.server,
        port: identity.port,
        confidence: identity.confidence,
        credentialPresent: identity.credentialPresent,
    };
}

const encoder = new TextEncoder();

function bytesToHex(bytes) {
    return Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

async function importHmacKey(secret) {
    return crypto.subtle.importKey(
        'raw',
        encoder.encode(String(secret)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
}

async function fingerprintWithKey(identity, key) {
    if (key) {
        const signature = await crypto.subtle.sign(
            'HMAC',
            key,
            encoder.encode(identity.serialized)
        );
        return bytesToHex(new Uint8Array(signature));
    }
    const digest = await crypto.subtle.digest(
        'SHA-256',
        encoder.encode(`misub-node-identity-v${IDENTITY_VERSION}:${identity.serialized}`)
    );
    return bytesToHex(new Uint8Array(digest));
}

/**
 * 指纹 isolate 缓存：键 = 双路 FNV(节点行) + FNV(secret)，值只含指纹与
 * 非凭据字段（协议/服务器/端口/名称），不存节点 URL 与凭据原文。
 * 订阅输出过滤与公开预览会对同一批节点反复算指纹，命中时跳过
 * 规范化解析 + HMAC（500 节点约 29ms -> 亚毫秒）。有界 LRU 防内存膨胀。
 */
const FINGERPRINT_CACHE_MAX = 4000;
const fingerprintCache = new Map();

function fnvHash(text) {
    const str = String(text ?? '');
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193 ^ 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= code + i;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `${str.length.toString(36)}.${h1.toString(36)}.${h2.toString(36)}`;
}

function fingerprintCacheKey(input, secret) {
    if (typeof input !== 'string' || !input) return null;
    return `${secret ? fnvHash(secret) : 'nosecret'}|${fnvHash(input)}`;
}

function getCachedFingerprint(cacheKey) {
    if (!cacheKey) return null;
    const hit = fingerprintCache.get(cacheKey);
    if (!hit) return null;
    fingerprintCache.delete(cacheKey);
    fingerprintCache.set(cacheKey, hit);
    return hit;
}

function setCachedFingerprint(cacheKey, result) {
    if (!cacheKey) return;
    if (fingerprintCache.size >= FINGERPRINT_CACHE_MAX && !fingerprintCache.has(cacheKey)) {
        fingerprintCache.delete(fingerprintCache.keys().next().value);
    }
    fingerprintCache.set(cacheKey, result);
}

export function clearFingerprintCache() {
    fingerprintCache.clear();
}

/**
 * 计算单个节点指纹。
 * @param {string|Object} input
 * @param {string} [secret] 服务端密钥；缺失时降级 SHA-256（hmac:false）
 */
export async function fingerprintNode(input, secret = '') {
    const identity = normalizeNodeIdentity(input);
    const key = secret ? await importHmacKey(secret) : null;
    const fingerprint = await fingerprintWithKey(identity, key);
    return {
        fingerprint,
        confidence: identity.confidence,
        protocol: identity.protocol,
        server: identity.server,
        port: identity.port,
        name: identity.name,
        credentialPresent: identity.credentialPresent,
        hmac: Boolean(key),
        version: IDENTITY_VERSION,
    };
}

/**
 * 批量指纹（只导入一次密钥）。返回与输入等长的数组。
 * 性能：旧实现逐个 await HMAC，500 节点约 40ms 纯等待/调度开销，
 * 是订阅生成链路的 CPU 热点之一。改为按规范化序列化去重后并行签名
 * （同节点在预览的 nodes 与 subscriptions 两份列表里重复出现时只算一次）。
 */
export async function fingerprintNodes(inputs, secret = '') {
    const list = Array.isArray(inputs) ? inputs : [];
    if (list.length === 0) return [];
    const cacheKeys = list.map((input) => fingerprintCacheKey(input, secret));
    const cachedResults = cacheKeys.map((cacheKey) => getCachedFingerprint(cacheKey));
    if (cachedResults.every(Boolean)) return cachedResults;
    const key = secret ? await importHmacKey(secret) : null;
    const identities = list.map((input, index) =>
        cachedResults[index] ? null : normalizeNodeIdentity(input)
    );
    const uniqueSerialized = [
        ...new Set(identities.filter(Boolean).map((identity) => identity.serialized)),
    ];
    const fingerprintBySerialized = new Map(
        await Promise.all(
            uniqueSerialized.map(async (serialized) => [
                serialized,
                await fingerprintWithKey({ serialized }, key),
            ])
        )
    );
    return identities.map((identity, index) => {
        if (!identity) return cachedResults[index];
        const result = {
            fingerprint: fingerprintBySerialized.get(identity.serialized),
            confidence: identity.confidence,
            protocol: identity.protocol,
            server: identity.server,
            port: identity.port,
            name: identity.name,
            credentialPresent: identity.credentialPresent,
            hmac: Boolean(key),
            version: IDENTITY_VERSION,
        };
        setCachedFingerprint(cacheKeys[index], result);
        return result;
    });
}
