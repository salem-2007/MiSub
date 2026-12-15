/**
 * 安全地基回归测试：旧数据夹具兼容（环境变量/默认/明文密码、旧 token 链接、
 * 旧备份、旧 Cookie）+ 新防护（哈希迁移、会话吊销、OAuth、SSRF、公开接口、限速）。
 * KV 用内存 Map mock；D1 用最小 settings/subscriptions/profiles 表 mock
 * （prepare/bind/first/all/run），与现有测试的 mock 方式一致。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    handleLogin,
    authMiddleware,
    createSignedToken,
} from '../../functions/modules/auth-middleware.js';
import { handleApiRequest } from '../../functions/modules/api-router.js';
import { handleUpdatePassword } from '../../functions/modules/api-handler.js';
import { onRequest } from '../../functions/[[path]].js';
import { SettingsCache, DataMigrator } from '../../functions/storage-adapter.js';
import {
    validateSubscriptionUrl,
    safeFetchSubscription,
} from '../../functions/modules/security-utils.js';
import { restoreBackupPayload } from '../../functions/modules/webdav-backup-handler.js';
import { migrateSettings } from '../../functions/modules/security/settings-schema.js';

function createKv(initial = {}) {
    const values = new Map(
        Object.entries(initial).map(([key, value]) => [
            key,
            typeof value === 'string' ? value : JSON.stringify(value),
        ])
    );
    return {
        values,
        async get(key) {
            return values.has(key) ? values.get(key) : null;
        },
        async put(key, value) {
            values.set(key, value);
        },
        async delete(key) {
            values.delete(key);
        },
        async list({ prefix = '' } = {}) {
            return {
                keys: Array.from(values.keys())
                    .filter((name) => name.startsWith(prefix))
                    .map((name) => ({ name })),
            };
        },
    };
}

function createD1() {
    const tables = { settings: new Map(), subscriptions: new Map(), profiles: new Map() };
    const tableOf = (sql) => {
        if (/settings/i.test(sql)) return 'settings';
        if (/subscriptions/i.test(sql)) return 'subscriptions';
        if (/profiles/i.test(sql)) return 'profiles';
        return null;
    };
    return {
        tables,
        prepare(sql) {
            return {
                args: [],
                bind(...args) {
                    this.args = args;
                    return this;
                },
                async first() {
                    if (/sqlite_master/i.test(sql)) return null;
                    const table = tableOf(sql);
                    if (!table) return null;
                    const value = tables[table].get(this.args[0]);
                    if (value === undefined) return null;
                    return table === 'settings' && /value FROM/i.test(sql)
                        ? { value }
                        : { data: value };
                },
                async all() {
                    if (/PRAGMA/i.test(sql)) return { results: [{ name: 'chunk_count' }] };
                    const table = tableOf(sql);
                    if (!table) return { results: [] };
                    if (/SELECT (key|id) FROM/i.test(sql)) {
                        return {
                            results: Array.from(tables[table].keys()).map((key) =>
                                table === 'settings' ? { key } : { id: key }
                            ),
                        };
                    }
                    return {
                        results: Array.from(tables[table].values()).map((data) => ({ data })),
                    };
                },
                async run() {
                    const table = tableOf(sql);
                    if (table && /INSERT/i.test(sql)) {
                        tables[table].set(this.args[0], this.args[1]);
                    }
                    if (table && /DELETE/i.test(sql)) {
                        tables[table].delete(this.args[0]);
                    }
                    return { success: true };
                },
            };
        },
    };
}

// happy-dom 的 Request 会剥离 Cookie 头，现有测试用 plain-object 请求 mock，
// 这里沿用同一方式（url/method/headers.get/text）。
function fakeRequest(url, { method = 'GET', headers = {}, body } = {}) {
    const normalized = new Map(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
    );
    return {
        url,
        method,
        headers: {
            get: (name) => normalized.get(String(name).toLowerCase()) ?? null,
        },
        text: async () => (body === undefined ? '' : JSON.stringify(body)),
    };
}

function loginRequest(password, headers = {}) {
    return fakeRequest('https://example.com/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: { password },
    });
}

function cookieFrom(response) {
    const setCookie = response.headers.get('Set-Cookie') || '';
    return setCookie.split(';')[0];
}

describe('security foundation: password compatibility', () => {
    beforeEach(() => SettingsCache.clear());
    afterEach(() => vi.unstubAllGlobals());

    it('logs in with ADMIN_PASSWORD env var and does not write a hash', async () => {
        const kv = createKv();
        const env = { MISUB_KV: kv, ADMIN_PASSWORD: 'env-secret-1', COOKIE_SECRET: 's3cret' };
        const response = await handleLogin(loginRequest('env-secret-1'), env);
        expect(response.status).toBe(200);
        expect(kv.values.has('SYSTEM_ADMIN_PASSWORD_HASH')).toBe(false);

        const change = await handleUpdatePassword(
            fakeRequest('https://example.com/api/settings/password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: { currentPassword: 'env-secret-1', newPassword: 'new-password-1' },
            }),
            env
        );
        expect(change.status).toBe(400);
        expect((await change.json()).error).toContain('ADMIN_PASSWORD');
    });

    it('keeps default admin login with a strong warning', async () => {
        const env = { MISUB_KV: createKv(), COOKIE_SECRET: 's3cret' };
        const response = await handleLogin(loginRequest('admin'), env);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.securityWarning).toMatchObject({
            type: 'default_admin_password',
            shouldChangePassword: true,
        });
        const wrong = await handleLogin(loginRequest('not-admin'), env);
        expect(wrong.status).toBe(401);
    });

    it('lazily upgrades legacy plaintext password to PBKDF2 hash and relogins', async () => {
        const kv = createKv({ SYSTEM_ADMIN_PASSWORD: 'legacy-pass' });
        const env = { MISUB_KV: kv, COOKIE_SECRET: 's3cret' };

        const first = await handleLogin(loginRequest('legacy-pass'), env);
        expect(first.status).toBe(200);
        expect(kv.values.has('SYSTEM_ADMIN_PASSWORD')).toBe(false);
        const record = JSON.parse(kv.values.get('SYSTEM_ADMIN_PASSWORD_HASH'));
        expect(record).toMatchObject({ hashAlgo: 'pbkdf2-sha256', schemaVersion: 1 });
        expect(record.iterations).toBeGreaterThanOrEqual(100000);
        const backup = JSON.parse(kv.values.get('SYSTEM_ADMIN_PASSWORD_LEGACY_BACKUP'));
        expect(backup.value).toBe('legacy-pass');

        const second = await handleLogin(loginRequest('legacy-pass'), env);
        expect(second.status).toBe(200);
        const wrong = await handleLogin(loginRequest('legacy-pass-x'), env);
        expect(wrong.status).toBe(401);
    });

    it('supports pure D1 deployments for password hash and session', async () => {
        const d1 = createD1();
        const env = { MISUB_DB: d1 };
        // 默认 admin 登录后改密，哈希应落 D1 settings 表
        const login = await handleLogin(loginRequest('admin'), env);
        expect(login.status).toBe(200);
        const change = await handleUpdatePassword(
            fakeRequest('https://example.com/api/settings/password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: cookieFrom(login) },
                body: { currentPassword: 'admin', newPassword: 'd1-password-1' },
            }),
            env
        );
        expect(change.status).toBe(200);
        expect(d1.tables.settings.has('SYSTEM_ADMIN_PASSWORD_HASH')).toBe(true);
        const relogin = await handleLogin(loginRequest('d1-password-1'), env);
        expect(relogin.status).toBe(200);
    });

    it('change password requires old password and >=8 chars, revokes old sessions', async () => {
        const kv = createKv({ SYSTEM_ADMIN_PASSWORD: 'old-password' });
        const env = { MISUB_KV: kv, COOKIE_SECRET: 's3cret' };
        const login = await handleLogin(loginRequest('old-password'), env);
        const oldCookie = cookieFrom(login);

        const changeRequest = (body) =>
            fakeRequest('https://example.com/api/settings/password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie },
                body,
            });

        expect(
            (await handleUpdatePassword(changeRequest({ newPassword: 'new-password-1' }), env))
                .status
        ).toBe(400);
        expect(
            (
                await handleUpdatePassword(
                    changeRequest({ currentPassword: 'wrong', newPassword: 'new-password-1' }),
                    env
                )
            ).status
        ).toBe(401);
        expect(
            (
                await handleUpdatePassword(
                    changeRequest({ currentPassword: 'old-password', newPassword: 'short' }),
                    env
                )
            ).status
        ).toBe(400);

        const changed = await handleUpdatePassword(
            changeRequest({ currentPassword: 'old-password', newPassword: 'new-password-1' }),
            env
        );
        expect(changed.status).toBe(200);
        expect(kv.values.has('SYSTEM_ADMIN_PASSWORD')).toBe(false);
        expect(kv.values.has('SYSTEM_ADMIN_PASSWORD_LEGACY_BACKUP')).toBe(false);

        // 旧会话失效，新 Cookie 有效
        const oldSessionRequest = fakeRequest('https://example.com/api/data', {
            headers: { Cookie: oldCookie },
        });
        expect(await authMiddleware(oldSessionRequest, env)).toBe(false);
        const newSessionRequest = fakeRequest('https://example.com/api/data', {
            headers: { Cookie: cookieFrom(changed) },
        });
        expect(await authMiddleware(newSessionRequest, env)).toBe(true);
    });

    it('accepts legacy-format cookies during transition, rejects after logout-all', async () => {
        const kv = createKv();
        const env = { MISUB_KV: kv, COOKIE_SECRET: 's3cret', ADMIN_PASSWORD: 'env-secret-1' };
        const legacyToken = await createSignedToken('s3cret', String(Date.now()));
        const legacyRequest = () =>
            fakeRequest('https://example.com/api/data', {
                headers: { Cookie: `auth_session=${legacyToken}` },
            });
        expect(await authMiddleware(legacyRequest(), env)).toBe(true);

        const login = await handleLogin(loginRequest('env-secret-1'), env);
        const logoutAll = await handleApiRequest(
            fakeRequest('https://example.com/api/auth/logout-all', {
                method: 'POST',
                headers: { Cookie: cookieFrom(login) },
            }),
            env
        );
        expect(logoutAll.status).toBe(200);
        expect(await authMiddleware(legacyRequest(), env)).toBe(false);
    });

    it('rate limits repeated login failures per IP', async () => {
        const env = { MISUB_KV: createKv(), COOKIE_SECRET: 's3cret', ADMIN_PASSWORD: 'right-pass' };
        const headers = { 'CF-Connecting-IP': '203.0.113.9' };
        for (let i = 0; i < 5; i++) {
            const res = await handleLogin(loginRequest('wrong-pass', headers), env);
            expect(res.status).toBe(401);
        }
        const locked = await handleLogin(loginRequest('right-pass', headers), env);
        expect(locked.status).toBe(429);
        expect(locked.headers.get('Retry-After')).toBeTruthy();
        // 其它 IP 不受影响
        const other = await handleLogin(
            loginRequest('right-pass', { 'CF-Connecting-IP': '203.0.113.10' }),
            env
        );
        expect(other.status).toBe(200);
    });

    it('migrates system keys KV -> D1 so unbinding KV keeps login', async () => {
        const kv = createKv({
            SYSTEM_ADMIN_PASSWORD: 'legacy-pass',
            SYSTEM_COOKIE_SECRET: 'kv-secret',
            worker_settings_v1: JSON.stringify({ storageType: 'kv' }),
            misub_subscriptions_v1: JSON.stringify([]),
            misub_profiles_v1: JSON.stringify([]),
        });
        const d1 = createD1();
        const result = await DataMigrator.migrateKVToD1({ MISUB_KV: kv, MISUB_DB: d1 });
        expect(result.keys.SYSTEM_ADMIN_PASSWORD).toBe('migrated');
        expect(result.keys.SYSTEM_COOKIE_SECRET).toBe('migrated');
        // 解绑 KV 后仅靠 D1 登录
        const login = await handleLogin(loginRequest('legacy-pass'), { MISUB_DB: d1 });
        expect(login.status).toBe(200);
    });
});

describe('security foundation: GitHub OAuth', () => {
    beforeEach(() => SettingsCache.clear());
    afterEach(() => vi.unstubAllGlobals());

    it('reports providers and rejects OAuth when not configured', async () => {
        const env = { MISUB_KV: createKv() };
        const providers = await handleApiRequest(
            new Request('https://example.com/api/auth/providers'),
            env
        );
        expect(await providers.json()).toMatchObject({
            providers: { password: true, github: false },
        });
        const start = await handleApiRequest(
            new Request('https://example.com/api/auth/github'),
            env
        );
        expect(start.status).toBe(503);
        // 配了 client 但没白名单同样不可用
        const noAllowlist = await handleApiRequest(
            new Request('https://example.com/api/auth/github'),
            { MISUB_KV: createKv(), GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret' }
        );
        expect(noAllowlist.status).toBe(503);
    });

    it('rejects users outside the allowlist and accepts allowlisted users (mock fetch)', async () => {
        const env = {
            MISUB_KV: createKv(),
            COOKIE_SECRET: 's3cret',
            GITHUB_CLIENT_ID: 'cid',
            GITHUB_CLIENT_SECRET: 'csecret',
            GITHUB_ALLOWED_USERS: 'alice,12345',
        };
        const start = await handleApiRequest(
            new Request('https://example.com/api/auth/github'),
            env
        );
        expect(start.status).toBe(302);
        const location = start.headers.get('Location');
        expect(location).toContain('https://github.com/login/oauth/authorize');
        const state = new URL(location).searchParams.get('state');
        const stateCookie = (start.headers.get('Set-Cookie') || '').split(';')[0];
        expect(state).toBeTruthy();

        const mockGithub = (user) =>
            vi.fn(async (url) => {
                if (String(url).includes('access_token')) {
                    return Response.json({ access_token: 'gh-token' });
                }
                return Response.json(user);
            });

        vi.stubGlobal('fetch', mockGithub({ login: 'mallory', id: 999 }));
        const rejected = await handleApiRequest(
            fakeRequest(
                `https://example.com/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
                { headers: { Cookie: stateCookie } }
            ),
            env
        );
        expect(rejected.status).toBe(302);
        expect(rejected.headers.get('Location')).toContain('error=oauth_failed');
        expect(rejected.headers.get('Set-Cookie') || '').not.toContain('auth_session=');

        vi.stubGlobal('fetch', mockGithub({ login: 'Alice', id: 42 }));
        const accepted = await handleApiRequest(
            fakeRequest(
                `https://example.com/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
                { headers: { Cookie: stateCookie } }
            ),
            env
        );
        expect(accepted.status).toBe(302);
        expect(accepted.headers.get('Location')).toContain('/dashboard');
        const sessionCookie = (accepted.headers.get('Set-Cookie') || '')
            .split(/,(?=\s*\w+=)/)
            .find((part) => part.includes('auth_session='));
        expect(sessionCookie).toBeTruthy();
        const authed = await authMiddleware(
            fakeRequest('https://example.com/api/data', {
                headers: { Cookie: sessionCookie.split(';')[0].trim() },
            }),
            env
        );
        expect(authed).toBe(true);
    });
});

describe('security foundation: SSRF', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('blocks private, loopback, link-local and metadata URLs by default', () => {
        for (const url of [
            'http://127.0.0.1/sub',
            'http://10.0.0.5/sub',
            'http://192.168.1.1/sub',
            'http://172.16.0.1/sub',
            'http://169.254.169.254/latest/meta-data/',
            'http://[::1]/sub',
            'http://[fe80::1]/sub',
            'http://localhost/sub',
            'http://nas.local/sub',
            'http://metadata.google.internal/computeMetadata/v1/',
            'file:///etc/passwd',
            'gopher://example.com/',
        ]) {
            expect(validateSubscriptionUrl(url).ok, url).toBe(false);
        }
        expect(validateSubscriptionUrl('https://airport.example/sub?token=x').ok).toBe(true);
    });

    it('allowPrivate放行内网但元数据仍拦截', () => {
        expect(validateSubscriptionUrl('http://192.168.1.10/sub', { allowPrivate: true }).ok).toBe(
            true
        );
        expect(
            validateSubscriptionUrl('http://169.254.169.254/latest/meta-data/', {
                allowPrivate: true,
            }).ok
        ).toBe(false);
        expect(
            validateSubscriptionUrl('http://metadata.google.internal/', { allowPrivate: true }).ok
        ).toBe(false);
    });

    it('validates every redirect hop and caps response size', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(null, {
                        status: 302,
                        headers: { Location: 'http://127.0.0.1/admin' },
                    })
            )
        );
        await expect(safeFetchSubscription('https://airport.example/sub')).rejects.toThrow(
            'URL host is not allowed.'
        );

        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response('x'.repeat(1024), {
                        status: 200,
                        headers: { 'content-length': '99999999' },
                    })
            )
        );
        await expect(
            safeFetchSubscription('https://airport.example/sub', {}, { maxBytes: 1024 })
        ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    });
});

describe('security foundation: public API and backup', () => {
    beforeEach(() => SettingsCache.clear());

    function publicEnv(settings = {}) {
        return {
            MISUB_KV: createKv({
                worker_settings_v1: {
                    mytoken: 'full-secret-token',
                    profileToken: 'profile-secret-token',
                    enablePublicPage: true,
                    customPage: { enabled: true, type: 'html', content: '<p>hi</p>' },
                    ...settings,
                },
                misub_profiles_v1: [
                    {
                        id: 'p1',
                        name: '公开组',
                        customId: 'pubgroup',
                        linkId: 'link-1',
                        enabled: true,
                        isPublic: true,
                        subscriptions: ['s1'],
                        manualNodes: [],
                        remark: '内部备注',
                    },
                    {
                        id: 'p2',
                        name: '私密组',
                        customId: 'privategroup',
                        enabled: true,
                        isPublic: false,
                        subscriptions: [],
                        manualNodes: [],
                    },
                ],
                misub_subscriptions_v1: [
                    { id: 's1', name: '机场', url: 'https://airport.example/sub?token=upstream' },
                ],
            }),
        };
    }

    it('public profiles: no bare token, server-built links, only public groups', async () => {
        const response = await handleApiRequest(
            new Request('https://example.com/api/public/profiles'),
            publicEnv()
        );
        const body = await response.json();
        const text = JSON.stringify(body);
        expect(body.data).toHaveLength(1);
        expect(body.data[0].subscriptionUrl).toBe(
            'https://example.com/profile-secret-token/pubgroup'
        );
        expect(body.data[0].links.clash).toContain('target=clash');
        expect(body.config).not.toHaveProperty('profileToken');
        expect(text).not.toContain('full-secret-token');
        expect(text).not.toContain('upstream');
        expect(text).not.toContain('内部备注');
        expect(text).not.toContain('privategroup');
        // 自定义公开页内容保持兼容下发
        expect(body.config.customPage.content).toBe('<p>hi</p>');
    });

    it('public profiles/preview respect enablePublicPage=false', async () => {
        const env = publicEnv({ enablePublicPage: false });
        const profiles = await handleApiRequest(
            new Request('https://example.com/api/public/profiles'),
            env
        );
        expect((await profiles.json()).data).toEqual([]);

        SettingsCache.clear();
        const preview = await handleApiRequest(
            new Request('https://example.com/api/public/preview', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ profileId: 'pubgroup' }),
            }),
            env
        );
        expect(preview.status).toBe(404);
    });

    it('old backup import works and token fields are not overwritten by default', async () => {
        const kv = createKv({
            worker_settings_v1: {
                storageType: 'kv',
                mytoken: 'current-token',
                profileToken: 'current-profile',
                cronSecret: 'current-cron',
                FileName: 'Before',
            },
            misub_subscriptions_v1: [],
            misub_profiles_v1: [],
        });
        const env = { MISUB_KV: kv };
        const legacyBackup = {
            version: 1,
            app: 'MiSub',
            type: 'misub-backup',
            scope: 'dataAndSettings',
            data: {
                subscriptions: [{ id: 's1', name: '机场', url: 'https://airport.example/sub' }],
                profiles: [],
                ruleTemplates: [],
                settings: {
                    FileName: 'Restored',
                    mytoken: 'attacker-token',
                    profileToken: 'attacker-profile',
                    cronSecret: 'attacker-cron',
                },
            },
        };
        const result = await restoreBackupPayload(env, legacyBackup);
        expect(result.success).toBe(true);
        const settings = JSON.parse(kv.values.get('worker_settings_v1'));
        expect(settings.FileName).toBe('Restored');
        expect(settings.mytoken).toBe('current-token');
        expect(settings.profileToken).toBe('current-profile');
        expect(settings.cronSecret).toBe('current-cron');
        expect(settings.schemaVersion).toBe(1);
        // 导入前快照保留
        expect(kv.values.has('misub_restore_snapshot_latest')).toBe(true);

        // 显式勾选才覆盖
        await restoreBackupPayload(env, legacyBackup, { overwriteTokens: true });
        const after = JSON.parse(kv.values.get('worker_settings_v1'));
        expect(after.mytoken).toBe('attacker-token');
    });

    it('rejects malformed and future-version backups', async () => {
        const env = { MISUB_KV: createKv() };
        await expect(restoreBackupPayload(env, { hello: 'world' })).rejects.toThrow(
            '无效的备份文件格式'
        );
        await expect(
            restoreBackupPayload(env, {
                type: 'misub-backup',
                version: 99,
                data: { subscriptions: [], profiles: [] },
            })
        ).rejects.toThrow('版本不受支持');
    });

    it('settings schema migration is idempotent', () => {
        const once = migrateSettings({ mytoken: 'x' });
        expect(once.migrated).toBe(true);
        expect(once.settings).toMatchObject({
            schemaVersion: 1,
            allowPrivateSubscriptionUrls: false,
            mytoken: 'x',
        });
        const twice = migrateSettings(once.settings);
        expect(twice.migrated).toBe(false);
        expect(twice.settings).toEqual(once.settings);
    });

    it('security status marks default tokens without leaking values', async () => {
        const kv = createKv({
            worker_settings_v1: { mytoken: 'auto', profileToken: 'profiles' },
        });
        const env = { MISUB_KV: kv, COOKIE_SECRET: 's3cret', ADMIN_PASSWORD: 'env-secret-1' };
        const login = await handleLogin(loginRequest('env-secret-1'), env);
        const response = await handleApiRequest(
            fakeRequest('https://example.com/api/security/status', {
                headers: { Cookie: cookieFrom(login) },
            }),
            env
        );
        const body = await response.json();
        expect(body.data.hasDefaultToken).toBe(true);
        expect(body.data.defaultTokens).toEqual({
            mytokenIsDefault: true,
            profileTokenIsDefault: true,
            hasDefaultToken: true,
        });
        expect(body.data.allowPrivateSubscriptionUrls).toBe(false);
    });
});

describe('security foundation: old subscription links', () => {
    beforeEach(() => SettingsCache.clear());

    it('old mytoken/profileToken links (incl. /sub/ prefix) still work', async () => {
        const env = {
            MISUB_KV: createKv({
                worker_settings_v1: {
                    mytoken: 'oldtoken123',
                    profileToken: 'oldprofile',
                    enableFlagEmoji: false,
                    enableTrafficNode: false,
                },
                misub_subscriptions_v1: [
                    {
                        id: 'manual-1',
                        name: '手动',
                        url: 'trojan://pass@example.com:443#HK',
                        enabled: true,
                    },
                ],
                misub_profiles_v1: [
                    {
                        id: 'profile-1',
                        name: '组1',
                        customId: 'mygroup',
                        enabled: true,
                        isPublic: false,
                        subscriptions: [],
                        manualNodes: ['manual-1'],
                    },
                    {
                        id: 'profile-2',
                        name: '组2',
                        linkId: 'link-uuid-1',
                        enabled: true,
                        isPublic: false,
                        subscriptions: [],
                        manualNodes: ['manual-1'],
                    },
                ],
            }),
            ASSETS: {
                fetch: async () => new Response('<html>ok</html>', { status: 200 }),
            },
        };
        const fetchLink = (path) =>
            onRequest({
                request: new Request(`https://example.com${path}`, {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env,
                waitUntil: vi.fn(),
            });

        for (const path of [
            '/oldtoken123?target=nodes',
            '/sub/oldtoken123?target=nodes',
            '/oldprofile/mygroup?target=nodes',
            '/sub/oldprofile/mygroup?target=nodes',
            '/oldprofile/link-uuid-1?target=nodes',
        ]) {
            SettingsCache.clear();
            const response = await fetchLink(path);
            const text = await response.text();
            expect(response.status, path).toBe(200);
            expect(text, path).toContain('trojan://pass@example.com:443');
        }
    });
});
