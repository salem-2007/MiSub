/**
 * 订阅刷新与黑名单同步（纯逻辑）。
 *
 * 刷新流程：解析节点 → 算指纹 → 查黑名单（默认策略 A 继续排除）→
 * 按订阅源独立策略处理 → 生成刷新摘要。
 *
 * 安全约束：
 * - 刷新失败/空内容/解析全失败时绝不判定「机场删了全部节点」，
 *   不产生失效黑名单候选、不计移除；
 * - 策略 C 只标记可清理候选，真正清理必须用户确认（见 blacklist.js）；
 * - 策略 B 的重新获取节点只是恢复候选，恢复前仍不输出。
 */

import { normalizeBlacklistState } from './blacklist.js';
import { REFRESH_POLICIES } from './inspection-settings.js';

export function resolveRefreshPolicy(subscription, settings) {
    const perSource = subscription?.nodeRefreshPolicy;
    if (REFRESH_POLICIES.includes(perSource)) return perSource;
    const fallback = settings?.blacklist?.defaultRefreshPolicy;
    return REFRESH_POLICIES.includes(fallback) ? fallback : 'keep-excluded';
}

/**
 * 计算一次刷新摘要。
 * @param {Object} input
 * @param {Array<{fingerprint:string,name?:string}>} input.previous 上次成功刷新的节点指纹集
 * @param {Array<{fingerprint:string,name?:string}>} input.current 本次解析出的节点
 * @param {Object} input.blacklistState 黑名单状态
 * @param {string} [input.policy] 该订阅源刷新策略
 * @param {boolean} [input.fetchOk] 本次是否成功获取并解析（失败/空内容传 false）
 * @param {number} [input.parseFailures] 解析失败条数
 * @param {Map|Object} [input.inspectionByFingerprint] 检测状态（统计不可用/恢复）
 * @param {string} [input.sourceId]
 */
export function computeRefreshSummary(input = {}) {
    const policy = REFRESH_POLICIES.includes(input.policy) ? input.policy : 'keep-excluded';
    const blacklist = normalizeBlacklistState(input.blacklistState);
    const previous = Array.isArray(input.previous) ? input.previous : [];
    const current = Array.isArray(input.current) ? input.current : [];
    const parseFailures = Math.max(0, Number(input.parseFailures) || 0);
    const fetchOk = input.fetchOk !== false && current.length > 0;

    const summary = {
        sourceId: input.sourceId ? String(input.sourceId) : null,
        // 存订阅名：订阅被删后刷新历史仍能显示名字，不露内部 ID
        sourceName: String(input.sourceName || ''),
        policy,
        fetchOk,
        guard: null,
        added: 0,
        updated: 0,
        removed: 0,
        blacklistFiltered: 0,
        unavailable: 0,
        recoveredCandidates: 0,
        parseFailed: parseFailures,
        total: current.length,
        keptFingerprints: [],
        candidateFingerprints: [],
        staleBlacklistCandidates: [],
        at: input.now || new Date().toISOString(),
    };

    if (!fetchOk) {
        // 失败/空内容：不误清理、不误报移除，黑名单原样保留
        summary.guard = input.fetchOk === false ? 'fetch-failed' : 'empty-content';
        summary.total = 0;
        return summary;
    }

    const previousByFp = new Map(previous.map((item) => [item.fingerprint, item]));
    const currentFps = new Set();
    const inspection = input.inspectionByFingerprint || {};
    const getInspection = (fp) => (inspection instanceof Map ? inspection.get(fp) : inspection[fp]);

    for (const item of current) {
        const fingerprint = String(item?.fingerprint || '');
        if (!fingerprint || currentFps.has(fingerprint)) continue;
        currentFps.add(fingerprint);
        const before = previousByFp.get(fingerprint);
        if (!before) summary.added += 1;
        else if (String(before.name || '') !== String(item.name || '')) summary.updated += 1;

        const record = blacklist.records[fingerprint];
        if (record) {
            summary.blacklistFiltered += 1;
            if (policy === 'allow-reacquire') {
                summary.recoveredCandidates += 1;
                summary.candidateFingerprints.push(fingerprint);
            }
            continue;
        }
        summary.keptFingerprints.push(fingerprint);
        if (getInspection(fingerprint)?.availability?.status === 'unavailable') {
            summary.unavailable += 1;
        }
    }

    for (const fingerprint of previousByFp.keys()) {
        if (!currentFps.has(fingerprint)) summary.removed += 1;
    }

    if (policy === 'cleanup-stale') {
        // 只列候选：属于该订阅源、且本次成功刷新中已不存在的黑名单记录
        summary.staleBlacklistCandidates = Object.values(blacklist.records)
            .filter(
                (record) =>
                    record.origin === 'subscription' &&
                    (!summary.sourceId || record.sourceId === summary.sourceId) &&
                    !currentFps.has(record.fingerprint)
            )
            .map((record) => record.fingerprint);
    }

    return summary;
}

/** 摘要指纹：节点集/计数没变时不重复写刷新历史（避免每次输出都写存储）。 */
export function refreshSummarySignature(summary) {
    if (!summary) return '';
    return JSON.stringify([
        summary.sourceId,
        summary.policy,
        summary.fetchOk,
        summary.added,
        summary.updated,
        summary.removed,
        summary.blacklistFiltered,
        summary.unavailable,
        summary.recoveredCandidates,
        summary.parseFailed,
        summary.total,
        [...(summary.keptFingerprints || [])].sort().join(','),
        [...(summary.staleBlacklistCandidates || [])].sort().join(','),
    ]);
}

const MAX_REFRESH_HISTORY = 100;

export function emptyRefreshHistoryState() {
    return { version: 1, entries: [], lastSignatureBySource: {} };
}

export function normalizeRefreshHistoryState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyRefreshHistoryState();
    return {
        version: 1,
        entries: Array.isArray(raw.entries) ? raw.entries.slice(-MAX_REFRESH_HISTORY) : [],
        lastSignatureBySource:
            raw.lastSignatureBySource && typeof raw.lastSignatureBySource === 'object'
                ? raw.lastSignatureBySource
                : {},
    };
}

/**
 * 追加刷新历史（同源同签名去重）。摘要里不含节点 URL/凭据；
 * keptFingerprints 体积大，历史里只存计数与候选/失效清单。
 */
export function appendRefreshHistory(state, summary) {
    const next = normalizeRefreshHistoryState(state);
    if (!summary) return { state: next, appended: false };
    const signature = refreshSummarySignature(summary);
    const sourceKey = summary.sourceId || 'unknown';
    if (next.lastSignatureBySource[sourceKey] === signature) {
        return { state: next, appended: false };
    }
    const { keptFingerprints, ...rest } = summary;
    next.entries = [...next.entries, { ...rest, kept: (keptFingerprints || []).length }].slice(
        -MAX_REFRESH_HISTORY
    );
    next.lastSignatureBySource[sourceKey] = signature;
    return { state: next, appended: true };
}
