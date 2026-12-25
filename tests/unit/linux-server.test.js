// @vitest-environment node
/**
 * Linux 部署冒烟：真实启动 Node 服务器 + SQLite 绑定，
 * 覆盖静态页、登录、API 读写落库、订阅输出、TG webhook 路由可达。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMisubServer } from '../../server/index.js';
import { createSqliteBindings } from '../../server/sqlite-bindings.js';
import { request as httpRequest } from 'node:http';

// happy-dom 的 fetch 有同源限制，冒烟测试用 node:http 直连本地服务器。
function httpFetch(url, options = {}) {
    return new Promise((resolvePromise, reject) => {
        const u = new URL(url);
        const req = httpRequest(
            {
                hostname: u.hostname,
                port: u.port,
                path: u.pathname + u.search,
                method: options.method || 'GET',
                headers: options.headers || {},
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    resolvePromise({
                        status: res.statusCode,
                        headers: {
                            get: (name) => res.headers[name.toLowerCase()] || null,
                            getSetCookie: () => res.headers['set-cookie'] || [],
                        },
                        text: async () => text,
                        json: async () => JSON.parse(text),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

describe('sqlite bindings (KV/D1 emulation)', () => {
    it('KV get/put/delete/list with TTL', async () => {
        const { MISUB_KV, close } = createSqliteBindings(':memory:');
        await MISUB_KV.put('a:1', 'one');
        await MISUB_KV.put('a:2', 'two', { expirationTtl: 60 });
        await MISUB_KV.put('b:1', 'bee');
        expect(await MISUB_KV.get('a:1')).toBe('one');
        const listed = await MISUB_KV.list({ prefix: 'a:' });
        expect(listed.keys.map((k) => k.name)).toEqual(['a:1', 'a:2']);
        await MISUB_KV.delete('a:1');
        expect(await MISUB_KV.get('a:1')).toBeNull();
        close();
    });

    it('D1 prepare/bind/first/all/run/batch', async () => {
        const { MISUB_DB, close } = createSqliteBindings(':memory:');
        await MISUB_DB.prepare('CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)').run();
        await MISUB_DB.batch([
            MISUB_DB.prepare('INSERT INTO t VALUES (?, ?)').bind('1', 'x'),
            MISUB_DB.prepare('INSERT INTO t VALUES (?, ?)').bind('2', 'y'),
        ]);
        const row = await MISUB_DB.prepare('SELECT v FROM t WHERE id = ?').bind('2').first();
        expect(row.v).toBe('y');
        const all = await MISUB_DB.prepare('SELECT id FROM t ORDER BY id').all();
        expect(all.results.map((r) => r.id)).toEqual(['1', '2']);
        close();
    });
});

describe('linux server smoke', () => {
    let base;
    let server;
    let bindings;
    let workDir;
    let cookie = '';

    beforeAll(async () => {
        workDir = mkdtempSync(join(tmpdir(), 'misub-linux-'));
        const distDir = join(workDir, 'dist');
        mkdirSync(join(distDir, 'assets'), { recursive: true });
        writeFileSync(join(distDir, 'index.html'), '<html><body>MiSub SPA</body></html>');
        writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log(1)');
        const created = createMisubServer({
            MISUB_DATA_DIR: join(workDir, 'data'),
            MISUB_DIST_DIR: distDir,
            ADMIN_PASSWORD: 'linux-test-password',
        });
        server = created.server;
        bindings = created.bindings;
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        bindings.close();
        rmSync(workDir, { recursive: true, force: true });
    });

    it('serves static SPA and assets', async () => {
        const root = await httpFetch(`${base}/`);
        expect(root.status).toBe(200);
        expect(await root.text()).toContain('MiSub SPA');
        const asset = await httpFetch(`${base}/assets/app.js`);
        expect(asset.status).toBe(200);
        const spa = await httpFetch(`${base}/dashboard`, {
            headers: { Accept: 'text/html' },
        });
        expect(spa.status).toBe(200);
        expect(await spa.text()).toContain('MiSub SPA');
    });

    it('rejects wrong password and accepts correct login', async () => {
        const wrong = await httpFetch(`${base}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base },
            body: JSON.stringify({ password: 'nope' }),
        });
        expect(wrong.status).not.toBe(200);

        const ok = await httpFetch(`${base}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base },
            body: JSON.stringify({ password: 'linux-test-password' }),
        });
        expect(ok.status).toBe(200);
        cookie = (ok.headers.getSetCookie?.() || [])
            .map((c) => c.split(';')[0])
            .join('; ');
        expect(cookie).toBeTruthy();
    });

    it('saves a manual node to SQLite and reads it back via /api/data', async () => {
        const nodeUrl =
            'ss://' +
            Buffer.from('aes-128-gcm:linux-test').toString('base64') +
            '@127.0.0.1:8388#linux-node';
        const save = await httpFetch(`${base}/api/misubs`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: base,
                Cookie: cookie,
            },
            body: JSON.stringify({
                misubs: [
                    {
                        id: 'linux-manual-1',
                        name: 'linux-node',
                        url: nodeUrl,
                        enabled: true,
                        isManualNode: true,
                    },
                ],
                profiles: [],
            }),
        });
        expect(save.status).toBe(200);

        const data = await httpFetch(`${base}/api/data`, { headers: { Cookie: cookie } });
        expect(data.status).toBe(200);
        const json = await data.json();
        expect(json.misubs).toHaveLength(1);
        expect(json.misubs[0].id).toBe('linux-manual-1');
    });

    it('renders subscription output containing the manual node', async () => {
        const res = await httpFetch(`${base}/sub/auto`);
        expect(res.status).toBe(200);
        const text = await res.text();
        const decoded = /^[A-Za-z0-9+/=\s]+$/.test(text.trim())
            ? Buffer.from(text.trim(), 'base64').toString('utf8')
            : text;
        expect(decoded).toContain('ss://');
    });

    it('telegram webhook route is reachable (bot disabled by default)', async () => {
        const res = await httpFetch(`${base}/api/telegram/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ update_id: 1 }),
        });
        expect([401, 403, 503]).toContain(res.status);
    });

    it('public config endpoint works without auth', async () => {
        const res = await httpFetch(`${base}/api/public_config`);
        expect(res.status).toBe(200);
    });
});
