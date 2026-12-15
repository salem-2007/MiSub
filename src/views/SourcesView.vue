<script setup>
    import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue';
    import { useRoute, useRouter } from 'vue-router';
    import GlassButton from '../components/glass/GlassButton.vue';
    import GlassIcon from '../components/glass/GlassIcon.vue';
    import GlassSheet from '../components/glass/GlassSheet.vue';
    import GlassMenu from '../components/glass/GlassMenu.vue';
    import { getSourceWarning } from '../components/subscriptions/source-warn.js';
    import { maskSourceUrl } from '../components/subscriptions/source-url.js';
    import FluidTrafficCard from '../components/glass/FluidTrafficCard.vue';
    import AddSourceSheet from '../components/features/AddSourceSheet.vue';
    import SubscriptionEditModal from '../components/modals/SubscriptionEditModal.vue';
    import ManualNodeEditModal from '../components/modals/ManualNodeEditModal.vue';
    import ManualNodeDedupModal from '../components/modals/ManualNodeDedupModal.vue';
    import ManualNodeCard from '../components/nodes/ManualNodeCard.vue';
    import ManualNodeDetail from '../components/nodes/ManualNodeDetail.vue';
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
    import { taskProgress } from '../utils/node-inspection.js';

    /**
     * 订阅源页：卡片网格占满宽度，点卡片打开详情抽屉（桌面右侧、移动端底部），
     * 不再常驻右侧详情框。机场订阅/手动节点只在页顶分段切换（侧栏不重复子项）。
     * 卡片：状态点+完整名称（多选模式加复选框）/ 节点数·流量·到期·更新 / 流量条+操作行（开关在右端）。
     * 流量与到期按 settings 的 warn* 阈值着色。编辑走存量弹窗，添加走 AddSourceSheet。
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
        selectMode.value = false;
        selected.value = new Set();
        inspectorId.value = null;
        drawerOpen.value = false;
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
    // 多选模式：平时卡片不显示复选框，点工具栏「选择」进入，「完成」退出并清空
    const selectMode = ref(false);
    function toggleSelectMode() {
        selectMode.value = !selectMode.value;
        if (!selectMode.value) selected.value = new Set();
    }
    function onCardActivate(item) {
        if (selectMode.value) toggleSelect(item.id);
        else openInspector(item);
    }
    const inspectorId = ref(null);
    const drawerOpen = ref(false);
    const drawerSide = ref('right');
    const showFullUrl = ref(false);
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
    // 地区筛选只列当前 tab 实际出现的地区（节点名标注推断），避免 50+ 空选项
    const regions = computed(() => {
        const present = new Set(allItems.value.map((item) => regionOf(item)).filter(Boolean));
        if (regionFilter.value) present.add(regionFilter.value);
        return Object.entries(countryCodeMap)
            .filter(([code]) => present.has(code))
            .map(([code, names]) => ({ code, label: names[1] || code }));
    });
    const isPingingAny = computed(() => (nodesApi.pingingNodes.value?.size || 0) > 0);

    function protocolOf(item) { return String(item?.url || '').split('://')[0].toLowerCase(); }
    function regionOf(item) {
        const name = String(item?.name || '');
        for (const [code, names] of Object.entries(countryCodeMap)) {
            if (names.some((n) => n && name.includes(n))) return code;
        }
        return '';
    }
    function warnOf(item) { return getSourceWarning(item, dataStore.settings); }
    function statusOf(item) {
        if (!item.enabled) return 'disabled';
        if (item.lastError) return 'error';
        if (tab.value === 'subscriptions') {
            const level = warnOf(item).level;
            if (level === 'critical') return 'expired';
            if (level === 'alert') return 'alert';
            if (level === 'warn') return 'low-traffic';
            if (level === 'unknown') return 'unknown';
            return 'enabled';
        }
        const traffic = getSubscriptionTrafficState(item);
        if (traffic === 'expired') return 'expired';
        if (traffic === 'low') return 'low-traffic';
        return 'enabled';
    }
    function statusText(item) {
        const map = { enabled: '已启用', disabled: '已停用', error: '异常', expired: '已过期', alert: '需注意', 'low-traffic': '流量偏低', unknown: '未知' };
        return locale.value === 'en-US' ? statusOf(item) : (map[statusOf(item)] || statusOf(item));
    }
    // 预警徽标只用于机场订阅（手动节点无流量/到期，不标未知）
    function warnBadgeText(item) {
        if (tab.value !== 'subscriptions') return '';
        const warn = warnOf(item);
        if (warn.expired) return t('warn.badgeExpired');
        if (warn.level === 'critical') return t('warn.badgeCritical');
        if (warn.level === 'alert') return t('warn.badgeAlert');
        if (warn.level === 'warn') return t('warn.badgeWarn');
        if (warn.level === 'unknown') return t('warn.badgeUnknown');
        return '';
    }
    function warnLevelText(item) {
        return warnBadgeText(item) || t('warn.levelOk');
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
        drawerSide.value = window.innerWidth < 768 ? 'bottom' : 'right';
        showFullUrl.value = false;
        drawerOpen.value = true;
    }
    function closeDrawer() { drawerOpen.value = false; }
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
    onMounted(() => {
        applyQuery();
        // 回填后端已保存的检测结果到卡片 intel（失败静默，不阻断页面）
        nodesApi.hydrateNodeIntel?.();
    });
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
        if (ids.includes(inspectorId.value)) { inspectorId.value = null; drawerOpen.value = false; }
    }
    const renameTarget = ref(null);
    const renameValue = ref('');
    const batchRenameOpen = ref(false);
    const batchRenameForm = ref({ prefix: '', suffix: '', find: '', replace: '' });
    function openRename(item) { renameTarget.value = item; renameValue.value = item.name || ''; }
    function confirmRename() {
        if (renameTarget.value) nodesApi.renameNode(renameTarget.value.id, renameValue.value);
        renameTarget.value = null;
    }
    function confirmBatchRename() {
        nodesApi.batchRenameNodes([...selected.value], batchRenameForm.value);
        batchRenameOpen.value = false;
        batchRenameForm.value = { prefix: '', suffix: '', find: '', replace: '' };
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
    // 已用占比（0-100 整数），进度条与百分比文案共用；着色走 warnOf 的 trafficLevel
    function trafficRatio(item) {
        const percent = warnOf(item).trafficPercent;
        return percent === null ? 0 : Math.round(percent);
    }
    function expireDaysText(item) {
        const warn = warnOf(item);
        if (warn.expired) return t('warn.expired');
        if (warn.expireDaysLeft === null) return '';
        return t('warn.expireInDays', { days: warn.expireDaysLeft });
    }
    function refreshStateText(item) {
        if (item.isUpdating) return t('warn.refreshing');
        if (item.lastError) return t('warn.refreshFailed');
        if (item.lastUpdate) return t('warn.refreshOk');
        return t('warn.neverRefreshed');
    }
    function lastRefreshText(item) {
        if (item.lastError) return item.lastError;
        if (!item.lastUpdate) return t('warn.neverRefreshed');
        const when = updatedText(item);
        return tab.value === 'subscriptions'
            ? `${when} · ${t('warn.nodeCheckOk', { count: item.nodeCount || 0 })}`
            : when;
    }
    function nodeCheckText(item) {
        if (tab.value === 'subscriptions') {
            return item.nodeCount > 0
                ? t('warn.nodeCheckOk', { count: item.nodeCount })
                : t('warn.nodeCheckZero');
        }
        return latencyText(item) || t('warn.pingUnknown');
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
    function moreItems(item) {
        const items = [
            { id: 'copy', label: t('shell.core.copyUrl'), icon: 'copy' },
            { id: 'qr', label: t('shell.public.qr'), icon: 'qr' },
        ];
        if (tab.value === 'subscriptions') {
            items.push({ id: 'preview', label: t('shell.core.previewNodes'), icon: 'eye' });
        }
        items.push({ id: 'detail', label: t('warn.sourceDetail'), icon: 'sliders' });
        return items;
    }
    function onMore(item, menuItem) {
        if (menuItem.id === 'copy') copyUrl(item);
        else if (menuItem.id === 'qr') openQr(item);
        else if (menuItem.id === 'preview') { inspectorId.value = item.id; showPreview.value = true; }
        else if (menuItem.id === 'detail') openInspector(item);
    }
    async function deleteOne(item) {
        const ok = await confirmAction({ message: t('shell.core.confirmDelete', { count: 1 }), variant: 'danger' });
        if (!ok) return;
        if (tab.value === 'subscriptions') subsApi.deleteSubscription(item.id);
        else nodesApi.deleteNode(item.id);
        inspectorId.value = null;
        drawerOpen.value = false;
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
    // 节点工具栏「更多」菜单：低频操作收纳，主操作留在工具栏
    const nodeToolbarMoreItems = computed(() => [
        { id: 'dedup', label: t('actions.deduplicate') },
        { id: 'groups', label: t('actions.manageGroups') },
        { id: 'sort-region', label: t('shell.core.sortByRegion') },
        { divider: true },
        {
            id: 'batch',
            label: selectMode.value ? t('shell.core.selectDone') : t('nodeCard.batchOperations'),
        },
        { id: 'blacklist', label: t('inspection.manageTitle') },
    ]);
    function onNodeToolbarMore(item) {
        if (item.id === 'dedup') handleDedup();
        else if (item.id === 'groups') showGroupManage.value = true;
        else if (item.id === 'sort-region') handleAutoSort();
        else if (item.id === 'batch') toggleSelectMode();
        else if (item.id === 'blacklist') router.push('/settings/inspection');
    }
    // IP 质量 / 可用性检测：后端引擎并行实现中。引擎在 useManualNodes 暴露
    // checkIpQuality / checkAvailability 后自动接通；未就绪时明确提示未检测，
    // 不冒充已检测、不写假数据。
    const nodeCheckBusy = ref('');
    const inspectionProgress = computed(() => taskProgress(nodesApi.inspectionTask.value));
    async function handleNodeCheck(kind) {
        const checker =
            kind === 'ip-quality' ? nodesApi.checkIpQuality : nodesApi.checkAvailability;
        if (typeof checker !== 'function') {
            showToast(t('nodeCard.checkPending'), 'info');
            return;
        }
        nodeCheckBusy.value = kind;
        try {
            await checker();
        } finally {
            nodeCheckBusy.value = '';
        }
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
                <input v-model="search" class="field-input" :placeholder="tab === 'nodes' ? t('nodeCard.searchPlaceholder') : t('shell.core.searchSources')" :aria-label="tab === 'nodes' ? t('nodeCard.searchPlaceholder') : t('shell.core.searchSources')" />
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
                    class="sources-sort-dir"
                    :class="{ 'sources-sort-dir--active': nodeSort.key !== 'manual' }"
                    :disabled="nodeSort.key === 'manual'"
                    :aria-pressed="nodeSort.dir === 'desc'"
                    :aria-label="nodeSort.dir === 'asc' ? t('shell.core.sortAsc') : t('shell.core.sortDesc')"
                    :title="nodeSort.dir === 'asc' ? t('shell.core.sortAsc') : t('shell.core.sortDesc')"
                    @click="nodeSort.dir = nodeSort.dir === 'asc' ? 'desc' : 'asc'"
                >
                    <span aria-hidden="true">{{ nodeSort.dir === 'asc' ? '↑' : '↓' }}</span>
                    {{ nodeSort.dir === 'asc' ? t('shell.core.sortAsc') : t('shell.core.sortDesc') }}
                </GlassButton>
            </template>
            <div class="sources-toolbar-actions">
                <template v-if="tab === 'subscriptions'">
                    <GlassButton
                        :variant="selectMode ? 'primary' : undefined"
                        :aria-pressed="selectMode"
                        @click="toggleSelectMode"
                    >{{ selectMode ? t('shell.core.selectDone') : t('shell.core.selectMode') }}</GlassButton>
                    <GlassButton icon="refresh" @click="subsApi.batchUpdateAllSubscriptions()">{{ t('actions.refreshAll') }}</GlassButton>
                </template>
                <!-- 节点主操作：全部检测延迟 / 检测 IP 质量 / 检测节点可用性；其余进「更多」 -->
                <template v-else>
                    <GlassButton icon="refresh" :loading="isPingingAny" :disabled="isPingingAny" @click="nodesApi.pingAllNodes()">{{ isPingingAny ? t('nodeCard.pingingAll') : t('actions.pingAll') }}</GlassButton>
                    <GlassButton icon="shield" :loading="nodeCheckBusy === 'ip-quality'" :disabled="Boolean(nodeCheckBusy)" @click="handleNodeCheck('ip-quality')">{{ t('nodeCard.checkIpQuality') }}</GlassButton>
                    <GlassButton icon="check" :loading="nodeCheckBusy === 'availability'" :disabled="Boolean(nodeCheckBusy)" @click="handleNodeCheck('availability')">{{ t('nodeCard.checkAvailability') }}</GlassButton>
                    <GlassMenu :items="nodeToolbarMoreItems" :label="t('nodeCard.moreActions')" @select="onNodeToolbarMore">
                        <template #trigger>
                            <span class="sources-more-trigger">
                                {{ selectMode ? t('shell.core.selectDone') : t('nodeCard.moreActions') }}
                                <GlassIcon name="chevronDown" :size="15" />
                            </span>
                        </template>
                    </GlassMenu>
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

        <div
            v-if="tab === 'nodes' && inspectionProgress.running"
            class="glass-regular sources-check-progress"
            role="status"
            aria-live="polite"
        >
            <span>
                {{
                    t('nodeCard.checkProgress', {
                        completed: inspectionProgress.completed,
                        total: inspectionProgress.total,
                        percent: inspectionProgress.percent,
                    })
                }}
            </span>
            <span
                class="sources-check-bar"
                role="progressbar"
                :aria-valuenow="inspectionProgress.percent"
                aria-valuemin="0"
                aria-valuemax="100"
            ><span :style="{ width: `${inspectionProgress.percent}%` }"></span></span>
            <GlassButton
                :disabled="!inspectionProgress.cancellable"
                @click="nodesApi.cancelInspection()"
            >{{ t('nodeCard.cancelCheck') }}</GlassButton>
        </div>

        <section class="sources-cards-wrap">
            <p v-if="allItems.length === 0" class="surface-card sources-empty">{{ tab === 'subscriptions' ? t('shell.core.emptySources') : t('shell.core.emptyNodes') }}</p>
            <p v-else-if="visibleItems.length === 0" class="surface-card sources-empty">{{ t('shell.core.emptyFiltered') }}</p>
            <div v-else class="sources-grid">
                <!-- 手动节点：四行信息层级卡片（ManualNodeCard），复选框仅多选模式 -->
                <template v-if="tab === 'nodes'">
                    <ManualNodeCard
                        v-for="item in visibleItems"
                        :key="item.id"
                        :node="item"
                        :is-selection-mode="selectMode"
                        :is-selected="selected.has(item.id)"
                        :active="drawerOpen && inspectorId === item.id"
                        :show-enabled-toggle="true"
                        :ping-result="nodesApi.pingResults.value[item.id]"
                        :is-pinging="nodesApi.pingingNodes.value.has(item.id)"
                        :draggable="!nodeSortAuto && !selectMode"
                        @dragstart="dragId = item.id"
                        @dragover.prevent
                        @drop.prevent="onDrop(item)"
                        @activate="openInspector(item)"
                        @toggle-select="toggleSelect(item.id)"
                        @toggle-enabled="toggleEnabled(item)"
                        @ping="nodesApi.pingNodeId(item.id)"
                        @edit="editOne(item)"
                        @rename="openRename(item)"
                        @delete="deleteOne(item)"
                        @filter-group="search = $event"
                    />
                </template>
                <template v-else>
                <article
                    v-for="item in visibleItems"
                    :key="item.id"
                    class="surface-card source-card"
                    :class="{ 'source-card--active': drawerOpen && inspectorId === item.id, 'source-card--disabled': !item.enabled, 'source-card--selected': selectMode && selected.has(item.id) }"
                    :draggable="!nodeSortAuto && !selectMode"
                    @dragstart="dragId = item.id"
                    @dragover.prevent
                    @drop.prevent="onDrop(item)"
                >
                    <header class="source-card-head">
                        <label v-if="selectMode" class="check-row sources-check">
                            <input type="checkbox" :checked="selected.has(item.id)" :aria-label="item.name || item.id" @change="toggleSelect(item.id)" />
                        </label>
                        <button type="button" class="source-card-title" @click="onCardActivate(item)">
                            <span class="sources-dot" :class="`sources-dot--${statusOf(item)}`"></span>
                            <span class="sources-row-name">{{ item.name || item.id }}</span>
                        </button>
                        <span v-if="warnBadgeText(item)" class="source-warn-badge" :class="`source-warn-badge--${warnOf(item).level}`">{{ warnBadgeText(item) }}</span>
                    </header>
                    <button type="button" class="source-card-body" @click="onCardActivate(item)">
                        <span v-if="tab === 'subscriptions'" class="source-card-nodes">
                            {{ t('shell.public.nodesCount', { count: item.nodeCount || 0 }) }}
                        </span>
                        <span v-else class="source-card-nodes">
                            {{ protocolOf(item) }}<template v-if="latencyText(item)"> · {{ latencyText(item) }}</template>
                        </span>
                        <span v-if="tab === 'subscriptions' && trafficText(item)" class="source-card-meta" :class="`source-card-meta--${warnOf(item).trafficLevel}`">
                            {{ trafficText(item) }} · {{ t('warn.trafficUsed', { percent: trafficRatio(item) }) }}
                        </span>
                        <span v-else-if="tab === 'subscriptions'" class="source-card-meta source-card-meta--unknown">{{ t('warn.unknownTraffic') }}</span>
                        <span v-if="tab === 'nodes' && item.group" class="source-card-meta">{{ item.group }}</span>
                        <span class="source-card-meta" :class="`source-card-meta--${warnOf(item).expireLevel || 'unknown'}`">
                            <template v-if="expireText(item)">{{ t('shell.core.detailExpire') }} {{ expireText(item) }}<template v-if="expireDaysText(item)">（{{ expireDaysText(item) }}）</template></template>
                            <template v-else-if="tab === 'subscriptions'">{{ t('warn.unknownExpire') }}</template>
                            <template v-if="(expireText(item) || tab === 'subscriptions') && updatedText(item)"> · </template>
                            <template v-if="updatedText(item)">{{ t('shell.core.detailUpdated') }} {{ updatedText(item) }}</template>
                        </span>
                        <span v-if="item.lastError" class="source-card-error">{{ item.lastError }}</span>
                    </button>
                    <div
                        v-if="tab === 'subscriptions' && item.userInfo?.total"
                        class="sources-traffic-bar"
                        :class="`sources-traffic-bar--${warnOf(item).trafficLevel}`"
                        role="progressbar"
                        :aria-valuenow="trafficRatio(item)"
                        aria-valuemin="0"
                        aria-valuemax="100"
                        :aria-label="t('warn.trafficUsed', { percent: trafficRatio(item) })"
                    ><span :style="{ width: `${trafficRatio(item)}%` }"></span></div>
                    <footer class="source-card-actions">
                        <button
                            type="button"
                            class="source-card-action"
                            :title="tab === 'subscriptions' ? t('shell.core.refreshNow') : t('shell.core.pingNow')"
                            :aria-label="tab === 'subscriptions' ? t('shell.core.refreshNow') : t('shell.core.pingNow')"
                            @click="tab === 'subscriptions' ? subsApi.handleUpdateNodeCount(item.id) : nodesApi.pingNodeId(item.id)"
                        ><GlassIcon name="refresh" :size="17" /></button>
                        <button type="button" class="source-card-action" :title="t('shell.core.edit')" :aria-label="t('shell.core.edit')" @click="editOne(item)"><GlassIcon name="sliders" :size="17" /></button>
                        <button type="button" class="source-card-action source-card-action--danger" :title="t('shell.core.delete')" :aria-label="t('shell.core.delete')" @click="deleteOne(item)"><GlassIcon name="trash" :size="17" /></button>
                        <GlassMenu :items="moreItems(item)" :label="t('shell.more')" @select="onMore(item, $event)" />
                        <GlassIcon v-if="!nodeSortAuto" name="grip" :size="16" class="source-card-grip" />
                        <button
                            type="button"
                            role="switch"
                            class="source-switch"
                            :class="{ 'is-on': item.enabled }"
                            :aria-checked="Boolean(item.enabled)"
                            :aria-label="item.name || item.id"
                            :title="item.enabled ? t('shell.core.disable') : t('shell.core.enable')"
                            @click="toggleEnabled(item)"
                        ><span></span></button>
                    </footer>
                </article>
                </template>
            </div>
        </section>

        <GlassSheet :show="drawerOpen && Boolean(inspector)" :side="drawerSide" :title="inspector?.name || ''" @update:show="$event ? (drawerOpen = true) : closeDrawer()">
            <template v-if="inspector">
                <div class="sources-drawer-head">
                    <span class="sources-drawer-status">
                        <span class="sources-drawer-dot" :class="{ 'is-on': inspector.enabled }"></span>
                        {{ statusText(inspector) }}
                        <template v-if="tab === 'subscriptions'"> · {{ inspector.nodeCount || 0 }} {{ t('shell.core.detailNodes') }}</template>
                        <template v-else-if="protocolOf(inspector)"> · {{ protocolOf(inspector) }}</template>
                    </span>
                    <span class="sources-drawer-toggle">
                        {{ inspector.enabled ? t('shell.core.disable') : t('shell.core.enable') }}
                        <button
                            type="button"
                            role="switch"
                            class="source-switch"
                            :class="{ 'is-on': inspector.enabled }"
                            :aria-checked="Boolean(inspector.enabled)"
                            :aria-label="inspector.name || inspector.id"
                            @click="toggleEnabled(inspector)"
                        ><span></span></button>
                    </span>
                </div>
                <!-- 手动节点：完整检测详情（脱敏地址 / 入口出口 IP / 风险依据 / 历史），未检测占位 -->
                <ManualNodeDetail
                    v-if="tab === 'nodes'"
                    :node="inspector"
                    :ping-result="nodesApi.pingResults.value[inspector.id]"
                    :is-pinging="nodesApi.pingingNodes.value.has(inspector.id)"
                />
                <template v-else>
                <p v-if="warnBadgeText(inspector)" class="source-warn-badge source-warn-badge--drawer" :class="`source-warn-badge--${warnOf(inspector).level}`">{{ warnBadgeText(inspector) }}</p>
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
                    <div><dt>{{ t('shell.core.detailStatus') }}</dt><dd>{{ statusText(inspector) }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('warn.detailLevel') }}</dt><dd :class="`source-card-meta--${warnOf(inspector).level}`">{{ warnLevelText(inspector) }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('warn.refreshState') }}</dt><dd>{{ refreshStateText(inspector) }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('warn.lastRefreshResult') }}</dt><dd>{{ lastRefreshText(inspector) }}</dd></div>
                    <div><dt>{{ t('warn.nodeCheckSummary') }}</dt><dd>{{ nodeCheckText(inspector) }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('shell.core.detailNodes') }}</dt><dd>{{ inspector.nodeCount || 0 }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('shell.core.detailTraffic') }}</dt><dd v-if="trafficText(inspector)" :class="`source-card-meta--${warnOf(inspector).trafficLevel}`">{{ trafficText(inspector) }} · {{ t('warn.trafficUsed', { percent: trafficRatio(inspector) }) }}</dd><dd v-else class="source-card-meta--unknown">{{ t('warn.unknownTraffic') }}</dd></div>
                    <div v-if="tab === 'subscriptions'"><dt>{{ t('shell.core.detailExpire') }}</dt><dd v-if="expireText(inspector)" :class="`source-card-meta--${warnOf(inspector).expireLevel}`">{{ expireText(inspector) }}<template v-if="expireDaysText(inspector)">（{{ expireDaysText(inspector) }}）</template></dd><dd v-else class="source-card-meta--unknown">{{ t('warn.unknownExpire') }}</dd></div>
                    <div v-if="updatedText(inspector)"><dt>{{ t('shell.core.detailUpdated') }}</dt><dd>{{ updatedText(inspector) }}</dd></div>
                    <div v-if="tab === 'nodes'"><dt>{{ t('shell.core.detailProtocol') }}</dt><dd>{{ protocolOf(inspector) }}</dd></div>
                    <div v-if="inspector.group"><dt>{{ t('shell.core.detailGroup') }}</dt><dd>{{ inspector.group }}</dd></div>
                    <div v-if="latencyText(inspector)"><dt>{{ t('shell.core.detailLatency') }}</dt><dd>{{ latencyText(inspector) }}</dd></div>
                    <div class="sources-detail-url"><dt>{{ t('shell.core.detailUrl') }}</dt><dd>{{ showFullUrl ? inspector.url : maskSourceUrl(inspector.url) }} <button type="button" class="sources-url-toggle" @click="showFullUrl = !showFullUrl">{{ showFullUrl ? t('warn.hideUrl') : t('warn.showUrl') }}</button></dd></div>
                </dl>
                </template>
                <p v-if="inspector.lastError" class="field-error">{{ inspector.lastError }}</p>
                <div class="sources-inspector-actions">
                    <GlassButton icon="sliders" @click="editOne(inspector)">{{ t('shell.core.edit') }}</GlassButton>
                    <GlassButton v-if="tab === 'nodes'" icon="edit" @click="openRename(inspector)">{{ t('actions.rename') }}</GlassButton>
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
        </GlassSheet>

        <div v-if="selectMode && selected.size > 0" class="glass-regular sources-batch" role="toolbar">
            <strong>{{ t('shell.core.selectedItems', { count: selected.size }) }}</strong>
            <button type="button" @click="selectAllVisible">{{ t('shell.core.selectAll') }}</button>
            <button type="button" @click="invertSelection">{{ t('shell.core.invertSelection') }}</button>
            <button type="button" @click="batchSetEnabled(true)">{{ t('shell.core.batchEnable') }}</button>
            <button type="button" @click="batchSetEnabled(false)">{{ t('shell.core.batchDisable') }}</button>
            <button type="button" @click="batchRefresh">{{ tab === 'subscriptions' ? t('shell.core.batchRefresh') : t('shell.core.batchPing') }}</button>
            <button v-if="tab === 'nodes'" type="button" @click="showBatchGroup = true">{{ t('shell.core.batchMoveGroup') }}</button>
            <button v-if="tab === 'nodes'" type="button" @click="batchRenameOpen = true">{{ t('actions.rename') }}</button>
            <button type="button" class="sources-batch-danger" @click="batchDelete">{{ t('shell.core.batchDelete') }}</button>
            <button type="button" @click="selected = new Set()">{{ t('shell.core.clearSelection') }}</button>
        </div>

        <GlassSheet :show="Boolean(renameTarget)" side="bottom" :title="t('actions.rename')" @update:show="$event || (renameTarget = null)">
            <div class="sources-rename">
                <input v-model="renameValue" class="field-input" :aria-label="t('actions.rename')" @keyup.enter="confirmRename" />
                <div class="sources-rename-actions">
                    <GlassButton @click="renameTarget = null">{{ t('actions.cancel') }}</GlassButton>
                    <GlassButton variant="primary" @click="confirmRename">{{ t('actions.save') }}</GlassButton>
                </div>
            </div>
        </GlassSheet>
        <GlassSheet :show="batchRenameOpen" side="bottom" :title="t('actions.rename')" @update:show="batchRenameOpen = $event">
            <div class="sources-rename">
                <input v-model="batchRenameForm.prefix" class="field-input" placeholder="前缀 prefix" aria-label="prefix" />
                <input v-model="batchRenameForm.suffix" class="field-input" placeholder="后缀 suffix" aria-label="suffix" />
                <input v-model="batchRenameForm.find" class="field-input" placeholder="查找 find" aria-label="find" />
                <input v-model="batchRenameForm.replace" class="field-input" placeholder="替换为 replace" aria-label="replace" />
                <div class="sources-rename-actions">
                    <GlassButton @click="batchRenameOpen = false">{{ t('actions.cancel') }}</GlassButton>
                    <GlassButton variant="primary" @click="confirmBatchRename">{{ t('actions.save') }}</GlassButton>
                </div>
            </div>
        </GlassSheet>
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
    .sources-toolbar-actions { display: flex; gap: var(--gap-actions); flex-wrap: wrap; margin-left: auto; align-items: center; }
    /* 排序方向：生效时强调底色 + 箭头，手动排序时明确禁用态，不再与普通按钮同貌 */
    .sources-sort-dir { font-variant-numeric: tabular-nums; }
    .sources-sort-dir--active { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); font-weight: 700; }
    .sources-sort-dir:disabled { opacity: 0.45; cursor: not-allowed; }
    .sources-more-trigger { display: inline-flex; align-items: center; gap: 5px; padding: 0 6px; font-size: var(--body-size); font-weight: 600; color: var(--text-1); white-space: nowrap; }
    .sources-drag-hint { margin: 8px 2px 12px; }
    .sources-check-progress {
        display: flex; align-items: center; gap: var(--gap-grid); flex-wrap: wrap;
        padding: 10px 12px 10px 20px; margin-bottom: 12px; border-radius: var(--radius-pill);
        font-size: var(--caption-size); color: var(--text-2);
    }
    .sources-check-bar {
        flex: 1 1 140px; height: 6px; border-radius: var(--radius-pill);
        background: var(--surface-hover); overflow: hidden;
    }
    .sources-check-bar > span { display: block; height: 100%; background: var(--accent); transition: width var(--duration-base) var(--ease-out); }
    .sources-check { padding: 0; flex-shrink: 0; }
    .sources-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; background: var(--success); }
    .sources-dot--disabled { background: var(--text-3); }
    .sources-dot--error, .sources-dot--expired { background: var(--danger); }
    .sources-dot--low-traffic { background: var(--warning); }
    .sources-dot--alert { background: color-mix(in srgb, var(--warning) 45%, var(--danger)); }
    .sources-dot--unknown { background: var(--text-3); }
    /* 名称完整显示：不截断，长名换行（开关已移到底部操作行，不再挤压标题） */
    .sources-row-name { font-size: var(--body-size); font-weight: 650; overflow-wrap: anywhere; line-height: 1.45; }
    /* 流量条为已用占比，语义色：正常绿 / 接近琥珀 / 严重红 */
    .sources-traffic-bar { display: block; height: 5px; border-radius: var(--radius-pill); background: var(--surface-hover); overflow: hidden; }
    .sources-traffic-bar > span { display: block; height: 100%; border-radius: inherit; background: var(--success); transition: width var(--duration-slow) var(--ease-out); }
    .sources-traffic-bar--warn > span { background: var(--warning); }
    .sources-traffic-bar--alert > span { background: color-mix(in srgb, var(--warning) 45%, var(--danger)); }
    .sources-traffic-bar--critical > span, .sources-traffic-bar--expired > span { background: var(--danger); }
    .source-card-meta--warn { color: var(--warning); font-weight: 650; }
    .source-card-meta--alert { color: color-mix(in srgb, var(--warning) 45%, var(--danger)); font-weight: 650; }
    .source-card-meta--unknown { color: var(--text-3); }
    .source-card-meta--critical, .source-card-meta--expired { color: var(--danger); font-weight: 650; }
    .source-warn-badge { flex-shrink: 0; align-self: flex-start; margin-top: 8px; padding: 2px 9px; border-radius: var(--radius-pill); font-size: var(--caption-size); font-weight: 700; color: var(--warning); background: color-mix(in srgb, var(--warning) 14%, transparent); }
    .source-warn-badge--alert { color: color-mix(in srgb, var(--warning) 45%, var(--danger)); background: color-mix(in srgb, var(--warning) 12%, var(--danger) 8%); }
    .source-warn-badge--critical, .source-warn-badge--expired { color: var(--danger); background: color-mix(in srgb, var(--danger) 12%, transparent); }
    .source-warn-badge--unknown { color: var(--text-3); background: var(--surface-hover); }
    .sources-url-toggle { border: 0; background: transparent; padding: 2px 4px; color: var(--accent); font: inherit; font-size: var(--caption-size); font-weight: 650; cursor: pointer; }
    .source-warn-badge--drawer { display: inline-block; margin: 0 0 12px; }
    /* 抽屉内流量卡固定高度：组件默认 height:100%（概览网格等高用），
       在抽屉里会撑满整屏把详情/操作挤到折叠线以下（线上移动端大片空白根源） */
    .sources-fluid { margin: 0 0 var(--gap-stack); height: 144px; flex: none; }
    .sources-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: var(--gap-stack); margin-bottom: var(--gap-stack); }
    .sources-drawer-status { display: inline-flex; align-items: center; gap: 8px; font-size: var(--body-size); font-weight: 650; color: var(--text-1); }
    .sources-drawer-dot { width: 9px; height: 9px; border-radius: var(--radius-pill); background: var(--text-3); flex-shrink: 0; }
    .sources-drawer-dot.is-on { background: var(--success); }
    .sources-drawer-toggle { display: inline-flex; align-items: center; gap: 10px; font-size: var(--caption-size); color: var(--text-2); }
    .sources-empty { color: var(--text-3); font-size: var(--body-size); padding: 28px var(--control-pad-x); margin: 0; text-align: center; line-height: 1.6; }
    .sources-detail { display: flex; flex-direction: column; gap: 12px; margin: 0 0 16px; padding: var(--card-pad); border-radius: var(--card-radius); border: 1px solid var(--border-subtle); background: var(--surface-1); }
    .sources-detail > div { display: flex; justify-content: space-between; gap: var(--gap-stack); font-size: var(--caption-size); }
    .sources-detail dt { color: var(--text-3); flex-shrink: 0; }
    .sources-detail dd { margin: 0; color: var(--text-1); text-align: right; overflow-wrap: anywhere; min-width: 0; }
    .sources-detail-url dd { font-family: var(--font-mono); font-size: 11px; }
    .sources-inspector-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gap-actions); }
    .sources-inspector-actions > * { width: 100%; justify-content: center; }
    .sources-airport { margin-top: var(--card-pad); padding-top: var(--gap-stack); border-top: 1px solid var(--border-subtle); }
    .sources-airport h3 { font-size: var(--body-size); margin: 0; color: var(--text-1); }
    .sources-airport-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    .sources-airport-row .field-input { flex: 1 1 140px; }
    .sources-batch { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(var(--mobile-nav-height) + var(--chrome-offset)); z-index: 60; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; justify-content: center; max-width: calc(100vw - 2 * var(--page-gutter)); padding: 8px 14px; border-radius: var(--radius-pill); font-size: var(--caption-size); color: var(--text-1); }
    @media (min-width: 1024px) { .sources-batch { bottom: var(--gap-section); } }
    .sources-batch button { min-height: var(--control-h); padding: 8px 12px; border: 0; border-radius: var(--radius-pill); background: transparent; color: var(--text-1); font-weight: 650; cursor: pointer; font: inherit; }
    .sources-batch button:hover { background: var(--surface-hover); }
    .sources-batch-danger { color: var(--danger); }
    .sources-rename { display: grid; gap: 10px; padding: 4px 0 8px; }
    .sources-rename-actions { display: flex; justify-content: flex-end; gap: 8px; }

    /* 订阅源卡片网格：与概览指标卡/订阅组卡统一材质、圆角、内边距 */
    .sources-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap-grid); }
    @media (min-width: 640px) { .sources-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (min-width: 1024px) { .sources-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    @media (min-width: 1600px) { .sources-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
    .source-card {
        padding: var(--card-pad); border-radius: var(--card-radius);
        display: flex; flex-direction: column; gap: 10px; min-width: 0;
        transition: transform var(--duration-base) var(--ease-spring), border-color var(--duration-fast) var(--ease-out);
    }
    @media (hover: hover) and (pointer: fine) {
        .source-card:hover { transform: translateY(-2px); border-color: var(--border-standard); box-shadow: var(--shadow-md); }
    }
    .source-card--active { border-color: var(--accent); box-shadow: var(--focus-ring); }
    .source-card--selected { border-color: var(--accent); background: var(--accent-soft); }
    .source-card--disabled { opacity: 0.72; }
    @media (prefers-reduced-motion: reduce) {
        .source-card { transition: none; }
        .source-card:hover { transform: none; }
    }
    .source-card-head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
    .source-card-head .sources-dot { margin-top: 7px; }
    .source-card-head .sources-check { margin-top: 9px; }
    .source-card-title {
        flex: 1; min-width: 0; display: flex; align-items: flex-start; gap: 9px;
        min-height: 44px; padding: 4px 2px; border: 0; background: transparent;
        color: var(--text-1); text-align: left; cursor: pointer; font: inherit;
    }
    .source-card-title:focus-visible, .source-card-body:focus-visible,
    .source-card-action:focus-visible, .source-switch:focus-visible { outline: none; box-shadow: var(--focus-ring); border-radius: var(--inner-radius); }
    .source-switch {
        width: 48px; height: 44px; flex-shrink: 0; cursor: pointer;
        border: 0; background: transparent; padding: 7px 2px;
    }
    .source-switch span {
        display: block; width: 46px; height: 28px; border-radius: var(--radius-pill);
        background: var(--surface-3); border: 1px solid var(--border-standard);
        position: relative; transition: background-color var(--duration-fast) var(--ease-out);
    }
    .source-switch span::after {
        content: ''; position: absolute; top: 2px; left: 2px; width: 22px; height: 22px;
        border-radius: 50%; background: var(--surface-1); box-shadow: var(--shadow-sm, 0 1px 3px rgb(0 0 0 / 0.25));
        transition: transform var(--duration-base) var(--ease-spring);
    }
    .source-switch.is-on span { background: var(--btn-primary-bg); border-color: var(--btn-primary-bg); }
    .source-switch.is-on span::after { transform: translateX(18px); background: var(--btn-primary-text); }
    @media (prefers-reduced-motion: reduce) { .source-switch span::after { transition: none; } }
    .source-card-body {
        display: flex; flex-direction: column; gap: 5px; text-align: left;
        border: 0; background: transparent; padding: 0 2px; cursor: pointer; font: inherit; min-width: 0;
    }
    .source-card-nodes { font-size: 17px; font-weight: 700; color: var(--text-1); font-variant-numeric: tabular-nums; }
    .source-card-meta { font-size: var(--caption-size); color: var(--text-2); overflow-wrap: anywhere; }
    .source-card-error { font-size: var(--caption-size); color: var(--danger); overflow-wrap: anywhere; }
    .source-card-actions {
        display: flex; align-items: center; gap: 4px; margin-top: auto;
        padding-top: 8px; border-top: 1px solid var(--border-subtle);
    }
    .source-card-action {
        width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center;
        border: 0; border-radius: var(--radius-pill); background: transparent;
        color: var(--text-2); cursor: pointer;
        transition: background-color var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
    }
    .source-card-action:active { transform: scale(0.94); }
    @media (hover: hover) and (pointer: fine) {
        .source-card-action:hover { background: var(--surface-hover); color: var(--text-1); }
        .source-card-action--danger:hover { color: var(--danger); }
    }
    @media (prefers-reduced-motion: reduce) { .source-card-action { transition: none; } .source-card-action:active { transform: none; } }
    .source-card-grip { color: var(--text-3); }
    .source-card-actions .source-switch { margin-left: auto; }
</style>
