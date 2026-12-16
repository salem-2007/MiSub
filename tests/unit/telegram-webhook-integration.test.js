import { beforeEach, describe, expect, it, vi } from 'vitest';

const createAdapter = vi.fn();
const getStorageType = vi.fn();
const clearAllNodeCaches = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
    StorageFactory: {
        createAdapter: (...args) => createAdapter(...args),
        getStorageType: (...args) => getStorageType(...args),
    },
}));

vi.mock('../../functions/services/node-cache-service.js', () => ({
    clearAllNodeCaches: (...args) => clearAllNodeCaches(...args),
}));

function createState() {
    const store = new Map();
    const state = {
        settings: {
            FileName: 'MiSub',
            profileToken: 'profile-token-secret',
            telegramAdminChatIds: ['1'],
            telegramOps: { enabled: true, allowCommands: true, allowImport: true, spoilerSensitive: true },
            telegram_push_config: {
                enabled: true,
                bot_token: 'bot-token-secret',
                webhook_secret: 'webhook-secret',
                allowed_user_ids: ['1'],
            },
            defaultOperators: [
                { id: 'op1', type: 'filter', enabled: true, params: { include: { enabled: true, rules: ['香港'] } } },
            ],
        },
        subscriptions: [
            ...Array.from({ length: 12 }, (_, i) => ({
                id: `sub-${i + 1}`,
                name: `机场${i + 1}`,
                url: `https://airport${i + 1}.example/sub?token=secret-${i + 1}`,
                enabled: true,
                nodeCount: 10,
                userInfo: { upload: 0, download: 10 * 1024 ** 3, total: 100 * 1024 ** 3, expire: Math.floor(Date.now() / 1000) + 60 * 86400 },
            })),
            { id: 'node-1', name: 'HK-Node', url: 'vless://uuid-secret@node.example:443#HK', enabled: true },
        ],
        profiles: [
            { id: 'p1', customId: 'daily', name: '自用', enabled: true, isPublic: false, subscriptions: ['sub-1'], manualNodes: ['node-1'] },
        ],
    };
    store.set('worker_settings_v1', state.settings);
    const adapter = {
        get: vi.fn(async (key) => store.get(key) ?? null),
        put: vi.fn(async (key, value) => {
            store.set(key, value);
            if (key === 'worker_settings_v1') state.settings = value;
            return true;
        }),
        delete: vi.fn(async (key) => store.delete(key)),
        getAllSubscriptions: vi.fn(async () => state.subscriptions),
        putAllSubscriptions: vi.fn(async (value) => { state.subscriptions = value; return true; }),
        getAllProfiles: vi.fn(async () => state.profiles),
        putAllProfiles: vi.fn(async (value) => { state.profiles = value; return true; }),
    };
    return { state, store, adapter };
}

function createRequest(update, secret = 'webhook-secret') {
    return new Request('https://misub.example/api/telegram/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
        body: JSON.stringify(update),
    });
}

function messageUpdate(text, chatId = 1, userId = 1) {
    return { message: { text, chat: { id: chatId }, from: { id: userId } } };
}

function callbackUpdate(data, chatId = 1, userId = 1) {
    return {
        callback_query: {
            id: `cb-${Math.random()}`,
            data,
            from: { id: userId },
            message: { message_id: 42, chat: { id: chatId } },
        },
    };
}

/** 收集发给 Telegram 的调用：{method, body}（JSON）或 {method, form}（multipart） */
function telegramCalls() {
    return global.fetch.mock.calls
        .filter(([url]) => String(url).includes('api.telegram.org'))
        .map(([url, init]) => {
            const method = String(url).split('/').pop();
            if (init?.body instanceof FormData) return { method, form: init.body };
            return { method, body: init?.body ? JSON.parse(init.body) : {} };
        });
}

function sentTexts() {
    return telegramCalls()
        .filter((c) => ['sendMessage', 'editMessageText'].includes(c.method))
        .map((c) => c.body.text || '');
}

async function clickButton(handle, predicate) {
    const bodies = telegramCalls().map((c) => c.body).filter(Boolean);
    const body = [...bodies].reverse().find((b) =>
        b.reply_markup?.inline_keyboard?.flat().some(predicate)
    );
    expect(body, '应找到带目标按钮的消息').toBeTruthy();
    const data = body.reply_markup.inline_keyboard.flat().find(predicate).callback_data;
    global.fetch.mockClear();
    return handle(createRequest(callbackUpdate(data)), { MISUB_KV: null });
}

describe('telegram webhook integration (simulated updates)', () => {
    let handle;
    let state;

    beforeEach(async () => {
        vi.resetModules();
        vi.clearAllMocks();
        getStorageType.mockResolvedValue('kv');
        clearAllNodeCaches.mockResolvedValue({ cleared: 1, failed: 0 });
        const created = createState();
        state = created.state;
        createAdapter.mockReturnValue(created.adapter);
        global.fetch = vi.fn(async () =>
            new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
        );
        handle = (await import('../../functions/modules/handlers/telegram-webhook-handler.js'))
            .handleTelegramWebhook;
    });

    async function send(text) {
        global.fetch.mockClear();
        const response = await handle(createRequest(messageUpdate(text)), { MISUB_KV: null });
        expect(response.status).toBe(200);
        return sentTexts().join('\n');
    }

    it('read commands each reply with cards and never leak internals in request body', async () => {
        for (const [command, expected] of [
            ['/menu', '主菜单'],
            ['/status', '订阅源'],
            ['/subs', '机场1'],
            ['/nodes', 'HK-Node'],
            ['/profiles', '自用'],
            ['/search HK', 'HK-Node'],
            ['/rules', '操作符链'],
            ['/settings', '设置'],
            ['/alerts', '预警'],
            ['/version', '版本'],
            ['/help', '帮助'],
            ['/whoami', 'Chat ID'],
            ['/blacklist', '黑名单'],
            ['/guestbook', '留言'],
            ['/logs', '日志'],
            ['/history', '刷新历史'],
        ]) {
            const text = await send(command);
            expect(text, command).toContain(expected);
            for (const call of telegramCalls()) {
                const raw = JSON.stringify(call.body || {});
                expect(raw).not.toContain('requestCache');
                expect(raw).not.toContain('bot-token-secret');
                expect(raw).not.toContain('secret-1');
            }
        }
    });

    it('12 subscriptions: page 1 has 6 blocks, next-page button edits to page 2', async () => {
        const text = await send('/subs');
        expect(text).toContain('6. ✅ 机场6');
        expect(text).not.toContain('机场7');
        await clickButton(handle, (b) => b.callback_data === 'opn:subs:2');
        const edited = telegramCalls().find((c) => c.method === 'editMessageText');
        expect(edited.body.text).toContain('7. ✅ 机场7');
        expect(edited.body.text).toContain('12. ✅ 机场12');
    });

    it('detail button opens detail card with spoiler link', async () => {
        await send('/subs');
        await clickButton(handle, (b) => b.callback_data.startsWith('opn:detail:sub:'));
        const text = sentTexts().join('\n');
        expect(text).toContain('<tg-spoiler>https://airport1.example/sub?token=secret-1</tg-spoiler>');
    });

    it('write command confirms first, executes after confirm, replies result', async () => {
        const confirmText = await send('/nodes disable 1');
        expect(confirmText).toContain('确认');
        expect(state.subscriptions.find((i) => i.id === 'node-1').enabled).toBe(true);
        await clickButton(handle, (b) => b.callback_data.startsWith('ops_c:'));
        expect(state.subscriptions.find((i) => i.id === 'node-1').enabled).toBe(false);
        expect(sentTexts().join('\n')).toContain('已停用');
    });

    it('cancel does not execute', async () => {
        await send('/nodes delete 1');
        await clickButton(handle, (b) => b.callback_data.startsWith('ops_x:'));
        expect(state.subscriptions.some((i) => i.id === 'node-1')).toBe(true);
    });

    it('rules toggle via command + confirm persists to settings', async () => {
        await send('/rules toggle 1');
        await clickButton(handle, (b) => b.callback_data.startsWith('ops_c:'));
        expect(state.settings.defaultOperators[0].enabled).toBe(false);
    });

    it('settings set via command + confirm persists', async () => {
        await send('/settings set FileName 新名字');
        await clickButton(handle, (b) => b.callback_data.startsWith('ops_c:'));
        expect(state.settings.FileName).toBe('新名字');
    });

    it('/sub link is spoilered, qr sends photo', async () => {
        const text = await send('/sub 1');
        expect(text).toContain('<tg-spoiler>https://misub.example/profile-token-secret/daily</tg-spoiler>');
        await send('/profiles qr 1');
        const photo = telegramCalls().find((c) => c.method === 'sendPhoto');
        expect(photo).toBeTruthy();
        expect(photo.form.get('photo')).toBeTruthy();
    });

    it('backup export sends document after confirm', async () => {
        await send('/backup');
        await clickButton(handle, (b) => b.callback_data.startsWith('ops_c:'));
        const doc = telegramCalls().find((c) => c.method === 'sendDocument');
        expect(doc).toBeTruthy();
        expect(doc.form.get('document').name).toMatch(/\.json$/);
    });

    it('/info shows masked host:port, never credential fragments', async () => {
        // 12 个订阅源 + HK-Node 在混排第 13 位
        const text = await send('/info 13');
        expect(text).toContain('服务器');
        expect(text).toContain('no***.example:443');
        expect(text).not.toContain('uuid-secret');
        expect(text).not.toContain('node.example:443');
    });

    it('/export sends a dated file plus summary card, no base64 dump in chat', async () => {
        const text = await send('/export');
        const doc = telegramCalls().find((c) => c.method === 'sendDocument');
        expect(doc).toBeTruthy();
        expect(doc.form.get('document').name).toMatch(
            /^misub-export-\d{8}-\d{6}-base64\.txt$/
        );
        expect(doc.form.get('caption')).toContain('Base64');
        expect(text).toContain('导出节点');
        expect(text).toContain('格式：Base64');
        expect(text).toContain('节点：13 个');
        // 聊天文本里不能出现节点链接/Base64 内容
        expect(text).not.toContain('uuid-secret');
        expect(text).not.toContain('airport1.example');
        const fileText = await doc.form.get('document').text();
        expect(fileText.length).toBeGreaterThan(20);
        expect(atob(fileText)).toContain('vless://');
    });

    it('/subs 1 opens detail, /subs page 2 paginates', async () => {
        const detail = await send('/subs 1');
        expect(detail).toContain('订阅源详情');
        const page2 = await send('/subs page 2');
        expect(page2).toContain('机场7');
        expect(page2).not.toContain('订阅源详情');
    });

    it('natural language without AI: status card, delete confirms', async () => {
        expect(await send('看看状态')).toContain('订阅源');
        const confirmText = await send('删除节点 HK-Node');
        expect(confirmText).toContain('确认');
        expect(state.subscriptions.some((i) => i.id === 'node-1')).toBe(true);
    });

    it('non-whitelisted user gets silence, wrong secret rejected', async () => {
        global.fetch.mockClear();
        const response = await handle(createRequest(messageUpdate('/status', 999, 999)), { MISUB_KV: null });
        expect(response.status).toBe(200);
        expect(telegramCalls()).toHaveLength(0);

        const bad = await handle(createRequest(messageUpdate('/status'), 'wrong'), { MISUB_KV: null });
        expect(bad.status).toBe(401);
    });

    it('HTML parse failure falls back to plain text instead of silence', async () => {
        let calls = 0;
        global.fetch = vi.fn(async () => {
            calls++;
            if (calls === 1) {
                return new Response(
                    JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }),
                    { status: 400 }
                );
            }
            return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
        });
        const text = await send('/status');
        expect(calls).toBeGreaterThanOrEqual(2);
        const bodies = telegramCalls().map((c) => c.body);
        expect(bodies[1].parse_mode).toBeUndefined();
        expect(bodies[1].text).not.toContain('<b>');
        expect(text).toBeTruthy();
    });

    it('unknown command and bad target give explicit errors', async () => {
        expect(await send('/nosuchcommand')).toContain('未知命令');
        expect(await send('/subs delete 不存在的东西')).toContain('❌');
        expect(await send('/settings set nosuch.path x')).toContain('❌');
    });

    it('menu navigation callbacks work (rules/settings/guestbook)', async () => {
        await send('/menu');
        await clickButton(handle, (b) => b.callback_data === 'opn:rules');
        expect(sentTexts().join('\n')).toContain('操作符链');
        await send('/menu');
        await clickButton(handle, (b) => b.callback_data === 'opn:settings');
        expect(sentTexts().join('\n')).toContain('设置');
    });
});
