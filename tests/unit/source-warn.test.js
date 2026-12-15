import { describe, expect, it } from 'vitest';
import {
    WARN_DEFAULTS,
    resolveWarnThresholds,
    getSourceWarning,
} from '../../src/components/subscriptions/source-warn.js';
import { maskSourceUrl } from '../../src/components/subscriptions/source-url.js';

const NOW = Date.UTC(2026, 11, 16, 0, 0, 0);
const DAY = 86400000;

function item({ usedPercent = null, expireInDays = null } = {}) {
    const userInfo = {};
    if (usedPercent !== null) {
        userInfo.total = 1000;
        userInfo.upload = 0;
        userInfo.download = usedPercent * 10;
    }
    if (expireInDays !== null) {
        userInfo.expire = Math.floor((NOW + expireInDays * DAY) / 1000);
    }
    return { id: 's1', enabled: true, userInfo };
}
// 流量与到期都健康的基线，单测某一维时另一维不干扰
const healthy = { usedPercent: 10, expireInDays: 60 };

describe('resolveWarnThresholds', () => {
    it('旧数据无字段时用默认值', () => {
        expect(resolveWarnThresholds({})).toEqual(WARN_DEFAULTS);
        expect(resolveWarnThresholds(undefined)).toEqual(WARN_DEFAULTS);
        expect(resolveWarnThresholds(null)).toEqual(WARN_DEFAULTS);
    });

    it('非法值回退默认、越界值钳制、倒挂阈值收敛', () => {
        expect(resolveWarnThresholds({ warnTrafficPercent: 'abc' }).warnTrafficPercent).toBe(80);
        expect(resolveWarnThresholds({ warnTrafficPercent: 150 }).warnTrafficPercent).toBe(100);
        expect(resolveWarnThresholds({ warnExpireDays: -1 }).warnExpireDays).toBe(0);
        const inverted = resolveWarnThresholds({
            warnTrafficPercent: 95,
            warnTrafficCriticalPercent: 90,
            warnExpireDays: 3,
            warnExpireCriticalDays: 7,
        });
        expect(inverted.warnTrafficCriticalPercent).toBe(95);
        expect(inverted.warnExpireCriticalDays).toBe(3);
    });
});

describe('getSourceWarning 四级', () => {
    it('正常绿：<80% 且到期 >7 天', () => {
        expect(getSourceWarning(item(healthy), {}, NOW).level).toBe('ok');
        expect(getSourceWarning(item({ usedPercent: 79, expireInDays: 8 }), {}, NOW).level).toBe('ok');
    });

    it('注意琥珀：>=80% 或到期 <=7 天', () => {
        expect(getSourceWarning(item({ ...healthy, usedPercent: 80 }), {}, NOW).level).toBe('warn');
        expect(getSourceWarning(item({ ...healthy, usedPercent: 89 }), {}, NOW).level).toBe('warn');
        expect(getSourceWarning(item({ ...healthy, expireInDays: 7 }), {}, NOW).level).toBe('warn');
        expect(getSourceWarning(item({ ...healthy, expireInDays: 4 }), {}, NOW).level).toBe('warn');
    });

    it('警告橙：>=90% 或到期 <=3 天', () => {
        expect(getSourceWarning(item({ ...healthy, usedPercent: 90 }), {}, NOW).level).toBe('alert');
        expect(getSourceWarning(item({ ...healthy, usedPercent: 99 }), {}, NOW).level).toBe('alert');
        expect(getSourceWarning(item({ ...healthy, expireInDays: 3 }), {}, NOW).level).toBe('alert');
        expect(getSourceWarning(item({ ...healthy, expireInDays: 1 }), {}, NOW).expireDaysLeft).toBe(1);
    });

    it('严重红：过期或流量 100%', () => {
        const full = getSourceWarning(item({ ...healthy, usedPercent: 100 }), {}, NOW);
        expect(full.level).toBe('critical');
        expect(full.expired).toBe(false);
        const expired = getSourceWarning(item({ ...healthy, expireInDays: -1 }), {}, NOW);
        expect(expired.level).toBe('critical');
        expect(expired.expired).toBe(true);
        expect(expired.expireDaysLeft).toBe(0);
    });

    it('流量与到期取更严重一级', () => {
        expect(getSourceWarning(item({ usedPercent: 85, expireInDays: 2 }), {}, NOW).level).toBe('alert');
        expect(getSourceWarning(item({ usedPercent: 95, expireInDays: 6 }), {}, NOW).level).toBe('alert');
        expect(getSourceWarning(item({ usedPercent: 85, expireInDays: 6 }), {}, NOW).level).toBe('warn');
    });

    it('自定义阈值生效', () => {
        const settings = {
            warnTrafficPercent: 50,
            warnTrafficCriticalPercent: 60,
            warnExpireDays: 14,
            warnExpireCriticalDays: 5,
        };
        expect(getSourceWarning(item({ ...healthy, usedPercent: 55 }), settings, NOW).level).toBe('warn');
        expect(getSourceWarning(item({ ...healthy, usedPercent: 65 }), settings, NOW).level).toBe('alert');
        expect(getSourceWarning(item({ ...healthy, expireInDays: 10 }), settings, NOW).level).toBe('warn');
        expect(getSourceWarning(item({ ...healthy, expireInDays: 5 }), settings, NOW).level).toBe('alert');
    });
});

describe('getSourceWarning 未知', () => {
    it('流量与到期都未知 → unknown，不能显示正常', () => {
        const result = getSourceWarning({ id: 'x' }, {}, NOW);
        expect(result.level).toBe('unknown');
        expect(result.trafficPercent).toBeNull();
        expect(result.trafficLevel).toBeNull();
        expect(result.expireLevel).toBeNull();
    });

    it('任一未知、另一项正常 → unknown', () => {
        expect(getSourceWarning(item({ usedPercent: 10 }), {}, NOW).level).toBe('unknown');
        expect(getSourceWarning(item({ expireInDays: 60 }), {}, NOW).level).toBe('unknown');
    });

    it('任一未知、另一项已预警 → 取预警级，未知项仍为 null 供单独标注', () => {
        const result = getSourceWarning(item({ usedPercent: 85 }), {}, NOW);
        expect(result.level).toBe('warn');
        expect(result.expireLevel).toBeNull();
        expect(getSourceWarning(item({ expireInDays: -1 }), {}, NOW).level).toBe('critical');
    });
});

describe('maskSourceUrl', () => {
    it('http(s) 只保留协议与主机，路径与 token 打码', () => {
        expect(maskSourceUrl('https://example.com/api/v1/sub?token=secret123')).toBe(
            'https://example.com/•••'
        );
        expect(maskSourceUrl('http://sub.example.com:8080/link/abc')).toBe(
            'http://sub.example.com:8080/•••'
        );
        expect(maskSourceUrl('https://user:pass@example.com/sub')).toBe('https://example.com/•••');
    });

    it('节点链接只保留协议，非法/空值不泄露原文', () => {
        expect(maskSourceUrl('vmess://eyJ2IjoiMiJ9')).toBe('vmess://•••');
        expect(maskSourceUrl('not a url secret')).toBe('•••');
        expect(maskSourceUrl('')).toBe('');
        expect(maskSourceUrl(null)).toBe('');
    });
});
