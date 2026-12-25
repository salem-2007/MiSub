/**
 * MiSub Linux 入口：Node.js 内置 http 服务器 + SQLite 绑定适配层。
 *
 * 复用 Cloudflare Pages 的 functions/[[path]].js onRequest 作为唯一业务入口，
 * 这里只负责把 Node 请求翻译成 Workers 风格的 context：
 * - env.MISUB_KV / env.MISUB_DB -> 同一个 SQLite 文件（见 sqlite-bindings.js）
 * - env.ASSETS -> 本地 dist/ 静态文件
 * - context.waitUntil -> 后台 Promise，响应后继续跑，错误只记日志
 * - request.cf -> 由反代头（CF-IPCountry 等）拼的最小子集，缺失时业务有兜底
 *
 * 环境变量：
 * - PORT（默认 8787）、HOST（默认 0.0.0.0）
 * - MISUB_DATA_DIR（默认 ./data）、MISUB_DB_PATH（默认 $MISUB_DATA_DIR/misub.db）
 * - MISUB_DIST_DIR（默认 ./dist）
 * - TRUST_PROXY=1 时信任 X-Forwarded-Proto/For/Host（反代后面必须开）
 * - 其余业务变量（ADMIN_PASSWORD、TELEGRAM_BOT_TOKEN、GITHUB_CLIENT_ID 等）
 *   与 Cloudflare 版同名，直接透传 process.env。
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqliteBindings } from './sqlite-bindings.js';
import { onRequest } from '../functions/[[path]].js';

const ROOT = (() => {
    try {
        return resolve(fileURLToPath(new URL('..', import.meta.url)));
    } catch {
        return process.cwd();
    }
})();

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
};

export function createAssetsBinding(distDir) {
    const root = resolve(distDir);
    return {
        async fetch(request) {
            const url = new URL(request.url);
            let pathname;
            try {
                pathname = decodeURIComponent(url.pathname);
            } catch {
                return new Response('Bad Request', { status: 400 });
            }
            if (pathname === '/') pathname = '/index.html';
            const filePath = normalize(join(root, pathname));
            if (filePath !== root && !filePath.startsWith(root + sep)) {
                return new Response('Not Found', { status: 404 });
            }
            try {
                const info = await stat(filePath);
                if (!info.isFile()) return new Response('Not Found', { status: 404 });
                const body = request.method === 'HEAD' ? null : await readFile(filePath);
                const isHashedAsset = pathname.startsWith('/assets/');
                return new Response(body, {
                    status: 200,
                    headers: {
                        'Content-Type':
                            MIME_TYPES[extname(filePath).toLowerCase()] ||
                            'application/octet-stream',
                        'Content-Length': String(info.size),
                        'Cache-Control': isHashedAsset
                            ? 'public, max-age=31536000, immutable'
                            : 'no-cache',
                    },
                });
            } catch {
                return new Response('Not Found', { status: 404 });
            }
        },
    };
}

export function buildEnv(overrides = {}) {
    const dataDir = resolve(
        overrides.MISUB_DATA_DIR || process.env.MISUB_DATA_DIR || join(ROOT, 'data')
    );
    const dbPath = resolve(
        overrides.MISUB_DB_PATH ||
            process.env.MISUB_DB_PATH ||
            join(dataDir, 'misub.db')
    );
    const distDir = resolve(
        overrides.MISUB_DIST_DIR || process.env.MISUB_DIST_DIR || join(ROOT, 'dist')
    );
    const bindings = createSqliteBindings(dbPath);
    const env = {
        ...process.env,
        ...overrides,
        MISUB_KV: bindings.MISUB_KV,
        MISUB_DB: bindings.MISUB_DB,
        ASSETS: createAssetsBinding(distDir),
    };
    return { env, bindings, dbPath, distDir };
}

function firstHeader(req, name) {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
}

export async function toWebRequest(req, { trustProxy = false } = {}) {
    const host =
        (trustProxy && firstHeader(req, 'x-forwarded-host')) ||
        firstHeader(req, 'host') ||
        'localhost';
    const proto =
        (trustProxy &&
            (firstHeader(req, 'x-forwarded-proto') || '').split(',')[0].trim()) ||
        'http';
    const url = `${proto}://${host}${req.url || '/'}`;

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
        else headers.set(name, value);
    }
    const clientIp =
        (trustProxy &&
            (firstHeader(req, 'x-forwarded-for') || '').split(',')[0].trim()) ||
        req.socket?.remoteAddress ||
        '';
    if (clientIp && !headers.has('cf-connecting-ip')) {
        headers.set('cf-connecting-ip', clientIp.replace(/^::ffff:/, ''));
    }

    let body;
    if (!['GET', 'HEAD'].includes(req.method)) {
        const chunks = [];
        let size = 0;
        const limit = Number(process.env.MISUB_MAX_BODY_BYTES) || 64 * 1024 * 1024;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > limit) throw new Error('Request body too large');
            chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
    }

    const request = new Request(url, {
        method: req.method,
        headers,
        body: body && body.length ? body : undefined,
        redirect: 'manual',
    });
    // Workers 的 request.cf 最小子集：地区来自反代/CDN 头，其余留空，业务有兜底。
    request.cf = {
        country: headers.get('cf-ipcountry') || '',
        city: headers.get('cf-ipcity') || '',
        asOrganization: '',
        asn: 0,
    };
    return request;
}

async function sendWebResponse(res, response, method) {
    const headers = {};
    response.headers.forEach((value, name) => {
        if (name.toLowerCase() === 'set-cookie') return;
        headers[name] = value;
    });
    const setCookies =
        typeof response.headers.getSetCookie === 'function'
            ? response.headers.getSetCookie()
            : [];
    if (setCookies.length) headers['set-cookie'] = setCookies;
    res.writeHead(response.status, headers);
    if (method === 'HEAD' || !response.body) {
        res.end();
        return;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    res.end(buffer);
}

export function createMisubServer(overrides = {}) {
    const { env, bindings, dbPath, distDir } = buildEnv(overrides);
    const trustProxy =
        overrides.TRUST_PROXY === '1' || process.env.TRUST_PROXY === '1';
    const pendingBackground = new Set();

    const server = createServer(async (req, res) => {
        try {
            const request = await toWebRequest(req, { trustProxy });
            const context = {
                request,
                env,
                params: {},
                data: {},
                next: undefined,
                waitUntil(promise) {
                    const tracked = Promise.resolve(promise).catch((error) =>
                        console.error('[waitUntil]', error?.message || error)
                    );
                    pendingBackground.add(tracked);
                    tracked.finally(() => pendingBackground.delete(tracked));
                },
            };
            const response = await onRequest(context);
            await sendWebResponse(res, response, req.method);
        } catch (error) {
            console.error('[Linux Server]', error?.message || error);
            if (!res.headersSent) {
                res.writeHead(error?.message === 'Request body too large' ? 413 : 500, {
                    'Content-Type': 'application/json; charset=utf-8',
                });
            }
            res.end(JSON.stringify({ error: 'Internal Server Error' }));
        }
    });

    return { server, env, bindings, dbPath, distDir, pendingBackground };
}

const isMain = (() => {
    try {
        return (
            process.argv[1] &&
            resolve(process.argv[1]) === fileURLToPath(import.meta.url)
        );
    } catch {
        return false;
    }
})();
if (isMain) {
    const port = Number(process.env.PORT) || 8787;
    const host = process.env.HOST || '0.0.0.0';
    const { server, bindings, dbPath, distDir } = createMisubServer();
    if (!existsSync(join(distDir, 'index.html'))) {
        console.warn(
            `[MiSub] dist 不存在（${distDir}），前端页面会 404；先 npm run build 或把构建好的 dist 放过来`
        );
    }
    server.listen(port, host, () => {
        console.log(`[MiSub] Linux 版已启动 http://${host}:${port}`);
        console.log(`[MiSub] 数据库 ${dbPath}`);
    });
    const shutdown = () => {
        server.close(() => {
            bindings.close();
            process.exit(0);
        });
        setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
