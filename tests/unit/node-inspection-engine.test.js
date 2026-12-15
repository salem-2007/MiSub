import { describe, expect, it, vi } from 'vitest';
import {
    assessIpType,
    assessRisk,
    classifyIp,
    fetchIpIntel,
    matchRegion,
    normalizeIpapiIs,
    normalizeIpinfo,
    parseDohResponse,
    resolveEntryIps,
} from '../../functions/modules/inspection/ip-intel.js';
import {
    lightweightCheck,
    nextAvailabilityState,
    normalizeStreamingResults,
    realProxyCheck,
    testRealCheckerConnection,
} from '../../functions/modules/inspection/availability.js';
import {
    createBatchTask,
    isCacheFresh,
    requestTaskCancel,
    retryTask,
    runBatchTask,
    upsertTask,
    emptyTaskState,
} from '../../functions/modules/inspection/batch-tasks.js';
import {
    mergeNodeInspectionSettings,
    normalizeNodeInspectionSettings,
    redactNodeInspectionSettings,
} from '../../functions/modules/inspection/inspection-settings.js';
import { migrateSettings } from '../../functions/modules/security/settings-schema.js';
import { sanitizeSettingsForBackup } from '../../functions/modules/webdav-backup-handler.js';

describe('入口 IP 检测引擎', () => {
    it('IP 分类与私网拦截（SSRF）', () => {
        expect(classifyIp('8.8.8.8')).toBe('public');
        expect(classifyIp('192.168.1.1')).toBe('private');
        expect(classifyIp('127.0.0.1')).toBe('private');
        expect(classifyIp('169.254.169.254')).toBe('metadata');
        expect(classifyIp('::1')).toBe('private');
        expect(classifyIp('fe80::1')).toBe('private');
        expect(classifyIp('not-ip')).toBe('invalid');
    });

    it('DoH 解析分类去重，rebinding 到私网被标记 blocked', async () => {
        const parsed = parseDohResponse({
            Answer: [
                { type: 1, data: '1.2.3.4' },
                { type: 1, data: '1.2.3.4' },
                { type: 28, data: '2001:db8::1' },
                { type: 5, data: 'cname.example.com.' },
            ],
        });
        expect(parsed.ipv4).toEqual(['1.2.3.4']);
        expect(parsed.ipv6).toEqual(['2001:db8::1']);

        const fetchImpl = vi.fn(async (url) => {
            const type = new URL(url).searchParams.get('type');
            return {
                ok: true,
                json: async () => ({
                    Answer:
                        type === '1'
                            ? [{ type: 1, data: '192.168.0.9' }]
                            : [{ type: 28, data: '2606:4700:4700::1111' }],
                }),
            };
        });
        const resolution = await resolveEntryIps('node.example.com', { fetchImpl });
        expect(resolution.publicIps).toEqual(['2606:4700:4700::1111']);
        expect(resolution.blockedIps).toEqual(['192.168.0.9']);
    });

    it('未配 key 时情报降级为 not-configured，不模拟数据；私网不查询', async () => {
        const fetchImpl = vi.fn();
        const noKey = await fetchIpIntel('8.8.8.8', { fetchImpl, settings: {} });
        expect(noKey.status).toBe('not-configured');
        expect(noKey.intel).toBeNull();
        expect(fetchImpl).not.toHaveBeenCalled();

        const blocked = await fetchIpIntel('10.0.0.5', {
            fetchImpl,
            settings: { ipIntel: { ipapiIsApiKey: 'k' } },
        });
        expect(blocked.status).toBe('blocked');
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('ipapi.is / IPinfo 归一化与主备切换', async () => {
        const ipapi = normalizeIpapiIs(
            {
                ip: '8.8.8.8',
                is_datacenter: true,
                is_vpn: false,
                is_proxy: true,
                is_tor: false,
                is_abuser: false,
                asn: { asn: 15169, org: 'Google LLC', type: 'hosting' },
                company: { name: 'Google', type: 'hosting' },
                location: { country_code: 'US', country: 'United States', city: 'Mountain View' },
            },
            '8.8.8.8'
        );
        expect(ipapi.asn).toBe('AS15169');
        expect(ipapi.isDatacenter).toBe(true);
        expect(ipapi.countryCode).toBe('US');

        const ipinfo = normalizeIpinfo(
            {
                ip: '1.1.1.1',
                org: 'AS13335 Cloudflare, Inc.',
                country: 'AU',
                city: 'Sydney',
                privacy: { hosting: true, vpn: false },
            },
            '1.1.1.1'
        );
        expect(ipinfo.asn).toBe('AS13335');
        expect(ipinfo.isp).toContain('Cloudflare');

        const fetchImpl = vi.fn(async (url) => {
            if (String(url).includes('ipapi.is'))
                return { ok: false, status: 429, json: async () => ({}) };
            return {
                ok: true,
                json: async () => ({ ip: '8.8.8.8', org: 'AS15169 Google LLC', country: 'US' }),
            };
        });
        const result = await fetchIpIntel('8.8.8.8', {
            fetchImpl,
            settings: { ipIntel: { ipapiIsApiKey: 'k1', ipinfoToken: 'k2' } },
        });
        expect(result.status).toBe('ok');
        expect(result.provider).toBe('ipinfo');
    });

    it('IP 类型审慎判定：家宽需双 isp 信号，单信号只疑似', () => {
        const base = {
            provider: 'ipapi.is',
            isDatacenter: false,
            isVpn: false,
            isProxy: false,
            isTor: false,
            isMobile: false,
        };
        expect(
            assessIpType({
                ...base,
                asnType: 'hosting',
                companyType: 'hosting',
                isDatacenter: true,
            }).label
        ).toBe('判定为机房');
        expect(assessIpType({ ...base, asnType: 'isp', companyType: 'isp' }).label).toBe(
            '判定为家宽'
        );
        expect(assessIpType({ ...base, asnType: 'isp', companyType: null }).label).toBe('疑似家宽');
        expect(assessIpType({ ...base, asnType: 'business', companyType: 'business' }).label).toBe(
            '疑似商宽'
        );
        expect(assessIpType({ ...base, asnType: null, companyType: null }).label).toBe('无法确定');
        expect(assessIpType(null).type).toBe('unknown');
    });

    it('风险等级多信号加权、权重可配置、无数据为未知', () => {
        const clean = {
            provider: 'ipapi.is',
            isVpn: false,
            isProxy: false,
            isTor: false,
            isAbuser: false,
            isDatacenter: false,
        };
        expect(assessRisk(clean).level).toBe('good');
        expect(assessRisk({ ...clean, isVpn: true, isProxy: true }).level).toBe('risk');
        expect(assessRisk({ ...clean, isDatacenter: true }).level).toBe('good');
        expect(assessRisk(null).level).toBe('unknown');
        expect(assessRisk(null).score).toBeNull();
        expect(assessRisk({ provider: 'ipinfo' }).level).toBe('unknown');
        const custom = assessRisk(
            { ...clean, isVpn: true },
            { risk: { weights: { vpn: 5 }, goodMax: 10, fairMax: 40 } }
        );
        expect(custom.level).toBe('good');
        expect(custom.evidence.join(' ')).toContain('VPN');
    });

    it('地区匹配区分名称/入口/出口，入口不匹配不等于出口不匹配', () => {
        const matched = matchRegion({
            nodeName: '香港01',
            entryCountryCode: 'HK',
            exitCountryCode: 'HK',
        });
        expect(matched.entryMatch).toBe('match');
        expect(matched.exitMatch).toBe('match');
        const relay = matchRegion({ nodeName: '香港01', entryCountryCode: 'JP' });
        expect(relay.entryMatch).toBe('mismatch');
        expect(relay.exitMatch).toBe('unknown');
        expect(relay.note).toContain('不能据此判定出口不匹配');
        const unknown = matchRegion({ nodeName: '节点01', entryCountryCode: 'JP' });
        expect(unknown.entryMatch).toBe('unknown');
    });
});

describe('可用性两级检测', () => {
    it('轻量检测只证明入口可达，UDP 协议标记不支持', async () => {
        const connectImpl = vi.fn(async () => {});
        const fetchImpl = vi.fn(async () => ({
            ok: true,
            json: async () => ({ Answer: [{ type: 1, data: '93.184.216.34' }] }),
        }));
        const reachable = await lightweightCheck('trojan://pw@example.com:443#HK', {
            connectImpl,
            fetchImpl,
        });
        expect(reachable.outcome).toBe('reachable');
        expect(reachable.proxyVerified).toBe(false);
        expect(connectImpl).toHaveBeenCalledWith(expect.objectContaining({ port: 443 }));

        const unsupported = await lightweightCheck('hysteria2://pw@example.com:443#HK', {
            connectImpl,
            fetchImpl,
        });
        expect(unsupported.outcome).toBe('unsupported');
        expect(unsupported.failureType).toBe('unsupported-protocol');
    });

    it('轻量检测拦截私网服务器（SSRF），不发起连接', async () => {
        const connectImpl = vi.fn(async () => {});
        const result = await lightweightCheck('trojan://pw@192.168.1.1:443#HK', { connectImpl });
        expect(result.outcome).toBe('failed');
        expect(result.failureType).toBe('blocked-private-address');
        expect(connectImpl).not.toHaveBeenCalled();
    });

    it('连续失败阈值默认3，检测服务故障不累计，成功清零', () => {
        let state = { status: 'not-checked', consecutiveFailures: 0 };
        const fail = {
            outcome: 'failed',
            failureType: 'network-failure',
            checkedAt: '2026-01-01T00:00:00Z',
        };
        state = nextAvailabilityState(state, fail, { failureThreshold: 3 });
        expect(state.status).toBe('check-failed');
        state = nextAvailabilityState(
            state,
            { outcome: 'service-fault', failureType: 'checker-service-fault' },
            { failureThreshold: 3 }
        );
        expect(state.consecutiveFailures).toBe(1);
        state = nextAvailabilityState(state, fail, { failureThreshold: 3 });
        state = nextAvailabilityState(state, fail, { failureThreshold: 3 });
        expect(state.status).toBe('unavailable');
        expect(state.consecutiveFailures).toBe(3);
        state = nextAvailabilityState(
            state,
            { outcome: 'available', checkedAt: '2026-01-01T01:00:00Z' },
            { failureThreshold: 3 }
        );
        expect(state.status).toBe('available');
        expect(state.consecutiveFailures).toBe(0);
        // 轻量可达不提升为 available
        const light = nextAvailabilityState(
            { status: 'not-checked', consecutiveFailures: 0 },
            { outcome: 'reachable', scope: 'lightweight' },
            { failureThreshold: 3 }
        );
        expect(light.status).toBe('not-checked');
    });

    it('真实检测未配置显示未配置；服务故障不算节点不可用', async () => {
        const notConfigured = await realProxyCheck('trojan://pw@example.com:443#HK', {});
        expect(notConfigured.outcome).toBe('not-configured');

        const settings = {
            realExitEnabled: true,
            realChecker: {
                enabled: true,
                baseUrl: 'https://checker.example.com',
                apiKey: 'secret-key',
            },
            streaming: { enabled: true, services: ['chatgpt', 'netflix'] },
        };
        const fault = await realProxyCheck('trojan://pw@example.com:443#HK', settings, {
            fetchImpl: async () => {
                throw new Error('down');
            },
        });
        expect(fault.outcome).toBe('service-fault');
        expect(fault.failureType).toBe('checker-service-fault');

        const ok = await realProxyCheck('trojan://pw@example.com:443#HK', settings, {
            fetchImpl: async (url, init) => {
                expect(init.headers.Authorization).toBe('Bearer secret-key');
                return {
                    ok: true,
                    json: async () => ({
                        ok: true,
                        exitIp: '203.0.113.9',
                        exitCountryCode: 'HK',
                        latencyMs: 42,
                        streaming: { chatgpt: 'accessible', netflix: 'error' },
                    }),
                };
            },
        });
        expect(ok.outcome).toBe('available');
        expect(ok.exitIp).toBe('203.0.113.9');
        expect(ok.streaming.chatgpt.status).toBe('accessible');
        expect(ok.streaming.netflix.status).toBe('error');

        const conn = await testRealCheckerConnection(settings, {
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ version: '1.0' }),
            }),
        });
        expect(conn.ok).toBe(true);
        expect(JSON.stringify(conn)).not.toContain('secret-key');
    });

    it('流媒体结果分服务归一化，未知不误判', () => {
        const results = normalizeStreamingResults({ chatgpt: true, claude: 'inaccessible' });
        expect(results.chatgpt.status).toBe('accessible');
        expect(results.claude.status).toBe('inaccessible');
        expect(results.netflix.status).toBe('not-checked');
        expect(results.disney.status).toBe('not-checked');
    });
});

describe('批量任务与缓存', () => {
    const fp = (n) => String(n).padStart(64, '0');

    it('并发限制/重试/进度/取消', async () => {
        const task = createBatchTask({
            type: 'entry-ip',
            items: [1, 2, 3, 4].map((n) => ({ fingerprint: fp(n), name: `n${n}` })),
            concurrency: 2,
            maxRetries: 1,
            timeoutMs: 5000,
        });
        let running = 0;
        let maxRunning = 0;
        const attempts = new Map();
        await runBatchTask(
            task,
            async (item) => {
                running += 1;
                maxRunning = Math.max(maxRunning, running);
                attempts.set(item.fingerprint, (attempts.get(item.fingerprint) || 0) + 1);
                await new Promise((resolve) => setTimeout(resolve, 5));
                running -= 1;
                if (item.fingerprint === fp(2) && attempts.get(item.fingerprint) === 1) {
                    throw new Error('flaky');
                }
            },
            { sleep: async () => {} }
        );
        expect(maxRunning).toBeLessThanOrEqual(2);
        expect(task.status).toBe('completed');
        expect(task.succeeded).toBe(4);
        expect(attempts.get(fp(2))).toBe(2);
        // 任务记录不含凭据字段
        expect(JSON.stringify(task)).not.toContain('url');
    });

    it('取消与重试失败项', async () => {
        const task = createBatchTask({
            type: 'lightweight',
            items: [{ fingerprint: fp(1) }, { fingerprint: fp(2) }],
            concurrency: 1,
        });
        let state = upsertTask(emptyTaskState(), task);
        const cancelled = requestTaskCancel(state, task.id);
        expect(cancelled.task.status).toBe('cancelled');
        const retried = retryTask(cancelled.state, task.id);
        expect(retried.retried).toBe(2);
        expect(retried.task.status).toBe('queued');
        state = retried.state;
        expect(state.tasks).toHaveLength(1);
    });

    it('缓存按 TTL 判断新鲜度', () => {
        const now = Date.now();
        expect(isCacheFresh({ cachedAt: now - 1000 }, 86400, now)).toBe(true);
        expect(isCacheFresh({ cachedAt: now - 90000 * 1000 }, 86400, now)).toBe(false);
        expect(isCacheFresh({ cachedAt: now }, 0, now)).toBe(false);
        expect(isCacheFresh(null, 86400, now)).toBe(false);
    });
});

describe('检测设置数据模型', () => {
    it('旧 settings 迁移补默认值，自动排除默认关、隐藏不可用默认关', () => {
        const { settings } = migrateSettings({ FileName: 'MiSub' });
        expect(settings.nodeInspection.enabled).toBe(true);
        expect(settings.nodeInspection.blacklist.autoExcludeEnabled).toBe(false);
        expect(settings.nodeInspection.blacklist.hideUnavailable).toBe(false);
        expect(settings.nodeInspection.blacklist.defaultRefreshPolicy).toBe('keep-excluded');
        expect(settings.nodeInspection.failureThreshold).toBe(3);
        expect(settings.nodeInspection.cacheTtlSeconds.ipIntel).toBe(86400);
        expect(settings.FileName).toBe('MiSub');
    });

    it('密钥脱敏不回显、空值保存不覆盖、备份不含密钥', () => {
        const withSecrets = normalizeNodeInspectionSettings({
            ipIntel: { ipapiIsApiKey: 'key-a', ipinfoToken: 'key-b' },
            realChecker: { enabled: true, baseUrl: 'https://checker.example.com', apiKey: 'key-c' },
        });
        const redacted = redactNodeInspectionSettings(withSecrets);
        expect(redacted.ipIntel.ipapiIsApiKey).toBe('');
        expect(redacted.ipIntel.hasIpapiIsApiKey).toBe(true);
        expect(redacted.realChecker.apiKey).toBe('');
        expect(redacted.realChecker.hasApiKey).toBe(true);
        expect(JSON.stringify(redacted)).not.toContain('key-a');

        const merged = mergeNodeInspectionSettings(redacted, withSecrets);
        expect(merged.ipIntel.ipapiIsApiKey).toBe('key-a');
        expect(merged.realChecker.apiKey).toBe('key-c');

        const backup = sanitizeSettingsForBackup({ nodeInspection: withSecrets });
        expect(JSON.stringify(backup)).not.toContain('key-a');
        expect(JSON.stringify(backup)).not.toContain('key-c');
    });

    it('非法枚举/范围钳制，http 检测服务地址被拒绝', () => {
        const normalized = normalizeNodeInspectionSettings({
            concurrency: 999,
            failureThreshold: 0,
            blacklist: { defaultRefreshPolicy: 'bogus' },
            realChecker: { baseUrl: 'http://127.0.0.1:8080' },
            doh: { url: 'http://insecure.example.com/dns-query' },
        });
        expect(normalized.concurrency).toBe(20);
        expect(normalized.failureThreshold).toBe(1);
        expect(normalized.blacklist.defaultRefreshPolicy).toBe('keep-excluded');
        expect(normalized.realChecker.baseUrl).toBe('');
        expect(normalized.doh.url).toContain('https://');
    });
});
