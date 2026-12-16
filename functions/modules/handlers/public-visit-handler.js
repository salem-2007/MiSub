/**
 * 公开页访问计数（地区 + UV/PV）。
 *
 * 防重复 / 隐私设计：
 * - IP 只取 Cloudflare 注入的 cf-connecting-ip（本地开发无此头时回落
 *   x-forwarded-for 首段，再无则归入 unknown 桶）；IP 明文不落存储、不下发。
 * - 存储里只有加盐哈希：salt 首次访问时随机生成并存服务端（或用环境变量
 *   PUBLIC_VISIT_SALT 固定），访客键 = SHA-256(salt + ':' + ip) 截断 32 hex。
 *   没有 salt 无法从键反查 IP；换 salt 等于重置访客身份。
 * - 每个访客一条记录 { visitorNo, firstSeenAt, lastUvDate, lastPvAt }：
 *   · UV 总数：记录不存在才 +1，并分配稳定的「第 N 位访客」序号；
 *   · UV 今日：lastUvDate 不是今天（Asia/Shanghai 日期）才 +1；
 *   · PV：距上次计数 PV 不足 PV_DEDUP_MS（30 秒）不重复计，防刷新/连点刷量；
 *     30 秒后再次打开算新 PV。UV/PV 分开累计。
 * - 汇总存单个 stats 文档 { uvTotal, pvTotal, days: {date:{uv,pv}} }，
 *   days 只保留最近 90 天，避免文档无限膨胀。
 * - 已知限制：KV/D1 适配器无原子自增，汇总为读-改-写，并发下可能少计；
 *   访客记录先写、汇总后写，优先保证「不重复计」而不是「不少计」。
 *   KV 最终一致性下同一 IP 极短时间内跨边缘节点可能各计一次 UV，
 *   对公开页展示计数可接受。已知爬虫 UA 不计数、不写存储。
 */

import { StorageFactory, SettingsCache } from '../../storage-adapter.js';
import { createJsonResponse, createErrorResponse } from '../utils.js';
import { KV_KEY_SETTINGS } from '../config.js';
import { migrateSettings } from '../security/settings-schema.js';

export const PUBLIC_VISIT_PREFIX = 'misub_public_visit_v1';
const SALT_KEY = `${PUBLIC_VISIT_PREFIX}:salt`;
const STATS_KEY = `${PUBLIC_VISIT_PREFIX}:stats`;
export const PV_DEDUP_MS = 30 * 1000;
const STATS_DAY_RETENTION = 90;
const BOT_UA_PATTERN =
    /bot|crawler|spider|slurp|headless|lighthouse|pingdom|uptimerobot|curl\/|wget\//i;

async function getStorageAdapter(env) {
    const storageType = await StorageFactory.getStorageType(env);
    return StorageFactory.createAdapter(env, storageType);
}

/** Asia/Shanghai 日期串 YYYY-MM-DD（固定 +08:00，中国无夏令时）。 */
export function getVisitDate(now = Date.now()) {
    return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function getVisitorIp(request) {
    const cfIp = request?.headers?.get?.('cf-connecting-ip');
    if (cfIp && cfIp.trim()) return cfIp.trim();
    const forwarded = request?.headers?.get?.('x-forwarded-for');
    if (forwarded && forwarded.trim()) return forwarded.split(',')[0].trim();
    return 'unknown';
}

function cleanRegionPart(value, maxLength = 64) {
    if (typeof value !== 'string') return '';
    // 地区字段来自 CF，但仍做长度与控制字符清洗后再下发。
    return value.replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}

/** 从 request.cf / cf-ipcountry 提取地区；只回地区名，不含 IP。 */
export function extractRegion(request) {
    const cf = request?.cf || {};
    const rawCountry = cleanRegionPart(
        typeof cf.country === 'string' && cf.country
            ? cf.country
            : request?.headers?.get?.('cf-ipcountry') || '',
        8
    ).toUpperCase();
    const country = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : '';
    const region = cleanRegionPart(cf.region);
    const city = cleanRegionPart(cf.city);
    const labelParts = [];
    for (const part of [city, region, country]) {
        if (part && !labelParts.includes(part)) labelParts.push(part);
    }
    return { country, region, city, label: labelParts.join(' · ') };
}

/** 加盐哈希访客 IP；返回值是唯一落存储的访客标识。 */
export async function hashVisitorIp(ip, salt) {
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`${salt}:${ip}`)
    );
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 32);
}

function normalizeStats(raw) {
    const stats = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const days =
        stats.days && typeof stats.days === 'object' && !Array.isArray(stats.days)
            ? stats.days
            : {};
    const cleanDays = {};
    for (const [date, value] of Object.entries(days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        cleanDays[date] = {
            uv: Math.max(0, Number(value?.uv) || 0),
            pv: Math.max(0, Number(value?.pv) || 0),
        };
    }
    return {
        uvTotal: Math.max(0, Number(stats.uvTotal) || 0),
        pvTotal: Math.max(0, Number(stats.pvTotal) || 0),
        days: cleanDays,
    };
}

function pruneStatsDays(stats) {
    const dates = Object.keys(stats.days).sort();
    while (dates.length > STATS_DAY_RETENTION) {
        delete stats.days[dates.shift()];
    }
    return stats;
}

/**
 * 纯判定：给定既有访客记录与当前时间，决定本次计什么。
 * 返回 { isNewVisitor, countUvToday, countPv }。
 */
export function decideVisit(record, now = Date.now()) {
    const today = getVisitDate(now);
    if (!record || typeof record !== 'object') {
        return { isNewVisitor: true, countUvToday: true, countPv: true, today };
    }
    return {
        isNewVisitor: false,
        countUvToday: record.lastUvDate !== today,
        countPv: now - (Number(record.lastPvAt) || 0) >= PV_DEDUP_MS,
        today,
    };
}

// salt 一旦生成永不变，isolate 内缓存后省掉每次访问的一次存储读
let cachedSalt = null;

async function resolveSalt(storageAdapter, env) {
    const fromEnv = typeof env?.PUBLIC_VISIT_SALT === 'string' ? env.PUBLIC_VISIT_SALT.trim() : '';
    if (fromEnv) return fromEnv;
    if (cachedSalt) return cachedSalt;
    const existing = await storageAdapter.get(SALT_KEY);
    if (typeof existing === 'string' && existing.length >= 16) {
        cachedSalt = existing;
        return existing;
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const salt = Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    await storageAdapter.put(SALT_KEY, salt);
    cachedSalt = salt;
    return salt;
}

function statsPayload(stats, today) {
    const day = stats.days[today] || { uv: 0, pv: 0 };
    return {
        date: today,
        uvToday: day.uv,
        uvTotal: stats.uvTotal,
        pvToday: day.pv,
        pvTotal: stats.pvTotal,
    };
}

/**
 * POST /api/public/visit
 * 计数并返回 { region, visitorNo, uvToday, uvTotal, pvToday, pvTotal, counted }。
 * 公开页或计数开关关闭时返回 enabled:false 且不计数。
 */
export async function handlePublicVisit(request, env, now = Date.now()) {
    if (request.method !== 'POST') {
        return createErrorResponse('Method Not Allowed', 405);
    }
    try {
        const storageAdapter = await getStorageAdapter(env);
        const rawSettings =
            (await SettingsCache.get(env).catch(() => null)) ||
            (await storageAdapter.get(KV_KEY_SETTINGS).catch(() => null)) ||
            {};
        const settings = migrateSettings(rawSettings).settings;
        const extras = settings.publicPageExtras || {};
        if (settings.enablePublicPage === false || extras.visitCounterEnabled === false) {
            return createJsonResponse({ success: true, data: { enabled: false } });
        }

        const region = extractRegion(request);
        const today = getVisitDate(now);
        const userAgent = request.headers?.get?.('user-agent') || '';
        if (BOT_UA_PATTERN.test(userAgent)) {
            const stats = normalizeStats(await storageAdapter.get(STATS_KEY).catch(() => null));
            return createJsonResponse({
                success: true,
                data: {
                    enabled: true,
                    counted: { uv: false, pv: false },
                    region,
                    visitorNo: null,
                    ...statsPayload(stats, today),
                },
            });
        }

        const salt = await resolveSalt(storageAdapter, env);
        const visitorHash = await hashVisitorIp(getVisitorIp(request), salt);
        const visitorKey = `${PUBLIC_VISIT_PREFIX}:visitor:${visitorHash}`;
        const [record, rawStats] = await Promise.all([
            storageAdapter.get(visitorKey).catch(() => null),
            storageAdapter.get(STATS_KEY).catch(() => null),
        ]);
        const stats = normalizeStats(rawStats);
        const decision = decideVisit(record, now);
        const countedUv = decision.countUvToday;
        const countedPv = decision.countPv;

        let visitorNo = Number(record?.visitorNo) || null;
        if (decision.isNewVisitor || countedUv || countedPv) {
            if (!stats.days[today]) stats.days[today] = { uv: 0, pv: 0 };
            if (decision.isNewVisitor) {
                stats.uvTotal += 1;
                visitorNo = stats.uvTotal;
            }
            if (countedUv) stats.days[today].uv += 1;
            if (countedPv) {
                stats.days[today].pv += 1;
                stats.pvTotal += 1;
            }
            // 访客记录先写：汇总写失败时最多这次少计，不会下次重复计 UV。
            await storageAdapter.put(visitorKey, {
                visitorNo,
                firstSeenAt: record?.firstSeenAt || new Date(now).toISOString(),
                lastUvDate: countedUv ? today : record?.lastUvDate || today,
                lastPvAt: countedPv ? now : Number(record?.lastPvAt) || now,
            });
            await storageAdapter.put(STATS_KEY, pruneStatsDays(stats));
        }

        return createJsonResponse(
            {
                success: true,
                data: {
                    enabled: true,
                    counted: { uv: countedUv, pv: countedPv },
                    isNewVisitor: decision.isNewVisitor,
                    region,
                    visitorNo,
                    ...statsPayload(stats, today),
                },
            },
            200,
            { 'Cache-Control': 'no-store' }
        );
    } catch (e) {
        console.error('[Public Visit Error]', e?.message || e);
        return createErrorResponse('访问计数失败', 500);
    }
}
