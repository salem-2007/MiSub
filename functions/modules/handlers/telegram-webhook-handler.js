/**
 * Telegram Bot Webhook 处理模块 v2
 * 用于接收和处理用户通过 Telegram 推送的节点
 *
 * 支持的命令：
 * /start - 欢迎信息
 * /help - 帮助信息
 * /menu - 快捷菜单
 * /list - 节点列表（带分页）
 * /stats - 统计信息
 * /search - 搜索节点
 * /delete - 删除节点
 * /enable - 启用节点
 * /disable - 禁用节点
 * /rename - 重命名节点
 * /sub - 获取订阅链接
 * /info - 节点详情
 * /copy - 复制节点链接
 * /sort - 节点排序
 * /dup - 去重检测
 * /bind - 绑定订阅组
 * /unbind - 解除绑定
 */

import { StorageFactory } from '../../storage-adapter.js';
import { clearAllNodeCaches } from '../../services/node-cache-service.js';
import { createJsonResponse, escapeHtml, JSON_BODY_LIMITS, readJsonWithLimit } from '../utils.js';
import { KV_KEY_SUBS, KV_KEY_PROFILES, KV_KEY_SETTINGS } from '../config.js';
import { extractValidNodes } from '../utils/node-parser.js';
import { timingSafeEqualSync } from '../security/crypto-utils.js';
import {
    resolveTelegramOpsConfig,
    isAdminOperator,
    parseOpsCommand,
    handleOpsCommand,
    handleAiOpsMessage,
    handleOpsNav,
    requestWriteTool,
    executeWriteTool,
    consumePendingAction,
    cancelPendingAction,
    classifyAddInput,
    buildOpsHelpText,
    buildHelpKeyboard,
    buildMenuResult,
    buildListResult,
    buildStatusText,
    recordOpsAudit,
    consumeSettingInput,
    nodeEndpoint,
    maskedEndpointLabel,
} from '../telegram-ops.js';
import {
    splitTelegramText,
    stripHtml,
    spoiler,
    maskEmbeddedHosts,
    CARD_PAGE_SIZE,
} from '../telegram-cards.js';

// ==================== 存储与配置 ====================

/**
 * 获取存储适配器实例
 */
async function getStorageAdapter(env) {
    const storageType = await StorageFactory.getStorageType(env);
    return StorageFactory.createAdapter(env, storageType);
}

function createRequestCache() {
    return {
        storageAdapter: null,
        settings: undefined,
        subscriptions: undefined,
        profiles: undefined,
        telegramPushConfig: undefined,
    };
}

async function getCachedStorageAdapter(env, cache) {
    if (!cache.storageAdapter) {
        cache.storageAdapter = await getStorageAdapter(env);
    }
    return cache.storageAdapter;
}

async function getCachedSettings(env, cache) {
    if (cache.settings !== undefined) return cache.settings;
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    cache.settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
    return cache.settings;
}

async function getCachedSubscriptions(env, cache) {
    if (cache.subscriptions !== undefined) return cache.subscriptions;
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    cache.subscriptions = await storageAdapter.getAllSubscriptions();
    return cache.subscriptions;
}

async function getCachedProfiles(env, cache) {
    if (cache.profiles !== undefined) return cache.profiles;
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    cache.profiles = await storageAdapter.getAllProfiles();
    return cache.profiles;
}

async function persistCachedSubscriptions(env, cache) {
    if (cache.subscriptions === undefined) return;
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    await storageAdapter.putAllSubscriptions(cache.subscriptions);
}

async function persistCachedProfiles(env, cache) {
    if (cache.profiles === undefined) return;
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    await storageAdapter.putAllProfiles(cache.profiles);
}

async function persistCachedSettings(env, cache) {
    if (cache.settings === undefined) return;
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    await storageAdapter.put(KV_KEY_SETTINGS, cache.settings);
}

/**
 * 获取 Telegram Bot 推送配置
 */
async function getTelegramPushConfig(env, cache = null) {
    let settings;
    if (cache) {
        settings = await getCachedSettings(env, cache);
    } else {
        const storageAdapter = await getStorageAdapter(env);
        settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
    }
    const config = settings.telegram_push_config || {};
    const allowedUserIds = Array.isArray(config.allowed_user_ids)
        ? config.allowed_user_ids
        : env.TELEGRAM_PUSH_ALLOWED_USERS?.split(',') || [];

    return {
        enabled: config.enabled ?? true,
        // 通知与运维共用同一 Bot：未单独配置推送 token 时回落通知 BotToken
        bot_token:
            config.bot_token ||
            settings.BotToken ||
            env.TELEGRAM_PUSH_BOT_TOKEN ||
            env.TELEGRAM_BOT_TOKEN,
        webhook_secret: config.webhook_secret || env.TELEGRAM_PUSH_WEBHOOK_SECRET,
        allowed_user_ids: allowedUserIds.map((id) => id?.toString().trim()).filter(Boolean),
        admin_chat_ids: resolveTelegramOpsConfig(settings, env).adminChatIds,
        spoiler_sensitive: resolveTelegramOpsConfig(settings, env).ops.spoilerSensitive,
        allow_all_users: config.allow_all_users === true,
        rate_limit: config.rate_limit || {
            max_per_minute: 1000,
            max_per_day: 10000,
        },
        default_profile_id: config.default_profile_id || '',
        auto_bind: config.auto_bind ?? true,
        user_bindings:
            config.user_bindings && typeof config.user_bindings === 'object'
                ? config.user_bindings
                : {},
    };
}

// ==================== 工具函数 ====================

/**
 * 生成随机ID
 */
function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2);
}

/**
 * 从节点URL提取名称
 */
function extractNodeName(url) {
    try {
        const hashIndex = url.indexOf('#');
        if (hashIndex !== -1) {
            const encoded = url.substring(hashIndex + 1);
            try {
                return decodeURIComponent(encoded);
            } catch {
                return encoded;
            }
        }
        const protocol = url.split('://')[0].toUpperCase();
        return `${protocol} 节点`;
    } catch {
        return '未命名节点';
    }
}

/**
 * 提取节点链接（支持多种协议）
 */
function extractNodeUrls(text) {
    const protocols = [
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
    ];
    const urls = [];
    const lines = text.split('\n');

    for (const line of lines) {
        const trimmed = line.trim();
        const lowerTrimmed = trimmed.toLowerCase();
        for (const protocol of protocols) {
            if (lowerTrimmed.startsWith(protocol)) {
                urls.push(trimmed);
                break;
            }
        }
    }

    return urls;
}

/**
 * 从文本中提取订阅链接（http/https）。
 *
 * 与 extractNodeUrls 的区别：节点协议要求整行就是链接，而订阅链接常被
 * 粘贴成「名称: https://...」或一行多个，因此这里用宽松匹配，再按 URL 去重。
 *
 * @param {string} text
 * @returns {string[]} 去重后的订阅链接
 */
function extractSubscriptionUrls(text) {
    const matches = String(text || '').match(/https?:\/\/[^\s<>"'，。、；：！？）】]+/gi) || [];
    const seen = new Set();
    const urls = [];
    for (const raw of matches) {
        // 去掉尾部常见的标点残留
        const url = raw.replace(/[.,;:!?]+$/, '');
        if (!url || seen.has(url)) continue;
        try {
            new URL(url);
        } catch {
            continue;
        }
        seen.add(url);
        urls.push(url);
    }
    return urls;
}

/** Telegram 单文件下载大小上限（字节），防止大文件拖垮 Worker */
const TG_MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * 下载 Telegram 消息中的文件/文档内容。
 *
 * 流程：getFile 拿 file_path → 从 file 接口拉取正文。
 * 复用配置里的 bot token，与 webhook 同一来源。
 *
 * @param {Object} message Telegram message 对象
 * @param {Object} config  机器人配置（需含 bot_token）
 * @returns {Promise<{text: string, fileName: string}>}
 */
async function downloadTelegramFile(message, config) {
    const doc =
        message?.document || (message?.photo ? message.photo[message.photo.length - 1] : null);
    if (!doc) return { text: '', fileName: '' };

    // 体积限制
    const size = Number(doc.file_size || 0);
    if (size > TG_MAX_FILE_BYTES) {
        throw new Error(`文件过大（${(size / 1024 / 1024).toFixed(1)}MB），上限 5MB`);
    }

    const token = config.bot_token;
    if (!token) throw new Error('未配置 Bot Token');

    // 1. getFile
    const fileRes = await fetch(
        `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(doc.file_id)}`
    );
    const fileData = await fileRes.json();
    if (!fileData?.ok || !fileData.result?.file_path) {
        throw new Error('获取文件路径失败（文件可能已过期）');
    }

    // 2. 下载正文
    const contentRes = await fetch(
        `https://api.telegram.org/file/bot${token}/${fileData.result.file_path}`
    );
    if (!contentRes.ok) {
        throw new Error(`下载文件失败（HTTP ${contentRes.status}）`);
    }

    const text = await contentRes.text();
    return {
        text,
        fileName: doc.file_name || fileData.result.file_path.split('/').pop() || 'file',
    };
}

/**
 * 处理 Telegram 文件消息：下载文件 → 提取节点/订阅链接 → 导入。
 *
 * 复用 handleNodeInput 的处理链路：把文件内容当作「用户发送的文本」交给它，
 * 因此订阅链接、节点链接、Clash YAML、sing-box JSON 等全部格式都自动支持。
 *
 * @param {number} chatId
 * @param {Object} message  Telegram message（含 document/photo）
 * @param {number} userId
 * @param {Object} config
 * @param {Object} env
 * @param {Object|null} requestCache
 */
async function handleFileInput(chatId, message, userId, config, env, requestCache = null) {
    try {
        await sendTelegramMessage(chatId, '📥 正在读取文件…', env);

        const { text, fileName } = await downloadTelegramFile(message, config);
        if (!text || !text.trim()) {
            await sendTelegramMessage(chatId, '❌ 文件内容为空', env);
            return createJsonResponse({ ok: true });
        }

        // 优先按「解析出节点」处理；若文件里是订阅链接，则由 handleNodeInput 识别
        const nodes = extractValidNodes(text);
        if (nodes.length > 0) {
            // extractValidNodes 返回节点链接字符串数组
            const nodeLines = nodes
                .map((n) => (typeof n === 'string' ? n : n?.url))
                .filter(Boolean)
                .join('\n');
            await sendTelegramMessage(
                chatId,
                `📄 解析文件 <b>${escapeHtml(fileName)}</b>，识别到 <b>${nodes.length}</b> 个节点，正在导入…`,
                env
            );
            return await handleNodeInput(chatId, nodeLines, userId, env, requestCache, {
                source: 'file',
                fileName,
            });
        }

        // 没有节点：可能是订阅链接列表
        const subs = extractSubscriptionUrls(text);
        if (subs.length > 0) {
            await sendTelegramMessage(
                chatId,
                `📄 解析文件 <b>${escapeHtml(fileName)}</b>，识别到 <b>${subs.length}</b> 个订阅链接，正在导入…`,
                env
            );
            return await handleNodeInput(chatId, subs.join('\n'), userId, env, requestCache, {
                source: 'file',
                fileName,
            });
        }

        await sendTelegramMessage(
            chatId,
            `❌ 未能从文件 <b>${escapeHtml(fileName)}</b> 中识别到节点或订阅链接\n\n` +
                '支持的格式：\n' +
                '1. 节点链接文本（每行一个）\n' +
                '2. Base64 订阅内容\n' +
                '3. Clash / Mihomo YAML\n' +
                '4. sing-box JSON',
            env
        );
        return createJsonResponse({ ok: true });
    } catch (error) {
        console.error('[Telegram Push] File handling error:', error);
        await sendTelegramMessage(chatId, `❌ 处理文件失败：${escapeHtml(error.message)}`, env);
        return createJsonResponse({ ok: true });
    }
}

/**
 * 生成 TG 导入的分组名。
 *
 * 让同一批（同一条消息 / 同一个文件）导入的节点归入同一分组，
 * 便于在网页端按组批量管理和加入订阅组。
 *
 * @param {Object} options
 * @param {string} [options.source] 来源标识：file / text
 * @param {string} [options.fileName] 文件名（file 来源时使用）
 * @param {Date}   [options.now] 时间（便于测试注入）
 * @returns {string} 形如「TG-文件 nodes 2026-09-15」或「TG-导入 2026-09-15 18:30」
 */
function buildImportGroupName({ source = 'text', fileName = '', now = new Date() } = {}) {
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

    if (source === 'file' && fileName) {
        // 去掉扩展名，作为分组标识
        const base = String(fileName)
            .replace(/\.[a-z0-9]+$/i, '')
            .trim();
        if (base) return `TG-${base}-${dateStr}`;
    }

    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    return `TG-导入-${dateStr} ${timeStr}`;
}

/**
 * 分组回调编码：旧实现 encodeURIComponent(name).slice(0,40)，
 * 中文组名一字编码 9 字符，极易截断到 %XX 中间导致找不到分组。
 * 改为分组序号（按数量降序、名称升序的确定性排序），旧编码回调仍兼容解析。
 */
function sortedGroupEntries(nodes) {
    const counts = new Map();
    nodes.forEach((n) => {
        const g = (n.group || '').trim();
        if (g) counts.set(g, (counts.get(g) || 0) + 1);
    });
    return Array.from(counts.entries()).sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')
    );
}

async function resolveGroupCallbackName(type, raw, userId, env) {
    if (raw === '__all__') return null;
    if (raw === '__none__') return '__none__';
    const idxMatch = String(raw).match(/^g(\d+)$/);
    if (idxMatch) {
        const allNodes = await getUserNodes(userId, env);
        const nodes =
            type === 'all'
                ? allNodes
                : type === 'sub'
                  ? allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''))
                  : allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));
        const entries = sortedGroupEntries(nodes);
        return entries[Number(idxMatch[1])]?.[0] ?? null;
    }
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

/**
 * 节点分组选择面板：列出所有分组及数量，点击进入该分组列表。
 *
 * 与网站「手动节点 → 分组筛选」对应。用户节点较多时（如 200+），
 * 先选分组再看列表比直接翻页友好得多。
 */
async function handleGroupSelect(
    chatId,
    userId,
    env,
    messageId = null,
    type = 'node',
    requestCache = null
) {
    const cache = requestCache || createRequestCache();
    const allNodes = await getUserNodes(userId, env);
    const nodes =
        type === 'sub'
            ? allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''))
            : allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));

    // 统计分组
    const groupCounts = new Map();
    let ungrouped = 0;
    nodes.forEach((n) => {
        const g = (n.group || '').trim();
        if (g) groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
        else ungrouped++;
    });

    const title = type === 'sub' ? '\uD83D\uDCE1 选择订阅分组' : '\uD83D\uDE80 选择节点分组';
    let text = `<b>${title}</b>\n\n共 ${nodes.length} 项`;
    if (groupCounts.size > 0) {
        text += `，${groupCounts.size} 个分组`;
    }

    // 构建分组按钮（每行 2 个）
    const buttons = [];
    const entries = sortedGroupEntries(nodes);
    for (let i = 0; i < entries.length; i += 2) {
        const row = [];
        for (let j = i; j < Math.min(i + 2, entries.length); j++) {
            const [name, count] = entries[j];
            // callback_data 有 64 字节限制，长组名需要截断
            const short = name.length > 20 ? `${name.slice(0, 18)}…` : name;
            row.push({
                text: `${short} (${count})`,
                callback_data: `grp_${type}_g${j}`,
            });
        }
        buttons.push(row);
    }

    // 全部 / 未分组
    const tail = [{ text: `全部 (${nodes.length})`, callback_data: `grp_${type}___all__` }];
    if (ungrouped > 0) {
        tail.push({ text: `未分组 (${ungrouped})`, callback_data: `grp_${type}___none__` });
    }
    buttons.push(tail);

    buttons.push([{ text: '\uD83D\uDD19 返回菜单', callback_data: 'cmd_menu' }]);

    const keyboard = { inline_keyboard: buttons };

    if (messageId) {
        await editTelegramMessage(chatId, messageId, text, env, {
            reply_markup: keyboard,
            requestCache,
        });
    } else {
        await sendTelegramMessage(chatId, text, env, { reply_markup: keyboard, requestCache });
    }
}

/**
 * 分组管理面板：列出所有分组，支持重命名、删除、批量改组。
 *
 * 对应网站的「批量分组」功能。
 */
async function handleGroupManage(
    chatId,
    userId,
    env,
    messageId = null,
    type = 'node',
    requestCache = null
) {
    const cache = requestCache || createRequestCache();
    const allNodes = await getUserNodes(userId, env);
    const nodes =
        type === 'sub'
            ? allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''))
            : allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));

    const groupCounts = new Map();
    let ungrouped = 0;
    nodes.forEach((n) => {
        const g = (n.group || '').trim();
        if (g) groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
        else ungrouped++;
    });

    let text =
        '\uD83D\uDCC1 <b>分组管理</b>\n\n' +
        `共 ${nodes.length} 项，${groupCounts.size} 个分组` +
        (ungrouped > 0 ? `，${ungrouped} 项未分组` : '') +
        '\n\n点击分组可重命名或删除：';

    const buttons = [];
    sortedGroupEntries(nodes).forEach(([name, count], idx) => {
        const short = name.length > 16 ? `${name.slice(0, 14)}…` : name;
        buttons.push([
            {
                text: `📁 ${short} (${count})`,
                callback_data: `gmgr_${type}_g${idx}`,
            },
        ]);
    });

    buttons.push([{ text: '🔙 返回菜单', callback_data: 'cmd_menu' }]);

    const keyboard = { inline_keyboard: buttons };

    if (messageId) {
        await editTelegramMessage(chatId, messageId, text, env, {
            reply_markup: keyboard,
            requestCache,
        });
    } else {
        await sendTelegramMessage(chatId, text, env, { reply_markup: keyboard, requestCache });
    }
}

/**
 * 单个分组的操作面板（重命名 / 删除 / 查看）。
 */
async function handleGroupActions(
    chatId,
    userId,
    env,
    messageId,
    type,
    groupName,
    requestCache = null
) {
    const cache = requestCache || createRequestCache();
    const allNodes = await getUserNodes(userId, env);
    const nodes =
        type === 'sub'
            ? allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''))
            : allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));
    const count = nodes.filter((n) => (n.group || '').trim() === groupName).length;

    const text =
        `\uD83D\uDCC1 <b>${escapeHtml(groupName)}</b>\n\n` +
        `包含 ${count} 项\n\n` +
        '选择要执行的操作：';

    const groupIdx = sortedGroupEntries(nodes).findIndex(([name]) => name === groupName);
    const encoded = groupIdx >= 0 ? `g${groupIdx}` : encodeURIComponent(groupName).slice(0, 40);
    const keyboard = {
        inline_keyboard: [
            [
                { text: '✏️ 重命名', callback_data: `gmrn_${type}_${encoded}` },
                { text: '📋 查看列表', callback_data: `grp_${type}_${encoded}` },
            ],
            [
                { text: '🗑 删除分组', callback_data: `gmrm_${type}_${encoded}` },
                { text: '🚫 清空该组', callback_data: `gmcl_${type}_${encoded}` },
            ],
            [{ text: '🔙 返回', callback_data: `gmls_${type}` }],
        ],
    };

    if (messageId) {
        await editTelegramMessage(chatId, messageId, text, env, {
            reply_markup: keyboard,
            requestCache,
        });
    } else {
        await sendTelegramMessage(chatId, text, env, { reply_markup: keyboard, requestCache });
    }
}

/**
 * 执行分组操作。
 * @param {string} op rename | clear | delete
 */
async function applyGroupOperation(
    chatId,
    userId,
    env,
    type,
    groupName,
    op = 'rename',
    newName = null,
    requestCache = null
) {
    const cache = requestCache || createRequestCache();
    const storageAdapter = await getCachedStorageAdapter(env, cache);
    const allSubscriptions = await getCachedSubscriptions(env, cache);

    let changed = 0;
    allSubscriptions.forEach((sub) => {
        if ((sub.group || '').trim() !== groupName) return;
        // 订阅源与节点都按 type 筛选
        const isSub = /^https?:\/\//i.test(sub.url || '');
        if (type === 'sub' ? !isSub : isSub) return;

        if (op === 'rename') sub.group = newName;
        else if (op === 'clear') sub.group = ''; // 清空该组 = 成员变为未分组
        changed++;
    });

    if (op === 'delete') {
        // 删除分组：把成员移除（这里语义同「删除该组内所有项」）
        const removedIds = new Set();
        const remaining = allSubscriptions.filter((sub) => {
            const isSub = /^https?:\/\//i.test(sub.url || '');
            const sameType = type === 'sub' ? isSub : !isSub;
            const sameGroup = (sub.group || '').trim() === groupName;
            if (sameType && sameGroup) {
                changed++;
                removedIds.add(sub.id);
                return false;
            }
            return true;
        });
        await storageAdapter.putAllSubscriptions(remaining);
        cache.subscriptions = remaining;
        if (removedIds.size) {
            const profiles = await getCachedProfiles(env, cache);
            let profilesChanged = false;
            for (const profile of profiles) {
                for (const field of ['subscriptions', 'manualNodes']) {
                    if (Array.isArray(profile[field])) {
                        const before = profile[field].length;
                        profile[field] = profile[field].filter((id) => !removedIds.has(id));
                        if (profile[field].length !== before) profilesChanged = true;
                    }
                }
            }
            if (profilesChanged) await storageAdapter.putAllProfiles(profiles);
        }
    } else {
        if (changed === 0) return 0;
        await storageAdapter.putAllSubscriptions(allSubscriptions);
        cache.subscriptions = allSubscriptions;
    }

    // 清理节点缓存，避免前端读到旧数据（旧代码误传 env）
    if (type === 'node') await clearAllNodeCaches(storageAdapter);

    return changed;
}

/**
 * 解析目标参数（支持序号、ID、all）
 * @returns {Object} { type: 'index'|'id'|'all'|'range', values: [] }
 */
function parseTargetArgs(args) {
    if (!args || args.length === 0) {
        return { type: 'none', values: [] };
    }

    const arg = args.join(' ').trim().toLowerCase();

    if (arg === 'all' || arg === '全部') {
        return { type: 'all', values: [] };
    }

    // 支持逗号分隔的多个值
    const parts = arg.split(/[,，\s]+/).filter((p) => p);
    const indices = [];
    const ids = [];

    for (const part of parts) {
        const num = parseInt(part);
        if (!isNaN(num) && num > 0) {
            indices.push(num - 1); // 转为0-indexed
        } else {
            ids.push(part);
        }
    }

    if (indices.length > 0 && ids.length === 0) {
        return { type: 'index', values: indices };
    } else if (ids.length > 0 && indices.length === 0) {
        return { type: 'id', values: ids };
    } else if (indices.length > 0 && ids.length > 0) {
        return { type: 'mixed', indices, ids };
    }

    return { type: 'none', values: [] };
}

// ==================== Telegram API ====================

/**
 * Telegram API 调用统一入口。
 * 旧实现把 options（含 requestCache 整个缓存对象）展开进请求体，
 * 轻则请求体膨胀/泄露订阅链接给 Telegram 服务端，重则序列化失败被吞，
 * 表现为「大部分功能没反应」。这里只透传 Telegram 认识的字段，
 * 失败返回 { ok:false, error } 并打日志，绝不静默。
 */
const TG_SEND_FIELDS = ['reply_markup', 'disable_web_page_preview', 'reply_to_message_id'];

async function callTelegramApi(env, method, body, requestCache = null) {
    const config = await getTelegramPushConfig(env, requestCache);
    if (!config.bot_token) {
        console.error('[Telegram] Bot token not configured');
        return { ok: false, error: '未配置 Bot Token' };
    }
    try {
        const response = await fetch(`https://api.telegram.org/bot${config.bot_token}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.ok === false) {
            const description = data?.description || `HTTP ${response.status}`;
            console.error(`[Telegram] ${method} failed:`, description);
            return { ok: false, error: description, status: response.status };
        }
        return { ok: true, result: data?.result };
    } catch (error) {
        console.error(`[Telegram] ${method} error:`, error?.message || error);
        return { ok: false, error: error?.message || '网络错误' };
    }
}

function pickSendFields(options = {}) {
    const picked = {};
    for (const field of TG_SEND_FIELDS) {
        if (options[field] !== undefined) picked[field] = options[field];
    }
    return picked;
}

/**
 * 发送 Telegram 消息：长文本自动拆多条；HTML 解析失败降级纯文本重试，
 * 保证用户至少收到回复而不是静默消失。
 */
async function sendTelegramMessage(chatId, text, env, options = {}) {
    const chunks = splitTelegramText(String(text ?? ''));
    let last = { ok: true };
    for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        const body = {
            chat_id: chatId,
            text: chunks[i],
            parse_mode: 'HTML',
            ...(isLast ? pickSendFields(options) : {}),
        };
        last = await callTelegramApi(env, 'sendMessage', body, options.requestCache || null);
        if (!last.ok && /parse|entities|tag/i.test(last.error || '')) {
            console.warn('[Telegram] HTML parse failed, retrying as plain text');
            last = await callTelegramApi(
                env,
                'sendMessage',
                { chat_id: chatId, text: stripHtml(chunks[i]), ...(isLast ? pickSendFields(options) : {}) },
                options.requestCache || null
            );
        }
        if (!last.ok) break;
    }
    return last;
}

/**
 * 编辑 Telegram 消息：内容未变化（message is not modified）视为成功；
 * HTML 解析失败降级纯文本；编辑失败时回退新发一条，避免按钮点了没反应。
 */
async function editTelegramMessage(chatId, messageId, text, env, options = {}) {
    const chunks = splitTelegramText(String(text ?? ''));
    const body = {
        chat_id: chatId,
        message_id: messageId,
        text: chunks[0],
        parse_mode: 'HTML',
        ...pickSendFields(options),
    };
    let result = await callTelegramApi(env, 'editMessageText', body, options.requestCache || null);
    if (!result.ok && /not modified/i.test(result.error || '')) return { ok: true };
    if (!result.ok && /parse|entities|tag/i.test(result.error || '')) {
        result = await callTelegramApi(
            env,
            'editMessageText',
            { ...body, text: stripHtml(chunks[0]), parse_mode: undefined },
            options.requestCache || null
        );
        if (!result.ok && /not modified/i.test(result.error || '')) return { ok: true };
    }
    if (!result.ok) {
        // 原消息可能已删/太旧：新发一条，保证有反馈
        return sendTelegramMessage(chatId, text, env, options);
    }
    for (const extra of chunks.slice(1)) {
        await sendTelegramMessage(chatId, extra, env, { requestCache: options.requestCache });
    }
    return result;
}

/**
 * 回答 Callback Query。确认后重放旧回调时 id 是伪造的，直接跳过。
 */
async function answerCallbackQuery(callbackQueryId, text, env, showAlert = false, requestCache = null) {
    if (!callbackQueryId || callbackQueryId === 'ops-confirmed') return { ok: true, skipped: true };
    return callTelegramApi(
        env,
        'answerCallbackQuery',
        {
            callback_query_id: callbackQueryId,
            text: String(text || '').slice(0, 200),
            show_alert: showAlert,
        },
        requestCache
    );
}

/** 发送文件（备份导出等）：multipart 上传，caption 可选。 */
async function sendTelegramDocument(chatId, document, env, requestCache = null) {
    const config = await getTelegramPushConfig(env, requestCache);
    if (!config.bot_token) return { ok: false, error: '未配置 Bot Token' };
    try {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        if (document.caption) form.append('caption', String(document.caption).slice(0, 1024));
        form.append(
            'document',
            new File([document.content], document.filename || 'misub-backup.json', {
                type: document.type || 'application/json',
            })
        );
        const response = await fetch(
            `https://api.telegram.org/bot${config.bot_token}/sendDocument`,
            { method: 'POST', body: form }
        );
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.ok === false) {
            const description = data?.description || `HTTP ${response.status}`;
            console.error('[Telegram] sendDocument failed:', description);
            return { ok: false, error: description };
        }
        return { ok: true, result: data?.result };
    } catch (error) {
        console.error('[Telegram] sendDocument error:', error?.message || error);
        return { ok: false, error: error?.message || '网络错误' };
    }
}

/** 发送图片（订阅二维码等）。 */
async function sendTelegramPhoto(chatId, photo, env, requestCache = null) {
    const config = await getTelegramPushConfig(env, requestCache);
    if (!config.bot_token) return { ok: false, error: '未配置 Bot Token' };
    try {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        if (photo.caption) form.append('caption', String(photo.caption).slice(0, 1024));
        form.append(
            'photo',
            new File([photo.bytes], photo.filename || 'qrcode.png', { type: 'image/png' })
        );
        const response = await fetch(`https://api.telegram.org/bot${config.bot_token}/sendPhoto`, {
            method: 'POST',
            body: form,
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.ok === false) {
            const description = data?.description || `HTTP ${response.status}`;
            console.error('[Telegram] sendPhoto failed:', description);
            return { ok: false, error: description };
        }
        return { ok: true, result: data?.result };
    } catch (error) {
        console.error('[Telegram] sendPhoto error:', error?.message || error);
        return { ok: false, error: error?.message || '网络错误' };
    }
}

// ==================== 验证函数 ====================

/**
 * 验证 Telegram Webhook 请求
 */
function verifyTelegramRequest(request, config) {
    const secretToken = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (!secretToken || !config.webhook_secret) return false;
    return timingSafeEqualSync(secretToken, config.webhook_secret);
}

function getUserBindingKey(userId) {
    return userId?.toString().trim();
}

function getUserBoundProfileId(config, userId) {
    const bindingKey = getUserBindingKey(userId);
    const bindings = config?.user_bindings || {};

    if (bindingKey && Object.prototype.hasOwnProperty.call(bindings, bindingKey)) {
        return bindings[bindingKey] || '';
    }

    if (config?.auto_bind && config?.default_profile_id) {
        return config.default_profile_id;
    }

    return '';
}

function setUserBoundProfileId(config, userId, profileId) {
    const bindingKey = getUserBindingKey(userId);
    const bindings =
        config.user_bindings && typeof config.user_bindings === 'object'
            ? { ...config.user_bindings }
            : {};

    if (bindingKey) {
        bindings[bindingKey] = profileId || '';
    }

    config.user_bindings = bindings;
}

/**
 * 检查用户权限
 */
function checkUserPermission(userId, config) {
    if (!config.enabled) {
        return { allowed: false, reason: 'Bot 已被管理员禁用' };
    }

    if (config.allow_all_users) {
        return { allowed: true };
    }

    if ((config.admin_chat_ids || []).includes(userId.toString())) {
        return { allowed: true };
    }

    if (!config.allowed_user_ids || config.allowed_user_ids.length === 0) {
        return {
            allowed: false,
            reason: '未配置白名单，请先在设置中添加允许用户或显式开启公开访问',
        };
    }

    const userIdStr = userId.toString();
    if (!config.allowed_user_ids.some((id) => id.toString().trim() === userIdStr)) {
        return { allowed: false, reason: '无权限使用此 Bot，请联系管理员添加白名单' };
    }

    return { allowed: true };
}

/**
 * 检查频率限制
 */
async function checkRateLimit(userId, env, config) {
    const minuteKey = `tg_push_rate:${userId}:min`;
    const dayKey = `tg_push_rate:${userId}:day`;

    const kv = env?.MISUB_KV || null;
    if (!kv) return { allowed: true }; // 无 KV 时不限流

    const minuteCount = parseInt((await kv.get(minuteKey)) || '0');
    const dayCount = parseInt((await kv.get(dayKey)) || '0');

    if (minuteCount >= config.rate_limit.max_per_minute) {
        return {
            allowed: false,
            reason: `操作过快，请1分钟后再试（${config.rate_limit.max_per_minute}/分钟）`,
        };
    }

    if (dayCount >= config.rate_limit.max_per_day) {
        return { allowed: false, reason: `今日配额已用完（${config.rate_limit.max_per_day}/天）` };
    }

    await kv.put(minuteKey, (minuteCount + 1).toString(), { expirationTtl: 60 });
    await kv.put(dayKey, (dayCount + 1).toString(), { expirationTtl: 86400 });

    return { allowed: true };
}

// ==================== 获取用户节点 ====================

/**
 * 获取用户通过 Telegram 添加的节点
 */
async function getUserNodes(userId, env) {
    const storageAdapter = await getStorageAdapter(env);
    const allSubscriptions = await storageAdapter.getAllSubscriptions();

    // 检查用户是否在白名单中
    const config = await getTelegramPushConfig(env);
    const permission = checkUserPermission(userId, config);

    // 如果用户有权限（白名单用户），则显示所有节点（包括 Web 端添加的）
    if (permission.allowed) {
        return allSubscriptions;
    }

    // 否则仅返回该用户通过 Telegram 添加的节点（兜底逻辑）
    return allSubscriptions.filter(
        (sub) => sub.source === 'telegram' && sub.telegram_user_id === userId
    );
}

/**
 * 获取所有节点和用户节点的索引映射
 */
async function getNodesWithMapping(userId, env) {
    const storageAdapter = await getStorageAdapter(env);
    const allSubscriptions = await storageAdapter.getAllSubscriptions();

    const config = await getTelegramPushConfig(env);
    const permission = checkUserPermission(userId, config);

    const userNodes = [];
    const indexMapping = []; // userIndex -> allIndex

    allSubscriptions.forEach((sub, allIndex) => {
        if (permission.allowed || (sub.source === 'telegram' && sub.telegram_user_id === userId)) {
            indexMapping.push(allIndex);
            userNodes.push(sub);
        }
    });

    return { allSubscriptions, userNodes, indexMapping, storageAdapter };
}

// ==================== 命令处理器 ====================

/**
 * 处理 /start 命令
 */
async function handleStartCommand(chatId, env) {
    const message =
        '👋 <b>欢迎使用 MiSub Telegram Bot！</b>\n\n' +
        '通过这个 Bot，你可以：\n' +
        '• 📤 快速添加代理节点\n' +
        '• 📋 管理你的节点列表\n' +
        '• 🔗 获取订阅链接\n\n' +
        '直接发送节点链接即可添加，支持批量添加。\n\n' +
        '发送 /help 查看完整命令列表\n' +
        '发送 /menu 打开快捷菜单';

    await sendTelegramMessage(chatId, message, env);
}

/**
 * 处理 /help 命令
 */
async function handleHelpCommand(chatId, env, requestCache = null) {
    const settings = requestCache ? await getCachedSettings(env, requestCache) : {};
    const aiConfigured = resolveTelegramOpsConfig(settings, env).ai.configured;
    const legacy =
        '\n\n<blockquote expandable>📖 <b>旧指令（仍可用）</b>\n' +
        '/list 选择列表 · /stats 统计 · /info [序号] 详情 · /search [词] 搜索\n' +
        '/enable /disable [序号] 启停 · /rename [序号] [名] · /delete [序号]\n' +
        '/groups [node|sub] 分组 · /grename [旧组] [新组] · /bind 绑定订阅组\n' +
        '/sort [类型] 排序 · /dup 去重 · /copy [序号] 复制链接 · /export 导出\n' +
        '序号支持：1 | 1,3,5 | all（旧指令序号为订阅+节点混排，新指令按类型编号）</blockquote>';
    await sendTelegramMessage(chatId, buildOpsHelpText(aiConfigured) + legacy, env, {
        requestCache,
        reply_markup: buildHelpKeyboard(),
    });
}

/** /list 选择器：节点/机场分开看，不混排。 */
async function handleListTypeSelector(chatId, env, messageId = null, requestCache = null) {
    const text =
        '📋 <b>请选择列表类型</b>\n━━━━━━━━━━━━━━\n' +
        '🚀 节点列表：手动节点\n📡 机场列表：订阅源\n\n' +
        '也可以直接用 /nodes、/subs、/profiles（卡片列表，每页 6 个）。';
    const keyboard = {
        inline_keyboard: [
            [
                { text: '🚀 节点列表', callback_data: 'cmd_list_node' },
                { text: '📡 机场列表', callback_data: 'cmd_list_sub' },
            ],
            [{ text: '🏠 菜单', callback_data: 'cmd_menu' }],
        ],
    };
    if (messageId) {
        await editTelegramMessage(chatId, messageId, text, env, { requestCache, reply_markup: keyboard });
    } else {
        await sendTelegramMessage(chatId, text, env, { requestCache, reply_markup: keyboard });
    }
}

async function handleMenuCommand(chatId, env, messageId = null, requestCache = null, userId = null, request = null) {
    const cache = requestCache || createRequestCache();
    let text = '🏠 <b>MiSub 运维菜单</b>\n━━━━━━━━━━━━━━';
    let rows = [];
    try {
        const ctx = await buildOpsCtx(env, cache, chatId, userId, request);
        const result = buildMenuResult(ctx);
        text = result.text;
        rows = result.reply_markup.inline_keyboard;
    } catch (error) {
        console.error('[Telegram] menu build failed:', error?.message || error);
    }
    rows = [
        ...rows,
        [
            { text: '📁 分组管理', callback_data: 'gmls_node' },
            { text: '🔗 绑定', callback_data: 'cmd_bind' },
            { text: '📋 旧列表', callback_data: 'cmd_list_node' },
        ],
        [
            { text: '✅ 全启用', callback_data: 'cmd_enable_all' },
            { text: '⛔ 全禁用', callback_data: 'cmd_disable_all' },
            { text: '🗑️ 清空', callback_data: 'confirm_delete_all' },
        ],
    ];
    const keyboard = { inline_keyboard: rows };
    if (messageId) {
        await editTelegramMessage(chatId, messageId, text, env, { requestCache: cache, reply_markup: keyboard });
    } else {
        await sendTelegramMessage(chatId, text, env, { requestCache: cache, reply_markup: keyboard });
    }
}

/**
 * 处理 /list node|sub 命令与旧列表回调（grp_ 分组、list_page_ 分页）。
 *
 * 文案复用 telegram-ops 的卡片列表（buildListResult）：列表服务器地址
 * 强制 spoiler 打码、不露链接原文与原始 ID；这里只负责旧回调格式的
 * 按钮——分页 list_page_<type>_<0起页码>_<分组编码>（all/none/g<序号>，
 * 与 list_page_ 解析及 resolveGroupCallbackName 往返），编号按钮
 * node_action_<node|sub>_<该类型内序号>（详情回调按类型内序号取项，
 * 分组过滤时也要映射回去，不能用分组内序号）。
 *
 * @param {number} page 0 起页码（旧调用点口径；卡片层是 1 起，内部转换）
 * @param {string} type 'node' | 'sub' | 'all'
 * @param {string|null} groupFilter null = 全部，'__none__' = 未分组，其余为分组名
 */
async function handleListCommand(
    chatId,
    userId,
    env,
    page = 0,
    type = 'all',
    messageId = null,
    requestCache = null,
    groupFilter = null
) {
    const cache = requestCache || createRequestCache();
    const kind = ['node', 'sub', 'all'].includes(type) ? type : 'all';
    try {
        const allNodes = await getUserNodes(userId, env);
        const isSub = (item) => /^https?:\/\//i.test(item?.url || '');
        const typedPool =
            kind === 'sub'
                ? allNodes.filter(isSub)
                : kind === 'node'
                  ? allNodes.filter((item) => !isSub(item))
                  : allNodes;
        const pool =
            groupFilter === '__none__'
                ? typedPool.filter((item) => !(item.group || '').trim())
                : groupFilter
                  ? typedPool.filter((item) => (item.group || '').trim() === groupFilter)
                  : typedPool;

        const totalPages = Math.max(1, Math.ceil(pool.length / CARD_PAGE_SIZE));
        const requested = Number.isFinite(Number(page)) ? Math.trunc(Number(page)) : 0;
        const currentPage = Math.min(Math.max(0, requested), totalPages - 1);
        const offset = currentPage * CARD_PAGE_SIZE;
        const slice = pool.slice(offset, offset + CARD_PAGE_SIZE);

        let text;
        if (pool.length === 0 && groupFilter) {
            const label = kind === 'sub' ? '机场订阅' : kind === 'node' ? '节点' : '资源';
            const scope =
                groupFilter === '__none__'
                    ? '未分组里'
                    : `分组「${escapeHtml(groupFilter)}」里`;
            text = `📋 <b>暂无${label}</b>\n━━━━━━━━━━━━━━\n${scope}还没有${label}，点下面按钮换个分组看看。`;
        } else {
            const settings = await getCachedSettings(env, cache);
            text = buildListResult(
                { subscriptions: allNodes, profiles: [], settings },
                kind,
                currentPage + 1,
                groupFilter
            ).text;
        }

        const rows = [];
        if (slice.length) {
            rows.push(
                slice.map((item, i) => {
                    const itemKind = isSub(item) ? 'sub' : 'node';
                    const kindPool = allNodes.filter((entry) =>
                        itemKind === 'sub' ? isSub(entry) : !isSub(entry)
                    );
                    return {
                        text: `${offset + i + 1}`,
                        callback_data: `node_action_${itemKind}_${kindPool.indexOf(item)}`,
                    };
                })
            );
        }
        if (totalPages > 1) {
            const groupCode =
                groupFilter === '__none__'
                    ? 'none'
                    : groupFilter
                      ? `g${Math.max(
                            0,
                            sortedGroupEntries(typedPool).findIndex(
                                ([name]) => name === groupFilter
                            )
                        )}`
                      : 'all';
            const nav = [];
            if (currentPage > 0) {
                nav.push({
                    text: '⬅️ 上一页',
                    callback_data: `list_page_${kind}_${currentPage - 1}_${groupCode}`,
                });
            }
            nav.push({ text: `${currentPage + 1}/${totalPages}`, callback_data: 'noop' });
            if (currentPage < totalPages - 1) {
                nav.push({
                    text: '下一页 ➡️',
                    callback_data: `list_page_${kind}_${currentPage + 1}_${groupCode}`,
                });
            }
            rows.push(nav);
        }
        rows.push(
            kind === 'all'
                ? [{ text: '🏠 菜单', callback_data: 'cmd_menu' }]
                : [
                      { text: '🔙 返回分组', callback_data: `cmd_list_${kind}` },
                      { text: '🏠 菜单', callback_data: 'cmd_menu' },
                  ]
        );
        const keyboard = { inline_keyboard: rows };
        if (messageId) {
            await editTelegramMessage(chatId, messageId, text, env, {
                requestCache: cache,
                reply_markup: keyboard,
            });
        } else {
            await sendTelegramMessage(chatId, text, env, {
                requestCache: cache,
                reply_markup: keyboard,
            });
        }
    } catch (error) {
        console.error('[Telegram Push] List command failed:', error?.message || error);
        await sendTelegramMessage(
            chatId,
            `❌ 获取列表失败：${escapeHtml(String(error?.message || '未知错误').slice(0, 120))}`,
            env,
            { requestCache: cache }
        ).catch(() => {});
    }
}

/**
 * 处理 /stats 命令（及菜单 cmd_stats 回调）。
 * 复用 telegram-ops 状态卡片（buildStatusText），再补旧版的节点协议分布；
 * 不露链接原文与原始 ID。
 */
async function handleStatsCommand(chatId, userId, env, requestCache = null) {
    const cache = requestCache || createRequestCache();
    try {
        const userNodes = await getUserNodes(userId, env);
        const profiles = await getCachedProfiles(env, cache);
        let text = buildStatusText({ subscriptions: userNodes, profiles });

        const protocolCounts = new Map();
        userNodes.forEach((item) => {
            if (/^https?:\/\//i.test(item?.url || '')) return;
            const raw = String(item?.url || '')
                .split('://')[0]
                .toUpperCase();
            const protocol = /^[A-Z0-9][A-Z0-9+-]*$/.test(raw) ? raw : '其他';
            protocolCounts.set(protocol, (protocolCounts.get(protocol) || 0) + 1);
        });
        if (protocolCounts.size > 0) {
            text +=
                '\n\n<b>节点协议分布</b>\n' +
                [...protocolCounts.entries()]
                    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                    .map(([protocol, count]) => `• ${escapeHtml(protocol)}：${count}`)
                    .join('\n');
        }

        await sendTelegramMessage(chatId, text, env, {
            requestCache: cache,
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '🚀 节点列表', callback_data: 'cmd_list_node' },
                        { text: '📡 机场列表', callback_data: 'cmd_list_sub' },
                        { text: '🏠 菜单', callback_data: 'cmd_menu' },
                    ],
                ],
            },
        });
    } catch (error) {
        console.error('[Telegram Push] Stats command failed:', error?.message || error);
        await sendTelegramMessage(
            chatId,
            `❌ 获取统计失败：${escapeHtml(String(error?.message || '未知错误').slice(0, 120))}`,
            env,
            { requestCache: cache }
        ).catch(() => {});
    }
}

/**
 * 处理 /delete 命令
 */
async function handleDeleteCommand(chatId, userId, args, env) {
    try {
        const target = parseTargetArgs(args);

        if (target.type === 'none') {
            await sendTelegramMessage(
                chatId,
                '❌ <b>请指定要删除的节点</b>\n\n' +
                    '用法：\n' +
                    '/delete 1 - 删除第1个\n' +
                    '/delete 1,3,5 - 删除多个\n' +
                    '/delete all - 删除全部',
                env
            );
            return;
        }

        const { allSubscriptions, userNodes, indexMapping, storageAdapter } =
            await getNodesWithMapping(userId, env);

        if (userNodes.length === 0) {
            await sendTelegramMessage(chatId, '📋 暂无可删除的节点', env);
            return;
        }

        let indicesToDelete = [];

        if (target.type === 'all') {
            indicesToDelete = indexMapping;
        } else if (target.type === 'index') {
            for (const idx of target.values) {
                if (idx >= 0 && idx < userNodes.length) {
                    indicesToDelete.push(indexMapping[idx]);
                }
            }
        } else if (target.type === 'id') {
            for (const id of target.values) {
                const foundIdx = allSubscriptions.findIndex((s) => s.id === id);
                if (foundIdx !== -1 && indexMapping.includes(foundIdx)) {
                    indicesToDelete.push(foundIdx);
                }
            }
        }

        if (indicesToDelete.length === 0) {
            await sendTelegramMessage(chatId, '❌ 未找到指定的节点', env);
            return;
        }

        // 收集要删除的 ID
        const deletedIds = [];
        for (const idx of indicesToDelete) {
            if (allSubscriptions[idx]) {
                deletedIds.push(allSubscriptions[idx].id);
            }
        }

        // 删除节点（从后往前删除以保持索引正确）
        indicesToDelete.sort((a, b) => b - a);
        const deletedNames = [];
        for (const idx of indicesToDelete) {
            deletedNames.push(allSubscriptions[idx].name);
            allSubscriptions.splice(idx, 1);
        }

        await storageAdapter.putAllSubscriptions(allSubscriptions);

        // 3. 清理订阅组中的引用
        try {
            const profiles = await storageAdapter.getAllProfiles();
            if (profiles.length > 0) {
                let profilesUpdated = false;
                const idsToRemove = new Set(deletedIds);

                profiles.forEach((profile) => {
                    // 清理 manualNodes
                    if (Array.isArray(profile.manualNodes)) {
                        const prevLen = profile.manualNodes.length;
                        profile.manualNodes = profile.manualNodes.filter(
                            (id) => !idsToRemove.has(id)
                        );
                        if (profile.manualNodes.length !== prevLen) profilesUpdated = true;
                    }
                    // 清理 subscriptions
                    if (Array.isArray(profile.subscriptions)) {
                        const prevLen = profile.subscriptions.length;
                        profile.subscriptions = profile.subscriptions.filter(
                            (id) => !idsToRemove.has(id)
                        );
                        if (profile.subscriptions.length !== prevLen) profilesUpdated = true;
                    }
                });

                if (profilesUpdated) {
                    await storageAdapter.putAllProfiles(profiles);
                    console.info(
                        `[Telegram Push] Cleaned up ${deletedIds.length} node references from profiles`
                    );
                }
            }
        } catch (cleanupError) {
            console.error('[Telegram Push] Cleanup profiles error:', cleanupError);
        }

        let message = `✅ <b>已删除 ${deletedNames.length} 个节点</b>\n\n`;
        if (deletedNames.length <= 5) {
            deletedNames.reverse().forEach((name) => {
                message += `• ${name}\n`;
            });
        }

        await sendTelegramMessage(chatId, message, env);
        console.info(`[Telegram Push] User ${userId} deleted ${deletedNames.length} nodes`);
    } catch (error) {
        console.error('[Telegram Push] Delete command failed:', error);
        await sendTelegramMessage(chatId, `❌ 删除失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /enable 命令
 */
async function handleEnableCommand(chatId, userId, args, env) {
    await handleToggleCommand(chatId, userId, args, env, true);
}

/**
 * 处理 /disable 命令
 */
async function handleDisableCommand(chatId, userId, args, env) {
    await handleToggleCommand(chatId, userId, args, env, false);
}

/**
 * 切换节点启用状态
 */
async function handleToggleCommand(chatId, userId, args, env, enable) {
    try {
        const target = parseTargetArgs(args);
        const action = enable ? '启用' : '禁用';
        const icon = enable ? '✅' : '⛔';

        if (target.type === 'none') {
            await sendTelegramMessage(
                chatId,
                `❌ <b>请指定要${action}的节点</b>\n\n` +
                    `用法：\n` +
                    `/${enable ? 'enable' : 'disable'} 1 - ${action}第1个\n` +
                    `/${enable ? 'enable' : 'disable'} 1,3,5 - ${action}多个\n` +
                    `/${enable ? 'enable' : 'disable'} all - ${action}全部`,
                env
            );
            return;
        }

        const { allSubscriptions, userNodes, indexMapping, storageAdapter } =
            await getNodesWithMapping(userId, env);

        if (userNodes.length === 0) {
            await sendTelegramMessage(chatId, `📋 暂无可${action}的节点`, env);
            return;
        }

        let indicesToToggle = [];

        if (target.type === 'all') {
            indicesToToggle = [...indexMapping];
        } else if (target.type === 'index') {
            for (const idx of target.values) {
                if (idx >= 0 && idx < userNodes.length) {
                    indicesToToggle.push(indexMapping[idx]);
                }
            }
        }

        if (indicesToToggle.length === 0) {
            await sendTelegramMessage(chatId, '❌ 未找到指定的节点', env);
            return;
        }

        const toggledNames = [];
        for (const idx of indicesToToggle) {
            allSubscriptions[idx].enabled = enable;
            toggledNames.push(allSubscriptions[idx].name);
        }

        await storageAdapter.putAllSubscriptions(allSubscriptions);

        let message = `${icon} <b>已${action} ${toggledNames.length} 个节点</b>\n\n`;
        if (toggledNames.length <= 5) {
            toggledNames.forEach((name) => {
                message += `• ${name}\n`;
            });
        }

        await sendTelegramMessage(chatId, message, env);
    } catch (error) {
        console.error(`[Telegram Push] Toggle command failed:`, error);
        await sendTelegramMessage(
            chatId,
            `❌ ${enable ? '启用' : '禁用'}失败: ${escapeHtml(error.message)}`,
            env
        );
    }
}

/**
 * 处理 /search 命令
 */
async function handleSearchCommand(chatId, userId, args, env) {
    try {
        const keyword = args.join(' ').trim();

        if (!keyword) {
            await sendTelegramMessage(
                chatId,
                '🔍 <b>搜索节点</b>\n\n' +
                    '用法：/search <关键词>\n\n' +
                    '示例：\n' +
                    '/search 香港\n' +
                    '/search vmess\n' +
                    '/search HK',
                env
            );
            return;
        }

        const userNodes = await getUserNodes(userId, env);
        const lowerKeyword = keyword.toLowerCase();

        const results = userNodes.filter((node, idx) => {
            const protocol = node.url.split('://')[0].toLowerCase();
            return (
                node.name.toLowerCase().includes(lowerKeyword) || protocol.includes(lowerKeyword)
            );
        });

        if (results.length === 0) {
            await sendTelegramMessage(chatId, `🔍 未找到包含 "<b>${escapeHtml(keyword)}</b>" 的节点`, env);
            return;
        }

        let message = `🔍 <b>搜索结果</b>：${results.length} 个\n\n`;

        results.slice(0, 10).forEach((node, i) => {
            const protocol = node.url.split('://')[0].toUpperCase();
            const status = node.enabled ? '✅' : '⛔';
            const originalIdx = userNodes.indexOf(node) + 1;
            message += `<b>${originalIdx}. ${escapeHtml(maskEmbeddedHosts(node.name || '未命名', [nodeEndpoint(node.url)?.server]))}</b>\n${status} <code>${escapeHtml(protocol)}</code>\n\n`;
        });

        if (results.length > 10) {
            message += `\n... 还有 ${results.length - 10} 个结果`;
        }

        await sendTelegramMessage(chatId, message, env);
    } catch (error) {
        console.error('[Telegram Push] Search command failed:', error);
        await sendTelegramMessage(chatId, `❌ 搜索失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /sub 命令 - 获取订阅链接（委托运维层：全部订阅组、正确链接格式、打码、二维码按钮。
 * 旧实现拼 /sub/{id} 是错的，且只列公开组。）
 */
async function handleSubCommand(chatId, args, env, request, requestCache = null, userId = null) {
    const cache = requestCache || createRequestCache();
    const ctx = await buildOpsCtx(env, cache, chatId, userId, request);
    const result = await handleOpsCommand(ctx, parseOpsCommand(`/sub ${args.join(' ')}`.trim()));
    await sendOpsResult(chatId, result, env, cache);
}

/**
 * 处理 /rename 命令
 */
async function handleRenameCommand(chatId, userId, args, env) {
    try {
        if (args.length < 2) {
            await sendTelegramMessage(
                chatId,
                '✏️ <b>重命名节点</b>\n\n' +
                    '用法：/rename [序号] [新名称]\n\n' +
                    '示例：/rename 1 香港节点01',
                env
            );
            return;
        }

        const idx = parseInt(args[0]) - 1;
        const newName = args.slice(1).join(' ').trim();

        if (isNaN(idx) || idx < 0) {
            await sendTelegramMessage(chatId, '❌ 请输入有效的序号', env);
            return;
        }

        if (!newName) {
            await sendTelegramMessage(chatId, '❌ 请输入新名称', env);
            return;
        }

        const { allSubscriptions, userNodes, indexMapping, storageAdapter } =
            await getNodesWithMapping(userId, env);

        if (idx >= userNodes.length) {
            await sendTelegramMessage(
                chatId,
                `❌ 序号超出范围（共 ${userNodes.length} 个节点）`,
                env
            );
            return;
        }

        const allIdx = indexMapping[idx];
        const oldName = allSubscriptions[allIdx].name;
        allSubscriptions[allIdx].name = newName;

        await storageAdapter.putAllSubscriptions(allSubscriptions);

        await sendTelegramMessage(
            chatId,
            `✅ 重命名成功：${escapeHtml(oldName)} → ${escapeHtml(newName)}`,
            env
        );
    } catch (error) {
        console.error('[Telegram Push] Rename command failed:', error);
        await sendTelegramMessage(chatId, `❌ 重命名失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /info 命令 - 节点详情
 */
async function handleInfoCommand(chatId, userId, args, env) {
    try {
        if (args.length === 0) {
            await sendTelegramMessage(
                chatId,
                '📄 <b>查看节点详情</b>\n\n' + '用法：/info <序号>\n' + '示例：/info 1',
                env
            );
            return;
        }

        const idx = parseInt(args[0]) - 1;
        if (isNaN(idx) || idx < 0) {
            await sendTelegramMessage(chatId, '❌ 请输入有效的序号', env);
            return;
        }

        const userNodes = await getUserNodes(userId, env);

        if (idx >= userNodes.length) {
            await sendTelegramMessage(
                chatId,
                `❌ 序号超出范围（共 ${userNodes.length} 个节点）`,
                env
            );
            return;
        }

        const node = userNodes[idx];
        const protocol = node.url.split('://')[0].toUpperCase();
        const status = node.enabled ? '✅ 启用' : '⛔ 禁用';
        const createdAt = node.created_at
            ? new Date(node.created_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
            : '未知';

        // 脱敏显示服务器地址：解析 host:port 后打码（hk***.com:443），
        // 绝不截断链接原文——那会露 UUID/密码片段。
        const endpoint = nodeEndpoint(node.url);
        const serverInfo = endpoint?.server ? maskedEndpointLabel(endpoint) : '未解析';

        const cfg = await getTelegramPushConfig(env);
        let message = `📄 <b>详情 #${idx + 1} · ${escapeHtml(node.name || '未命名')}</b>\n━━━━━━━━━━━━━━\n`;
        message += `协议：<code>${escapeHtml(protocol)}</code>\n`;
        message += `状态：${status}\n`;
        message += `服务器：${spoiler(serverInfo, cfg.spoiler_sensitive !== false)}\n`;
        message += `<blockquote expandable>ID：${escapeHtml(node.id || '')}\n添加：${escapeHtml(createdAt)}</blockquote>`;

        // 操作按钮：回调序号按类型过滤列表（与列表详情一致），不能用混排序号
        const isSubItem = /^https?:\/\//i.test(node.url || '');
        const typedList = userNodes.filter((n) =>
            isSubItem ? /^https?:\/\//i.test(n.url || '') : !/^https?:\/\//i.test(n.url || '')
        );
        const typedIdx = typedList.findIndex((n) => n.id === node.id);
        const kind = isSubItem ? 'sub' : 'node';
        const keyboard = {
            inline_keyboard: [
                [
                    { text: '📋 复制链接', callback_data: `copy_${kind}_${typedIdx}` },
                    {
                        text: node.enabled ? '⛔ 禁用' : '✅ 启用',
                        callback_data: `toggle_${kind}_${typedIdx}`,
                    },
                ],
                [
                    { text: '✏️ 重命名', callback_data: `prompt_rename_${kind}_${typedIdx}` },
                    { text: '🗑️ 删除', callback_data: `confirm_delete_${kind}_${typedIdx}` },
                ],
            ],
        };

        await sendTelegramMessage(chatId, message, env, { reply_markup: keyboard });
    } catch (error) {
        console.error('[Telegram Push] Info command failed:', error);
        await sendTelegramMessage(chatId, `❌ 获取详情失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /copy 命令 - 复制节点链接
 */
async function handleCopyCommand(chatId, userId, args, env) {
    try {
        const target = parseTargetArgs(args);

        if (target.type === 'none') {
            await sendTelegramMessage(
                chatId,
                '📋 <b>复制节点链接</b>\n\n' +
                    '用法：/copy <序号>\n' +
                    '示例：/copy 1\n' +
                    '示例：/copy 1,2,3',
                env
            );
            return;
        }

        const userNodes = await getUserNodes(userId, env);

        if (userNodes.length === 0) {
            await sendTelegramMessage(chatId, '📋 暂无节点', env);
            return;
        }

        let indicesToCopy = [];

        if (target.type === 'all') {
            indicesToCopy = userNodes.map((_, i) => i);
        } else if (target.type === 'index') {
            indicesToCopy = target.values.filter((idx) => idx >= 0 && idx < userNodes.length);
        }

        if (indicesToCopy.length === 0) {
            await sendTelegramMessage(chatId, '❌ 未找到指定的节点', env);
            return;
        }

        // 生成链接文本
        const links = indicesToCopy.map((idx) => userNodes[idx].url).join('\n');

        if (indicesToCopy.length === 1) {
            const node = userNodes[indicesToCopy[0]];
            await sendTelegramMessage(
                chatId,
                `📋 <b>${escapeHtml(node.name || '未命名')}</b>\n\n${spoiler(node.url, (await getTelegramPushConfig(env)).spoiler_sensitive !== false)}\n\n点开打码区域可复制`,
                env
            );
        } else {
            await sendTelegramMessage(
                chatId,
                `📋 <b>已复制 ${indicesToCopy.length} 个节点链接</b>\n\n${spoiler(links, (await getTelegramPushConfig(env)).spoiler_sensitive !== false)}`,
                env
            );
        }
    } catch (error) {
        console.error('[Telegram Push] Copy command failed:', error);
        await sendTelegramMessage(chatId, `❌ 复制失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /export 命令 - 导出节点
 */
async function handleExportCommand(chatId, userId, args, env) {
    try {
        const userNodes = await getUserNodes(userId, env);

        if (userNodes.length === 0) {
            await sendTelegramMessage(chatId, '📦 暂无可导出的节点', env);
            return;
        }

        const format = args[0]?.toLowerCase() || 'base64';

        let content = '';
        let formatName = '';

        switch (format) {
            case 'url':
            case 'raw':
                // 原始链接格式
                content = userNodes.map((n) => n.url).join('\n');
                formatName = '原始链接';
                break;

            case 'base64':
            default:
                // Base64 格式
                const urls = userNodes.map((n) => n.url).join('\n');
                content = btoa(unescape(encodeURIComponent(urls)));
                formatName = 'Base64';
                break;
        }

        // 一律文件发送（小内容也走文件），消息里只发摘要卡片，
        // 不再把 Base64/链接一大坨甩进聊天记录。
        const now = new Date();
        const stamp =
            now.toISOString().slice(0, 10).replace(/-/g, '') +
            '-' +
            now.toISOString().slice(11, 19).replace(/:/g, '');
        const formatSlug = formatName === 'Base64' ? 'base64' : 'urls';
        const filename = `misub-export-${stamp}-${formatSlug}.txt`;
        const summary =
            `📦 <b>导出节点</b>\n━━━━━━━━━━━━━━\n` +
            `格式：${formatName}\n` +
            `节点：${userNodes.length} 个\n` +
            `文件：${filename}\n\n` +
            '💡 /export - Base64（默认）\n/export url - 原始链接';
        const sent = await sendTelegramDocument(
            chatId,
            {
                content,
                filename,
                type: 'text/plain',
                caption: `📦 导出节点 · 格式 ${formatName} · ${userNodes.length} 个`,
            },
            env
        );
        if (!sent?.ok) {
            await sendTelegramMessage(
                chatId,
                `❌ 导出文件发送失败：${escapeHtml(sent?.error || '未知错误')}`,
                env
            );
            return;
        }
        await sendTelegramMessage(chatId, summary, env);
    } catch (error) {
        console.error('[Telegram Push] Export command failed:', error);
        await sendTelegramMessage(chatId, `❌ 导出失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /import 命令 - 导入节点
 */
async function handleImportCommand(chatId, userId, args, env) {
    try {
        if (args.length === 0) {
            await sendTelegramMessage(
                chatId,
                '📥 <b>导入节点</b>\n\n' +
                    '用法：/import <Base64 或订阅链接>\n\n' +
                    '支持：\n' +
                    '• Base64 编码的节点\n' +
                    '• 订阅链接（http/https）\n\n' +
                    '示例：\n' +
                    '/import c3M6Ly9...\n' +
                    '/import https://example.com/sub',
                env
            );
            return;
        }

        const input = args.join(' ').trim();
        let nodeUrls = [];

        // 判断是订阅链接还是 Base64
        if (input.startsWith('http://') || input.startsWith('https://')) {
            // 获取订阅内容
            await sendTelegramMessage(chatId, '⏳ 正在获取订阅内容...', env);

            try {
                const response = await fetch(input, {
                    method: 'GET',
                    headers: {
                        'User-Agent': 'v2rayN/7.23',
                        Accept: '*/*',
                    },
                });

                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }

                const content = await response.text();

                // 尝试 Base64 解码
                try {
                    const decoded = decodeURIComponent(escape(atob(content.trim())));
                    nodeUrls = extractNodeUrls(decoded);
                } catch {
                    // 直接尝试提取
                    nodeUrls = extractNodeUrls(content);
                }
            } catch (fetchError) {
                await sendTelegramMessage(chatId, `❌ 获取订阅失败: ${escapeHtml(fetchError.message)}`, env);
                return;
            }
        } else {
            // 尝试 Base64 解码
            try {
                const decoded = decodeURIComponent(escape(atob(input)));
                nodeUrls = extractNodeUrls(decoded);
            } catch {
                // 直接尝试提取
                nodeUrls = extractNodeUrls(input);
            }
        }

        if (nodeUrls.length === 0) {
            await sendTelegramMessage(chatId, '❌ 未识别到有效的节点链接', env);
            return;
        }

        // 添加节点
        const storageAdapter = await getStorageAdapter(env);
        const allSubscriptions = await storageAdapter.getAllSubscriptions();

        const addedNodes = [];
        for (const url of nodeUrls) {
            const node = {
                id: generateId(),
                name: extractNodeName(url),
                url: url,
                enabled: true,
                source: 'telegram',
                telegram_user_id: userId,
                created_at: new Date().toISOString(),
            };
            allSubscriptions.unshift(node);
            addedNodes.push(node);
        }

        await storageAdapter.putAllSubscriptions(allSubscriptions); // D1 逐行存储，不能写 legacy main 行

        await sendTelegramMessage(
            chatId,
            `✅ <b>导入成功</b>\n\n成功导入 ${addedNodes.length} 个节点\n\n发送 /list 查看列表`,
            env
        );

        console.info(`[Telegram Push] User ${userId} imported ${addedNodes.length} nodes`);
    } catch (error) {
        console.error('[Telegram Push] Import command failed:', error);
        await sendTelegramMessage(chatId, `❌ 导入失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /sort 命令 - 节点排序
 */
async function handleSortCommand(chatId, userId, args, env) {
    try {
        const sortType = args[0]?.toLowerCase() || '';

        if (!sortType || !['name', 'protocol', 'time', 'status'].includes(sortType)) {
            await sendTelegramMessage(
                chatId,
                '🔄 <b>节点排序</b>\n\n' +
                    '用法：/sort <类型>\n\n' +
                    '类型：\n' +
                    '• name - 按名称排序\n' +
                    '• protocol - 按协议排序\n' +
                    '• time - 按时间排序\n' +
                    '• status - 按状态排序',
                env
            );
            return;
        }

        const { allSubscriptions, userNodes, indexMapping, storageAdapter } =
            await getNodesWithMapping(userId, env);

        if (userNodes.length === 0) {
            await sendTelegramMessage(chatId, '📋 暂无可排序的节点', env);
            return;
        }

        // 创建排序映射
        const sortedIndices = [...Array(userNodes.length).keys()];

        switch (sortType) {
            case 'name':
                sortedIndices.sort((a, b) =>
                    userNodes[a].name.localeCompare(userNodes[b].name, 'zh-CN')
                );
                break;
            case 'protocol':
                sortedIndices.sort((a, b) => {
                    const pa = userNodes[a].url.split('://')[0];
                    const pb = userNodes[b].url.split('://')[0];
                    return pa.localeCompare(pb);
                });
                break;
            case 'time':
                sortedIndices.sort((a, b) => {
                    const ta = new Date(userNodes[a].created_at || 0).getTime();
                    const tb = new Date(userNodes[b].created_at || 0).getTime();
                    return tb - ta; // 新的在前
                });
                break;
            case 'status':
                sortedIndices.sort((a, b) => {
                    return (userNodes[b].enabled ? 1 : 0) - (userNodes[a].enabled ? 1 : 0);
                });
                break;
        }

        // 重新排列节点
        const sortedNodes = sortedIndices.map((i) => userNodes[i]);

        // 从 allSubscriptions 中移除用户节点
        const indicesToRemove = [...indexMapping].sort((a, b) => b - a);
        for (const idx of indicesToRemove) {
            allSubscriptions.splice(idx, 1);
        }

        // 将排序后的节点添加回去
        allSubscriptions.unshift(...sortedNodes);

        await storageAdapter.putAllSubscriptions(allSubscriptions);

        const sortNames = { name: '名称', protocol: '协议', time: '时间', status: '状态' };
        await sendTelegramMessage(
            chatId,
            `✅ <b>排序完成</b>\n\n已按${sortNames[sortType]}排序 ${userNodes.length} 个节点`,
            env
        );
    } catch (error) {
        console.error('[Telegram Push] Sort command failed:', error);
        await sendTelegramMessage(chatId, `❌ 排序失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /dup 命令 - 去重检测
 */
async function handleDupCommand(chatId, userId, args, env) {
    try {
        const action = args[0]?.toLowerCase() || '';

        const { allSubscriptions, userNodes, indexMapping, storageAdapter } =
            await getNodesWithMapping(userId, env);

        if (userNodes.length === 0) {
            await sendTelegramMessage(chatId, '📋 暂无节点', env);
            return;
        }

        // 检测重复（基于 URL）
        const urlMap = new Map();
        const duplicates = [];

        userNodes.forEach((node, idx) => {
            const url = node.url;
            if (urlMap.has(url)) {
                duplicates.push({ idx, node, originalIdx: urlMap.get(url) });
            } else {
                urlMap.set(url, idx);
            }
        });

        if (duplicates.length === 0) {
            await sendTelegramMessage(
                chatId,
                '✅ <b>未发现重复节点</b>\n\n所有节点链接都是唯一的',
                env
            );
            return;
        }

        if (action === 'clean' || action === 'remove') {
            // 自动清理重复
            const indicesToDelete = duplicates
                .map((d) => indexMapping[d.idx])
                .sort((a, b) => b - a);

            for (const idx of indicesToDelete) {
                allSubscriptions.splice(idx, 1);
            }

            await storageAdapter.putAllSubscriptions(allSubscriptions);

            await sendTelegramMessage(
                chatId,
                `✅ <b>去重完成</b>\n\n已删除 ${duplicates.length} 个重复节点`,
                env
            );
        } else {
            // 显示重复信息
            let message = `🔍 <b>发现 ${duplicates.length} 个重复节点</b>\n\n`;

            duplicates.slice(0, 5).forEach(({ idx, node, originalIdx }) => {
                message += `• #${idx + 1} 与 #${originalIdx + 1} 重复\n`;
                message += `  ${escapeHtml(node.name || '未命名')}\n`;
            });

            if (duplicates.length > 5) {
                message += `\n... 还有 ${duplicates.length - 5} 个重复`;
            }

            message += '\n\n发送 /dup clean 自动清理重复';

            const keyboard = {
                inline_keyboard: [[{ text: '🗑️ 清理重复节点', callback_data: 'cmd_dup_clean' }]],
            };

            await sendTelegramMessage(chatId, message, env, { reply_markup: keyboard });
        }
    } catch (error) {
        console.error('[Telegram Push] Dup command failed:', error);
        await sendTelegramMessage(chatId, `❌ 去重检测失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理 /bind 命令 - 绑定默认订阅组
 */
async function handleBindCommand(chatId, userId, args, env, requestCache = null) {
    try {
        const cache = requestCache || createRequestCache();
        const profiles = await getCachedProfiles(env, cache);
        const settings = await getCachedSettings(env, cache);
        const config = settings.telegram_push_config || {};

        // 没有参数时列出订阅组
        if (args.length === 0) {
            if (profiles.length === 0) {
                await sendTelegramMessage(chatId, '📋 暂无订阅组\n\n请在 Web 界面创建', env, {
                    requestCache,
                });
                return;
            }

            let message = '🔗 <b>绑定订阅组</b>\n\n';
            message += '当前绑定: ';

            const currentProfileId = getUserBoundProfileId(config, userId);
            if (currentProfileId) {
                const current = profiles.find((p) => p.id === currentProfileId);
                message += current ? `<b>${escapeHtml(current.name || '未命名')}</b>` : '(已失效)';
            } else {
                message += '无';
            }

            message += '\n\n可用订阅组:\n';
            profiles.forEach((p, i) => {
                const isCurrent = p.id === currentProfileId;
                message += `${isCurrent ? '✅' : ''} ${i + 1}. ${escapeHtml(p.name || '未命名')}\n`;
            });
            message += '\n用法: /bind [序号]';

            // 生成快捷按钮
            const buttons = profiles.slice(0, 6).map((p, i) => ({
                text: `${i + 1}. ${p.name.substring(0, 8)}`,
                callback_data: `bind_profile_${p.id}`,
            }));

            const keyboard = {
                inline_keyboard: [
                    buttons.slice(0, 3),
                    buttons.slice(3, 6),
                    [{ text: '❌ 解除绑定', callback_data: 'unbind_profile' }],
                ].filter((row) => row.length > 0),
            };

            await sendTelegramMessage(chatId, message, env, {
                reply_markup: keyboard,
                requestCache,
            });
            return;
        }

        // 绑定指定订阅组
        const idx = parseInt(args[0]) - 1;
        if (isNaN(idx) || idx < 0 || idx >= profiles.length) {
            await sendTelegramMessage(chatId, '❌ 无效的序号', env, { requestCache });
            return;
        }

        const targetProfile = profiles[idx];

        // 更新配置
        setUserBoundProfileId(config, userId, targetProfile.id);
        config.auto_bind = true;
        settings.telegram_push_config = config;
        cache.settings = settings;
        await persistCachedSettings(env, cache);

        await sendTelegramMessage(
            chatId,
            `✅ <b>绑定成功</b>\n\n` +
                `已绑定到: <b>${escapeHtml(targetProfile.name || '未命名')}</b>\n\n` +
                `之后添加的节点将自动关联到此订阅组`,
            env,
            { requestCache }
        );
    } catch (error) {
        console.error('[Telegram Push] Bind command failed:', error);
        await sendTelegramMessage(chatId, `❌ 绑定失败: ${escapeHtml(error.message)}`, env, {
            requestCache,
        });
    }
}

/**
 * 处理 /unbind 命令 - 解除绑定
 */
async function handleUnbindCommand(chatId, userId, env, requestCache = null) {
    try {
        const cache = requestCache || createRequestCache();
        const settings = await getCachedSettings(env, cache);
        const config = settings.telegram_push_config || {};

        if (!getUserBoundProfileId(config, userId)) {
            await sendTelegramMessage(chatId, '馃搵 褰撳墠鏈粦瀹氫换浣曡闃呯粍', env);
            return;
        }

        setUserBoundProfileId(config, userId, '');
        settings.telegram_push_config = config;
        cache.settings = settings;
        await persistCachedSettings(env, cache);

        await sendTelegramMessage(
            chatId,
            '✅ <b>解除绑定成功</b>\n\n' + '之后添加的节点将不再自动关联订阅组',
            env
        );
    } catch (error) {
        console.error('[Telegram Push] Unbind command failed:', error);
        await sendTelegramMessage(chatId, `❌ 解除绑定失败: ${escapeHtml(error.message)}`, env);
    }
}

/**
 * 处理节点输入（核心逻辑）
 */
async function handleNodeInput(chatId, text, userId, env, requestCache = null, options = {}) {
    // 同一批导入的节点共用一个分组名（文件导入用文件名，文本导入用时间）
    const importGroupName = options.groupName || buildImportGroupName(options);
    try {
        const cache = requestCache || createRequestCache();
        const config = await getTelegramPushConfig(env, cache);

        // 检查频率限制
        const rateLimitCheck = await checkRateLimit(userId, env, config);
        if (!rateLimitCheck.allowed) {
            await sendTelegramMessage(chatId, `❌ ${rateLimitCheck.reason}`, env);
            return createJsonResponse({ ok: true });
        }

        // 1. 尝试提取节点链接 (SS, VLESS 等)
        let nodeUrls = extractNodeUrls(text);
        let importType = 'node'; // node | subscription

        // 2. 提取订阅链接（支持一条消息里多行/多个订阅链接）
        const subscriptionUrls = extractSubscriptionUrls(text).filter(
            (url) => !nodeUrls.includes(url)
        );

        if (nodeUrls.length > 0 && subscriptionUrls.length > 0) {
            // 节点与订阅混发：订阅链接优先按订阅导入，节点单独导入
            importType = 'mixed';
        } else if (nodeUrls.length === 0 && subscriptionUrls.length > 0) {
            importType = 'subscription';
        }

        if (nodeUrls.length === 0 && subscriptionUrls.length === 0) {
            await sendTelegramMessage(
                chatId,
                '❌ <b>未识别到有效的链接</b>\n\n' +
                    '支持的内容：\n' +
                    '1. 节点链接 (SS, VMess, VLESS, Hysteria, etc.)\n' +
                    '2. 订阅链接 (HTTP/HTTPS) — <b>可一条消息发多个，每行一个</b>\n\n' +
                    '发送 /help 查看使用帮助',
                env
            );
            return createJsonResponse({ ok: true });
        }

        const storageAdapter = await getCachedStorageAdapter(env, cache);
        const allSubscriptions = await getCachedSubscriptions(env, cache);

        // 3. 批量处理与去重
        // 订阅链接与节点链接一并处理：订阅（http/https）存为订阅源，节点存为手动节点，
        // 前端通过 URL 协议区分。这样「一条消息发多个订阅链接」可一次全部导入。
        const allUrls =
            importType === 'subscription'
                ? [...subscriptionUrls]
                : [...subscriptionUrls, ...nodeUrls];
        const addedNodes = [];
        const ignoredUrls = [];

        for (const url of allUrls) {
            // 去重检测
            const exists = allSubscriptions.some((sub) => sub.url === url);
            if (exists) {
                ignoredUrls.push(url);
                continue;
            }

            const isSubscription = /^https?:\/\//i.test(url);
            const defaultName = isSubscription
                ? `订阅源 ${new URL(url).hostname}`
                : extractNodeName(url);

            const node = {
                id: generateId(),
                name: defaultName,
                url: url,
                enabled: true,
                source: 'telegram',
                // 同一批导入的节点归入同一分组，便于在网页端按组管理/加入订阅组
                group: importGroupName,
                telegram_user_id: userId,
                created_at: new Date().toISOString(),
            };

            // 注意：MiSub 中订阅源也通过 KV_KEY_SUBS 存储
            // 前端通过 URL 格式区分是“手动节点”还是“订阅源”
            // 订阅源 -> type: subscription or implied by http protocol

            allSubscriptions.unshift(node);
            addedNodes.push(node);
        }

        if (addedNodes.length === 0) {
            await sendTelegramMessage(
                chatId,
                `⚠️ <b>未添加任何节点</b>\n\n` +
                    `检测到 ${ignoredUrls.length} 个重复链接，已自动忽略。`,
                env
            );
            return createJsonResponse({ ok: true });
        }

        await storageAdapter.putAllSubscriptions(allSubscriptions);

        // [Verification] Read-Your-Writes Check
        try {
            const verifySubs = await storageAdapter.getAllSubscriptions();
            const isVerified = addedNodes.every((added) =>
                verifySubs.some((s) => s.id === added.id)
            );
            if (!isVerified) {
                // KV 最终一致性下刚写入可能读不到：只警告，不把已成功的导入报成失败
                console.warn('[Telegram Push] KV read-your-writes check not yet visible');
            }
        } catch (verifyError) {
            console.warn('[Telegram Push] KV Verification check skipped:', verifyError?.message);
        }

        // 4. 自动关联到订阅组 (分类处理)
        let boundProfileName = '';
        const boundProfileId = getUserBoundProfileId(config, userId);
        if (boundProfileId) {
            const profiles = await storageAdapter.getAllProfiles();
            const targetProfile = profiles.find((p) => p.id === boundProfileId);

            if (targetProfile) {
                // 分类 ID
                const subIds = addedNodes
                    .filter((n) => /^https?:\/\//i.test(n.url))
                    .map((n) => n.id);
                const nodeIds = addedNodes
                    .filter((n) => !/^https?:\/\//i.test(n.url))
                    .map((n) => n.id);

                let updated = false;

                if (nodeIds.length > 0) {
                    targetProfile.manualNodes = targetProfile.manualNodes || [];
                    targetProfile.manualNodes.push(...nodeIds);
                    updated = true;
                }

                if (subIds.length > 0) {
                    targetProfile.subscriptions = targetProfile.subscriptions || [];
                    targetProfile.subscriptions.push(...subIds);
                    updated = true;
                }

                if (updated) {
                    await storageAdapter.putAllProfiles(profiles);
                    boundProfileName = targetProfile.name;
                }
            }
        }

        // 5. 清除节点缓存，确保 Bot 新增/关联的节点能立即出现在实际订阅输出中
        try {
            const cacheResult = await clearAllNodeCaches(storageAdapter);
            console.info(
                `[Telegram Push] Cleared ${cacheResult?.cleared ?? 0} node caches after node import`
            );
        } catch (cacheError) {
            console.warn(
                '[Telegram Push] Failed to clear node caches after node import:',
                cacheError?.message || cacheError
            );
        }

        // 6. 发送反馈消息
        let message;
        const totalIgnored = ignoredUrls.length;
        const ignoreMsg = totalIgnored > 0 ? `\n⚠️ 已跳过 ${totalIgnored} 个重复链接` : '';

        if (addedNodes.length === 1) {
            const node = addedNodes[0];
            const isSub = /^https?:\/\//i.test(node.url);
            const typeLabel = isSub ? '📡 订阅源' : '🚀 节点';

            message =
                `✅ <b>${typeLabel}添加成功！</b>\n\n` +
                `📋 信息：\n` +
                `• 名称: ${escapeHtml(node.name)}\n` +
                // 对于订阅源显示域名，对于节点显示协议
                `• 类型: ${isSub ? new URL(node.url).hostname : node.url.split('://')[0].toUpperCase()}`;

            if (boundProfileName) {
                message += `\n• 已关联: ${escapeHtml(boundProfileName)}`;
            }
            message += ignoreMsg;
            message += `\n\n💡 发送 /list 查看列表`;
        } else {
            message = `✅ <b>成功添加 ${addedNodes.length} 个项目</b>${ignoreMsg}\n\n`;
            addedNodes.slice(0, 5).forEach((node, index) => {
                const isSub = /^https?:\/\//i.test(node.url);
                const label = isSub ? '[订阅]' : `[${node.url.split('://')[0].toUpperCase()}]`;
                message += `${index + 1}. ${escapeHtml(node.name)} ${label}\n`;
            });
            if (addedNodes.length > 5) {
                message += `... 等 ${addedNodes.length} 个\n`;
            }
            if (boundProfileName) {
                message += `\n🔗 已关联到: ${escapeHtml(boundProfileName)}`;
            }
            message += `\n📋 发送 /list 查看完整列表`;
        }

        await sendTelegramMessage(chatId, message, env);
        console.info(
            `[Telegram Push] User ${userId} added ${addedNodes.length} items (Ignored ${totalIgnored})`
        );

        return createJsonResponse({ ok: true });
    } catch (error) {
        console.error('[Telegram Push] Node addition failed:', error);
        await sendTelegramMessage(
            chatId,
            `❌ <b>添加失败</b>\n\n错误: ${escapeHtml(error.message)}`,
            env
        );
        return createJsonResponse({ ok: true });
    }
}

// ==================== 命令路由 ====================

/**
 * 处理命令
 */
async function handleCommand(chatId, text, userId, env, request, requestCache = null) {
    const parts = text.split(/\s+/);
    const command = parts[0].toLowerCase().split('@')[0]; // 移除 @botname
    const args = parts.slice(1);

    switch (command) {
        case '/start':
            await handleStartCommand(chatId, env);
            break;

        case '/help':
            await handleHelpCommand(chatId, env, requestCache);
            break;

        case '/menu':
            await handleMenuCommand(chatId, env, null, requestCache, userId, request);
            break;

        case '/list':
            if (args[0]?.toLowerCase() === 'node' || args[0] === '节点') {
                await handleListCommand(chatId, userId, env, 0, 'node', null, requestCache);
            } else if (
                ['sub', 'airport', 'subscription', '订阅', '机场'].includes(args[0]?.toLowerCase())
            ) {
                await handleListCommand(chatId, userId, env, 0, 'sub', null, requestCache);
            } else {
                await handleListTypeSelector(chatId, env, null, requestCache);
            }
            break;

        case '/stats':
            await handleStatsCommand(chatId, userId, env, requestCache);
            break;

        case '/delete':
        case '/del':
        case '/rm':
            await handleDeleteCommand(chatId, userId, args, env);
            break;

        case '/enable':
        case '/on':
            await handleEnableCommand(chatId, userId, args, env);
            break;

        case '/disable':
        case '/off':
            await handleDisableCommand(chatId, userId, args, env);
            break;

        case '/search':
        case '/find':
            await handleSearchCommand(chatId, userId, args, env);
            break;

        case '/sub':
        case '/subscription':
            await handleSubCommand(chatId, args, env, request, requestCache, userId);
            break;

        case '/rename':
            await handleRenameCommand(chatId, userId, args, env);
            break;

        case '/info':
        case '/detail':
            await handleInfoCommand(chatId, userId, args, env);
            break;

        case '/copy':
        case '/cp':
            await handleCopyCommand(chatId, userId, args, env);
            break;

        case '/export':
        case '/backup':
            await handleExportCommand(chatId, userId, args, env);
            break;

        case '/import':
            await handleImportCommand(chatId, userId, args, env);
            break;

        case '/sort':
            await handleSortCommand(chatId, userId, args, env);
            break;

        case '/dup':
        case '/dedup':
            await handleDupCommand(chatId, userId, args, env);
            break;

        case '/groups':
        case '/group':
            // /groups [node|sub] 打开分组管理面板
            await handleGroupManage(
                chatId,
                userId,
                env,
                null,
                args[0] === 'sub' ? 'sub' : 'node',
                requestCache
            );
            break;

        case '/grename': {
            // /grename <旧组名> <新组名>
            const oldName = args[0];
            const newName = args.slice(1).join(' ').trim();
            if (!oldName || !newName) {
                await sendTelegramMessage(
                    chatId,
                    '✏️ <b>重命名分组</b>\n\n用法：/grename 旧组名 新组名\n\n例：/grename 导入 01 香港节点',
                    env
                );
                break;
            }
            const n = await applyGroupOperation(
                chatId,
                userId,
                env,
                'node',
                oldName,
                'rename',
                newName,
                requestCache
            );
            await sendTelegramMessage(
                chatId,
                n > 0
                    ? `✅ 已将 <b>${escapeHtml(oldName)}</b> 重命名为 <b>${escapeHtml(newName)}</b>（${n} 项）`
                    : `⚠️ 未找到分组 <b>${escapeHtml(oldName)}</b>`,
                env
            );
            break;
        }

        case '/bind':
            await handleBindCommand(chatId, userId, args, env, requestCache);
            break;

        case '/unbind':
            await handleUnbindCommand(chatId, userId, env, requestCache);
            break;

        default:
            await sendTelegramMessage(
                chatId,
                '❌ 未知命令\n\n发送 /help 查看可用命令\n发送 /menu 打开快捷菜单',
                env
            );
    }

    return createJsonResponse({ ok: true });
}

// ==================== Callback Query 处理 ====================

/**
 * 处理 Callback Query（按钮回调）
 */
async function handleCallbackQuery(callbackQuery, env, request, requestCache = null) {
    const chatId = callbackQuery.message.chat.id;
    const messageId = callbackQuery.message.message_id;
    const userId = callbackQuery.from.id;
    const data = callbackQuery.data;

    try {
        // 分组管理：gmgr_<type>_<name> 打开某组操作面板
        if (data.startsWith('gmgr_')) {
            const rest = data.slice(5);
            const sep = rest.indexOf('_');
            const type = rest.slice(0, sep);
            const name = await resolveGroupCallbackName(type, rest.slice(sep + 1), userId, env);
            await answerCallbackQuery(callbackQuery.id, '', env);
            await handleGroupActions(chatId, userId, env, messageId, type, name, requestCache);
            return createJsonResponse({ ok: true });
        }

        // 返回分组管理列表：gmls_<type>
        if (data.startsWith('gmls_')) {
            const type = data.slice(5);
            await answerCallbackQuery(callbackQuery.id, '', env);
            await handleGroupManage(chatId, userId, env, messageId, type, requestCache);
            return createJsonResponse({ ok: true });
        }

        // 重命名分组：gmrn_<type>_<name> -> 提示用命令完成
        if (data.startsWith('gmrn_')) {
            const rest = data.slice(5);
            const sep = rest.indexOf('_');
            const type = rest.slice(0, sep);
            const name = await resolveGroupCallbackName(type, rest.slice(sep + 1), userId, env);
            await answerCallbackQuery(callbackQuery.id, '', env);
            await editTelegramMessage(
                chatId,
                messageId,
                `✏️ <b>重命名分组</b>\n\n` +
                    `当前名称：<code>${escapeHtml(name)}</code>\n\n` +
                    `请发送命令完成重命名：\n` +
                    `<code>/grename ${escapeHtml(name)} 新名称</code>`,
                env,
                {
                    reply_markup: {
                        inline_keyboard: [
                            [
                                {
                                    text: '🔙 返回',
                                    callback_data: `gmgr_${type}_${rest.slice(sep + 1)}`,
                                },
                            ],
                        ],
                    },
                    requestCache,
                }
            );
            return createJsonResponse({ ok: true });
        }

        // 清空分组：gmcl_<type>_<name>
        if (data.startsWith('gmcl_')) {
            const rest = data.slice(5);
            const sep = rest.indexOf('_');
            const type = rest.slice(0, sep);
            const name = await resolveGroupCallbackName(type, rest.slice(sep + 1), userId, env);
            const n = await applyGroupOperation(
                chatId,
                userId,
                env,
                type,
                name,
                'clear',
                null,
                requestCache
            );
            await answerCallbackQuery(callbackQuery.id, `已清空 ${n} 项的分组`, env);
            await handleGroupManage(chatId, userId, env, messageId, type, requestCache);
            return createJsonResponse({ ok: true });
        }

        // 删除分组：gmrm_<type>_<name>
        if (data.startsWith('gmrm_')) {
            const rest = data.slice(5);
            const sep = rest.indexOf('_');
            const type = rest.slice(0, sep);
            const name = await resolveGroupCallbackName(type, rest.slice(sep + 1), userId, env);
            const n = await applyGroupOperation(
                chatId,
                userId,
                env,
                type,
                name,
                'delete',
                null,
                requestCache
            );
            await answerCallbackQuery(callbackQuery.id, `已删除分组及 ${n} 项`, env);
            await handleGroupManage(chatId, userId, env, messageId, type, requestCache);
            return createJsonResponse({ ok: true });
        }

        // 分组选择：grp_<type>_<encodedGroupName>
        if (data.startsWith('grp_')) {
            const rest = data.slice(4);
            const sep = rest.indexOf('_');
            const type = rest.slice(0, sep);
            const raw = rest.slice(sep + 1);
            const groupFilter = await resolveGroupCallbackName(type, raw, userId, env);

            await answerCallbackQuery(callbackQuery.id, '', env);
            await handleListCommand(
                chatId,
                userId,
                env,
                0,
                type,
                messageId,
                requestCache,
                groupFilter
            );
            return createJsonResponse({ ok: true });
        }

        // 分页命令
        // 分页命令 (格式: list_page_type_page 或 list_page_page 兼容旧版)
        if (data.startsWith('list_page_')) {
            const parts = data.replace('list_page_', '').split('_');
            let type = 'all';
            let page = 0;
            let groupFilter = null;
            if (parts.length >= 2 && isNaN(parseInt(parts[0]))) {
                type = parts[0];
                page = parseInt(parts[1]);
                const code = parts[2] || 'all';
                groupFilter =
                    code === 'all'
                        ? null
                        : code === 'none'
                          ? '__none__'
                          : await resolveGroupCallbackName(type, code, userId, env);
            } else {
                page = parseInt(parts[0]);
            }

            await answerCallbackQuery(callbackQuery.id, '', env, false, requestCache);
            await handleListCommand(chatId, userId, env, page, type, messageId, requestCache, groupFilter);
            return createJsonResponse({ ok: true });
        }

        // 快捷菜单命令
        switch (data) {
            case 'cmd_menu':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleMenuCommand(chatId, env, messageId, requestCache, userId, request);
                break;

            case 'cmd_list_node':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleGroupSelect(chatId, userId, env, messageId, 'node', requestCache);
                break;

            case 'cmd_list_sub':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleGroupSelect(chatId, userId, env, messageId, 'sub', requestCache);
                break;

            case 'cmd_stats':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleStatsCommand(chatId, userId, env, requestCache);
                break;
            case 'cmd_sub': {
                await answerCallbackQuery(callbackQuery.id, '', env, false, requestCache);
                const ctx = await buildOpsCtx(env, requestCache, chatId, userId, request);
                const result = await handleOpsCommand(ctx, parseOpsCommand('/profiles'));
                await sendOpsResult(chatId, result, env, requestCache, messageId);
                break;
            }

            case 'cmd_help':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleHelpCommand(chatId, env, requestCache);
                break;

            case 'cmd_export':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleExportCommand(chatId, userId, [], env);
                break;

            case 'cmd_dup':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleDupCommand(chatId, userId, [], env);
                break;

            case 'cmd_bind':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await handleBindCommand(chatId, userId, [], env, requestCache);
                break;

            case 'prompt_import':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await sendTelegramMessage(
                    chatId,
                    '📥 <b>导入节点</b>\n\n请发送：\n/import <订阅链接>\n或\n/import <Base64>',
                    env
                );
                break;

            case 'prompt_sort':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await sendTelegramMessage(
                    chatId,
                    '🔄 <b>排序节点</b>\n\n/sort name - 按名称\n/sort protocol - 按协议\n/sort time - 按时间\n/sort status - 按状态',
                    env
                );
                break;

            case 'cmd_enable_all':
                await answerCallbackQuery(callbackQuery.id, '启用中...', env);
                await handleEnableCommand(chatId, userId, ['all'], env);
                break;

            case 'cmd_disable_all':
                await answerCallbackQuery(callbackQuery.id, '禁用中...', env);
                await handleDisableCommand(chatId, userId, ['all'], env);
                break;

            case 'confirm_delete_all':
                const confirmKeyboard = {
                    inline_keyboard: [
                        [
                            { text: '⚠️ 确认删除', callback_data: 'do_delete_all' },
                            { text: '❌ 取消', callback_data: 'cancel_action' },
                        ],
                    ],
                };
                await answerCallbackQuery(callbackQuery.id, '', env);
                await editTelegramMessage(chatId, messageId, '⚠️ <b>确认删除全部？</b>', env, {
                    reply_markup: confirmKeyboard,
                });
                break;

            case 'do_delete_all':
                await answerCallbackQuery(callbackQuery.id, '删除中...', env);
                await handleDeleteCommand(chatId, userId, ['all'], env);
                break;

            case 'cancel_action':
                await answerCallbackQuery(callbackQuery.id, '已取消', env);
                await editTelegramMessage(chatId, messageId, '❌ 已取消', env);
                break;

            case 'prompt_search':
                await answerCallbackQuery(callbackQuery.id, '', env);
                await sendTelegramMessage(
                    chatId,
                    '🔍 <b>搜索节点</b>\n\n请发送：/search <关键词>\n例：/search 香港',
                    env
                );
                break;

            case 'cmd_dup_clean':
                await answerCallbackQuery(callbackQuery.id, '清理中...', env);
                await handleDupCommand(chatId, userId, ['clean'], env);
                break;

            default:
                // 处理动态回调
                // 处理动态回调
                if (data.startsWith('node_action_')) {
                    // 节点/订阅 详情展示
                    // 格式: node_action_node_{idx} 或 node_action_sub_{idx}
                    // 兼容旧格式: node_action_{idx} (默认为node)

                    let type = 'node';
                    let idxStr = '';
                    if (data.startsWith('node_action_node_')) {
                        type = 'node';
                        idxStr = data.replace('node_action_node_', '');
                    } else if (data.startsWith('node_action_sub_')) {
                        type = 'sub';
                        idxStr = data.replace('node_action_sub_', '');
                    } else {
                        idxStr = data.replace('node_action_', '');
                    }

                    const idx = parseInt(idxStr);
                    const storageAdapter = await getStorageAdapter(env);

                    // 获取对应列表
                    // 获取对应列表
                    let fullList = await getUserNodes(userId, env);
                    let targetList = [];

                    if (type === 'sub') {
                        // Must match handleListCommand's filtering logic for 'sub'
                        targetList = fullList.filter((n) => /^https?:\/\//i.test(n.url || ''));
                    } else {
                        // Must match handleListCommand's filtering logic for 'node'
                        targetList = fullList.filter((n) => !/^https?:\/\//i.test(n.url || ''));
                    }

                    let actionIdx = idx;
                    if ((idx < 0 || idx >= targetList.length) && fullList[idx]) {
                        const fallbackItem = fullList[idx];
                        const fallbackIsSub = /^https?:\/\//i.test(fallbackItem.url || '');
                        if (
                            (type === 'sub' && fallbackIsSub) ||
                            (type === 'node' && !fallbackIsSub)
                        ) {
                            actionIdx = targetList.findIndex((item) =>
                                fallbackItem.id
                                    ? item.id === fallbackItem.id
                                    : item === fallbackItem || item.url === fallbackItem.url
                            );
                            targetList = fullList;
                        }
                    }

                    const profiles = await storageAdapter.getAllProfiles();
                    const settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
                    const config = settings.telegram_push_config || {};

                    if (idx < 0 || idx >= targetList.length) {
                        await answerCallbackQuery(callbackQuery.id, '对象不存在', env, true);
                        return createJsonResponse({ ok: true });
                    }

                    const node = targetList[idx];
                    const boundProfileId = getUserBoundProfileId(config, userId);
                    const boundProfile = boundProfileId
                        ? profiles.find((p) => p.id === boundProfileId)
                        : null;

                    // Note: Manual nodes use 'id', subscriptions might not have 'id' in the same way or logic might differ.
                    // Subscriptions usually have 'id' too.
                    let isInProfile = false;
                    if (boundProfile) {
                        if (type === 'sub') {
                            isInProfile = (boundProfile.subscriptions || []).includes(node.id);
                        } else {
                            isInProfile = (boundProfile.manualNodes || []).includes(node.id);
                        }
                    }

                    const protocol = (node.url || '').split('://')[0].toUpperCase();
                    const typeLabel = type === 'sub' ? '订阅' : '节点';

                    let message = `📋 <b>${typeLabel} #${idx + 1} · ${escapeHtml(node.name || '未命名')}</b>\n━━━━━━━━━━━━━━\n`;
                    message += `协议：<code>${escapeHtml(protocol)}</code>\n`;
                    message += `状态：${node.enabled ? '✅ 启用' : '⛔ 禁用'}\n`;
                    if (node.group) message += `分组：📁 ${escapeHtml(node.group)}\n`;
                    if (boundProfile) {
                        message += `订阅组：${isInProfile ? '🔗 已关联' : '未关联'}（${escapeHtml(boundProfile.name || '')}）\n`;
                    }

                    // 构建操作按钮
                    const buttons = [];

                    // 第一行：启用/禁用，复制
                    const toggleCmd =
                        type === 'sub' ? `toggle_sub_${actionIdx}` : `toggle_node_${actionIdx}`;
                    const copyCmd =
                        type === 'sub' ? `copy_sub_${actionIdx}` : `copy_node_${actionIdx}`;

                    buttons.push([
                        { text: node.enabled ? '⛔ 禁用' : '✅ 启用', callback_data: toggleCmd },
                        { text: '📋 复制', callback_data: copyCmd },
                    ]);

                    // 如果有绑定的订阅组，添加关联/取消关联按钮
                    if (boundProfile) {
                        const linkCmd =
                            type === 'sub' ? `link_sub_${actionIdx}` : `link_node_${actionIdx}`;
                        const unlinkCmd =
                            type === 'sub' ? `unlink_sub_${actionIdx}` : `unlink_node_${actionIdx}`;
                        buttons.push([
                            {
                                text: isInProfile ? '➖ 从订阅组移除' : '➕ 添加到订阅组',
                                callback_data: isInProfile ? unlinkCmd : linkCmd,
                            },
                        ]);
                    }

                    // 第二行：重命名，删除
                    const renameCmd =
                        type === 'sub'
                            ? `prompt_rename_sub_${actionIdx}`
                            : `prompt_rename_node_${actionIdx}`;
                    const deleteCmd =
                        type === 'sub'
                            ? `confirm_delete_sub_${actionIdx}`
                            : `confirm_delete_node_${actionIdx}`;

                    buttons.push([
                        { text: '✏️ 重命名', callback_data: renameCmd },
                        { text: '🗑️ 删除', callback_data: deleteCmd },
                    ]);

                    // 返回列表
                    const listCmd = type === 'sub' ? 'cmd_list_sub' : 'cmd_list_node';
                    buttons.push([{ text: '◀️ 返回列表', callback_data: listCmd }]);

                    await answerCallbackQuery(callbackQuery.id, '', env);
                    await editTelegramMessage(chatId, messageId, message, env, {
                        reply_markup: { inline_keyboard: buttons },
                    });
                } else if (data.startsWith('link_node_')) {
                    // 添加节点到订阅组
                    const idx = parseInt(data.replace('link_node_', ''));
                    const storageAdapter = await getStorageAdapter(env);

                    // MUST Use filtered list to match index
                    const allNodes = await getUserNodes(userId, env);
                    const userNodes = allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));

                    const profiles = await storageAdapter.getAllProfiles();
                    const settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
                    const config = settings.telegram_push_config || {};

                    const boundProfileId = getUserBoundProfileId(config, userId);
                    if (idx >= 0 && idx < userNodes.length && boundProfileId) {
                        const node = userNodes[idx];
                        const profile = profiles.find((p) => p.id === boundProfileId);
                        if (profile) {
                            profile.manualNodes = profile.manualNodes || [];
                            if (!profile.manualNodes.includes(node.id)) {
                                profile.manualNodes.push(node.id);
                                await storageAdapter.putAllProfiles(profiles);
                            }
                            await answerCallbackQuery(
                                callbackQuery.id,
                                `已添加到 ${escapeHtml(profile.name || '未命名')}`,
                                env
                            );
                            // 刷新操作面板
                            await editTelegramMessage(
                                chatId,
                                messageId,
                                `✅ 节点 #${idx + 1} 已添加到 <b>${escapeHtml(profile.name || '未命名')}</b>`,
                                env
                            );
                        }
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '操作失败', env, true);
                    }
                } else if (data.startsWith('unlink_node_')) {
                    // 从订阅组移除节点
                    const idx = parseInt(data.replace('unlink_node_', ''));
                    const storageAdapter = await getStorageAdapter(env);

                    // MUST Use filtered list to match index
                    const allNodes = await getUserNodes(userId, env);
                    const userNodes = allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));

                    const profiles = await storageAdapter.getAllProfiles();
                    const settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
                    const config = settings.telegram_push_config || {};

                    const boundProfileId = getUserBoundProfileId(config, userId);
                    if (idx >= 0 && idx < userNodes.length && boundProfileId) {
                        const node = userNodes[idx];
                        const profile = profiles.find((p) => p.id === boundProfileId);
                        if (profile && profile.manualNodes) {
                            profile.manualNodes = profile.manualNodes.filter(
                                (id) => id !== node.id
                            );
                            await storageAdapter.putAllProfiles(profiles);
                            await answerCallbackQuery(
                                callbackQuery.id,
                                `已从 ${escapeHtml(profile.name || '未命名')} 移除`,
                                env
                            );
                            await editTelegramMessage(
                                chatId,
                                messageId,
                                `✅ 节点 #${idx + 1} 已从 <b>${escapeHtml(profile.name || '未命名')}</b> 移除`,
                                env
                            );
                        }
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '操作失败', env, true);
                    }
                } else if (data.startsWith('link_sub_')) {
                    // 添加订阅到订阅组
                    const idx = parseInt(data.replace('link_sub_', ''));
                    const storageAdapter = await getStorageAdapter(env);

                    // MUST Use filtered list
                    const allNodes = await getUserNodes(userId, env);
                    const subs = allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''));

                    const profiles = await storageAdapter.getAllProfiles();
                    const settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
                    const config = settings.telegram_push_config || {};

                    const boundProfileId = getUserBoundProfileId(config, userId);
                    if (idx >= 0 && idx < subs.length && boundProfileId) {
                        const sub = subs[idx];
                        const profile = profiles.find((p) => p.id === boundProfileId);
                        if (profile) {
                            profile.subscriptions = profile.subscriptions || [];
                            if (!profile.subscriptions.includes(sub.id)) {
                                profile.subscriptions.push(sub.id);
                                await storageAdapter.putAllProfiles(profiles);
                            }
                            await answerCallbackQuery(
                                callbackQuery.id,
                                `已添加到 ${escapeHtml(profile.name || '未命名')}`,
                                env
                            );
                            await editTelegramMessage(
                                chatId,
                                messageId,
                                `✅ 订阅 #${idx + 1} 已添加到 <b>${escapeHtml(profile.name || '未命名')}</b>`,
                                env
                            );
                        }
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '操作失败', env, true);
                    }
                } else if (data.startsWith('unlink_sub_')) {
                    // 从订阅组移除订阅
                    const idx = parseInt(data.replace('unlink_sub_', ''));
                    const storageAdapter = await getStorageAdapter(env);

                    // MUST Use filtered list
                    const allNodes = await getUserNodes(userId, env);
                    const subs = allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''));

                    const profiles = await storageAdapter.getAllProfiles();
                    const settings = (await storageAdapter.get(KV_KEY_SETTINGS)) || {};
                    const config = settings.telegram_push_config || {};

                    const boundProfileId = getUserBoundProfileId(config, userId);
                    if (idx >= 0 && idx < subs.length && boundProfileId) {
                        const sub = subs[idx];
                        const profile = profiles.find((p) => p.id === boundProfileId);
                        if (profile && profile.subscriptions) {
                            profile.subscriptions = profile.subscriptions.filter(
                                (id) => id !== sub.id
                            );
                            await storageAdapter.putAllProfiles(profiles);
                            await answerCallbackQuery(
                                callbackQuery.id,
                                `已从 ${escapeHtml(profile.name || '未命名')} 移除`,
                                env
                            );
                            await editTelegramMessage(
                                chatId,
                                messageId,
                                `✅ 订阅 #${idx + 1} 已从 <b>${escapeHtml(profile.name || '未命名')}</b> 移除`,
                                env
                            );
                        }
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '操作失败', env, true);
                    }
                } else if (data.startsWith('copy_sub_')) {
                    const idx = parseInt(data.replace('copy_sub_', ''));
                    // MUST Use filtered list
                    const allNodes = await getUserNodes(userId, env);
                    const subs = allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''));

                    if (idx >= 0 && idx < subs.length) {
                        const subUrl = subs[idx].url;
                        const cfg = await getTelegramPushConfig(env, requestCache);
                        await answerCallbackQuery(callbackQuery.id, '已发送', env, false, requestCache);
                        await sendTelegramMessage(
                            chatId,
                            `📋 <b>${escapeHtml(subs[idx].name || '订阅链接')}</b>\n\n${spoiler(subUrl, cfg.spoiler_sensitive !== false)}`,
                            env,
                            { requestCache }
                        );
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '对象不存在', env, true);
                    }
                } else if (data.startsWith('copy_node_')) {
                    const idx = parseInt(data.replace('copy_node_', ''));
                    const allNodes = await getUserNodes(userId, env);
                    const nodes = allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));
                    if (idx >= 0 && idx < nodes.length) {
                        const cfg = await getTelegramPushConfig(env, requestCache);
                        await answerCallbackQuery(callbackQuery.id, '已发送', env, false, requestCache);
                        await sendTelegramMessage(
                            chatId,
                            `📋 <b>${escapeHtml(nodes[idx].name || '节点链接')}</b>\n\n${spoiler(nodes[idx].url, cfg.spoiler_sensitive !== false)}`,
                            env,
                            { requestCache }
                        );
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '对象不存在', env, true, requestCache);
                    }
                } else if (data.startsWith('toggle_node_') || data.startsWith('toggle_sub_')) {
                    const isSub = data.startsWith('toggle_sub_');
                    const idx = parseInt(data.replace(isSub ? 'toggle_sub_' : 'toggle_node_', ''));
                    const storageAdapter = await getStorageAdapter(env);

                    let fullList = await getUserNodes(userId, env);
                    let targetList = [];
                    if (isSub) {
                        targetList = fullList.filter((n) => /^https?:\/\//i.test(n.url || ''));
                    } else {
                        targetList = fullList.filter((n) => !/^https?:\/\//i.test(n.url || ''));
                    }

                    if (idx >= 0 && idx < targetList.length) {
                        const targetItem = targetList[idx];
                        const isEnabled = targetItem.enabled;

                        await answerCallbackQuery(
                            callbackQuery.id,
                            isEnabled ? '已禁用' : '已启用',
                            env
                        );

                        if (isSub) {
                            // Find original index in KV_KEY_SUBS to update
                            // Since targetList is filtered, we need to find the item in the original storage
                            const originalSubs = await storageAdapter.getAllSubscriptions();
                            // Match by ID if possible, or some unique property.
                            // Subscription objects usually have IDs.
                            const subToUpdate = originalSubs.find((s) => s.id === targetItem.id);

                            if (subToUpdate) {
                                subToUpdate.enabled = !isEnabled;
                                await storageAdapter.putAllSubscriptions(originalSubs);
                                await handleListCommand(chatId, userId, env, 0, 'sub');
                            }
                        } else {
                            // Valid for manual nodes - use command which likely handles ID or index?
                            // handleDisableCommand takes index. Is it filtered index?
                            // Let's check handleDisableCommand.
                            // If handleDisableCommand expects ALL nodes index, we have a problem.
                            // But typically commands work on displayed lists?
                            // If user types /disable 1, what does it disable?
                            // If it disables filtered list item, we are good.
                            // If it disables global list item, we are misaligned.

                            // If handleDisableCommand uses `getUserNodes` without filtering, we need to map `idx` back to `allNodes` index.
                            const allNodes = await getUserNodes(userId, env);
                            const realIdx = allNodes.findIndex((n) => n.id === targetItem.id);

                            if (realIdx !== -1) {
                                if (isEnabled) {
                                    await handleDisableCommand(
                                        chatId,
                                        userId,
                                        [(realIdx + 1).toString()],
                                        env
                                    );
                                } else {
                                    await handleEnableCommand(
                                        chatId,
                                        userId,
                                        [(realIdx + 1).toString()],
                                        env
                                    );
                                }
                            }
                        }
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '对象不存在', env, true);
                    }
                } else if (data.startsWith('confirm_delete_') && data !== 'confirm_delete_all') {
                    // 直接进运维二次确认（旧流程还要再点一层 do_delete，双重确认）
                    let type = 'node';
                    let idxStr = '';
                    if (data.startsWith('confirm_delete_sub_')) {
                        type = 'sub';
                        idxStr = data.replace('confirm_delete_sub_', '');
                    } else if (data.startsWith('confirm_delete_node_')) {
                        type = 'node';
                        idxStr = data.replace('confirm_delete_node_', '');
                    } else {
                        idxStr = data.replace('confirm_delete_', '');
                    }
                    const idx = parseInt(idxStr);
                    const ctx = await buildOpsCtx(env, requestCache, chatId, userId, request);
                    const result = await requestWriteTool(ctx, 'delete_item', {
                        kind: type,
                        target: `#${idx + 1}`,
                    });
                    await answerCallbackQuery(callbackQuery.id, '', env, false, requestCache);
                    await sendOpsResult(chatId, result, env, requestCache);
                } else if (data.startsWith('do_delete_')) {
                    // Handles: do_delete_node_{idx}, do_delete_sub_{idx}, do_delete_{idx}
                    let type = 'node';
                    let idxStr = '';
                    if (data.startsWith('do_delete_sub_')) {
                        type = 'sub';
                        idxStr = data.replace('do_delete_sub_', '');
                    } else if (data.startsWith('do_delete_node_')) {
                        type = 'node';
                        idxStr = data.replace('do_delete_node_', '');
                    } else {
                        idxStr = data.replace('do_delete_', '');
                    }
                    const idx = parseInt(idxStr);

                    // Need to map filtered index to real storage index/ID
                    const allNodes = await getUserNodes(userId, env);
                    let targetItem = null;

                    if (type === 'sub') {
                        const subs = allNodes.filter((n) => /^https?:\/\//i.test(n.url || ''));
                        if (idx >= 0 && idx < subs.length) targetItem = subs[idx];
                    } else {
                        const nodes = allNodes.filter((n) => !/^https?:\/\//i.test(n.url || ''));
                        if (idx >= 0 && idx < nodes.length) targetItem = nodes[idx];
                    }

                    if (targetItem) {
                        if (type === 'sub') {
                            // Create separate handleDeleteSub logic or direct DB manipulation safely
                            const storageAdapter = await getStorageAdapter(env);
                            const originalSubs = await storageAdapter.getAllSubscriptions();
                            const realIdx = originalSubs.findIndex((s) => s.id === targetItem.id);

                            if (realIdx !== -1) {
                                const deletedName = originalSubs[realIdx].name;
                                originalSubs.splice(realIdx, 1);
                                await storageAdapter.putAllSubscriptions(originalSubs);
                                await answerCallbackQuery(callbackQuery.id, '已删除', env);
                                await sendTelegramMessage(
                                    chatId,
                                    `🗑️ 已删除订阅: <b>${escapeHtml(deletedName)}</b>`,
                                    env
                                );
                                await handleListCommand(chatId, userId, env, 0, 'sub');
                            } else {
                                await answerCallbackQuery(
                                    callbackQuery.id,
                                    '对象不存在或已删除',
                                    env,
                                    true
                                );
                            }
                        } else {
                            // For nodes, find real index in ALL nodes for command
                            const realIdx = allNodes.findIndex((n) => n.id === targetItem.id);
                            if (realIdx !== -1) {
                                await answerCallbackQuery(callbackQuery.id, '正在删除...', env);
                                await handleDeleteCommand(
                                    chatId,
                                    userId,
                                    [(realIdx + 1).toString()],
                                    env
                                );
                            }
                        }
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '对象不存在', env, true);
                    }
                } else if (data.startsWith('prompt_rename_')) {
                    let type = 'node';
                    let idxStr = '';
                    if (data.startsWith('prompt_rename_sub_')) {
                        type = 'sub';
                        idxStr = data.replace('prompt_rename_sub_', '');
                    } else if (data.startsWith('prompt_rename_node_')) {
                        type = 'node';
                        idxStr = data.replace('prompt_rename_node_', '');
                    } else {
                        idxStr = data.replace('prompt_rename_', '');
                    }
                    const idx = parseInt(idxStr);
                    await answerCallbackQuery(callbackQuery.id, '请发送新名称', env, false, requestCache);
                    await sendTelegramMessage(
                        chatId,
                        `✏️ 发送下面格式重命名（序号按${type === 'sub' ? '订阅源' : '手动节点'}编号）：\n<code>${type === 'sub' ? '/subs' : '/nodes'} rename ${idx + 1} 新名称</code>`,
                        env,
                        { requestCache }
                    );
                } else if (data.startsWith('bind_profile_')) {
                    // 绑定订阅组
                    const profileId = data.replace('bind_profile_', '');
                    const cache = requestCache || createRequestCache();
                    const profiles = await getCachedProfiles(env, cache);
                    const settings = await getCachedSettings(env, cache);
                    const config = settings.telegram_push_config || {};

                    const targetProfile = profiles.find((p) => p.id === profileId);
                    if (targetProfile) {
                        setUserBoundProfileId(config, userId, profileId);
                        config.auto_bind = true;
                        settings.telegram_push_config = config;
                        cache.settings = settings;
                        await persistCachedSettings(env, cache);

                        await answerCallbackQuery(
                            callbackQuery.id,
                            `已绑定: ${escapeHtml(targetProfile.name || '未命名')}`,
                            env
                        );
                        await editTelegramMessage(
                            chatId,
                            messageId,
                            `✅ <b>绑定成功</b>\n\n已绑定到: <b>${escapeHtml(targetProfile.name || '未命名')}</b>`,
                            env,
                            { requestCache }
                        );
                    } else {
                        await answerCallbackQuery(callbackQuery.id, '订阅组不存在', env, true);
                    }
                } else if (data === 'unbind_profile') {
                    // 解除绑定
                    const cache = requestCache || createRequestCache();
                    const settings = await getCachedSettings(env, cache);
                    const config = settings.telegram_push_config || {};

                    setUserBoundProfileId(config, userId, '');
                    settings.telegram_push_config = config;
                    cache.settings = settings;
                    await persistCachedSettings(env, cache);

                    await answerCallbackQuery(callbackQuery.id, '已解除绑定', env);
                    await editTelegramMessage(chatId, messageId, '✅ 已解除绑定', env, {
                        requestCache,
                    });
                } else {
                    await answerCallbackQuery(callbackQuery.id, '未知操作', env);
                }
        }
    } catch (error) {
        console.error('[Telegram Push] Callback query failed:', error);
        await answerCallbackQuery(callbackQuery.id, '操作失败', env, true);
    }

    return createJsonResponse({ ok: true });
}

// ==================== 运维层路由（telegram-ops） ====================

const LEGACY_WRITE_COMMANDS = new Set([
    '/delete',
    '/del',
    '/rm',
    '/enable',
    '/on',
    '/disable',
    '/off',
    '/rename',
    '/import',
    '/sort',
    '/dup',
    '/dedup',
    '/bind',
    '/unbind',
    '/grename',
]);

const LEGACY_WRITE_CALLBACK_PREFIXES = [
    'gmcl_',
    'gmrm_',
    'do_delete_',
    'toggle_',
    'link_',
    'unlink_',
    'bind_profile_',
];
const LEGACY_WRITE_CALLBACKS = new Set([
    'cmd_enable_all',
    'cmd_disable_all',
    'cmd_dup_clean',
    'do_delete_all',
    'unbind_profile',
]);

function isLegacyWriteCallback(data) {
    return (
        LEGACY_WRITE_CALLBACKS.has(data) ||
        LEGACY_WRITE_CALLBACK_PREFIXES.some((prefix) => data.startsWith(prefix))
    );
}

/** 旧写回调的人话摘要（确认框里不能只显示 callback_data）。 */
async function describeLegacyCallback(ctx, data) {
    const subs = ctx.subscriptions || [];
    const nodes = subs.filter((i) => !/^https?:\/\//i.test(i.url || ''));
    const airports = subs.filter((i) => /^https?:\/\//i.test(i.url || ''));
    const nameOf = (list, idx) => list[Number(idx)]?.name || `#${Number(idx) + 1}`;
    let m;
    if ((m = data.match(/^toggle_(sub|node)_(\d+)$/)))
        return `${m[1] === 'sub' ? '切换订阅源' : '切换节点'}「${nameOf(m[1] === 'sub' ? airports : nodes, m[2])}」启停状态`;
    if ((m = data.match(/^do_delete_(sub|node)_(\d+)$/)))
        return `删除${m[1] === 'sub' ? '订阅源' : '节点'}「${nameOf(m[1] === 'sub' ? airports : nodes, m[2])}」`;
    if ((m = data.match(/^do_delete_(\d+)$/))) return `删除「${nameOf(subs, m[1])}」`;
    if (data === 'do_delete_all') return '清空全部订阅源与节点';
    if (data === 'cmd_enable_all') return '启用全部节点';
    if (data === 'cmd_disable_all') return '停用全部节点';
    if (data === 'cmd_dup_clean') return '清理重复节点';
    if ((m = data.match(/^(link|unlink)_(\d+)_(\d+)$/))) {
        const profile = (ctx.profiles || [])[Number(m[2])];
        return `${m[1] === 'link' ? '把节点加入' : '把节点移出'}订阅组「${profile?.name || `#${Number(m[2]) + 1}`}」`;
    }
    if ((m = data.match(/^bind_profile_(.+)$/))) {
        const profile =
            (ctx.profiles || []).find((p) => p.id === m[1]) ||
            (ctx.profiles || [])[Number(m[1])];
        return `绑定订阅组「${profile?.name || m[1]}」`;
    }
    if (data === 'unbind_profile') return '解绑订阅组';
    if ((m = data.match(/^(gmcl|gmrm)_(sub|node)_(.+)$/))) {
        const group = await resolveGroupCallbackName(m[2], m[3], ctx.userId, ctx.env);
        return m[1] === 'gmcl'
            ? `清空分组「${group}」的归属（成员变为未分组）`
            : `删除分组「${group}」及其全部成员`;
    }
    return data;
}

/** 组装 telegram-ops 的 ctx：数据走本请求缓存，写回与清缓存复用旧链路。 */
async function buildOpsCtx(env, cache, chatId, userId, request, context = null) {
    const [settings, adapter] = await Promise.all([
        getCachedSettings(env, cache),
        getCachedStorageAdapter(env, cache),
    ]);
    await getCachedSubscriptions(env, cache);
    await getCachedProfiles(env, cache);
    const opsConfig = resolveTelegramOpsConfig(settings, env);
    let origin = '';
    try {
        origin = request ? new URL(request.url).origin : '';
    } catch { /* ignore */ }
    const customDomain = String(settings.custom_domain || settings.publicDomain || '').trim();
    if (customDomain) {
        origin = /^https?:\/\//i.test(customDomain) ? customDomain.replace(/\/+$/, '') : `https://${customDomain}`;
    }
    const ctx = {
        env,
        settings,
        adapter,
        chatId,
        userId,
        origin,
        spoilerSensitive: opsConfig.ops.spoilerSensitive,
        allowImport: opsConfig.ops.allowImport,
        waitUntil:
            context && typeof context.waitUntil === 'function'
                ? context.waitUntil.bind(context)
                : undefined,
        persistSubscriptions: () => persistCachedSubscriptions(env, cache),
        persistProfiles: () => persistCachedProfiles(env, cache),
        persistSettings: async (nextSettings) => {
            cache.settings = nextSettings;
            await adapter.put(KV_KEY_SETTINGS, nextSettings);
        },
        clearCaches: () => clearAllNodeCaches(adapter),
        executeLegacy: async (tool, args) => {
            if (tool === 'legacy_command') {
                await handleCommand(chatId, args.text, userId, env, request, cache);
            } else if (tool === 'legacy_input') {
                if (args.fileMessage) {
                    const config = await getTelegramPushConfig(env, cache);
                    await handleFileInput(chatId, args.fileMessage, userId, config, env, cache);
                } else {
                    await handleNodeInput(chatId, args.text, userId, env, cache);
                }
            } else if (tool === 'legacy_callback') {
                await handleCallbackQuery(
                    {
                        id: 'ops-confirmed',
                        data: args.data,
                        from: { id: userId },
                        message: { message_id: args.messageId, chat: { id: chatId } },
                    },
                    env,
                    request,
                    cache
                );
            }
            return { text: '✅ 已确认并执行（结果见上方消息）。', legacyHandled: true };
        },
    };
    Object.defineProperty(ctx, 'subscriptions', {
        get: () => cache.subscriptions,
        set: (value) => {
            cache.subscriptions = value;
        },
    });
    Object.defineProperty(ctx, 'profiles', {
        get: () => cache.profiles,
        set: (value) => {
            cache.profiles = value;
        },
    });
    return ctx;
}

/**
 * 发送运维结果：文本/卡片、文件（备份）、图片（二维码）。
 * 发送失败时再补发一条简短错误提示，绝不静默。
 */
async function sendOpsResult(chatId, result, env, cache, messageId = null) {
    if (!result) return { ok: false, error: '空结果' };
    let sent = { ok: true };
    if (result.document) {
        sent = await sendTelegramDocument(chatId, result.document, env, cache);
        if (sent.ok && result.text) {
            await sendTelegramMessage(chatId, result.text, env, {
                requestCache: cache,
                ...(result.reply_markup ? { reply_markup: result.reply_markup } : {}),
            });
        }
    } else if (result.photo) {
        sent = await sendTelegramPhoto(chatId, result.photo, env, cache);
        if (!sent.ok && result.text) {
            sent = await sendTelegramMessage(chatId, result.text, env, {
                requestCache: cache,
                ...(result.reply_markup ? { reply_markup: result.reply_markup } : {}),
            });
        }
    } else if (result.text) {
        const options = {
            requestCache: cache,
            ...(result.reply_markup ? { reply_markup: result.reply_markup } : {}),
        };
        sent =
            result.edit && messageId
                ? await editTelegramMessage(chatId, messageId, result.text, env, options)
                : await sendTelegramMessage(chatId, result.text, env, options);
    }
    if (!sent.ok) {
        console.error('[Telegram Ops] send result failed:', sent.error);
        await sendTelegramMessage(
            chatId,
            `⚠️ 回复发送失败（${escapeHtml(String(sent.error || '未知错误').slice(0, 80))}），操作本身可能已执行，请用 /status 核对。`,
            env,
            { requestCache: cache }
        ).catch(() => {});
    }
    return sent;
}

/** 确认/取消回调：校验白名单已在入口完成，这里再校验令牌与操作者一致。 */
async function handleOpsConfirmCallback(
    callbackQuery,
    env,
    request,
    cache,
    confirm,
    context = null
) {
    const chatId = callbackQuery.message.chat.id;
    const messageId = callbackQuery.message.message_id;
    const userId = callbackQuery.from.id;
    const token = String(callbackQuery.data || '').slice('ops_c:'.length);
    const ctx = await buildOpsCtx(env, cache, chatId, userId, request, context);
    if (!confirm) {
        const result = await cancelPendingAction(ctx, token);
        await answerCallbackQuery(
            callbackQuery.id,
            result.ok ? '已取消' : result.reason,
            env,
            !result.ok
        );
        if (result.ok) {
            await editTelegramMessage(chatId, messageId, '❌ 已取消，未执行任何修改。', env, {
                requestCache: cache,
            });
        }
        return createJsonResponse({ ok: true });
    }
    const consumed = await consumePendingAction(ctx, token);
    if (!consumed.ok) {
        await answerCallbackQuery(callbackQuery.id, consumed.reason, env, true);
        return createJsonResponse({ ok: true });
    }
    await answerCallbackQuery(callbackQuery.id, '执行中…', env, false, cache);
    try {
        const result = await executeWriteTool(ctx, consumed.record.action, consumed.record.args);
        if (result.document || result.photo) {
            await editTelegramMessage(chatId, messageId, '✅ 已确认，文件/图片见下方。', env, {
                requestCache: cache,
            });
            await sendOpsResult(chatId, result, env, cache);
        } else if (result.legacyHandled) {
            await editTelegramMessage(chatId, messageId, result.text || '✅ 已确认并执行。', env, {
                requestCache: cache,
            });
        } else {
            await editTelegramMessage(chatId, messageId, result.text, env, {
                requestCache: cache,
                ...(result.reply_markup ? { reply_markup: result.reply_markup } : {}),
            });
        }
        const opsConfig = resolveTelegramOpsConfig(await getCachedSettings(env, cache), env);
        if (
            opsConfig.ops.notifyOnChange &&
            opsConfig.notificationChatId &&
            String(opsConfig.notificationChatId) !== String(chatId)
        ) {
            await sendTelegramMessage(
                opsConfig.notificationChatId,
                `🤖 <b>Telegram 运维变更</b>\n${escapeHtml(consumed.record.summary)}`,
                env,
                { requestCache: cache }
            );
        }
    } catch (error) {
        console.error('[Telegram Ops] Confirmed action failed:', error?.message || error);
        await recordOpsAudit(ctx, `${consumed.record.action}:failed`, 'error', {});
        await editTelegramMessage(
            chatId,
            messageId,
            `❌ 执行失败：${escapeHtml(String(error?.message || '未知错误').slice(0, 160))}\n请核对后重试，或在网页端操作。`,
            env,
            {
                requestCache: cache,
            }
        );
    }
    return createJsonResponse({ ok: true });
}

// ==================== 主 Webhook 处理 ====================

/**
 * 主 Webhook 处理函数
 */
export async function handleTelegramWebhook(request, env, context = null) {
    let adminChatId = null;
    let webhookCache = null;
    try {
        const requestCache = createRequestCache();
        webhookCache = requestCache;
        // 获取配置
        const config = await getTelegramPushConfig(env, requestCache);

        if (!config.enabled) {
            return createJsonResponse({ error: 'Bot disabled' }, 403);
        }

        // 验证请求来源（webhook secret 常量时间比较，见 verifyTelegramRequest）
        if (!config.webhook_secret) {
            console.error('[Telegram Push] Missing webhook secret');
            return createJsonResponse({ error: 'Webhook secret required' }, 503);
        }

        if (!verifyTelegramRequest(request, config)) {
            console.error('[Telegram Push] Invalid webhook secret');
            return createJsonResponse({ error: 'Unauthorized' }, 401);
        }

        // 解析 Telegram Update
        const update = await readJsonWithLimit(request, JSON_BODY_LIMITS.small);
        const settings = await getCachedSettings(env, requestCache);
        const opsConfig = resolveTelegramOpsConfig(settings, env);
        // 运维总开关关闭：忽略全部回调/消息（推送通知不受影响）
        if (!opsConfig.ops.enabled) {
            return createJsonResponse({ ok: true });
        }

        // 处理 Callback Query（按钮回调）
        if (update.callback_query) {
            const callbackQuery = update.callback_query;
            const chatId = callbackQuery.message?.chat?.id;
            const userId = callbackQuery.from?.id;
            // 非管理员白名单：一律忽略不回，webhook 仍 200 防重试风暴（只记审计，不记内容）
            if (!isAdminOperator({ chatId, userId }, opsConfig)) {
                const adapter = await getCachedStorageAdapter(env, requestCache);
                await recordOpsAudit(
                    { adapter, chatId, userId, env, settings },
                    'webhook:callback',
                    'denied',
                    {}
                ).catch(() => {});
                return createJsonResponse({ ok: true });
            }
            adminChatId = chatId;
            const data = String(callbackQuery.data || '');
            if (data === 'noop') {
                await answerCallbackQuery(callbackQuery.id, '', env, false, requestCache);
                return createJsonResponse({ ok: true });
            }
            if (data.startsWith('opn:')) {
                const ctx = await buildOpsCtx(env, requestCache, chatId, userId, request, context);
                await answerCallbackQuery(callbackQuery.id, '', env, false, requestCache);
                const result = await handleOpsNav(ctx, data);
                await sendOpsResult(
                    chatId,
                    result,
                    env,
                    requestCache,
                    callbackQuery.message?.message_id
                );
                return createJsonResponse({ ok: true });
            }
            if (data.startsWith('ops_c:') || data.startsWith('ops_x:')) {
                return await handleOpsConfirmCallback(
                    callbackQuery,
                    env,
                    request,
                    requestCache,
                    data.startsWith('ops_c:'),
                    context
                );
            }
            if (isLegacyWriteCallback(data)) {
                const ctx = await buildOpsCtx(env, requestCache, chatId, userId, request, context);
                const result = await requestWriteTool(ctx, 'legacy_callback', {
                    data,
                    messageId: callbackQuery.message.message_id,
                    label: await describeLegacyCallback(ctx, data),
                });
                await answerCallbackQuery(callbackQuery.id, '', env);
                await sendOpsResult(chatId, result, env, requestCache);
                return createJsonResponse({ ok: true });
            }
            return await handleCallbackQuery(callbackQuery, env, request, requestCache);
        }

        // 处理普通消息
        if (update.message) {
            const message = update.message;
            const userId = message.from?.id;
            const chatId = message.chat?.id;
            // caption（文件/图片说明）里的指令与链接同样处理
            const text = message.text || message.caption || '';

            // 非管理员白名单：一律忽略不回，webhook 仍 200 防重试风暴（只记审计，不记正文）
            if (!isAdminOperator({ chatId, userId }, opsConfig)) {
                const adapter = await getCachedStorageAdapter(env, requestCache);
                await recordOpsAudit(
                    { adapter, chatId, userId, env, settings },
                    'webhook:message',
                    'denied',
                    {}
                ).catch(() => {});
                return createJsonResponse({ ok: true });
            }
            adminChatId = chatId;

            const ctx = await buildOpsCtx(env, requestCache, chatId, userId, request, context);

            // 图片消息不能当文本文件解析
            if (!text && message.photo && !message.document) {
                await sendTelegramMessage(
                    chatId,
                    '🖼️ 图片里没法导入节点。请直接发送订阅/节点链接，或发送 .txt/.json/.yaml 文件。',
                    env,
                    { requestCache }
                );
                return createJsonResponse({ ok: true });
            }
            // 文件/文档消息：导入是写操作，先二次确认，确认后走旧导入链路
            if (!text && message.document) {
                if (!opsConfig.ops.allowImport) {
                    await sendTelegramMessage(
                        chatId,
                        '⛔ 已在设置中禁用通过机器人导入订阅或节点。',
                        env,
                        {
                            requestCache,
                        }
                    );
                    return createJsonResponse({ ok: true });
                }
                const fileMessage = { document: message.document };
                const result = await requestWriteTool(ctx, 'legacy_input', {
                    hasFile: true,
                    fileMessage,
                });
                await sendOpsResult(chatId, result, env, requestCache);
                return createJsonResponse({ ok: true });
            }

            if (!text) {
                return createJsonResponse({ ok: true });
            }

            // 设置卡片「回复输入」等待中：下一条消息是新值，不当指令/链接/自然语言
            const settingInputResult = await consumeSettingInput(ctx, text);
            if (settingInputResult) {
                await sendOpsResult(chatId, settingInputResult, env, requestCache);
                return createJsonResponse({ ok: true });
            }

            if (text.startsWith('/')) {
                if (!opsConfig.ops.allowCommands) {
                    await sendTelegramMessage(chatId, '⛔ 已在设置中禁用运维指令。', env, {
                        requestCache,
                    });
                    return createJsonResponse({ ok: true });
                }
                const opsCommand = parseOpsCommand(text);
                if (opsCommand?.command === '/add' && !opsConfig.ops.allowImport) {
                    await sendTelegramMessage(
                        chatId,
                        '⛔ 已在设置中禁用通过机器人导入订阅或节点。',
                        env,
                        {
                            requestCache,
                        }
                    );
                    return createJsonResponse({ ok: true });
                }
                if (opsCommand) {
                    const result = await handleOpsCommand(ctx, opsCommand);
                    await sendOpsResult(chatId, result, env, requestCache);
                    return createJsonResponse({ ok: true });
                }
                const command = text.split(/\s+/)[0].toLowerCase().split('@')[0];
                if (command === '/import' && !opsConfig.ops.allowImport) {
                    await sendTelegramMessage(
                        chatId,
                        '⛔ 已在设置中禁用通过机器人导入订阅或节点。',
                        env,
                        {
                            requestCache,
                        }
                    );
                    return createJsonResponse({ ok: true });
                }
                if (LEGACY_WRITE_COMMANDS.has(command)) {
                    const result = await requestWriteTool(ctx, 'legacy_command', { text });
                    await sendOpsResult(chatId, result, env, requestCache);
                    return createJsonResponse({ ok: true });
                }
                await recordOpsAudit(ctx, `legacy:${command}`, 'ok', {});
                return await handleCommand(chatId, text, userId, env, request, requestCache);
            }

            // 非指令消息：纯链接直贴走导入确认；自然语言走 AI 运维（未配置时降级提示）
            const classified = classifyAddInput(text);
            const withoutLinks = classified.items.reduce(
                (rest, item) => rest.replace(item.url, ''),
                text
            );
            const hasNaturalLanguage = /[\u4e00-\u9fa5a-zA-Z]{2,}/.test(withoutLinks);
            if (classified.items.length > 0 && !hasNaturalLanguage) {
                if (!opsConfig.ops.allowImport) {
                    await sendTelegramMessage(
                        chatId,
                        '⛔ 已在设置中禁用通过机器人导入订阅或节点。',
                        env,
                        {
                            requestCache,
                        }
                    );
                    return createJsonResponse({ ok: true });
                }
                const result = await requestWriteTool(ctx, 'legacy_input', { text });
                await sendOpsResult(chatId, result, env, requestCache);
                return createJsonResponse({ ok: true });
            }
            if (!opsConfig.ops.allowCommands) {
                await sendTelegramMessage(chatId, '⛔ 已在设置中禁用运维指令。', env, {
                    requestCache,
                });
                return createJsonResponse({ ok: true });
            }
            const result = await handleAiOpsMessage(ctx, text);
            await sendOpsResult(chatId, result, env, requestCache);
            return createJsonResponse({ ok: true });
        }

        // 忽略其他类型的更新
        return createJsonResponse({ ok: true });
    } catch (error) {
        console.error('[Telegram Push] Webhook handler error:', error);
        if (error.status === 413) {
            return createJsonResponse({ error: error.message }, 413);
        }
        // 已确认是管理员的消息处理失败：明确回告原因并返回 200，
        // 避免 Telegram 重试导致写操作重复执行、用户却一无所知
        if (adminChatId) {
            await sendTelegramMessage(
                adminChatId,
                `❌ 处理失败：${escapeHtml(String(error?.message || '未知错误').slice(0, 160))}\n发送 /menu 重试，或查看 /logs。`,
                env,
                { requestCache: webhookCache }
            ).catch(() => {});
            return createJsonResponse({ ok: true });
        }
        return createJsonResponse({ error: 'Internal server error' }, error.status || 500);
    }
}
