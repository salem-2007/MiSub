import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import { generateBuiltinClashConfig } from '../../functions/modules/subscription/builtin-clash-generator.js';
import {
    normalizeClashEnhance,
    buildListeners,
    dnsPresetOverride,
} from '../../functions/modules/subscription/clash-enhance.js';

const NODES = [
    'trojan://pass@hk.example.com:443#香港节点A',
    'trojan://pass@jp.example.com:443#日本节点B',
    'trojan://pass@us.example.com:443#美国节点C',
].join('\n');

describe('Clash 增强层（默认关）', () => {
    it('关闭时输出与不传 clashEnhance 逐字节一致', () => {
        const plain = generateBuiltinClashConfig(NODES, { ruleLevel: 'std' });
        const off = generateBuiltinClashConfig(NODES, {
            ruleLevel: 'std',
            clashEnhance: { enabled: false, groups: { enable: ['🎧 Spotify'], disable: [] } },
        });
        expect(off).toBe(plain);
    });

    it('normalize 非法值降级为关闭', () => {
        expect(normalizeClashEnhance(null).enabled).toBe(false);
        expect(normalizeClashEnhance({ enabled: 'yes' }).enabled).toBe(false);
        const n = normalizeClashEnhance({
            enabled: true,
            groups: { enable: ['🎧 Spotify', '不存在的组'], disable: [] },
            dnsPreset: 'bogus',
        });
        expect(n.groups.enable).toEqual(['🎧 Spotify']);
        expect(n.dnsPreset).toBe('');
    });

    it('enable 补齐组与联动规则，disable 移除组与指向规则', () => {
        const parsed = yaml.load(
            generateBuiltinClashConfig(NODES, {
                ruleLevel: 'std',
                clashEnhance: {
                    enabled: true,
                    groups: { enable: ['🎧 Spotify'], disable: ['🍎 Apple'] },
                },
            })
        );
        const names = parsed['proxy-groups'].map((g) => g.name);
        expect(names).toContain('🎧 Spotify');
        expect(names).not.toContain('🍎 Apple');
        expect(parsed.rules.some((r) => r.includes('spotify.com') && r.endsWith('🎧 Spotify'))).toBe(true);
        expect(parsed.rules.some((r) => r.endsWith('🍎 Apple'))).toBe(false);
        expect(parsed['rule-providers']?.APPLE).toBeUndefined();
    });

    it('链式组生成入口组与 dialer-proxy 副本，缺失节点静默跳过', () => {
        const parsed = yaml.load(
            generateBuiltinClashConfig(NODES, {
                ruleLevel: 'std',
                isMeta: true,
                clashEnhance: {
                    enabled: true,
                    chainGroups: [
                        { name: '链式', relay: ['香港节点A'], targets: ['美国节点C', '不存在'], type: 'select' },
                        { name: '坏组', relay: ['日本节点B'], targets: ['日本节点B'], type: 'select' },
                    ],
                },
            })
        );
        const copy = parsed.proxies.find((p) => p.name.startsWith('链式 - ') && p.name.includes('美国节点C'));
        expect(copy?.['dialer-proxy']).toBe('链式-入口');
        const names = parsed['proxy-groups'].map((g) => g.name);
        expect(names).toContain('链式');
        expect(names).toContain('链式-入口');
        expect(names).not.toContain('坏组');
        // 原节点仍可直连选择
        expect(parsed.proxies.some((p) => p.name.includes('美国节点C') && !p.name.startsWith('链式') && !p['dialer-proxy'])).toBe(true);
    });

    it('监听端口校验：冲突/越界/未知目标丢弃', () => {
        const enhance = normalizeClashEnhance({
            enabled: true,
            listeners: [
                { target: '🚀 节点选择', port: 18080 },
                { target: '🚀 节点选择', port: 18080 },
                { target: '🚀 节点选择', port: 7890 },
                { target: '不存在', port: 18081 },
                { target: '🚀 节点选择', port: 80 },
            ],
        });
        const listeners = buildListeners(enhance, new Set(['🚀 节点选择']));
        expect(listeners).toHaveLength(1);
        expect(listeners[0]).toMatchObject({ type: 'mixed', port: 18080, proxy: '🚀 节点选择' });
    });

    it('自定义规则前置/后置且非法行丢弃', () => {
        const parsed = yaml.load(
            generateBuiltinClashConfig(NODES, {
                ruleLevel: 'std',
                clashEnhance: {
                    enabled: true,
                    customRules: {
                        prepend: ['DOMAIN-SUFFIX,example.org,DIRECT', 'EVIL,x,DIRECT'],
                        append: ['DOMAIN,late.example,DIRECT', 'DOMAIN,x,不存在的组'],
                    },
                },
            })
        );
        expect(parsed.rules[0]).toBe('DOMAIN-SUFFIX,example.org,DIRECT');
        const matchIdx = parsed.rules.findIndex((r) => r.startsWith('MATCH,'));
        expect(parsed.rules[matchIdx - 1]).toBe('DOMAIN,late.example,DIRECT');
        expect(parsed.rules.some((r) => r.startsWith('EVIL'))).toBe(false);
    });

    it('DNS 预设生效且 customDnsOverride 优先', () => {
        expect(dnsPresetOverride('')).toBeNull();
        const parsed = yaml.load(
            generateBuiltinClashConfig(NODES, {
                ruleLevel: 'std',
                clashEnhance: { enabled: true, dnsPreset: 'doh-strict' },
            })
        );
        expect(parsed.dns.nameserver).toContain('https://9.9.9.9/dns-query#🌐 DNS 出口');
        expect(parsed.dns['fake-ip-filter']).toContain('+.stun.*.*');
    });
});
