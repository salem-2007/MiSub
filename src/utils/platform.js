/**
 * 平台识别与公开页客户端筛选（纯函数，便于单测）。
 * 平台 id 与后端客户端 platforms 字段一致：
 * ios / android / windows / macos / linux / HarmonyOS。
 */
export const PLATFORM_ORDER = ['ios', 'android', 'windows', 'macos', 'linux', 'HarmonyOS'];

export const PLATFORM_LABELS = {
    ios: 'iOS',
    android: 'Android',
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    HarmonyOS: 'HarmonyOS',
};

/** 从 UA 识别平台；识别不出返回 null。iPadOS 桌面 UA 靠触摸点数区分。 */
export function detectPlatform(ua = '', maxTouchPoints = 0) {
    const s = String(ua || '');
    if (/HarmonyOS|OpenHarmony/i.test(s)) return 'HarmonyOS';
    if (/iPhone|iPad|iPod/i.test(s)) return 'ios';
    if (/Android/i.test(s)) return 'android';
    if (/Macintosh|Mac OS X/i.test(s)) return maxTouchPoints > 1 ? 'ios' : 'macos';
    if (/Windows/i.test(s)) return 'windows';
    if (/Linux/i.test(s)) return 'linux';
    return null;
}

/** 客户端列表里实际出现的平台（按固定顺序），用于渲染筛选标签。 */
export function availablePlatforms(clients = []) {
    const present = new Set();
    for (const client of clients || []) {
        for (const p of client?.platforms || []) present.add(p);
    }
    return PLATFORM_ORDER.filter((p) => present.has(p));
}

/**
 * 按筛选平台取客户端：'all' 时识别平台的客户端排前面；
 * 未展开时只截前 limit 个（公开页默认 4），其余靠「查看全部」展开。
 */
export function filterClients(clients = [], filter = 'all', detected = null, expanded = false, limit = 4) {
    const list = Array.isArray(clients) ? clients : [];
    let result;
    if (filter && filter !== 'all') {
        result = list.filter((c) => (c.platforms || []).includes(filter));
    } else if (detected) {
        const mine = list.filter((c) => (c.platforms || []).includes(detected));
        const rest = list.filter((c) => !(c.platforms || []).includes(detected));
        result = [...mine, ...rest];
    } else {
        result = [...list];
    }
    return expanded ? result : result.slice(0, limit);
}

/** 当前筛选下总数（决定是否显示「查看全部」）。 */
export function countClients(clients = [], filter = 'all') {
    const list = Array.isArray(clients) ? clients : [];
    if (!filter || filter === 'all') return list.length;
    return list.filter((c) => (c.platforms || []).includes(filter)).length;
}
