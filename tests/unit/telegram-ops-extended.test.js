import { describe, expect, it, vi } from 'vitest';
import {
    buildMenuResult,
    buildProfileLink,
    consumePendingAction,
    executeOpsTool,
    executeWriteTool,
    handleAiOpsMessage,
    handleOpsCommand,
    handleOpsNav,
    parseLocalIntent,
    parseOpsCommand,
    requestWriteTool,
} from '../../functions/modules/telegram-ops.js';

const DAY = 86400;

function makeSubs(count = 12) {
    return Array.from({ length: count }, (_, i) => ({
        id: `sub-${i + 1}`,
        name: `机场${i + 1}`,
        url: `https://airport${i + 1}.example/sub?token=secret-${i + 1}`,
        enabled: true,
        nodeCount: 10 + i,
        userInfo: {
            upload: 0,
            download: (i === 0 ? 90 : 10) * 1024 ** 3,
            total: 100 * 1024 ** 3,
            expire: Math.floor(Date.now() / 1000) + (i === 1 ? 3 : 60) * DAY,
        },
    }));
}

function createCtx(overrides = {}) {
    const store = new Map();
    const audits = [];
    const ctx = {
        env: {},
        settings: {
            FileName: 'MiSub',
            ruleLevel: 'std',
            profileToken: 'profile-token-secret',
            mytoken: 'admin-token-secret',
            telegramOps: { enabled: true, allowCommands: true, allowImport: true, spoilerSensitive: true },
            defaultOperators: [
                { id: 'op1', type: 'filter', enabled: true, params: { include: { enabled: true, rules: ['香港'] }, exclude: { enabled: false, rules: [] } } },
                { id: 'op2', type: 'rename', enabled: false, params: { regex: { enabled: true, rules: [{ pattern: 'HK', replacement: '香港' }] } } },
            ],
            clashEnhance: { enabled: true, groups: { enable: [], disable: [] }, customRules: { prepend: [], append: [] } },
        },
        chatId: 111,
        userId: 111,
        origin: 'https://misub.example',
        subscriptions: [
            ...makeSubs(12),
            { id: 'node-1', name: 'HK-Node', url: 'vless://uuid-secret@node.example:443#HK', enabled: true, group: '香港' },
            { id: 'node-2', name: 'JP-Node', url: 'trojan://pass@jp.example:443#JP', enabled: false },
        ],
        profiles: [
            { id: 'p1', customId: 'daily', name: '自用', enabled: true, isPublic: false, subscriptions: ['sub-1'], manualNodes: ['node-1'] },
            { id: 'p2', name: '分享', enabled: true, isPublic: true, subscriptions: [], manualNodes: [] },
        ],
        adapter: {
            get: vi.fn(async (key) => store.get(key) ?? null),
            put: vi.fn(async (key, value) => store.set(key, value)),
            delete: vi.fn(async (key) => store.delete(key)),
        },
        audit: vi.fn(async (entry) => audits.push(entry)),
        persistSubscriptions: vi.fn(async () => {}),
        persistProfiles: vi.fn(async () => {}),
        persistSettings: vi.fn(async (s) => { ctx.settings = s; }),
        clearCaches: vi.fn(async () => {}),
        ...overrides,
    };
    ctx.store = store;
    ctx.audits = audits;
    return ctx;
}

async function run(ctx, text) {
    return handleOpsCommand(ctx, parseOpsCommand(text));
}

async function confirm(ctx, pending) {
    const consumed = await consumePendingAction(ctx, pending.pendingToken);
    expect(consumed.ok).toBe(true);
    return executeWriteTool(ctx, consumed.record.action, consumed.record.args);
}

describe('menu & card lists', () => {
    it('menu contains all entry points', () => {
        const ctx = createCtx();
        const menu = buildMenuResult(ctx);
        expect(menu.kind).toBe('card');
        const callbacks = menu.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
        for (const expected of [
            'opn:status', 'opn:subs:1', 'opn:nodes:1', 'opn:profiles:1', 'opn:rules',
            'opn:refresh-all', 'opn:inspect', 'opn:blacklist:1', 'opn:backup',
            'opn:settings', 'opn:ai', 'opn:guestbook:1', 'opn:logs:1', 'opn:help',
        ]) expect(callbacks).toContain(expected);
    });

    it('12 subscriptions paginate 6 per page with independent blocks and warnings', async () => {
        const ctx = createCtx();
        const page1 = await run(ctx, '/subs');
        expect(page1.kind).toBe('card');
        expect(page1.text).toContain('1. ✅ 机场1');
        expect(page1.text).toContain('6. ✅ 机场6');
        expect(page1.text).not.toContain('机场7');
        // 每项独立块：名称行后是节点/流量行，项间空行
        expect(page1.text).toMatch(/1\. ✅ 机场1<\/b>[^\n]*\n[^\n]*节点/);
        expect(page1.text).toContain('\n\n<b>2. ✅ 机场2</b>');
        // 流量 90% 与到期 3 天预警
        expect(page1.text).toContain('⚠️');
        expect(page1.text).toContain('▓');
        expect(page1.text).not.toContain('secret-1');
        const callbacks = page1.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
        expect(callbacks).toContain('opn:subs:2');
        expect(callbacks.some((c) => c.startsWith('opn:detail:sub:'))).toBe(true);

        const page2 = await run(ctx, '/subs page 2');
        expect(page2.text).toContain('7. ✅ 机场7');
        expect(page2.text).toContain('12. ✅ 机场12');
        const callbacks2 = page2.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
        expect(callbacks2).toContain('opn:subs:1');
    });

    it('nav pagination edits the same card', async () => {
        const ctx = createCtx();
        const result = await handleOpsNav(ctx, 'opn:subs:2');
        expect(result.edit).toBe(true);
        expect(result.text).toContain('机场7');
    });

    it('detail card spoilers subscription link; disabling spoiler shows code', async () => {
        const ctx = createCtx();
        const detail = await run(ctx, '/detail sub 1');
        expect(detail.text).toContain('<tg-spoiler>https://airport1.example/sub?token=secret-1</tg-spoiler>');
        const ctx2 = createCtx();
        ctx2.settings.telegramOps.spoilerSensitive = false;
        const detail2 = await run(ctx2, '/detail sub 1');
        expect(detail2.text).toContain('<code>https://airport1.example/sub?token=secret-1</code>');
        expect(detail2.text).not.toContain('<tg-spoiler>');
    });

    it('simple replies are plain text, not cards', async () => {
        const ctx = createCtx();
        const who = await run(ctx, '/whoami');
        expect(who.text).not.toContain('━━━━━━━━━━━━━━');
        const pending = await run(ctx, '/nodes disable 1');
        expect(pending.text).toContain('确认');
        expect(pending.text).not.toContain('━━━━━━━━━━━━━━');
    });
});

describe('profiles link & qr', () => {
    it('builds correct profile link format', () => {
        const ctx = createCtx();
        expect(buildProfileLink(ctx, ctx.profiles[0])).toBe(
            'https://misub.example/profile-token-secret/daily'
        );
        expect(buildProfileLink(ctx, ctx.profiles[0], 'clash')).toContain('target=clash');
    });

    it('/sub spoilers link and /profiles qr returns PNG photo', async () => {
        const ctx = createCtx();
        const link = await run(ctx, '/sub 1');
        expect(link.text).toContain('<tg-spoiler>https://misub.example/profile-token-secret/daily</tg-spoiler>');
        const qr = await run(ctx, '/profiles qr 1');
        expect(qr.photo.bytes).toBeInstanceOf(Uint8Array);
        expect([...qr.photo.bytes.slice(0, 4)]).toEqual([137, 80, 78, 71]);
    });

    it('profile create/update/delete go through confirmation', async () => {
        const ctx = createCtx();
        const pending = await run(ctx, '/profiles create 新组');
        expect(ctx.profiles).toHaveLength(2);
        await confirm(ctx, pending);
        expect(ctx.profiles).toHaveLength(3);
        const del = await run(ctx, '/profiles delete 新组');
        await confirm(ctx, del);
        expect(ctx.profiles).toHaveLength(2);
    });
});

describe('rules management', () => {
    it('shows operator chain and toggles via confirmation', async () => {
        const ctx = createCtx();
        const rules = await run(ctx, '/rules');
        expect(rules.text).toContain('筛选');
        expect(rules.text).toContain('香港');
        const pending = await run(ctx, '/rules toggle 1');
        expect(ctx.settings.defaultOperators[0].enabled).toBe(true);
        await confirm(ctx, pending);
        expect(ctx.settings.defaultOperators[0].enabled).toBe(false);
    });

    it('adds filter and rename rules, validates regex', async () => {
        const ctx = createCtx();
        const pending = await run(ctx, '/rules add-filter exclude 过期|测试');
        await confirm(ctx, pending);
        const filter = ctx.settings.defaultOperators.find((op) => op.type === 'filter');
        expect(JSON.stringify(filter.params)).toContain('过期');
        const bad = await run(ctx, '/rules add-filter include [未闭合');
        expect(bad.text).toContain('❌');
        const rename = await run(ctx, '/rules add-rename JP -> 日本');
        await confirm(ctx, rename);
        expect(JSON.stringify(ctx.settings.defaultOperators)).toContain('日本');
    });

    it('clash groups and custom rules', async () => {
        const ctx = createCtx();
        const groups = await run(ctx, '/rules clash');
        expect(groups.text).toContain('Clash');
        const custom = await run(ctx, '/rules custom add append DOMAIN-SUFFIX,example.com,DIRECT');
        await confirm(ctx, custom);
        expect(ctx.settings.clashEnhance.customRules.append).toContain('DOMAIN-SUFFIX,example.com,DIRECT');
        const list = await run(ctx, '/rules custom');
        expect(list.text).toContain('example.com');
    });

    it('profile scope rules write to profile operators', async () => {
        const ctx = createCtx();
        const pending = await run(ctx, '/rules profile:1 add-dedup');
        await confirm(ctx, pending);
        expect(ctx.profiles[0].operators?.some((op) => op.type === 'dedup')).toBe(true);
    });
});

describe('settings management', () => {
    it('shows sections with masked secrets', async () => {
        const ctx = createCtx();
        const settings = await run(ctx, '/settings');
        expect(settings.kind).toBe('card');
        expect(settings.text).not.toContain('admin-token-secret');
        const ai = await run(ctx, '/settings ai');
        expect(ai.text).toContain('AI');
    });

    it('set/toggle via confirmation; protected keys only hint', async () => {
        const ctx = createCtx();
        const pending = await run(ctx, '/settings set FileName 新名字');
        await confirm(ctx, pending);
        expect(ctx.settings.FileName).toBe('新名字');
        const toggle = await run(ctx, '/settings toggle telegramOps.spoilerSensitive');
        await confirm(ctx, toggle);
        expect(ctx.settings.telegramOps.spoilerSensitive).toBe(false);
        const protectedResult = await run(ctx, '/settings set mytoken hacked');
        expect(protectedResult.text).toContain('网页');
        expect(ctx.settings.mytoken).toBe('admin-token-secret');
    });
});

describe('guestbook, logs, history, blacklist, backup', () => {
    it('guestbook list and hide via confirmation', async () => {
        const ctx = createCtx();
        ctx.store.set('misub_guestbook_v1_index', ['g1']);
        ctx.store.set('misub_guestbook_v1:item:g1', {
            id: 'g1', nickname: '访客', content: '你好<script>', isVisible: true, status: 'pending',
            createdAt: new Date().toISOString(),
        });
        const list = await run(ctx, '/guestbook');
        expect(list.text).toContain('访客');
        expect(list.text).toContain('&lt;script&gt;');
        const pending = await run(ctx, '/guestbook hide 1');
        await confirm(ctx, pending);
        expect(ctx.store.get('misub_guestbook_v1:item:g1').isVisible).toBe(false);
    });

    it('logs and history render cards from injected loaders', async () => {
        const ctx = createCtx({
            loadLogs: async () => [{ time: Date.now(), type: 'info', summary: '启动完成', status: 'ok' }],
            loadRefreshHistory: async () => [{ sourceId: 'sub-1', at: new Date().toISOString(), total: 10, added: 1, removed: 0, updated: 0 }],
        });
        expect((await run(ctx, '/logs')).text).toContain('启动完成');
        expect((await run(ctx, '/history')).text).toContain('机场1');
    });

    it('blacklist empty state and backup export document', async () => {
        const ctx = createCtx();
        const blacklist = await run(ctx, '/blacklist');
        expect(blacklist.text).toContain('黑名单');
        const pending = await run(ctx, '/backup');
        const result = await confirm(ctx, pending);
        expect(result.document.filename).toMatch(/\.json$/);
        const payload = JSON.parse(result.document.content);
        expect(payload.data.subscriptions.length).toBeGreaterThan(0);
        expect(result.document.content).not.toContain('admin-token-secret');
    });

    it('alerts and version cards', async () => {
        const ctx = createCtx();
        const alerts = await run(ctx, '/alerts');
        expect(alerts.text).toContain('机场1');
        const version = await run(ctx, '/version');
        expect(version.text).toContain('版本');
        expect(version.text).not.toContain('profile-token-secret');
    });
});

describe('natural language & tool routing', () => {
    it('parseLocalIntent covers common phrases', () => {
        expect(parseLocalIntent('看看状态')?.tool).toBe('get_status');
        expect(parseLocalIntent('刷新全部订阅')?.tool).toBe('refresh_subscriptions');
        expect(parseLocalIntent('黑名单里有什么')?.tool).toBe('list_blacklist');
        expect(parseLocalIntent('导出备份')?.tool).toBe('backup_export');
        expect(parseLocalIntent('规则有哪些')?.tool).toBe('get_rules');
        expect(parseLocalIntent('今天天气如何')).toBeNull();
    });

    it('local intent works without AI configured; write still confirms', async () => {
        const ctx = createCtx();
        const status = await handleAiOpsMessage(ctx, '看看状态');
        expect(status.text).toContain('订阅源');
        const pending = await handleAiOpsMessage(ctx, '删除节点 HK-Node');
        expect(pending.text).toContain('确认');
        expect(ctx.subscriptions.some((i) => i.id === 'node-1')).toBe(true);
    });

    it('executeOpsTool: read direct, write confirms, AI cannot set secrets', async () => {
        const ctx = createCtx();
        const read = await executeOpsTool(ctx, 'list_subscriptions', { page: 1 });
        expect(read.text).toContain('机场1');
        const write = await executeOpsTool(ctx, 'settings_set', { path: 'FileName', value: 'X' });
        expect(write.text).toContain('确认');
        const denied = await executeOpsTool(
            ctx, 'settings_set', { path: 'aiOps.apiKey', value: 'sk-x' }, { viaAi: true }
        );
        expect(denied.text).toContain('🔒');
        const unknown = await executeOpsTool(ctx, 'rm_rf', {});
        expect(unknown.text).toContain('不在运维范围内');
    });

    it('ambiguous fuzzy delete does not batch-delete', async () => {
        const ctx = createCtx();
        const result = await run(ctx, '/subs delete 机场');
        expect(result.text).toContain('匹配到多个');
        expect(ctx.subscriptions.filter((i) => i.url.startsWith('http'))).toHaveLength(12);
    });

    it('confirmation token is not burned by another operator', async () => {
        const ctx = createCtx();
        const pending = await requestWriteTool(ctx, 'delete_item', { kind: 'node', target: '1' });
        const other = { ...ctx, userId: 999, chatId: 999 };
        const forged = await consumePendingAction(other, pending.pendingToken);
        expect(forged.ok).toBe(false);
        const legit = await consumePendingAction(ctx, pending.pendingToken);
        expect(legit.ok).toBe(true);
    });
});
