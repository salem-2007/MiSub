import { describe, expect, it } from 'vitest';
import {
    card,
    maskEmbeddedHosts,
    normalizeCardTitle,
} from '../../functions/modules/telegram-cards.js';
import {
    blacklistResult,
    buildListResult,
    buildStatusText,
    maskedNodeName,
} from '../../functions/modules/telegram-ops.js';

describe('1. 卡片标题 ** 转 <b>', () => {
    it('**标题** / __标题__ / 未闭合 ** 都不露星号', () => {
        expect(card('📊 **MiSub 状态概览**', '正文')).toContain('<b>MiSub 状态概览</b>');
        expect(card('📊 **MiSub 状态概览**', '正文')).not.toContain('**');
        expect(normalizeCardTitle('__标题__')).toBe('<b>标题</b>');
        expect(normalizeCardTitle('**标题')).toBe('<b>标题</b>');
        expect(normalizeCardTitle('📊 <b>已有 HTML</b>')).toBe('📊 <b>已有 HTML</b>');
    });
});

describe('2. /stats 临期订阅去重', () => {
    it('同 id / 同链接 / 同名同到期只列一次，计数同步', () => {
        const now = Date.parse('2026-12-16T00:00:00Z');
        const expire = Math.floor((now + 3 * 86400000) / 1000);
        const sub = (over) => ({
            name: '机场A',
            url: 'https://a.example/sub',
            enabled: true,
            userInfo: { expire },
            ...over,
        });
        const text = buildStatusText({
            now,
            profiles: [],
            subscriptions: [
                sub({ id: 's1' }),
                sub({ id: 's1' }),
                sub({ id: 's2' }),
                sub({ id: 's3', url: 'https://other.example/sub' }),
                sub({ id: 's4', name: '机场B', url: 'https://b.example/sub' }),
            ],
        });
        expect(text.match(/机场A/g)).toHaveLength(1);
        expect(text.match(/机场B/g)).toHaveLength(1);
        expect(text).toContain('2 个订阅 7 天内到期');
    });
});

describe('3. 节点名内嵌主机名打码', () => {
    it('域名 / IP / 已知单标签主机 / 链接凭据都脱敏，普通点号不误伤', () => {
        expect(maskEmbeddedHosts('hk01.example.com:443 香港')).toBe('hk***.com:443 香港');
        expect(maskEmbeddedHosts('橘子-203.0.113.9 台湾')).toBe('橘子-203.***.***.9 台湾');
        expect(maskEmbeddedHosts('myserver 节点', ['myserver'])).toBe('my*** 节点');
        expect(maskEmbeddedHosts('https://user:pass@hk01.example.com/sub')).not.toContain('pass');
        expect(maskEmbeddedHosts('https://user:pass@hk01.example.com/sub')).not.toContain('hk01');
        expect(maskEmbeddedHosts('v2.0 节点 config.yaml')).toBe('v2.0 节点 config.yaml');
        expect(maskedNodeName('HK-01', 'hk01.example.com')).toBe('HK-01');
    });

    it('节点列表与黑名单名称行不露主机名', async () => {
        const ctx = {
            settings: {},
            subscriptions: [
                {
                    id: 'n1',
                    name: 'hk01.example.com 香港',
                    url: 'vless://uuid@hk01.example.com:443#x',
                    enabled: true,
                },
            ],
            profiles: [],
            loadBlacklist: async () => ({
                records: [
                    {
                        fingerprint: 'f'.repeat(64),
                        name: '203.0.113.9 台湾',
                        protocol: 'vless',
                        server: '203.0.113.9',
                        port: 443,
                        origin: 'manual',
                        actor: 'auto',
                    },
                ],
            }),
        };
        const list = buildListResult(ctx, 'node', 1);
        // 名称行脱敏；服务器行仍是 spoiler 原文（点开才看）
        expect(list.text).toContain('hk***.com 香港');
        expect(list.text).toContain('<tg-spoiler>hk01.example.com:443</tg-spoiler>');
        const blacklist = await blacklistResult(ctx, 1);
        expect(blacklist.text).toContain('203.***.***.9 台湾');
        expect(blacklist.text).not.toContain('<b>1. 🚫 203.0.113.9');
    });
});
