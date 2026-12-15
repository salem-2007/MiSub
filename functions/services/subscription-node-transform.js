/**
 * 机场订阅级别的节点治理：算子链 + include/exclude 过滤。
 *
 * 这里是「机场订阅」这个数据来源的唯一处理入口：
 * - 订阅组输出时用它处理实时拉取的节点；
 * - 节点持久化写库时也用它，保证库里存的就是用户设置后的结果，
 *   而不是把原始垃圾节点整包存进去。
 */

import { parseNodeInfo } from '../modules/utils/geo-utils.js';
import { runOperatorChain } from '../utils/operator-runner.js';
import { parseFilterRuleText } from '../modules/utils/node-cleaner.js';

function ensureArray(value) {
    return Array.isArray(value) ? value : [];
}

function hasRuleText(value) {
    if (Array.isArray(value)) return value.some((line) => String(line || '').trim());
    return typeof value === 'string' && value.trim() !== '';
}

/**
 * 应用过滤规则（exclude / include，支持 --- 分隔与 keep: 前缀）
 *
 * 字段语义（此前 include 字段被静默忽略，URL ?include= 与订阅组 include 都不生效）：
 * - sub.exclude：历史字段，普通行=排除，keep: 行 / --- 之后=仅包含；
 * - sub.include / sub.filterInclude：普通行=仅包含（等价 keep:），keep: 同义；
 * - sub.filterExclude：同 exclude 语义。
 */
export function applyFilterRules(validNodes, sub) {
    if (!Array.isArray(validNodes) || !sub) return validNodes;
    let result = validNodes;

    const applyRuleText = (ruleText, plainLinesAreInclude) => {
        if (!hasRuleText(ruleText)) return;
        // include 字段的普通行转成 keep: 行，复用同一套解析（分隔符 / proto: 语义一致）
        const normalized = plainLinesAreInclude
            ? (Array.isArray(ruleText) ? ruleText : String(ruleText).split('\n'))
                  .map((line) => String(line || '').trim())
                  .filter(Boolean)
                  .map((line) =>
                      line === '---' || line.toLowerCase().startsWith('keep:')
                          ? line
                          : `keep:${line}`
                  )
                  .join('\n')
            : ruleText;
        const { includeRules: keepRules, excludeRules } = parseFilterRuleText(normalized);
        if (keepRules.hasRules) result = filterNodes(result, keepRules, 'include');
        if (excludeRules.hasRules) result = filterNodes(result, excludeRules, 'exclude');
    };

    applyRuleText(sub.include, true);
    applyRuleText(sub.filterInclude, true);
    applyRuleText(sub.exclude, false);
    applyRuleText(sub.filterExclude, false);
    return result;
}

/**
 * 订阅源级转换：算子链 + 文本过滤。
 * @param {string[]} nodeUrls
 * @param {Object} sub 机场订阅对象
 * @param {{ userAgent?: string, config?: Object }} [context]
 */
export async function applySubscriptionTransforms(nodeUrls, sub, context = {}) {
    if (!Array.isArray(nodeUrls) || nodeUrls.length === 0) return [];

    let processed = [...nodeUrls];

    let operators = ensureArray(sub?.operators);
    if (!operators.length && sub?.nodeTransform?.enabled && sub.nodeTransform.operators) {
        operators = ensureArray(sub.nodeTransform.operators);
    }

    if (operators.length > 0) {
        processed = await runOperatorChain(processed, operators, {
            subName: sub?.name,
            userAgent: context.userAgent,
            config: context.config,
        });
    }

    processed = applyFilterRules(processed, sub);
    return processed;
}


function filterNodes(nodes, rules, mode = 'exclude') {
    if (!rules || !rules.hasRules) return nodes;
    const isInclude = mode === 'include';

    const PROTOCOL_ALIASES = { socks: 'socks5', hy2: 'hysteria2', shadowsocks: 'ss' };
    const normalizeProtocol = (value) => {
        const protocol = String(value || '')
            .trim()
            .toLowerCase();
        return PROTOCOL_ALIASES[protocol] || protocol;
    };
    const allowedProtocols = new Set([...rules.protocols].map(normalizeProtocol));

    return nodes.filter((nodeLink) => {
        const nodeInfo = parseNodeInfo(nodeLink);
        const protocol = normalizeProtocol(nodeInfo.protocol);
        const nodeName = nodeInfo.name || '';
        const regionZh = nodeInfo.region || '';

        const protocolHit = protocol && allowedProtocols.has(protocol);
        let nameHit = false;
        if (rules.nameRegex) {
            nameHit = rules.nameRegex.test(nodeName) || rules.nameRegex.test(regionZh);
        }

        if (isInclude) return protocolHit || nameHit;
        return !(protocolHit || nameHit);
    });
}
