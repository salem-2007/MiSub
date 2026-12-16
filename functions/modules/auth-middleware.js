/**
 * 认证中间件模块
 * 处理用户认证和会话管理。
 * 密码校验见 security/password.js（PBKDF2 惰性迁移），
 * 会话令牌/吊销见 security/session.js，登录限速见 security/rate-limit.js。
 */

import { COOKIE_NAME, SESSION_DURATION } from './config.js';
import {
    getCookieSecret,
    getAuthDebugInfo,
    JSON_BODY_LIMITS,
    RequestBodyTooLargeError,
    readJsonWithLimit,
} from './utils.js';
import { StorageFactory } from '../storage-adapter.js';
import { normalizeSecret, hmacSignHex, hmacVerifyHex } from './security/crypto-utils.js';
import { verifyAdminPassword } from './security/password.js';
import {
    getSessionVersion,
    bumpSessionVersion,
    createSessionToken,
    inspectSessionToken,
    buildSessionCookie,
    buildClearSessionCookie,
    extractSessionToken,
} from './security/session.js';
import {
    checkLoginRateLimit,
    recordLoginFailure,
    clearLoginFailures,
} from './security/rate-limit.js';

function buildRequestMeta(request, env) {
    return {
        url: request?.url,
        method: request?.method,
        contentType: request?.headers?.get('Content-Type'),
        contentLength: request?.headers?.get('Content-Length'),
        userAgent: request?.headers?.get('User-Agent'),
        origin: request?.headers?.get('Origin'),
        referer: request?.headers?.get('Referer'),
        cfRay: request?.headers?.get('CF-Ray'),
        hasKv: !!StorageFactory.resolveKV(env),
        hasD1: !!env?.MISUB_DB,
    };
}

/**
 * 创建 HMAC 签名的令牌（通用工具，旧格式 {data}.{hmac}）。
 * 会话令牌请用 security/session.js 的 createSessionToken。
 */
export async function createSignedToken(key, data) {
    if (!key || !data) throw new Error('Key and data are required for signing.');
    return `${data}.${await hmacSignHex(key, data)}`;
}

/**
 * 验证 HMAC 签名令牌（通用工具）。
 * @returns {Promise<string|null>} 验证成功返回数据，失败返回 null
 */
export async function verifySignedToken(key, token) {
    if (!key || !token) return null;
    const parts = String(token).split('.');
    if (parts.length < 2) return null;
    const data = parts.slice(0, -1).join('.');
    const signature = parts[parts.length - 1];
    return (await hmacVerifyHex(key, data, signature)) ? data : null;
}

/**
 * 获取认证会话调试信息（不包含敏感值）
 */
export async function getAuthSessionDiagnostic(request, env) {
    const result = {
        isAuthenticated: false,
        reason: 'unknown',
        cookieHeaderPresent: false,
        authSessionCookieCount: 0,
        token: {
            exists: false,
            decodeMode: 'none',
            length: 0,
            partCount: 0,
        },
        verify: {
            success: false,
            hasTimestamp: false,
            isExpired: null,
            sessionAgeMs: null,
        },
        shouldRenew: false,
        session: null,
    };

    const secret = await getCookieSecret(env);
    if (!secret) {
        result.reason = 'no_secret';
        return result;
    }

    const { token, count, cookieHeaderPresent } = extractSessionToken(request);
    result.cookieHeaderPresent = cookieHeaderPresent;
    result.authSessionCookieCount = count;
    result.token.decodeMode = token ? 'decodeURIComponent' : 'none';
    if (!token) {
        result.reason = count === 0 ? 'no_cookie' : 'empty_token';
        return result;
    }
    result.token.exists = true;
    result.token.length = token.length;
    result.token.partCount = token.split('.').length;

    const currentVersion = await getSessionVersion(env);
    const inspected = await inspectSessionToken(secret, token, currentVersion);
    result.verify.hasTimestamp = Number.isFinite(inspected.issuedAt);
    result.verify.sessionAgeMs = Number.isFinite(inspected.ageMs) ? inspected.ageMs : null;
    result.verify.isExpired = inspected.reason === 'expired' ? true : inspected.ok ? false : null;

    if (!inspected.ok) {
        result.reason = inspected.reason || 'invalid_signature_or_secret';
        return result;
    }

    result.verify.success = true;
    result.isAuthenticated = true;
    result.shouldRenew = inspected.shouldRenew;
    result.reason = 'ok';
    result.session = {
        version: inspected.version,
        issuedAt: inspected.issuedAt,
        originalIssuedAt: inspected.originalIssuedAt,
        legacy: inspected.legacy,
    };
    return result;
}

/**
 * 滑动续期：会话年龄达到阈值时重签（保留最初登录时间，绝对上限 90 天）。
 * 旧格式令牌续期时自动换成新格式。
 */
export async function renewAuthSession(request, env, response, diagnostic = null) {
    const authDiagnostic = diagnostic || (await getAuthSessionDiagnostic(request, env));
    if (!authDiagnostic?.isAuthenticated || !authDiagnostic.shouldRenew) {
        return response;
    }

    const secret = await getCookieSecret(env);
    if (!secret) return response;

    const version = await getSessionVersion(env);
    const token = await createSessionToken(
        secret,
        version,
        Date.now(),
        authDiagnostic.session?.originalIssuedAt || null
    );
    const renewedResponse = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
    });
    renewedResponse.headers.append('Set-Cookie', buildSessionCookie(token, request.url));
    return renewedResponse;
}

/**
 * 获取登录密码诊断信息（不返回明文密码；仅诊断开关开启时可达）
 */
export async function getLoginPasswordDiagnostic(request, env) {
    const debugInfo = await getAuthDebugInfo(env);
    const result = {
        success: false,
        matched: false,
        reason: 'unknown',
        runtime: {
            adminPasswordSource: debugInfo?.adminPassword?.source || 'unknown',
        },
        input: {
            provided: false,
            normalizedLength: 0,
        },
        // 不再回传期望密码长度，避免给爆破提供信息。
        expected: {
            normalizedLength: 0,
        },
    };

    let payload;
    try {
        payload = await readJsonWithLimit(request, JSON_BODY_LIMITS.auth);
    } catch (_) {
        result.reason = 'invalid_json';
        return result;
    }

    result.input.provided = typeof payload?.password === 'string';
    result.input.normalizedLength = normalizeSecret(payload?.password).length;
    if (!result.input.provided) {
        result.reason = 'missing_password';
        return result;
    }

    const verified = await verifyAdminPassword(env, payload.password);
    result.matched = verified.ok;
    result.success = true;
    result.reason = verified.ok ? 'matched' : 'mismatch';
    return result;
}

/**
 * 认证中间件 - 检查用户是否已登录
 */
export async function authMiddleware(request, env) {
    // 无会话 cookie 直接判未登录：旧实现先读存储取 cookie secret
    // 再发现没 cookie，公开/订阅流量每请求白付一次 KV/D1 读。
    if (!extractSessionToken(request).token) return false;
    const logMeta = buildRequestMeta(request, env);
    try {
        const diagnostic = await getAuthSessionDiagnostic(request, env);
        return diagnostic.isAuthenticated;
    } catch (e) {
        console.error('[Auth] 鉴权失败', { ...logMeta, error: e?.message });
        return false;
    }
}

/** 签发新会话并构造 Set-Cookie（登录/OAuth/改密共用）。 */
export async function issueSessionCookie(request, env) {
    const secret = await getCookieSecret(env);
    const version = await getSessionVersion(env);
    const token = await createSessionToken(secret, version);
    return buildSessionCookie(token, request?.url);
}

/**
 * 处理用户登录：限速锁定 → 常量时间/哈希校验 → 签发会话。
 * 失败统一提示「密码错误」，不区分来源；锁定返回 429 + Retry-After。
 */
export async function handleLogin(request, env) {
    if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
    }

    const logMeta = buildRequestMeta(request, env);
    let payload;
    try {
        payload = await readJsonWithLimit(request, JSON_BODY_LIMITS.auth);
    } catch (e) {
        console.error('[API Error /login] Request body parse failed', {
            ...logMeta,
            error: e?.message,
        });
        if (e instanceof RequestBodyTooLargeError) {
            return new Response(JSON.stringify({ error: e.message }), {
                status: e.status,
                headers: { 'Content-Type': 'application/json' },
            });
        }
        return new Response(JSON.stringify({ error: '请求体解析失败' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
        });
    }

    try {
        const rateLimit = await checkLoginRateLimit(request, env);
        if (rateLimit.locked) {
            return new Response(
                JSON.stringify({
                    error: '登录尝试过于频繁，请稍后再试',
                    code: 'login_rate_limited',
                    retryAfterSeconds: rateLimit.retryAfterSeconds,
                }),
                {
                    status: 429,
                    headers: {
                        'Content-Type': 'application/json',
                        'Retry-After': String(rateLimit.retryAfterSeconds),
                    },
                }
            );
        }

        const { password } = payload || {};
        const verified =
            typeof password === 'string'
                ? await verifyAdminPassword(env, password)
                : { ok: false, isDefaultPassword: false };

        if (!verified.ok) {
            const failure = await recordLoginFailure(request, env);
            if (failure.delayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, failure.delayMs));
            }
            return new Response(JSON.stringify({ error: '密码错误' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
            });
        }

        await clearLoginFailures(request, env);
        const cookieString = await issueSessionCookie(request, env);
        const responseBody = { success: true };
        if (verified.isDefaultPassword) {
            responseBody.securityWarning = {
                type: 'default_admin_password',
                shouldChangePassword: true,
                message: '当前正在使用默认管理员密码 admin，请登录后立即修改。',
            };
        }
        const response = new Response(JSON.stringify(responseBody), {
            headers: { 'Content-Type': 'application/json' },
        });
        response.headers.append('Set-Cookie', cookieString);
        return response;
    } catch (e) {
        console.error('[API Error /login] Login handler failed', { ...logMeta, error: e?.message });
        return new Response(JSON.stringify({ error: '登录处理失败' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
        });
    }
}

/**
 * 处理用户登出（仅清当前浏览器 Cookie；吊销全部设备见 handleLogoutAll）
 */
export async function handleLogout(request) {
    const response = new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
    });
    response.headers.append('Set-Cookie', buildClearSessionCookie(request?.url));
    return response;
}

/**
 * 注销所有设备：session version +1，全部已有令牌（含旧格式）立即失效。
 * 需登录（api-router 保证）；当前浏览器 Cookie 一并清除，需重新登录。
 */
export async function handleLogoutAll(request, env) {
    if (request.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
            status: 405,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    await bumpSessionVersion(env);
    const response = new Response(
        JSON.stringify({ success: true, message: '已注销所有设备，请重新登录' }),
        { headers: { 'Content-Type': 'application/json' } }
    );
    response.headers.append('Set-Cookie', buildClearSessionCookie(request?.url));
    return response;
}

export function createUnauthorizedResponse(message = 'Unauthorized') {
    return new Response(JSON.stringify({ error: message }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
    });
}

export { COOKIE_NAME, SESSION_DURATION };
