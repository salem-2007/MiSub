import { describe, expect, it, vi } from 'vitest';
import {
    buildAiConfigResult,
    consumePendingAction,
    consumeSettingInput,
    executeWriteTool,
    handleOpsCommand,
    handleOpsNav,
    operatorSummary,
    parseOpsCommand,
    rulesResult,
    settingDetailResult,
    settingsResult,
} from '../../functions/modules/telegram-ops.js';
import { markdownToTelegramHtml } from '../../functions/modules/telegram-cards.js';

function createCtx(overrides = {}) {
    const store = new Map();
    const ctx = {
        env: {},
        settings: {
            FileName: 'MiSub',
            ruleLevel: 'full',
            telegramOps: { enabled: true, allowCommands: true, allowImport: true, spoilerSensitive: true },
            aiOps: { enabled: true, baseUrl: 'https://api.example/v1', apiKey: 'sk-secret-1234', model: 'm1', headers: { 'X-Custom': 'yes' } },
            nodeInspection: {
                enabled: true,
                concurrency: 5,
                timeoutMs: 8000,
                ipIntel: { primary: 'ipapi.is', fallback: 'ipinfo', ipapiIsApiKey: 'key-abcd' },
                blacklist: { autoExcludeEnabled: true, hideUnavailable: true, defaultRefreshPolicy: 'keep-excluded' },
            },
            defaultOperators: [
                {
                    id: 'op1', type: 'filter', enabled: true,
                    params: {
                        include: { enabled: false, rules: [] },
                        exclude: { enabled: true, rules: [{ pattern: '过期' }, { pattern: '测试' }] },
                        protocols: { enabled: true, values: ['vless', 'ss'] },
                        regions: { enabled: true, values: ['香港', '日本'] },
                    },
                },
                { id: 'op2', type: 'sort', enabled: true, params: { keys: [{ key: 'region', order: 'asc' }, { key: 'name', order: 'desc' }] } },
                { id: 'op3', type: 'dedup', enabled: false, params: { mode: 'serverPort', includeProtocol: true } },
            ],
        },
        chatId: 111,
        userId: 111,
        origin: 'https://misub.example',
        subscriptions: [],
        profiles: [],
        adapter: {
            get: vi.fn(async (key) => store.get(key) ?? null),
            put: vi.fn(async (key, value) => store.set(key, value)),
            delete: vi.fn(async (key) => store.delete(key)),
        },
        audit: vi.fn(async () => {}),
        persistSettings: vi.fn(async (s) => { ctx.settings = s; }),
        clearCaches: vi.fn(async () => {}),
        fetchImpl: vi.fn(async () => ({
            ok: true,
            json: async () => ({ data: [{ id: 'm1' }, { id: 'm2' }] }),
        })),
        ...overrides,
    };
    ctx.store = store;
    return ctx;
}

async function confirm(ctx, pending) {
    const consumed = await consumePendingAction(ctx, pending.pendingToken);
    expect(consumed.ok).toBe(true);
    return executeWriteTool(ctx, consumed.record.action, consumed.record.args);
}

const callbacks = (result) => result.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
const buttonTexts = (result) => result.reply_markup.inline_keyboard.flat().map((b) => b.text);

describe('settings cards (button UI)', () => {
    it('inspect section: Chinese, paginated 7, no raw paths or command hints', () => {
        const ctx = createCtx();
        const page1 = settingsResult(ctx, 'inspect', 1);
        expect(page1.text).toContain('入口 IP 检测');
        expect(page1.text).toContain('✅ 已开启');
        expect(page1.text).not.toContain('nodeInspection');
        expect(page1.text).not.toContain('/settings');
        expect(page1.text).not.toContain('[object Object]');
        expect(page1.text).not.toContain('undefined');
        expect(callbacks(page1)).toContain('opn:settings:inspect:2');
        expect(callbacks(page1).filter((c) => c.startsWith('opn:set-item:'))).toHaveLength(7);
        const page3 = settingsResult(ctx, 'inspect', 3);
        expect(page3.text).toContain('黑名单刷新策略');
        expect(page3.text).toContain('保持排除');
        expect(page3.text).not.toContain('keep-excluded');
    });

    it('bool detail toggles via button + confirm persists', async () => {
        const ctx = createCtx();
        const list = settingsResult(ctx, 'inspect', 1);
        const itemCallback = callbacks(list)[0];
        const detail = await handleOpsNav(ctx, itemCallback);
        expect(detail.text).toContain('入口 IP 检测');
        expect(buttonTexts(detail).some((t) => t.includes('关闭'))).toBe(true);
        const off = callbacks(detail).find((c) => c.endsWith(':off'));
        const pending = await handleOpsNav(ctx, off);
        expect(pending.text).toContain('入口 IP 检测');
        expect(pending.text).not.toContain('nodeInspection');
        await confirm(ctx, pending);
        expect(ctx.settings.nodeInspection.enabled).toBe(false);
    });

    it('enum detail shows Chinese options and selects via button', async () => {
        const ctx = createCtx();
        const basic = settingsResult(ctx, 'basic', 1);
        expect(basic.text).toContain('完整');
        expect(basic.text).not.toContain('full');
        const detail = settingDetailResult(ctx, callbacks(basic)[1].split(':').at(-1));
        expect(buttonTexts(detail).join(' ')).toContain('标准');
        const pending = await handleOpsNav(ctx, callbacks(detail)[2]);
        await confirm(ctx, pending);
        expect(ctx.settings.ruleLevel).toBe('std');
    });

    it('int detail presets + custom reply input', async () => {
        const ctx = createCtx();
        const list = settingsResult(ctx, 'inspect', 1);
        const concurrency = callbacks(list)[2];
        const detail = await handleOpsNav(ctx, concurrency);
        expect(buttonTexts(detail).join(' ')).toContain('10');
        const pending = await handleOpsNav(ctx, callbacks(detail).at(-3));
        expect(pending.text).toContain('请回复');
        const confirmPending = await consumeSettingInput(ctx, '7');
        await confirm(ctx, confirmPending);
        expect(ctx.settings.nodeInspection.concurrency).toBe(7);
    });

    it('secret item masked, reply input sets it, summary masked', async () => {
        const ctx = createCtx();
        const page2 = settingsResult(ctx, 'inspect', 2);
        expect(page2.text).not.toContain('key-abcd');
        expect(page2.text).toContain('••••abcd');
        const keyButton = page2.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('ipapi.is 密钥'));
        const keyItem = keyButton.callback_data;
        const detail = await handleOpsNav(ctx, keyItem);
        const input = await handleOpsNav(ctx, callbacks(detail)[0]);
        expect(input.text).toContain('回复');
        const pending = await consumeSettingInput(ctx, 'new-key-wxyz');
        expect(pending.text).not.toContain('new-key-wxyz');
        await confirm(ctx, pending);
        expect(ctx.settings.nodeInspection.ipIntel.ipapiIsApiKey).toBe('new-key-wxyz');
    });

    it('all sections render without raw paths/objects/undefined', () => {
        const ctx = createCtx();
        for (const section of ['basic', 'public', 'convert', 'notify', 'telegram', 'ai', 'inspect']) {
            for (let page = 1; page <= 3; page++) {
                const result = settingsResult(ctx, section, page);
                expect(result.text).not.toMatch(/nodeInspection\.|telegramOps\.|aiOps\.|guestbook\.|customPage\.|subconverter\.|clashEnhance\.|announcement\.|defaultPrefixSettings\./);
                expect(result.text).not.toContain('[object Object]');
                expect(result.text).not.toContain('undefined');
                expect(result.text).not.toContain('/settings set');
                for (const cb of callbacks(result)) {
                    expect(new TextEncoder().encode(cb).length).toBeLessThanOrEqual(64);
                }
            }
        }
    });
});

describe('rules card humanized', () => {
    it('filter object rules serialize to keywords/protocol/region', () => {
        const ctx = createCtx();
        const summary = operatorSummary(ctx.settings.defaultOperators[0]);
        expect(summary).toContain('排除关键词：过期、测试');
        expect(summary).toContain('协议：VLESS、Shadowsocks');
        expect(summary).toContain('地区：香港、日本');
        expect(summary).not.toContain('[object Object]');
        expect(operatorSummary(ctx.settings.defaultOperators[1])).toBe('按 地区升序 → 名称降序');
    });

    it('rules card: Chinese level, per-op buttons, move/delete via confirm', async () => {
        const ctx = createCtx();
        const cardResult = rulesResult(ctx, 'global');
        expect(cardResult.text).toContain('完整');
        expect(cardResult.text).not.toContain('full');
        expect(cardResult.text).not.toContain('region asc');
        expect(cardResult.text).not.toContain('[object Object]');
        expect(cardResult.text).not.toContain('/rules ');
        const cbs = callbacks(cardResult);
        expect(cbs.some((c) => c.startsWith('opn:rules-toggle:'))).toBe(true);
        expect(cbs.some((c) => c.startsWith('opn:rules-move:') && c.endsWith(':down'))).toBe(true);
        expect(cbs.some((c) => c.startsWith('opn:rules-del:'))).toBe(true);
        const pending = await handleOpsNav(ctx, cbs.find((c) => c.startsWith('opn:rules-move:') && c.endsWith(':down')));
        await confirm(ctx, pending);
        expect(ctx.settings.defaultOperators[0].type).toBe('sort');
        const delPending = await handleOpsNav(ctx, 'opn:rules-del:global:1');
        await confirm(ctx, delPending);
        expect(ctx.settings.defaultOperators).toHaveLength(2);
    });
});

describe('AI card + markdown', () => {
    it('markdown converts bold/list/code/link and escapes html', () => {
        const html = markdownToTelegramHtml('# 标题\n**粗体** 与 *斜体* `**code**`\n- 第一\n- 第二\n[链接](https://example.com)\n<script>alert(1)</script>');
        expect(html).toContain('<b>标题</b>');
        expect(html).toContain('<b>粗体</b>');
        expect(html).toContain('<i>斜体</i>');
        expect(html).toContain('<code>**code**</code>');
        expect(html).toContain('• 第一');
        expect(html).toContain('<a href="https://example.com">链接</a>');
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('**粗体**');
    });

    it('AI config card is buttons only, no command tail', () => {
        const ctx = createCtx();
        const result = buildAiConfigResult(ctx);
        expect(result.text).not.toContain('/ai ');
        expect(result.text).not.toContain('sk-secret-1234');
        const texts = buttonTexts(result).join(' ');
        for (const label of ['改接口地址', '改密钥', '换模型', '请求头', '测试连接']) {
            expect(texts).toContain(label);
        }
    });

    it('AI input flow: change key via reply, header add/delete, model select', async () => {
        const ctx = createCtx();
        await handleOpsNav(ctx, 'opn:ai-input:key');
        const pending = await consumeSettingInput(ctx, 'sk-new-9999');
        expect(pending.text).not.toContain('sk-new-9999');
        await confirm(ctx, pending);
        expect(ctx.settings.aiOps.apiKey).toBe('sk-new-9999');

        await handleOpsNav(ctx, 'opn:ai-header-add');
        const headerPending = await consumeSettingInput(ctx, 'X-Extra: abc');
        await confirm(ctx, headerPending);
        expect(ctx.settings.aiOps.headers['X-Extra']).toBe('abc');

        const headers = await handleOpsNav(ctx, 'opn:ai-headers');
        expect(headers.text).toContain('X-Custom');
        const delPending = await handleOpsNav(ctx, callbacks(headers)[0]);
        await confirm(ctx, delPending);
        expect(ctx.settings.aiOps.headers['X-Custom']).toBeUndefined();

        const models = await handleOpsNav(ctx, 'opn:ai-models');
        expect(buttonTexts(models).join(' ')).toContain('m2');
        const modelPending = await handleOpsNav(ctx, callbacks(models).find((c) => c === 'opn:ai-model:1'));
        await confirm(ctx, modelPending);
        expect(ctx.settings.aiOps.model).toBe('m2');
    });

    it('/ai command returns button card', async () => {
        const ctx = createCtx();
        const result = await handleOpsCommand(ctx, parseOpsCommand('/ai'));
        expect(result.reply_markup).toBeTruthy();
        expect(result.text).not.toContain('/ai set');
    });
});
