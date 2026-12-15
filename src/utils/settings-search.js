/**
 * 设置项搜索索引：每项只登记一次（去重后唯一归属分区），
 * keywords 含中英别名与字段名，搜索命中后跳到对应分区。
 */
export const SETTINGS_SEARCH_INDEX = [
    { section: 'basic', labelKey: 'shell.background', keywords: '背景 壁纸 background preset animation 动画' },
    { section: 'basic', labelKey: 'settings.defaultLanguageTitle', keywords: '语言 language locale' },
    { section: 'basic', labelKey: 'settings.customFileName', keywords: '文件名 filename FileName' },
    { section: 'basic', labelKey: 'settings.nodePersistenceTitle', keywords: '节点持久化 persistence d1 snapshot 快照' },
    { section: 'basic', labelKey: 'settings.autoUpdateInterval', keywords: '自动刷新 auto update interval' },
    { section: 'basic', labelKey: 'settings.accessLogTitle', keywords: '访问日志 access log' },
    { section: 'basic', labelKey: 'settings.trafficNodeTitle', keywords: '流量节点 traffic node 到期' },
    { section: 'basic', labelKey: 'settings.customAdminPath', keywords: '登录路径 admin path customLoginPath' },
    { section: 'basic', labelKey: 'settings.disguisePageTitle', keywords: '伪装 disguise 404 redirect' },
    { section: 'public', labelKey: 'settings.publicPageAccessTitle', keywords: '公开页 public page enablePublicPage' },
    { section: 'public', labelKey: 'settings.homeHeroTitle', keywords: '首页 hero 标题 title' },
    { section: 'public', labelKey: 'settings.announcementTitle', keywords: '公告 announcement' },
    { section: 'public', labelKey: 'settings.guestbookTitle', keywords: '留言板 guestbook' },
    { section: 'public', labelKey: 'settings.customPageTitle', keywords: '自定义公开页 custom page html css iframe' },
    { section: 'public', labelKey: 'settings.clientManagerTitle', keywords: '客户端 client download 下载' },
    { section: 'transform', labelKey: 'settings.globalNodeSettingsTitle', keywords: '节点前缀 prefix 国旗 emoji flag region 地区' },
    { section: 'transform', labelKey: 'settings.transformEngineTitle', keywords: '转换引擎 subconverter backend 规则 ruleLevel' },
    { section: 'transform', labelKey: 'settings.dnsOverrideTitle', keywords: 'dns customDnsOverride' },
    { section: 'transform', labelKey: 'settings.clashEnhanceTitle', keywords: 'clash mihomo 链式代理 chain dns 分流' },
    { section: 'security', labelKey: 'shell.core.changePassword', keywords: '密码 password 改密' },
    { section: 'security', labelKey: 'shell.core.tokenTitle', keywords: 'token mytoken profileToken 订阅令牌' },
    { section: 'security', labelKey: 'shell.core.githubTitle', keywords: 'github oauth 登录' },
    { section: 'security', labelKey: 'shell.core.privateTitle', keywords: '内网 private ssrf 白名单' },
    { section: 'notify', labelKey: 'settings.telegramNotifyBotTitle', keywords: 'telegram tg 机器人 bot 通知' },
    { section: 'notify', labelKey: 'shell.notifyThresholdTitle', keywords: '到期 流量 阈值 threshold NotifyThreshold' },
    { section: 'notify', labelKey: 'settings.cronTitle', keywords: '定时 cron scheduled secret' },
    { section: 'ai', labelKey: 'shell.settingsSections.ai', keywords: 'ai api key model 模型 baseUrl' },
    { section: 'inspection', labelKey: 'shell.settingsSections.inspection', keywords: '节点检测 node inspection 入口 ip 质量 可用性 availability' },
    { section: 'inspection', labelKey: 'inspection.ipTitle', keywords: 'ip 风险 risk asn 机房 家宽 ipapi ipinfo 情报' },
    { section: 'inspection', labelKey: 'inspection.blacklistTitle', keywords: '黑名单 blacklist 排除 恢复 自动排除 hide unavailable' },
    { section: 'inspection', labelKey: 'inspection.realTitle', keywords: '真实检测 real checker 出口 exit sing-box mihomo' },
    { section: 'advanced', labelKey: 'systemSettings.storageTypeTitle', keywords: '存储 storage kv d1 迁移 migration' },
    { section: 'advanced', labelKey: 'systemSettings.externalApiTitle', keywords: '外部 api external token' },
    { section: 'advanced', labelKey: 'shell.settingsDataLinkTitle', keywords: '备份 backup webdav 导入 导出 import export restore' },
    { section: 'advanced', labelKey: 'shell.core.dangerTitle', keywords: '恢复出厂 reset factory danger 危险' },
];

export function searchSettings(query, translate) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_SEARCH_INDEX.filter((item) => {
        const label = translate ? String(translate(item.labelKey) || '') : '';
        return `${label} ${item.keywords} ${item.section}`.toLowerCase().includes(q);
    }).slice(0, 8);
}
