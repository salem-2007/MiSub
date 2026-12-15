import { createExternalError, getExternalApiSettings } from './external-api-utils.js';
import { timingSafeEqual } from './security/crypto-utils.js';

export async function authenticateExternalApiRequest(request, env, storageAdapter = null) {
    const settings = await getExternalApiSettings(env, storageAdapter);
    if (settings.enabled !== true) {
        return {
            ok: false,
            response: createExternalError('forbidden', 'External API is disabled', 403),
        };
    }

    const authorization = request.headers.get('Authorization') || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        return {
            ok: false,
            response: createExternalError('unauthorized', 'Invalid or missing bearer token', 401),
        };
    }

    const token = match[1].trim();
    const tokens = Array.isArray(settings.tokens) ? settings.tokens : [];
    // 常量时间比较且不早退，避免泄露哪个 token 接近。
    let matchedToken = null;
    for (const item of tokens) {
        const candidate = String(item?.token || '');
        if (candidate && (await timingSafeEqual(candidate, token))) {
            matchedToken = item;
        }
    }
    if (!matchedToken) {
        return {
            ok: false,
            response: createExternalError('unauthorized', 'Invalid or missing bearer token', 401),
        };
    }

    return {
        ok: true,
        tokenName: matchedToken.name || 'default',
    };
}
