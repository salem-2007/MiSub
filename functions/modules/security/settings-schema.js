/**
 * settings / 订阅 / 分组的数据版本化与幂等懒迁移。
 * - settings.schemaVersion 缺失视为 0；迁移注册表按版本顺序执行，
 *   幂等、可重复，读取时懒迁移，写回失败不阻断读取（调用方负责尽力写回）。
 * - 只新增字段，不改旧字段语义；新字段旧版代码直接忽略（回滚安全）。
 */

import { normalizeNodeInspectionSettings } from '../inspection/inspection-settings.js';

export const SETTINGS_SCHEMA_VERSION = 1;
export const COLLECTION_ITEM_SCHEMA_VERSION = 1;

const SETTINGS_MIGRATIONS = [
    {
        to: 1,
        migrate(settings) {
            // SSRF 内网白名单开关，默认关（拦截内网订阅地址）。
            if (typeof settings.allowPrivateSubscriptionUrls !== 'boolean') {
                settings.allowPrivateSubscriptionUrls =
                    settings.allowPrivateSubscriptionUrls === true;
            }
            settings.schemaVersion = 1;
            return settings;
        },
    },
];

/**
 * 迁移 settings 对象。返回 { settings, migrated, fromVersion }。
 * 不修改入参（浅拷贝后迁移）。
 */
export function migrateSettings(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const fromVersion = Number.isInteger(source.schemaVersion) ? source.schemaVersion : 0;
    let settings = { ...source };
    let migrated = false;
    for (const step of SETTINGS_MIGRATIONS) {
        if (fromVersion < step.to) {
            settings = step.migrate(settings);
            migrated = true;
        }
    }
    if (!Number.isInteger(settings.schemaVersion)) {
        settings.schemaVersion = SETTINGS_SCHEMA_VERSION;
        migrated = true;
    }
    if (typeof settings.allowPrivateSubscriptionUrls !== 'boolean') {
        settings.allowPrivateSubscriptionUrls = settings.allowPrivateSubscriptionUrls === true;
    }
    // Telegram 运维新字段（只新增不改旧）：管理员白名单 + AI 配置，缺失补默认值
    if (!Array.isArray(settings.telegramAdminChatIds)) {
        settings.telegramAdminChatIds =
            settings.telegramAdminChatIds == null || settings.telegramAdminChatIds === ''
                ? []
                : [String(settings.telegramAdminChatIds)];
    }
    const telegramOps =
        settings.telegramOps &&
        typeof settings.telegramOps === 'object' &&
        !Array.isArray(settings.telegramOps)
            ? settings.telegramOps
            : {};
    settings.telegramOps = {
        enabled: telegramOps.enabled !== false,
        allowCommands: telegramOps.allowCommands !== false,
        allowImport: telegramOps.allowImport !== false,
        notifyOnChange: telegramOps.notifyOnChange === true,
        spoilerSensitive: telegramOps.spoilerSensitive !== false,
    };
    const aiOps =
        settings.aiOps && typeof settings.aiOps === 'object' && !Array.isArray(settings.aiOps)
            ? settings.aiOps
            : {};
    settings.aiOps = {
        enabled: aiOps.enabled === true,
        baseUrl: typeof aiOps.baseUrl === 'string' ? aiOps.baseUrl : '',
        apiKey: typeof aiOps.apiKey === 'string' ? aiOps.apiKey : '',
        model: typeof aiOps.model === 'string' ? aiOps.model : '',
        headers:
            aiOps.headers && typeof aiOps.headers === 'object' && !Array.isArray(aiOps.headers)
                ? Object.fromEntries(
                      Object.entries(aiOps.headers)
                          .filter(([k, v]) => typeof k === 'string' && typeof v === 'string')
                          .slice(0, 20)
                  )
                : {},
    };
    const githubOAuth =
        settings.githubOAuth &&
        typeof settings.githubOAuth === 'object' &&
        !Array.isArray(settings.githubOAuth)
            ? settings.githubOAuth
            : {};
    settings.githubOAuth = {
        clientId: typeof githubOAuth.clientId === 'string' ? githubOAuth.clientId : '',
        clientSecret:
            typeof githubOAuth.clientSecret === 'string' ? githubOAuth.clientSecret : '',
        allowedUsers:
            typeof githubOAuth.allowedUsers === 'string' ? githubOAuth.allowedUsers : '',
    };
    // 节点检测设置（增量字段）：深合并默认值 + 校验，旧数据无此字段时补齐
    settings.nodeInspection = normalizeNodeInspectionSettings(settings.nodeInspection);
    // 公开页附加功能开关（增量字段）：Star 弹窗 / 访问计数 / 龙娘看板娘，
    // 旧数据缺失时默认全开，只有显式 false 才关闭。
    const publicPageExtras =
        settings.publicPageExtras &&
        typeof settings.publicPageExtras === 'object' &&
        !Array.isArray(settings.publicPageExtras)
            ? settings.publicPageExtras
            : {};
    settings.publicPageExtras = {
        starPromptEnabled: publicPageExtras.starPromptEnabled !== false,
        visitCounterEnabled: publicPageExtras.visitCounterEnabled !== false,
        mascotEnabled: publicPageExtras.mascotEnabled !== false,
    };
    return { settings, migrated, fromVersion };
}

/** 订阅/分组对象补可选 schemaVersion（幂等，不覆盖已有更高版本）。 */
export function migrateCollectionItems(items) {
    if (!Array.isArray(items)) return { items, migrated: false };
    let migrated = false;
    const next = items.map((item) => {
        if (!item || typeof item !== 'object') return item;
        if (Number.isInteger(item.schemaVersion)) return item;
        migrated = true;
        return { ...item, schemaVersion: COLLECTION_ITEM_SCHEMA_VERSION };
    });
    return { items: next, migrated };
}

export const DEFAULT_MYTOKEN = 'auto';
export const DEFAULT_PROFILE_TOKEN = 'profiles';

/**
 * 默认 token 状态标记（供前端强提示，不自动轮换、不断旧链接）。
 * 入参为合并默认值后的 settings。
 */
export function getDefaultTokenStatus(settings = {}) {
    const mytoken = settings?.mytoken ?? DEFAULT_MYTOKEN;
    const profileToken = settings?.profileToken ?? DEFAULT_PROFILE_TOKEN;
    return {
        mytokenIsDefault: mytoken === DEFAULT_MYTOKEN,
        profileTokenIsDefault: profileToken === DEFAULT_PROFILE_TOKEN,
        hasDefaultToken: mytoken === DEFAULT_MYTOKEN || profileToken === DEFAULT_PROFILE_TOKEN,
    };
}
