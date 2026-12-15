/**
 * 规则页「测试运行」的前端模拟：按未保存的算子链估算节点数与样例名。
 * 语义与后端 functions/utils/operator-runner.js 对齐：
 * - filter 规则是 { pattern, flags } 对象（不是 keyword），按正则匹配名称/地区；
 * - 空规则/空协议/空地区列表 = 不限制（不是过滤全部）；
 * - 协议别名 socks->socks5、hy2->hysteria2；
 * - dedup 默认 server+port（includeProtocol 时带协议），mode=url 按完整链接，
 *   prefer.protocolOrder 优先保留；
 * - sort 按 keys（region customOrder / protocol / name / server / port）；
 * - rename 正则与模板改名（样例名可见），script DSL 只做 filter/rename 的近似。
 */

const PROTOCOL_ALIASES = { socks: 'socks5', hy2: 'hysteria2', shadowsocks: 'ss' };

export function normalizeSimProtocol(value) {
    const protocol = String(value || '')
        .trim()
        .toLowerCase();
    return PROTOCOL_ALIASES[protocol] || protocol;
}

function rulePatterns(rules) {
    if (!Array.isArray(rules)) return [];
    return rules
        .map((rule) => {
            if (typeof rule === 'string') return { pattern: rule.trim(), flags: 'i' };
            return { pattern: String(rule?.pattern || '').trim(), flags: rule?.flags || 'i' };
        })
        .filter((rule) => rule.pattern);
}

function matchesAnyRule(node, rules) {
    const candidates = [node.name, node.regionZh, node.region, node.regionCode]
        .filter(Boolean)
        .map(String);
    return rules.some(({ pattern, flags }) => {
        try {
            const re = new RegExp(pattern, String(flags).replace(/[gy]/g, ''));
            return candidates.some((text) => re.test(text));
        } catch {
            return candidates.some((text) => text.includes(pattern));
        }
    });
}

function valueList(values) {
    if (Array.isArray(values)) return values.map((v) => String(v ?? '').trim()).filter(Boolean);
    if (typeof values === 'string')
        return values.split(/[,，\n]/).map((v) => v.trim()).filter(Boolean);
    return [];
}

function renderTemplateName(template, node, index, counters, scope, offset) {
    const regionZh = node.regionZh || node.region || '';
    let groupKey = 'global';
    if (scope === 'region') groupKey = `r:${regionZh || 'Other'}`;
    else if (scope === 'protocol') groupKey = `p:${node.protocol || ''}`;
    else if (scope === 'regionProtocol') groupKey = `rp:${regionZh || 'Other'}|${node.protocol || ''}`;
    const groupIndex = (counters.get(groupKey) || 0) + 1;
    counters.set(groupKey, groupIndex);
    const vars = {
        name: node.name || '',
        subName: node.subscriptionName || node.subName || '',
        protocol: node.protocol || '',
        region: node.regionCode || node.region || '',
        regionZh,
        emoji: node.emoji || node.flag || '',
        server: node.server || node.host || '',
        port: node.port || '',
        index: groupIndex + offset - 1,
        globalIndex: index + offset,
    };
    return String(template).replace(/\{(\w+)(?::(\d+))?\}/g, (match, key, pad) => {
        const raw = vars[key];
        if (raw === undefined || raw === null) return '';
        let value = String(raw);
        if (pad) value = value.padStart(Number(pad), '0');
        return value;
    });
}

export function simulateOperatorChain(nodes, chain) {
    let list = (Array.isArray(nodes) ? nodes : []).map((node) => ({ ...node }));
    for (const op of Array.isArray(chain) ? chain : []) {
        if (!op || op.enabled === false) continue;
        const params = op.params || {};
        if (op.type === 'filter') {
            const include = params.include?.enabled ? rulePatterns(params.include.rules) : [];
            const exclude = params.exclude?.enabled ? rulePatterns(params.exclude.rules) : [];
            const protocols = params.protocols?.enabled
                ? valueList(params.protocols.values).map(normalizeSimProtocol)
                : [];
            const regions = params.regions?.enabled ? valueList(params.regions.values) : [];
            list = list.filter((node) => {
                if (include.length && !matchesAnyRule(node, include)) return false;
                if (exclude.length && matchesAnyRule(node, exclude)) return false;
                if (protocols.length && !protocols.includes(normalizeSimProtocol(node.protocol)))
                    return false;
                if (
                    regions.length &&
                    !regions.includes(node.regionZh) &&
                    !regions.includes(node.region) &&
                    !regions.includes(node.regionCode)
                )
                    return false;
                return true;
            });
        } else if (op.type === 'rename') {
            if (params.regex?.enabled) {
                const rules = rulePatterns(params.regex.rules);
                const rawRules = Array.isArray(params.regex.rules) ? params.regex.rules : [];
                list = list.map((node) => {
                    let name = String(node.name || '');
                    rawRules.forEach((rule, i) => {
                        const pattern = rules[i]?.pattern;
                        if (!pattern) return;
                        try {
                            name = name.replace(
                                new RegExp(pattern, rule.flags || 'gi'),
                                rule.replacement || ''
                            );
                        } catch {
                            /* 非法正则与后端一致：跳过该条 */
                        }
                    });
                    return { ...node, name: name.trim() || node.name };
                });
            }
            if (params.template?.enabled && params.template.template) {
                const counters = new Map();
                const scope = params.template.indexScope || params.template.scope || 'region';
                const offset = Number(params.template.offset || params.template.indexStart) || 1;
                list = list.map((node, index) => ({
                    ...node,
                    name:
                        renderTemplateName(
                            params.template.template,
                            node,
                            index,
                            counters,
                            scope,
                            offset
                        ) || node.name,
                }));
            }
        } else if (op.type === 'dedup') {
            const includeProtocol = params.includeProtocol !== false;
            const prefer = valueList(params.prefer?.protocolOrder).map(normalizeSimProtocol);
            const rank = (node) => {
                const idx = prefer.indexOf(normalizeSimProtocol(node.protocol));
                return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
            };
            const seen = new Map();
            for (const node of list) {
                const key =
                    params.mode === 'url'
                        ? String(node.url || `${node.name}|${node.server}|${node.port}`)
                        : `${includeProtocol ? `${normalizeSimProtocol(node.protocol)}|` : ''}${node.server || node.host || ''}:${node.port || ''}`;
                if (!seen.has(key)) {
                    seen.set(key, node);
                } else {
                    const existing = seen.get(key);
                    if (
                        rank(node) < rank(existing) ||
                        (rank(node) === rank(existing) &&
                            String(node.name || '').length > String(existing.name || '').length)
                    ) {
                        seen.set(key, node);
                    }
                }
            }
            list = [...seen.values()];
        } else if (op.type === 'sort') {
            const keys = Array.isArray(params.keys) ? params.keys : [];
            if (keys.length) {
                list = [...list].sort((a, b) => {
                    for (const k of keys) {
                        const order = k.order === 'desc' ? -1 : 1;
                        let diff = 0;
                        if (k.key === 'region' || k.key === 'regionZh') {
                            const custom = valueList(k.customOrder);
                            const ia = custom.indexOf(a.regionZh || a.region);
                            const ib = custom.indexOf(b.regionZh || b.region);
                            diff =
                                (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) -
                                (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
                            if (!diff)
                                diff = String(a.regionZh || a.region || '').localeCompare(
                                    String(b.regionZh || b.region || ''),
                                    'zh-CN'
                                );
                        } else if (k.key === 'protocol') {
                            const custom = valueList(k.customOrder).map(normalizeSimProtocol);
                            const ia = custom.indexOf(normalizeSimProtocol(a.protocol));
                            const ib = custom.indexOf(normalizeSimProtocol(b.protocol));
                            diff =
                                (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) -
                                (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
                        } else if (k.key === 'port') {
                            diff = (Number(a.port) || 0) - (Number(b.port) || 0);
                        } else if (k.key === 'server') {
                            diff = String(a.server || a.host || '').localeCompare(
                                String(b.server || b.host || '')
                            );
                        } else if (k.key === 'name') {
                            diff = String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN', {
                                numeric: true,
                            });
                        }
                        if (diff) return diff * order;
                    }
                    return 0;
                });
            }
        }
        // script DSL 不在前端模拟（后端受限 DSL 执行），数量保持不变
    }
    return list;
}
