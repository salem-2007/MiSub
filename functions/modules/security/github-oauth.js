/**
 * GitHub OAuth 登录（新增，默认未启用）。
 *
 * 启用条件（三个环境变量缺一不可）：
 *   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / GITHUB_ALLOWED_USERS
 * GITHUB_ALLOWED_USERS 为逗号分隔的 GitHub 用户名或数字 id 白名单；
 * 未配置白名单时 OAuth 整体不可用，防止任何 GitHub 账号登入后台。
 *
 * 路由（api-router 挂载）：
 *   GET /api/auth/providers        只读告知 password/github 是否可用（不泄露 secret）
 *   GET /api/auth/github           跳转 GitHub 授权（state 签名 cookie 防 CSRF）
 *   GET /api/auth/github/callback  code 换 token → 拉 /user 校验白名单 → 签发同一会话 cookie
 * OAuth App 回调 URL 需填：https://<你的域名>/api/auth/github/callback
 * 失败统一跳回登录页 ?error=oauth_failed，不泄露失败细节。
 */

import { getCookieSecret, createJsonResponse } from '../utils.js';
import { hmacSignHex, hmacVerifyHex, randomTokenHex, timingSafeEqual } from './crypto-utils.js';
import { getSessionVersion, createSessionToken, buildSessionCookie } from './session.js';

const STATE_COOKIE_NAME = 'misub_oauth_state';
const STATE_TTL_MS = 10 * 60 * 1000;

export function parseGithubAllowedUsers(raw) {
    const value = typeof raw === 'string' ? raw : raw?.GITHUB_ALLOWED_USERS;
    return String(value || '')
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function configFromEnv(env) {
    return {
        clientId: String(env?.GITHUB_CLIENT_ID || '').trim(),
        clientSecret: String(env?.GITHUB_CLIENT_SECRET || '').trim(),
        allowedUsers: parseGithubAllowedUsers(env),
        source: 'env',
    };
}

function configFromSettings(settings) {
    const gh = settings?.githubOAuth || {};
    return {
        clientId: String(gh.clientId || '').trim(),
        clientSecret: String(gh.clientSecret || '').trim(),
        allowedUsers: parseGithubAllowedUsers(gh.allowedUsers),
        source: 'settings',
    };
}

function isComplete(config) {
    return Boolean(config.clientId && config.clientSecret && config.allowedUsers.length > 0);
}

/** 环境变量优先于设置页配置；任一来源三件套齐全才启用。 */
export function resolveGithubOAuthConfig(env, settings) {
    const fromEnv = configFromEnv(env);
    if (isComplete(fromEnv)) return fromEnv;
    const fromSettings = configFromSettings(settings);
    if (isComplete(fromSettings)) return fromSettings;
    return { ...fromEnv, source: 'none' };
}

export async function loadGithubOAuthConfig(env) {
    const fromEnv = configFromEnv(env);
    if (isComplete(fromEnv)) return fromEnv;
    try {
        const { SettingsCache } = await import('../../storage-adapter.js');
        const settings = (await SettingsCache.get(env)) || {};
        return resolveGithubOAuthConfig(env, settings);
    } catch (_) {
        return { ...fromEnv, source: 'none' };
    }
}

export function isGithubOAuthConfigured(env, settings) {
    return resolveGithubOAuthConfig(env, settings).source !== 'none';
}

export async function handleAuthProviders(env) {
    const github = (await loadGithubOAuthConfig(env)).source !== 'none';
    return createJsonResponse({
        success: true,
        providers: { password: true, github },
        // 平铺字段方便前端直接读
        password: true,
        github,
    });
}

function oauthNotConfiguredResponse() {
    return createJsonResponse(
        { success: false, error: 'GitHub 登录未启用', code: 'oauth_not_configured' },
        503
    );
}

function buildStateCookie(value, requestUrl, maxAgeSeconds) {
    const isSecure = String(requestUrl || '').startsWith('https');
    return `${STATE_COOKIE_NAME}=${value}; Path=/api/auth/github; HttpOnly; ${isSecure ? 'Secure;' : ''} SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export async function handleGithubOAuthStart(request, env) {
    const config = await loadGithubOAuthConfig(env);
    if (config.source === 'none') return oauthNotConfiguredResponse();
    const url = new URL(request.url);
    const secret = await getCookieSecret(env);
    const nonce = randomTokenHex(16);
    const expiresAt = Date.now() + STATE_TTL_MS;
    const statePayload = `${nonce}.${expiresAt}`;
    const state = `${statePayload}.${await hmacSignHex(secret, `oauth-state:${statePayload}`)}`;

    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', config.clientId);
    authorizeUrl.searchParams.set('redirect_uri', `${url.origin}/api/auth/github/callback`);
    authorizeUrl.searchParams.set('scope', 'read:user');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('allow_signup', 'false');

    const response = new Response(null, {
        status: 302,
        headers: { Location: authorizeUrl.toString() },
    });
    response.headers.append(
        'Set-Cookie',
        buildStateCookie(state, request.url, STATE_TTL_MS / 1000)
    );
    return response;
}

function extractStateCookie(request) {
    const cookieHeader = request?.headers?.get?.('Cookie') || '';
    const matched = cookieHeader
        .split(';')
        .map((c) => c.trim())
        .filter((c) => c.startsWith(`${STATE_COOKIE_NAME}=`));
    if (!matched.length) return null;
    const raw = matched[matched.length - 1].slice(STATE_COOKIE_NAME.length + 1);
    try {
        return decodeURIComponent(raw);
    } catch (_) {
        return raw;
    }
}

async function verifyState(request, env, stateParam) {
    const cookieState = extractStateCookie(request);
    if (!cookieState || !stateParam) return false;
    if (!(await timingSafeEqual(cookieState, stateParam))) return false;
    const parts = String(stateParam).split('.');
    if (parts.length !== 3) return false;
    const [nonce, expiresAtRaw, signature] = parts;
    const expiresAt = parseInt(expiresAtRaw, 10);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
    const secret = await getCookieSecret(env);
    return hmacVerifyHex(secret, `oauth-state:${nonce}.${expiresAtRaw}`, signature);
}

function isAllowedGithubUser(config, user) {
    const allowed = config.allowedUsers;
    const login = String(user?.login || '').toLowerCase();
    const id = user?.id !== undefined && user?.id !== null ? String(user.id) : '';
    return allowed.some((entry) => {
        const normalized = entry.toLowerCase();
        return normalized === login || (id && entry === id);
    });
}

async function resolveLoginPath(env) {
    try {
        const { SettingsCache } = await import('../../storage-adapter.js');
        const settings = (await SettingsCache.get(env)) || {};
        const custom = String(settings.customLoginPath || '')
            .trim()
            .replace(/^\/+/, '');
        return custom ? `/${custom}` : '/login';
    } catch (_) {
        return '/login';
    }
}

export async function handleGithubOAuthCallback(request, env) {
    const config = await loadGithubOAuthConfig(env);
    if (config.source === 'none') return oauthNotConfiguredResponse();
    const url = new URL(request.url);
    const clearStateCookie = buildStateCookie('', request.url, 0);
    const fail = async () => {
        const loginPath = await resolveLoginPath(env);
        const response = new Response(null, {
            status: 302,
            headers: { Location: `${url.origin}${loginPath}?error=oauth_failed` },
        });
        response.headers.append('Set-Cookie', clearStateCookie);
        return response;
    };

    try {
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        if (!code || !(await verifyState(request, env, state))) {
            return fail();
        }

        const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                client_id: config.clientId,
                client_secret: config.clientSecret,
                code,
                redirect_uri: `${url.origin}/api/auth/github/callback`,
            }),
        });
        if (!tokenResponse.ok) return fail();
        const tokenData = await tokenResponse.json().catch(() => null);
        const accessToken = tokenData?.access_token;
        if (!accessToken) return fail();

        const userResponse = await fetch('https://api.github.com/user', {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'MiSub-OAuth',
            },
        });
        if (!userResponse.ok) return fail();
        const user = await userResponse.json().catch(() => null);
        if (!user || !isAllowedGithubUser(config, user)) return fail();

        const secret = await getCookieSecret(env);
        const version = await getSessionVersion(env);
        const token = await createSessionToken(secret, version);
        const response = new Response(null, {
            status: 302,
            headers: { Location: `${url.origin}/dashboard` },
        });
        response.headers.append('Set-Cookie', buildSessionCookie(token, request.url));
        response.headers.append('Set-Cookie', clearStateCookie);
        return response;
    } catch (error) {
        console.warn(`[OAuth] GitHub callback failed: ${error?.message || error}`);
        return fail();
    }
}
