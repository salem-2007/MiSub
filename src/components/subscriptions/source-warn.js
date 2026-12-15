/**
 * 订阅源流量 / 到期预警计算（纯函数，供卡片、抽屉与单测共用）。
 *
 * 四级（阈值可配，旧数据无字段时回退默认值）：
 * - ok       正常绿：已用 < warnTrafficPercent(80) 且距到期 > warnExpireDays(7)
 * - warn     注意琥珀：已用 >= 80 或距到期 <= 7 天
 * - alert    警告橙：已用 >= warnTrafficCriticalPercent(90) 或距到期 <= warnExpireCriticalDays(3)
 * - critical 严重红：已过期，或已用 >= 100%
 * - unknown  未知灰：流量或到期任一未知且另一项不高于正常时，不能显示为正常；
 *            另一项已达注意/警告/严重时取更严重一级，未知项单独标注。
 */

export const WARN_DEFAULTS = Object.freeze({
    warnTrafficPercent: 80,
    warnTrafficCriticalPercent: 90,
    warnExpireDays: 7,
    warnExpireCriticalDays: 3,
});

function sanitize(value, fallback, min, max) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
}

/** 把 settings 里的阈值整理成可用数值：缺失/非法用默认，倒挂时收敛到不倒挂。 */
export function resolveWarnThresholds(settings) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const trafficWarn = sanitize(source.warnTrafficPercent, WARN_DEFAULTS.warnTrafficPercent, 1, 100);
    const trafficCritical = Math.max(
        trafficWarn,
        sanitize(source.warnTrafficCriticalPercent, WARN_DEFAULTS.warnTrafficCriticalPercent, 1, 100)
    );
    const expireWarn = sanitize(source.warnExpireDays, WARN_DEFAULTS.warnExpireDays, 0, 365);
    const expireCritical = Math.min(
        expireWarn,
        sanitize(source.warnExpireCriticalDays, WARN_DEFAULTS.warnExpireCriticalDays, 0, 365)
    );
    return {
        warnTrafficPercent: trafficWarn,
        warnTrafficCriticalPercent: trafficCritical,
        warnExpireDays: expireWarn,
        warnExpireCriticalDays: expireCritical,
    };
}

const LEVEL_RANK = { ok: 0, unknown: 1, warn: 2, alert: 3, critical: 4 };

/**
 * 计算单个订阅源的预警状态。
 * @param {object} item 订阅源（读 userInfo.upload/download/total/expire，expire 为秒）
 * @param {object} [settings] 全局设置（阈值来源，可缺省）
 * @param {number} [now] 当前时间戳（毫秒），便于测试注入
 * @returns {{level:'ok'|'unknown'|'warn'|'alert'|'critical', expired:boolean,
 *            trafficPercent:number|null, trafficLevel:string|null,
 *            expireDaysLeft:number|null, expireLevel:string|null}}
 *          trafficLevel/expireLevel 为 null 表示该项未知。
 */
export function getSourceWarning(item, settings, now = Date.now()) {
    const thresholds = resolveWarnThresholds(settings);
    const info = item?.userInfo || {};

    let trafficPercent = null;
    let trafficLevel = null;
    const total = Number(info.total || 0);
    if (total > 0) {
        const used = Number(info.upload || 0) + Number(info.download || 0);
        trafficPercent = Math.min(100, Math.max(0, (used / total) * 100));
        if (trafficPercent >= 100) trafficLevel = 'critical';
        else if (trafficPercent >= thresholds.warnTrafficCriticalPercent) trafficLevel = 'alert';
        else if (trafficPercent >= thresholds.warnTrafficPercent) trafficLevel = 'warn';
        else trafficLevel = 'ok';
    }

    let expireDaysLeft = null;
    let expireLevel = null;
    let expired = false;
    const expire = Number(info.expire || 0);
    if (expire > 0) {
        const msLeft = expire * 1000 - now;
        if (msLeft <= 0) {
            expireDaysLeft = 0;
            expireLevel = 'critical';
            expired = true;
        } else {
            // 不足一天按一天计：剩 2.5 天显示 3 天，阈值判断与展示一致
            expireDaysLeft = Math.ceil(msLeft / 86400000);
            if (expireDaysLeft <= thresholds.warnExpireCriticalDays) expireLevel = 'alert';
            else if (expireDaysLeft <= thresholds.warnExpireDays) expireLevel = 'warn';
            else expireLevel = 'ok';
        }
    }

    const level = [trafficLevel ?? 'unknown', expireLevel ?? 'unknown'].reduce(
        (worst, current) => (LEVEL_RANK[current] > LEVEL_RANK[worst] ? current : worst),
        'ok'
    );

    return { level, expired, trafficPercent, trafficLevel, expireDaysLeft, expireLevel };
}
