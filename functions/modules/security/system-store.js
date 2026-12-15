/**
 * 系统级 key（密码哈希、会话密钥/版本、登录限速计数等）的统一存储。
 *
 * 兼容策略（见 docs/MIGRATION.md）：
 * - 读：KV 优先（旧位置），KV 无值再读 D1 settings 表同名 key。
 *   这样纯 D1 部署能读到系统 key，KV→D1 迁移后未解绑 KV 也不会读到旧值之外的东西。
 * - 写：KV 与 D1 哪个绑定了就写哪个（双绑时双写镜像），至少一处成功即算成功。
 *   迁移后解绑 KV 时 D1 已有副本，不会密码回落默认 / 全员掉线。
 * - 删：两处都删（尽力而为）。
 * D1 侧复用既有 settings 表（key/value），只新增 key 名，不改表结构。
 */

import { ensureD1Schema } from '../../storage-adapter.js';

export const SYSTEM_KEYS = {
    ADMIN_PASSWORD: 'SYSTEM_ADMIN_PASSWORD',
    ADMIN_PASSWORD_HASH: 'SYSTEM_ADMIN_PASSWORD_HASH',
    ADMIN_PASSWORD_LEGACY_BACKUP: 'SYSTEM_ADMIN_PASSWORD_LEGACY_BACKUP',
    COOKIE_SECRET: 'SYSTEM_COOKIE_SECRET',
    SESSION_VERSION: 'SYSTEM_SESSION_VERSION',
};

/** KV→D1 迁移需要补搬的系统 key（旧版遗漏，迁移后解绑 KV 会丢密码/会话）。 */
export const SYSTEM_MIGRATION_KEYS = [
    SYSTEM_KEYS.ADMIN_PASSWORD,
    SYSTEM_KEYS.ADMIN_PASSWORD_HASH,
    SYSTEM_KEYS.ADMIN_PASSWORD_LEGACY_BACKUP,
    SYSTEM_KEYS.COOKIE_SECRET,
    SYSTEM_KEYS.SESSION_VERSION,
];

export function isStorageUnavailableError(error) {
    const message = String(error?.message || error || '').toLowerCase();
    return (
        message.includes('kv storage is paused') ||
        message.includes('storage is paused') ||
        message.includes('namespace is paused') ||
        message.includes('kv put() limit exceeded') ||
        message.includes('put() limit exceeded for the day')
    );
}

function getKv(env) {
    // 与旧版密码/密钥读取一致：只认 MISUB_KV，不做自动探测，避免指错 namespace。
    return env?.MISUB_KV || null;
}

async function d1Get(env, key) {
    if (!env?.MISUB_DB) return null;
    try {
        const row = await env.MISUB_DB.prepare('SELECT value FROM settings WHERE key = ?')
            .bind(key)
            .first();
        return row?.value ?? null;
    } catch (_) {
        // 表不存在（纯 D1 首次部署尚未建表）或读失败：按无值处理，
        // 写路径会负责建表。读失败不抛错，避免把可选的 D1 副本变成单点故障。
        return null;
    }
}

async function d1Put(env, key, value) {
    if (!env?.MISUB_DB) return false;
    const statement =
        'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)';
    try {
        await env.MISUB_DB.prepare(statement).bind(key, value).run();
        return true;
    } catch (error) {
        if (String(error?.message || '').includes('no such table')) {
            await ensureD1Schema(env.MISUB_DB);
            await env.MISUB_DB.prepare(statement).bind(key, value).run();
            return true;
        }
        throw error;
    }
}

async function d1Delete(env, key) {
    if (!env?.MISUB_DB) return false;
    try {
        await env.MISUB_DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * 读取系统 key（KV 优先，D1 兜底）。
 * options.failClosedOnKvError：KV 读取抛错时直接抛出（密码路径用，
 * 避免 KV 故障时误判「无密码」而回落默认 admin）；否则降级读 D1。
 */
export async function getSystemValue(env, key, options = {}) {
    const kv = getKv(env);
    if (kv) {
        try {
            const value = await kv.get(key);
            if (value !== null && value !== undefined && value !== '') return value;
        } catch (error) {
            if (options.failClosedOnKvError) throw error;
            if (isStorageUnavailableError(error)) {
                console.warn(`[Auth Storage] KV get skipped for ${key}: ${error.message}`);
            } else {
                console.warn(`[Auth Storage] KV get failed for ${key}: ${error?.message || error}`);
            }
        }
    }
    return d1Get(env, key);
}

/**
 * 写入系统 key。返回是否至少一处写入成功。
 * KV 写配额耗尽等不可用错误只告警（与旧版 safeKvPut 行为一致），不抛错；
 * 其它错误在无任何一处成功时抛出，供调用方决定是否阻断。
 */
export async function setSystemValue(env, key, value) {
    const kv = getKv(env);
    let succeeded = false;
    let lastError = null;

    if (kv) {
        try {
            await kv.put(key, value);
            succeeded = true;
        } catch (error) {
            lastError = error;
            if (isStorageUnavailableError(error)) {
                console.warn(`[Auth Storage] KV put skipped for ${key}: ${error.message}`);
            }
        }
    }
    if (env?.MISUB_DB) {
        try {
            if (await d1Put(env, key, value)) succeeded = true;
        } catch (error) {
            lastError = error;
            console.warn(`[Auth Storage] D1 put failed for ${key}: ${error?.message || error}`);
        }
    }
    if (!succeeded && lastError && !isStorageUnavailableError(lastError)) {
        throw lastError;
    }
    return succeeded;
}

/** 删除系统 key（KV + D1，尽力而为）。 */
export async function deleteSystemValue(env, key) {
    const kv = getKv(env);
    let deleted = false;
    if (kv) {
        try {
            await kv.delete(key);
            deleted = true;
        } catch (error) {
            console.warn(`[Auth Storage] KV delete failed for ${key}: ${error?.message || error}`);
        }
    }
    if (await d1Delete(env, key)) deleted = true;
    return deleted;
}

/** 是否有任何可持久化系统 key 的存储（KV 或 D1）。 */
export function hasSystemStorage(env) {
    return Boolean(getKv(env) || env?.MISUB_DB);
}
