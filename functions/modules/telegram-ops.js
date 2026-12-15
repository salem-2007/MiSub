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

import { KV_KEY_SETTINGS } from './config.js';
import { createJsonResponse, escapeHtml, JSON_BODY_LIMITS, readJsonWithLimit } from './utils.js';
import { extractValidNodes } from './utils/node-parser.js';
import {
    safeFetchSubscription,
    readResponseArrayBufferWithLimit,
    redactLogText,
} from './security-utils.js';

export const TELEGRAM_OPS_COMMANDS = [
    '/status',
    '/subs',
    '/nodes',
    '/profiles',
    '/refresh',
    '/check',
    '/add',
    '/ai',
];
export const OPS_CONFIRM_TTL_MS = 5 * 60 * 1000;
export const OPS_PAGE_SIZE = 15;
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
    const pending = [];
    if (expiring.length) pending.push(`${expiring.length} 个订阅 7 天内到期/已过期`);
    if (failed.length) pending.push(`${failed.length} 个订阅最近刷新失败`);
    const disabled = subscriptions.filter((item) => item.enabled === false).length;
    if (disabled) pending.push(`${disabled} 项已停用`);
    let text =
        `📊 <b>MiSub 状态概览</b>\n\n` +
        `📡 订阅源：${subs.length}（启用 ${enabledSubs}）\n` +
        `🚀 手动节点：${nodes.length}（启用 ${enabledNodes}）\n` +
        `🧩 订阅内节点（上次统计）：${totalNodes}\n` +
        `📁 订阅组：${profiles.length}\n` +
        `🕒 最近刷新：${lastRefresh ? escapeHtml(String(lastRefresh).slice(0, 19).replace('T', ' ')) : '暂无记录'}\n` +
        `⚠️ 待处理：${pending.length ? pending.join('；') : '无'}`;
    if (expiring.length) {
        text += `\n\n<b>临期订阅</b>\n${expiring
            .slice(0, 5)
            .map(
                ({ item, expiry }) =>
                    `• ${escapeHtml(item.name || '未命名')}：${expiry.days < 0 ? '已过期' : `剩 ${expiry.days} 天`}（${expiry.date}）`
            )
            .join('\n')}`;
    }
    return truncateTelegramText(text);
}

export function buildSubsText(subscriptions = [], page = 1, now = Date.now()) {
    const subs = subscriptions.filter(isSubscriptionItem);
    if (!subs.length) return '📡 暂无订阅源。发送 /add <订阅链接> 添加。';
    const { slice, page: current, totalPages, offset } = paginate(subs, page);
    const lines = slice.map((item, index) => {
        const meta = subscriptionMeta(item, now);
        const parts = [
            `${offset + index + 1}. ${meta.enabled ? '✅' : '⛔'} <b>${escapeHtml(meta.name)}</b>`,
        ];
        if (meta.nodeCount) parts.push(`${meta.nodeCount} 节点`);
        if (meta.trafficTotal)
            parts.push(
                `流量 ${formatBytes(meta.trafficUsed)}/${formatBytes(meta.trafficTotal)}（${meta.trafficPercent}%）`
            );
        if (meta.expireDate)
            parts.push(
                meta.expireDays < 0
                    ? `已过期（${meta.expireDate}）`
                    : `到期 ${meta.expireDate}（剩 ${meta.expireDays} 天）`
            );
        if (meta.lastError) parts.push('⚠️ 最近刷新失败');
        return parts.join(' · ');
    });
    return truncateTelegramText(
        `📡 <b>订阅源（${subs.length}）</b>\n\n${lines.join('\n')}${pageFooter(current, totalPages, '/subs')}`
    );
}

export function buildNodesText(subscriptions = [], page = 1) {
    const nodes = subscriptions.filter((item) => !isSubscriptionItem(item));
    if (!nodes.length) return '🚀 暂无手动节点。发送 /add <节点链接> 添加。';
    const { slice, page: current, totalPages, offset } = paginate(nodes, page);
    const lines = slice.map((item, index) => {
        const protocol =
            String(item.url || '')
                .split('://')[0]
                .toUpperCase() || 'NODE';
        const group = item.group ? ` · ${escapeHtml(item.group)}` : '';
        return `${offset + index + 1}. ${item.enabled === false ? '⛔' : '✅'} <b>${escapeHtml(item.name || '未命名')}</b> · ${escapeHtml(protocol)}${group}`;
    });
    return truncateTelegramText(
        `🚀 <b>手动节点（${nodes.length}）</b>\n\n${lines.join('\n')}${pageFooter(current, totalPages, '/nodes')}`
    );
}

export function buildProfilesText(profiles = [], page = 1) {
    if (!profiles.length) return '📁 暂无订阅组。';
    const { slice, page: current, totalPages, offset } = paginate(profiles, page);
    const lines = slice.map((profile, index) => {
        const subCount = Array.isArray(profile.subscriptions) ? profile.subscriptions.length : 0;
        const nodeCount = Array.isArray(profile.manualNodes) ? profile.manualNodes.length : 0;
        const flags = [
            profile.enabled === false ? '⛔ 已停用' : '✅ 启用',
            profile.isPublic ? '公开' : '私有',
        ].join(' · ');
        return `${offset + index + 1}. <b>${escapeHtml(profile.name || '未命名')}</b> · ${subCount} 订阅 · ${nodeCount} 节点 · ${flags}`;
    });
    return truncateTelegramText(
        `📁 <b>订阅组（${profiles.length}）</b>\n\n${lines.join('\n')}${pageFooter(current, totalPages, '/profiles')}`
    );
}

export function buildOpsHelpText(aiConfigured = false) {
    return (
        `🤖 <b>MiSub 运维指令</b>\n\n` +
        `/status - 状态概览\n` +
        `/subs [页] - 订阅源与流量/到期\n` +
        `/nodes [页] - 手动节点\n` +
        `/profiles [页] - 订阅组\n` +
        `/refresh [名称/序号] - 刷新订阅（写操作，需确认）\n` +
        `/check [名称/序号] - 测活/失效检查\n` +
        `/add &lt;链接&gt; - 添加订阅或节点（自动识别，需确认）\n` +
        `/ai - 查看/管理 AI 配置（/ai set、/ai header、/ai test、/ai models）\n` +
        `/help - 本帮助（旧命令 /list /delete /bind 等仍可用，写操作需确认）\n\n` +
        (aiConfigured
            ? `💬 也可以直接说自然语言，如「哪个订阅快到期」「清理失效节点」。`
            : `💬 未配置 AI 运维时请使用指令；可在设置页配置 AI 后用自然语言。`)
    );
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
    const command = head.toLowerCase().split('@')[0];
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
        return { ok: false, reason: '操作已失效或已处理' };
    }
    await store.delete(token);
    const now = ctx.now ? ctx.now() : Date.now();
    if (Number(record.expiresAt || 0) <= now) {
        return { ok: false, reason: '确认已超时，请重新发起' };
    }
    if (
        String(record.chatId) !== String(ctx.chatId) ||
        String(record.userId) !== String(ctx.userId)
    ) {
        await recordOpsAudit(ctx, `${record.action}:confirm-forged`, 'denied', {});
        return { ok: false, reason: '操作者不一致，已拒绝' };
    }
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
    let nodeCount = 0;
    try {
        nodeCount = extractValidNodes(text).length;
    } catch {
        nodeCount = 0;
    }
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
    return { userInfo, nodeCount };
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
                text: buildStatusText({
                    subscriptions: ctx.subscriptions,
                    profiles: ctx.profiles,
                    now,
                }),
            };
        case 'list_subscriptions':
            await recordOpsAudit(ctx, 'subs', 'ok', { page: Number(args.page) || 1 });
            return { text: buildSubsText(ctx.subscriptions, args.page, now) };
        case 'list_nodes':
            await recordOpsAudit(ctx, 'nodes', 'ok', { page: Number(args.page) || 1 });
            return { text: buildNodesText(ctx.subscriptions, args.page) };
        case 'list_profiles':
            await recordOpsAudit(ctx, 'profiles', 'ok', { page: Number(args.page) || 1 });
            return { text: buildProfilesText(ctx.profiles, args.page) };
        case 'get_expiring_subscriptions': {
            const days = Math.min(365, Math.max(0, Number(args.days) || 30));
            const list = ctx.subscriptions
                .filter(isSubscriptionItem)
                .map((item) => subscriptionMeta(item, now))
                .filter((meta) => meta.expireDays !== null && meta.expireDays <= days)
                .sort((a, b) => a.expireDays - b.expireDays);
            await recordOpsAudit(ctx, 'expiring', 'ok', { days, count: list.length });
            if (!list.length)
                return { text: `🗓️ 未来 ${days} 天内没有订阅到期（或暂无到期信息）。` };
            return {
                text: truncateTelegramText(
                    `🗓️ <b>${days} 天内到期/已过期（${list.length}）</b>\n\n${list
                        .slice(0, 20)
                        .map(
                            (meta) =>
                                `• ${escapeHtml(meta.name)}：${meta.expireDays < 0 ? '已过期' : `剩 ${meta.expireDays} 天`}（${meta.expireDate}）${meta.trafficPercent !== null ? ` · 流量 ${meta.trafficPercent}%` : ''}`
                        )
                        .join('\n')}`
                ),
                data: list,
            };
        }
        case 'check_health': {
            const targets = findItems(ctx, args.target, { subscriptionsOnly: true }).filter(
                (item) => item.enabled !== false || args.target
            );
            if (!targets.length) return { text: '🔍 没有可检查的订阅源（目标不存在或已停用）。' };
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
            const lines = results
                .slice(0, 30)
                .map((result) =>
                    result.ok
                        ? `✅ ${escapeHtml(result.name)}${result.nodeCount !== undefined ? ` · ${result.nodeCount} 节点` : ''}`
                        : `❌ ${escapeHtml(result.name)} · ${escapeHtml(result.error)}`
                );
            return {
                text: truncateTelegramText(
                    `🔍 <b>测活完成</b>：${results.length - failed.length}/${results.length} 正常\n\n${lines.join('\n')}${results.length > 30 ? `\n… 等 ${results.length} 个` : ''}`
                ),
                data: results,
            };
        }
        default:
            throw new Error(`未知只读工具：${tool}`);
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
                args: { target: args.target || '', ids: targets.map((item) => String(item.id)) },
            };
        }
        case 'delete_item': {
            const targets = findItems(ctx, args.target);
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
            const targets = findItems(ctx, args.target);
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
            return { empty: `❌ 未知写操作：${tool}` };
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
            const targets = ctx.subscriptions.filter(
                (item) => isSubscriptionItem(item) && (ids.size === 0 || ids.has(String(item.id)))
            );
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
                text: truncateTelegramText(
                    `🔄 <b>刷新完成</b>：${results.length - failed.length}/${results.length} 成功\n\n${results
                        .slice(0, 30)
                        .map((result) =>
                            result.ok
                                ? `✅ ${escapeHtml(result.name)}${result.nodeCount !== undefined ? ` · ${result.nodeCount} 节点` : ''}`
                                : `❌ ${escapeHtml(result.name)} · ${escapeHtml(String(result.error).slice(0, 80))}`
                        )
                        .join('\n')}`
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
            throw new Error(`未知写工具：${tool}`);
    }
}

/**
 * 写工具入口：只生成确认提示，绝不直接执行。
 * 返回 { text, reply_markup? }；empty 时只有 text。
 */
export async function requestWriteTool(ctx, tool, args = {}) {
    const described = describeWriteTool(ctx, tool, args);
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
    const headerLines = Object.entries(ai.headers || {}).map(([n, v]) => `• ${escapeHtml(n)}: ${escapeHtml(isSensitiveHeader(n) ? maskSecret(v) : v)}`);
    return (
        `🤖 <b>AI 运维配置</b>\n\n` +
        `状态：${ai.enabled ? '✅ 启用' : '⛔ 未启用'}${ai.configured ? '（已配置）' : '（未配置完整）'}\n` +
        `来源：${ai.source === 'env' ? '环境变量（TG 内不可改）' : '设置页/TG'}\n` +
        `Base URL：${escapeHtml(ai.baseUrl || '未设置')}\n` +
        `模型：${escapeHtml(ai.model || '未设置')}\n` +
        `API Key：${escapeHtml(maskSecret(ai.apiKey))}\n` +
        `自定义请求头（${headerLines.length}）：${headerLines.length ? '\n' + headerLines.join('\n') : '无'}\n\n` +
        `/ai set base|key|model &lt;值&gt; 修改（需确认）\n/ai set enabled on|off\n/ai header set &lt;名称&gt; &lt;值&gt; · /ai header del &lt;名称&gt;\n/ai test 测试连接 · /ai models 列模型`
    );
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

/** 处理运维指令，返回 { text, reply_markup? }。 */
export async function handleOpsCommand(ctx, parsed) {
    const { command, args, argText } = parsed;
    switch (command) {
        case '/status':
            return executeReadTool(ctx, 'get_status');
        case '/subs':
            return executeReadTool(ctx, 'list_subscriptions', { page: Number(args[0]) || 1 });
        case '/nodes':
            return executeReadTool(ctx, 'list_nodes', { page: Number(args[0]) || 1 });
        case '/profiles':
            return executeReadTool(ctx, 'list_profiles', { page: Number(args[0]) || 1 });
        case '/check':
            return executeReadTool(ctx, 'check_health', { target: argText });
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
            return { text: buildOpsHelpText(resolveAiOpsConfig(ctx.settings, ctx.env).configured) };
    }
}

// ==================== AI 运维层 ====================

const AI_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'get_status',
            description: '查看 MiSub 状态概览（订阅/节点/订阅组数量、最近刷新、待处理）',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_subscriptions',
            description: '列出订阅源及流量、到期信息',
            parameters: {
                type: 'object',
                properties: { page: { type: 'integer', description: '页码，从 1 开始' } },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_nodes',
            description: '列出手动节点',
            parameters: {
                type: 'object',
                properties: { page: { type: 'integer', description: '页码，从 1 开始' } },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_profiles',
            description: '列出订阅组',
            parameters: {
                type: 'object',
                properties: { page: { type: 'integer', description: '页码，从 1 开始' } },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_expiring_subscriptions',
            description: '查询多少天内到期或已过期的订阅',
            parameters: {
                type: 'object',
                properties: { days: { type: 'integer', description: '天数，默认 30' } },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'check_health',
            description: '测活/失效检查订阅源（不修改数据）',
            parameters: {
                type: 'object',
                properties: {
                    target: { type: 'string', description: '订阅名称或序号，留空查全部' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_items',
            description:
                '添加订阅或节点。links 只能填写用户消息中的占位符，如 {{LINK_1}}，禁止编造链接',
            parameters: {
                type: 'object',
                properties: {
                    links: { type: 'array', items: { type: 'string' }, description: '占位符数组' },
                },
                required: ['links'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'refresh_subscriptions',
            description: '刷新订阅源（写操作，将走二次确认）',
            parameters: {
                type: 'object',
                properties: {
                    target: { type: 'string', description: '订阅名称或序号，留空刷新全部' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'delete_item',
            description: '删除订阅或节点（写操作，将走二次确认）',
            parameters: {
                type: 'object',
                properties: { target: { type: 'string', description: '名称或序号' } },
                required: ['target'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_item_enabled',
            description: '启用或停用订阅/节点（写操作，将走二次确认）',
            parameters: {
                type: 'object',
                properties: {
                    target: { type: 'string', description: '名称或序号' },
                    enabled: { type: 'boolean' },
                },
                required: ['target', 'enabled'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_ai_config',
            description: '查看 AI 运维配置（Base URL、模型、启用状态、请求头名称，Key 掩码）',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_ai_model',
            description: '切换 AI 模型（写操作，将走二次确认）。禁止用此工具设置 API Key',
            parameters: {
                type: 'object',
                properties: { model: { type: 'string', description: '模型名' } },
                required: ['model'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'cleanup_invalid',
            description: '清理重复/过期/失效项目（写操作，将走二次确认）',
            parameters: { type: 'object', properties: {} },
        },
    },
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
        manualNodeCount: ctx.subscriptions.filter((item) => !isSubscriptionItem(item)).length,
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
        '你是 MiSub 订阅管理系统的运维助手，只处理订阅、节点、订阅组的查询与管理请求。' +
        '与运维无关的请求（闲聊、写作、编程、其它话题）一律简短拒绝并提示发送 /help。' +
        '你只能通过提供的工具操作数据；写操作会由系统向管理员二次确认，你不能声称已执行写操作。' +
        '用户消息中的 {{LINK_n}} 是链接占位符，添加时原样传给 add_items，禁止编造或猜测链接、token、密码。' +
        '回答使用简洁中文。' +
        (withTools
            ? '优先调用工具完成请求，不要凭空回答数据问题。'
            : '只输出一个 JSON 对象，不要输出其它文字：调用工具时为 {"tool":"工具名","args":{...}}，' +
              '工具名只能是 get_status/list_subscriptions/list_nodes/list_profiles/get_expiring_subscriptions/check_health/' +
              'add_items/refresh_subscriptions/delete_item/set_item_enabled/cleanup_invalid；' +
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
 * 自然语言运维入口。未配置 AI 时返回降级提示（指令层不受影响）。
 * 返回 { text, reply_markup? }。
 */
export async function handleAiOpsMessage(ctx, text) {
    const ai = resolveAiOpsConfig(ctx.settings, ctx.env);
    if (!ai.configured) {
        await recordOpsAudit(ctx, 'ai:not-configured', 'ok', {});
        return {
            text:
                '🤖 尚未配置 AI 运维，暂时只能用指令操作。\n\n' +
                buildOpsHelpText(false) +
                '\n\n在设置页配置 AI（或设置环境变量 AI_OPS_BASE_URL / AI_OPS_API_KEY / AI_OPS_MODEL）后即可用自然语言。',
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
            // 接口不支持 tools 时回落 JSON 意图解析
            const hint = `${error?.bodyHint || ''} ${error?.message || ''}`;
            if (error?.status === 400 && /tool|function/i.test(hint)) {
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
        return {
            text: `⚠️ AI 运维${timedOut ? '响应超时' : '调用失败'}，请稍后重试，或改用指令操作（发送 /help 查看）。`,
        };
    }

    if (!intent.tool) {
        await recordOpsAudit(ctx, 'ai:reply', 'ok', {});
        const reply = stripLinksFromAiReply(intent.reply || '').trim();
        return {
            text: truncateTelegramText(
                escapeHtml(reply || '🤖 没理解这个请求，发送 /help 查看可用指令。')
            ),
        };
    }
    const tool = intent.tool;
    const args = intent.args && typeof intent.args === 'object' ? intent.args : {};
    if (!READ_TOOLS.has(tool) && !AI_WRITE_TOOLS.has(tool)) {
        await recordOpsAudit(ctx, 'ai:unknown-tool', 'denied', { tool: String(tool).slice(0, 60) });
        return { text: '🤖 这个操作不在运维范围内，发送 /help 查看可用指令。' };
    }
    await recordOpsAudit(ctx, `ai:intent:${tool}`, 'ok', {});
    if (tool === 'get_ai_config') return { text: buildAiConfigText(ctx.settings, ctx.env) };
    if (tool === 'set_ai_model') {
        const model = typeof args.model === 'string' ? args.model.trim() : '';
        if (!model) return { text: '❌ 没识别到模型名，用 /ai set model <名称>。' };
        return requestWriteTool(ctx, 'ai_config_set', { patch: { model }, summary: `修改 AI 模型为 ${model}` });
    }
    if (READ_TOOLS.has(tool)) {
        return executeReadTool(ctx, tool, {
            page: Number(args.page) || 1,
            days: Number(args.days) || 30,
            target: typeof args.target === 'string' ? args.target : '',
        });
    }
    // 写工具：与指令层同一二次确认流程，AI 不能绕过
    if (tool === 'add_items' && ctx.allowImport === false) {
        return { text: '⛔ 已在设置中禁用通过机器人导入订阅或节点。' };
    }
    if (tool === 'add_items') {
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
    return requestWriteTool(ctx, tool, {
        target: typeof args.target === 'string' ? args.target : '',
        enabled: args.enabled === true,
    });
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
              }
            : null,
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
    const { settings } = await loadSettingsAndAdapter(env);
    const config = resolveTelegramOpsConfig(settings, env);
    if (!config.botToken) {
        return createJsonResponse({ success: false, message: '尚未配置 Bot Token' }, 400);
    }
    if (!config.webhookSecret) {
        return createJsonResponse(
            { success: false, message: '尚未配置 Webhook Secret，请先在设置中填写' },
            400
        );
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
            secret_token: config.webhookSecret,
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
        message: 'Webhook 已设置',
        data: { webhookUrl, ...opsStatusPayload(settings, env, { url: webhookUrl }) },
    });
}
