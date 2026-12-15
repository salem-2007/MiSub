/**
 * 工具函数模块
 * 包含各种通用的辅助函数
 */

import {
    SYSTEM_KEYS,
    getSystemValue,
    setSystemValue,
    hasSystemStorage,
} from './security/system-store.js';
import {
    getEnvAdminPassword,
    getPasswordStatus,
    setAdminPasswordHash,
} from './security/password.js';
import { redactSensitiveObject } from './security-utils.js';
import { normalizeNodeInspectionSettings } from './inspection/inspection-settings.js';

/**
 * 计算数据的简单哈希值，用于检测变更
 * @param {any} data - 要计算哈希的数据
 * @returns {string} - 数据的哈希值
 */
export function calculateDataHash(data) {
    const jsonString = JSON.stringify(data, Object.keys(data).sort());
    let hash = 0;
    for (let i = 0; i < jsonString.length; i++) {
        const char = jsonString.charCodeAt(i);
        hash = (hash << 5) - hash + char;
        hash = hash & hash; // 转换为32位整数
    }
    return hash.toString();
}

/**
 * 检测数据是否发生变更
 * @param {any} oldData - 旧数据
 * @param {any} newData - 新数据
 * @returns {boolean} - 是否发生变更
 */
export function hasDataChanged(oldData, newData) {
    if (!oldData && !newData) return false;
    if (!oldData || !newData) return true;
    return calculateDataHash(oldData) !== calculateDataHash(newData);
}

/**
 * 获取 KV namespace。
 * 仅从 Cloudflare Pages 的 env 绑定读取。
 * @param {Object} env
 * @returns {Object|null}
 */
function getKV(env) {
    return env?.MISUB_KV || null;
}

/**
 * 读取运行时环境变量。
 * @param {Object} env
 * @param {string} key
 * @returns {string|undefined}
 */
function getRuntimeEnvValue(env, key) {
    const envValue = env?.[key];
    if (envValue !== undefined && envValue !== null && String(envValue).trim() !== '') {
        return String(envValue);
    }

    return undefined;
}

function isStorageUnavailableError(error) {
    const message = String(error?.message || error || '').toLowerCase();
    return (
        message.includes('kv storage is paused') ||
        message.includes('storage is paused') ||
        message.includes('namespace is paused') ||
        message.includes('kv put() limit exceeded') ||
        message.includes('put() limit exceeded for the day')
    );
}

async function safeKvGet(kv, key) {
    if (!kv) return null;
    try {
        return await kv.get(key);
    } catch (error) {
        if (isStorageUnavailableError(error)) {
            console.warn(`[Auth Storage] KV get skipped for ${key}: ${error.message}`);
            return null;
        }
        throw error;
    }
}

/**
 * 条件性写入KV存储，只在数据真正变更时写入
 * @param {Object} env - Cloudflare环境对象
 * @param {string} key - KV键名
 * @param {any} newData - 新数据
 * @param {any} oldData - 旧数据（可选）
 * @returns {Promise<boolean>} - 是否执行了写入操作
 */
export async function conditionalKVPut(env, key, newData, oldData = null) {
    const kv = getKV(env);
    // 如果没有提供旧数据，先从KV读取
    if (oldData === null) {
        try {
            oldData = await kv.get(key).then((r) => (r ? JSON.parse(r) : null));
        } catch (error) {
            // 读取失败时，为安全起见执行写入
            await kv.put(key, JSON.stringify(newData));
            return true;
        }
    }

    // 检测数据是否变更
    if (hasDataChanged(oldData, newData)) {
        await kv.put(key, JSON.stringify(newData));
        return true;
    } else {
        return false;
    }
}

/**
 * 获取或生成 Cookie 加密密钥
 * 优先顺序：已存密钥（KV 优先、D1 兜底）→ 环境变量 COOKIE_SECRET（采用后回写存储）
 * → 随机生成并尽力持久化。纯 D1 部署落 D1 settings 表 SYSTEM_COOKIE_SECRET。
 * 无任何存储且无环境变量时为临时密钥（重启后会话失效）。
 */
export async function getCookieSecret(env) {
    const stored = await getSystemValue(env, SYSTEM_KEYS.COOKIE_SECRET);
    if (stored) return stored;

    const runtimeCookieSecret = getRuntimeEnvValue(env, 'COOKIE_SECRET');
    if (runtimeCookieSecret) {
        if (hasSystemStorage(env)) {
            await setSystemValue(env, SYSTEM_KEYS.COOKIE_SECRET, runtimeCookieSecret).catch(
                () => false
            );
        }
        return runtimeCookieSecret;
    }

    const newSecret = crypto.randomUUID();
    if (hasSystemStorage(env)) {
        await setSystemValue(env, SYSTEM_KEYS.COOKIE_SECRET, newSecret).catch(() => false);
    }
    return newSecret;
}

/**
 * 获取管理员密码（兼容旧调用方）。
 * 注意：密码已哈希存储时无法还原明文，返回空字符串；新代码请用
 * security/password.js 的 verifyAdminPassword / getPasswordStatus。
 * 优先顺序：环境变量 ADMIN_PASSWORD → 旧明文 → 默认值 'admin'。
 */
export async function getAdminPassword(env) {
    const envPassword = getEnvAdminPassword(env);
    if (envPassword) return envPassword;

    const status = await getPasswordStatus(env);
    if (status.source === 'hash') return '';
    if (status.source === 'legacy') {
        const legacy = await getSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD, {
            failClosedOnKvError: true,
        });
        return legacy ? String(legacy).trim() : 'admin';
    }
    return 'admin';
}

/**
 * 获取认证相关调试信息（不返回任何敏感值）
 */
export async function getAuthDebugInfo(env) {
    const runtimeAdminPassword = getRuntimeEnvValue(env, 'ADMIN_PASSWORD');
    const runtimeCookieSecret = getRuntimeEnvValue(env, 'COOKIE_SECRET');
    const kv = getKV(env);

    const [passwordStatus, hasStoredCookieSecret, hasKvAdminPassword, hasKvCookieSecret] =
        await Promise.all([
            getPasswordStatus(env).catch(() => ({ source: 'unknown', isDefault: false })),
            getSystemValue(env, SYSTEM_KEYS.COOKIE_SECRET)
                .then(Boolean)
                .catch(() => false),
            kv
                ? safeKvGet(kv, SYSTEM_KEYS.ADMIN_PASSWORD)
                      .then(Boolean)
                      .catch(() => false)
                : Promise.resolve(false),
            kv
                ? safeKvGet(kv, SYSTEM_KEYS.COOKIE_SECRET)
                      .then(Boolean)
                      .catch(() => false)
                : Promise.resolve(false),
        ]);

    // 旧口径 source: env|kv|default；哈希来源映射为 kv 以免旧消费方误判，
    // 精确来源看 sourceDetail。
    const adminPasswordSource =
        passwordStatus.source === 'env'
            ? 'env'
            : passwordStatus.source === 'default'
              ? 'default'
              : 'kv';

    let cookieSecretSource = 'generated';
    if (runtimeCookieSecret && !hasStoredCookieSecret) {
        cookieSecretSource = 'env';
    } else if (hasStoredCookieSecret) {
        cookieSecretSource = hasKvCookieSecret ? 'kv' : 'd1';
    } else if (runtimeCookieSecret) {
        cookieSecretSource = 'env';
    }

    return {
        hasKv: !!kv,
        hasD1: !!env?.MISUB_DB,
        adminPassword: {
            source: adminPasswordSource,
            sourceDetail: passwordStatus.source,
            hasRuntime: !!runtimeAdminPassword,
            hasKvValue: hasKvAdminPassword,
            isDefaultFallback: passwordStatus.source === 'default',
        },
        cookieSecret: {
            source: cookieSecretSource,
            hasRuntime: !!runtimeCookieSecret,
            hasKvValue: hasKvCookieSecret,
            mayRegenerateWithoutKv: !hasSystemStorage(env) && !runtimeCookieSecret,
        },
    };
}

/**
 * 检查是否正在使用默认密码 admin（含用户主动改成 admin 的明文/环境变量情形）。
 */
export async function isUsingDefaultPassword(env) {
    const status = await getPasswordStatus(env);
    if (status.isDefault) return true;
    if (status.source === 'env') return getEnvAdminPassword(env) === 'admin';
    return false;
}

/**
 * 设置管理员密码（兼容旧调用方）：写 PBKDF2 哈希并清理明文/备份。
 * 完整改密流程（验旧密码、≥8 位、吊销会话）见 security/password.js
 * changeAdminPassword + api-handler handleUpdatePassword。
 */
export async function setAdminPassword(env, newPassword) {
    await setAdminPasswordHash(env, newPassword);
}

export { formatBytes } from '../../src/shared/utils.js';

/**
 * 检测字符串是否为有效的Base64格式
 * @param {string} str - 要检测的字符串
 * @returns {boolean} - 是否为有效Base64
 */
export function isValidBase64(str) {
    const cleanStr = str.replace(/\s/g, '');
    if (!cleanStr) return false;

    let normalized = cleanStr.replace(/-/g, '+').replace(/_/g, '/');
    const padding = normalized.length % 4;
    if (padding) {
        normalized += '='.repeat(4 - padding);
    }

    const base64Regex = /^[A-Za-z0-9+\/=]+$/;
    return base64Regex.test(normalized) && normalized.length > 20;
}

/**
 * 修复Clash配置中的WireGuard问题
 * @param {string} content - Clash配置内容
 * @returns {string} - 修复后的配置内容
 */
export function clashFix(content) {
    if (content.includes('wireguard') && !content.includes('remote-dns-resolve')) {
        let lines;
        if (content.includes('\r\n')) {
            lines = content.split('\r\n');
        } else {
            lines = content.split('\n');
        }

        let result = '';
        for (let line of lines) {
            if (line.includes('type: wireguard')) {
                const 备改内容 = `, mtu: 1280, udp: true`;
                const 正确内容 = `, mtu: 1280, remote-dns-resolve: true, udp: true`;
                result += line.replace(new RegExp(备改内容, 'g'), 正确内容) + '\n';
            } else {
                result += line + '\n';
            }
        }
        return result;
    }
    return content;
}

import { SYSTEM_CONSTANTS } from './config.js';

/**
 * 根据客户端类型确定合适的用户代理
 * @param {string} originalUserAgent - 原始用户代理字符串
 * @returns {string} - 处理后的用户代理字符串
 */
export function getProcessedUserAgent(originalUserAgent, url = '') {
    if (!originalUserAgent) return originalUserAgent;

    const rawUrl = typeof url === 'string' ? url : '';
    try {
        const parsedUrl = new URL(rawUrl);
        const params = parsedUrl.searchParams;
        if (params.has('clash') || params.get('target')?.toLowerCase() === 'clash') {
            return 'clash-verge/v2.4.3';
        }
    } catch {
        if (/[?&](?:clash(?:=|&|$)|target=clash(?:&|$))/i.test(rawUrl)) {
            return 'clash-verge/v2.4.3';
        }
    }

    // CF-Workers-SUB的精华策略：
    // 默认使用 v2rayN UA 获取订阅，绕过多数机场过滤同时保证获取完整节点。
    // 个别 Clash 专用链接（如 ?clash=2）会严格校验 UA，需要保留 Clash UA。
    return 'v2rayN/7.23';
}
/**
 * 名称前缀辅助函数
 * @param {string} link - 节点链接
 * @param {string} prefix - 前缀文本
 * @returns {string} 添加前缀后的链接
 */
export function prependNodeName(link, prefix) {
    if (!prefix) return link;
    const appendToFragment = (baseLink, namePrefix) => {
        const hashIndex = baseLink.lastIndexOf('#');
        const originalName =
            hashIndex !== -1 ? decodeURIComponent(baseLink.substring(hashIndex + 1)) : '';
        const base = hashIndex !== -1 ? baseLink.substring(0, hashIndex) : baseLink;
        if (originalName.startsWith(namePrefix)) {
            return baseLink;
        }
        const newName = originalName ? `${namePrefix} - ${originalName}` : namePrefix;
        return `${base}#${encodeURIComponent(newName)}`;
    };
    if (link.startsWith('vmess://')) {
        try {
            const base64Part = link.substring('vmess://'.length);
            const binaryString = atob(base64Part);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
                bytes[i] = binaryString.charCodeAt(i);
            }
            const jsonString = new TextDecoder('utf-8').decode(bytes);
            const nodeConfig = JSON.parse(jsonString);
            const originalPs = nodeConfig.ps || '';
            if (!originalPs.startsWith(prefix)) {
                nodeConfig.ps = originalPs ? `${prefix} - ${originalPs}` : prefix;
            }
            const newJsonString = JSON.stringify(nodeConfig);
            const newBase64Part = btoa(unescape(encodeURIComponent(newJsonString)));
            return 'vmess://' + newBase64Part;
        } catch (e) {
            console.error('为 vmess 节点添加名称前缀失败，将回退到通用方法。', e);
            return appendToFragment(link, prefix);
        }
    }
    return appendToFragment(link, prefix);
}

/**
 * 创建带超时的请求
 * @param {RequestInfo} input - 请求输入
 * @param {RequestInit} init - 请求初始化选项
 * @param {number} timeout - 超时时间（毫秒）
 * @returns {Promise<Response>} 响应
 */
export function createTimeoutFetch(input, init = {}, timeout = 10000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    // 分离 cf 选项：cf 是 Cloudflare Workers fetch 特有的选项，
    // 不属于标准 RequestInit，不应传入 Request 构造器。
    // 将其直接传给 fetch() 的第二参数，Cloudflare 环境正常生效，Node.js 环境安全忽略。
    const { cf, ...requestInit } = init;
    const request = new Request(input, {
        ...requestInit,
        signal: controller.signal,
    });
    const fetchPromise = cf ? fetch(request, { cf }) : fetch(request);

    return fetchPromise.finally(() => {
        clearTimeout(timeoutId);
    });
}

/**
 * 带重试机制的请求函数
 * @param {RequestInfo} input - 请求输入
 * @param {RequestInit} init - 请求初始化选项
 * @param {Object} options - 选项
 * @param {number} options.maxRetries - 最大重试次数
 * @param {number} options.timeout - 每次请求超时时间
 * @param {number} options.baseDelay - 基础延迟时间
 * @returns {Promise<Response>} 响应
 */
export async function retryFetch(input, init = {}, options = {}) {
    const { maxRetries = 3, timeout = 10000, baseDelay = 1000 } = options;

    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await createTimeoutFetch(input, init, timeout);
        } catch (error) {
            lastError = error;

            // 如果是最后一次尝试，直接抛出错误
            if (attempt === maxRetries) {
                throw error;
            }

            // 计算延迟时间（指数退避）
            const delay = baseDelay * Math.pow(2, attempt);
            console.warn(
                `[Retry] Request failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms:`,
                error.message
            );

            // 等待延迟
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }

    throw lastError;
}

/**
 * 安全的存储操作包装器
 * @param {Function} operation - 存储操作函数
 * @param {any} fallback - 操作失败时的默认返回值
 * @param {string} context - 操作上下文
 * @returns {Promise<any>} 操作结果
 */
export async function safeStorageOperation(operation, fallback = null, context = '') {
    try {
        return await operation();
    } catch (error) {
        console.error(`[Storage] ${context} failed:`, error);
        return fallback;
    }
}

/**
 * 通用日志函数
 * @param {string} level - 日志级别 (info, warn, error)
 * @param {string} message - 日志消息
 * @param {any} data - 附加数据
 */
export function log(level, message, data = null) {
    const timestamp = new Date().toISOString();
    const safeData = data === null ? null : redactSensitiveObject(data);
    const logEntry = {
        timestamp,
        level,
        message,
        data: safeData,
    };

    switch (level) {
        case 'info':
            console.info(`[${timestamp}] ${message}`, safeData);
            break;
        case 'warn':
            console.warn(`[${timestamp}] ${message}`, safeData);
            break;
        case 'error':
            console.error(`[${timestamp}] ${message}`, safeData);
            break;
        default:
            console.info(`[${timestamp}] ${message}`, safeData);
    }

    return logEntry;
}

/**
 * 获取回调令牌
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<string>} 回调令牌
 */
export async function getCallbackToken(env) {
    // 不再回落到硬编码公开密钥：用与会话相同的密钥来源（存储/环境变量/生成）。
    const secret = await getCookieSecret(env);
    const encoder = new TextEncoder();
    const keyData = encoder.encode(secret);
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        keyData,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const signature = await crypto.subtle.sign(
        'HMAC',
        cryptoKey,
        encoder.encode('callback-static-data')
    );
    return Array.from(new Uint8Array(signature))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 16);
}

/**
 * 处理配置的向后兼容性，确保新的前缀配置结构存在
 * @param {Object} config - 原始配置对象
 * @returns {Object} - 处理后的配置对象
 */
export function migrateConfigSettings(config) {
    const migratedConfig = { ...config };
    migratedConfig.nodeInspection = normalizeNodeInspectionSettings(config?.nodeInspection);

    // [Fix] 强制转换为布尔值，防止 KV 中存储了字符串"false"导致判断错误
    const toBoolean = (val) => {
        if (typeof val === 'string') {
            return val.toLowerCase() === 'true';
        }
        return !!val;
    };

    if (migratedConfig.hasOwnProperty('enableAccessLog')) {
        migratedConfig.enableAccessLog = toBoolean(migratedConfig.enableAccessLog);
    }
    if (migratedConfig.hasOwnProperty('enableTrafficNode')) {
        migratedConfig.enableTrafficNode = toBoolean(migratedConfig.enableTrafficNode);
    }
    // [Migration] 映射旧名到新名（如果新名不存在且旧名存在）
    if (
        !migratedConfig.hasOwnProperty('builtinSkipCertVerify') &&
        migratedConfig.hasOwnProperty('transformBackendScv')
    ) {
        migratedConfig.builtinSkipCertVerify = toBoolean(migratedConfig.transformBackendScv);
    }
    if (
        !migratedConfig.hasOwnProperty('builtinEnableUdp') &&
        migratedConfig.hasOwnProperty('transformBackendUdp')
    ) {
        migratedConfig.builtinEnableUdp = toBoolean(migratedConfig.transformBackendUdp);
    }

    if (migratedConfig.hasOwnProperty('builtinSkipCertVerify')) {
        migratedConfig.builtinSkipCertVerify = toBoolean(migratedConfig.builtinSkipCertVerify);
    }
    if (migratedConfig.hasOwnProperty('builtinEnableUdp')) {
        migratedConfig.builtinEnableUdp = toBoolean(migratedConfig.builtinEnableUdp);
    }
    if (migratedConfig.hasOwnProperty('builtinLoonSkipCertVerify')) {
        migratedConfig.builtinLoonSkipCertVerify = toBoolean(
            migratedConfig.builtinLoonSkipCertVerify
        );
    }

    return migratedConfig;
}

/**
 * 创建标准JSON响应
 * @param {Object} data - 响应数据
 * @param {number} status - HTTP状态码
 * @param {Object} headers - 额外的HTTP头
 * @returns {Response}
 */
export function createJsonResponse(data, status = 200, headers = {}) {
    const { 'Set-Cookie': setCookie, ...restHeaders } = headers || {};
    const response = new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ...restHeaders,
        },
    });
    // Set-Cookie 用 append 写入：多 Cookie 场景语义正确，
    // 且部分运行时/测试环境会剥离构造参数里的 Set-Cookie。
    if (setCookie) {
        for (const cookie of Array.isArray(setCookie) ? setCookie : [setCookie]) {
            response.headers.append('Set-Cookie', cookie);
        }
    }
    return response;
}

/**
 * 获取用于外部回调的基础 URL
 * @param {Object} env - Cloudflare环境对象
 * @param {URL} requestUrl - 当前请求 URL
 * @returns {URL} - 规范化后的基础 URL
 */
export function getPublicBaseUrl(env, requestUrl) {
    const configured = (env?.MISUB_CALLBACK_URL || env?.MISUB_PUBLIC_URL || '').trim();
    if (!configured) {
        return new URL(requestUrl.origin);
    }

    const hasProtocol = /^https?:\/\//i.test(configured);
    const normalized = hasProtocol ? configured : `https://${configured}`;
    const baseUrl = new URL(normalized);
    baseUrl.pathname = '';
    baseUrl.search = '';
    baseUrl.hash = '';
    return baseUrl;
}

/**
 * 自定义 API 错误类
 */
export class APIError extends Error {
    constructor(message, status = 500, code = 'INTERNAL_ERROR', details = null) {
        super(message);
        this.name = 'APIError';
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

/**
 * 转义HTML特殊字符，防止XSS和Telegram解析错误
 * @param {string} str - 需要转义的字符串
 * @returns {string} - 转义后的字符串
 */
export function escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

export const JSON_BODY_LIMITS = {
    auth: 16 * 1024,
    small: 128 * 1024,
    normal: 1024 * 1024,
    large: 5 * 1024 * 1024,
};

export class RequestBodyTooLargeError extends Error {
    constructor(limitBytes) {
        super(`Request JSON body too large (max ${limitBytes} bytes)`);
        this.name = 'RequestBodyTooLargeError';
        this.status = 413;
        this.code = 'REQUEST_BODY_TOO_LARGE';
    }
}

export async function readJsonWithLimit(request, limitBytes = JSON_BODY_LIMITS.normal) {
    const contentLength =
        request?.headers?.get?.('Content-Length') || request?.headers?.get?.('content-length');
    if (contentLength) {
        const declaredBytes = Number(contentLength);
        if (Number.isFinite(declaredBytes) && declaredBytes > limitBytes) {
            throw new RequestBodyTooLargeError(limitBytes);
        }
    }

    const text = await request.text();
    if (new TextEncoder().encode(text).length > limitBytes) {
        throw new RequestBodyTooLargeError(limitBytes);
    }
    return text ? JSON.parse(text) : {};
}

/**
 * 创建标准错误响应
 * @param {Error|string} error - 错误对象或错误消息
 * @param {number} status - HTTP状态码 (默认500)
 * @returns {Response}
 */
export function createErrorResponse(error, status = 500) {
    let message = 'Internal Server Error';
    let code = 'INTERNAL_ERROR';
    let details = null;

    if (error instanceof APIError) {
        status = error.status;
        message = error.message;
        code = error.code;
        details = error.details;
    } else if (error instanceof Error) {
        // 5xx 不把内部异常信息（可能含路径/堆栈/上游地址）回给客户端；
        // 4xx 的 Error 多为入参校验，保留其说明。详情只进服务端日志。
        if (status >= 500) {
            console.error('[API Error]', error?.message || error);
            message = 'Internal Server Error';
        } else {
            message = error.message;
        }
    } else if (typeof error === 'string') {
        message = error;
    }

    return createJsonResponse(
        {
            success: false,
            error: message,
            code,
            details,
        },
        status
    );
}

/**
 * 迁移旧版 profile ID，去除 'profile_' 前缀
 * 旧版 generateProfileId() 使用 generateId('profile') 生成带前缀的 ID，
 * 当前版本已修复为不加前缀，但数据库中可能存留旧数据。
 * @param {Array} profiles - 订阅组列表
 * @returns {boolean} 是否发生了迁移
 */
export function migrateProfileIds(profiles) {
    if (!Array.isArray(profiles)) return false;
    let migrated = false;
    for (const p of profiles) {
        if (p.id && p.id.startsWith('profile_')) {
            p.id = p.id.slice('profile_'.length);
            migrated = true;
        }
    }
    return migrated;
}

/**
 * 为存量订阅组补齐 linkId（= 原 id）
 *
 * 升级前对外链接形如 /{profileToken}/{id}。补齐 linkId 后主键不再直接参与路由，
 * 而旧链接因为 linkId 恰等于原 id 继续可用——真正做到“升级不断链”。
 * 幂等：已有 linkId 的组不会被覆盖（重置过的组必须保留新值）。
 * @param {Array} profiles - 订阅组列表
 * @returns {boolean} 是否发生了迁移
 */
export function migrateProfileLinkIds(profiles) {
    if (!Array.isArray(profiles)) return false;
    let migrated = false;
    for (const p of profiles) {
        if (p && p.id && !p.linkId) {
            p.linkId = p.id;
            migrated = true;
        }
    }
    return migrated;
}

/**
 * 安全的 UTF-8 到 Base64 编码 (替代已弃用的 unescape/encodeURIComponent 方案)
 */
export function base64EncodeUtf8(str) {
    if (!str) return '';
    try {
        const bytes = new TextEncoder().encode(str);
        const binString = Array.from(bytes, (b) => String.fromCharCode(b)).join('');
        return btoa(binString);
    } catch (e) {
        console.error('[Utils] base64EncodeUtf8 failed:', e);
        return '';
    }
}

/**
 * 安全的 Base64 到 UTF-8 解码
 */
export function base64DecodeUtf8(base64) {
    if (!base64) return '';
    try {
        const binString = atob(base64.replace(/-/g, '+').replace(/_/g, '/'));
        const bytes = Uint8Array.from(binString, (m) => m.charCodeAt(0));
        return new TextDecoder().decode(bytes);
    } catch (e) {
        console.error('[Utils] base64DecodeUtf8 failed:', e);
        return '';
    }
}
