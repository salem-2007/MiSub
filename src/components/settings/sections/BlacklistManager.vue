<script setup>
    import { computed, onMounted, ref } from 'vue';
    import GlassButton from '../../glass/GlassButton.vue';
    import GlassIcon from '../../glass/GlassIcon.vue';
    import { useI18n } from '../../../i18n/index.js';
    import { useToastStore } from '../../../stores/toast.js';
    import { confirmAction } from '../../../composables/useConfirm.js';
    import {
        fetchBlacklist,
        fetchInspectionNodes,
        previewBlacklistExclude,
        excludeBlacklistNodes,
        restoreBlacklistNodes,
        cleanupStaleBlacklist,
    } from '../../../lib/node-inspection-api.js';
    import { selectExcludeCandidates, staleBlacklistRecords } from '../../../utils/node-inspection.js';

    /**
     * 黑名单管理：已排除列表（来源/时间/原因）、单个/批量恢复、失效清理（确认）、
     * 批量排除预览（不可用/风险等级一键挑选 + 手动节点多选，预览确认后执行）。
     * 数据走 /api/node-inspection/blacklist 与 /nodes（管理员接口，无凭据）。
     */
    const { t, locale } = useI18n();
    const { showToast } = useToastStore();

    const loading = ref(false);
    const loadError = ref('');
    const records = ref([]);
    const knownNodes = ref([]);
    const selectedRecords = ref(new Set());
    const selectedManual = ref(new Set());
    const preview = ref(null);
    const previewRefs = ref([]);
    const excludeReason = ref('');
    const busy = ref('');

    const manualNodes = computed(() =>
        knownNodes.value.filter((node) => node.origin === 'manual' && !node.excluded)
    );
    const staleRecords = computed(() => staleBlacklistRecords(records.value, knownNodes.value));

    function originText(record) {
        if (record.origin === 'manual') return t('inspection.originManual');
        if (record.origin === 'subscription') return t('inspection.originSubscription');
        return t('inspection.originUnknown');
    }
    function actorText(record) {
        if (record.actor === 'auto') return t('inspection.actorAuto');
        if (record.actor === 'system') return t('inspection.actorSystem');
        return t('inspection.actorUser');
    }
    function timeText(iso) {
        if (!iso) return '—';
        const date = new Date(iso);
        if (!Number.isFinite(date.getTime())) return '—';
        return date.toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        });
    }
    function nodeLabel(item) {
        return item.name || `${item.protocol || ''} ${item.server || ''}:${item.port || ''}`.trim();
    }

    async function load() {
        loading.value = true;
        loadError.value = '';
        try {
            const [blacklistResult, nodesResult] = await Promise.all([
                fetchBlacklist(),
                fetchInspectionNodes(),
            ]);
            if (!blacklistResult.success) {
                loadError.value = blacklistResult.error || '';
                return;
            }
            records.value = Array.isArray(blacklistResult.data) ? blacklistResult.data : [];
            knownNodes.value =
                nodesResult.success && Array.isArray(nodesResult.data) ? nodesResult.data : [];
            selectedRecords.value = new Set(
                [...selectedRecords.value].filter((fp) =>
                    records.value.some((record) => record.fingerprint === fp)
                )
            );
        } finally {
            loading.value = false;
        }
    }
    onMounted(load);

    function toggleRecord(fingerprint) {
        const next = new Set(selectedRecords.value);
        if (next.has(fingerprint)) next.delete(fingerprint);
        else next.add(fingerprint);
        selectedRecords.value = next;
    }
    function toggleManual(fingerprint) {
        const next = new Set(selectedManual.value);
        if (next.has(fingerprint)) next.delete(fingerprint);
        else next.add(fingerprint);
        selectedManual.value = next;
    }

    async function restore(fingerprints) {
        if (!fingerprints.length || busy.value) return;
        busy.value = 'restore';
        try {
            const result = await restoreBlacklistNodes(fingerprints);
            if (!result.success) {
                showToast(t('inspection.actionFailed', { message: result.error || '' }), 'error');
                return;
            }
            showToast(
                t('inspection.restoreDone', { count: result.data?.restored?.length || 0 }),
                'success'
            );
            selectedRecords.value = new Set();
            await load();
        } finally {
            busy.value = '';
        }
    }

    async function cleanupStale() {
        const stale = staleRecords.value;
        if (!stale.length || busy.value) return;
        const ok = await confirmAction({
            message: t('inspection.cleanupConfirm', { count: stale.length }),
            variant: 'danger',
        });
        if (!ok) return;
        busy.value = 'cleanup';
        try {
            const result = await cleanupStaleBlacklist(stale.map((r) => r.fingerprint));
            if (!result.success) {
                showToast(t('inspection.actionFailed', { message: result.error || '' }), 'error');
                return;
            }
            showToast(
                t('inspection.cleanupDone', { count: result.data?.cleaned?.length || 0 }),
                'success'
            );
            await load();
        } finally {
            busy.value = '';
        }
    }

    async function openPreview(candidates) {
        if (busy.value) return;
        const refs = candidates.map((node) => ({
            fingerprint: node.fingerprint,
            name: node.name || '',
            protocol: node.protocol || '',
            server: node.server || '',
            port: node.port || 0,
            confidence: node.confidence || 'low',
            origin: node.origin || 'unknown',
            sourceId: node.sourceId || null,
            sourceName: node.sourceName || '',
        }));
        busy.value = 'preview';
        try {
            const result = await previewBlacklistExclude(refs, excludeReason.value);
            if (!result.success) {
                showToast(t('inspection.actionFailed', { message: result.error || '' }), 'error');
                return;
            }
            previewRefs.value = refs;
            preview.value = result.data;
        } finally {
            busy.value = '';
        }
    }

    function previewByMode(mode) {
        return openPreview(selectExcludeCandidates(knownNodes.value, mode));
    }
    function previewSelectedManual() {
        return openPreview(
            manualNodes.value.filter((node) => selectedManual.value.has(node.fingerprint))
        );
    }

    async function confirmExclude() {
        if (!preview.value?.toExclude?.length || busy.value) return;
        busy.value = 'exclude';
        try {
            const result = await excludeBlacklistNodes(previewRefs.value, excludeReason.value);
            if (!result.success) {
                showToast(t('inspection.actionFailed', { message: result.error || '' }), 'error');
                return;
            }
            showToast(
                t('inspection.excludeDone', { count: result.data?.excluded?.length || 0 }),
                'success'
            );
            preview.value = null;
            previewRefs.value = [];
            selectedManual.value = new Set();
            await load();
        } finally {
            busy.value = '';
        }
    }
</script>

<template>
    <section class="surface-card core-panel" data-testid="blacklist-manager">
        <h2><GlassIcon name="shield" :size="18" /> {{ t('inspection.manageTitle') }}</h2>
        <p class="core-sub">{{ t('inspection.manageDesc') }}</p>

        <div class="bl-toolbar">
            <span class="bl-count">
                {{ t('inspection.excludedCount', { count: records.length }) }} ·
                {{ t('inspection.knownNodes', { count: knownNodes.length }) }}
            </span>
            <GlassButton icon="refresh" :loading="loading" @click="load">
                {{ t('inspection.refreshList') }}
            </GlassButton>
        </div>

        <p v-if="loading" class="field-hint" role="status">{{ t('inspection.loading') }}</p>
        <p v-else-if="loadError" class="field-error" role="alert">
            {{ t('inspection.loadFailed', { message: loadError }) }}
        </p>
        <template v-else>
            <p v-if="records.length === 0" class="bl-empty">{{ t('inspection.noExcluded') }}</p>
            <ul v-else class="bl-list">
                <li v-for="record in records" :key="record.fingerprint" class="bl-row">
                    <label class="bl-check">
                        <input
                            type="checkbox"
                            :checked="selectedRecords.has(record.fingerprint)"
                            :aria-label="nodeLabel(record)"
                            @change="toggleRecord(record.fingerprint)"
                        />
                    </label>
                    <div class="bl-main">
                        <span class="bl-name">{{ nodeLabel(record) }}</span>
                        <span class="bl-meta">
                            {{ originText(record) }}
                            <template v-if="record.sourceName"> · {{ record.sourceName }}</template>
                            · {{ actorText(record) }} · {{ timeText(record.excludedAt) }}
                            <template v-if="record.reason"> · {{ record.reason }}</template>
                        </span>
                    </div>
                    <span
                        class="bl-status"
                        :class="{ 'bl-status--candidate': record.status === 'candidate' }"
                    >
                        {{
                            record.status === 'candidate'
                                ? t('inspection.statusCandidate')
                                : t('inspection.statusExcluded')
                        }}
                    </span>
                    <GlassButton
                        :disabled="Boolean(busy)"
                        @click="restore([record.fingerprint])"
                    >
                        {{ t('inspection.restore') }}
                    </GlassButton>
                </li>
            </ul>

            <div class="bl-actions">
                <GlassButton
                    :disabled="selectedRecords.size === 0 || Boolean(busy)"
                    @click="restore([...selectedRecords])"
                >
                    {{ t('inspection.restoreSelected', { count: selectedRecords.size }) }}
                </GlassButton>
                <GlassButton
                    variant="danger"
                    icon="trash"
                    :disabled="staleRecords.length === 0 || Boolean(busy)"
                    @click="cleanupStale"
                >
                    {{ t('inspection.cleanupStale', { count: staleRecords.length }) }}
                </GlassButton>
            </div>
            <p class="field-hint">
                {{
                    staleRecords.length
                        ? t('inspection.cleanupStaleHint')
                        : t('inspection.noStale')
                }}
            </p>

            <h3 class="bl-subtitle">{{ t('inspection.excludeTitle') }}</h3>
            <p class="core-sub">{{ t('inspection.excludeDesc') }}</p>
            <div class="bl-actions">
                <GlassButton :disabled="Boolean(busy)" @click="previewByMode('unavailable')">
                    {{ t('inspection.excludeUnavailable') }}
                </GlassButton>
                <GlassButton :disabled="Boolean(busy)" @click="previewByMode('risk')">
                    {{ t('inspection.excludeRisk') }}
                </GlassButton>
                <GlassButton :disabled="Boolean(busy)" @click="previewByMode('risk-fair')">
                    {{ t('inspection.excludeRiskFair') }}
                </GlassButton>
            </div>

            <p class="field-hint">{{ t('inspection.manualSelectHint') }}</p>
            <p v-if="manualNodes.length === 0" class="bl-empty">
                {{ t('inspection.noManualNodes') }}
            </p>
            <ul v-else class="bl-manual">
                <li v-for="node in manualNodes" :key="node.fingerprint">
                    <label class="check-row bl-manual-row">
                        <input
                            type="checkbox"
                            :checked="selectedManual.has(node.fingerprint)"
                            @change="toggleManual(node.fingerprint)"
                        />
                        <span class="bl-name">{{ nodeLabel(node) }}</span>
                        <span class="bl-meta">{{ node.protocol }} · {{ node.server }}:{{ node.port }}</span>
                    </label>
                </li>
            </ul>
            <div class="bl-actions">
                <GlassButton
                    :disabled="selectedManual.size === 0 || Boolean(busy)"
                    @click="previewSelectedManual"
                >
                    {{ t('inspection.excludeSelectedManual', { count: selectedManual.size }) }}
                </GlassButton>
            </div>

            <div v-if="preview" class="bl-preview" role="region" :aria-label="t('inspection.previewTitle')">
                <h3 class="bl-subtitle">{{ t('inspection.previewTitle') }}</h3>
                <p class="bl-preview-summary">
                    {{ t('inspection.previewToExclude', { count: preview.toExclude?.length || 0 }) }}
                    <template v-if="preview.alreadyExcluded?.length">
                        · {{ t('inspection.previewAlready', { count: preview.alreadyExcluded.length }) }}
                    </template>
                    <template v-if="preview.lowConfidence?.length">
                        · {{ t('inspection.previewLow', { count: preview.lowConfidence.length }) }}
                    </template>
                    <template v-if="preview.invalid?.length">
                        · {{ t('inspection.previewInvalid', { count: preview.invalid.length }) }}
                    </template>
                </p>
                <p v-if="!preview.toExclude?.length" class="bl-empty">
                    {{ t('inspection.previewEmpty') }}
                </p>
                <ul v-else class="bl-list">
                    <li v-for="item in preview.toExclude" :key="item.fingerprint" class="bl-row">
                        <div class="bl-main">
                            <span class="bl-name">{{ nodeLabel(item) }}</span>
                            <span class="bl-meta">
                                {{ item.protocol }} · {{ item.server }}:{{ item.port }}
                                <template v-if="item.sourceName"> · {{ item.sourceName }}</template>
                            </span>
                        </div>
                    </li>
                </ul>
                <label class="field-label" for="bl-exclude-reason">
                    {{ t('inspection.excludeReason') }}
                </label>
                <input id="bl-exclude-reason" v-model="excludeReason" class="field-input" />
                <div class="bl-actions">
                    <GlassButton @click="preview = null">{{ t('inspection.cancel') }}</GlassButton>
                    <GlassButton
                        variant="danger"
                        :loading="busy === 'exclude'"
                        :disabled="!preview.toExclude?.length"
                        @click="confirmExclude"
                    >
                        {{ t('inspection.confirmExclude') }}
                    </GlassButton>
                </div>
            </div>
        </template>
    </section>
</template>

<style scoped>
    .bl-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--gap-grid);
        flex-wrap: wrap;
        margin-bottom: 10px;
    }
    .bl-count { font-size: var(--caption-size); color: var(--text-2); font-weight: 650; }
    .bl-empty { color: var(--text-3); font-size: var(--body-size); margin: 8px 0; }
    .bl-list, .bl-manual { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .bl-manual { max-height: 260px; overflow-y: auto; }
    .bl-row {
        display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
        padding: 10px 12px; border-radius: var(--inner-radius); background: var(--surface-2);
    }
    .bl-check input, .bl-manual-row input { width: 20px; height: 20px; accent-color: var(--accent); }
    .bl-main { flex: 1 1 180px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .bl-name { color: var(--text-1); font-weight: 650; font-size: var(--body-size); overflow-wrap: anywhere; }
    .bl-meta { color: var(--text-3); font-size: var(--caption-size); overflow-wrap: anywhere; }
    .bl-status {
        padding: 2px 9px; border-radius: var(--radius-pill); font-size: var(--caption-size);
        font-weight: 700; color: var(--danger); background: color-mix(in srgb, var(--danger) 12%, transparent);
    }
    .bl-status--candidate { color: var(--warning); background: color-mix(in srgb, var(--warning) 14%, transparent); }
    .bl-actions { display: flex; gap: var(--gap-actions); flex-wrap: wrap; margin-top: 12px; }
    .bl-subtitle { margin: 20px 0 6px; font-size: var(--body-size); color: var(--text-1); }
    .bl-manual-row { gap: 10px; padding: 6px 10px; border-radius: var(--inner-radius); background: var(--surface-2); flex-wrap: wrap; }
    .bl-preview {
        margin-top: 16px; padding: 14px; border-radius: var(--inner-radius);
        border: 1px solid var(--border-standard); background: var(--surface-1);
    }
    .bl-preview .bl-subtitle { margin-top: 0; }
    .bl-preview-summary { font-size: var(--caption-size); color: var(--text-2); margin: 0 0 10px; }
    .bl-preview .field-label { margin-top: 12px; }
</style>
