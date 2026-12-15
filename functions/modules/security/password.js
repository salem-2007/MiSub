/**
 * 管理员密码：来源优先级与惰性哈希迁移（docs/MIGRATION.md §3）。
 *
 * 优先级：ADMIN_PASSWORD 环境变量 > SYSTEM_ADMIN_PASSWORD_HASH（PBKDF2）
 *         > SYSTEM_ADMIN_PASSWORD（旧明文）> 默认 admin。
 * - 环境变量为准：不写哈希、不覆盖，设置页改密明确拒绝。
 * - 旧明文校验通过后惰性升级：先备份明文到 SYSTEM_ADMIN_PASSWORD_LEGACY_BACKUP
 *   （回滚时写回 SYSTEM_ADMIN_PASSWORD 即可），再写哈希，确认成功后删明文。
 *   任一步失败不影响本次登录，下次登录重试。
 * - 默认 admin 保留可登录，但标记 securityWarning 强提示（不拒绝、不锁死）。
 */

import {
    normalizeSecret,
    timingSafeEqual,
    hashPassword,
    verifyPasswordHash,
    parsePasswordHashRecord,
} from './crypto-utils.js';
import {
    SYSTEM_KEYS,
    getSystemValue,
    setSystemValue,
    deleteSystemValue,
    hasSystemStorage,
} from './system-store.js';

export function getEnvAdminPassword(env) {
    const value = env?.ADMIN_PASSWORD;
    if (value !== undefined && value !== null && String(value).trim() !== '') {
        return String(value).trim();
    }
    return null;
}

async function readStoredPasswordState(env) {
    // 密码路径 fail-closed：KV 读故障时抛错，绝不误判为「无密码」回落 admin。
    const [hashRaw, legacyPlain] = await Promise.all([
        getSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD_HASH, { failClosedOnKvError: true }),
        getSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD, { failClosedOnKvError: true }),
    ]);
    return {
        hashRecord: parsePasswordHashRecord(hashRaw),
        legacyPlain: legacyPlain ? String(legacyPlain).trim() : null,
    };
}

/** 密码来源状态（不含任何敏感值），供设置页/安全状态接口使用。 */
export async function getPasswordStatus(env) {
    if (getEnvAdminPassword(env)) {
        return { source: 'env', isDefault: false, hasLegacyBackup: false };
    }
    const { hashRecord, legacyPlain } = await readStoredPasswordState(env);
    const backup = await getSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD_LEGACY_BACKUP).catch(
        () => null
    );
    if (hashRecord) return { source: 'hash', isDefault: false, hasLegacyBackup: Boolean(backup) };
    if (legacyPlain) {
        return {
            source: 'legacy',
            isDefault: normalizeSecret(legacyPlain) === 'admin',
            hasLegacyBackup: Boolean(backup),
        };
    }
    return { source: 'default', isDefault: true, hasLegacyBackup: Boolean(backup) };
}

/**
 * 校验管理员密码。
 * 返回 { ok, source: 'env'|'hash'|'legacy'|'default', isDefaultPassword }
 * isDefaultPassword 表示当前生效密码就是 admin（强提示用，含用户主动改成 admin 的情况）。
 */
export async function verifyAdminPassword(env, inputPassword) {
    const input = normalizeSecret(inputPassword);

    const envPassword = getEnvAdminPassword(env);
    if (envPassword) {
        const ok = await timingSafeEqual(input, normalizeSecret(envPassword));
        return { ok, source: 'env', isDefaultPassword: normalizeSecret(envPassword) === 'admin' };
    }

    const { hashRecord, legacyPlain } = await readStoredPasswordState(env);

    if (hashRecord) {
        const ok = await verifyPasswordHash(input, hashRecord);
        if (ok && legacyPlain) {
            // 升级未清理干净的残留明文：顺手补备份并删除（失败不影响登录）。
            void cleanupLegacyPlaintext(env, legacyPlain).catch(() => {});
        }
        return { ok, source: 'hash', isDefaultPassword: false };
    }

    if (legacyPlain) {
        const ok = await timingSafeEqual(input, normalizeSecret(legacyPlain));
        if (ok) {
            // 惰性升级：失败不影响本次登录。
            try {
                await upgradeLegacyPassword(env, legacyPlain);
            } catch (error) {
                console.warn(
                    `[Auth] Legacy password hash upgrade deferred: ${error?.message || error}`
                );
            }
        }
        return {
            ok,
            source: 'legacy',
            isDefaultPassword: normalizeSecret(legacyPlain) === 'admin',
        };
    }

    const ok = await timingSafeEqual(input, 'admin');
    return { ok, source: 'default', isDefaultPassword: true };
}

async function cleanupLegacyPlaintext(env, legacyPlain) {
    const existingBackup = await getSystemValue(
        env,
        SYSTEM_KEYS.ADMIN_PASSWORD_LEGACY_BACKUP
    ).catch(() => null);
    if (!existingBackup) {
        const backedUp = await setSystemValue(
            env,
            SYSTEM_KEYS.ADMIN_PASSWORD_LEGACY_BACKUP,
            JSON.stringify({
                value: legacyPlain,
                backedUpAt: new Date().toISOString(),
                schemaVersion: 1,
            })
        );
        if (!backedUp) return false;
    }
    return deleteSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD);
}

/**
 * 明文 → 哈希惰性升级。顺序：备份明文 → 写哈希 → 读回确认 → 删明文。
 * 备份或哈希任一写不进去就中止（明文保留，下次登录重试），绝不丢密码。
 */
export async function upgradeLegacyPassword(env, legacyPlain) {
    const plain = String(legacyPlain || '').trim();
    if (!plain || !hasSystemStorage(env)) return false;

    const backedUp = await setSystemValue(
        env,
        SYSTEM_KEYS.ADMIN_PASSWORD_LEGACY_BACKUP,
        JSON.stringify({
            value: plain,
            backedUpAt: new Date().toISOString(),
            schemaVersion: 1,
        })
    );
    if (!backedUp) return false;

    const record = await hashPassword(normalizeSecret(plain));
    const written = await setSystemValue(
        env,
        SYSTEM_KEYS.ADMIN_PASSWORD_HASH,
        JSON.stringify(record)
    );
    if (!written) return false;

    // 读回确认哈希可用后才删明文；确认失败保留明文，下次重试。
    const readBack = parsePasswordHashRecord(
        await getSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD_HASH)
    );
    if (!readBack || !(await verifyPasswordHash(normalizeSecret(plain), readBack))) {
        return false;
    }

    await deleteSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD);
    return true;
}

/**
 * 写入新密码哈希并清理明文/备份（不做旧密码校验、不吊销会话，
 * 完整改密流程见 changeAdminPassword）。环境变量管理时抛错说明原因。
 */
export async function setAdminPasswordHash(env, newPassword) {
    if (getEnvAdminPassword(env)) {
        throw new Error('当前部署通过环境变量 ADMIN_PASSWORD 设置密码，请在平台控制台修改该变量');
    }
    if (!hasSystemStorage(env)) {
        throw new Error(
            '当前部署未绑定 KV 或 D1，请在平台控制台通过环境变量 ADMIN_PASSWORD 修改密码'
        );
    }
    const record = await hashPassword(normalizeSecret(newPassword));
    const written = await setSystemValue(
        env,
        SYSTEM_KEYS.ADMIN_PASSWORD_HASH,
        JSON.stringify(record)
    );
    if (!written) {
        throw new Error('密码保存失败：存储不可用，请稍后重试');
    }
    await deleteSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD);
    await deleteSystemValue(env, SYSTEM_KEYS.ADMIN_PASSWORD_LEGACY_BACKUP);
    return true;
}

/**
 * 完整改密：强制验旧密码 + 新密码 ≥8 位 → 写哈希、删明文/备份。
 * 会话吊销由调用方在成功后 bump session version（见 session.js）。
 * 返回 { ok:true } 或 { ok:false, status, error }，错误信息可直接回前端。
 */
export async function changeAdminPassword(env, { currentPassword, newPassword } = {}) {
    if (getEnvAdminPassword(env)) {
        return {
            ok: false,
            status: 400,
            error: '当前部署通过环境变量 ADMIN_PASSWORD 设置密码，请在平台控制台修改该变量',
        };
    }
    if (typeof newPassword !== 'string' || normalizeSecret(newPassword).length < 8) {
        return { ok: false, status: 400, error: '新密码必须至少8位字符' };
    }
    if (typeof currentPassword !== 'string' || currentPassword === '') {
        return { ok: false, status: 400, error: '请输入当前密码' };
    }
    const verified = await verifyAdminPassword(env, currentPassword);
    if (!verified.ok) {
        return { ok: false, status: 401, error: '当前密码不正确' };
    }
    await setAdminPasswordHash(env, newPassword);
    return { ok: true };
}
