import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it } from 'vitest';
import ManualNodeCard from '../../src/components/nodes/ManualNodeCard.vue';
import ManualNodeDetail from '../../src/components/nodes/ManualNodeDetail.vue';
import {
    normalizeNodeIntel,
    detectNodeRegion,
    regionInfoByCode,
    parseNodeEndpoint,
    maskHost,
    maskedServerAddress,
} from '../../src/components/nodes/node-intel.js';
import { createI18n, setLocale } from '../../src/i18n/index.js';

const baseNode = {
    id: 'n1',
    name: '香港 01',
    url: 'anytls://secret-password@example.com:443#hk',
    group: '自用',
    enabled: true,
};

function mountCard(props = {}) {
    return mount(ManualNodeCard, {
        props: { node: baseNode, ...props },
        global: { plugins: [createI18n({ initialLocale: 'zh-CN' })] },
    });
}

describe('node-intel 预留数据层', () => {
    it('旧节点无 intel 时全部归一化为 null（未检测占位）', () => {
        const intel = normalizeNodeIntel(baseNode);
        expect(intel).toEqual({
            ipType: null,
            ipTypeLabel: null,
            availability: null,
            intelStatus: null,
            regionNote: null,
            riskLevel: null,
            riskScore: null,
            riskBasis: null,
            asn: null,
            carrier: null,
            entryIp: null,
            exitIp: null,
            country: null,
            regionCode: null,
            regionMatch: null,
            connectivity: null,
            latencyMs: null,
            checkedAt: null,
            history: [],
            hasIntel: false,
        });
    });

    it('合法 intel 被归一化（ASN 数字补 AS 前缀、枚举小写）', () => {
        const intel = normalizeNodeIntel({
            ...baseNode,
            intel: {
                ipType: 'Residential',
                riskLevel: 'LOW',
                asn: 13335,
                carrier: ' Cloudflare, Inc. ',
                regionCode: 'HK',
                regionMatch: true,
                checkedAt: '2026-12-16T00:00:00.000Z',
            },
        });
        expect(intel.ipType).toBe('residential');
        expect(intel.riskLevel).toBe('low');
        expect(intel.asn).toBe('AS13335');
        expect(intel.carrier).toBe('Cloudflare, Inc.');
        expect(intel.regionCode).toBe('hk');
        expect(intel.regionMatch).toBe(true);
        expect(intel.hasIntel).toBe(true);
    });

    it('非法值不猜测、归一化为 null，且不透传凭据字段', () => {
        const intel = normalizeNodeIntel({
            ...baseNode,
            intel: { ipType: 'satellite', riskLevel: 'critical', asn: 'abc', regionMatch: 'maybe' },
        });
        expect(intel.ipType).toBeNull();
        expect(intel.riskLevel).toBeNull();
        expect(intel.asn).toBeNull();
        expect(intel.regionMatch).toBeNull();
        expect(JSON.stringify(intel)).not.toContain('secret-password');
        expect(intel).not.toHaveProperty('url');
    });

    it('地区从节点名标注推断，未知返回 null', () => {
        expect(detectNodeRegion(baseNode)?.code).toBe('hk');
        expect(detectNodeRegion({ name: '节点 A' })).toBeNull();
        expect(regionInfoByCode('jp')?.label).toBe('日本');
        expect(regionInfoByCode('xx')?.label).toBe('XX');
        expect(regionInfoByCode('')).toBeNull();
    });
});

describe('ManualNodeCard 四行层级', () => {
    beforeEach(() => setLocale('zh-CN'));

    it('第一行名称+地区+启用状态，第二行协议小标签+延迟，第三行占位，第四行操作', () => {
        const wrapper = mountCard({ pingResult: { status: 'ok', latency: 42 } });
        const text = wrapper.text();
        expect(wrapper.find('.node-card-name').text()).toBe('香港 01');
        expect(wrapper.find('.node-card-region').text()).toContain('香港');
        expect(wrapper.find('.node-card-status').text()).toBe('已启用');
        expect(wrapper.find('.node-card-protocol').text()).toBe('AnyTLS');
        expect(text).toContain('42 ms');
        // IP 类型 / 风险 / ASN / 运营商 / 地区匹配 五处「未检测」占位
        expect(text.match(/未检测/g)).toHaveLength(5);
        expect(text).toContain('刷新检测');
    });

    it('无延迟结果显示延迟未测，停用节点显示已停用', () => {
        const wrapper = mountCard({ node: { ...baseNode, enabled: false } });
        expect(wrapper.text()).toContain('延迟未测');
        expect(wrapper.find('.node-card-status').text()).toBe('已停用');
    });

    it('有 intel 数据时显示真实值而非占位', () => {
        const wrapper = mountCard({
            node: {
                ...baseNode,
                intel: {
                    ipType: 'datacenter',
                    riskLevel: 'high',
                    asn: 'AS64500',
                    carrier: 'Example ISP',
                    regionCode: 'sg',
                    regionMatch: false,
                },
            },
        });
        const text = wrapper.text();
        expect(text).toContain('机房 IP');
        expect(text).toContain('高风险');
        expect(text).toContain('AS64500');
        expect(text).toContain('Example ISP');
        expect(text).toContain('不匹配');
        expect(text).not.toContain('未检测');
        // 实测出口地区优先于名称标注
        expect(wrapper.find('.node-card-region').text()).toContain('新加坡');
    });

    it('复选框只在多选模式显示，多选点击切换选中', async () => {
        const normal = mountCard();
        expect(normal.find('input[type="checkbox"]').exists()).toBe(false);

        const selecting = mountCard({ isSelectionMode: true, isSelected: false });
        expect(selecting.find('input[type="checkbox"]').exists()).toBe(true);
        // 多选模式隐藏第四行操作
        expect(selecting.find('.node-card-actions').exists()).toBe(false);
        await selecting.trigger('click');
        expect(selecting.emitted('toggle-select')).toHaveLength(1);
    });

    it('刷新检测 / 编辑 / 删除分别 emit，且不触发卡片 activate', async () => {
        const wrapper = mountCard();
        const buttons = wrapper.findAll('.node-card-actions .node-card-action');
        expect(buttons).toHaveLength(3);
        await buttons[0].trigger('click');
        await buttons[1].trigger('click');
        await buttons[2].trigger('click');
        expect(wrapper.emitted('ping')).toHaveLength(1);
        expect(wrapper.emitted('edit')).toHaveLength(1);
        expect(wrapper.emitted('delete')).toHaveLength(1);
        expect(wrapper.emitted('activate')).toBeUndefined();
    });

    it('启用开关仅在 showEnabledToggle 时出现并 emit toggle-enabled', async () => {
        expect(mountCard().find('.node-card-switch').exists()).toBe(false);
        const wrapper = mountCard({ showEnabledToggle: true });
        const toggle = wrapper.find('.node-card-switch');
        expect(toggle.exists()).toBe(true);
        expect(toggle.attributes('aria-checked')).toBe('true');
        await toggle.trigger('click');
        expect(wrapper.emitted('toggle-enabled')).toHaveLength(1);
        expect(wrapper.emitted('activate')).toBeUndefined();
    });

    it('卡片不渲染节点链接与凭据', () => {
        const wrapper = mountCard();
        expect(wrapper.html()).not.toContain('secret-password');
        expect(wrapper.html()).not.toContain('example.com');
    });
});

describe('node-intel 扩展字段与脱敏', () => {
    it('入口/出口 IP、风险评分与依据、历史记录归一化', () => {
        const intel = normalizeNodeIntel({
            ...baseNode,
            intel: {
                entryIp: '203.0.113.10',
                exitIP: '198.51.100.23',
                riskScore: 140,
                riskBasis: ['命中机房 ASN', ''],
                connectivity: 'ok',
                latencyMs: 42.6,
                history: [
                    { checkedAt: '2026-12-15T00:00:00Z', latencyMs: 50, connectivity: 'ok' },
                    { checkedAt: '2026-12-16T00:00:00Z', latencyMs: 42, riskScore: 20 },
                    { bogus: true },
                ],
            },
        });
        expect(intel.entryIp).toBe('203.0.113.10');
        expect(intel.exitIp).toBe('198.51.100.23');
        expect(intel.riskScore).toBe(100);
        expect(intel.riskBasis).toEqual(['命中机房 ASN']);
        expect(intel.latencyMs).toBe(43);
        expect(intel.history).toHaveLength(2);
        expect(intel.history[0].checkedAt).toContain('2026-12-16');
    });

    it('非法 IP 不冒充检测结果', () => {
        const intel = normalizeNodeIntel({
            ...baseNode,
            intel: { entryIp: '999.1.1.1', exitIp: 'not-an-ip' },
        });
        expect(intel.entryIp).toBeNull();
        expect(intel.exitIp).toBeNull();
    });

    it('解析协议/端口并脱敏主机，凭据不出现在结果里', () => {
        const endpoint = parseNodeEndpoint(baseNode);
        expect(endpoint).toEqual({ protocol: 'anytls', host: 'example.com', port: '443' });
        expect(maskedServerAddress(baseNode)).toBe('ex***.com:443');
        expect(maskHost('203.0.113.10')).toBe('203.0.***.***');
        expect(JSON.stringify(endpoint)).not.toContain('secret-password');

        const vmess = {
            url: `vmess://${btoa(JSON.stringify({ add: 'hk.example.net', port: 8443, id: 'uuid-secret' }))}`,
        };
        expect(parseNodeEndpoint(vmess)).toEqual({
            protocol: 'vmess',
            host: 'hk.example.net',
            port: '8443',
        });
        expect(maskedServerAddress(vmess)).toBe('hk***.net:8443');
    });
});

describe('ManualNodeDetail 完整检测详情', () => {
    beforeEach(() => setLocale('zh-CN'));

    function mountDetail(props = {}) {
        return mount(ManualNodeDetail, {
            props: { node: baseNode, ...props },
            global: { plugins: [createI18n({ initialLocale: 'zh-CN' })] },
        });
    }

    it('未检测时各检测项显示未检测，地址脱敏且不渲染凭据', () => {
        const wrapper = mountDetail();
        const text = wrapper.text();
        for (const label of ['原始服务器地址（脱敏）', '入口 IP', '出口 IP', '风险评分', '评分依据', '历史记录', '检测时间']) {
            expect(text).toContain(label);
        }
        expect(text).toContain('ex***.com:443');
        expect(text).toContain('anytls · 443');
        expect(text.match(/未检测/g).length).toBeGreaterThanOrEqual(8);
        expect(wrapper.html()).not.toContain('secret-password');
        expect(wrapper.html()).not.toContain('example.com');
    });

    it('有检测数据时展示入口/出口 IP、评分依据与历史', () => {
        const wrapper = mountDetail({
            node: {
                ...baseNode,
                intel: {
                    entryIp: '203.0.113.10',
                    exitIp: '198.51.100.23',
                    ipType: 'residential',
                    asn: 64500,
                    carrier: 'Example ISP',
                    country: 'Hong Kong',
                    regionMatch: true,
                    riskScore: 18,
                    riskLevel: 'low',
                    riskBasis: ['住宅 IP', '出口与标注一致'],
                    connectivity: 'ok',
                    availability: 'available',
                    latencyMs: 42,
                    checkedAt: '2026-12-16T00:00:00.000Z',
                    history: [
                        { checkedAt: '2026-12-15T00:00:00.000Z', latencyMs: 55, connectivity: 'ok', riskScore: 22 },
                    ],
                },
            },
        });
        const text = wrapper.text();
        expect(text).toContain('203.0.113.10');
        expect(text).toContain('198.51.100.23');
        expect(text).toContain('18 / 100');
        expect(text).toContain('住宅 IP');
        expect(text).toContain('出口与标注一致');
        expect(text).toContain('55 ms');
        expect(text).not.toContain('未检测');
    });
});
