/**
 * 伪装页面渲染模块
 * 当浏览器访问订阅链接时显示的伪装页面（简洁中性色玻璃风格，明暗自适应）
 */

/**
 * 渲染默认伪装页面
 * @param {Object} [disguiseConfig] 伪装配置；若配置了 redirectUrl，则「返回首页」指向该地址
 * @returns {Response} HTML响应
 */
export function renderDisguisePage(disguiseConfig) {
    const homeHref = resolveHomeHref(disguiseConfig);
    const homeLink = homeHref
        ? `<a href="${escapeHtml(homeHref)}" class="home-link">返回首页</a>`
        : '';
    const html = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light dark">
    <title>404 Not Found</title>
    <style>
        :root {
            --bg: #f4f4f6;
            --card-bg: rgba(255, 255, 255, 0.72);
            --card-border: rgba(20, 20, 30, 0.08);
            --text: #17171c;
            --text-2: #5c5c66;
            --btn-bg: #17171c;
            --btn-text: #ffffff;
            --glow: rgba(120, 120, 140, 0.18);
        }
        @media (prefers-color-scheme: dark) {
            :root {
                --bg: #0c0c10;
                --card-bg: rgba(28, 28, 35, 0.62);
                --card-border: rgba(255, 255, 255, 0.1);
                --text: #f5f5f7;
                --text-2: #a1a1ab;
                --btn-bg: #f5f5f7;
                --btn-text: #17171c;
                --glow: rgba(160, 160, 180, 0.14);
            }
        }
        * { margin: 0; padding: 0; box-sizing: border-box; }
        html, body { width: 100%; max-width: 100%; overflow: hidden; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
            background: var(--bg);
            min-height: 100vh;
            min-height: 100dvh;
            display: flex;
            align-items: center;
            justify-content: center;
            position: relative;
            color: var(--text);
            padding: 16px;
        }
        .glow {
            position: absolute;
            border-radius: 50%;
            filter: blur(90px);
            background: var(--glow);
            pointer-events: none;
        }
        .glow-1 { top: -12%; left: -8%; width: 340px; height: 340px; }
        .glow-2 { bottom: -16%; right: -8%; width: 420px; height: 420px; }
        .glass-card {
            position: relative;
            z-index: 1;
            width: 100%;
            max-width: 520px;
            text-align: center;
            background: var(--card-bg);
            backdrop-filter: blur(20px) saturate(170%);
            -webkit-backdrop-filter: blur(20px) saturate(170%);
            border: 1px solid var(--card-border);
            border-radius: 28px;
            padding: 48px 32px;
            animation: fadeInUp 0.5s ease-out;
        }
        .error-code {
            font-size: clamp(64px, 16vw, 96px);
            font-weight: 750;
            letter-spacing: -0.04em;
            line-height: 1;
            margin-bottom: 16px;
        }
        h1 { font-size: 20px; font-weight: 650; margin-bottom: 10px; }
        p { font-size: 15px; color: var(--text-2); line-height: 1.65; margin-bottom: 28px; }
        .home-link {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-height: 44px;
            padding: 12px 32px;
            background: var(--btn-bg);
            color: var(--btn-text);
            text-decoration: none;
            border-radius: 999px;
            font-weight: 600;
            font-size: 15px;
            transition: transform 0.2s ease, opacity 0.2s ease;
        }
        .home-link:hover { opacity: 0.88; }
        .home-link:active { transform: scale(0.97); }
        @keyframes fadeInUp {
            from { opacity: 0; transform: translateY(16px); }
            to { opacity: 1; transform: translateY(0); }
        }
        @media (max-width: 560px) {
            .glass-card { padding: 36px 20px; }
            .home-link { width: 100%; }
        }
        @media (prefers-reduced-motion: reduce) {
            .glass-card { animation: none; }
            .home-link { transition: none; }
        }
    </style>
</head>
<body>
    <div class="glow glow-1"></div>
    <div class="glow glow-2"></div>
    <main class="glass-card">
        <div class="error-code">404</div>
        <h1>页面未找到</h1>
        <p>您访问的页面不存在或已被移除。<br>检查链接是否完整，或返回首页重新进入。</p>
        ${homeLink}
    </main>
</body>
</html>
`;

    return new Response(html, {
        status: 404,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            // 伪装页/404 绝不能被边缘缓存：no-cache 只要求回源校验，CDN 仍可
            // 按自己的 TTL（线上实测 4 小时）把它存下来，于是未登录时被缓存的
            // 404 会继续发给已登录用户（/logo.png 长时间 404 就是这么来的）。
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'CDN-Cache-Control': 'no-store',
            'Surrogate-Control': 'no-store',
            Pragma: 'no-cache',
            Expires: '0',
        },
    });
}

/**
 * 根据配置生成伪装响应 (Redirect 或 404 Page)
 * @param {Object} disguiseConfig
 * @param {string} [baseUrl]
 * @returns {Response}
 */
export function createDisguiseResponse(disguiseConfig, baseUrl) {
    if (disguiseConfig && disguiseConfig.pageType === 'redirect' && disguiseConfig.redirectUrl) {
        const redirectUrl = normalizeRedirectUrl(disguiseConfig.redirectUrl, baseUrl);
        if (redirectUrl) {
            return new Response(null, {
                status: 302,
                headers: {
                    Location: redirectUrl,
                    // 伪装响应绝不能被边缘缓存：否则可能被缓存后被已登录用户命中，
                    // 或泄露给搜索引擎/第三方来源。
                    'Cache-Control': 'no-store, no-cache, must-revalidate',
                    'CDN-Cache-Control': 'no-store',
                    'Surrogate-Control': 'no-store',
                },
            });
        }
    }
    return renderDisguisePage(disguiseConfig);
}

/** 转义 HTML 属性/文本，避免配置里的引号破坏页面结构。 */
function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 计算伪装页「返回首页」的目标：优先使用配置的 redirectUrl，
 * 避免指向本站根路径造成死循环（根路径本身就会再次触发伪装）。
 * @param {Object} [disguiseConfig]
 * @returns {string} 空字符串表示不渲染该链接
 */
function resolveHomeHref(disguiseConfig) {
    if (disguiseConfig && typeof disguiseConfig.redirectUrl === 'string') {
        const trimmed = disguiseConfig.redirectUrl.trim();
        if (trimmed) {
            const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
            if (!hasScheme && !trimmed.startsWith('/') && !trimmed.startsWith('//')) {
                return `https://${trimmed}`;
            }
            // 站内相对路径会回到本站根路径并再次触发伪装，故不渲染
            if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
                return trimmed;
            }
        }
    }
    return '';
}

function normalizeRedirectUrl(rawUrl, baseUrl) {
    if (typeof rawUrl !== 'string') {
        return null;
    }

    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }

    let candidate = trimmed;
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(candidate);
    if (!hasScheme && !candidate.startsWith('/') && !candidate.startsWith('//')) {
        candidate = `https://${candidate}`;
    }

    try {
        const normalized = encodeURI(candidate);
        const resolved = baseUrl ? new URL(normalized, baseUrl) : new URL(normalized);
        if (!['http:', 'https:'].includes(resolved.protocol)) {
            return null;
        }
        return resolved.toString();
    } catch (error) {
        return null;
    }
}
