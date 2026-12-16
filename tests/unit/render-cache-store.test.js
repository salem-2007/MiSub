import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildRenderStoreKey,
    readRenderStoreMeta,
    readRenderStoreContent,
    writeRenderStore,
    triggerRenderRevalidate,
    clearRenderRevalidateState,
    RENDER_STORE_FRESH_MS,
    RENDER_STORE_MAX_AGE_MS,
} from '../../functions/modules/subscription/render-cache-store.js';

function createMemoryStorage() {
    const store = new Map();
    return {
        store,
        get: vi.fn(async (key) => (store.has(key) ? store.get(key) : null)),
        put: vi.fn(async (key, value) => {
            store.set(key, value);
            return true;
        }),
        delete: vi.fn(async (key) => store.delete(key)),
    };
}

describe('persistent render cache store', () => {
    beforeEach(() => clearRenderRevalidateState());

    it('round-trips multi-chunk content and reports fresh/stale/expired', async () => {
        const storage = createMemoryStorage();
        const key = buildRenderStoreKey({ identity: 'profile:p1', targetFormat: 'clash' });
        const content = 'x'.repeat(1500000) + 'END';
        const now = 1000000;
        await expect(
            writeRenderStore(storage, key, {
                content,
                contentType: 'application/x-yaml; charset=utf-8',
                etag: '"abc"',
                nodeCount: 5478,
                generation: 'g1',
                createdAt: now,
            })
        ).resolves.toBe(true);
        // 1.5MB 正文分 3 块 + 1 meta
        expect(storage.store.size).toBe(4);

        const fresh = await readRenderStoreMeta(storage, key, { generation: 'g1', now: now + 1000 });
        expect(fresh.state).toBe('fresh');
        expect(fresh.meta.nodeCount).toBe(5478);
        await expect(readRenderStoreContent(storage, key, fresh.meta)).resolves.toBe(content);

        const stale = await readRenderStoreMeta(storage, key, {
            generation: 'g1',
            now: now + RENDER_STORE_FRESH_MS + 1,
        });
        expect(stale.state).toBe('stale');

        await expect(
            readRenderStoreMeta(storage, key, { generation: 'g2', now: now + 1000 })
        ).resolves.toBeNull();
        await expect(
            readRenderStoreMeta(storage, key, { generation: 'g1', now: now + RENDER_STORE_MAX_AGE_MS + 1 })
        ).resolves.toBeNull();
    });

    it('missing chunk falls back to null content', async () => {
        const storage = createMemoryStorage();
        const key = buildRenderStoreKey({ identity: 'token', targetFormat: 'loon' });
        await writeRenderStore(storage, key, { content: 'y'.repeat(800000), createdAt: 1000 });
        const { meta } = await readRenderStoreMeta(storage, key, { now: 2000 });
        storage.store.delete(`${key}_c1`);
        await expect(readRenderStoreContent(storage, key, meta)).resolves.toBeNull();
    });

    it('overwrite with fewer chunks cleans surplus chunks', async () => {
        const storage = createMemoryStorage();
        const key = buildRenderStoreKey({ identity: 'token', targetFormat: 'clash' });
        await writeRenderStore(storage, key, { content: 'x'.repeat(1500000), createdAt: 1000 });
        await writeRenderStore(storage, key, { content: 'small', createdAt: 2000 });
        expect([...storage.store.keys()].filter((k) => /_c\d+$/.test(k))).toHaveLength(1);
        const { meta } = await readRenderStoreMeta(storage, key, { now: 3000 });
        await expect(readRenderStoreContent(storage, key, meta)).resolves.toBe('small');
    });

    it('revalidate coalesces and debounces per key', async () => {
        const fn = vi.fn(async () => {});
        const context = { waitUntil: vi.fn() };
        expect(triggerRenderRevalidate(context, 'k', fn, 100000)).toBe(true);
        expect(triggerRenderRevalidate(context, 'k', fn, 100001)).toBe(false);
        await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
        // 防抖窗口内不重复触发
        expect(triggerRenderRevalidate(context, 'k', fn, 100002)).toBe(false);
        expect(triggerRenderRevalidate(context, 'k', fn, 100000 + 61000)).toBe(true);
    });
});
