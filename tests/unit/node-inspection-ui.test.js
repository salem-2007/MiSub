import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    normalizeNodeInspectionSettings,
    serializeNodeInspectionSettings,
    realCheckerStatus,
    ipIntelConfigured,
    intelFromEntryResult,
    intelFromAvailabilityResult,
    mergeNodeIntel,
    selectExcludeCandidates,
    staleBlacklistRecords,
    taskProgress,
} from '../../src/utils/node-inspection.js';
import { searchSettings } from '../../src/utils/settings-search.js';
import { SETTINGS_SECTIONS } from '../../src/router/navigation.js';
import { createI18n, setLocale } from '../../src/i18n/index.js';
import { createPinia } from 'pinia';
import NodeInspectionSettings from '../../src/components/settings/sections/NodeInspectionSettings.vue';

describe('节点检测设置前端模型', () => {
    it('旧设置缺字段时补默认值，自动排除默认关', () => {
        const settings = normalizeNodeInspectionSettings(null);
        expect(settings.enabled).toBe(true);
        expect(settings.realExitEnabled).toBe(false);
        expect(settings.blacklist.autoExcludeEnabled).toBe(false);
        expect(settings.blacklist.defaultRefreshPolicy).toBe('keep-excluded');
        expect(settings.cacheTtlSeconds.ipIntel).toBe(86400);
        expect(settings.ipIntel.hasIpapiIsApiKey).toBe(false);
    });

    it('数值钳制、枚举回落、has 标记保留、序列化剥标记且密钥空值保留', () => {
        const settings = normalizeNodeInspectionSettings({
            concurrency: 999,
            failureThreshold: 0,
            ipIntel: { primary: 'bogus', hasIpapiIsApiKey: true },
            blacklist: { defaultRefreshPolicy: 'nope', cleanupPolicy: 'never' },
            realChecker: { baseUrl: 'https://checker.example.com', hasApiKey: true },
        });
        expect(settings.concurrency).toBe(20);
        expect(settings.failureThreshold).toBe(1);
        expect(settings.ipIntel.primary).toBe('ipapi.is');
        expect(settings.blacklist.defaultRefreshPolicy).toBe('keep-excluded');
        expect(settings.blacklist.cleanupPolicy).toBe('never');

        const serialized = serializeNodeInspectionSettings(settings);
        expect(serialized.ipIntel).not.toHaveProperty('hasIpapiIsApiKey');
        expect(serialized.realChecker).not.toHaveProperty('hasApiKey');
        // 空密钥 = 不修改（后端合并语义），前端不填占位值
        expect(serialized.ipIntel.ipapiIsApiKey).toBe('');
        expect(serialized.realChecker.apiKey).toBe('');
    });

    it('真实检测服务与 IP 情报配置状态判定', () => {
        expect(realCheckerStatus(null)).toBe('disabled');
        expect(
            realCheckerStatus({ realExitEnabled: true, realChecker: { enabled: true } })
        ).toBe('not-configured');
        expect(
            realCheckerStatus({
                realExitEnabled: true,
                realChecker: {
                    enabled: true,
                    baseUrl: 'https://checker.example.com',
                    hasApiKey: true,
                },
            })
        ).toBe('configured');
        expect(ipIntelConfigured(null)).toBe(false);
        expect(ipIntelConfigured({ ipIntel: { allowKeylessIpapiIs: true } })).toBe(true);
        expect(ipIntelConfigured({ ipIntel: { primary: 'none', fallback: 'none' } })).toBe(false);
    });
});

describe('后端检测结果 → node.intel 映射', () => {
    it('入口 IP 成功结果映射 ASN/类型/风险/地区', () => {
        const patch = intelFromEntryResult({
            status: 'ok',
            publicIps: ['203.0.113.10'],
            intel: {
                ip: '203.0.113.10',
                asn: 'AS64500',
                isp: 'Example ISP',
                country: 'Hong Kong',
                countryCode: 'HK',
            },
            ipType: { type: 'residential', label: '判定为家宽', evidence: ['ASN 类型 isp'] },
            risk: { level: 'good', score: 0, evidence: ['无风险标记（ipapi.is）'] },
            region: { entryCountryCode: 'HK', entryMatch: 'match', exitMatch: 'unknown' },
            checkedAt: '2026-12-16T00:00:00.000Z',
        });
        expect(patch.entryIp).toBe('203.0.113.10');
        expect(patch.asn).toBe('AS64500');
        expect(patch.carrier).toBe('Example ISP');
        expect(patch.ipType).toBe('residential');
        expect(patch.ipTypeLabel).toBe('判定为家宽');
        expect(patch.riskLevel).toBe('low');
        expect(patch.riskScore).toBe(0);
        expect(patch.regionCode).toBe('hk');
        expect(patch.regionMatch).toBe(true);
        expect(patch.riskBasis).toContain('无风险标记（ipapi.is）');
    });

    it('未配置数据源只记状态与入口 IP，不编造情报', () => {
        const patch = intelFromEntryResult({
            status: 'not-configured',
            publicIps: ['203.0.113.10'],
            intel: null,
            ipType: { type: 'unknown', label: '无法确定' },
            risk: { level: 'unknown', score: null },
        });
        expect(patch.intelStatus).toBe('not-configured');
        expect(patch.entryIp).toBe('203.0.113.10');
        expect(patch).not.toHaveProperty('asn');
        expect(patch).not.toHaveProperty('riskLevel');
        expect(patch).not.toHaveProperty('ipType');
    });

    it('可用性：轻量 reachable 只记连通，状态机结果原样保留', () => {
        const patch = intelFromAvailabilityResult({
            result: { outcome: 'reachable', latencyMs: 42, entryIps: ['203.0.113.10'] },
            availability: { status: 'not-checked', consecutiveFailures: 0 },
        });
        expect(patch.connectivity).toBe('ok');
        expect(patch.availability).toBe('not-checked');
        expect(patch.latencyMs).toBe(42);

        const failed = intelFromAvailabilityResult({
            result: { outcome: 'failed', failureType: 'timeout', latencyMs: 8000 },
            availability: { status: 'unavailable', consecutiveFailures: 3 },
        });
        expect(failed.connectivity).toBe('timeout');
        expect(failed.availability).toBe('unavailable');

        const notConfigured = intelFromAvailabilityResult({
            result: { outcome: 'not-configured' },
            availability: null,
        });
        expect(notConfigured.intelStatus).toBe('real-not-configured');
        expect(notConfigured).not.toHaveProperty('connectivity');
    });

    it('mergeNodeIntel 保留旧字段并追加历史（上限 20）', () => {
        const merged = mergeNodeIntel(
            { asn: 'AS64500', history: Array.from({ length: 20 }, () => ({ checkedAt: 'x' })) },
            { connectivity: 'ok', latencyMs: 30, checkedAt: '2026-12-16T00:00:00.000Z' }
        );
        expect(merged.asn).toBe('AS64500');
        expect(merged.connectivity).toBe('ok');
        expect(merged.history).toHaveLength(20);
        expect(merged.history[0].latencyMs).toBe(30);
    });
});

describe('黑名单候选与任务进度', () => {
    const nodes = [
        { fingerprint: 'a', excluded: false, inspection: { availability: { status: 'unavailable' }, entry: { risk: { level: 'good' } } } },
        { fingerprint: 'b', excluded: false, inspection: { availability: { status: 'available' }, entry: { risk: { level: 'risk' } } } },
        { fingerprint: 'c', excluded: true, inspection: { availability: { status: 'unavailable' }, entry: { risk: { level: 'risk' } } } },
        { fingerprint: 'd', excluded: false, inspection: { entry: { risk: { level: 'fair' } } } },
        { fingerprint: 'e', excluded: false, inspection: null },
    ];

    it('按不可用/风险等级挑选且跳过已排除', () => {
        expect(selectExcludeCandidates(nodes, 'unavailable').map((n) => n.fingerprint)).toEqual(['a']);
        expect(selectExcludeCandidates(nodes, 'risk').map((n) => n.fingerprint)).toEqual(['b']);
        expect(selectExcludeCandidates(nodes, 'risk-fair').map((n) => n.fingerprint)).toEqual(['b', 'd']);
    });

    it('失效记录 = 不在已知清单中', () => {
        const records = [{ fingerprint: 'a' }, { fingerprint: 'z' }];
        expect(staleBlacklistRecords(records, nodes).map((r) => r.fingerprint)).toEqual(['z']);
    });

    it('任务进度与可取消判定', () => {
        expect(taskProgress({ status: 'running', total: 10, completed: 4 })).toMatchObject({
            percent: 40,
            running: true,
            cancellable: true,
        });
        expect(
            taskProgress({ status: 'running', total: 10, completed: 4, cancelRequested: true })
                .cancellable
        ).toBe(false);
        expect(taskProgress({ status: 'completed', total: 0, completed: 0 }).percent).toBe(100);
        expect(taskProgress(null).running).toBe(false);
    });
});

describe('设置分区接线', () => {
    it('导航含节点检测独立分区，搜索可命中', () => {
        expect(SETTINGS_SECTIONS.some((s) => s.id === 'inspection')).toBe(true);
        expect(searchSettings('黑名单', (k) => k).some((i) => i.section === 'inspection')).toBe(true);
        expect(searchSettings('ipapi', (k) => k).some((i) => i.section === 'inspection')).toBe(true);
    });
});

describe('NodeInspectionSettings 组件', () => {
    beforeEach(() => {
        setLocale('zh-CN');
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url) => {
                const body = await (async () =>
                    String(url).includes('/blacklist')
                        ? {
                              success: true,
                              data: [
                                  {
                                      fingerprint: 'a'.repeat(64),
                                      name: '香港 旧节点',
                                      protocol: 'vless',
                                      server: 'hk.example.com',
                                      port: 443,
                                      origin: 'subscription',
                                      actor: 'auto',
                                      sourceName: '香港机场',
                                      reason: '连续失败 3 次自动排除',
                                      status: 'excluded',
                                      excludedAt: '2026-12-15T00:00:00.000Z',
                                  },
                              ],
                          }
                        : {
                              success: true,
                              data: [
                                  {
                                      fingerprint: 'b'.repeat(64),
                                      name: '日本 01',
                                      protocol: 'anytls',
                                      server: 'jp.example.com',
                                      port: 443,
                                      origin: 'manual',
                                      sourceId: 'n1',
                                      excluded: false,
                                      inspection: null,
                                  },
                              ],
                          })();
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify(body),
                    json: async () => body,
                };
            })
        );
    });

    it('渲染四块设置与黑名单管理，密钥不回显', async () => {
        const settings = {
            nodeInspection: normalizeNodeInspectionSettings({
                ipIntel: { hasIpapiIsApiKey: true },
                realChecker: { enabled: true, baseUrl: 'https://checker.example.com', hasApiKey: true },
                realExitEnabled: true,
            }),
        };
        const wrapper = mount(NodeInspectionSettings, {
            props: { settings },
            global: { plugins: [createPinia(), createI18n({ initialLocale: 'zh-CN' })] },
        });
        await flushPromises();
        const text = wrapper.text();
        for (const label of [
            '节点检测',
            '检测设置',
            'IP 风险与情报数据源',
            '黑名单策略',
            '真实检测服务',
            '黑名单管理',
            '自动排除不可用节点',
            '测试连接',
            '香港 旧节点',
            '日本 01',
        ]) {
            expect(text).toContain(label);
        }
        // 密钥输入框为空（不回显），占位提示已配置
        const passwordInputs = wrapper.findAll('input[type="password"]');
        expect(passwordInputs.length).toBeGreaterThanOrEqual(3);
        for (const input of passwordInputs) {
            expect(input.element.value).toBe('');
        }
        expect(wrapper.html()).toContain('已配置（留空不修改）');
        // 自动排除默认关
        expect(settings.nodeInspection.blacklist.autoExcludeEnabled).toBe(false);
    });
});
