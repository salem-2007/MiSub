/**
 * MiSub Operator Runner
 * Implements Sub-Store like operators for node transformation.
 */

import * as NodeUtils from './node-transformer.js';
import { extractNodeRegion, getRegionEmoji } from '../modules/utils/geo-utils.js';
import { matchesDslCondition, renderDslTemplate } from './expression-dsl.js';

/**
 * 辅助函数：将规则模式规范化为正则表达式数组
 */
function normalizeRules(rules) {
    if (!rules) return [];
    if (!Array.isArray(rules)) {
        if (typeof rules === 'string')
            return rules
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean);
        return [];
    }

    let normalized = [];
    for (const rule of rules) {
        if (typeof rule === 'string') {
            // 支持在单个算子输入中通过 | 或 换行符 传递多个子规则
            const parts = rule
                .split(/\r?\n/)
                .map((p) => p.trim())
                .filter(Boolean);
            normalized.push(...parts);
        } else if (rule && typeof rule.pattern === 'string' && rule.pattern.trim()) {
            // 空 pattern 的规则行（UI 里刚添加还没填）必须丢弃：
            // 否则 include 会因「一条都匹配不上」把全部节点过滤掉。
            normalized.push(rule);
        }
    }
    return normalized;
}

/** 协议别名归一：UI/外部调用方写 socks、hy2 时与节点实际协议 socks5、hysteria2 对齐 */
const PROTOCOL_ALIASES = {
    socks: 'socks5',
    hy2: 'hysteria2',
    hysteria: 'hysteria2',
    shadow: 'ss',
    shadowsocks: 'ss',
};

export function normalizeOperatorProtocol(value) {
    const protocol = String(value || '')
        .trim()
        .toLowerCase();
    return PROTOCOL_ALIASES[protocol] || protocol;
}

/** values 字段兼容数组 / 逗号分隔字符串（TG 等外部调用方可能传字符串） */
function normalizeValueList(values) {
    if (Array.isArray(values)) {
        return values.map((v) => String(v ?? '').trim()).filter(Boolean);
    }
    if (typeof values === 'string') {
        return values
            .split(/[,，\n]/)
            .map((v) => v.trim())
            .filter(Boolean);
    }
    return [];
}

/**
 * Filter Operator
 */
function opFilter(nodes, params) {
    if (!params) return nodes;
    const { include, exclude, protocols, regions } = params;
    let result = [...nodes];

    if (include?.enabled) {
        const rules = normalizeRules(include.rules);
        if (rules.length > 0) {
            result = result.filter((r) => {
                const enriched = NodeUtils.ensureRegionInfo(r, true); // 强制获取元数据
                const matchRaw = NodeUtils.matchesRegexRules(r.name, rules);
                const matchClean = r.metadata?.cleanName
                    ? NodeUtils.matchesRegexRules(r.metadata.cleanName, rules)
                    : false;
                const matchRegion =
                    NodeUtils.matchesRegexRules(enriched.regionZh, rules) ||
                    NodeUtils.matchesRegexRules(enriched.region, rules) ||
                    NodeUtils.matchesRegexRules(enriched.regionCode, rules); // [新增] ISO 代码匹配

                return matchRaw || matchClean || matchRegion;
            });
        }
    }
    if (exclude?.enabled) {
        const rules = normalizeRules(exclude.rules);
        if (rules.length > 0) {
            result = result.filter((r) => {
                const enriched = NodeUtils.ensureRegionInfo(r, true); // 强制获取元数据
                const matchRaw = NodeUtils.matchesRegexRules(r.name, rules);
                const matchClean = r.metadata?.cleanName
                    ? NodeUtils.matchesRegexRules(r.metadata.cleanName, rules)
                    : false;
                const matchRegion =
                    NodeUtils.matchesRegexRules(enriched.regionZh, rules) ||
                    NodeUtils.matchesRegexRules(enriched.region, rules) ||
                    NodeUtils.matchesRegexRules(enriched.regionCode, rules); // [新增] ISO 代码匹配

                return !(matchRaw || matchClean || matchRegion);
            });
        }
    }
    if (protocols?.enabled) {
        const values = normalizeValueList(protocols.values);
        // 开了开关但还没选协议时视为不限制，而不是把全部节点过滤掉
        if (values.length > 0) {
            const allowed = new Set(values.map(normalizeOperatorProtocol));
            result = result.filter((r) => allowed.has(normalizeOperatorProtocol(r.protocol)));
        }
    }
    if (regions?.enabled) {
        const values = normalizeValueList(regions.values);
        if (values.length > 0) {
            // Ensure region info is present
            result = result.map((r) => NodeUtils.ensureRegionInfo(r, true));
            const allowed = new Set(values);
            const allowedUpper = new Set(values.map((v) => v.toUpperCase()));
            result = result.filter(
                (r) =>
                    allowed.has(r.regionZh) ||
                    allowed.has(r.region) ||
                    allowedUpper.has(String(r.region || '').toUpperCase())
            );
        }
    }
    return result;
}

/**
 * Rename Operator
 */
function opRename(nodes, params, context = {}) {
    if (!params) return nodes;
    const { regex, template } = params;
    let result = [...nodes];

    if (regex?.enabled) {
        const rules = normalizeRules(regex.rules);
        if (rules.length > 0) {
            result = result.map((r) => {
                const enriched = NodeUtils.ensureRegionInfo(r, true);
                const vars = {
                    name: r.name,
                    subName:
                        context?.subName ||
                        r.subName ||
                        r.subscriptionName ||
                        r.metadata?.subscriptionName ||
                        '',
                    protocol: r.protocol,
                    region: enriched.region,
                    regionZh: enriched.regionZh,
                    emoji: enriched.emoji,
                    server: r.server,
                    port: r.port,
                };

                // 核心增强：允许在正则替换中使用 {regionZh} 等变量
                const processedRules = rules.map((rule) => {
                    if (
                        typeof rule === 'object' &&
                        rule.replacement &&
                        rule.replacement.includes('{')
                    ) {
                        return {
                            ...rule,
                            replacement: NodeUtils.renderTemplate(rule.replacement, vars, r),
                        };
                    }
                    return rule;
                });

                const newName = NodeUtils.applyRegexRename(r.name, processedRules, r);
                if (newName !== r.name) {
                    return {
                        ...r,
                        name: newName,
                        url: NodeUtils.setNodeName(r.url, r.protocol, newName),
                    };
                }
                return r;
            });
        }
    }

    if (template?.enabled && template.template) {
        const counters = new Map();
        const rawScope = String(template.indexScope || template.scope || 'region');
        const scope =
            rawScope === 'region-protocol' || rawScope === 'region_protocol'
                ? 'regionProtocol'
                : rawScope; // 默认按地区分组计数，符合用户直觉

        result = result.map((r, index) => {
            const enriched = NodeUtils.ensureRegionInfo(r, true);

            // 确定索引分组键
            let groupKey = 'global';
            if (scope === 'region') groupKey = `r:${enriched.regionZh || 'Other'}`;
            else if (scope === 'protocol') groupKey = `p:${r.protocol}`;
            else if (scope === 'regionProtocol')
                groupKey = `rp:${enriched.regionZh || 'Other'}|${r.protocol}`;

            const groupIndex = (counters.get(groupKey) || 0) + 1;
            counters.set(groupKey, groupIndex);

            const vars = {
                name: r.name,
                subName:
                    context?.subName ||
                    r.subName ||
                    r.subscriptionName ||
                    r.metadata?.subscriptionName ||
                    '',
                protocol: r.protocol,
                region: enriched.region,
                regionZh: enriched.regionZh,
                emoji: enriched.emoji,
                server: r.server,
                port: r.port,
                index: groupIndex + (Number(template.offset || template.indexStart) || 1) - 1,
                globalIndex: index + (Number(template.offset || template.indexStart) || 1),
            };
            const newName = NodeUtils.renderTemplate(template.template, vars, r);

            if (newName !== r.name) {
                return {
                    ...r,
                    name: newName,
                    url: NodeUtils.setNodeName(r.url, r.protocol, newName),
                };
            }
            return r;
        });
    }

    return result;
}

/**
 * Script Operator (The heart of Sub-Store)
 */
async function opScript(nodes, params = {}, context) {
    const dsl = Array.isArray(params.dsl) ? params.dsl : params.action ? [params] : [];

    if (!dsl.length) {
        if (params.code || params.url) {
            console.warn('[Operator] Legacy script code is disabled; use params.dsl instead.');
        }
        return nodes;
    }

    let result = nodes.map((r) => NodeUtils.ensureRegionInfo(r, true));

    for (const step of dsl) {
        const action = String(step?.action || '').toLowerCase();
        if (action === 'filter') {
            result = result.filter((node, index) =>
                matchesDslCondition({ ...node, index: index + 1 }, step)
            );
            continue;
        }
        if (action === 'rename') {
            const template = step.template || step.expression;
            if (!template) continue;
            result = result.map((node, index) => {
                const nextName =
                    renderDslTemplate(template, {
                        ...node,
                        index: index + 1,
                        target: context?.target || '',
                    }) || node.name;
                if (nextName === node.name) return node;
                return {
                    ...node,
                    name: nextName,
                    url: NodeUtils.setNodeName(node.url, node.protocol, nextName),
                    metadata: node.metadata
                        ? { ...node.metadata, cleanName: nextName }
                        : node.metadata,
                };
            });
        }
    }

    return result;
}

/**
 * Main Entry Point for Operator Chain
 */
export async function runOperatorChain(nodeUrls, operators, context = {}) {
    // 兼容外部调用方把算子链存成 JSON 字符串
    if (typeof operators === 'string' && operators.trim()) {
        try {
            operators = JSON.parse(operators);
        } catch {
            return nodeUrls;
        }
    }
    if (!Array.isArray(operators) || operators.length === 0) {
        return nodeUrls;
    }

    // 1. Convert URLs to Records
    let records = NodeUtils.nodeUrlsToRecords(nodeUrls, {
        needServerPort: true,
        ensureRegion: false,
    });
    const metadataByUrl =
        context.nodeMetadataByUrl instanceof Map
            ? context.nodeMetadataByUrl
            : new Map(Object.entries(context.nodeMetadataByUrl || {}));
    if (metadataByUrl.size > 0) {
        records = records.map((record) => ({
            ...record,
            ...(metadataByUrl.get(record.url) || {}),
        }));
    }

    const ua = (context.userAgent || '').toLowerCase();
    const platform = {
        isClash: /clash|mihomo|stash|meta|verge/i.test(ua),
        isSurge: /surge/i.test(ua),
        isQuanX: /quantumult/i.test(ua),
        isLoon: /loon/i.test(ua),
        isShadowrocket: /shadowrocket/i.test(ua),
        isSingBox: /sing-box|singbox/i.test(ua),
        userAgent: context.userAgent,
        target: context.target || 'base64',
    };

    const enrichedContext = { ...context, ...platform };

    // 2. Run Operators sequentially
    for (const op of operators) {
        if (!op || typeof op !== 'object') continue;
        const type = String(op.type || '').toLowerCase();
        const { params, enabled } = op;
        if (enabled === false) continue;

        switch (type) {
            case 'filter':
                records = opFilter(records, params);
                break;
            case 'rename':
                records = opRename(records, params, enrichedContext);
                break;
            case 'script':
                records = await opScript(records, params, enrichedContext);
                break;
            case 'sort':
                if (params && Array.isArray(params.keys) && params.keys.length > 0) {
                    const needsRegion = params.keys.some(
                        (k) => k.key === 'region' || k.key === 'regionZh'
                    );
                    if (needsRegion) {
                        records = records.map((r) => NodeUtils.ensureRegionInfo(r, true));
                    }
                    // 协议 customOrder 里的别名（socks/hy2）先归一，否则排序键永远命不中
                    const keys = params.keys.map((k) =>
                        k?.key === 'protocol' && Array.isArray(k.customOrder)
                            ? { ...k, customOrder: k.customOrder.map(normalizeOperatorProtocol) }
                            : k
                    );
                    records = records.map((r) => ({
                        ...r,
                        protocol: normalizeOperatorProtocol(r.protocol),
                    }));
                    records.sort(
                        NodeUtils.makeComparator({
                            keys,
                            nameIgnoreEmoji: params.nameIgnoreEmoji,
                        })
                    );
                }
                break;
            case 'dedup': {
                const includeProtocol = params?.includeProtocol !== false;
                const mode = String(params?.mode || 'serverPort');
                const preferOrder = normalizeValueList(params?.prefer?.protocolOrder).map(
                    normalizeOperatorProtocol
                );
                const preferRank = (record) => {
                    const idx = preferOrder.indexOf(normalizeOperatorProtocol(record.protocol));
                    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
                };
                const seenNodes = new Map();
                for (const r of records) {
                    // mode=url：按完整链接去重（仅名称不同不算重复，与 UI「完整链接」一致）；
                    // 默认 serverPort：同服务器+端口视为重复。
                    const key =
                        mode === 'url'
                            ? String(r.url || '')
                            : includeProtocol
                              ? `${normalizeOperatorProtocol(r.protocol)}|${r.server}:${r.port}`
                              : `${r.server}:${r.port}`;
                    if (!seenNodes.has(key)) {
                        seenNodes.set(key, r);
                    } else {
                        const existing = seenNodes.get(key);
                        const rankDiff = preferRank(r) - preferRank(existing);
                        if (
                            rankDiff < 0 ||
                            (rankDiff === 0 &&
                                (r.name || '').length > (existing.name || '').length)
                        ) {
                            seenNodes.set(key, r);
                        }
                    }
                }
                records = Array.from(seenNodes.values());
                break;
            }
        }
    }

    // 3. Convert Records back to URLs
    return NodeUtils.recordsToNodeUrls(records);
}
