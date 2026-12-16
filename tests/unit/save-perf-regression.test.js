/**
 * 保存接口 503 回归：193 手动节点 + 7 机场 + 自用 58 来源时，
 * 保存不能再逐条写行 / 逐个删缓存（免费版 50 子请求/请求）。
 */
import { describe, it, expect, vi } from 'vitest';
import {
    getCache,
    setCache,
    invalidateNodeCaches,
    NODE_CACHE_GENERATION_KEY,
} from '../../functions/services/node-cache-service.js';
import { StorageFactory } from '../../functions/storage-adapter.js';

function createStorage(initialData = {}) {
    const data = new Map(Object.entries(initialData));
    const puts = [];
    return {
        data,
        puts,
        get: async (key) => (data.has(key) ? data.get(key) : null),
        put: async (key, value) => {
            puts.push(key);
            data.set(key, value);
        },
        delete: async (key) => {
            data.delete(key);
        },
    };
}

describe('node cache generation invalidation', () => {
    it('invalidate writes only the generation key and old aggregate cache misses', async () => {
        const storage = createStorage();
        await setCache(storage, 'node_cache_profile_p1', 'vless://a@1.1.1.1:443#HK\n', ['自用']);
        expect((await getCache(storage, 'node_cache_profile_p1')).status).toBe('fresh');

        const putsBefore = storage.puts.length;
        await invalidateNodeCaches(storage, { preserveKeys: ['node_cache_subscription_s1'] });
        // 只写世代号一个键，不枚举不逐个删除
        expect(storage.puts.slice(putsBefore)).toEqual([NODE_CACHE_GENERATION_KEY]);
        expect((await getCache(storage, 'node_cache_profile_p1')).status).toBe('miss');

        // 新世代写入后重新命中
        await setCache(storage, 'node_cache_profile_p1', 'vless://b@2.2.2.2:443#JP\n', ['自用']);
        const hit = await getCache(storage, 'node_cache_profile_p1');
        expect(hit.status).toBe('fresh');
        expect(hit.data.nodes).toContain('2.2.2.2');
    });

    it('protective subscription cache and template cache survive generation bump', async () => {
        const now = Date.now();
        const storage = createStorage({
            node_cache_subscription_s1: {
                nodes: 'vless://a@1.1.1.1:443#HK\n',
                timestamp: now,
                nodeCount: 1,
                sources: [],
            },
            transform_template_abc: {
                nodes: 'template',
                timestamp: now,
                nodeCount: 0,
                sources: [],
            },
        });
        await invalidateNodeCaches(storage);
        expect((await getCache(storage, 'node_cache_subscription_s1')).status).toBe('fresh');
        expect((await getCache(storage, 'transform_template_abc')).status).toBe('fresh');
    });

    it('old-generation cache does not block a smaller new list via shrink protection', async () => {
        const storage = createStorage();
        const many = Array.from(
            { length: 100 },
            (_, i) => `trojan://p@h${i}.example.com:443#N${i}`
        ).join('\n');
        await setCache(storage, 'node_cache_token_main', many, ['自用']);
        await invalidateNodeCaches(storage);
        // 用户删掉大半节点后保存：新列表只有 2 条，必须能写进去
        const saved = await setCache(
            storage,
            'node_cache_token_main',
            'trojan://p@a.example.com:443#A\ntrojan://p@b.example.com:443#B\n',
            ['自用']
        );
        expect(saved).toBe(true);
        expect((await getCache(storage, 'node_cache_token_main')).data.nodeCount).toBe(2);
    });
});

describe('D1 batch row writes', () => {
    it('putItemsBatch writes 193 rows in ceil(193/50) batch calls, not 193 puts', async () => {
        const batch = vi.fn(async () => []);
        const db = {
            prepare: (sql) => ({
                bind: (...args) => ({ sql, args }),
                run: async () => ({ success: true }),
                all: async () => ({ results: [] }),
                first: async () => null,
            }),
            batch,
        };
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, 'd1');
        const items = Array.from({ length: 193 }, (_, i) => ({
            id: `node-${i}`,
            name: `Node ${i}`,
            url: `vless://u@h${i}.example.com:443#N${i}`,
        }));
        await adapter.putItemsBatch('subscriptions', items);
        expect(batch).toHaveBeenCalledTimes(4);
        expect(batch.mock.calls.map(([stmts]) => stmts.length)).toEqual([50, 50, 50, 43]);

        await adapter.deleteItemsBatch(
            'subscriptions',
            items.map((item) => item.id)
        );
        expect(batch).toHaveBeenCalledTimes(8);
    });
});
