import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import { runOperatorChain } from '../../functions/utils/operator-runner.js';
import {
    generateCombinedNodeList,
    applyFilterRules,
} from '../../functions/services/subscription-service.js';
import {
    ProcessorService,
    renderClashYamlProfileTemplate,
} from '../../functions/services/processor-service.js';
import { renderClashFromIniTemplate } from '../../functions/modules/subscription/template-pipeline.js';
import {
    hasUrlNodeOverrides,
    buildRulesCacheFingerprint,
} from '../../functions/modules/subscription/main-handler.js';
import { simulateOperatorChain } from '../../src/utils/operator-simulate.js';

/**
 * 规则/分流端到端集成测试：用 UI 实际产出的算子形状 + 测试订阅数据，
 * 验证保存形状 -> 节点聚合 -> Clash/Base64 输出整条链真生效。
 */

const enc = encodeURIComponent;
const NODES = [
    `trojan://pass@hk1.example.com:443#${enc('香港 01')}`,
    `trojan://pass@hk1.example.com:443#${enc('香港 01 副本长名字')}`,
    `vless://00000000-0000-0000-0000-000000000000@jp1.example.com:443?encryption=none#${enc('日本 01')}`,
    `ss://YWVzLTEyOC1nY206cGFzcw@us1.example.com:8388#${enc('美国 01 官网')}`,
    `socks5://user:pass@sg1.example.com:1080#${enc('新加坡 01')}`,
    `hysteria2://pass@tw1.example.com:443#${enc('台湾 01')}`,
];
const namesOf = (list) =>
    list.map((u) => {
        try {
            return decodeURIComponent(String(u).split('#')[1] || u);
        } catch {
            return u;
        }
    });

describe('operator chain (UI shapes)', () => {
    it('filter include/exclude/protocol/region all take effect', async () => {
        const include = await runOperatorChain(NODES, [
            {
                type: 'filter',
                enabled: true,
                params: { include: { enabled: true, rules: [{ pattern: '香港', flags: 'i' }] } },
            },
        ]);
        expect(namesOf(include)).toEqual(['香港 01', '香港 01 副本长名字']);

        // UI 历史值 socks 与节点协议 socks5 对齐，不能过滤成空
        const socks = await runOperatorChain(NODES, [
            {
                type: 'filter',
                enabled: true,
                params: { protocols: { enabled: true, values: ['socks'] } },
            },
        ]);
        expect(namesOf(socks)).toEqual(['新加坡 01']);

        const region = await runOperatorChain(NODES, [
            {
                type: 'filter',
                enabled: true,
                params: { regions: { enabled: true, values: ['HK'] } },
            },
        ]);
        expect(namesOf(region)).toHaveLength(2);
    });

    it('empty filter values are a no-op, not "drop everything"', async () => {
        const out = await runOperatorChain(NODES, [
            {
                type: 'filter',
                enabled: true,
                params: {
                    include: { enabled: true, rules: [{ pattern: '', flags: 'i' }] },
                    protocols: { enabled: true, values: [] },
                    regions: { enabled: true, values: [] },
                },
            },
        ]);
        expect(out).toHaveLength(NODES.length);
    });

    it('rename regex + template, sort customOrder, dedup modes', async () => {
        const renamed = await runOperatorChain(NODES, [
            {
                type: 'rename',
                enabled: true,
                params: {
                    regex: {
                        enabled: true,
                        rules: [{ pattern: '香港', replacement: 'HK', flags: 'gi' }],
                    },
                },
            },
        ]);
        expect(namesOf(renamed)[0]).toBe('HK 01');

        const templated = await runOperatorChain(NODES, [
            {
                type: 'rename',
                enabled: true,
                params: {
                    template: {
                        enabled: true,
                        template: '{emoji}{regionZh} {index:2}',
                        indexScope: 'region',
                        offset: 1,
                    },
                },
            },
        ]);
        expect(namesOf(templated).slice(0, 3)).toEqual(['🇭🇰香港 01', '🇭🇰香港 02', '🇯🇵日本 01']);

        const sorted = await runOperatorChain(NODES, [
            {
                type: 'sort',
                enabled: true,
                params: {
                    keys: [{ key: 'region', order: 'asc', customOrder: ['日本', '香港', '美国'] }],
                },
            },
        ]);
        expect(namesOf(sorted)[0]).toBe('日本 01');

        const dedupUrl = await runOperatorChain(NODES, [
            {
                type: 'dedup',
                enabled: true,
                params: { mode: 'url', includeProtocol: true, prefer: { protocolOrder: [] } },
            },
        ]);
        expect(dedupUrl).toHaveLength(NODES.length);

        const dupProto = [
            `ss://YWVzLTEyOC1nY206cGFzcw@dup.example.com:8388#${enc('香港 SS 长长长名字')}`,
            `vless://00000000-0000-0000-0000-000000000000@dup.example.com:8388?encryption=none#${enc('香港 V')}`,
        ];
        const dedupPrefer = await runOperatorChain(dupProto, [
            {
                type: 'dedup',
                enabled: true,
                params: {
                    mode: 'serverPort',
                    includeProtocol: false,
                    prefer: { protocolOrder: ['vless', 'ss'] },
                },
            },
        ]);
        expect(namesOf(dedupPrefer)).toEqual(['香港 V']);
    });

    it('accepts JSON-string operator chains (external/TG callers)', async () => {
        const out = await runOperatorChain(
            NODES,
            JSON.stringify([
                {
                    type: 'filter',
                    enabled: true,
                    params: { exclude: { enabled: true, rules: [{ pattern: '官网' }] } },
                },
            ])
        );
        expect(namesOf(out)).not.toContain('美国 01 官网');
        expect(out).toHaveLength(NODES.length - 1);
    });
});

describe('applyFilterRules include/exclude fields', () => {
    it('include field keeps only matching nodes (URL ?include= / profile include)', () => {
        expect(namesOf(applyFilterRules(NODES, { include: '香港' }))).toEqual([
            '香港 01',
            '香港 01 副本长名字',
        ]);
        expect(namesOf(applyFilterRules(NODES, { include: 'proto:socks' }))).toEqual(['新加坡 01']);
    });

    it('exclude + include combine', () => {
        const out = applyFilterRules(NODES, { include: '香港|日本', exclude: '副本' });
        expect(namesOf(out)).toEqual(['香港 01', '日本 01']);
    });
});

describe('generateCombinedNodeList + output formats', () => {
    const manual = NODES.map((url, i) => ({ id: `m${i}`, name: '', url, enabled: true }));

    it('global defaultOperators apply to inheriting profiles and reach Base64 output', async () => {
        const config = {
            enableFlagEmoji: false,
            defaultOperators: [
                {
                    type: 'filter',
                    enabled: true,
                    params: { exclude: { enabled: true, rules: [{ pattern: '官网', flags: 'i' }] } },
                },
                {
                    type: 'rename',
                    enabled: true,
                    params: {
                        regex: {
                            enabled: true,
                            rules: [{ pattern: '香港', replacement: 'HK', flags: 'gi' }],
                        },
                    },
                },
            ],
        };
        const combined = await generateCombinedNodeList({}, config, 'clash-meta', manual, '', {
            name: 'test',
            operators: [],
        });
        expect(combined).not.toContain(enc('官网'));
        expect(decodeURIComponent(combined)).toContain('HK 01');

        const rendered = await ProcessorService.renderOutput({
            targetFormat: 'base64',
            combinedNodeList: combined,
            subName: 'test',
            config,
            builtinOptions: {},
            templateSource: { kind: 'none', value: '' },
        });
        const decoded = Buffer.from(rendered.content, 'base64').toString('utf-8');
        expect(decoded).toBe(combined);
        expect(decodeURIComponent(decoded)).not.toContain('官网');
    });

    it('profile include filters the combined list', async () => {
        const combined = await generateCombinedNodeList(
            {},
            { enableFlagEmoji: false },
            'clash-meta',
            manual,
            '',
            { name: 'test', operators: [], include: '香港' }
        );
        const lines = combined.split('\n').filter(Boolean);
        expect(lines).toHaveLength(2);
        expect(decodeURIComponent(combined)).toContain('香港');
    });
});

describe('Clash enhance end-to-end', () => {
    const enhance = {
        enabled: true,
        groups: { enable: ['🎧 Spotify'], disable: ['📲 Telegram'] },
        dnsPreset: 'minimal',
        chainGroups: [{ name: '链式组', relay: ['香港 01'], targets: ['日本 01'], type: 'select' }],
        listeners: [{ target: '链式组', port: 18080 }],
        customRules: {
            prepend: ['DOMAIN-SUFFIX,example.org,链式组', 'DOMAIN-SUFFIX,keep.example,DIRECT'],
            append: ['DOMAIN,late.example,DIRECT'],
        },
    };
    const builtinOptions = {
        userAgent: 'clash-meta/1.0',
        isMeta: true,
        ruleLevel: 'std',
        clashEnhance: enhance,
        customDnsOverride: '',
    };

    it('builtin Clash: groups/DNS/chain/listeners/custom rules all present', async () => {
        const { content } = await ProcessorService.renderOutput({
            targetFormat: 'clash',
            combinedNodeList: NODES.join('\n'),
            subName: 't',
            config: {},
            builtinOptions,
            templateSource: { kind: 'none', value: '' },
        });
        const parsed = yaml.load(content);
        const groupNames = parsed['proxy-groups'].map((g) => g.name);
        expect(groupNames).toContain('🎧 Spotify');
        expect(groupNames).not.toContain('📲 Telegram');
        expect(groupNames).toContain('链式组');
        expect(groupNames).toContain('链式组-入口');
        expect(parsed.proxies.some((p) => p['dialer-proxy'] === '链式组-入口')).toBe(true);
        expect(parsed.listeners).toEqual([
            expect.objectContaining({ port: 18080, proxy: '链式组' }),
        ]);
        expect(parsed.rules[0]).toBe('DOMAIN-SUFFIX,example.org,链式组');
        expect(parsed.rules).toContain('DOMAIN-SUFFIX,keep.example,DIRECT');
        expect(parsed.rules).toContain('DOMAIN,late.example,DIRECT');
        expect(parsed.rules.some((r) => r.includes('spotify.com'))).toBe(true);
        expect(JSON.stringify(parsed.dns)).toContain('1.1.1.1');
        // 每条规则的目标都真实存在
        const targets = new Set([
            ...groupNames,
            ...parsed.proxies.map((p) => p.name),
            'DIRECT',
            'REJECT',
        ]);
        for (const rule of parsed.rules) {
            const parts = String(rule).split(',');
            const target = parts[0] === 'MATCH' ? parts[1] : parts[2];
            expect(targets.has(target), `rule target missing: ${rule}`).toBe(true);
        }
    });

    it('INI template Clash: enhance + custom DNS still apply', () => {
        const ini = [
            '[custom]',
            'ruleset=DIRECT,[]GEOIP,CN',
            'ruleset=🚀 节点选择,[]FINAL',
            'custom_proxy_group=🚀 节点选择`select`[]DIRECT`.*',
        ].join('\n');
        const out = renderClashFromIniTemplate(ini, {
            nodeList: NODES.join('\n'),
            fileName: 't',
            targetFormat: 'clash',
            ruleLevel: 'std',
            isMeta: true,
            customDnsOverride: '{"nameserver":["https://dns.example/dns-query"]}',
            clashEnhance: enhance,
        });
        const parsed = yaml.load(out);
        expect(JSON.stringify(parsed.dns)).toContain('dns.example');
        expect(parsed['proxy-groups'].map((g) => g.name)).toContain('链式组');
        expect(parsed.rules).toContain('DOMAIN-SUFFIX,keep.example,DIRECT');
        expect(parsed.rules[0]).toBe('DOMAIN-SUFFIX,example.org,链式组');
        expect(parsed.listeners?.[0]).toEqual(
            expect.objectContaining({ port: 18080, proxy: '链式组' })
        );
    });

    it('YAML profile template: enhance + custom DNS still apply', async () => {
        const template = [
            'proxies: []',
            'proxy-groups:',
            '  - name: 🚀 节点选择',
            '    type: select',
            '    proxies: [DIRECT]',
            'rules:',
            '  - MATCH,🚀 节点选择',
        ].join('\n');
        const content = renderClashYamlProfileTemplate(template, NODES.join('\n'), {
            ...builtinOptions,
            customDnsOverride: '{"nameserver":["https://dns.example/dns-query"]}',
        });
        const parsed = yaml.load(content);
        expect(JSON.stringify(parsed.dns)).toContain('dns.example');
        expect(parsed['proxy-groups'].map((g) => g.name)).toContain('链式组');
        expect(parsed.rules).toContain('DOMAIN-SUFFIX,keep.example,DIRECT');
        expect(parsed.listeners?.[0]).toEqual(
            expect.objectContaining({ port: 18080, proxy: '链式组' })
        );
    });
});

describe('cache invalidation helpers', () => {
    it('URL node overrides bypass aggregate cache', () => {
        expect(hasUrlNodeOverrides(new URLSearchParams('include=香港'))).toBe(true);
        expect(hasUrlNodeOverrides(new URLSearchParams('rename=a@b'))).toBe(true);
        expect(hasUrlNodeOverrides(new URLSearchParams('target=clash'))).toBe(false);
    });

    it('rules fingerprint changes when operators change', () => {
        const base = buildRulesCacheFingerprint({ operators: [] }, { defaultOperators: [] });
        const changed = buildRulesCacheFingerprint(
            { operators: [{ type: 'filter', enabled: true, params: {} }] },
            { defaultOperators: [] }
        );
        const globalChanged = buildRulesCacheFingerprint(
            { operators: [] },
            { defaultOperators: [{ type: 'dedup', enabled: true, params: {} }] }
        );
        expect(changed).not.toBe(base);
        expect(globalChanged).not.toBe(base);
        expect(buildRulesCacheFingerprint({ operators: [] }, { defaultOperators: [] })).toBe(base);
    });
});

describe('RulesView test-run simulation', () => {
    const nodes = [
        { name: '香港 01', protocol: 'trojan', server: 'hk1', port: 443, regionZh: '香港' },
        { name: '香港 01 副本', protocol: 'trojan', server: 'hk1', port: 443, regionZh: '香港' },
        { name: '新加坡 01', protocol: 'socks5', server: 'sg1', port: 1080, regionZh: '新加坡' },
        { name: '美国 官网', protocol: 'ss', server: 'us1', port: 8388, regionZh: '美国' },
    ];

    it('filter pattern objects match by regex (not [object Object])', () => {
        const out = simulateOperatorChain(nodes, [
            {
                type: 'filter',
                enabled: true,
                params: { include: { enabled: true, rules: [{ pattern: '香港', flags: 'i' }] } },
            },
        ]);
        expect(out.map((n) => n.name)).toEqual(['香港 01', '香港 01 副本']);
    });

    it('protocol alias + dedup + rename sample names', () => {
        const socks = simulateOperatorChain(nodes, [
            {
                type: 'filter',
                enabled: true,
                params: { protocols: { enabled: true, values: ['socks'] } },
            },
        ]);
        expect(socks.map((n) => n.name)).toEqual(['新加坡 01']);

        const deduped = simulateOperatorChain(nodes, [
            { type: 'dedup', enabled: true, params: { mode: 'serverPort', includeProtocol: true } },
        ]);
        expect(deduped).toHaveLength(3);

        const renamed = simulateOperatorChain(nodes, [
            {
                type: 'rename',
                enabled: true,
                params: {
                    template: { enabled: true, template: '{regionZh} {index:2}', indexScope: 'region' },
                },
            },
        ]);
        expect(renamed[0].name).toBe('香港 01');
        expect(renamed[1].name).toBe('香港 02');
    });
});
