/**
 * 安全基础工具：常量时间比较、PBKDF2 密码哈希、HMAC 签名。
 * 仅依赖 Web Crypto（Cloudflare Workers / Node 18+ 均可用）。
 */

/**
 * 历史兼容的密钥规范化：去 BOM/零宽字符、trim、去首尾引号。
 * 旧版登录对输入与存储值都做此处理，改掉会让存量密码（含首尾空格/引号）登不上，
 * 因此保留；新哈希也基于规范化后的密码计算，保证惰性迁移前后口径一致。
 */
export function normalizeSecret(value) {
    return String(value ?? '')
        .replace(/\uFEFF/g, '')
        .replace(/[\u200B-\u200D]/g, '')
        .trim()
        .replace(/^['"]|['"]$/g, '');
}

const encoder = new TextEncoder();

/**
 * 常量时间字符串比较。先把双方 SHA-256 成定长摘要再逐字节比较，
 * 避免长度差异直接短路泄露；摘要计算本身与内容无关地遍历全部字节。
 * 同步版本（FNV 式混合不可靠）不存在——这里用异步摘要，调用方需 await。
 */
export async function timingSafeEqual(a, b) {
    const [da, db] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(String(a ?? ''))),
        crypto.subtle.digest('SHA-256', encoder.encode(String(b ?? ''))),
    ]);
    const va = new Uint8Array(da);
    const vb = new Uint8Array(db);
    let diff = 0;
    for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
    return diff === 0;
}

/** 同步常量时间比较（定长化处理）：用于已是定长 hex/base64 的令牌场景。 */
export function timingSafeEqualSync(a, b) {
    const sa = String(a ?? '');
    const sb = String(b ?? '');
    const len = Math.max(sa.length, sb.length, 1);
    let diff = sa.length ^ sb.length;
    for (let i = 0; i < len; i++) {
        diff |=
            (sa.charCodeAt(i % Math.max(sa.length, 1)) || 0) ^
            (sb.charCodeAt(i % Math.max(sb.length, 1)) || 0);
    }
    return diff === 0;
}

export function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

export function base64ToBytes(base64) {
    const binary = atob(String(base64 || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

export function bytesToHex(bytes) {
    return Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

export function randomBytes(length) {
    return crypto.getRandomValues(new Uint8Array(length));
}

export function randomTokenHex(bytes = 32) {
    return bytesToHex(randomBytes(bytes));
}

/**
 * PBKDF2-HMAC-SHA256 迭代次数。
 * OWASP 对 PBKDF2-SHA256 的建议为 600k，但 Workers 免费版单请求 CPU 上限
 * 约 10ms（付费版可调高），600k 次在边缘会直接超限导致登录失败。
 * 取 100k 作为平衡点：单次派生在 Workers 上约数十毫秒级，
 * 且配合登录限速/锁定，在线爆破不可行；离线防护弱于 600k，
 * 因此哈希记录里保存 iterations，将来平台 CPU 放宽后可平滑调高并在登录时升级。
 */
export const PBKDF2_ITERATIONS = 100_000;
export const PASSWORD_HASH_ALGO = 'pbkdf2-sha256';
const SALT_BYTES = 16;
const HASH_BYTES = 32;

async function derivePbkdf2(password, saltBytes, iterations) {
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
        'deriveBits',
    ]);
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
        key,
        HASH_BYTES * 8
    );
    return new Uint8Array(bits);
}

/** 生成密码哈希记录（JSON 可序列化，存 SYSTEM_ADMIN_PASSWORD_HASH）。 */
export async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
    const salt = randomBytes(SALT_BYTES);
    const hash = await derivePbkdf2(String(password), salt, iterations);
    return {
        hashAlgo: PASSWORD_HASH_ALGO,
        iterations,
        salt: bytesToBase64(salt),
        hash: bytesToBase64(hash),
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
    };
}

export function parsePasswordHashRecord(raw) {
    if (!raw) return null;
    try {
        const record = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (
            record &&
            record.hashAlgo === PASSWORD_HASH_ALGO &&
            Number.isInteger(record.iterations) &&
            record.iterations >= 1 &&
            typeof record.salt === 'string' &&
            typeof record.hash === 'string'
        ) {
            return record;
        }
    } catch (_) {
        /* 损坏记录按不存在处理，调用方回退旧明文/默认逻辑，避免锁死 */
    }
    return null;
}

/** 校验密码与哈希记录，常量时间比较派生结果。 */
export async function verifyPasswordHash(password, record) {
    const parsed = parsePasswordHashRecord(record);
    if (!parsed) return false;
    try {
        const derived = await derivePbkdf2(
            String(password),
            base64ToBytes(parsed.salt),
            parsed.iterations
        );
        return timingSafeEqual(bytesToBase64(derived), parsed.hash);
    } catch (_) {
        return false;
    }
}

async function importHmacKey(secret, usages) {
    return crypto.subtle.importKey(
        'raw',
        encoder.encode(String(secret)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        usages
    );
}

/** HMAC-SHA256 hex 签名。 */
export async function hmacSignHex(secret, data) {
    const key = await importHmacKey(secret, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(String(data)));
    return bytesToHex(new Uint8Array(signature));
}

/** HMAC-SHA256 验签（WebCrypto verify 为常量时间）。 */
export async function hmacVerifyHex(secret, data, signatureHex) {
    try {
        const hex = String(signatureHex || '');
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return false;
        const sigBytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < hex.length; i += 2) {
            sigBytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
        }
        const key = await importHmacKey(secret, ['verify']);
        return await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(String(data)));
    } catch (_) {
        return false;
    }
}
