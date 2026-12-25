import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 回归：保存时 sortIndex 按位置全量重编，新节点插队头/删靠前条目
// 会让后面上千条全被判为已修改整表重写，烧穿 D1 每日行写额度。
// 稀疏序号后：插入只写新条目，删除只删一条，未动条目零写入。

const getAllSubscriptions = vi.fn();
const getAllProfiles = vi.fn();
const get = vi.fn();
const put = vi.fn();
const putSubscription = vi.fn();
const putProfile = vi.fn();
const deleteSubscriptionById = vi.fn();
const deleteProfileById = vi.fn();
const createAdapter = vi.fn();
const getStorageType = vi.fn();
const settingsCacheGet = vi.fn();
const invalidateNodeCaches = vi.fn();
const createNodeStore = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
    StorageFactory: {
        createAdapter: (...args) => createAdapter(...args),
        getStorageType: (...args) => getStorageType(...args),
        createNodeStore: (...args) => createNodeStore(...args),
        resolveKV: () => ({}),
    },
    SettingsCache: {
        get: (...args) => settingsCacheGet(...args),
        clear: vi.fn(),
    },
    STORAGE_TYPES: { KV: 'kv', D1: 'd1' },
}));

vi.mock('../../functions/modules/utils.js', () => ({
    getCookieSecret: vi.fn(),
    getAdminPassword: vi.fn(),
    setAdminPassword: vi.fn(),
    isUsingDefaultPassword: vi.fn().mockResolvedValue(false),
    createJsonResponse: (data, status = 200) =>
        new Response(JSON.stringify(data), { status }),
    createErrorResponse: (data, status = 500) =>
        new Response(JSON.stringify({ error: String(data) }), { status }),
    migrateProfileIds: vi.fn().mockReturnValue(false),
    migrateProfileLinkIds: vi.fn().mockReturnValue(false),
    JSON_BODY_LIMITS: {
        auth: 16 * 1024,
        small: 128 * 1024,
        normal: 1024 * 1024,
        large: 5 * 1024 * 1024,
    },
    readJsonWithLimit: async (request) => request.json(),
}));

vi.mock('../../functions/modules/auth-middleware.js', () => ({
    authMiddleware: vi.fn(),
    handleLogin: vi.fn(),
    handleLogout: vi.fn(),
    createUnauthorizedResponse: vi.fn(),
}));

vi.mock('../../functions/modules/notifications.js', () => ({
    sendTgNotification: vi.fn(),
    checkAndNotify: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../functions/services/node-cache-service.js', () => ({
    invalidateNodeCaches: (...args) => invalidateNodeCaches(...args),
}));

function makeSubs(count) {
    return Array.from({ length: count }, (_, i) => ({
        id: `sub-${i}`,
        name: `节点 ${i}`,
        url: `vless://uuid-${i}@example.com:443#n${i}`,
        sortIndex: i,
    }));
}

function saveRequest(misubs) {
    return {
        async json() {
            return { misubs, profiles: [] };
        },
    };
}

describe('sparse sortIndex save', () => {
    let infoSpy;

    beforeEach(() => {
        infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        for (const fn of [
            getAllSubscriptions,
            getAllProfiles,
            get,
            put,
            putSubscription,
            putProfile,
            deleteSubscriptionById,
            deleteProfileById,
            createAdapter,
            getStorageType,
            settingsCacheGet,
            invalidateNodeCaches,
            createNodeStore,
        ]) {
            fn.mockReset();
        }
        getStorageType.mockResolvedValue('d1');
        settingsCacheGet.mockResolvedValue({});
        invalidateNodeCaches.mockResolvedValue({ generation: 'g1', preserved: 0 });
        createNodeStore.mockReturnValue(null);
        createAdapter.mockReturnValue({
            getAllSubscriptions,
            getAllProfiles,
            get,
            put,
            putSubscription,
            putProfile,
            deleteSubscriptionById,
            deleteProfileById,
        });
        get.mockResolvedValue(null);
        getAllProfiles.mockResolvedValue([]);
        putSubscription.mockResolvedValue(true);
        putProfile.mockResolvedValue(true);
        deleteSubscriptionById.mockResolvedValue(true);
        deleteProfileById.mockResolvedValue(true);
    });

    afterEach(() => {
        infoSpy.mockRestore();
    });

    it('assignSparseSortIndexes keeps existing values and fills gaps', async () => {
        const { assignSparseSortIndexes } = await import(
            '../../functions/modules/api-handler.js'
        );
        // 队头插入 2 条、中间插入 1 条、队尾插入 1 条
        const items = [
            { id: 'new-a' },
            { id: 'new-b' },
            { id: 'a', sortIndex: 0 },
            { id: 'new-c' },
            { id: 'b', sortIndex: 1 },
            { id: 'c', sortIndex: 2 },
            { id: 'new-d' },
        ];
        const result = assignSparseSortIndexes(items);
        expect(result[2]).toBe(0);
        expect(result[4]).toBe(1);
        expect(result[5]).toBe(2);
        for (let i = 1; i < result.length; i += 1) {
            expect(result[i]).toBeGreaterThan(result[i - 1]);
        }
        // 无存量序号时从 0 起大步长
        expect(assignSparseSortIndexes([{ id: 'x' }, { id: 'y' }])).toEqual([0, 1024]);
    });

    it('inserting one node at the front of 1700 writes only the new row', async () => {
        const { handleMisubsSave } = await import(
            '../../functions/modules/api-handler.js'
        );
        const existing = makeSubs(1700);
        getAllSubscriptions.mockResolvedValue(existing);
        const final = [
            { id: 'sub-new', name: '新节点', url: 'vless://uuid-new@example.com:443#new' },
            ...existing.map((sub) => ({ ...sub })),
        ];

        const response = await handleMisubsSave(saveRequest(final), { MISUB_DB: {} });

        expect(response.status).toBe(200);
        expect(putSubscription).toHaveBeenCalledTimes(1);
        expect(putSubscription.mock.calls[0][0].id).toBe('sub-new');
        expect(putSubscription.mock.calls[0][0].sortIndex).toBeLessThan(0);
        expect(deleteSubscriptionById).not.toHaveBeenCalled();
    });

    it('deleting a front node writes no other rows', async () => {
        const { handleMisubsSave } = await import(
            '../../functions/modules/api-handler.js'
        );
        const existing = makeSubs(1700);
        getAllSubscriptions.mockResolvedValue(existing);
        const final = existing.slice(1).map((sub) => ({ ...sub }));

        const response = await handleMisubsSave(saveRequest(final), { MISUB_DB: {} });

        expect(response.status).toBe(200);
        expect(putSubscription).not.toHaveBeenCalled();
        expect(deleteSubscriptionById).toHaveBeenCalledTimes(1);
        expect(deleteSubscriptionById).toHaveBeenCalledWith('sub-0');
    });

    it('reordering two nodes writes only the moved rows and keeps order', async () => {
        const { handleMisubsSave } = await import(
            '../../functions/modules/api-handler.js'
        );
        const existing = makeSubs(10);
        getAllSubscriptions.mockResolvedValue(existing);
        const final = existing.map((sub) => ({ ...sub }));
        [final[0], final[1]] = [final[1], final[0]];

        const response = await handleMisubsSave(saveRequest(final), { MISUB_DB: {} });
        const payload = await response.json();

        expect(response.status).toBe(200);
        expect(putSubscription.mock.calls.length).toBeLessThanOrEqual(2);
        const saved = payload.data.misubs;
        expect(saved[0].id).toBe('sub-1');
        expect(saved[1].id).toBe('sub-0');
        for (let i = 1; i < saved.length; i += 1) {
            expect(saved[i].sortIndex).toBeGreaterThan(saved[i - 1].sortIndex);
        }
    });
});
