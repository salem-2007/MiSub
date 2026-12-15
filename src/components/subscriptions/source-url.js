/**
 * 订阅地址脱敏展示：只保留协议与主机，路径/查询/凭据全部打码。
 * 非 http(s) 链接（如 vmess:// 节点链接，主机位即载荷）只保留协议。
 * 复制按钮仍复制完整地址，脱敏仅用于界面展示，避免截图/投屏泄露 token。
 */
export function maskSourceUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            const port = parsed.port ? `:${parsed.port}` : '';
            return `${parsed.protocol}//${parsed.hostname}${port}/•••`;
        }
        return `${parsed.protocol}//•••`;
    } catch {
        return '•••';
    }
}
