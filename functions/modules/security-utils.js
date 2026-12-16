const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
    /(token|secret|password|passwd|pwd|key|cookie|authorization|auth|credential|webhook|uuid|url)$/i;
const URL_KEY_PATTERN = /(url|uri|link|endpoint)$/i;
const ALLOWED_FETCH_PROTOCOLS = new Set(['http:', 'https:']);
const MAX_SAFE_REDIRECTS = 3;

export function redactSensitiveValue(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return REDACTED;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map(redactSensitiveValue);
    if (typeof value === 'object') return redactSensitiveObject(value);
    return REDACTED;
}

export function redactSensitiveObject(value, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map((item) => redactSensitiveObject(item, seen));
    if (typeof value !== 'object') return value;
    if (seen.has(value)) return REDACTED;
    seen.add(value);

    const output = {};
    for (const [key, item] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
            output[key] = redactSensitiveValue(item);
            continue;
        }
        if (URL_KEY_PATTERN.test(key) && typeof item === 'string') {
            output[key] = redactUrl(item);
            continue;
        }
        output[key] = redactSensitiveObject(item, seen);
    }
    return output;
}

export function redactUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return value;
    try {
        const url = new URL(value);
        if (url.username) url.username = REDACTED;
        if (url.password) url.password = REDACTED;
        if (url.search) url.search = '';
        const pathParts = url.pathname.split('/').map((part) => {
            if (!part) return part;
            if (part.length >= 12 || /^[A-Za-z0-9_-]{8,}$/.test(part)) return REDACTED;
            return part;
        });
        url.pathname = pathParts.join('/');
        url.hash = '';
        return url.toString();
    } catch (_) {
        return REDACTED;
    }
}

export function validatePublicFetchUrl(value) {
    let url;
    try {
        url = new URL(String(value || '').trim());
    } catch (_) {
        return {
            ok: false,
            error: 'Invalid or missing URL parameter. Must be a valid HTTP/HTTPS URL.',
        };
    }

    if (!ALLOWED_FETCH_PROTOCOLS.has(url.protocol)) {
        return { ok: false, error: 'Only HTTP/HTTPS URLs are allowed.' };
    }
    if (!url.hostname) {
        return { ok: false, error: 'URL host is required.' };
    }
    if (isBlockedHostname(url.hostname)) {
        return { ok: false, error: 'URL host is not allowed.' };
    }
    if (!isIpLiteral(url.hostname) && !isAllowedExternalHostname(url.hostname)) {
        return {
            ok: false,
            error: 'URL host must be a public IP literal or explicitly allowed external hostname.',
        };
    }
    return { ok: true, url };
}

export async function safeFetchPublicUrl(inputUrl, init = {}, options = {}) {
    const maxRedirects = options.maxRedirects ?? MAX_SAFE_REDIRECTS;
    const validation = validatePublicFetchUrl(inputUrl);
    if (!validation.ok) {
        const error = new Error(validation.error);
        error.status = 400;
        throw error;
    }

    let currentUrl = validation.url.toString();
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
        const response = await fetch(
            new Request(currentUrl, {
                ...init,
                redirect: 'manual',
            })
        );

        if (!isRedirectStatus(response.status)) {
            return response;
        }

        const location = response.headers.get('Location');
        if (!location) {
            return response;
        }
        if (redirectCount >= maxRedirects) {
            const error = new Error('Too many redirects');
            error.status = 400;
            throw error;
        }

        const nextUrl = new URL(location, currentUrl);
        const nextValidation = validatePublicFetchUrl(nextUrl.toString());
        if (!nextValidation.ok) {
            const error = new Error(nextValidation.error);
            error.status = 400;
            throw error;
        }
        currentUrl = nextValidation.url.toString();
    }

    const error = new Error('Too many redirects');
    error.status = 400;
    throw error;
}

export function validatePublicNetworkUrl(value, options = {}) {
    // 历史入口：与订阅拉取同一套强校验（内网/元数据拦截，allowPrivate 可放行内网）。
    return validateSubscriptionUrl(value, options);
}

export function assertPublicFetchUrl(inputUrl) {
    const validation = validatePublicFetchUrl(inputUrl);
    if (!validation.ok) {
        const error = new Error(validation.error);
        error.status = 400;
        throw error;
    }
    return validation.url;
}

export function assertPublicNetworkUrl(inputUrl, options = {}) {
    const validation = validatePublicNetworkUrl(inputUrl, options);
    if (!validation.ok) {
        const error = new Error(validation.error);
        error.status = 400;
        throw error;
    }
    return validation.url;
}

function isRedirectStatus(status) {
    return [301, 302, 303, 307, 308].includes(status);
}

function normalizeHostname(hostname) {
    return String(hostname || '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
}

function isAllowedExternalHostname(hostname) {
    const normalized = normalizeHostname(hostname);
    return (
        normalized === 'raw.githubusercontent.com' ||
        normalized === 'github.com' ||
        normalized === 'gist.githubusercontent.com' ||
        normalized === 'api.github.com' ||
        normalized.endsWith('.githubusercontent.com') ||
        normalized.endsWith('.github.com') ||
        normalized.endsWith('.github.io')
    );
}

function isIpLiteral(hostname) {
    const normalized = normalizeHostname(hostname);
    return Boolean(parseIpv4(normalized)) || normalized.includes(':');
}

function isBlockedHostname(hostname) {
    const normalized = normalizeHostname(hostname);
    if (!normalized) return true;
    if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
    if (normalized === 'metadata.google.internal') return true;
    if (normalized.endsWith('.local') || normalized.endsWith('.internal')) return true;

    const ipv4 = parseIpv4(normalized);
    if (ipv4) return isBlockedIpv4(ipv4);

    if (normalized.includes(':')) return isBlockedIpv6(normalized);
    return false;
}

function parseIpv4(hostname) {
    const parts = hostname.split('.');
    if (parts.length !== 4) return null;
    const nums = parts.map((part) => {
        if (!/^\d+$/.test(part)) return NaN;
        return Number(part);
    });
    if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) return null;
    return nums;
}

function isBlockedIpv4(parts) {
    const [a, b] = parts;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

function isBlockedIpv6(hostname) {
    const hextets = parseIpv6(hostname);
    if (!hextets) return true;

    const [first, second] = hextets;
    if (hextets.every((part) => part === 0)) return true;
    if (hextets.slice(0, 7).every((part) => part === 0) && hextets[7] === 1) return true;

    // IANA special-purpose / non-global ranges. Public fetch should only allow
    // global IPv6 literals; GitHub allowlisted hostnames cover needed DNS use.
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if ((first & 0xffc0) === 0x0000) return true; // ::/10 incl. compatible/unspecified/loopback family
    if (first === 0x0064 && second === 0xff9b) return true; // 64:ff9b::/96 NAT64 well-known prefix
    if (first === 0x2001) return true; // 2001::/16 contains Teredo/docs/benchmark/special-use ranges
    if (first === 0x2002) return true; // 2002::/16 6to4 may embed private IPv4
    if (first === 0x3fff) return true; // 3fff::/20 documentation range (coarse block)

    const mapped = parseEmbeddedIpv4(hextets);
    return mapped ? isBlockedIpv4(mapped) : false;
}

function parseIpv6(value) {
    const input = String(value || '').toLowerCase();
    if (!/^[0-9a-f:.]+$/i.test(input)) return null;
    const [leftRaw, rightRaw, extra] = input.split('::');
    if (extra !== undefined) return null;

    const parseSide = (side) => {
        if (!side) return [];
        const parts = side.split(':');
        const output = [];
        for (const part of parts) {
            if (!part) return null;
            if (part.includes('.')) {
                const ipv4 = parseIpv4(part);
                if (!ipv4) return null;
                output.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
                continue;
            }
            if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
            output.push(parseInt(part, 16));
        }
        return output;
    };

    const left = parseSide(leftRaw);
    const right = parseSide(rightRaw || '');
    if (!left || !right) return null;
    const missing = input.includes('::') ? 8 - left.length - right.length : 0;
    if (missing < 0) return null;
    const hextets = input.includes('::') ? [...left, ...Array(missing).fill(0), ...right] : left;
    return hextets.length === 8 ? hextets : null;
}

function parseEmbeddedIpv4(hextets) {
    if (!Array.isArray(hextets) || hextets.length !== 8) return null;
    if (hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff) {
        return [
            (hextets[6] >> 8) & 255,
            hextets[6] & 255,
            (hextets[7] >> 8) & 255,
            hextets[7] & 255,
        ];
    }
    if (hextets.slice(0, 6).every((part) => part === 0)) {
        return [
            (hextets[6] >> 8) & 255,
            hextets[6] & 255,
            (hextets[7] >> 8) & 255,
            hextets[7] & 255,
        ];
    }
    return null;
}

/* ------------------------------------------------------------------ */
/* 上游订阅拉取 SSRF 防护（统一出口）                                    */
/*                                                                    */
/* Workers 限制说明：运行时没有 DNS 解析 API（无 dns.resolve），       */
/* 无法在 fetch 前拿到域名解析结果做校验；fetch 本身由 Cloudflare     */
/* 边缘发起，解析到内网的域名在边缘通常不可达，但不能作为保证。       */
/* 因此这里尽力而为：协议白名单、IP 字面量全段拦截、内网域名后缀/     */
/* 单标签主机名拦截、重定向逐跳复检、超时与响应大小上限。             */
/* 调用方可注入 options.resolveHost 做解析结果校验（测试/自托管时）。  */
/* ------------------------------------------------------------------ */

export const SUBSCRIPTION_FETCH_LIMITS = {
    // 单次上游请求（到响应头）的超时。配合重试上限 1 次，单机场最坏约 25s，
    // 避免慢/挂的上游把聚合刷新拖到客户端与 waitUntil 预算之外。
    timeoutMs: 12_000,
    maxRedirects: 5,
    // 单机场响应体上限：8MB 已可容纳上万节点。旧值 20MB 在并发 4 时光原始
    // buffer 就占 80MB，再加文本解码/base64 副本/解析对象，极易撞 128MB
    // isolate 内存上限触发 Worker 1102。
    maxBytes: 8 * 1024 * 1024,
    // 响应体读取截止时间：safeFetchSubscription 的超时只覆盖到响应头，
    // 慢速滴流的 body 必须另有 deadline，否则会无限占用并发槽位。
    bodyTimeoutMs: 20_000,
};

const METADATA_IPV4 = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200']);
const METADATA_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.google']);

/**
 * 主机分类：'metadata'（云元数据，永远拦截）| 'private'（内网/回环/保留，
 * allowPrivate 时放行）| 'public'。
 */
export function classifyHostname(hostname) {
    const normalized = normalizeHostname(hostname);
    if (!normalized) return 'private';
    if (METADATA_HOSTNAMES.has(normalized)) return 'metadata';
    if (METADATA_IPV4.has(normalized)) return 'metadata';
    if (normalized === 'fd00:ec2::254') return 'metadata';

    if (normalized === 'localhost' || normalized.endsWith('.localhost')) return 'private';
    if (normalized.endsWith('.local') || normalized.endsWith('.internal')) return 'private';
    if (normalized.endsWith('.home.arpa') || normalized.endsWith('.lan')) return 'private';

    const ipv4 = parseIpv4(normalized);
    if (ipv4) return isBlockedIpv4(ipv4) ? 'private' : 'public';
    if (normalized.includes(':')) return isBlockedIpv6(normalized) ? 'private' : 'public';

    // 单标签主机名（如 nas、router）只可能解析到内网。
    if (!normalized.includes('.')) return 'private';
    return 'public';
}

/**
 * 校验上游订阅 URL。
 * options.allowPrivate：settings.allowPrivateSubscriptionUrls，默认 false；
 * true 时放行内网地址，但云元数据地址仍拦截。
 */
export function validateSubscriptionUrl(value, options = {}) {
    let url;
    try {
        url = new URL(String(value || '').trim());
    } catch (_) {
        return {
            ok: false,
            error: 'Invalid or missing URL parameter. Must be a valid HTTP/HTTPS URL.',
        };
    }
    if (!ALLOWED_FETCH_PROTOCOLS.has(url.protocol)) {
        return { ok: false, error: 'Only HTTP/HTTPS URLs are allowed.' };
    }
    if (!url.hostname) {
        return { ok: false, error: 'URL host is required.' };
    }
    const classification = classifyHostname(url.hostname);
    if (classification === 'metadata') {
        return { ok: false, error: 'URL host is not allowed.' };
    }
    if (classification === 'private' && options.allowPrivate !== true) {
        return { ok: false, error: 'URL host is not allowed.' };
    }
    return { ok: true, url };
}

export function assertSubscriptionUrl(inputUrl, options = {}) {
    const validation = validateSubscriptionUrl(inputUrl, options);
    if (!validation.ok) {
        const error = new Error(validation.error);
        error.status = 400;
        error.code = 'SSRF_BLOCKED';
        throw error;
    }
    return validation.url;
}

/**
 * 带上限读取响应体，超过 maxBytes 抛错（防上游返回超大响应打爆内存）。
 * 返回 ArrayBuffer。
 */
export async function readResponseArrayBufferWithLimit(
    response,
    maxBytes = SUBSCRIPTION_FETCH_LIMITS.maxBytes,
    options = {}
) {
    const bodyTimeoutMs =
        typeof options === 'number'
            ? options
            : (options?.timeoutMs ?? SUBSCRIPTION_FETCH_LIMITS.bodyTimeoutMs);
    const tooLargeError = () => {
        const error = new Error('Response content too large');
        error.status = 413;
        error.code = 'RESPONSE_TOO_LARGE';
        return error;
    };
    const contentLength = Number(response?.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        try {
            await response.body?.cancel();
        } catch (_) {
            /* 忽略 */
        }
        throw tooLargeError();
    }
    if (!response?.body || typeof response.body.getReader !== 'function') {
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > maxBytes) {
            throw tooLargeError();
        }
        return buffer;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    const deadline = bodyTimeoutMs > 0 ? Date.now() + bodyTimeoutMs : Infinity;
    for (;;) {
        let readResult;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            try {
                await reader.cancel();
            } catch (_) {
                /* 忽略 */
            }
            const error = new Error('Response body read timeout');
            error.status = 504;
            error.code = 'RESPONSE_TIMEOUT';
            throw error;
        }
        if (Number.isFinite(deadline)) {
            let timer;
            try {
                readResult = await Promise.race([
                    reader.read(),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            const error = new Error('Response body read timeout');
                            error.status = 504;
                            error.code = 'RESPONSE_TIMEOUT';
                            reject(error);
                        }, remainingMs);
                    }),
                ]);
            } catch (error) {
                try {
                    await reader.cancel();
                } catch (_) {
                    /* 忽略 */
                }
                throw error;
            } finally {
                clearTimeout(timer);
            }
        } else {
            readResult = await reader.read();
        }
        const { done, value } = readResult;
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            try {
                await reader.cancel();
            } catch (_) {
                /* 忽略 */
            }
            throw tooLargeError();
        }
        chunks.push(value);
    }
    const buffer = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return buffer.buffer;
}

function mergeAbortSignals(signals) {
    const active = signals.filter(Boolean);
    if (active.length === 0) return undefined;
    if (active.length === 1) return active[0];
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
        return AbortSignal.any(active);
    }
    const controller = new AbortController();
    for (const signal of active) {
        if (signal.aborted) controller.abort(signal.reason);
        else
            signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    }
    return controller.signal;
}

/**
 * 拉取上游订阅的统一出口：SSRF 校验 + 重定向逐跳复检 + 超时 + 大小上限（Content-Length 预检，
 * 实际读取请配合 readResponseArrayBufferWithLimit）。
 * options: { allowPrivate, timeoutMs, maxRedirects, maxBytes, resolveHost }
 */
export async function safeFetchSubscription(inputUrl, init = {}, options = {}) {
    const timeoutMs = options.timeoutMs ?? SUBSCRIPTION_FETCH_LIMITS.timeoutMs;
    const maxRedirects = options.maxRedirects ?? SUBSCRIPTION_FETCH_LIMITS.maxRedirects;
    const maxBytes = options.maxBytes ?? SUBSCRIPTION_FETCH_LIMITS.maxBytes;

    let currentUrl = assertSubscriptionUrl(inputUrl, options).toString();
    let method = String(init.method || 'GET').toUpperCase();
    let body = init.body;
    const {
        cf,
        signal: callerSignal,
        redirect: _ignoredRedirect,
        headers: initHeaders,
        ...restInit
    } = init;
    const headers = new Headers(initHeaders || {});

    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
        // 可选的 DNS 结果校验（Workers 无解析 API，默认不注入；见文件头说明）。
        if (typeof options.resolveHost === 'function') {
            const hostname = new URL(currentUrl).hostname;
            if (!isIpLiteral(hostname)) {
                const addresses = await options.resolveHost(hostname);
                for (const address of addresses || []) {
                    const classification = classifyHostname(address);
                    if (
                        classification === 'metadata' ||
                        (classification === 'private' && options.allowPrivate !== true)
                    ) {
                        const error = new Error('URL host is not allowed.');
                        error.status = 400;
                        error.code = 'SSRF_BLOCKED';
                        throw error;
                    }
                }
            }
        }

        const timeoutController = new AbortController();
        const timeoutId =
            timeoutMs > 0 ? setTimeout(() => timeoutController.abort(), timeoutMs) : null;
        let response;
        try {
            // 保持旧 createTimeoutFetch 的契约：以 Request 对象调用 fetch，
            // cf 是 Workers 专有选项，只能走 fetch 第二参数，不能进 Request 构造器。
            const request = new Request(currentUrl, {
                ...restInit,
                method,
                headers,
                body: method === 'GET' || method === 'HEAD' ? undefined : body,
                redirect: 'manual',
                signal: mergeAbortSignals([callerSignal, timeoutController.signal]),
            });
            response = cf ? await fetch(request, { cf }) : await fetch(request);
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
        }

        if (!isRedirectStatus(response.status)) {
            const contentLength = Number(response.headers.get('content-length'));
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                const error = new Error('Response content too large');
                error.status = 413;
                error.code = 'RESPONSE_TOO_LARGE';
                throw error;
            }
            return response;
        }

        const location = response.headers.get('Location');
        if (!location) return response;
        if (redirectCount >= maxRedirects) {
            const error = new Error('Too many redirects');
            error.status = 400;
            throw error;
        }
        const nextUrl = new URL(location, currentUrl);
        // 逐跳复检：重定向到内网/元数据地址同样拦截。
        const validatedNext = assertSubscriptionUrl(nextUrl.toString(), options);
        // 跨源重定向不转发凭据头。
        if (validatedNext.origin !== new URL(currentUrl).origin) {
            headers.delete('Authorization');
            headers.delete('Cookie');
        }
        currentUrl = validatedNext.toString();
        if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && method === 'POST')
        ) {
            method = 'GET';
            body = undefined;
        }
        try {
            await response.body?.cancel();
        } catch (_) {
            /* 忽略 */
        }
    }

    const error = new Error('Too many redirects');
    error.status = 400;
    throw error;
}

/**
 * 自由文本日志脱敏：抹掉 URL 查询串与长 token 串，避免上游订阅地址进日志。
 */
export function redactLogText(value) {
    return String(value ?? '')
        .replace(/https?:\/\/[^\s'"]+/gi, (match) => redactUrl(match))
        .replace(/\b(token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
}
