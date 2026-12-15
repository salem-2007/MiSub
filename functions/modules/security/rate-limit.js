/**
 * 登录失败限速/锁定：按 IP 计数，存 KV/D1 系统 key（新 key，只新增）。
 * 策略：15 分钟窗口内连续失败 ≥5 次锁定，锁定时长随失败次数翻倍
 * （60s 起，上限 15 分钟）；成功登录清零。无存储或存储故障时退化为
 * 进程内内存计数（单 isolate 内有效，聊胜于无，不阻断正常登录）。
 */

import {
    getSystemValue,
    setSystemValue,
    deleteSystemValue,
    hasSystemStorage,
} from './system-store.js';

export const LOGIN_RATE_LIMIT = {
    maxFailures: 5,
    windowMs: 15 * 60 * 1000,
    baseLockMs: 60 * 1000,
    maxLockMs: 15 * 60 * 1000,
};

const memoryStore = new Map();

export function getClientIp(request) {
    const cfIp = request?.headers?.get?.('CF-Connecting-IP');
    if (cfIp) return cfIp.trim();
    const forwarded = request?.headers?.get?.('X-Forwarded-For');
    if (forwarded) return forwarded.split(',')[0].trim();
    const realIp = request?.headers?.get?.('X-Real-IP');
    if (realIp) return realIp.trim();
    return 'unknown';
}

async function rateLimitKey(ip) {
    // IP 只以哈希形式落存储，避免把访客 IP 明文长期留在 KV/D1。
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(ip)));
    const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 32);
    return `SYSTEM_LOGIN_RATE:${hex}`;
}

function normalizeRecord(raw, now) {
    let record = null;
    try {
        record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (_) {
        record = null;
    }
    if (!record || typeof record !== 'object') {
        return { failures: 0, lockedUntil: 0, lastFailureAt: 0 };
    }
    const failures = Number(record.failures) || 0;
    const lockedUntil = Number(record.lockedUntil) || 0;
    const lastFailureAt = Number(record.lastFailureAt) || 0;
    // 窗口外且未锁定的旧计数作废。
    if (lockedUntil <= now && now - lastFailureAt > LOGIN_RATE_LIMIT.windowMs) {
        return { failures: 0, lockedUntil: 0, lastFailureAt: 0 };
    }
    return { failures, lockedUntil, lastFailureAt };
}

async function readRecord(env, key, now) {
    if (hasSystemStorage(env)) {
        // 有持久存储时以存储为准，内存计数只作无存储部署的兜底，
        // 避免不同存储实例之间串扰计数。
        try {
            const raw = await getSystemValue(env, key);
            return normalizeRecord(raw, now);
        } catch (_) {
            return normalizeRecord(null, now);
        }
    }
    return normalizeRecord(memoryStore.get(key), now);
}

async function writeRecord(env, key, record) {
    if (!hasSystemStorage(env)) memoryStore.set(key, record);
    if (hasSystemStorage(env)) {
        try {
            await setSystemValue(env, key, JSON.stringify(record));
        } catch (_) {
            /* 内存计数兜底，不阻断登录流程 */
        }
    }
}

/** 检查当前 IP 是否处于锁定。返回 { locked, retryAfterSeconds, failures } */
export async function checkLoginRateLimit(request, env, now = Date.now()) {
    const key = await rateLimitKey(getClientIp(request));
    const record = await readRecord(env, key, now);
    if (record.lockedUntil > now) {
        return {
            locked: true,
            retryAfterSeconds: Math.ceil((record.lockedUntil - now) / 1000),
            failures: record.failures,
        };
    }
    return { locked: false, retryAfterSeconds: 0, failures: record.failures };
}

/** 记录一次失败；返回 { failures, locked, retryAfterSeconds, delayMs } */
export async function recordLoginFailure(request, env, now = Date.now()) {
    const key = await rateLimitKey(getClientIp(request));
    const record = await readRecord(env, key, now);
    record.failures += 1;
    record.lastFailureAt = now;
    if (record.failures >= LOGIN_RATE_LIMIT.maxFailures) {
        const exponent = record.failures - LOGIN_RATE_LIMIT.maxFailures;
        const lockMs = Math.min(
            LOGIN_RATE_LIMIT.maxLockMs,
            LOGIN_RATE_LIMIT.baseLockMs * 2 ** exponent
        );
        record.lockedUntil = now + lockMs;
    }
    await writeRecord(env, key, record);
    return {
        failures: record.failures,
        locked: record.lockedUntil > now,
        retryAfterSeconds:
            record.lockedUntil > now ? Math.ceil((record.lockedUntil - now) / 1000) : 0,
        // 递增延迟：每次失败多等 100ms，上限 1s，抬高在线爆破成本。
        delayMs: Math.min(1000, record.failures * 100),
    };
}

/** 登录成功清零。 */
export async function clearLoginFailures(request, env) {
    const key = await rateLimitKey(getClientIp(request));
    memoryStore.delete(key);
    if (hasSystemStorage(env)) {
        try {
            await deleteSystemValue(env, key);
        } catch (_) {
            /* 忽略 */
        }
    }
}

/**
 * 通用公开接口限速（留言板、公开预览等）：固定窗口计数。
 * 返回 { allowed, retryAfterSeconds }。
 */
export async function checkAndRecordRateLimit(
    request,
    env,
    { prefix = 'public', limit = 30, windowMs = 60 * 1000 } = {},
    now = Date.now()
) {
    const ipKey = await rateLimitKey(getClientIp(request));
    const key = `SYSTEM_RATE:${prefix}:${ipKey.split(':')[1]}`;
    let record = { count: 0, windowStart: now };
    if (hasSystemStorage(env)) {
        try {
            const raw = await getSystemValue(env, key);
            if (raw) record = { ...record, ...JSON.parse(raw) };
        } catch (_) {
            /* 按新窗口处理 */
        }
    } else {
        record = { ...record, ...(memoryStore.get(key) || {}) };
    }
    if (now - (Number(record.windowStart) || 0) >= windowMs) {
        record = { count: 0, windowStart: now };
    }
    record.count = (Number(record.count) || 0) + 1;
    if (hasSystemStorage(env)) {
        try {
            await setSystemValue(env, key, JSON.stringify(record));
        } catch (_) {
            /* 限速存储失败不阻断业务 */
        }
    } else {
        memoryStore.set(key, record);
    }
    if (record.count > limit) {
        return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((record.windowStart + windowMs - now) / 1000)),
        };
    }
    return { allowed: true, retryAfterSeconds: 0 };
}
