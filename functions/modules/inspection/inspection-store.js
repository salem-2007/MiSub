/**
 * 节点检测/黑名单存储层。
 *
 * 增量存储策略：复用现有存储适配器（KV 或 D1 settings 表）新增业务键，
 * 不改旧表结构、不删旧字段；KV→D1 迁移清单已包含这些键
 * （见 storage-adapter.js 的 D1_KNOWN_SETTINGS_KEYS / D1_MIGRATION_KEYS）。
 * 可选的 D1 专用表 DDL 见 docs/NODE-INSPECTION.md（当前运行时不依赖）。
 *
 * 所有记录只含指纹与非凭据元数据：节点 URL、UUID、密码绝不落库，
 * 检测历史同样不含凭据。
 */

import { StorageFactory, SettingsCache } from '../../storage-adapter.js';
import { KV_KEY_SETTINGS } from '../config.js';
import { getCookieSecret } from '../utils.js';
import { normalizeBlacklistState, emptyBlacklistState } from './blacklist.js';
import { normalizeRefreshHistoryState, emptyRefreshHistoryState } from './refresh-sync.js';
import { normalizeTaskState, emptyTaskState } from './batch-tasks.js';
import { normalizeNodeInspectionSettings } from './inspection-settings.js';

export const INSPECTION_KEYS = Object.freeze({
    BLACKLIST: 'misub_node_blacklist_v1',
    INSPECTION: 'misub_node_inspection_v1',
    REFRESH_HISTORY: 'misub_node_refresh_history_v1',
    TASKS: 'misub_inspection_tasks_v1',
    REFRESH_STATE: 'misub_node_refresh_state_v1',
});

const MAX_HISTORY_ENTRIES = 500;
const MAX_NODE_HISTORY = 20;

export async function resolveStorage(env, storage = null) {
    if (storage) return storage;
    return StorageFactory.createAdapter(env, await StorageFactory.getStorageType(env));
}

/**
 * 节点身份 HMAC 密钥：优先环境变量 NODE_IDENTITY_SECRET，
 * 否则复用已持久化的会话密钥（SYSTEM_COOKIE_SECRET，部署后稳定，
 * 保证指纹跨请求/跨重启不变）。两者都不可用时返回空串，
 * 指纹降级为 SHA-256 并标记 hmac:false。
 */
export async function resolveIdentitySecret(env) {
    const fromEnv = env?.NODE_IDENTITY_SECRET || env?.MISUB_NODE_IDENTITY_SECRET;
    if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
    try {
        const secret = await getCookieSecret(env);
        return typeof secret === 'string' ? secret : '';
    } catch {
        return '';
    }
}

export async function loadInspectionSettings(env, storage = null) {
    const adapter = await resolveStorage(env, storage);
    let settings = null;
    try {
        settings = (await adapter.get(KV_KEY_SETTINGS)) || (await SettingsCache.get(env));
    } catch {
        settings = await SettingsCache.get(env).catch(() => null);
    }
    return {
        settings: settings || {},
        nodeInspection: normalizeNodeInspectionSettings(settings?.nodeInspection),
    };
}

export async function loadBlacklistState(storage) {
    try {
        return normalizeBlacklistState(await storage.get(INSPECTION_KEYS.BLACKLIST));
    } catch {
        return emptyBlacklistState();
    }
}

export async function saveBlacklistState(storage, state) {
    await storage.put(INSPECTION_KEYS.BLACKLIST, normalizeBlacklistState(state));
}

export function emptyInspectionState() {
    return { version: 1, nodes: {}, history: [] };
}

export function normalizeInspectionState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyInspectionState();
    return {
        version: 1,
        nodes:
            raw.nodes && typeof raw.nodes === 'object' && !Array.isArray(raw.nodes)
                ? raw.nodes
                : {},
        history: Array.isArray(raw.history) ? raw.history.slice(-MAX_HISTORY_ENTRIES) : [],
    };
}

export async function loadInspectionState(storage) {
    try {
        return normalizeInspectionState(await storage.get(INSPECTION_KEYS.INSPECTION));
    } catch {
        return emptyInspectionState();
    }
}

export async function saveInspectionState(storage, state) {
    await storage.put(INSPECTION_KEYS.INSPECTION, normalizeInspectionState(state));
}

/**
 * 更新单节点检测状态并追加历史（历史条目只含非凭据字段）。
 * retentionDays 到期历史自动清理；单节点历史保留最近 20 条的计数在
 * 全局历史里按指纹过滤实现，不在节点记录里复制。
 */
export function upsertNodeInspection(state, fingerprint, patch, historyEntry = null, options = {}) {
    const next = normalizeInspectionState(state);
    const existing = next.nodes[fingerprint] || { fingerprint };
    next.nodes[fingerprint] = {
        ...existing,
        ...patch,
        fingerprint,
        updatedAt: new Date().toISOString(),
    };
    if (historyEntry) {
        const entry = {
            fingerprint,
            at: historyEntry.at || new Date().toISOString(),
            type: String(historyEntry.type || 'unknown'),
            status: String(historyEntry.status || 'unknown'),
            failureType: historyEntry.failureType || null,
            latencyMs: typeof historyEntry.latencyMs === 'number' ? historyEntry.latencyMs : null,
            entryIps: Array.isArray(historyEntry.entryIps) ? historyEntry.entryIps.slice(0, 8) : [],
            exitIp: historyEntry.exitIp || null,
            riskLevel: historyEntry.riskLevel || null,
            ipTypeLabel: historyEntry.ipTypeLabel || null,
        };
        next.history = [...next.history, entry];
        const retentionDays = Number(options.retentionDays) || 90;
        const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
        next.history = next.history
            .filter((item) => Date.parse(item.at || '') >= cutoff)
            .slice(-MAX_HISTORY_ENTRIES);
        // 单节点历史上限：超出时删该节点最旧条目
        const mine = next.history.filter((item) => item.fingerprint === fingerprint);
        if (mine.length > MAX_NODE_HISTORY) {
            const drop = new Set(mine.slice(0, mine.length - MAX_NODE_HISTORY));
            next.history = next.history.filter((item) => !drop.has(item));
        }
    }
    return next;
}

export async function loadRefreshHistoryState(storage) {
    try {
        return normalizeRefreshHistoryState(await storage.get(INSPECTION_KEYS.REFRESH_HISTORY));
    } catch {
        return emptyRefreshHistoryState();
    }
}

export async function saveRefreshHistoryState(storage, state) {
    await storage.put(INSPECTION_KEYS.REFRESH_HISTORY, normalizeRefreshHistoryState(state));
}

/** 每订阅源上次成功刷新的节点指纹集（刷新摘要对比基线，只存指纹+名称）。 */
export async function loadRefreshState(storage) {
    try {
        const raw = await storage.get(INSPECTION_KEYS.REFRESH_STATE);
        if (raw && typeof raw === 'object' && raw.bySource && typeof raw.bySource === 'object') {
            return { version: 1, bySource: raw.bySource };
        }
    } catch {
        /* 读失败按无基线处理 */
    }
    return { version: 1, bySource: {} };
}

export async function saveRefreshState(storage, state) {
    await storage.put(INSPECTION_KEYS.REFRESH_STATE, state);
}

export async function loadTaskState(storage) {
    try {
        return normalizeTaskState(await storage.get(INSPECTION_KEYS.TASKS));
    } catch {
        return emptyTaskState();
    }
}

export async function saveTaskState(storage, state) {
    await storage.put(INSPECTION_KEYS.TASKS, normalizeTaskState(state));
}
