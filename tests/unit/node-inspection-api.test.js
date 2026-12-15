import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleNodeInspectionRequest } from '../../functions/modules/inspection/inspection-handler.js';

function fakeKvEnv() {
    const store = new Map();
    const kv = {
        get: async (key) => store.get(key) ?? null,
        put: async (key, value) => store.set(key, value),
        delete: async (key) => store.delete(key),
        list: async ({ prefix = '' } = {}) => ({
            keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        }),
    };
    const subscriptions = [
        {
            id: 'manual-1',
            name: '香港01',
            url: 'trojan://pw-hk@hk.example.com:443?sni=hk.example.com#香港01',
            enabled: true,
        },
        {
            id: 'manual-2',
            name: '日本01',
            url: 'trojan://pw-jp@jp.example.com:443?sni=jp.example.com#日本01',
            enabled: true,
        },
    ];
    store.set('misub_subscriptions_v1', JSON.stringify(subscriptions));
    store.set('worker_settings_v1', JSON.stringify({ storageType: 'kv' }));
    return { env: { MISUB_KV: kv, NODE_IDENTITY_SECRET: 'api-test-secret' }, store };
}

function request(path, { method = 'GET', body } = {}) {
    return new Request(`https://misub.example.com/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
}

describe('节点检测/黑名单 API', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('节点清单不含凭据，排除/恢复闭环', async () => {
        const { env } = fakeKvEnv();
        const nodesRes = await handleNodeInspectionRequest(
            request('/node-inspection/nodes'),
            env,
            null,
            '/node-inspection/nodes'
        );
        const nodesJson = await nodesRes.json();
        expect(nodesJson.success).toBe(true);
        expect(nodesJson.data).toHaveLength(2);
        expect(JSON.stringify(nodesJson)).not.toContain('pw-hk');
        const hk = nodesJson.data.find((node) => node.name === '香港01');
        expect(hk.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(hk.excluded).toBe(false);

        const previewRes = await handleNodeInspectionRequest(
            request('/node-inspection/blacklist/preview', {
                method: 'POST',
                body: { fingerprints: [hk.fingerprint] },
            }),
            env,
            null,
            '/node-inspection/blacklist/preview'
        );
        const previewJson = await previewRes.json();
        expect(previewJson.data.toExclude).toHaveLength(1);

        const excludeRes = await handleNodeInspectionRequest(
            request('/node-inspection/blacklist/exclude', {
                method: 'POST',
                body: { fingerprints: [hk.fingerprint], reason: '测试排除' },
            }),
            env,
            null,
            '/node-inspection/blacklist/exclude'
        );
        expect((await excludeRes.json()).data.excluded).toEqual([hk.fingerprint]);

        const blacklistRes = await handleNodeInspectionRequest(
            request('/node-inspection/blacklist'),
            env,
            null,
            '/node-inspection/blacklist'
        );
        const blacklistJson = await blacklistRes.json();
        expect(blacklistJson.data).toHaveLength(1);
        expect(blacklistJson.data[0].reason).toBe('测试排除');
        expect(JSON.stringify(blacklistJson)).not.toContain('pw-hk');

        const restoreRes = await handleNodeInspectionRequest(
            request('/node-inspection/blacklist/restore', {
                method: 'POST',
                body: { fingerprints: [hk.fingerprint] },
            }),
            env,
            null,
            '/node-inspection/blacklist/restore'
        );
        expect((await restoreRes.json()).data.restored).toEqual([hk.fingerprint]);
    });

    it('设置保存后密钥不回显，空值不覆盖已存密钥', async () => {
        const { env, store } = fakeKvEnv();
        const saveRes = await handleNodeInspectionRequest(
            request('/node-inspection/settings', {
                method: 'POST',
                body: {
                    nodeInspection: {
                        ipIntel: { ipapiIsApiKey: 'top-secret-key' },
                        blacklist: { hideUnavailable: true },
                    },
                },
            }),
            env,
            null,
            '/node-inspection/settings'
        );
        const saveJson = await saveRes.json();
        expect(saveJson.data.ipIntel.ipapiIsApiKey).toBe('');
        expect(saveJson.data.ipIntel.hasIpapiIsApiKey).toBe(true);
        expect(saveJson.data.blacklist.hideUnavailable).toBe(true);
        expect(JSON.stringify(saveJson)).not.toContain('top-secret-key');

        await handleNodeInspectionRequest(
            request('/node-inspection/settings', {
                method: 'POST',
                body: { nodeInspection: { ipIntel: { ipapiIsApiKey: '' } } },
            }),
            env,
            null,
            '/node-inspection/settings'
        );
        const stored = JSON.parse(store.get('worker_settings_v1'));
        expect(stored.nodeInspection.ipIntel.ipapiIsApiKey).toBe('top-secret-key');
    });

    it('入口 IP 检测（DoH stub + 未配 key 降级未知）并写历史无凭据', async () => {
        const { env, store } = fakeKvEnv();
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({
                ok: true,
                json: async () => ({ Answer: [{ type: 1, data: '93.184.216.34' }] }),
            }))
        );
        const nodesRes = await handleNodeInspectionRequest(
            request('/node-inspection/nodes'),
            env,
            null,
            '/node-inspection/nodes'
        );
        const hk = (await nodesRes.json()).data.find((node) => node.name === '香港01');
        const checkRes = await handleNodeInspectionRequest(
            request('/node-inspection/check', {
                method: 'POST',
                body: { type: 'entry-ip', fingerprints: [hk.fingerprint] },
            }),
            env,
            null,
            '/node-inspection/check'
        );
        const checkJson = await checkRes.json();
        expect(checkJson.success).toBe(true);
        expect(checkJson.data.results[0].publicIps).toEqual(['93.184.216.34']);
        expect(checkJson.data.results[0].status).toBe('not-configured');
        expect(checkJson.data.results[0].risk.level).toBe('unknown');
        const historyRaw = store.get('misub_node_inspection_v1') || '';
        expect(historyRaw).not.toContain('pw-hk');
    });
});
