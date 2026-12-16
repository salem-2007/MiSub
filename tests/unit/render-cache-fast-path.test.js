import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createAdapter = vi.fn();
const getStorageType = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
    StorageFactory: {
        createAdapter: (...args) => createAdapter(...args),
        getStorageType: (...args) => getStorageType(...args),
        resolveKV: (env) => env?.MISUB_KV || null,
    },
    STORAGE_TYPES: { KV: 'kv', D1: 'd1' },
}));

describe('persistent render cache fast path', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        getStorageType.mockResolvedValue('kv');
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it('second pull serves RENDER-HIT without loading subscriptions or aggregate cache', async () => {
        const subscriptions = Array.from({ length: 30 }, (_, i) => ({
            id: `node-${i}`,
            name: `HK-${i}`,
            url: `trojan://pass@hk${i}.example.com:443#HK-${i}`,
            enabled: true,
        }));
        const store = new Map([
            [
                'worker_settings_v1',
                { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            ],
            ['misub_subscriptions_v1', subscriptions],
            ['misub_profiles_v1', []],
        ]);
        const adapter = {
            store,
            get: vi.fn(async (key) => (store.has(key) ? store.get(key) : null)),
            put: vi.fn(async (key, value) => {
                store.set(key, value);
                return true;
            }),
            delete: vi.fn(async (key) => store.delete(key)),
            getAllSubscriptions: vi.fn(async () => subscriptions),
            getAllProfiles: vi.fn(async () => []),
            getSubscriptionsByIds: vi.fn(async () => subscriptions),
        };
        createAdapter.mockReturnValue(adapter);

        const { handleMisubRequest } =
            await import('../../functions/modules/subscription/main-handler.js');
        const makeContext = () => {
            const pending = [];
            return {
                pending,
                context: {
                    request: new Request('https://misub.example/stable-token?target=loon', {
                        headers: { 'User-Agent': 'Loon/3.0' },
                    }),
                    env: {},
                    waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
                },
            };
        };

        const first = makeContext();
        const firstResponse = await handleMisubRequest(first.context);
        const firstText = await firstResponse.text();
        await Promise.all(first.pending);
        expect(firstResponse.status).toBe(200);
        expect(firstText).toContain('HK-0');
        expect(adapter.getAllSubscriptions).toHaveBeenCalledTimes(1);
        // 渲染结果已落持久缓存
        expect([...store.keys()].some((k) => k.startsWith('misub_render_cache_v1_'))).toBe(true);

        adapter.getAllSubscriptions.mockClear();
        adapter.get.mockClear();
        const second = makeContext();
        const secondResponse = await handleMisubRequest(second.context);
        const secondText = await secondResponse.text();
        await Promise.all(second.pending);
        expect(secondResponse.status).toBe(200);
        expect(secondResponse.headers.get('X-Cache-Status')).toBe('RENDER-HIT');
        expect(secondText).toBe(firstText);
        // 快路径不读订阅列表、不读聚合节点缓存
        expect(adapter.getAllSubscriptions).not.toHaveBeenCalled();
        const readKeys = adapter.get.mock.calls.map(([key]) => key);
        expect(readKeys.some((key) => String(key).startsWith('node_cache_'))).toBe(false);
    });
});
