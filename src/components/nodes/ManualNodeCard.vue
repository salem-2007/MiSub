<script setup>
    import { computed, onBeforeUnmount, ref } from 'vue';
    import { useI18n } from '@/i18n/index.js';
    import MoreActionsMenu from '@/components/shared/MoreActionsMenu.vue';
    import { copyTextToClipboard } from '@/utils/clipboard.js';
    import { normalizeNodeIntel, detectNodeRegion, regionInfoByCode } from './node-intel.js';

    /**
     * 手动节点卡片（四行信息层级）：
     * 1. 名称 + 地区 + 启用状态（开关可选，由父级 showEnabledToggle 开启）
     * 2. 协议小标签 + 延迟 + IP 类型 + 风险等级
     * 3. ASN + 运营商 + 地区匹配状态
     * 4. 刷新检测 + 编辑 + 删除 + 更多操作（复制链接 / 只看此分组）
     *
     * IP 类型 / 风险 / ASN / 运营商 / 地区匹配来自预留的 node.intel 字段
     * （见 node-intel.js），无数据时显示「未检测」占位，不编造。
     * 复选框只在多选模式（isSelectionMode）显示；非多选点击卡片 emit activate
     * （父级可打开详情），多选点击切换选中。
     */
    const props = defineProps({
        node: { type: Object, required: true },
        isSelectionMode: Boolean,
        isSelected: Boolean,
        pingResult: Object,
        isPinging: Boolean,
        /** 详情面板当前选中态（SourcesView inspector） */
        active: Boolean,
        /** 显示启用开关并 emit toggle-enabled（父级负责落盘） */
        showEnabledToggle: Boolean,
    });

    const emit = defineEmits([
        'delete',
        'edit',
        'rename',
        'toggle-select',
        'filter-group',
        'ping',
        'activate',
        'toggle-enabled',
    ]);
    const { t, locale } = useI18n();

    const getProtocol = (url) => {
        try {
            if (!url) return 'unknown';
            const lowerUrl = String(url).toLowerCase();
            if (lowerUrl.startsWith('anytls://')) return 'anytls';
            if (lowerUrl.startsWith('hysteria2://') || lowerUrl.startsWith('hy2://'))
                return 'hysteria2';
            if (lowerUrl.startsWith('hysteria://') || lowerUrl.startsWith('hy://'))
                return 'hysteria';
            if (lowerUrl.startsWith('ssr://')) return 'ssr';
            if (lowerUrl.startsWith('tuic://')) return 'tuic';
            if (lowerUrl.startsWith('ss://')) return 'ss';
            if (lowerUrl.startsWith('vmess://')) return 'vmess';
            if (lowerUrl.startsWith('vless://')) return 'vless';
            if (lowerUrl.startsWith('trojan://')) return 'trojan';
            if (lowerUrl.startsWith('socks5://') || lowerUrl.startsWith('socks://'))
                return 'socks5';
            if (lowerUrl.startsWith('snell://')) return 'snell';
            if (
                lowerUrl.startsWith('naive+https://') ||
                lowerUrl.startsWith('naive+http://') ||
                lowerUrl.startsWith('naive+quic://')
            )
                return 'naive';
            if (lowerUrl.startsWith('http')) return 'http';
        } catch {
            return 'unknown';
        }
        return 'unknown';
    };

    const PROTOCOL_LABELS = {
        anytls: 'AnyTLS',
        vless: 'VLESS',
        hysteria2: 'HY2',
        hysteria: 'Hysteria',
        tuic: 'TUIC',
        trojan: 'Trojan',
        ssr: 'SSR',
        ss: 'SS',
        vmess: 'VMess',
        socks5: 'SOCKS5',
        http: 'HTTP',
        snell: 'Snell',
        naive: 'Naive',
        unknown: 'LINK',
    };
    const protocolLabel = computed(
        () => PROTOCOL_LABELS[getProtocol(props.node.url)] || PROTOCOL_LABELS.unknown
    );

    const intel = computed(() => normalizeNodeIntel(props.node));
    // 地区：实测出口（intel.regionCode）优先，其次节点名标注推断
    const region = computed(
        () => regionInfoByCode(intel.value.regionCode) || detectNodeRegion(props.node)
    );

    const latencyState = computed(() => {
        const result = props.pingResult;
        if (props.isPinging || result?.status === 'loading') return { kind: 'loading' };
        if (!result) return { kind: 'untested' };
        if (result.status === 'ok' && Number.isFinite(result.latency)) {
            return { kind: result.latency < 300 ? 'ok' : 'slow', latency: result.latency };
        }
        return { kind: 'error' };
    });

    // 未配置情报数据源时明确显示「未配置」，不冒充已检测/良好
    const intelPendingText = computed(() =>
        intel.value.intelStatus === 'not-configured'
            ? t('nodeCard.notConfigured')
            : t('nodeCard.notChecked')
    );
    const ipTypeText = computed(() =>
        intel.value.ipTypeLabel ||
        (intel.value.ipType
            ? t(`nodeCard.ipType_${intel.value.ipType}`)
            : intelPendingText.value)
    );
    const riskText = computed(() =>
        intel.value.riskLevel
            ? t(`nodeCard.risk_${intel.value.riskLevel}`)
            : intelPendingText.value
    );
    const regionMatchText = computed(() => {
        if (intel.value.regionMatch === true) return t('nodeCard.regionMatchYes');
        if (intel.value.regionMatch === false) return t('nodeCard.regionMatchNo');
        return t('nodeCard.notChecked');
    });
    const checkedAtText = computed(() => {
        if (!intel.value.checkedAt) return '';
        const date = new Date(intel.value.checkedAt);
        return t('nodeCard.checkedAt', {
            time: date.toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            }),
        });
    });

    const copyState = ref(''); // '' | 'copied' | 'failed'
    let copyTimer = null;
    async function copyLink(close) {
        const ok = await copyTextToClipboard(props.node.url || '');
        copyState.value = ok ? 'copied' : 'failed';
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => (copyState.value = ''), 1600);
        close?.();
    }
    onBeforeUnmount(() => clearTimeout(copyTimer));

    function onCardClick() {
        if (props.isSelectionMode) emit('toggle-select');
        else emit('activate');
    }
</script>

<template>
    <article
        class="node-card"
        :class="{
            'node-card--disabled': !node.enabled && !isSelectionMode,
            'node-card--selected': isSelectionMode && isSelected,
            'node-card--active': active && !isSelectionMode,
            'node-card--selecting': isSelectionMode,
        }"
        @click="onCardClick"
    >
        <!-- 第一行：名称 + 地区 + 启用状态 -->
        <header class="node-card-row node-card-head">
            <label v-if="isSelectionMode" class="node-card-check" @click.stop>
                <input
                    type="checkbox"
                    :checked="isSelected"
                    :aria-label="node.name || t('manualNodes.unnamed')"
                    @change="emit('toggle-select')"
                />
            </label>
            <h3 class="node-card-name" :title="node.name || ''">
                {{ node.name || t('manualNodes.unnamed') }}
            </h3>
            <span v-if="region" class="node-card-region" :title="region.label">
                <span v-if="region.flag" aria-hidden="true">{{ region.flag }}</span>
                {{ region.label }}
            </span>
            <span v-else class="node-card-region node-card-region--unknown">
                {{ t('nodeCard.regionUnknown') }}
            </span>
            <span
                class="node-card-status"
                :class="node.enabled ? 'node-card-status--on' : 'node-card-status--off'"
            >
                {{ node.enabled ? t('nodeCard.enabled') : t('nodeCard.disabled') }}
            </span>
            <button
                v-if="showEnabledToggle && !isSelectionMode"
                type="button"
                role="switch"
                class="node-card-switch"
                :class="{ 'is-on': node.enabled }"
                :aria-checked="Boolean(node.enabled)"
                :aria-label="node.name || t('manualNodes.unnamed')"
                :title="node.enabled ? t('nodeCard.disable') : t('nodeCard.enable')"
                @click.stop="emit('toggle-enabled')"
            >
                <span></span>
            </button>
        </header>

        <!-- 第二行：协议小标签 + 延迟 + IP 类型 + 风险等级 -->
        <div class="node-card-row node-card-meta">
            <span class="node-card-protocol">{{ protocolLabel }}</span>
            <span
                class="node-card-chip"
                :class="`node-card-chip--latency-${latencyState.kind}`"
                :title="t('nodeCard.latency')"
            >
                <template v-if="latencyState.kind === 'loading'">
                    {{ t('manualNodes.pinging') }}
                </template>
                <template v-else-if="latencyState.kind === 'untested'">
                    {{ t('nodeCard.latencyUntested') }}
                </template>
                <template v-else-if="latencyState.kind === 'error'">
                    {{ t('manualNodes.unreachable') }}
                </template>
                <template v-else>{{ latencyState.latency }} ms</template>
            </span>
            <span class="node-card-fact" :title="t('nodeCard.ipType')">
                <span class="node-card-fact-label">{{ t('nodeCard.ipType') }}</span>
                <span :class="{ 'node-card-pending': !intel.ipType && !intel.ipTypeLabel }">{{ ipTypeText }}</span>
            </span>
            <span class="node-card-fact" :title="t('nodeCard.risk')">
                <span class="node-card-fact-label">{{ t('nodeCard.risk') }}</span>
                <span
                    :class="[
                        { 'node-card-pending': !intel.riskLevel },
                        intel.riskLevel ? `node-card-risk--${intel.riskLevel}` : '',
                    ]"
                    >{{ riskText }}</span
                >
            </span>
        </div>

        <!-- 第三行：ASN + 运营商 + 地区匹配状态（无检测数据时占位） -->
        <div class="node-card-row node-card-meta" :title="checkedAtText || undefined">
            <span class="node-card-fact" :title="t('nodeCard.asn')">
                <span class="node-card-fact-label">{{ t('nodeCard.asn') }}</span>
                <span :class="{ 'node-card-pending': !intel.asn }">
                    {{ intel.asn || t('nodeCard.notChecked') }}
                </span>
            </span>
            <span class="node-card-fact node-card-fact--carrier" :title="intel.carrier || t('nodeCard.carrier')">
                <span class="node-card-fact-label">{{ t('nodeCard.carrier') }}</span>
                <span :class="{ 'node-card-pending': !intel.carrier }">
                    {{ intel.carrier || t('nodeCard.notChecked') }}
                </span>
            </span>
            <span class="node-card-fact" :title="t('nodeCard.regionMatch')">
                <span class="node-card-fact-label">{{ t('nodeCard.regionMatch') }}</span>
                <span
                    :class="[
                        { 'node-card-pending': intel.regionMatch === null },
                        intel.regionMatch === true ? 'node-card-match--yes' : '',
                        intel.regionMatch === false ? 'node-card-match--no' : '',
                    ]"
                    >{{ regionMatchText }}</span
                >
            </span>
            <button
                v-if="node.group"
                type="button"
                class="node-card-group"
                :title="node.group"
                @click.stop="emit('filter-group', node.group)"
            >
                {{ node.group }}
            </button>
        </div>

        <!-- 第四行：刷新检测 + 编辑 + 删除 + 更多操作 -->
        <footer v-if="!isSelectionMode" class="node-card-row node-card-actions">
            <button
                type="button"
                class="node-card-action node-card-action--check"
                :disabled="isPinging"
                :title="t('nodeCard.refreshCheck')"
                @click.stop="emit('ping')"
            >
                <svg
                    xmlns="http://www.w3.org/2000/svg"
                    class="node-card-action-icon"
                    :class="{ 'node-card-spin': isPinging }"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                >
                    <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99"
                    />
                </svg>
                {{ t('nodeCard.refreshCheck') }}
            </button>
            <button
                type="button"
                class="node-card-action"
                :title="t('actions.edit')"
                :aria-label="t('actions.edit')"
                @click.stop="emit('edit')"
            >
                <svg
                    xmlns="http://www.w3.org/2000/svg"
                    class="node-card-action-icon"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                >
                    <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 1 1 3.536 3.536L6.5 21.036H3v-3.536L16.732 3.732z"
                    />
                </svg>
            </button>
            <button
                type="button"
                class="node-card-action node-card-action--danger"
                :title="t('actions.delete')"
                :aria-label="t('actions.delete')"
                @click.stop="emit('delete')"
            >
                <svg
                    xmlns="http://www.w3.org/2000/svg"
                    class="node-card-action-icon"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                >
                    <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        d="M19 7l-.867 12.142A2 2 0 0 1 16.138 21H7.862a2 2 0 0 1-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v3M4 7h16"
                    />
                </svg>
            </button>
            <span class="node-card-more" @click.stop>
                <MoreActionsMenu :teleport-to-body="true" menu-width-class="w-44">
                    <template #menu="{ close }">
                        <button type="button" class="node-card-menu-item" @click="copyLink(close)">
                            {{
                                copyState === 'copied'
                                    ? t('notices.copied')
                                    : copyState === 'failed'
                                      ? t('notices.copyFailed')
                                      : t('actions.copyLink')
                            }}
                        </button>
                        <button
                            type="button"
                            class="node-card-menu-item"
                            @click="
                                emit('rename');
                                close();
                            "
                        >
                            {{ t('actions.rename') }}
                        </button>
                        <button
                            v-if="node.group"
                            type="button"
                            class="node-card-menu-item"
                            @click="
                                emit('filter-group', node.group);
                                close();
                            "
                        >
                            {{ t('nodeCard.filterGroup', { group: node.group }) }}
                        </button>
                    </template>
                </MoreActionsMenu>
            </span>
        </footer>
    </article>
</template>

<style scoped>
    .node-card {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
        height: 100%;
        padding: var(--card-pad);
        border: 1px solid var(--border-subtle);
        border-radius: var(--card-radius);
        background: var(--surface-1);
        color: var(--text-1);
        transition:
            transform var(--duration-base) var(--ease-spring),
            border-color var(--duration-fast) var(--ease-out);
    }
    @media (hover: hover) and (pointer: fine) {
        .node-card:hover {
            transform: translateY(-2px);
            border-color: var(--border-standard);
            box-shadow: var(--shadow-md);
        }
    }
    .node-card--active {
        border-color: var(--accent);
        box-shadow: var(--focus-ring);
    }
    .node-card--selected {
        border-color: var(--accent);
        background: var(--accent-soft);
    }
    .node-card--selecting {
        cursor: pointer;
    }
    .node-card--disabled .node-card-name,
    .node-card--disabled .node-card-meta {
        opacity: 0.62;
    }
    @media (prefers-reduced-motion: reduce) {
        .node-card {
            transition: none;
        }
        .node-card:hover {
            transform: none;
        }
    }

    .node-card-row {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }

    /* 第一行 */
    .node-card-check {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
        min-height: var(--control-h);
        cursor: pointer;
    }
    .node-card-check input {
        width: 20px;
        height: 20px;
        accent-color: var(--accent);
        cursor: pointer;
    }
    .node-card-name {
        flex: 1;
        min-width: 0;
        margin: 0;
        font-size: var(--section-title-size);
        font-weight: 650;
        line-height: 1.35;
        overflow-wrap: anywhere;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
    }
    .node-card-region {
        flex-shrink: 0;
        font-size: var(--caption-size);
        color: var(--text-2);
        white-space: nowrap;
    }
    .node-card-region--unknown {
        color: var(--text-3);
    }
    .node-card-status {
        flex-shrink: 0;
        padding: 2px 9px;
        border-radius: var(--radius-pill);
        font-size: var(--micro-size);
        font-weight: 650;
        white-space: nowrap;
    }
    .node-card-status--on {
        background: var(--success-soft);
        color: var(--success);
    }
    .node-card-status--off {
        background: var(--surface-3);
        color: var(--text-3);
    }
    .node-card-switch {
        width: 48px;
        height: var(--control-h);
        flex-shrink: 0;
        cursor: pointer;
        border: 0;
        background: transparent;
        padding: 7px 2px;
    }
    .node-card-switch span {
        display: block;
        width: 46px;
        height: 28px;
        border-radius: var(--radius-pill);
        background: var(--surface-3);
        border: 1px solid var(--border-standard);
        position: relative;
        transition: background-color var(--duration-fast) var(--ease-out);
    }
    .node-card-switch span::after {
        content: '';
        position: absolute;
        top: 2px;
        left: 2px;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        background: var(--surface-1);
        box-shadow: var(--shadow-sm);
        transition: transform var(--duration-base) var(--ease-spring);
    }
    .node-card-switch.is-on span {
        background: var(--btn-primary-bg);
        border-color: var(--btn-primary-bg);
    }
    .node-card-switch.is-on span::after {
        transform: translateX(18px);
        background: var(--btn-primary-text);
    }
    @media (prefers-reduced-motion: reduce) {
        .node-card-switch span::after {
            transition: none;
        }
    }

    /* 第二、三行 */
    .node-card-meta {
        flex-wrap: wrap;
        row-gap: 6px;
        font-size: var(--caption-size);
        color: var(--text-2);
    }
    /* 协议小标签：字号恒小于节点名称（--section-title-size） */
    .node-card-protocol {
        flex-shrink: 0;
        padding: 2px 8px;
        border-radius: var(--radius-pill);
        background: var(--accent-soft);
        color: var(--accent);
        font-size: var(--label-size);
        font-weight: 700;
        letter-spacing: 0.02em;
        white-space: nowrap;
    }
    .node-card-chip {
        flex-shrink: 0;
        padding: 2px 8px;
        border-radius: var(--radius-pill);
        background: var(--surface-3);
        color: var(--text-2);
        font-size: var(--micro-size);
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
    }
    .node-card-chip--latency-ok {
        background: var(--success-soft);
        color: var(--success);
    }
    .node-card-chip--latency-slow {
        background: var(--warning-soft);
        color: var(--warning);
    }
    .node-card-chip--latency-error {
        background: var(--danger-soft);
        color: var(--danger);
    }
    .node-card-fact {
        display: inline-flex;
        align-items: baseline;
        gap: 5px;
        min-width: 0;
        white-space: nowrap;
    }
    .node-card-fact--carrier {
        flex: 1 1 auto;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .node-card-fact--carrier > span:last-child {
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .node-card-fact-label {
        flex-shrink: 0;
        font-size: var(--label-size);
        font-weight: 600;
        color: var(--text-3);
    }
    .node-card-pending {
        color: var(--text-3);
    }
    .node-card-risk--low {
        color: var(--success);
        font-weight: 650;
    }
    .node-card-risk--medium {
        color: var(--warning);
        font-weight: 650;
    }
    .node-card-risk--high {
        color: var(--danger);
        font-weight: 650;
    }
    .node-card-match--yes {
        color: var(--success);
        font-weight: 650;
    }
    .node-card-match--no {
        color: var(--danger);
        font-weight: 650;
    }
    .node-card-group {
        max-width: 140px;
        margin-left: auto;
        padding: 2px 8px;
        border: 0;
        border-radius: var(--radius-pill);
        background: var(--surface-3);
        color: var(--text-2);
        font: inherit;
        font-size: var(--micro-size);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
    }
    .node-card-group:hover {
        background: var(--surface-active);
        color: var(--text-1);
    }

    /* 第四行 */
    .node-card-actions {
        margin-top: auto;
        padding-top: 8px;
        border-top: 1px solid var(--border-subtle);
    }
    .node-card-action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-width: var(--control-h);
        min-height: var(--control-h);
        padding: 0 10px;
        border: 0;
        border-radius: var(--radius-pill);
        background: transparent;
        color: var(--text-2);
        font: inherit;
        font-size: var(--caption-size);
        font-weight: 650;
        cursor: pointer;
        transition:
            background-color var(--duration-fast) var(--ease-out),
            color var(--duration-fast) var(--ease-out),
            transform var(--duration-fast) var(--ease-out);
    }
    .node-card-action:active {
        transform: scale(0.96);
    }
    .node-card-action:disabled {
        opacity: 0.55;
        cursor: default;
    }
    @media (hover: hover) and (pointer: fine) {
        .node-card-action:hover:not(:disabled) {
            background: var(--surface-hover);
            color: var(--text-1);
        }
        .node-card-action--danger:hover:not(:disabled) {
            color: var(--danger);
        }
    }
    .node-card-action-icon {
        width: 17px;
        height: 17px;
        flex-shrink: 0;
    }
    .node-card-spin {
        animation: node-card-spin 0.9s linear infinite;
    }
    @keyframes node-card-spin {
        to {
            transform: rotate(360deg);
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .node-card-action {
            transition: none;
        }
        .node-card-spin {
            animation: none;
        }
    }
    .node-card-more {
        margin-left: auto;
        display: inline-flex;
    }
    .node-card-menu-item {
        display: block;
        width: 100%;
        min-height: var(--control-h);
        padding: 8px 16px;
        border: 0;
        background: transparent;
        color: var(--text-1);
        font: inherit;
        font-size: var(--body-size);
        text-align: left;
        cursor: pointer;
    }
    .node-card-menu-item:hover {
        background: var(--surface-hover);
    }
</style>
