import { describe, expect, it } from 'vitest';
import {
    CARD_DIVIDER,
    CARD_PAGE_SIZE,
    card,
    esc,
    foldable,
    joinBlocks,
    kv,
    listBlock,
    numberButtons,
    paginateList,
    paginationRow,
    spoiler,
    splitTelegramText,
    stripHtml,
    trafficBar,
} from '../../functions/modules/telegram-cards.js';
import { buildQrPng } from '../../functions/modules/telegram-qr.js';

describe('telegram cards', () => {
    it('card has title, divider, body and footer', () => {
        const text = card('📡 <b>订阅源</b>', '正文', '第 1/2 页');
        expect(text).toContain('📡 <b>订阅源</b>');
        expect(text).toContain(CARD_DIVIDER);
        expect(text).toContain('正文');
        expect(text.endsWith('第 1/2 页')).toBe(true);
    });

    it('esc escapes html special chars', () => {
        expect(esc('<b>&"x"</b>')).toBe('&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;');
    });

    it('spoiler wraps escaped content when enabled, code when disabled', () => {
        expect(spoiler('https://a.example/sub?t=<x>', true)).toBe(
            '<tg-spoiler>https://a.example/sub?t=&lt;x&gt;</tg-spoiler>'
        );
        expect(spoiler('https://a.example/sub?t=<x>', false)).toBe(
            '<code>https://a.example/sub?t=&lt;x&gt;</code>'
        );
        expect(spoiler('', true)).toBe('');
    });

    it('kv aligns label and value, escapes value by default', () => {
        expect(kv('名称', '<机场>')).toBe('名称：&lt;机场&gt;');
        expect(kv('状态', '✅ 启用', { raw: true })).toBe('状态：✅ 启用');
    });

    it('foldable wraps secondary info in expandable blockquote', () => {
        expect(foldable(['a', '', 'b'])).toBe('<blockquote expandable>a\nb</blockquote>');
        expect(foldable([])).toBe('');
    });

    it('trafficBar renders 8 cells', () => {
        expect(trafficBar(0)).toBe('░░░░░░░░ 0%');
        expect(trafficBar(50)).toBe('▓▓▓▓░░░░ 50%');
        expect(trafficBar(100)).toBe('▓▓▓▓▓▓▓▓ 100%');
        expect(trafficBar(999)).toBe('▓▓▓▓▓▓▓▓ 999%');
    });

    it('list blocks are separated by blank lines', () => {
        const text = joinBlocks([
            listBlock('<b>1. 机场A</b>', ['42 个节点', '流量 ▓▓▓▓░░░░ 50%']),
            listBlock('<b>2. 机场B</b>', ['10 个节点']),
        ]);
        expect(text).toContain('<b>1. 机场A</b>\n   42 个节点\n   流量');
        expect(text).toContain('\n\n<b>2. 机场B</b>');
    });

    it('paginateList defaults to 6 per page and clamps page', () => {
        const items = Array.from({ length: 12 }, (_, i) => i + 1);
        expect(CARD_PAGE_SIZE).toBe(6);
        expect(paginateList(items, 1).slice).toEqual([1, 2, 3, 4, 5, 6]);
        expect(paginateList(items, 2).slice).toEqual([7, 8, 9, 10, 11, 12]);
        expect(paginateList(items, 99).page).toBe(2);
        expect(paginateList(items, 0).page).toBe(1);
    });

    it('paginationRow has prev/next and page indicator', () => {
        const row = paginationRow(2, 3, (p) => `opn:subs:${p}`);
        expect(row.map((b) => b.callback_data)).toEqual(['opn:subs:1', 'opn:noop', 'opn:subs:3']);
        expect(paginationRow(1, 1, (p) => `x${p}`)).toBeNull();
    });

    it('numberButtons uses global numbering', () => {
        const rows = numberButtons(
            Array.from({ length: 6 }, (_, i) => ({ label: String(i + 7), callback_data: `opn:detail:sub:${i + 6}` }))
        );
        expect(rows[0].map((b) => b.text)).toEqual(['7', '8', '9', '10', '11', '12']);
        expect(rows[0][0].callback_data).toBe('opn:detail:sub:6');
    });

    it('splitTelegramText keeps chunks under safe limit', () => {
        const long = Array.from({ length: 200 }, (_, i) => `第 ${i} 行 ${'x'.repeat(40)}`).join('\n');
        const chunks = splitTelegramText(long);
        expect(chunks.length).toBeGreaterThan(1);
        for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(3900);
        expect(chunks.join('\n')).toBe(long);
    });

    it('stripHtml removes tags and unescapes entities', () => {
        expect(stripHtml('<b>a</b> &lt;b&gt; <tg-spoiler>secret</tg-spoiler>')).toBe('a <b> secret');
    });
});

describe('telegram qr', () => {
    it('builds a valid PNG locally', () => {
        const png = buildQrPng('https://example.com/token/profile-1');
        expect(png).toBeInstanceOf(Uint8Array);
        expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        expect(png.length).toBeGreaterThan(1000);
    });
});
