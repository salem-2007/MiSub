/**
 * 统一订阅输出过滤层。
 *
 * 所有输出格式（Clash/Mihomo/sing-box/Base64/Surge/Loon/QuanX/Egern/明文）
 * 都由同一份节点 URL 列表转换而来，因此过滤必须在「订阅组生成阶段」
 * （generateCombinedNodeList 聚合后、格式转换前）统一执行一次，
 * 而不是在各格式转换器里各写一份——保证各格式过滤结果一致。
 *
 * 过滤条件：
 * 1. 黑名单已排除节点（软删除，含恢复候选——候选在用户恢复前不输出）；
 * 2. 已禁用节点（disabledFingerprints；订阅源/手动节点 enabled=false
 *    已在上游排除，这里再兜底节点级禁用标记）；
 * 3. 用户开启 hideUnavailable 时隐藏检测状态为 unavailable 的节点。
 *    未知/未检测/检测失败/不支持一律不隐藏，不能把未知当不可用。
 *
 * 检测数据（风险评分、IP 情报等）只存在服务端状态里，从不写入节点行，
 * 因此公开订阅不携带任何检测/管理数据。
 */

import { fingerprintNodes } from './node-identity.js';
import { excludedFingerprintSet } from './blacklist.js';

export const AVAILABILITY_STATUSES = Object.freeze([
    'available',
    'unavailable',
    'checking',
    'not-checked',
    'check-failed',
    'unsupported',
]);

/**
 * 纯过滤：调用方已算好每行指纹时使用。
 * @param {string[]} lines 节点 URL 行
 * @param {Object} options
 * @param {string[]} options.fingerprints 与 lines 等长的指纹数组
 * @param {Set<string>} [options.excluded] 黑名单指纹集
 * @param {Set<string>} [options.disabled] 已禁用指纹集
 * @param {Map<string,Object>|Object} [options.inspectionByFingerprint] 指纹→检测状态
 * @param {boolean} [options.hideUnavailable]
 */
export function filterNodeLines(lines, options = {}) {
    const list = Array.isArray(lines) ? lines : [];
    const fingerprints = Array.isArray(options.fingerprints) ? options.fingerprints : [];
    const excluded =
        options.excluded instanceof Set ? options.excluded : new Set(options.excluded || []);
    const disabled =
        options.disabled instanceof Set ? options.disabled : new Set(options.disabled || []);
    const inspection = options.inspectionByFingerprint || {};
    const getInspection = (fp) => (inspection instanceof Map ? inspection.get(fp) : inspection[fp]);
    const hideUnavailable = options.hideUnavailable === true;

    const kept = [];
    const removed = [];
    list.forEach((line, index) => {
        const fingerprint = fingerprints[index] || '';
        if (fingerprint && excluded.has(fingerprint)) {
            removed.push({ fingerprint, reason: 'blacklisted' });
            return;
        }
        if (fingerprint && disabled.has(fingerprint)) {
            removed.push({ fingerprint, reason: 'disabled' });
            return;
        }
        const state = fingerprint ? getInspection(fingerprint) : null;
        if (state?.disabled === true) {
            removed.push({ fingerprint, reason: 'disabled' });
            return;
        }
        if (hideUnavailable && state?.availability?.status === 'unavailable') {
            removed.push({ fingerprint, reason: 'unavailable-hidden' });
            return;
        }
        kept.push(line);
    });
    return {
        kept,
        removed,
        stats: {
            total: list.length,
            kept: kept.length,
            blacklisted: removed.filter((r) => r.reason === 'blacklisted').length,
            disabled: removed.filter((r) => r.reason === 'disabled').length,
            unavailableHidden: removed.filter((r) => r.reason === 'unavailable-hidden').length,
        },
    };
}

/**
 * 统一过滤入口：算指纹 + 过滤。黑名单为空且不隐藏不可用且无禁用标记时
 * 直接返回原列表（零开销，旧行为不变）。
 */
export async function applyUnifiedOutputFilter(lines, options = {}) {
    const list = Array.isArray(lines) ? lines : [];
    const excluded = options.blacklistState
        ? excludedFingerprintSet(options.blacklistState)
        : options.excluded instanceof Set
          ? options.excluded
          : new Set(options.excluded || []);
    const inspection = options.inspectionByFingerprint || {};
    const inspectionEntries =
        inspection instanceof Map ? [...inspection.values()] : Object.values(inspection);
    const hasDisabledMark = inspectionEntries.some((entry) => entry?.disabled === true);
    const hideUnavailable = options.hideUnavailable === true;
    const disabled =
        options.disabled instanceof Set ? options.disabled : new Set(options.disabled || []);

    if (
        list.length === 0 ||
        (excluded.size === 0 && disabled.size === 0 && !hasDisabledMark && !hideUnavailable)
    ) {
        return {
            kept: list,
            removed: [],
            stats: {
                total: list.length,
                kept: list.length,
                blacklisted: 0,
                disabled: 0,
                unavailableHidden: 0,
            },
            skipped: true,
        };
    }

    const identities = await fingerprintNodes(list, options.secret || '');
    return {
        ...filterNodeLines(list, {
            fingerprints: identities.map((item) => item.fingerprint),
            excluded,
            disabled,
            inspectionByFingerprint: inspection,
            hideUnavailable,
        }),
        skipped: false,
    };
}
