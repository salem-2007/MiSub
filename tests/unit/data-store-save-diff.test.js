/**
 * 前端增量保存（diff）测试。
 *
 * 背景：saveData 旧实现每次全量 POST { misubs, profiles }，条目多时
 * 服务端 503。改为与快照对比后只发
 * { diff: { subscriptions, profiles, order } }，异常/接近全量时回退全量，
 * 无变化时不发请求。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { buildSavePayload, mergeSavedSubscriptions } from '../../src/lib/data-save-diff.js';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
const { apiGet, apiPost } = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

vi.mock('../../src/stores/toast.js', () => ({
    useToastStore: () => ({ showToast }),
}));

vi.mock('../../src/lib/http.js', () => ({
    api: { get: apiGet, post: apiPost, put: vi.fn(), del: vi.fn(), patch: vi.fn() },
    APIError: class APIError extends Error {},
}));

function makeSubs(count, prefix = 'sub') {
    return Array.from({ length: count }, (_, i) => ({
        id: `${prefix}_${i + 1}`,
        name: `订阅${i + 1}`,
        url: `https://example.com/${prefix}_${i + 1}`,
        enabled: true,
    }));
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

describe('buildSavePayload 增量 diff 计算', () => {
    it('只发送 added/updated/removed 与当前顺序，条目已 sanitized', () => {
        const snapshotSubs = makeSubs(10);
        snapshotSubs[0] = {
            ...snapshotSubs[0],
            nodeCacheUpdatedAt: '2026-12-01T00:00:00.000Z',
            nodeCacheCount: 12,
        };
        const snapshotProfiles = [
            { id: 'p_1', name: '组1', clashRuleLevel: 'standard', downloadCount: 3 },
            { id: 'p_2', name: '组2', ruleLevel: '', downloadCount: 0 },
        ];

        const currentSubs = clone(snapshotSubs)
            .filter((sub) => sub.id !== 'sub_10') // removed
            .map((sub) =>
                sub.id === 'sub_1' ? { ...sub, name: '改名了', isUpdating: true } : sub
            );
        currentSubs.push({
            id: 'sub_new',
            name: '新订阅',
            url: 'https://example.com/new',
            enabled: true,
        });
        const currentProfiles = clone(snapshotProfiles).map((profile) =>
            profile.id === 'p_2' ? { ...profile, name: '组2改名' } : profile
        );

        const { type, payload } = buildSavePayload(
            { subscriptions: currentSubs, profiles: currentProfiles },
            { subscriptions: snapshotSubs, profiles: snapshotProfiles }
        );

        expect(type).toBe('diff');
        expect(payload).toEqual({
            diff: {
                subscriptions: {
                    added: [
                        {
                            id: 'sub_new',
                            name: '新订阅',
                            url: 'https://example.com/new',
                            enabled: true,
                        },
                    ],
                    // isUpdating / nodeCacheUpdatedAt / nodeCacheCount 已剔除
                    updated: [
                        {
                            id: 'sub_1',
                            name: '改名了',
                            url: 'https://example.com/sub_1',
                            enabled: true,
                        },
                    ],
                    removed: ['sub_10'],
                },
                profiles: {
                    added: [],
                    // ruleLevel 归一化、clashRuleLevel 不出现；p_1 的
                    // clashRuleLevel 与归一化后的 ruleLevel 等价，不算变更
                    updated: [{ id: 'p_2', name: '组2改名', ruleLevel: '', downloadCount: 0 }],
                    removed: [],
                },
                order: {
                    subscriptions: currentSubs.map((sub) => sub.id),
                    profiles: ['p_1', 'p_2'],
                },
            },
        });
    });

    it('downloadCount / nodeCache* / isUpdating 单独变化不触发保存（noop）', () => {
        const snapshotSubs = makeSubs(3).map((sub) => ({
            ...sub,
            nodeCacheUpdatedAt: '2026-12-01T00:00:00.000Z',
            nodeCacheCount: 5,
        }));
        const snapshotProfiles = [{ id: 'p_1', name: '组1', ruleLevel: '', downloadCount: 1 }];

        const currentSubs = clone(snapshotSubs).map((sub, i) =>
            i === 0
                ? {
                      ...sub,
                      isUpdating: true,
                      nodeCacheUpdatedAt: '2026-12-16T00:00:00.000Z',
                      nodeCacheCount: 99,
                      nodeCacheSomethingElse: 'x',
                  }
                : sub
        );
        const currentProfiles = [{ ...snapshotProfiles[0], downloadCount: 42 }];

        expect(
            buildSavePayload(
                { subscriptions: currentSubs, profiles: currentProfiles },
                { subscriptions: snapshotSubs, profiles: snapshotProfiles }
            )
        ).toEqual({ type: 'noop', payload: null });
    });

    it('纯重排发送 diff（条目为空、order 为新顺序），不回退全量', () => {
        const snapshotSubs = makeSubs(3);
        const currentSubs = [snapshotSubs[2], snapshotSubs[0], snapshotSubs[1]].map(clone);

        const { type, payload } = buildSavePayload(
            { subscriptions: currentSubs, profiles: [] },
            { subscriptions: snapshotSubs, profiles: [] }
        );

        expect(type).toBe('diff');
        expect(payload.diff.subscriptions).toEqual({ added: [], updated: [], removed: [] });
        expect(payload.diff.order.subscriptions).toEqual(['sub_3', 'sub_1', 'sub_2']);
    });

    it('完全无变化与空对空均为 noop', () => {
        const subs = makeSubs(2);
        expect(
            buildSavePayload(
                { subscriptions: clone(subs), profiles: [] },
                { subscriptions: subs, profiles: [] }
            ).type
        ).toBe('noop');
        expect(
            buildSavePayload(
                { subscriptions: [], profiles: [] },
                { subscriptions: [], profiles: [] }
            ).type
        ).toBe('noop');
    });
});

describe('buildSavePayload 安全回退全量', () => {
    it('快照为空但当前非空时回退全量 { misubs, profiles }', () => {
        const { type, payload } = buildSavePayload(
            {
                subscriptions: [{ id: 'sub_1', name: 'A', isUpdating: true, nodeCacheCount: 1 }],
                profiles: [{ id: 'p_1', name: '组', clashRuleLevel: 'lite' }],
            },
            { subscriptions: [], profiles: [] }
        );

        expect(type).toBe('full');
        expect(payload).toEqual({
            misubs: [{ id: 'sub_1', name: 'A' }],
            profiles: [{ id: 'p_1', name: '组', ruleLevel: 'lite' }],
        });
    });

    it('任一条目缺 id 或 id 重复时回退全量', () => {
        const snapshotSubs = makeSubs(10);

        const missingId = clone(snapshotSubs);
        delete missingId[0].id;
        expect(
            buildSavePayload(
                { subscriptions: missingId, profiles: [] },
                { subscriptions: snapshotSubs, profiles: [] }
            ).type
        ).toBe('full');

        const duplicatedSnapshot = [...clone(snapshotSubs), clone(snapshotSubs[0])];
        expect(
            buildSavePayload(
                { subscriptions: clone(snapshotSubs), profiles: [] },
                { subscriptions: duplicatedSnapshot, profiles: [] }
            ).type
        ).toBe('full');

        const duplicatedCurrent = [
            ...clone(snapshotSubs),
            { ...clone(snapshotSubs[1]), name: 'dup' },
        ];
        expect(
            buildSavePayload(
                { subscriptions: duplicatedCurrent, profiles: [] },
                { subscriptions: snapshotSubs, profiles: [] }
            ).type
        ).toBe('full');
    });

    it('变化占比 >80% 回退全量，恰好 80% 仍走 diff', () => {
        const snapshotSubs = makeSubs(10);
        const rename = (subs, count) =>
            subs.map((sub, i) => (i < count ? { ...sub, name: `${sub.name}改` } : sub));

        expect(
            buildSavePayload(
                { subscriptions: rename(clone(snapshotSubs), 9), profiles: [] },
                { subscriptions: snapshotSubs, profiles: [] }
            ).type
        ).toBe('full');

        const atBoundary = buildSavePayload(
            { subscriptions: rename(clone(snapshotSubs), 8), profiles: [] },
            { subscriptions: snapshotSubs, profiles: [] }
        );
        expect(atBoundary.type).toBe('diff');
        expect(atBoundary.payload.diff.subscriptions.updated).toHaveLength(8);
    });

    it('删除大半条目同样回退全量（分母取快照/当前较大者）', () => {
        const snapshotSubs = makeSubs(10);
        expect(
            buildSavePayload(
                { subscriptions: clone(snapshotSubs).slice(0, 1), profiles: [] },
                { subscriptions: snapshotSubs, profiles: [] }
            ).type
        ).toBe('full');
    });
});

describe('mergeSavedSubscriptions 响应合并', () => {
    it('响应不带 nodeCache 字段时按 id 保留本地值，isUpdating 置 false', () => {
        const local = [
            {
                id: 'sub_1',
                name: 'A',
                nodeCacheUpdatedAt: 't1',
                nodeCacheCount: 7,
                isUpdating: true,
            },
            { id: 'sub_2', name: 'B', isUpdating: true },
        ];
        const response = [
            { id: 'sub_1', name: 'A改' },
            { id: 'sub_2', name: 'B' },
            { id: 'sub_3', name: '服务端新增' },
        ];

        expect(mergeSavedSubscriptions(local, response)).toEqual([
            {
                id: 'sub_1',
                name: 'A改',
                isUpdating: false,
                nodeCacheUpdatedAt: 't1',
                nodeCacheCount: 7,
            },
            { id: 'sub_2', name: 'B', isUpdating: false },
            { id: 'sub_3', name: '服务端新增', isUpdating: false },
        ]);
    });

    it('响应带 nodeCache 字段时以服务端为准', () => {
        const merged = mergeSavedSubscriptions(
            [{ id: 'sub_1', nodeCacheUpdatedAt: 'old', nodeCacheCount: 1 }],
            [{ id: 'sub_1', nodeCacheUpdatedAt: 'new', nodeCacheCount: 2 }]
        );
        expect(merged[0].nodeCacheUpdatedAt).toBe('new');
        expect(merged[0].nodeCacheCount).toBe(2);
    });
});

describe('useDataStore.saveData 增量保存', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        localStorage.clear();
        showToast.mockReset();
        apiGet.mockReset();
        apiPost.mockReset();
    });

    async function hydratedStore() {
        const { useDataStore } = await import('../../src/stores/useDataStore.js');
        const store = useDataStore();
        const subs = makeSubs(10);
        subs[0] = {
            ...subs[0],
            nodeCacheUpdatedAt: '2026-12-01T00:00:00.000Z',
            nodeCacheCount: 18,
        };
        store.hydrateFromData({
            misubs: subs,
            profiles: [
                {
                    id: 'p_1',
                    name: '组1',
                    ruleLevel: '',
                    downloadCount: 1,
                    subscriptions: ['sub_1'],
                },
            ],
            ruleTemplates: [],
            config: {},
        });
        return store;
    }

    it('改一条只发 diff；响应不带 nodeCache 时本地保留；再次保存无变化不发请求', async () => {
        const store = await hydratedStore();
        store.subscriptions[0] = { ...store.subscriptions[0], name: '改名了', isUpdating: true };

        // 服务端响应全量但不带 nodeCacheUpdatedAt/nodeCacheCount
        apiPost.mockImplementation(async () => ({
            success: true,
            data: {
                misubs: store.subscriptions.map((sub) => {
                    const { isUpdating, nodeCacheUpdatedAt, nodeCacheCount, ...rest } = sub;
                    return rest;
                }),
                profiles: clone(store.profiles),
            },
        }));

        await expect(store.saveData()).resolves.toBe(true);
        expect(apiPost).toHaveBeenCalledTimes(1);
        const [url, payload] = apiPost.mock.calls[0];
        expect(url).toBe('/api/misubs');
        expect(payload.misubs).toBeUndefined();
        expect(payload.diff.subscriptions.added).toEqual([]);
        expect(payload.diff.subscriptions.removed).toEqual([]);
        expect(payload.diff.subscriptions.updated).toEqual([
            { id: 'sub_1', name: '改名了', url: 'https://example.com/sub_1', enabled: true },
        ]);
        expect(payload.diff.order.subscriptions).toHaveLength(10);
        expect(payload.diff.order.profiles).toEqual(['p_1']);

        const savedSub = store.subscriptions.find((sub) => sub.id === 'sub_1');
        expect(savedSub.nodeCacheUpdatedAt).toBe('2026-12-01T00:00:00.000Z');
        expect(savedSub.nodeCacheCount).toBe(18);
        expect(savedSub.isUpdating).toBe(false);

        // 快照已更新：紧接着再保存无任何变化，不发请求仍视为成功
        await expect(store.saveData()).resolves.toBe(true);
        expect(apiPost).toHaveBeenCalledTimes(1);
        expect(showToast).toHaveBeenLastCalledWith(expect.any(String), 'success');
    });

    it('无变化保存不发请求，直接成功状态 + toast', async () => {
        const store = await hydratedStore();

        await expect(store.saveData()).resolves.toBe(true);
        expect(apiPost).not.toHaveBeenCalled();
        expect(store.saveState).toBe('success');
        expect(showToast).toHaveBeenCalledWith(expect.any(String), 'success');
    });

    it('仅 downloadCount 变化不发请求', async () => {
        const store = await hydratedStore();
        store.profiles[0] = { ...store.profiles[0], downloadCount: 99 };

        await expect(store.saveData()).resolves.toBe(true);
        expect(apiPost).not.toHaveBeenCalled();
    });

    it('未拉取过（快照为空）直接保存时回退全量', async () => {
        const { useDataStore } = await import('../../src/stores/useDataStore.js');
        const store = useDataStore();
        store.subscriptions = [
            { id: 'sub_1', name: 'A', url: 'https://example.com/a', enabled: true },
        ];
        apiPost.mockResolvedValue({
            success: true,
            data: { misubs: clone(store.subscriptions), profiles: [] },
        });

        await expect(store.saveData()).resolves.toBe(true);
        expect(apiPost).toHaveBeenCalledWith('/api/misubs', {
            misubs: [{ id: 'sub_1', name: 'A', url: 'https://example.com/a', enabled: true }],
            profiles: [],
        });
    });
});
