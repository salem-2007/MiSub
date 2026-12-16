import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildRenderCacheKey,
    getCachedRender,
    setCachedRender,
    clearRenderCache,
    renderCacheStats,
    getCachedPublicBody,
    setCachedPublicBody,
    clearPublicBodyCache,
} from '../../functions/modules/subscription/output-cache.js';
import { ProcessorService } from '../../functions/services/processor-service.js';
import { checkMemoryRateLimit, clearMemoryRateLimits } from '../../functions/modules/security/rate-limit.js';
import { compileRegexCached } from '../../functions/utils/node-transformer.js';
import {
    fingerprintNodes,
    clearFingerprintCache,
} from '../../functions/modules/inspection/node-identity.js';
import {
    queueProfileDownloadCount,
    clearPendingDownloadCounts,
    buildContentEtag,
    isEtagMatch,
} from '../../functions/modules/subscription/main-handler.js';

const NODES = Array.from(
    { length: 50 },
    (_, i) => `trojan://pass@hk${i}.example.com:443#HK-${i}`
).join('\n');

describe('output render cache', () => {
    beforeEach(() => {
        clearRenderCache();
        clearPublicBodyCache();
        clearMemoryRateLimits();
        clearFingerprintCache();
        clearPendingDownloadCounts();
    });

    it('cache key changes with nodes, format and options', () => {
        const base = { targetFormat: 'clash', combinedNodeList: NODES, builtinOptions: { ruleLevel: 'std' } };
        const k1 = buildRenderCacheKey(base);
        expect(buildRenderCacheKey(base)).toBe(k1);
        expect(buildRenderCacheKey({ ...base, combinedNodeList: NODES + '\n' })).not.toBe(k1);
        expect(buildRenderCacheKey({ ...base, targetFormat: 'loon' })).not.toBe(k1);
        expect(
            buildRenderCacheKey({ ...base, builtinOptions: { ruleLevel: 'full' } })
        ).not.toBe(k1);
        expect(
            buildRenderCacheKey({
                ...base,
                builtinOptions: { ruleLevel: 'std', searchParams: new URLSearchParams('meta=1') },
            })
        ).not.toBe(k1);
    });

    it('evicts by entry count and expires by TTL', () => {
        for (let i = 0; i < 10; i++) {
            setCachedRender(`k${i}`, { content: 'x'.repeat(100), contentType: 'text/plain', headers: {} }, 1000);
        }
        expect(renderCacheStats().entries).toBeLessThanOrEqual(8);
        expect(getCachedRender('k9', 1000)).not.toBeNull();
        expect(getCachedRender('k9', 1000 + 11 * 60 * 1000)).toBeNull();
    });

    it('renderOutput serves second identical render from cache with fresh userinfo header', async () => {
        const opts = {
            targetFormat: 'clash',
            combinedNodeList: NODES,
            subName: 'Demo',
            config: { UpdateInterval: 86400 },
            builtinOptions: { ruleLevel: 'std' },
            templateSource: { kind: 'none', value: '' },
            managedConfigUrl: 'https://example.com/sub',
            userInfoHeader: 'upload=1; download=2; total=3; expire=4',
        };
        const first = await ProcessorService.renderOutput(opts);
        const second = await ProcessorService.renderOutput({
            ...opts,
            userInfoHeader: 'upload=9; download=9; total=9; expire=9',
        });
        expect(second.content).toBe(first.content);
        expect(second.headers['Subscription-Userinfo']).toContain('upload=9');
        expect(renderCacheStats().entries).toBe(1);
    });

    it('public body cache round-trips and clears by prefix', () => {
        setCachedPublicBody('public-profiles:https://a.example', '{"ok":1}', 30 * 1000, 1000);
        expect(getCachedPublicBody('public-profiles:https://a.example', 2000)).toBe('{"ok":1}');
        expect(getCachedPublicBody('public-profiles:https://a.example', 1000 + 31 * 1000)).toBeNull();
        setCachedPublicBody('public-guestbook', '{"ok":2}', 30 * 1000, 1000);
        clearPublicBodyCache('public-guestbook');
        expect(getCachedPublicBody('public-guestbook', 2000)).toBeNull();
    });
});

describe('memory rate limit', () => {
    it('limits per IP without storage and resets next window', () => {
        const req = new Request('https://example.com/api/public/profiles', {
            headers: { 'CF-Connecting-IP': '203.0.113.7' },
        });
        const opts = { prefix: 'test', limit: 2, windowMs: 60 * 1000 };
        expect(checkMemoryRateLimit(req, opts, 1000).allowed).toBe(true);
        expect(checkMemoryRateLimit(req, opts, 1000).allowed).toBe(true);
        const blocked = checkMemoryRateLimit(req, opts, 1000);
        expect(blocked.allowed).toBe(false);
        expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
        expect(checkMemoryRateLimit(req, opts, 1000 + 61 * 1000).allowed).toBe(true);
    });
});

describe('regex compile cache', () => {
    it('reuses compiled regex and resets lastIndex for global patterns', () => {
        const re1 = compileRegexCached('hk-\\d+', 'gi');
        expect(re1.test('HK-1 HK-2')).toBe(true);
        const re2 = compileRegexCached('hk-\\d+', 'gi');
        expect(re2).toBe(re1);
        expect(re2.lastIndex).toBe(0);
        expect(re2.test('HK-1')).toBe(true);
    });
});

describe('fingerprint cache', () => {
    it('returns identical fingerprints on repeat calls', async () => {
        const list = NODES.split('\n').slice(0, 10);
        const first = await fingerprintNodes(list, 'secret-a');
        const second = await fingerprintNodes(list, 'secret-a');
        expect(second.map((r) => r.fingerprint)).toEqual(first.map((r) => r.fingerprint));
        const otherSecret = await fingerprintNodes(list, 'secret-b');
        expect(otherSecret[0].fingerprint).not.toBe(first[0].fingerprint);
    });
});

describe('download count coalescing + etag', () => {
    it('only writes storage after threshold', async () => {
        const storage = {
            get: vi.fn(async () => 100),
            put: vi.fn(async () => true),
        };
        const profile = { id: 'p1' };
        for (let i = 0; i < 19; i++) {
            expect(queueProfileDownloadCount(null, storage, profile, 1000)).toBe(false);
        }
        expect(storage.put).not.toHaveBeenCalled();
        expect(queueProfileDownloadCount(null, storage, profile, 1000)).toBe(true);
        await vi.waitFor(() => expect(storage.put).toHaveBeenCalledWith(
            'misub_profile_download_count_p1',
            120
        ));
    });

    it('etag matches If-None-Match', () => {
        const etag = buildContentEtag('hello');
        const req = new Request('https://example.com/sub', {
            headers: { 'If-None-Match': `"other", ${etag}` },
        });
        expect(isEtagMatch(req, etag)).toBe(true);
        expect(isEtagMatch(new Request('https://example.com/sub'), etag)).toBe(false);
    });
});
