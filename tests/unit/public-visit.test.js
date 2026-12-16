import { describe, it, expect, beforeEach } from 'vitest';
import {
    handlePublicVisit,
    hashVisitorIp,
    extractRegion,
    decideVisit,
    getVisitDate,
    PV_DEDUP_MS,
} from '../../functions/modules/handlers/public-visit-handler.js';
import { migrateSettings } from '../../functions/modules/security/settings-schema.js';
import { SettingsCache } from '../../functions/storage-adapter.js';

function createKv(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        values,
        async get(key) {
            return values.get(key) ?? null;
        },
        async put(key, value) {
            values.set(key, value);
        },
        async delete(key) {
            values.delete(key);
        },
        async list({ prefix } = {}) {
            return {
                keys: [...values.keys()]
                    .filter((key) => !prefix || key.startsWith(prefix))
                    .map((name) => ({ name })),
            };
        },
    };
}

function visitRequest(ip, { cf, ua = 'Mozilla/5.0' } = {}) {
    const request = new Request('https://example.com/api/public/visit', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip, 'user-agent': ua },
    });
    if (cf) Object.defineProperty(request, 'cf', { value: cf });
    return request;
}

const T0 = Date.UTC(2026, 11, 16, 2, 0, 0); // 北京时间 2026-12-16 10:00

describe('public visit counter', () => {
    beforeEach(() => {
        SettingsCache.clear();
    });

    it('counts UV once per IP per day and dedups PV within 30s', async () => {
        const kv = createKv();
        const env = { MISUB_KV: kv };

        const first = await (await handlePublicVisit(visitRequest('203.0.113.7'), env, T0)).json();
        expect(first.data).toMatchObject({
            enabled: true,
            isNewVisitor: true,
            visitorNo: 1,
            uvToday: 1,
            uvTotal: 1,
            pvToday: 1,
            pvTotal: 1,
            counted: { uv: true, pv: true },
        });

        // 10 秒后刷新：UV 不重复，PV 在去重窗口内也不重复
        const refresh = await (
            await handlePublicVisit(visitRequest('203.0.113.7'), env, T0 + 10_000)
        ).json();
        expect(refresh.data).toMatchObject({
            isNewVisitor: false,
            visitorNo: 1,
            uvToday: 1,
            uvTotal: 1,
            pvToday: 1,
            counted: { uv: false, pv: false },
        });

        // 31 秒后再次打开：PV +1，UV 仍不重复
        const later = await (
            await handlePublicVisit(visitRequest('203.0.113.7'), env, T0 + PV_DEDUP_MS + 1000)
        ).json();
        expect(later.data).toMatchObject({
            uvToday: 1,
            uvTotal: 1,
            pvToday: 2,
            pvTotal: 2,
            counted: { uv: false, pv: true },
        });

        // 另一个 IP：UV 总数与今日各 +1，序号递增
        const other = await (
            await handlePublicVisit(visitRequest('198.51.100.9'), env, T0 + 60_000)
        ).json();
        expect(other.data).toMatchObject({ visitorNo: 2, uvToday: 2, uvTotal: 2, pvToday: 3 });

        // 次日同一 IP：今日 UV 重新计，总 UV 不重复，序号不变
        const nextDay = await (
            await handlePublicVisit(visitRequest('203.0.113.7'), env, T0 + 24 * 3600_000)
        ).json();
        expect(nextDay.data).toMatchObject({
            isNewVisitor: false,
            visitorNo: 1,
            uvToday: 1,
            uvTotal: 2,
            pvToday: 1,
            counted: { uv: true, pv: true },
        });
    });

    it('never stores or returns the plaintext IP', async () => {
        const kv = createKv();
        const env = { MISUB_KV: kv };
        const response = await handlePublicVisit(
            visitRequest('203.0.113.7', {
                cf: { country: 'CN', region: 'Guangdong', city: 'Shenzhen' },
            }),
            env,
            T0
        );
        const body = await response.text();
        expect(body).not.toContain('203.0.113.7');
        const stored = [...kv.values.entries()].map(([k, v]) => `${k}=${v}`).join('\n');
        expect(stored).not.toContain('203.0.113.7');
        // 访客键是加盐哈希（32 hex），且与无盐哈希不同
        const visitorKeys = [...kv.values.keys()].filter((k) => k.includes(':visitor:'));
        expect(visitorKeys).toHaveLength(1);
        expect(visitorKeys[0]).toMatch(/:visitor:[0-9a-f]{32}$/);
        const unsalted = await hashVisitorIp('203.0.113.7', '');
        expect(visitorKeys[0]).not.toContain(unsalted);
        // 地区正常下发
        expect(JSON.parse(body).data.region).toMatchObject({
            country: 'CN',
            region: 'Guangdong',
            city: 'Shenzhen',
            label: 'Shenzhen · Guangdong · CN',
        });
    });

    it('does not count bots and respects the admin switch', async () => {
        const kv = createKv();
        const env = { MISUB_KV: kv };
        const bot = await (
            await handlePublicVisit(visitRequest('203.0.113.7', { ua: 'Googlebot/2.1' }), env, T0)
        ).json();
        expect(bot.data.counted).toEqual({ uv: false, pv: false });
        expect(bot.data.uvTotal).toBe(0);
        expect([...kv.values.keys()].filter((k) => k.includes(':visitor:'))).toHaveLength(0);

        const disabledKv = createKv({
            worker_settings_v1: JSON.stringify({
                publicPageExtras: { visitCounterEnabled: false },
            }),
        });
        SettingsCache.clear();
        const disabled = await (
            await handlePublicVisit(visitRequest('203.0.113.7'), { MISUB_KV: disabledKv }, T0)
        ).json();
        expect(disabled.data).toEqual({ enabled: false });
        expect([...disabledKv.values.keys()].filter((k) => k.includes('public_visit'))).toHaveLength(0);
    });

    it('rejects non-POST and extracts region fallbacks', async () => {
        const env = { MISUB_KV: createKv() };
        const get = await handlePublicVisit(
            new Request('https://example.com/api/public/visit'),
            env,
            T0
        );
        expect(get.status).toBe(405);

        const headerOnly = new Request('https://example.com/', {
            headers: { 'cf-ipcountry': 'jp' },
        });
        expect(extractRegion(headerOnly)).toMatchObject({ country: 'JP', label: 'JP' });
        expect(extractRegion(new Request('https://example.com/')).label).toBe('');
    });

    it('pure helpers: Shanghai date boundary and decideVisit', () => {
        // UTC 2026-12-16 16:30 = 北京时间 12-17 00:30
        expect(getVisitDate(Date.UTC(2026, 11, 16, 16, 30))).toBe('2026-12-17');
        expect(getVisitDate(Date.UTC(2026, 11, 16, 15, 59))).toBe('2026-12-16');
        expect(decideVisit(null, T0)).toMatchObject({ isNewVisitor: true, countUvToday: true });
        const record = { lastUvDate: getVisitDate(T0), lastPvAt: T0 };
        expect(decideVisit(record, T0 + 1000)).toMatchObject({
            countUvToday: false,
            countPv: false,
        });
        expect(decideVisit(record, T0 + PV_DEDUP_MS)).toMatchObject({ countPv: true });
    });

    it('settings migration defaults extras on and keeps explicit off', () => {
        expect(migrateSettings({}).settings.publicPageExtras).toEqual({
            starPromptEnabled: true,
            visitCounterEnabled: true,
            mascotEnabled: true,
        });
        expect(
            migrateSettings({ publicPageExtras: { starPromptEnabled: false } }).settings
                .publicPageExtras
        ).toEqual({
            starPromptEnabled: false,
            visitCounterEnabled: true,
            mascotEnabled: true,
        });
        expect(
            migrateSettings({ publicPageExtras: 'junk' }).settings.publicPageExtras
                .mascotEnabled
        ).toBe(true);
    });
});
