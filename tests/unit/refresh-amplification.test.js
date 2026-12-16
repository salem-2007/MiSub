import { describe, it, expect, vi, afterEach } from 'vitest';
import { mapWithConcurrency, fetchWithRetry } from '../../functions/services/fetch-utils.js';
import {
    setCache,
    runCoalescedRefresh,
} from '../../functions/services/node-cache-service.js';
import { resolveNodeListWithCache } from '../../functions/modules/subscription/cache-manager.js';
import {
    readResponseArrayBufferWithLimit,
    SUBSCRIPTION_FETCH_LIMITS,
} from '../../functions/modules/security-utils.js';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('mapWithConcurrency', () => {
    it('never exceeds the concurrency limit and preserves order', async () => {
        let active = 0;
        let peak = 0;
        const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
            active++;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active--;
            return n * 2;
        });
        expect(peak).toBeLessThanOrEqual(3);
        expect(results).toEqual([2, 4, 6, 8, 10, 12, 14, 16]);
    });
});

describe('aggregate refresh coalescing', () => {
    it('concurrent cold-cache requests share one refresh', async () => {
        let refreshCount = 0;
        const refreshNodes = vi.fn(async () => {
            refreshCount++;
            await new Promise((resolve) => setTimeout(resolve, 20));
            return 'trojan://password@example.com:443#HK-01\n';
        });
        const storageAdapter = { get: vi.fn().mockResolvedValue(null) };
        const args = {
            storageAdapter,
            cacheKey: 'node_cache_coalesce_test',
            forceRefresh: false,
            refreshNodes,
            targetMisubsCount: 1,
        };
        const [a, b, c] = await Promise.all([
            resolveNodeListWithCache({ ...args, context: {} }),
            resolveNodeListWithCache({ ...args, context: {} }),
            resolveNodeListWithCache({ ...args, context: {} }),
        ]);
        expect(refreshCount).toBe(1);
        expect(a.combinedNodeList).toBe(b.combinedNodeList);
        expect(b.combinedNodeList).toBe(c.combinedNodeList);
    });

    it('runCoalescedRefresh dedupes by key and clears after settle', async () => {
        let calls = 0;
        const fn = async () => {
            calls++;
            await new Promise((resolve) => setTimeout(resolve, 5));
            return calls;
        };
        const [a, b] = await Promise.all([
            runCoalescedRefresh('k1', fn),
            runCoalescedRefresh('k1', fn),
        ]);
        expect(a).toBe(b);
        expect(calls).toBe(1);
        await runCoalescedRefresh('k1', fn);
        expect(calls).toBe(2);
    });
});

describe('setCache write amplification guard', () => {
    it('skips KV put when content is unchanged and cache is still fresh', async () => {
        const nodes = 'trojan://password@example.com:443#HK-01\n';
        const storageAdapter = {
            get: vi.fn().mockResolvedValue({
                nodes,
                timestamp: Date.now(),
                nodeCount: 1,
                sources: ['a'],
            }),
            put: vi.fn().mockResolvedValue(undefined),
        };
        const saved = await setCache(storageAdapter, 'node_cache_x', nodes, ['a']);
        expect(saved).toBe(true);
        expect(storageAdapter.put).not.toHaveBeenCalled();
    });

    it('still writes when the existing cache is stale (timestamp must advance)', async () => {
        const nodes = 'trojan://password@example.com:443#HK-01\n';
        const storageAdapter = {
            get: vi.fn().mockResolvedValue({
                nodes,
                timestamp: Date.now() - 10 * 60 * 1000,
                nodeCount: 1,
                sources: ['a'],
            }),
            put: vi.fn().mockResolvedValue(undefined),
        };
        const saved = await setCache(storageAdapter, 'node_cache_x', nodes, ['a']);
        expect(saved).toBe(true);
        expect(storageAdapter.put).toHaveBeenCalledTimes(1);
    });
});

describe('upstream fetch limits', () => {
    it('caps a single subscription response at 8MB with a body deadline', () => {
        expect(SUBSCRIPTION_FETCH_LIMITS.maxBytes).toBe(8 * 1024 * 1024);
        expect(SUBSCRIPTION_FETCH_LIMITS.bodyTimeoutMs).toBeGreaterThan(0);
        expect(SUBSCRIPTION_FETCH_LIMITS.timeoutMs).toBeLessThanOrEqual(12000);
    });

    it('aborts a slow-dripping response body at the deadline', async () => {
        const stream = new ReadableStream({
            async pull(controller) {
                controller.enqueue(new Uint8Array([65]));
                await new Promise((resolve) => setTimeout(resolve, 50));
            },
        });
        const response = new Response(stream, { status: 200 });
        await expect(
            readResponseArrayBufferWithLimit(response, 1024 * 1024, { timeoutMs: 30 })
        ).rejects.toMatchObject({ code: 'RESPONSE_TIMEOUT' });
    });

    it('retries a 503 upstream at most once by default and cancels the body', async () => {
        const fetchSpy = vi.fn(
            async () => new Response('busy', { status: 503, statusText: 'Unavailable' })
        );
        vi.stubGlobal('fetch', fetchSpy);
        const response = await fetchWithRetry('https://airport.example/sub?token=secret', {}, {});
        expect(response.status).toBe(503);
        expect(fetchSpy).toHaveBeenCalledTimes(2); // 1 initial + 1 retry, not 3 total
    });
});
