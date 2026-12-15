/**
 * 会话令牌与吊销。
 *
 * 新格式：{version}.{issuedAtMs}.{originalIssuedAtMs}.{hmac}
 *   - version 对应 SYSTEM_SESSION_VERSION；改密/注销所有设备时 +1，旧令牌全失效。
 *   - issuedAtMs 为本次签发时间（滑动续期时刷新），originalIssuedAtMs 为最初登录时间，
 *     用于绝对上限：无论多活跃，距最初登录超过 SESSION_ABSOLUTE_DURATION 必须重登。
 *     （任务书写的 {version}.{ts}.{hmac} 三段无法同时表达滑动与绝对上限，故加一段；
 *       三段版本令牌仍可校验，original 视为 ts。）
 * 旧格式：{ts}.{hmac}（v2.8.0 及以前）过渡期可校验，但仅当 session version
 *   从未 bump（=1）时有效；一旦改密/注销所有设备，旧格式令牌一并失效。
 */

import { COOKIE_NAME, SESSION_DURATION, SESSION_RENEW_THRESHOLD } from '../config.js';
import { hmacSignHex, hmacVerifyHex } from './crypto-utils.js';
import { SYSTEM_KEYS, getSystemValue, setSystemValue } from './system-store.js';

/** 绝对会话上限：90 天。滑动续期（30 天闲置超时）不能突破它。 */
export const SESSION_ABSOLUTE_DURATION = 90 * 24 * 60 * 60 * 1000;

export async function getSessionVersion(env) {
    try {
        const raw = await getSystemValue(env, SYSTEM_KEYS.SESSION_VERSION);
        const version = parseInt(raw, 10);
        return Number.isInteger(version) && version >= 1 ? version : 1;
    } catch (_) {
        return 1;
    }
}

/** 吊销全部已有会话（改密 / 注销所有设备）。返回新版本号。 */
export async function bumpSessionVersion(env) {
    const next = (await getSessionVersion(env)) + 1;
    await setSystemValue(env, SYSTEM_KEYS.SESSION_VERSION, String(next));
    return next;
}

export async function createSessionToken(
    secret,
    version,
    now = Date.now(),
    originalIssuedAt = null
) {
    const original = originalIssuedAt || now;
    const payload = `${version}.${now}.${original}`;
    return `${payload}.${await hmacSignHex(secret, payload)}`;
}

/**
 * 校验会话令牌。返回 null（无效）或
 * { version, issuedAt, originalIssuedAt, legacy, ageMs, absoluteAgeMs, shouldRenew }
 */
export async function inspectSessionToken(secret, token, currentVersion, now = Date.now()) {
    if (!secret || !token) return { ok: false, reason: 'invalid' };
    const parts = String(token).split('.');

    let version;
    let issuedAt;
    let originalIssuedAt;
    let legacy = false;

    if (parts.length === 2) {
        // 旧格式 {ts}.{hmac}
        legacy = true;
        version = 1;
        issuedAt = parseInt(parts[0], 10);
        originalIssuedAt = issuedAt;
        if (!(await hmacVerifyHex(secret, parts[0], parts[1])))
            return { ok: false, reason: 'invalid_signature_or_secret' };
        // 已 bump 过版本（改密/注销所有设备）后，旧格式令牌不再接受。
        if (currentVersion > 1) return { ok: false, reason: 'revoked' };
    } else if (parts.length === 3 || parts.length === 4) {
        version = parseInt(parts[0], 10);
        issuedAt = parseInt(parts[1], 10);
        originalIssuedAt = parts.length === 4 ? parseInt(parts[2], 10) : issuedAt;
        const payload = parts.slice(0, -1).join('.');
        if (!(await hmacVerifyHex(secret, payload, parts[parts.length - 1])))
            return { ok: false, reason: 'invalid_signature_or_secret' };
        if (!Number.isInteger(version) || version !== currentVersion)
            return { ok: false, reason: 'revoked' };
    } else {
        return { ok: false, reason: 'invalid' };
    }

    if (!Number.isFinite(issuedAt) || !Number.isFinite(originalIssuedAt))
        return { ok: false, reason: 'invalid_timestamp' };
    // 容忍少量时钟偏差，拒绝明显来自未来的令牌。
    if (issuedAt > now + 5 * 60 * 1000 || originalIssuedAt > issuedAt + 5 * 60 * 1000)
        return { ok: false, reason: 'invalid_timestamp' };

    const ageMs = now - issuedAt;
    const absoluteAgeMs = now - originalIssuedAt;
    if (ageMs >= SESSION_DURATION || absoluteAgeMs >= SESSION_ABSOLUTE_DURATION)
        return {
            ok: false,
            reason: 'expired',
            version,
            issuedAt,
            originalIssuedAt,
            legacy,
            ageMs,
            absoluteAgeMs,
        };

    return {
        ok: true,
        reason: 'ok',
        version,
        issuedAt,
        originalIssuedAt,
        legacy,
        ageMs,
        absoluteAgeMs,
        // 按阈值滑动续期（旧格式令牌续期时换成新格式），临近绝对上限不再续。
        shouldRenew:
            ageMs >= SESSION_RENEW_THRESHOLD &&
            absoluteAgeMs < SESSION_ABSOLUTE_DURATION - SESSION_RENEW_THRESHOLD,
    };
}

export function buildSessionCookie(token, requestUrl) {
    const isSecure = String(requestUrl || '').startsWith('https');
    return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; ${isSecure ? 'Secure;' : ''} SameSite=Lax; Max-Age=${SESSION_DURATION / 1000}`;
}

export function buildClearSessionCookie(requestUrl) {
    const isSecure = String(requestUrl || '').startsWith('https');
    return `${COOKIE_NAME}=; Path=/; HttpOnly; ${isSecure ? 'Secure;' : ''} SameSite=Strict; Max-Age=0`;
}

export function extractSessionToken(request) {
    const cookieHeader = request?.headers?.get?.('Cookie') || '';
    const matched = cookieHeader
        .split(';')
        .map((c) => c.trim())
        .filter((c) => c.startsWith(`${COOKIE_NAME}=`));
    if (matched.length === 0)
        return { token: null, count: 0, cookieHeaderPresent: cookieHeader.length > 0 };
    const raw = matched[matched.length - 1].slice(COOKIE_NAME.length + 1);
    let token = raw;
    try {
        token = decodeURIComponent(raw);
    } catch (_) {
        /* 保持原样 */
    }
    token = String(token || '').replace(/^"|"$/g, '');
    return { token: token || null, count: matched.length, cookieHeaderPresent: true };
}

/** 校验会话令牌，无效返回 null（inspectSessionToken 的简版）。 */
export async function verifySessionToken(secret, token, currentVersion, now = Date.now()) {
    const result = await inspectSessionToken(secret, token, currentVersion, now);
    return result.ok ? result : null;
}
