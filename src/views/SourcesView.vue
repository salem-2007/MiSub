<script setup>
    import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue';
    import { useRoute, useRouter } from 'vue-router';
    import GlassButton from '../components/glass/GlassButton.vue';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassSheet from '../components/glass/GlassSheet.vue';
    import FluidTrafficCard from '../components/glass/FluidTrafficCard.vue';
    import AddSourceSheet from '../components/features/AddSourceSheet.vue';
    import SubscriptionEditModal from '../components/modals/SubscriptionEditModal.vue';
    import ManualNodeEditModal from '../components/modals/ManualNodeEditModal.vue';
    import ManualNodeDedupModal from '../components/modals/ManualNodeDedupModal.vue';
    import BatchGroupModal from '../components/modals/BatchGroupModal.vue';
    import { useDataStore } from '../stores/useDataStore.js';
    import { useToastStore } from '../stores/toast.js';
    import { useSubscriptions } from '../composables/useSubscriptions.js';
    import { useManualNodes } from '../composables/useManualNodes.js';
    import { useSubscriptionForms } from '../composables/useSubscriptionForms.js';
    import { useNodeForms } from '../composables/useNodeForms.js';
    import { confirmAction } from '../composables/useConfirm.js';
    import { countryCodeMap } from '../composables/manual-nodes/filters.js';
    import { createAirportGroupId } from '../utils/airport-identity.js';
    import {
        resolveSubscriptionStatusFilter,
        matchesSubscriptionStatus,
        getSubscriptionTrafficState,
    } from '../utils/dashboard-deeplink.js';
    import { copyTextToClipboard } from '../utils/clipboard.js';
    import { readPreference, writePreference } from '../utils/local-preference.js';
    import { normalizeNodeSort, sortNodesForDisplay } from '../utils/node-sort.js';
    import { formatBytes } from '../shared/utils.js';
    import { useI18n } from '../i18n/index.js';

    /**
     * 订阅源主从页：左精简列表（状态点/节点数/流量到期/最近更新），右 inspector；
     * 移动端 inspector 全屏抽屉。分段切换、批量浮动栏、拖拽排序、搜索+状态/协议/地区筛选。
     * 编辑走存量弹窗（高级字段不丢），添加统一走 AddSourceSheet。长列表行无 backdrop-filter。
     */
    const { t, locale } = useI18n();
    const route = useRoute();
    const router = useRouter();
    const dataStore = useDataStore();
    const { markDirty } = dataStore;
    const { showToast } = useToastStore();

    const tab = computed(() => (route.query.tab === 'nodes' ? 'nodes' : 'subscriptions'));
    function setTab(next) {
        if (next === tab.value) return;
        selected.value = new Set();
        inspectorId.value = null;
        router.replace({ path: '/sources', query: { ...route.query, tab: next } }).catch(() => {});
    }

    const subsApi = useSubscriptions(markDirty);
    const nodesApi = useManualNodes(markDirty);
    const {
        showModal: showSubModal, isNew: isNewSub, editingSubscription,
        openEdit: openEditSub, handleSave: handleSaveSub,
    } = useSubscriptionForms({ addSubscription: subsApi.addSubscription, updateSubscription: subsApi.updateSubscription });
    const {
        showModal: showNodeModal, isNew: isNewNode, editingNode,
        openEdit: openEditNode, handleUrlInput, handleSave: handleSaveNode,
    } = useNodeForms({ addNode: nodesApi.addNode, updateNode: nodesApi.updateNode });

    const persistenceEnabled = computed(() => {
        const config = dataStore.settings || {};
        return config.capabilities?.available === true && config.enableNodePersistence === true;
    });

    const showAdd = ref(false);
    const search = ref('');
    const statusFilter = ref('');
    const protocolFilter = ref('');
    const regionFilter = ref('');
    const selected = ref(new Set());
    const inspectorId = ref(null);
    const inspectorOpenMobile = ref(false);
    const dragId = ref(null);
    const showBatchGroup = ref(false);
    const showGroupManage = ref(false);
    const showDedup = ref(false);
    const dedupPlan = ref(null);
    const airportGroupName = ref('');
    const showPreview = ref(false);
    // 节点展示排序（本地偏好，不进后端数据）：只影响本页展示/管理顺序，
    // 不改变存储顺序与订阅输出顺序（输出顺序归处理规则的排序算子）。
    const nodeSort = ref(
        readPreference('misub:node-sort', normalizeNodeSort, { key: 'manual', dir: 'asc' })
    );
    watch(nodeSort, (value) => writePreference('misub:node-sort', value), { deep: true });
    const nodeSortAuto = computed(() => tab.value === 'nodes' && nodeSort.value.key !== 'manual');
    const hasLatencyResults = computed(() =>
        Object.values(nodesApi.pingResults.value || {}).some((r) => r?.status === 'ok')
    );
    const showQr = ref(false);
    const qrUrl = ref('');
    const qrTitle = ref('');

    const NodePreviewModal = defineAsyncComponent(() => import('../components/modals/NodePreview/NodePreviewModal.vue'));
    const QRCodeModal = defineAsyncComponent(() => import('../components/modals/QRCodeModal.vue'));
    const GroupManagementModal = defineAsyncComponent(() => import('../components/modals/GroupManagementModal.vue'));

    const allItems = computed(() => (tab.value === 'subscriptions' ? subsApi.subscriptions.value : nodesApi.manualNodes.value));
    const protocols = computed(() => [...new Set(nodesApi.manualNodes.value.map((n) => protocolOf(n)).filter(Boolean))]);
    const regions = computed(() => Object.entries(countryCodeMap).map(([code, names]) => ({ code, label: names[1] || code })));

    function protocolOf(item) { return String(item?.url || '').split('://')[0].toLowerCase(); }
    function regionOf(item) {
        const name = String(item?.name || '');
        for (const [code, names] of Object.entries(countryCodeMap)) {
            if (names.some((n) => n && name.includes(n))) return code;
        }
        return '';
    }
    function statusOf(item) {
        if (!item.enabled) return 'disabled';
        if (item.lastError) return 'error';
        const traffic = getSubscriptionTrafficState(item);
        if (traffic === 'expired') return 'expired';
        if (traffic === 'low') return 'low-traffic';
        return 'enabled';
    }
    const visibleItems = computed(() => {
        const q = search.value.trim().toLowerCase();
        const filtered = allItems.value.filter((item) => {
            if (q) {
                const hay = [item.name, item.url, item.notes, item.group, item.website].filter(Boolean).join(' ').toLowerCase();
                if (!hay.includes(q)) return false;
            }
            if (statusFilter.value) {
                if (tab.value === 'subscriptions') {
                    if (statusFilter.value === 'enabled') {
                        if (!item.enabled) return false;
                    } else if (!matchesSubscriptionStatus(item, statusFilter.value)) return false;
                } else if (statusOf(item) !== statusFilter.value) return false;
            }
            if (protocolFilter.value && protocolOf(item) !== protocolFilter.value) return false;
            if (regionFilter.value && regionOf(item) !== regionFilter.value) return false;
            return true;
        });
        if (tab.value !== 'nodes') return filtered;
        return sortNodesForDisplay(filtered, nodeSort.value, {
            protocolOf,
            regionOf,
            latencyOf: (item) => {
                const result = nodesApi.pingResults.value[item.id];
                return result?.status === 'ok' && Number.isFinite(result.latency)
                    ? result.latency
                    : null;
            },
        });
    });
    const inspector = computed(() => allItems.value.find((i) => i.id === inspectorId.value) || null);
    watch(inspector, (item) => { airportGroupName.value = item?.airportIdentity?.name || ''; });

    function openInspector(item) {
        inspectorId.value = item.id;
        if (window.innerWidth < 1024) inspectorOpenMobile.value = true;
    }
    function applyQuery() {
        if (route.query.action === 'add' || route.query.action === 'bulk-import') {
            showAdd.value = true;
            const query = { ...route.query };
            delete query.action;
            router.replace({ path: route.path, query }).catch(() => {});
        }
        const status = resolveSubscriptionStatusFilter(route.query.status);
        if (status && status !== 'all') statusFilter.value = status;
        if (route.query.focus) {
            const item = allItems.value.find((i) => i.id === route.query.focus);
            if (item) openInspector(item);
        }
    }
    onMounted(applyQuery);
    watch(() => [route.query.action, route.query.focus, route.query.status, tab.value], applyQuery);
    watch(allItems, () => { if (route.query.focus && !inspector.value) applyQuery(); });

    function toggleSelect(id) {
        const next = new Set(selected.value);
        if (next.has(id)) next.delete(id); else next.add(id);
        selected.value = next;
    }
    function selectAllVisible() { selected.value = new Set(visibleItems.value.map((i) => i.id)); }
    function invertSelection() {
        const next = new Set();
        for (const item of visibleItems.value) if (!selected.value.has(item.id)) next.add(item.id);
        selected.value = next;
    }
    const selectedItems = computed(() => allItems.value.filter((i) => selected.value.has(i.id)));
    function batchSetEnabled(enabled) {
        for (const item of selectedItems.value) dataStore.updateSubscription(item.id, { ...item, enabled });
        markDirty();
    }
    async function batchDelete() {
        const ok = await confirmAction({ message: t('shell.core.confirmDelete', { count: selectedItems.value.length }), variant: 'danger' });
        if (!ok) return;
        const ids = selectedItems.value.map((i) => i.id);
        if (tab.value === 'subscriptions') ids.forEach((id) => subsApi.deleteSubscription(id));
        else nodesApi.batchDeleteNodes(ids);
        selected.value = new Set();
        if (ids.includes(inspectorId.value)) inspectorId.value = null;
    }
    async function batchRefresh() {
        for (const item of selectedItems.value) {
            if (tab.value === 'subscriptions') await subsApi.handleUpdateNodeCount(item.id);
            else nodesApi.pingNodeId(item.id);
        }
    }
    function onBatchGroup(groupName) {
        nodesApi.batchUpdateGroup([...selected.value], groupName);
        selected.value = new Set();
    }
    function onDrop(target) {
        if (nodeSortAuto.value) return; // 自动排序时拖拽禁用，避免与展示顺序打架
        if (!dragId.value || dragId.value === target.id) return;
        const list = [...allItems.value];
        const from = list.findIndex((i) => i.id === dragId.value);
        const to = list.findIndex((i) => i.id === target.id);
        if (from < 0 || to < 0) return;
        const [moved] = list.splice(from, 1);
        list.splice(to, 0, moved);
        if (tab.value === 'subscriptions') subsApi.reorderSubscriptions(list);
        else nodesApi.reorderManualNodes(list);
        dragId.value = null;
    }
    function trafficText(item) {
        const info = item.userInfo;
        if (!info?.total) return '';
        const used = Number(info.upload || 0) + Number(info.download || 0);
        return `${formatBytes(used)} / ${formatBytes(Number(info.total))}`;
    }
    function trafficUsed(item) {
        const info = item.userInfo;
        return info?.total ? Number(info.upload || 0) + Number(info.download || 0) : 0;
    }
    function trafficRatio(item) {
        const total = Number(item.userInfo?.total || 0);
        return total ? Math.min(100, Math.max(0, Math.round((1 - trafficUsed(item) / total) * 100))) : 0;
    }
    function expireText(item) {
        const expire = Number(item.userInfo?.expire || 0);
        if (!expire) return '';
        return new Date(expire * 1000).toLocaleDateString(locale.value === 'en-US' ? 'en-US' : 'zh-CN');
    }
    function updatedText(item) {
        if (!item.lastUpdate) return '';
        const date = new Date(item.lastUpdate);
        if (!Number.isFinite(date.getTime())) return '';
        return date.toLocaleString(locale.value === 'en-US' ? 'en-US' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    }
    function latencyText(item) {
        const result = nodesApi.pingResults.value[item.id];
        if (!result) return '';
        if (result.status === 'loading') return '...';
        if (result.status === 'ok') return `${result.latency} ms`;
        return t('shell.core.fetchFailed');
    }
    async function copyUrl(item) {
        const ok = await copyTextToClipboard(item.url || '');
        showToast(ok ? t('shell.public.copied') : t('shell.public.copyFailed'), ok ? 'success' : 'error');
    }
    function openQr(item) { qrUrl.value = item.url || ''; qrTitle.value = item.name || ''; showQr.value = true; }
    async function deleteOne(item) {
        const ok = await confirmAction({ message: t('shell.core.confirmDelete', { count: 1 }), variant: 'danger' });
        if (!ok) return;
        if (tab.value === 'subscriptions') subsApi.deleteSubscription(item.id);
        else nodesApi.deleteNode(item.id);
        inspectorId.value = null;
        inspectorOpenMobile.value = false;
    }
    function toggleEnabled(item) {
        dataStore.updateSubscription(item.id, { ...item, enabled: !item.enabled });
        markDirty();
    }
    function editOne(item) {
        if (tab.value === 'subscriptions') openEditSub(item);
        else openEditNode(item);
    }
    function applyAirportGroup() {
        const item = inspector.value;
        const name = airportGroupName.value.trim();
        if (!item || !name) return;
        const groupId = item.airportIdentity?.groupId || createAirportGroupId();
        subsApi.updateSubscription({ ...item, airportIdentity: { groupId, name } });
        showToast(t('subscriptions.groupRenamed', { name, count: 1 }), 'success');
    }
    function resetAirportGroup() {
        const item = inspector.value;
        if (!item) return;
        subsApi.updateSubscription({ ...item, airportIdentity: null });
        airportGroupName.value = '';
        showToast(t('subscriptions.airportIdentityReset'), 'success');
    }
    function handleDedup() {
        const plan = nodesApi.buildDedupPlan();
        if (!plan || plan.removeCount === 0) { showToast(t('manualNodes.noDuplicates'), 'info'); return; }
        dedupPlan.value = plan;
        showDedup.value = true;
    }
    function handleAutoSort() {
        nodesApi.autoSortNodes();
        showToast(t('manualNodes.sortedByRegion'), 'success');
    }
</script>

<template>
    <div>
        <header class="sources-head">
            <div>
                <h1>{{ t('shell.sources') }}</h1>
                <p>{{ t('shell.sourcesSubtitle') }}</p>
            </div>
            <div class="sources-head-actions">
                <div class="glass-thin sources-segment" role="tablist" :aria-label="t('shell.sources')">
                    <button type="button" role="tab" :aria-selected="tab === 'subscriptions'" class="sources-segment-btn" :class="{ 'sources-segment-btn--active': tab === 'subscriptions' }" @click="setTab('subscriptions')">{{ t('shell.sourceSubscriptions') }}</button>
                    <button type="button" role="tab" :aria-selected="tab === 'nodes'" class="sources-segment-btn" :class="{ 'sources-segment-btn--active': tab === 'nodes' }" @click="setTab('nodes')">{{ t('shell.sourceNodes') }}</button>
                </div>
                <GlassButton variant="primary" icon="plus" @click="showAdd = true">{{ t('shell.core.addSource') }}</GlassButton>
            </div>
        </header>

        <div class="sources-toolbar">
            <div class="sources-search">
                <GlassIcon name="search" :size="17" />
                <input v-model="search" class="field-input" :placeholder="t('shell.core.searchSources')" :aria-label="t('shell.core.searchSources')" />
            </div>
            <select v-model="statusFilter" class="field-select sources-filter" :aria-label="t('shell.core.filterAll')">
                <option value="">{{ t('shell.core.filterAll') }}</option>
                <option value="enabled">{{ t('shell.core.filterEnabled') }}</option>
                <option value="disabled">{{ t('shell.core.filterDisabled') }}</option>
                <template v-if="tab === 'subscriptions'">
                    <option value="error">{{ t('shell.core.filterError') }}</option>
                    <option value="expired">{{ t('shell.core.filterExpired') }}</option>
                    <option value="low-traffic">{{ t('shell.core.filterLow') }}</option>
                    <option value="zero-nodes">{{ t('shell.core.pendingZeroNodes') }}</option>
                </template>
            </select>
            <select v-if="tab === 'nodes'" v-model="protocolFilter" class="field-select sources-filter" :aria-label="t('shell.core.filterProtocol')">
                <option value="">{{ t('shell.core.filterProtocol') }}</option>
                <option v-for="p in protocols" :key="p" :value="p">{{ p }}</option>
            </select>
            <select v-model="regionFilter" class="field-select sources-filter" :aria-label="t('shell.core.filterRegion')">
                <option value="">{{ t('shell.core.filterRegion') }}</option>
                <option v-for="r in regions" :key="r.code" :value="r.code">{{ r.label }}</option>
            </select>
            <template v-if="tab === 'nodes'">
                <select v-model="nodeSort.key" class="field-select sources-filter" :aria-label="t('shell.core.nodeSort')">
                    <option value="manual">{{ t('shell.core.sortManual') }}</option>
                    <option value="name">{{ t('shell.core.sortName') }}</option>
                    <option value="protocol">{{ t('shell.core.sortProtocol') }}</option>
                    <option value="region">{{ t('shell.core.sortRegion') }}</option>
                    <option value="latency">{{ t('shell.core.sortLatency') }}</option>
                    <option value="created">{{ t('shell.core.sortCreated') }}</option>
                    <option value="enabled">{{ t('shell.core.sortEnabled') }}</option>
                </select>
                <GlassButton
                    :disabled="nodeSort.key === 'manual'"
                    :aria-label="nodeSort.dir === 'asc' ? t('shell.core.sortAsc') : t('shell.core.sortDesc')"
                    @click="nodeSort.dir = nodeSort.dir === 'asc' ? 'desc' : 'asc'"
                >
                    {{ nodeSort.dir === 'asc' ? t('shell.core.sortAsc') : t('shell.core.sortDesc') }}
                </GlassButton>
            </template>
            <div class="sources-toolbar-actions">
                <GlassButton v-if="tab === 'subscriptions'" icon="refresh" @click="subsApi.batchUpdateAllSubscriptions()">{{ t('actions.refreshAll') }}</GlassButton>
                <template v-else>
                    <GlassButton @click="handleAutoSort">{{ t('shell.core.sortByRegion') }}</GlassButton>
                    <GlassButton icon="refresh" @click="nodesApi.pingAllNodes()">{{ t('actions.pingAll') }}</GlassButton>
                    <GlassButton @click="handleDedup">{{ t('actions.deduplicate') }}</GlassButton>
                    <GlassButton @click="showGroupManage = true">{{ t('actions.manageGroups') }}</GlassButton>
                </template>
            </div>
        </div>
        <p v-if="tab === 'nodes'" class="field-hint sources-drag-hint">
            {{ t('shell.core.sortDisplayOnly') }}
            <template v-if="nodeSortAuto"> {{ t('shell.core.sortDragDisabled') }}</template>
            <template v-else> {{ t('shell.core.dragHint') }}</template>
            <template v-if="nodeSort.key === 'latency' && !hasLatencyResults"> {{ t('shell.core.sortLatencyHint') }}</template>
        </p>
        <p v-else class="field-hint sources-drag-hint">{{ t('shell.core.dragHint') }}</p>

        <div class="sources-layout">
            <section class="surface-card sources-list-card">
                <p v-if="allItems.length === 0" class="sources-empty">{{ tab === 'subscriptions' ? t('shell.core.emptySources') : t('shell.core.emptyNodes') }}</p>
                <p v-else-if="visibleItems.length === 0" class="sources-empty">{{ t('shell.core.emptyFiltered') }}</p>
                <ul v-else class="sources-list">
                    <li v-for="item in visibleItems" :key="item.id" class="sources-row" :class="{ 'sources-row--active': inspectorId === item.id }" :draggable="!nodeSortAuto" @dragstart="dragId = item.id" @dragover.prevent @drop.prevent="onDrop(item)">
                        <label class="check-row sources-check">
                            <input type="checkbox" :checked="selected.has(item.id)" :aria-label="item.name || item.id" @change="toggleSelect(item.id)" />
                        </label>
                        <button type="button" class="sources-row-main" @click="openInspector(item)">
                            <span class="sources-dot" :class="`sources-dot--${statusOf(item)}`"></span>
                            <span class="sources-row-text">
                                <span class="sources-row-name">{{ item.name || item.id }}</span>
                                <span class="sources-row-meta">
                                    <template v-if="tab === 'subscriptions'">
                                        {{ t('shell.public.nodesCount', { count: item.nodeCount || 0 }) }}
                                        <template v-if="trafficText(item)"> · {{ trafficText(item) }}</template>
                                        <template v-if="expireText(item)"> · {{ expireText(item) }}</template>
                                        <template v-if="updatedText(item)"> · {{ updatedText(item) }}</template>
                                    </template>
                                    <template v-else>
                                        {{ protocolOf(item) }}
                                        <template v-if="item.group"> · {{ item.group }}</template>
                                        <template v-if="latencyText(item)"> · {{ latencyText(item) }}</template>
                                    </template>
                                </span>
                                    <span v-if="tab === 'subscriptions' && item.userInfo?.total" class="sources-traffic-bar" aria-hidden="true"><span :style="{ width: `${trafficRatio(item)}%` }"></span></span>
                            </span>
                            <GlassIcon v-if="!nodeSortAuto" name="grip" :size="16" />
                        </button>
                    </li>
                </ul>
            </section>

            <aside class="surface-card sources-inspector">
                <template v-if="inspector">
                    <h2>{{ inspector.name || inspector.id }}</h2>
                    <FluidTrafficCard
                        v-if="tab === 'subscriptions' && trafficText(inspector)"
                        class="sources-fluid"
                        :label="t('shell.core.detailTraffic')"
                        :value-text="trafficText(inspector)"
                        :hint="expireText(inspector) ? `${t('shell.core.detailExpire')} ${expireText(inspector)}` : ''"
                        :used="trafficUsed(inspector)"
                        :total="Number(inspector.userInfo?.total || 0)"
                    />
                    <dl class="sources-detail">
                        <div><dt>{{ t('shell.core.detailStatus') }}</dt><dd>{{ statusOf(inspector) }}</dd></div>
                        <div v-if="tab === 'subscriptions'"><dt>{{ t('shell.core.detailNodes') }}</dt><dd>{{ inspector.nodeCount || 0 }}</dd></div>
                        <div v-if="trafficText(inspector)"><dt>{{ t('shell.core.detailTraffic') }}</dt><dd>{{ trafficText(inspector) }}</dd></div>
                        <div v-if="expireText(inspector)"><dt>{{ t('shell.core.detailExpire') }}</dt><dd>{{ expireText(inspector) }}</dd></div>
                        <div v-if="updatedText(inspector)"><dt>{{ t('shell.core.detailUpdated') }}</dt><dd>{{ updatedText(inspector) }}</dd></div>
                        <div v-if="tab === 'nodes'"><dt>{{ t('shell.core.detailProtocol') }}</dt><dd>{{ protocolOf(inspector) }}</dd></div>
                        <div v-if="inspector.group"><dt>{{ t('shell.core.detailGroup') }}</dt><dd>{{ inspector.group }}</dd></div>
                        <div v-if="latencyText(inspector)"><dt>{{ t('shell.core.detailLatency') }}</dt><dd>{{ latencyText(inspector) }}</dd></div>
                        <div class="sources-detail-url"><dt>{{ t('shell.core.detailUrl') }}</dt><dd>{{ inspector.url }}</dd></div>
                    </dl>
                    <p v-if="inspector.lastError" class="field-error">{{ inspector.lastError }}</p>
                    <div class="sources-inspector-actions">
                        <GlassButton icon="sliders" @click="editOne(inspector)">{{ t('shell.core.edit') }}</GlassButton>
                        <GlassButton @click="toggleEnabled(inspector)">{{ inspector.enabled ? t('shell.core.disable') : t('shell.core.enable') }}</GlassButton>
                        <GlassButton v-if="tab === 'subscriptions'" icon="refresh" @click="subsApi.handleUpdateNodeCount(inspector.id)">{{ t('shell.core.refreshNow') }}</GlassButton>
                        <GlassButton v-else icon="refresh" @click="nodesApi.pingNodeId(inspector.id)">{{ t('shell.core.pingNow') }}</GlassButton>
                        <GlassButton v-if="tab === 'subscriptions'" icon="eye" @click="showPreview = true">{{ t('shell.core.previewNodes') }}</GlassButton>
                        <GlassButton icon="copy" @click="copyUrl(inspector)">{{ t('shell.core.copyUrl') }}</GlassButton>
                        <GlassButton icon="qr" @click="openQr(inspector)">{{ t('shell.public.qr') }}</GlassButton>
                        <GlassButton variant="danger" icon="trash" @click="deleteOne(inspector)">{{ t('shell.core.delete') }}</GlassButton>
                    </div>
                    <div v-if="tab === 'subscriptions'" class="sources-airport">
                        <h3>{{ t('shell.core.airportGroup') }}</h3>
                        <p class="field-hint">{{ t('shell.core.airportGroupHint') }}</p>
                        <div class="sources-airport-row">
                            <input v-model="airportGroupName" class="field-input" :aria-label="t('shell.core.airportGroup')" />
                            <GlassButton @click="applyAirportGroup">{{ t('shell.core.applyGroup') }}</GlassButton>
                            <GlassButton v-if="inspector.airportIdentity" @click="resetAirportGroup">{{ t('shell.core.resetGroup') }}</GlassButton>
                        </div>
                    </div>
                </template>
                <p v-else class="sources-empty">{{ t('shell.core.inspectorEmpty') }}</p>
            </aside>
        </div>

        <GlassSheet :show="inspectorOpenMobile && Boolean(inspector)" side="right" :title="inspector?.name || ''" @update:show="inspectorOpenMobile = $event">
            <template v-if="inspector">
                <dl class="sources-detail">
                    <div><dt>{{ t('shell.core.detailStatus') }}</dt><dd>{{ statusOf(inspector) }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('shell.core.detailNodes') }}</dt><dd>{{ inspector.nodeCount || 0 }}</dd></div>
                    <div v-if="trafficText(inspector)"><dt>{{ t('shell.core.detailTraffic') }}</dt><dd>{{ trafficText(inspector) }}</dd></div>
                    <div v-if="expireText(inspector)"><dt>{{ t('shell.core.detailExpire') }}</dt><dd>{{ expireText(inspector) }}</dd></div>
                    <div class="sources-detail-url"><dt>{{ t('shell.core.detailUrl') }}</dt><dd>{{ inspector.url }}</dd></div>
                </dl>
                <p v-if="inspector.lastError" class="field-error">{{ inspector.lastError }}</p>
                <div class="sources-inspector-actions">
                    <GlassButton icon="sliders" @click="editOne(inspector)">{{ t('shell.core.edit') }}</GlassButton>
                    <GlassButton @click="toggleEnabled(inspector)">{{ inspector.enabled ? t('shell.core.disable') : t('shell.core.enable') }}</GlassButton>
                    <GlassButton v-if="tab === 'subscriptions'" icon="refresh" @click="subsApi.handleUpdateNodeCount(inspector.id)">{{ t('shell.core.refreshNow') }}</GlassButton>
                    <GlassButton v-else icon="refresh" @click="nodesApi.pingNodeId(inspector.id)">{{ t('shell.core.pingNow') }}</GlassButton>
                    <GlassButton icon="copy" @click="copyUrl(inspector)">{{ t('shell.core.copyUrl') }}</GlassButton>
                    <GlassButton variant="danger" icon="trash" @click="deleteOne(inspector)">{{ t('shell.core.delete') }}</GlassButton>
                </div>
            </template>
        </GlassSheet>

        <div v-if="selected.size > 0" class="glass-regular sources-batch" role="toolbar">
            <strong>{{ t('shell.core.selectedItems', { count: selected.size }) }}</strong>
            <button type="button" @click="selectAllVisible">{{ t('shell.core.selectAll') }}</button>
            <button type="button" @click="invertSelection">{{ t('shell.core.invertSelection') }}</button>
            <button type="button" @click="batchSetEnabled(true)">{{ t('shell.core.batchEnable') }}</button>
            <button type="button" @click="batchSetEnabled(false)">{{ t('shell.core.batchDisable') }}</button>
            <button type="button" @click="batchRefresh">{{ tab === 'subscriptions' ? t('shell.core.batchRefresh') : t('shell.core.batchPing') }}</button>
            <button v-if="tab === 'nodes'" type="button" @click="showBatchGroup = true">{{ t('shell.core.batchMoveGroup') }}</button>
            <button type="button" class="sources-batch-danger" @click="batchDelete">{{ t('shell.core.batchDelete') }}</button>
            <button type="button" @click="selected = new Set()">{{ t('shell.core.clearSelection') }}</button>
        </div>

        <AddSourceSheet v-model:show="showAdd" />
        <SubscriptionEditModal v-model:show="showSubModal" :is-new="isNewSub" :editing-subscription="editingSubscription" :persistence-enabled="persistenceEnabled" @confirm="handleSaveSub" />
        <ManualNodeEditModal v-model:show="showNodeModal" :is-new="isNewNode" :editing-node="editingNode" :groups="nodesApi.manualNodeGroups.value" @confirm="handleSaveNode" @input-url="handleUrlInput" />
        <BatchGroupModal v-model:show="showBatchGroup" :groups="nodesApi.manualNodeGroups.value" @confirm="onBatchGroup" />
        <GroupManagementModal v-if="showGroupManage" v-model:show="showGroupManage" :groups="nodesApi.manualNodeGroups.value" @rename="(a, b) => nodesApi.renameGroup(a, b)" @delete="(name) => nodesApi.deleteGroup(name)" @reorder="(order) => nodesApi.reorderGroups(order)" />
        <ManualNodeDedupModal v-model:show="showDedup" :plan="dedupPlan" @confirm="nodesApi.applyDedupPlan(dedupPlan); showDedup = false; dedupPlan = null" />
        <NodePreviewModal v-if="inspector && tab === 'subscriptions'" :show="showPreview" :subscription-id="inspector.id" :subscription-name="inspector.name || ''" :subscription-url="inspector.url || ''" :profile-id="null" :profile-name="''" @update:show="showPreview = $event" />
        <QRCodeModal v-model:show="showQr" :url="qrUrl" :title="qrTitle" />
    </div>
</template>

<style scoped>
    .sources-head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--gap-stack); flex-wrap: wrap; margin-bottom: var(--head-gap); }
    .sources-head h1 { font-size: var(--title-size); margin: 0; color: var(--text-1); }
    .sources-head p { margin: 4px 0 0; color: var(--text-3); font-size: var(--subtitle-size); }
    .sources-head-actions { display: flex; align-items: center; gap: var(--gap-actions); flex-wrap: wrap; }
    .sources-segment { display: inline-flex; gap: 4px; padding: 4px; border-radius: var(--radius-pill); }
    .sources-segment-btn { min-height: var(--control-h); padding: 9px 16px; border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--text-2); font-size: var(--body-size); font-weight: 600; cursor: pointer; }
    .sources-segment-btn--active { background: var(--btn-primary-bg); color: var(--btn-primary-text); }
    .sources-toolbar { display: flex; gap: var(--gap-grid); flex-wrap: wrap; align-items: center; }
    .sources-search { position: relative; flex: 1 1 220px; min-width: 0; }
    .sources-search svg { position: absolute; left: 13px; top: 50%; transform: translateY(-50%); color: var(--text-3); pointer-events: none; }
    .sources-search .field-input { padding-left: 38px; border-radius: var(--radius-pill); }
    .sources-filter { width: auto; border-radius: var(--radius-pill); }
    .sources-toolbar-actions { display: flex; gap: var(--gap-actions); flex-wrap: wrap; margin-left: auto; }
    .sources-drag-hint { margin: 8px 2px 12px; }
    .sources-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap-grid); align-items: start; }
    @media (min-width: 1024px) {
        .sources-layout { grid-template-columns: minmax(0, 3fr) minmax(300px, 2fr); }
        .sources-inspector { position: sticky; top: var(--sticky-top); }
    }
    .sources-list-card { padding: 8px; border-radius: var(--card-radius); }
    .sources-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
    .sources-row { display: flex; align-items: center; gap: 4px; border-radius: var(--inner-radius); }
    .sources-row:hover { background: var(--surface-hover); }
    .sources-row--active { background: var(--accent-soft); }
    .sources-check { padding: 0 4px 0 10px; }
    .sources-row-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; min-height: 56px; padding: 8px 10px 8px 2px; border: 0; background: transparent; color: var(--text-1); text-align: left; cursor: pointer; font: inherit; }
    .sources-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; background: var(--success); }
    .sources-dot--disabled { background: var(--text-3); }
    .sources-dot--error, .sources-dot--expired { background: var(--danger); }
    .sources-dot--low-traffic { background: var(--warning); }
    .sources-row-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .sources-row-name { font-size: var(--body-size); font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sources-row-meta { font-size: var(--micro-size); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sources-traffic-bar { display: block; height: 4px; border-radius: var(--radius-pill); background: var(--surface-hover); overflow: hidden; margin-top: 4px; }
    .sources-traffic-bar > span { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, #9aa3ab, #2a2f33); transition: width var(--duration-slow) var(--ease-out); }
    .sources-fluid { margin: var(--gap-grid) 0 var(--gap-stack); }
    .sources-empty { color: var(--text-3); font-size: var(--body-size); padding: 28px var(--control-pad-x); margin: 0; text-align: center; line-height: 1.6; }
    .sources-inspector { padding: var(--card-pad); border-radius: var(--card-radius); display: none; }
    @media (min-width: 1024px) { .sources-inspector { display: block; } }
    .sources-inspector h2 { font-size: var(--sheet-title-size); margin: 0 0 var(--gap-grid); color: var(--text-1); overflow-wrap: anywhere; }
    .sources-detail { display: flex; flex-direction: column; gap: 10px; margin: 0 0 16px; }
    .sources-detail > div { display: flex; justify-content: space-between; gap: var(--gap-stack); font-size: var(--caption-size); }
    .sources-detail dt { color: var(--text-3); flex-shrink: 0; }
    .sources-detail dd { margin: 0; color: var(--text-1); text-align: right; overflow-wrap: anywhere; min-width: 0; }
    .sources-detail-url dd { font-family: var(--font-mono); font-size: 11px; }
    .sources-inspector-actions { display: flex; flex-wrap: wrap; gap: var(--gap-actions); }
    .sources-airport { margin-top: var(--card-pad); padding-top: var(--gap-stack); border-top: 1px solid var(--border-subtle); }
    .sources-airport h3 { font-size: var(--body-size); margin: 0; color: var(--text-1); }
    .sources-airport-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    .sources-airport-row .field-input { flex: 1 1 140px; }
    .sources-batch { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(var(--mobile-nav-height) + var(--chrome-offset)); z-index: 60; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; justify-content: center; max-width: calc(100vw - 2 * var(--page-gutter)); padding: 8px 14px; border-radius: var(--radius-pill); font-size: var(--caption-size); color: var(--text-1); }
    @media (min-width: 1024px) { .sources-batch { bottom: var(--gap-section); } }
    .sources-batch button { min-height: var(--control-h); padding: 8px 12px; border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--text-1); font-weight: 650; cursor: pointer; font: inherit; }
    .sources-batch button:hover { background: var(--surface-hover); }
    .sources-batch-danger { color: var(--danger); }
</style>
