import { describe, expect, it, vi } from 'vitest';
import {
    resolveTelegramOpsConfig,
    resolveAiOpsConfig,
    isAdminOperator,
    classifyAddInput,
    parseOpsCommand,
    handleOpsCommand,
    handleAiOpsMessage,
    requestWriteTool,
    executeWriteTool,
    consumePendingAction,
    cancelPendingAction,
    buildAuditEntry,
    redactForAudit,
    maskLinksForAi,
    buildAiContext,
} from '../../functions/modules/telegram-ops.js';

const SUB_URL = 'https://airport.example/sub?token=super-secret-token';
const NODE_URL = 'vless://uuid-secret@node.example:443#HK-Node';

function createCtx(overrides = {}) {
    const store = new Map();
    const audits = [];
    const ctx = {
        env: {},
        settings: {},
        chatId: 111,
        userId: 111,
        subscriptions: [
            {
                id: 'sub-1',
                name: '机场A',
                url: SUB_URL,
                enabled: true,
                nodeCount: 42,
                lastUpdate: '2026-12-15T00:00:00.000Z',
                userInfo: {
                    upload: 10 * 1024 ** 3,
                    download: 40 * 1024 ** 3,
                    total: 100 * 1024 ** 3,
                    expire: Math.floor(Date.now() / 1000) + 3 * 86400,
                },
            },
            { id: 'node-1', name: 'HK-Node', url: NODE_URL, enabled: true },
        ],
        profiles: [
            {
                id: 'p1',
                name: '自用',
                enabled: true,
                subscriptions: ['sub-1'],
                manualNodes: ['node-1'],
            },
        ],
        adapter: {
            get: vi.fn(async (key) => store.get(key) ?? null),
            put: vi.fn(async (key, value) => store.set(key, value)),
            delete: vi.fn(async (key) => store.delete(key)),
        },
        audit: vi.fn(async (entry) => audits.push(entry)),
        persistSubscriptions: vi.fn(async () => {}),
        persistProfiles: vi.fn(async () => {}),
        clearCaches: vi.fn(async () => {}),
        ...overrides,
    };
    ctx.audits = audits;
    ctx.store = store;
    return ctx;
}

describe('telegram ops config & whitelist', () => {
    it('falls back to notification ChatID and legacy allowed users when admin list empty', () => {
        const config = resolveTelegramOpsConfig(
            {
                BotToken: 'bot-token',
                ChatID: '111',
                telegram_push_config: { allowed_user_ids: ['222'] },
            },
            {}
        );
        expect(config.botToken).toBe('bot-token');
        expect(config.adminChatIds).toEqual(['111', '222']);
        expect(config.adminChatIdsSource).toBe('fallback');
        expect(isAdminOperator({ chatId: 111, userId: 111 }, config)).toBe(true);
        expect(isAdminOperator({ chatId: 999, userId: 999 }, config)).toBe(false);
    });

    it('explicit telegramAdminChatIds wins; group members who are not admins are rejected', () => {
        const config = resolveTelegramOpsConfig(
            { ChatID: '111', telegramAdminChatIds: ['-100123', '111'] },
            {}
        );
        expect(config.adminChatIds).toEqual(['-100123', '111']);
        expect(isAdminOperator({ chatId: -100123, userId: 111 }, config)).toBe(true);
        expect(isAdminOperator({ chatId: -100123, userId: 555 }, config)).toBe(false);
        expect(isAdminOperator({ chatId: 111, userId: 111 }, config)).toBe(true);
    });

    it('env AI config wins over settings and is considered enabled', () => {
        const ai = resolveAiOpsConfig(
            {
                aiOps: {
                    enabled: false,
                    baseUrl: 'https://a.example/v1',
                    apiKey: 'k1',
                    model: 'm1',
                },
            },
            { AI_OPS_BASE_URL: 'https://b.example/v1', AI_OPS_API_KEY: 'k2', AI_OPS_MODEL: 'm2' }
        );
        expect(ai).toMatchObject({ enabled: true, configured: true, source: 'env', model: 'm2' });
    });
});

describe('command parsing & add classification', () => {
    it('parses ops commands and keeps /add argument intact', () => {
        expect(parseOpsCommand('/status')).toMatchObject({ command: '/status' });
        expect(parseOpsCommand('/subs 2')).toMatchObject({ command: '/subs', args: ['2'] });
        expect(parseOpsCommand(`/add ${SUB_URL}`)).toMatchObject({
            command: '/add',
            argText: SUB_URL,
        });
        expect(parseOpsCommand('/list')).toBeNull();
        expect(parseOpsCommand('hello')).toBeNull();
    });

    it('classifies subscription vs node vs mixed', () => {
        expect(classifyAddInput(SUB_URL).kind).toBe('subscription');
        expect(classifyAddInput(NODE_URL).kind).toBe('node');
        expect(classifyAddInput(`${SUB_URL}\n${NODE_URL}`).kind).toBe('mixed');
        expect(classifyAddInput('随便聊聊').kind).toBe('unknown');
    });

    it('/status /subs /nodes /profiles render without leaking links', async () => {
        const ctx = createCtx();
        const status = await handleOpsCommand(ctx, parseOpsCommand('/status'));
        expect(status.text).toContain('订阅源：1');
        expect(status.text).toContain('手动节点：1');
        expect(status.text).toContain('订阅组：1');
        const subs = await handleOpsCommand(ctx, parseOpsCommand('/subs'));
        expect(subs.text).toContain('机场A');
        expect(subs.text).toContain('50%');
        expect(subs.text).not.toContain('super-secret-token');
        const nodes = await handleOpsCommand(ctx, parseOpsCommand('/nodes'));
        expect(nodes.text).toContain('HK-Node');
        expect(nodes.text).not.toContain('uuid-secret');
        const profiles = await handleOpsCommand(ctx, parseOpsCommand('/profiles'));
        expect(profiles.text).toContain('自用');
    });

    it('/add only creates a confirmation, does not add before confirm', async () => {
        const ctx = createCtx();
        const result = await handleOpsCommand(
            ctx,
            parseOpsCommand('/add https://new.example/sub?token=abc')
        );
        expect(result.reply_markup.inline_keyboard.flat()).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ callback_data: expect.stringMatching(/^ops_c:/) }),
                expect.objectContaining({ callback_data: expect.stringMatching(/^ops_x:/) }),
            ])
        );
        expect(ctx.subscriptions).toHaveLength(2);
        expect(result.text).not.toContain('token=abc');
    });
});

describe('write confirmation flow', () => {
    it('cancel does not execute; confirm executes once and replay is rejected', async () => {
        const ctx = createCtx();
        const pending = await requestWriteTool(ctx, 'delete_item', { target: '机场A' });
        const token = pending.pendingToken;
        const cancelled = await cancelPendingAction(ctx, token);
        expect(cancelled.ok).toBe(true);
        expect(ctx.subscriptions).toHaveLength(2);
        // 取消后再确认同一令牌：已消费，拒绝
        expect((await consumePendingAction(ctx, token)).ok).toBe(false);

        const pending2 = await requestWriteTool(ctx, 'delete_item', { target: '机场A' });
        const consumed = await consumePendingAction(ctx, pending2.pendingToken);
        expect(consumed.ok).toBe(true);
        const result = await executeWriteTool(ctx, consumed.record.action, consumed.record.args);
        expect(result.text).toContain('已删除 1 项');
        expect(ctx.subscriptions).toHaveLength(1);
        expect(ctx.profiles[0].subscriptions).toEqual([]);
        // 重放同一确认令牌被拒绝
        expect((await consumePendingAction(ctx, pending2.pendingToken)).ok).toBe(false);
    });

    it('forged callback from another operator/chat is rejected and not executed', async () => {
        const ctx = createCtx();
        const pending = await requestWriteTool(ctx, 'delete_item', { target: '机场A' });
        const attackerCtx = { ...ctx, chatId: 999, userId: 999 };
        const forged = await consumePendingAction(attackerCtx, pending.pendingToken);
        expect(forged.ok).toBe(false);
        expect(ctx.subscriptions).toHaveLength(2);
        expect((await consumePendingAction(ctx, 'deadbeefdeadbeef')).ok).toBe(false);
        expect((await consumePendingAction(ctx, 'not-a-token')).ok).toBe(false);
    });

    it('expired confirmation is rejected', async () => {
        let now = 1_000_000;
        const ctx = createCtx({ now: () => now });
        const pending = await requestWriteTool(ctx, 'refresh_subscriptions', { target: '' });
        now += 6 * 60 * 1000;
        const consumed = await consumePendingAction(ctx, pending.pendingToken);
        expect(consumed.ok).toBe(false);
        expect(consumed.reason).toContain('超时');
    });
});

describe('AI ops layer', () => {
    it('本地意图在未配置 AI 时也能答常用问题，识别不了才降级提示', async () => {
        const ctx = createCtx();
        const expiring = await handleAiOpsMessage(ctx, '哪个订阅快到期');
        expect(expiring.text).toContain('机场A');
        const unknown = await handleAiOpsMessage(ctx, '帮我写首诗');
        expect(unknown.text).toContain('尚未配置 AI');
        expect(unknown.text).toContain('菜单按钮');
    });

    it('masks links before sending to AI and restores them locally for add tool', async () => {
        const { masked, links } = maskLinksForAi(`把这个加进去 ${SUB_URL}`);
        expect(masked).not.toContain('super-secret-token');
        expect(masked).toContain('{{LINK_1}}');
        expect(links).toEqual([SUB_URL]);
        const context = JSON.stringify(buildAiContext(createCtx()));
        expect(context).not.toContain('super-secret-token');
        expect(context).not.toContain('uuid-secret');
        expect(context).toContain('机场A');
    });

    it('AI tool call for a write op still goes through confirmation', async () => {
        const fetchImpl = vi.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            // 发给 AI 的内容不得含链接全文与 key 之外的凭据
            expect(JSON.stringify(body.messages)).not.toContain('super-secret-token');
            expect(init.headers.Authorization).toBe('Bearer ai-key');
            return new Response(
                JSON.stringify({
                    choices: [
                        {
                            message: {
                                tool_calls: [
                                    {
                                        function: {
                                            name: 'add_items',
                                            arguments: JSON.stringify({ links: ['{{LINK_1}}'] }),
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
        });
        const ctx = createCtx({
            settings: {
                aiOps: {
                    enabled: true,
                    baseUrl: 'https://ai.example/v1',
                    apiKey: 'ai-key',
                    model: 'test-model',
                },
            },
            fetchImpl,
        });
        const result = await handleAiOpsMessage(
            ctx,
            '把这个链接加进去 https://new.example/sub?token=super-secret-token'
        );
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        // 未确认不执行
        expect(ctx.subscriptions).toHaveLength(2);
        expect(result.reply_markup).toBeTruthy();
        const token = result.reply_markup.inline_keyboard
            .flat()
            .find((b) => b.callback_data.startsWith('ops_c:'))
            .callback_data.slice('ops_c:'.length);
        const consumed = await consumePendingAction(ctx, token);
        expect(consumed.ok).toBe(true);
        await executeWriteTool(ctx, consumed.record.action, consumed.record.args);
        expect(ctx.subscriptions).toHaveLength(3);
        expect(ctx.subscriptions[0].url).toContain('new.example');
    });

    it('AI read tool executes directly; JSON intent fallback works without tools support', async () => {
        let call = 0;
        const fetchImpl = vi.fn(async () => {
            call++;
            if (call === 1) {
                return new Response(
                    JSON.stringify({ error: { message: 'tools are not supported' } }),
                    { status: 400 }
                );
            }
            return new Response(
                JSON.stringify({
                    choices: [
                        {
                            message: {
                                content: '{"tool":"get_expiring_subscriptions","args":{"days":7}}',
                            },
                        },
                    ],
                }),
                { status: 200 }
            );
        });
        const ctx = createCtx({
            settings: {
                aiOps: { enabled: true, baseUrl: 'https://ai.example/v1', apiKey: 'k', model: 'm' },
            },
            fetchImpl,
        });
        const result = await handleAiOpsMessage(ctx, '哪个订阅快到期');
        expect(result.text).toContain('机场A');
        expect(result.text).not.toContain('super-secret-token');
    });

    it('AI errors degrade with a hint to use commands', async () => {
        const ctx = createCtx({
            settings: {
                aiOps: { enabled: true, baseUrl: 'https://ai.example/v1', apiKey: 'k', model: 'm' },
            },
            fetchImpl: vi.fn(async () => new Response('oops', { status: 500 })),
        });
        const result = await handleAiOpsMessage(ctx, '看看状态');
        expect(result.text).toContain('菜单按钮');
    });
});

describe('audit redaction', () => {
    it('audit entries never contain tokens, links or keys', () => {
        const entry = buildAuditEntry({
            action: 'add',
            chatId: 111,
            userId: 111,
            detail: {
                url: SUB_URL,
                apiKey: 'ai-key',
                summary: `added ${SUB_URL} with Bearer abcdefghijklmnop`,
                count: 1,
            },
        });
        const serialized = JSON.stringify(entry);
        expect(serialized).not.toContain('super-secret-token');
        expect(serialized).not.toContain('ai-key');
        expect(redactForAudit({ token: 'x', name: '机场A' })).toEqual({
            token: '[REDACTED]',
            name: '机场A',
        });
    });
});

import { handleAiCommand, buildAiConfigText, normalizeAiHeaders } from '../../functions/modules/telegram-ops.js';

describe('/ai 配置管理', () => {
    it('查看配置掩码 Key 与敏感头', () => {
        const text = buildAiConfigText({ aiOps: { enabled: true, baseUrl: 'https://api.example/v1', apiKey: 'sk-secret-1234', model: 'm1', headers: { 'X-Api-Key': 'hdr-secret-9876', 'User-Agent': 'MiSub' } } }, {});
        expect(text).toContain('••••1234');
        expect(text).not.toContain('sk-secret');
        expect(text).toContain('自定义请求头：2 个');
        expect(text).not.toContain('hdr-secret');
    });
    it('normalizeAiHeaders 过滤系统头与非法名', () => {
        expect(normalizeAiHeaders({ Authorization: 'x', 'Bad Name': 'y', 'X-Ok': 'z' })).toEqual({ 'X-Ok': 'z' });
    });
    it('set model 走二次确认并持久化', async () => {
        const ctx = createCtx({ settings: { aiOps: { enabled: true, baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'old', headers: {} } } });
        let saved = null;
        ctx.persistSettings = async (s) => { saved = s; };
        const pending = await handleAiCommand(ctx, 'set model new-model');
        expect(pending.reply_markup).toBeTruthy();
        const consumed = await consumePendingAction(ctx, pending.pendingToken);
        expect(consumed.ok).toBe(true);
        await executeWriteTool(ctx, consumed.record.action, consumed.record.args);
        expect(saved.aiOps.model).toBe('new-model');
    });
    it('环境变量优先时拒绝修改', async () => {
        const ctx = createCtx({ env: { AI_OPS_BASE_URL: 'https://env.example/v1', AI_OPS_API_KEY: 'k', AI_OPS_MODEL: 'm' } });
        const res = await handleAiCommand(ctx, 'set model x');
        expect(res.text).toContain('环境变量');
        expect(res.reply_markup).toBeUndefined();
    });
    it('/ai models 调 /v1/models 并带自定义头', async () => {
        let seenHeaders = null;
        const ctx = createCtx({
            settings: { aiOps: { enabled: true, baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'm1', headers: { 'X-Custom': 'yes' } } },
            fetchImpl: async (url, opts) => { seenHeaders = opts.headers; expect(url).toBe('https://api.example/v1/models'); return { ok: true, json: async () => ({ data: [{ id: 'm1' }, { id: 'm2' }] }) }; },
        });
        const res = await handleAiCommand(ctx, 'models');
        expect(res.reply_markup.inline_keyboard.flat().map((b) => b.text).join(' ')).toContain('m2');
        expect(seenHeaders['X-Custom']).toBe('yes');
        expect(seenHeaders.Authorization).toBe('Bearer k');
    });
});
