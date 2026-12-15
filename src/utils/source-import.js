/**
 * 统一添加流程的粘贴内容识别（纯函数，可单测）。
 *
 * 分类口径与存量数据保持一致：
 * - http/https 且无 userinfo:port 形态 → 机场订阅；
 * - 已支持节点协议（COMMON_NODE_PROTOCOLS，含 anytls/hysteria2/tuic 等）
 *   或 http(s)://user:pass@host:port 代理形态 → 手动节点；
 * - 其余非空行 → 无效项（预览中展示原因，默认不勾选）。
 * Surge 行（name = protocol, server, port, ...）由 parseSurgeConfig 转换后并入节点。
 */
import { COMMON_NODE_PROTOCOLS, createProtocolRegex } from '../constants/nodeProtocols.js';
import { extractNodeName, extractHostAndPort } from '../lib/utils.js';
import { parseSurgeConfig } from './protocolConverter.js';

const NODE_REGEX = createProtocolRegex(COMMON_NODE_PROTOCOLS);
// http/https 本身也在协议表里（代理节点），分类时先看形态再定 kind，
// 因此节点协议匹配要排除裸 http/https 前缀。
const NON_HTTP_PROTOCOLS = COMMON_NODE_PROTOCOLS.filter((p) => p !== 'http' && p !== 'https');
const NON_HTTP_NODE_REGEX = createProtocolRegex(NON_HTTP_PROTOCOLS);

export function needsServerParsing(text) {
    if (!text) return false;
    if (/^v2rayn:\/\//im.test(text)) return true;
    if (/^\s*proxies\s*:/im.test(text)) return true;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && /"outbounds"\s*:/.test(trimmed)) return true;
    return false;
}

/** 私网/本机主机判断：用于拉取失败时提示内网白名单开关。 */
export function isPrivateHost(hostname) {
    const host = String(hostname || '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.lan')) return true;
    if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd'))
        return host.includes(':');
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
}

export function hostOf(url) {
    try {
        return new URL(url).hostname || '';
    } catch {
        return extractHostAndPort(url)?.host || '';
    }
}

function suggestSubscriptionName(url) {
    try {
        const parsed = new URL(url);
        const hash = parsed.hash ? decodeURIComponent(parsed.hash.slice(1)).trim() : '';
        if (hash) return hash;
        return parsed.hostname.replace(/^www\./i, '') || url;
    } catch {
        return url;
    }
}

function suggestNodeName(url, protocol) {
    const fromRemark = extractNodeName(url);
    if (fromRemark) return fromRemark;
    const host = hostOf(url);
    return host ? `${protocol} · ${host}` : protocol;
}

/**
 * @param {string} text 粘贴原文（特殊格式应先经后端转换再传入）
 * @param {{ existingUrls?: Set<string>|string[] }} [options]
 * @returns {Array<{key:string,kind:'subscription'|'node'|'invalid',url:string,
 *   name:string,protocol:string,host:string,duplicate:boolean,privateHost:boolean}>}
 */
export function parseImportText(text, options = {}) {
    const existing = new Set(options.existingUrls || []);
    const seen = new Set();
    const items = [];
    let seq = 0;
    const push = (item) => {
        const duplicate = existing.has(item.url) || seen.has(item.url);
        seen.add(item.url);
        items.push({ key: `item-${seq++}`, duplicate, ...item });
    };

    const raw = String(text || '');
    // Surge 配置行先转换；转换出的节点 URL 不再按行重复识别
    const surgeNodes = parseSurgeConfig(raw) || [];
    const surgeUrls = new Set();
    for (const node of surgeNodes) {
        if (!node?.url) continue;
        surgeUrls.add(node.url);
        const protocol = (node.url.split('://')[0] || '').toLowerCase();
        push({
            kind: 'node',
            url: node.url,
            name: node.name || suggestNodeName(node.url, protocol),
            protocol,
            host: hostOf(node.url),
            privateHost: isPrivateHost(hostOf(node.url)),
        });
    }

    const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    for (const line of lines) {
        if (surgeUrls.has(line)) continue;
        // Surge 原始行已被转换，跳过（形态：name = ss, host, port, ...）
        if (surgeNodes.length > 0 && /^[^=]+=\s*(ss|trojan|vmess|vless|hysteria2?|tuic|anytls|socks5?|http|https)\s*,/i.test(line)) {
            continue;
        }
        if (NON_HTTP_NODE_REGEX.test(line)) {
            const protocol = line.split('://')[0].toLowerCase();
            const host = hostOf(line);
            push({
                kind: 'node',
                url: line,
                name: suggestNodeName(line, protocol),
                protocol,
                host,
                privateHost: isPrivateHost(host),
            });
            continue;
        }
        if (/^https?:\/\//i.test(line)) {
            let parsed = null;
            try {
                parsed = new URL(line);
            } catch {
                parsed = null;
            }
            if (!parsed || !parsed.hostname) {
                push({ kind: 'invalid', url: line, name: line, protocol: '', host: '', privateHost: false });
                continue;
            }
            // http(s)://user:pass@host:port 是代理节点形态，与 isManualNodeEntry 口径一致
            const isProxyNode = Boolean(
                parsed.username && parsed.password && parsed.hostname && parsed.port
            );
            if (isProxyNode) {
                const protocol = parsed.protocol.replace(':', '');
                push({
                    kind: 'node',
                    url: line,
                    name: suggestNodeName(line, protocol),
                    protocol,
                    host: parsed.hostname,
                    privateHost: isPrivateHost(parsed.hostname),
                });
            } else {
                push({
                    kind: 'subscription',
                    url: line,
                    name: suggestSubscriptionName(line),
                    protocol: parsed.protocol.replace(':', ''),
                    host: parsed.hostname,
                    privateHost: isPrivateHost(parsed.hostname),
                });
            }
            continue;
        }
        if (NODE_REGEX.test(line)) {
            const protocol = line.split('://')[0].toLowerCase();
            const host = hostOf(line);
            push({
                kind: 'node',
                url: line,
                name: suggestNodeName(line, protocol),
                protocol,
                host,
                privateHost: isPrivateHost(host),
            });
            continue;
        }
        push({ kind: 'invalid', url: line, name: line, protocol: '', host: '', privateHost: false });
    }
    return items;
}

/** 高熵 token：crypto.getRandomValues 24 字节 → base64url（约 32 字符）。 */
export function generateHighEntropyToken(bytes = 24) {
    const buf = new Uint8Array(bytes);
    if (globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(buf);
    } else {
        for (let i = 0; i < bytes; i++) buf[i] = Math.floor(Math.random() * 256);
    }
    let binary = '';
    buf.forEach((b) => {
        binary += String.fromCharCode(b);
    });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
