<script setup>
    import { computed } from 'vue';
    import { useI18n } from '@/i18n/index.js';
    import {
        normalizeNodeIntel,
        detectNodeRegion,
        regionInfoByCode,
        parseNodeEndpoint,
        maskedServerAddress,
    } from './node-intel.js';

    /**
     * 手动节点详情（点击卡片打开）：完整检测详情展示层。
     * 数据来自预留的 node.intel（后端检测引擎写入，契约见 node-intel.js）；
     * 没有检测数据一律显示「未检测」，不冒充已检测。
     * 原始服务器地址脱敏展示，节点链接与凭据永不渲染。
     */
    const props = defineProps({
        node: { type: Object, required: true },
        pingResult: Object,
        isPinging: Boolean,
    });

    const { t, locale } = useI18n();

    const intel = computed(() => normalizeNodeIntel(props.node));
    const endpoint = computed(() => parseNodeEndpoint(props.node));
    const serverAddress = computed(() => maskedServerAddress(props.node));
    const labeledRegion = computed(() => detectNodeRegion(props.node));
    const measuredRegion = computed(() => regionInfoByCode(intel.value.regionCode));

    const pending = computed(() => t('nodeCard.notChecked'));
    // 情报未配置时 IP 质量相关行显示「未配置」，与「未检测」区分
    const intelPending = computed(() =>
        intel.value.intelStatus === 'not-configured' ? t('nodeCard.notConfigured') : pending.value
    );
    const availabilityText = computed(() =>
        intel.value.availability
            ? t(`nodeCard.availability_${intel.value.availability.replace(/-/g, '_')}`)
            : pending.value
    );

    const countryText = computed(() => {
        if (intel.value.country) return intel.value.country;
        if (measuredRegion.value) {
            return measuredRegion.value.flag
                ? `${measuredRegion.value.flag} ${measuredRegion.value.label}`
                : measuredRegion.value.label;
        }
        return pending.value;
    });
    const labeledRegionText = computed(() =>
        labeledRegion.value
            ? `${labeledRegion.value.flag ? `${labeledRegion.value.flag} ` : ''}${labeledRegion.value.label}`
            : t('nodeCard.regionUnknown')
    );
    const regionMatchText = computed(() => {
        if (intel.value.regionMatch === true) return t('nodeCard.regionMatchYes');
        if (intel.value.regionMatch === false) return t('nodeCard.regionMatchNo');
        return pending.value;
    });
    const riskText = computed(() => {
        const parts = [];
        if (intel.value.riskScore !== null) parts.push(`${intel.value.riskScore} / 100`);
        if (intel.value.riskLevel) parts.push(t(`nodeCard.risk_${intel.value.riskLevel}`));
        return parts.length ? parts.join(' · ') : pending.value;
    });
    const latencyText = computed(() => {
        const result = props.pingResult;
        if (props.isPinging || result?.status === 'loading') return t('manualNodes.pinging');
        if (result?.status === 'ok' && Number.isFinite(result.latency)) {
            return `${result.latency} ms`;
        }
        if (result && result.status !== 'ok') return t('manualNodes.unreachable');
        if (intel.value.latencyMs !== null) return `${intel.value.latencyMs} ms`;
        return pending.value;
    });
    const connectivityText = computed(() => {
        const result = props.pingResult;
        if (result?.status === 'ok') return t('manualNodes.connectivityOk');
        if (result && result.status !== 'loading') return t('manualNodes.connectivityFailed');
        if (intel.value.connectivity === 'ok') return t('manualNodes.connectivityOk');
        if (intel.value.connectivity) return t('manualNodes.connectivityFailed');
        return pending.value;
    });

    function formatTime(iso) {
        if (!iso) return pending.value;
        return new Date(iso).toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        });
    }
    const checkedAtText = computed(() => formatTime(intel.value.checkedAt));

    const sections = computed(() => [
        {
            title: t('nodeCard.detailOverview'),
            rows: [
                {
                    label: t('nodeCard.detailStatus'),
                    value: props.node.enabled ? t('nodeCard.enabled') : t('nodeCard.disabled'),
                },
                { label: t('nodeCard.detailGroup'), value: props.node.group || t('manualNodes.ungrouped') },
                {
                    label: t('nodeCard.detailProtocolPort'),
                    value: endpoint.value.protocol
                        ? `${endpoint.value.protocol}${endpoint.value.port ? ` · ${endpoint.value.port}` : ''}`
                        : pending.value,
                    pending: !endpoint.value.protocol,
                },
                {
                    label: t('nodeCard.detailServerAddress'),
                    value: serverAddress.value || pending.value,
                    pending: !serverAddress.value,
                    mono: true,
                },
            ],
        },
        {
            title: t('nodeCard.detailIpQuality'),
            rows: [
                { label: t('nodeCard.detailEntryIp'), value: intel.value.entryIp || intelPending.value, pending: !intel.value.entryIp, mono: true },
                { label: t('nodeCard.detailExitIp'), value: intel.value.exitIp || pending.value, pending: !intel.value.exitIp, mono: true },
                {
                    label: t('nodeCard.ipType'),
                    value:
                        intel.value.ipTypeLabel ||
                        (intel.value.ipType
                            ? t(`nodeCard.ipType_${intel.value.ipType}`)
                            : intelPending.value),
                    pending: !intel.value.ipType && !intel.value.ipTypeLabel,
                },
                { label: t('nodeCard.asn'), value: intel.value.asn || intelPending.value, pending: !intel.value.asn, mono: true },
                { label: t('nodeCard.carrier'), value: intel.value.carrier || intelPending.value, pending: !intel.value.carrier },
                {
                    label: t('nodeCard.detailCountry'),
                    value: countryText.value,
                    pending: !intel.value.country && !measuredRegion.value,
                },
                { label: t('nodeCard.detailLabeledRegion'), value: labeledRegionText.value },
                {
                    label: t('nodeCard.regionMatch'),
                    value: regionMatchText.value,
                    pending: intel.value.regionMatch === null,
                },
            ],
        },
        {
            title: t('nodeCard.detailRisk'),
            rows: [
                {
                    label: t('nodeCard.detailRiskScore'),
                    value: riskText.value === pending.value ? intelPending.value : riskText.value,
                    pending: intel.value.riskScore === null && !intel.value.riskLevel,
                },
            ],
        },
        {
            title: t('nodeCard.detailConnectivity'),
            rows: [
                { label: t('nodeCard.latency'), value: latencyText.value, pending: latencyText.value === pending.value },
                {
                    label: t('nodeCard.detailConnectivity'),
                    value: connectivityText.value,
                    pending: connectivityText.value === pending.value,
                },
                {
                    label: t('nodeCard.detailAvailability'),
                    value: availabilityText.value,
                    pending: !intel.value.availability,
                },
                {
                    label: t('nodeCard.detailCheckedAt'),
                    value: checkedAtText.value,
                    pending: !intel.value.checkedAt,
                },
            ],
        },
    ]);
</script>

<template>
    <div class="node-detail">
        <section v-for="section in sections" :key="section.title" class="node-detail-section">
            <h3>{{ section.title }}</h3>
            <dl class="node-detail-list">
                <div v-for="row in section.rows" :key="row.label">
                    <dt>{{ row.label }}</dt>
                    <dd
                        :class="{
                            'node-detail-pending': row.pending,
                            'node-detail-mono': row.mono,
                        }"
                    >
                        {{ row.value }}
                    </dd>
                </div>
            </dl>
            <!-- 风险评分依据 -->
            <template v-if="section.title === t('nodeCard.detailRisk')">
                <p class="node-detail-basis-label">{{ t('nodeCard.detailRiskBasis') }}</p>
                <ul v-if="intel.riskBasis" class="node-detail-basis">
                    <li v-for="basis in intel.riskBasis" :key="basis">{{ basis }}</li>
                </ul>
                <p v-else class="node-detail-pending">{{ intelPending }}</p>
                <p v-if="intel.regionNote" class="node-detail-basis-label">{{ intel.regionNote }}</p>
            </template>
        </section>

        <section class="node-detail-section">
            <h3>{{ t('nodeCard.detailHistory') }}</h3>
            <ul v-if="intel.history.length" class="node-detail-history">
                <li v-for="(record, index) in intel.history" :key="`${record.checkedAt}-${index}`">
                    <span>{{ formatTime(record.checkedAt) }}</span>
                    <span v-if="record.latencyMs !== null">{{ record.latencyMs }} ms</span>
                    <span v-if="record.connectivity">
                        {{
                            record.connectivity === 'ok'
                                ? t('manualNodes.connectivityOk')
                                : t('manualNodes.connectivityFailed')
                        }}
                    </span>
                    <span v-if="record.riskScore !== null">
                        {{ t('nodeCard.detailRiskScore') }} {{ record.riskScore }}
                    </span>
                    <span v-if="record.exitIp" class="node-detail-mono">{{ record.exitIp }}</span>
                </li>
            </ul>
            <p v-else class="node-detail-pending">{{ pending }}</p>
        </section>
    </div>
</template>

<style scoped>
    .node-detail {
        display: flex;
        flex-direction: column;
        gap: var(--gap-stack);
    }
    .node-detail-section h3 {
        margin: 0 0 8px;
        font-size: var(--body-size);
        font-weight: 650;
        color: var(--text-1);
    }
    .node-detail-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
        margin: 0;
    }
    .node-detail-list > div {
        display: flex;
        justify-content: space-between;
        gap: var(--gap-stack);
        font-size: var(--caption-size);
    }
    .node-detail-list dt {
        flex-shrink: 0;
        color: var(--text-3);
    }
    .node-detail-list dd {
        margin: 0;
        min-width: 0;
        text-align: right;
        color: var(--text-1);
        overflow-wrap: anywhere;
    }
    .node-detail-pending {
        color: var(--text-3) !important;
        font-size: var(--caption-size);
        margin: 0;
    }
    .node-detail-mono {
        font-family: var(--font-mono);
        font-size: var(--micro-size);
    }
    .node-detail-basis-label {
        margin: 10px 0 6px;
        font-size: var(--caption-size);
        color: var(--text-3);
    }
    .node-detail-basis {
        margin: 0;
        padding-left: 18px;
        font-size: var(--caption-size);
        color: var(--text-2);
        line-height: 1.7;
    }
    .node-detail-history {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin: 0;
        padding: 0;
        list-style: none;
        font-size: var(--caption-size);
        color: var(--text-2);
    }
    .node-detail-history li {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        padding: 8px 10px;
        border-radius: var(--inner-radius);
        background: var(--surface-2);
    }
</style>
