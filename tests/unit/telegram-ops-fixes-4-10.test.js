import { describe, expect, it, vi } from 'vitest';
import {
    blacklistResult,
    buildListResult,
    cleanLogSummary,
    expandRegionSearchTerms,
    handleOpsCommand,
    historyResult,
    humanizeLogAction,
    logsResult,
    maskedEndpointLabel,
    nodeEndpoint,
    parseOpsCommand,
    searchResult,
} from '../../functions/modules/telegram-ops.js';
import { nextAvailabilityState } from '../../functions/modules/inspection/availability.js';
import { normalizeNodeInspectionSettings } from '../../functions/modules/inspection/inspection-settings.js';
import { computeRefreshSummary } from '../../functions/modules/inspection/refresh-sync.js';
import {
    checkLightweight,
    checkRealProxy,
} from '../../functions/modules/inspection/inspection-service.js';

function createCtx(overrides = {}) {
    const store = new Map();
    const ctx = {
        env: {},
        settings: {
            profileToken: 'profile-token-secret',
            telegramOps: {
                enabled: true,
                allowCommands: true,
                allowImport: true,
                spoilerSensitive: false,
            },
        },
        chatId: 111,
        userId: 111,
        origin: 'https://misub.example',
        subscriptions: [
            ...Array.from({ length: 12 }, (_, i) => ({
                id: `sub_${i + 1}`,
                name: `机场${i + 1}`,
                url: `https://airport${i + 1}.example/sub?token=<redacted> + 1}`,
                enabled: true,
                nodeCount: 10,
            })),
            {
                id: 'node-1',
                name: 'HK-01',
                url: 'vless://uuid-secret@hk01.example.com:443#HK-01',
                enabled: true,
            },
            {
                id: 'node-2',
                name: '香港节点',
                url: 'trojan://pass@hk02.example.com:443#香港',
                enabled: true,
            },
            {
                id: 'node-3',
                name: 'Tokyo JP',
                url: 'trojan://pass@jp.example.com:443#JP',
                enabled: true,
            },
            {
                id: 'node-4',
                name: 'Taiwan-01',
                url: 'trojan://pass@tw.example.com:443#TW',
                enabled: true,
            },
            {
                id: 'node-5',
                name: 'HongKong Premium',
                url: 'trojan://pass@hk03.example.com:443#HKP',
                enabled: true,
            },
            {
                id: 'node-6',
                name: 'user-status-node',
                url: 'trojan://pass@us.example.com:443#x',
                enabled: true,
            },
        ],
        profiles: [
            {
                id: 'p1',
                customId: 'daily',
                name: '自用',
                enabled: true,
                isPublic: false,
                subscriptions: ['sub_1'],
                manualNodes: ['node-1'],
            },
            {
                id: 'p2',
                name: '分享',
                enabled: true,
                isPublic: true,
                subscriptions: [],
                manualNodes: [],
            },
        ],
        adapter: {
            get: vi.fn(async (key) => store.get(key) ?? null),
            put: vi.fn(async (key, value) => store.set(key, value)),
            delete: vi.fn(async (key) => store.delete(key)),
        },
        audit: vi.fn(async () => {}),
        ...overrides,
    };
    return ctx;
}

const run = (ctx, text) => handleOpsCommand(ctx, parseOpsCommand(text));

describe('4. 纯数字序号一律详情，分页用 page/按钮', () => {
    it('/subs 1 是第 1 个详情不是第 1 页；/subs 2 也是详情', async () => {
        const ctx = createCtx();
        const one = await run(ctx, '/subs 1');
        expect(one.text).toContain('订阅源详情');
        expect(one.text).toContain('机场1');
        const two = await run(ctx, '/subs 2');
        expect(two.text).toContain('订阅源详情');
        expect(two.text).toContain('机场2');
        const page2 = await run(ctx, '/subs page 2');
        expect(page2.text).toContain('7. ✅ 机场7');
        expect(page2.text).not.toContain('订阅源详情');
    });

    it('/nodes 1 与 /profiles 1 都是详情', async () => {
        const ctx = createCtx();
        expect((await run(ctx, '/nodes 1')).text).toContain('节点详情');
        expect((await run(ctx, '/profiles 1')).text).toContain('订阅组详情');
        expect((await run(ctx, '/profiles page 1')).text).toContain('订阅组');
    });
});

describe('5. 节点搜索地区中英互搜 + 模糊归一', () => {
    it('搜香港命中 HK/HongKong 命名，搜 HK 命中香港命名', () => {
        const ctx = createCtx();
        const byChinese = searchResult(ctx, '香港');
        expect(byChinese.text).toContain('HK-01');
        expect(byChinese.text).toContain('香港节点');
        expect(byChinese.text).toContain('HongKong Premium');
        const byCode = searchResult(ctx, 'HK');
        expect(byCode.text).toContain('香港节点');
        expect(byCode.text).toContain('HK-01');
    });

    it('台湾↔TW、日本↔JP，空格/分隔符/大小写归一', () => {
        const ctx = createCtx();
        expect(searchResult(ctx, '台湾').text).toContain('Taiwan-01');
        expect(searchResult(ctx, 'tw').text).toContain('Taiwan-01');
        expect(searchResult(ctx, '日本').text).toContain('Tokyo JP');
        expect(searchResult(ctx, 'jp').text).toContain('Tokyo JP');
        expect(searchResult(ctx, 'hong kong').text).toContain('HongKong Premium');
        expect(searchResult(ctx, 'hk 01').text).toContain('HK-01');
        expect(expandRegionSearchTerms('香港')).toContain('HK');
        expect(expandRegionSearchTerms('HK')).toContain('香港');
    });

    it('短代码不误命中 user/status 里的 us', () => {
        const ctx = createCtx();
        const result = searchResult(ctx, 'US');
        expect(result.text).not.toContain('user-status-node');
    });
});

describe('6. 服务器地址解析与脱敏（/info 同路径）', () => {
    it('host:port 脱敏，不露 UUID/密码', () => {
        const endpoint = nodeEndpoint('vless://uuid-secret-value@hk01.example.com:443#HK');
        expect(endpoint).toMatchObject({ server: 'hk01.example.com', port: 443 });
        expect(maskedEndpointLabel(endpoint)).toBe('hk***.com:443');
        expect(maskedEndpointLabel(nodeEndpoint('trojan://pass@203.0.113.9:8443#x'))).toBe(
            '203.***.***.9:8443'
        );
    });

    it('vmess base64 解出 add/port，不把凭据串当主机名', () => {
        const payload = btoa(
            JSON.stringify({
                add: 'jp01.example.net',
                port: '443',
                id: 'uuid-secret-value',
                ps: 'JP',
            })
        );
        const endpoint = nodeEndpoint(`vmess://${payload}#JP`);
        expect(endpoint).toMatchObject({ server: 'jp01.example.net', port: 443 });
        expect(maskedEndpointLabel(endpoint)).toBe('jp***.net:443');
        expect(nodeEndpoint('vmess://not-valid-base64!!!')).toBeNull();
    });
});

describe('8. history 显示订阅名、logs 人话化', () => {
    it('history: 现存名 > 历史存名 > 已删除订阅源，不露 sub_ ID', async () => {
        const ctx = createCtx({
            loadRefreshHistory: async () => [
                {
                    sourceId: 'sub_1',
                    at: '2026-12-16T00:00:00Z',
                    total: 10,
                    added: 1,
                    removed: 0,
                    updated: 0,
                },
                {
                    sourceId: 'sub_gone',
                    sourceName: '旧机场',
                    at: '2026-12-15T00:00:00Z',
                    total: 5,
                    added: 0,
                    removed: 0,
                    updated: 0,
                },
                {
                    sourceId: 'sub_deleted_xyz',
                    at: '2026-12-14T00:00:00Z',
                    total: 5,
                    added: 0,
                    removed: 0,
                    updated: 0,
                },
            ],
        });
        const result = await historyResult(ctx, 1);
        expect(result.text).toContain('机场1');
        expect(result.text).toContain('旧机场');
        expect(result.text).toContain('已删除订阅源');
        expect(result.text).not.toContain('sub_gone');
        expect(result.text).not.toContain('sub_deleted_xyz');
    });

    it('刷新摘要落历史时带 sourceName', () => {
        const summary = computeRefreshSummary({
            sourceId: 'sub_1',
            sourceName: '机场1',
            previous: [],
            current: [{ fingerprint: 'a'.repeat(64), name: 'HK' }],
        });
        expect(summary.sourceName).toBe('机场1');
    });

    it('logs: action/status/format/domain 人话，summary 清洗内部 ID', async () => {
        const ctx = createCtx({
            loadLogs: async () => [
                {
                    timestamp: '2026-12-16T01:00:00Z',
                    summary: 'telegram-ops refresh',
                    status: 'partial',
                    details: { action: 'refresh', count: 3 },
                },
                {
                    timestamp: '2026-12-16T00:30:00Z',
                    summary: '生成 10 个节点 (成功: 2, 失败: 0)',
                    status: 'success',
                    format: 'clash',
                    domain: 'misub.example',
                    profileName: '自用',
                    details: { totalNodes: 10 },
                },
                {
                    timestamp: '2026-12-16T00:00:00Z',
                    summary: 'telegram-ops sub_abc123 refresh failed',
                    status: 'error',
                    details: { action: 'unknown-english-action' },
                },
            ],
        });
        const result = await logsResult(ctx, 1);
        expect(result.text).toContain('刷新订阅');
        expect(result.text).toContain('部分成功');
        expect(result.text).toContain('格式 Clash');
        expect(result.text).toContain('访问域名 misub.example');
        expect(result.text).toContain('订阅组 自用');
        expect(result.text).not.toContain('telegram-ops');
        expect(result.text).not.toContain('sub_abc123');
        expect(result.text).not.toContain('unknown-english-action');
        expect(humanizeLogAction('blacklist:restore')).toBe('恢复黑名单');
        expect(humanizeLogAction('nav:blacklist')).toBe('打开黑名单');
        expect(cleanLogSummary('telegram-ops sub_x1 done')).not.toContain('sub_x1');
    });
});

describe('9. 黑名单自动排除只认真实代理检测', () => {
    const lightweightFail = (failureType = 'dns-failure') => ({
        outcome: 'failed',
        scope: 'lightweight',
        failureType,
        checkedAt: '2026-12-16T00:00:00Z',
    });

    it('轻量失败多次：单独计数，不标 unavailable，不累计真实失败', () => {
        let state = { status: 'not-checked', consecutiveFailures: 0 };
        for (const type of [
            'dns-failure',
            'blocked-private-address',
            'timeout',
            'network-failure',
            'port-closed',
        ]) {
            state = nextAvailabilityState(state, lightweightFail(type), { failureThreshold: 3 });
        }
        expect(state.status).toBe('check-failed');
        expect(state.consecutiveFailures).toBe(0);
        expect(state.lightweightConsecutiveFailures).toBe(5);
    });

    it('轻量失败不覆盖真实检测的 available/unavailable', () => {
        const available = nextAvailabilityState(
            { status: 'available', consecutiveFailures: 0, proxyVerified: true },
            lightweightFail(),
            { failureThreshold: 3 }
        );
        expect(available.status).toBe('available');
        const unavailable = nextAvailabilityState(
            { status: 'unavailable', consecutiveFailures: 5 },
            lightweightFail(),
            { failureThreshold: 3 }
        );
        expect(unavailable.status).toBe('unavailable');
        expect(unavailable.consecutiveFailures).toBe(5);
    });

    it('真实代理失败仍累计并标 unavailable；轻量可达清零轻量计数', () => {
        let state = {
            status: 'not-checked',
            consecutiveFailures: 0,
            lightweightConsecutiveFailures: 4,
        };
        const realFail = {
            outcome: 'failed',
            scope: 'real-proxy',
            failureType: 'proxy-handshake-failure',
        };
        state = nextAvailabilityState(state, realFail, { failureThreshold: 3 });
        state = nextAvailabilityState(state, realFail, { failureThreshold: 3 });
        expect(state.status).toBe('check-failed');
        state = nextAvailabilityState(state, realFail, { failureThreshold: 3 });
        expect(state.status).toBe('unavailable');
        expect(state.consecutiveFailures).toBe(3);
        const reachable = nextAvailabilityState(
            state,
            { outcome: 'reachable', scope: 'lightweight' },
            {}
        );
        expect(reachable.lightweightConsecutiveFailures).toBe(0);
    });

    it('autoExclude 阈值默认 5、下限 3', () => {
        expect(normalizeNodeInspectionSettings({}).blacklist.autoExcludeFailureThreshold).toBe(5);
        expect(
            normalizeNodeInspectionSettings({ blacklist: { autoExcludeFailureThreshold: 1 } })
                .blacklist.autoExcludeFailureThreshold
        ).toBe(3);
        expect(
            normalizeNodeInspectionSettings({ blacklist: { autoExcludeFailureThreshold: 2 } })
                .blacklist.autoExcludeFailureThreshold
        ).toBe(3);
    });

    it('服务层：自动排除已砍，轻量/真实代理连败都不自动排除', async () => {
        const store = new Map();
        const makeInspectionCtx = () => ({
            nodeInspection: normalizeNodeInspectionSettings({
                failureThreshold: 3,
                blacklist: { autoExcludeEnabled: true, autoExcludeFailureThreshold: 3 },
                realExitEnabled: true,
                realChecker: {
                    enabled: true,
                    baseUrl: 'https://checker.example.com',
                    apiKey: 'checker-key',
                },
            }),
            inspection: { version: 1, nodes: {}, history: [] },
            blacklist: { version: 1, records: {}, updatedAt: null },
            storage: {
                get: async (key) => store.get(key) ?? null,
                put: async (key, value) => store.set(key, value),
                delete: async (key) => store.delete(key),
                list: async () => ({ keys: [] }),
            },
        });
        const node = {
            fingerprint: 'a'.repeat(64),
            name: 'HK-01',
            protocol: 'trojan',
            server: '192.168.1.1',
            port: 443,
            origin: 'manual',
            sourceId: 'node-1',
            sourceName: 'HK-01',
            url: 'trojan://pw@192.168.1.1:443#HK-01',
        };

        const lightCtx = makeInspectionCtx();
        let light;
        for (let i = 0; i < 6; i += 1) {
            light = await checkLightweight(lightCtx, node, { persist: false });
        }
        expect(light.result.failureType).toBe('blocked-private-address');
        expect(light.autoExcluded).toBe(false);
        expect(light.availability.status).toBe('check-failed');
        expect(Object.keys(lightCtx.blacklist.records)).toHaveLength(0);

        const realCtx = makeInspectionCtx();
        const fetchImpl = async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ok: false, failureType: 'proxy-handshake-failure' }),
        });
        let real;
        for (let i = 0; i < 3; i += 1) {
            real = await checkRealProxy(realCtx, node, { persist: false, fetchImpl });
        }
        expect(real.availability.status).toBe('unavailable');
        // 自动流程已砍：即使设置开启自动排除，检测后也不自动进黑名单，
        // 排除改由用户手动操作。
        expect(real.autoExcluded).toBe(false);
        expect(Object.keys(realCtx.blacklist.records)).toHaveLength(0);
    });

    it('黑名单卡片：大量自动排除时提示一键恢复，服务器强制打码', async () => {
        const records = Array.from({ length: 12 }, (_, i) => ({
            fingerprint: String(i).padStart(64, '0'),
            name: `HK-${i + 1}`,
            protocol: 'vless',
            server: 'hk01.example.com',
            port: 443,
            origin: 'subscription',
            sourceName: '机场1',
            actor: 'auto',
            reason: '真实代理检测连续失败 5 次自动排除',
        }));
        const ctx = createCtx({ loadBlacklist: async () => ({ records }) });
        // spoilerSensitive=false 时列表仍须打码
        const result = await blacklistResult(ctx, 1);
        expect(result.text).toContain('恢复全部');
        expect(result.text).toContain('一键恢复');
        expect(result.text).toContain('自动排除');
        expect(result.text).toContain('<tg-spoiler>hk01.example.com:443</tg-spoiler>');
        const callbacks = result.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
        expect(callbacks).toContain('opn:blacklist-restore:all');
    });
});

describe('10. 节点列表服务器强制打码（详情跟随设置）', () => {
    it('spoilerSensitive=false 时列表仍打码，详情不打码', async () => {
        const ctx = createCtx();
        const list = buildListResult(ctx, 'node', 1);
        expect(list.text).toContain('<tg-spoiler>hk01.example.com:443</tg-spoiler>');
        const detail = await run(ctx, '/nodes 1');
        expect(detail.text).toContain('hk01.example.com:443');
        expect(detail.text).not.toContain('<tg-spoiler>hk01.example.com:443</tg-spoiler>');
    });
});
