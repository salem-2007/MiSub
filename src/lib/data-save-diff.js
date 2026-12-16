//
// src/lib/data-save-diff.js
//
// 前端保存（POST /api/misubs）的增量 diff 计算。
//
// 背景：全量保存每次把全部订阅/手动节点 + 订阅组发给服务端，条目多时
// 请求体过大、服务端处理重，容易 503。改为与「上次保存/拉取的快照」
// 对比，只发送变化条目 + 当前完整顺序：
//
//   { diff: {
//       subscriptions: { added: [条目], updated: [条目], removed: [id] },
//       profiles:      { added: [条目], updated: [条目], removed: [id] },
//       order: { subscriptions: [id...], profiles: [id...] },
//   } }
//
// added / updated 为完整条目（已做与全量保存相同的 sanitized 处理），
// removed 为 id 数组，order 为当前完整顺序（后端据此处理重排，
// 也据此校验 diff 应用后的集合是否与前端一致）。
//
// 安全回退：快照为空但当前非空、任一条目缺 id、id 重复、或变化条目
// 占比 > 80%（接近全量）时，回退到旧的全量载荷 { misubs, profiles }，
// 避免异常状态下用 diff 丢数据。无任何变化（含顺序未变）时返回 noop，
// 调用方直接视为保存成功、不发请求。
//

/** 变化条目占比超过此值时回退全量保存 */
export const DIFF_FULL_FALLBACK_RATIO = 0.8;

/**
 * 订阅条目发往服务端前的清理（与旧全量保存口径一致）：
 * isUpdating 是前端瞬时状态，nodeCacheUpdatedAt / nodeCacheCount 是
 * 服务端维护的缓存元数据，都不由前端回写。
 */
export function sanitizeSubscriptionForSave(sub) {
    const { isUpdating, nodeCacheUpdatedAt, nodeCacheCount, ...rest } = sub || {};
    return rest;
}

/**
 * 订阅组条目发往服务端前的清理（与旧全量保存口径一致）：
 * ruleLevel 归一化（兼容旧字段 clashRuleLevel），并删掉旧字段。
 */
export function sanitizeProfileForSave(profile) {
    const normalizedProfile = { ...(profile || {}) };
    normalizedProfile.ruleLevel =
        normalizedProfile.ruleLevel || normalizedProfile.clashRuleLevel || '';
    delete normalizedProfile.clashRuleLevel;
    return normalizedProfile;
}

/**
 * 比较口径：在 sanitized 基础上再剔除服务端维护、前端不回写的字段。
 * downloadCount（订阅组被订阅次数）、nodeCache*（保护性缓存元数据）、
 * isUpdating（前端瞬时状态）的变化都不应触发 updated——快照里带有
 * 这些字段，若不剔除，每次保存都会误判为条目已变更。
 * 注意：剔除只用于比较；added/updated 实际发送的条目仍按上面的
 * sanitized 口径（例如 downloadCount 会随条目一起发送，与全量一致）。
 */
function canonicalForCompare(sanitizedEntry) {
    const canonical = {};
    for (const [key, value] of Object.entries(sanitizedEntry)) {
        if (key === 'isUpdating' || key === 'downloadCount' || key.startsWith('nodeCache')) {
            continue;
        }
        canonical[key] = value;
    }
    return canonical;
}

function isMissingId(entry) {
    return !entry || entry.id === undefined || entry.id === null || entry.id === '';
}

/** 列表内 id 是否齐全且不重复（跨集合的同 id 不算重复，命名空间独立） */
function hasValidIds(list) {
    const seen = new Set();
    for (const entry of list) {
        if (isMissingId(entry) || seen.has(entry.id)) return false;
        seen.add(entry.id);
    }
    return true;
}

function diffCollection(currentList, snapshotList, sanitize) {
    const snapshotById = new Map(snapshotList.map((entry) => [entry.id, entry]));
    const currentIds = new Set(currentList.map((entry) => entry.id));

    const added = [];
    const updated = [];
    for (const entry of currentList) {
        const sanitized = sanitize(entry);
        const snapshotEntry = snapshotById.get(entry.id);
        if (!snapshotEntry) {
            added.push(sanitized);
        } else if (
            JSON.stringify(canonicalForCompare(sanitized)) !==
            JSON.stringify(canonicalForCompare(sanitize(snapshotEntry)))
        ) {
            // 前后端同源对象、键序稳定，JSON.stringify 足够判定相等；
            // 键序不同导致的误判至多多发一条 updated，不会丢数据。
            updated.push(sanitized);
        }
    }

    const removed = snapshotList.filter((entry) => !currentIds.has(entry.id)).map((e) => e.id);
    const order = currentList.map((entry) => entry.id);
    const snapshotOrder = snapshotList.map((entry) => entry.id);
    const orderChanged =
        order.length !== snapshotOrder.length ||
        order.some((id, index) => id !== snapshotOrder[index]);

    return { added, updated, removed, order, orderChanged };
}

/**
 * 计算保存载荷。
 * @param {{ subscriptions?: Array, profiles?: Array }} current 当前前端数据
 * @param {{ subscriptions?: Array, profiles?: Array }} snapshot 上次保存/拉取的快照（深拷贝）
 * @returns {{ type: 'noop'|'diff'|'full', payload: Object|null }}
 *   - noop：无任何变化，payload 为 null，调用方不发请求、直接视为成功
 *   - diff：payload 为 { diff: {...} } 增量载荷
 *   - full：payload 为 { misubs, profiles } 全量载荷（安全回退）
 */
export function buildSavePayload(current, snapshot) {
    const currentSubs = current?.subscriptions || [];
    const currentProfiles = current?.profiles || [];
    const snapshotSubs = snapshot?.subscriptions || [];
    const snapshotProfiles = snapshot?.profiles || [];

    const fullPayload = () => ({
        type: 'full',
        payload: {
            misubs: currentSubs.map(sanitizeSubscriptionForSave),
            profiles: currentProfiles.map(sanitizeProfileForSave),
        },
    });

    // 任一条目缺 id 或 id 重复：diff 无法可靠定位条目，回退全量。
    if (
        !hasValidIds(currentSubs) ||
        !hasValidIds(currentProfiles) ||
        !hasValidIds(snapshotSubs) ||
        !hasValidIds(snapshotProfiles)
    ) {
        return fullPayload();
    }

    const currentTotal = currentSubs.length + currentProfiles.length;
    const snapshotTotal = snapshotSubs.length + snapshotProfiles.length;

    // 快照为空但当前非空：没有可信的对比基准（例如未拉取就直接保存），回退全量。
    if (snapshotTotal === 0 && currentTotal > 0) {
        return fullPayload();
    }

    const subscriptions = diffCollection(currentSubs, snapshotSubs, sanitizeSubscriptionForSave);
    const profiles = diffCollection(currentProfiles, snapshotProfiles, sanitizeProfileForSave);

    const changedCount =
        subscriptions.added.length +
        subscriptions.updated.length +
        subscriptions.removed.length +
        profiles.added.length +
        profiles.updated.length +
        profiles.removed.length;

    if (changedCount === 0 && !subscriptions.orderChanged && !profiles.orderChanged) {
        return { type: 'noop', payload: null };
    }

    // 变化接近全量时 diff 省不了多少、风险反而更高，回退全量。
    // 分母取当前/快照条目数的较大者，删除大半、新增大半都覆盖得到；
    // 纯重排 changedCount 为 0，只发 order，不受此规则影响。
    const denominator = Math.max(currentTotal, snapshotTotal, 1);
    if (changedCount / denominator > DIFF_FULL_FALLBACK_RATIO) {
        return fullPayload();
    }

    return {
        type: 'diff',
        payload: {
            diff: {
                subscriptions: {
                    added: subscriptions.added,
                    updated: subscriptions.updated,
                    removed: subscriptions.removed,
                },
                profiles: {
                    added: profiles.added,
                    updated: profiles.updated,
                    removed: profiles.removed,
                },
                order: {
                    subscriptions: subscriptions.order,
                    profiles: profiles.order,
                },
            },
        },
    };
}

/**
 * 合并服务端保存响应中的订阅列表。
 * 响应仍是全量，但不再带 nodeCacheUpdatedAt / nodeCacheCount——
 * 按 id 保留本地已有的这两个字段，避免保存一次缓存信息就从 UI 消失；
 * 服务端若带了则以服务端为准。isUpdating 一律置 false（保存已结束）。
 */
export function mergeSavedSubscriptions(localSubs, responseSubs) {
    const localById = new Map((localSubs || []).map((sub) => [sub?.id, sub]));
    return (responseSubs || []).map((sub) => {
        const local = localById.get(sub?.id);
        const merged = { ...sub, isUpdating: false };
        if (merged.nodeCacheUpdatedAt === undefined && local?.nodeCacheUpdatedAt !== undefined) {
            merged.nodeCacheUpdatedAt = local.nodeCacheUpdatedAt;
        }
        if (merged.nodeCacheCount === undefined && local?.nodeCacheCount !== undefined) {
            merged.nodeCacheCount = local.nodeCacheCount;
        }
        return merged;
    });
}
