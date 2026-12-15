<script setup>
    import { computed, ref } from 'vue';
    import { RouterLink, useRouter } from 'vue-router';
    import { storeToRefs } from 'pinia';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassButton from '../components/glass/GlassButton.vue';
    import MaskedHeading from '../components/MaskedHeading.vue';
    import FluidTrafficCard from '../components/glass/FluidTrafficCard.vue';
    import AddSourceSheet from '../components/features/AddSourceSheet.vue';
    import { formatBytes } from '../shared/utils.js';
    import { useDataStore } from '../stores/useDataStore.js';
    import { useToastStore } from '../stores/toast.js';
    import { useI18n } from '../i18n/index.js';
    import { isManualNodeEntry } from '../composables/manual-nodes/filters.js';
    import { latestSubscriptionUpdate } from '../utils/subscription-last-update.js';
    import { getSubscriptionTrafficState } from '../utils/dashboard-deeplink.js';
    import { copyTextToClipboard } from '../utils/clipboard.js';
    import { getProfileShareIdentifier } from '../utils/profile-link.js';

    const { t, locale } = useI18n();
    const router = useRouter();
    const dataStore = useDataStore();
    const { subscriptions, profiles, settings, isLoading } = storeToRefs(dataStore);
    const { showToast } = useToastStore();
    const showAdd = ref(false);
    const isEmpty = computed(() => !isLoading.value && airportSubs.value.length === 0 && manualNodes.value.length === 0);

    const airportSubs = computed(() => (subscriptions.value || []).filter((s) => !isManualNodeEntry(s)));
    const manualNodes = computed(() => (subscriptions.value || []).filter((s) => isManualNodeEntry(s)));
    const totalNodes = computed(
        () =>
            airportSubs.value.reduce((sum, s) => sum + Number(s.nodeCount || 0), 0) +
            manualNodes.value.length
    );
    const lastRefresh = computed(() => {
        const latest = latestSubscriptionUpdate(airportSubs.value);
        if (latest === null) return t('shell.metricNever');
        return new Date(latest).toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        });
    });

    const remainingTraffic = computed(() =>
        airportSubs.value.reduce((sum, sub) => {
            if (!sub.enabled || sub.excludeTraffic || !sub.userInfo?.total) return sum;
            const used = Number(sub.userInfo.upload || 0) + Number(sub.userInfo.download || 0);
            return sum + Math.max(0, Number(sub.userInfo.total) - used);
        }, 0)
    );
    const totalTraffic = computed(() =>
        airportSubs.value.reduce(
            (sum, sub) => (sub.enabled && !sub.excludeTraffic ? sum + Number(sub.userInfo?.total || 0) : sum),
            0
        )
    );
    const usedTraffic = computed(() => Math.max(0, totalTraffic.value - remainingTraffic.value));
    const metrics = computed(() => [
        {
            id: 'sources',
            label: t('shell.metricSubscriptions'),
            value: airportSubs.value.length,
            hint: t('shell.metricEnabled', { count: airportSubs.value.filter((s) => s.enabled).length }),
            icon: 'sources',
            path: '/sources?tab=subscriptions',
        },
        {
            id: 'nodes',
            label: t('shell.metricNodes'),
            value: totalNodes.value,
            hint: t('shell.metricManualNodes', { count: manualNodes.value.length }),
            icon: 'nodes',
            path: '/sources?tab=nodes',
        },
        {
            id: 'profiles',
            label: t('shell.metricProfiles'),
            value: (profiles.value || []).length,
            hint: t('shell.metricEnabled', {
                count: (profiles.value || []).filter((p) => p.enabled !== false).length,
            }),
            icon: 'profiles',
            path: '/profiles',
        },
        {
            id: 'traffic',
            label: t('shell.core.metricTraffic'),
            value: formatBytes(remainingTraffic.value),
            hint: `${t('shell.metricLastRefresh')} ${lastRefresh.value}`,
            icon: 'database',
            path: '/sources?tab=subscriptions',
        },
    ]);

    const pending = computed(() => {
        const now = Date.now();
        const items = [];
        const referenced = new Set();
        for (const profile of profiles.value || []) {
            for (const id of profile.subscriptions || []) referenced.add(id);
        }
        for (const sub of airportSubs.value) {
            const name = sub.name || sub.id;
            if (sub.lastError) {
                items.push({ id: `err-${sub.id}`, tone: 'danger', label: t('shell.pendingFailed'), name, path: `/sources?tab=subscriptions&status=error&focus=${sub.id}` });
                continue;
            }
            const traffic = getSubscriptionTrafficState(sub, now);
            if (traffic === 'expired') {
                items.push({ id: `exp-${sub.id}`, tone: 'danger', label: t('shell.pendingExpired'), name, path: `/sources?tab=subscriptions&status=expired&focus=${sub.id}` });
            } else if (traffic === 'low') {
                items.push({ id: `low-${sub.id}`, tone: 'warning', label: t('shell.pendingLowTraffic'), name, path: `/sources?tab=subscriptions&status=low-traffic&focus=${sub.id}` });
            } else {
                const expire = Number(sub.userInfo?.expire || 0) * 1000;
                if (sub.enabled && expire > now && expire - now <= 7 * 24 * 3600 * 1000) {
                    items.push({ id: `soon-${sub.id}`, tone: 'warning', label: t('shell.pendingExpiring'), name, path: `/sources?tab=subscriptions&focus=${sub.id}` });
                }
            }
            if (sub.enabled && !sub.lastError && Number(sub.nodeCount || 0) === 0 && sub.lastUpdate) {
                items.push({ id: `zero-${sub.id}`, tone: 'warning', label: t('shell.core.pendingZeroNodes'), name, path: `/sources?tab=subscriptions&status=zero-nodes&focus=${sub.id}` });
            }
            if ((profiles.value || []).length > 0 && sub.enabled && !referenced.has(sub.id)) {
                items.push({ id: `unref-${sub.id}`, tone: 'info', label: t('shell.pendingUnreferenced'), name, path: '/profiles' });
            }
        }
        return items;
    });

    const quickProfiles = computed(() =>
        (profiles.value || []).filter((p) => p.enabled !== false).slice(0, 5)
    );

    async function copyProfile(profile) {
        const token = settings.value?.profileToken || 'profiles';
        const link = `${window.location.origin}/${token}/${getProfileShareIdentifier(profile)}`;
        const ok = await copyTextToClipboard(link);
        showToast(ok ? t('shell.public.copied') : t('shell.public.copyFailed'), ok ? 'success' : 'error');
    }
</script>

<template>
    <div class="overview">
        <header class="overview-head">
            <div>
                <MaskedHeading :text="t('shell.overviewTitle')" />
                <p>{{ t('shell.overviewSubtitle') }}</p>
            </div>
            <GlassButton variant="primary" icon="plus" @click="showAdd = true">
                {{ t('shell.addSubscription') }}
            </GlassButton>
        </header>

        <section v-if="isEmpty" class="surface-card overview-first">
            <span class="overview-metric-icon"><GlassIcon name="sources" :size="22" /></span>
            <h2>{{ t('shell.core.firstTitle') }}</h2>
            <p>{{ t('shell.core.firstBody') }}</p>
            <GlassButton variant="primary" icon="plus" @click="showAdd = true">
                {{ t('shell.core.firstAction') }}
            </GlassButton>
        </section>

        <section v-if="isLoading && airportSubs.length === 0" class="overview-metrics" aria-busy="true">
            <div v-for="i in 4" :key="i" class="surface-card overview-metric overview-skeleton"></div>
        </section>
        <section v-else class="overview-metrics stagger-in">
            <template v-for="metric in metrics" :key="metric.id">
                <RouterLink v-if="metric.id === 'traffic'" :to="metric.path" class="overview-metric-link">
                    <FluidTrafficCard :icon="metric.icon" :label="metric.label" :value-text="metric.value" :hint="metric.hint" :used="usedTraffic" :total="totalTraffic" />
                </RouterLink>
                <RouterLink v-else :to="metric.path" class="surface-card overview-metric">
                    <span class="overview-metric-icon"><GlassIcon :name="metric.icon" :size="19" /></span>
                    <span class="overview-metric-label">{{ metric.label }}</span>
                    <span class="overview-metric-value">{{ metric.value }}</span>
                    <span v-if="metric.hint" class="overview-metric-hint">{{ metric.hint }}</span>
                </RouterLink>
            </template>
        </section>

        <div class="overview-grid stagger-in">
            <section class="surface-card overview-panel">
                <h2>{{ t('shell.pendingTitle') }}</h2>
                <p v-if="pending.length === 0" class="overview-empty">{{ t('shell.pendingEmpty') }}</p>
                <ul v-else class="overview-pending">
                    <li v-for="item in pending.slice(0, 12)" :key="item.id">
                        <RouterLink :to="item.path" class="overview-pending-item">
                            <span class="overview-dot" :class="`overview-dot--${item.tone}`"></span>
                            <span class="overview-pending-label">{{ item.label }}</span>
                            <span class="overview-pending-name">{{ item.name }}</span>
                            <GlassIcon name="chevronRight" :size="16" />
                        </RouterLink>
                    </li>
                </ul>
            </section>

            <section class="surface-card overview-panel">
                <h2>{{ t('shell.quickTitle') }}</h2>
                <div class="overview-quick-actions">
                    <GlassButton icon="plus" @click="showAdd = true">
                        {{ t('shell.core.addNode') }}
                    </GlassButton>
                    <GlassButton icon="upload" @click="showAdd = true">
                        {{ t('shell.bulkImport') }}
                    </GlassButton>
                    <GlassButton icon="plus" @click="router.push('/profiles?action=add')">
                        {{ t('shell.addProfile') }}
                    </GlassButton>
                </div>
                <p class="overview-quick-label">{{ t('shell.quickCopyProfile') }}</p>
                <p v-if="quickProfiles.length === 0" class="overview-empty">{{ t('shell.quickNoProfiles') }}</p>
                <ul v-else class="overview-pending">
                    <li v-for="profile in quickProfiles" :key="profile.id">
                        <button type="button" class="overview-pending-item" @click="copyProfile(profile)">
                            <GlassIcon name="copy" :size="16" />
                            <span class="overview-pending-name">{{ profile.name || profile.id }}</span>
                        </button>
                    </li>
                </ul>
            </section>
        </div>
        <AddSourceSheet v-model:show="showAdd" />
    </div>
</template>

<style scoped>
    .overview-first {
        display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
        padding: var(--card-pad-lg); border-radius: var(--card-radius); margin-bottom: var(--gap-grid);
    }
    .overview-first h2 { font-size: 20px; margin: 4px 0 0; color: var(--text-1); }
    .overview-first p { margin: 0 0 10px; color: var(--text-3); font-size: var(--body-size); line-height: 1.6; max-width: 520px; }
    .overview-head {
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: var(--gap-stack);
        flex-wrap: wrap;
        margin-bottom: var(--head-gap);
    }
    .overview-head h1 {
        font-size: var(--title-size);
        margin: 0;
        color: var(--text-1);
    }
    .overview-head p {
        margin: 4px 0 0;
        color: var(--text-3);
        font-size: var(--subtitle-size);
    }
    .overview-metrics {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--gap-grid);
        margin-bottom: var(--gap-grid);
    }
    @media (min-width: 900px) {
        .overview-metrics {
            grid-template-columns: repeat(4, minmax(0, 1fr));
        }
    }
    .overview-metric {
        height: 100%;
        min-height: 144px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: var(--card-pad);
        border-radius: var(--card-radius);
        text-decoration: none;
        color: var(--text-1);
        min-width: 0;
        transition: transform var(--duration-base) var(--ease-spring), border-color var(--duration-fast) var(--ease-out);
    }
    @media (hover: hover) and (pointer: fine) {
        .overview-metric:hover { transform: translateY(-2px); border-color: var(--border-standard); }
    }
    .overview-metric:active { transform: scale(0.99); }
    .overview-metric-link { text-decoration: none; color: var(--text-1); min-width: 0; display: block; height: 100%; transition: transform var(--duration-base) var(--ease-spring); }
    @media (hover: hover) and (pointer: fine) { .overview-metric-link:hover { transform: translateY(-2px); } .overview-metric-link:hover :deep(.fluid-traffic) { border-color: var(--border-standard); } }
    .overview-metric-link:active { transform: scale(0.99); }
    .overview-metric-icon {
        width: 38px;
        height: 38px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: var(--radius-pill);
        background: var(--surface-hover);
        color: var(--text-2);
        margin-bottom: 8px;
    }
    .overview-metric-label {
        font-size: var(--caption-size);
        color: var(--text-3);
    }
    .overview-metric-value {
        font-size: 26px;
        font-weight: 700;
        letter-spacing: -0.02em;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .overview-metric-hint {
        font-size: var(--micro-size);
        color: var(--text-3);
    }
    .overview-skeleton {
        min-height: 144px;
        opacity: 0.55;
    }
    .overview-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--gap-grid);
    }
    @media (min-width: 900px) {
        .overview-grid {
            grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
        }
    }
    .overview-panel {
        padding: var(--card-pad);
        border-radius: var(--card-radius);
        min-width: 0;
    }
    .overview-panel h2 {
        font-size: var(--section-title-size);
        margin: 0 0 var(--gap-grid);
        color: var(--text-1);
    }
    .overview-empty {
        color: var(--text-3);
        font-size: var(--body-size);
        margin: 0;
        padding: 10px 0;
    }
    .overview-pending {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
    }
    .overview-pending-item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        min-height: var(--control-h);
        padding: 9px 10px;
        border: 0;
        border-radius: var(--item-radius);
        background: transparent;
        color: var(--text-1);
        font-size: var(--body-size);
        text-align: left;
        text-decoration: none;
        cursor: pointer;
    }
    .overview-pending-item:hover {
        background: var(--surface-hover);
    }
    .overview-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
    }
    .overview-dot--danger {
        background: var(--danger);
    }
    .overview-dot--warning {
        background: var(--warning);
    }
    .overview-dot--info {
        background: var(--accent);
    }
    .overview-pending-label {
        font-weight: 600;
        flex-shrink: 0;
    }
    .overview-pending-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--text-2);
    }
    .overview-quick-actions {
        display: flex;
        gap: var(--gap-actions);
        flex-wrap: wrap;
        margin-bottom: var(--gap-stack);
    }
    .overview-quick-label {
        font-size: var(--micro-size);
        font-weight: 650;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--text-3);
        margin: 0 0 6px;
    }
    @media (prefers-reduced-motion: reduce) {
        .overview-metric {
            transition: none;
        }
        .overview-metric:hover,
        .overview-metric-link:hover {
            transform: none;
        }
    }
</style>
