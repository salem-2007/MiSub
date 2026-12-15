import { describe, expect, it } from 'vitest';
import { fingerprintNodes } from '../../functions/modules/inspection/node-identity.js';
import {
    applyExclusions,
    cleanupStaleExclusions,
    emptyBlacklistState,
    isExcluded,
    previewExclusions,
    restoreExclusions,
} from '../../functions/modules/inspection/blacklist.js';
import { applyUnifiedOutputFilter } from '../../functions/modules/inspection/output-filter.js';
import {
    appendRefreshHistory,
    computeRefreshSummary,
    emptyRefreshHistoryState,
} from '../../functions/modules/inspection/refresh-sync.js';
import { transformBuiltinSubscription } from '../../functions/modules/subscription/transformer-factory.js';
import { generateCombinedNodeList } from '../../functions/services/subscription-service.js';

const SECRET = 'test-secret';
const HK = 'trojan://pw-hk@hk.example.com:443?sni=hk.example.com#香港01';
const JP = 'trojan://pw-jp@jp.example.com:443?sni=jp.example.com#日本01';
const US = 'ss://YWVzLTI1Ni1nY206cHctdXM=@us.example.com:8388#美国01';

async function identities(urls) {
    return fingerprintNodes(urls, SECRET);
}

describe('黑名单软删除', () => {
    it('批量预览区分将排除/已排除，排除后可单个与批量恢复', async () => {
        const [hk, jp] = await identities([HK, JP]);
        let state = emptyBlacklistState();
        const preview = previewExclusions(state, [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
            { ...jp, origin: 'manual', sourceId: 'manual-1' },
        ]);
        expect(preview.toExclude).toHaveLength(2);
        expect(preview.alreadyExcluded).toHaveLength(0);

        const applied = applyExclusions(
            state,
            [
                { ...hk, origin: 'subscription', sourceId: 'sub-1', sourceName: '机场A' },
                { ...jp, origin: 'manual', sourceId: 'manual-1' },
            ],
            { actor: 'user', reason: '速度慢' }
        );
        state = applied.state;
        expect(applied.excluded).toHaveLength(2);
        expect(isExcluded(state, hk.fingerprint)).toBe(true);
        const record = state.records[hk.fingerprint];
        expect(record.origin).toBe('subscription');
        expect(record.actor).toBe('user');
        expect(record.reason).toBe('速度慢');
        expect(record.excludedAt).toBeTruthy();
        // 记录不含凭据
        expect(JSON.stringify(state)).not.toContain('pw-hk');

        const previewAgain = previewExclusions(state, [hk]);
        expect(previewAgain.alreadyExcluded).toHaveLength(1);

        const restored = restoreExclusions(state, [hk.fingerprint, jp.fingerprint]);
        expect(restored.restored).toHaveLength(2);
        expect(isExcluded(restored.state, hk.fingerprint)).toBe(false);
    });

    it('清理失效黑名单必须确认，未确认不执行', async () => {
        const [hk] = await identities([HK]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
        ]);
        const unconfirmed = cleanupStaleExclusions(state, [hk.fingerprint], {});
        expect(unconfirmed.cleaned).toHaveLength(0);
        expect(unconfirmed.requiresConfirm).toEqual([hk.fingerprint]);
        expect(isExcluded(unconfirmed.state, hk.fingerprint)).toBe(true);
        const confirmed = cleanupStaleExclusions(state, [hk.fingerprint], { confirm: true });
        expect(confirmed.cleaned).toEqual([hk.fingerprint]);
    });
});

describe('统一订阅输出过滤层', () => {
    it('已排除/禁用/隐藏不可用统一过滤，未知状态不隐藏', async () => {
        const [hk, jp, us] = await identities([HK, JP, US]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
        ]);
        const inspection = {
            [jp.fingerprint]: { availability: { status: 'unavailable' } },
            [us.fingerprint]: { availability: { status: 'not-checked' } },
        };
        const keptAll = await applyUnifiedOutputFilter([HK, JP, US], {
            secret: SECRET,
            blacklistState: state,
            inspectionByFingerprint: inspection,
            hideUnavailable: false,
        });
        expect(keptAll.kept).toEqual([JP, US]);
        expect(keptAll.stats.blacklisted).toBe(1);

        const hidden = await applyUnifiedOutputFilter([HK, JP, US], {
            secret: SECRET,
            blacklistState: state,
            inspectionByFingerprint: inspection,
            hideUnavailable: true,
        });
        // JP 不可用被隐藏；US 未检测保留（未知不当不可用）
        expect(hidden.kept).toEqual([US]);
        expect(hidden.stats.unavailableHidden).toBe(1);
    });

    it('各输出格式过滤结果一致且不写入检测数据', async () => {
        const [hk] = await identities([HK]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
        ]);
        const { kept } = await applyUnifiedOutputFilter([HK, JP, US], {
            secret: SECRET,
            blacklistState: state,
            inspectionByFingerprint: {
                [hk.fingerprint]: { availability: { status: 'unavailable' }, risk: { score: 99 } },
            },
            hideUnavailable: true,
        });
        const nodeList = kept.join('\n');
        for (const format of ['clash', 'singbox', 'surge', 'loon', 'quanx', 'egern']) {
            const rendered = transformBuiltinSubscription(nodeList, format, {
                fileName: 'Test',
                ruleLevel: 'std',
            });
            expect(rendered, format).toBeTruthy();
            expect(rendered, format).not.toContain('香港01');
            expect(rendered, format).not.toContain('hk.example.com');
            expect(rendered, format).toContain('日本01');
            expect(rendered, format).not.toContain('risk');
            expect(rendered, format).not.toContain(hk.fingerprint);
        }
        const base64 = Buffer.from(nodeList, 'utf-8').toString('base64');
        const decoded = Buffer.from(base64, 'base64').toString('utf-8');
        expect(decoded).not.toContain('香港01');
        expect(decoded).toContain('日本01');
    });

    it('generateCombinedNodeList 生成阶段过滤黑名单（手动节点改名也不能绕过）', async () => {
        const store = new Map();
        const storage = {
            get: async (key) => store.get(key) ?? null,
            put: async (key, value) => store.set(key, value),
            delete: async (key) => store.delete(key),
            list: async () => [],
        };
        const [hk] = await identities([HK]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'manual', sourceId: 'manual-1' },
        ]);
        store.set('misub_node_blacklist_v1', state);
        const env = { NODE_IDENTITY_SECRET: SECRET };
        const result = await generateCombinedNodeList(
            { env, storage },
            { enableAccessLog: false, nodeInspection: { blacklist: { hideUnavailable: false } } },
            'ClashMeta',
            [
                {
                    id: 'manual-1',
                    name: '改名后的香港',
                    url: HK.replace('#香港01', '#完全不同的名字'),
                    enabled: true,
                },
                { id: 'manual-2', name: '日本01', url: JP, enabled: true },
            ],
            '',
            { enableManualNodes: false, enableSubscriptions: true },
            false
        );
        expect(result).not.toContain('hk.example.com');
        expect(result).toContain('jp.example.com');
    });
});

describe('订阅刷新同步与摘要', () => {
    it('策略A继续排除并生成完整摘要', async () => {
        const [hk, jp, us] = await identities([HK, JP, US]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
        ]);
        const summary = computeRefreshSummary({
            sourceId: 'sub-1',
            policy: 'keep-excluded',
            previous: [
                { fingerprint: hk.fingerprint, name: '香港01' },
                { fingerprint: jp.fingerprint, name: '日本旧名' },
            ],
            current: [
                { fingerprint: hk.fingerprint, name: '香港改名' },
                { fingerprint: jp.fingerprint, name: '日本01' },
                { fingerprint: us.fingerprint, name: '美国01' },
            ],
            blacklistState: state,
            inspectionByFingerprint: {
                [us.fingerprint]: { availability: { status: 'unavailable' } },
            },
            parseFailures: 2,
        });
        expect(summary.added).toBe(1);
        expect(summary.updated).toBe(2);
        expect(summary.removed).toBe(0);
        expect(summary.blacklistFiltered).toBe(1);
        expect(summary.unavailable).toBe(1);
        expect(summary.parseFailed).toBe(2);
        expect(summary.keptFingerprints).not.toContain(hk.fingerprint);
    });

    it('策略B重新获取只作候选仍不输出；策略C只列失效候选', async () => {
        const [hk, jp] = await identities([HK, JP]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
        ]);
        const reacquire = computeRefreshSummary({
            sourceId: 'sub-1',
            policy: 'allow-reacquire',
            previous: [],
            current: [{ fingerprint: hk.fingerprint, name: '香港01' }],
            blacklistState: state,
        });
        expect(reacquire.recoveredCandidates).toBe(1);
        expect(reacquire.keptFingerprints).toHaveLength(0);

        const cleanup = computeRefreshSummary({
            sourceId: 'sub-1',
            policy: 'cleanup-stale',
            previous: [{ fingerprint: hk.fingerprint, name: '香港01' }],
            current: [{ fingerprint: jp.fingerprint, name: '日本01' }],
            blacklistState: state,
        });
        expect(cleanup.staleBlacklistCandidates).toEqual([hk.fingerprint]);
        expect(cleanup.removed).toBe(1);
    });

    it('刷新失败/空内容不误清理、不报移除', async () => {
        const [hk] = await identities([HK]);
        const { state } = applyExclusions(emptyBlacklistState(), [
            { ...hk, origin: 'subscription', sourceId: 'sub-1' },
        ]);
        for (const input of [
            { fetchOk: false, current: [] },
            { fetchOk: true, current: [] },
        ]) {
            const summary = computeRefreshSummary({
                sourceId: 'sub-1',
                policy: 'cleanup-stale',
                previous: [{ fingerprint: hk.fingerprint, name: '香港01' }],
                blacklistState: state,
                ...input,
            });
            expect(summary.fetchOk).toBe(false);
            expect(summary.guard).toBeTruthy();
            expect(summary.removed).toBe(0);
            expect(summary.staleBlacklistCandidates).toEqual([]);
        }
    });

    it('刷新历史去重且不含节点凭据', async () => {
        const [hk] = await identities([HK]);
        const summary = computeRefreshSummary({
            sourceId: 'sub-1',
            previous: [],
            current: [{ fingerprint: hk.fingerprint, name: '香港01' }],
            blacklistState: emptyBlacklistState(),
        });
        const first = appendRefreshHistory(emptyRefreshHistoryState(), summary);
        expect(first.appended).toBe(true);
        const second = appendRefreshHistory(first.state, summary);
        expect(second.appended).toBe(false);
        expect(JSON.stringify(first.state)).not.toContain('pw-hk');
    });
});
