/**
 * 单份导航配置：侧栏、移动底栏、命令面板共用，避免三处各写一份。
 * labelKey 走 i18n shell.*；icon 为 components/glass/icons.js 的 Lucide 名。
 */
export const NAV_GROUPS = [
    {
        id: 'main',
        labelKey: 'shell.groupMain',
        items: [
            { id: 'overview', labelKey: 'shell.overview', path: '/overview', icon: 'overview' },
            {
                id: 'sources',
                labelKey: 'shell.sources',
                path: '/sources',
                icon: 'sources',
                children: [
                    {
                        id: 'sources-subscriptions',
                        labelKey: 'shell.sourceSubscriptions',
                        path: '/sources?tab=subscriptions',
                        icon: 'subscriptions',
                    },
                    {
                        id: 'sources-nodes',
                        labelKey: 'shell.sourceNodes',
                        path: '/sources?tab=nodes',
                        icon: 'nodes',
                    },
                ],
            },
            { id: 'profiles', labelKey: 'shell.profiles', path: '/profiles', icon: 'profiles' },
            { id: 'rules', labelKey: 'shell.rules', path: '/rules', icon: 'rules' },
            // 公开页直达入口：侧栏/命令面板共用此配置，移动端在「更多」抽屉单列
            { id: 'public', labelKey: 'shell.publicPage', path: '/explore', icon: 'globe' },
        ],
    },
    {
        id: 'system',
        labelKey: 'shell.groupSystem',
        items: [
            { id: 'data', labelKey: 'shell.data', path: '/data', icon: 'data' },
            {
                id: 'settings',
                labelKey: 'shell.settings',
                path: '/settings/basic',
                icon: 'settings',
                matchPrefix: '/settings',
            },
        ],
    },
];

// 高频在前：基础 / 公开页 / 转换与输出 / 安全 / 通知（含定时任务）/ AI / 系统与数据。
// 旧 /settings/cron 深链接在 SettingsView 映射到 notify，不再单独占一个分区。
export const SETTINGS_SECTIONS = [
    { id: 'basic', labelKey: 'shell.settingsSections.basic', icon: 'settings' },
    { id: 'public', labelKey: 'shell.settingsSections.public', icon: 'globe' },
    { id: 'transform', labelKey: 'shell.settingsSections.transform', icon: 'sliders' },
    { id: 'inspection', labelKey: 'shell.settingsSections.inspection', icon: 'shield' },
    { id: 'security', labelKey: 'shell.settingsSections.security', icon: 'shield' },
    { id: 'notify', labelKey: 'shell.settingsSections.notify', icon: 'bell' },
    { id: 'ai', labelKey: 'shell.settingsSections.ai', icon: 'command' },
    { id: 'advanced', labelKey: 'shell.settingsSections.advanced', icon: 'database' },
];

/** 移动底栏 5 项：概览 / 订阅源 / 订阅组 / 更多 / 设置 */
export const MOBILE_NAV_ITEMS = [
    { id: 'overview', labelKey: 'shell.overview', path: '/overview', icon: 'overview' },
    { id: 'sources', labelKey: 'shell.sources', path: '/sources', icon: 'sources' },
    { id: 'profiles', labelKey: 'shell.profiles', path: '/profiles', icon: 'profiles' },
    { id: 'more', labelKey: 'shell.more', path: null, icon: 'more' },
    {
        id: 'settings',
        labelKey: 'shell.settings',
        path: '/settings/basic',
        icon: 'settings',
        matchPrefix: '/settings',
    },
];

/** 命令面板的页面项（含设置子页与订阅源 tab） */
export function commandPageItems() {
    const items = [];
    for (const group of NAV_GROUPS) {
        for (const item of group.items) {
            items.push(item);
            if (item.children) items.push(...item.children);
        }
    }
    for (const section of SETTINGS_SECTIONS) {
        items.push({
            id: `settings-${section.id}`,
            labelKey: section.labelKey,
            labelPrefixKey: 'shell.settings',
            path: `/settings/${section.id}`,
            icon: section.icon,
        });
    }
    return items;
}

export function isNavItemActive(item, route) {
    if (!item?.path) return false;
    const [itemPath, itemQuery] = item.path.split('?');
    if (item.matchPrefix) return route.path.startsWith(item.matchPrefix);
    if (route.path !== itemPath) {
        // /sources 子项与父项同 path，靠 tab 区分；父项在 sources 下恒亮
        return item.id === 'sources' && route.path === '/sources';
    }
    if (itemQuery) {
        const tab = new URLSearchParams(itemQuery).get('tab');
        const current = route.query?.tab || 'subscriptions';
        return tab === current;
    }
    return true;
}
