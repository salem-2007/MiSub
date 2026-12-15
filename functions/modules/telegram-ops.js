/**
 * Telegram 机器人 AI 运维管理（后端核心）。
 *
 * 与旧推送/导入 bot 共用同一 Bot Token 配置，但消息路由分开：
 * - 本模块负责运维指令（/status /subs /nodes /profiles /refresh /check /add）、
 *   自然语言 AI 意图解析、写操作二次确认与审计日志；
 * - 旧命令（/list /delete /bind 等）与 TG 推送通知保持原有实现，
 *   仅在 webhook 入口统一过管理员白名单闸门，旧写命令同样走二次确认。
 *
 * 安全约定：
 * - 只响应管理员白名单 Chat ID，非白名单一律忽略不回（webhook 仍 200）；
 * - 写操作（新增/删除/停用/启用/清理/刷新/旧写命令）必须 inline keyboard
 *   二次确认，确认令牌短期有效、一次性、绑定 chat+操作者，防重放/伪造；
 * - AI 只做意图解析与工具编排，写工具走同一确认流程，不能绕过；
 * - 发给 AI 的上下文与审计日志均脱敏：不含 Bot Token、订阅链接全文、
 *   节点链接、密码与 AI key；用户消息里的链接先替换为占位符再发给 AI，
 *   工具执行时本地还原，AI 无法看到也无法伪造链接。
 */

import { KV_KEY_SETTINGS, KV_KEY_GUESTBOOK, SYSTEM_CONSTANTS } from './config.js';
import {
    card,
    kv,
    esc,
    spoiler,
    foldable,
    trafficBar,
    listBlock,
    joinBlocks,
    paginateList,
    paginationRow,
    numberButtons,
    keyboard,
    btn,
    splitTelegramText,
    CARD_PAGE_SIZE,
} from './telegram-cards.js';
import { buildQrPng } from './telegram-qr.js';
import { TOGGLEABLE_GROUPS, normalizeClashEnhance } from './subscription/clash-enhance.js';
import { normalizeNodeInspectionSettings } from './inspection/inspection-settings.js';
import { createJsonResponse, escapeHtml, JSON_BODY_LIMITS, readJsonWithLimit } from './utils.js';
import { extractValidNodes } from './utils/node-parser.js';
import {
    safeFetchSubscription,
    readResponseArrayBufferWithLimit,
    redactLogText,
} from './security-utils.js';

export const TELEGRAM_OPS_COMMANDS = [
    '/start',
    '/menu',
    '/help',
    '/status',
    '/subs',
    '/nodes',
    '/profiles',
    '/profile',
    '/sub',
    '/detail',
    '/search',
    '/refresh',
    '/check',
    '/inspect',
    '/blacklist',
    '/rules',
    '/settings',
    '/guestbook',
    '/logs',
    '/history',
    '/backup',
    '/alerts',
    '/expiring',
    '/cleanup',
    '/version',
    '/webhook',
    '/whoami',
    '/ping',
    '/add',
    '/ai',
    '/botcommands',
];
/** 指令别名 -> 标准指令（旧命令名保留兼容）。 */
export const TELEGRAM_OPS_ALIASES = {
    '/stats': '/status',
    '/subscriptions': '/subs',
    '/airports': '/subs',
    '/groups': '/profiles',
    '/find': '/search',
    '/gb': '/guestbook',
    '/log': '/logs',
    '/rule': '/rules',
    '/setting': '/settings',
    '/config': '/settings',
    '/warn': '/alerts',
    '/warnings': '/alerts',
    '/id': '/whoami',
};
export const OPS_CONFIRM_TTL_MS = 5 * 60 * 1000;
export const OPS_PAGE_SIZE = CARD_PAGE_SIZE;
const TG_TEXT_LIMIT = 3900;
const PENDING_KEY_PREFIX = 'tg_ops_pending:';
const NODE_PROTOCOLS = [
    'ss://',
    'ssr://',
    'vmess://',
    'vless://',
    'trojan://',
    'hysteria://',
    'hysteria2://',
    'hy2://',
    'tuic://',
    'snell://',
    'anytls://',
    'wireguard://',
    'socks5://',
    'socks5-tls://',
    'socks://',
];

// ==================== 配置解析 ====================

export function normalizeIdList(value) {
    const raw = Array.isArray(value)
        ? value
        : typeof value === 'string'
          ? value.split(/[,，\s]+/)
          : value == null || value === ''
            ? []
            : [value];
    const seen = new Set();
    const ids = [];
    for (const item of raw) {
        const id = String(item ?? '').trim();
        if (!/^-?\d+$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

/**
 * 解析 AI 运维配置：环境变量优先于 settings.aiOps。
 * 返回的 apiKey 只供服务端调用，禁止回显前端/写日志。
 */
const BLOCKED_AI_HEADERS = new Set(['authorization', 'content-type', 'host', 'content-length', 'connection']);
export function normalizeAiHeaders(input) {
    const out = {};
    const entries = Array.isArray(input)
        ? input.map((h) => [h?.name, h?.value])
        : input && typeof input === 'object'
          ? Object.entries(input)
          : [];
    for (const [rawName, rawValue] of entries.slice(0, 20)) {
        const name = String(rawName || '').trim();
        const value = String(rawValue ?? '').trim();
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || !value || value.length > 500) continue;
        if (BLOCKED_AI_HEADERS.has(name.toLowerCase())) continue;
        out[name] = value;
    }
    return out;
}
export function maskSecret(value) {
    const v = String(value || '');
    return v ? `••••${v.slice(-4)}` : '未设置';
}
function isSensitiveHeader(name) {
    return /(key|token|secret|auth|cookie|password)/i.test(name);
}

export function resolveAiOpsConfig(settings = {}, env = {}) {
    const stored = settings?.aiOps && typeof settings.aiOps === 'object' ? settings.aiOps : {};
    const envBaseUrl = String(env?.AI_OPS_BASE_URL || '').trim();
    const envApiKey = String(env?.AI_OPS_API_KEY || '').trim();
    const envModel = String(env?.AI_OPS_MODEL || '').trim();
    const baseUrl = (envBaseUrl || String(stored.baseUrl || '').trim()).replace(/\/+$/, '');
    const apiKey = envApiKey || String(stored.apiKey || '').trim();
    const model = envModel || String(stored.model || '').trim();
    let envHeaders = null;
    if (env?.AI_OPS_HEADERS) {
        try { envHeaders = normalizeAiHeaders(JSON.parse(env.AI_OPS_HEADERS)); } catch { envHeaders = {}; }
    }
    const headers = envHeaders ?? normalizeAiHeaders(stored.headers);
    const envConfigured = Boolean(envBaseUrl || envApiKey || envModel || envHeaders);
    // 环境变量配置视为显式开启；settings 配置需 enabled=true。
    const enabled = envConfigured ? true : stored.enabled === true;
    return {
        enabled,
        baseUrl,
        apiKey,
        model,
        headers,
        configured: Boolean(enabled && baseUrl && apiKey && model),
        source: envConfigured ? 'env' : 'settings',
        hasStoredKey: Boolean(String(stored.apiKey || '').trim()),
    };
}

/**
 * 解析运维 bot 配置。Bot Token 与通知共用：
 * telegram_push_config.bot_token > settings.BotToken > 环境变量。
 * 管理员白名单：settings.telegramAdminChatIds 非空时以它为准；
 * 为空时回落通知 Chat ID（settings.ChatID / TELEGRAM_CHAT_ID）与
 * 旧 telegram_push_config.allowed_user_ids（私聊时 chat id == user id，
 * 保证存量用户升级后不被锁在门外）。
 */
export function resolveTelegramOpsConfig(settings = {}, env = {}) {
    const push =
        settings?.telegram_push_config && typeof settings.telegram_push_config === 'object'
            ? settings.telegram_push_config
            : {};
    const botToken =
        String(push.bot_token || '').trim() ||
        String(settings?.BotToken || '').trim() ||
        String(env?.TELEGRAM_PUSH_BOT_TOKEN || '').trim() ||
        String(env?.TELEGRAM_BOT_TOKEN || '').trim();
    const webhookSecret =
        String(push.webhook_secret || '').trim() ||
        String(env?.TELEGRAM_PUSH_WEBHOOK_SECRET || '').trim();
    const explicitAdmins = normalizeIdList(settings?.telegramAdminChatIds);
    const legacyAllowed = normalizeIdList(
        Array.isArray(push.allowed_user_ids)
            ? push.allowed_user_ids
            : String(env?.TELEGRAM_PUSH_ALLOWED_USERS || '').split(',')
    );
    const notificationChatId =
        String(settings?.ChatID ?? '').trim() || String(env?.TELEGRAM_CHAT_ID || '').trim();
    const fallbackAdmins = normalizeIdList([notificationChatId, ...legacyAllowed]);
    const adminChatIds = explicitAdmins.length > 0 ? explicitAdmins : fallbackAdmins;
    const opsSwitches =
        settings?.telegramOps && typeof settings.telegramOps === 'object'
            ? settings.telegramOps
            : {};
    return {
        enabled: push.enabled ?? true,
        ops: {
            enabled: opsSwitches.enabled !== false,
            allowCommands: opsSwitches.allowCommands !== false,
            allowImport: opsSwitches.allowImport !== false,
            notifyOnChange: opsSwitches.notifyOnChange === true,
            // 敏感内容 spoiler 打码，默认开，设置里可关
            spoilerSensitive: opsSwitches.spoilerSensitive !== false,
        },
        botToken,
        botConfigured: Boolean(botToken),
        webhookSecret,
        webhookSecretConfigured: Boolean(webhookSecret),
        notificationChatId,
        adminChatIds,
        adminChatIdsSource: explicitAdmins.length > 0 ? 'settings' : 'fallback',
        legacyAllowedUserIds: legacyAllowed,
        ai: resolveAiOpsConfig(settings, env),
    };
}

/**
 * 管理员判定：chat 必须在白名单内，且操作者本人也要可识别为管理员——
 * 私聊（chatId==userId）天然满足；群聊里仅 chat 在白名单不够，
 * 操作者 userId 还须在白名单或旧 allowed_user_ids 内，防止群成员冒用。
 */
export function isAdminOperator({ chatId, userId } = {}, config) {
    const chat = String(chatId ?? '').trim();
    const user = String(userId ?? '').trim();
    if (!chat || !config?.adminChatIds?.includes(chat)) return false;
    if (!user || user === chat) return true;
    return config.adminChatIds.includes(user) || (config.legacyAllowedUserIds || []).includes(user);
}

// ==================== 文本与格式化 ====================

export function truncateTelegramText(text, limit = TG_TEXT_LIMIT) {
    const value = String(text ?? '');
    if (value.length <= limit) return value;
    return `${value.slice(0, limit - 20)}\n…（内容过长已截断）`;
}

export function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return '未知';
    if (value === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
    return `${(value / 1024 ** index).toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

export function isSubscriptionItem(item) {
    return /^https?:\/\//i.test(String(item?.url || ''));
}

/** 从节点链接解析服务器地址（只用于打码展示/检测，不进日志）。 */
export function nodeEndpoint(url) {
    const value = String(url || '');
    try {
        const parsed = new URL(value);
        if (parsed.hostname) {
            return {
                protocol: parsed.protocol.replace(':', ''),
                server: decodeURIComponent(parsed.hostname),
                port: parsed.port ? Number(parsed.port) : null,
            };
        }
    } catch {
        /* vmess 等 base64 链接走下面兜底 */
    }
    const match = value.match(/@([^/?#:\s]+)(?::(\d+))?/);
    if (match) {
        return {
            protocol: value.split('://')[0] || '',
            server: match[1],
            port: match[2] ? Number(match[2]) : null,
        };
    }
    return null;
}

export function endpointLabel(endpoint) {
    if (!endpoint?.server) return '未知';
    return endpoint.port ? `${endpoint.server}:${endpoint.port}` : endpoint.server;
}

/** 当前是否对敏感内容打码（默认开）。 */
export function spoilerEnabled(ctx) {
    if (typeof ctx?.spoilerSensitive === 'boolean') return ctx.spoilerSensitive;
    return ctx?.settings?.telegramOps?.spoilerSensitive !== false;
}

export function sensitive(ctx, value) {
    return spoiler(value, spoilerEnabled(ctx));
}

function expiryInfo(item, now = Date.now()) {
    const expire = Number(item?.userInfo?.expire || 0);
    if (!expire) return null;
    const expiryMs = expire > 1e12 ? expire : expire * 1000;
    const days = Math.ceil((expiryMs - now) / 86400000);
    return { expiryMs, days, date: new Date(expiryMs).toISOString().slice(0, 10) };
}

function trafficInfo(item) {
    const info = item?.userInfo || {};
    const total = Number(info.total || 0);
    if (!total) return null;
    const used = Number(info.upload || 0) + Number(info.download || 0);
    return { used, total, percent: Math.min(999, Math.round((used / total) * 100)) };
}

/** 订阅元数据（脱敏：不含 url），供列表展示与 AI 上下文共用。 */
export function subscriptionMeta(item, now = Date.now()) {
    const expiry = expiryInfo(item, now);
    const traffic = trafficInfo(item);
    return {
        id: String(item?.id || ''),
        name: String(item?.name || '未命名'),
        enabled: item?.enabled !== false,
        nodeCount: Number(item?.nodeCount || 0) || 0,
        group: String(item?.group || ''),
        lastUpdate: item?.lastUpdate || item?.updated_at || null,
        lastError: item?.lastError ? redactLogText(String(item.lastError)).slice(0, 120) : null,
        expireDate: expiry?.date || null,
        expireDays: expiry ? expiry.days : null,
        trafficUsed: traffic?.used ?? null,
        trafficTotal: traffic?.total ?? null,
        trafficPercent: traffic?.percent ?? null,
    };
}

function paginate(items, page = 1, pageSize = OPS_PAGE_SIZE) {
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
    return {
        page: current,
        totalPages,
        slice: items.slice((current - 1) * pageSize, current * pageSize),
        offset: (current - 1) * pageSize,
    };
}

function pageFooter(page, totalPages, command) {
    return totalPages > 1
        ? `\n第 ${page}/${totalPages} 页，发送 ${command} ${page + 1 <= totalPages ? page + 1 : 1} 翻页`
        : '';
}

export function buildStatusText({ subscriptions = [], profiles = [], now = Date.now() } = {}) {
    const subs = subscriptions.filter(isSubscriptionItem);
    const nodes = subscriptions.filter((item) => !isSubscriptionItem(item));
    const enabledSubs = subs.filter((item) => item.enabled !== false).length;
    const enabledNodes = nodes.filter((item) => item.enabled !== false).length;
    const totalNodes = subs.reduce((sum, item) => sum + (Number(item.nodeCount) || 0), 0);
    const lastRefresh = subs
        .map((item) => item.lastUpdate)
        .filter(Boolean)
        .sort()
        .at(-1);
    const expiring = subs
        .map((item) => ({ item, expiry: expiryInfo(item, now) }))
        .filter(({ expiry }) => expiry && expiry.days <= 7)
        .sort((a, b) => a.expiry.days - b.expiry.days);
    const failed = subs.filter((item) => item.lastError);
    const highTraffic = subs
        .map((item) => ({ item, traffic: trafficInfo(item) }))
        .filter(({ traffic }) => traffic && traffic.percent >= 80);
    const pending = [];
    if (expiring.length) pending.push(`⚠️ ${expiring.length} 个订阅 7 天内到期/已过期`);
    if (highTraffic.length) pending.push(`⚠️ ${highTraffic.length} 个订阅流量 ≥80%`);
    if (failed.length) pending.push(`❌ ${failed.length} 个订阅最近刷新失败`);
    const disabled = subscriptions.filter((item) => item.enabled === false).length;
    if (disabled) pending.push(`⛔ ${disabled} 项已停用`);
    const body = [
        kv('📡 订阅源', `${subs.length}（启用 ${enabledSubs}）`),
        kv('🚀 手动节点', `${nodes.length}（启用 ${enabledNodes}）`),
        kv('🧩 订阅内节点', `${totalNodes}（上次统计）`),
        kv('📁 订阅组', profiles.length),
        kv(
            '🕒 最近刷新',
            lastRefresh ? String(lastRefresh).slice(0, 19).replace('T', ' ') : '暂无记录'
        ),
        kv('⚠️ 待处理', pending.length ? pending.join('；') : '无', { raw: false }),
    ].join('\n');
    let extra = '';
    if (expiring.length) {
        extra =
            `\n\n<b>临期订阅</b>\n` +
            expiring
                .slice(0, 5)
                .map(
                    ({ item, expiry }) =>
                        `• ${esc(item.name || '未命名')}：${expiry.days < 0 ? '已过期 ❌' : `剩 ${expiry.days} 天 ⚠️`}（${expiry.date}）`
                )
                .join('\n');
    }
    return truncateTelegramText(card('📊 <b>MiSub 状态概览</b>', body + extra));
}

function subWarningIcon(meta) {
    if (meta.expireDays !== null && meta.expireDays < 0) return ' ❌';
    if (
        (meta.expireDays !== null && meta.expireDays <= 7) ||
        (meta.trafficPercent !== null && meta.trafficPercent >= 80)
    )
        return ' ⚠️';
    return '';
}

function subBlock(item, index, now) {
    const meta = subscriptionMeta(item, now);
    const lines = [];
    const first = [];
    if (meta.nodeCount) first.push(`🧩 ${meta.nodeCount} 节点`);
    if (meta.trafficTotal) first.push(`📊 ${trafficBar(meta.trafficPercent)}`);
    if (first.length) lines.push(first.join(' · '));
    if (meta.trafficTotal)
        lines.push(
            `💾 ${formatBytes(meta.trafficUsed)} / ${formatBytes(meta.trafficTotal)}`
        );
    if (meta.expireDate)
        lines.push(
            meta.expireDays < 0
                ? `⏳ 已过期（${meta.expireDate}）❌`
                : `⏳ 到期 ${meta.expireDate}（剩 ${meta.expireDays} 天）${meta.expireDays <= 7 ? ' ⚠️' : ''}`
        );
    if (meta.group) lines.push(`📁 分组 ${esc(meta.group)}`);
    if (meta.lastError) lines.push('❌ 最近刷新失败');
    return listBlock(
        `<b>${index}. ${meta.enabled ? '✅' : '⛔'} ${esc(meta.name)}</b>${subWarningIcon(meta)}`,
        lines
    );
}

export function buildSubsText(subscriptions = [], page = 1, now = Date.now()) {
    const subs = subscriptions.filter(isSubscriptionItem);
    if (!subs.length)
        return card('📡 <b>订阅源</b>', '暂无订阅源。发送 /add <订阅链接> 添加。');
    const { slice, page: current, totalPages, offset } = paginateList(subs, page);
    const blocks = slice.map((item, index) => subBlock(item, offset + index + 1, now));
    return truncateTelegramText(
        card(
            `📡 <b>订阅源</b> · 共 ${subs.length} 个`,
            joinBlocks(blocks),
            `第 ${current}/${totalPages} 页 · 点编号看详情`
        )
    );
}

function nodeBlock(item, index) {
    const protocol =
        String(item.url || '')
            .split('://')[0]
            .toUpperCase() || 'NODE';
    const lines = [`🔌 ${esc(protocol)}${item.group ? ` · 📁 ${esc(item.group)}` : ''}`];
    const endpoint = nodeEndpoint(item.url);
    if (endpoint?.server) lines.push(`🖥️ ${spoiler(endpointLabel(endpoint), true)}`);
    return listBlock(
        `<b>${index}. ${item.enabled === false ? '⛔' : '✅'} ${esc(item.name || '未命名')}</b>`,
        lines
    );
}

export function buildNodesText(subscriptions = [], page = 1) {
    const nodes = subscriptions.filter((item) => !isSubscriptionItem(item));
    if (!nodes.length)
        return card('🚀 <b>手动节点</b>', '暂无手动节点。发送 /add <节点链接> 添加。');
    const { slice, page: current, totalPages, offset } = paginateList(nodes, page);
    const blocks = slice.map((item, index) => nodeBlock(item, offset + index + 1));
    return truncateTelegramText(
        card(
            `🚀 <b>手动节点</b> · 共 ${nodes.length} 个`,
            joinBlocks(blocks),
            `第 ${current}/${totalPages} 页 · 点编号看详情`
        )
    );
}

function profileBlock(profile, index, subscriptions = []) {
    const subCount = Array.isArray(profile.subscriptions) ? profile.subscriptions.length : 0;
    const nodeCount = Array.isArray(profile.manualNodes) ? profile.manualNodes.length : 0;
    const byId = new Map(subscriptions.map((item) => [String(item.id), item]));
    let totalNodes = nodeCount;
    for (const id of profile.subscriptions || []) {
        totalNodes += Number(byId.get(String(id))?.nodeCount) || 0;
    }
    return listBlock(
        `<b>${index}. ${profile.enabled === false ? '⛔' : '✅'} ${esc(profile.name || '未命名')}</b>`,
        [
            `📡 ${subCount} 订阅 · 🚀 ${nodeCount} 节点${totalNodes ? ` · 🧩 约 ${totalNodes} 节点` : ''}`,
            `${profile.isPublic ? '🌐 公开' : '🔒 私有'}${profile.ruleLevel ? ` · 📏 规则 ${esc(profile.ruleLevel)}` : ''}`,
        ]
    );
}

export function buildProfilesText(profiles = [], page = 1, subscriptions = []) {
    if (!profiles.length)
        return card('📁 <b>订阅组</b>', '暂无订阅组。发送 /profiles create <名称> 新建。');
    const { slice, page: current, totalPages, offset } = paginateList(profiles, page);
    const blocks = slice.map((profile, index) =>
        profileBlock(profile, offset + index + 1, subscriptions)
    );
    return truncateTelegramText(
        card(
            `📁 <b>订阅组</b> · 共 ${profiles.length} 个`,
            joinBlocks(blocks),
            `第 ${current}/${totalPages} 页 · 点编号看详情`
        )
    );
}

export const HELP_CATEGORIES = [
    ['menu', '🏠 菜单状态'],
    ['subs', '📡 订阅源'],
    ['nodes', '🚀 手动节点'],
    ['profiles', '📁 订阅组'],
    ['rules', '📏 规则'],
    ['inspect', '🔍 检测黑名单'],
    ['settings', '⚙️ 设置'],
    ['data', '💾 备份日志留言'],
    ['ai', '🤖 AI 自然语言'],
    ['legacy', '🧰 旧命令'],
];

const HELP_BODIES = {
    menu: [
        '/menu - 主菜单（按钮操作）',
        '/status - 状态概览卡片',
        '/alerts - 流量/到期/失败预警',
        '/version - 版本与运行状态',
        '/whoami - 我的 Chat ID 与白名单状态',
        '/help [分类] - 本帮助',
    ],
    subs: [
        '/subs [页] - 订阅源列表卡片（每页 6 个）',
        '/subs <序号/名称> - 订阅源详情',
        '/subs refresh [序号/名称] - 刷新（留空全部，需确认）',
        '/subs enable|disable|delete <序号/名称> - 启停/删除（需确认）',
        '/subs rename <序号/名称> <新名称> - 重命名（需确认）',
        '/subs add <链接> [名称] - 添加订阅源（需确认）',
        '/refresh [序号/名称] - 同 /subs refresh',
        '/expiring [天数] - 到期预警',
    ],
    nodes: [
        '/nodes [页] - 手动节点列表卡片（每页 6 个）',
        '/nodes <序号/名称> - 节点详情（链接打码）',
        '/nodes search <关键词> - 搜索节点',
        '/nodes check <序号/名称> - 延迟/IP 检测',
        '/nodes enable|disable|delete <序号/名称> - 启停/删除（需确认）',
        '/nodes rename <序号/名称> <新名称> - 重命名（需确认）',
        '/nodes add <节点链接> - 添加节点（需确认）',
        '/search <关键词> - 跨订阅/节点/订阅组搜索',
        '/cleanup - 清理重复/过期/失效（需确认）',
    ],
    profiles: [
        '/profiles [页] - 订阅组列表卡片',
        '/profiles <序号/名称> - 订阅组详情',
        '/sub [序号/名称] [clash|singbox|loon|...] - 复制订阅链接（打码）',
        '/profiles qr <序号/名称> - 订阅链接二维码',
        '/profiles create <名称> - 新建订阅组（需确认）',
        '/profiles rename <序号/名称> <新名称> - 重命名（需确认）',
        '/profiles enable|disable|public|private <序号/名称> - 启停/公开（需确认）',
        '/profiles delete <序号/名称> - 删除订阅组（需确认）',
        '/bind /unbind - 绑定导入默认订阅组（旧命令）',
    ],
    rules: [
        '/rules - 全局操作符链（筛选/重命名/排序/去重）',
        '/rules profile <序号/名称> - 订阅组操作符链',
        '/rules sub <序号/名称> - 订阅源操作符链',
        '/rules toggle [profile:X|sub:X] <序号> - 启停某条操作符（需确认）',
        '/rules add-filter [作用域] include|exclude <正则> - 加筛选（需确认）',
        '/rules add-rename [作用域] <正则> -> <替换> - 加重命名（需确认）',
        '/rules del [作用域] <序号> - 删除操作符（需确认）',
        '/rules move [作用域] <序号> up|down - 调整顺序（需确认）',
        '/rules clash [on|off] - Clash 分流增强开关',
        '/rules group <组名> enable|disable|default - Clash 分流组开关（需确认）',
        '/rules custom [prepend|append] - 自定义 Clash 规则',
        '/rules custom add prepend|append <规则行> - 添加（需确认）',
        '/rules custom del prepend|append <序号> - 删除（需确认）',
        '/rules level [none|base|std|full] - 全局规则档位',
    ],
    inspect: [
        '/check [序号/名称] - 订阅源测活',
        '/inspect [序号/名称] - 节点延迟 + IP 质量摘要',
        '/inspect ip <序号/名称> - 只查入口 IP 质量',
        '/inspect summary - 已有检测结果摘要',
        '/blacklist [页] - 黑名单列表',
        '/blacklist restore <序号|all> - 恢复黑名单节点（需确认）',
        '/blacklist add <节点名称> - 加入黑名单（需确认）',
    ],
    settings: [
        '/settings - 设置总览',
        '/settings basic|public|convert|notify|ai|inspect|telegram - 分区查看',
        '/settings set <路径> <值> - 修改设置（需确认），如 /settings set FileName 我的订阅',
        '/settings toggle <路径> - 开关布尔设置（需确认）',
        '改密码 / Token 轮换 / 恢复出厂请在网页端操作，机器人不接入。',
    ],
    data: [
        '/backup [data|full] - 导出备份文件（需确认）',
        '/backup status - WebDAV 备份状态',
        '/guestbook [页] - 留言板管理',
        '/guestbook show|hide|delete <序号> - 显示/隐藏/删除留言（需确认）',
        '/guestbook reply <序号> <内容> - 回复留言（需确认）',
        '/logs [页] [关键词] - 系统/审计日志',
        '/history [页] - 订阅刷新历史',
        '/webhook - Webhook 状态；/webhook set 重新设置（需确认）',
        '/botcommands - 同步机器人指令菜单（需确认）',
    ],
    ai: [
        '/ai - 查看 AI 配置；/ai set base|key|model <值> 修改（需确认）',
        '/ai header set <名称> <值> · /ai header del <名称> - 自定义请求头',
        '/ai test - 测试连接；/ai models - 列模型',
        '自然语言：配置 AI 后可直接说，如「哪个订阅快到期」「刷新机场A」',
        '「把香港节点停用」「看看黑名单」「导出备份」「规则里加个排除过期」',
        '没配 AI 时常用说法也能本地识别；写操作都会先让你确认。',
    ],
    legacy: [
        '/list - 选择节点/机场列表；/stats - 统计',
        '/info <序号> · /copy <序号> · /export [url] - 详情/复制/导出',
        '/delete /enable /disable /rename <序号> - 旧序号操作（需确认）',
        '/sort name|protocol|time|status · /dup [clean] - 排序/去重（需确认）',
        '/import <链接或Base64> - 导入（需确认）；也可直贴链接或发文件',
        '/groups [node|sub] · /grename <旧组> <新组> - 分组管理',
        '注意：旧命令序号是全部资源混排序号，新命令按类型分别编号。',
    ],
};

export function buildOpsHelpText(aiConfigured = false, category = '') {
    const key = String(category || '').trim().toLowerCase();
    if (key && HELP_BODIES[key]) {
        const label = HELP_CATEGORIES.find(([id]) => id === key)?.[1] || key;
        return card(
            `❓ <b>帮助 · ${esc(label)}</b>`,
            HELP_BODIES[key].map((line) => esc(line)).join('\n'),
            '发送 /help 返回分类，/menu 打开主菜单'
        );
    }
    const lines = HELP_CATEGORIES.map(
        ([id, label]) => `${label}：/help ${id}`
    );
    return card(
        '❓ <b>MiSub 运维帮助</b>',
        joinBlocks([
            lines.join('\n'),
            aiConfigured
                ? '💬 也可以直接说自然语言，如「哪个订阅快到期」「清理失效节点」。'
                : '💬 未配置 AI 时常用说法也能本地识别；配置 AI 后自然语言更完整。',
            '写操作都会先发确认按钮；链接/Token 默认打码，点开显示。',
        foldable([
            '旧指令仍可用：/list /stats /info /search /enable /disable /rename /delete /sort /dup /copy /export /bind /groups /grename（序号为订阅+节点混排）',
        ]),
        ]),
        '点下方按钮看分类，或发送 /menu 打开主菜单'
    );
}

export function buildHelpKeyboard() {
    const rows = [];
    for (let i = 0; i < HELP_CATEGORIES.length; i += 2) {
        rows.push(
            HELP_CATEGORIES.slice(i, i + 2).map(([id, label]) => btn(label, `opn:help:${id}`))
        );
    }
    rows.push([btn('🏠 主菜单', 'opn:menu')]);
    return keyboard(rows);
}

// ==================== 输入识别 ====================

function extractNodeName(url) {
    const hashIndex = url.indexOf('#');
    if (hashIndex !== -1) {
        const encoded = url.substring(hashIndex + 1);
        try {
            return decodeURIComponent(encoded) || '未命名节点';
        } catch {
            return encoded || '未命名节点';
        }
    }
    return `${url.split('://')[0].toUpperCase()} 节点`;
}

/**
 * 自动识别添加输入：http(s) 链接为订阅源，节点协议链接为手动节点。
 * 与旧 handleNodeInput 的识别口径一致（节点整行匹配、订阅宽松匹配）。
 */
export function classifyAddInput(text) {
    const value = String(text || '');
    const nodeUrls = [];
    for (const line of value.split('\n')) {
        const trimmed = line.trim();
        const lower = trimmed.toLowerCase();
        if (NODE_PROTOCOLS.some((protocol) => lower.startsWith(protocol))) {
            nodeUrls.push(trimmed);
        }
    }
    const subscriptionUrls = [];
    const seen = new Set();
    for (const raw of value.match(/https?:\/\/[^\s<>"'，。、；：！？）】]+/gi) || []) {
        const url = raw.replace(/[.,;:!?]+$/, '');
        if (!url || seen.has(url) || nodeUrls.includes(url)) continue;
        try {
            new URL(url);
        } catch {
            continue;
        }
        seen.add(url);
        subscriptionUrls.push(url);
    }
    const items = [
        ...subscriptionUrls.map((url) => ({
            url,
            kind: 'subscription',
            name: `订阅源 ${new URL(url).hostname}`,
        })),
        ...nodeUrls
            .filter((url) => !seen.has(url))
            .map((url) => ({ url, kind: 'node', name: extractNodeName(url) })),
    ];
    const kinds = new Set(items.map((item) => item.kind));
    return {
        kind: items.length === 0 ? 'unknown' : kinds.size > 1 ? 'mixed' : [...kinds][0],
        items,
    };
}

export function parseOpsCommand(text) {
    const value = String(text || '').trim();
    if (!value.startsWith('/')) return null;
    const [head, ...rest] = value.split(/\s+/);
    const rawCommand = head.toLowerCase().split('@')[0];
    const command = TELEGRAM_OPS_ALIASES[rawCommand] || rawCommand;
    if (!TELEGRAM_OPS_COMMANDS.includes(command)) return null;
    // /add 的参数是整段原文（可能多行多个链接），不能按空格切碎。
    const argText = value.slice(head.length).trim();
    return { command, args: rest, argText };
}

// ==================== 审计日志（脱敏） ====================

/** 审计摘要脱敏：抹掉链接全文与长 token，只保留动作与计数类信息。 */
export function redactForAudit(value) {
    if (value == null) return value;
    if (typeof value === 'string') return redactLogText(value).slice(0, 300);
    if (Array.isArray(value)) return value.slice(0, 20).map(redactForAudit);
    if (typeof value === 'object') {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (/(token|secret|password|api[_-]?key|authorization|cookie|url|link)/i.test(key)) {
                out[key] = '[REDACTED]';
            } else {
                out[key] = redactForAudit(entry);
            }
        }
        return out;
    }
    return value;
}

export function buildAuditEntry({ action, chatId, userId, status = 'ok', detail = {} } = {}) {
    return {
        type: 'token',
        token: `tg-ops:${chatId ?? 'unknown'}`,
        status,
        persistenceMode: 'full',
        summary: redactForAudit(`telegram-ops ${action}`),
        details: redactForAudit({
            action,
            chatId: String(chatId ?? ''),
            userId: String(userId ?? ''),
            ...detail,
        }),
    };
}

async function defaultAudit(env, entry) {
    try {
        const { LogService } = await import('../services/log-service.js');
        await LogService.addLog(env, entry);
    } catch {
        // 审计失败不阻断运维操作本身
    }
}

export async function recordOpsAudit(ctx, action, status = 'ok', detail = {}) {
    const entry = buildAuditEntry({
        action,
        chatId: ctx.chatId,
        userId: ctx.userId,
        status,
        detail,
    });
    try {
        if (typeof ctx.audit === 'function') {
            await ctx.audit(entry);
        } else if (typeof ctx.waitUntil === 'function') {
            // 现有日志系统有批量刷盘延迟，走 waitUntil 不拖慢 webhook 响应
            ctx.waitUntil(defaultAudit(ctx.env, entry));
        } else {
            void defaultAudit(ctx.env, entry);
        }
    } catch {
        /* ignore */
    }
}

// ==================== 二次确认（待确认操作存储） ====================

const memoryPending = new Map();

function pendingStore(ctx) {
    const adapter = ctx.adapter;
    if (adapter && typeof adapter.get === 'function' && typeof adapter.put === 'function') {
        return {
            async get(token) {
                return adapter.get(PENDING_KEY_PREFIX + token);
            },
            async set(token, record) {
                await adapter.put(PENDING_KEY_PREFIX + token, record);
            },
            async delete(token) {
                if (typeof adapter.delete === 'function') {
                    await adapter.delete(PENDING_KEY_PREFIX + token);
                } else {
                    await adapter.put(PENDING_KEY_PREFIX + token, null);
                }
            },
        };
    }
    return {
        async get(token) {
            return memoryPending.get(token) || null;
        },
        async set(token, record) {
            memoryPending.set(token, record);
        },
        async delete(token) {
            memoryPending.delete(token);
        },
    };
}

function randomToken() {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 创建待确认写操作并返回 inline keyboard。
 * record.args 可能含链接原文，只存服务端存储（短期、一次性），不进日志/消息。
 */
export async function createPendingAction(ctx, { action, args = {}, summary }) {
    const token = randomToken();
    const now = ctx.now ? ctx.now() : Date.now();
    const record = {
        action,
        args,
        summary: String(summary || action),
        chatId: String(ctx.chatId),
        userId: String(ctx.userId),
        createdAt: now,
        expiresAt: now + OPS_CONFIRM_TTL_MS,
    };
    await pendingStore(ctx).set(token, record);
    await recordOpsAudit(ctx, `${action}:pending`, 'pending', { summary: record.summary });
    return {
        token,
        text: truncateTelegramText(
            `⚠️ <b>请确认操作</b>\n\n${escapeHtml(record.summary)}\n\n确认后才会执行，5 分钟内有效。`
        ),
        reply_markup: {
            inline_keyboard: [
                [
                    { text: '✅ 确认执行', callback_data: `ops_c:${token}` },
                    { text: '❌ 取消', callback_data: `ops_x:${token}` },
                ],
            ],
        },
    };
}

/**
 * 消费待确认操作：校验令牌存在/未过期/操作者与 chat 一致，并先删除再返回，
 * 保证一次性、防重放。校验失败返回 { ok:false, reason }，绝不执行。
 */
export async function consumePendingAction(ctx, token) {
    if (!/^[a-f0-9]{16,64}$/.test(String(token || ''))) {
        return { ok: false, reason: '确认令牌无效' };
    }
    const store = pendingStore(ctx);
    const record = await store.get(token);
    if (!record || typeof record !== 'object') {
        return { ok: false, reason: '操作已失效或已处理，请重新发起' };
    }
    const now = ctx.now ? ctx.now() : Date.now();
    if (Number(record.expiresAt || 0) <= now) {
        await store.delete(token);
        return { ok: false, reason: '确认已超时，请重新发起' };
    }
    if (
        String(record.chatId) !== String(ctx.chatId) ||
        String(record.userId) !== String(ctx.userId)
    ) {
        // 操作者不一致不烧令牌：原操作者仍可在有效期内确认，防群里他人捣乱作废
        await recordOpsAudit(ctx, `${record.action}:confirm-forged`, 'denied', {});
        return { ok: false, reason: '操作者不一致，已拒绝（原操作者仍可确认）' };
    }
    await store.delete(token);
    return { ok: true, record };
}

export async function cancelPendingAction(ctx, token) {
    const result = await consumePendingAction(ctx, token);
    if (result.ok) {
        await recordOpsAudit(ctx, `${result.record.action}:cancelled`, 'cancelled', {
            summary: result.record.summary,
        });
    }
    return result;
}

// ==================== 内部服务（工具集） ====================
// ctx 约定（由 webhook handler 组装，测试可注入假实现）：
// {
//   env, settings, subscriptions, profiles, adapter, chatId, userId,
//   persistSubscriptions(), persistProfiles(), clearCaches(),
//   refreshOne(sub) / checkOne(sub) 可选注入, audit(entry) 可选, now() 可选,
//   fetchImpl 可选（AI 调用）, executeLegacy(action,args) 旧写命令执行器
// }

function findItems(ctx, target, { subscriptionsOnly = false } = {}) {
    const pool = subscriptionsOnly
        ? ctx.subscriptions.filter(isSubscriptionItem)
        : ctx.subscriptions;
    const value = String(target ?? '').trim();
    if (!value || ['all', '全部'].includes(value.toLowerCase())) return pool;
    if (/^\d+$/.test(value)) {
        const item = pool[Number(value) - 1];
        return item ? [item] : [];
    }
    const lower = value.toLowerCase();
    const exact = pool.filter(
        (item) => String(item.id) === value || String(item.name || '').toLowerCase() === lower
    );
    if (exact.length) return exact;
    return pool.filter((item) =>
        String(item.name || '')
            .toLowerCase()
            .includes(lower)
    );
}

export function itemsOfKind(ctx, kind) {
    if (kind === 'sub') return ctx.subscriptions.filter(isSubscriptionItem);
    if (kind === 'node') return ctx.subscriptions.filter((item) => !isSubscriptionItem(item));
    return ctx.subscriptions;
}

export function profilesOf(ctx) {
    return Array.isArray(ctx.profiles) ? ctx.profiles : [];
}

/**
 * 按序号/ID/名称解析单个目标。模糊匹配多个时返回 ambiguous 清单，
 * 调用方应让用户选，绝不默认对多个执行删除/停用等写操作。
 */
export function resolveSingle(pool, target) {
    const value = String(target ?? '').trim();
    if (!value) return { item: null, reason: '未指定目标' };
    if (/^\d+$/.test(value)) {
        const item = pool[Number(value) - 1];
        return item
            ? { item, index: Number(value) - 1 }
            : { item: null, reason: `序号超出范围（共 ${pool.length} 项）` };
    }
    const lower = value.toLowerCase();
    const exact = pool.filter(
        (item) =>
            String(item.id) === value ||
            String(item.customId || '') === value ||
            String(item.linkId || '') === value ||
            String(item.name || '').toLowerCase() === lower
    );
    if (exact.length === 1) return { item: exact[0], index: pool.indexOf(exact[0]) };
    if (exact.length > 1) return { item: null, ambiguous: exact, reason: '同名多项' };
    const fuzzy = pool.filter((item) =>
        String(item.name || '')
            .toLowerCase()
            .includes(lower)
    );
    if (fuzzy.length === 1) return { item: fuzzy[0], index: pool.indexOf(fuzzy[0]) };
    if (fuzzy.length > 1) return { item: null, ambiguous: fuzzy, reason: '匹配到多项' };
    return { item: null, reason: `未找到「${value}」` };
}

function ambiguousText(pool, resolved, kindLabel) {
    const lines = resolved.ambiguous
        .slice(0, 10)
        .map((item) => `${pool.indexOf(item) + 1}. ${esc(item.name || '未命名')}`)
        .join('\n');
    return `⚠️ 匹配到多个${kindLabel}，请用序号指定：\n${lines}`;
}

function parseUserInfoHeader(header) {
    const info = {};
    for (const part of String(header || '').split(';')) {
        const [key, raw] = part.trim().split('=');
        if (key && raw !== undefined)
            info[key.trim()] = /^\d+$/.test(raw.trim()) ? Number(raw) : raw.trim();
    }
    return Object.keys(info).length ? info : null;
}

async function fetchSubscriptionMeta(ctx, sub) {
    const response = await safeFetchSubscription(
        sub.url,
        { headers: { 'User-Agent': 'clash-meta/2.5.0' } },
        { allowPrivate: ctx.settings?.allowPrivateSubscriptionUrls === true, timeoutMs: 15000 }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const userInfo = parseUserInfoHeader(response.headers.get('subscription-userinfo'));
    const buffer = await readResponseArrayBufferWithLimit(response);
    const text = new TextDecoder('utf-8').decode(buffer);
    let nodeUrls = [];
    try {
        nodeUrls = extractValidNodes(text).filter((entry) => typeof entry === 'string');
    } catch {
        nodeUrls = [];
    }
    let nodeCount = nodeUrls.length;
    if (!nodeCount) {
        const decoded = (() => {
            try {
                return atob(text.replace(/\s/g, ''));
            } catch {
                return text;
            }
        })();
        nodeCount = (
            decoded.match(
                /^(ss|ssr|vmess|vless|trojan|hysteria2?|hy2|tuic|anytls|socks5?):\/\//gim
            ) || []
        ).length;
    }
    return { userInfo, nodeCount, nodeUrls };
}

async function defaultRefreshOne(ctx, sub) {
    // D1 节点持久化开启时走快照刷新（与 Cron 同一入口），否则直接拉取更新元数据。
    if (ctx.settings?.enableNodePersistence === true && ctx.env?.MISUB_DB) {
        try {
            const { isNodePersistenceEnabled, refreshSubscriptionSnapshot } =
                await import('../services/node-persistence-service.js');
            if (isNodePersistenceEnabled(ctx.env, ctx.settings)) {
                const refreshed = await refreshSubscriptionSnapshot(ctx.env, sub, {
                    reason: 'telegram-ops',
                });
                if (!refreshed.success) throw new Error(refreshed.error || '刷新失败');
                sub.nodeCount = refreshed.nodeCount;
                if (refreshed.userInfo) sub.userInfo = refreshed.userInfo;
                sub.lastError = null;
                sub.lastUpdate = new Date().toISOString();
                return { nodeCount: refreshed.nodeCount };
            }
        } catch (error) {
            if (error?.message && !/Cannot find|Failed to fetch dynamically/i.test(error.message)) {
                throw error;
            }
        }
    }
    const meta = await fetchSubscriptionMeta(ctx, sub);
    sub.nodeCount = meta.nodeCount;
    if (meta.userInfo) sub.userInfo = meta.userInfo;
    sub.lastError = null;
    sub.lastUpdate = new Date().toISOString();
    // 刷新摘要落历史（黑名单同步基线），失败不影响刷新本身
    if (ctx.adapter && meta.nodeUrls?.length) {
        try {
            const { loadInspectionContext, syncRefreshForSource } =
                await import('./inspection/inspection-service.js');
            const ictx = await loadInspectionContext(ctx.env, ctx.adapter);
            await syncRefreshForSource(ictx, {
                subscription: sub,
                currentNodes: meta.nodeUrls,
                fetchOk: true,
            });
        } catch {
            /* 历史记录失败不阻断刷新 */
        }
    }
    return meta;
}

async function defaultCheckOne(ctx, sub) {
    const meta = await fetchSubscriptionMeta(ctx, sub);
    return { ok: true, nodeCount: meta.nodeCount, userInfo: meta.userInfo };
}

async function persistAll(ctx) {
    if (typeof ctx.persistSubscriptions === 'function') await ctx.persistSubscriptions();
    if (typeof ctx.clearCaches === 'function') {
        try {
            await ctx.clearCaches();
        } catch {
            /* 缓存清理失败不回滚已保存数据 */
        }
    }
}

function generateItemId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
}

/** 只读工具：直接执行。返回 { text, data? }，text 为可直接发 TG 的 HTML。 */
export async function executeReadTool(ctx, tool, args = {}) {
    const now = ctx.now ? ctx.now() : Date.now();
    switch (tool) {
        case 'get_status':
            await recordOpsAudit(ctx, 'status', 'ok', {});
            return {
                kind: 'card',
                text: buildStatusText({
                    subscriptions: ctx.subscriptions,
                    profiles: ctx.profiles,
                    now,
                }),
                reply_markup: keyboard([
                    [btn('📡 订阅源', 'opn:subs:1'), btn('🚀 节点', 'opn:nodes:1'), btn('📁 订阅组', 'opn:profiles:1')],
                    [btn('⚠️ 预警', 'opn:alerts'), btn('🔄 刷新全部', 'opn:refresh-all'), btn('🏠 菜单', 'opn:menu')],
                ]),
            };
        case 'list_subscriptions':
            await recordOpsAudit(ctx, 'subs', 'ok', { page: Number(args.page) || 1 });
            return buildListResult(ctx, 'sub', args.page, args.group);
        case 'list_nodes':
            await recordOpsAudit(ctx, 'nodes', 'ok', { page: Number(args.page) || 1 });
            return buildListResult(ctx, 'node', args.page, args.group);
        case 'list_profiles':
            await recordOpsAudit(ctx, 'profiles', 'ok', { page: Number(args.page) || 1 });
            return buildListResult(ctx, 'profile', args.page);
        case 'get_expiring_subscriptions': {
            const days = Math.min(365, Math.max(0, Number(args.days) || 30));
            const list = ctx.subscriptions
                .filter(isSubscriptionItem)
                .map((item) => subscriptionMeta(item, now))
                .filter((meta) => meta.expireDays !== null && meta.expireDays <= days)
                .sort((a, b) => a.expireDays - b.expireDays);
            await recordOpsAudit(ctx, 'expiring', 'ok', { days, count: list.length });
            if (!list.length)
                return {
                    kind: 'card',
                    text: card('🗓️ <b>到期预警</b>', `未来 ${days} 天内没有订阅到期（或暂无到期信息）。`),
                };
            return {
                kind: 'card',
                text: truncateTelegramText(
                    card(
                        `🗓️ <b>到期预警</b> · ${days} 天内 ${list.length} 个`,
                        joinBlocks(
                            list.slice(0, 12).map((meta, index) =>
                                listBlock(
                                    `<b>${index + 1}. ${esc(meta.name)}</b>${meta.expireDays < 0 ? ' ❌' : ' ⚠️'}`,
                                    [
                                        `⏳ ${meta.expireDays < 0 ? '已过期' : `剩 ${meta.expireDays} 天`}（${meta.expireDate}）${meta.trafficPercent !== null ? ` · 📊 ${trafficBar(meta.trafficPercent)}` : ''}`,
                                    ]
                                )
                            )
                        ),
                        list.length > 12 ? `… 等 ${list.length} 个，发送 /subs 查看全部` : ''
                    )
                ),
                data: list,
            };
        }
        case 'check_health': {
            const targets = findItems(ctx, args.target, { subscriptionsOnly: true }).filter(
                (item) => item.enabled !== false || args.target
            );
            if (!targets.length) return { text: '🔍 没有可检查的订阅源（目标不存在或已停用）。发送 /subs 查看列表。' };
            const checkOne = ctx.checkOne || ((sub) => defaultCheckOne(ctx, sub));
            const results = [];
            const queue = [...targets];
            async function worker() {
                while (queue.length) {
                    const sub = queue.shift();
                    try {
                        const result = await checkOne(sub);
                        results.push({
                            name: sub.name || '未命名',
                            ok: true,
                            nodeCount: result.nodeCount,
                        });
                    } catch (error) {
                        results.push({
                            name: sub.name || '未命名',
                            ok: false,
                            error: redactLogText(error?.message || '检查失败').slice(0, 80),
                        });
                    }
                }
            }
            await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
            const failed = results.filter((result) => !result.ok);
            await recordOpsAudit(ctx, 'check', failed.length ? 'partial' : 'ok', {
                total: results.length,
                failed: failed.length,
            });
            const blocks = results.slice(0, 12).map((result, index) =>
                listBlock(
                    `<b>${index + 1}. ${result.ok ? '✅' : '❌'} ${esc(result.name)}</b>`,
                    [
                        result.ok
                            ? `🧩 ${result.nodeCount ?? '未知'} 节点`
                            : `⚠️ ${esc(result.error)}`,
                    ]
                )
            );
            return {
                kind: 'card',
                text: truncateTelegramText(
                    card(
                        `🔍 <b>测活完成</b> · ${results.length - failed.length}/${results.length} 正常`,
                        joinBlocks(blocks),
                        results.length > 12 ? `… 等 ${results.length} 个` : ''
                    )
                ),
                data: results,
            };
        }
        default:
            return executeExtendedReadTool(ctx, tool, args);
    }
}

export const WRITE_TOOLS = new Set([
    'add_items',
    'refresh_subscriptions',
    'delete_item',
    'set_item_enabled',
    'cleanup_invalid',
    'legacy_command',
    'legacy_input',
    'legacy_callback',
    'ai_config_set',
    'rename_item',
    'profile_create',
    'profile_update',
    'profile_delete',
    'rules_update',
    'settings_set',
    'guestbook_action',
    'blacklist_restore',
    'blacklist_add',
    'backup_export',
    'logs_clear',
    'webhook_set',
    'botcommands_sync',
]);

function cleanupCandidates(ctx, now = Date.now()) {
    const seenUrls = new Set();
    const candidates = [];
    for (const item of ctx.subscriptions) {
        const reasons = [];
        if (item.url && seenUrls.has(item.url)) reasons.push('重复链接');
        if (item.url) seenUrls.add(item.url);
        const expiry = expiryInfo(item, now);
        if (isSubscriptionItem(item) && expiry && expiry.days < 0) reasons.push('订阅已过期');
        if (isSubscriptionItem(item) && item.lastError && !(Number(item.nodeCount) > 0)) {
            reasons.push('刷新失败且无节点');
        }
        if (reasons.length) candidates.push({ item, reasons });
    }
    return candidates;
}

/** 为写工具生成确认摘要；无可执行内容时返回 { empty: text } 不创建确认。 */
export function describeWriteTool(ctx, tool, args = {}) {
    const now = ctx.now ? ctx.now() : Date.now();
    switch (tool) {
        case 'add_items': {
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) return { empty: '❌ 未识别到有效的订阅或节点链接。' };
            const fresh = items.filter(
                (entry) => !ctx.subscriptions.some((sub) => sub.url === entry.url)
            );
            if (!fresh.length) return { empty: '⚠️ 这些链接已存在，未重复添加。' };
            const names = fresh
                .slice(0, 10)
                .map(
                    (entry) =>
                        `• ${entry.kind === 'subscription' ? '📡 订阅' : '🚀 节点'} ${entry.name}`
                )
                .join('\n');
            return {
                summary: `添加 ${fresh.length} 项${items.length > fresh.length ? `（跳过 ${items.length - fresh.length} 个重复）` : ''}：\n${names}${fresh.length > 10 ? `\n… 等 ${fresh.length} 项` : ''}`,
                args: { items: fresh },
            };
        }
        case 'refresh_subscriptions': {
            const targets = findItems(ctx, args.target, { subscriptionsOnly: true });
            if (!targets.length) return { empty: '❌ 未找到要刷新的订阅源。' };
            return {
                summary: `刷新 ${targets.length} 个订阅源：${targets
                    .slice(0, 10)
                    .map((item) => item.name || '未命名')
                    .join('、')}${targets.length > 10 ? '…' : ''}`,
                args: { target: args.target || '', all: !args.target, ids: targets.map((item) => String(item.id)) },
            };
        }
        case 'delete_item': {
            const pool = args.kind ? itemsOfKind(ctx, args.kind) : ctx.subscriptions;
            if (args.target && !['all', '全部'].includes(String(args.target).trim().toLowerCase())) {
                const resolved = resolveSingle(pool, args.target);
                if (!resolved.item)
                    return {
                        empty: resolved.ambiguous
                            ? ambiguousText(pool, resolved, '项目')
                            : `❌ ${resolved.reason}。发送 /subs 或 /nodes 查看列表。`,
                    };
                return {
                    summary: `删除${isSubscriptionItem(resolved.item) ? '订阅源' : '手动节点'}「${resolved.item.name || '未命名'}」`,
                    args: { ids: [String(resolved.item.id)] },
                };
            }
            const targets = args.ids?.length
                ? pool.filter((item) => args.ids.map(String).includes(String(item.id)))
                : findItems(ctx, args.target);
            if (!targets.length) return { empty: '❌ 未找到要删除的项目。' };
            return {
                summary: `删除 ${targets.length} 项：${targets
                    .slice(0, 10)
                    .map((item) => item.name || '未命名')
                    .join('、')}${targets.length > 10 ? '…' : ''}`,
                args: { ids: targets.map((item) => String(item.id)) },
            };
        }
        case 'set_item_enabled': {
            const pool = args.kind ? itemsOfKind(ctx, args.kind) : ctx.subscriptions;
            if (args.target && !['all', '全部'].includes(String(args.target).trim().toLowerCase())) {
                const resolved = resolveSingle(pool, args.target);
                if (!resolved.item)
                    return {
                        empty: resolved.ambiguous
                            ? ambiguousText(pool, resolved, '项目')
                            : `❌ ${resolved.reason}。发送 /subs 或 /nodes 查看列表。`,
                    };
                return {
                    summary: `${args.enabled ? '启用' : '停用'}「${resolved.item.name || '未命名'}」`,
                    args: { ids: [String(resolved.item.id)], enabled: args.enabled === true },
                };
            }
            const targets = args.ids?.length
                ? pool.filter((item) => args.ids.map(String).includes(String(item.id)))
                : findItems(ctx, args.target);
            if (!targets.length) return { empty: '❌ 未找到目标项目。' };
            return {
                summary: `${args.enabled ? '启用' : '停用'} ${targets.length} 项：${targets
                    .slice(0, 10)
                    .map((item) => item.name || '未命名')
                    .join('、')}${targets.length > 10 ? '…' : ''}`,
                args: {
                    ids: targets.map((item) => String(item.id)),
                    enabled: args.enabled === true,
                },
            };
        }
        case 'cleanup_invalid': {
            const candidates = cleanupCandidates(ctx, now);
            if (!candidates.length) return { empty: '✅ 没有发现失效/重复/过期项目，无需清理。' };
            return {
                summary: `清理 ${candidates.length} 项失效内容：\n${candidates
                    .slice(0, 10)
                    .map(
                        ({ item, reasons }) => `• ${item.name || '未命名'}（${reasons.join('、')}）`
                    )
                    .join('\n')}${candidates.length > 10 ? `\n… 等 ${candidates.length} 项` : ''}`,
                args: { ids: candidates.map(({ item }) => String(item.id)) },
            };
        }
        case 'ai_config_set': {
            const ai = resolveAiOpsConfig(ctx.settings, ctx.env);
            if (ai.source === 'env') return { empty: '⛔ AI 配置由环境变量管理（AI_OPS_*），不能在 TG 里修改，请去平台改环境变量。' };
            return { summary: String(args.summary || '修改 AI 配置'), args: { patch: args.patch || {} } };
        }
        case 'legacy_command':
            return {
                summary: `执行命令：${String(args.text || '')
                    .split('\n')[0]
                    .slice(0, 120)}`,
                args,
            };
        case 'legacy_input': {
            const classified = classifyAddInput(args.text || '');
            if (!classified.items.length && !args.hasFile) {
                return { empty: '❌ 未识别到有效的链接。发送 /help 查看用法。' };
            }
            return {
                summary: args.hasFile
                    ? '导入所发送的文件内容'
                    : `导入 ${classified.items.length} 项（${classified.kind === 'subscription' ? '订阅源' : classified.kind === 'node' ? '手动节点' : '订阅+节点'}）`,
                args,
            };
        }
        case 'legacy_callback':
            return {
                summary: `执行操作：${String(args.label || args.data || '按钮操作').slice(0, 120)}`,
                args,
            };
        default:
            return describeExtendedWriteTool(ctx, tool, args);
    }
}

/** 真正执行写工具（仅在确认通过后调用）。返回结果文本。 */
export async function executeWriteTool(ctx, tool, args = {}) {
    switch (tool) {
        case 'add_items': {
            const items = (Array.isArray(args.items) ? args.items : []).filter(
                (entry) => entry?.url && !ctx.subscriptions.some((sub) => sub.url === entry.url)
            );
            const added = items.map((entry) => ({
                id: generateItemId(),
                name: entry.name || (entry.kind === 'subscription' ? '订阅源' : '节点'),
                url: entry.url,
                enabled: true,
                source: 'telegram-ops',
                group: entry.group || '',
                telegram_user_id: ctx.userId,
                created_at: new Date().toISOString(),
            }));
            ctx.subscriptions.unshift(...added);
            await persistAll(ctx);
            await recordOpsAudit(ctx, 'add', 'ok', {
                count: added.length,
                kinds: added.map((item) => (isSubscriptionItem(item) ? 'subscription' : 'node')),
                names: added.map((item) => item.name),
            });
            return {
                text: added.length
                    ? `✅ 已添加 ${added.length} 项：${added
                          .slice(0, 10)
                          .map((item) => escapeHtml(item.name))
                          .join('、')}${added.length > 10 ? '…' : ''}`
                    : '⚠️ 未添加任何项目（可能已存在）。',
            };
        }
        case 'refresh_subscriptions': {
            const ids = new Set((args.ids || []).map(String));
            if (ids.size === 0 && args.all !== true) {
                throw new Error('刷新目标缺失，已取消（避免误刷全部）');
            }
            const targets = ctx.subscriptions.filter(
                (item) => isSubscriptionItem(item) && (ids.size === 0 || ids.has(String(item.id)))
            );
            if (!targets.length) return { text: '⚠️ 没有可刷新的订阅源（可能已被删除）。' };
            const refreshOne = ctx.refreshOne || ((sub) => defaultRefreshOne(ctx, sub));
            const results = [];
            const queue = [...targets];
            async function worker() {
                while (queue.length) {
                    const sub = queue.shift();
                    try {
                        const result = await refreshOne(sub);
                        results.push({
                            name: sub.name || '未命名',
                            ok: true,
                            nodeCount: result?.nodeCount ?? sub.nodeCount,
                        });
                    } catch (error) {
                        sub.lastError = redactLogText(error?.message || '刷新失败').slice(0, 200);
                        results.push({
                            name: sub.name || '未命名',
                            ok: false,
                            error: sub.lastError,
                        });
                    }
                }
            }
            await Promise.all(
                Array.from({ length: Math.min(3, Math.max(1, queue.length)) }, worker)
            );
            await persistAll(ctx);
            const failed = results.filter((result) => !result.ok);
            await recordOpsAudit(ctx, 'refresh', failed.length ? 'partial' : 'ok', {
                total: results.length,
                failed: failed.length,
            });
            return {
                kind: 'card',
                text: truncateTelegramText(
                    card(
                        `🔄 <b>刷新完成</b> · ${results.length - failed.length}/${results.length} 成功`,
                        joinBlocks(
                            results.slice(0, 12).map((result, index) =>
                                listBlock(
                                    `<b>${index + 1}. ${result.ok ? '✅' : '❌'} ${esc(result.name)}</b>`,
                                    [
                                        result.ok
                                            ? `🧩 ${result.nodeCount ?? '未知'} 节点`
                                            : `⚠️ ${esc(String(result.error).slice(0, 100))}`,
                                    ]
                                )
                            )
                        ),
                        results.length > 12 ? `… 等 ${results.length} 个，发送 /subs 查看` : ''
                    )
                ),
            };
        }
        case 'delete_item':
        case 'cleanup_invalid': {
            const ids = new Set((args.ids || []).map(String));
            const before = ctx.subscriptions.length;
            const removedNames = ctx.subscriptions
                .filter((item) => ids.has(String(item.id)))
                .map((item) => item.name || '未命名');
            ctx.subscriptions = ctx.subscriptions.filter((item) => !ids.has(String(item.id)));
            // 同步清理订阅组引用，避免悬空 id
            let profilesChanged = false;
            for (const profile of ctx.profiles || []) {
                for (const field of ['subscriptions', 'manualNodes']) {
                    if (Array.isArray(profile[field])) {
                        const next = profile[field].filter((id) => !ids.has(String(id)));
                        if (next.length !== profile[field].length) {
                            profile[field] = next;
                            profilesChanged = true;
                        }
                    }
                }
            }
            await persistAll(ctx);
            if (profilesChanged && typeof ctx.persistProfiles === 'function') {
                await ctx.persistProfiles();
            }
            const removed = before - ctx.subscriptions.length;
            await recordOpsAudit(ctx, tool === 'cleanup_invalid' ? 'cleanup' : 'delete', 'ok', {
                count: removed,
                names: removedNames,
            });
            return { text: `🗑️ 已${tool === 'cleanup_invalid' ? '清理' : '删除'} ${removed} 项。` };
        }
        case 'set_item_enabled': {
            const ids = new Set((args.ids || []).map(String));
            let changed = 0;
            for (const item of ctx.subscriptions) {
                if (ids.has(String(item.id))) {
                    item.enabled = args.enabled === true;
                    changed++;
                }
            }
            await persistAll(ctx);
            await recordOpsAudit(ctx, args.enabled ? 'enable' : 'disable', 'ok', {
                count: changed,
            });
            return { text: `${args.enabled ? '✅ 已启用' : '⛔ 已停用'} ${changed} 项。` };
        }
        case 'ai_config_set': {
            const patch = args.patch || {};
            const current = ctx.settings?.aiOps && typeof ctx.settings.aiOps === 'object' ? ctx.settings.aiOps : {};
            ctx.settings = { ...(ctx.settings || {}), aiOps: { enabled: false, baseUrl: '', apiKey: '', model: '', headers: {}, ...current, ...patch } };
            if (typeof ctx.persistSettings === 'function') await ctx.persistSettings(ctx.settings);
            else if (ctx.adapter?.put) await ctx.adapter.put(KV_KEY_SETTINGS, ctx.settings);
            await recordOpsAudit(ctx, 'ai_config_set', 'ok', { fields: Object.keys(patch) });
            return { text: '✅ AI 配置已更新。发送 /ai 查看当前配置，/ai test 测试连接。' };
        }
        case 'legacy_command':
        case 'legacy_input':
        case 'legacy_callback': {
            if (typeof ctx.executeLegacy !== 'function') {
                throw new Error('旧命令执行器未注入');
            }
            const result = await ctx.executeLegacy(tool, args);
            await recordOpsAudit(ctx, tool, 'ok', {
                summary: redactForAudit(String(args.text || args.data || '').split('\n')[0]),
            });
            return { text: result?.text || '✅ 已执行。', legacyHandled: true };
        }
        default:
            return executeExtendedWriteTool(ctx, tool, args);
    }
}

/**
 * 写工具入口：只生成确认提示，绝不直接执行。
 * 返回 { text, reply_markup? }；empty 时只有 text。
 */
export async function requestWriteTool(ctx, tool, args = {}) {
    let described = describeWriteTool(ctx, tool, args);
    if (described.asyncDescribe === 'guestbook') {
        described = await describeGuestbookAction(ctx, described.args);
    } else if (described.asyncDescribe === 'blacklist-restore') {
        described = await describeBlacklistRestore(ctx, described.args);
    }
    if (described.empty) {
        await recordOpsAudit(ctx, `${tool}:noop`, 'ok', {});
        return { text: described.empty };
    }
    const pending = await createPendingAction(ctx, {
        action: tool,
        args: described.args,
        summary: described.summary,
    });
    return { text: pending.text, reply_markup: pending.reply_markup, pendingToken: pending.token };
}

// ==================== 指令分发 ====================

export function buildAiConfigText(settings = {}, env = {}) {
    const ai = resolveAiOpsConfig(settings, env);
    const headerLines = Object.entries(ai.headers || {}).map(
        ([n, v]) => `• ${esc(n)}: ${esc(isSensitiveHeader(n) ? maskSecret(v) : v)}`
    );
    const lines = [
        kv('状态', `${ai.enabled ? '✅ 启用' : '⛔ 未启用'}${ai.configured ? '（已配置）' : '（未配置完整）'}`),
        kv('来源', ai.source === 'env' ? '环境变量（TG 内不可改）' : '设置页/TG'),
        kv('Base URL', ai.baseUrl || '未设置'),
        kv('模型', ai.model || '未设置'),
        kv('API Key', maskSecret(ai.apiKey)),
        kv('自定义请求头', `${headerLines.length} 个`),
    ].join('\n');
    const secondary = foldable([
        headerLines.length ? headerLines.join('\n') : '',
        '/ai set base|key|model <值> 修改（需确认）',
        '/ai set enabled on|off · /ai header set <名称> <值> · /ai header del <名称>',
        '/ai test 测试连接 · /ai models 列模型',
    ]);
    return card('🤖 <b>AI 运维配置</b>', joinBlocks([lines, secondary]));
}

async function fetchAiModels(ctx, ai) {
    const fetchImpl = ctx.fetchImpl || fetch;
    const base = ai.baseUrl.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(ctx.aiTimeoutMs) || 30000);
    try {
        const response = await fetchImpl(`${base}/models`, {
            headers: { ...(ai.headers || {}), Authorization: `Bearer ${ai.apiKey}` },
            signal: controller.signal,
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return (data?.data || []).map((m) => String(m?.id || '')).filter(Boolean);
    } finally { clearTimeout(timer); }
}

export async function handleAiCommand(ctx, argText) {
    const ai = resolveAiOpsConfig(ctx.settings, ctx.env);
    const parts = String(argText || '').trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || 'show').toLowerCase();
    if (sub === 'show' || sub === 'config') return { text: buildAiConfigText(ctx.settings, ctx.env) };
    if (sub === 'test' || sub === 'models') {
        if (!ai.baseUrl || !ai.apiKey) return { text: '❌ AI 未配置完整（缺 Base URL 或 API Key），先用 /ai set 配置。' };
        try {
            const models = await fetchAiModels(ctx, ai);
            await recordOpsAudit(ctx, `ai:${sub}`, 'ok', { count: models.length });
            if (sub === 'test') return { text: `✅ AI 连接正常，接口返回 ${models.length} 个模型${ai.model ? (models.includes(ai.model) ? `，当前模型 ${escapeHtml(ai.model)} 可用` : `，⚠️ 当前模型 ${escapeHtml(ai.model)} 不在列表中`) : ''}。` };
            return { text: truncateTelegramText(`🧠 <b>可用模型（${models.length}）</b>\n\n${models.slice(0, 30).map((m) => `• ${escapeHtml(m)}${m === ai.model ? '（当前）' : ''}`).join('\n')}${models.length > 30 ? `\n… 等 ${models.length} 个` : ''}\n\n用 /ai set model &lt;名称&gt; 切换。`) };
        } catch (error) {
            await recordOpsAudit(ctx, `ai:${sub}`, 'error', { error: redactForAudit(error?.message || '') });
            return { text: `⚠️ AI 接口${error?.name === 'AbortError' ? '响应超时' : `请求失败（${escapeHtml(String(error?.message || '未知错误').slice(0, 80))}）`}，请检查 Base URL、Key 与请求头。` };
        }
    }
    if (sub === 'set') {
        const field = (parts[1] || '').toLowerCase();
        const value = parts.slice(2).join(' ').trim();
        if (!value) return { text: '用法：/ai set base|key|model <值>，或 /ai set enabled on|off' };
        if (field === 'base') {
            if (!/^https?:\/\//i.test(value)) return { text: '❌ Base URL 必须是 http(s) 地址。' };
            return requestWriteTool(ctx, 'ai_config_set', { patch: { baseUrl: value.replace(/\/+$/, '') }, summary: `修改 AI Base URL 为 ${value}` });
        }
        if (field === 'key') return requestWriteTool(ctx, 'ai_config_set', { patch: { apiKey: value }, summary: `修改 AI API Key（${maskSecret(value)}）。确认后请删除你发送 Key 的原消息。` });
        if (field === 'model') return requestWriteTool(ctx, 'ai_config_set', { patch: { model: value }, summary: `修改 AI 模型为 ${value}` });
        if (field === 'enabled') {
            const on = ['on', 'true', '1', '开'].includes(value.toLowerCase());
            return requestWriteTool(ctx, 'ai_config_set', { patch: { enabled: on }, summary: `${on ? '启用' : '停用'} AI 运维` });
        }
        return { text: '用法：/ai set base|key|model <值>，或 /ai set enabled on|off' };
    }
    if (sub === 'header') {
        const action = (parts[1] || 'list').toLowerCase();
        if (action === 'list') return { text: buildAiConfigText(ctx.settings, ctx.env) };
        const name = parts[2] || '';
        if (!name) return { text: '用法：/ai header set <名称> <值>，或 /ai header del <名称>' };
        if (BLOCKED_AI_HEADERS.has(name.toLowerCase())) return { text: `❌ ${escapeHtml(name)} 由系统管理，不能自定义。` };
        const headers = { ...(ai.headers || {}) };
        if (action === 'set') {
            const value = parts.slice(3).join(' ').trim();
            if (!value) return { text: '用法：/ai header set <名称> <值>' };
            headers[name] = value;
            return requestWriteTool(ctx, 'ai_config_set', { patch: { headers: normalizeAiHeaders(headers) }, summary: `设置 AI 请求头 ${name}: ${isSensitiveHeader(name) ? maskSecret(value) : value}` });
        }
        if (action === 'del' || action === 'delete' || action === 'rm') {
            const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
            if (!key) return { text: `❌ 没有请求头 ${escapeHtml(name)}。` };
            delete headers[key];
            return requestWriteTool(ctx, 'ai_config_set', { patch: { headers }, summary: `删除 AI 请求头 ${key}` });
        }
        return { text: '用法：/ai header set <名称> <值>，或 /ai header del <名称>' };
    }
    return { text: buildAiConfigText(ctx.settings, ctx.env) };
}

/** 处理运维指令，返回 { text, reply_markup?, document?, photo?, kind? }。 */
export async function handleOpsCommand(ctx, parsed) {
    const { command, args, argText } = parsed;
    const extended = await handleExtendedOpsCommand(ctx, parsed);
    if (extended) return extended;
    switch (command) {
        case '/status':
            return executeReadTool(ctx, 'get_status');
        case '/check': {
            const target = argText.trim();
            if (target) {
                const nodePool = itemsOfKind(ctx, 'node');
                const subPool = itemsOfKind(ctx, 'sub');
                const nodeHit = resolveSingle(nodePool, target);
                const subHit = resolveSingle(subPool, target);
                if (nodeHit.item && !subHit.item) return inspectResult(ctx, target, 'all');
            }
            return executeReadTool(ctx, 'check_health', { target: argText });
        }
        case '/refresh':
            return requestWriteTool(ctx, 'refresh_subscriptions', { target: argText });
        case '/add': {
            if (!argText) {
                return { text: '用法：/add <订阅链接或节点链接>（可多行多个，自动识别）' };
            }
            const classified = classifyAddInput(argText);
            if (!classified.items.length) {
                await recordOpsAudit(ctx, 'add:unrecognized', 'ok', {});
                return { text: '❌ 未识别到有效的订阅或节点链接。' };
            }
            return requestWriteTool(ctx, 'add_items', { items: classified.items });
        }
        case '/ai':
            return handleAiCommand(ctx, argText);
        default:
            return {
                kind: 'card',
                text: buildOpsHelpText(resolveAiOpsConfig(ctx.settings, ctx.env).configured),
                reply_markup: buildHelpKeyboard(),
            };
    }
}

// ==================== AI 运维层 ====================

function aiTool(name, description, properties = {}, required = []) {
    return {
        type: 'function',
        function: {
            name,
            description,
            parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
        },
    };
}
const strArg = (description) => ({ type: 'string', description });
const intArg = (description) => ({ type: 'integer', description });

const AI_TOOLS = [
    aiTool('get_status', '查看 MiSub 状态概览'),
    aiTool('list_subscriptions', '列出订阅源及流量、到期', { page: intArg('页码') }),
    aiTool('list_nodes', '列出手动节点', { page: intArg('页码') }),
    aiTool('list_profiles', '列出订阅组', { page: intArg('页码') }),
    aiTool('get_detail', '查看订阅源/节点/订阅组详情', {
        kind: { type: 'string', enum: ['sub', 'node', 'profile'] },
        target: strArg('序号或名称'),
    }, ['kind', 'target']),
    aiTool('search_items', '跨订阅源/节点/订阅组搜索', { keyword: strArg('关键词') }, ['keyword']),
    aiTool('get_expiring_subscriptions', '查询多少天内到期', { days: intArg('天数，默认30') }),
    aiTool('get_alerts', '流量/到期/刷新失败预警'),
    aiTool('check_health', '订阅源测活（不改数据）', { target: strArg('名称或序号，留空全部') }),
    aiTool('inspect_nodes', '节点延迟与入口 IP 质量检测', {
        target: strArg('节点/订阅名称，留空测手动节点'),
        mode: { type: 'string', enum: ['all', 'ip', 'latency'] },
    }),
    aiTool('inspect_summary', '已有检测结果摘要'),
    aiTool('list_blacklist', '黑名单列表', { page: intArg('页码') }),
    aiTool('get_profile_link', '获取订阅组订阅链接（本地生成打码，AI 看不到链接）', {
        target: strArg('订阅组序号或名称'),
        format: strArg('clash/singbox/loon 等，可空'),
    }),
    aiTool('get_profile_qr', '订阅组链接二维码', { target: strArg('订阅组序号或名称') }),
    aiTool('get_rules', '查看操作符链规则', { scope: strArg('global 或 profile:X 或 sub:X') }),
    aiTool('get_clash_groups', '查看 Clash 分流组开关'),
    aiTool('get_custom_rules', '查看 Clash 自定义规则', { position: strArg('prepend/append，可空') }),
    aiTool('get_settings', '查看设置', { section: strArg('basic/public/convert/notify/telegram/ai/inspect，可空') }),
    aiTool('list_guestbook', '留言板列表', { page: intArg('页码'), filter: strArg('pending 表示待审核') }),
    aiTool('list_logs', '系统/审计日志', { page: intArg('页码'), keyword: strArg('筛选词') }),
    aiTool('list_history', '订阅刷新历史', { page: intArg('页码') }),
    aiTool('get_version', '版本与运行状态'),
    aiTool('backup_status', '备份状态'),
    aiTool('webhook_status', 'Webhook 状态'),
    aiTool('get_ai_config', '查看 AI 配置（Key 掩码）'),
    aiTool('add_items', '添加订阅或节点。links 只能填用户消息占位符 {{LINK_1}}，禁止编造', {
        links: { type: 'array', items: { type: 'string' } },
    }, ['links']),
    aiTool('refresh_subscriptions', '刷新订阅源（写，需确认）', { target: strArg('名称或序号，留空全部') }),
    aiTool('delete_item', '删除订阅或节点（写，需确认）', { target: strArg('名称或序号') }, ['target']),
    aiTool('set_item_enabled', '启用/停用订阅或节点（写，需确认）', {
        target: strArg('名称或序号'),
        enabled: { type: 'boolean' },
    }, ['target', 'enabled']),
    aiTool('rename_item', '重命名订阅/节点/订阅组（写，需确认）', {
        kind: { type: 'string', enum: ['sub', 'node', 'profile'] },
        target: strArg('序号或名称'),
        name: strArg('新名称'),
    }, ['kind', 'target', 'name']),
    aiTool('profile_create', '新建订阅组（写，需确认）', { name: strArg('名称') }, ['name']),
    aiTool('profile_update', '启停/公开订阅组（写，需确认）', {
        target: strArg('序号或名称'),
        enabled: { type: 'boolean' },
        isPublic: { type: 'boolean' },
    }, ['target']),
    aiTool('profile_delete', '删除订阅组（写，需确认）', { target: strArg('序号或名称') }, ['target']),
    aiTool('cleanup_invalid', '清理重复/过期/失效（写，需确认）'),
    aiTool('rules_update', '规则写操作（需确认）：toggle/del/move/add-filter/add-rename/group/custom-add/custom-del/clash-toggle/level', {
        action: strArg('动作'),
        scope: strArg('global/profile:X/sub:X'),
        index: intArg('序号'),
        mode: strArg('include/exclude'),
        pattern: strArg('正则'),
        replacement: strArg('替换文本'),
        groupName: strArg('Clash 分流组名'),
        state: strArg('enable/disable/default'),
        position: strArg('prepend/append'),
        line: strArg('自定义规则行'),
        level: strArg('none/base/std/full'),
        enabled: { type: 'boolean' },
        direction: strArg('up/down'),
    }, ['action']),
    aiTool('settings_set', '修改非密钥设置（写，需确认）。path 如 FileName、enablePublicPage、telegramOps.spoilerSensitive', {
        path: strArg('设置路径'),
        value: strArg('新值'),
        toggle: { type: 'boolean', description: '布尔开关取反' },
    }, ['path']),
    aiTool('guestbook_action', '留言显示/隐藏/删除/回复（写，需确认）', {
        action: { type: 'string', enum: ['show', 'hide', 'delete', 'reply'] },
        target: strArg('留言序号'),
        reply: strArg('回复内容'),
    }, ['action', 'target']),
    aiTool('blacklist_restore', '恢复黑名单节点（写，需确认）', { target: strArg('序号或 all') }),
    aiTool('blacklist_add', '手动节点加入黑名单（写，需确认）', { target: strArg('节点序号或名称') }, ['target']),
    aiTool('backup_export', '导出备份文件（写，需确认）', { scope: strArg('data/full') }),
    aiTool('set_ai_model', '切换 AI 模型（写，需确认）。禁止设置 API Key', { model: strArg('模型名') }, ['model']),
];

const READ_TOOLS = new Set([
    'get_status',
    'list_subscriptions',
    'list_nodes',
    'list_profiles',
    'get_expiring_subscriptions',
    'check_health',
    'get_ai_config',
]);
const AI_WRITE_TOOLS = new Set([
    'add_items',
    'refresh_subscriptions',
    'delete_item',
    'set_item_enabled',
    'cleanup_invalid',
    'set_ai_model',
]);

/** 把用户文本中的链接替换为占位符，原文只留在本地映射表，绝不发给 AI。 */
export function maskLinksForAi(text) {
    const links = [];
    const masked = String(text || '').replace(
        /(?:https?|ssr?|vmess|vless|trojan|hysteria2?|hy2|tuic|snell|anytls|wireguard|socks5(?:-tls)?):\/\/[^\s<>"'，。、；：！？）】]+/gi,
        (match) => {
            const url = match.replace(/[.,;:!?]+$/, '');
            const suffix = match.slice(url.length);
            let index = links.indexOf(url);
            if (index === -1) {
                links.push(url);
                index = links.length - 1;
            }
            return `{{LINK_${index + 1}}}${suffix}`;
        }
    );
    return { masked, links };
}

/** 发给 AI 的脱敏上下文：只有元数据，没有链接/token/密码。 */
export function buildAiContext(ctx) {
    const now = ctx.now ? ctx.now() : Date.now();
    return {
        subscriptions: ctx.subscriptions
            .filter(isSubscriptionItem)
            .slice(0, 50)
            .map((item) => {
                const meta = subscriptionMeta(item, now);
                return {
                    name: meta.name,
                    enabled: meta.enabled,
                    nodeCount: meta.nodeCount,
                    expireDate: meta.expireDate,
                    expireDays: meta.expireDays,
                    trafficPercent: meta.trafficPercent,
                    lastError: Boolean(meta.lastError),
                };
            }),
        manualNodes: ctx.subscriptions
            .filter((item) => !isSubscriptionItem(item))
            .slice(0, 50)
            .map((item) => ({ name: item.name || '未命名', enabled: item.enabled !== false, group: item.group || '' })),
        manualNodeCount: ctx.subscriptions.filter((item) => !isSubscriptionItem(item)).length,
        globalOperators: (ctx.settings?.defaultOperators || []).map((op) => ({
            type: op.type,
            enabled: op.enabled !== false,
            summary: operatorSummary(op).slice(0, 80),
        })),
        ruleLevel: ctx.settings?.ruleLevel || 'std',
        clashEnhanceEnabled: ctx.settings?.clashEnhance?.enabled === true,
        alerts: collectAlerts(ctx, now).slice(0, 10).map((a) => `${a.name}: ${a.text}`),
        profiles: (ctx.profiles || []).slice(0, 50).map((profile) => ({
            name: profile.name || '未命名',
            enabled: profile.enabled !== false,
            subscriptionCount: Array.isArray(profile.subscriptions)
                ? profile.subscriptions.length
                : 0,
            manualNodeCount: Array.isArray(profile.manualNodes) ? profile.manualNodes.length : 0,
        })),
    };
}

function aiSystemPrompt(withTools) {
    return (
        '你是 MiSub 订阅管理系统的运维助手，只处理订阅、节点、订阅组、规则、设置、检测、黑名单、备份、留言、日志的查询与管理请求。' +
        '与运维无关的请求（闲聊、写作、编程、其它话题）一律简短拒绝并提示发送 /help。' +
        '你只能通过提供的工具操作数据；写操作会由系统向管理员二次确认，你不能声称已执行写操作。' +
        '用户消息中的 {{LINK_n}} 是链接占位符，添加时原样传给 add_items，禁止编造或猜测链接、token、密码、Key。' +
        '密钥类设置不能通过自然语言修改。回答使用简洁中文。' +
        (withTools
            ? '优先调用工具完成请求，不要凭空回答数据问题。'
            : '只输出一个 JSON 对象，不要输出其它文字：调用工具时为 {"tool":"工具名","args":{...}}，' +
              '工具名只能是 get_status/list_subscriptions/list_nodes/list_profiles/get_detail/search_items/get_expiring_subscriptions/get_alerts/check_health/inspect_nodes/list_blacklist/get_profile_link/get_rules/get_clash_groups/get_custom_rules/get_settings/list_guestbook/list_logs/list_history/get_version/add_items/refresh_subscriptions/delete_item/set_item_enabled/rename_item/profile_create/profile_update/profile_delete/cleanup_invalid/rules_update/settings_set/guestbook_action/blacklist_restore/blacklist_add/backup_export；' +
              '拒绝或无法处理时为 {"reply":"简短中文说明"}。')
    );
}

function normalizeChatCompletionsUrl(baseUrl) {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(base)) return base;
    return `${base}/chat/completions`;
}

async function callChatCompletions(ctx, ai, messages, { withTools }) {
    const fetchImpl = ctx.fetchImpl || fetch;
    const controller = new AbortController();
    const timeoutMs = Number(ctx.aiTimeoutMs) || 30000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const body = { model: ai.model, messages, temperature: 0 };
        if (withTools) {
            body.tools = AI_TOOLS;
            body.tool_choice = 'auto';
        }
        const response = await fetchImpl(normalizeChatCompletionsUrl(ai.baseUrl), {
            method: 'POST',
            headers: {
                ...(ai.headers || {}),
                'Content-Type': 'application/json',
                Authorization: `Bearer ${ai.apiKey}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const text = await response.text();
        let data = null;
        try {
            data = JSON.parse(text);
        } catch {
            /* 非 JSON 响应按错误处理 */
        }
        if (!response.ok) {
            const error = new Error(`AI 接口返回 HTTP ${response.status}`);
            error.status = response.status;
            error.bodyHint = String(data?.error?.message || text || '').slice(0, 200);
            throw error;
        }
        return data;
    } finally {
        clearTimeout(timer);
    }
}

function parseAiIntent(data, { withTools }) {
    const message = data?.choices?.[0]?.message || {};
    if (withTools && Array.isArray(message.tool_calls) && message.tool_calls.length) {
        const call = message.tool_calls[0];
        let args = {};
        try {
            args = JSON.parse(call?.function?.arguments || '{}');
        } catch {
            args = {};
        }
        return { tool: call?.function?.name || '', args };
    }
    const content = String(message.content || '').trim();
    if (!content) return { reply: '' };
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
        try {
            const parsed = JSON.parse(jsonMatch[0]);
            if (parsed && typeof parsed.tool === 'string') {
                return { tool: parsed.tool, args: parsed.args || {} };
            }
            if (parsed && typeof parsed.reply === 'string') return { reply: parsed.reply };
        } catch {
            /* 落到纯文本回复 */
        }
    }
    return { reply: content };
}

function stripLinksFromAiReply(text) {
    return maskLinksForAi(text).masked.replace(/\{\{LINK_\d+\}\}/g, '[链接已隐藏]');
}

/**
 * 自然语言运维入口：先本地意图（明确说法不花 AI 调用、没配 AI 也能用），
 * 再 AI 意图解析。未配置 AI 且本地识别不到时给明确降级提示。
 * 返回 { text, reply_markup?, document?, photo?, kind? }。
 */
export async function handleAiOpsMessage(ctx, text) {
    const ai = resolveAiOpsConfig(ctx.settings, ctx.env);
    const local = parseLocalIntent(text);
    // AI 已配置时优先 AI（理解更完整）；未配置时本地意图兜底常用说法
    if (local && !ai.configured) {
        await recordOpsAudit(ctx, `nl:local:${local.tool}`, 'ok', {});
        if (local.tool === 'add_items') {
            if (ctx.allowImport === false) return { text: '⛔ 已在设置中禁用通过机器人导入订阅或节点。' };
            const classified = classifyAddInput((local.args.links || []).join('\n'));
            return requestWriteTool(ctx, 'add_items', { items: classified.items });
        }
        return executeOpsTool(ctx, local.tool, local.args);
    }
    if (!ai.configured) {
        await recordOpsAudit(ctx, 'ai:not-configured', 'ok', {});
        const missing = [
            !ai.enabled ? '未启用' : '',
            !ai.baseUrl ? '缺 Base URL' : '',
            !ai.apiKey ? '缺 API Key' : '',
            !ai.model ? '缺模型' : '',
        ].filter(Boolean).join('、');
        return {
            kind: 'card',
            text: card(
                '🤖 <b>自然语言运维</b>',
                joinBlocks([
                    `尚未配置 AI 运维（${missing || '未配置完整'}），这句没能本地识别。`,
                    '常用说法可直接用：「状态」「哪个订阅快到期」「刷新全部」「清理失效节点」，或用指令 /status /subs /menu。',
                    '配置 AI：/ai set base <地址>、/ai set key <Key>、/ai set model <模型>，再 /ai set enabled on。',
                ])
            ),
            reply_markup: keyboard([
                [btn('🏠 菜单', 'opn:menu'), btn('❓ 帮助', 'opn:help'), btn('🤖 AI 配置', 'opn:ai')],
            ]),
        };
    }
    const { masked, links } = maskLinksForAi(text);
    const context = buildAiContext(ctx);
    const buildMessages = (withTools) => [
        { role: 'system', content: aiSystemPrompt(withTools) },
        {
            role: 'user',
            content: `当前数据概览（已脱敏）：${JSON.stringify(context)}\n\n管理员消息：${masked}`,
        },
    ];
    let intent;
    try {
        try {
            const data = await callChatCompletions(ctx, ai, buildMessages(true), {
                withTools: true,
            });
            intent = parseAiIntent(data, { withTools: true });
        } catch (error) {
            // 接口不支持 tools 时回落 JSON 意图解析（各家报错码/措辞不一，放宽匹配）
            const hint = `${error?.bodyHint || ''} ${error?.message || ''}`;
            if (
                [400, 404, 422].includes(error?.status) &&
                /tool|function|unsupported|not support/i.test(hint)
            ) {
                const data = await callChatCompletions(ctx, ai, buildMessages(false), {
                    withTools: false,
                });
                intent = parseAiIntent(data, { withTools: false });
            } else {
                throw error;
            }
        }
    } catch (error) {
        await recordOpsAudit(ctx, 'ai:error', 'error', {
            error: redactForAudit(error?.message || 'AI 调用失败'),
        });
        const timedOut = error?.name === 'AbortError';
        const status = error?.status ? `（HTTP ${error.status}）` : '';
        if (local) {
            const fallback = await executeOpsTool(ctx, local.tool, local.args);
            return {
                ...fallback,
                text:
                    `⚠️ AI 运维${timedOut ? '响应超时' : `调用失败${status}`}，已本地识别执行。` +
                    `请检查 /ai 配置，或改用指令操作。\n\n${fallback.text || ''}`,
            };
        }
        return {
            text:
                `⚠️ AI 运维${timedOut ? '响应超时' : `调用失败${status}`}，请检查 /ai 配置（Base URL 需到 /v1、模型名、Key、请求头），` +
                `或改用指令操作（发送 /help 查看）。`,
            reply_markup: keyboard([[btn('🤖 AI 配置', 'opn:ai'), btn('🏠 菜单', 'opn:menu')]]),
        };
    }

    if (!intent.tool) {
        await recordOpsAudit(ctx, 'ai:reply', 'ok', {});
        const reply = stripLinksFromAiReply(intent.reply || '').trim();
        return {
            text: truncateTelegramText(
                escapeHtml(reply || '🤖 没理解这个请求，发送 /help 查看可用指令。')
            ),
            reply_markup: keyboard([[btn('🏠 菜单', 'opn:menu'), btn('❓ 帮助', 'opn:help')]]),
        };
    }
    const tool = intent.tool;
    const args = intent.args && typeof intent.args === 'object' ? intent.args : {};
    await recordOpsAudit(ctx, `ai:intent:${tool}`, 'ok', {});
    if (tool === 'add_items') {
        if (ctx.allowImport === false) {
            return { text: '⛔ 已在设置中禁用通过机器人导入订阅或节点。' };
        }
        const placeholders = Array.isArray(args.links) ? args.links : [];
        const urls = [];
        for (const placeholder of placeholders) {
            const match = String(placeholder).match(/\{\{LINK_(\d+)\}\}/);
            const url = match ? links[Number(match[1]) - 1] : null;
            // 只接受用户原文里的链接占位符，AI 编造的链接一律拒绝
            if (url) urls.push(url);
        }
        if (!urls.length && links.length) urls.push(...links);
        if (!urls.length) {
            return { text: '❌ 没找到要添加的链接，请把订阅或节点链接发给我。' };
        }
        const classified = classifyAddInput(urls.join('\n'));
        return requestWriteTool(ctx, 'add_items', { items: classified.items });
    }
    // rules_update 的 groupName 转 groupIndex
    if (tool === 'rules_update' && args.action === 'group' && args.groupName) {
        args.groupIndex = TOGGLEABLE_GROUPS.findIndex(
            (group) => group === args.groupName || group.includes(args.groupName)
        );
    }
    try {
        return await executeOpsTool(ctx, tool, args, { viaAi: true });
    } catch (error) {
        await recordOpsAudit(ctx, `ai:tool-error:${tool}`, 'error', {
            error: redactForAudit(error?.message || ''),
        });
        return { text: `❌ 执行失败：${esc(redactLogText(error?.message || '未知错误').slice(0, 120))}。发送 /help 查看指令用法。` };
    }
}

// ==================== 设置页接口（供 UI 对接） ====================

async function loadSettingsAndAdapter(env) {
    const { StorageFactory } = await import('../storage-adapter.js');
    const adapter = StorageFactory.createAdapter(env, await StorageFactory.getStorageType(env));
    const settings = (await adapter.get(KV_KEY_SETTINGS)) || {};
    return { adapter, settings };
}

function opsStatusPayload(settings, env, webhookInfo = null) {
    const config = resolveTelegramOpsConfig(settings, env);
    return {
        botConfigured: config.botConfigured,
        webhookSecretConfigured: config.webhookSecretConfigured,
        adminChatIds: config.adminChatIds,
        adminChatIdsSource: config.adminChatIdsSource,
        notificationChatId: config.notificationChatId || '',
        ops: config.ops,
        ai: {
            enabled: config.ai.enabled,
            configured: config.ai.configured,
            baseUrl: config.ai.source === 'env' ? '' : config.ai.baseUrl,
            model: config.ai.source === 'env' ? '' : config.ai.model,
            hasApiKey:
                config.ai.source === 'env' ? Boolean(config.ai.apiKey) : config.ai.hasStoredKey,
            source: config.ai.source,
            headerNames: Object.keys(config.ai.headers || {}),
        },
        webhook: webhookInfo
            ? {
                  url: webhookInfo.url || '',
                  pendingUpdateCount: webhookInfo.pending_update_count ?? null,
                  lastErrorMessage: webhookInfo.last_error_message || '',
                  lastErrorDate: webhookInfo.last_error_date || null,
                  allowedUpdates: webhookInfo.allowed_updates || null,
              }
            : null,
        diagnostics: [
            ...(!config.botConfigured ? ['未配置 Bot Token，机器人无法回复'] : []),
            ...(!config.webhookSecretConfigured
                ? ['未配置 Webhook Secret，回调会被拒绝；点一键设置会自动生成']
                : []),
            ...(config.adminChatIds.length === 0
                ? ['管理员白名单为空且无通知 Chat ID，所有消息都会被忽略']
                : []),
            ...(!config.ops.enabled ? ['运维总开关已关闭'] : []),
            ...(!config.ops.allowCommands ? ['运维指令开关已关闭'] : []),
            ...(webhookInfo && !webhookInfo.url ? ['Webhook 未设置，Telegram 不会推送消息'] : []),
            ...(webhookInfo?.last_error_message
                ? [`Telegram 最近投递错误：${webhookInfo.last_error_message}`]
                : []),
        ],
    };
}

/** GET /api/telegram/ops/status（需管理员登录，路由层已校验；CSRF 由全局中间件覆盖写请求） */
export async function handleTelegramOpsStatus(request, env) {
    if (request.method !== 'GET') return createJsonResponse({ error: 'Method Not Allowed' }, 405);
    const { settings } = await loadSettingsAndAdapter(env);
    const config = resolveTelegramOpsConfig(settings, env);
    let webhookInfo = null;
    let webhookError = '';
    if (config.botToken) {
        try {
            const response = await fetch(
                `https://api.telegram.org/bot${config.botToken}/getWebhookInfo`
            );
            const data = await response.json().catch(() => null);
            if (data?.ok) webhookInfo = data.result;
            else webhookError = 'getWebhookInfo 失败，请检查 Bot Token';
        } catch {
            webhookError = 'getWebhookInfo 请求失败';
        }
    }
    return createJsonResponse({
        success: true,
        data: { ...opsStatusPayload(settings, env, webhookInfo), webhookError },
    });
}

/**
 * POST /api/telegram/ops/set-webhook（需管理员登录 + 全局 CSRF Origin 校验）
 * body 可选 { url }；缺省用当前请求 origin + /api/telegram/webhook。
 * secret_token 使用已配置的 webhook secret，未配置时拒绝（不自动生成明文回显）。
 */
export async function handleTelegramOpsSetWebhook(request, env) {
    if (request.method !== 'POST') return createJsonResponse({ error: 'Method Not Allowed' }, 405);
    const { adapter, settings } = await loadSettingsAndAdapter(env);
    const config = resolveTelegramOpsConfig(settings, env);
    if (!config.botToken) {
        return createJsonResponse({ success: false, message: '尚未配置 Bot Token' }, 400);
    }
    // Secret 未配置时自动生成并保存：否则 webhook 回调全被 503 拒绝，机器人全哑
    let webhookSecret = config.webhookSecret;
    let generatedSecret = false;
    if (!webhookSecret) {
        webhookSecret = randomToken() + randomToken();
        settings.telegram_push_config = {
            ...(settings.telegram_push_config || {}),
            webhook_secret: webhookSecret,
        };
        await adapter.put(KV_KEY_SETTINGS, settings);
        generatedSecret = true;
    }
    let body = {};
    try {
        body = (await readJsonWithLimit(request, JSON_BODY_LIMITS.small)) || {};
    } catch {
        body = {};
    }
    let webhookUrl = String(body.url || '').trim();
    if (!webhookUrl) {
        webhookUrl = `${new URL(request.url).origin}/api/telegram/webhook`;
    }
    let parsed;
    try {
        parsed = new URL(webhookUrl);
    } catch {
        return createJsonResponse({ success: false, message: 'Webhook URL 无效' }, 400);
    }
    if (parsed.protocol !== 'https:') {
        return createJsonResponse({ success: false, message: 'Webhook URL 必须为 https' }, 400);
    }
    const response = await fetch(`https://api.telegram.org/bot${config.botToken}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            url: webhookUrl,
            secret_token: webhookSecret,
            allowed_updates: ['message', 'callback_query'],
        }),
    });
    const data = await response.json().catch(() => null);
    if (!data?.ok) {
        return createJsonResponse(
            { success: false, message: '设置 webhook 失败，请检查 Bot Token 与 URL' },
            502
        );
    }
    return createJsonResponse({
        success: true,
        message: generatedSecret ? 'Webhook 已设置（已自动生成并保存 Secret）' : 'Webhook 已设置',
        data: {
            webhookUrl,
            generatedSecret,
            ...opsStatusPayload(settings, env, { url: webhookUrl }),
        },
    });
}

// ==================== 扩展运维：菜单 / 列表 / 详情 ====================

export function buildMenuResult(ctx) {
    const subs = itemsOfKind(ctx, 'sub');
    const nodes = itemsOfKind(ctx, 'node');
    const profiles = profilesOf(ctx);
    const now = ctx.now ? ctx.now() : Date.now();
    const warnings = collectAlerts(ctx, now).length;
    const body = joinBlocks([
        [
            kv('📡 订阅源', `${subs.length}（启用 ${subs.filter((i) => i.enabled !== false).length}）`),
            kv('🚀 手动节点', `${nodes.length}（启用 ${nodes.filter((i) => i.enabled !== false).length}）`),
            kv('📁 订阅组', profiles.length),
            kv('⚠️ 待处理', warnings ? `${warnings} 项预警` : '无'),
        ].join('\n'),
        '点按钮操作，或直接发指令 / 说自然语言。',
    ]);
    return {
        kind: 'card',
        text: card('🏠 <b>MiSub 主菜单</b>', body),
        reply_markup: keyboard([
            [btn('📊 状态', 'opn:status'), btn('📡 订阅源', 'opn:subs:1'), btn('🚀 手动节点', 'opn:nodes:1')],
            [btn('📁 订阅组', 'opn:profiles:1'), btn('📏 规则', 'opn:rules'), btn('🔄 刷新全部', 'opn:refresh-all')],
            [btn('🔍 检测', 'opn:inspect'), btn('🚫 黑名单', 'opn:blacklist:1'), btn('⚠️ 预警', 'opn:alerts')],
            [btn('💾 备份', 'opn:backup'), btn('⚙️ 设置', 'opn:settings'), btn('🤖 AI 配置', 'opn:ai')],
            [btn('📝 留言', 'opn:guestbook:1'), btn('🧾 日志', 'opn:logs:1'), btn('❓ 帮助', 'opn:help')],
        ]),
    };
}

function detailCallback(kind, item, index) {
    const id = String(item?.id || '');
    // callback_data 上限 64 字节；ID 太长时退回序号（opn:detail:sub:#3）
    const ref = id && id.length <= 40 ? id : `#${index + 1}`;
    return `opn:detail:${kind}:${ref}`;
}

export function buildListResult(ctx, kind, page = 1, group = null) {
    const now = ctx.now ? ctx.now() : Date.now();
    if (kind === 'profile') {
        const profiles = profilesOf(ctx);
        const { slice, page: current, totalPages, offset } = paginateList(profiles, page);
        const rows = numberButtons(
            slice.map((profile, i) => ({
                label: offset + i + 1,
                callback_data: detailCallback('profile', profile, offset + i),
            }))
        );
        const nav = paginationRow(current, totalPages, (p) => `opn:profiles:${p}`);
        if (nav) rows.push(nav);
        rows.push([btn('➕ 新建订阅组', 'opn:profile-create'), btn('🏠 菜单', 'opn:menu')]);
        return {
            kind: 'card',
            text: buildProfilesText(profiles, current, ctx.subscriptions),
            reply_markup: keyboard(rows),
        };
    }
    const poolAll = itemsOfKind(ctx, kind);
    const pool = group
        ? poolAll.filter((item) => (item.group || '').trim() === group)
        : poolAll;
    const { slice, page: current, totalPages, offset } = paginateList(pool, page);
    const blocks = slice.map((item, i) =>
        kind === 'sub'
            ? subBlock(item, offset + i + 1, now)
            : nodeBlockWithSpoiler(ctx, item, offset + i + 1)
    );
    const title =
        kind === 'sub'
            ? `📡 <b>订阅源</b> · 共 ${pool.length} 个${group ? ` · 分组 ${esc(group)}` : ''}`
            : `🚀 <b>手动节点</b> · 共 ${pool.length} 个${group ? ` · 分组 ${esc(group)}` : ''}`;
    const emptyHint =
        kind === 'sub' ? '暂无订阅源。发送 /add <订阅链接> 添加。' : '暂无手动节点。发送 /add <节点链接> 添加。';
    const rows = numberButtons(
        slice.map((item, i) => ({
            label: offset + i + 1,
            callback_data: detailCallback(kind, item, offset + i),
        }))
    );
    const nav = paginationRow(current, totalPages, (p) => `opn:${kind === 'sub' ? 'subs' : 'nodes'}:${p}`);
    if (nav) rows.push(nav);
    rows.push(
        kind === 'sub'
            ? [btn('🔄 刷新全部', 'opn:refresh-all'), btn('⚠️ 预警', 'opn:alerts'), btn('🏠 菜单', 'opn:menu')]
            : [btn('🔍 检测', 'opn:inspect'), btn('🚫 黑名单', 'opn:blacklist:1'), btn('🏠 菜单', 'opn:menu')]
    );
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(title, pool.length ? joinBlocks(blocks) : emptyHint, `第 ${current}/${totalPages} 页 · 点编号看详情`)
        ),
        reply_markup: keyboard(rows),
    };
}

function nodeBlockWithSpoiler(ctx, item, index) {
    const protocol = String(item.url || '').split('://')[0].toUpperCase() || 'NODE';
    const lines = [`🔌 ${esc(protocol)}${item.group ? ` · 📁 ${esc(item.group)}` : ''}`];
    const endpoint = nodeEndpoint(item.url);
    if (endpoint?.server) lines.push(`🖥️ ${sensitive(ctx, endpointLabel(endpoint))}`);
    return listBlock(
        `<b>${index}. ${item.enabled === false ? '⛔' : '✅'} ${esc(item.name || '未命名')}</b>`,
        lines
    );
}

function profileShareId(profile) {
    return String(profile?.customId || profile?.linkId || profile?.id || '');
}

export function buildProfileLink(ctx, profile, format = '') {
    const origin = String(ctx.origin || '').replace(/\/+$/, '');
    const token = String(ctx.settings?.profileToken || 'profiles');
    const identifier = profileShareId(profile);
    if (!origin || !identifier) return '';
    const base = `${origin}/${encodeURIComponent(token)}/${encodeURIComponent(identifier)}`;
    const formats = {
        clash: '?target=clash&builtin=1',
        singbox: '?target=singbox',
        surge: '?target=surge',
        loon: '?target=loon',
        quanx: '?target=quanx',
        egern: '?target=egern',
        base64: '?target=base64',
        v2ray: '?target=base64',
        shadowrocket: '',
        default: '',
    };
    const suffix = formats[String(format || '').toLowerCase()];
    return suffix === undefined ? base : `${base}${suffix}`;
}

function itemDetailResult(ctx, kind, item, index) {
    const now = ctx.now ? ctx.now() : Date.now();
    if (kind === 'sub') {
        const meta = subscriptionMeta(item, now);
        const lines = [
            kv('名称', meta.name),
            kv('状态', meta.enabled ? '✅ 启用' : '⛔ 停用'),
            kv('节点数', meta.nodeCount || '未知'),
        ];
        if (meta.trafficTotal) {
            lines.push(kv('流量', `${trafficBar(meta.trafficPercent)}`, { raw: true }));
            lines.push(kv('已用/总量', `${formatBytes(meta.trafficUsed)} / ${formatBytes(meta.trafficTotal)}`));
        }
        if (meta.expireDate)
            lines.push(
                kv('到期', `${meta.expireDate}（${meta.expireDays < 0 ? '已过期 ❌' : `剩 ${meta.expireDays} 天${meta.expireDays <= 7 ? ' ⚠️' : ''}`}）`)
            );
        if (meta.group) lines.push(kv('分组', meta.group));
        if (meta.lastUpdate) lines.push(kv('最近刷新', String(meta.lastUpdate).slice(0, 19).replace('T', ' ')));
        if (meta.lastError) lines.push(kv('刷新错误', meta.lastError));
        lines.push(kv('订阅链接', sensitive(ctx, item.url), { raw: true }));
        const secondary = foldable([kv('ID', item.id), kv('来源', item.source || '网页端')]);
        return {
            kind: 'card',
            text: truncateTelegramText(
                card(`📡 <b>订阅源详情</b> · #${index + 1}`, joinBlocks([lines.join('\n'), secondary]))
            ),
            reply_markup: keyboard([
                [btn('🔄 刷新', `opn:act:refresh:${index + 1}`), btn(meta.enabled ? '⛔ 停用' : '✅ 启用', `opn:act:toggle-sub:${index + 1}`)],
                [btn('🔍 测活', `opn:act:check-sub:${index + 1}`), btn('🗑️ 删除', `opn:act:delete-sub:${index + 1}`)],
                [btn('◀️ 返回列表', 'opn:subs:1'), btn('🏠 菜单', 'opn:menu')],
            ]),
        };
    }
    if (kind === 'node') {
        const endpoint = nodeEndpoint(item.url);
        const lines = [
            kv('名称', item.name || '未命名'),
            kv('状态', item.enabled === false ? '⛔ 停用' : '✅ 启用'),
            kv('协议', String(item.url || '').split('://')[0].toUpperCase() || '未知'),
        ];
        if (endpoint?.server) lines.push(kv('服务器', sensitive(ctx, endpointLabel(endpoint)), { raw: true }));
        if (item.group) lines.push(kv('分组', item.group));
        lines.push(kv('节点链接', sensitive(ctx, item.url), { raw: true }));
        const secondary = foldable([
            kv('ID', item.id),
            kv('来源', item.source || '网页端'),
            item.created_at ? kv('添加时间', String(item.created_at).slice(0, 19).replace('T', ' ')) : '',
        ]);
        return {
            kind: 'card',
            text: truncateTelegramText(
                card(`🚀 <b>节点详情</b> · #${index + 1}`, joinBlocks([lines.join('\n'), secondary]))
            ),
            reply_markup: keyboard([
                [btn('🔍 检测', `opn:act:inspect-node:${index + 1}`), btn(item.enabled === false ? '✅ 启用' : '⛔ 停用', `opn:act:toggle-node:${index + 1}`)],
                [btn('🚫 加黑名单', `opn:act:blacklist-node:${index + 1}`), btn('🗑️ 删除', `opn:act:delete-node:${index + 1}`)],
                [btn('◀️ 返回列表', 'opn:nodes:1'), btn('🏠 菜单', 'opn:menu')],
            ]),
        };
    }
    // profile
    const byId = new Map(ctx.subscriptions.map((entry) => [String(entry.id), entry]));
    const subNames = (item.subscriptions || []).map((id) => byId.get(String(id))?.name || `(${id})`);
    const nodeNames = (item.manualNodes || []).map((id) => byId.get(String(id))?.name || `(${id})`);
    const link = buildProfileLink(ctx, item);
    const lines = [
        kv('名称', item.name || '未命名'),
        kv('状态', item.enabled === false ? '⛔ 停用' : '✅ 启用'),
        kv('可见性', item.isPublic ? '🌐 公开' : '🔒 私有'),
        kv('订阅源', `${subNames.length} 个`),
        kv('手动节点', `${nodeNames.length} 个`),
    ];
    if (item.ruleLevel) lines.push(kv('规则档位', item.ruleLevel));
    if (link) lines.push(kv('订阅链接', sensitive(ctx, link), { raw: true }));
    else lines.push(kv('订阅链接', '无法生成（缺少站点域名）'));
    const secondary = foldable([
        kv('ID', item.id),
        subNames.length ? `订阅源：${subNames.slice(0, 10).map(esc).join('、')}${subNames.length > 10 ? '…' : ''}` : '',
        nodeNames.length ? `手动节点：${nodeNames.slice(0, 10).map(esc).join('、')}${nodeNames.length > 10 ? '…' : ''}` : '',
        Array.isArray(item.operators) && item.operators.length
            ? `操作符：${item.operators.length} 条（/rules profile ${index + 1} 查看）`
            : '操作符：继承全局',
    ]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`📁 <b>订阅组详情</b> · #${index + 1}`, joinBlocks([lines.join('\n'), secondary]))
        ),
        reply_markup: keyboard([
            [btn('🔗 复制链接', `opn:act:link-profile:${index + 1}`), btn('📷 二维码', `opn:act:qr-profile:${index + 1}`)],
            [
                btn(item.enabled === false ? '✅ 启用' : '⛔ 停用', `opn:act:toggle-profile:${index + 1}`),
                btn(item.isPublic ? '🔒 设私有' : '🌐 设公开', `opn:act:public-profile:${index + 1}`),
            ],
            [btn('📏 规则', `opn:rules-profile:${index + 1}`), btn('🗑️ 删除', `opn:act:delete-profile:${index + 1}`)],
            [btn('◀️ 返回列表', 'opn:profiles:1'), btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

export function detailResult(ctx, kind, target) {
    const pool = kind === 'profile' ? profilesOf(ctx) : itemsOfKind(ctx, kind);
    const label = kind === 'sub' ? '订阅源' : kind === 'node' ? '节点' : '订阅组';
    const resolved = resolveSingle(pool, target);
    if (!resolved.item) {
        return {
            text: resolved.ambiguous
                ? ambiguousText(pool, resolved, label)
                : `❌ ${resolved.reason}。发送 /${kind === 'sub' ? 'subs' : kind === 'node' ? 'nodes' : 'profiles'} 查看列表。`,
        };
    }
    return itemDetailResult(ctx, kind, resolved.item, resolved.index);
}

export function profileLinkResult(ctx, target, format = '') {
    const profiles = profilesOf(ctx);
    if (!profiles.length) return { text: '📁 暂无订阅组。发送 /profiles create <名称> 新建。' };
    if (!target) return buildListResult(ctx, 'profile', 1);
    const resolved = resolveSingle(profiles, target);
    if (!resolved.item) {
        return {
            text: resolved.ambiguous
                ? ambiguousText(profiles, resolved, '订阅组')
                : `❌ ${resolved.reason}。发送 /profiles 查看列表。`,
        };
    }
    const profile = resolved.item;
    const link = buildProfileLink(ctx, profile, format);
    if (!link) return { text: '❌ 无法生成订阅链接：缺少站点域名，请在网页端确认访问域名后重试。' };
    const formatLabel = format ? ` · ${esc(format)}` : '';
    return {
        kind: 'card',
        text: card(
            `🔗 <b>${esc(profile.name || '未命名')}</b>${formatLabel}`,
            joinBlocks([
                `${profile.enabled === false ? '⛔ 已停用 · ' : '✅ 启用 · '}${profile.isPublic ? '🌐 公开' : '🔒 私有'}`,
                sensitive(ctx, link),
                spoilerEnabled(ctx) ? '点开打码区域显示链接，长按复制。' : '长按链接复制。',
            ])
        ),
        reply_markup: keyboard([
            [btn('📷 二维码', `opn:act:qr-profile:${resolved.index + 1}`), btn('📁 详情', detailCallback('profile', profile, resolved.index))],
            [btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

export function profileQrResult(ctx, target) {
    const profiles = profilesOf(ctx);
    const resolved = resolveSingle(profiles, target);
    if (!resolved.item) {
        return {
            text: resolved.ambiguous
                ? ambiguousText(profiles, resolved, '订阅组')
                : `❌ ${resolved.reason}。发送 /profiles 查看列表。`,
        };
    }
    const link = buildProfileLink(ctx, resolved.item);
    if (!link) return { text: '❌ 无法生成订阅链接：缺少站点域名。' };
    try {
        const png = buildQrPng(link);
        return {
            text: `📷 <b>${esc(resolved.item.name || '未命名')}</b> 订阅二维码\n链接已打码：${sensitive(ctx, link)}`,
            photo: { bytes: png, filename: 'misub-profile-qr.png', caption: `📁 ${resolved.item.name || '订阅组'}` },
        };
    } catch {
        return { text: '❌ 二维码生成失败（链接过长），请用 /sub 复制链接。' };
    }
}

export function searchResult(ctx, keyword) {
    const word = String(keyword || '').trim();
    if (!word) return { text: '用法：/search <关键词>，如 /search 香港' };
    const lower = word.toLowerCase();
    const match = (item) =>
        String(item.name || '').toLowerCase().includes(lower) ||
        String(item.group || '').toLowerCase().includes(lower) ||
        String(item.url || '').split('://')[0].toLowerCase() === lower;
    const subs = itemsOfKind(ctx, 'sub');
    const nodes = itemsOfKind(ctx, 'node');
    const profiles = profilesOf(ctx);
    const hits = [
        ...subs.map((item, i) => ({ kind: 'sub', item, index: i })).filter(({ item }) => match(item)),
        ...nodes.map((item, i) => ({ kind: 'node', item, index: i })).filter(({ item }) => match(item)),
        ...profiles
            .map((item, i) => ({ kind: 'profile', item, index: i }))
            .filter(({ item }) => String(item.name || '').toLowerCase().includes(lower)),
    ];
    if (!hits.length) return { text: `🔍 未找到包含「${esc(word)}」的订阅源、节点或订阅组。` };
    const icon = { sub: '📡', node: '🚀', profile: '📁' };
    const blocks = hits.slice(0, 12).map(({ kind, item, index }) =>
        listBlock(
            `<b>${icon[kind]} ${esc(item.name || '未命名')}</b>`,
            [`${kind === 'sub' ? '订阅源' : kind === 'node' ? '手动节点' : '订阅组'} #${index + 1} · ${item.enabled === false ? '⛔ 停用' : '✅ 启用'}`]
        )
    );
    const rows = numberButtons(
        hits.slice(0, 12).map(({ kind, item, index }, i) => ({
            label: i + 1,
            callback_data: detailCallback(kind, item, index),
        }))
    );
    rows.push([btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`🔍 <b>搜索「${esc(word)}」</b> · ${hits.length} 项`, joinBlocks(blocks), hits.length > 12 ? `只显示前 12 项，请缩小关键词` : '点编号看详情')
        ),
        reply_markup: keyboard(rows),
    };
}

export function collectAlerts(ctx, now = Date.now()) {
    const alerts = [];
    for (const item of itemsOfKind(ctx, 'sub')) {
        const meta = subscriptionMeta(item, now);
        if (meta.expireDays !== null && meta.expireDays < 0)
            alerts.push({ level: 'error', name: meta.name, text: `已过期（${meta.expireDate}）` });
        else if (meta.expireDays !== null && meta.expireDays <= 7)
            alerts.push({ level: 'warn', name: meta.name, text: `${meta.expireDays} 天后到期（${meta.expireDate}）` });
        if (meta.trafficPercent !== null && meta.trafficPercent >= 90)
            alerts.push({ level: 'error', name: meta.name, text: `流量已用 ${meta.trafficPercent}%` });
        else if (meta.trafficPercent !== null && meta.trafficPercent >= 80)
            alerts.push({ level: 'warn', name: meta.name, text: `流量已用 ${meta.trafficPercent}%` });
        if (meta.lastError) alerts.push({ level: 'error', name: meta.name, text: '最近刷新失败' });
        if (!meta.enabled) alerts.push({ level: 'info', name: meta.name, text: '已停用' });
    }
    return alerts;
}

export function alertsResult(ctx) {
    const now = ctx.now ? ctx.now() : Date.now();
    const alerts = collectAlerts(ctx, now);
    if (!alerts.length) {
        return {
            kind: 'card',
            text: card('⚠️ <b>预警</b>', '✅ 暂无流量、到期或刷新失败预警。'),
            reply_markup: keyboard([[btn('📊 状态', 'opn:status'), btn('🏠 菜单', 'opn:menu')]]),
        };
    }
    const icon = { error: '❌', warn: '⚠️', info: '⛔' };
    const blocks = alerts.slice(0, 12).map((alert, index) =>
        listBlock(`<b>${index + 1}. ${icon[alert.level]} ${esc(alert.name)}</b>`, [esc(alert.text)])
    );
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`⚠️ <b>预警</b> · 共 ${alerts.length} 项`, joinBlocks(blocks), alerts.length > 12 ? `… 等 ${alerts.length} 项` : '')
        ),
        reply_markup: keyboard([
            [btn('📡 订阅源', 'opn:subs:1'), btn('🔄 刷新全部', 'opn:refresh-all')],
            [btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

export function versionResult(ctx) {
    const config = resolveTelegramOpsConfig(ctx.settings, ctx.env);
    const settings = ctx.settings || {};
    const lines = [
        kv('MiSub 版本', SYSTEM_CONSTANTS.VERSION),
        kv('存储类型', settings.storageType || 'kv'),
        kv('节点持久化', settings.enableNodePersistence ? '✅ 开' : '⛔ 关'),
        kv('Bot 配置', config.botConfigured ? '✅ 已配置' : '❌ 未配置'),
        kv('Webhook Secret', config.webhookSecretConfigured ? '✅ 已配置' : '❌ 未配置'),
        kv('管理员白名单', `${config.adminChatIds.length} 个（${config.adminChatIdsSource === 'settings' ? '设置页' : '回落通知/旧白名单'}）`),
        kv('运维开关', config.ops.enabled ? '✅ 开' : '⛔ 关'),
        kv('指令开关', config.ops.allowCommands ? '✅ 开' : '⛔ 关'),
        kv('导入开关', config.ops.allowImport ? '✅ 开' : '⛔ 关'),
        kv('敏感打码', config.ops.spoilerSensitive ? '✅ 开（spoiler）' : '⛔ 关'),
        kv('AI 运维', config.ai.configured ? `✅ ${config.ai.model}` : config.ai.enabled ? '⚠️ 已启用但未配置完整' : '⛔ 未启用'),
        kv('订阅源/节点/订阅组', `${itemsOfKind(ctx, 'sub').length} / ${itemsOfKind(ctx, 'node').length} / ${profilesOf(ctx).length}`),
    ];
    return {
        kind: 'card',
        text: card('ℹ️ <b>版本与运行状态</b>', lines.join('\n')),
        reply_markup: keyboard([
            [btn('🌐 Webhook 状态', 'opn:webhook'), btn('🤖 AI 配置', 'opn:ai')],
            [btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

// ==================== 扩展运维：规则（操作符链 / Clash 分流 / 自定义规则） ====================

const OPERATOR_LABELS = {
    filter: '🔍 筛选',
    rename: '✏️ 重命名',
    sort: '↕️ 排序',
    dedup: '🧹 去重',
    script: '🧩 脚本 DSL',
};

function operatorSummary(op) {
    const params = op?.params || {};
    const parts = [];
    if (op?.type === 'filter') {
        for (const key of ['include', 'exclude']) {
            const section = params[key];
            if (section?.enabled && section.rules?.length)
                parts.push(`${key === 'include' ? '保留' : '排除'}：${section.rules.slice(0, 3).join(' | ')}${section.rules.length > 3 ? '…' : ''}`);
        }
        if (params.protocols?.enabled && params.protocols.values?.length)
            parts.push(`协议：${params.protocols.values.join(',')}`);
        if (params.regions?.enabled && params.regions.values?.length)
            parts.push(`地区：${params.regions.values.join(',')}`);
    } else if (op?.type === 'rename') {
        if (params.regex?.enabled && params.regex.rules?.length) {
            parts.push(
                params.regex.rules
                    .slice(0, 3)
                    .map((rule) =>
                        typeof rule === 'string'
                            ? rule
                            : `${rule.pattern || ''} -> ${rule.replacement ?? ''}`
                    )
                    .join('；')
            );
        }
        if (params.template?.enabled && params.template.template)
            parts.push(`模板：${params.template.template}`);
    } else if (op?.type === 'sort') {
        if (params.keys?.length)
            parts.push(params.keys.map((k) => `${k.key} ${k.order || 'asc'}`).join(' → '));
    } else if (op?.type === 'dedup') {
        parts.push(params.includeProtocol === false ? '按服务器:端口' : '按协议+服务器:端口');
    } else if (op?.type === 'script') {
        parts.push(`DSL ${Array.isArray(params.dsl) ? params.dsl.length : 0} 步`);
    }
    return parts.join('；') || '（无参数）';
}

/**
 * 解析规则作用域：global（默认）/ profile:X / sub:X，
 * 也接受「profile 1」「sub 机场A」两段式（由调用方拼好）。
 */
export function resolveRuleScope(ctx, scopeText) {
    const value = String(scopeText || '').trim();
    if (!value || value === 'global' || value === '全局') {
        return {
            kind: 'global',
            label: '全局',
            operators: Array.isArray(ctx.settings?.defaultOperators)
                ? ctx.settings.defaultOperators
                : [],
        };
    }
    const match = value.match(/^(profile|sub|订阅组|订阅源)[:：\s]+(.+)$/i);
    if (!match) return { error: `作用域无效：${value}（用 global / profile:<序号或名称> / sub:<序号或名称>）` };
    const kind = /profile|订阅组/i.test(match[1]) ? 'profile' : 'sub';
    const pool = kind === 'profile' ? profilesOf(ctx) : itemsOfKind(ctx, 'sub');
    const resolved = resolveSingle(pool, match[2].trim());
    if (!resolved.item) {
        return {
            error: resolved.ambiguous
                ? ambiguousText(pool, resolved, kind === 'profile' ? '订阅组' : '订阅源')
                : `❌ ${resolved.reason}`,
        };
    }
    return {
        kind,
        item: resolved.item,
        index: resolved.index,
        label: `${kind === 'profile' ? '订阅组' : '订阅源'}「${resolved.item.name || '未命名'}」`,
        operators: Array.isArray(resolved.item.operators) ? resolved.item.operators : [],
    };
}

function scopeToken(scope) {
    if (scope.kind === 'global') return 'global';
    return `${scope.kind}:${scope.index + 1}`;
}

export function rulesResult(ctx, scopeText = '') {
    const scope = resolveRuleScope(ctx, scopeText);
    if (scope.error) return { text: scope.error.startsWith('❌') || scope.error.startsWith('⚠️') ? scope.error : `❌ ${scope.error}` };
    const ops = scope.operators;
    const clash = normalizeClashEnhance(ctx.settings?.clashEnhance);
    const header = [
        kv('作用域', scope.label),
        kv('规则档位', ctx.settings?.ruleLevel || 'std'),
        kv('Clash 增强', ctx.settings?.clashEnhance?.enabled ? '✅ 开' : '⛔ 关'),
    ].join('\n');
    let body;
    if (!ops.length) {
        body =
            scope.kind === 'global'
                ? '暂无操作符。可用 /rules add-filter exclude <正则> 添加筛选，或 /rules add-rename <正则> -> <替换>。'
                : '该作用域无自有操作符，继承全局。添加后将使用自有链。';
    } else {
        body = joinBlocks(
            ops.map((op, index) =>
                listBlock(
                    `<b>${index + 1}. ${op.enabled === false ? '⛔' : '✅'} ${OPERATOR_LABELS[op.type] || esc(op.type || '未知')}</b>`,
                    [esc(operatorSummary(op))]
                )
            )
        );
    }
    const secondary = foldable([
        `Clash 分流组启用：${clash.groups.enable.join('、') || '无'}；禁用：${clash.groups.disable.join('、') || '无'}`,
        `自定义规则：前置 ${clash.customRules.prepend.length} 条 · 后置 ${clash.customRules.append.length} 条（/rules custom 查看）`,
        '指令：/rules toggle <序号> · /rules del <序号> · /rules add-filter · /rules add-rename',
    ]);
    const rows = [];
    if (ops.length) {
        rows.push(
            ops.slice(0, 6).map((op, index) =>
                btn(`${op.enabled === false ? '✅' : '⛔'} ${index + 1}`, `opn:rules-toggle:${scopeToken(scope)}:${index + 1}`)
            )
        );
    }
    rows.push([btn('🎛️ Clash 分流组', 'opn:rules-clash'), btn('📝 自定义规则', 'opn:rules-custom')]);
    rows.push([btn('⚙️ 设置', 'opn:settings'), btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`📏 <b>规则 · 操作符链</b>`, joinBlocks([header, body, secondary]))
        ),
        reply_markup: keyboard(rows),
    };
}

export function clashGroupsResult(ctx) {
    const raw = ctx.settings?.clashEnhance || {};
    const clash = normalizeClashEnhance(raw);
    const enabled = raw.enabled === true;
    const blocks = TOGGLEABLE_GROUPS.map((name, index) => {
        const state = clash.groups.disable.includes(name)
            ? '⛔ 已禁用'
            : clash.groups.enable.includes(name)
                ? '✅ 额外启用'
                : '➖ 跟随档位';
        return listBlock(`<b>${index + 1}. ${esc(name)}</b>`, [state]);
    });
    const rows = [];
    for (let i = 0; i < TOGGLEABLE_GROUPS.length; i += 2) {
        rows.push(
            TOGGLEABLE_GROUPS.slice(i, i + 2).map((name, offset) => {
                const index = i + offset;
                const next = clash.groups.disable.includes(name)
                    ? 'default'
                    : clash.groups.enable.includes(name)
                        ? 'disable'
                        : 'enable';
                return btn(`${index + 1} 切换`, `opn:rules-group:${index}:${next}`);
            })
        );
    }
    rows.push([btn(enabled ? '⛔ 关闭 Clash 增强' : '✅ 开启 Clash 增强', `opn:rules-clash-toggle:${enabled ? 'off' : 'on'}`)]);
    rows.push([btn('◀️ 规则', 'opn:rules'), btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(
                '🎛️ <b>Clash 分流组</b>',
                joinBlocks([
                    kv('Clash 增强', enabled ? '✅ 开' : '⛔ 关（开关组前需先开启）'),
                    joinBlocks(blocks),
                    '点「切换」在 跟随档位 → 额外启用 → 禁用 间轮换，需确认。',
                ])
            )
        ),
        reply_markup: keyboard(rows),
    };
}

export function customRulesResult(ctx, position = '') {
    const clash = normalizeClashEnhance(ctx.settings?.clashEnhance);
    const sections = position
        ? [[position, clash.customRules[position] || []]]
        : [
              ['prepend', clash.customRules.prepend],
              ['append', clash.customRules.append],
          ];
    const blocks = [];
    for (const [pos, lines] of sections) {
        blocks.push(
            listBlock(`<b>${pos === 'prepend' ? '⬆️ 前置规则' : '⬇️ 后置规则'}（${lines.length}）</b>`, [
                lines.length
                    ? lines.slice(0, 12).map((line, i) => `${i + 1}. <code>${esc(line)}</code>`).join('\n   ')
                    : '暂无。添加：/rules custom add ' + pos + ' DOMAIN-SUFFIX,example.com,🚀 节点选择',
            ])
        );
    }
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(
                '📝 <b>Clash 自定义规则</b>',
                joinBlocks([
                    kv('Clash 增强', ctx.settings?.clashEnhance?.enabled ? '✅ 开' : '⛔ 关（开启后才生效）'),
                    joinBlocks(blocks),
                ])
            )
        ),
        reply_markup: keyboard([
            [btn('🎛️ 分流组', 'opn:rules-clash'), btn('◀️ 规则', 'opn:rules')],
            [btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

function validateRegex(pattern) {
    try {
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}

function newOperator(type, params) {
    return {
        id: Math.random().toString(36).substring(2, 11),
        type,
        enabled: true,
        params,
    };
}

/** 规则写操作描述：返回 {summary,args} 或 {empty}。args 可序列化进确认令牌。 */
function describeRulesUpdate(ctx, args) {
    const action = args.action;
    if (action === 'clash-toggle') {
        return {
            summary: `${args.enabled ? '开启' : '关闭'} Clash 分流增强`,
            args,
        };
    }
    if (action === 'group') {
        const name = TOGGLEABLE_GROUPS[args.groupIndex] || args.groupName;
        if (!name || !TOGGLEABLE_GROUPS.includes(name)) return { empty: `❌ 未知分流组。可用：${TOGGLEABLE_GROUPS.join('、')}` };
        const label = { enable: '额外启用', disable: '禁用', default: '恢复跟随档位' }[args.state];
        if (!label) return { empty: '用法：/rules group <组名> enable|disable|default' };
        return { summary: `Clash 分流组「${name}」${label}${ctx.settings?.clashEnhance?.enabled ? '' : '（同时开启 Clash 增强）'}`, args: { ...args, groupName: name } };
    }
    if (action === 'custom-add' || action === 'custom-del') {
        const position = args.position === 'append' ? 'append' : 'prepend';
        const clash = normalizeClashEnhance(ctx.settings?.clashEnhance);
        const lines = clash.customRules[position];
        if (action === 'custom-add') {
            const line = String(args.line || '').trim();
            const parts = line.split(',').map((part) => part.trim());
            const types = ['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'IP-CIDR6', 'GEOIP', 'GEOSITE', 'DST-PORT', 'SRC-PORT', 'PROCESS-NAME'];
            if (parts.length < 3 || !types.includes(parts[0].toUpperCase())) {
                return { empty: `❌ 规则格式无效。示例：DOMAIN-SUFFIX,example.com,🚀 节点选择\n类型可用：${types.join(' / ')}` };
            }
            if (lines.includes(line)) return { empty: '⚠️ 该规则已存在。' };
            return { summary: `添加${position === 'prepend' ? '前置' : '后置'}自定义规则：${line}`, args: { ...args, position, line } };
        }
        const index = Number(args.index) - 1;
        if (!lines[index]) return { empty: `❌ 序号超出范围（共 ${lines.length} 条）。发送 /rules custom 查看。` };
        return { summary: `删除${position === 'prepend' ? '前置' : '后置'}自定义规则：${lines[index]}`, args: { ...args, position, line: lines[index] } };
    }
    if (action === 'level') {
        if (!['none', 'base', 'std', 'full'].includes(args.level))
            return { empty: '用法：/rules level none|base|std|full' };
        return { summary: `全局规则档位改为 ${args.level}`, args };
    }
    // 操作符链类
    const scope = resolveRuleScope(ctx, args.scope || 'global');
    if (scope.error) return { empty: scope.error.startsWith('❌') || scope.error.startsWith('⚠️') ? scope.error : `❌ ${scope.error}` };
    const ops = scope.operators;
    if (action === 'toggle' || action === 'del' || action === 'move') {
        const index = Number(args.index) - 1;
        const op = ops[index];
        if (!op) return { empty: `❌ 序号超出范围（共 ${ops.length} 条）。发送 /rules 查看。` };
        const label = OPERATOR_LABELS[op.type] || op.type;
        if (action === 'toggle')
            return { summary: `${op.enabled === false ? '启用' : '停用'}${scope.label}操作符 ${index + 1}（${label}）`, args: { ...args, scope: scopeToken(scope) } };
        if (action === 'del')
            return { summary: `删除${scope.label}操作符 ${index + 1}（${label}：${operatorSummary(op)}）`, args: { ...args, scope: scopeToken(scope) } };
        const direction = args.direction === 'down' ? 1 : -1;
        if (index + direction < 0 || index + direction >= ops.length)
            return { empty: '⚠️ 已在链首/链尾，不能再移动。' };
        return { summary: `${scope.label}操作符 ${index + 1}（${label}）${direction < 0 ? '上移' : '下移'}`, args: { ...args, scope: scopeToken(scope) } };
    }
    if (action === 'add-filter') {
        const mode = args.mode === 'include' ? 'include' : 'exclude';
        const pattern = String(args.pattern || '').trim();
        if (!pattern) return { empty: '用法：/rules add-filter [作用域] include|exclude <正则>' };
        if (!validateRegex(pattern)) return { empty: `❌ 正则无效：${pattern}` };
        return {
            summary: `给${scope.label}添加筛选（${mode === 'include' ? '只保留' : '排除'}匹配「${pattern}」的节点）`,
            args: { ...args, scope: scopeToken(scope), mode, pattern },
        };
    }
    if (action === 'add-rename') {
        const pattern = String(args.pattern || '').trim();
        const replacement = String(args.replacement ?? '');
        if (!pattern) return { empty: '用法：/rules add-rename [作用域] <正则> -> <替换>' };
        if (!validateRegex(pattern)) return { empty: `❌ 正则无效：${pattern}` };
        return {
            summary: `给${scope.label}添加重命名规则：${pattern} -> ${replacement || '（删除匹配部分）'}`,
            args: { ...args, scope: scopeToken(scope), pattern, replacement },
        };
    }
    if (action === 'add-sort' || action === 'add-dedup') {
        return {
            summary: `给${scope.label}添加${action === 'add-sort' ? '按地区排序' : '去重'}操作符`,
            args: { ...args, scope: scopeToken(scope) },
        };
    }
    return { empty: `❌ 未知规则操作：${action}` };
}

async function persistSettings(ctx) {
    if (typeof ctx.persistSettings === 'function') {
        await ctx.persistSettings(ctx.settings);
    } else if (ctx.adapter?.put) {
        await ctx.adapter.put(KV_KEY_SETTINGS, ctx.settings);
    }
    try {
        const { SettingsCache } = await import('../storage-adapter.js');
        SettingsCache.clear();
    } catch {
        /* 缓存清理失败不阻断 */
    }
}

async function executeRulesUpdate(ctx, args) {
    const action = args.action;
    ctx.settings = { ...(ctx.settings || {}) };
    if (action === 'clash-toggle' || action === 'group' || action.startsWith('custom-')) {
        const current = ctx.settings.clashEnhance && typeof ctx.settings.clashEnhance === 'object'
            ? ctx.settings.clashEnhance
            : {};
        const clash = {
            enabled: current.enabled === true,
            groups: {
                enable: [...(current.groups?.enable || [])],
                disable: [...(current.groups?.disable || [])],
            },
            dnsPreset: current.dnsPreset || '',
            chainGroups: current.chainGroups || [],
            listeners: current.listeners || [],
            customRules: {
                prepend: [...(current.customRules?.prepend || [])],
                append: [...(current.customRules?.append || [])],
            },
        };
        if (action === 'clash-toggle') clash.enabled = args.enabled === true;
        if (action === 'group') {
            clash.enabled = true;
            clash.groups.enable = clash.groups.enable.filter((name) => name !== args.groupName);
            clash.groups.disable = clash.groups.disable.filter((name) => name !== args.groupName);
            if (args.state === 'enable') clash.groups.enable.push(args.groupName);
            if (args.state === 'disable') clash.groups.disable.push(args.groupName);
        }
        if (action === 'custom-add') {
            if (!clash.customRules[args.position].includes(args.line))
                clash.customRules[args.position].push(args.line);
        }
        if (action === 'custom-del') {
            clash.customRules[args.position] = clash.customRules[args.position].filter(
                (line) => line !== args.line
            );
        }
        ctx.settings.clashEnhance = clash;
        await persistSettings(ctx);
        await recordOpsAudit(ctx, `rules:${action}`, 'ok', {});
        if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
        return action === 'group' || action === 'clash-toggle'
            ? clashGroupsResult(ctx)
            : customRulesResult(ctx);
    }
    if (action === 'level') {
        ctx.settings.ruleLevel = args.level;
        await persistSettings(ctx);
        await recordOpsAudit(ctx, 'rules:level', 'ok', { level: args.level });
        if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
        return { text: `✅ 全局规则档位已改为 ${args.level}。` };
    }
    const scope = resolveRuleScope(ctx, args.scope || 'global');
    if (scope.error) throw new Error(scope.error);
    const ops = [...scope.operators];
    const index = Number(args.index) - 1;
    if (action === 'toggle') {
        if (!ops[index]) throw new Error('操作符不存在（可能已被删除）');
        ops[index] = { ...ops[index], enabled: ops[index].enabled === false };
    } else if (action === 'del') {
        if (!ops[index]) throw new Error('操作符不存在（可能已被删除）');
        ops.splice(index, 1);
    } else if (action === 'move') {
        const direction = args.direction === 'down' ? 1 : -1;
        if (!ops[index] || !ops[index + direction]) throw new Error('不能移动到该位置');
        [ops[index], ops[index + direction]] = [ops[index + direction], ops[index]];
    } else if (action === 'add-filter') {
        // 合并进已有 filter 操作符，避免链无限变长；没有则新建
        const existing = ops.findIndex((op) => op.type === 'filter');
        if (existing >= 0) {
            const op = JSON.parse(JSON.stringify(ops[existing]));
            op.params = op.params || {};
            op.params[args.mode] = op.params[args.mode] || { enabled: false, rules: [] };
            op.params[args.mode].enabled = true;
            op.params[args.mode].rules = [...(op.params[args.mode].rules || []), args.pattern];
            op.enabled = true;
            ops[existing] = op;
        } else {
            ops.push(
                newOperator('filter', {
                    include: { enabled: args.mode === 'include', rules: args.mode === 'include' ? [args.pattern] : [] },
                    exclude: { enabled: args.mode === 'exclude', rules: args.mode === 'exclude' ? [args.pattern] : [] },
                    protocols: { enabled: false, values: [] },
                    regions: { enabled: false, values: [] },
                })
            );
        }
    } else if (action === 'add-rename') {
        const existing = ops.findIndex((op) => op.type === 'rename' && !op.meta?.batchRename);
        const rule = { pattern: args.pattern, replacement: args.replacement };
        if (existing >= 0) {
            const op = JSON.parse(JSON.stringify(ops[existing]));
            op.params = op.params || {};
            op.params.regex = op.params.regex || { enabled: false, rules: [] };
            op.params.regex.enabled = true;
            op.params.regex.rules = [...(op.params.regex.rules || []), rule];
            op.enabled = true;
            ops[existing] = op;
        } else {
            ops.push(
                newOperator('rename', {
                    regex: { enabled: true, rules: [rule] },
                    template: { enabled: false, template: '' },
                })
            );
        }
    } else if (action === 'add-sort') {
        ops.push(newOperator('sort', { keys: [{ key: 'region', order: 'asc' }, { key: 'name', order: 'asc' }] }));
    } else if (action === 'add-dedup') {
        ops.push(newOperator('dedup', { mode: 'serverPort', includeProtocol: true, prefer: { protocolOrder: [] } }));
    } else {
        throw new Error(`未知规则操作：${action}`);
    }
    if (scope.kind === 'global') {
        ctx.settings.defaultOperators = ops;
        await persistSettings(ctx);
    } else if (scope.kind === 'profile') {
        scope.item.operators = ops;
        if (typeof ctx.persistProfiles === 'function') await ctx.persistProfiles();
    } else {
        scope.item.operators = ops;
        if (typeof ctx.persistSubscriptions === 'function') await ctx.persistSubscriptions();
    }
    await recordOpsAudit(ctx, `rules:${action}`, 'ok', { scope: scope.kind });
    if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
    return rulesResult(ctx, scopeToken(scope));
}

// ==================== 扩展运维：设置 ====================

/**
 * 设置目录：路径 -> {section,label,type,options?,min?,max?,secret?,protected?}
 * protected = 不在机器人接入（改密/Token 轮换/恢复出厂），只提示去网页端。
 * secret = 值打码展示，修改需确认且审计不记值。
 */
export const SETTINGS_CATALOG = {
    // 基础
    FileName: { section: 'basic', label: '订阅文件名', type: 'string' },
    ruleLevel: { section: 'basic', label: '规则档位', type: 'enum', options: ['none', 'base', 'std', 'full'] },
    enableFlagEmoji: { section: 'basic', label: '国旗 Emoji', type: 'bool' },
    enableTrafficNode: { section: 'basic', label: '流量信息节点', type: 'bool' },
    defaultUserAgent: { section: 'basic', label: '默认 User-Agent', type: 'string' },
    maxSubscriptionConcurrency: { section: 'basic', label: '订阅并发数', type: 'int', min: 1, max: 20 },
    subscriptionCacheExpireMinutes: { section: 'basic', label: '订阅缓存分钟', type: 'int', min: 0, max: 1440 },
    enableSubscriptionSync: { section: 'basic', label: '订阅同步', type: 'bool' },
    enableTrafficMonitor: { section: 'basic', label: '流量监控', type: 'bool' },
    autoUpdateInterval: { section: 'basic', label: '自动刷新间隔(分钟,0=关)', type: 'int', min: 0, max: 10080 },
    warnTrafficPercent: { section: 'basic', label: '流量预警阈值%', type: 'int', min: 1, max: 100 },
    warnExpireDays: { section: 'basic', label: '到期预警天数', type: 'int', min: 0, max: 365 },
    allowPrivateSubscriptionUrls: { section: 'basic', label: '允许内网订阅地址(SSRF 白名单)', type: 'bool' },
    // 公开页
    enablePublicPage: { section: 'public', label: '公开页', type: 'bool' },
    heroTitle1: { section: 'public', label: '公开页主标题', type: 'string' },
    heroTitle2: { section: 'public', label: '公开页副标题', type: 'string' },
    heroDescription: { section: 'public', label: '公开页描述', type: 'string' },
    'announcement.enabled': { section: 'public', label: '公告开关', type: 'bool' },
    'announcement.title': { section: 'public', label: '公告标题', type: 'string' },
    'announcement.content': { section: 'public', label: '公告内容', type: 'string' },
    'guestbook.enabled': { section: 'public', label: '留言板开关', type: 'bool' },
    'guestbook.allowAnonymous': { section: 'public', label: '留言允许匿名', type: 'bool' },
    'guestbook.requireAudit': { section: 'public', label: '留言需审核', type: 'bool' },
    'customPage.enabled': { section: 'public', label: '自定义公开页', type: 'bool' },
    'customPage.hideBranding': { section: 'public', label: '隐藏品牌标识', type: 'bool' },
    'customPage.hideHeader': { section: 'public', label: '隐藏页头', type: 'bool' },
    'customPage.hideFooter': { section: 'public', label: '隐藏页脚', type: 'bool' },
    // 转换
    transformConfigMode: { section: 'convert', label: '转换模式', type: 'enum', options: ['builtin', 'preset', 'custom', 'custom_template'] },
    builtinSkipCertVerify: { section: 'convert', label: 'Clash 跳过证书验证', type: 'bool' },
    builtinEnableUdp: { section: 'convert', label: 'Clash 启用 UDP', type: 'bool' },
    builtinLoonSkipCertVerify: { section: 'convert', label: 'Loon 跳过证书验证', type: 'bool' },
    'subconverter.engineMode': { section: 'convert', label: '转换引擎', type: 'enum', options: ['builtin', 'external'] },
    'subconverter.defaultBackend': { section: 'convert', label: 'SubConverter 后端', type: 'string' },
    'subconverter.defaultOptions.udp': { section: 'convert', label: '转换 UDP', type: 'bool' },
    'subconverter.defaultOptions.emoji': { section: 'convert', label: '转换 Emoji', type: 'bool' },
    'subconverter.defaultOptions.scv': { section: 'convert', label: '转换跳过证书', type: 'bool' },
    'subconverter.defaultOptions.tfo': { section: 'convert', label: '转换 TFO', type: 'bool' },
    'subconverter.defaultOptions.sort': { section: 'convert', label: '转换排序', type: 'bool' },
    'subconverter.defaultOptions.list': { section: 'convert', label: '转换仅节点列表', type: 'bool' },
    'defaultPrefixSettings.enableManualNodes': { section: 'convert', label: '手动节点前缀', type: 'bool' },
    'defaultPrefixSettings.enableSubscriptions': { section: 'convert', label: '订阅前缀', type: 'bool' },
    'defaultPrefixSettings.manualNodePrefix': { section: 'convert', label: '手动节点前缀名', type: 'string' },
    'defaultPrefixSettings.prependGroupName': { section: 'convert', label: '前缀带分组名', type: 'bool' },
    'clashEnhance.enabled': { section: 'convert', label: 'Clash 分流增强', type: 'bool' },
    'clashEnhance.dnsPreset': { section: 'convert', label: 'Clash DNS 预设', type: 'enum', options: ['', 'doh-strict', 'minimal'] },
    // 通知 / Telegram
    NotifyThresholdDays: { section: 'notify', label: '到期通知天数', type: 'int', min: 0, max: 365 },
    NotifyThresholdPercent: { section: 'notify', label: '流量通知阈值%', type: 'int', min: 1, max: 100 },
    enableAccessLog: { section: 'notify', label: '访问日志', type: 'bool' },
    accessLogPersistenceMode: { section: 'notify', label: '日志持久化', type: 'enum', options: ['light', 'full'] },
    'telegramOps.enabled': { section: 'telegram', label: '机器人运维总开关', type: 'bool' },
    'telegramOps.allowCommands': { section: 'telegram', label: '机器人指令开关', type: 'bool' },
    'telegramOps.allowImport': { section: 'telegram', label: '机器人导入开关', type: 'bool' },
    'telegramOps.notifyOnChange': { section: 'telegram', label: '变更推送通知', type: 'bool' },
    'telegramOps.spoilerSensitive': { section: 'telegram', label: '敏感内容打码(spoiler)', type: 'bool' },
    // AI
    'aiOps.enabled': { section: 'ai', label: 'AI 运维开关', type: 'bool' },
    'aiOps.baseUrl': { section: 'ai', label: 'AI Base URL', type: 'string' },
    'aiOps.model': { section: 'ai', label: 'AI 模型', type: 'string' },
    'aiOps.apiKey': { section: 'ai', label: 'AI API Key', type: 'string', secret: true },
    // 节点检测
    'nodeInspection.enabled': { section: 'inspect', label: '入口 IP 检测', type: 'bool' },
    'nodeInspection.realExitEnabled': { section: 'inspect', label: '真实出口检测', type: 'bool' },
    'nodeInspection.concurrency': { section: 'inspect', label: '检测并发', type: 'int', min: 1, max: 20 },
    'nodeInspection.timeoutMs': { section: 'inspect', label: '检测超时(ms)', type: 'int', min: 1000, max: 30000 },
    'nodeInspection.failureThreshold': { section: 'inspect', label: '失败判定阈值', type: 'int', min: 1, max: 10 },
    'nodeInspection.defaultIntervalMinutes': { section: 'inspect', label: '检测间隔(分钟)', type: 'int', min: 5, max: 10080 },
    'nodeInspection.historyRetentionDays': { section: 'inspect', label: '检测历史保留天数', type: 'int', min: 1, max: 365 },
    'nodeInspection.ipIntel.primary': { section: 'inspect', label: 'IP 情报主源', type: 'enum', options: ['ipapi.is', 'ipinfo', 'none'] },
    'nodeInspection.ipIntel.fallback': { section: 'inspect', label: 'IP 情报备源', type: 'enum', options: ['ipapi.is', 'ipinfo', 'none'] },
    'nodeInspection.ipIntel.allowKeylessIpapiIs': { section: 'inspect', label: '允许无 Key 查 ipapi.is', type: 'bool' },
    'nodeInspection.ipIntel.ipapiIsApiKey': { section: 'inspect', label: 'ipapi.is Key', type: 'string', secret: true },
    'nodeInspection.ipIntel.ipinfoToken': { section: 'inspect', label: 'ipinfo Token', type: 'string', secret: true },
    'nodeInspection.blacklist.autoExcludeEnabled': { section: 'inspect', label: '自动排除失效节点', type: 'bool' },
    'nodeInspection.blacklist.hideUnavailable': { section: 'inspect', label: '输出隐藏不可用节点', type: 'bool' },
    'nodeInspection.blacklist.defaultRefreshPolicy': { section: 'inspect', label: '黑名单刷新策略', type: 'enum', options: ['keep-excluded', 'allow-reacquire', 'cleanup-stale'] },
    'nodeInspection.streaming.enabled': { section: 'inspect', label: '流媒体检测', type: 'bool' },
    'nodeInspection.realChecker.enabled': { section: 'inspect', label: '真实检测服务开关', type: 'bool' },
    'nodeInspection.realChecker.baseUrl': { section: 'inspect', label: '真实检测服务地址', type: 'string' },
    'nodeInspection.realChecker.apiKey': { section: 'inspect', label: '真实检测服务 Key', type: 'string', secret: true },
    'nodeInspection.batch.maxNodes': { section: 'inspect', label: '批量检测上限', type: 'int', min: 1, max: 2000 },
    // 受保护：机器人不接入
    mytoken: { section: 'protected', label: '主订阅 Token', type: 'string', protected: true },
    profileToken: { section: 'protected', label: '订阅组 Token', type: 'string', protected: true },
    BotToken: { section: 'protected', label: 'Bot Token', type: 'string', protected: true, secret: true },
    ChatID: { section: 'protected', label: '通知 Chat ID', type: 'string', protected: true },
    adminPassword: { section: 'protected', label: '管理员密码', type: 'string', protected: true, secret: true },
};

export const SETTINGS_SECTIONS = [
    ['basic', '🧰 基础'],
    ['public', '🌐 公开页'],
    ['convert', '🔄 转换'],
    ['notify', '🔔 通知'],
    ['telegram', '🤖 Telegram'],
    ['ai', '🧠 AI 配置'],
    ['inspect', '🔍 节点检测'],
];

function getSettingValue(settings, path) {
    return path.split('.').reduce((acc, key) => (acc && typeof acc === 'object' ? acc[key] : undefined), settings);
}

function setSettingValue(settings, path, value) {
    const keys = path.split('.');
    let target = settings;
    for (const key of keys.slice(0, -1)) {
        if (!target[key] || typeof target[key] !== 'object') target[key] = {};
        target = target[key];
    }
    target[keys.at(-1)] = value;
}

function formatSettingValue(ctx, path, meta, value) {
    if (meta.secret) return value ? esc(maskSecret(value)) : '未设置';
    if (meta.type === 'bool') return value === true ? '✅ 开' : '⛔ 关';
    if (value === undefined || value === null || value === '') return '（默认/未设置）';
    return esc(value);
}

export function settingsResult(ctx, section = '') {
    const key = String(section || '').trim().toLowerCase();
    if (!key) {
        const config = resolveTelegramOpsConfig(ctx.settings, ctx.env);
        const lines = [
            kv('文件名', ctx.settings?.FileName || 'MiSub'),
            kv('规则档位', ctx.settings?.ruleLevel || 'std'),
            kv('公开页', ctx.settings?.enablePublicPage === false ? '⛔ 关' : '✅ 开'),
            kv('转换模式', ctx.settings?.transformConfigMode || 'builtin'),
            kv('AI 运维', config.ai.configured ? `✅ ${config.ai.model}` : '⛔ 未配置完整'),
            kv('敏感打码', config.ops.spoilerSensitive ? '✅ 开' : '⛔ 关'),
            kv('节点检测', ctx.settings?.nodeInspection?.enabled === false ? '⛔ 关' : '✅ 开'),
        ].join('\n');
        const rows = [];
        for (let i = 0; i < SETTINGS_SECTIONS.length; i += 2) {
            rows.push(
                SETTINGS_SECTIONS.slice(i, i + 2).map(([id, label]) => btn(label, `opn:settings:${id}`))
            );
        }
        rows.push([btn('🏠 菜单', 'opn:menu')]);
        return {
            kind: 'card',
            text: card(
                '⚙️ <b>设置总览</b>',
                joinBlocks([
                    lines,
                    '改设置：/settings set <路径> <值>；开关：/settings toggle <路径>（均需确认）\n改密码 / Token 轮换 / 恢复出厂请在网页端操作。',
                ])
            ),
            reply_markup: keyboard(rows),
        };
    }
    const sectionMeta = SETTINGS_SECTIONS.find(([id]) => id === key);
    if (!sectionMeta) {
        return { text: `❌ 未知设置分区。可用：${SETTINGS_SECTIONS.map(([id]) => id).join(' / ')}` };
    }
    const entries = Object.entries(SETTINGS_CATALOG).filter(([, meta]) => meta.section === key);
    const blocks = entries.map(([path, meta]) =>
        listBlock(`<b>${esc(meta.label)}</b>`, [
            `${formatSettingValue(ctx, path, meta, getSettingValue(ctx.settings, path))}`,
            `<code>${esc(path)}</code>${meta.type === 'enum' ? ` · 可选 ${esc(meta.options.join('/'))}` : ''}`,
        ])
    );
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(
                `⚙️ <b>设置 · ${esc(sectionMeta[1])}</b>`,
                joinBlocks(blocks),
                '修改：/settings set <路径> <值> · 开关：/settings toggle <路径>'
            )
        ),
        reply_markup: keyboard([
            [btn('◀️ 设置总览', 'opn:settings'), btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

export function parseSettingValue(meta, raw) {
    const value = String(raw ?? '').trim();
    if (meta.type === 'bool') {
        if (['on', 'true', '1', '开', '是'].includes(value.toLowerCase())) return { value: true };
        if (['off', 'false', '0', '关', '否'].includes(value.toLowerCase())) return { value: false };
        return { error: '布尔值请用 on/off' };
    }
    if (meta.type === 'int') {
        const num = Number(value);
        if (!Number.isInteger(num)) return { error: '需要整数' };
        if (meta.min !== undefined && num < meta.min) return { error: `不能小于 ${meta.min}` };
        if (meta.max !== undefined && num > meta.max) return { error: `不能大于 ${meta.max}` };
        return { value: num };
    }
    if (meta.type === 'enum') {
        if (!meta.options.includes(value)) return { error: `可选值：${meta.options.map((o) => o || '(空)').join(' / ')}` };
        return { value };
    }
    if (!value) return { error: '值不能为空' };
    if (value.length > 500) return { error: '值过长（上限 500 字符）' };
    return { value };
}

function describeSettingsSet(ctx, args) {
    const path = String(args.path || '').trim();
    const meta = SETTINGS_CATALOG[path];
    if (!meta) {
        const similar = Object.keys(SETTINGS_CATALOG)
            .filter((key) => key.toLowerCase().includes(path.toLowerCase().split('.').at(-1) || ''))
            .slice(0, 5);
        return {
            empty: `❌ 未知设置路径「${path}」。发送 /settings 查看分区与路径。${similar.length ? `\n相近路径：${similar.join('、')}` : ''}`,
        };
    }
    if (meta.protected) {
        return {
            empty: `🔒 「${meta.label}」不在机器人内修改（防误操作锁死），请在网页端设置页操作。`,
        };
    }
    let value = args.value;
    if (args.toggle) {
        if (meta.type !== 'bool') return { empty: `❌ 「${meta.label}」不是开关，请用 /settings set ${path} <值>` };
        value = getSettingValue(ctx.settings, path) !== true;
        // telegramOps 默认开的开关：未设置时当前视为开，toggle 应关
        if (path.startsWith('telegramOps.') && getSettingValue(ctx.settings, path) === undefined) value = false;
        if (path === 'enablePublicPage' && getSettingValue(ctx.settings, path) === undefined) value = false;
        if (path === 'nodeInspection.enabled' && getSettingValue(ctx.settings, path) === undefined) value = false;
    } else {
        const parsed = parseSettingValue(meta, value);
        if (parsed.error) return { empty: `❌ ${meta.label}：${parsed.error}` };
        value = parsed.value;
    }
    if (path.startsWith('aiOps.') && resolveAiOpsConfig(ctx.settings, ctx.env).source === 'env') {
        return { empty: '⛔ AI 配置由环境变量管理（AI_OPS_*），不能在 TG 里修改。' };
    }
    const current = getSettingValue(ctx.settings, path);
    const display = meta.secret ? maskSecret(value) : meta.type === 'bool' ? (value ? '开' : '关') : String(value);
    const currentDisplay = meta.secret
        ? maskSecret(current)
        : meta.type === 'bool'
            ? current === true
                ? '开'
                : '关'
            : String(current ?? '（默认）');
    return {
        summary: `修改设置「${meta.label}」（${path}）：${currentDisplay} -> ${display}${meta.secret ? '。确认后请删除你发送密钥的原消息。' : ''}`,
        args: { path, value },
    };
}

async function executeSettingsSet(ctx, args) {
    const meta = SETTINGS_CATALOG[args.path];
    if (!meta || meta.protected) throw new Error('该设置不在机器人内修改');
    ctx.settings = JSON.parse(JSON.stringify(ctx.settings || {}));
    setSettingValue(ctx.settings, args.path, args.value);
    if (args.path.startsWith('nodeInspection.')) {
        ctx.settings.nodeInspection = normalizeNodeInspectionSettings(ctx.settings.nodeInspection);
    }
    if (args.path === 'announcement.enabled' || args.path.startsWith('announcement.')) {
        ctx.settings.announcement.updatedAt = new Date().toISOString();
    }
    await persistSettings(ctx);
    await recordOpsAudit(ctx, 'settings:set', 'ok', {
        path: args.path,
        value: meta.secret ? '[REDACTED]' : args.value,
    });
    if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
    return {
        text: `✅ 已修改「${meta.label}」为 ${meta.secret ? maskSecret(args.value) : meta.type === 'bool' ? (args.value ? '开' : '关') : esc(args.value)}。`,
    };
}

// ==================== 扩展运维：留言 / 日志 / 历史 ====================

const GUESTBOOK_INDEX_KEY = `${KV_KEY_GUESTBOOK}_index`;
const GUESTBOOK_ITEM_PREFIX = `${KV_KEY_GUESTBOOK}:item:`;

export async function loadGuestbookMessages(ctx) {
    if (typeof ctx.loadGuestbook === 'function') return ctx.loadGuestbook();
    const adapter = ctx.adapter;
    if (!adapter?.get) return [];
    const index = await adapter.get(GUESTBOOK_INDEX_KEY);
    if (Array.isArray(index) && index.length) {
        const entries = await Promise.all(index.map((id) => adapter.get(`${GUESTBOOK_ITEM_PREFIX}${id}`)));
        return entries.filter(Boolean);
    }
    const legacy = await adapter.get(KV_KEY_GUESTBOOK);
    return Array.isArray(legacy) ? legacy : [];
}

async function saveGuestbookMessage(ctx, message) {
    const adapter = ctx.adapter;
    const index = await adapter.get(GUESTBOOK_INDEX_KEY);
    const ids = Array.isArray(index) ? index : [];
    if (!ids.includes(message.id)) {
        ids.push(message.id);
        await adapter.put(GUESTBOOK_INDEX_KEY, ids);
    }
    await adapter.put(`${GUESTBOOK_ITEM_PREFIX}${message.id}`, message);
}

async function removeGuestbookMessage(ctx, id) {
    const adapter = ctx.adapter;
    const index = await adapter.get(GUESTBOOK_INDEX_KEY);
    const ids = Array.isArray(index) ? index.filter((item) => item !== id) : [];
    await adapter.put(GUESTBOOK_INDEX_KEY, ids);
    if (typeof adapter.delete === 'function') await adapter.delete(`${GUESTBOOK_ITEM_PREFIX}${id}`);
}

function sortedGuestbook(messages) {
    return [...messages].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export async function guestbookResult(ctx, page = 1, filter = '') {
    const messages = sortedGuestbook(await loadGuestbookMessages(ctx));
    const filtered = filter === 'pending' ? messages.filter((m) => m.status === 'pending' || !m.isVisible) : messages;
    const pending = messages.filter((m) => m.status === 'pending' || !m.isVisible).length;
    if (!filtered.length) {
        return {
            kind: 'card',
            text: card('📝 <b>留言板</b>', filter === 'pending' ? '✅ 暂无待审核留言。' : '暂无留言。'),
            reply_markup: keyboard([[btn('🏠 菜单', 'opn:menu')]]),
        };
    }
    const { slice, page: current, totalPages, offset } = paginateList(filtered, page);
    const blocks = slice.map((message, i) => {
        const lines = [
            `👤 ${esc(message.nickname || '匿名')} · ${esc(String(message.createdAt || '').slice(0, 16).replace('T', ' '))}`,
            esc(String(message.content || '').slice(0, 160)),
        ];
        if (message.reply) lines.push(`💬 回复：${esc(String(message.reply).slice(0, 120))}`);
        return listBlock(
            `<b>${offset + i + 1}. ${message.isVisible ? '🟢 显示' : '🔴 隐藏'} · ${esc(message.status || 'pending')}</b>`,
            lines
        );
    });
    const rows = slice.map((message, i) => [
        btn(`${offset + i + 1} ${message.isVisible ? '🙈 隐藏' : '👀 显示'}`, `opn:gb-toggle:${offset + i + 1}`),
        btn(`${offset + i + 1} 🗑️ 删除`, `opn:gb-delete:${offset + i + 1}`),
    ]);
    const nav = paginationRow(current, totalPages, (p) => `opn:guestbook:${p}`);
    if (nav) rows.push(nav);
    rows.push([btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(
                `📝 <b>留言板</b> · 共 ${messages.length} 条${pending ? ` · 待处理 ${pending}` : ''}`,
                joinBlocks(blocks),
                `第 ${current}/${totalPages} 页 · 回复：/guestbook reply <序号> <内容>`
            )
        ),
        reply_markup: keyboard(rows),
    };
}

async function describeGuestbookAction(ctx, args) {
    const messages = sortedGuestbook(await loadGuestbookMessages(ctx));
    const target = String(args.target || '').trim();
    const message = /^\d+$/.test(target)
        ? messages[Number(target) - 1]
        : messages.find((m) => String(m.id) === target);
    if (!message) return { empty: `❌ 未找到留言（共 ${messages.length} 条）。发送 /guestbook 查看。` };
    const preview = String(message.content || '').slice(0, 60);
    if (args.action === 'reply') {
        if (!String(args.reply || '').trim()) return { empty: '用法：/guestbook reply <序号> <回复内容>' };
        return {
            summary: `回复留言「${preview}」：${String(args.reply).slice(0, 120)}`,
            args: { ...args, id: message.id },
        };
    }
    const label = { show: '显示', hide: '隐藏', delete: '删除' }[args.action];
    if (!label) return { empty: '用法：/guestbook show|hide|delete|reply <序号>' };
    return { summary: `${label}留言「${preview}」（${message.nickname || '匿名'}）`, args: { ...args, id: message.id } };
}

async function executeGuestbookAction(ctx, args) {
    const messages = await loadGuestbookMessages(ctx);
    const message = messages.find((m) => String(m.id) === String(args.id));
    if (!message) throw new Error('留言不存在（可能已被删除）');
    if (args.action === 'delete') {
        await removeGuestbookMessage(ctx, message.id);
    } else if (args.action === 'reply') {
        message.reply = String(args.reply).trim();
        message.replyAt = new Date().toISOString();
        message.status = 'replied';
        message.isVisible = true;
        await saveGuestbookMessage(ctx, message);
    } else {
        message.isVisible = args.action === 'show';
        if (message.isVisible && message.status === 'pending') message.status = 'approved';
        await saveGuestbookMessage(ctx, message);
    }
    await recordOpsAudit(ctx, `guestbook:${args.action}`, 'ok', {});
    return guestbookResult(ctx, 1);
}

export async function loadOpsLogs(ctx) {
    if (typeof ctx.loadLogs === 'function') return ctx.loadLogs();
    const { LogService } = await import('../services/log-service.js');
    return LogService.getLogs(ctx.env);
}

export async function logsResult(ctx, page = 1, keyword = '') {
    const logs = await loadOpsLogs(ctx);
    const word = String(keyword || '').trim().toLowerCase();
    const filtered = word
        ? logs.filter((log) =>
              JSON.stringify([log.summary, log.status, log.details?.action, log.format, log.domain])
                  .toLowerCase()
                  .includes(word)
          )
        : logs;
    if (!filtered.length) {
        return {
            kind: 'card',
            text: card('🧾 <b>日志</b>', word ? `未找到包含「${esc(word)}」的日志。` : '暂无日志。'),
            reply_markup: keyboard([[btn('🏠 菜单', 'opn:menu')]]),
        };
    }
    const { slice, page: current, totalPages, offset } = paginateList(filtered, page);
    const blocks = slice.map((log, i) => {
        const time = log.timestamp ? new Date(log.timestamp).toISOString().slice(0, 16).replace('T', ' ') : '';
        const title = log.details?.action || log.summary || log.format || '日志';
        const detail = [log.status, log.domain, log.details?.count !== undefined ? `数量 ${log.details.count}` : '']
            .filter(Boolean)
            .join(' · ');
        return listBlock(`<b>${offset + i + 1}. ${esc(String(title).slice(0, 80))}</b>`, [
            `🕒 ${esc(time)}${detail ? ` · ${esc(detail)}` : ''}`,
        ]);
    });
    const rows = [];
    const nav = paginationRow(current, totalPages, (p) => `opn:logs:${p}`);
    if (nav) rows.push(nav);
    rows.push([btn('🔄 刷新历史', 'opn:history:1'), btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`🧾 <b>日志</b> · 共 ${filtered.length} 条`, joinBlocks(blocks), `第 ${current}/${totalPages} 页`)
        ),
        reply_markup: keyboard(rows),
    };
}

export async function historyResult(ctx, page = 1) {
    let entries = [];
    if (typeof ctx.loadRefreshHistory === 'function') {
        entries = await ctx.loadRefreshHistory();
    } else if (ctx.adapter?.get) {
        const { loadRefreshHistoryState } = await import('./inspection/inspection-store.js');
        const state = await loadRefreshHistoryState(ctx.adapter);
        entries = [...(state.entries || [])].reverse();
    }
    if (!entries.length) {
        return {
            kind: 'card',
            text: card('🔄 <b>刷新历史</b>', '暂无刷新历史。刷新订阅后会在这里记录节点增减。'),
            reply_markup: keyboard([[btn('🔄 刷新全部', 'opn:refresh-all'), btn('🏠 菜单', 'opn:menu')]]),
        };
    }
    const byId = new Map(ctx.subscriptions.map((item) => [String(item.id), item.name]));
    const { slice, page: current, totalPages, offset } = paginateList(entries, page);
    const blocks = slice.map((entry, i) =>
        listBlock(
            `<b>${offset + i + 1}. ${entry.fetchOk === false ? '❌' : '✅'} ${esc(byId.get(String(entry.sourceId)) || entry.sourceId || '订阅源')}</b>`,
            [
                `🕒 ${esc(String(entry.at || '').slice(0, 16).replace('T', ' '))}`,
                entry.fetchOk === false
                    ? `⚠️ 刷新失败/空内容（${esc(entry.guard || 'guard')}），未动黑名单`
                    : `🧩 共 ${entry.total ?? 0} · ➕${entry.added ?? 0} ➖${entry.removed ?? 0} ✏️${entry.updated ?? 0} · 🚫过滤 ${entry.blacklistFiltered ?? 0}`,
            ]
        )
    );
    const rows = [];
    const nav = paginationRow(current, totalPages, (p) => `opn:history:${p}`);
    if (nav) rows.push(nav);
    rows.push([btn('🧾 日志', 'opn:logs:1'), btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`🔄 <b>刷新历史</b> · 共 ${entries.length} 条`, joinBlocks(blocks), `第 ${current}/${totalPages} 页`)
        ),
        reply_markup: keyboard(rows),
    };
}

// ==================== 扩展运维：黑名单 / 检测 ====================

async function loadBlacklist(ctx) {
    if (typeof ctx.loadBlacklist === 'function') return ctx.loadBlacklist();
    const { loadBlacklistState } = await import('./inspection/inspection-store.js');
    const { listBlacklistRecords } = await import('./inspection/blacklist.js');
    const state = await loadBlacklistState(ctx.adapter);
    return { state, records: listBlacklistRecords(state) };
}

export async function blacklistResult(ctx, page = 1) {
    const { records } = await loadBlacklist(ctx);
    if (!records.length) {
        return {
            kind: 'card',
            text: card('🚫 <b>黑名单</b>', '✅ 黑名单为空。节点详情里可加入黑名单，输出时自动过滤。'),
            reply_markup: keyboard([[btn('🚀 手动节点', 'opn:nodes:1'), btn('🏠 菜单', 'opn:menu')]]),
        };
    }
    const { slice, page: current, totalPages, offset } = paginateList(records, page);
    const blocks = slice.map((record, i) =>
        listBlock(`<b>${offset + i + 1}. 🚫 ${esc(record.name || '未命名')}</b>`, [
            `🔌 ${esc(record.protocol || '未知')} · ${record.origin === 'manual' ? '手动节点' : record.origin === 'subscription' ? `订阅 ${esc(record.sourceName || '')}` : '未知来源'}${record.status === 'candidate' ? ' · ♻️ 恢复候选' : ''}`,
            record.server ? `🖥️ ${sensitive(ctx, record.port ? `${record.server}:${record.port}` : record.server)}` : '',
            record.reason ? `📝 ${esc(record.reason)}` : '',
        ])
    );
    const rows = slice.map((record, i) => [
        btn(`♻️ 恢复 ${offset + i + 1}`, `opn:blacklist-restore:${offset + i + 1}`),
    ]);
    const nav = paginationRow(current, totalPages, (p) => `opn:blacklist:${p}`);
    if (nav) rows.push(nav);
    rows.push([btn('♻️ 恢复全部', 'opn:blacklist-restore:all'), btn('🏠 菜单', 'opn:menu')]);
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(`🚫 <b>黑名单</b> · 共 ${records.length} 个`, joinBlocks(blocks), `第 ${current}/${totalPages} 页 · 恢复后节点重新输出`)
        ),
        reply_markup: keyboard(rows),
    };
}

async function describeBlacklistRestore(ctx, args) {
    const { records } = await loadBlacklist(ctx);
    if (!records.length) return { empty: '✅ 黑名单为空，无需恢复。' };
    if (String(args.target).toLowerCase() === 'all' || args.target === '全部') {
        return {
            summary: `恢复全部 ${records.length} 个黑名单节点（重新输出）`,
            args: { fingerprints: records.map((r) => r.fingerprint) },
        };
    }
    const index = Number(args.target) - 1;
    const record = records[index];
    if (!record) return { empty: `❌ 序号超出范围（共 ${records.length} 个）。发送 /blacklist 查看。` };
    return {
        summary: `恢复黑名单节点「${record.name || '未命名'}」`,
        args: { fingerprints: [record.fingerprint] },
    };
}

async function executeBlacklistRestore(ctx, args) {
    const { loadBlacklistState, saveBlacklistState } = await import('./inspection/inspection-store.js');
    const { restoreExclusions } = await import('./inspection/blacklist.js');
    const state = await loadBlacklistState(ctx.adapter);
    const { state: next, restored } = restoreExclusions(state, args.fingerprints || []);
    await saveBlacklistState(ctx.adapter, next);
    await recordOpsAudit(ctx, 'blacklist:restore', 'ok', { count: restored.length });
    if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
    return { text: `♻️ 已恢复 ${restored.length} 个黑名单节点，重新输出。` };
}

async function fingerprintManualNode(ctx, item) {
    const [{ fingerprintNodes }, { resolveIdentitySecret }] = await Promise.all([
        import('./inspection/node-identity.js'),
        import('./inspection/inspection-store.js'),
    ]);
    const secret = typeof ctx.identitySecret === 'string' ? ctx.identitySecret : await resolveIdentitySecret(ctx.env);
    const [identity] = await fingerprintNodes([item.url], secret);
    return identity;
}

async function describeBlacklistAdd(ctx, args) {
    const pool = itemsOfKind(ctx, 'node');
    const resolved = resolveSingle(pool, args.target);
    if (!resolved.item) {
        return {
            empty: resolved.ambiguous
                ? ambiguousText(pool, resolved, '节点')
                : `❌ ${resolved.reason}。发送 /nodes 查看列表。`,
        };
    }
    return {
        summary: `把手动节点「${resolved.item.name || '未命名'}」加入黑名单（输出过滤，可恢复）`,
        args: { id: String(resolved.item.id) },
    };
}

async function executeBlacklistAdd(ctx, args) {
    const item = ctx.subscriptions.find((entry) => String(entry.id) === String(args.id));
    if (!item) throw new Error('节点不存在（可能已被删除）');
    const identity = await fingerprintManualNode(ctx, item);
    const { loadBlacklistState, saveBlacklistState } = await import('./inspection/inspection-store.js');
    const { applyExclusions } = await import('./inspection/blacklist.js');
    const state = await loadBlacklistState(ctx.adapter);
    const { state: next, excluded } = applyExclusions(
        state,
        [
            {
                fingerprint: identity.fingerprint,
                name: item.name,
                protocol: identity.protocol,
                server: identity.server,
                port: identity.port,
                confidence: identity.confidence,
                origin: 'manual',
                sourceId: item.id,
                sourceName: item.name,
            },
        ],
        { actor: 'user', reason: 'Telegram 机器人手动加入' }
    );
    await saveBlacklistState(ctx.adapter, next);
    await recordOpsAudit(ctx, 'blacklist:add', 'ok', { name: item.name });
    if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
    return { text: excluded.length ? `🚫 已把「${esc(item.name)}」加入黑名单。` : `⚠️ 「${esc(item.name)}」已在黑名单中。` };
}

/**
 * 节点检测：延迟（轻量 TCP）+ 入口 IP 质量。
 * target 为空时检测手动节点（上限 12 个）；指定订阅源时检测其缓存节点。
 */
export async function inspectResult(ctx, target = '', mode = 'all') {
    if (typeof ctx.inspectNodes === 'function') return ctx.inspectNodes(target, mode);
    const { loadInspectionContext, collectNodeInventory, checkLightweight, checkEntryIp } =
        await import('./inspection/inspection-service.js');
    const ictx = await loadInspectionContext(ctx.env, ctx.adapter);
    if (ictx.nodeInspection.enabled === false && mode !== 'summary') {
        return { text: '⛔ 节点检测已在设置中关闭。发送 /settings inspect 查看，或 /settings toggle nodeInspection.enabled 开启。' };
    }
    let inventory = await collectNodeInventory(ctx.env, ictx);
    // collectNodeInventory 读存储里的订阅；ctx 里更新的数据优先合并手动节点
    if (!inventory.length && ctx.subscriptions?.length) {
        const { fingerprintNodes } = await import('./inspection/node-identity.js');
        const manual = itemsOfKind(ctx, 'node');
        const identities = await fingerprintNodes(manual.map((item) => item.url), ictx.secret);
        inventory = manual.map((item, i) => ({
            fingerprint: identities[i].fingerprint,
            confidence: identities[i].confidence,
            protocol: identities[i].protocol,
            server: identities[i].server,
            port: identities[i].port,
            name: item.name,
            origin: 'manual',
            sourceId: item.id,
            sourceName: item.name,
            enabled: item.enabled !== false,
            url: item.url,
        }));
    }
    let targets = inventory;
    if (target) {
        const lower = String(target).toLowerCase();
        const byIndex = /^\d+$/.test(String(target).trim())
            ? itemsOfKind(ctx, 'node')[Number(target) - 1]
            : null;
        targets = inventory.filter(
            (node) =>
                (byIndex && String(node.sourceId) === String(byIndex.id)) ||
                String(node.name || '').toLowerCase().includes(lower) ||
                String(node.sourceName || '').toLowerCase().includes(lower)
        );
        if (!targets.length) {
            return { text: `🔍 未找到可检测节点「${esc(target)}」。订阅源节点需先刷新/预览留下缓存；手动节点发送 /nodes 查看。` };
        }
    }
    const limited = targets.slice(0, target ? 12 : 12);
    const results = [];
    const queue = [...limited];
    async function worker() {
        while (queue.length) {
            const node = queue.shift();
            const entry = { node };
            try {
                if (mode !== 'ip') {
                    const checked = await checkLightweight(ictx, node, {
                        fetchImpl: ctx.fetchImpl,
                        connectImpl: ctx.connectImpl,
                        persist: false,
                    });
                    entry.latency = checked;
                }
                if (mode !== 'latency') {
                    entry.ip = await checkEntryIp(ictx, node, {
                        fetchImpl: ctx.fetchImpl,
                        persist: false,
                    });
                }
            } catch (error) {
                entry.error = redactLogText(error?.message || '检测失败').slice(0, 80);
            }
            results.push(entry);
        }
    }
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, queue.length)) }, worker));
    const { saveInspectionState } = await import('./inspection/inspection-store.js');
    await saveInspectionState(ictx.storage, ictx.inspection).catch(() => {});
    const blocks = results.map(({ node, latency, ip, error }, index) => {
        const lines = [];
        if (error) lines.push(`❌ ${esc(error)}`);
        if (latency) {
            const result = latency.result || {};
            lines.push(
                result.outcome === 'available' || result.latencyMs != null
                    ? `⏱️ 延迟 ${result.latencyMs ?? '未知'} ms · ${esc(latency.availability?.status || result.outcome || '')}`
                    : `⏱️ ${esc(result.failureType || result.outcome || '不可用')}`
            );
            if (latency.autoExcluded) lines.push('🚫 已自动加入黑名单');
        }
        if (ip) {
            const intel = ip.intel || {};
            const bits = [
                ip.publicIps?.length ? `IP ${ip.publicIps.slice(0, 2).join(', ')}` : `IP ${ip.status || '未知'}`,
                intel.countryCode ? `地区 ${intel.countryCode}` : '',
                ip.ipType?.label ? `类型 ${ip.ipType.label}` : '',
                ip.risk?.level ? `风险 ${ip.risk.level}${ip.risk.score !== undefined ? ` (${ip.risk.score})` : ''}` : '',
            ].filter(Boolean);
            lines.push(`🌐 ${esc(bits.join(' · '))}`);
        }
        return listBlock(
            `<b>${index + 1}. ${esc(node.name || '未命名')}</b>`,
            lines.length ? lines : ['无结果']
        );
    });
    await recordOpsAudit(ctx, 'inspect', 'ok', { count: results.length, mode });
    return {
        kind: 'card',
        text: truncateTelegramText(
            card(
                `🔍 <b>节点检测</b> · ${results.length} 个${targets.length > limited.length ? `（共 ${targets.length}，只测前 ${limited.length}）` : ''}`,
                joinBlocks(blocks),
                '延迟为轻量 TCP 探测；IP 质量来自入口 IP 情报'
            )
        ),
        reply_markup: keyboard([
            [btn('🚫 黑名单', 'opn:blacklist:1'), btn('🚀 手动节点', 'opn:nodes:1')],
            [btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

export async function inspectSummaryResult(ctx) {
    let inspection = { nodes: {}, history: [] };
    let blacklistCount = 0;
    if (ctx.adapter?.get) {
        const { loadInspectionState, loadBlacklistState } = await import('./inspection/inspection-store.js');
        inspection = await loadInspectionState(ctx.adapter);
        const blacklist = await loadBlacklistState(ctx.adapter);
        blacklistCount = Object.keys(blacklist.records || {}).length;
    }
    const nodes = Object.values(inspection.nodes || {});
    const byStatus = {};
    let latencySum = 0;
    let latencyCount = 0;
    for (const node of nodes) {
        const status = node.availability?.status || 'not-checked';
        byStatus[status] = (byStatus[status] || 0) + 1;
        if (typeof node.latencyMs === 'number') {
            latencySum += node.latencyMs;
            latencyCount++;
        }
    }
    const lines = [
        kv('已检测节点', nodes.length),
        kv('可用', byStatus.available || 0),
        kv('不可用', byStatus.unavailable || 0),
        kv('未知/未判定', (byStatus.unknown || 0) + (byStatus['not-checked'] || 0)),
        kv('平均延迟', latencyCount ? `${Math.round(latencySum / latencyCount)} ms` : '暂无'),
        kv('黑名单', `${blacklistCount} 个`),
        kv('检测历史', `${(inspection.history || []).length} 条`),
    ].join('\n');
    return {
        kind: 'card',
        text: card('🔍 <b>检测摘要</b>', lines),
        reply_markup: keyboard([
            [btn('▶️ 开始检测', 'opn:inspect-run'), btn('🚫 黑名单', 'opn:blacklist:1')],
            [btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

// ==================== 扩展运维：备份 / Webhook / 指令菜单 ====================

export async function backupStatusResult(ctx) {
    const config = ctx.settings?.webdavBackup || {};
    const lines = [
        kv('WebDAV 备份', config.enabled ? '✅ 开' : '⛔ 关'),
        kv('自动备份', config.autoBackup ? `✅ ${config.interval || 'daily'}` : '⛔ 关'),
        kv('备份范围', config.backupScope || 'dataOnly'),
        kv('上次备份', config.lastBackupAt ? String(config.lastBackupAt).slice(0, 19).replace('T', ' ') : '暂无'),
        kv('上次状态', config.lastBackupStatus || '暂无'),
    ];
    if (config.lastBackupMessage) lines.push(kv('上次信息', config.lastBackupMessage));
    if (config.lastBackupFile) lines.push(kv('上次文件', config.lastBackupFile));
    return {
        kind: 'card',
        text: card(
            '💾 <b>备份状态</b>',
            joinBlocks([lines.join('\n'), '导出文件：/backup（仅数据）或 /backup full（含脱敏设置），需确认。'])
        ),
        reply_markup: keyboard([
            [btn('📤 导出备份', 'opn:backup-export'), btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

async function executeBackupExport(ctx, args) {
    const scope = args.scope === 'full' ? 'dataAndSettings' : 'dataOnly';
    let payload;
    if (typeof ctx.backupBuilder === 'function') {
        payload = await ctx.backupBuilder(scope);
    } else {
        const { sanitizeSettingsForBackup, formatBackupFilename } =
            await import('./webdav-backup-handler.js');
        let ruleTemplates = [];
        try {
            const { listRuleTemplates } = await import('./rule-template-handler.js');
            ruleTemplates = await listRuleTemplates(ctx.adapter);
        } catch {
            ruleTemplates = [];
        }
        payload = {
            version: 1,
            app: 'MiSub',
            type: 'misub-backup',
            scope,
            exportedAt: new Date().toISOString(),
            source: { storageType: ctx.settings?.storageType || 'kv', trigger: 'telegram' },
            data: {
                subscriptions: JSON.parse(JSON.stringify(ctx.subscriptions || [])),
                profiles: JSON.parse(JSON.stringify(ctx.profiles || [])),
                ruleTemplates,
                settings: scope === 'dataAndSettings' ? sanitizeSettingsForBackup(ctx.settings || {}) : null,
            },
        };
        payload._filename = formatBackupFilename(
            ctx.settings?.webdavBackup?.filenameTemplate || 'misub-backup-{datetime}.json'
        );
    }
    const filename = payload._filename || `misub-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    delete payload._filename;
    const content = JSON.stringify(payload, null, 2);
    await recordOpsAudit(ctx, 'backup:export', 'ok', {
        scope,
        subscriptions: payload.data?.subscriptions?.length || 0,
        profiles: payload.data?.profiles?.length || 0,
    });
    return {
        text: `💾 备份已生成（${scope === 'dataAndSettings' ? '数据+脱敏设置' : '仅数据'}，${(content.length / 1024).toFixed(1)} KB），文件在下方。\n⚠️ 文件含订阅/节点链接，请妥善保管，不要转发。`,
        document: {
            filename,
            content,
            caption: `MiSub 备份 · ${payload.data?.subscriptions?.length || 0} 项资源 · ${payload.data?.profiles?.length || 0} 个订阅组`,
        },
    };
}

export async function webhookStatusResult(ctx) {
    const config = resolveTelegramOpsConfig(ctx.settings, ctx.env);
    const lines = [
        kv('Bot 配置', config.botConfigured ? '✅ 已配置' : '❌ 未配置'),
        kv('Webhook Secret', config.webhookSecretConfigured ? '✅ 已配置' : '❌ 未配置（回调会被拒）'),
        kv('管理员白名单', `${config.adminChatIds.length} 个`),
        kv('运维开关', config.ops.enabled ? '✅ 开' : '⛔ 关'),
    ];
    if (config.botToken) {
        try {
            const fetchImpl = ctx.fetchImpl || fetch;
            const response = await fetchImpl(`https://api.telegram.org/bot${config.botToken}/getWebhookInfo`);
            const data = await response.json().catch(() => null);
            if (data?.ok) {
                const info = data.result || {};
                lines.push(kv('Webhook URL', info.url || '未设置'));
                lines.push(kv('待处理更新', info.pending_update_count ?? 0));
                if (info.last_error_message)
                    lines.push(kv('最近错误', `${info.last_error_message}${info.last_error_date ? `（${new Date(info.last_error_date * 1000).toISOString().slice(0, 16).replace('T', ' ')}）` : ''}`));
            } else {
                lines.push(kv('Webhook 查询', '❌ 失败，请检查 Bot Token'));
            }
        } catch (error) {
            lines.push(kv('Webhook 查询', `❌ ${redactLogText(error?.message || '请求失败').slice(0, 60)}`));
        }
    }
    return {
        kind: 'card',
        text: card('🌐 <b>Webhook 状态</b>', lines.join('\n')),
        reply_markup: keyboard([
            [btn('🔧 重新设置 Webhook', 'opn:webhook-set'), btn('🏠 菜单', 'opn:menu')],
        ]),
    };
}

export const BOT_COMMANDS = [
    ['menu', '主菜单'],
    ['status', '状态概览'],
    ['subs', '订阅源列表'],
    ['nodes', '手动节点列表'],
    ['profiles', '订阅组列表'],
    ['sub', '复制订阅链接'],
    ['search', '搜索'],
    ['refresh', '刷新订阅'],
    ['check', '订阅测活'],
    ['inspect', '节点检测'],
    ['rules', '规则管理'],
    ['settings', '设置'],
    ['blacklist', '黑名单'],
    ['alerts', '流量到期预警'],
    ['backup', '导出备份'],
    ['guestbook', '留言板'],
    ['logs', '日志'],
    ['ai', 'AI 配置'],
    ['help', '帮助'],
];

// ==================== 扩展工具分发（指令 / 按钮 / AI 共用） ====================

async function executeExtendedReadTool(ctx, tool, args = {}) {
    switch (tool) {
        case 'get_menu':
            return buildMenuResult(ctx);
        case 'get_help':
            return {
                kind: 'card',
                text: buildOpsHelpText(
                    resolveTelegramOpsConfig(ctx.settings, ctx.env).ai.configured,
                    args.category || ''
                ),
                reply_markup: buildHelpKeyboard(),
            };
        case 'get_detail':
            await recordOpsAudit(ctx, `detail:${args.kind}`, 'ok', {});
            return detailResult(ctx, args.kind, args.target);
        case 'search_items':
            await recordOpsAudit(ctx, 'search', 'ok', {});
            return searchResult(ctx, args.keyword);
        case 'get_profile_link':
            await recordOpsAudit(ctx, 'profile:link', 'ok', {});
            return profileLinkResult(ctx, args.target, args.format);
        case 'get_profile_qr':
            await recordOpsAudit(ctx, 'profile:qr', 'ok', {});
            return profileQrResult(ctx, args.target);
        case 'get_alerts':
            await recordOpsAudit(ctx, 'alerts', 'ok', {});
            return alertsResult(ctx);
        case 'get_version':
            return versionResult(ctx);
        case 'get_rules':
            await recordOpsAudit(ctx, 'rules:view', 'ok', {});
            return rulesResult(ctx, args.scope || '');
        case 'get_clash_groups':
            return clashGroupsResult(ctx);
        case 'get_custom_rules':
            return customRulesResult(ctx, args.position || '');
        case 'get_settings':
            await recordOpsAudit(ctx, 'settings:view', 'ok', { section: args.section || '' });
            return settingsResult(ctx, args.section || '');
        case 'list_guestbook':
            await recordOpsAudit(ctx, 'guestbook:list', 'ok', {});
            return guestbookResult(ctx, args.page || 1, args.filter || '');
        case 'list_logs':
            return logsResult(ctx, args.page || 1, args.keyword || '');
        case 'list_history':
            return historyResult(ctx, args.page || 1);
        case 'list_blacklist':
            await recordOpsAudit(ctx, 'blacklist:list', 'ok', {});
            return blacklistResult(ctx, args.page || 1);
        case 'inspect_nodes':
            return inspectResult(ctx, args.target || '', args.mode || 'all');
        case 'inspect_summary':
            return inspectSummaryResult(ctx);
        case 'backup_status':
            return backupStatusResult(ctx);
        case 'webhook_status':
            return webhookStatusResult(ctx);
        case 'get_ai_config':
            return { kind: 'card', text: buildAiConfigText(ctx.settings, ctx.env) };
        default:
            throw new Error(`未知只读工具：${tool}`);
    }
}

function describeExtendedWriteTool(ctx, tool, args = {}) {
    switch (tool) {
        case 'rename_item': {
            const pool = args.kind === 'profile' ? profilesOf(ctx) : itemsOfKind(ctx, args.kind || 'node');
            const resolved = resolveSingle(pool, args.target);
            if (!resolved.item) {
                return {
                    empty: resolved.ambiguous
                        ? ambiguousText(pool, resolved, '项目')
                        : `❌ ${resolved.reason}`,
                };
            }
            const name = String(args.name || '').trim();
            if (!name) return { empty: '❌ 新名称不能为空。' };
            if (name.length > 80) return { empty: '❌ 名称过长（上限 80 字符）。' };
            return {
                summary: `重命名「${resolved.item.name || '未命名'}」为「${name}」`,
                args: { kind: args.kind || 'node', id: String(resolved.item.id), name },
            };
        }
        case 'profile_create': {
            const name = String(args.name || '').trim();
            if (!name) return { empty: '用法：/profiles create <名称>' };
            if (profilesOf(ctx).some((p) => String(p.name).toLowerCase() === name.toLowerCase()))
                return { empty: `⚠️ 已有同名订阅组「${name}」。` };
            return { summary: `新建订阅组「${name}」`, args: { name } };
        }
        case 'profile_update': {
            const profiles = profilesOf(ctx);
            const resolved = resolveSingle(profiles, args.target);
            if (!resolved.item) {
                return {
                    empty: resolved.ambiguous
                        ? ambiguousText(profiles, resolved, '订阅组')
                        : `❌ ${resolved.reason}。发送 /profiles 查看列表。`,
                };
            }
            const patch = {};
            if (args.enabled !== undefined) patch.enabled = args.enabled === true;
            if (args.isPublic !== undefined) patch.isPublic = args.isPublic === true;
            if (!Object.keys(patch).length) return { empty: '❌ 没有要修改的字段。' };
            const label = [
                patch.enabled !== undefined ? (patch.enabled ? '启用' : '停用') : '',
                patch.isPublic !== undefined ? (patch.isPublic ? '设为公开' : '设为私有') : '',
            ]
                .filter(Boolean)
                .join('并');
            return {
                summary: `${label}订阅组「${resolved.item.name || '未命名'}」`,
                args: { id: String(resolved.item.id), patch },
            };
        }
        case 'profile_delete': {
            const profiles = profilesOf(ctx);
            const resolved = resolveSingle(profiles, args.target);
            if (!resolved.item) {
                return {
                    empty: resolved.ambiguous
                        ? ambiguousText(profiles, resolved, '订阅组')
                        : `❌ ${resolved.reason}。发送 /profiles 查看列表。`,
                };
            }
            return {
                summary: `删除订阅组「${resolved.item.name || '未命名'}」（不删订阅源/节点本身）`,
                args: { id: String(resolved.item.id) },
            };
        }
        case 'rules_update':
            return describeRulesUpdate(ctx, args);
        case 'settings_set':
            return describeSettingsSet(ctx, args);
        case 'guestbook_action':
            // 需要异步读留言，describe 阶段先占位，requestWriteToolAsync 处理
            return { summary: '留言操作', args, asyncDescribe: 'guestbook' };
        case 'blacklist_restore':
            return { summary: '恢复黑名单', args, asyncDescribe: 'blacklist-restore' };
        case 'blacklist_add':
            return describeBlacklistAdd(ctx, args);
        case 'backup_export':
            return {
                summary: `导出备份文件（${args.scope === 'full' ? '数据+脱敏设置' : '仅数据'}，含订阅/节点链接）`,
                args: { scope: args.scope === 'full' ? 'full' : 'data' },
            };
        case 'logs_clear':
            return { summary: '清空全部系统/审计日志', args: {} };
        case 'webhook_set':
            return {
                summary: `重新设置 Webhook 到 ${ctx.origin ? `${ctx.origin}/api/telegram/webhook` : '当前域名 /api/telegram/webhook'}`,
                args: {},
            };
        case 'botcommands_sync':
            return { summary: '同步机器人指令菜单（setMyCommands）', args: {} };
        default:
            return { empty: `❌ 未知写操作：${tool}` };
    }
}

async function executeExtendedWriteTool(ctx, tool, args = {}) {
    switch (tool) {
        case 'rename_item': {
            const pool = args.kind === 'profile' ? profilesOf(ctx) : ctx.subscriptions;
            const item = pool.find((entry) => String(entry.id) === String(args.id));
            if (!item) throw new Error('目标不存在（可能已被删除）');
            const oldName = item.name;
            item.name = args.name;
            if (args.kind === 'profile') {
                if (typeof ctx.persistProfiles === 'function') await ctx.persistProfiles();
            } else {
                await persistAll(ctx);
            }
            await recordOpsAudit(ctx, 'rename', 'ok', { kind: args.kind });
            return { text: `✅ 已重命名：${esc(oldName || '未命名')} -> ${esc(args.name)}` };
        }
        case 'profile_create': {
            const profile = {
                id: generateItemId(),
                name: args.name,
                customId: '',
                subscriptions: [],
                manualNodes: [],
                enabled: true,
                isPublic: false,
                operators: [],
                created_at: new Date().toISOString(),
            };
            ctx.profiles = [...profilesOf(ctx), profile];
            if (typeof ctx.persistProfiles === 'function') await ctx.persistProfiles();
            await recordOpsAudit(ctx, 'profile:create', 'ok', { name: args.name });
            return detailResult(ctx, 'profile', String(profilesOf(ctx).length));
        }
        case 'profile_update': {
            const profile = profilesOf(ctx).find((entry) => String(entry.id) === String(args.id));
            if (!profile) throw new Error('订阅组不存在（可能已被删除）');
            Object.assign(profile, args.patch);
            if (typeof ctx.persistProfiles === 'function') await ctx.persistProfiles();
            await recordOpsAudit(ctx, 'profile:update', 'ok', { fields: Object.keys(args.patch || {}) });
            if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
            const index = profilesOf(ctx).indexOf(profile);
            return itemDetailResult(ctx, 'profile', profile, index);
        }
        case 'profile_delete': {
            const before = profilesOf(ctx).length;
            ctx.profiles = profilesOf(ctx).filter((entry) => String(entry.id) !== String(args.id));
            if (typeof ctx.persistProfiles === 'function') await ctx.persistProfiles();
            await recordOpsAudit(ctx, 'profile:delete', 'ok', {});
            if (typeof ctx.clearCaches === 'function') await ctx.clearCaches().catch(() => {});
            return { text: `🗑️ 已删除订阅组（剩 ${before - 1} 个）。` };
        }
        case 'rules_update':
            return executeRulesUpdate(ctx, args);
        case 'settings_set':
            return executeSettingsSet(ctx, args);
        case 'guestbook_action':
            return executeGuestbookAction(ctx, args);
        case 'blacklist_restore':
            return executeBlacklistRestore(ctx, args);
        case 'blacklist_add':
            return executeBlacklistAdd(ctx, args);
        case 'backup_export':
            return executeBackupExport(ctx, args);
        case 'logs_clear': {
            const { LogService } = await import('../services/log-service.js');
            const ok = await LogService.clearLogs(ctx.env);
            await recordOpsAudit(ctx, 'logs:clear', ok ? 'ok' : 'error', {});
            return { text: ok ? '🧹 日志已清空。' : '❌ 清空日志失败，请在网页端操作。' };
        }
        case 'webhook_set': {
            const result = await setTelegramWebhook(ctx);
            await recordOpsAudit(ctx, 'webhook:set', result.ok ? 'ok' : 'error', {});
            return { text: result.text };
        }
        case 'botcommands_sync': {
            const config = resolveTelegramOpsConfig(ctx.settings, ctx.env);
            if (!config.botToken) throw new Error('未配置 Bot Token');
            const fetchImpl = ctx.fetchImpl || fetch;
            const response = await fetchImpl(`https://api.telegram.org/bot${config.botToken}/setMyCommands`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    commands: BOT_COMMANDS.map(([command, description]) => ({ command, description })),
                }),
            });
            const data = await response.json().catch(() => null);
            if (!data?.ok) throw new Error(`同步指令菜单失败（HTTP ${response.status}）`);
            await recordOpsAudit(ctx, 'botcommands:sync', 'ok', { count: BOT_COMMANDS.length });
            return { text: `✅ 已同步 ${BOT_COMMANDS.length} 条指令到机器人菜单。` };
        }
        default:
            throw new Error(`未知写工具：${tool}`);
    }
}

/** 设置 webhook：secret 未配置时自动生成并保存，修「没配 secret 机器人全哑」死结。 */
export async function setTelegramWebhook(ctx, urlOverride = '') {
    const config = resolveTelegramOpsConfig(ctx.settings, ctx.env);
    if (!config.botToken) return { ok: false, text: '❌ 未配置 Bot Token，请先在设置页填写。' };
    let secret = config.webhookSecret;
    let generated = false;
    if (!secret) {
        secret = randomToken() + randomToken();
        ctx.settings = JSON.parse(JSON.stringify(ctx.settings || {}));
        ctx.settings.telegram_push_config = {
            ...(ctx.settings.telegram_push_config || {}),
            webhook_secret: secret,
        };
        await persistSettings(ctx);
        generated = true;
    }
    const origin = String(ctx.origin || '').replace(/\/+$/, '');
    const webhookUrl = urlOverride || (origin ? `${origin}/api/telegram/webhook` : '');
    if (!webhookUrl) return { ok: false, text: '❌ 无法确定站点域名，请在设置页一键设置 Webhook。' };
    const fetchImpl = ctx.fetchImpl || fetch;
    const response = await fetchImpl(`https://api.telegram.org/bot${config.botToken}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            url: webhookUrl,
            secret_token: secret,
            allowed_updates: ['message', 'callback_query'],
        }),
    });
    const data = await response.json().catch(() => null);
    if (!data?.ok) {
        return {
            ok: false,
            text: `❌ 设置 Webhook 失败（HTTP ${response.status}${data?.description ? `：${esc(String(data.description).slice(0, 100))}` : ''}），请检查 Bot Token 与域名。`,
        };
    }
    return {
        ok: true,
        webhookUrl,
        generatedSecret: generated,
        text: `✅ Webhook 已设置：${esc(webhookUrl)}${generated ? '\n（已自动生成并保存 Webhook Secret）' : ''}`,
    };
}

// ==================== 扩展指令分发 ====================

function splitScopeArg(rest) {
    // 支持：global | profile:1 | sub:机场A | profile 1 | sub 机场A（后者只吃一个词作目标）
    const text = String(rest || '').trim();
    if (!text) return { scope: 'global', rest: '' };
    const colon = text.match(/^(global|profile|sub)[:：](\S+)\s*(.*)$/i);
    if (colon) {
        return {
            scope: colon[1].toLowerCase() === 'global' ? 'global' : `${colon[1].toLowerCase()}:${colon[2]}`,
            rest: colon[3].trim(),
        };
    }
    const spaced = text.match(/^(profile|sub|订阅组|订阅源)\s+(\S+)\s*(.*)$/i);
    if (spaced) {
        const kind = /profile|订阅组/i.test(spaced[1]) ? 'profile' : 'sub';
        return { scope: `${kind}:${spaced[2]}`, rest: spaced[3].trim() };
    }
    if (/^global\b/i.test(text)) return { scope: 'global', rest: text.replace(/^global\s*/i, '') };
    return { scope: 'global', rest: text };
}

async function handleListSubcommand(ctx, kind, argText) {
    const text = String(argText || '').trim();
    const label = kind === 'sub' ? 'subs' : kind === 'node' ? 'nodes' : 'profiles';
    if (!text) return executeReadTool(ctx, kind === 'sub' ? 'list_subscriptions' : kind === 'node' ? 'list_nodes' : 'list_profiles', { page: 1 });
    const [head, ...tail] = text.split(/\s+/);
    const sub = head.toLowerCase();
    const rest = tail.join(' ').trim();
    if (/^\d+$/.test(text) && kind !== 'profile' && tail.length === 0) {
        // /subs 2 既可能是翻页也可能是详情：有第 2 页时翻页，否则详情
        const pool = itemsOfKind(ctx, kind);
        const page = Number(text);
        if (pool.length > CARD_PAGE_SIZE && page <= Math.ceil(pool.length / CARD_PAGE_SIZE) && page > 1) {
            return buildListResult(ctx, kind, page);
        }
        if (page === 1) return buildListResult(ctx, kind, 1);
        return detailResult(ctx, kind, text);
    }
    if (sub === 'page' || sub === '页') return buildListResult(ctx, kind, Number(rest) || 1);
    if (sub === 'group' || sub === '分组') {
        if (!rest) return { text: `用法：/${label} group <分组名>（未分组写 none）` };
        return buildListResult(ctx, kind, 1, rest === 'none' ? '__none__' : rest);
    }
    if (sub === 'search' || sub === '搜索') return searchResult(ctx, rest);
    if (sub === 'add' || sub === '添加') {
        if (ctx.allowImport === false) return { text: '⛔ 已在设置中禁用通过机器人导入订阅或节点。' };
        const classified = classifyAddInput(rest);
        if (!classified.items.length) return { text: `❌ 未识别到链接。用法：/${label} add <链接>` };
        return requestWriteTool(ctx, 'add_items', { items: classified.items });
    }
    if (kind === 'profile') {
        if (sub === 'create' || sub === 'new' || sub === '新建') return requestWriteTool(ctx, 'profile_create', { name: rest });
        if (sub === 'qr' || sub === '二维码') return profileQrResult(ctx, rest);
        if (sub === 'link' || sub === '链接') {
            const parts = rest.split(/\s+/).filter(Boolean);
            const format = ['clash', 'singbox', 'surge', 'loon', 'quanx', 'egern', 'base64', 'v2ray', 'shadowrocket'].includes((parts.at(-1) || '').toLowerCase())
                ? parts.pop()
                : '';
            return profileLinkResult(ctx, parts.join(' '), format);
        }
        if (['enable', 'disable', 'public', 'private'].includes(sub)) {
            const patch =
                sub === 'enable' ? { enabled: true } : sub === 'disable' ? { enabled: false } : sub === 'public' ? { isPublic: true } : { isPublic: false };
            return requestWriteTool(ctx, 'profile_update', { target: rest, ...patch });
        }
        if (sub === 'delete' || sub === 'del' || sub === '删除')
            return requestWriteTool(ctx, 'profile_delete', { target: rest });
        if (sub === 'rename' || sub === '重命名') {
            const parts = rest.split(/\s+/).filter(Boolean);
            if (parts.length < 2) return { text: '用法：/profiles rename <序号/名称> <新名称>' };
            return requestWriteTool(ctx, 'rename_item', {
                kind: 'profile',
                target: parts[0],
                name: parts.slice(1).join(' '),
            });
        }
        return detailResult(ctx, 'profile', text);
    }
    if (sub === 'refresh' || sub === '刷新') {
        if (kind !== 'sub') return { text: '手动节点无需刷新，检测用 /nodes check <序号/名称>。' };
        return requestWriteTool(ctx, 'refresh_subscriptions', { target: rest });
    }
    if (sub === 'check' || sub === '检测' || sub === '测活') {
        if (kind === 'sub') return executeReadTool(ctx, 'check_health', { target: rest });
        return inspectResult(ctx, rest, 'all');
    }
    if (['enable', 'disable', 'on', 'off'].includes(sub)) {
        return requestWriteTool(ctx, 'set_item_enabled', {
            kind,
            target: rest,
            enabled: sub === 'enable' || sub === 'on',
        });
    }
    if (sub === 'delete' || sub === 'del' || sub === 'rm' || sub === '删除') {
        return requestWriteTool(ctx, 'delete_item', { kind, target: rest });
    }
    if (sub === 'rename' || sub === '重命名') {
        const parts = rest.split(/\s+/).filter(Boolean);
        if (parts.length < 2) return { text: `用法：/${label} rename <序号/名称> <新名称>` };
        return requestWriteTool(ctx, 'rename_item', {
            kind,
            target: parts[0],
            name: parts.slice(1).join(' '),
        });
    }
    if (sub === 'detail' || sub === '详情') return detailResult(ctx, kind, rest);
    return detailResult(ctx, kind, text);
}

async function handleRulesCommand(ctx, argText) {
    const text = String(argText || '').trim();
    if (!text) return rulesResult(ctx, 'global');
    const [head, ...tail] = text.split(/\s+/);
    const sub = head.toLowerCase();
    const rest = tail.join(' ').trim();
    // 作用域前置写法：/rules profile:1 add-dedup 等价于 /rules add-dedup profile:1
    if (/^(global|profile:.+|sub:.+)$/i.test(head) && rest) {
        const actionHead = rest.split(/\s+/)[0].toLowerCase();
        if (['toggle', 'del', 'delete', 'move', 'add-filter', 'filter', 'add-rename', 'rename', 'add-sort', 'add-dedup'].includes(actionHead)) {
            const actionRest = rest.slice(rest.split(/\s+/)[0].length).trim();
            return handleRulesCommand(ctx, `${actionHead} ${head} ${actionRest}`.trim());
        }
    }
    if (sub === 'clash') {
        if (!rest) return clashGroupsResult(ctx);
        if (['on', 'off', '开', '关'].includes(rest.toLowerCase())) {
            return requestWriteTool(ctx, 'rules_update', {
                action: 'clash-toggle',
                enabled: ['on', '开'].includes(rest.toLowerCase()),
            });
        }
        return { text: '用法：/rules clash [on|off]' };
    }
    if (sub === 'group' || sub === '分流组') {
        const parts = rest.split(/\s+/).filter(Boolean);
        const state = (parts.at(-1) || '').toLowerCase();
        const name = parts.slice(0, -1).join(' ');
        const groupIndex = TOGGLEABLE_GROUPS.findIndex(
            (group) => group === name || group.replace(/^[^\u4e00-\u9fa5A-Za-z]+/, '') === name || group.includes(name)
        );
        if (groupIndex === -1 || !['enable', 'disable', 'default'].includes(state)) {
            return { text: `用法：/rules group <组名> enable|disable|default\n组名：${TOGGLEABLE_GROUPS.join('、')}` };
        }
        return requestWriteTool(ctx, 'rules_update', { action: 'group', groupIndex, state });
    }
    if (sub === 'custom' || sub === '自定义') {
        if (!rest) return customRulesResult(ctx);
        const [action, ...parts] = rest.split(/\s+/);
        if (action === 'prepend' || action === 'append') return customRulesResult(ctx, action);
        if (action === 'add') {
            const position = parts[0];
            const line = parts.slice(1).join(' ');
            if (!['prepend', 'append'].includes(position) || !line)
                return { text: '用法：/rules custom add prepend|append <规则行>' };
            return requestWriteTool(ctx, 'rules_update', { action: 'custom-add', position, line });
        }
        if (action === 'del' || action === 'delete') {
            const [position, index] = parts;
            if (!['prepend', 'append'].includes(position) || !index)
                return { text: '用法：/rules custom del prepend|append <序号>' };
            return requestWriteTool(ctx, 'rules_update', { action: 'custom-del', position, index });
        }
        return { text: '用法：/rules custom [prepend|append|add|del]' };
    }
    if (sub === 'level' || sub === '档位') {
        if (!rest) return { text: `当前全局规则档位：${ctx.settings?.ruleLevel || 'std'}。修改：/rules level none|base|std|full` };
        return requestWriteTool(ctx, 'rules_update', { action: 'level', level: rest.toLowerCase() });
    }
    if (['toggle', 'del', 'delete', 'move'].includes(sub)) {
        const { scope, rest: scopedRest } = splitScopeArg(rest);
        const parts = scopedRest.split(/\s+/).filter(Boolean);
        if (!parts[0]) return { text: `用法：/rules ${sub} [作用域] <序号>${sub === 'move' ? ' up|down' : ''}` };
        return requestWriteTool(ctx, 'rules_update', {
            action: sub === 'delete' ? 'del' : sub,
            scope,
            index: parts[0],
            direction: (parts[1] || 'up').toLowerCase(),
        });
    }
    if (sub === 'add-filter' || sub === 'filter') {
        const { scope, rest: scopedRest } = splitScopeArg(rest);
        const match = scopedRest.match(/^(include|exclude|保留|排除)\s+(.+)$/i);
        if (!match) return { text: '用法：/rules add-filter [作用域] include|exclude <正则>' };
        return requestWriteTool(ctx, 'rules_update', {
            action: 'add-filter',
            scope,
            mode: /include|保留/i.test(match[1]) ? 'include' : 'exclude',
            pattern: match[2].trim(),
        });
    }
    if (sub === 'add-rename' || sub === 'rename') {
        const { scope, rest: scopedRest } = splitScopeArg(rest);
        const parts = scopedRest.split(/\s*->\s*/);
        if (!parts[0]) return { text: '用法：/rules add-rename [作用域] <正则> -> <替换>' };
        return requestWriteTool(ctx, 'rules_update', {
            action: 'add-rename',
            scope,
            pattern: parts[0].trim(),
            replacement: (parts[1] ?? '').trim(),
        });
    }
    if (sub === 'add-sort' || sub === 'add-dedup') {
        const { scope } = splitScopeArg(rest);
        return requestWriteTool(ctx, 'rules_update', { action: sub, scope });
    }
    // /rules profile 1 / /rules sub 机场A / /rules global
    const { scope, rest: scopedRest } = splitScopeArg(text);
    if (!scopedRest) return rulesResult(ctx, scope);
    return { text: '❌ 未识别的规则指令。发送 /help rules 查看用法。' };
}

async function handleSettingsCommand(ctx, argText) {
    const text = String(argText || '').trim();
    if (!text) return settingsResult(ctx, '');
    const [head, ...tail] = text.split(/\s+/);
    const sub = head.toLowerCase();
    const rest = tail.join(' ').trim();
    if (SETTINGS_SECTIONS.some(([id]) => id === sub)) return settingsResult(ctx, sub);
    if (sub === 'set') {
        const parts = rest.split(/\s+/).filter(Boolean);
        if (parts.length < 2) return { text: '用法：/settings set <路径> <值>，如 /settings set FileName 我的订阅' };
        return requestWriteTool(ctx, 'settings_set', { path: parts[0], value: parts.slice(1).join(' ') });
    }
    if (sub === 'toggle') {
        if (!rest) return { text: '用法：/settings toggle <路径>，如 /settings toggle telegramOps.spoilerSensitive' };
        return requestWriteTool(ctx, 'settings_set', { path: rest.split(/\s+/)[0], toggle: true });
    }
    if (['password', 'token', 'reset', '改密', '恢复出厂'].includes(sub)) {
        return { text: '🔒 改密码 / Token 轮换 / 恢复出厂不在机器人内操作，请在网页端设置页完成。' };
    }
    return { text: `❌ 未识别的设置指令。分区：${SETTINGS_SECTIONS.map(([id]) => id).join(' / ')}；发送 /help settings 查看用法。` };
}

export async function handleExtendedOpsCommand(ctx, parsed) {
    const { command, args, argText } = parsed;
    switch (command) {
        case '/start':
        case '/menu':
            await recordOpsAudit(ctx, 'menu', 'ok', {});
            return buildMenuResult(ctx);
        case '/help':
            return executeExtendedReadTool(ctx, 'get_help', { category: argText.trim() });
        case '/subs':
            return handleListSubcommand(ctx, 'sub', argText);
        case '/nodes':
            return handleListSubcommand(ctx, 'node', argText);
        case '/profiles':
            return handleListSubcommand(ctx, 'profile', argText);
        case '/profile':
            return detailResult(ctx, 'profile', argText);
        case '/sub': {
            const parts = argText.split(/\s+/).filter(Boolean);
            const format = ['clash', 'singbox', 'surge', 'loon', 'quanx', 'egern', 'base64', 'v2ray', 'shadowrocket'].includes((parts.at(-1) || '').toLowerCase())
                ? parts.pop()
                : '';
            await recordOpsAudit(ctx, 'profile:link', 'ok', {});
            return profileLinkResult(ctx, parts.join(' '), format);
        }
        case '/detail': {
            const [kindWord, ...rest] = argText.split(/\s+/).filter(Boolean);
            const kind = { sub: 'sub', subs: 'sub', node: 'node', nodes: 'node', profile: 'profile', profiles: 'profile' }[
                String(kindWord || '').toLowerCase()
            ];
            if (!kind) return { text: '用法：/detail sub|node|profile <序号/名称>' };
            return detailResult(ctx, kind, rest.join(' '));
        }
        case '/search':
            await recordOpsAudit(ctx, 'search', 'ok', {});
            return searchResult(ctx, argText);
        case '/inspect': {
            const [head, ...rest] = argText.split(/\s+/).filter(Boolean);
            if (!head || head === 'summary' || head === '摘要') {
                return head ? inspectSummaryResult(ctx) : inspectResult(ctx, '', 'all');
            }
            if (head === 'ip') return inspectResult(ctx, rest.join(' '), 'ip');
            if (head === 'latency' || head === '延迟') return inspectResult(ctx, rest.join(' '), 'latency');
            return inspectResult(ctx, argText, 'all');
        }
        case '/blacklist': {
            const [head, ...rest] = argText.split(/\s+/).filter(Boolean);
            if (!head) return blacklistResult(ctx, 1);
            if (/^\d+$/.test(head) && !rest.length) return blacklistResult(ctx, Number(head));
            if (head === 'restore' || head === '恢复')
                return requestWriteTool(ctx, 'blacklist_restore', { target: rest.join(' ') || 'all' });
            if (head === 'add' || head === '加入')
                return requestWriteTool(ctx, 'blacklist_add', { target: rest.join(' ') });
            return { text: '用法：/blacklist [页] · /blacklist restore <序号|all> · /blacklist add <节点名称>' };
        }
        case '/rules':
            return handleRulesCommand(ctx, argText);
        case '/settings':
            return handleSettingsCommand(ctx, argText);
        case '/guestbook': {
            const [head, ...rest] = argText.split(/\s+/).filter(Boolean);
            if (!head) return guestbookResult(ctx, 1);
            if (/^\d+$/.test(head) && !rest.length) return guestbookResult(ctx, Number(head));
            if (head === 'pending' || head === '待审核') return guestbookResult(ctx, 1, 'pending');
            if (['show', 'hide', 'delete'].includes(head))
                return requestWriteTool(ctx, 'guestbook_action', { action: head, target: rest[0] || '' });
            if (head === 'reply')
                return requestWriteTool(ctx, 'guestbook_action', {
                    action: 'reply',
                    target: rest[0] || '',
                    reply: rest.slice(1).join(' '),
                });
            return { text: '用法：/guestbook [页|pending] · show|hide|delete <序号> · reply <序号> <内容>' };
        }
        case '/logs': {
            const [head, ...rest] = argText.split(/\s+/).filter(Boolean);
            if (head === 'clear' || head === '清空') return requestWriteTool(ctx, 'logs_clear', {});
            if (/^\d+$/.test(head || '')) return logsResult(ctx, Number(head), rest.join(' '));
            return logsResult(ctx, 1, argText);
        }
        case '/history':
            return historyResult(ctx, Number(args[0]) || 1);
        case '/backup': {
            const sub = (args[0] || '').toLowerCase();
            if (sub === 'status' || sub === '状态') return backupStatusResult(ctx);
            return requestWriteTool(ctx, 'backup_export', { scope: sub === 'full' ? 'full' : 'data' });
        }
        case '/alerts':
            await recordOpsAudit(ctx, 'alerts', 'ok', {});
            return alertsResult(ctx);
        case '/expiring':
            return executeReadTool(ctx, 'get_expiring_subscriptions', { days: Number(args[0]) || 30 });
        case '/cleanup':
            return requestWriteTool(ctx, 'cleanup_invalid', {});
        case '/version':
            return versionResult(ctx);
        case '/webhook': {
            const sub = (args[0] || '').toLowerCase();
            if (sub === 'set' || sub === '设置') return requestWriteTool(ctx, 'webhook_set', {});
            return webhookStatusResult(ctx);
        }
        case '/whoami':
        case '/ping': {
            const config = resolveTelegramOpsConfig(ctx.settings, ctx.env);
            return {
                text:
                    `🏓 在线。\nChat ID：${ctx.chatId}\n用户 ID：${ctx.userId}\n` +
                    `白名单：${isAdminOperator({ chatId: ctx.chatId, userId: ctx.userId }, config) ? '✅ 管理员' : '❌ 非管理员'}\n` +
                    `AI：${config.ai.configured ? `✅ ${config.ai.model}` : '⛔ 未配置完整'}`,
            };
        }
        case '/botcommands':
            return requestWriteTool(ctx, 'botcommands_sync', {});
        default:
            return null;
    }
}

// ==================== 按钮导航（opn: 回调） ====================

/**
 * 处理 opn: 导航回调。返回 { text, reply_markup?, document?, photo?, edit? }；
 * edit=true 表示编辑原消息（列表/详情翻页），写操作返回确认消息（新发）。
 * 白名单校验由 webhook 入口完成。
 */
export async function handleOpsNav(ctx, data) {
    const value = String(data || '');
    if (!value.startsWith('opn:')) return null;
    const parts = value.slice(4).split(':');
    const [head, arg1, arg2, arg3] = parts;
    await recordOpsAudit(ctx, `nav:${head}`, 'ok', {});
    switch (head) {
        case 'noop':
            return { text: '', answer: '' };
        case 'menu':
            return { ...buildMenuResult(ctx), edit: true };
        case 'status':
            return { ...(await executeReadTool(ctx, 'get_status')), edit: true };
        case 'help':
            return {
                kind: 'card',
                text: buildOpsHelpText(
                    resolveAiOpsConfig(ctx.settings, ctx.env).ai.configured,
                    arg1 || ''
                ),
                reply_markup: buildHelpKeyboard(),
                edit: true,
            };
        case 'subs':
            return { ...buildListResult(ctx, 'sub', Number(arg1) || 1), edit: true };
        case 'nodes':
            return { ...buildListResult(ctx, 'node', Number(arg1) || 1), edit: true };
        case 'profiles':
            return { ...buildListResult(ctx, 'profile', Number(arg1) || 1), edit: true };
        case 'detail': {
            const kind = arg1;
            const ref = parts.slice(2).join(':');
            const target = ref.startsWith('#') ? ref.slice(1) : ref;
            return { ...detailResult(ctx, kind, target), edit: true };
        }
        case 'alerts':
            return { ...alertsResult(ctx), edit: true };
        case 'refresh-all':
            return requestWriteTool(ctx, 'refresh_subscriptions', { target: '' });
        case 'inspect':
            return {
                kind: 'card',
                text: card(
                    '🔍 <b>节点检测</b>',
                    '检测手动节点延迟与入口 IP 质量（最多 12 个），或查看已有摘要。\n指定节点：/inspect <序号/名称>'
                ),
                reply_markup: keyboard([
                    [btn('▶️ 开始检测', 'opn:inspect-run'), btn('📊 检测摘要', 'opn:inspect-summary')],
                    [btn('🚫 黑名单', 'opn:blacklist:1'), btn('🏠 菜单', 'opn:menu')],
                ]),
                edit: true,
            };
        case 'inspect-run':
            return { ...(await inspectResult(ctx, '', 'all')), edit: true };
        case 'inspect-summary':
            return { ...(await inspectSummaryResult(ctx)), edit: true };
        case 'blacklist':
            return { ...(await blacklistResult(ctx, Number(arg1) || 1)), edit: true };
        case 'blacklist-restore':
            return requestWriteTool(ctx, 'blacklist_restore', { target: arg1 || 'all' });
        case 'rules':
            return { ...rulesResult(ctx, 'global'), edit: true };
        case 'rules-profile':
            return { ...rulesResult(ctx, `profile:${arg1}`), edit: true };
        case 'rules-clash':
            return { ...clashGroupsResult(ctx), edit: true };
        case 'rules-custom':
            return { ...customRulesResult(ctx), edit: true };
        case 'rules-toggle': {
            const scoped = arg1 === 'profile' || arg1 === 'sub';
            return requestWriteTool(ctx, 'rules_update', {
                action: 'toggle',
                scope: scoped ? `${arg1}:${arg2}` : arg1 || 'global',
                index: scoped ? arg3 : arg2,
            });
        }
        case 'rules-group':
            return requestWriteTool(ctx, 'rules_update', {
                action: 'group',
                groupIndex: Number(arg1),
                state: arg2,
            });
        case 'rules-clash-toggle':
            return requestWriteTool(ctx, 'rules_update', {
                action: 'clash-toggle',
                enabled: arg1 === 'on',
            });
        case 'settings':
            return { ...settingsResult(ctx, arg1 || ''), edit: true };
        case 'ai':
            return { kind: 'card', text: buildAiConfigText(ctx.settings, ctx.env), edit: true };
        case 'guestbook':
            return { ...(await guestbookResult(ctx, Number(arg1) || 1)), edit: true };
        case 'gb-toggle': {
            const messages = sortedGuestbook(await loadGuestbookMessages(ctx));
            const message = messages[Number(arg1) - 1];
            if (!message) return { text: '❌ 留言不存在（可能已被删除）。', answer: '留言不存在' };
            return requestWriteTool(ctx, 'guestbook_action', {
                action: message.isVisible ? 'hide' : 'show',
                target: String(arg1),
            });
        }
        case 'gb-delete':
            return requestWriteTool(ctx, 'guestbook_action', { action: 'delete', target: arg1 });
        case 'logs':
            return { ...(await logsResult(ctx, Number(arg1) || 1)), edit: true };
        case 'history':
            return { ...(await historyResult(ctx, Number(arg1) || 1)), edit: true };
        case 'backup':
            return { ...(await backupStatusResult(ctx)), edit: true };
        case 'backup-export':
            return requestWriteTool(ctx, 'backup_export', { scope: 'data' });
        case 'webhook':
            return { ...(await webhookStatusResult(ctx)), edit: true };
        case 'webhook-set':
            return requestWriteTool(ctx, 'webhook_set', {});
        case 'profile-create':
            return {
                text: '新建订阅组：发送 /profiles create <名称>，如 /profiles create 自用',
                answer: '',
            };
        case 'act': {
            const action = arg1;
            const target = arg2;
            switch (action) {
                case 'refresh': {
                    const pool = itemsOfKind(ctx, 'sub');
                    const item = pool[Number(target) - 1];
                    if (!item) return { text: '❌ 订阅源不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'refresh_subscriptions', { target: String(item.id) });
                }
                case 'check-sub': {
                    const pool = itemsOfKind(ctx, 'sub');
                    const item = pool[Number(target) - 1];
                    if (!item) return { text: '❌ 订阅源不存在。', answer: '对象不存在' };
                    return { ...(await executeReadTool(ctx, 'check_health', { target: String(item.id) })), edit: true };
                }
                case 'inspect-node':
                    return { ...(await inspectResult(ctx, target, 'all')), edit: true };
                case 'toggle-sub':
                case 'toggle-node': {
                    const kind = action === 'toggle-sub' ? 'sub' : 'node';
                    const item = itemsOfKind(ctx, kind)[Number(target) - 1];
                    if (!item) return { text: '❌ 对象不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'set_item_enabled', {
                        kind,
                        target: String(item.id),
                        enabled: item.enabled === false,
                    });
                }
                case 'delete-sub':
                case 'delete-node': {
                    const kind = action === 'delete-sub' ? 'sub' : 'node';
                    const item = itemsOfKind(ctx, kind)[Number(target) - 1];
                    if (!item) return { text: '❌ 对象不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'delete_item', { kind, target: String(item.id) });
                }
                case 'blacklist-node': {
                    const item = itemsOfKind(ctx, 'node')[Number(target) - 1];
                    if (!item) return { text: '❌ 节点不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'blacklist_add', { target: String(item.id) });
                }
                case 'link-profile':
                    await recordOpsAudit(ctx, 'profile:link', 'ok', {});
                    return { ...profileLinkResult(ctx, target), edit: true };
                case 'qr-profile':
                    await recordOpsAudit(ctx, 'profile:qr', 'ok', {});
                    return profileQrResult(ctx, target);
                case 'toggle-profile': {
                    const profile = profilesOf(ctx)[Number(target) - 1];
                    if (!profile) return { text: '❌ 订阅组不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'profile_update', {
                        target: String(profile.id),
                        enabled: profile.enabled === false,
                    });
                }
                case 'public-profile': {
                    const profile = profilesOf(ctx)[Number(target) - 1];
                    if (!profile) return { text: '❌ 订阅组不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'profile_update', {
                        target: String(profile.id),
                        isPublic: !profile.isPublic,
                    });
                }
                case 'delete-profile': {
                    const profile = profilesOf(ctx)[Number(target) - 1];
                    if (!profile) return { text: '❌ 订阅组不存在。', answer: '对象不存在' };
                    return requestWriteTool(ctx, 'profile_delete', { target: String(profile.id) });
                }
                default:
                    return { text: '❌ 未知操作。发送 /menu 打开主菜单。', answer: '未知操作' };
            }
        }
        default:
            return { text: '❌ 未知按钮。发送 /menu 打开主菜单。', answer: '未知按钮' };
    }
}

// ==================== 自然语言：本地意图 + 工具路由 ====================

/**
 * 本地自然语言意图识别（不依赖 AI 配置）：只匹配说法明确的运维请求，
 * 匹配不到返回 null，交给 AI 或降级提示。写操作仍走二次确认。
 */
function stripKindPrefix(value) {
    return String(value || '').trim().replace(/^(订阅源|订阅组|手动节点|节点|订阅|机场)\s*/, '');
}

export function parseLocalIntent(text) {
    const value = String(text || '').trim();
    if (!value || value.startsWith('/')) return null;
    const hasLink = classifyAddInput(value).items.length > 0;
    const rules = [
        [/^(菜单|主菜单|打开菜单)$/, () => ({ tool: 'get_menu', args: {} })],
        [/^(帮助|help|怎么用|有什么功能)$/i, () => ({ tool: 'get_help', args: {} })],
        [/(状态|概览|怎么样了|运行情况)/, () => ({ tool: 'get_status', args: {} })],
        [/(哪个|哪些).*(快到期|要到期|到期)|到期.*(预警|提醒)|快到期/, () => ({ tool: 'get_expiring_subscriptions', args: { days: 30 } })],
        [/(流量|到期).*(预警|警告)|预警|警告/, () => ({ tool: 'get_alerts', args: {} })],
        [/刷新(全部|所有|一下)?(订阅)?$/, () => ({ tool: 'refresh_subscriptions', args: { target: '' } })],
        [/刷新\s*(.+?)(订阅)?$/, (m) => ({ tool: 'refresh_subscriptions', args: { target: m[1].trim() } })],
        [/清理.*(失效|过期|重复|无用)|失效.*清理/, () => ({ tool: 'cleanup_invalid', args: {} })],
        [/(订阅源|机场)(列表|有哪些)?$/, () => ({ tool: 'list_subscriptions', args: { page: 1 } })],
        [/(手动节点|节点)(列表|有哪些)?$/, () => ({ tool: 'list_nodes', args: { page: 1 } })],
        [/(订阅组|分组)(列表|有哪些)?$/, () => ({ tool: 'list_profiles', args: { page: 1 } })],
        [/搜索\s*(.+)$/, (m) => ({ tool: 'search_items', args: { keyword: m[1].trim() } })],
        [/恢复黑名单\s*(全部|all|\d+)?/, (m) => ({ tool: 'blacklist_restore', args: { target: m[1] || 'all' } })],
        [/黑名单/, () => ({ tool: 'list_blacklist', args: { page: 1 } })],
        [/(导出|生成)?备份/, () => ({ tool: 'backup_export', args: { scope: 'data' } })],
        [/留言(板)?(列表|有哪些|看看)?$/, () => ({ tool: 'list_guestbook', args: { page: 1 } })],
        [/待审核留言|留言.*待审核/, () => ({ tool: 'list_guestbook', args: { page: 1, filter: 'pending' } })],
        [/(日志|log)/i, () => ({ tool: 'list_logs', args: { page: 1 } })],
        [/刷新历史|历史记录/, () => ({ tool: 'list_history', args: { page: 1 } })],
        [/规则(列表|看看|有哪些)?$/, () => ({ tool: 'get_rules', args: { scope: 'global' } })],
        [/分流组|clash.*组/i, () => ({ tool: 'get_clash_groups', args: {} })],
        [/自定义规则/, () => ({ tool: 'get_custom_rules', args: {} })],
        [/设置(总览|看看)?$/, () => ({ tool: 'get_settings', args: {} })],
        [/版本|webhook.*状态/i, () => ({ tool: 'get_version', args: {} })],
        [/(检测|测速|延迟).*(节点|全部|一下)?$/, () => ({ tool: 'inspect_nodes', args: { target: '', mode: 'all' } })],
        [/检测摘要|检测结果/, () => ({ tool: 'inspect_summary', args: {} })],
        [/测活|检查订阅/, () => ({ tool: 'check_health', args: { target: '' } })],
        [/把模型换成\s*(\S+)|模型换成\s*(\S+)|切换模型\s*(\S+)/, (m) => ({ tool: 'set_ai_model', args: { model: m[1] || m[2] || m[3] } })],
        [/AI\s*(配置|设置)|ai配置/i, () => ({ tool: 'get_ai_config', args: {} })],
        [/(停用|禁用|关闭)\s*(.+)$/, (m) => ({ tool: 'set_item_enabled', args: { target: stripKindPrefix(m[2]), enabled: false } })],
        [/(启用|开启|打开)\s*(.+)$/, (m) => ({ tool: 'set_item_enabled', args: { target: stripKindPrefix(m[2]), enabled: true } })],
        [/(删除|删掉|移除)\s*(.+)$/, (m) => ({ tool: 'delete_item', args: { target: stripKindPrefix(m[2]) } })],
        [/(复制|获取|给我).*(订阅链接|链接)/, () => ({ tool: 'get_profile_link', args: { target: '' } })],
        [/二维码/, () => ({ tool: 'get_profile_qr', args: { target: '' } })],
    ];
    if (hasLink && /(添加|加进去|导入|加上)/.test(value)) {
        return { tool: 'add_items', args: { links: classifyAddInput(value).items.map((i) => i.url) } };
    }
    for (const [pattern, make] of rules) {
        const match = value.match(pattern);
        if (match) return make(match);
    }
    return null;
}

const EXTENDED_READ_TOOLS = new Set([
    'get_menu',
    'get_help',
    'get_detail',
    'search_items',
    'get_profile_link',
    'get_profile_qr',
    'get_alerts',
    'get_version',
    'get_rules',
    'get_clash_groups',
    'get_custom_rules',
    'get_settings',
    'list_guestbook',
    'list_logs',
    'list_history',
    'list_blacklist',
    'inspect_nodes',
    'inspect_summary',
    'backup_status',
    'webhook_status',
]);
const EXTENDED_WRITE_TOOLS = new Set([
    'rename_item',
    'profile_create',
    'profile_update',
    'profile_delete',
    'rules_update',
    'settings_set',
    'guestbook_action',
    'blacklist_restore',
    'blacklist_add',
    'backup_export',
    'logs_clear',
    'webhook_set',
    'botcommands_sync',
]);

/**
 * 统一工具路由：指令层、按钮、本地意图、AI 共用。
 * 只读直接执行；写操作只生成二次确认，绝不直接执行。
 * viaAi 时额外拦截：密钥类设置不许 AI 改（防提示注入偷改 Key/Token）。
 */
export async function executeOpsTool(ctx, tool, args = {}, { viaAi = false } = {}) {
    const safeArgs = args && typeof args === 'object' ? args : {};
    if (tool === 'get_ai_config') return { kind: 'card', text: buildAiConfigText(ctx.settings, ctx.env) };
    if (tool === 'set_ai_model') {
        const model = typeof safeArgs.model === 'string' ? safeArgs.model.trim() : '';
        if (!model) return { text: '❌ 没识别到模型名，用 /ai set model <名称>。' };
        return requestWriteTool(ctx, 'ai_config_set', {
            patch: { model },
            summary: `修改 AI 模型为 ${model}`,
        });
    }
    if (READ_TOOL_NAMES.has(tool) || EXTENDED_READ_TOOLS.has(tool)) {
        return executeReadTool(ctx, tool, {
            page: Number(safeArgs.page) || 1,
            days: Number(safeArgs.days) || 30,
            target: typeof safeArgs.target === 'string' ? safeArgs.target : '',
            kind: safeArgs.kind,
            keyword: typeof safeArgs.keyword === 'string' ? safeArgs.keyword : '',
            format: typeof safeArgs.format === 'string' ? safeArgs.format : '',
            scope: typeof safeArgs.scope === 'string' ? safeArgs.scope : '',
            section: typeof safeArgs.section === 'string' ? safeArgs.section : '',
            category: typeof safeArgs.category === 'string' ? safeArgs.category : '',
            filter: typeof safeArgs.filter === 'string' ? safeArgs.filter : '',
            mode: typeof safeArgs.mode === 'string' ? safeArgs.mode : 'all',
            position: typeof safeArgs.position === 'string' ? safeArgs.position : '',
        });
    }
    if (tool === 'add_items' && ctx.allowImport === false) {
        return { text: '⛔ 已在设置中禁用通过机器人导入订阅或节点。' };
    }
    if (tool === 'settings_set' && viaAi) {
        const meta = SETTINGS_CATALOG[String(safeArgs.path || '')];
        if (!meta || meta.secret || meta.protected) {
            return { text: '🔒 密钥/Token 类设置不能通过自然语言修改，请用 /settings set 指令或网页端操作。' };
        }
    }
    if (WRITE_TOOLS.has(tool) || EXTENDED_WRITE_TOOLS.has(tool)) {
        return requestWriteTool(ctx, tool, safeArgs);
    }
    await recordOpsAudit(ctx, 'tool:unknown', 'denied', { tool: String(tool).slice(0, 60) });
    return { text: '🤖 这个操作不在运维范围内，发送 /help 查看可用指令。' };
}

const READ_TOOL_NAMES = new Set([
    'get_status',
    'list_subscriptions',
    'list_nodes',
    'list_profiles',
    'get_expiring_subscriptions',
    'check_health',
]);
