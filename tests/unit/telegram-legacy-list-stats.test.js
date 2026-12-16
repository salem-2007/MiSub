import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 回归：旧指令 /list node|sub、/stats（菜单 cmd_stats）曾调用未定义的
 * handleListCommand / handleStatsCommand（1b43bf0 重构时删定义留调用点），
 * 点了直接 ReferenceError。这里走完整 webhook 入口覆盖命令、分组回调
 * （grp_）与分页回调（list_page_）往返，并断言新卡片规范：
 * 列表服务器地址强制 spoiler（spoilerSensitive=false 也不例外）、
 * 不露链接原文 / 原始 ID、标题不带 ** 原样。
 */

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
            // 故意关打码：列表场景仍须强制 spoiler
            telegramOps: {
                enabled: true,
                allowCommands: true,
                allowImport: true,
                spoilerSensitive: false,
            },
            telegram_push_config: {
                enabled: true,
                bot_token: 'bot-token-secret',
                webhook_secret: 'webhook-secret',
                allowed_user_ids: ['1'],
            },
        },
        subscriptions: [
            ...Array.from({ length: 8 }, (_, i) => ({
                id: `node_raw_hk_${i + 1}`,
                name: `HK节点${i + 1}`,
                url: `vless://uuid-secret-${i + 1}@hk0${i + 1}.example.com:443#HK${i + 1}`,
                enabled: true,
                group: '香港',
            })),
            {
                id: 'node_raw_jp_1',
                name: 'JP未分组节点1',
                url: 'vless://uuid-secret-jp1@jp01.example.com:443#JP1',
                enabled: true,
                group: '',
            },
            {
                id: 'node_raw_jp_2',
                name: 'JP未分组节点2',
                url: 'trojan://pass-secret-jp2@jp02.example.com:8443#JP2',
                enabled: false,
                group: '',
            },
            {
                id: 'node_raw_tokyo',
                name: '东京节点',
                url: 'vless://uuid-secret-tokyo@tokyo.example.com:443#Tokyo',
                enabled: true,
                group: '日本',
            },
            ...Array.from({ length: 7 }, (_, i) => ({
                id: `sub_raw_${i + 1}`,
                name: `机场${i + 1}`,
                url: `https://airport${i + 1}.example/sub?token=secret-sub-${i + 1}`,
                enabled: true,
                nodeCount: 10,
                group: i < 2 ? '常用' : '',
            })),
        ],
        profiles: [
            {
                id: 'p1',
                customId: 'daily',
                name: '自用',
                enabled: true,
                isPublic: false,
                subscriptions: ['sub_raw_1'],
                manualNodes: ['node_raw_hk_1'],
            },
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
        putAllSubscriptions: vi.fn(async (value) => {
            state.subscriptions = value;
            return true;
        }),
        getAllProfiles: vi.fn(async () => state.profiles),
        putAllProfiles: vi.fn(async (value) => {
            state.profiles = value;
            return true;
        }),
    };
    return { state, adapter };
}

function createRequest(update) {
    return new Request('https://misub.example/api/telegram/webhook', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': 'webhook-secret',
        },
        body: JSON.stringify(update),
    });
}

function telegramCalls() {
    return global.fetch.mock.calls
        .filter(([url]) => String(url).includes('api.telegram.org'))
        .map(([url, init]) => ({
            method: String(url).split('/').pop(),
            body: init?.body ? JSON.parse(init.body) : {},
        }));
}

function sentBodies() {
    return telegramCalls()
        .filter((c) => ['sendMessage', 'editMessageText'].includes(c.method))
        .map((c) => c.body);
}

function sentText() {
    return sentBodies()
        .map((b) => b.text || '')
        .join('\n');
}

function allButtons() {
    return sentBodies().flatMap((b) => b.reply_markup?.inline_keyboard?.flat() || []);
}

/** 回复（正文+按钮）不得露链接原文、原始 ID、凭据与 ** 原样标题。 */
function expectNoLeaks() {
    const raw = JSON.stringify(sentBodies());
    for (const leak of [
        'vless://',
        'trojan://',
        'uuid-secret',
        'pass-secret',
        'token=secret',
        'secret-sub-',
        'node_raw_',
        'sub_raw_',
        'airport1.example',
        '**',
        'handleListCommand is not defined',
        'handleStatsCommand is not defined',
        '获取列表失败',
        '获取统计失败',
    ]) {
        expect(raw, `不应包含 ${leak}`).not.toContain(leak);
    }
}

describe('legacy /list & /stats (handleListCommand / handleStatsCommand)', () => {
    let handle;

    beforeEach(async () => {
        vi.resetModules();
        vi.clearAllMocks();
        getStorageType.mockResolvedValue('kv');
        clearAllNodeCaches.mockResolvedValue({ cleared: 1, failed: 0 });
        createAdapter.mockReturnValue(createState().adapter);
        global.fetch = vi.fn(
            async () =>
                new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
                    status: 200,
                })
        );
        handle = (await import('../../functions/modules/handlers/telegram-webhook-handler.js'))
            .handleTelegramWebhook;
    });

    async function send(text) {
        global.fetch.mockClear();
        const response = await handle(
            createRequest({ message: { text, chat: { id: 1 }, from: { id: 1 } } }),
            { MISUB_KV: null }
        );
        expect(response.status).toBe(200);
        return sentText();
    }

    async function click(data) {
        global.fetch.mockClear();
        const response = await handle(
            createRequest({
                callback_query: {
                    id: `cb-${data}`,
                    data,
                    from: { id: 1 },
                    message: { message_id: 42, chat: { id: 1 } },
                },
            }),
            { MISUB_KV: null }
        );
        expect(response.status).toBe(200);
        return sentText();
    }

    it('/list node: 卡片列表 + 强制 spoiler + 分页按钮', async () => {
        const text = await send('/list node');
        expect(text).toContain('手动节点');
        expect(text).toContain('共 11 个');
        expect(text).toContain('HK节点1');
        expect(text).toContain('HK节点6');
        expect(text).not.toContain('HK节点7');
        expect(text).not.toContain('机场1');
        // spoilerSensitive=false 时列表仍强制打码
        expect(text).toContain('<tg-spoiler>hk01.example.com:443</tg-spoiler>');
        expect(allButtons().map((b) => b.callback_data)).toContain('list_page_node_1_all');
        expect(allButtons().map((b) => b.callback_data)).toContain('node_action_node_0');
        expectNoLeaks();
    });

    it('/list sub: 只列机场订阅，不露订阅链接', async () => {
        const text = await send('/list sub');
        expect(text).toContain('订阅源');
        expect(text).toContain('共 7 个');
        expect(text).toContain('机场1');
        expect(text).toContain('机场6');
        expect(text).not.toContain('机场7');
        expect(text).not.toContain('HK节点1');
        expect(allButtons().map((b) => b.callback_data)).toContain('list_page_sub_1_all');
        expect(allButtons().map((b) => b.callback_data)).toContain('node_action_sub_0');
        expectNoLeaks();
    });

    it('/stats 与菜单 cmd_stats: 状态卡片 + 协议分布', async () => {
        const byCommand = await send('/stats');
        expect(byCommand).toContain('订阅源');
        expect(byCommand).toContain('7');
        expectNoLeaks();

        const byCallback = await click('cmd_stats');
        expect(byCallback).toContain('MiSub 状态概览');
        expect(byCallback).toContain('订阅源：7');
        expect(byCallback).toContain('手动节点：11');
        expect(byCallback).toContain('节点协议分布');
        expect(byCallback).toContain('VLESS：10');
        expect(byCallback).toContain('TROJAN：1');
        expectNoLeaks();
    });

    it('分页回调 list_page_node_1_all 编辑原消息到第 2 页', async () => {
        await send('/list node');
        const next = allButtons().find((b) => b.callback_data === 'list_page_node_1_all');
        expect(next).toBeTruthy();

        const text = await click(next.callback_data);
        const edited = telegramCalls().find((c) => c.method === 'editMessageText');
        expect(edited, '分页应编辑原消息').toBeTruthy();
        expect(edited.body.message_id).toBe(42);
        expect(text).toContain('7. ✅ HK节点7');
        expect(text).toContain('东京节点');
        expect(text).toContain('2/2');
        expect(allButtons().map((b) => b.callback_data)).toContain('list_page_node_0_all');
        expectNoLeaks();
    });

    it('分组过滤 grp_node_g0 + 分组内分页往返，详情序号映射回类型内序号', async () => {
        // 香港组 8 项，按数量降序是 g0
        const page1 = await click('grp_node_g0');
        expect(page1).toContain('分组 香港');
        expect(page1).toContain('共 8 个');
        expect(page1).toContain('HK节点1');
        expect(page1).not.toContain('JP未分组节点1');
        expect(page1).not.toContain('东京节点');
        expect(allButtons().map((b) => b.callback_data)).toContain('list_page_node_1_g0');
        expectNoLeaks();

        const page2 = await click('list_page_node_1_g0');
        expect(page2).toContain('分组 香港');
        expect(page2).toContain('HK节点7');
        expect(page2).toContain('HK节点8');
        expect(page2).not.toContain('JP未分组节点1');
        // 编号 7 的详情按钮须指向节点池第 7 项（下标 6），不是分组内下标
        const detail = allButtons().find((b) => b.text === '7');
        expect(detail.callback_data).toBe('node_action_node_6');
        expectNoLeaks();
    });

    it('未分组过滤 grp_node___none__ 与分页 none 编码', async () => {
        const text = await click('grp_node___none__');
        expect(text).toContain('未分组');
        expect(text).toContain('共 2 个');
        expect(text).toContain('JP未分组节点1');
        expect(text).toContain('JP未分组节点2');
        expect(text).not.toContain('HK节点1');
        expectNoLeaks();
    });

    it('混合列表 list_page_all_* 分页与分组编码往返', async () => {
        const page1 = await click('list_page_all_0_all');
        expect(page1).toContain('全部列表');
        expect(page1).toContain('共 18 个');
        expect(allButtons().map((b) => b.callback_data)).toContain('list_page_all_1_all');
        expectNoLeaks();

        const page2 = await click('list_page_all_1_all');
        expect(page2).toContain('HK节点7');
        expect(page2).toContain('机场1');
        expectNoLeaks();

        // all 口径下 g0 仍是香港组（8 项），第 2 页只剩 HK节点7/8
        const grouped = await click('list_page_all_1_g0');
        expect(grouped).toContain('分组 香港');
        expect(grouped).toContain('HK节点7');
        expect(grouped).not.toContain('机场1');
        expectNoLeaks();
    });
});
