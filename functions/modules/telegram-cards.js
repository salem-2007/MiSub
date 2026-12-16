/**
 * Telegram 卡片排版层。
 *
 * 口径（用户确认）：
 * - 卡片只用于列表 / 详情 / 状态 / 菜单等结构化内容；
 * - 简单回复、二次确认、自然语言短答保持正常文本，不套卡片；
 * - 敏感内容（订阅/节点链接、Token、Key、服务器地址）用
 *   <tg-spoiler> 遮住，点开才显示，可在设置里关闭（默认开）。
 *
 * 本模块只做纯文本/按钮拼装，不发请求、不读存储，方便单测排版。
 */

import { escapeHtml } from './utils.js';

export const CARD_DIVIDER = '━━━━━━━━━━━━━━';
export const CARD_PAGE_SIZE = 6;
export const TG_MESSAGE_LIMIT = 4096;
/** 发送时预留的安全上限：留出实体展开与按钮的余量。 */
export const TG_SAFE_LIMIT = 3900;

export function esc(value) {
    return escapeHtml(String(value ?? ''));
}

/**
 * 敏感内容打码：默认 <tg-spoiler> 遮住（点开显示），关闭时用 <code> 便于复制。
 * 入参是原文，这里统一转义，调用方不要预先转义。
 */
export function spoiler(value, enabled = true) {
    if (value === null || value === undefined || value === '') return '';
    const text = esc(value);
    return enabled ? `<tg-spoiler>${text}</tg-spoiler>` : `<code>${text}</code>`;
}

/** 卡片：标题行 + 分隔线 + 正文 + （可选）页脚。 */
export function card(title, body, footer = '') {
    const parts = [`${title}\n${CARD_DIVIDER}`];
    if (body) parts.push(body);
    if (footer) parts.push(`${CARD_DIVIDER}\n${footer}`);
    return parts.join('\n');
}

/** 键值行：`标签：值`，值默认转义；raw=true 时值已是拼好的 HTML。 */
export function kv(label, value, { raw = false } = {}) {
    return `${esc(label)}：${raw ? value : esc(value)}`;
}

/** 次要信息折叠块（Telegram 可展开引用）。 */
export function foldable(lines) {
    const body = (Array.isArray(lines) ? lines : [lines]).filter(Boolean).join('\n');
    if (!body) return '';
    return `<blockquote expandable>${body}</blockquote>`;
}

/** 流量条：▓▓▓▓▓░░░ 50%（8 格）。percent 为 null 时返回空串。 */
export function trafficBar(percent, width = 8) {
    if (percent === null || percent === undefined || !Number.isFinite(Number(percent))) return '';
    const pct = Math.max(0, Math.min(100, Number(percent)));
    const filled = Math.round((pct / 100) * width);
    return `${'▓'.repeat(filled)}${'░'.repeat(width - filled)} ${Math.round(Number(percent))}%`;
}

/**
 * 列表项独立块：第一行名称，后续行缩进对齐，项间空行分隔。
 * lines 里已拼好的 HTML 原样保留（调用方负责转义动态值）。
 */
export function listBlock(titleLine, detailLines = []) {
    const details = detailLines.filter(Boolean).map((line) => `   ${line}`);
    return [titleLine, ...details].join('\n');
}

export function joinBlocks(blocks) {
    return blocks.filter(Boolean).join('\n\n');
}

export function paginateList(items, page = 1, pageSize = CARD_PAGE_SIZE) {
    const list = Array.isArray(items) ? items : [];
    const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
    const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
    const offset = (current - 1) * pageSize;
    return {
        page: current,
        totalPages,
        total: list.length,
        offset,
        slice: list.slice(offset, offset + pageSize),
    };
}

/**
 * 分页按钮行：⬅️ 上一页 | 第 x/y 页 | 下一页 ➡️。
 * callbackFor(page) 返回 callback_data；只有一页时返回 null。
 */
export function paginationRow(page, totalPages, callbackFor) {
    if (totalPages <= 1) return null;
    const row = [];
    if (page > 1) row.push({ text: '⬅️ 上一页', callback_data: callbackFor(page - 1) });
    row.push({ text: `${page}/${totalPages}`, callback_data: 'opn:noop' });
    if (page < totalPages) row.push({ text: '下一页 ➡️', callback_data: callbackFor(page + 1) });
    return row;
}

/** 编号按钮行（点编号看详情），每行最多 6 个。 */
export function numberButtons(entries) {
    const rows = [];
    for (let i = 0; i < entries.length; i += 6) {
        rows.push(
            entries.slice(i, i + 6).map((entry) => ({
                text: String(entry.label),
                callback_data: entry.callback_data,
            }))
        );
    }
    return rows;
}

export function keyboard(rows) {
    const clean = (rows || []).filter((row) => Array.isArray(row) && row.length > 0);
    return clean.length ? { inline_keyboard: clean } : undefined;
}

export function btn(text, callback_data) {
    return { text, callback_data };
}

/**
 * 长文本拆成多条不超限的消息：优先按空行/换行切，不切断 HTML 标签行。
 * 单行本身超限时硬切（调用方应避免把超长链接整行塞进来，链接用 spoiler 分条发）。
 */
export function splitTelegramText(text, limit = TG_SAFE_LIMIT) {
    const value = String(text ?? '');
    if (value.length <= limit) return [value];
    const chunks = [];
    let current = '';
    const push = () => {
        if (current) chunks.push(current);
        current = '';
    };
    for (const paragraph of value.split('\n')) {
        const line = paragraph;
        if (line.length > limit) {
            push();
            for (let i = 0; i < line.length; i += limit) {
                chunks.push(line.slice(i, i + limit));
            }
            continue;
        }
        const next = current ? `${current}\n${line}` : line;
        if (next.length > limit) {
            push();
            current = line;
        } else {
            current = next;
        }
    }
    push();
    return chunks.length ? chunks : [''];
}

/** 去掉 HTML 标签得到纯文本（发送 HTML 解析失败时的降级重试用）。 */
export function stripHtml(text) {
    return String(text ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?(b|i|u|s|code|pre|tg-spoiler|blockquote|a)(\s[^>]*)?>/gi, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&');
}

/** callback_data 字节长度（Telegram 上限 64 字节）。 */
export function callbackBytes(data) {
    return new TextEncoder().encode(String(data ?? '')).length;
}

/**
 * Markdown -> Telegram HTML（AI/自然语言回复用）。
 * 支持粗体/斜体/删除线/行内代码/代码块/标题/列表/引用/链接/表格行；
 * 先转义再转换，代码内容不参与格式化，链接仅 http(s)。
 */
export function markdownToTelegramHtml(markdown) {
    const placeholders = [];
    const stash = (html) => {
        placeholders.push(html);
        return `\u0000${placeholders.length - 1}\u0000`;
    };
    let text = String(markdown ?? '');
    text = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_, code) =>
        stash(`<pre>${esc(code.replace(/\n$/, ''))}</pre>`)
    );
    text = text.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${esc(code)}</code>`));
    const lines = text.split('\n').map((line) => {
        let value = esc(line);
        if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes('-')) return '';
        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return CARD_DIVIDER;
        const heading = value.match(/^\s*#{1,6}\s+(.*)$/);
        if (heading) value = `<b>${heading[1]}</b>`;
        const quote = value.match(/^\s*&gt;\s?(.*)$/);
        if (quote) value = `<blockquote>${quote[1]}</blockquote>`;
        value = value.replace(/^(\s*)[-*+]\s+/, '$1• ');
        if (/^\s*\|.*\|\s*$/.test(line)) {
            value = value.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim()).join(' · ');
        }
        value = value
            .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
            .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
            .replace(/__([^_]+)__/g, '<b>$1</b>')
            .replace(/~~([^~]+)~~/g, '<s>$1</s>')
            .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
            .replace(/(^|[^_\w])_([^_\n]+)_/g, '$1<i>$2</i>');
        return value;
    });
    return lines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\u0000(\d+)\u0000/g, (_, i) => placeholders[Number(i)] ?? '');
}
