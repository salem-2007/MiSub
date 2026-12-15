/** Token / 自定义路径校验（唯一实现，安全分区与基础分区共用）。 */
export const RESERVED_PATHS = [
    'settings', 'login', 'groups', 'nodes', 'subscriptions', 'dashboard', 'api',
    'explore', 'sub', 'cron', 'assets', '@vite', 'public', 'profile', 'offline',
    'logout', 'auth_debug', 'auth_check', 'data', 'kv_test', 'clients', 'system',
    'github', 'telegram', 'test_notification', 'misubs', 'node_count',
    'fetch_external_url', 'batch_update_nodes', 'subscription_nodes',
    'debug_subscription', 'preview',
];

export const getPathSegment = (value) =>
    String(value || '').replace(/^\/+/, '').split('/')[0].toLowerCase();

export const hasInvalidTokenChars = (value) => /[\s/?#]/.test(String(value || ''));

/** @returns {'chars'|'reserved'|''} */
export function tokenErrorKind(value) {
    if (!value) return '';
    if (hasInvalidTokenChars(value)) return 'chars';
    return RESERVED_PATHS.includes(getPathSegment(value)) ? 'reserved' : '';
}
