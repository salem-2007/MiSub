/**
 * Clash/Mihomo 输出增强层（默认关闭）。
 *
 * 借鉴「分流组逐个开关 / 链式组配置 / DNS 预设 / 监听端口 / 自定义规则」的
 * 功能思路（见 docs/SUBBOOST-ANALYSIS.md 的许可证边界），全部为本项目自有实现，
 * 只使用 Mihomo 官方配置语义（dialer-proxy、listeners、rule-providers）。
 *
 * 约束：
 * - settings.clashEnhance.enabled !== true 时所有函数原样返回，旧订阅链接输出不变。
 * - 只新增 settings 字段，不改现有字段结构。
 * - 节点/组引用按名称匹配，匹配不到静默跳过，刷新后节点消失不让整份配置报错。
 */

/** 可逐个开关的分流组（名称与 builtin-rules-provider 的组定义一致） */
export const TOGGLEABLE_GROUPS = Object.freeze([
    '🎬 视频广告',
    '🎥 流媒体',
    '🍎 Apple',
    'Ⓜ️ Microsoft',
    '📲 Telegram',
    '🎧 Spotify',
    '🎮 游戏平台',
]);

/** 启用某组时需要联动的规则行（组不在当前档位时补齐；已在档位内则不重复添加） */
const GROUP_RULE_LINES = Object.freeze({
    '🎬 视频广告': ['RULE-SET,ADS,🎬 视频广告'],
    '🎥 流媒体': ['RULE-SET,STREAM,🎥 流媒体'],
    '🍎 Apple': ['RULE-SET,APPLE,🍎 Apple'],
    'Ⓜ️ Microsoft': ['RULE-SET,MICROSOFT,Ⓜ️ Microsoft'],
    '📲 Telegram': ['RULE-SET,SOCIAL,📲 Telegram'],
    // Spotify / 游戏平台在 FULL 档只有组没有规则，这里补上自有域名规则，
    // 否则勾选启用后组永远不会被命中。
    '🎧 Spotify': [
        'DOMAIN-SUFFIX,spotify.com,🎧 Spotify',
        'DOMAIN-SUFFIX,scdn.co,🎧 Spotify',
        'DOMAIN-SUFFIX,spotifycdn.com,🎧 Spotify',
    ],
    '🎮 游戏平台': [
        'DOMAIN-SUFFIX,steampowered.com,🎮 游戏平台',
        'DOMAIN-SUFFIX,steamcommunity.com,🎮 游戏平台',
        'DOMAIN-SUFFIX,epicgames.com,🎮 游戏平台',
        'DOMAIN-SUFFIX,riotgames.com,🎮 游戏平台',
    ],
});

const CUSTOM_RULE_TYPES = new Set([
    'DOMAIN',
    'DOMAIN-SUFFIX',
    'DOMAIN-KEYWORD',
    'DOMAIN-REGEX',
    'IP-CIDR',
    'IP-CIDR6',
    'IP-ASN',
    'GEOIP',
    'GEOSITE',
    'DST-PORT',
    'SRC-PORT',
    'SRC-IP-CIDR',
    'PROCESS-NAME',
    'PROCESS-PATH',
    // RULE-SET 的 provider 必须已存在（内置 provider 或模板自带），由 validProviders 校验
    'RULE-SET',
]);

const CHAIN_GROUP_TYPES = new Set(['select', 'url-test', 'fallback', 'load-balance']);

/** 归一化 settings.clashEnhance，非法值一律降级为关闭/空 */
export function normalizeClashEnhance(raw) {
    const empty = {
        enabled: false,
        groups: { enable: [], disable: [] },
        dnsPreset: '',
        chainGroups: [],
        listeners: [],
        customRules: { prepend: [], append: [] },
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled !== true) {
        return empty;
    }
    const strList = (v) =>
        Array.isArray(v) ? [...new Set(v.map((x) => String(x || '').trim()).filter(Boolean))] : [];
    return {
        enabled: true,
        groups: {
            enable: strList(raw.groups?.enable).filter((n) => TOGGLEABLE_GROUPS.includes(n)),
            disable: strList(raw.groups?.disable).filter((n) => TOGGLEABLE_GROUPS.includes(n)),
        },
        dnsPreset: ['doh-strict', 'minimal'].includes(raw.dnsPreset) ? raw.dnsPreset : '',
        chainGroups: (Array.isArray(raw.chainGroups) ? raw.chainGroups : [])
            .map((g) => ({
                name: String(g?.name || '').trim(),
                relay: strList(g?.relay),
                targets: strList(g?.targets),
                type: CHAIN_GROUP_TYPES.has(g?.type) ? g.type : 'select',
            }))
            .filter((g) => g.name && g.relay.length && g.targets.length)
            .slice(0, 8),
        listeners: (Array.isArray(raw.listeners) ? raw.listeners : [])
            .map((l) => ({ target: String(l?.target || '').trim(), port: Number(l?.port) }))
            .filter((l) => l.target && Number.isInteger(l.port))
            .slice(0, 16),
        customRules: {
            prepend: strList(raw.customRules?.prepend).slice(0, 100),
            append: strList(raw.customRules?.append).slice(0, 100),
        },
    };
}

/**
 * 分流组开关：disable 移除组并删掉指向它的规则；enable 从全量组定义中补齐缺失组
 * 并插入联动规则（插在国内直连规则之前，保证优先级）。
 * @param {Object[]} groups 当前档位生成的策略组
 * @param {string[]} ruleLines 原始规则行（翻译前）
 * @param {Object[]} allGroups 全量（FULL 档）组定义，用于补齐
 * @param {Object} enhance normalizeClashEnhance 的结果
 */
export function applyGroupToggles(groups, ruleLines, allGroups, enhance) {
    if (!enhance.enabled) return { groups, ruleLines };
    const disable = new Set(enhance.groups.disable);
    let nextGroups = groups.filter((g) => !disable.has(g.name));
    let nextRules = ruleLines.filter((line) => {
        const target = String(line).split(',')[2];
        return !disable.has(target);
    });

    const existing = new Set(nextGroups.map((g) => g.name));
    const insertAt = () => {
        const idx = nextRules.findIndex((l) => String(l).startsWith('RULE-SET,CN_DOMAIN'));
        return idx === -1 ? Math.max(0, nextRules.length - 1) : idx;
    };
    for (const name of enhance.groups.enable) {
        if (disable.has(name)) continue;
        if (!existing.has(name)) {
            const def = (allGroups || []).find((g) => g.name === name);
            if (!def) continue;
            nextGroups = [...nextGroups, { ...def, proxies: [...(def.proxies || [])] }];
            existing.add(name);
        }
        const lines = (GROUP_RULE_LINES[name] || []).filter((l) => !nextRules.includes(l));
        if (lines.length) {
            const at = insertAt();
            nextRules = [...nextRules.slice(0, at), ...lines, ...nextRules.slice(at)];
        }
    }
    return { groups: nextGroups, ruleLines: nextRules };
}

/**
 * 自定义规则前置/后置：校验类型白名单与目标组存在，非法行静默丢弃。
 * append 插在 MATCH 之前（MATCH 之后规则永远不命中）。
 */
export function applyCustomRules(ruleLines, enhance, validTargets, validProviders = null) {
    if (!enhance.enabled) return ruleLines;
    const valid = (line) => {
        const parts = String(line).split(',').map((p) => p.trim());
        if (parts.length < 3 || !CUSTOM_RULE_TYPES.has(parts[0].toUpperCase())) return false;
        if (parts[0].toUpperCase() === 'RULE-SET') {
            // provider 不存在会让 Mihomo 整份配置加载失败；没给 provider 集合时不放行
            if (!validProviders || !validProviders.has(parts[1])) return false;
        }
        return validTargets.has(parts[2]);
    };
    const prepend = enhance.customRules.prepend.filter(valid);
    const append = enhance.customRules.append.filter(valid);
    if (!prepend.length && !append.length) return ruleLines;
    const matchIdx = ruleLines.findIndex((l) => String(l).startsWith('MATCH,'));
    const head = matchIdx === -1 ? ruleLines : ruleLines.slice(0, matchIdx);
    const tail = matchIdx === -1 ? [] : ruleLines.slice(matchIdx);
    return [...prepend, ...head, ...append, ...tail];
}

/**
 * 链式代理组：每个配置生成「<name>-入口」组（relay 节点）+ target 节点副本
 * （dialer-proxy 指向入口组）+ 「<name>」组选择副本。仅 Mihomo 语法时写
 * dialer-proxy；非 Mihomo 降级为普通 select 组（直接选 target 原节点）。
 * relay/target 按名称精确匹配，缺失跳过；组名与现有组冲突或 relay∩target 成环时整组跳过。
 */
export function applyChainGroups({ proxies, groups, enhance, mihomo }) {
    if (!enhance.enabled || !enhance.chainGroups.length) return { proxies, groups };
    const byName = new Map(proxies.map((p) => [p.name, p]));
    // 节点名常被自动加国旗 emoji，用户填的名字未必带：按去 emoji 后相等/结尾匹配，
    // 解析为输出中的真实名称；多义匹配不猜，跳过。
    const normalizeName = (n) =>
        String(n).replace(/^[\s\u{1F1E6}-\u{1F1FF}\u{1F300}-\u{1FAFF}\u2600-\u27BF]+/u, '').trim();
    const resolveName = (name) => {
        if (byName.has(name)) return name;
        const target = normalizeName(name);
        const hits = proxies
            .map((p) => p.name)
            .filter((n) => normalizeName(n) === target || n.endsWith(name));
        return hits.length === 1 ? hits[0] : null;
    };
    const taken = new Set([...byName.keys(), ...groups.map((g) => g.name)]);
    let nextProxies = [...proxies];
    let nextGroups = [...groups];

    for (const chain of enhance.chainGroups) {
        const relayNames = chain.relay.map(resolveName).filter(Boolean);
        const targetNames = chain.targets.map(resolveName).filter(Boolean);
        if (!relayNames.length || !targetNames.length) continue;
        if (relayNames.some((n) => targetNames.includes(n))) continue;
        const entryName = `${chain.name}-入口`;
        if (taken.has(chain.name) || taken.has(entryName)) continue;

        if (!mihomo) {
            nextGroups.push({ name: chain.name, type: 'select', proxies: targetNames });
            taken.add(chain.name);
            continue;
        }
        const copies = targetNames.map((n) => ({
            ...byName.get(n),
            name: `${chain.name} - ${n}`,
            'dialer-proxy': entryName,
        }));
        if (copies.some((c) => taken.has(c.name))) continue;
        nextProxies = [...nextProxies, ...copies];
        const group = { name: chain.name, type: chain.type, proxies: copies.map((c) => c.name) };
        if (chain.type !== 'select') {
            group.url = 'https://www.gstatic.com/generate_204';
            group.interval = 300;
        }
        nextGroups = [
            ...nextGroups,
            { name: entryName, type: 'select', proxies: relayNames },
            group,
        ];
        taken.add(chain.name);
        taken.add(entryName);
        copies.forEach((c) => taken.add(c.name));
    }
    return { proxies: nextProxies, groups: nextGroups };
}

/**
 * 监听端口：生成 Mihomo listeners。端口须在 1024–65535、彼此不重复、
 * 不与 mixed-port(7890)/external-controller(9090) 冲突、target 为现有组或节点；
 * 任一不满足只丢弃该条，绝不输出会让客户端整份加载失败的配置。
 */
export function buildListeners(enhance, validTargets) {
    if (!enhance.enabled) return [];
    const used = new Set([7890, 9090]);
    const listeners = [];
    for (const item of enhance.listeners) {
        if (item.port < 1024 || item.port > 65535 || used.has(item.port)) continue;
        if (!validTargets.has(item.target)) continue;
        used.add(item.port);
        listeners.push({
            name: `listen-${item.port}`,
            type: 'mixed',
            port: item.port,
            listen: '127.0.0.1',
            proxy: item.target,
        });
    }
    return listeners;
}

/**
 * DNS 预设：产出喂给 resolveSafeDnsConfig 的 policy 对象（仍走现有安全解析，
 * customDnsOverride 优先级更高）。服务器为公共 DoH 事实地址，自行选型。
 * - doh-strict：境外全 DoH（多一家冗余）+ 更全的 fake-ip-filter
 * - minimal：境外单 DoH + 精简 fake-ip-filter，适合低配路由器
 */
export function dnsPresetOverride(preset) {
    if (preset === 'doh-strict') {
        return {
            foreign: [
                'https://8.8.8.8/dns-query',
                'https://1.1.1.1/dns-query',
                'https://9.9.9.9/dns-query',
            ],
            'fake-ip-filter': [
                'geosite:private',
                'geosite:category-ntp',
                '*.lan',
                '*.local',
                'localhost',
                '*.arpa',
                '+.stun.*.*',
                '+.turn.*.*',
            ],
        };
    }
    if (preset === 'minimal') {
        return {
            foreign: ['https://1.1.1.1/dns-query'],
            'fake-ip-filter': ['geosite:private', '*.lan', 'localhost'],
        };
    }
    return null;
}

/**
 * 把增强层应用到一份已生成的 Clash 配置对象（INI/YAML 模板路径）。
 * 此前模板路径会整份覆盖内置输出，clashEnhance（分流组开关/链式组/
 * 自定义规则/监听端口）在模板模式下静默失效；这里统一补上。
 *
 * @param {Object} config 含 proxies / proxy-groups / rules 的配置对象（原地修改并返回）
 * @param {Object} rawEnhance settings.clashEnhance 原始值
 * @param {Object} [options]
 * @param {boolean} [options.mihomo] 是否写 dialer-proxy
 * @param {Object[]} [options.allGroups] enable 补齐组时用的全量组定义（缺省用全部节点合成 select 组）
 * @param {Set<string>} [options.validProviders] 自定义 RULE-SET 允许引用的 provider 名
 * @param {(ruleLines: string[]) => Object} [options.ensureProviders]
 *        根据最终规则行补 rule-providers 定义，返回要合并进 config 的对象
 */
export function applyClashEnhanceToConfig(config, rawEnhance, options = {}) {
    const enhance = normalizeClashEnhance(rawEnhance);
    if (!enhance.enabled || !config || typeof config !== 'object') return config;

    const proxies = Array.isArray(config.proxies) ? config.proxies : [];
    let groups = Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : [];
    let rules = (Array.isArray(config.rules) ? config.rules : []).map((line) => String(line));

    const allGroups =
        options.allGroups ||
        enhance.groups.enable.map((name) => ({
            name,
            type: 'select',
            proxies: [...proxies.map((p) => p.name), 'DIRECT'],
        }));
    const toggled = applyGroupToggles(groups, rules, allGroups, enhance);
    groups = toggled.groups;
    rules = toggled.ruleLines;

    const chained = applyChainGroups({
        proxies,
        groups,
        enhance,
        mihomo: Boolean(options.mihomo),
    });
    config.proxies = chained.proxies;
    groups = chained.groups;

    const validTargets = new Set([
        ...groups.map((grp) => grp.name),
        ...config.proxies.map((p) => p.name),
        'DIRECT',
        'REJECT',
        'REJECT-DROP',
        'PASS',
    ]);
    const existingProviders = new Set(Object.keys(config['rule-providers'] || {}));
    const validProviders = new Set([...existingProviders, ...(options.validProviders || [])]);
    rules = applyCustomRules(rules, enhance, validTargets, validProviders);
    // 目标不存在的规则（链式组被跳过等）剔除，避免整份配置加载失败
    rules = rules.filter((line) => {
        const parts = String(line).split(',').map((p) => p.trim());
        const target = parts[0] === 'MATCH' ? parts[1] : parts[2];
        return !target || validTargets.has(target);
    });

    if (typeof options.ensureProviders === 'function') {
        const extra = options.ensureProviders(rules) || {};
        if (Object.keys(extra).length > 0) {
            config['rule-providers'] = { ...(config['rule-providers'] || {}), ...extra };
        }
    }

    const listeners = buildListeners(enhance, validTargets);
    if (listeners.length > 0) {
        const existing = Array.isArray(config.listeners) ? config.listeners : [];
        const usedPorts = new Set(existing.map((l) => Number(l?.port)));
        config.listeners = [
            ...existing,
            ...listeners.filter((l) => !usedPorts.has(l.port)),
        ];
    }

    config['proxy-groups'] = groups;
    config.rules = rules;
    return config;
}
