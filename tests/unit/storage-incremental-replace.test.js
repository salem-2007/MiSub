import { describe, it, expect } from 'vitest';
import { StorageFactory, STORAGE_TYPES } from '../../functions/storage-adapter.js';
import { writeRenderStore } from '../../functions/modules/subscription/render-cache-store.js';

/**
 * D1 免费版每日行写入额度 10 万：putAll* 旧实现每次整表 upsert，
 * 700+ 条订阅时 TG 机器人几十次操作就能吃掉大半额度。
 * 这里校验全量替换已改成行级 diff：改一条只写一条、删一条只删一条、
 * 无变化零写入；渲染缓存内容未变时只刷新 meta、不重写分块。
 */

function createFakeD1(seed = {}) {
    const tables = {
        subscriptions: new Map(Object.entries(seed.subscriptions || {})),
        profiles: new Map(Object.entries(seed.profiles || {})),
        settings: new Map(Object.entries(seed.settings || {})),
    };
    const writes = []; // { sql, bindings }
    const db = {
        prepare(sql) {
            const stmt = {
                sql,
                bindings: [],
                bind(...args) {
                    stmt.bindings = args;
                    return stmt;
                },
                async all() {
                    const table = sql.match(/FROM (\w+)/)[1];
                    return {
                        results: [...tables[table].entries()].map(([id, data]) => ({ id, data })),
                    };
                },
                async first() {
                    const table = sql.match(/FROM (\w+)/)[1];
                    const data = tables[table].get(stmt.bindings[0]);
                    return data === undefined ? null : { data };
                },
                async run() {
                    writes.push({ sql, bindings: stmt.bindings });
                    applyWrite(sql, stmt.bindings);
                    return { success: true };
                },
            };
            return stmt;
        },
        async batch(statements) {
            for (const stmt of statements) {
                writes.push({ sql: stmt.sql, bindings: stmt.bindings });
                applyWrite(stmt.sql, stmt.bindings);
            }
            return statements.map(() => ({ success: true }));
        },
    };
    function applyWrite(sql, bindings) {
        const insert = sql.match(/INSERT OR REPLACE INTO (\w+)/);
        if (insert) {
            tables[insert[1]].set(String(bindings[0]), bindings[1]);
            return;
        }
        const del = sql.match(/DELETE FROM (\w+)/);
        if (del) tables[del[1]].delete(String(bindings[0]));
    }
    return { db, tables, writes };
}

function seedSubs(count) {
    const subs = {};
    for (let i = 0; i < count; i += 1) {
        subs[`sub_${i}`] = JSON.stringify({ id: `sub_${i}`, name: `节点 ${i}`, sortIndex: i });
    }
    return subs;
}

function items(count, mutate) {
    return Array.from({ length: count }, (_, i) => {
        const item = { id: `sub_${i}`, name: `节点 ${i}`, sortIndex: i };
        if (mutate) mutate(item, i);
        return item;
    });
}

describe('D1 putAllSubscriptions incremental diff', () => {
    it('writes zero rows when nothing changed', async () => {
        const { db, writes } = createFakeD1({ subscriptions: seedSubs(700) });
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, STORAGE_TYPES.D1);
        await adapter.putAllSubscriptions(items(700));
        expect(writes).toHaveLength(0);
    });

    it('writes only the changed row out of 700', async () => {
        const { db, writes, tables } = createFakeD1({ subscriptions: seedSubs(700) });
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, STORAGE_TYPES.D1);
        await adapter.putAllSubscriptions(
            items(700, (item, i) => {
                if (i === 42) item.name = '改名了';
            })
        );
        expect(writes).toHaveLength(1);
        expect(writes[0].bindings[0]).toBe('sub_42');
        expect(JSON.parse(tables.subscriptions.get('sub_42')).name).toBe('改名了');
    });

    it('key order differences do not count as changes', async () => {
        const { db, writes } = createFakeD1({ subscriptions: seedSubs(10) });
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, STORAGE_TYPES.D1);
        const reordered = items(10).map((item) => ({
            sortIndex: item.sortIndex,
            name: item.name,
            id: item.id,
        }));
        await adapter.putAllSubscriptions(reordered);
        expect(writes).toHaveLength(0);
    });

    it('deletes only removed rows and inserts only new rows', async () => {
        const { db, writes, tables } = createFakeD1({ subscriptions: seedSubs(700) });
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, STORAGE_TYPES.D1);
        const next = items(699); // 删掉 sub_699
        next.push({ id: 'sub_new', name: '新节点', sortIndex: 699 });
        await adapter.putAllSubscriptions(next);
        expect(writes).toHaveLength(2);
        const deletes = writes.filter((w) => w.sql.startsWith('DELETE'));
        const inserts = writes.filter((w) => w.sql.startsWith('INSERT'));
        expect(deletes.map((w) => w.bindings[0])).toEqual(['sub_699']);
        expect(inserts.map((w) => w.bindings[0])).toEqual(['sub_new']);
        expect(tables.subscriptions.has('sub_699')).toBe(false);
        expect(tables.subscriptions.size).toBe(700);
    });

    it('materializes legacy main array entries into rows, then deletes main', async () => {
        const legacy = JSON.stringify(items(5));
        const { db, writes, tables } = createFakeD1({ subscriptions: { main: legacy } });
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, STORAGE_TYPES.D1);
        await adapter.putAllSubscriptions(items(5));
        expect(tables.subscriptions.has('main')).toBe(false);
        expect(tables.subscriptions.size).toBe(5);
        expect(writes.filter((w) => w.sql.startsWith('INSERT'))).toHaveLength(5);
        expect(writes.filter((w) => w.sql.startsWith('DELETE'))).toHaveLength(1);
        // 第二次原样回写应零写入
        writes.length = 0;
        await adapter.putAllSubscriptions(items(5));
        expect(writes).toHaveLength(0);
    });

    it('putAllProfiles also diffs', async () => {
        const profiles = {
            p1: JSON.stringify({ id: 'p1', name: '自用' }),
            p2: JSON.stringify({ id: 'p2', name: '橘子' }),
        };
        const { db, writes } = createFakeD1({ profiles });
        const adapter = StorageFactory.createAdapter({ MISUB_DB: db }, STORAGE_TYPES.D1);
        await adapter.putAllProfiles([
            { id: 'p1', name: '自用' },
            { id: 'p2', name: '橘子', enabled: false },
        ]);
        expect(writes).toHaveLength(1);
        expect(writes[0].bindings[0]).toBe('p2');
    });
});

describe('KV putAll skip when unchanged', () => {
    it('does not put when collection is identical', async () => {
        const store = new Map([['misub_subscriptions_v1', JSON.stringify(items(3))]]);
        let puts = 0;
        const kv = {
            async get(key) {
                return store.get(key) ?? null;
            },
            async put(key, value) {
                puts += 1;
                store.set(key, value);
            },
            async delete(key) {
                store.delete(key);
            },
            async list() {
                return { keys: [] };
            },
        };
        const adapter = StorageFactory.createAdapter({ MISUB_KV: kv }, STORAGE_TYPES.KV);
        await adapter.putAllSubscriptions(items(3));
        expect(puts).toBe(0);
        await adapter.putAllSubscriptions(items(4));
        expect(puts).toBe(1);
    });
});

describe('render store meta-only refresh', () => {
    function fakeAdapter() {
        const store = new Map();
        const puts = [];
        return {
            store,
            puts,
            async get(key) {
                const raw = store.get(key);
                return raw === undefined ? null : JSON.parse(raw);
            },
            async put(key, value) {
                puts.push(key);
                store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
                return true;
            },
            async delete(key) {
                store.delete(key);
                return true;
            },
        };
    }

    it('rewrites only meta when content is unchanged', async () => {
        const adapter = fakeAdapter();
        const content = 'x'.repeat(1500 * 1000); // 3 块
        const entry = { content, etag: 'etag-1', generation: 'g1', createdAt: 1000000 };
        await writeRenderStore(adapter, 'k', entry);
        expect(adapter.puts).toHaveLength(4); // 3 分块 + meta

        adapter.puts.length = 0;
        await writeRenderStore(adapter, 'k', { ...entry, generation: 'g2', createdAt: 2000000 });
        expect(adapter.puts).toEqual(['k']); // 只刷 meta
        const meta = JSON.parse(adapter.store.get('k'));
        expect(meta.generation).toBe('g2');
        expect(meta.chunksWrittenAt).toBe(1000000);
    });

    it('rewrites chunks when content changed', async () => {
        const adapter = fakeAdapter();
        const content = 'x'.repeat(1500 * 1000);
        await writeRenderStore(adapter, 'k', { content, etag: 'e1', createdAt: 1000000 });
        adapter.puts.length = 0;
        await writeRenderStore(adapter, 'k', {
            content: content.replace('x', 'y'),
            etag: 'e2',
            createdAt: 2000000,
        });
        expect(adapter.puts).toHaveLength(4);
    });
});
